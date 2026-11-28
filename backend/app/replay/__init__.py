import polars as pl
import logging
from typing import Iterator
from app.config import settings
from app.normalization import MarketEvent

logger = logging.getLogger(__name__)

class ReplayEngine:
    def __init__(self, instrument: str, date_str: str):
        self.instrument = instrument
        self.date_str = date_str
        # Path structure matches the recorder: venue=delta/instrument=BTCUSD/date=YYYY-MM-DD
        self.base_path = settings.PARQUET_DIR / "venue=delta" / f"instrument={instrument}" / f"date={date_str}"

    def stream_events(self) -> Iterator[MarketEvent]:
        """Yields historical events in strict chronological order."""
        if not self.base_path.exists():
            logger.error(f"No replay data found at {self.base_path}")
            return

        trades_file = self.base_path / "trades.parquet"
        depth_file = self.base_path / "depth.parquet"

        dfs = []
        if trades_file.exists():
            dfs.append(pl.read_parquet(trades_file))
        if depth_file.exists():
            dfs.append(pl.read_parquet(depth_file))

        if not dfs:
            logger.error(f"No parquet files found for {self.instrument} on {self.date_str}")
            return

        # Combine and sort by receive_timestamp
        df = pl.concat(dfs).sort("receive_timestamp")

        logger.info(f"Loaded {len(df)} events for replay of {self.instrument} on {self.date_str}.")

        for row in df.iter_rows(named=True):
            yield MarketEvent(
                venue=row["venue"],
                instrument=row["instrument"],
                event_type=row["event_type"],
                exchange_timestamp=row["exchange_timestamp"],
                receive_timestamp=row["receive_timestamp"],
                sequence_id=row["sequence_id"],
                price=row["price"],
                quantity=row["quantity"],
                side=row["side"],
                aggressor_source=row["aggressor_source"],
                source=row["source"]
            )