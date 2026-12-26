"""Async pipeline orchestrator bridging AudioCapture, VAD, ASR, and Translator."""

from __future__ import annotations

import asyncio
import logging
import re
import threading
import time
from pathlib import Path

from PySide6.QtCore import QObject, Signal

from kumosub.audio.capture import AudioCapture
from kumosub.audio.vad import (
    FRAME_DURATION_SEC,
    SpeechAudio,
    SpeechEnded,
    SpeechGate,
    SpeechStarted,
    create_vad_detector,
)
from kumosub.config import MODE_REALTIME, AppConfig
from kumosub.engines.realtime_asr import RealtimeTranscriber
from kumosub.engines.segment_asr import SegmentTranscriber
from kumosub.engines.translator import ContextTranslator
from kumosub.models import SubtitleStore

logger = logging.getLogger(__name__)

_PUNCT_ONLY_RE = re.compile(r"^[\s\u3000。、，．.,!?！？…・「」『』（）()—\-~～♪♫]+$")
_CLAUSE_PUNCT = set("、。？！，,.?!…")
DRAFT_MIN_INTERVAL_SEC = 0.6
DRAFT_MIN_NEW_CHARS = 12


def is_noise_transcript(text: str) -> bool:
    """Return True for empty or punctuation-only ASR noise artifacts."""
    cleaned = text.strip()
    if not cleaned:
        return True
    return bool(_PUNCT_ONLY_RE.match(cleaned))


