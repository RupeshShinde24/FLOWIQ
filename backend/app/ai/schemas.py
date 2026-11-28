from __future__ import annotations

from datetime import datetime, timezone
from typing import Literal, Optional

from pydantic import BaseModel, Field


class ScenarioItem(BaseModel):
    title: str
    bias: Literal["BULLISH", "BEARISH", "NEUTRAL"]
    confidence: int = Field(ge=0, le=100)
    trigger: str
    invalidation: str


class TelemetrySnapshot(BaseModel):
    mid_price: Optional[float] = None
    open_interest: Optional[float] = None
    oi_change_pct: Optional[float] = None
    funding_rate: Optional[float] = None
    futures_volume_24h: Optional[float] = None
    cvd: Optional[float] = None
    delta_1m: Optional[float] = None
    long_liq_pressure: Optional[float] = None
    short_liq_pressure: Optional[float] = None
    captured_at: str


class IntelligencePayload(BaseModel):
    status: str = "ok"
    source: str
    instrument: str
    regime: str
    confidence: int = Field(ge=0, le=100)
    summary: str
    scenarios: list[ScenarioItem] = Field(default_factory=list)
    telemetry_snapshot: TelemetrySnapshot


class HistoricalLevelItem(BaseModel):
    price: float
    volume: float
    buy_volume: float = 0.0
    sell_volume: float = 0.0


class HistoricalValidationStats(BaseModel):
    total_signals: int = 0
    wins: int = 0
    losses: int = 0
    win_rate: Optional[float] = None


class HistoricalProfilePayload(BaseModel):
    status: str
    instrument: str
    days_scanned: int
    poc: Optional[float] = None
    total_volume: float = 0.0
    levels: list[HistoricalLevelItem] = Field(default_factory=list)
    validation: HistoricalValidationStats = Field(default_factory=HistoricalValidationStats)
    message: Optional[str] = None


def build_structured_intelligence(
    instrument: str,
    source: str,
    summary: str,
    mid_price: Optional[float],
    open_interest: Optional[float],
    oi_change_pct: Optional[float],
    funding_rate: Optional[float],
    futures_volume_24h: Optional[float],
    cvd: Optional[float],
    delta_1m: Optional[float],
    long_liq_pressure: Optional[float],
    short_liq_pressure: Optional[float],
    dom_imbalance: Optional[float] = None,
) -> IntelligencePayload:
    d_val = delta_1m or 0.0
    imb_val = dom_imbalance or 0.0
    long_p = long_liq_pressure or 0.0
    short_p = short_liq_pressure or 0.0

    if short_p >= 45.0 and imb_val > 0.10 and d_val > 0:
        regime = "BULLISH / SHORT SQUEEZE WATCH"
        confidence = 78
    elif long_p >= 45.0 and imb_val < -0.10 and d_val < 0:
        regime = "BEARISH / LONG SQUEEZE WATCH"
        confidence = 78
    elif d_val > 0 and imb_val >= 0:
        regime = "CONSTRUCTIVE BID FLOW"
        confidence = 64
    elif d_val < 0 and imb_val <= 0:
        regime = "DEFENSIVE ASK PRESSURE"
        confidence = 64
    else:
        regime = "BALANCED / RANGE ROTATION"
        confidence = 52

    scenarios = [
        ScenarioItem(
            title="Upside Squeeze / Continuation",
            bias="BULLISH",
            confidence=min(95, confidence if "BULLISH" in regime else 55),
            trigger="Sustained positive 1m delta with bid imbalance and sweep of overhead liquidity",
            invalidation="Loss of local higher low or sharp negative delta flip",
        ),
        ScenarioItem(
            title="Downside Flush / Long Liquidation",
            bias="BEARISH",
            confidence=min(95, confidence if "BEARISH" in regime else 55),
            trigger="Ask-heavy book imbalance with negative delta pressing into long liq clusters",
            invalidation="Strong reclaim of mid/VWAP with net taker buy absorption",
        ),
    ]

    snapshot = TelemetrySnapshot(
        mid_price=mid_price,
        open_interest=open_interest,
        oi_change_pct=oi_change_pct,
        funding_rate=funding_rate,
        futures_volume_24h=futures_volume_24h,
        cvd=cvd,
        delta_1m=delta_1m,
        long_liq_pressure=long_liq_pressure,
        short_liq_pressure=short_liq_pressure,
        captured_at=datetime.now(timezone.utc).isoformat(),
    )

    return IntelligencePayload(
        status="ok",
        source=source,
        instrument=instrument,
        regime=regime,
        confidence=confidence,
        summary=summary,
        scenarios=scenarios,
        telemetry_snapshot=snapshot,
    )


__all__ = [
    "ScenarioItem",
    "TelemetrySnapshot",
    "IntelligencePayload",
    "HistoricalLevelItem",
    "HistoricalValidationStats",
    "HistoricalProfilePayload",
    "build_structured_intelligence",
]