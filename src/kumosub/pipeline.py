"""Async pipeline orchestrator supporting Direct, Realtime, Simultaneous, and Segment modes."""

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
from kumosub.config import (
    MODE_DIRECT,
    MODE_REALTIME,
    MODE_SIMULTANEOUS,
    AppConfig,
)
from kumosub.engines.direct_realtime_translator import DirectRealtimeTranslator
from kumosub.engines.realtime_asr import RealtimeTranscriber
from kumosub.engines.segment_asr import SegmentTranscriber
from kumosub.engines.simultaneous_asr import SimultaneousTranslator
from kumosub.engines.translator import ContextTranslator, is_stage_direction_or_noise
from kumosub.models import ContinuousStreamSegmenter, SubtitleStore

logger = logging.getLogger(__name__)

_PUNCT_ONLY_RE = re.compile(r"^[\s\u3000。、，．.,!?！？…・「」『』（）()—\-~～♪♫]+$")
_CLAUSE_PUNCT = set("、。？！，,.?!…")
_SENTENCE_COMMIT_PUNCT = set("。！？!?")
DRAFT_MIN_INTERVAL_SEC = 0.22
DRAFT_MIN_NEW_CHARS = 4
DRAFT_IDLE_DELAY_SEC = 0.16
PUNCT_FAST_COMMIT_DELAY_SEC = 0.14
TRAILING_SILENCE_STREAM_SEC = 1.2
DIRECT_SILENCE_TAIL_SEC = 1.0
DIRECT_SILENCE_TICK_SEC = 0.04
SIMULTANEOUS_SILENCE_INTERVAL_SEC = 0.20
DIALOGUE_CONTEXT_LIMIT = 10


def is_noise_transcript(text: str) -> bool:
    """Return True for empty, punctuation-only, or pure stage-direction artifacts."""
    cleaned = text.strip()
    if not cleaned:
        return True
    if _PUNCT_ONLY_RE.match(cleaned):
        return True
    return is_stage_direction_or_noise(cleaned)


