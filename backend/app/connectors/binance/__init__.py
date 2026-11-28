import asyncio
import json
import logging
import time
from typing import AsyncIterator, Optional

import httpx
import websockets

from app.connectors.base import MarketDataConnector
from app.normalization import MarketEvent
from app.orderbook import OrderBook

logger = logging.getLogger(__name__)

# From:
# REST_BASE = "https://fapi.binance.com"

# To:
REST_BASE = "https://testnet.binancefuture.com"
# From:
# WS_BASE = "wss://fstream.binance.com"

# To:
WS_BASE = "wss://stream.binancefuture.com"

class BinanceFuturesConnector(MarketDataConnector):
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
        self.instruments = instruments
        self.books: dict[str, OrderBook] = {s: OrderBook(symbol=s) for s in instruments}
        self._ws: Optional[websockets.WebSocketClientProtocol] = None
        self._http = httpx.AsyncClient(timeout=10.0)
        self._running = False
        self._resync_locks: dict[str, asyncio.Lock] = {s: asyncio.Lock() for s in instruments}

    async def connect(self) -> None:
        # 1. Seed snapshots via REST
        for symbol in self.instruments:
            await self._load_snapshot(symbol)

        # 2. Open combined stream
        streams = []
        for s in self.instruments:
            low = s.lower()
            streams.append(f"{low}@depth@100ms")
            streams.append(f"{low}@aggTrade")
        url = f"{WS_BASE}/stream?streams={'/'.join(streams)}"
        
        self._ws = await websockets.connect(url, ping_interval=20, ping_timeout=10)
        self._running = True
        logger.info("Binance connected: %s", self.instruments)

    async def _load_snapshot(self, symbol: str) -> None:
        r = await self._http.get(f"{REST_BASE}/fapi/v1/depth",
                                 params={"symbol": symbol, "limit": 1000})
        r.raise_for_status()
        d = r.json()
        self.books[symbol].apply_snapshot(
            last_update_id=d["lastUpdateId"],
            bids=[(float(p), float(q)) for p, q in d["bids"]],
            asks=[(float(p), float(q)) for p, q in d["asks"]],
            timestamp=d.get("T", int(time.time() * 1000)),
        )
        logger.info("%s snapshot lastUpdateId=%s bids=%d asks=%d",
                    symbol, d["lastUpdateId"], len(d["bids"]), len(d["asks"]))

    async def stream_events(self) -> AsyncIterator[MarketEvent]:
        if not self._ws:
            raise RuntimeError("connect() not called")
        
        async for raw in self._ws:
            msg = json.loads(raw)
            data = msg.get("data", msg)
            et = data.get("e")
            
            if et == "depthUpdate":
                ev = await self._handle_depth(data)
                if ev: yield ev
            elif et == "aggTrade":
                yield self._handle_trade(data)

    async def _handle_depth(self, d: dict) -> Optional[MarketEvent]:
        symbol = d["s"]
        book = self.books[symbol]
        u, pu, T = d["u"], d.get("pu"), d["T"]
        bids = [(float(p), float(q)) for p, q in d["b"]]
        asks = [(float(p), float(q)) for p, q in d["a"]]

        result = book.apply_update(u, pu, bids, asks, T)

        if result == "gap":
            logger.warning("%s gap detected (pu=%s last=%s) - resyncing",
                           symbol, pu, book.last_prev_update_id)
            async with self._resync_locks[symbol]:
                if book.quality == "Invalid":
                    await self._load_snapshot(symbol)
            return None

        issues = book.integrity_issues()
        if issues:
            logger.warning("%s integrity issues: %s - resyncing", symbol, issues)
            book.quality = "Invalid"
            async with self._resync_locks[symbol]:
                if book.quality == "Invalid":
                    await self._load_snapshot(symbol)
            return None

        return MarketEvent(
            venue="binance",
            instrument=symbol,
            event_type="depth_update",
            exchange_timestamp=T,
            receive_timestamp=int(time.time() * 1000),
            sequence_id=u,
            source="binance",
        )

    def _handle_trade(self, d: dict) -> MarketEvent:
        # aggTrade: m=True -> buyer is maker -> aggressor = sell
        side = "sell" if d["m"] else "buy"
        return MarketEvent(
            venue="binance",
            instrument=d["s"],
            event_type="trade",
            exchange_timestamp=d["T"],
            receive_timestamp=int(time.time() * 1000),
            sequence_id=d["a"],
            price=float(d["p"]),
            quantity=float(d["q"]),
            side=side,
            aggressor_source="exchange_confirmed",
            source="binance",
        )

    async def subscribe(self, instrument: str) -> None:
        pass # Combined stream handles all instruments

    async def get_snapshot(self, instrument: str) -> OrderBook:
        return self.books[instrument]

    async def disconnect(self) -> None:
        self._running = False
        if self._ws:
            await self._ws.close()
            self._ws = None
        await self._http.aclose()
        for b in self.books.values():
            b.quality = "Disconnected"