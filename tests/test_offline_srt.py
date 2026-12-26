"""Unit tests for multi-provider presets, cost estimation, and offline video -> SRT."""

from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace

import pytest

from kumosub.config import AppConfig
from kumosub.offline_srt import (
    TimedSegment,
    export_segments_to_srt,
    normalize_segments,
    transcribe_audio_chunks,
    translate_segments_batch,
)
from kumosub.providers import (
    PROVIDER_PRESETS,
    estimate_audio_cost_usd,
    estimate_text_cost_usd,
)


def test_provider_presets_and_ollama_zero_key(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    assert list(PROVIDER_PRESETS.keys()) == [
        "openai",
        "deepseek",
        "bailian",
        "gemini",
        "ollama",
        "custom",
    ]
    assert AppConfig(provider="ollama", api_key="").effective_api_key() == "ollama"
    assert AppConfig(provider="openai", api_key="").effective_api_key() == ""


def test_cost_estimators() -> None:
    assert estimate_text_cost_usd("qwen2.5:14b", 10_000, 2_000) == 0.0
    assert estimate_text_cost_usd("unknown-model", 10_000, 2_000) == 0.0
    assert abs(estimate_text_cost_usd("gpt-5.4-mini", 1_000_000, 1_000_000) - 5.25) < 1e-6
    assert abs(estimate_text_cost_usd("gpt-5.4-mini-2026-01-01", 1_000_000, 0) - 0.75) < 1e-6
    assert abs(estimate_audio_cost_usd("gpt-4o-transcribe-diarize", 600.0) - 0.06) < 1e-6
    assert estimate_audio_cost_usd("unknown-asr", 600.0) == 0.0


def test_normalize_segments_filters_noise_clamps_duration_and_marks_speakers() -> None:
    raw = [
        TimedSegment(start=1.0, end=1.2, text="（笑）", speaker="A"),
        TimedSegment(start=2.0, end=2.3, text="大丈夫？", speaker="A"),
        TimedSegment(start=2.8, end=3.1, text="うん、平気", speaker="B"),
        TimedSegment(start=4.5, end=4.8, text="よかった", speaker="B"),
        TimedSegment(start=5.5, end=6.0, text="♪", speaker="A"),
    ]
    out = normalize_segments(raw, min_duration=1.1, include_speaker=True)
    assert len(out) == 3
    assert out[0].text == "大丈夫？"
    # Clamped before next segment's start (2.8 - 0.02 = 2.78)
    assert out[0].end == pytest.approx(2.78, abs=1e-3)
    # Speaker changed A -> B -> prefix "- "
    assert out[1].text == "- うん、平気"
    # Speaker stayed B -> no dash
    assert out[2].text == "よかった"
    # Last cue stretched to >= 1.1s
    assert out[2].end == pytest.approx(5.6, abs=1e-3)

    single = normalize_segments(
        [
            TimedSegment(start=0.0, end=0.5, text="こんにちは", speaker="A"),
            TimedSegment(start=2.0, end=2.5, text="元気です", speaker="A"),
        ],
        include_speaker=True,
    )
    assert all(not s.text.startswith("- ") for s in single)


def test_export_segments_to_srt_bilingual_and_zh_only() -> None:
    segs = [
        TimedSegment(start=1.0, end=3.25, text="しょうがないなあ", translated="算了，也没辙"),
        TimedSegment(start=4.0, end=6.5, text="- 大丈夫？", translated="- 没事吧？"),
    ]
    bi = export_segments_to_srt(segs, bilingual=True)
    assert "00:00:01,000 --> 00:00:03,250\nしょうがないなあ\n算了，也没辙" in bi
    assert "00:00:04,000 --> 00:00:06,500\n- 大丈夫？\n- 没事吧？" in bi

    zh = export_segments_to_srt(segs, bilingual=False)
    assert "しょうがないなあ" not in zh
    assert "算了，也没辙" in zh
    assert "- 没事吧？" in zh


async def test_transcribe_audio_chunks_falls_back_from_diarize_to_whisper(tmp_path: Path) -> None:
    chunk = tmp_path / "chunk_0000.mp3"
    chunk.write_bytes(b"fake-mp3")

    calls: list[dict] = []

    class FakeTranscriptions:
        async def create(self, **kwargs):
            calls.append(kwargs)
            if kwargs["model"] == "gpt-4o-transcribe-diarize":
                err = RuntimeError("Model gpt-4o-transcribe-diarize not found")
                err.status_code = 404  # type: ignore[attr-defined]
                raise err
            return SimpleNamespace(
                duration=12.5,
                segments=[{"start": 0.5, "end": 2.5, "text": "待ってよ"}],
            )

    client = SimpleNamespace(audio=SimpleNamespace(transcriptions=FakeTranscriptions()))
    segs, dur, used_model, fallback_used = await transcribe_audio_chunks(
        [(chunk, 60.0)],
        client,
        model="gpt-4o-transcribe-diarize",
        source_language="ja",
        drama_context="角色：半泽直树、大和田晓",
    )
    assert used_model == "whisper-1"
    assert fallback_used is True
    assert dur == pytest.approx(72.5)
    assert len(segs) == 1
    assert segs[0].start == pytest.approx(60.5)
    assert segs[0].end == pytest.approx(62.5)
    assert calls[0]["response_format"] == "diarized_json"
    assert "prompt" not in calls[0]
    assert calls[1]["response_format"] == "verbose_json"
    assert "半泽直树" in calls[1]["prompt"]


async def test_translate_segments_batch_mock_and_response_format_retry() -> None:
    captured_params: list[dict] = []

    class FakeCompletions:
        async def create(self, **kwargs):
            captured_params.append(dict(kwargs))
            if len(captured_params) == 1:
                err = RuntimeError("Unsupported response_format json_object")
                err.status_code = 400  # type: ignore[attr-defined]
                raise err
            return SimpleNamespace(
                usage=SimpleNamespace(prompt_tokens=320, completion_tokens=64),
                choices=[
                    SimpleNamespace(
                        message=SimpleNamespace(
                            content='{"translations":[{"i":0,"t":"算了，也没辙"},{"i":1,"t":"没事吧？"}]}'
                        )
                    )
                ],
            )

    client = SimpleNamespace(chat=SimpleNamespace(completions=FakeCompletions()))
    segs = [
        TimedSegment(start=0.0, end=2.0, text="しょうがないなあ", speaker="A"),
        TimedSegment(start=2.1, end=4.0, text="- 大丈夫？", speaker="B"),
    ]
    out, pt, ct = await translate_segments_batch(
        segs,
        client,
        model="gpt-5.4-mini",
        source_language="ja",
        target_language="简体中文",
        drama_context="剧名：重启人生",
        batch_size=25,
    )
    assert len(captured_params) == 2
    assert captured_params[0]["response_format"] == {"type": "json_object"}
    assert "response_format" not in captured_params[1]
    assert captured_params[1]["reasoning_effort"] == "none"
    assert pt == 320
    assert ct == 64
    assert out[0].translated == "算了，也没辙"
    # Leading "- " speaker dash restored deterministically even if model omitted it.
    assert out[1].translated == "- 没事吧？"
