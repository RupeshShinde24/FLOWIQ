import logging
from collections import deque
from typing import Any

from app.normalization import MarketEvent

logger = logging.getLogger(__name__)


class OrderFlowEngine:
    """
    Order-flow calculations for one instrument.

    CVD:
        Cumulative classified buy volume - cumulative classified sell volume.

    Delta:
        Classified buy volume - classified sell volume in the current
        UTC one-minute bucket.

    All event timestamps are expected to be milliseconds since epoch.
    """

    DELTA_INTERVAL_MS = 60_000
    MAX_RECENT_TRADE_IDS = 100_000
    MINUTE_BUCKET_RETENTION = 120

    def __init__(self, instrument: str):
        self.instrument = instrument

        # Cumulative values since engine startup.
        self.cvd: float = 0.0
        self.total_buy_volume: float = 0.0
        self.total_sell_volume: float = 0.0

        # Per-minute volume buckets:
        # minute_start_ms -> {"buy": float, "sell": float}
        self.minute_buckets: dict[int, dict[str, float]] = {}

        self.latest_minute_start_ms: int = 0
        self.last_exchange_timestamp: int = 0

        self.unknown_side_count: int = 0
        self.processed_trade_count: int = 0
        self.duplicate_trade_count: int = 0

        # Bounded duplicate protection.
        self._recent_trade_ids: deque[Any] = deque()
        self._recent_trade_id_set: set[Any] = set()

    @staticmethod
    def _minute_start(timestamp_ms: int) -> int:
        return (timestamp_ms // 60_000) * 60_000

    def _is_duplicate(self, trade_id: Any) -> bool:
        if trade_id is None:
            return False

        try:
            hash(trade_id)
        except TypeError:
            return False

        if trade_id in self._recent_trade_id_set:
            self.duplicate_trade_count += 1
            return True

        self._recent_trade_ids.append(trade_id)
        self._recent_trade_id_set.add(trade_id)

        if len(self._recent_trade_ids) > self.MAX_RECENT_TRADE_IDS:
            oldest = self._recent_trade_ids.popleft()
            self._recent_trade_id_set.discard(oldest)

        return False

    def _prune_minute_buckets(self) -> None:
        if not self.minute_buckets:
            return

        cutoff = (
            self.latest_minute_start_ms
            - self.DELTA_INTERVAL_MS * self.MINUTE_BUCKET_RETENTION
        )

        expired = [
            minute
            for minute in self.minute_buckets
            if minute < cutoff
        ]

        for minute in expired:
            del self.minute_buckets[minute]

    def process_trade(self, event: MarketEvent) -> None:
        """Process one normalized trade event."""

        if event.event_type != "trade":
            return

        if event.instrument != self.instrument:
            return

        if event.quantity is None or event.quantity <= 0:
            return

        if event.exchange_timestamp <= 0:
            logger.warning(
                "%s: trade has invalid exchange timestamp",
                self.instrument,
            )
            return

        if self._is_duplicate(event.sequence_id):
            return

        side = event.side

        if side not in ("buy", "sell"):
            self.unknown_side_count += 1
            return

        qty = float(event.quantity)
        minute_start = self._minute_start(event.exchange_timestamp)

        bucket = self.minute_buckets.setdefault(
            minute_start,
            {"buy": 0.0, "sell": 0.0},
        )

        if side == "buy":
            bucket["buy"] += qty
            self.total_buy_volume += qty
            self.cvd += qty

        else:
            bucket["sell"] += qty
            self.total_sell_volume += qty
            self.cvd -= qty

        self.processed_trade_count += 1

        self.latest_minute_start_ms = max(
            self.latest_minute_start_ms,
            minute_start,
        )

        self.last_exchange_timestamp = max(
            self.last_exchange_timestamp,
            event.exchange_timestamp,
        )

        self._prune_minute_buckets()

    def get_cvd_status(self, timestamp_ms: int = 0) -> dict:
        """
        Return cumulative CVD and Delta for the minute containing
        the supplied market-event timestamp.
        """

        reference_timestamp = timestamp_ms or self.last_exchange_timestamp

        minute_start = (
            self._minute_start(reference_timestamp)
            if reference_timestamp
            else 0
        )

        current = self.minute_buckets.get(
            minute_start,
            {"buy": 0.0, "sell": 0.0},
        )

        delta_1m = current["buy"] - current["sell"]

        return {
            "instrument": self.instrument,
            "cvd": round(self.cvd, 8),
            "delta_1m": round(delta_1m, 8),
            "delta": round(delta_1m, 8),
            "current_minute_start": minute_start,
            "current_minute_buy_volume": round(current["buy"], 8),
            "current_minute_sell_volume": round(current["sell"], 8),
            "total_buy_volume": round(self.total_buy_volume, 8),
            "total_sell_volume": round(self.total_sell_volume, 8),
            "unknown_side_count": self.unknown_side_count,
            "processed_trade_count": self.processed_trade_count,
            "duplicate_trade_count": self.duplicate_trade_count,
        }