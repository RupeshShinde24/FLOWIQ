import asyncio
import logging
import time
from contextlib import asynccontextmanager

import polars as pl
from fastapi import FastAPI, HTTPException, Query, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles

from app.ai import GeminiIntelligenceEngine
from app.analytics import OrderFlowEngine
from app.config import settings
from app.connectors.binance_derivatives import fetch_binance_derivatives_snapshot
from app.connectors.delta import DeltaExchangeConnector
from app.dom import DOMEngine
from app.footprint import FootprintEngine
from app.heatmap import HeatmapEngine
from app.liquidity import LiquidationEngine
from app.recorder import ParquetRecorder
from app.signal_engine import SignalEngine
from app.volume_profile import VolumeProfileEngine


logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
)
logger = logging.getLogger(__name__)


# ---------------------------------------------------------------------------
# Shared application state
# ---------------------------------------------------------------------------
global_vp_engines = {}
global_signal_engines = {}
global_liquidation_engines = {}

global_latest_liquidation = {}
global_latest_cvd = {}
global_latest_dom = {}
global_latest_mid_price = {}
global_latest_signal = {}
global_heatmap_engines = {}

global_derivatives_snapshot = None

ai_engine = GeminiIntelligenceEngine()


# ---------------------------------------------------------------------------
# WebSocket connection manager
# ---------------------------------------------------------------------------
class ConnectionManager:
    def __init__(self):
        self.active_connections: dict[str, list[WebSocket]] = {}

    async def connect(self, websocket: WebSocket, instrument: str):
        await websocket.accept()
        self.active_connections.setdefault(instrument, []).append(websocket)
        logger.info("New WebSocket connection for %s", instrument)

    def disconnect(self, websocket: WebSocket, instrument: str):
        connections = self.active_connections.get(instrument)
        if connections and websocket in connections:
            connections.remove(websocket)
            if not connections:
                self.active_connections.pop(instrument, None)
        logger.info("WebSocket disconnected for %s", instrument)

    async def broadcast(self, instrument: str, message: dict):
        connections = self.active_connections.get(instrument)
        if not connections:
            return

        stale_connections = []
        for connection in list(connections):
            try:
                await connection.send_json(message)
            except Exception as exc:
                logger.debug(
                    "Removing stale WebSocket for %s: %s",
                    instrument,
                    exc,
                )
                stale_connections.append(connection)

        for connection in stale_connections:
            self.disconnect(connection, instrument)


manager = ConnectionManager()


# ---------------------------------------------------------------------------
# Historical volume-profile preload
# ---------------------------------------------------------------------------
def preload_historical_data(vp_engines, instruments, days=7):
    logger.info(
        "Pre-loading historical Volume Profile data for the last %s days...",
        days,
    )
    parquet_dir = settings.PARQUET_DIR

    for sym in instruments:
        engine = vp_engines.get(sym)
        if engine is None:
            continue

        inst_dir = parquet_dir / "venue=delta" / f"instrument={sym}"
        if not inst_dir.exists():
            logger.info("%s: No historical parquet directory found yet.", sym)
            continue

        date_dirs = sorted(inst_dir.glob("date=*"), reverse=True)[:days]
        dfs = []

        for date_dir in date_dirs:
            trades_file = date_dir / "trades.parquet"
            if not trades_file.exists():
                continue
            try:
                df = pl.read_parquet(
                    trades_file,
                    columns=["price", "quantity"],
                )
                if not df.is_empty():
                    dfs.append(df)
            except Exception as exc:
                logger.warning("Failed to read %s: %s", trades_file, exc)

        if not dfs:
            logger.info("%s: No historical trade data found yet.", sym)
            continue

        combined = pl.concat(dfs, how="vertical_relaxed")
        grouped = (
            combined.with_columns(
                pl.col("price").round(0).alias("price")
            )
            .group_by("price")
            .agg(pl.col("quantity").sum().alias("quantity"))
        )
        engine.load_historical_data(grouped)


# ---------------------------------------------------------------------------
# Binance derivatives polling
# ---------------------------------------------------------------------------
async def run_binance_derivatives_poll(interval_sec: float = 15.0):
    global global_derivatives_snapshot

    while True:
        try:
            snapshot = await fetch_binance_derivatives_snapshot("BTCUSDT")
            global_derivatives_snapshot = snapshot

            for sym in settings.DELTA_INSTRUMENTS:
                await manager.broadcast(
                    sym,
                    {
                        "type": "derivatives",
                        "data": snapshot,
                    },
                )

        except asyncio.CancelledError:
            raise
        except Exception:
            logger.exception("Binance derivatives poll error")

        await asyncio.sleep(interval_sec)


