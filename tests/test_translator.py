"""Tests for simultaneous/realtime ASR payloads, fansub prompt, params, and cancellation."""

import asyncio
import base64
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

from kumosub.config import AppConfig
from kumosub.engines.realtime_asr import (
    build_realtime_ws_url,
    build_session_update_payload,
)
from kumosub.engines.simultaneous_asr import (
    TRANSLATION_FRAME_BYTES,
    SimultaneousTranslator,
    build_translation_session_update,
    build_translation_ws_url,
    map_output_language,
)
from kumosub.engines.translator import (
    ContextTranslator,
    build_translation_messages,
    build_translation_params,
)


def test_realtime_ws_url_and_languages_schema():
    assert (
        build_realtime_ws_url("https://api.openai.com/v1")
        == "wss://api.openai.com/v1/realtime?intent=transcription"
    )
    assert (
        build_realtime_ws_url("https://proxy.example.com/v1/")
        == "wss://proxy.example.com/v1/realtime?intent=transcription"
    )
    assert (
        build_realtime_ws_url("http://127.0.0.1:8000/v1")
        == "ws://127.0.0.1:8000/v1/realtime?intent=transcription"
    )

    # gpt-live-transcribe MUST send `languages` (NOT `language`), plus `keywords` and `prompt`.
    cfg = AppConfig(
        asr_model_realtime="gpt-live-transcribe",
        source_language="ja",
        drama_context="剧名：半泽直树\n角色：半泽直树、大和田晓",
        noise_reduction=True,
    )
    payload = build_session_update_payload(cfg)
    assert payload["type"] == "session.update"
    assert payload["session"]["type"] == "transcription"
    inp = payload["session"]["audio"]["input"]
    assert inp["format"] == {"type": "audio/pcm", "rate": 24000}
    assert inp["turn_detection"] is None
    assert inp["noise_reduction"] == {"type": "far_field", "strength": 0.6}
    tr = inp["transcription"]
    assert tr["model"] == "gpt-live-transcribe"
    assert tr["languages"] == ["ja"]
    assert "language" not in tr
    assert "半泽直树" in tr["prompt"]
    assert "大和田晓" in tr["keywords"]

    # gpt-realtime-whisper uses `language` + `delay: "minimal"` and NO `prompt`.
    cfg_whisper = AppConfig(
        asr_model_realtime="gpt-realtime-whisper",
        source_language="ja",
        drama_context="角色：半泽直树",
    )
    tr_w = build_session_update_payload(cfg_whisper)["session"]["audio"]["input"]["transcription"]
    assert tr_w["model"] == "gpt-realtime-whisper"
    assert tr_w["language"] == "ja"
    assert "languages" not in tr_w
    assert tr_w["delay"] == "minimal"
    assert "prompt" not in tr_w
    assert "keywords" not in tr_w

    cfg_auto = AppConfig(source_language="auto", drama_context="")
    tr_auto = build_session_update_payload(cfg_auto)["session"]["audio"]["input"]["transcription"]
    assert "language" not in tr_auto
    assert "languages" not in tr_auto
    assert "prompt" not in tr_auto


def test_simultaneous_ws_url_language_map_and_framing():
    assert (
        build_translation_ws_url("https://api.openai.com/v1")
        == "wss://api.openai.com/v1/realtime/translations?model=gpt-realtime-translate"
    )
    assert (
        build_translation_ws_url("https://api.openai.com/v1/realtime", "gpt-realtime-translate")
        == "wss://api.openai.com/v1/realtime/translations?model=gpt-realtime-translate"
    )
    assert map_output_language("简体中文") == "zh"
    assert map_output_language("繁体中文") == "zh"
    assert map_output_language("zh-CN") == "zh"
    assert map_output_language("en-US") == "en"

    cfg = AppConfig(target_language="简体中文", noise_reduction=True)
    upd = build_translation_session_update(cfg)
    assert upd["type"] == "session.update"
    assert upd["session"]["audio"]["output"] == {"language": "zh"}
    assert upd["session"]["audio"]["input"]["transcription"] == {"model": "gpt-realtime-whisper"}
    assert upd["session"]["audio"]["input"]["noise_reduction"] == {
        "type": "far_field",
        "strength": 0.6,
    }


