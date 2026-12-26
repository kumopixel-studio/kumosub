"""Subtitle entry models, out-of-order-safe store, stream segmenter, and SRT export."""

from __future__ import annotations

import threading
from dataclasses import dataclass

_SENTENCE_END_CHARS = set("。！？!?\n")
_CLAUSE_BREAK_CHARS = set("、，,；;：:… ")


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

    def set_translation_delta(
        self, item_id: str, delta: str, timestamp: float
    ) -> SubtitleEntry:
        """Append streaming translation delta directly (for simultaneous mode)."""
        with self._lock:
            entry = self._get_or_create_unlocked(item_id, timestamp)
            if not entry.translation_final:
                entry.translated_text += delta
            return entry.copy()

    def finalize_entry(self, item_id: str, timestamp: float) -> SubtitleEntry | None:
        """Mark both source and translation as finalized for an item."""
        with self._lock:
            entry = self._entries_by_id.get(item_id)
            if entry is None:
                return None
            entry.source_text = entry.source_text.strip()
            entry.translated_text = entry.translated_text.strip()
            entry.source_final = True
            entry.translation_final = True
            entry.ended_at = max(timestamp, entry.started_at + 0.5)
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

    def recent_dialogue_context(
        self, limit: int = 10, exclude_item_id: str | None = None
    ) -> list[tuple[str, str]]:
        """Return recent non-empty source lines with optional translation text."""
        if limit <= 0:
            return []
        with self._lock:
            pairs = [
                (e.source_text.strip(), e.translated_text.strip())
                for e in self._ordered
                if e.item_id != exclude_item_id and e.source_text.strip()
            ]
            return pairs[-limit:]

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


