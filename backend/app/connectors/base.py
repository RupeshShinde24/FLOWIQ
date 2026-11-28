from abc import ABC, abstractmethod
from typing import AsyncIterator, Any
from app.normalization import MarketEvent

class MarketDataConnector(ABC):
    """
    Abstract base class for all market data connectors.
    Every connector (Binance, MT5) must implement these methods.
    """
    
    # Source capability registry (Phase 2.7.2)
    # Every connector must explicitly declare what it supports.
    CAPABILITIES: dict[str, Any] = {}

    @abstractmethod
    async def connect(self) -> None:
        """Establish connection and load initial snapshots."""
        pass

    @abstractmethod
    async def disconnect(self) -> None:
        """Gracefully close connections and stop streams."""
        pass

    @abstractmethod
    async def subscribe(self, instrument: str) -> None:
        """Subscribe to data streams for a specific instrument."""
        pass

    @abstractmethod
    async def get_snapshot(self, instrument: str) -> Any:
        """Retrieve the current order book snapshot for an instrument."""
        pass

    @abstractmethod
    def stream_events(self) -> AsyncIterator[MarketEvent]:
        """Yield normalized MarketEvents continuously."""
        pass