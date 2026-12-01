# FLOWIQ — Crypto & AI Liquidation and Short-Squeeze Intelligence

**FLOWIQ (OrderFlow Intelligence AI)** is a cryptocurrency derivatives and order-flow intelligence platform built to help users investigate market conditions that may precede liquidation-driven volatility, long squeezes, and short squeezes. It combines live exchange market events, derivatives context, order-book analytics, liquidity visualization, liquidation estimates, explainable signal checks, historical research, strategy replay, and AI-assisted market interpretation in one dashboard.

**Assessment:** Booming Bulls Crypto & AI Team — Crypto & AI Project Challenge  
**Selected project:** AI Liquidation & Short-Squeeze Detector  
**Repository:** https://github.com/RupeshShinde24/FLOWIQ  
**Crypto-asset scope:** Bitcoin (BTC), Ethereum (ETH), Solana (SOL), and other exchange-supported instruments where configured  
**Primary documented demonstration workflow:** BTCUSD  
**Submission deadline:** 4 December 2026

> [!IMPORTANT]
> FLOWIQ is an analytical, research, and visualization prototype. It does not place exchange orders, execute real-money trades, manage trading accounts, or require private trading credentials. Liquidation exposure and zones are model estimates, not confirmed exchange liquidation executions. Squeeze checklist scores count configured conditions; they are not calibrated probabilities or trade recommendations. Historical replay results depend on the quality and coverage of recorded data and do not establish future profitability.

---

## Contents

