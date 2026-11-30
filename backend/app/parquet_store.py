"""Bounded readers for legacy Parquet partitions and immutable recorder parts."""
from __future__ import annotations

import logging
from pathlib import Path
from typing import Iterable

import polars as pl

logger = logging.getLogger(__name__)


def read_partition_group(
    date_dirs: Iterable[Path],
    group: str,
    columns: list[str] | None = None,
    max_rows: int = 200_000,
    max_files: int = 2_000,
) -> tuple[pl.DataFrame, dict]:
    """Read a bounded history window without wasting budget on empty dates.

    Immutable parts are selected evenly across each *active* date partition.
    Row and file budgets are distributed across partitions that actually have
    files for this group; empty partitions do not reserve budget. This matters
    when a group (such as full depth books) was introduced after trade capture.
    Legacy consolidated files are used after immutable parts.
    """
    dirs = list(date_dirs)
    row_limit = max(1, int(max_rows))
    file_limit = max(1, int(max_files))
    files_read = 0
    files_skipped: list[str] = []
    frames: list[pl.DataFrame] = []
    inventories: list[dict] = []

    for date_dir in dirs:
        parts_dir = date_dir / f"{group}_parts"
        all_parts = sorted(parts_dir.glob("*.parquet")) if parts_dir.is_dir() else []
        legacy_path = date_dir / f"{group}.parquet"
        inventories.append({
            "date": date_dir.name.removeprefix("date="),
            "all_parts": all_parts,
            "legacy": legacy_path if legacy_path.is_file() else None,
            "parts": [],
            "parts_found": len(all_parts),
            "parts_selected": 0,
            "files_read": 0,
            "rows_read": 0,
            "remaining_rows": 0,
        })

    active = [x for x in inventories if x["all_parts"] or x["legacy"] is not None]
    active_count = max(1, len(active))
    per_partition_rows = max(1, (row_limit + active_count - 1) // active_count)
    per_partition_files = max(1, (file_limit + active_count - 1) // active_count)

    for item in active:
        all_parts = item["all_parts"]
        if len(all_parts) > per_partition_files:
            if per_partition_files == 1:
                selected_parts = [all_parts[-1]]
            else:
                indexes = sorted({
                    round(i * (len(all_parts) - 1) / (per_partition_files - 1))
                    for i in range(per_partition_files)
                })
                selected_parts = [all_parts[i] for i in indexes]
        else:
            selected_parts = all_parts
        item["parts"] = selected_parts
        item["parts_selected"] = len(selected_parts)
        item["remaining_rows"] = per_partition_rows

    parts_found = sum(x["parts_found"] for x in inventories)
    legacy_found = sum(1 for x in inventories if x["legacy"] is not None)
    remaining_global = row_limit

    # Round-robin across active dates, so one date cannot starve another.
    rounds = max((len(x["parts"]) for x in active), default=0)
    for index in range(rounds):
        if remaining_global <= 0 or files_read >= file_limit:
            break
        for item in active:
            if remaining_global <= 0 or files_read >= file_limit:
                break
            if item["remaining_rows"] <= 0 or index >= len(item["parts"]):
                continue
            path = item["parts"][index]
            try:
                schema = pl.read_parquet_schema(path)
                available = list(schema.keys())
                selected = [c for c in columns if c in available] if columns else None
                lf = pl.scan_parquet(path)
                if selected:
                    lf = lf.select(selected)
                take_rows = min(remaining_global, item["remaining_rows"])
                frame = lf.tail(take_rows).collect(streaming=True)
                files_read += 1
                item["files_read"] += 1
                if not frame.is_empty():
                    frames.append(frame)
                    item["rows_read"] += frame.height
                    item["remaining_rows"] -= frame.height
                    remaining_global -= frame.height
            except Exception as exc:
                files_skipped.append(f"{path}: {exc}")
                logger.warning("Skipping unreadable Parquet part %s: %s", path, exc)

    # Read legacy files only from remaining per-partition/global capacity.
    if remaining_global > 0 and files_read < file_limit:
        for item in active:
            if remaining_global <= 0 or files_read >= file_limit:
                break
            path = item["legacy"]
            if path is None or item["remaining_rows"] <= 0:
                continue
            try:
                schema = pl.read_parquet_schema(path)
                available = list(schema.keys())
                selected = [c for c in columns if c in available] if columns else None
                lf = pl.scan_parquet(path)
                if selected:
                    lf = lf.select(selected)
                take_rows = min(remaining_global, item["remaining_rows"])
                frame = lf.tail(take_rows).collect(streaming=True)
                files_read += 1
                item["files_read"] += 1
                if not frame.is_empty():
                    frames.append(frame)
                    item["rows_read"] += frame.height
                    item["remaining_rows"] -= frame.height
                    remaining_global -= frame.height
            except Exception as exc:
                files_skipped.append(f"{path}: {exc}")
                logger.warning("Skipping unreadable legacy Parquet file %s: %s", path, exc)

    if frames:
        result = pl.concat(frames, how="diagonal_relaxed")
        if "exchange_timestamp" in result.columns:
            result = result.sort("exchange_timestamp", maintain_order=True)
    else:
        result = pl.DataFrame()

    return result, {
        "files_read": files_read,
        "rows_read": result.height,
        "row_limit": row_limit,
        "file_limit": file_limit,
        "files_found": parts_found + legacy_found,
        "part_files_found": parts_found,
        "legacy_files_found": legacy_found,
        "files_skipped": files_skipped,
        "partitions": [
            {
                "date": x["date"],
                "part_files_found": x["parts_found"],
                "part_files_selected": x["parts_selected"],
                "legacy_file_found": x["legacy"] is not None,
                "files_read": x["files_read"],
                "rows_read": x["rows_read"],
                "missing": x["parts_found"] == 0 and x["legacy"] is None,
            }
            for x in inventories
        ],
        "partitions_with_data_files": sum(
            1 for x in inventories if x["parts_found"] or x["legacy"] is not None
        ),
        "partitions_missing": sum(
            1 for x in inventories if not x["parts_found"] and x["legacy"] is None
        ),
        "active_partitions_for_budget": len(active),
        "per_partition_row_budget": per_partition_rows,
        "per_partition_file_budget": per_partition_files,
    }
