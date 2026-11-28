import logging
import time
from datetime import datetime, timezone
from typing import Optional

from app.orderbook import OrderBook
from app.journal_writer import journal_writer # NEW IMPORT

logger = logging.getLogger(__name__)


class SignalEngine:
    """
    Macro-Aware Signal Engine (15-minute structure).
    Uses 1-minute Delta, CVD, and DOM for precise entry timing.
    Uses 15-minute Swing Highs/Lows for macro Stop Loss and Take Profit.
    Logs resolved trades to Excel and keeps a daily history.
    """

    TIMEFRAME_MS = 15 * 60 * 1000  # 15 minutes
    MIN_HISTORY = 20               # 20 x 15m candles = 5 hours of history
    HISTORY_LIMIT = 50

    COOLDOWN_SECONDS = 5 
    MAX_RISK_PERCENT = 0.015       # Allow slightly wider stops for 15m structure (1.5%)
    STOP_BUFFER_PERCENT = 0.001    # 0.1% buffer beyond the swing

    DOM_LEVELS = 10
    DOM_IMBALANCE_THRESHOLD = 0.10

    MIN_CVD_RATIO_FOR_BUY = -0.25
    MAX_CVD_RATIO_FOR_SELL = 0.25

    def __init__(self, instrument: str):
        self.instrument = instrument

        # 15-minute candle history
        self.candles: list[dict] = []
        self.current_candle: Optional[dict] = None

        self.last_signal_time = 0.0
        self.active_signal: Optional[dict] = None
        
        # Daily history tracker
        self.today_date: str = ""
        self.today_history: list[dict] = []

    def _update_candles(self, price: float, timestamp_ms: int) -> None:
        """Builds 15-minute OHLC candles from live ticks."""
        candle_start = (timestamp_ms // self.TIMEFRAME_MS) * self.TIMEFRAME_MS

        if self.current_candle is None:
            self.current_candle = {
                "start": candle_start, "open": price, "high": price, "low": price, "close": price
            }
            return

        if candle_start > self.current_candle["start"]:
            self.candles.append(self.current_candle)
            if len(self.candles) > self.HISTORY_LIMIT:
                self.candles.pop(0)
            
            self.current_candle = {
                "start": candle_start, "open": price, "high": price, "low": price, "close": price
            }
        else:
            self.current_candle["high"] = max(self.current_candle["high"], price)
            self.current_candle["low"] = min(self.current_candle["low"], price)
            self.current_candle["close"] = price

    def _calculate_dom_imbalance(self, book: OrderBook) -> Optional[float]:
        top_bids = sorted(book.bids.items(), key=lambda item: item[0], reverse=True)[:self.DOM_LEVELS]
        top_asks = sorted(book.asks.items(), key=lambda item: item[0])[:self.DOM_LEVELS]

        bid_volume = sum(qty for _, qty in top_bids)
        ask_volume = sum(qty for _, qty in top_asks)
        total_volume = bid_volume + ask_volume

        if total_volume <= 0:
            return None

        return (bid_volume - ask_volume) / total_volume

    def evaluate(
        self, book: OrderBook, cvd_data: dict, timestamp_ms: Optional[int] = None,
    ) -> Optional[dict]:
        
        if book.quality != "Valid" or not book.mid_price:
            return self.active_signal

        price = book.mid_price

        # --- 1. CHECK ACTIVE SIGNAL (SL / TP HIT?) ---
        if self.active_signal:
            direction = self.active_signal["direction"]
            sl = self.active_signal["sl"]
            tp = self.active_signal["tp"]

            is_resolved = False
            resolution_reason = ""
            
            if direction == "BUY":
                if price <= sl:
                    is_resolved = True
                    resolution_reason = "LOSS" # Hit SL
                elif price >= tp:
                    is_resolved = True
                    resolution_reason = "WIN"  # Hit TP
            elif direction == "SELL":
                if price >= sl:
                    is_resolved = True
                    resolution_reason = "LOSS"
                elif price <= tp:
                    is_resolved = True
                    resolution_reason = "WIN"

            if is_resolved:
                logger.info(f"{self.instrument} {direction} Signal Resolved: {resolution_reason} at {price}")
                
                # 1. Log to Excel
                journal_writer.log_trade(self.active_signal, price, resolution_reason)
                
                # 2. Add to Daily History
                resolved_trade = self.active_signal.copy()
                resolved_trade["exit_price"] = price
                resolved_trade["status"] = resolution_reason
                
                # Calculate P&L for the UI dropdown
                if direction == "BUY":
                    resolved_trade["pnl_points"] = price - self.active_signal["entry"]
                else:
                    resolved_trade["pnl_points"] = self.active_signal["entry"] - price
                    
                self.today_history.append(resolved_trade)

                self.active_signal = None
                self.last_signal_time = time.time()
                return None
            else:
                return self.active_signal

        # --- 2. LOOK FOR NEW SIGNAL ---
        now = time.time()
        if now - self.last_signal_time < self.COOLDOWN_SECONDS:
            return None

        if not cvd_data or timestamp_ms is None:
            return None

        # --- DAILY RESET CHECK ---
        current_date = datetime.fromtimestamp(timestamp_ms / 1000, tz=timezone.utc).strftime("%Y-%m-%d")
        if self.today_date != current_date:
            self.today_date = current_date
            self.today_history = [] # Reset dropdown list for the new day

        self._update_candles(price, timestamp_ms)

        if len(self.candles) < self.MIN_HISTORY:
            return None

        delta_1m = float(cvd_data.get("delta_1m", 0.0))
        cvd = float(cvd_data.get("cvd", 0.0))
        
        total_buy = float(cvd_data.get("total_buy_volume", 0.0))
        total_sell = float(cvd_data.get("total_sell_volume", 0.0))
        total_vol = total_buy + total_sell
        cvd_ratio = (cvd / total_vol) if total_vol > 0 else 0.0

        imbalance = self._calculate_dom_imbalance(book)
        if imbalance is None:
            return None

        recent_candles = self.candles[-self.MIN_HISTORY:]
        closes = [c["close"] for c in recent_candles]
        sma_15m = sum(closes) / len(closes)
        
        macro_high = max(c["high"] for c in recent_candles)
        macro_low = min(c["low"] for c in recent_candles)

        # BULLISH
        if (
            price > sma_15m 
            and delta_1m > 0 
            and imbalance > self.DOM_IMBALANCE_THRESHOLD
            and cvd_ratio > self.MIN_CVD_RATIO_FOR_BUY
        ):
            entry = price
            stop_loss = macro_low * (1 - self.STOP_BUFFER_PERCENT)
            risk = entry - stop_loss
            
            take_profit = macro_high if macro_high > entry else entry + (risk * 2.0)
            reward = take_profit - entry

            if 0 < risk < (entry * self.MAX_RISK_PERCENT) and reward > (risk * 1.5):
                self.last_signal_time = now
                self.active_signal = self._build_signal("BUY", entry, stop_loss, take_profit, risk, reward, delta_1m, cvd, cvd_ratio, imbalance, sma_15m)
                return self.active_signal

        # BEARISH
        elif (
            price < sma_15m 
            and delta_1m < 0 
            and imbalance < -self.DOM_IMBALANCE_THRESHOLD
            and cvd_ratio < self.MAX_CVD_RATIO_FOR_SELL
        ):
            entry = price
            stop_loss = macro_high * (1 + self.STOP_BUFFER_PERCENT)
            risk = stop_loss - entry
            
            take_profit = macro_low if macro_low < entry else entry - (risk * 2.0)
            reward = entry - take_profit

            if 0 < risk < (entry * self.MAX_RISK_PERCENT) and reward > (risk * 1.5):
                self.last_signal_time = now
                self.active_signal = self._build_signal("SELL", entry, stop_loss, take_profit, risk, reward, delta_1m, cvd, cvd_ratio, imbalance, sma_15m)
                return self.active_signal

        return None

    def _build_signal(self, direction, entry, sl, tp, risk, reward, delta_1m, cvd, cvd_ratio, imbalance, sma) -> dict:
        rr_ratio = reward / risk if risk > 0 else 0
        
        return {
            "instrument": self.instrument,
            "direction": direction,
            "entry": round(entry, 2),
            "sl": round(sl, 2),
            "tp": round(tp, 2),
            "risk_reward": f"1:{rr_ratio:.1f}",
            "delta_1m": round(delta_1m, 2),
            "cvd": round(cvd, 2),
            "cvd_ratio": round(cvd_ratio, 2),
            "dom_imbalance": round(imbalance, 4),
            "sma_15m": round(sma, 2),
            "evidence": (
                f"15m Structure: Price {'>' if direction == 'BUY' else '<'} SMA ({sma:.2f}) | "
                f"Targeting Macro {'High' if direction == 'BUY' else 'Low'} ({tp:.2f}) | "
                f"1m Delta ({delta_1m:.2f}), CVD Ratio ({cvd_ratio:.2f}), DOM ({imbalance:.2f})"
            ),
            "generated_at": int(time.time() * 1000),
            "created_at": time.time(),
        }