- [1. Project overview](#1-project-overview)
- [2. Cryptocurrency coverage and instrument configuration](#2-cryptocurrency-coverage-and-instrument-configuration)
- [3. What FLOWIQ does](#3-what-flowiq-does)
- [4. Dashboard areas](#4-dashboard-areas)
- [5. System architecture and data flow](#5-system-architecture-and-data-flow)
- [6. Market-data sources and data boundaries](#6-market-data-sources-and-data-boundaries)
- [7. Analytics and intelligence engines](#7-analytics-and-intelligence-engines)
- [8. Liquidation intelligence](#8-liquidation-intelligence)
- [9. Long- and short-squeeze detection](#9-long--and-short-squeeze-detection)
- [10. Gemini AI intelligence](#10-gemini-ai-intelligence)
- [11. Historical storage, research, and backtesting](#11-historical-storage-research-and-backtesting)
- [12. API and WebSocket interfaces](#12-api-and-websocket-interfaces)
- [13. Technology stack](#13-technology-stack)
- [14. Repository structure](#14-repository-structure)
- [15. Installation and configuration](#15-installation-and-configuration)
- [16. Running the application](#16-running-the-application)
- [17. Data readiness and interpretation](#17-data-readiness-and-interpretation)
- [18. Validation status](#18-validation-status)
- [19. Known limitations and safeguards](#19-known-limitations-and-safeguards)
- [20. Suggested technical-assessment walkthrough](#20-suggested-technical-assessment-walkthrough)
- [21. Future roadmap](#21-future-roadmap)
- [22. Disclaimer](#22-disclaimer)

---

## 1. Project overview

Cryptocurrency derivatives markets are highly interconnected. Changes in leveraged positioning, funding, open interest, liquidity, aggressive buying or selling, and price action can combine to create conditions in which forced position closures amplify market movement.

FLOWIQ was developed for the **Crypto & AI Project Challenge** to make these market conditions easier to inspect through a unified, explainable terminal. It is intended for cryptocurrency markets rather than a single-asset trading workflow. The platform's instrument-oriented architecture is intended to work with configured exchange instruments representing assets such as:

- **Bitcoin (BTC)** — for example, a BTCUSD or BTCUSDT market, depending on the configured exchange product.
- **Ethereum (ETH)** — for example, an ETH-denominated derivatives market where the corresponding instrument is configured and available from the exchange feed.
- **Solana (SOL)** — for example, a SOL-denominated derivatives market where the corresponding instrument is configured and available from the exchange feed.
- **Other supported crypto assets** — subject to exchange product availability, symbol mapping, and instrument configuration.

The exact live market coverage is determined by the instruments configured in the backend and available through the connected exchange. The primary workflow documented and used for the current assessment demonstration is **BTCUSD**. ETH, SOL, and additional instruments should be enabled and verified against their actual exchange symbols before claiming that every analytics feed is independently live for those markets.

The engineering principle is:

1. **Market data first:** acquire and normalize exchange events and derivatives snapshots.
2. **Deterministic analytics second:** calculate order-book, order-flow, footprint, heatmap, volume-profile, and liquidation context.
3. **Evidence-based interpretation third:** evaluate explicit squeeze conditions and data-readiness gates.
4. **AI-assisted explanation last:** use Gemini to explain the available structured telemetry, with deterministic fallback behaviour.

The goal is not to generate unsupported predictions. FLOWIQ exposes the observations and conditions behind its analytical output so that users can inspect the evidence themselves.

## 2. Cryptocurrency coverage and instrument configuration

FLOWIQ is designed around **crypto instruments**, not a hard-coded assumption that all activity belongs to Bitcoin. Its backend and WebSocket interfaces are instrument-oriented: market events are associated with an instrument, processed by the analytics pipeline, and distributed to the dashboard for that instrument.

### Asset universe

| Crypto asset | Symbol family examples | Coverage description |
|---|---|---|
| Bitcoin | BTC, BTCUSD, BTCUSDT | Primary documented assessment workflow is BTCUSD. |
| Ethereum | ETH, ETHUSD, ETHUSDT | Available when the exchange instrument is configured and the corresponding market feed is verified. |
| Solana | SOL, SOLUSD, SOLUSDT | Available when the exchange instrument is configured and the corresponding market feed is verified. |
| Other supported assets | Exchange-specific symbols | Extendable through instrument configuration and exchange product availability. |

**Important:** asset names and example symbols describe the intended multi-crypto scope; they are not a guarantee that every symbol is currently enabled or that every upstream metric is independently available for each one. Confirm the configured instrument list and live feed status in the running application.

### Instrument-aware processing

The application uses instrument identifiers in its market-data, API, and WebSocket paths. The general flow is:

- Configure the exchange instrument identifier supported by the Delta connector.
- Subscribe to the corresponding market events.
- Normalize events into the backend's internal representation.
- Route the instrument's events through the analytics engines.
- Publish the latest instrument state through the corresponding WebSocket stream.
- Display the available metrics in the dashboard.

The Binance derivatives snapshot described below has a separate source-coverage limitation. A market being selectable or receiving Delta trade/depth events does not mean it also has independently sourced Binance derivatives metrics.

## 3. What FLOWIQ does

- Connects to Delta Exchange market-data WebSockets for configured instrument-level market events.
- Processes order-book depth, executed trades, best bid/ask, spread, and DOM imbalance.
- Retrieves a separate Binance derivatives snapshot containing available open interest, open-interest change, funding, futures volume, long/short positioning, and mark/index context.
- Builds order-flow views including Cumulative Volume Delta (CVD), short-term delta, trade tape, and footprint.
- Maintains time-bucketed liquidity observations for heatmap visualization.
- Calculates volume-at-price distributions and Point of Control (POC), with historical profile support from recorded data.
- Estimates long- and short-side liquidation exposure and price zones from available market and derivatives context.
- Evaluates squeeze evidence using a transparent three-condition checklist and data-readiness checks.
- Provides Gemini-assisted market briefs when `GEMINI_API_KEY` is configured; otherwise, deterministic telemetry-based fallback behaviour is available.
- Records market data in partitioned Parquet storage and exposes historical research and replay/backtesting APIs.
- Provides alert/event and system-monitoring views for signals, feed state, and diagnostics.

## 4. Dashboard areas

The React dashboard is organized into eight primary areas.

| Dashboard area | Purpose |
|---|---|
| **Derivatives Intelligence** | Open interest, OI change, funding, futures volume, long/short positioning, and available derivatives context. The source and freshness of the snapshot must be considered. |
| **Liquidation Intelligence** | Estimated long/short liquidation pressure, exposure, leverage/liquidity context, and price-level zones. Estimated exposure is distinct from actual exchange-reported liquidation events. |
| **Order Flow Intelligence / Order Flow Terminal** | DOM, bid/ask depth, spread, imbalance, Time & Sales, heatmap, CVD, one-minute delta, footprint, and volume profile. |
| **Squeeze Detection** | Long- and short-squeeze evidence checklists, readiness state, evidence score, positioning context, and invalidation conditions. |
| **Gemini AI Intelligence** | Telemetry-grounded market summary, regime/scenario interpretation, triggers, and invalidation context, with deterministic fallback. |
| **Historical Research** | Historical volume-at-price profile, POC, recorded-data diagnostics, and strategy replay/backtesting when required trade and full-book history is available. |
| **Alerts & Events** | Signal-related events and supporting squeeze/liquidation watch information. Availability depends on the current feed and generated events. |
| **System Monitoring** | WebSocket/feed health, data availability, and operational diagnostics. |

### Order-flow visualizations

- **DOM:** current bid/ask depth, best prices, spread, and book imbalance.
- **Time & Sales:** recent executed trades with available aggressor-side classification.
- **Price chart:** instrument price/candles and relevant analytical overlays.
- **Liquidity heatmap:** time-bucketed resting bid/ask liquidity observations around market price.
- **CVD and delta:** cumulative buy-minus-sell volume and short-term net classified trade volume.
- **Footprint:** buy/sell volume aggregated by price and time bucket.
- **Volume Profile:** traded volume distributed by price, including POC and available value-area context.

The dashboard plots historical samples that are actually available from the feed or archive. Missing observations are not silently fabricated or interpolated.

## 5. System architecture and data flow

```text
Delta Exchange market-data WebSocket
  ├── order-book depth updates
  ├── executed trades
  └── instrument market events
               │
               ▼
        Delta connector
               │
               ▼
      Event normalization
               │
       ┌───────┴─────────────────────────────┐
       │                                     │
       ▼                                     ▼
Instrument market events          Binance derivatives snapshot poller
       │                                     ├── open interest / change
       │                                     ├── funding rate
       │                                     ├── futures volume
       │                                     ├── long/short ratio (when available)
       │                                     └── mark / index context
       └──────────────────┬──────────────────┘
                          ▼
                    FastAPI backend
                          │
       ┌──────────────────┼───────────────────────────┐
       │                  │                           │
       ▼                  ▼                           ▼
  DOM engine        Order-flow engine            Footprint engine
  Heatmap engine    Volume Profile engine        Liquidation engine
  Signal engine     Gemini intelligence          Parquet recorder
                    Historical research          Backtesting engine
                          │
                ┌─────────┴─────────┐
                ▼                   ▼
             HTTP APIs        WebSocket /ws/{instrument}
                │                   │
                └─────────┬─────────┘
                          ▼
                React + TypeScript + Vite
                          │
               Eight dashboard intelligence areas
```

### Processing layers

1. **Connectivity:** exchange connectors receive public market events and derivatives snapshots.
2. **Normalization:** incoming events are converted into a common internal representation.
3. **Analytics:** dedicated engines calculate market depth, order flow, footprint, heatmap, volume profile, and liquidity context.
4. **Intelligence:** deterministic signal and squeeze logic evaluate available evidence; Gemini provides an explanatory layer.
5. **Persistence and research:** the recorder stores selected market data in Parquet; historical services read bounded archives.
6. **Distribution and visualization:** FastAPI exposes HTTP endpoints and WebSocket updates to the React dashboard.

## 6. Market-data sources and data boundaries

### Delta Exchange market-data WebSocket

The Delta connector provides the live market-event pipeline for configured instruments. The documented connector handles available:

- Order-book depth updates.
- Executed trade events.
- Instrument-level market information.
- Exchange timestamps and receive timestamps.
- Normalized trade-side information.

Delta market-event coverage depends on the configured product symbol and the actual subscriptions accepted by the exchange. Instrument availability and feed continuity should be checked in the running application.

### Binance derivatives snapshot

A separate derivatives polling component retrieves a **BTCUSDT derivatives snapshot**. The documented implementation polls at a 15-second interval and distributes that snapshot to configured instruments.

Available fields may include:

- Open Interest and Open Interest change.
- Funding rate.
- Futures volume.
- Long/short ratio.
- Mark and index prices.
- Derivatives liquidation-related metrics where the upstream source provides them.

**Source-coverage limitation:** the current polling implementation retrieves BTCUSDT derivatives context and distributes that snapshot to configured instruments. It must not be described as independently sourced BTC, ETH, and SOL derivatives data. A configured ETH or SOL market may have its own Delta market events while the derivatives-context panel is still displaying the shared BTCUSDT snapshot. The dashboard's source labels and timestamps should be used when interpreting these values.

### Feed management

The backend includes asynchronous data processing, WebSocket connection management, instrument-level message distribution, connection cleanup, exception logging, and feed-state information for frontend monitoring. Reconnect continuity, sequence integrity, and long-duration feed stability still require runtime validation on the target machine.

## 7. Analytics and intelligence engines

| Engine / module | Responsibility |
|---|---|
| `app.connectors.delta` | Delta Exchange market-data WebSocket connection and event ingestion. |
| `app.connectors.binance_derivatives` | Retrieves the separate derivatives snapshot. |
| `app.normalization` | Common event representation for downstream processing. |
| `app.dom` | Bid/ask book state, best prices, mid-price, spread, depth, and imbalance. |
| `app.analytics` | Executed-trade order-flow statistics, CVD, and short-term delta. |
| `app.footprint` | Time/price aggregation of buy and sell traded volume. |
| `app.heatmap` | Time-based liquidity buckets from order-book observations; the main processing flow uses 250 ms book buckets. |
| `app.volume_profile` | Volume-at-price distribution, POC, and available value-area analysis. |
| `app.liquidity` | Estimated liquidation exposure, long/short pressure, and price-level zones. |
| `app.signal_engine` | Structured market signal evaluation and signal history. |
| `app.ai` | Gemini-assisted market synthesis and deterministic fallback. |
| `app.recorder` | Buffered recording of trades, depth updates, and full-book snapshots to Parquet. |
| `app.historical_research` | Historical trade/DOM research from supported Parquet archives. |
| `app.backtesting` | Deterministic replay of configured signal rules against recorded trades and valid full-book snapshots. |
| `app.parquet_store` | Shared bounded readers for legacy Parquet files and immutable recorder parts. |

## 8. Liquidation intelligence

FLOWIQ distinguishes two concepts that must not be conflated:

1. **Estimated liquidation exposure and zones:** model-derived analytical levels and pressure based on available market price, order-book, and derivatives context.
2. **Exchange-confirmed liquidation events:** actual liquidation messages reported by an exchange feed, if such a feed is available and connected.

An estimated zone is not evidence that an exchange liquidation order has executed. Historical estimated exposure is also not an exchange-reported historical liquidation series. The interface and documentation label these concepts separately.

The rolling exposure window requires observations to accumulate after backend startup. In-memory rolling history can reset when the backend restarts. Interpretation should account for warm-up, feed availability, and the source coverage of the derivatives snapshot.

## 9. Long- and short-squeeze detection

The current checklist evaluates three configured conditions for each direction.

| Evidence condition | Long-squeeze checklist | Short-squeeze checklist |
|---|---:|---:|
| Relevant liquidation pressure | Long-side pressure ≥ 45% | Short-side pressure ≥ 45% |
| DOM imbalance | Below -0.10 | Above +0.10 |
| One-minute order-flow delta | Negative | Positive |

The three checks produce a condition-count score:

| Conditions met | Score |
|---:|---:|
| 0 of 3 | 0 |
| 1 of 3 | 33 |
| 2 of 3 | 67 |
| 3 of 3 | 100 |

The dashboard classifies the checklist as **Neutral**, **Watch**, or **Potential Setup**. Required live data must be ready before the score is considered valid. Funding and open interest provide additional positioning context; they are not direct inputs to this three-condition score.

**Interpretation:** a score of 67/100 means two of the three configured conditions are met. It does not mean there is a 67% probability that a squeeze will occur. The score is a transparent condition count, not a statistically calibrated forecast.

## 10. Gemini AI intelligence

The backend exposes `/api/intelligence/{instrument}` through `GeminiIntelligenceEngine`.

- **Configured model:** `gemini-2.5-flash`.
- **Configuration:** `GEMINI_API_KEY`.
- When configured and available, Gemini generates a market interpretation from available structured telemetry.
- If the key is absent or the AI service is unavailable, the backend can return deterministic telemetry-based fallback output.

AI output is an explanatory layer. It does not replace deterministic calculations, raw market data, source attribution, or the evidence checklist. The quality and completeness of an AI summary depend on the data supplied to it.

## 11. Historical storage, research, and backtesting

### Parquet recording

The recorder stores market data in date-partitioned Parquet archives. The current storage design supports:

- `trades_parts/*.parquet` — immutable trade-recording parts.
- `depth_parts/*.parquet` — immutable incremental depth-recording parts.
- `depth_book_parts/*.parquet` — immutable full order-book snapshot parts.
- Legacy consolidated files such as `trades.parquet`, `depth.parquet`, and `depth_book.parquet` remain readable for backward compatibility.

New recordings use immutable part files so that a reader does not need to read a file while it is being rewritten. Temporary writer files use a `.tmp` suffix and are not treated as completed Parquet parts. Existing daily archives are not intentionally rewritten by the current recorder workflow.

### Historical research

The historical research layer reads recorded trade and available full-book data. It supports historical price-level volume analysis and diagnostics about the data found in the selected lookback window.

Historical profile functionality includes:

- Total recorded volume in the selected window.
- Volume-at-price levels.
- Point of Control (POC).
- Available validation and archive-coverage diagnostics.

### Strategy backtesting and replay

The backend provides `GET` and `POST /api/backtest/{instrument}`. The Historical Research page loads profile/research information separately; the heavier backtest is explicitly started by the user with **Run backtest**.

The replay engine uses recorded exchange-confirmed buy/sell trades and valid recorded full-book snapshots. It does **not** synthesize missing DOM levels or unseen price paths.

The API can report:

- Signals and completed trades.
- Wins and losses.
- Win-rate percentage.
- Net P&L in points after configured estimated costs.
- Profit factor and expectancy when calculable.
- Maximum drawdown.
- Open position state.
- Missing/invalid trade and DOM diagnostics.
- `ok`, `no_trades`, or `insufficient_data` status.

The replay uses the recorded book mid at signal time for entry and subsequent valid recorded-book mids for stop/target evaluation. An open trade at the end of the data window remains open; it is not force-closed merely to create a completed result.

Example request:

```http
GET http://127.0.0.1:8000/api/backtest/BTCUSD?days=7
```

Optional cost parameters:

```http
POST http://127.0.0.1:8000/api/backtest/BTCUSD?days=7&fee_bps=0&slippage_bps=0
```

- `days`: recent UTC date partitions to scan (1–365; default 7).
- `fee_bps`: estimated fee in basis points per side.
- `slippage_bps`: estimated slippage in basis points per side.

**Data sufficiency is essential.** A faithful replay requires exchange-confirmed buy/sell trade labels and recorded two-sided full-book snapshots. Older `depth.parquet` event metadata alone cannot reconstruct full DOM. If the archive lacks the necessary observations, the engine should return an explicit insufficient-data result rather than manufacture a backtest.

The reader applies row/file bounds to protect memory and runtime. The requested lookback is a maximum search window, not a guarantee that every row in a very large archive is replayed. Diagnostics should be reviewed when interpreting results.

## 12. API and WebSocket interfaces

Base URL for local development: `http://127.0.0.1:8000`

| Interface | Method | Purpose |
|---|---|---|
| `/health` | GET | Backend health/status response. |
| `/api/history/heatmap/{instrument}` | GET | Available recorded heatmap history. |
| `/api/history/candles/{instrument}` | GET | Available historical candle data. |
| `/api/history/research/{instrument}` | GET | Trade-derived historical research and diagnostics. |
| `/api/history/profile/{instrument}` | GET | Historical volume profile and price-level volume. |
| `/api/backtest/{instrument}` | GET / POST | Explicit historical strategy replay/backtest. |
| `/api/intelligence/{instrument}` | GET | AI market interpretation or deterministic fallback. |
| `/ws/{instrument}` | WebSocket | Live instrument telemetry and available engine updates. |

The WebSocket stream distributes the latest available instrument state, including applicable DOM, trades, CVD/order flow, footprint, heatmap, volume profile, candles, derivatives snapshot, liquidation estimates, and signal updates. Exact fields depend on feed availability and the current backend message schema.

## 13. Technology stack

| Layer | Technologies / components |
|---|---|
| Backend | Python, FastAPI, asyncio |
| Live communication | WebSockets |
| Market data | Delta Exchange WebSocket; Binance derivatives snapshot |
| Analytics | Dedicated Python engines for DOM, order flow, footprint, heatmap, volume profile, liquidation, and signals |
| Historical storage | Parquet, Polars-based bounded readers |
| Frontend | React, TypeScript, Vite |
| Visualization | Dedicated chart, heatmap, footprint, tape, volume-profile, and signal components |
| AI | Google Gemini (`gemini-2.5-flash`, optional API key) |

## 14. Repository structure

The following is the logical project layout; individual folders may contain additional components.

```text
FLOWIQ/
├── backend/
│   └── app/
│       ├── ai/
│       ├── analytics/
│       ├── backtesting/
│       ├── config/
│       ├── connectors/
│       ├── dom/
│       ├── footprint/
│       ├── heatmap/
│       ├── historical_research/
│       ├── liquidity/
│       ├── normalization/
│       ├── recorder/
│       ├── volume_profile/
│       ├── main.py
│       ├── parquet_store.py
│       └── signal_engine.py
├── frontend/
│   ├── src/
│   │   ├── alerts/
│   │   ├── analytics/
│   │   ├── charts/
│   │   ├── components/
│   │   ├── dom/
│   │   ├── footprint/
│   │   ├── heatmap/
│   │   ├── hooks/
│   │   ├── layouts/
│   │   ├── services/
│   │   ├── stores/
│   │   ├── types/
│   │   └── volume_profile/
│   ├── package.json
│   └── vite.config.ts
├── .gitignore
└── README.md
```

## 15. Installation and configuration

### Prerequisites

- Python 3.10 or newer (use the version supported by the checked-in backend dependencies).
- Node.js and npm compatible with the frontend lockfile.
- Git.
- Network access to the configured public market-data endpoints.
- A Gemini API key only if Gemini-generated analysis is required. Deterministic fallback behaviour is intended to remain available without it.

### 1. Clone the repository

```bash
git clone https://github.com/RupeshShinde24/FLOWIQ.git
cd FLOWIQ
```

### 2. Configure the backend

```powershell
cd backend
python -m venv .venv
.venv\Scripts\Activate.ps1
```

On macOS/Linux:

```bash
cd backend
python3 -m venv .venv
source .venv/bin/activate
```

Install backend dependencies from the dependency manifest included in the repository. If the backend manifest is `requirements.txt`, run:

```bash
pip install -r requirements.txt
```

Configure application settings using the configuration mechanism and variable names defined in `backend/app/config/`. Set `GEMINI_API_KEY` only if Gemini analysis is required. Do not commit API keys or private credentials to GitHub.

### 3. Configure the frontend

Open a second terminal:

```bash
cd frontend
npm install
```

Use the frontend scripts defined in `frontend/package.json`. In the standard Vite development setup, start the frontend with:

```bash
npm run dev
```

### 4. Start the backend

From the `backend` directory, activate the virtual environment and start the FastAPI application:

```bash
uvicorn app.main:app --host 127.0.0.1 --port 8000 --reload
```

If the repository provides a dedicated launcher or a different script, use that checked-in project command.

### 5. Open the dashboard

Open the local Vite URL printed by the frontend development server (typically `http://127.0.0.1:5173`). The backend health endpoint is:

```text
http://127.0.0.1:8000/health
```

The exact instrument choices are controlled by backend configuration and exchange product availability. Use the documented `BTCUSD` workflow for the primary assessment demonstration. Select ETH- or SOL-related instruments only when those exact products are configured and their feed status is healthy.

> **Configuration note:** This README deliberately avoids inventing undocumented environment-variable names or dependency filenames. Confirm the exact backend manifest and settings in the checked-out repository before running the commands. Keep secrets in local environment configuration and out of source control.

## 16. Running the application

1. Start the backend and confirm `/health` responds.
2. Start the Vite frontend.
3. Open the dashboard and select an instrument that is configured in the backend.
4. Confirm WebSocket connection and feed-health indicators.
5. Inspect Derivatives Intelligence and identify the source and timestamp of the derivatives snapshot.
6. Inspect DOM, Time & Sales, heatmap, CVD/delta, footprint, and volume profile.
7. Review Liquidation Intelligence, keeping estimated zones distinct from confirmed events.
8. Review Squeeze Detection and inspect each checklist condition and readiness state.
9. Open Gemini AI Intelligence and verify either Gemini output or deterministic fallback.
10. Open Historical Research. Review archive diagnostics and volume profile; run a backtest explicitly only when sufficient historical data is available.
11. Open Alerts & Events and System Monitoring to inspect current events and operational state.
12. When demonstrating multiple crypto assets, verify the selected instrument, its live market feed, and the source of each derivatives metric separately. Do not assume the shared BTCUSDT derivatives snapshot represents ETH or SOL derivatives positioning.

## 17. Data readiness and interpretation

- A connected WebSocket does not automatically mean every analytics input is available or fully warmed up.
- Delta market-event coverage and Binance derivatives-snapshot coverage are separate.
- The documented Binance polling component obtains BTCUSDT derivatives context and distributes it to configured instruments; it is not an independent derivatives feed for every symbol.
- A rolling liquidation exposure window needs time to accumulate observations after backend startup; in-memory rolling history can reset when the backend restarts.
- Historical volume profile requires recorded trade data.
- Historical replay requires both exchange-confirmed trades and valid full-book snapshots. An archive containing only incremental depth metadata is not sufficient for faithful DOM replay.
- A `no_trades` result means the replay found no completed trades in the selected data window; it is not proof that the strategy never generates signals.
- An `insufficient_data` result is a data-quality/coverage outcome, not a performance result.
- Backtest costs are configurable assumptions. They should be set to realistic values before interpreting P&L.
- Historical volume profile and replay results are research outputs, not guarantees of strategy profitability.
- Before comparing BTC, ETH, SOL, or other assets, verify instrument mapping, contract denomination, tick/lot conventions, feed timestamps, and the provenance of each metric.

## 18. Validation status

The project has undergone iterative source-level development and targeted checks. The latest documented development checks include:

- Python syntax compilation for the recorder, shared Parquet storage reader, FastAPI application, historical research, and backtesting modules.
- TypeScript/JSX syntax transpilation for the updated frontend files.
- Frontend TypeScript `tsc --noEmit` completed without reported errors in a prior project check.
- Git staging whitespace validation and repository commit/push were performed during the documented development cycle.

The following should be demonstrated on the assessment machine before claiming full end-to-end validation:

- Clean installation from the repository's checked-in dependency manifests.
- Full backend startup and endpoint response verification.
- Live Delta feed continuity and reconnect behaviour.
- Derivatives snapshot freshness and instrument/source limitations.
- End-to-end WebSocket-to-dashboard updates.
- Per-instrument validation for BTC, ETH, SOL, and any other configured markets.
- Gemini response and deterministic fallback.
- Parquet writes and reads across legacy files and immutable part directories.
- Historical profile correctness against recorded trades.
- Backtest behaviour with adequate full-book snapshots and exchange-confirmed trade labels.
- Squeeze checklist behaviour with representative live or replayed data.

A syntax check is not equivalent to a live integration test. The documentation intentionally separates checks already performed from demonstrations still required.

## 19. Known limitations and safeguards

1. **BTCUSDT derivatives context:** the documented Binance derivatives polling component obtains a BTCUSDT snapshot and distributes it to configured instruments. Do not interpret it as a separately sourced derivatives snapshot for every symbol.
2. **Instrument coverage:** the platform is instrument-oriented and intended for multiple crypto markets, but each market must be configured and validated. Do not claim live ETH or SOL coverage unless the corresponding instrument feed has been checked in the running application.
3. **Estimated liquidation model:** exposure zones are estimates; they are not confirmed liquidation executions or a complete historical liquidation tape.
4. **Warm-up:** rolling exposure and time-window analytics need observations to accumulate. In-memory windows may restart empty after backend restart.
5. **Historical coverage:** Parquet archives grow over time. Bounded readers cap rows/files for predictable resource use; requested lookback days are not an exhaustive replay guarantee.
6. **Full-book requirement:** backtesting requires recorded valid two-sided book snapshots. The engine intentionally refuses to synthesize missing DOM.
7. **Historical replay scope:** the current replay follows configured signal rules and the recorded event sequence. It is a research implementation, not a broker/exchange execution simulator.
8. **No live trading:** the platform has no real-money order execution or account management.
9. **Operational validation:** full end-to-end reliability, performance under sustained live load, and all configured instruments still require demonstration on the target machine.

## 20. Suggested technical-assessment walkthrough

A concise technical demonstration can follow this sequence:

1. **Problem and objective:** explain liquidation-driven volatility and why derivatives positioning should be considered alongside order-flow evidence in crypto markets.
2. **Multi-crypto scope:** introduce BTC, ETH, SOL, and the instrument-oriented architecture. Show only the markets actually configured in the running application.
3. **Architecture:** show the Delta stream, Binance derivatives snapshot, backend engines, Parquet recorder, APIs, WebSocket, and React terminal.
4. **Live connectivity:** show `/health`, WebSocket state, feed health, and incoming market events.
5. **Derivatives intelligence:** explain OI, funding, futures volume, and the BTCUSDT snapshot-source caveat.
6. **Order flow:** demonstrate DOM, spread/imbalance, Time & Sales, heatmap, CVD/delta, footprint, and volume profile.
7. **Liquidation intelligence:** explain estimated exposure and distinguish it from confirmed liquidation events.
8. **Squeeze detection:** walk through the three conditions, readiness gate, score, classification, and invalidation.
9. **Gemini intelligence:** demonstrate Gemini output or deterministic fallback.
10. **Historical research:** show recorded Parquet archive diagnostics, volume-at-price, and POC.
11. **Backtesting:** run only when the archive has exchange-confirmed trades and valid full-book snapshots; explain `insufficient_data` honestly if it is returned.
12. **Alerts and monitoring:** show events, feed health, and operational diagnostics.
13. **Engineering decisions and limitations:** explain why missing DOM is not synthesized, why estimates are labelled, how instrument coverage is checked, and what remains in the future roadmap.

## 21. Future roadmap

### Stage A — Data reliability

- Strengthen exchange sequence and data-integrity validation.
- Improve reconnect and recovery handling.
- Expand feed-health diagnostics.
- Validate consistency across data sources and instrument mappings.

### Stage B — Multi-asset coverage

- Verify the supported instrument catalogue and symbol mappings.
- Validate BTC, ETH, SOL, and additional configured instruments independently.
- Source derivatives metrics per instrument rather than reusing BTCUSDT context where independent coverage is required.
- Add instrument-aware data-quality and source-freshness indicators.

### Stage C — Liquidation intelligence

- Improve and document the estimation methodology.
- Calibrate estimates against available exchange-reported liquidation observations.
- Preserve clear separation between estimated exposure and confirmed events.
- Measure historical zone quality when reliable reference data is available.

### Stage D — Squeeze intelligence

- Validate checklist behaviour over a larger historical sample.
- Study price/open-interest divergence.
- Add funding and positioning changes as contextual evidence without obscuring the current checklist logic.
- Evaluate thresholds, false positives, and missed scenarios.

### Stage E — AI intelligence

- Improve structured market-context inputs.
- Evaluate output consistency and scenario quality.
- Keep deterministic analytics as the source of measurable evidence.

### Stage F — Historical research and performance

- Expand historical replay and archive coverage.
- Add structured signal-outcome evaluation.
- Calculate performance metrics only from recorded and validated outcomes.
- Compare behaviour across market regimes and supported crypto assets.

### Stage G — Operational readiness

- Improve deployment and configuration management.
- Add automated unit and integration tests.
- Expand structured logging and monitoring.
- Test resilience under sustained live market conditions.

## 22. Disclaimer

FLOWIQ is a technical assessment prototype for cryptocurrency market research, analytics, and visualization. It is not financial advice, an investment recommendation, or an automated trading system. Market data may be delayed, incomplete, unavailable, or inconsistent. Estimated liquidation levels, squeeze checklist scores, AI summaries, and historical replay statistics should not be treated as certainty about future price movements or trading outcomes.
