import logging
from typing import Optional
import polars as pl
from app.normalization import MarketEvent

logger = logging.getLogger(__name__)

class VolumeProfileEngine:
    """
    Calculates Volume Profile from executed trades.
    Can be pre-loaded with historical data on startup.
    """
    def __init__(self, instrument: str, value_area_pct: float = 0.70):
        self.instrument = instrument
        self.value_area_pct = value_area_pct
        self.profile: dict[float, dict[str, float]] = {}

    def load_historical_data(self, df: pl.DataFrame) -> None:
        """
        Bulk loads historical trades from a Polars DataFrame into the profile.
        Expects columns: price, quantity
        """
        if df.is_empty():
            return

        # Group by price and sum quantity
        historical_summary = (
            df.group_by("price")
            .agg(pl.col("quantity").sum().alias("total_vol"))
        )

        for row in historical_summary.iter_rows(named=True):
            price = row["price"]
            qty = row["total_vol"]
            
            if price not in self.profile:
                self.profile[price] = {"buy_vol": 0.0, "sell_vol": 0.0, "total_vol": 0.0}
            
            self.profile[price]["total_vol"] += qty
            # Note: Historical parquet doesn't store split buy/sell easily without full classification,
            # so we assign it to total for now. Live trades will update buy/sell.

        logger.info(f"{self.instrument} loaded historical VP: {len(self.profile)} price levels.")

    def process_trade(self, event: MarketEvent) -> None:
        """Ingest a live trade and add its volume to the profile."""
        if event.event_type != "trade":
            return

        price = event.price
        qty = event.quantity
        side = event.side

        if price not in self.profile:
            self.profile[price] = {"buy_vol": 0.0, "sell_vol": 0.0, "total_vol": 0.0}

        self.profile[price]["total_vol"] += qty
        if side == "buy":
            self.profile[price]["buy_vol"] += qty
        elif side == "sell":
            self.profile[price]["sell_vol"] += qty

    def get_profile_data(self) -> dict:
        if not self.profile:
            return {"instrument": self.instrument, "status": "empty"}

        total_volume = sum(v["total_vol"] for v in self.profile.values())
        sorted_prices = sorted(self.profile.keys())
        
        poc_price = max(self.profile.keys(), key=lambda p: self.profile[p]["total_vol"])
        
        target_volume = total_volume * self.value_area_pct
        current_volume = self.profile[poc_price]["total_vol"]
        
        poc_idx = sorted_prices.index(poc_price)
        upper_idx = poc_idx
        lower_idx = poc_idx
        
        while current_volume < target_volume:
            up_vol = self.profile[sorted_prices[upper_idx + 1]]["total_vol"] if upper_idx + 1 < len(sorted_prices) else 0
            down_vol = self.profile[sorted_prices[lower_idx - 1]]["total_vol"] if lower_idx - 1 >= 0 else 0
            
            if up_vol == 0 and down_vol == 0:
                break 
                
            if up_vol >= down_vol:
                upper_idx += 1
                current_volume += up_vol
            else:
                lower_idx -= 1
                current_volume += down_vol

        vah_price = sorted_prices[upper_idx]
        val_price = sorted_prices[lower_idx]

        return {
            "instrument": self.instrument,
            "status": "ok",
            "total_volume": total_volume,
            "poc": poc_price,
            "vah": vah_price,
            "val": val_price,
            "levels": [(p, self.profile[p]["total_vol"]) for p in sorted_prices]
        }