class SubtitlePipeline(QObject):
    """Runs capture -> direct/VAD/stream -> ASR -> Chinese fansub translation."""

    display_updated = Signal(object, object)  # (previous_entry, current_entry)
    status_changed = Signal(str)
    level_updated = Signal(float)
    error_occurred = Signal(str)
    running_changed = Signal(bool)
    mode_auto_fallback = Signal(str, str)  # (new_mode, user_message)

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
        segmenter = ContinuousStreamSegmenter(self._store)

        direct_asr: DirectRealtimeTranslator | None = None
        simultaneous_asr: SimultaneousTranslator | None = None
        realtime_asr: RealtimeTranscriber | None = None
        segment_asr: SegmentTranscriber | None = None

        idle_draft_tasks: dict[str, asyncio.Task[None]] = {}
        punct_commit_tasks: dict[str, asyncio.Task[None]] = {}
        direct_zh_buffers: dict[str, str] = {}
        fallback_info: list[tuple[str, str]] = []  # (origin_mode, reason)
        fallback_event = asyncio.Event()

        def _cancel_idle_timer(item_id: str) -> None:
            task = idle_draft_tasks.pop(item_id, None)
            if task is not None and not task.done():
                task.cancel()

        def _cancel_punct_commit(item_id: str) -> None:
            task = punct_commit_tasks.pop(item_id, None)
            if task is not None and not task.done():
                task.cancel()

        async def on_draft_partial(item_id: str, text: str) -> None:
            if text and not is_stage_direction_or_noise(text):
                self._store.set_translation(item_id, text, final=False)
                self._emit_display()

        async def on_draft_done(item_id: str, text: str) -> None:
            if text and not is_stage_direction_or_noise(text):
                self._store.set_translation(item_id, text, final=False)
                self._emit_display()

        async def on_final_partial(item_id: str, text: str) -> None:
            if text and not is_stage_direction_or_noise(text):
                self._store.set_translation(item_id, text, final=False)
                self._emit_display()

        async def on_final_done(item_id: str, text: str) -> None:
            cleaned = "" if is_stage_direction_or_noise(text) else text
            self._store.set_translation(item_id, cleaned, final=True)
            self._emit_display()

        def _fire_draft(item_id: str, src: str, now: float) -> None:
            self._draft_state[item_id] = (len(src), now)
            ctx = self._store.recent_dialogue_context(
                limit=DIALOGUE_CONTEXT_LIMIT, exclude_item_id=item_id
            )
            translator.schedule_translation(
                item_id,
                src,
                ctx,
                is_draft=True,
                on_partial=on_draft_partial,
                on_done=on_draft_done,
            )

        def _schedule_idle_draft(item_id: str) -> None:
            _cancel_idle_timer(item_id)

            async def _wait_and_translate() -> None:
                try:
                    await asyncio.sleep(DRAFT_IDLE_DELAY_SEC)
                    entry = self._store.get(item_id)
                    if entry is None or entry.source_final:
                        return
                    src = entry.source_text.strip()
                    if is_noise_transcript(src):
                        return
                    last_len, last_ts = self._draft_state.get(item_id, (0, 0.0))
                    now = time.monotonic()
                    if len(src) > last_len and (now - last_ts >= 0.12):
                        _fire_draft(item_id, src, now)
                except asyncio.CancelledError:
                    pass
                finally:
                    if idle_draft_tasks.get(item_id) is asyncio.current_task():
                        idle_draft_tasks.pop(item_id, None)

            idle_draft_tasks[item_id] = asyncio.create_task(_wait_and_translate())

        def _schedule_punct_commit(item_id: str) -> None:
            _cancel_punct_commit(item_id)

            async def _wait_and_commit() -> None:
                try:
                    await asyncio.sleep(PUNCT_FAST_COMMIT_DELAY_SEC)
                    if realtime_asr is not None:
                        await realtime_asr.commit_turn()
                except asyncio.CancelledError:
                    pass
                finally:
                    if punct_commit_tasks.get(item_id) is asyncio.current_task():
                        punct_commit_tasks.pop(item_id, None)

            punct_commit_tasks[item_id] = asyncio.create_task(_wait_and_commit())

        async def on_realtime_delta(item_id: str, delta: str) -> None:
            now = time.monotonic()
            entry = self._store.upsert_delta(item_id, delta, now)
            self._emit_display()
            src = entry.source_text.strip()
            if is_noise_transcript(src):
                return
            last_len, last_ts = self._draft_state.get(item_id, (0, 0.0))
            new_chars = len(src) - last_len
            hit_clause = any(ch in _CLAUSE_PUNCT for ch in delta) and new_chars >= 2
            if (hit_clause or new_chars >= DRAFT_MIN_NEW_CHARS) and (
                now - last_ts >= DRAFT_MIN_INTERVAL_SEC
            ):
                _cancel_idle_timer(item_id)
                _fire_draft(item_id, src, now)
            elif new_chars > 0:
                _schedule_idle_draft(item_id)

            if any(ch in _SENTENCE_COMMIT_PUNCT for ch in delta):
                _schedule_punct_commit(item_id)
            else:
                _cancel_punct_commit(item_id)

        async def on_realtime_completed(item_id: str, transcript: str) -> None:
            now = time.monotonic()
            _cancel_idle_timer(item_id)
            _cancel_punct_commit(item_id)
            self._draft_state.pop(item_id, None)
            cleaned = transcript.strip()
            if is_noise_transcript(cleaned):
                translator.cancel_item(item_id)
                return
            self._store.set_source_final(item_id, cleaned, now)
            self._emit_display()
            ctx = self._store.recent_dialogue_context(
                limit=DIALOGUE_CONTEXT_LIMIT, exclude_item_id=item_id
            )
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
            ctx = self._store.recent_dialogue_context(
                limit=DIALOGUE_CONTEXT_LIMIT, exclude_item_id=item_id
            )
            translator.schedule_translation(
                item_id,
                cleaned,
                ctx,
                is_draft=False,
                on_partial=on_final_partial,
                on_done=on_final_done,
            )

        # --- Direct audio-native realtime callbacks ---
        async def on_direct_source_delta(item_id: str, delta: str) -> None:
            self._store.upsert_delta(item_id, delta, time.monotonic())
            self._emit_display()

        async def on_direct_source_completed(item_id: str, transcript: str) -> None:
            cleaned = transcript.strip()
            if is_noise_transcript(cleaned):
                return
            self._store.set_source_final(item_id, cleaned, time.monotonic())
            self._emit_display()

        async def on_direct_translation_delta(item_id: str, delta: str) -> None:
            now = time.monotonic()
            acc = direct_zh_buffers.get(item_id, "") + delta
            direct_zh_buffers[item_id] = acc
            cleaned = acc.strip()
            if is_stage_direction_or_noise(cleaned):
                return
            if self._store.get(item_id) is None:
                self._store.upsert_delta(item_id, "", now)
            self._store.set_translation(item_id, cleaned, final=False)
            self._emit_display()

        async def on_direct_translation_done(item_id: str, text: str) -> None:
            now = time.monotonic()
            raw = text or direct_zh_buffers.pop(item_id, "")
            direct_zh_buffers.pop(item_id, None)
            cleaned = raw.strip()
            if is_stage_direction_or_noise(cleaned):
                if self._store.get(item_id) is not None:
                    self._store.set_translation(item_id, "", final=True)
                    self._emit_display()
                return
            if self._store.get(item_id) is None:
                self._store.upsert_delta(item_id, "", now)
            self._store.set_translation(item_id, cleaned, final=True)
            self._emit_display()

        # --- Simultaneous translator callbacks ---
        async def on_sim_input_delta(delta: str) -> None:
            prev_entry, curr_entry = segmenter.on_input_delta(delta, time.monotonic())
            self.display_updated.emit(prev_entry, curr_entry)

        async def on_sim_output_delta(delta: str) -> None:
            prev_entry, curr_entry = segmenter.on_output_delta(delta, time.monotonic())
            self.display_updated.emit(prev_entry, curr_entry)

        def _make_unsupported_cb(origin_mode: str):
            async def _on_unsupported(reason: str) -> None:
                if not fallback_info:
                    fallback_info.append((origin_mode, reason))
                    fallback_event.set()

            return _on_unsupported

        try:
            dev = capture.start()
            logger.info("Using device: %s", dev.display_label)
        except Exception as exc:
            self.error_occurred.emit(str(exc))
            self.status_changed.emit("音频打开失败")
            await translator.close()
            return

        async def _start_realtime_engine() -> RealtimeTranscriber:
            engine = RealtimeTranscriber(
                cfg,
                on_delta=on_realtime_delta,
                on_completed=on_realtime_completed,
                on_status=lambda s: self.status_changed.emit(s),
                on_error=lambda e: self.error_occurred.emit(e),
            )
            await engine.start()
            return engine

        if mode == MODE_DIRECT:
            direct_asr = DirectRealtimeTranslator(
                cfg,
                on_source_delta=on_direct_source_delta,
                on_source_completed=on_direct_source_completed,
                on_translation_delta=on_direct_translation_delta,
                on_translation_done=on_direct_translation_done,
                on_status=lambda s: self.status_changed.emit(s),
                on_error=lambda e: self.error_occurred.emit(e),
                on_unsupported=_make_unsupported_cb(MODE_DIRECT),
            )
            await direct_asr.start()
        elif mode == MODE_SIMULTANEOUS:
            simultaneous_asr = SimultaneousTranslator(
                cfg,
                on_input_delta=on_sim_input_delta,
                on_output_delta=on_sim_output_delta,
                on_status=lambda s: self.status_changed.emit(s),
                on_error=lambda e: self.error_occurred.emit(e),
                on_unsupported=_make_unsupported_cb(MODE_SIMULTANEOUS),
            )
            await simultaneous_asr.start()
        elif mode == MODE_REALTIME:
            realtime_asr = await _start_realtime_engine()
        else:
            segment_asr = SegmentTranscriber(
                cfg,
                on_completed=on_segment_completed,
                on_error=lambda e: self.error_occurred.emit(e),
            )
            self.status_changed.emit("运行中 · 分句精翻模式")

        trailing_silence_until = 0.0
        direct_silence_until = 0.0

        async def handle_events(events: list, now: float) -> None:
            nonlocal trailing_silence_until
            for ev in events:
                if isinstance(ev, SpeechStarted):
                    trailing_silence_until = 0.0
                    if realtime_asr is not None:
                        await realtime_asr.append_audio(ev.pre_roll_pcm24k, flush=True)
                elif isinstance(ev, SpeechAudio):
                    if realtime_asr is not None:
                        await realtime_asr.append_audio(ev.pcm24k)
                elif isinstance(ev, SpeechEnded):
                    if realtime_asr is not None:
                        await realtime_asr.commit_turn()
                        trailing_silence_until = now + TRAILING_SILENCE_STREAM_SEC
                    elif segment_asr is not None:
                        segment_asr.submit_segment(
                            ev.full_pcm24k,
                            ev.started_at,
                            ev.ended_at,
                            self._store.recent_source_lines(limit=2),
                        )

        try:
            last_audio_ts = time.monotonic()
            last_sim_silence_ts = last_audio_ts
            last_direct_silence_ts = last_audio_ts
            last_meter_ts = 0.0
            silence_tick_bytes_32ms = b"\x00" * (768 * 2)  # 32ms @ 24kHz PCM16
            silence_tick_bytes_40ms = b"\x00" * (960 * 2)  # 40ms @ 24kHz PCM16

            while not stop_event.is_set():
                # Safe out-of-band switch when direct/simultaneous model is unsupported.
                if fallback_event.is_set():
                    fallback_event.clear()
                    origin_mode, reason = fallback_info[-1] if fallback_info else (mode, "")
                    if direct_asr is not None:
                        await direct_asr.stop()
                        direct_asr = None
                    if simultaneous_asr is not None:
                        await simultaneous_asr.stop()
                        simultaneous_asr = None
                    mode = MODE_REALTIME
                    label = "听音精译" if origin_mode == MODE_DIRECT else "纯速记同传"
                    msg = f"当前 Key 暂不支持{label}模型，已自动切换为「流式精翻」模式"
                    logger.warning("%s (reason=%s)", msg, reason)
                    self.mode_auto_fallback.emit(MODE_REALTIME, msg)
                    self.error_occurred.emit(msg)
                    realtime_asr = await _start_realtime_engine()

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

                    if mode == MODE_DIRECT and direct_asr is not None:
                        await direct_asr.append_audio(pcm24k.tobytes())
                        direct_silence_until = now + DIRECT_SILENCE_TAIL_SEC
                        last_direct_silence_ts = now
                        continue

                    if mode == MODE_SIMULTANEOUS and simultaneous_asr is not None:
                        await simultaneous_asr.append_audio(pcm24k.tobytes())
                        last_sim_silence_ts = now
                        continue

                    events = gate.push_audio(pcm16k, pcm24k, now)
                    if events:
                        await handle_events(events, now)
                    elif (
                        mode == MODE_REALTIME
                        and realtime_asr is not None
                        and not gate.is_speaking
                        and now < trailing_silence_until
                    ):
                        await realtime_asr.append_audio(pcm24k.tobytes())

                now = time.monotonic()
                if not got_any:
                    if mode == MODE_DIRECT and direct_asr is not None:
                        # Feed 1.0s of silence after WASAPI stops callbacks so server_vad
                        # immediately commits the trailing sentence, then idle to save tokens.
                        if (
                            now < direct_silence_until
                            and now - last_direct_silence_ts >= DIRECT_SILENCE_TICK_SEC
                        ):
                            last_direct_silence_ts = now
                            await direct_asr.append_audio(silence_tick_bytes_40ms, flush=True)
                    elif mode == MODE_SIMULTANEOUS and simultaneous_asr is not None:
                        if now - last_sim_silence_ts >= SIMULTANEOUS_SILENCE_INTERVAL_SEC:
                            last_sim_silence_ts = now
                            await simultaneous_asr.append_silence_if_idle()
                    elif now - last_audio_ts >= FRAME_DURATION_SEC:
                        # CRITICAL: Windows WASAPI loopback stops callbacks during silence.
                        last_audio_ts = now
                        events = gate.tick_silence(now)
                        if events:
                            await handle_events(events, now)
                        elif (
                            mode == MODE_REALTIME
                            and realtime_asr is not None
                            and not gate.is_speaking
                            and now < trailing_silence_until
                        ):
                            await realtime_asr.append_audio(silence_tick_bytes_32ms)

                    if now - last_meter_ts >= 0.12:
                        self.level_updated.emit(0.0)
                        last_meter_ts = now

                await asyncio.sleep(0.010)

            trailing = gate.flush(time.monotonic())
            if trailing:
                await handle_events(trailing, time.monotonic())
        finally:
            for task in list(idle_draft_tasks.values()):
                task.cancel()
            for task in list(punct_commit_tasks.values()):
                task.cancel()
            capture.stop()
            if direct_asr is not None:
                await direct_asr.stop()
            if simultaneous_asr is not None:
                await simultaneous_asr.stop()
            if realtime_asr is not None:
                await realtime_asr.stop()
            if segment_asr is not None:
                await segment_asr.close()
            await translator.close()
