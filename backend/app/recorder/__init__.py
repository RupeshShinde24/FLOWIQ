import logging
import queue
import threading
import time
import uuid
from collections import defaultdict
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import polars as pl

from app.config import settings
from app.normalization import MarketEvent

logger = logging.getLogger(__name__)


class ParquetRecorder:
    """
    Persist normalized market events without performing disk I/O on the
    market-data event loop.

    All newly recorded event groups are written as immutable Parquet parts.
    Existing consolidated daily Parquet files remain readable for backward
    compatibility, but are never rewritten while the application is running.
    This avoids Windows file-replacement conflicts with concurrent readers.
    """

    EVENT_SCHEMA = {
        "venue": pl.Utf8,
        "instrument": pl.Utf8,
        "event_type": pl.Utf8,
        "exchange_timestamp": pl.Int64,
        "receive_timestamp": pl.Int64,
        "sequence_id": pl.Int64,
        "price": pl.Float64,
        "quantity": pl.Float64,
        "side": pl.Utf8,
        "aggressor_source": pl.Utf8,
        "source": pl.Utf8,
    }

    BOOK_SCHEMA = {
        "venue": pl.Utf8,
        "instrument": pl.Utf8,
        "event_type": pl.Utf8,
        "exchange_timestamp": pl.Int64,
        "receive_timestamp": pl.Int64,
        "sequence_id": pl.Int64,
        "book_quality": pl.Utf8,
        "side": pl.Utf8,
        "price": pl.Float64,
        "quantity": pl.Float64,
    }

    _STOP = object()
    _BARRIER = object()

    def __init__(
        self,
        flush_interval_sec: int = 10,
        snapshot_interval_ms: int = 30_000,
        queue_maxsize: int = 10_000,
        batch_max_items: int = 2_000,
    ):
        self.flush_interval = max(1.0, float(flush_interval_sec))
        self.snapshot_interval_ms = max(1_000, int(snapshot_interval_ms))
        self.batch_max_items = max(100, int(batch_max_items))
        self._queue: queue.Queue = queue.Queue(maxsize=max(100, int(queue_maxsize)))
        self._last_snapshot_ms: dict[str, int] = {}
        self._last_snapshot_lock = threading.Lock()
        self._closed = False
        self._worker = threading.Thread(
            target=self._writer_loop,
            name="parquet-recorder-writer",
            daemon=True,
        )
        self._worker.start()
        logger.info(
            "Parquet recorder started (background writer, flush=%.1fs, "
            "book snapshot interval=%dms)",
            self.flush_interval,
            self.snapshot_interval_ms,
        )

    @staticmethod
    def _partition_key(
        venue: str, instrument: str, timestamp_ms: int, group: str
    ) -> str:
        date_str = datetime.fromtimestamp(
            timestamp_ms / 1000, tz=timezone.utc
        ).strftime("%Y-%m-%d")
        return f"{venue}|{instrument}|{date_str}|{group}"

    def _enqueue(self, key: str, group: str, rows: list[dict[str, Any]]) -> bool:
        if not rows:
            return True
        if self._closed:
            logger.warning("Ignoring %s recorder rows after recorder shutdown", group)
            return False
        try:
            self._queue.put_nowait((key, group, rows))
            return True
        except queue.Full:
            # A full snapshot is reproducible from the next snapshot and is
            # therefore the only record type intentionally shed under pressure.
            if group == "depth_book":
                logger.warning(
                    "Recorder queue full; skipped one %s order-book snapshot batch",
                    key,
                )
                return False

            # Do not silently discard raw trades or incremental depth events.
            # A short bounded wait applies backpressure only in this exceptional
            # overload condition, while normal disk work stays off the event loop.
            try:
                self._queue.put((key, group, rows), timeout=0.25)
                return True
            except queue.Full:
                logger.critical(
                    "Recorder queue remained full; unable to enqueue %s rows for %s",
                    group,
                    key,
                )
                return False

    def record(self, event: MarketEvent, order_book: Any | None = None) -> None:
        """Queue the normalized event and, when supplied, a sampled full book."""
        group = "trades" if event.event_type == "trade" else "depth"
        key = self._partition_key(
            event.venue, event.instrument, event.exchange_timestamp, group
        )
        self._enqueue(key, group, [event.model_dump()])

        if event.event_type == "depth_update" and order_book is not None:
            self.record_order_book(event, order_book)

    def record_order_book(self, event: MarketEvent, order_book: Any) -> None:
        """
        Queue one full reconstructed book snapshot at most every configured
        interval per instrument. Incremental depth events are still recorded
        individually by record(), so snapshots act as periodic replay anchors.
        """
        instrument_key = f"{event.venue}|{event.instrument}"
        timestamp_ms = int(event.exchange_timestamp)

        with self._last_snapshot_lock:
            previous = self._last_snapshot_ms.get(instrument_key)
            if previous is not None and timestamp_ms >= previous:
                if timestamp_ms - previous < self.snapshot_interval_ms:
                    return
            self._last_snapshot_ms[instrument_key] = timestamp_ms

        key = self._partition_key(
            event.venue,
            event.instrument,
            timestamp_ms,
            "depth_book",
        )
        common = {
            "venue": event.venue,
            "instrument": event.instrument,
            "event_type": event.event_type,
            "exchange_timestamp": timestamp_ms,
            "receive_timestamp": int(event.receive_timestamp),
            "sequence_id": (
                int(event.sequence_id) if event.sequence_id is not None else None
            ),
            "book_quality": str(getattr(order_book, "quality", "Unknown")),
        }

        rows: list[dict[str, Any]] = []
        bids = getattr(order_book, "bids", {}) or {}
        asks = getattr(order_book, "asks", {}) or {}

        for side, levels in (("bid", bids), ("ask", asks)):
            for price, quantity in levels.items():
                try:
                    p = float(price)
                    q = float(quantity)
                except (TypeError, ValueError, OverflowError):
                    continue
                if p <= 0 or q <= 0:
                    continue
                rows.append(
                    {
                        **common,
                        "side": side,
                        "price": p,
                        "quantity": q,
                    }
                )

        if not rows:
            rows.append(
                {
                    **common,
                    "side": "meta",
                    "price": None,
                    "quantity": None,
                }
            )

        self._enqueue(key, "depth_book", rows)

    @staticmethod
    def _write_event_part(out_dir: Path, group: str, frame: pl.DataFrame) -> Path:
        """Write a uniquely named immutable event part; never replace a reader's file."""
        parts_dir = out_dir / f"{group}_parts"
        parts_dir.mkdir(parents=True, exist_ok=True)
        stamp = datetime.now(timezone.utc).strftime("%H%M%S_%f")
        part_path = parts_dir / f"part-{stamp}-{uuid.uuid4().hex[:10]}.parquet"
        temp_path = parts_dir / f".{part_path.stem}.{uuid.uuid4().hex[:6]}.tmp"
        try:
            frame.write_parquet(temp_path, compression="snappy")
            # Destination is unique and does not exist, so readers can only
            # discover a complete file after the atomic rename.
            temp_path.rename(part_path)
        finally:
            if temp_path.exists():
                temp_path.unlink(missing_ok=True)
        return part_path

    @staticmethod
    def _write_snapshot_part(out_dir: Path, frame: pl.DataFrame) -> Path:
        parts_dir = out_dir / "depth_book_parts"
        parts_dir.mkdir(parents=True, exist_ok=True)
        stamp = datetime.now(timezone.utc).strftime("%H%M%S_%f")
        part_path = parts_dir / f"part-{stamp}-{uuid.uuid4().hex[:8]}.parquet"
        temp_path = parts_dir / f".{part_path.stem}.tmp"
        try:
            frame.write_parquet(temp_path, compression="snappy")
            temp_path.replace(part_path)
        finally:
            if temp_path.exists():
                temp_path.unlink(missing_ok=True)
        return part_path

    def _write_partition(
        self,
        key: str,
        group: str,
        rows: list[dict[str, Any]],
    ) -> None:
        venue, instrument, date_str, _ = key.split("|")
        out_dir = (
            settings.PARQUET_DIR
            / f"venue={venue}"
            / f"instrument={instrument}"
            / f"date={date_str}"
        )
        out_dir.mkdir(parents=True, exist_ok=True)

        if group == "depth_book":
            schema = self.BOOK_SCHEMA
            frame = pl.DataFrame(rows, schema=schema, orient="row")
            part_path = self._write_snapshot_part(out_dir, frame)
            logger.info(
                "Wrote %s sampled depth_book rows to %s",
                len(rows),
                part_path,
            )
            return

        schema = self.EVENT_SCHEMA
        frame = pl.DataFrame(rows, schema=schema, orient="row")
        part_path = self._write_event_part(out_dir, group, frame)
        logger.info("Wrote %s %s records to immutable part %s", len(rows), group, part_path)

    def _flush_batches(
        self,
        batches: dict[tuple[str, str], list[dict[str, Any]]],
    ) -> None:
        for (key, group), rows in list(batches.items()):
            if not rows:
                continue
            try:
                self._write_partition(key, group, rows)
            except Exception:
                logger.exception(
                    "Failed to persist %s buffered rows for %s; "
                    "the failed batch will be retried",
                    group,
                    key,
                )
                # Retry once in the same writer process. If it still fails,
                # preserve the rows in a retry queue rather than losing them.
                try:
                    time.sleep(0.5)
                    self._write_partition(key, group, rows)
                except Exception:
                    logger.exception(
                        "Retry failed for %s rows for %s; batch retained for retry",
                        group,
                        key,
                    )
                    retry_rows = list(rows)
                    try:
                        self._queue.put((key, group, retry_rows), timeout=1.0)
                    except queue.Full:
                        logger.critical(
                            "Unable to requeue failed %s batch for %s",
                            group,
                            key,
                        )

    def _writer_loop(self) -> None:
        batches: dict[tuple[str, str], list[dict[str, Any]]] = defaultdict(list)
        last_flush = time.monotonic()
        stopping = False

        while not stopping:
            timeout = max(0.05, self.flush_interval - (time.monotonic() - last_flush))
            try:
                item = self._queue.get(timeout=timeout)
            except queue.Empty:
                item = None

            if item is self._STOP:
                stopping = True
            elif isinstance(item, tuple) and len(item) == 2 and item[0] is self._BARRIER:
                ack = item[1]
                self._flush_batches(batches)
                batches.clear()
                last_flush = time.monotonic()
                ack.set()
            elif item is not None:
                key, group, rows = item
                batches[(key, group)].extend(rows)

            queued_items = self._queue.qsize()
            total_rows = sum(len(rows) for rows in batches.values())
            should_flush = (
                time.monotonic() - last_flush >= self.flush_interval
                or total_rows >= self.batch_max_items
                or stopping
            )
            if should_flush and batches:
                self._flush_batches(batches)
                batches.clear()
                last_flush = time.monotonic()

            if queued_items > 5_000:
                logger.warning(
                    "Parquet writer backlog: %s queued batches, %s buffered rows",
                    queued_items,
                    total_rows,
                )

        # Drain anything queued before shutdown, then write final batches.
        while True:
            try:
                item = self._queue.get_nowait()
            except queue.Empty:
                break
            if item is self._STOP:
                continue
            if isinstance(item, tuple) and len(item) == 2 and item[0] is self._BARRIER:
                item[1].set()
                continue
            key, group, rows = item
            batches[(key, group)].extend(rows)

        if batches:
            self._flush_batches(batches)
            batches.clear()
        logger.info("Parquet recorder writer stopped")

    def flush(self, timeout: float = 60.0) -> bool:
        """Wait until all queued records have been written by the worker."""
        if self._closed:
            return not self._worker.is_alive()

        ack = threading.Event()
        try:
            self._queue.put((self._BARRIER, ack), timeout=1.0)
        except queue.Full:
            logger.error("Unable to schedule recorder flush: writer queue is full")
            return False

        completed = ack.wait(timeout=max(1.0, float(timeout)))
        if not completed:
            logger.error("Timed out waiting for Parquet recorder flush")
        return completed

    def close(self, timeout: float = 60.0) -> bool:
        """Flush pending data and stop the background writer cleanly."""
        if self._closed:
            self._worker.join(timeout=max(1.0, float(timeout)))
            return not self._worker.is_alive()

        flushed = self.flush(timeout=timeout)
        self._closed = True
        try:
            self._queue.put(self._STOP, timeout=1.0)
        except queue.Full:
            logger.error("Unable to stop recorder: writer queue is full")
            return False

        self._worker.join(timeout=max(1.0, float(timeout)))
        stopped = not self._worker.is_alive()
        if not stopped:
            logger.error("Parquet recorder writer did not stop before timeout")
        return flushed and stopped
