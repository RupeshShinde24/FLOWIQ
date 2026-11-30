from __future__ import annotations

from collections import deque
from dataclasses import dataclass, field
from typing import Any, Deque, Dict, List, Optional, Tuple


_WINDOWS: Tuple[Tuple[str, int], ...] = (
    ("1h", 60 * 60 * 1000),
    ("4h", 4 * 60 * 60 * 1000),
    ("12h", 12 * 60 * 60 * 1000),
    ("24h", 24 * 60 * 60 * 1000),
)


@dataclass
class LiquidationEngine:
    instrument: str
    leverage_tiers: List[float] = field(
        default_factory=lambda: [10.0, 25.0, 50.0, 100.0]
    )
    # Timestamped observations of model-estimated exposure, not liquidation prints.
    _exposure_history: Deque[Tuple[int, float]] = field(
        default_factory=deque, init=False, repr=False
    )

    def _record_exposure(
        self, timestamp_ms: Optional[int], exposure_usd: Optional[float]
    ) -> None:
        if timestamp_ms is None or exposure_usd is None:
            return
        try:
            ts, value = int(timestamp_ms), float(exposure_usd)
        except (TypeError, ValueError, OverflowError):
            return
        if ts <= 0 or value < 0:
            return
        # Ignore out-of-order events and replace duplicate timestamps.
        if self._exposure_history and ts < self._exposure_history[-1][0]:
            return
        if self._exposure_history and ts == self._exposure_history[-1][0]:
            self._exposure_history[-1] = (ts, value)
        else:
            self._exposure_history.append((ts, value))
        cutoff = ts - 24 * 60 * 60 * 1000
        while self._exposure_history and self._exposure_history[0][0] < cutoff:
            self._exposure_history.popleft()

    def _exposure_windows(self, timestamp_ms: Optional[int]) -> Dict[str, Any]:
        result: Dict[str, Any] = {}
        for name, duration_ms in _WINDOWS:
            if timestamp_ms is None:
                samples: List[Tuple[int, float]] = []
            else:
                cutoff = int(timestamp_ms) - duration_ms
                samples = [
                    item for item in self._exposure_history
                    if cutoff <= item[0] <= int(timestamp_ms)
                ]
            if not samples:
                result[name] = {
                    "status": "warming_up",
                    "average_estimated_exposure_usd": None,
                    "latest_estimated_exposure_usd": None,
                    "sample_count": 0,
                    "observed_span_seconds": 0.0,
                    "basis": "rolling_average_of_model_exposure_snapshots",
                }
                continue
            values = [value for _, value in samples]
            result[name] = {
                "status": "ok",
                "average_estimated_exposure_usd": round(sum(values) / len(values), 2),
                "latest_estimated_exposure_usd": round(values[-1], 2),
                "sample_count": len(samples),
                "observed_span_seconds": round(
                    (samples[-1][0] - samples[0][0]) / 1000.0, 1
                ),
                "basis": "rolling_average_of_model_exposure_snapshots",
            }
        return result

    def estimate_zones(
        self,
        mid_price: Optional[float],
        dom_data: Optional[Dict[str, Any]] = None,
        derivatives_data: Optional[Dict[str, Any]] = None,
        timestamp_ms: Optional[int] = None,
    ) -> Dict[str, Any]:
        if mid_price is None or mid_price <= 0:
            return {
                "instrument": self.instrument,
                "status": "waiting_for_price",
                "timestamp": timestamp_ms,
                "mid_price": None,
                "zones": [],
                "estimated_liquidation_24h_usd": None,
                "long_liq_pressure": 0.0,
                "short_liq_pressure": 0.0,
                "estimated_exposure_windows": self._exposure_windows(timestamp_ms),
                "liquidation_event_totals": {
                    "status": "unavailable",
                    "message": "No exchange-confirmed liquidation event stream is connected.",
                },
            }

        deriv = derivatives_data or {}
        oi_usd = deriv.get("open_interest")
        funding_pct = deriv.get("funding_rate")
        funding_val = float(funding_pct) if isinstance(funding_pct, (int, float)) else 0.0
        oi_val = float(oi_usd) if isinstance(oi_usd, (int, float)) and oi_usd > 0 else 0.0
        long_bias = max(0.5, min(2.0, 1.0 + funding_val * 25.0))
        short_bias = max(0.5, min(2.0, 1.0 - funding_val * 25.0))

        top_bid_wall_price: Optional[float] = None
        top_bid_wall_size = 0.0
        top_ask_wall_price: Optional[float] = None
        top_ask_wall_size = 0.0
        if isinstance(dom_data, dict):
            for item in (dom_data.get("bids") or [])[:15]:
                if isinstance(item, (list, tuple)) and len(item) >= 2:
                    try:
                        p, q = float(item[0]), float(item[1])
                    except (TypeError, ValueError):
                        continue
                    if q > top_bid_wall_size:
                        top_bid_wall_size, top_bid_wall_price = q, p
            for item in (dom_data.get("asks") or [])[:15]:
                if isinstance(item, (list, tuple)) and len(item) >= 2:
                    try:
                        p, q = float(item[0]), float(item[1])
                    except (TypeError, ValueError):
                        continue
                    if q > top_ask_wall_size:
                        top_ask_wall_size, top_ask_wall_price = q, p

        zones: List[Dict[str, Any]] = []
        for lev in self.leverage_tiers:
            dist_pct = (0.80 / lev) * 100.0
            price = round(mid_price * (1.0 - dist_pct / 100.0), 1)
            zones.append({
                "price": price, "side": "LONG", "leverage": lev,
                "distance_pct": round(-dist_pct, 2),
                "intensity": round((100.0 / lev) * long_bias, 2),
                "label": f"{int(lev)}x Long Liq ({price:.1f})",
            })
        for lev in self.leverage_tiers:
            dist_pct = (0.80 / lev) * 100.0
            price = round(mid_price * (1.0 + dist_pct / 100.0), 1)
            zones.append({
                "price": price, "side": "SHORT", "leverage": lev,
                "distance_pct": round(dist_pct, 2),
                "intensity": round((100.0 / lev) * short_bias, 2),
                "label": f"{int(lev)}x Short Liq ({price:.1f})",
            })

        if top_bid_wall_price is not None and top_bid_wall_size > 0:
            zones.append({
                "price": round(top_bid_wall_price, 1), "side": "LONG",
                "leverage": None,
                "distance_pct": round((top_bid_wall_price - mid_price) / mid_price * 100.0, 2),
                "intensity": round(min(250.0, top_bid_wall_size / 200.0) * long_bias, 2),
                "label": f"Bid Liquidity Pocket ({top_bid_wall_price:.1f})",
            })
        if top_ask_wall_price is not None and top_ask_wall_size > 0:
            zones.append({
                "price": round(top_ask_wall_price, 1), "side": "SHORT",
                "leverage": None,
                "distance_pct": round((top_ask_wall_price - mid_price) / mid_price * 100.0, 2),
                "intensity": round(min(250.0, top_ask_wall_size / 200.0) * short_bias, 2),
                "label": f"Ask Liquidity Pocket ({top_ask_wall_price:.1f})",
            })
        zones.sort(key=lambda zone: zone["price"], reverse=True)

        estimated_24h: Optional[float] = None
        if oi_val > 0:
            skew_factor = 0.015 + min(0.035, abs(funding_val) * 0.5)
            estimated_24h = round(oi_val * skew_factor, 0)

        self._record_exposure(timestamp_ms, estimated_24h)
        return {
            "instrument": self.instrument,
            "status": "ok",
            "timestamp": timestamp_ms,
            "mid_price": round(mid_price, 1),
            "zones": zones,
            "estimated_liquidation_24h_usd": estimated_24h,
            "long_liq_pressure": round(min(100.0, 35.0 * long_bias), 1),
            "short_liq_pressure": round(min(100.0, 35.0 * short_bias), 1),
            "estimated_exposure_windows": self._exposure_windows(timestamp_ms),
            "liquidation_event_totals": {
                "status": "unavailable",
                "message": (
                    "No exchange-confirmed liquidation event stream is connected; "
                    "these windows summarize model-estimated exposure snapshots, "
                    "not executed liquidation volume."
                ),
            },
        }


__all__ = ["LiquidationEngine"]
