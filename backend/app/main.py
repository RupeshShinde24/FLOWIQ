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
from app.backtesting import BacktestingEngine
from app.analytics import OrderFlowEngine
from app.config import settings
from app.connectors.binance_derivatives import fetch_binance_derivatives_snapshot
from app.connectors.delta import DeltaExchangeConnector
from app.dom import DOMEngine
from app.footprint import FootprintEngine
from app.heatmap import HeatmapEngine
from app.historical_research import HistoricalResearchEngine
from app.liquidity import LiquidationEngine
from app.recorder import ParquetRecorder
from app.parquet_store import read_partition_group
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

global_derivatives_snapshot: dict[str, dict] = {}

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
def preload_historical_data(vp_engines, instruments, days=7, max_rows_per_instrument=50_000):
    """Warm volume profiles from a bounded sample of legacy files and event parts."""
    logger.info(
        "Pre-loading bounded historical Volume Profile data (last %s days, max %s rows/instrument)...",
        days, max_rows_per_instrument,
    )
    for sym in instruments:
        engine = vp_engines.get(sym)
        if engine is None:
            continue
        inst_dir = settings.PARQUET_DIR / "venue=delta" / f"instrument={sym}"
        date_dirs = sorted(inst_dir.glob("date=*"), reverse=True)[:max(1, int(days))]
        frame, diag = read_partition_group(
            date_dirs, "trades",
            ["price", "quantity", "side", "aggressor_source", "event_type"],
            max_rows=max_rows_per_instrument, max_files=2_000,
        )
        if frame.is_empty():
            logger.info("%s: no historical trade data found for Volume Profile warm-up", sym)
            continue
        if "event_type" in frame.columns:
            frame = frame.filter(pl.col("event_type") == "trade")
        engine.load_historical_data(frame)
        logger.info(
            "%s: preloaded %s rows from %s files (bounded Volume Profile warm-up)",
            sym, frame.height, diag["files_read"],
        )


