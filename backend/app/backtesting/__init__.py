"""Historical replay backtester for FLOWIQ's Macro-Aware Signal Engine.

Signals are evaluated only when a valid recorded full-book snapshot is present.
No synthetic DOM is constructed. If the requested window lacks full snapshots,
the run returns an explicit insufficient-data result.
"""
from __future__ import annotations

import logging
import math
import time
from collections import defaultdict
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import polars as pl

from app.parquet_store import read_partition_group

logger = logging.getLogger(__name__)


class _Book:
    def __init__(self, bids: dict[float, float], asks: dict[float, float], timestamp: int):
        self.bids = bids
        self.asks = asks
        self.quality = "Valid"
        self.last_timestamp = timestamp

    @property
    def best_bid(self):
        return max(self.bids) if self.bids else None

    @property
    def best_ask(self):
        return min(self.asks) if self.asks else None

    @property
    def mid_price(self):
        if self.best_bid is None or self.best_ask is None:
            return None
        if self.best_bid >= self.best_ask:
            return None
        return (self.best_bid + self.best_ask) / 2.0


class _ReplayStrategy:
    """Deterministic replay of the supplied SignalEngine rules; no Excel writes."""
    TIMEFRAME_MS = 15 * 60 * 1000
    MIN_HISTORY = 20
    # Require a continuous, sampled full-book history for every candle used
    # by the strategy. At a 30-second recording cadence, 10 snapshots means
    # at least five minutes of observed book state in each 15-minute bucket.
    MIN_BOOK_SNAPSHOTS_PER_BUCKET = 10
    MAX_BOOK_AGE_MS = 60_000
    BOOK_SNAPSHOT_INTERVAL_MS = 30_000
    HISTORY_LIMIT = 50
    COOLDOWN_MS = 5_000
    MAX_RISK_PERCENT = 0.015
    STOP_BUFFER_PERCENT = 0.001
    DOM_LEVELS = 10
    DOM_IMBALANCE_THRESHOLD = 0.10
    MIN_CVD_RATIO_FOR_BUY = -0.25
    MAX_CVD_RATIO_FOR_SELL = 0.25

    def __init__(self, instrument: str):
        self.instrument = instrument
        self.candles: list[dict[str, float]] = []
        self.current_candle: dict[str, float] | None = None
        self.last_signal_ms = 0
        self.active: dict[str, Any] | None = None
        self.trades: list[dict[str, Any]] = []
        self.signal_count = 0

    def update_candle(self, price: float, ts: int):
        start = (ts // self.TIMEFRAME_MS) * self.TIMEFRAME_MS
        if self.current_candle is None:
            self.current_candle = {"start": start, "open": price, "high": price, "low": price, "close": price}
            return
        if start > self.current_candle["start"]:
            self.candles.append(self.current_candle)
            if len(self.candles) > self.HISTORY_LIMIT:
                self.candles.pop(0)
            self.current_candle = {"start": start, "open": price, "high": price, "low": price, "close": price}
        else:
            self.current_candle["high"] = max(self.current_candle["high"], price)
            self.current_candle["low"] = min(self.current_candle["low"], price)
            self.current_candle["close"] = price

    def evaluate(self, book: _Book, cvd: dict[str, float], ts: int):
        price = book.mid_price
        if book.quality != "Valid" or not price or not math.isfinite(price):
            return
        if self.active:
            d = self.active["direction"]
            sl, tp = self.active["sl"], self.active["tp"]
            reason = None
            if d == "BUY":
                if price <= sl: reason = "LOSS"
                elif price >= tp: reason = "WIN"
            else:
                if price >= sl: reason = "LOSS"
                elif price <= tp: reason = "WIN"
            if reason:
                trade = dict(self.active)
                trade.update({"exit_timestamp": ts, "exit_price": round(price, 8), "status": reason,
                              "pnl_points": round(price - trade["entry"] if d == "BUY" else trade["entry"] - price, 8),
                              "exit_reason": "SL" if reason == "LOSS" else "TP"})
                self.trades.append(trade)
                self.active = None
                self.last_signal_ms = ts
            return
        if ts - self.last_signal_ms < self.COOLDOWN_MS:
            return
        self.update_candle(price, ts)
        if len(self.candles) < self.MIN_HISTORY:
            return
        delta_1m = float(cvd.get("delta_1m", 0.0))
        cvd_value = float(cvd.get("cvd", 0.0))
        buy = float(cvd.get("total_buy_volume", 0.0))
        sell = float(cvd.get("total_sell_volume", 0.0))
        total = buy + sell
        cvd_ratio = cvd_value / total if total > 0 else 0.0
        bids = sorted(book.bids.items(), key=lambda x: x[0], reverse=True)[:self.DOM_LEVELS]
        asks = sorted(book.asks.items(), key=lambda x: x[0])[:self.DOM_LEVELS]
        bid_volume = sum(q for _, q in bids)
        ask_volume = sum(q for _, q in asks)
        total_dom = bid_volume + ask_volume
        if total_dom <= 0:
            return
        imbalance = (bid_volume - ask_volume) / total_dom
        recent = self.candles[-self.MIN_HISTORY:]
        sma = sum(c["close"] for c in recent) / len(recent)
        macro_high = max(c["high"] for c in recent)
        macro_low = min(c["low"] for c in recent)
        direction = None
        if price > sma and delta_1m > 0 and imbalance > self.DOM_IMBALANCE_THRESHOLD and cvd_ratio > self.MIN_CVD_RATIO_FOR_BUY:
            entry = price
            sl = macro_low * (1 - self.STOP_BUFFER_PERCENT)
            risk = entry - sl
            tp = macro_high if macro_high > entry else entry + risk * 2.0
            reward = tp - entry
            if 0 < risk < entry * self.MAX_RISK_PERCENT and reward > risk * 1.5:
                direction = "BUY"
        elif price < sma and delta_1m < 0 and imbalance < -self.DOM_IMBALANCE_THRESHOLD and cvd_ratio < self.MAX_CVD_RATIO_FOR_SELL:
            entry = price
            sl = macro_high * (1 + self.STOP_BUFFER_PERCENT)
            risk = sl - entry
            tp = macro_low if macro_low < entry else entry - risk * 2.0
            reward = entry - tp
            if 0 < risk < entry * self.MAX_RISK_PERCENT and reward > risk * 1.5:
                direction = "SELL"
        if direction:
            self.signal_count += 1
            self.last_signal_ms = ts
            self.active = {
                "instrument": self.instrument, "direction": direction,
                "entry_timestamp": ts, "entry": round(entry, 8),
                "sl": round(sl, 8), "tp": round(tp, 8),
                "risk_reward": f"1:{(reward / risk):.1f}",
                "delta_1m": round(delta_1m, 8), "cvd": round(cvd_value, 8),
                "cvd_ratio": round(cvd_ratio, 8), "dom_imbalance": round(imbalance, 8),
                "sma_15m": round(sma, 8),
            }


class BacktestingEngine:
    def __init__(self, parquet_dir: Path):
        self.parquet_dir = Path(parquet_dir)

    def _date_dirs(self, instrument: str, days: int):
        root = self.parquet_dir / "venue=delta" / f"instrument={instrument}"
        return sorted(root.glob("date=*"), reverse=True)[:days]

    def run(self, instrument: str, days: int = 7, fee_bps: float = 0.0, slippage_bps: float = 0.0) -> dict[str, Any]:
        instrument = instrument.upper()
        days = max(1, min(int(days), 365))
        fee_bps = max(0.0, float(fee_bps))
        slippage_bps = max(0.0, float(slippage_bps))
        dirs = self._date_dirs(instrument, days)
        trades, trade_diag = read_partition_group(
            dirs, "trades",
            ["exchange_timestamp", "sequence_id", "price", "quantity", "side", "aggressor_source"],
            max_rows=200_000, max_files=2_000,
        )
        depth, depth_diag = read_partition_group(
            dirs, "depth_book",
            ["exchange_timestamp", "sequence_id", "book_quality", "side", "price", "quantity"],
            max_rows=500_000, max_files=128,
        )
        diag = {
            "date_partitions_scanned": len(dirs),
            "trade_files_found": trade_diag.get("files_found", trade_diag["files_read"]),
            "trade_part_files_found": trade_diag.get("part_files_found", 0),
            "trade_legacy_files_found": trade_diag.get("legacy_files_found", 0),
            "trade_files_read": trade_diag["files_read"],
            "trade_rows_read": trade_diag["rows_read"],
            "trade_partitions": trade_diag.get("partitions", []),
            "depth_book_files_found": depth_diag.get("files_found", depth_diag["files_read"]),
            "depth_book_part_files_found": depth_diag.get("part_files_found", 0),
            "depth_book_legacy_files_found": depth_diag.get("legacy_files_found", 0),
            "depth_book_files_read": depth_diag["files_read"],
            "depth_book_rows_read": depth_diag["rows_read"],
            "depth_book_partitions": depth_diag.get("partitions", []),
            "depth_book_partitions_with_files": depth_diag.get("partitions_with_data_files", 0),
            "depth_book_partitions_missing": depth_diag.get("partitions_missing", 0),
            "invalid_trade_rows": 0,
            "unclassified_trade_rows": 0,
            "invalid_depth_rows": 0,
            "valid_book_snapshots": 0,
            "missing_depth_book_partitions": depth_diag.get("partitions_missing", 0),
            "trade_files_skipped": trade_diag["files_skipped"],
            "depth_files_skipped": depth_diag["files_skipped"],
            "trade_row_limit": trade_diag["row_limit"],
            "depth_row_limit": depth_diag["row_limit"],
            "depth_selection_policy": "round_robin_by_date_with_per_partition_row_budget; immutable_parts_before_legacy",
        }
        trade_frames = [trades] if not trades.is_empty() else []
        depth_frames = [depth] if not depth.is_empty() else []
        if not trade_frames:
            return self._insufficient(instrument, days, diag, "No legacy trades.parquet files or immutable trades_parts are available.")
        trades = pl.concat(trade_frames, how="diagonal_relaxed")
        diag["trade_rows_read"] = trades.height
        required_trade = {"exchange_timestamp", "price", "quantity", "side", "aggressor_source"}
        if not required_trade.issubset(set(trades.columns)):
            return self._insufficient(instrument, days, diag, "Historical trade files are missing required fields.")
        trades = trades.with_columns(
            pl.col("exchange_timestamp").cast(pl.Int64, strict=False),
            pl.col("price").cast(pl.Float64, strict=False),
            pl.col("quantity").cast(pl.Float64, strict=False),
            pl.col("side").cast(pl.String, strict=False).str.to_lowercase().fill_null("unknown"),
            pl.col("aggressor_source").cast(pl.String, strict=False).str.to_lowercase().fill_null("unknown"),
        )
        valid_trades = trades.filter(
            pl.col("exchange_timestamp").is_not_null() & (pl.col("exchange_timestamp") > 0)
            & pl.col("price").is_finite() & (pl.col("price") > 0)
            & pl.col("quantity").is_finite() & (pl.col("quantity") > 0)
        )
        diag["invalid_trade_rows"] = trades.height - valid_trades.height
        valid_trades = valid_trades.filter(pl.col("aggressor_source") == "exchange_confirmed").filter(pl.col("side").is_in(["buy", "sell"]))
        diag["unclassified_trade_rows"] = diag["trade_rows_read"] - diag["invalid_trade_rows"] - valid_trades.height
        if valid_trades.is_empty():
            return self._insufficient(instrument, days, diag, "No exchange-confirmed buy/sell trades are available to calculate strategy delta and CVD.")
        valid_trades = valid_trades.sort("exchange_timestamp")
        # De-duplicate only when a usable sequence_id exists.
        if "sequence_id" in valid_trades.columns:
            nonnull = valid_trades.filter(pl.col("sequence_id").is_not_null()).unique(subset=["sequence_id"], keep="first")
            nulls = valid_trades.filter(pl.col("sequence_id").is_null())
            valid_trades = pl.concat([nonnull, nulls], how="vertical_relaxed").sort("exchange_timestamp")

        if not depth_frames:
            return self._insufficient(instrument, days, diag, "Historical trades are present, but no legacy depth_book.parquet files or immutable depth_book_parts contain recorded bid/ask levels. DOM imbalance cannot be reconstructed.")
        depth = pl.concat(depth_frames, how="diagonal_relaxed")
        diag["depth_book_rows_read"] = depth.height
        req = {"exchange_timestamp", "book_quality", "side", "price", "quantity"}
        if not req.issubset(set(depth.columns)):
            return self._insufficient(instrument, days, diag, "Historical depth-book files are missing required snapshot fields.")
        depth = depth.with_columns(
            pl.col("exchange_timestamp").cast(pl.Int64, strict=False),
            pl.col("book_quality").cast(pl.String, strict=False),
            pl.col("side").cast(pl.String, strict=False).str.to_lowercase(),
            pl.col("price").cast(pl.Float64, strict=False),
            pl.col("quantity").cast(pl.Float64, strict=False),
        )
        structurally_valid_depth = depth.filter(
            pl.col("exchange_timestamp").is_not_null() & (pl.col("exchange_timestamp") > 0)
            & pl.col("book_quality").is_in(["Valid", "Synchronising"])
            & pl.col("side").is_in(["bid", "ask"])
            & pl.col("price").is_finite() & (pl.col("price") > 0)
            & pl.col("quantity").is_finite() & (pl.col("quantity") > 0)
        )
        diag["invalid_depth_rows"] = depth.height - structurally_valid_depth.height
        diag["synchronising_depth_rows"] = structurally_valid_depth.filter(
            pl.col("book_quality") == "Synchronising"
        ).height
        # Synchronising books are not eligible for a trading decision. Only
        # snapshots explicitly marked Valid are used for replay or coverage.
        valid_depth = structurally_valid_depth.filter(pl.col("book_quality") == "Valid")
        snapshots: dict[tuple[int, int | None, str], dict[str, dict[float, float]]] = {}
        for row in valid_depth.select(
            ["exchange_timestamp", "sequence_id", "book_quality", "side", "price", "quantity"]
        ).iter_rows(named=True):
            ts = int(row["exchange_timestamp"])
            seq = int(row["sequence_id"]) if row["sequence_id"] is not None else None
            quality = str(row["book_quality"])
            key = (ts, seq, quality)
            snap = snapshots.setdefault(key, {"bid": {}, "ask": {}})
            snap[row["side"]][float(row["price"])] = float(row["quantity"])
        snapshots = {
            key: book for key, book in snapshots.items()
            if book["bid"] and book["ask"]
        }
        diag["valid_book_snapshots"] = len(snapshots)
        diag["depth_snapshots_by_quality"] = {
            quality: sum(1 for key in snapshots if key[2] == quality)
            for quality in sorted({key[2] for key in snapshots})
        }
        diag["depth_snapshot_timestamp_span_ms"] = (
            {
                "first": min(key[0] for key in snapshots),
                "last": max(key[0] for key in snapshots),
            } if snapshots else None
        )
        if not snapshots:
            return self._insufficient(instrument, days, diag, "Depth files exist but contain no valid two-sided full-book snapshots. Historical DOM cannot be evaluated.")

        # The signal engine requires 20 completed 15-minute candles. A replay
        # with only a short recent burst of snapshots must not be reported as
        # a genuine no-signal result. Require 21 consecutive covered buckets
        # (20 completed plus the current bucket), with sufficient book samples
        # and at least one exchange-confirmed trade in each bucket.
        bucket_counts: dict[int, int] = defaultdict(int)
        for ts, _seq, _quality in snapshots:
            bucket_counts[(ts // _ReplayStrategy.TIMEFRAME_MS) * _ReplayStrategy.TIMEFRAME_MS] += 1
        trade_buckets = {
            (int(ts) // _ReplayStrategy.TIMEFRAME_MS) * _ReplayStrategy.TIMEFRAME_MS
            for ts in valid_trades.get_column("exchange_timestamp").to_list()
        }
        supported_buckets = sorted(
            bucket for bucket, count in bucket_counts.items()
            if count >= _ReplayStrategy.MIN_BOOK_SNAPSHOTS_PER_BUCKET and bucket in trade_buckets
        )
        longest_run = 0
        current_run = 0
        previous_bucket = None
        for bucket in supported_buckets:
            if previous_bucket is not None and bucket == previous_bucket + _ReplayStrategy.TIMEFRAME_MS:
                current_run += 1
            else:
                current_run = 1
            longest_run = max(longest_run, current_run)
            previous_bucket = bucket
        diag["depth_15m_buckets_with_snapshots"] = len(bucket_counts)
        diag["depth_15m_buckets_meeting_minimum"] = len(supported_buckets)
        diag["depth_15m_longest_consecutive_covered_buckets"] = longest_run
        diag["minimum_book_snapshots_per_15m_bucket"] = _ReplayStrategy.MIN_BOOK_SNAPSHOTS_PER_BUCKET
        diag["minimum_consecutive_15m_buckets_required"] = _ReplayStrategy.MIN_HISTORY + 1
        diag["book_snapshot_interval_ms"] = _ReplayStrategy.BOOK_SNAPSHOT_INTERVAL_MS
        diag["book_max_age_ms"] = _ReplayStrategy.MAX_BOOK_AGE_MS
        required_buckets = _ReplayStrategy.MIN_HISTORY + 1
        if longest_run < required_buckets:
            return self._insufficient(
                instrument, days, diag,
                "Insufficient continuous full-book history for the 15-minute strategy. "
                f"Found a longest run of {longest_run} adequately sampled 15-minute buckets; "
                f"at least {required_buckets} consecutive buckets are required. Older depth.parquet "
                "files contain raw depth_update records without price, quantity, or side and cannot "
                "be reconstructed into order-book snapshots. Continue recording valid depth_book snapshots "
                "until the required history has accumulated."
            )

        # Build chronological event stream. Snapshot state is applied at its exchange timestamp;
        # trades update CVD only after their own timestamp is reached.
        events: list[tuple[int, int, str, Any]] = []
        for (ts, _sequence_id, _quality), book in snapshots.items():
            events.append((ts, 0, "book", book))
        for row in valid_trades.iter_rows(named=True): events.append((int(row["exchange_timestamp"]), 1, "trade", row))
        events.sort(key=lambda x: (x[0], x[1]))
        buy_total = sell_total = cvd_total = 0.0
        minute_delta: dict[int, float] = defaultdict(float)
        # Precompute current-minute deltas only as trades arrive; do not expose future prints.
        strategy = _ReplayStrategy(instrument)
        current_book: _Book | None = None
        last_event_ts = None
        stale_book_events_skipped = 0
        for ts, _, kind, payload in events:
            if kind == "book":
                current_book = _Book(payload["bid"], payload["ask"], ts)
            else:
                side = str(payload.get("side", "unknown")).lower()
                qty = float(payload["quantity"])
                minute = (ts // 60_000) * 60_000
                if side == "buy": buy_total += qty; cvd_total += qty; minute_delta[minute] += qty
                elif side == "sell": sell_total += qty; cvd_total -= qty; minute_delta[minute] -= qty
            if current_book is None:
                continue
            # Never carry a stale DOM forward across a long gap in book capture.
            book_age_ms = ts - current_book.last_timestamp
            if book_age_ms < 0 or book_age_ms > _ReplayStrategy.MAX_BOOK_AGE_MS:
                stale_book_events_skipped += 1
                continue
            # Evaluate only while the most recent recorded full book is fresh.
            minute = (ts // 60_000) * 60_000
            cvd_data = {"delta_1m": minute_delta.get(minute, 0.0), "cvd": cvd_total,
                        "total_buy_volume": buy_total, "total_sell_volume": sell_total}
            strategy.evaluate(current_book, cvd_data, ts)
            last_event_ts = ts
        # Open position at end of sample is reported as open, never force-closed at fabricated price.
        open_position = strategy.active
        completed = strategy.trades
        pnl = [float(t["pnl_points"]) for t in completed]
        wins = [x for x in pnl if x > 0]
        losses = [x for x in pnl if x <= 0]
        gross_profit = sum(wins)
        gross_loss = abs(sum(losses))
        net_points = sum(pnl)
        # Point P&L after optional, explicitly supplied round-trip cost estimate.
        cost_points = 0.0
        for t in completed:
            notional = float(t["entry"]) + float(t["exit_price"])
            cost_points += notional * (fee_bps + slippage_bps) / 10_000.0
        net_after_costs = net_points - cost_points
        equity, peak, max_dd = 0.0, 0.0, 0.0
        for value in pnl:
            equity += value
            peak = max(peak, equity)
            max_dd = max(max_dd, peak - equity)
        total = len(completed)
        return {
            "status": "ok" if total else "no_trades",
            "instrument": instrument,
            "days_requested": days,
            "strategy": "Macro-Aware Signal Engine (15-minute structure)",
            "source": "recorded_exchange_trades_and_full_depth_book_snapshots",
            "timestamp_unit": "milliseconds",
            "summary": {
                "total_signals": strategy.signal_count, "completed_trades": total,
                "open_position": open_position, "wins": len(wins), "losses": len(losses),
                "win_rate_pct": round((len(wins) / total * 100.0), 4) if total else 0.0,
                "gross_profit_points": round(gross_profit, 8), "gross_loss_points": round(gross_loss, 8),
                "net_pnl_points_before_costs": round(net_points, 8),
                "estimated_cost_points": round(cost_points, 8),
                "net_pnl_points_after_costs": round(net_after_costs, 8),
                "profit_factor": round(gross_profit / gross_loss, 6) if gross_loss else (None if not gross_profit else "infinite"),
                "average_win_points": round(sum(wins) / len(wins), 8) if wins else 0.0,
                "average_loss_points": round(sum(losses) / len(losses), 8) if losses else 0.0,
                "expectancy_points": round(net_points / total, 8) if total else 0.0,
                "max_drawdown_points": round(max_dd, 8),
            },
            "cost_assumptions": {"fee_bps_per_side": fee_bps, "slippage_bps_per_side": slippage_bps,
                                 "note": "Costs are estimates applied to entry+exit notional; defaults are zero and must be configured to reflect your account."},
            "diagnostics": {**diag, "first_event_timestamp": events[0][0] if events else None,
                            "last_event_timestamp": last_event_ts,
                            "stale_book_events_skipped": stale_book_events_skipped,
                            "cvd_method": "exchange_confirmed_side; cumulative over requested window; delta_1m is current UTC minute net volume",
                            "entry_fill": "signal-time recorded order-book mid-price",
                            "exit_fill": "first subsequent recorded valid-book mid-price crossing SL or TP",
                            "intrabar_ambiguity": "Unobserved price path between recorded events cannot be reconstructed; SL/TP crossings are detected only at observed trade/book events."},
            "trades": completed,
        }

    @staticmethod
    def _insufficient(instrument: str, days: int, diagnostics: dict, reason: str):
        return {"status": "insufficient_data", "instrument": instrument, "days_requested": days,
                "strategy": "Macro-Aware Signal Engine (15-minute structure)",
                "summary": {"total_signals": 0, "completed_trades": 0, "wins": 0, "losses": 0,
                            "win_rate_pct": 0.0, "net_pnl_points_after_costs": None,
                            "profit_factor": None, "max_drawdown_points": None},
                "diagnostics": diagnostics, "message": reason,
                "required_data": [
                    "trades.parquet or trades_parts with exchange-confirmed buy/sell labels",
                    "depth_book.parquet or depth_book_parts with two-sided full-book levels and book_quality=Valid",
                    "at least 21 consecutive 15-minute buckets with adequately sampled full-book snapshots and exchange-confirmed trades",
                ]}
