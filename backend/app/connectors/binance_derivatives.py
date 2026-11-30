
import asyncio
import json
import os
import urllib.error
import urllib.request
from typing import Any, Dict, Optional

DELTA_API_BASE = "https://api.india.delta.exchange"
BINANCE_FAPI_BASE = "https://fapi.binance.com"
COINGLASS_BASE = "https://open-api.coinglass.com"


def _fetch_json_sync(
    url: str,
    headers: Optional[Dict[str, str]] = None,
    timeout: float = 4.0,
) -> Optional[Any]:
    proxy_url = os.getenv("BINANCE_PROXY_URL", "").strip()
    handlers = []

    if proxy_url:
        handlers.append(
            urllib.request.ProxyHandler({
                "http": proxy_url,
                "https": proxy_url,
            })
        )

    opener = urllib.request.build_opener(*handlers)
    req_headers = {"User-Agent": "OrderFlowTerminal/1.0"}

    if headers:
        req_headers.update(headers)

    req = urllib.request.Request(url, headers=req_headers)

    try:
        with opener.open(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8")
            return json.loads(raw)
    except (
        urllib.error.URLError,
        TimeoutError,
        json.JSONDecodeError,
        OSError,
    ):
        return None


def _to_float(val: Any) -> Optional[float]:
    if val is None or val == "":
        return None

    try:
        f = float(val)
        return f if f == f else None
    except (TypeError, ValueError):
        return None


def _extract_long_short_ratio(data: Any) -> Optional[float]:
    if isinstance(data, list) and data:
        item = data[0]
        if isinstance(item, dict):
            return _to_float(item.get("longShortRatio"))

    return None


async def fetch_binance_derivatives_snapshot(
    symbol: str = "BTCUSDT",
) -> Dict[str, Any]:
    """Fetch derivatives metrics from Delta India first, with Binance/CoinGlass fallback."""

    sym = symbol.upper()

    # Map Binance USDⓈ-M symbols to Delta Exchange India instruments
    delta_symbol_map = {
        "BTCUSDT": "BTCUSD",
        "ETHUSDT": "ETHUSD",
        "SOLUSDT": "SOLUSD",
        "XRPUSDT": "XRPUSD",
        "BNBUSDT": "BNBUSD",
        "DOGEUSDT": "DOGEUSD",
        "AVAXUSDT": "AVAXUSD",
        "SUIUSDT": "SUIUSD",
    }

    delta_sym = delta_symbol_map.get(sym, sym)

    # 1. Primary provider: Delta Exchange India
    delta_resp = await asyncio.to_thread(
        _fetch_json_sync,
        f"{DELTA_API_BASE}/v2/tickers/{delta_sym}",
    )

    if (
        isinstance(delta_resp, dict)
        and delta_resp.get("success")
        and isinstance(delta_resp.get("result"), dict)
    ):
        res = delta_resp["result"]

        oi_usd = _to_float(res.get("oi_value_usd"))
        oi_change_6h_usd = _to_float(res.get("oi_change_usd_6h"))

        oi_change_pct: Optional[float] = None

        if oi_usd is not None and oi_change_6h_usd is not None:
            prev_oi = oi_usd - oi_change_6h_usd

            if prev_oi > 0:
                oi_change_pct = (oi_change_6h_usd / prev_oi) * 100.0

        funding_raw = _to_float(res.get("funding_rate"))
        funding_pct = funding_raw * 100.0 if funding_raw is not None else None

        # Delta does not provide this account-ratio metric in the
        # ticker response. Retrieve it independently from Binance.
        ls_data = await asyncio.to_thread(
            _fetch_json_sync,
            f"{BINANCE_FAPI_BASE}/futures/data/globalLongShortAccountRatio"
            f"?symbol={sym}&period=5m&limit=1",
        )

        long_short_ratio = _extract_long_short_ratio(ls_data)

        return {
            "available": True,
            "symbol": delta_sym,
            "source": "Delta India Ticker",
            "open_interest": oi_usd,
            "oi_change_pct": oi_change_pct,
            "funding_rate": funding_pct,
            "futures_volume_24h": _to_float(res.get("turnover")),
            "long_short_ratio": long_short_ratio,
            "mark_price": _to_float(res.get("mark_price")),
            "index_price": _to_float(res.get("spot_price")),
        }

    # 2. Binance FAPI fallback
    premium, oi_data, ticker_24h, ls_ratio = await asyncio.gather(
        asyncio.to_thread(
            _fetch_json_sync,
            f"{BINANCE_FAPI_BASE}/fapi/v1/premiumIndex?symbol={sym}",
        ),
        asyncio.to_thread(
            _fetch_json_sync,
            f"{BINANCE_FAPI_BASE}/fapi/v1/openInterest?symbol={sym}",
        ),
        asyncio.to_thread(
            _fetch_json_sync,
            f"{BINANCE_FAPI_BASE}/fapi/v1/ticker/24hr?symbol={sym}",
        ),
        asyncio.to_thread(
            _fetch_json_sync,
            f"{BINANCE_FAPI_BASE}/futures/data/globalLongShortAccountRatio"
            f"?symbol={sym}&period=5m&limit=1",
        ),
    )

    if any(x is not None for x in (premium, oi_data, ticker_24h, ls_ratio)):
        funding_b = (
            _to_float(premium.get("lastFundingRate"))
            if isinstance(premium, dict)
            else None
        )

        return {
            "available": True,
            "symbol": sym,
            "source": "Binance FAPI",
            "open_interest": (
                _to_float(oi_data.get("openInterest"))
                if isinstance(oi_data, dict)
                else None
            ),
            "oi_change_pct": None,
            "funding_rate": (
                funding_b * 100.0 if funding_b is not None else None
            ),
            "futures_volume_24h": (
                _to_float(ticker_24h.get("volume"))
                if isinstance(ticker_24h, dict)
                else None
            ),
            "long_short_ratio": _extract_long_short_ratio(ls_ratio),
            "mark_price": (
                _to_float(premium.get("markPrice"))
                if isinstance(premium, dict)
                else None
            ),
            "index_price": (
                _to_float(premium.get("indexPrice"))
                if isinstance(premium, dict)
                else None
            ),
        }

    # 3. CoinGlass fallback
    coinglass_symbol_map = {
        "BTCUSDT": "BTC",
        "ETHUSDT": "ETH",
        "SOLUSDT": "SOL",
        "XRPUSDT": "XRP",
        "BNBUSDT": "BNB",
        "DOGEUSDT": "DOGE",
        "AVAXUSDT": "AVAX",
        "SUIUSDT": "SUI",
    }

    cg_symbol = coinglass_symbol_map.get(sym, sym.replace("USDT", ""))

    cg_oi = await asyncio.to_thread(
        _fetch_json_sync,
        f"{COINGLASS_BASE}/public/v2/open_interest?symbol={cg_symbol}",
    )

    if (
        isinstance(cg_oi, dict)
        and isinstance(cg_oi.get("data"), list)
        and len(cg_oi["data"]) > 0
    ):
        row = cg_oi["data"][0]

        rate_cg = _to_float(row.get("rate"))
        ls_long = _to_float(row.get("longRate"))
        ls_short = _to_float(row.get("shortRate"))

        ls_val = (
            ls_long / ls_short
            if ls_long is not None
            and ls_short is not None
            and ls_short != 0
            else None
        )

        return {
            "available": True,
            "symbol": sym,
            "source": "CoinGlass",
            "open_interest": _to_float(row.get("openInterest")),
            "oi_change_pct": None,
            "funding_rate": (
                rate_cg * 100.0 if rate_cg is not None else None
            ),
            "futures_volume_24h": _to_float(row.get("volUsd24h")),
            "long_short_ratio": ls_val,
            "mark_price": None,
            "index_price": None,
        }

    return {
        "available": False,
        "symbol": sym,
        "source": "Unavailable",
        "open_interest": None,
        "oi_change_pct": None,
        "funding_rate": None,
        "futures_volume_24h": None,
        "long_short_ratio": None,
        "mark_price": None,
        "index_price": None,
    }