# ---------------------------------------------------------------------------
# Binance derivatives polling
# ---------------------------------------------------------------------------
async def run_binance_derivatives_poll(interval_sec: float = 15.0):
    global global_derivatives_snapshot

    # Map Delta Exchange instruments to Binance USDⓈ-M symbols
    binance_symbol_map = {
        "BTCUSD": "BTCUSDT",
        "ETHUSD": "ETHUSDT",
        "SOLUSD": "SOLUSDT",
        "XRPUSD": "XRPUSDT",
        "BNBUSD": "BNBUSDT",
        "DOGEUSD": "DOGEUSDT",
        "AVAXUSD": "AVAXUSDT",
        "SUIUSD": "SUIUSDT",
    }

    while True:
        try:
            for sym in settings.DELTA_INSTRUMENTS:
                binance_symbol = binance_symbol_map.get(sym)

                if not binance_symbol:
                    logger.warning(
                        "No Binance symbol mapping found for %s",
                        sym,
                    )
                    continue

                try:
                    snapshot = await fetch_binance_derivatives_snapshot(
                        binance_symbol
                    )

                    if snapshot is None:
                        continue

                    global_derivatives_snapshot[sym] = snapshot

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
                    logger.exception(
                        "Binance derivatives polling failed for %s (%s)",
                        sym,
                        binance_symbol,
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

                    # Persist the reconstructed full book alongside the normalized event.
                    # Trade events retain the existing recorder path unchanged.
                    book_for_recording = (
                        conn.books.get(sym) if ev.event_type == "depth_update" else None
                    )
                    recorder.record(ev, order_book=book_for_recording)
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
                            derivatives_data=global_derivatives_snapshot.get(sym),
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
        logger.info("Closing Parquet recorder and flushing pending immutable parts...")
        try:
            if not recorder.close(timeout=60.0):
                logger.error("Parquet recorder did not confirm a clean shutdown")
        except Exception:
            logger.exception("Recorder shutdown failed")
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
    trades, read_diag = read_partition_group(
        date_dirs, "trades",
        ["exchange_timestamp", "price", "quantity", "event_type"],
        max_rows=500_000, max_files=2_000,
    )
    if trades.is_empty():
        return {
            "status": "waiting",
            "instrument": sym,
            "timeframe": timeframe,
            "interval_ms": interval_ms,
            "count": 0,
            "candles": [],
            "message": "No recorded trade rows were found in the scanned history",
        }

    if "event_type" in trades.columns:
        trades = trades.filter(pl.col("event_type") == "trade")
    trades = trades.with_columns(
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


@app.get("/api/history/research/{instrument}")
async def get_historical_research(
    instrument: str,
    days: int = Query(default=7, ge=1, le=365),
    footprint_bars: int = Query(default=120, ge=1, le=1000),
):
    """Return trade-derived historical research; historical DOM is not inferred."""
    sym = instrument.upper()
    if sym not in {"BTCUSD", "ETHUSD", "SOLUSD"}:
        raise HTTPException(status_code=404, detail=f"Unknown instrument: {sym}")

    engine = HistoricalResearchEngine(settings.PARQUET_DIR)
    try:
        return engine.build(sym, days=days, footprint_bars=footprint_bars)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        logger.exception("Historical research failed for %s", sym)
        raise HTTPException(status_code=500, detail="Historical research could not be generated") from exc


@app.api_route("/api/backtest/{instrument}", methods=["GET", "POST"])
async def run_strategy_backtest(
    instrument: str,
    days: int = Query(default=7, ge=1, le=365),
    fee_bps: float = Query(default=0.0, ge=0.0, le=1000.0),
    slippage_bps: float = Query(default=0.0, ge=0.0, le=1000.0),
):
    """Replay the live Macro-Aware strategy over recorded trades and full DOM."""
    sym = instrument.upper()
    if sym not in {item.upper() for item in settings.DELTA_INSTRUMENTS}:
        raise HTTPException(status_code=404, detail=f"Unknown instrument: {sym}")

    engine = BacktestingEngine(settings.PARQUET_DIR)
    try:
        result = await asyncio.to_thread(
            engine.run,
            sym,
            days,
            fee_bps,
            slippage_bps,
        )
        # Also publish the completed result to connected instrument WebSocket clients.
        await manager.broadcast(
            sym,
            {"type": "backtest_result", "data": result},
        )
        return result
    except Exception as exc:
        logger.exception("Strategy backtest failed for %s", sym)
        raise HTTPException(
            status_code=500,
            detail="Strategy backtest could not be completed",
        ) from exc


@app.get("/api/intelligence/{instrument}")
async def get_market_intelligence(instrument: str):
    sym = instrument.upper()
    return await ai_engine.analyze_market(
        instrument=sym,
        mid_price=global_latest_mid_price.get(sym),
        cvd_data=global_latest_cvd.get(sym),
        dom_data=global_latest_dom.get(sym),
        derivatives_data=global_derivatives_snapshot.get(sym),
        liquidation_data=global_latest_liquidation.get(sym),
        signal_data=global_latest_signal.get(sym),
    )


@app.get("/api/history/profile/{instrument}")
async def get_historical_profile(instrument: str, days: int = 7):
    """Return historical volume-at-price with recorded aggressor-side volume."""
    sym = instrument.upper()
    if sym not in {item.upper() for item in settings.DELTA_INSTRUMENTS}:
        raise HTTPException(status_code=404, detail=f"Unknown instrument: {sym}")

    days = max(1, min(int(days), 365))
    validation = _compute_validation_stats(sym)
    inst_dir = settings.PARQUET_DIR / "venue=delta" / f"instrument={sym}"

    if not inst_dir.exists():
        return {
            "status": "error", "instrument": sym, "days_scanned": 0,
            "poc": None, "vah": None, "val": None, "total_volume": 0.0,
            "buy_volume": 0.0, "sell_volume": 0.0,
            "unknown_side_volume": 0.0, "levels": [],
            "validation": validation, "message": "No data found for this instrument",
        }

    date_dirs = sorted(inst_dir.glob("date=*"), reverse=True)[:days]
    trades, read_diag = read_partition_group(
        date_dirs, "trades",
        ["event_type", "price", "quantity", "side", "aggressor_source"],
        max_rows=500_000, max_files=2_000,
    )
    if trades.is_empty():
        return {
            "status": "error", "instrument": sym, "days_scanned": len(date_dirs),
            "poc": None, "vah": None, "val": None, "total_volume": 0.0,
            "buy_volume": 0.0, "sell_volume": 0.0,
            "unknown_side_volume": 0.0, "levels": [],
            "validation": validation, "message": "No trade data found",
        }

    if "event_type" in trades.columns:
        trades = trades.filter(pl.col("event_type") == "trade")

    trades = trades.with_columns(
        pl.col("price").cast(pl.Float64, strict=False),
        pl.col("quantity").cast(pl.Float64, strict=False),
    ).filter(
        pl.col("price").is_finite() & (pl.col("price") > 0)
        & pl.col("quantity").is_finite() & (pl.col("quantity") > 0)
    )

    if trades.is_empty():
        return {
            "status": "waiting", "instrument": sym, "days_scanned": len(date_dirs),
            "poc": None, "vah": None, "val": None, "total_volume": 0.0,
            "buy_volume": 0.0, "sell_volume": 0.0,
            "unknown_side_volume": 0.0, "levels": [],
            "validation": validation, "message": "No valid historical trades found",
        }

    # Preserve the existing whole-unit price bucketing used by this endpoint.
    # Instrument-specific tick-size bucketing can be introduced once contract
    # metadata is wired into settings; no tick size is guessed here.
    trades = trades.with_columns(pl.col("price").round(0).alias("price_level"))
    if "side" not in trades.columns:
        trades = trades.with_columns(pl.lit("unknown").alias("side"))

    # Directional volume is trusted only when the recorder retained the
    # exchange-confirmed aggressor classification. Older rows without source
    # metadata remain in total volume but are not assigned a direction.
    if "aggressor_source" in trades.columns:
        trusted_side = pl.col("aggressor_source") == "exchange_confirmed"
    else:
        trusted_side = pl.lit(False)

    is_buy = trusted_side & (pl.col("side") == "buy")
    is_sell = trusted_side & (pl.col("side") == "sell")
    is_unknown = ~(is_buy | is_sell)

    profile = trades.group_by("price_level").agg(
        pl.col("quantity").sum().alias("total_volume"),
        pl.when(is_buy).then(pl.col("quantity")).otherwise(0.0).sum().alias("buy_volume"),
        pl.when(is_sell).then(pl.col("quantity")).otherwise(0.0).sum().alias("sell_volume"),
        pl.when(is_unknown).then(pl.col("quantity")).otherwise(0.0).sum().alias("unknown_side_volume"),
    ).sort("price_level")

    rows = list(profile.iter_rows(named=True))
    total_volume = sum(float(row["total_volume"] or 0.0) for row in rows)
    buy_volume = sum(float(row["buy_volume"] or 0.0) for row in rows)
    sell_volume = sum(float(row["sell_volume"] or 0.0) for row in rows)
    unknown_volume = sum(float(row["unknown_side_volume"] or 0.0) for row in rows)

    # Calculate the 70% value area by expanding outward from the POC,
    # choosing the adjacent price level with greater volume at each step.
    levels = [
        {
            "price": float(row["price_level"]),
            "volume": round(float(row["total_volume"]), 8),
            "buy_volume": round(float(row["buy_volume"]), 8),
            "sell_volume": round(float(row["sell_volume"]), 8),
            "delta": round(float(row["buy_volume"] - row["sell_volume"]), 8),
            "unknown_side_volume": round(float(row["unknown_side_volume"]), 8),
        }
        for row in rows
    ]

    if levels:
        poc_index = max(range(len(levels)), key=lambda idx: levels[idx]["volume"])
        lower_index = upper_index = poc_index
        covered = levels[poc_index]["volume"]
        target = total_volume * 0.70
        while covered < target and (lower_index > 0 or upper_index < len(levels) - 1):
            below = levels[lower_index - 1]["volume"] if lower_index > 0 else -1.0
            above = levels[upper_index + 1]["volume"] if upper_index < len(levels) - 1 else -1.0
            if above >= below:
                upper_index += 1
                covered += levels[upper_index]["volume"]
            else:
                lower_index -= 1
                covered += levels[lower_index]["volume"]
        poc = levels[poc_index]["price"]
        vah = levels[upper_index]["price"]
        val = levels[lower_index]["price"]
    else:
        poc = vah = val = None

    return {
        "status": "ok" if levels else "waiting",
        "instrument": sym,
        "days_scanned": len(date_dirs),
        "poc": poc,
        "vah": vah,
        "val": val,
        "total_volume": round(total_volume, 8),
        "buy_volume": round(buy_volume, 8),
        "sell_volume": round(sell_volume, 8),
        "unknown_side_volume": round(unknown_volume, 8),
        "classified_volume": round(buy_volume + sell_volume, 8),
        "levels": levels,
        "validation": validation,
        "source": "recorded_exchange_trades",
        "price_bucket_size": 1.0,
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

    if sym in global_derivatives_snapshot:
        initial_messages.append(
            {
                "type": "derivatives",
                "data": global_derivatives_snapshot[sym],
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
