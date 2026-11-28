import logging
from app.orderbook import OrderBook

logger = logging.getLogger(__name__)

class DOMEngine:
    """
    Prepares the Depth of Market data for the UI.
    Calculates top N levels and liquidity imbalance.
    (Phase 7.3)
    """
    def __init__(self, instrument: str, default_depth: int = 20):
        self.instrument = instrument
        self.default_depth = default_depth

    def generate_dom(self, book: OrderBook, depth: int = None) -> dict:
        """
        Extracts the top N levels of bids and asks, and calculates the imbalance.
        """
        if depth is None:
            depth = self.default_depth

        # Do not send data if the book is invalid (Phase 4.3)
        if book.quality != "Valid":
            return {
                "instrument": self.instrument,
                "status": "invalid",
                "quality": book.quality,
                "bids": [],
                "asks": [],
                "imbalance": 0.0
            }

        # Get sorted bids (descending) and asks (ascending)
        sorted_bids = sorted(book.bids.items(), key=lambda x: x[0], reverse=True)[:depth]
        sorted_asks = sorted(book.asks.items(), key=lambda x: x[0])[:depth]

        top_bid_vol = sum(qty for price, qty in sorted_bids)
        top_ask_vol = sum(qty for price, qty in sorted_asks)

        # Imbalance formula: I = (B - A) / (B + A) (Phase 7.3)
        if (top_bid_vol + top_ask_vol) > 0:
            imbalance = (top_bid_vol - top_ask_vol) / (top_bid_vol + top_ask_vol)
        else:
            imbalance = 0.0

        return {
            "instrument": self.instrument,
            "status": "ok",
            "quality": book.quality,
            "bids": sorted_bids,
            "asks": sorted_asks,
            "best_bid": sorted_bids[0] if sorted_bids else None,
            "best_ask": sorted_asks[0] if sorted_asks else None,
            "spread": book.spread,
            "mid_price": book.mid_price,
            "top_bid_volume": top_bid_vol,
            "top_ask_volume": top_ask_vol,
            "imbalance": round(imbalance, 4), # -1.0 to +1.0
            "timestamp": book.last_timestamp
        }
        