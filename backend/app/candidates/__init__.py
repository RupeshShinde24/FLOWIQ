import logging
import time
from typing import Optional
from app.orderbook import OrderBook
from app.analytics import OrderFlowEngine

logger = logging.getLogger(__name__)

class SignalEngine:
    """
    Analytical Signal and Candidate Engine (Phase 12).
    Evaluates Market Structure, Liquidity, and Order Flow.
    Returns a candidate setup or None if evidence is insufficient.
    """
    def __init__(self, instrument: str):
        self.instrument = instrument
        self.last_signal_time = 0
        self.cooldown_seconds = 30  # Faster cooldown for testing
        
        self.price_history = []
        self.max_history = 50

    def evaluate(self, book: OrderBook, cvd_data: dict) -> Optional[dict]:
        """
        Evaluates the current market state.
        Returns a signal dictionary if a valid setup is found, else None.
        """
        now = time.time()
        if now - self.last_signal_time < self.cooldown_seconds:
            return None

        if book.quality != "Valid" or not book.mid_price or not cvd_data:
            return None

        price = book.mid_price
        self.price_history.append(price)
        if len(self.price_history) > self.max_history:
            self.price_history.pop(0)

        # Need enough history to evaluate structure
        if len(self.price_history) < 20:
            return None

        # Calculate simple SMA
        sma = sum(self.price_history) / len(self.price_history)
        
        # Get recent swing high/low (last 20 periods)
        local_high = max(self.price_history)
        local_low = min(self.price_history)

        delta = cvd_data.get("delta", 0)
        
        # Calculate DOM imbalance
        top_bids = sorted(book.bids.items(), key=lambda x: x[0], reverse=True)[:10]
        top_asks = sorted(book.asks.items(), key=lambda x: x[0])[:10]
        bid_vol = sum(q for p, q in top_bids)
        ask_vol = sum(q for p, q in top_asks)
        if bid_vol + ask_vol == 0: return None
        imbalance = (bid_vol - ask_vol) / (bid_vol + ask_vol)

        # --- BULLISH SETUP ---
        # Price above SMA, Delta is positive, DOM is heavily bid
        if price > sma and delta > 0 and imbalance > 0.1:
            entry = price
            # SL just below the local low, with a small buffer
            sl = local_low * 0.9995 
            risk = entry - sl
            
            # Ensure risk is reasonable (e.g., not more than 0.5% away)
            if risk > 0 and risk < (entry * 0.005): 
                tp = entry + (risk * 2) # 1:2 R:R
                
                self.last_signal_time = now
                return {
                    "instrument": self.instrument,
                    "direction": "BUY",
                    "entry": round(entry, 2),
                    "sl": round(sl, 2),
                    "tp": round(tp, 2),
                    "evidence": f"Price > SMA, Positive Delta ({delta:.2f}), Bid Imbalance ({imbalance:.2f})"
                }

        # --- BEARISH SETUP ---
        # Price below SMA, Delta is negative, DOM is heavily ask
        elif price < sma and delta < 0 and imbalance < -0.1:
            entry = price
            # SL just above the local high, with a small buffer
            sl = local_high * 1.0005
            risk = sl - entry
            
            if risk > 0 and risk < (entry * 0.005):
                tp = entry - (risk * 2)
                
                self.last_signal_time = now
                return {
                    "instrument": self.instrument,
                    "direction": "SELL",
                    "entry": round(entry, 2),
                    "sl": round(sl, 2),
                    "tp": round(tp, 2),
                    "evidence": f"Price < SMA, Negative Delta ({delta:.2f}), Ask Imbalance ({imbalance:.2f})"
                }

        return None