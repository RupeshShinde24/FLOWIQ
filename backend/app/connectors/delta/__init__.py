
import json
import logging
import time
from typing import Any, AsyncIterator, Optional

import websockets

from app.connectors.base import MarketDataConnector
from app.normalization import MarketEvent
from app.orderbook import OrderBook

logger = logging.getLogger(__name__)

WS_BASE = "wss://public-socket.india.delta.exchange"


class DeltaExchangeConnector(MarketDataConnector):
    """Delta public market-data connector with snapshot-based recovery.

    Any order-book sequence gap invalidates the current stream. The exception
    deliberately escapes stream_events(); the application reconnect loop then
    creates a new socket, resubscribes, and waits for fresh snapshots.
    """

    CAPABILITIES = {
        "trades": True,
        "order_book": True,
        "aggressor_classification": "exchange_confirmed",
        "cvd": True,
        "footprint": True,
        "volume_profile": True,
        "liquidations": False,
    }

    def __init__(self, instruments: list[str]):
        self.instruments = [str(symbol).upper() for symbol in instruments]
        self.books: dict[str, OrderBook] = {
            symbol: OrderBook(symbol=symbol) for symbol in self.instruments
        }
        self._ws: Optional[Any] = None
        self._last_seq: dict[str, int] = {}
        self._snapshots_ready: set[str] = set()

    async def connect(self) -> None:
        # Do not carry an old sequence baseline or invalid book into a new socket.
        if self._ws is not None:
            await self.disconnect()

        self.books = {
            symbol: OrderBook(symbol=symbol) for symbol in self.instruments
        }
        self._last_seq.clear()
        self._snapshots_ready.clear()

        logger.info("Connecting to Delta Exchange: %s", WS_BASE)
        self._ws = await websockets.connect(
            WS_BASE,
            ping_interval=20,
            ping_timeout=20,
            close_timeout=10,
            max_queue=2048,
        )

        channels = [
            {"name": "ob_updates", "symbols": self.instruments},
            {"name": "trades", "symbols": self.instruments},
        ]

        await self._ws.send(
            json.dumps({"type": "subscribe", "payload": {"channels": channels}})
        )

        logger.info("Subscribed to Delta channels: %s", channels)

    async def disconnect(self) -> None:
        ws, self._ws = self._ws, None

        if ws is not None:
            try:
                await ws.close()
            except Exception:
                logger.debug("Error closing Delta websocket", exc_info=True)

        for book in self.books.values():
            book.quality = "Disconnected"

        logger.info("Delta Exchange disconnected")

    async def subscribe(self, instrument: str) -> None:
        if instrument not in self.instruments:
            raise ValueError(f"Unconfigured Delta instrument: {instrument}")

        if self._ws is None:
            raise RuntimeError("Delta websocket is not connected")

        channels = [
            {"name": "ob_updates", "symbols": [instrument]},
            {"name": "trades", "symbols": [instrument]},
        ]

        await self._ws.send(
            json.dumps({"type": "subscribe", "payload": {"channels": channels}})
        )

    async def get_snapshot(self, instrument: str) -> OrderBook:
        return self.books[instrument]

    @staticmethod
    def _exchange_timestamp_ms(value: Any, receive_ts: int) -> int:
        if value is None:
            return receive_ts

        try:
            # Delta publishes exchange timestamps in microseconds.
            return int(value) // 1000
        except (TypeError, ValueError, OverflowError):
            return receive_ts

    # IMPORTANT:
    # This must be a normal def returning an asynchronous generator.
    # The base MarketDataConnector interface defines stream_events() this way.
    def stream_events(self) -> AsyncIterator[MarketEvent]:
        if self._ws is None:
            raise RuntimeError("connect() not called")

        async def _event_stream() -> AsyncIterator[MarketEvent]:
            async for raw in self._ws:
                receive_ts = int(time.time() * 1000)

                try:
                    msg = json.loads(raw)
                except (json.JSONDecodeError, TypeError, UnicodeDecodeError):
                    logger.warning("Delta: invalid JSON message dropped")
                    continue

                if not isinstance(msg, dict):
                    continue

                msg_type = msg.get("type")
                action = msg.get("action")

                # Delta error responses use `symbol`, not the normal `sy` field.
                if action == "error" or msg_type == "error":
                    logger.error(
                        "Delta subscription/server error: symbol=%s message=%s",
                        msg.get("symbol") or msg.get("sy"),
                        msg.get("msg") or msg.get("message") or msg,
                    )
                    raise RuntimeError(
                        f"Delta websocket error response: {msg}"
                    )

                symbol = msg.get("sy") or msg.get("symbol")

                if not symbol or symbol not in self.books:
                    continue

                book = self.books[symbol]

                if msg_type == "ob_updates":
                    seq = msg.get("seq")
                    ts_ms = self._exchange_timestamp_ms(
                        msg.get("ts"), receive_ts
                    )
                    bids_raw = msg.get("b") or []
                    asks_raw = msg.get("a") or []

                    try:
                        bids = [
                            (float(price), float(qty))
                            for price, qty in bids_raw
                        ]
                        asks = [
                            (float(price), float(qty))
                            for price, qty in asks_raw
                        ]
                        sequence = int(seq) if seq is not None else None

                    except (TypeError, ValueError, OverflowError) as exc:
                        logger.warning(
                            "%s malformed Delta order-book message: %s",
                            symbol,
                            exc,
                        )
                        continue

                    if action == "snapshot":
                        book.apply_snapshot(
                            last_update_id=(
                                sequence if sequence is not None else 0
                            ),
                            bids=bids,
                            asks=asks,
                            timestamp=ts_ms,
                        )

                        self._last_seq[symbol] = (
                            sequence if sequence is not None else 0
                        )
                        self._snapshots_ready.add(symbol)

                        logger.info(
                            "%s Delta snapshot applied (seq=%s)",
                            symbol,
                            seq,
                        )

                    elif action == "update":
                        if symbol not in self._snapshots_ready:
                            logger.debug(
                                "Ignoring %s depth update until snapshot arrives",
                                symbol,
                            )
                            continue

                        if sequence is not None:
                            expected_seq = self._last_seq.get(symbol, 0) + 1

                            if sequence != expected_seq:
                                book.quality = "Invalid"

                                logger.error(
                                    "%s Delta sequence gap: expected=%s "
                                    "received=%s; reconnecting for snapshot",
                                    symbol,
                                    expected_seq,
                                    sequence,
                                )

                                raise RuntimeError(
                                    f"Delta order-book sequence gap for {symbol}: "
                                    f"expected {expected_seq}, received {sequence}"
                                )

                            self._last_seq[symbol] = sequence

                        result = book.apply_update(
                            u=(
                                sequence
                                if sequence is not None
                                else book.last_update_id + 1
                            ),
                            pu=None,
                            bids=bids,
                            asks=asks,
                            timestamp=ts_ms,
                        )

                        if result == "gap":
                            book.quality = "Invalid"
                            raise RuntimeError(
                                f"OrderBook integrity gap for {symbol}"
                            )

                    else:
                        continue

                    issues = book.integrity_issues()

                    if issues:
                        book.quality = "Invalid"

                        logger.error(
                            "%s Delta order-book integrity failure: %s",
                            symbol,
                            issues,
                        )

                        raise RuntimeError(
                            f"Delta order-book integrity failure for {symbol}"
                        )

                    if book.quality in ("Valid", "Synchronising"):
                        yield MarketEvent(
                            venue="delta",
                            instrument=symbol,
                            event_type="depth_update",
                            exchange_timestamp=ts_ms,
                            receive_timestamp=receive_ts,
                            sequence_id=sequence,
                            source="delta",
                        )

                elif msg_type == "trades":
                    price = msg.get("p")
                    quantity = msg.get("s")
                    buyer_role = msg.get("r")

                    if price is None or quantity is None:
                        continue

                    try:
                        trade_price = float(price)
                        trade_quantity = float(quantity)

                    except (TypeError, ValueError):
                        continue

                    if trade_price <= 0 or trade_quantity <= 0:
                        continue

                    if buyer_role == "t":
                        side = "buy"
                    elif buyer_role == "m":
                        side = "sell"
                    else:
                        side = "unknown"

                    trade_ts_ms = self._exchange_timestamp_ms(
                        msg.get("t"), receive_ts
                    )

                    trade_id = msg.get("id") or msg.get("seq")

                    try:
                        sequence_id = (
                            int(trade_id) if trade_id is not None else None
                        )
                    except (TypeError, ValueError, OverflowError):
                        sequence_id = None

                    yield MarketEvent(
                        venue="delta",
                        instrument=symbol,
                        event_type="trade",
                        exchange_timestamp=trade_ts_ms,
                        receive_timestamp=receive_ts,
                        sequence_id=sequence_id,
                        price=trade_price,
                        quantity=trade_quantity,
                        side=side,
                        aggressor_source=(
                            "exchange_confirmed"
                            if side != "unknown"
                            else "unknown"
                        ),
                        source="delta",
                    )

        return _event_stream()