async def test_simultaneous_translator_sends_200ms_frames():
    sent_payloads: list[dict] = []

    class FakeWS:
        async def send(self, data: str) -> None:
            sent_payloads.append(json.loads(data))

    async def noop(*args):
        return None

    client = SimultaneousTranslator(
        AppConfig(api_key="sk-test"),
        on_input_delta=noop,
        on_output_delta=noop,
        on_status=lambda s: None,
        on_error=lambda e: None,
    )
    client._running = True
    client._ws = FakeWS()
    client._connected_event.set()

    # Less than 200ms should buffer without sending yet.
    await client.append_audio(b"\x01" * 5000)
    assert sent_payloads == []

    # Crossing 9600 bytes sends exactly one 200ms frame via session.input_audio_buffer.append.
    await client.append_audio(b"\x02" * 5000)
    assert len(sent_payloads) == 1
    assert sent_payloads[0]["type"] == "session.input_audio_buffer.append"
    decoded = base64.b64decode(sent_payloads[0]["audio"])
    assert len(decoded) == TRANSLATION_FRAME_BYTES


def test_reasoning_params_for_gpt5_vs_legacy():
    msgs = [{"role": "user", "content": "hi"}]
    for model in ("gpt-5.4", "gpt-5.4-mini", "gpt-5.4-nano", "gpt-5-mini", "o3-mini"):
        params = build_translation_params(model, msgs)
        assert params["reasoning_effort"] == "none"
        assert params["max_completion_tokens"] == 256
        assert "temperature" not in params

    legacy = build_translation_params("gpt-4.1-mini", msgs)
    assert "reasoning_effort" not in legacy
    assert legacy["max_completion_tokens"] == 256
    assert legacy["temperature"] == 0.2


def test_build_translation_messages_fansub_rules_and_10_turns():
    history = [(f"台詞{i}", f"台词{i}") for i in range(1, 13)]
    msgs = build_translation_messages(
        "それは本当ですか？",
        history,
        target_language="简体中文",
        source_language="ja",
        drama_context="剧名：半泽直树",
        is_draft=False,
    )
    assert len(msgs) == 2
    assert "自动纠错" in msgs[0]["content"]
    assert "字幕组口语感" in msgs[0]["content"]
    assert "半泽直树" in msgs[0]["content"]
    # Keeps only last 10 turns (3..12).
    assert "台詞2" not in msgs[1]["content"]
    assert "台詞3 → 台词3" in msgs[1]["content"]
    assert "台詞12 → 台词12" in msgs[1]["content"]
    assert "それは本当ですか？" in msgs[1]["content"]


async def test_stale_draft_cancelled_by_final_translation():
    cfg = AppConfig(api_key="sk-test")
    translator = ContextTranslator(cfg)

    started_draft = asyncio.Event()
    cancelled_draft = asyncio.Event()

    async def slow_stream():
        started_draft.set()
        try:
            yield SimpleNamespace(
                choices=[SimpleNamespace(delta=SimpleNamespace(content="草稿"))]
            )
            await asyncio.sleep(5.0)
        except asyncio.CancelledError:
            cancelled_draft.set()
            raise

    async def fast_final_stream():
        yield SimpleNamespace(
            choices=[SimpleNamespace(delta=SimpleNamespace(content="最终"))]
        )
        yield SimpleNamespace(
            choices=[SimpleNamespace(delta=SimpleNamespace(content="译文"))]
        )

    call_count = 0

    async def fake_create(**kwargs):
        nonlocal call_count
        call_count += 1
        return slow_stream() if call_count == 1 else fast_final_stream()

    translator._client.chat.completions.create = AsyncMock(side_effect=fake_create)

    finals: list[str] = []

    async def noop(iid: str, txt: str):
        return None

    async def on_final_d(iid: str, txt: str):
        finals.append(txt)

    draft_task = translator.schedule_translation(
        "item_1", "テスト", [], is_draft=True, on_partial=noop, on_done=noop
    )
    await asyncio.wait_for(started_draft.wait(), timeout=1.0)
    await asyncio.sleep(0.01)

    final_task = translator.schedule_translation(
        "item_1", "テストです", [], is_draft=False, on_partial=noop, on_done=on_final_d
    )
    await final_task
    await asyncio.sleep(0.01)

    assert draft_task.cancelled() or cancelled_draft.is_set()
    assert finals == ["最终译文"]
    await translator.close()
