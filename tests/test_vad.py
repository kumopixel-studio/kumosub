"""Tests for SpeechGate pre-roll, silence heartbeat, and max-turn rolling split."""

import numpy as np

from kumosub.audio.vad import (
    OPENAI_FRAME_SAMPLES_24K,
    VAD_FRAME_SAMPLES_16K,
    SpeechAudio,
    SpeechEnded,
    SpeechGate,
    SpeechStarted,
)


class ScriptedVAD:
    """Deterministic VAD returning queued probabilities."""

    def __init__(self, probs: list[float]) -> None:
        self._probs = list(probs)
        self._idx = 0

    def speech_probability(self, frame_16k_512: np.ndarray) -> float:
        if self._idx < len(self._probs):
            val = self._probs[self._idx]
            self._idx += 1
            return val
        return 0.0

    def reset(self) -> None:
        self._idx = 0


def _frame16(val: float = 0.1) -> np.ndarray:
    return np.full(VAD_FRAME_SAMPLES_16K, val, dtype=np.float32)


def _frame24(val: int = 100) -> np.ndarray:
    return np.full(OPENAI_FRAME_SAMPLES_24K, val, dtype=np.int16)


def test_preroll_and_pause_commit():
    # 5 quiet frames, then 3 voice frames, then 18 quiet frames (>= 500ms @ 32ms)
    probs = [0.0] * 5 + [0.9] * 3 + [0.0] * 18
    gate = SpeechGate(
        ScriptedVAD(probs),
        threshold=0.5,
        silence_duration_ms=500,
        pre_roll_ms=128,  # 4 frames
        onset_frames=2,
    )

    events = []
    t = 10.0
    for i in range(len(probs)):
        events.extend(gate.push_audio(_frame16(), _frame24(i + 1), t))
        t += 0.032

    started = [e for e in events if isinstance(e, SpeechStarted)]
    ended = [e for e in events if isinstance(e, SpeechEnded)]
    assert len(started) == 1
    assert len(ended) == 1
    # Pre-roll buffer should hold 4 frames * 768 samples * 2 bytes = 6144 bytes.
    assert len(started[0].pre_roll_pcm24k) == 4 * OPENAI_FRAME_SAMPLES_24K * 2
    assert not ended[0].forced_split
    assert not gate.is_speaking


def test_tick_silence_commits_after_wasapi_stops_callbacks():
    # Start speaking (3 frames), then audio callbacks stop (WASAPI silence).
    probs = [0.9] * 3 + [0.0] * 30
    gate = SpeechGate(
        ScriptedVAD(probs),
        threshold=0.5,
        silence_duration_ms=320,  # 10 frames
        pre_roll_ms=96,
        onset_frames=2,
    )

    events = []
    t = 0.0
    for _ in range(3):
        events.extend(gate.push_audio(_frame16(), _frame24(1), t))
        t += 0.032
    assert gate.is_speaking

    # Now drive silence heartbeat only.
    for _ in range(12):
        events.extend(gate.tick_silence(t))
        t += 0.032

    ended = [e for e in events if isinstance(e, SpeechEnded)]
    assert len(ended) == 1
    assert not gate.is_speaking


def test_max_turn_forced_split_rolls_seamlessly():
    # 75 continuous voice frames (~2.4s) with max_turn_seconds=2.0 (~63 frames).
    probs = [0.95] * 80
    gate = SpeechGate(
        ScriptedVAD(probs),
        threshold=0.5,
        silence_duration_ms=500,
        max_turn_seconds=2.0,
        pre_roll_ms=64,
        onset_frames=2,
    )

    events = []
    t = 0.0
    for _ in range(75):
        events.extend(gate.push_audio(_frame16(), _frame24(42), t))
        t += 0.032

    ended = [e for e in events if isinstance(e, SpeechEnded)]
    started = [e for e in events if isinstance(e, SpeechStarted)]
    audio = [e for e in events if isinstance(e, SpeechAudio)]
    assert len(ended) == 1
    assert ended[0].forced_split is True
    # Rolled directly into a second SpeechStarted while still speaking.
    assert len(started) == 2
    assert gate.is_speaking
    assert len(audio) > 0
