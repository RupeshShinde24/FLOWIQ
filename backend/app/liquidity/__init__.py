from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional


@dataclass
class LiquidationEngine:
    instrument: str
    leverage_tiers: List[float] = field(default_factory=lambda: [10.0, 25.0, 50.0, 100.0])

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
            }

        deriv = derivatives_data or {}
        oi_usd = deriv.get("open_interest")
        funding_pct = deriv.get("funding_rate")

        funding_val = float(funding_pct) if isinstance(funding_pct, (int, float)) else 0.0
        oi_val = float(oi_usd) if isinstance(oi_usd, (int, float)) and oi_usd > 0 else 0.0

        long_bias = max(0.5, min(2.0, 1.0 + (funding_val * 25.0)))
        short_bias = max(0.5, min(2.0, 1.0 - (funding_val * 25.0)))

        top_bid_wall_price: Optional[float] = None
        top_bid_wall_size = 0.0
        top_ask_wall_price: Optional[float] = None
        top_ask_wall_size = 0.0

        if isinstance(dom_data, dict):
            bids = dom_data.get("bids") or []
            asks = dom_data.get("asks") or []
            for item in bids[:15]:
                if isinstance(item, (list, tuple)) and len(item) >= 2:
                    p, q = float(item[0]), float(item[1])
                    if q > top_bid_wall_size:
                        top_bid_wall_size = q
                        top_bid_wall_price = p
            for item in asks[:15]:
                if isinstance(item, (list, tuple)) and len(item) >= 2:
                    p, q = float(item[0]), float(item[1])
                    if q > top_ask_wall_size:
                        top_ask_wall_size = q
                        top_ask_wall_price = p

        zones: List[Dict[str, Any]] = []

        for lev in self.leverage_tiers:
            dist_pct = (0.80 / lev) * 100.0
            long_price = round(mid_price * (1.0 - dist_pct / 100.0), 1)
            weight = round((100.0 / lev) * long_bias, 2)
            zones.append({
                "price": long_price,
                "side": "LONG",
                "leverage": lev,
                "distance_pct": round(-dist_pct, 2),
                "intensity": weight,
                "label": f"{int(lev)}x Long Liq ({long_price:.1f})",
            })

        for lev in self.leverage_tiers:
            dist_pct = (0.80 / lev) * 100.0
            short_price = round(mid_price * (1.0 + dist_pct / 100.0), 1)
            weight = round((100.0 / lev) * short_bias, 2)
            zones.append({
                "price": short_price,
                "side": "SHORT",
                "leverage": lev,
                "distance_pct": round(dist_pct, 2),
                "intensity": weight,
                "label": f"{int(lev)}x Short Liq ({short_price:.1f})",
            })

        if top_bid_wall_price is not None and top_bid_wall_size > 0:
            zones.append({
                "price": round(top_bid_wall_price, 1),
                "side": "LONG",
                "leverage": None,
                "distance_pct": round(((top_bid_wall_price - mid_price) / mid_price) * 100.0, 2),
                "intensity": round(min(250.0, top_bid_wall_size / 200.0) * long_bias, 2),
                "label": f"Bid Liquidity Pocket ({top_bid_wall_price:.1f})",
            })

        if top_ask_wall_price is not None and top_ask_wall_size > 0:
            zones.append({
                "price": round(top_ask_wall_price, 1),
                "side": "SHORT",
                "leverage": None,
                "distance_pct": round(((top_ask_wall_price - mid_price) / mid_price) * 100.0, 2),
                "intensity": round(min(250.0, top_ask_wall_size / 200.0) * short_bias, 2),
                "label": f"Ask Liquidity Pocket ({top_ask_wall_price:.1f})",
            })

        zones.sort(key=lambda z: z["price"], reverse=True)

        est_liq_24h_usd: Optional[float] = None
        if oi_val > 0:
            skew_factor = 0.015 + min(0.035, abs(funding_val) * 0.5)
            est_liq_24h_usd = round(oi_val * skew_factor, 0)

        long_pressure = round(min(100.0, 35.0 * long_bias), 1)
        short_pressure = round(min(100.0, 35.0 * short_bias), 1)

        return {
            "instrument": self.instrument,
            "status": "ok",
            "timestamp": timestamp_ms,
            "mid_price": round(mid_price, 1),
            "zones": zones,
            "estimated_liquidation_24h_usd": est_liq_24h_usd,
            "long_liq_pressure": long_pressure,
            "short_liq_pressure": short_pressure,
        }


__all__ = ["LiquidationEngine"]