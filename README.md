# FLOWIQ --- AI-Powered Liquidation & Short-Squeeze Intelligence

**FLOWIQ (OrderFlow Intelligence AI)** is a cryptocurrency derivatives
and order-flow intelligence terminal focused on **BTCUSD**. It brings
together live exchange market telemetry, order-book and DOM analytics,
liquidity heatmaps, executed trade flow, estimated liquidation exposure,
evidence-based squeeze checks, historical Parquet research, strategy
replay/backtesting, and Gemini-assisted market interpretation.

**Assessment:** Booming Bulls Crypto & AI Team --- Technical Assessment\
**Project:** AI Liquidation & Short-Squeeze Detector\
**Repository:** https://github.com/RupeshShinde24/FLOWIQ\
**Primary demonstration instrument:** `BTCUSD`\
**Submission deadline:** 4 December 2026

> **Important scope and risk disclaimer**\
> FLOWIQ is an analytical, research, and visualization prototype. It
> does not place exchange orders, execute real-money trades, manage
> trading accounts, or require private trading credentials. Liquidation
> exposure and zones are model estimates, not confirmed exchange
> liquidation executions. Squeeze checklist scores are counts of
> observed conditions, not calibrated probabilities or trade
> recommendations. Historical replay results depend on the quality and
> coverage of recorded data and are not proof of future profitability.

------------------------------------------------------------------------

## Table of contents

