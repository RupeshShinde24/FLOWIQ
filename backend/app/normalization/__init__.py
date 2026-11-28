from typing import Optional, Literal
from pydantic import BaseModel

# These are the exact allowed types for our events
EventType = Literal[
    "trade", 
    "depth_update", 
    "tick", 
    "book_snapshot", 
    "mark_price", 
    "funding", 
    "open_interest", 
    "liquidation"
]
Side = Literal["buy", "sell", "unknown"]
AggressorSource = Literal["exchange_confirmed", "provider_supplied", "estimated", "unknown"]

class MarketEvent(BaseModel):
    """
    The common internal event model. 
    Every piece of data from Binance or MT5 must be converted into this format.
    """
    venue: str
    instrument: str
    event_type: EventType
    exchange_timestamp: int  # ms since epoch
    receive_timestamp: int   # ms since epoch
    sequence_id: Optional[int] = None
    price: Optional[float] = None
    quantity: Optional[float] = None
    side: Optional[Side] = None
    aggressor_source: Optional[AggressorSource] = None
    source: str

    class Config:
        frozen = True  # Makes events immutable (cannot be changed once created)