# ---------------------------------------------------------------------------
# Main market-data pipeline
# ---------------------------------------------------------------------------
async def run_market_data_stream():
    global global_vp_engines
    global global_signal_engines
    global global_liquidation_engines
    global global_latest_liquidation
    global global_latest_cvd
    global global_latest_dom
    global global_latest_mid_price
    global global_latest_signal
    global global_heatmap_engines

    instruments = list(settings.DELTA_INSTRUMENTS)
    conn = DeltaExchangeConnector(instruments=instruments)
    recorder = ParquetRecorder(flush_interval_sec=15)

    dom_engines = {
        sym: DOMEngine(instrument=sym, default_depth=20)
        for sym in instruments
    }
    of_engines = {
        sym: OrderFlowEngine(instrument=sym)
        for sym in instruments
    }
    footprints = {
        sym: FootprintEngine(instrument=sym, interval_sec=5)
        for sym in instruments
    }
    # One-second buckets × 3,600 entries = approximately one hour of history.
    # Exchange timestamps are used for both book and trade events so that
    # executed prints align with the correct depth snapshot bucket.
    heatmaps = {
        sym: HeatmapEngine(
            instrument=sym,
            bucket_size_ms=1000,
            max_history=3600,
            max_trades_per_bucket=1000,
        )
        for sym in instruments
    }
    global_heatmap_engines = heatmaps

    global_vp_engines = {
        sym: VolumeProfileEngine(instrument=sym, value_area_pct=0.70)
        for sym in instruments
    }
    global_signal_engines = {
        sym: SignalEngine(instrument=sym)
        for sym in instruments
    }
    global_liquidation_engines = {
        sym: LiquidationEngine(instrument=sym)
        for sym in instruments
    }

    vp_engines = global_vp_engines
    signal_engines = global_signal_engines
    liq_engines = global_liquidation_engines

    last_signal_payloads = {sym: None for sym in instruments}
    last_history_len = {sym: 0 for sym in instruments}
    last_dom_broadcast = {sym: 0.0 for sym in instruments}
    last_vp_broadcast = {sym: 0.0 for sym in instruments}
    last_liq_broadcast = {sym: 0.0 for sym in instruments}

    latest_dom_data = {sym: None for sym in instruments}
    latest_mid_price = {sym: None for sym in instruments}

    preload_historical_data(vp_engines, instruments, days=7)

    retry_delay = 1.0
    max_retry_delay = 30.0
    try:
        while True:
            try:
                # Each connection starts with fresh Delta books and a new sequence baseline.
                await conn.connect()
                logger.info("Delta market-data stream connected for %s", instruments)
                retry_delay = 1.0

                async for ev in conn.stream_events():
                    sym = ev.instrument
                    if sym not in heatmaps:
                        logger.debug("Ignoring event for unconfigured instrument %s", sym)
                        continue

                    recorder.record(ev)
                    now = time.time()

                    # ---------------------------------------------------------------
                    # Order-book depth update
                    # ---------------------------------------------------------------
                    if ev.event_type == "depth_update":
                        book = conn.books[sym]

                        dom_data = dom_engines[sym].generate_dom(book)
                        latest_dom_data[sym] = dom_data
                        global_latest_dom[sym] = dom_data

                        if isinstance(dom_data, dict):
                            mid = dom_data.get("mid_price")
                            if mid is not None:
                                try:
                                    mid = float(mid)
                                    if mid > 0:
                                        latest_mid_price[sym] = mid
                                        global_latest_mid_price[sym] = mid
                                except (TypeError, ValueError):
                                    pass

                        if now - last_dom_broadcast[sym] >= 0.1:
                            await manager.broadcast(
                                sym,
                                {
                                    "type": "dom",
                                    "data": dom_data,
                                },
                            )
                            last_dom_broadcast[sym] = now

                        # Emits the completed one-second exchange-time bucket.
                        # Both book snapshots and executed trades use exchange time,
                        # keeping the DOM heatmap and genuine trade bubbles aligned.
                        completed_bucket = heatmaps[sym].record_book(
                            book,
                            ev.exchange_timestamp,
                        )
                        if completed_bucket:
                            await manager.broadcast(
                                sym,
                                {
                                    "type": "heatmap",
                                    "data": completed_bucket,
                                },
                            )

                    # ---------------------------------------------------------------
                    # Executed trade update
                    # ---------------------------------------------------------------
                    elif ev.event_type == "trade":
                        # IMPORTANT: retain the actual exchange execution before the
                        # frontend receives it. Side is the normalized aggressor side
                        # supplied by the connector, not inferred from DOM totals.
                        heatmaps[sym].record_trade(ev)
                        of_engines[sym].process_trade(ev)

                        if ev.price is not None:
                            try:
                                trade_price = float(ev.price)
                                if trade_price > 0:
                                    latest_mid_price[sym] = trade_price
                                    global_latest_mid_price[sym] = trade_price
                            except (TypeError, ValueError):
                                pass

                        await manager.broadcast(
                            sym,
                            {
                                "type": "raw_trade",
                                "data": {
                                    "price": ev.price,
                                    "quantity": ev.quantity,
                                    "side": ev.side,
                                    "timestamp": ev.exchange_timestamp,
                                    "aggressor_source": getattr(
                                        ev,
                                        "aggressor_source",
                                        None,
                                    ),
                                },
                            },
                        )

                        cvd_data = of_engines[sym].get_cvd_status(
                            ev.exchange_timestamp
                        )
                        global_latest_cvd[sym] = cvd_data
                        await manager.broadcast(
                            sym,
                            {
                                "type": "cvd",
                                "data": cvd_data,
                            },
                        )

                        completed_candle = footprints[sym].process_trade(ev)
                        live_footprint = footprints[sym]._build_candle()

                        if live_footprint.get("total_volume", 0) > 0:
                            await manager.broadcast(
                                sym,
                                {
                                    "type": "footprint",
                                    "data": live_footprint,
                                },
                            )

                        vp_engines[sym].process_trade(ev)
                        if now - last_vp_broadcast[sym] >= 0.5:
                            vp_data = vp_engines[sym].get_profile_data()
                            await manager.broadcast(
                                sym,
                                {
                                    "type": "volume_profile",
                                    "data": vp_data,
                                },
                            )
                            last_vp_broadcast[sym] = now

                        if completed_candle:
                            await manager.broadcast(
                                sym,
                                {
                                    "type": "candle",
                                    "data": completed_candle,
                                },
                            )

                    # ---------------------------------------------------------------
                    # Liquidation intelligence (throttled to one update per second)
                    # ---------------------------------------------------------------
                    if now - last_liq_broadcast[sym] >= 1.0:
                        liq_data = liq_engines[sym].estimate_zones(
                            mid_price=latest_mid_price[sym],
                            dom_data=latest_dom_data[sym],
                            derivatives_data=global_derivatives_snapshot,
                            timestamp_ms=ev.exchange_timestamp,
                        )
                        global_latest_liquidation[sym] = liq_data
                        await manager.broadcast(
                            sym,
                            {
                                "type": "liquidation",
                                "data": liq_data,
                            },
                        )
                        last_liq_broadcast[sym] = now

                    # ---------------------------------------------------------------
                    # Signal engine and daily signal history
                    # ---------------------------------------------------------------
                    current_cvd_data = of_engines[sym].get_cvd_status(
                        ev.exchange_timestamp
                    )
                    global_latest_cvd[sym] = current_cvd_data

                    signal = signal_engines[sym].evaluate(
                        book=conn.books[sym],
                        cvd_data=current_cvd_data,
                        timestamp_ms=ev.exchange_timestamp,
                    )
                    global_latest_signal[sym] = signal

                    if signal != last_signal_payloads[sym]:
                        last_signal_payloads[sym] = signal
                        await manager.broadcast(
                            sym,
                            {
                                "type": "signal",
                                "data": signal,
                            },
                        )

                    current_history = signal_engines[sym].today_history
                    if len(current_history) != last_history_len[sym]:
                        last_history_len[sym] = len(current_history)
                        await manager.broadcast(
                            sym,
                            {
                                "type": "signal_history",
                                "data": current_history,
                            },
                        )

            except asyncio.CancelledError:
                raise
            except Exception as exc:
                logger.exception("Delta market-data stream interrupted: %s", exc)
                try:
                    await conn.disconnect()
                except Exception:
                    logger.exception("Error while closing interrupted Delta connection")
                logger.warning("Retrying Delta connection in %.1f seconds", retry_delay)
                await asyncio.sleep(retry_delay)
                retry_delay = min(retry_delay * 2.0, max_retry_delay)
    finally:
        logger.info("Flushing recorder to disk before shutdown...")
        try:
            recorder.flush()
        except Exception:
            logger.exception("Recorder flush failed")
        try:
            await conn.disconnect()
        except Exception:
            logger.exception("Delta connector disconnect failed")


