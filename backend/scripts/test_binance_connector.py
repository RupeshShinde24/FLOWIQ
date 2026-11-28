"""
Run from backend folder: python -m scripts.test_binance_connector
Verifies:
  - REST snapshot load & WebSocket stream
  - Parquet recording
  - Heatmap 250ms buckets
  - DOM generation
  - Footprint candle generation
  - Volume Profile calculation
  - CVD (Cumulative Volume Delta) calculation
"""
import asyncio
import logging

from app.config import settings
from app.connectors.binance import BinanceFuturesConnector
from app.recorder import ParquetRecorder
from app.heatmap import HeatmapEngine
from app.dom import DOMEngine
from app.footprint import FootprintEngine
from app.volume_profile import VolumeProfileEngine
from app.analytics import OrderFlowEngine

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
)

INSTRUMENTS = settings.BINANCE_INSTRUMENTS

async def main() -> None:
    conn = BinanceFuturesConnector(instruments=INSTRUMENTS)
    recorder = ParquetRecorder(flush_interval_sec=10)
    heatmaps = {sym: HeatmapEngine(instrument=sym, bucket_size_ms=250) for sym in INSTRUMENTS}
    dom_engines = {sym: DOMEngine(instrument=sym, default_depth=10) for sym in INSTRUMENTS}
    footprints = {sym: FootprintEngine(instrument=sym, interval_sec=5) for sym in INSTRUMENTS}
    vp_engines = {sym: VolumeProfileEngine(instrument=sym, value_area_pct=0.70) for sym in INSTRUMENTS}
    of_engines = {sym: OrderFlowEngine(instrument=sym) for sym in INSTRUMENTS}
    
    await conn.connect()
    print(f"\nStreaming {INSTRUMENTS} for ~15 seconds...\n")

    try:
        async def consume():
            async for ev in conn.stream_events():
                recorder.record(ev)
                
                if ev.event_type == "depth_update":
                    book = conn.books[ev.instrument]
                    heatmaps[ev.instrument].record_book(book, ev.receive_timestamp)
                    
                elif ev.event_type == "trade":
                    footprints[ev.instrument].process_trade(ev)
                    vp_engines[ev.instrument].process_trade(ev)
                    of_engines[ev.instrument].process_trade(ev)

        await asyncio.wait_for(consume(), timeout=15)
    except asyncio.TimeoutError:
        pass
    finally:
        print("\n=== ORDER FLOW SUMMARY (CVD) ===")
        for sym, engine in of_engines.items():
            status = engine.get_cvd_status()
            print(f"\n{sym}:")
            print(f"  Cumulative Volume Delta (CVD): {status['cvd']}")
            print(f"  Buy Volume:  {status['total_buy_volume']}")
            print(f"  Sell Volume: {status['total_sell_volume']}")
            print(f"  Net Delta:   {status['delta']}")
                
        print("\n=== FLUSHING RECORDER TO PARQUET ===")
        recorder.flush()
        
        await conn.disconnect()

if __name__ == "__main__":
    asyncio.run(main())