class ContinuousStreamSegmenter:
    """Segments append-only simultaneous ASR/translation deltas into clean lines.

    Turns continuous `session.input_transcript.delta` and
    `session.output_transcript.delta` streams into bounded 1-2 line subtitles
    and finalized `SubtitleStore` entries for history display and SRT export.
    """

    def __init__(
        self,
        store: SubtitleStore,
        *,
        pause_roll_seconds: float = 1.8,
        zh_sentence_max_chars: int = 36,
        zh_clause_max_chars: int = 48,
        src_max_chars: int = 55,
    ) -> None:
        self._store = store
        self._pause_roll_seconds = pause_roll_seconds
        self._zh_sentence_max_chars = zh_sentence_max_chars
        self._zh_clause_max_chars = zh_clause_max_chars
        self._src_max_chars = src_max_chars

        self._zh_seq = 0
        self._src_seq = 0
        self._zh_active_id: str | None = None
        self._src_active_id: str | None = None
        self._zh_active_text = ""
        self._src_active_text = ""
        self._zh_last_ts = 0.0
        self._src_last_ts = 0.0
        self._zh_prev_text = ""
        self._src_started_at = 0.0
        self._zh_started_at = 0.0

    def reset(self) -> None:
        self._zh_active_id = None
        self._src_active_id = None
        self._zh_active_text = ""
        self._src_active_text = ""
        self._zh_last_ts = 0.0
        self._src_last_ts = 0.0
        self._zh_prev_text = ""
        self._src_started_at = 0.0
        self._zh_started_at = 0.0

    def on_input_delta(
        self, delta: str, now: float
    ) -> tuple[SubtitleEntry | None, SubtitleEntry | None]:
        """Append source-language delta and return (prev_entry, curr_entry)."""
        if not delta:
            return self.display_pair()

        clean = delta.replace("\r", "")
        if self._should_roll(
            self._src_active_text,
            self._src_last_ts,
            now,
            sentence_max=self._src_max_chars,
            clause_max=self._src_max_chars,
        ):
            self._roll_src(now)

        if self._src_active_id is None:
            stripped = clean.lstrip()
            if not stripped:
                return self.display_pair()
            self._src_seq += 1
            self._src_active_id = f"sim_src_{self._src_seq:06d}"
            self._src_active_text = ""
            self._src_started_at = now
            clean = stripped

        self._src_active_text += clean
        self._src_last_ts = now
        self._store.upsert_delta(self._src_active_id, clean, now)

        if len(self._src_active_text.strip()) >= self._src_max_chars:
            if self._src_active_text[-1:] in _SENTENCE_END_CHARS | _CLAUSE_BREAK_CHARS:
                self._roll_src(now)
            elif len(self._src_active_text.strip()) >= self._src_max_chars + 12:
                self._roll_src(now)

        return self.display_pair()

    def on_output_delta(
        self, delta: str, now: float
    ) -> tuple[SubtitleEntry | None, SubtitleEntry | None]:
        """Append translated Chinese delta and return (prev_entry, curr_entry)."""
        if not delta:
            return self.display_pair()

        clean = delta.replace("\r", "")
        if self._should_roll(
            self._zh_active_text,
            self._zh_last_ts,
            now,
            sentence_max=self._zh_sentence_max_chars,
            clause_max=self._zh_clause_max_chars,
        ):
            self._roll_zh(now)

        if self._zh_active_id is None:
            stripped = clean.lstrip()
            if not stripped:
                return self.display_pair()
            self._zh_seq += 1
            self._zh_active_id = f"sim_zh_{self._zh_seq:06d}"
            self._zh_active_text = ""
            self._zh_started_at = now
            clean = stripped

        # Split inside a long delta if newline is encountered after content.
        parts = clean.split("\n")
        for idx, part in enumerate(parts):
            if part:
                self._zh_active_text += part
                self._zh_last_ts = now
                self._store.set_translation_delta(self._zh_active_id, part, now)
                zh_len = len(self._zh_active_text.strip())
                last_char = self._zh_active_text[-1]
                if (
                    (zh_len >= self._zh_sentence_max_chars and last_char in _SENTENCE_END_CHARS)
                    or (zh_len >= self._zh_clause_max_chars and last_char in _CLAUSE_BREAK_CHARS)
                    or zh_len >= self._zh_clause_max_chars + 16
                ):
                    self._roll_zh(now)
                    if idx < len(parts) - 1 or any(parts[idx + 1 :]):
                        self._zh_seq += 1
                        self._zh_active_id = f"sim_zh_{self._zh_seq:06d}"
                        self._zh_active_text = ""
                        self._zh_started_at = now
            if idx < len(parts) - 1 and self._zh_active_text.strip():
                self._roll_zh(now)
                if any(parts[idx + 1 :]):
                    self._zh_seq += 1
                    self._zh_active_id = f"sim_zh_{self._zh_seq:06d}"
                    self._zh_active_text = ""
                    self._zh_started_at = now

        return self.display_pair()

    def _should_roll(
        self,
        active_text: str,
        last_ts: float,
        now: float,
        *,
        sentence_max: int,
        clause_max: int,
    ) -> bool:
        stripped = active_text.strip()
        if not stripped:
            return False
        if stripped[-1] in _SENTENCE_END_CHARS:
            return True
        if last_ts > 0.0 and (now - last_ts) > self._pause_roll_seconds:
            return True
        if len(stripped) >= sentence_max and stripped[-1] in _SENTENCE_END_CHARS:
            return True
        if len(stripped) >= clause_max and stripped[-1] in _CLAUSE_BREAK_CHARS:
            return True
        return False

    def _roll_zh(self, now: float) -> None:
        if self._zh_active_id is not None:
            text = self._zh_active_text.strip()
            if text:
                self._zh_prev_text = text
            self._store.finalize_entry(self._zh_active_id, now)
        self._zh_active_id = None
        self._zh_active_text = ""

    def _roll_src(self, now: float) -> None:
        if self._src_active_id is not None:
            self._store.finalize_entry(self._src_active_id, now)
        self._src_active_id = None
        self._src_active_text = ""

    def display_pair(
        self,
    ) -> tuple[SubtitleEntry | None, SubtitleEntry | None]:
        """Return clean (previous_entry, current_entry) for bilingual overlay."""
        prev_entry: SubtitleEntry | None = None
        if self._zh_prev_text:
            prev_entry = SubtitleEntry(
                seq=max(0, self._zh_seq - 1),
                item_id="sim_prev",
                started_at=self._zh_started_at,
                source_text="",
                source_final=True,
                translated_text=self._zh_prev_text,
                translation_final=True,
            )

        src = self._src_active_text.strip()
        zh = self._zh_active_text.strip()
        if not src and not zh:
            return prev_entry, None

        curr_entry = SubtitleEntry(
            seq=max(self._zh_seq, self._src_seq),
            item_id=self._zh_active_id or self._src_active_id or "sim_curr",
            started_at=self._zh_started_at or self._src_started_at,
            source_text=src,
            source_final=False,
            translated_text=zh,
            translation_final=False,
        )
        return prev_entry, curr_entry
