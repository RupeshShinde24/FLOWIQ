import logging
from datetime import datetime, timezone
from typing import Any

import polars as pl
from app.config import settings
from app.normalization import MarketEvent

logger = logging.getLogger(__name__)

class ParquetRecorder:
    """
    Buffers MarketEvents in memory and writes them to Parquet files.
    Partitioned by: venue / instrument / date (Phase 13.2)
    """
    def __init__(self, flush_interval_sec: int = 10):
        self.flush_interval = flush_interval_sec
        self.buffers: dict[str, list[dict[str, Any]]] = {}
        self._last_flush = datetime.now(timezone.utc).timestamp()

    def record(self, event: MarketEvent) -> None:
        """Add an event to the in-memory buffer."""
        event_group = "trades" if event.event_type == "trade" else "depth"
        
        date_str = datetime.fromtimestamp(event.exchange_timestamp / 1000, tz=timezone.utc).strftime("%Y-%m-%d")
        key = f"{event.venue}|{event.instrument}|{date_str}|{event_group}"
        
        if key not in self.buffers:
            self.buffers[key] = []
            
        self.buffers[key].append(event.model_dump())
        self._check_flush()

    def _check_flush(self) -> None:
        now = datetime.now(timezone.utc).timestamp()
        if now - self._last_flush >= self.flush_interval:
            self.flush()
            self._last_flush = now

    def flush(self) -> None:
        """Write all buffered events to disk using Polars."""
        if not self.buffers:
            return

        # Define strict schema for Polars to prevent any type mismatches on append
        strict_schema = {
            'venue': pl.Utf8,
            'instrument': pl.Utf8,
            'event_type': pl.Utf8,
            'exchange_timestamp': pl.Int64,
            'receive_timestamp': pl.Int64,
            'sequence_id': pl.Int64,
            'price': pl.Float64,
            'quantity': pl.Float64,
            'side': pl.Utf8,
            'aggressor_source': pl.Utf8,
            'source': pl.Utf8,
        }

        for key, events in self.buffers.items():
            if not events:
                continue
                
            venue, instrument, date_str, group = key.split("|")
            
            out_dir = settings.PARQUET_DIR / f"venue={venue}" / f"instrument={instrument}" / f"date={date_str}"
            out_dir.mkdir(parents=True, exist_ok=True)
            
            file_path = out_dir / f"{group}.parquet"
            
            try:
                # Create DataFrame and force strict schema
                new_df = pl.DataFrame(events).cast(strict_schema)
                
                # Append if exists
                if file_path.exists():
                    existing_df = pl.read_parquet(file_path).cast(strict_schema)
                    combined = pl.concat([existing_df, new_df])
                    combined.write_parquet(file_path, compression="snappy")
                else:
                    new_df.write_parquet(file_path, compression="snappy")
                    
                logger.info(f"Flushed {len(events)} {group} events to {file_path}")
                
            except Exception as e:
                logger.error(f"Failed to write to {file_path}: {e}")
                
        # Clear buffers after writing
        self.buffers.clear()