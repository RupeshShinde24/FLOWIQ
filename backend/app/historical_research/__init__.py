"""Historical trade-based research for FLOWIQ.

This module intentionally does not infer order-book depth. The currently
recorded depth Parquet rows contain update metadata, not bid/ask levels.
"""

from __future__ import annotations

import logging
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import polars as pl

from app.parquet_store import read_partition_group

logger = logging.getLogger(__name__)

SUPPORTED_INSTRUMENTS = {"BTCUSD", "ETHUSD", "SOLUSD"}
TRADE_COLUMNS = [
    "exchange_timestamp",
    "sequence_id",
    "price",
    "quantity",
    "side",
    "aggressor_source",
]


class HistoricalResearchEngine:
    """Build historical CVD, delta, footprint and daily trade summaries."""

    def __init__(self, parquet_dir: Path):
        self.parquet_dir = Path(parquet_dir)

    def _load_trades(self, instrument: str, days: int) -> tuple[pl.DataFrame, dict[str, Any]]:
        inst_dir = self.parquet_dir / "venue=delta" / f"instrument={instrument}"
        date_dirs = sorted(inst_dir.glob("date=*"), reverse=True)[:days]
        trades, read_diag = read_partition_group(
            date_dirs, "trades", TRADE_COLUMNS, max_rows=200_000, max_files=2_000
        )
        diagnostics: dict[str, Any] = {
            "date_partitions_scanned": len(date_dirs),
            **read_diag,
            "invalid_rows": 0,
            "duplicate_sequence_rows": 0,
            "unknown_side_rows": 0,
            "non_exchange_confirmed_rows": 0,
        }
        if trades.is_empty():
            return pl.DataFrame(schema={
                "exchange_timestamp": pl.Int64, "sequence_id": pl.Int64,
                "price": pl.Float64, "quantity": pl.Float64,
                "side": pl.String, "aggressor_source": pl.String,
            }), diagnostics

        trades = trades.with_columns(
            pl.col("exchange_timestamp").cast(pl.Int64, strict=False),
            pl.col("sequence_id").cast(pl.Int64, strict=False),
            pl.col("price").cast(pl.Float64, strict=False),
            pl.col("quantity").cast(pl.Float64, strict=False),
            pl.col("side").cast(pl.String, strict=False).str.to_lowercase().fill_null("unknown"),
            pl.col("aggressor_source").cast(pl.String, strict=False).str.to_lowercase().fill_null("unknown"),
        )
        valid = trades.filter(
            pl.col("exchange_timestamp").is_not_null() & (pl.col("exchange_timestamp") > 0)
            & pl.col("price").is_finite() & (pl.col("price") > 0)
            & pl.col("quantity").is_finite() & (pl.col("quantity") > 0)
        )
        diagnostics["invalid_rows"] = trades.height - valid.height
        valid = valid.sort(["exchange_timestamp", "sequence_id"], nulls_last=True)
        non_null = valid.filter(pl.col("sequence_id").is_not_null())
        null_ids = valid.filter(pl.col("sequence_id").is_null())
        diagnostics["duplicate_sequence_rows"] = non_null.height - non_null.select("sequence_id").n_unique()
        non_null = non_null.unique(subset=["sequence_id"], keep="first", maintain_order=True)
        valid = pl.concat([non_null, null_ids], how="vertical_relaxed").sort(
            ["exchange_timestamp", "sequence_id"], nulls_last=True
        )
        diagnostics["unknown_side_rows"] = valid.filter(~pl.col("side").is_in(["buy", "sell"])).height
        diagnostics["non_exchange_confirmed_rows"] = valid.filter(
            pl.col("aggressor_source") != "exchange_confirmed"
        ).height
        return valid, diagnostics

    def _load_depth_books(self, instrument: str, days: int) -> tuple[pl.DataFrame, dict[str, Any]]:
        """Load recorded full-book snapshots from legacy files and immutable parts."""
        inst_dir = self.parquet_dir / "venue=delta" / f"instrument={instrument}"
        date_dirs = sorted(inst_dir.glob("date=*"), reverse=True)[:days]
        depth, read_diag = read_partition_group(
            date_dirs, "depth_book",
            ["exchange_timestamp", "sequence_id", "book_quality", "side", "price", "quantity"],
            max_rows=500_000, max_files=128,
        )
        diagnostics = {
            "depth_partitions_scanned": len(date_dirs),
            **read_diag,
            "depth_invalid_rows": 0,
            "depth_snapshot_count": 0,
            "depth_valid_snapshot_count": 0,
        }
        if depth.is_empty():
            return pl.DataFrame(), diagnostics
        depth = depth.with_columns(
            pl.col("exchange_timestamp").cast(pl.Int64, strict=False),
            pl.col("sequence_id").cast(pl.Int64, strict=False),
            pl.col("book_quality").cast(pl.String, strict=False),
            pl.col("side").cast(pl.String, strict=False).str.to_lowercase(),
            pl.col("price").cast(pl.Float64, strict=False),
            pl.col("quantity").cast(pl.Float64, strict=False),
        )
        valid = depth.filter(
            pl.col("exchange_timestamp").is_not_null() & (pl.col("exchange_timestamp") > 0)
            & pl.col("side").is_in(["bid", "ask"])
            & pl.col("price").is_finite() & (pl.col("price") > 0)
            & pl.col("quantity").is_finite() & (pl.col("quantity") > 0)
        )
        diagnostics["depth_invalid_rows"] = depth.height - valid.height
        valid = valid.unique(
            subset=["exchange_timestamp", "sequence_id", "book_quality", "side", "price", "quantity"],
            keep="first", maintain_order=True,
        )
        grouped = valid.group_by(["exchange_timestamp", "sequence_id", "book_quality"]).agg(
            pl.col("side").n_unique().alias("side_count")
        )
        diagnostics["depth_snapshot_count"] = grouped.height
        good = grouped.filter(
            (pl.col("side_count") == 2)
            & pl.col("book_quality").is_in(["Valid", "Synchronising"])
        )
        diagnostics["depth_valid_snapshot_count"] = good.height
        if good.is_empty():
            return pl.DataFrame(), diagnostics
        valid = valid.join(
            good.select(["exchange_timestamp", "sequence_id", "book_quality"]),
            on=["exchange_timestamp", "sequence_id", "book_quality"], how="inner",
        ).sort(["exchange_timestamp", "side", "price"])
        return valid, diagnostics

    @staticmethod
    def _build_depth_response(depth: pl.DataFrame, max_snapshots: int = 300) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
        if depth.is_empty():
            return [], []
        snapshots = depth.select(["exchange_timestamp", "sequence_id", "book_quality"]).unique().sort("exchange_timestamp")
        selected = snapshots.tail(max_snapshots)
        selected = selected.with_columns(
            pl.col("exchange_timestamp").alias("_join_ts")
        )
        depth = depth.join(selected.select(["exchange_timestamp", "sequence_id", "book_quality"]), on=["exchange_timestamp", "sequence_id", "book_quality"], how="inner")
        dom_rows = []
        for snap in depth.partition_by(["exchange_timestamp", "sequence_id"], maintain_order=True):
            if snap.is_empty():
                continue
            first = snap.row(0, named=True)
            bids = snap.filter(pl.col("side") == "bid").sort("price", descending=True).head(20)
            asks = snap.filter(pl.col("side") == "ask").sort("price").head(20)
            bid_levels = [{"price": float(r["price"]), "quantity": float(r["quantity"])} for r in bids.iter_rows(named=True)]
            ask_levels = [{"price": float(r["price"]), "quantity": float(r["quantity"])} for r in asks.iter_rows(named=True)]
            best_bid = bid_levels[0]["price"] if bid_levels else None
            best_ask = ask_levels[0]["price"] if ask_levels else None
            mid = ((best_bid + best_ask) / 2) if best_bid is not None and best_ask is not None else None
            dom_rows.append({
                "timestamp": int(first["exchange_timestamp"]),
                "sequence_id": first["sequence_id"],
                "quality": first["book_quality"],
                "best_bid": best_bid,
                "best_ask": best_ask,
                "mid_price": mid,
                "spread": (best_ask - best_bid) if best_bid is not None and best_ask is not None else None,
                "bids": bid_levels,
                "asks": ask_levels,
            })
        # Rank walls by the strongest observed displayed size at each side/price.
        walls = (
            depth.group_by(["side", "price"])
            .agg(
                pl.col("quantity").max().alias("max_quantity"),
                pl.col("quantity").mean().alias("mean_quantity"),
                pl.len().alias("observations"),
            )
            .sort("max_quantity", descending=True)
            .head(40)
        )
        wall_rows = [{
            "side": r["side"], "price": float(r["price"]),
            "max_quantity": float(r["max_quantity"]),
            "mean_quantity": float(r["mean_quantity"]),
            "observations": int(r["observations"]),
        } for r in walls.iter_rows(named=True)]
        return dom_rows, wall_rows

    @staticmethod
    def _empty_response(instrument: str, days: int, diagnostics: dict[str, Any]) -> dict[str, Any]:
        return {
            "status": "waiting",
            "instrument": instrument,
            "days_requested": days,
            "source": "recorded_exchange_trades",
            "timestamp_unit": "milliseconds",
            "summary": {
                "trade_count": 0,
                "total_volume": 0.0,
                "buy_volume": 0.0,
                "sell_volume": 0.0,
                "unknown_side_volume": 0.0,
                "delta": 0.0,
                "cvd": 0.0,
                "classified_volume_pct": None,
            },
            "cvd": [],
            "delta": [],
            "footprint": [],
            "daily_sessions_utc": [],
            "diagnostics": diagnostics,
            "historical_dom": [],
            "liquidity_walls": [],
            "capabilities": {
                "trade_flow": True,
                "historical_dom": False,
                "liquidity_walls": False,
                "reason": "No valid recorded bid/ask book snapshots are available in the requested history window.",
            },
        }

    def build(self, instrument: str, days: int = 7, footprint_bars: int = 300) -> dict[str, Any]:
        instrument = instrument.upper()
        if instrument not in SUPPORTED_INSTRUMENTS:
            raise ValueError(f"Unsupported instrument: {instrument}")

        days = max(1, min(int(days), 365))
        footprint_bars = max(1, min(int(footprint_bars), 1000))
        trades, diagnostics = self._load_trades(instrument, days)
        depth, depth_diagnostics = self._load_depth_books(instrument, days)
        diagnostics.update(depth_diagnostics)
        historical_dom, liquidity_walls = self._build_depth_response(depth)
        if trades.is_empty():
            response = self._empty_response(instrument, days, diagnostics)
            response["historical_dom"] = historical_dom
            response["liquidity_walls"] = liquidity_walls
            response["capabilities"] = {
                "trade_flow": False,
                "historical_dom": bool(historical_dom),
                "liquidity_walls": bool(liquidity_walls),
                "reason": None if historical_dom else "No valid recorded bid/ask book snapshots are available in the requested history window.",
            }
            return response

        # Directional calculations only trust exchange-confirmed aggressor labels.
        classified = trades.filter(
            pl.col("aggressor_source") == "exchange_confirmed"
        ).filter(pl.col("side").is_in(["buy", "sell"]))
        buys = classified.filter(pl.col("side") == "buy")
        sells = classified.filter(pl.col("side") == "sell")
        buy_volume = float(buys["quantity"].sum() or 0.0)
        sell_volume = float(sells["quantity"].sum() or 0.0)
        total_volume = float(trades["quantity"].sum() or 0.0)
        unknown_volume = max(0.0, total_volume - buy_volume - sell_volume)
        delta_total = buy_volume - sell_volume
        classified_pct = ((buy_volume + sell_volume) / total_volume * 100.0) if total_volume else None

        # 1-minute CVD/delta bars. Sort by exchange timestamp before aggregation.
        minute = (
            classified.with_columns(
                ((pl.col("exchange_timestamp") // 60_000) * 60_000).alias("timestamp"),
                pl.when(pl.col("side") == "buy").then(pl.col("quantity")).otherwise(0.0).alias("buy_volume"),
                pl.when(pl.col("side") == "sell").then(pl.col("quantity")).otherwise(0.0).alias("sell_volume"),
            )
            .group_by("timestamp")
            .agg(
                pl.col("buy_volume").sum(),
                pl.col("sell_volume").sum(),
                pl.len().alias("trade_count"),
            )
            .sort("timestamp")
            .with_columns((pl.col("buy_volume") - pl.col("sell_volume")).alias("delta"))
            .with_columns(pl.col("delta").cum_sum().alias("cvd"))
        )
        cvd_rows = [
            {
                "timestamp": int(r["timestamp"]),
                "cvd": float(r["cvd"]),
                "buy_volume": float(r["buy_volume"]),
                "sell_volume": float(r["sell_volume"]),
            }
            for r in minute.iter_rows(named=True)
        ]
        delta_rows = [
            {
                "timestamp": int(r["timestamp"]),
                "delta": float(r["delta"]),
                "buy_volume": float(r["buy_volume"]),
                "sell_volume": float(r["sell_volume"]),
                "trade_count": int(r["trade_count"]),
            }
            for r in minute.iter_rows(named=True)
        ]

        # Five-second footprint buckets, matching the live FootprintEngine interval.
        # Exact recorded trade prices are retained; no synthetic tick-size rounding.
        footprint_source = classified.with_columns(
            ((pl.col("exchange_timestamp") // 5_000) * 5_000).alias("timestamp"),
            pl.when(pl.col("side") == "buy").then(pl.col("quantity")).otherwise(0.0).alias("ask_volume"),
            pl.when(pl.col("side") == "sell").then(pl.col("quantity")).otherwise(0.0).alias("bid_volume"),
        )
        levels = (
            footprint_source.group_by(["timestamp", "price"])
            .agg(
                pl.col("bid_volume").sum(),
                pl.col("ask_volume").sum(),
            )
            .sort(["timestamp", "price"])
        )
        footprint_map: dict[int, list[dict[str, Any]]] = {}
        for row in levels.iter_rows(named=True):
            bid = float(row["bid_volume"])
            ask = float(row["ask_volume"])
            total = bid + ask
            ratio = (max(bid, ask) / min(bid, ask)) if min(bid, ask) > 0 else None
            imbalance = None
            if total >= 10.0 and ratio is not None and ratio >= 3.0:
                imbalance = "ASK" if ask > bid else "BID"
            footprint_map.setdefault(int(row["timestamp"]), []).append({
                "price": float(row["price"]),
                "bid_volume": bid,
                "ask_volume": ask,
                "delta": ask - bid,
                "total_volume": total,
                "imbalance": imbalance,
            })

        footprint_rows = []
        for timestamp in sorted(footprint_map)[-footprint_bars:]:
            bar_levels = footprint_map[timestamp]
            bid_sum = sum(level["bid_volume"] for level in bar_levels)
            ask_sum = sum(level["ask_volume"] for level in bar_levels)
            footprint_rows.append({
                "timestamp": timestamp,
                "interval_ms": 5_000,
                "bid_volume": bid_sum,
                "ask_volume": ask_sum,
                "delta": ask_sum - bid_sum,
                "total_volume": bid_sum + ask_sum,
                "levels": bar_levels,
            })

        # Calendar-day UTC summaries; no exchange-specific session boundaries are inferred.
        daily = (
            classified.with_columns(
                ((pl.col("exchange_timestamp") // 86_400_000) * 86_400_000).alias("session_timestamp"),
                pl.when(pl.col("side") == "buy").then(pl.col("quantity")).otherwise(0.0).alias("buy_volume"),
                pl.when(pl.col("side") == "sell").then(pl.col("quantity")).otherwise(0.0).alias("sell_volume"),
            )
            .group_by("session_timestamp")
            .agg(
                pl.col("buy_volume").sum(),
                pl.col("sell_volume").sum(),
                pl.col("quantity").sum().alias("classified_volume"),
                pl.len().alias("trade_count"),
            )
            .sort("session_timestamp")
        )
        daily_rows = []
        for row in daily.iter_rows(named=True):
            stamp = int(row["session_timestamp"])
            day = datetime.fromtimestamp(stamp / 1000, tz=timezone.utc).date().isoformat()
            b = float(row["buy_volume"])
            s = float(row["sell_volume"])
            daily_rows.append({
                "date_utc": day,
                "timestamp": stamp,
                "buy_volume": b,
                "sell_volume": s,
                "delta": b - s,
                "classified_volume": float(row["classified_volume"]),
                "trade_count": int(row["trade_count"]),
            })

        first_ts = int(trades["exchange_timestamp"].min())
        last_ts = int(trades["exchange_timestamp"].max())
        diagnostics.update({
            "valid_rows_after_deduplication": trades.height,
            "classified_rows": classified.height,
            "first_exchange_timestamp": first_ts,
            "last_exchange_timestamp": last_ts,
            "first_exchange_time_utc": datetime.fromtimestamp(first_ts / 1000, tz=timezone.utc).isoformat(),
            "last_exchange_time_utc": datetime.fromtimestamp(last_ts / 1000, tz=timezone.utc).isoformat(),
            "directional_source": "exchange_confirmed_only",
            "cvd_reset": "start_of_requested_history_window",
        })

        return {
            "status": "ok",
            "instrument": instrument,
            "days_requested": days,
            "source": "recorded_exchange_trades",
            "timestamp_unit": "milliseconds",
            "summary": {
                "trade_count": trades.height,
                "classified_trade_count": classified.height,
                "total_volume": total_volume,
                "buy_volume": buy_volume,
                "sell_volume": sell_volume,
                "unknown_side_volume": unknown_volume,
                "delta": delta_total,
                "cvd": delta_total,
                "classified_volume_pct": round(classified_pct, 4) if classified_pct is not None else None,
            },
            "cvd": cvd_rows,
            "delta": delta_rows,
            "footprint": footprint_rows,
            "daily_sessions_utc": daily_rows,
            "diagnostics": diagnostics,
            "historical_dom": historical_dom,
            "liquidity_walls": liquidity_walls,
            "capabilities": {
                "trade_flow": True,
                "historical_dom": bool(historical_dom),
                "liquidity_walls": bool(liquidity_walls),
                "reason": None if historical_dom else "No valid recorded bid/ask book snapshots are available in the requested history window.",
            },
        }
