import logging
from collections import deque
from typing import Optional

from app.normalization import MarketEvent
from app.orderbook import OrderBook

logger = logging.getLogger(__name__)


class HeatmapEngine:
    """Build synchronized one-second MBP snapshots and genuine trade prints.

    Order-book snapshots represent resting liquidity. Trade prints represent
    executed volume and retain their exchange timestamp and aggressor side.

    Both streams are assigned to buckets using exchange time. This avoids
    mixing the local receive clock with the exchange clock and keeps book
    observations and executions aligned.
    """

    def __init__(
        self,
        instrument: str,
        bucket_size_ms: int = 1000,
        max_history: int = 3600,
        max_trades_per_bucket: int = 1000,
    ):
        if bucket_size_ms <= 0:
            raise ValueError("bucket_size_ms must be positive")
        if max_history < 2:
            raise ValueError("max_history must be at least 2")
        if max_trades_per_bucket < 1:
            raise ValueError("max_trades_per_bucket must be positive")

        self.instrument = instrument
        self.bucket_size_ms = bucket_size_ms
        self.max_history = max_history
        self.max_trades_per_bucket = max_trades_per_bucket

        self.history: deque[dict] = deque(maxlen=max_history)
        self.current_bucket_ts: int = 0
        self.current_bids: dict[float, float] = {}
        self.current_asks: dict[float, float] = {}
        self.current_mid_price: Optional[float] = None
        self.current_trades: list[dict] = []
        self.pending_trades: dict[int, list[dict]] = {}

    def _bucket_timestamp(self, timestamp_ms: int) -> int:
        return (int(timestamp_ms) // self.bucket_size_ms) * self.bucket_size_ms

    @staticmethod
    def _valid_timestamp(timestamp: object) -> bool:
        return isinstance(timestamp, (int, float)) and timestamp > 0

    def _event_exchange_timestamp(self, event: MarketEvent) -> int:
        """Return the normalized exchange timestamp in milliseconds.

        MarketEvent.exchange_timestamp is the canonical clock for heatmap
        alignment. receive_timestamp is deliberately not used as a fallback:
        silently switching clocks would mix incompatible bucket domains.
        """
        timestamp = event.exchange_timestamp
        if not self._valid_timestamp(timestamp):
            raise ValueError(
                f"{self.instrument}: event has no valid exchange timestamp"
            )
        return int(timestamp)

    def record_trade(self, event: MarketEvent) -> None:
        """Attach a genuine execution to its exchange-time bucket."""
        if (
            event.event_type != "trade"
            or event.instrument != self.instrument
            or event.price is None
            or event.quantity is None
            or event.price <= 0
            or event.quantity <= 0
            or event.side not in ("buy", "sell")
        ):
            return

        try:
            exchange_ts = self._event_exchange_timestamp(event)
        except (TypeError, ValueError) as exc:
            logger.warning("Skipping heatmap trade with invalid timestamp: %s", exc)
            return

        bucket_ts = self._bucket_timestamp(exchange_ts)
        trade = {
            "id": (
                f"{event.venue}:{event.instrument}:"
                f"{event.sequence_id if event.sequence_id is not None else exchange_ts}"
            ),
            # Exact exchange execution time: use this for bubble x-position.
            "timestamp": exchange_ts,
            # Rounded bucket time: use this only for bucket membership.
            "bucket_timestamp": bucket_ts,
            "price": float(event.price),
            "quantity": float(event.quantity),
            "side": event.side,
            "aggressor_source": event.aggressor_source or "unknown",
        }

        if self.current_bucket_ts == 0 or bucket_ts > self.current_bucket_ts:
            queue = self.pending_trades.setdefault(bucket_ts, [])
            if len(queue) < self.max_trades_per_bucket:
                queue.append(trade)
            return

        if bucket_ts < self.current_bucket_ts:
            # Late print: attach to its retained historical bucket if possible.
            for historical_bucket in reversed(self.history):
                if historical_bucket["timestamp"] == bucket_ts:
                    trades = historical_bucket.setdefault("trades", [])
                    if len(trades) < self.max_trades_per_bucket:
                        trades.append(trade)
                    return

            # The bucket may still be current-but-not-finalized only if the
            # timestamp equals current_bucket_ts, handled below. Otherwise it
            # is outside retained history and cannot be plotted reliably.
            return

        if len(self.current_trades) < self.max_trades_per_bucket:
            self.current_trades.append(trade)

    def record_book(self, book: OrderBook, timestamp: int) -> Optional[dict]:
        """Ingest a valid book using an exchange timestamp in milliseconds.

        The previous bucket is emitted only when the first book update for a
        newer bucket arrives. This preserves completed-bucket semantics.
        """
        if book.quality != "Valid" or not book.mid_price:
            return None

        if not self._valid_timestamp(timestamp):
            logger.warning(
                "%s: skipping heatmap book with invalid exchange timestamp %r",
                self.instrument,
                timestamp,
            )
            return None

        bucket_ts = self._bucket_timestamp(int(timestamp))

        if self.current_bucket_ts == 0:
            self.current_bucket_ts = bucket_ts
            self._update_state(book)
            self.current_trades = self.pending_trades.pop(bucket_ts, [])
            self._discard_old_pending(bucket_ts)
            return None

        if bucket_ts > self.current_bucket_ts:
            completed_bucket = self._build_bucket()
            if completed_bucket:
                self.history.append(completed_bucket)

            self.current_bucket_ts = bucket_ts
            self.current_bids = {}
            self.current_asks = {}
            self.current_trades = self.pending_trades.pop(bucket_ts, [])
            self._update_state(book)
            self._discard_old_pending(bucket_ts)
            return completed_bucket

        if bucket_ts < self.current_bucket_ts:
            # An out-of-order depth update must not roll the active book
            # backwards or contaminate the current bucket.
            return None

        self._update_state(book)
        return None

    def _discard_old_pending(self, current_bucket_ts: int) -> None:
        stale_before = current_bucket_ts - self.bucket_size_ms * 2
        for timestamp in list(self.pending_trades):
            if timestamp < stale_before:
                self.pending_trades.pop(timestamp, None)

    def _update_state(self, book: OrderBook) -> None:
        self.current_mid_price = book.mid_price
        if not self.current_mid_price:
            return

        # Retain the existing 0.5% mid-price depth window.
        window_pct = 0.005
        min_price = self.current_mid_price * (1 - window_pct)
        max_price = self.current_mid_price * (1 + window_pct)

        self.current_bids = {
            price: quantity
            for price, quantity in book.bids.items()
            if price >= min_price and quantity > 0
        }
        self.current_asks = {
            price: quantity
            for price, quantity in book.asks.items()
            if price <= max_price and quantity > 0
        }

    def _build_bucket(self) -> Optional[dict]:
        if not self.current_mid_price:
            return None

        return {
            "instrument": self.instrument,
            "timestamp": self.current_bucket_ts,
            "mid_price": self.current_mid_price,
            "bids": self.current_bids.copy(),
            "asks": self.current_asks.copy(),
            "trades": list(self.current_trades),
        }

    def get_latest_buckets(self, count: int = 3600) -> list[dict]:
        """Return completed buckets, oldest to newest."""
        safe_count = max(0, min(int(count), self.max_history))
        if safe_count == 0:
            return []
        return list(self.history)[-safe_count:]
