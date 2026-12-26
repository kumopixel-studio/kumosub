"""Local Silero VAD (no PyTorch) and aligned pre-roll SpeechGate."""

from __future__ import annotations

import logging
import math
from collections import deque
from dataclasses import dataclass
from typing import Protocol

import numpy as np

logger = logging.getLogger(__name__)

VAD_SAMPLE_RATE = 16000
OPENAI_SAMPLE_RATE = 24000
VAD_FRAME_SAMPLES_16K = 512  # 32 ms @ 16 kHz
OPENAI_FRAME_SAMPLES_24K = 768  # 32 ms @ 24 kHz
FRAME_DURATION_SEC = VAD_FRAME_SAMPLES_16K / VAD_SAMPLE_RATE  # 0.032 s


class BaseVADDetector(Protocol):
    """Protocol for 32ms frame voice activity detectors."""

    def speech_probability(self, frame_16k_512: np.ndarray) -> float: ...
    def reset(self) -> None: ...


class SileroVADDetector:
    """Thin wrapper over lightweight ONNX `silero-vad-lite` (no PyTorch)."""

    def __init__(self, sample_rate: int = VAD_SAMPLE_RATE) -> None:
        from silero_vad_lite import SileroVAD

        self._vad = SileroVAD(sample_rate)
        self.window_size = int(getattr(self._vad, "window_size_samples", VAD_FRAME_SAMPLES_16K))

    def speech_probability(self, frame_16k_512: np.ndarray) -> float:
        buf = np.ascontiguousarray(frame_16k_512, dtype=np.float32)
        if buf.size != self.window_size:
            raise ValueError(f"Expected {self.window_size} samples, got {buf.size}")
        if not buf.flags.writeable:
            buf = buf.copy()
        return float(self._vad.process(memoryview(buf.data)))

    def reset(self) -> None:
        self._vad.reset()


class RMSEnergyVADDetector:
    """Simple fallback VAD using frame RMS energy."""

    def __init__(self, gain: float = 18.0) -> None:
        self._gain = gain

    def speech_probability(self, frame_16k_512: np.ndarray) -> float:
        if frame_16k_512.size == 0:
            return 0.0
        rms = float(np.sqrt(np.mean(np.square(frame_16k_512, dtype=np.float32))))
        return float(min(1.0, max(0.0, rms * self._gain)))

    def reset(self) -> None:
        return None


def create_vad_detector() -> BaseVADDetector:
    """Create SileroVADDetector, falling back to RMS energy VAD on error."""
    try:
        detector = SileroVADDetector(VAD_SAMPLE_RATE)
        logger.info("Initialized SileroVADDetector (window=%d).", detector.window_size)
        return detector
    except Exception as exc:
        logger.warning(
            "Silero VAD unavailable (%s); falling back to RMSEnergyVADDetector.", exc
        )
        return RMSEnergyVADDetector()


@dataclass(frozen=True)
class SpeechStarted:
    pre_roll_pcm24k: bytes
    timestamp: float


@dataclass(frozen=True)
class SpeechAudio:
    pcm24k: bytes
    timestamp: float


@dataclass(frozen=True)
class SpeechEnded:
    full_pcm24k: bytes
    started_at: float
    ended_at: float
    forced_split: bool = False


SpeechEvent = SpeechStarted | SpeechAudio | SpeechEnded