-   [Project objective](#project-objective)
-   [What FLOWIQ does](#what-flowiq-does)
-   [Dashboard areas](#dashboard-areas)
-   [Market data and processing
    architecture](#market-data-and-processing-architecture)
-   [Analytics and intelligence
    engines](#analytics-and-intelligence-engines)
-   [Historical storage, research, and
    backtesting](#historical-storage-research-and-backtesting)
-   [API and WebSocket interfaces](#api-and-websocket-interfaces)
-   [Technology stack](#technology-stack)
-   [Repository structure](#repository-structure)
-   [Setup and configuration](#setup-and-configuration)
-   [Running FLOWIQ](#running-flowiq)
-   [Data requirements and
    interpretation](#data-requirements-and-interpretation)
-   [Validation status](#validation-status)
-   [Known limitations and engineering
    safeguards](#known-limitations-and-engineering-safeguards)
-   [Suggested assessment
    demonstration](#suggested-assessment-demonstration)
-   [Future roadmap](#future-roadmap)
-   [Disclaimer](#disclaimer)

------------------------------------------------------------------------

## Project objective

Crypto derivatives markets can move rapidly when leveraged positioning,
order-book liquidity, aggressive trade flow, and liquidation pressure
interact. FLOWIQ is designed to make those conditions easier to inspect
in one explainable terminal.

The platform follows a layered principle:

1.  **Market data first** --- acquire and normalize exchange events and
    derivatives snapshots.
2.  **Deterministic analytics second** --- calculate DOM, order flow,
    CVD/delta, footprint, heatmap, volume profile, and estimated
    liquidation context.
3.  **Evidence-based signal interpretation third** --- evaluate explicit
    squeeze conditions and invalidation context.
4.  **AI-assisted explanation last** --- use Gemini to summarize the
    available telemetry, with a deterministic fallback.

The primary use case is to help an analyst inspect whether current
market conditions contain evidence consistent with a potential
long-squeeze or short-squeeze scenario, and to understand the data
behind that assessment.

## What FLOWIQ does

-   Connects to Delta Exchange market-data WebSockets for live
    instrument-level market events.
-   Retrieves a separate Binance derivatives snapshot, including
    available open interest, funding, volume, long/short positioning,
    and mark/index context.
-   Processes order-book depth, trades, DOM, spread, and imbalance.
-   Builds order-flow views including CVD, short-term delta, trade tape,
    and footprint.
-   Maintains time-bucketed liquidity observations for heatmap
    visualization.
-   Calculates volume-at-price distributions and Point of Control (POC),
    with historical profile support from recorded data.
-   Estimates long- and short-side liquidation exposure and price zones
    from available market/derivatives context.
-   Evaluates squeeze evidence using an explicit three-condition
    checklist and data-readiness checks.
-   Provides Gemini-assisted market briefs when `GEMINI_API_KEY` is
    configured; otherwise uses deterministic telemetry-based fallback
    behaviour.
-   Records market data in partitioned Parquet storage and exposes
    historical research and replay/backtesting APIs.
-   Provides alert/event and system-monitoring views for signals, feed
    state, and diagnostics.

## Dashboard areas

The React dashboard is organized into eight primary areas.

  -----------------------------------------------------------------------
  Dashboard area                      Purpose
  ----------------------------------- -----------------------------------
  **Derivatives Intelligence**        Open interest, OI change, funding,
                                      futures volume, long/short
                                      positioning, and derivatives
                                      context from the available
                                      snapshot.

  **Liquidation Intelligence**        Estimated long/short liquidation
                                      pressure, estimated exposure,
                                      leverage/liquidity context, and
                                      price-level zones. Actual
                                      exchange-reported liquidation
                                      events are a separate data category
                                      and are not inferred from
                                      estimates.

  **Order Flow Intelligence / Order   DOM, bid/ask depth, spread,
  Flow Terminal**                     imbalance, Time & Sales, heatmap,
                                      CVD, 1-minute delta, footprint, and
                                      volume profile.

  **Squeeze Detection**               Long- and short-squeeze evidence
                                      checklists, readiness state,
                                      evidence score, positioning
                                      context, and invalidation
                                      conditions.

  **Gemini AI Intelligence**          Telemetry-grounded market summary,
                                      regime/scenario interpretation,
                                      triggers, and invalidation context,
                                      with deterministic fallback.

  **Historical Research**             Historical volume-at-price profile,
                                      POC, available recorded-data
                                      diagnostics, and strategy
                                      replay/backtesting when the
                                      required trade and full-book
                                      history is available.

  **Alerts & Events**                 Signal-related events and
                                      supporting squeeze/liquidation
                                      watch information. Availability
                                      depends on the current feed and
                                      generated events.

  **System Monitoring**               WebSocket/feed health, data
                                      availability, and operational
                                      diagnostics.
  -----------------------------------------------------------------------

### Order-flow visualizations

The order-flow area brings several views together:

-   **DOM:** current bid/ask depth, best prices, spread, and book
    imbalance.
-   **Time & Sales:** recent executed trades with available
    aggressor-side classification.
-   **Price chart:** instrument price/candles and relevant analytical
    overlays.
-   **Liquidity heatmap:** time-bucketed resting bid/ask liquidity
    observations around market price.
-   **CVD and delta:** cumulative buy-minus-sell volume and short-term
    net classified trade volume.
-   **Footprint:** buy/sell volume aggregated by price and time bucket.
-   **Volume Profile:** traded volume distributed by price, including
    POC and available value-area context.

The dashboard only plots historical samples that are actually available
from the feed or archive. Missing observations are not silently
fabricated or interpolated.

## Market data and processing architecture

``` text
Delta Exchange market-data WebSocket
  ├─ order-book depth
  ├─ executed trades
  └─ instrument market events
              │
              ▼
       Delta connector
              │
              ▼
     Event normalization
              │
              ├────────────── Binance derivatives snapshot poller
              │                 ├─ open interest / change
              │                 ├─ funding rate
              │                 ├─ futures volume
              │                 ├─ long/short ratio (when available)
              │                 └─ mark / index context
              ▼
       FastAPI backend
              │
              ├─ DOM engine
              ├─ Order-flow / CVD engine
              ├─ Footprint engine
              ├─ Heatmap engine
              ├─ Volume Profile engine
              ├─ Liquidation engine
              ├─ Signal engine
              ├─ Gemini intelligence engine
              ├─ Parquet recorder / bounded Parquet readers
              ├─ Historical research engine
              └─ Historical strategy backtesting engine
              │
              ├──────── HTTP APIs
              └──────── WebSocket: /ws/{instrument}
                              │
                              ▼
                  React + TypeScript + Vite
                              │
                  Eight dashboard intelligence areas
```

### Data-source distinction

-   **Delta Exchange** supplies the live market event stream used for
    the configured instrument(s).
-   **Binance derivatives** is a separate snapshot source. The current
    polling implementation obtains a BTCUSDT derivatives snapshot and
    distributes it to configured dashboard instruments. It should
    therefore be treated as shared BTCUSDT context, not as independently
    verified derivatives data for every Delta instrument.
-   The primary assessment demonstration is `BTCUSD`. Additional
    configured instruments should be treated as configuration-dependent
    and should not be described as fully validated without
    instrument-by-instrument testing.

## Analytics and intelligence engines

  --------------------------------------------------------------------------
  Engine / module                        Responsibility
  -------------------------------------- -----------------------------------
  `app.connectors.delta`                 Delta Exchange market-data
                                         WebSocket connection and event
                                         ingestion.

  `app.connectors.binance_derivatives`   Retrieves the separate derivatives
                                         snapshot.

  `app.normalization`                    Common event representation for
                                         downstream processing.

  `app.dom`                              Bid/ask book state, best prices,
                                         mid-price, spread, depth, and
                                         imbalance.

  `app.analytics`                        Executed-trade order-flow
                                         statistics, CVD, and short-term
                                         delta.

  `app.footprint`                        Time/price aggregation of buy and
                                         sell traded volume.

  `app.heatmap`                          Time-based liquidity buckets from
                                         order-book observations; the main
                                         processing flow uses 250 ms book
                                         buckets.

  `app.volume_profile`                   Volume-at-price distribution, POC,
                                         and available value-area analysis.

  `app.liquidity`                        Estimated liquidation exposure,
                                         long/short pressure, and
                                         price-level zones.

  `app.signal_engine`                    Structured market signal evaluation
                                         and signal history.

  `app.ai`                               Gemini-assisted market synthesis
                                         and deterministic fallback.

  `app.recorder`                         Buffered recording of trades, depth
                                         updates, and full-book snapshots to
                                         Parquet.

  `app.historical_research`              Historical trade/DOM research from
                                         supported Parquet archives.

  `app.backtesting`                      Deterministic replay of the
                                         configured signal rules against
                                         recorded trades and valid full-book
                                         snapshots.

  `app.parquet_store`                    Shared bounded readers for legacy
                                         Parquet files and immutable
                                         recorder parts.
  --------------------------------------------------------------------------

### Liquidation intelligence: estimates versus confirmed events

FLOWIQ distinguishes two different concepts:

1.  **Estimated liquidation exposure / zones:** model-derived analytical
    levels and pressure based on the available market price, order-book,
    and derivatives context.
2.  **Exchange-confirmed liquidation events:** actual liquidation
    messages reported by an exchange feed, if such a feed is available
    and connected.

An estimated zone is not evidence that an exchange liquidation order has
executed. Historical estimated exposure is also not an exchange-reported
historical liquidation series. The interface and documentation label
these concepts separately.

### Squeeze checklist

The current frontend checklist evaluates three conditions for each
direction.

  -----------------------------------------------------------------------
  Evidence condition      Long-squeeze checklist  Short-squeeze checklist
  ----------------------- ----------------------- -----------------------
  Relevant liquidation    Long-side pressure ≥    Short-side pressure ≥
  pressure                45%                     45%

  DOM imbalance           Below -0.10             Above +0.10

  One-minute order-flow   Negative                Positive
  delta
  -----------------------------------------------------------------------

The three checks produce a checklist score:

    Conditions met   Score
  ---------------- -------
            0 of 3       0
            1 of 3      33
            2 of 3      67
            3 of 3     100

The dashboard classifies the checklist as **Neutral**, **Watch**, or
**Potential Setup**. Required live data must be ready before the score
is considered valid. Funding and open interest provide additional
positioning context; they are not direct inputs to this three-condition
score.

**Interpretation:** 67/100 means two of the three configured conditions
are currently met. It does not mean there is a 67% probability that a
squeeze will occur. The score is a transparent condition count, not a
statistically calibrated forecast.

### Gemini AI intelligence

The backend exposes `/api/intelligence/{instrument}` through
`GeminiIntelligenceEngine`.

-   Configured model: `gemini-2.5-flash`.
-   Configuration: `GEMINI_API_KEY`.
-   When configured and available, Gemini generates a market
    interpretation from the available structured telemetry.
-   If the key is absent or the AI service is unavailable, the backend
    can return deterministic telemetry-based fallback output.

AI output is an explanatory layer. It does not replace the deterministic
calculations, raw market data, or evidence checklist.

## Historical storage, research, and backtesting

### Parquet recording

The recorder stores market data in date-partitioned Parquet archives.
The current storage design supports:

-   `trades_parts/*.parquet` --- immutable trade-recording parts.
-   `depth_parts/*.parquet` --- immutable incremental depth-recording
    parts.
-   `depth_book_parts/*.parquet` --- immutable full order-book snapshot
    parts.
-   Legacy consolidated files such as `trades.parquet`, `depth.parquet`,
    and `depth_book.parquet` remain readable for backward compatibility.

New recordings use immutable part files so that a reader does not need
to read a file while it is being rewritten. Temporary writer files use a
`.tmp` suffix and are not treated as completed Parquet parts. Existing
daily archives are not intentionally rewritten by the current recorder
workflow.

### Historical research

The historical research layer reads recorded trade and available
full-book data. It supports historical price-level volume analysis and
provides diagnostics about the data found in the selected lookback
window.

Historical profile functionality includes:

-   Total recorded volume in the selected window.
-   Volume-at-price levels.
-   Point of Control (POC).
-   Available validation and archive-coverage diagnostics.

### Strategy backtesting / replay

The backend provides `GET` and `POST /api/backtest/{instrument}`. The
Historical Research page loads profile/research information separately;
the heavier backtest is explicitly started by the user with **Run
backtest**.

The replay engine uses recorded exchange-confirmed buy/sell trades and
valid recorded full-book snapshots. It does **not** synthesize missing
DOM levels or unseen price paths.

The API can report:

-   Signals and completed trades.
-   Wins and losses.
-   Win-rate percentage.
-   Net P&L in points after configured estimated costs.
-   Profit factor and expectancy when calculable.
-   Maximum drawdown.
-   Open position state.
-   Missing/invalid trade and DOM diagnostics.
-   `ok`, `no_trades`, or `insufficient_data` status.

The replay uses the recorded book mid at signal time for entry and
subsequent valid recorded-book mids for stop/target evaluation. An open
trade at the end of the data window remains open; it is not force-closed
merely to create a completed result.

Example request:

``` http
GET http://127.0.0.1:8000/api/backtest/BTCUSD?days=7
```

Optional cost parameters:

``` http
POST http://127.0.0.1:8000/api/backtest/BTCUSD?days=7&fee_bps=0&slippage_bps=0
```

-   `days`: recent UTC date partitions to scan (1--365; default 7).
-   `fee_bps`: estimated fee in basis points per side.
-   `slippage_bps`: estimated slippage in basis points per side.

**Data sufficiency is essential.** A faithful replay requires
exchange-confirmed buy/sell trade labels and recorded two-sided
full-book snapshots. Older `depth.parquet` event metadata alone cannot
reconstruct full DOM. If the archive lacks the necessary observations,
the engine should return an explicit insufficient-data result rather
than manufacture a backtest.

The reader applies row/file bounds to protect memory and runtime. The
requested lookback is a maximum search window, not a guarantee that
every row in a very large archive is replayed. Diagnostics should be
reviewed when interpreting results.

## API and WebSocket interfaces

Base URL for local development: `http://127.0.0.1:8000`

  --------------------------------------------------------------------------------------
  Interface                              Method                  Purpose
  -------------------------------------- ----------------------- -----------------------
  `/health`                              GET                     Backend health/status
                                                                 response.

  `/api/history/heatmap/{instrument}`    GET                     Available recorded
                                                                 heatmap history.

  `/api/history/candles/{instrument}`    GET                     Available historical
                                                                 candle data.

  `/api/history/research/{instrument}`   GET                     Trade-derived
                                                                 historical research and
                                                                 diagnostics.

  `/api/history/profile/{instrument}`    GET                     Historical volume
                                                                 profile and price-level
                                                                 volume.

  `/api/backtest/{instrument}`           GET / POST              Explicit historical
                                                                 strategy
                                                                 replay/backtest.

  `/api/intelligence/{instrument}`       GET                     AI market
                                                                 interpretation or
                                                                 deterministic fallback.

  `/ws/{instrument}`                     WebSocket               Live instrument
                                                                 telemetry and available
                                                                 engine updates.
  --------------------------------------------------------------------------------------

The WebSocket stream distributes the latest available instrument state,
including applicable DOM, trades, CVD/order flow, footprint, heatmap,
volume profile, candles, derivatives snapshot, liquidation estimates,
and signal updates. Exact fields depend on feed availability and the
current backend message schema.

## Technology stack

  -----------------------------------------------------------------------
  Layer                               Technologies
  ----------------------------------- -----------------------------------
  Backend                             Python, FastAPI, asyncio

  Live communication                  WebSockets

  Market data                         Delta Exchange WebSocket; Binance
                                      derivatives snapshot

  Analytics                           Dedicated Python engines for DOM,
                                      order flow, footprint, heatmap,
                                      volume profile, liquidation, and
                                      signals

  Historical storage                  Parquet, Polars-based bounded
                                      readers

  Frontend                            React, TypeScript, Vite

  Visualization                       Dedicated chart, heatmap,
                                      footprint, tape, volume-profile,
                                      and signal components

  AI                                  Google Gemini (`gemini-2.5-flash`,
                                      optional API key)
  -----------------------------------------------------------------------

## Repository structure

The following is the logical project layout; individual folders may
contain additional components.

``` text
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

## Setup and configuration

### Prerequisites

-   Python 3.10 or newer (use the version supported by the checked-in
    backend dependencies).
-   Node.js and npm compatible with the frontend lockfile.
-   Git.
-   Network access to the configured public market-data endpoints.
-   A Gemini API key only if Gemini-generated analysis is required. The
    deterministic fallback is intended to remain available without it.

### 1. Clone the repository

``` bash
git clone https://github.com/RupeshShinde24/FLOWIQ.git
cd FLOWIQ
```

### 2. Configure the backend

``` powershell
cd backend
python -m venv .venv
.venv\Scripts\Activate.ps1
```

On macOS/Linux:

``` bash
cd backend
python3 -m venv .venv
source .venv/bin/activate
```

Install backend dependencies from the dependency manifest included in
the repository. If the backend manifest is `requirements.txt`, run:

``` bash
pip install -r requirements.txt
```

Configure the application settings using the configuration mechanism and
variable names defined in `backend/app/config/`. Set `GEMINI_API_KEY`
only if Gemini analysis is required. Do not commit API keys or private
credentials to GitHub.

### 3. Configure the frontend

Open a second terminal:

``` bash
cd frontend
npm install
```

Use the frontend scripts defined in `frontend/package.json`. In the
standard Vite development setup, start the frontend with:

``` bash
npm run dev
```

### 4. Start the backend

From the `backend` directory, activate the virtual environment and start
the FastAPI application:

``` bash
uvicorn app.main:app --host 127.0.0.1 --port 8000 --reload
```

If the repository provides a dedicated launcher or different script, use
that checked-in project command.

### 5. Open the dashboard

Open the local Vite URL printed by the frontend development server
(typically `http://127.0.0.1:5173`). The backend health endpoint is:

``` text
http://127.0.0.1:8000/health
```

The exact instrument choices are controlled by backend configuration.
Use `BTCUSD` for the primary assessment demonstration.

> **Configuration note:** This README deliberately avoids inventing
> undocumented environment-variable names or dependency filenames.
> Confirm the exact backend manifest and settings in the checked-out
> repository before running the commands. Keep secrets in local
> environment configuration and out of source control.

## Running FLOWIQ

1.  Start the backend and confirm `/health` responds.
2.  Start the Vite frontend.
3.  Open the dashboard and select the configured demonstration
    instrument (`BTCUSD`).
4.  Confirm WebSocket connection and feed-health indicators.
5.  Inspect Derivatives Intelligence and identify the source/time of the
    derivatives snapshot.
6.  Inspect DOM, Time & Sales, heatmap, CVD/delta, footprint, and volume
    profile.
7.  Review Liquidation Intelligence, keeping estimated zones distinct
    from confirmed events.
8.  Review Squeeze Detection and inspect each checklist condition and
    readiness state.
9.  Open Gemini AI Intelligence and verify either Gemini output or
    deterministic fallback.
10. Open Historical Research. Review the archive diagnostics and volume
    profile; run a backtest explicitly only when sufficient historical
    data is available.
11. Open Alerts & Events and System Monitoring to inspect current events
    and operational state.

## Data requirements and interpretation

-   A connected WebSocket does not automatically mean every analytics
    input is available or fully warmed up.
-   Derivatives metrics are snapshots and may have different instrument
    coverage from the Delta stream.
-   A rolling liquidation exposure window needs time to accumulate
    observations after backend startup; in-memory rolling history can
    reset when the backend restarts.
-   Historical volume profile requires recorded trade data.
-   Historical replay requires both exchange-confirmed trades and valid
    full-book snapshots. An archive containing only incremental depth
    metadata is not sufficient for faithful DOM replay.
-   A `no_trades` result means the replay found no completed trades in
    the selected data window; it is not proof that the strategy never
    generates signals.
-   An `insufficient_data` result is a data-quality/coverage outcome,
    not a performance result.
-   Backtest costs are configurable assumptions. They should be set to
    realistic values before interpreting P&L.
-   Historical volume profile and replay results are research outputs,
    not guarantees of strategy profitability.

## Validation status

The project has undergone iterative source-level development and
targeted checks. The latest documented development checks include:

-   Python syntax compilation for the recorder, shared Parquet storage
    reader, FastAPI application, historical research, and backtesting
    modules.
-   TypeScript/JSX syntax transpilation for the updated frontend files.
-   Frontend TypeScript `tsc --noEmit` completed without reported errors
    in a prior project check.
-   Git staging whitespace validation completed without errors.
-   Git commit and push completed successfully; repository branch
    `master` was pushed with commit `9508132` on 1 December 2026.

The following should be demonstrated on the assessment machine before
claiming full end-to-end validation:

-   Clean installation from the repository's checked-in dependency
    manifests.
-   Full backend startup and endpoint response verification.
-   Live Delta feed continuity and reconnect behaviour.
-   Derivatives snapshot freshness and instrument-source limitations.
-   End-to-end WebSocket-to-dashboard updates.
-   Gemini response and deterministic fallback.
-   Parquet writes and reads across legacy files and immutable part
    directories.
-   Historical profile correctness against recorded trades.
-   Backtest behaviour with adequate full-book snapshots and
    exchange-confirmed trade labels.
-   Squeeze checklist behaviour with representative live or replayed
    data.

A syntax check is not equivalent to a live integration test. The
documentation intentionally separates checks already performed from
demonstrations still required.

## Known limitations and engineering safeguards

1.  **BTCUSDT derivatives context:** the current Binance derivatives
    polling component obtains a BTCUSDT snapshot and distributes it to
    configured instruments. Do not interpret it as a separately sourced
    derivatives snapshot for every symbol.
2.  **Estimated liquidation model:** exposure zones are estimates; they
    are not confirmed liquidation executions or a complete historical
    liquidation tape.
3.  **Warm-up:** rolling exposure and time-window analytics need
    observations to accumulate. In-memory windows may restart empty
    after backend restart.
4.  **Historical coverage:** Parquet archives grow over time. Bounded
    readers cap rows/files for predictable resource use; requested
    lookback days are not an exhaustive replay guarantee.
5.  **Full-book requirement:** backtesting requires recorded valid
    two-sided book snapshots. The engine intentionally refuses to
    synthesize missing DOM.
6.  **Historical replay scope:** the current replay follows the
    configured signal rules and recorded event sequence. It is a
    research implementation, not a broker/exchange execution simulator.
7.  **No live trading:** the platform has no real-money order execution
    or account management.
8.  **Operational validation:** full end-to-end reliability, performance
    under sustained live load, and all configured instruments still
    require demonstration on the target machine.

## Suggested assessment demonstration

A concise technical demonstration can follow this sequence:

1.  **Problem and objective** --- explain liquidation-driven volatility
    and the need to combine derivatives positioning with order-flow
    evidence.
2.  **Architecture** --- show the Delta stream, Binance derivatives
    snapshot, backend engines, Parquet recorder, APIs, WebSocket, and
    React terminal.
3.  **Live connectivity** --- show `/health`, WebSocket state, feed
    health, and incoming market events.
4.  **Derivatives intelligence** --- explain OI, funding, futures
    volume, and the BTCUSDT snapshot-source caveat.
5.  **Order flow** --- demonstrate DOM, spread/imbalance, Time & Sales,
    heatmap, CVD/delta, footprint, and volume profile.
6.  **Liquidation intelligence** --- explain estimated exposure and
    explicitly distinguish it from confirmed liquidation events.
7.  **Squeeze detection** --- walk through the three conditions,
    readiness gate, score, classification, and invalidation.
8.  **Gemini intelligence** --- demonstrate Gemini output or the
    deterministic fallback.
9.  **Historical research** --- show recorded Parquet archive
    diagnostics, volume-at-price, and POC.
10. **Backtesting** --- run only when the archive has exchange-confirmed
    trades and valid full-book snapshots; explain `insufficient_data`
    honestly if it is returned.
11. **Alerts and monitoring** --- show events, feed health, and
    operational diagnostics.
12. **Engineering decisions and limitations** --- explain why missing
    DOM is not synthesized, why estimates are labelled, and what remains
    in the future roadmap.

## Future roadmap

### Stage A --- Data reliability

-   Strengthen exchange sequence and data-integrity validation.
-   Improve reconnect and recovery handling.
-   Expand feed-health diagnostics.
-   Validate consistency across data sources and instrument mappings.

### Stage B --- Liquidation intelligence

-   Improve and document the estimation methodology.
-   Calibrate estimates against available exchange-reported liquidation
    observations.
-   Preserve clear separation between estimated exposure and confirmed
    events.
-   Measure historical zone quality when reliable reference data is
    available.

### Stage C --- Squeeze intelligence

-   Validate checklist behaviour over a larger historical sample.
-   Study price/open-interest divergence.
-   Add funding and positioning changes as contextual evidence without
    obscuring the current checklist logic.
-   Evaluate thresholds, false positives, and missed scenarios.

### Stage D --- AI intelligence

-   Improve structured market-context inputs.
-   Evaluate output consistency and scenario quality.
-   Keep deterministic analytics as the source of measurable evidence.

### Stage E --- Historical research and performance

-   Expand historical replay and archive coverage.
-   Add structured signal-outcome evaluation.
-   Calculate performance metrics only from recorded and validated
    outcomes.
-   Compare behaviour across market regimes.

### Stage F --- Operational readiness

-   Improve deployment and configuration management.
-   Add automated unit and integration tests.
-   Expand structured logging and monitoring.
-   Test resilience under sustained live market conditions.

------------------------------------------------------------------------

## Disclaimer

FLOWIQ is a technical assessment prototype for research, analytics, and
visualization. It is not financial advice, an investment recommendation,
or an automated trading system. Market data may be delayed, incomplete,
unavailable, or inconsistent. Estimated liquidation levels, squeeze
checklist scores, AI summaries, and historical replay statistics should
not be treated as certainty about future price movements or trading
outcomes.
