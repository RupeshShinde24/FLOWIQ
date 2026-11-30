import sys
from pathlib import Path
from pydantic_settings import BaseSettings, SettingsConfigDict

class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", extra="ignore")

    APP_NAME: str = "OrderFlowPlatform"
    DEBUG: bool = True

    if getattr(sys, 'frozen', False):
        # Running as compiled .exe
        BASE_DIR: Path = Path(sys.executable).parent
        RESOURCE_DIR: Path = Path(getattr(sys, '_MEIPASS', BASE_DIR))
        FRONTEND_DIST: Path = RESOURCE_DIR / "frontend_dist"
    else:
        # Running in development
        PROJECT_ROOT: Path = Path(__file__).resolve().parent.parent.parent.parent
        BASE_DIR: Path = PROJECT_ROOT / "backend"
        RESOURCE_DIR: Path = PROJECT_ROOT
        FRONTEND_DIST: Path = PROJECT_ROOT / "frontend" / "dist"

    # Data Folders
    DATA_DIR: Path = BASE_DIR / "backdata"
    PARQUET_DIR: Path = DATA_DIR / "parquet"
    SQLITE_PATH: Path = DATA_DIR / "metadata.db"
    LOG_DIR: Path = BASE_DIR / "logs"
    
    # Journal Folder
    JOURNAL_DIR: Path = BASE_DIR / "Journal"
    JOURNAL_FILE: Path = JOURNAL_DIR / "Trading_Journal.xlsx"

    # Binance Futures Testnet Settings
    BINANCE_API_KEY: str = ""
    BINANCE_API_SECRET: str = ""

    # Binance Testnet Instruments (independent of Delta instruments)
    BINANCE_INSTRUMENTS: list[str] = [
        "BTCUSDT",
        "ETHUSDT",
    ]

    # MT5 Settings
    MT5_LOGIN: int = 0
    MT5_PASSWORD: str = ""
    MT5_SERVER: str = ""

    # Instruments - Multi-Crypto USD Perpetual Futures
    DELTA_INSTRUMENTS: list[str] = [
    "BTCUSD",   # Bitcoin
    "ETHUSD",   # Ethereum
    "SOLUSD",   # Solana
]

settings = Settings()

# Ensure directories exist
for d in (settings.DATA_DIR, settings.PARQUET_DIR, settings.LOG_DIR, settings.JOURNAL_DIR):
    d.mkdir(parents=True, exist_ok=True)