# ---------------------------------------------------------------------------
# FastAPI lifespan
# ---------------------------------------------------------------------------
@asynccontextmanager
async def lifespan(app: FastAPI):
    logger.info("Starting Market Data Background Tasks...")
    market_task = asyncio.create_task(
        run_market_data_stream(),
        name="delta-market-data",
    )
    derivatives_task = asyncio.create_task(
        run_binance_derivatives_poll(),
        name="binance-derivatives",
    )

    try:
        yield
    finally:
        logger.info("Shutting down background tasks...")
        tasks = (market_task, derivatives_task)
        for task in tasks:
            task.cancel()

        results = await asyncio.gather(*tasks, return_exceptions=True)
        for task, result in zip(tasks, results):
            if isinstance(result, Exception) and not isinstance(
                result,
                asyncio.CancelledError,
            ):
                logger.error(
                    "Background task %s stopped with an error: %s",
                    task.get_name(),
                    result,
                )


app = FastAPI(title=settings.APP_NAME, lifespan=lifespan)

app.add_middleware(
    CORSMiddleware,
    allow_origins=[
        "http://localhost:5173",
        "http://127.0.0.1:5173",
    ],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


# ---------------------------------------------------------------------------
# API helpers and endpoints
# ---------------------------------------------------------------------------
def _compute_validation_stats(sym: str) -> dict:
    engine = global_signal_engines.get(sym)
    history = getattr(engine, "today_history", None) or []

    wins = sum(
        1
        for item in history
        if isinstance(item, dict) and item.get("status") == "WIN"
    )
    losses = sum(
        1
        for item in history
        if isinstance(item, dict) and item.get("status") == "LOSS"
    )
    total = wins + losses
    win_rate = round((wins / total) * 100.0, 1) if total else None

    return {
        "total_signals": total,
        "wins": wins,
        "losses": losses,
        "win_rate": win_rate,
    }


@app.get("/health")
async def health_check():
    return {
        "status": "ok",
        "app": settings.APP_NAME,
    }


@app.get("/api/history/heatmap/{instrument}")
async def get_heatmap_history(instrument: str, count: int = 3600):
    """Return recent synchronized order-book/trade buckets for chart hydration."""
    sym = instrument.upper()
    requested_count = max(1, min(int(count), 3600))
    engine = global_heatmap_engines.get(sym)
    if engine is None:
        return {
            "status": "waiting",
            "instrument": sym,
            "bucket_interval_ms": 1000,
            "retention_buckets": 3600,
            "count": 0,
            "buckets": [],
            "message": "Heatmap history is not available yet for this instrument",
        }

    buckets = engine.get_latest_buckets(requested_count)
    return {
        "status": "ok",
        "instrument": sym,
        "bucket_interval_ms": 1000,
        "retention_buckets": 3600,
        "count": len(buckets),
        "buckets": buckets,
    }


@app.get("/api/history/candles/{instrument}")
async def get_historical_candles(
    instrument: str,
    timeframe: str = Query(default="1m", pattern="^(1m|5m|15m|1h)$"),
    limit: int = Query(default=500, ge=1, le=2000),
):
    """Build OHLCV candles from recorded exchange trades (not order-book depth)."""
    sym = instrument.upper()
    if sym not in {item.upper() for item in settings.DELTA_INSTRUMENTS}:
        raise HTTPException(status_code=404, detail=f"Unknown instrument: {sym}")

    interval_ms = {
        "1m": 60_000,
        "5m": 300_000,
        "15m": 900_000,
        "1h": 3_600_000,
    }[timeframe]

    inst_dir = settings.PARQUET_DIR / "venue=delta" / f"instrument={sym}"
    if not inst_dir.exists():
        return {
            "status": "waiting",
            "instrument": sym,
            "timeframe": timeframe,
            "interval_ms": interval_ms,
            "count": 0,
            "candles": [],
            "message": "No recorded trade history is available yet",
        }

    # A 30-day scan gives the 1-minute endpoint enough headroom for its
    # maximum response size while keeping disk reads bounded.
    date_dirs = sorted(inst_dir.glob("date=*"), reverse=True)[:30]
    frames = []
    for date_dir in date_dirs:
        trades_file = date_dir / "trades.parquet"
        if not trades_file.exists():
            continue
        try:
            frame = pl.read_parquet(
                trades_file,
                columns=["exchange_timestamp", "price", "quantity"],
            )
            if not frame.is_empty():
                frames.append(frame)
        except Exception as exc:
            logger.warning("Unable to read historical trades from %s: %s", trades_file, exc)

    if not frames:
        return {
            "status": "waiting",
            "instrument": sym,
            "timeframe": timeframe,
            "interval_ms": interval_ms,
            "count": 0,
            "candles": [],
            "message": "No recorded trade rows were found in the scanned history",
        }

    trades = pl.concat(frames, how="vertical_relaxed").with_columns(
        pl.col("exchange_timestamp").cast(pl.Int64, strict=False),
        pl.col("price").cast(pl.Float64, strict=False),
        pl.col("quantity").cast(pl.Float64, strict=False),
    ).filter(
        (pl.col("exchange_timestamp") > 0)
        & pl.col("price").is_finite()
        & (pl.col("price") > 0)
        & pl.col("quantity").is_finite()
        & (pl.col("quantity") > 0)
    )

    if trades.is_empty():
        return {
            "status": "waiting",
            "instrument": sym,
            "timeframe": timeframe,
            "interval_ms": interval_ms,
            "count": 0,
            "candles": [],
            "message": "No valid recorded trades were found",
        }

    # Bucket exchange timestamps in milliseconds. Sorting before aggregation
    # guarantees open/close follow exchange event time, not file row order.
    aggregated = (
        trades.with_columns(
            (
                (pl.col("exchange_timestamp") // interval_ms) * interval_ms
            ).alias("timestamp")
        )
        .sort(["timestamp", "exchange_timestamp"])
        .group_by("timestamp", maintain_order=True)
        .agg(
            pl.col("price").first().alias("open"),
            pl.col("price").max().alias("high"),
            pl.col("price").min().alias("low"),
            pl.col("price").last().alias("close"),
            pl.col("quantity").sum().alias("volume"),
            pl.len().alias("trade_count"),
        )
        .sort("timestamp")
        .tail(limit)
    )

    candles = [
        {
            "timestamp": int(row["timestamp"]),
            "open": float(row["open"]),
            "high": float(row["high"]),
            "low": float(row["low"]),
            "close": float(row["close"]),
            "volume": float(row["volume"]),
            "trade_count": int(row["trade_count"]),
        }
        for row in aggregated.iter_rows(named=True)
    ]

    return {
        "status": "ok" if candles else "waiting",
        "instrument": sym,
        "timeframe": timeframe,
        "interval_ms": interval_ms,
        "count": len(candles),
        "candles": candles,
        "source": "recorded_exchange_trades",
        "timestamp_unit": "milliseconds",
    }


@app.get("/api/intelligence/{instrument}")
async def get_market_intelligence(instrument: str):
    sym = instrument.upper()
    return await ai_engine.analyze_market(
        instrument=sym,
        mid_price=global_latest_mid_price.get(sym),
        cvd_data=global_latest_cvd.get(sym),
        dom_data=global_latest_dom.get(sym),
        derivatives_data=global_derivatives_snapshot,
        liquidation_data=global_latest_liquidation.get(sym),
        signal_data=global_latest_signal.get(sym),
    )


@app.get("/api/history/profile/{instrument}")
async def get_historical_profile(instrument: str, days: int = 7):
    sym = instrument.upper()
    days = max(1, min(int(days), 365))
    validation = _compute_validation_stats(sym)

    parquet_dir = settings.PARQUET_DIR
    inst_dir = parquet_dir / "venue=delta" / f"instrument={sym}"

    if not inst_dir.exists():
        return {
            "status": "error",
            "instrument": sym,
            "days_scanned": days,
            "poc": None,
            "total_volume": 0.0,
            "levels": [],
            "validation": validation,
            "message": "No data found for this instrument",
        }

    date_dirs = sorted(
        inst_dir.glob("date=*"),
        reverse=True,
    )[:days]

    if not date_dirs:
        return {
            "status": "error",
            "instrument": sym,
            "days_scanned": 0,
            "poc": None,
            "total_volume": 0.0,
            "levels": [],
            "validation": validation,
            "message": "No historical data found",
        }

    dfs = []
    for date_dir in date_dirs:
        trades_file = date_dir / "trades.parquet"
        if not trades_file.exists():
            continue
        try:
            df = pl.read_parquet(
                trades_file,
                columns=["price", "quantity"],
            )
            if not df.is_empty():
                dfs.append(df)
        except Exception as exc:
            logger.warning("Failed to read %s: %s", trades_file, exc)

    if not dfs:
        return {
            "status": "error",
            "instrument": sym,
            "days_scanned": len(date_dirs),
            "poc": None,
            "total_volume": 0.0,
            "levels": [],
            "validation": validation,
            "message": "No trade data found",
        }

    combined_df = pl.concat(dfs, how="vertical_relaxed")
    profile = (
        combined_df.with_columns(
            pl.col("price").round(0).alias("price_level")
        )
        .group_by("price_level")
        .agg(pl.col("quantity").sum().alias("total_volume"))
        .sort("price_level", descending=True)
    )

    levels = [
        {
            "price": row["price_level"],
            "volume": round(row["total_volume"], 4),
            "buy_volume": 0.0,
            "sell_volume": 0.0,
        }
        for row in profile.iter_rows(named=True)
    ]

    poc = (
        max(levels, key=lambda item: item["volume"])["price"]
        if levels
        else None
    )
    total_volume = round(
        sum(level["volume"] for level in levels),
        4,
    )

    return {
        "status": "ok",
        "instrument": sym,
        "days_scanned": len(date_dirs),
        "poc": poc,
        "total_volume": total_volume,
        "levels": levels,
        "validation": validation,
    }


# ---------------------------------------------------------------------------
# Instrument WebSocket
# ---------------------------------------------------------------------------
@app.websocket("/ws/{instrument}")
async def websocket_endpoint(
    websocket: WebSocket,
    instrument: str,
):
    sym = instrument.upper()
    await manager.connect(websocket, sym)

    # Hydrate a newly connected dashboard with the latest known state.
    initial_messages = []

    if sym in global_vp_engines:
        vp_data = global_vp_engines[sym].get_profile_data()
        if isinstance(vp_data, dict) and vp_data.get("status") == "ok":
            initial_messages.append(
                {"type": "volume_profile", "data": vp_data}
            )

    if sym in global_signal_engines:
        history = global_signal_engines[sym].today_history
        if history:
            initial_messages.append(
                {"type": "signal_history", "data": history}
            )

    if sym in global_latest_dom:
        initial_messages.append(
            {"type": "dom", "data": global_latest_dom[sym]}
        )

    if sym in global_latest_cvd:
        initial_messages.append(
            {"type": "cvd", "data": global_latest_cvd[sym]}
        )

    if sym in global_latest_mid_price:
        initial_messages.append(
            {
                "type": "mid_price",
                "data": {"price": global_latest_mid_price[sym]},
            }
        )

    if sym in global_latest_signal:
        initial_messages.append(
            {"type": "signal", "data": global_latest_signal[sym]}
        )

    if global_derivatives_snapshot is not None:
        initial_messages.append(
            {
                "type": "derivatives",
                "data": global_derivatives_snapshot,
            }
        )

    if sym in global_latest_liquidation:
        initial_messages.append(
            {
                "type": "liquidation",
                "data": global_latest_liquidation[sym],
            }
        )

    try:
        for message in initial_messages:
            await websocket.send_json(message)

        while True:
            await websocket.receive_text()

    except WebSocketDisconnect:
        pass
    except Exception:
        logger.exception("WebSocket error for %s", sym)
    finally:
        manager.disconnect(websocket, sym)


# ---------------------------------------------------------------------------
# Serve the built frontend (desktop / packaged executable)
# ---------------------------------------------------------------------------
frontend_dist = settings.FRONTEND_DIST

if (frontend_dist / "assets").exists():
    app.mount(
        "/assets",
        StaticFiles(directory=frontend_dist / "assets"),
        name="assets",
    )


@app.get("/{full_path:path}")
async def serve_frontend(full_path: str):
    if (
        full_path.startswith("api/")
        or full_path.startswith("ws/")
        or full_path == "health"
    ):
        return {"error": "Not found"}

    index_file = frontend_dist / "index.html"
    if index_file.exists():
        return FileResponse(index_file)

    return {
        "error": f"Frontend build not found at {frontend_dist}"
    }
