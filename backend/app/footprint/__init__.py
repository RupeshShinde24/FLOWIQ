import logging
from typing import Optional
from app.normalization import MarketEvent

logger = logging.getLogger(__name__)

class FootprintEngine:
    """
    Aggregates executed trades into Footprint candles.
    Calculates imbalances at each price level.
    """
    def __init__(self, instrument: str, interval_sec: int = 60, imbalance_ratio: float = 3.0):
        self.instrument = instrument
        self.interval_ms = interval_sec * 1000
        self.imbalance_ratio = imbalance_ratio # e.g. 3.0 means 300% (3:1 ratio)
        self.min_volume_for_imbalance = 10.0 # Ignore tiny orders
        
        self.current_candle_ts = 0
        self.reset_candle()

    def reset_candle(self) -> None:
        self.open: Optional[float] = None
        self.high: Optional[float] = None
        self.low: Optional[float] = None
        self.close: Optional[float] = None
        self.total_volume: float = 0.0
        self.buy_volume: float = 0.0
        self.sell_volume: float = 0.0
        self.delta: float = 0.0
        # price -> {bid_vol, ask_vol}
        self.price_levels: dict[float, dict[str, float]] = {}

    def process_trade(self, event: MarketEvent) -> Optional[dict]:
        if event.event_type != "trade":
            return None

        candle_start = (event.exchange_timestamp // self.interval_ms) * self.interval_ms
        
        if self.current_candle_ts == 0:
            self.current_candle_ts = candle_start
        elif candle_start > self.current_candle_ts:
            completed = self._build_candle()
            self.reset_candle()
            self.current_candle_ts = candle_start
            self._add_trade(event)
            return completed
        else:
            self._add_trade(event)
            return None

    def _add_trade(self, event: MarketEvent) -> None:
        price = event.price
        qty = event.quantity
        side = event.side

        if self.open is None:
            self.open = price
            self.high = price
            self.low = price
        else:
            self.high = max(self.high, price)
            self.low = min(self.low, price)
        self.close = price

        self.total_volume += qty

        if price not in self.price_levels:
            self.price_levels[price] = {"bid_vol": 0.0, "ask_vol": 0.0}

        if side == "buy":
            self.buy_volume += qty
            self.price_levels[price]["ask_vol"] += qty
        elif side == "sell":
            self.sell_volume += qty
            self.price_levels[price]["bid_vol"] += qty

        self.delta = self.buy_volume - self.sell_volume

    def _build_candle(self) -> dict:
        """Creates the finalized footprint data structure with imbalances."""
        sorted_levels = []
        
        # Sort prices descending for UI display
        for p in sorted(self.price_levels.keys(), reverse=True):
            v = self.price_levels[p]
            bid_vol = v["bid_vol"]
            ask_vol = v["ask_vol"]
            delta = ask_vol - bid_vol
            
            # Calculate Imbalances
            is_buy_imbalance = False
            is_sell_imbalance = False
            
            if ask_vol > 0 and bid_vol > 0:
                if (ask_vol / bid_vol) >= self.imbalance_ratio and ask_vol >= self.min_volume_for_imbalance:
                    is_buy_imbalance = True
                elif (bid_vol / ask_vol) >= self.imbalance_ratio and bid_vol >= self.min_volume_for_imbalance:
                    is_sell_imbalance = True

            sorted_levels.append({
                "price": p,
                "bid_vol": bid_vol,
                "ask_vol": ask_vol,
                "delta": delta,
                "buy_imbalance": is_buy_imbalance,
                "sell_imbalance": is_sell_imbalance
            })
        
        return {
            "instrument": self.instrument,
            "timestamp": self.current_candle_ts,
            "open": self.open,
            "high": self.high,
            "low": self.low,
            "close": self.close,
            "total_volume": self.total_volume,
            "buy_volume": self.buy_volume,
            "sell_volume": self.sell_volume,
            "delta": self.delta,
            "levels": sorted_levels
        }