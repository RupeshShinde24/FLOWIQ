from __future__ import annotations

import os
from typing import Any, Dict, Optional

import httpx

from .schemas import build_structured_intelligence


class GeminiIntelligenceEngine:
    def __init__(self, model: str = "gemini-2.5-flash"):
        self.model = model
        self.api_key = os.getenv("GEMINI_API_KEY", "").strip()

    async def analyze_market(
        self,
        instrument: str,
        mid_price: Optional[float],
        cvd_data: Optional[Dict[str, Any]],
        dom_data: Optional[Dict[str, Any]],
        derivatives_data: Optional[Dict[str, Any]],
        liquidation_data: Optional[Dict[str, Any]],
        signal_data: Optional[Dict[str, Any]],
    ) -> Dict[str, Any]:
        cvd_val = (cvd_data or {}).get("cvd")
        delta_val = (cvd_data or {}).get("delta")
        imb_val = (dom_data or {}).get("imbalance")
        spread_val = (dom_data or {}).get("spread")
        oi_val = (derivatives_data or {}).get("open_interest")
        oi_chg_val = (derivatives_data or {}).get("oi_change_pct")
        funding_val = (derivatives_data or {}).get("funding_rate")
        vol_24h_val = (derivatives_data or {}).get("futures_volume_24h")
        long_liq = (liquidation_data or {}).get("long_liq_pressure")
        short_liq = (liquidation_data or {}).get("short_liq_pressure")
        est_liq_usd = (liquidation_data or {}).get("estimated_liquidation_24h_usd")

        prompt = (
            f"You are an institutional crypto order-flow & derivatives analyst for {instrument}.\n"
            f"Provide a concise, high-precision market brief (3 short bullet points: Order Flow Bias, "
            f"Liquidation & Squeeze Risk, Key Levels/Invalidation) using ONLY these live telemetry numbers:\n"
            f"- Mid Price: {mid_price}\n"
            f"- CVD: {cvd_val} | 1m Delta: {delta_val}\n"
            f"- DOM Imbalance: {imb_val} | Spread: {spread_val}\n"
            f"- Open Interest: {oi_val} | OI % Change: {oi_chg_val} | Funding Rate (%): {funding_val}\n"
            f"- Long Liq Pressure (%): {long_liq} | Short Liq Pressure (%): {short_liq} | Est 24h Liq USD: {est_liq_usd}\n"
            f"- Active Signal: {signal_data}\n"
        )

        if not self.api_key:
            bias = "Bearish / Ask-Dominated" if (delta_val or 0) < 0 else "Bullish / Bid-Supported"
            dominant_liq = (
                f"Long liquidation pressure elevated ({long_liq}%)"
                if (long_liq or 0) >= (short_liq or 0)
                else f"Short liquidation pressure elevated ({short_liq}%)"
            )
            summary_text = (
                f"• Order Flow Bias: {bias} (CVD: {cvd_val}, 1m Delta: {delta_val}, DOM Imb: {imb_val}).\n"
                f"• Liquidation & Squeeze Risk: {dominant_liq}; Est. 24h Liq: ${est_liq_usd}.\n"
                f"• Key Levels: Watching live liquidity pockets around {mid_price} (set GEMINI_API_KEY in .env for full Gemini LLM synthesis)."
            )
            status_val = "fallback"
            source_val = "deterministic_telemetry"
        else:
            url = (
                f"https://generativelanguage.googleapis.com/v1beta/models/"
                f"{self.model}:generateContent?key={self.api_key}"
            )
            payload = {
                "contents": [{"parts": [{"text": prompt}]}],
                "generationConfig": {"temperature": 0.2, "maxOutputTokens": 350},
            }

            try:
                async with httpx.AsyncClient(timeout=15.0) as client:
                    resp = await client.post(url, json=payload)
                    resp.raise_for_status()
                    data = resp.json()
                    text = (
                        data.get("candidates", [{}])[0]
                        .get("content", {})
                        .get("parts", [{}])[0]
                        .get("text", "")
                        .strip()
                    )
                    summary_text = text or "No synthesis returned from Gemini."
                    status_val = "ok"
                    source_val = self.model
            except Exception as exc:
                summary_text = f"Gemini API request failed: {exc}"
                status_val = "error"
                source_val = self.model

        structured = build_structured_intelligence(
            instrument=instrument,
            source=source_val,
            summary=summary_text,
            mid_price=mid_price,
            open_interest=oi_val,
            oi_change_pct=oi_chg_val,
            funding_rate=funding_val,
            futures_volume_24h=vol_24h_val,
            cvd=cvd_val,
            delta_1m=delta_val,
            long_liq_pressure=long_liq,
            short_liq_pressure=short_liq,
            dom_imbalance=imb_val,
        )

        result = structured.model_dump()
        result["status"] = status_val
        return result


__all__ = ["GeminiIntelligenceEngine"]