import logging
from typing import Optional

import polars as pl

from app.normalization import MarketEvent

logger = logging.getLogger(__name__)


class VolumeProfileEngine:
    """Volume-at-price engine using recorded aggressor classifications.

    The current project historically buckets prices to whole units in its
    profile API. ``price_step`` defaults to that same 1.0 unit to keep live
    and historical profiles aligned until instrument tick metadata is added.
    Unknown-side trades contribute to total volume only.
    """

    def __init__(
        self,
        instrument: str,
        value_area_pct: float = 0.70,
        price_step: float = 1.0,
    ):
        self.instrument = instrument.upper()
        self.value_area_pct = min(max(float(value_area_pct), 0.01), 1.0)
        self.price_step = float(price_step)
        if self.price_step <= 0:
            raise ValueError("price_step must be greater than zero")
        self.profile: dict[float, dict[str, float]] = {}

    def _price_level(self, price: float) -> float:
        # Round to the nearest configured bucket, matching the historical API.
        return round(round(float(price) / self.price_step) * self.price_step, 10)

    def _ensure_level(self, price: float) -> dict[str, float]:
        level = self._price_level(price)
        return self.profile.setdefault(
            level,
            {"buy_vol": 0.0, "sell_vol": 0.0, "unknown_vol": 0.0, "total_vol": 0.0},
        )

    def load_historical_data(self, df: pl.DataFrame) -> None:
        """Load historical trade rows; accepts price, quantity and optional side.

        Optional event_type and aggressor_source columns are used to avoid
        treating non-trades or unverified classifications as directional flow.
        """
        if df is None or df.is_empty():
            return
        required = {"price", "quantity"}
        if not required.issubset(df.columns):
            raise ValueError("Historical profile requires price and quantity columns")

        trades = df
        if "event_type" in trades.columns:
            trades = trades.filter(pl.col("event_type") == "trade")

        trades = trades.with_columns(
            pl.col("price").cast(pl.Float64, strict=False),
            pl.col("quantity").cast(pl.Float64, strict=False),
        ).filter(
            pl.col("price").is_finite() & (pl.col("price") > 0)
            & pl.col("quantity").is_finite() & (pl.col("quantity") > 0)
        )

        has_side = "side" in trades.columns
        has_source = "aggressor_source" in trades.columns
        for row in trades.iter_rows(named=True):
            price = float(row["price"])
            quantity = float(row["quantity"])
            side = row.get("side") if has_side else None
            source = row.get("aggressor_source") if has_source else None
            level = self._ensure_level(price)
            level["total_vol"] += quantity

            # Only exchange-confirmed classifications are counted as
            # directional when source metadata is available.
            trusted = source in (None, "exchange_confirmed")
            if trusted and side == "buy":
                level["buy_vol"] += quantity
            elif trusted and side == "sell":
                level["sell_vol"] += quantity
            else:
                level["unknown_vol"] += quantity

        logger.info(
            "%s loaded historical VP: %s price levels from %s rows",
            self.instrument,
            len(self.profile),
            trades.height,
        )

    def process_trade(self, event: MarketEvent) -> None:
        """Ingest one live trade; reject unrelated or invalid events."""
        if event.event_type != "trade" or event.instrument.upper() != self.instrument:
            return
        if event.price is None or event.quantity is None:
            return
        if event.price <= 0 or event.quantity <= 0:
            return

        level = self._ensure_level(event.price)
        quantity = float(event.quantity)
        level["total_vol"] += quantity

        source = getattr(event, "aggressor_source", None)
        if source not in (None, "exchange_confirmed"):
            level["unknown_vol"] += quantity
        elif event.side == "buy":
            level["buy_vol"] += quantity
        elif event.side == "sell":
            level["sell_vol"] += quantity
        else:
            level["unknown_vol"] += quantity

    def get_profile_data(self) -> dict:
        if not self.profile:
            return {"instrument": self.instrument, "status": "empty", "levels": []}

        sorted_prices = sorted(self.profile)
        total_volume = sum(self.profile[p]["total_vol"] for p in sorted_prices)
        buy_volume = sum(self.profile[p]["buy_vol"] for p in sorted_prices)
        sell_volume = sum(self.profile[p]["sell_vol"] for p in sorted_prices)
        unknown_volume = sum(self.profile[p]["unknown_vol"] for p in sorted_prices)
        poc_price = max(sorted_prices, key=lambda p: self.profile[p]["total_vol"])

        target_volume = total_volume * self.value_area_pct
        poc_idx = sorted_prices.index(poc_price)
        upper_idx = lower_idx = poc_idx
        covered = self.profile[poc_price]["total_vol"]

        while covered < target_volume:
            up_vol = (
                self.profile[sorted_prices[upper_idx + 1]]["total_vol"]
                if upper_idx + 1 < len(sorted_prices) else -1.0
            )
            down_vol = (
                self.profile[sorted_prices[lower_idx - 1]]["total_vol"]
                if lower_idx > 0 else -1.0
            )
            if up_vol < 0 and down_vol < 0:
                break
            if up_vol >= down_vol:
                upper_idx += 1
                covered += up_vol
            else:
                lower_idx -= 1
                covered += down_vol

        # Preserve the existing live WebSocket contract: levels remain
        # [price, total_volume] pairs for the current frontend component.
        levels = [
            (price, self.profile[price]["total_vol"])
            for price in sorted_prices
        ]

        return {
            "instrument": self.instrument,
            "status": "ok",
            "total_volume": total_volume,
            "buy_volume": buy_volume,
            "sell_volume": sell_volume,
            "unknown_side_volume": unknown_volume,
            "classified_volume": buy_volume + sell_volume,
            "poc": poc_price,
            "vah": sorted_prices[upper_idx],
            "val": sorted_prices[lower_idx],
            "levels": levels,
        }
