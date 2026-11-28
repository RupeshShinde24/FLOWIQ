# FLOWIQ — AI-Powered Liquidation & Short-Squeeze Intelligence

**FLOWIQ (OrderFlow Intelligence AI)** is a real-time cryptocurrency derivatives, order-flow, and liquidation intelligence terminal focused on **BTCUSD**. It combines WebSocket market telemetry, order-book and heatmap analytics, estimated liquidation zones, evidence-based long/short squeeze scoring, historical Parquet volume profiles, and Gemini-powered market synthesis in a multi-view React/TypeScript dashboard backed by Python/FastAPI.

> **Disclaimer:** This platform is an analytical, research, and visualization prototype built for the Booming Bulls Technical Assessment. It does **not** execute real-money trades, place exchange orders, manage user accounts, or treat estimated liquidation levels as confirmed exchange liquidation orders.

---

## Key Features

- **Real-Time Order Flow Terminal (`Order Flow Terminal`)**
  - DOM and Time & Sales with bid/ask depth, book imbalance, spread, and recent aggressor trade tape.
  - BTCUSD chart and liquidity with `15s`, `1m`, `5m`, and `15m` timeframe switching, market structure levels, and estimated liquidation zone lines.
  - Liquidity heatmap tracking order-book depth buckets around the current mid price.
  - CVD, 1m Delta, 7D Volume Profile, and Live Footprint for order-flow analysis, imbalance, and Point of Control (`POC`) / Value Area (`VA`) inspection.

- **Liquidation Intelligence (`Liquidation Intelligence`)**
  - Displays estimated Long and Short Liquidation Pressure, 24h estimated liquidation exposure, and leverage/liquidity zones.
  - Distinguishes estimated liquidation zones and pressure from exchange-confirmed liquidation events.

- **Squeeze Detection (`Squeeze Detection`)**
  - Evaluates Long Squeeze and Short Squeeze conditions using three evidence checks:
    - Liquidation pressure of at least 45% on the relevant side.
    - Order-book imbalance below -0.10 for long-squeeze conditions or above +0.10 for short-squeeze conditions.
    - Negative 1-minute order-flow delta for long-squeeze conditions or positive 1-minute order-flow delta for short-squeeze conditions.
  - Requires the relevant live data feeds to be ready before producing a valid score.
  - Uses a checklist score of 0, 33, 67, or 100, classified as Neutral, Watch, or Potential Setup.
  - Funding and open interest are displayed as additional positioning context; they are not direct inputs to this three-condition score.
  - Displays evidence and invalidation conditions for each squeeze direction.

- **AI Market Intelligence (`AI Market Intelligence`)**
  - Connects to `/api/intelligence/{instrument}` (`GeminiIntelligenceEngine`) to generate telemetry-grounded market briefs using Gemini (`gemini-2.5-flash`) when `GEMINI_API_KEY` is configured.
  - Provides a deterministic telemetry fallback when no API key is configured.

- **Alerts & Events (`Alerts & Events`)**
  - Aggregates active and closed signal events alongside elevated estimated liquidation pressure and squeeze-watch alerts.

- **Historical Analytics & System Monitoring (`Historical Analytics` & `System Monitoring`)**
  - Queries `/api/history/profile/{instrument}` over recorded Parquet archives (`trades.parquet` and `depth.parquet`) to surface historical `POC` and price-level volume distributions.
  - Provides live WebSocket, feed health, buffer, and engine diagnostics.

---

## System Architecture

```text
Exchange Feeds (Delta Exchange WS + Derivatives Snapshot)
        │
        ▼
FastAPI Backend (Python)
 ├── Connectors & Engines (DOM, OrderFlow/CVD, Footprint, Heatmap, VolumeProfile, Liquidation, Signal)
 ├── ParquetRecorder (Partitioned trades.parquet & depth.parquet under backdata/parquet/)
 ├── GeminiIntelligenceEngine (GET /api/intelligence/{instrument})
 ├── Historical Profile Query (GET /api/history/profile/{instrument})
 └── WebSocket Stream (WS /ws/{instrument})
        │
        ▼
React + TypeScript + Vite Frontend (127.0.0.1:5173 / static dist/)
```