class SpeechGate:
    """Segments continuous audio into speech turns with pre-roll buffering.

    Maintains synchronized 16kHz float32 (VAD) and 24kHz int16 (OpenAI) buffers
    in 32ms ticks so speech starts never clip initial syllables and silence
    pauses trigger reliable commits (including via `tick_silence`).
    """

    def __init__(
        self,
        detector: BaseVADDetector,
        *,
        threshold: float = 0.45,
        silence_duration_ms: int = 500,
        max_turn_seconds: float = 6.5,
        pre_roll_ms: int = 320,
        onset_frames: int = 2,
    ) -> None:
        self._detector = detector
        self.threshold = threshold
        self.silence_duration_ms = max(200, int(silence_duration_ms))
        self.max_turn_seconds = max(2.0, float(max_turn_seconds))
        self.pre_roll_ms = max(64, int(pre_roll_ms))
        self.onset_frames = max(1, int(onset_frames))

        pre_roll_frames = max(1, math.ceil(self.pre_roll_ms / (FRAME_DURATION_SEC * 1000.0)))
        self._pre_roll: deque[bytes] = deque(maxlen=pre_roll_frames)
        self._buf16k = np.zeros(0, dtype=np.float32)
        self._buf24k = np.zeros(0, dtype=np.int16)

        self._in_speech = False
        self._consecutive_speech = 0
        self._speech_frames_since_start = 0
        self._silence_frames = 0
        self._turn_started_at = 0.0
        self._turn_pcm_parts: list[bytes] = []
        self._silent_frame_16k = np.zeros(VAD_FRAME_SAMPLES_16K, dtype=np.float32)
        self._silent_frame_24k = np.zeros(OPENAI_FRAME_SAMPLES_24K, dtype=np.int16)
        self._silent_bytes_24k = self._silent_frame_24k.tobytes()

    @property
    def is_speaking(self) -> bool:
        return self._in_speech

    @property
    def _silence_limit_frames(self) -> int:
        return max(1, math.ceil(self.silence_duration_ms / (FRAME_DURATION_SEC * 1000.0)))

    @property
    def _max_turn_frames(self) -> int:
        return max(1, math.ceil(self.max_turn_seconds / FRAME_DURATION_SEC))

    def update_params(
        self,
        *,
        threshold: float | None = None,
        silence_duration_ms: int | None = None,
        max_turn_seconds: float | None = None,
    ) -> None:
        if threshold is not None:
            self.threshold = float(threshold)
        if silence_duration_ms is not None:
            self.silence_duration_ms = max(200, int(silence_duration_ms))
        if max_turn_seconds is not None:
            self.max_turn_seconds = max(2.0, float(max_turn_seconds))

    def reset(self) -> None:
        self._detector.reset()
        self._pre_roll.clear()
        self._buf16k = np.zeros(0, dtype=np.float32)
        self._buf24k = np.zeros(0, dtype=np.int16)
        self._in_speech = False
        self._consecutive_speech = 0
        self._speech_frames_since_start = 0
        self._silence_frames = 0
        self._turn_started_at = 0.0
        self._turn_pcm_parts.clear()

    def push_audio(
        self, pcm16k_f32: np.ndarray, pcm24k_i16: np.ndarray, now: float
    ) -> list[SpeechEvent]:
        """Feed resampled audio chunks and emit any triggered speech events."""
        if pcm16k_f32.size == 0 or pcm24k_i16.size == 0:
            return []

        self._buf16k = np.concatenate((self._buf16k, pcm16k_f32.astype(np.float32, copy=False)))
        self._buf24k = np.concatenate((self._buf24k, pcm24k_i16.astype(np.int16, copy=False)))

        events: list[SpeechEvent] = []
        while (
            self._buf16k.size >= VAD_FRAME_SAMPLES_16K
            and self._buf24k.size >= OPENAI_FRAME_SAMPLES_24K
        ):
            frame16 = self._buf16k[:VAD_FRAME_SAMPLES_16K]
            frame24 = self._buf24k[:OPENAI_FRAME_SAMPLES_24K]
            self._buf16k = self._buf16k[VAD_FRAME_SAMPLES_16K:]
            self._buf24k = self._buf24k[OPENAI_FRAME_SAMPLES_24K:]
            prob = self._detector.speech_probability(frame16)
            events.extend(self._step_frame(prob, frame24.tobytes(), now))
        return events

    def tick_silence(self, now: float) -> list[SpeechEvent]:
        """Advance gate by one 32ms silent frame (critical for WASAPI silence)."""
        prob = self._detector.speech_probability(self._silent_frame_16k)
        # Guarantee pure zero heartbeat doesn't stall if fallback/detector floats high.
        return self._step_frame(min(prob, self.threshold * 0.5), self._silent_bytes_24k, now)

    def flush(self, now: float) -> list[SpeechEvent]:
        """Force-close any active speech turn (e.g., on pause/stop)."""
        if not self._in_speech:
            return []
        full_pcm = b"".join(self._turn_pcm_parts)
        started = self._turn_started_at
        self._in_speech = False
        self._consecutive_speech = 0
        self._speech_frames_since_start = 0
        self._silence_frames = 0
        self._turn_pcm_parts.clear()
        return [SpeechEnded(full_pcm24k=full_pcm, started_at=started, ended_at=now)]

    def _step_frame(
        self, speech_prob: float, frame24_bytes: bytes, now: float
    ) -> list[SpeechEvent]:
        events: list[SpeechEvent] = []
        is_voice = speech_prob >= self.threshold

        if not self._in_speech:
            self._pre_roll.append(frame24_bytes)
            if is_voice:
                self._consecutive_speech += 1
                if self._consecutive_speech >= self.onset_frames:
                    pre_roll_bytes = b"".join(self._pre_roll)
                    self._pre_roll.clear()
                    self._in_speech = True
                    self._silence_frames = 0
                    self._speech_frames_since_start = len(pre_roll_bytes) // (
                        OPENAI_FRAME_SAMPLES_24K * 2
                    )
                    pre_roll_sec = len(pre_roll_bytes) / (OPENAI_SAMPLE_RATE * 2)
                    self._turn_started_at = max(0.0, now - pre_roll_sec)
                    self._turn_pcm_parts = [pre_roll_bytes]
                    events.append(
                        SpeechStarted(
                            pre_roll_pcm24k=pre_roll_bytes,
                            timestamp=self._turn_started_at,
                        )
                    )
            else:
                self._consecutive_speech = 0
            return events

        # Currently inside a speech turn.
        self._turn_pcm_parts.append(frame24_bytes)
        self._speech_frames_since_start += 1
        events.append(SpeechAudio(pcm24k=frame24_bytes, timestamp=now))

        if is_voice:
            self._silence_frames = 0
        else:
            self._silence_frames += 1

        if self._silence_frames >= self._silence_limit_frames:
            full_pcm = b"".join(self._turn_pcm_parts)
            started = self._turn_started_at
            self._in_speech = False
            self._consecutive_speech = 0
            self._speech_frames_since_start = 0
            self._silence_frames = 0
            self._turn_pcm_parts.clear()
            events.append(
                SpeechEnded(full_pcm24k=full_pcm, started_at=started, ended_at=now)
            )
            return events

        if self._speech_frames_since_start >= self._max_turn_frames:
            full_pcm = b"".join(self._turn_pcm_parts)
            started = self._turn_started_at
            self._turn_pcm_parts.clear()
            self._speech_frames_since_start = 0
            self._silence_frames = 0
            events.append(
                SpeechEnded(
                    full_pcm24k=full_pcm,
                    started_at=started,
                    ended_at=now,
                    forced_split=True,
                )
            )
            if is_voice:
                # Seamlessly roll into a new turn without dropping the current frame.
                self._turn_started_at = now
                self._turn_pcm_parts = [frame24_bytes]
                self._speech_frames_since_start = 1
                events.append(
                    SpeechStarted(pre_roll_pcm24k=frame24_bytes, timestamp=now)
                )
            else:
                self._in_speech = False
                self._consecutive_speech = 0
        return events
