from dataclasses import dataclass, field
from typing import Optional, Literal
import time

BookQuality = Literal["Valid", "Synchronising", "Stale", "Invalid", "Disconnected"]

@dataclass
class OrderBook:
    """
    Reconstructed order book for one instrument (Phase 4).
    Maintains state, handles updates, checks integrity.
    """
    symbol: str
    last_update_id: int = 0
    last_prev_update_id: Optional[int] = None
    bids: dict[float, float] = field(default_factory=dict)
    asks: dict[float, float] = field(default_factory=dict)
    quality: BookQuality = "Disconnected"
    last_timestamp: int = 0

    # ---------- Snapshot & Update ----------

    def apply_snapshot(self, last_update_id: int, bids, asks, timestamp: int = 0) -> None:
        self.bids = {p: q for p, q in bids if q > 0}
        self.asks = {p: q for p, q in asks if q > 0}
        self.last_update_id = last_update_id
        self.last_prev_update_id = None
        self.quality = "Synchronising"
        self.last_timestamp = timestamp

    def apply_update(self, u: int, pu: Optional[int], bids, asks, timestamp: int) -> str:
        """Apply one depth update. Returns 'ok', 'stale', or 'gap'."""
        if u <= self.last_update_id:
            return "stale"

        # Continuity check (futures uses pu = previous u)
        if self.last_prev_update_id is not None and pu is not None and pu != self.last_prev_update_id:
            self.quality = "Invalid"
            return "gap"

        for price, qty in bids:
            if qty == 0:
                self.bids.pop(price, None)
            else:
                self.bids[price] = qty
        for price, qty in asks:
            if qty == 0:
                self.asks.pop(price, None)
            else:
                self.asks[price] = qty

        self.last_update_id = u
        self.last_prev_update_id = u
        self.last_timestamp = timestamp
        self.quality = "Valid"
        return "ok"

    # ---------- Accessors ----------

    @property
    def best_bid(self) -> Optional[tuple[float, float]]:
        if not self.bids:
            return None
        p = max(self.bids)
        return (p, self.bids[p])

    @property
    def best_ask(self) -> Optional[tuple[float, float]]:
        if not self.asks:
            return None
        p = min(self.asks)
        return (p, self.asks[p])

    @property
    def spread(self) -> Optional[float]:
        bb, ba = self.best_bid, self.best_ask
        return (ba[0] - bb[0]) if bb and ba else None

    @property
    def mid_price(self) -> Optional[float]:
        bb, ba = self.best_bid, self.best_ask
        return (bb[0] + ba[0]) / 2 if bb and ba else None

    @property
    def total_bid_depth(self) -> float:
        return sum(self.bids.values())

    @property
    def total_ask_depth(self) -> float:
        return sum(self.asks.values())

    # ---------- Integrity ----------

    def integrity_issues(self) -> list[str]:
        issues = []
        bb, ba = self.best_bid, self.best_ask
        if bb and ba and bb[0] >= ba[0]:
            issues.append(f"crossed_or_locked bid={bb[0]} ask={ba[0]}")
        if any(q < 0 for q in self.bids.values()) or any(q < 0 for q in self.asks.values()):
            issues.append("negative_quantity")
        return issues

    def mark_stale_if_old(self, threshold_ms: int = 5000) -> None:
        if self.last_timestamp and (int(time.time() * 1000) - self.last_timestamp) > threshold_ms:
            self.quality = "Stale"