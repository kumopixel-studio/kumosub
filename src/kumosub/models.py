"""Subtitle entry models, out-of-order-safe store, and SRT export."""

from __future__ import annotations

import threading
from dataclasses import dataclass


@dataclass
class SubtitleEntry:
    """Single spoken utterance with live/final source and translation."""

    seq: int
    item_id: str
    started_at: float
    ended_at: float | None = None
    source_text: str = ""
    source_final: bool = False
    translated_text: str = ""
    translation_final: bool = False

    def copy(self) -> SubtitleEntry:
        return SubtitleEntry(
            seq=self.seq,
            item_id=self.item_id,
            started_at=self.started_at,
            ended_at=self.ended_at,
            source_text=self.source_text,
            source_final=self.source_final,
            translated_text=self.translated_text,
            translation_final=self.translation_final,
        )


def format_srt_timestamp(seconds: float) -> str:
    """Format elapsed seconds as SRT timestamp HH:MM:SS,mmm."""
    total_ms = max(0, int(round(seconds * 1000.0)))
    hours, rem = divmod(total_ms, 3_600_000)
    minutes, rem = divmod(rem, 60_000)
    secs, millis = divmod(rem, 1_000)
    return f"{hours:02d}:{minutes:02d}:{secs:02d},{millis:03d}"


class SubtitleStore:
    """Thread-safe ordered subtitle history keyed by item_id.

    Out-of-order `.completed` events update the exact matching entry in place
    without scrambling the chronological order of newer turns.
    """

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._entries_by_id: dict[str, SubtitleEntry] = {}
        self._ordered: list[SubtitleEntry] = []
        self._next_seq = 1

    def _get_or_create_unlocked(
        self, item_id: str, timestamp: float
    ) -> SubtitleEntry:
        entry = self._entries_by_id.get(item_id)
        if entry is None:
            entry = SubtitleEntry(
                seq=self._next_seq,
                item_id=item_id,
                started_at=timestamp,
            )
            self._next_seq += 1
            self._entries_by_id[item_id] = entry
            self._ordered.append(entry)
        return entry

    def upsert_delta(
        self, item_id: str, delta: str, timestamp: float
    ) -> SubtitleEntry:
        """Append streaming transcript delta for an item."""
        with self._lock:
            entry = self._get_or_create_unlocked(item_id, timestamp)
            if not entry.source_final:
                entry.source_text += delta
            return entry.copy()

    def set_source_final(
        self,
        item_id: str,
        text: str,
        timestamp: float,
        started_at: float | None = None,
    ) -> SubtitleEntry:
        """Finalize source transcript for an item."""
        cleaned = text.strip()
        with self._lock:
            entry = self._get_or_create_unlocked(
                item_id, started_at if started_at is not None else timestamp
            )
            if started_at is not None:
                entry.started_at = started_at
            entry.source_text = cleaned
            entry.source_final = True
            entry.ended_at = max(timestamp, entry.started_at + 0.5)
            return entry.copy()

    def set_translation(
        self, item_id: str, text: str, *, final: bool
    ) -> SubtitleEntry | None:
        """Update draft or final translation text for an existing item."""
        with self._lock:
            entry = self._entries_by_id.get(item_id)
            if entry is None:
                return None
            # Never overwrite a finalized translation with a late draft update.
            if entry.translation_final and not final:
                return entry.copy()
            entry.translated_text = text.strip()
            if final:
                entry.translation_final = True
            return entry.copy()

    def get(self, item_id: str) -> SubtitleEntry | None:
        with self._lock:
            entry = self._entries_by_id.get(item_id)
            return entry.copy() if entry else None

    def recent_context(self, limit: int = 6) -> list[tuple[str, str]]:
        """Return up to `limit` most recent finalized (source, zh) pairs."""
        with self._lock:
            pairs = [
                (e.source_text, e.translated_text)
                for e in self._ordered
                if e.source_final
                and e.source_text
                and e.translation_final
                and e.translated_text
            ]
            return pairs[-limit:] if limit > 0 else []

    def recent_source_lines(self, limit: int = 2) -> list[str]:
        """Return up to `limit` most recent finalized source lines."""
        with self._lock:
            lines = [
                e.source_text
                for e in self._ordered
                if e.source_final and e.source_text
            ]
            return lines[-limit:] if limit > 0 else []

    def latest_display_pair(
        self,
    ) -> tuple[SubtitleEntry | None, SubtitleEntry | None]:
        """Return (previous_non_empty_entry, current_non_empty_entry)."""
        with self._lock:
            non_empty = [
                e for e in self._ordered if e.source_text.strip() or e.translated_text.strip()
            ]
            if not non_empty:
                return None, None
            if len(non_empty) == 1:
                return None, non_empty[-1].copy()
            return non_empty[-2].copy(), non_empty[-1].copy()

    def entries(self) -> list[SubtitleEntry]:
        with self._lock:
            return [e.copy() for e in self._ordered]

    def clear(self) -> None:
        with self._lock:
            self._entries_by_id.clear()
            self._ordered.clear()
            self._next_seq = 1

    def to_srt(self, *, bilingual: bool = True) -> str:
        """Export recorded subtitles in standard UTF-8 SRT format."""
        items = [
            e
            for e in self.entries()
            if e.source_text.strip() or e.translated_text.strip()
        ]
        if not items:
            return ""
        origin = items[0].started_at
        blocks: list[str] = []
        for idx, entry in enumerate(items, start=1):
            start_rel = max(0.0, entry.started_at - origin)
            if entry.ended_at is not None and entry.ended_at > entry.started_at:
                end_rel = entry.ended_at - origin
            elif idx < len(items):
                next_start = max(start_rel + 0.8, items[idx].started_at - origin)
                end_rel = min(start_rel + 6.0, next_start)
            else:
                end_rel = start_rel + 3.0
            if end_rel <= start_rel:
                end_rel = start_rel + 1.0

            lines: list[str] = []
            if bilingual:
                if entry.source_text.strip():
                    lines.append(entry.source_text.strip())
                if entry.translated_text.strip():
                    lines.append(entry.translated_text.strip())
            else:
                text = entry.translated_text.strip() or entry.source_text.strip()
                if text:
                    lines.append(text)
            if not lines:
                continue

            blocks.append(
                f"{idx}\n"
                f"{format_srt_timestamp(start_rel)} --> {format_srt_timestamp(end_rel)}\n"
                + "\n".join(lines)
            )
        return "\n\n".join(blocks) + ("\n" if blocks else "")