class SubtitlePipeline(QObject):
    """Runs capture -> VAD -> ASR -> streaming translation in a background loop."""

    display_updated = Signal(object, object)  # (previous_entry, current_entry)
    status_changed = Signal(str)
    level_updated = Signal(float)
    error_occurred = Signal(str)
    running_changed = Signal(bool)

    def __init__(self, config: AppConfig, parent: QObject | None = None) -> None:
        super().__init__(parent)
        self._config = config
        self._store = SubtitleStore()
        self._thread: threading.Thread | None = None
        self._loop: asyncio.AbstractEventLoop | None = None
        self._stop_event: asyncio.Event | None = None
        self._is_running = False
        self._draft_state: dict[str, tuple[int, float]] = {}  # item_id -> (char_len, ts)

    @property
    def is_running(self) -> bool:
        return self._is_running

    @property
    def store(self) -> SubtitleStore:
        return self._store

    def update_config(self, config: AppConfig) -> None:
        self._config = config

    def start(self) -> bool:
        """Start the background subtitle pipeline."""
        if self._is_running:
            return True
        if not self._config.effective_api_key():
            self.error_occurred.emit("请先在设置中填写 OpenAI API Key。")
            self.status_changed.emit("未配置 API Key")
            return False

        self._is_running = True
        self._draft_state.clear()
        self.running_changed.emit(True)
        self._thread = threading.Thread(
            target=self._thread_entry, name="kumosub-pipeline", daemon=True
        )
        self._thread.start()
        return True

    def stop(self) -> None:
        """Gracefully stop capture, WebSocket/HTTP clients, and background loop."""
        if not self._is_running and self._thread is None:
            return
        self._is_running = False
        loop = self._loop
        stop_event = self._stop_event
        if loop is not None and stop_event is not None and not loop.is_closed():
            loop.call_soon_threadsafe(stop_event.set)
        thread = self._thread
        if thread is not None and thread.is_alive():
            thread.join(timeout=4.0)
        self._thread = None
        self._loop = None
        self._stop_event = None
        self.level_updated.emit(0.0)
        self.status_changed.emit("已暂停")
        self.running_changed.emit(False)

    def clear_subtitles(self) -> None:
        self._store.clear()
        self._draft_state.clear()
        self.display_updated.emit(None, None)

    def export_srt(self, path: str | Path, *, bilingual: bool = True) -> int:
        content = self._store.to_srt(bilingual=bilingual)
        target = Path(path)
        target.write_text(content, encoding="utf-8")
        return len([e for e in self._store.entries() if e.source_text or e.translated_text])

    def _emit_display(self) -> None:
        prev_entry, curr_entry = self._store.latest_display_pair()
        self.display_updated.emit(prev_entry, curr_entry)

    def _thread_entry(self) -> None:
        loop = asyncio.new_event_loop()
        asyncio.set_event_loop(loop)
        self._loop = loop
        stop_event = asyncio.Event()
        self._stop_event = stop_event
        try:
            loop.run_until_complete(self._run_async(stop_event))
        except Exception as exc:
            logger.exception("Pipeline crashed: %s", exc)
            self.error_occurred.emit(f"运行异常：{exc}")
        finally:
            pending = asyncio.all_tasks(loop)
            for task in pending:
                task.cancel()
            if pending:
                loop.run_until_complete(asyncio.gather(*pending, return_exceptions=True))
            loop.close()
            self._is_running = False
            self.running_changed.emit(False)

    async def _run_async(self, stop_event: asyncio.Event) -> None:
        cfg = self._config
        mode = cfg.normalized_mode()
        self.status_changed.emit("正在初始化音频与 VAD...")

        detector = create_vad_detector()
        gate = SpeechGate(
            detector,
            threshold=cfg.vad_threshold,
            silence_duration_ms=cfg.silence_duration_ms,
            max_turn_seconds=cfg.max_turn_seconds,
            pre_roll_ms=cfg.pre_roll_ms,
        )
        capture = AudioCapture(
            device_index=cfg.audio_device_index,
            device_name=cfg.audio_device_name,
        )
        translator = ContextTranslator(cfg)
        realtime_asr: RealtimeTranscriber | None = None
        segment_asr: SegmentTranscriber | None = None

        async def on_draft_partial(item_id: str, text: str) -> None:
            if text:
                self._store.set_translation(item_id, text, final=False)
                self._emit_display()

        async def on_draft_done(item_id: str, text: str) -> None:
            if text:
                self._store.set_translation(item_id, text, final=False)
                self._emit_display()

        async def on_final_partial(item_id: str, text: str) -> None:
            if text:
                self._store.set_translation(item_id, text, final=False)
                self._emit_display()

        async def on_final_done(item_id: str, text: str) -> None:
            self._store.set_translation(item_id, text, final=True)
            self._emit_display()

        async def on_realtime_delta(item_id: str, delta: str) -> None:
            now = time.monotonic()
            entry = self._store.upsert_delta(item_id, delta, now)
            self._emit_display()
            src = entry.source_text.strip()
            if is_noise_transcript(src):
                return
            last_len, last_ts = self._draft_state.get(item_id, (0, 0.0))
            new_chars = len(src) - last_len
            hit_clause = any(ch in _CLAUSE_PUNCT for ch in delta) and new_chars >= 4
            if (hit_clause or new_chars >= DRAFT_MIN_NEW_CHARS) and (
                now - last_ts >= DRAFT_MIN_INTERVAL_SEC
            ):
                self._draft_state[item_id] = (len(src), now)
                ctx = self._store.recent_context(limit=6)
                translator.schedule_translation(
                    item_id,
                    src,
                    ctx,
                    is_draft=True,
                    on_partial=on_draft_partial,
                    on_done=on_draft_done,
                )

        async def on_realtime_completed(item_id: str, transcript: str) -> None:
            now = time.monotonic()
            self._draft_state.pop(item_id, None)
            cleaned = transcript.strip()
            if is_noise_transcript(cleaned):
                translator.cancel_item(item_id)
                return
            self._store.set_source_final(item_id, cleaned, now)
            self._emit_display()
            ctx = self._store.recent_context(limit=6)
            translator.schedule_translation(
                item_id,
                cleaned,
                ctx,
                is_draft=False,
                on_partial=on_final_partial,
                on_done=on_final_done,
            )

        async def on_segment_completed(
            item_id: str, transcript: str, started_at: float, ended_at: float
        ) -> None:
            cleaned = transcript.strip()
            if is_noise_transcript(cleaned):
                return
            self._store.set_source_final(
                item_id, cleaned, ended_at, started_at=started_at
            )
            self._emit_display()
            ctx = self._store.recent_context(limit=6)
            translator.schedule_translation(
                item_id,
                cleaned,
                ctx,
                is_draft=False,
                on_partial=on_final_partial,
                on_done=on_final_done,
            )

        try:
            dev = capture.start()
            logger.info("Using device: %s", dev.display_label)
        except Exception as exc:
            self.error_occurred.emit(str(exc))
            self.status_changed.emit("音频打开失败")
            await translator.close()
            return

        if mode == MODE_REALTIME:
            realtime_asr = RealtimeTranscriber(
                cfg,
                on_delta=on_realtime_delta,
                on_completed=on_realtime_completed,
                on_status=lambda s: self.status_changed.emit(s),
                on_error=lambda e: self.error_occurred.emit(e),
            )
            await realtime_asr.start()
        else:
            segment_asr = SegmentTranscriber(
                cfg,
                on_completed=on_segment_completed,
                on_error=lambda e: self.error_occurred.emit(e),
            )
            self.status_changed.emit("运行中 · 分句精翻模式")

        async def handle_events(events: list) -> None:
            for ev in events:
                if isinstance(ev, SpeechStarted):
                    if realtime_asr is not None:
                        await realtime_asr.append_audio(ev.pre_roll_pcm24k, flush=True)
                elif isinstance(ev, SpeechAudio):
                    if realtime_asr is not None:
                        await realtime_asr.append_audio(ev.pcm24k)
                elif isinstance(ev, SpeechEnded):
                    if realtime_asr is not None:
                        await realtime_asr.commit_turn()
                    elif segment_asr is not None:
                        segment_asr.submit_segment(
                            ev.full_pcm24k,
                            ev.started_at,
                            ev.ended_at,
                            self._store.recent_source_lines(limit=2),
                        )

        try:
            last_audio_ts = time.monotonic()
            last_meter_ts = 0.0
            while not stop_event.is_set():
                got_any = False
                while True:
                    chunk = capture.read_nowait()
                    if chunk is None:
                        break
                    got_any = True
                    pcm16k, pcm24k, rms = chunk
                    now = time.monotonic()
                    last_audio_ts = now
                    if now - last_meter_ts >= 0.08:
                        self.level_updated.emit(min(1.0, rms * 3.0))
                        last_meter_ts = now
                    events = gate.push_audio(pcm16k, pcm24k, now)
                    if events:
                        await handle_events(events)

                now = time.monotonic()
                if not got_any:
                    # CRITICAL: Windows WASAPI loopback sends NO callbacks during silence.
                    # Feed a 32ms silence heartbeat so active utterances still commit!
                    if now - last_audio_ts >= FRAME_DURATION_SEC:
                        last_audio_ts = now
                        events = gate.tick_silence(now)
                        if events:
                            await handle_events(events)
                    if now - last_meter_ts >= 0.12:
                        self.level_updated.emit(0.0)
                        last_meter_ts = now

                await asyncio.sleep(0.012)

            # Flush any trailing speech cleanly before shutdown.
            trailing = gate.flush(time.monotonic())
            if trailing:
                await handle_events(trailing)
        finally:
            capture.stop()
            if realtime_asr is not None:
                await realtime_asr.stop()
            if segment_asr is not None:
                await segment_asr.close()
            await translator.close()
