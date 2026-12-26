"""Tests for direct/simultaneous/realtime ASR payloads, fansub prompt, noise filter, and cancellation."""

import asyncio
import base64
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

from kumosub.config import AppConfig
from kumosub.engines.direct_realtime_translator import (
    DirectRealtimeTranslator,
    build_direct_session_update,
    build_direct_ws_url,
)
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
    is_stage_direction_or_noise,
)


def test_stage_direction_and_noise_filter():
    assert is_stage_direction_or_noise("") is True
    assert is_stage_direction_or_noise("...") is True
    assert is_stage_direction_or_noise("[音乐]") is True
    assert is_stage_direction_or_noise("（笑）") is True
    assert is_stage_direction_or_noise("(BGM)") is True
    assert is_stage_direction_or_noise("【音乐】") is True
    assert is_stage_direction_or_noise("♪♫") is True
    assert is_stage_direction_or_noise("别闹了") is False
    assert is_stage_direction_or_noise("你没事吧？") is False


def test_direct_ws_url_and_session_update_schema():
    assert (
        build_direct_ws_url("https://api.openai.com/v1", "gpt-realtime-2.1-mini")
        == "wss://api.openai.com/v1/realtime?model=gpt-realtime-2.1-mini"
    )
    assert (
        build_direct_ws_url("https://proxy.example.com/v1/", "gpt-realtime-2.1")
        == "wss://proxy.example.com/v1/realtime?model=gpt-realtime-2.1"
    )

    cfg = AppConfig(
        direct_model="gpt-realtime-2.1-mini",
        source_language="ja",
        target_language="简体中文",
        drama_context="剧名：重启人生",
        noise_reduction=True,
    )
    payload = build_direct_session_update(cfg)
    assert payload["type"] == "session.update"
    sess = payload["session"]
    assert sess["type"] == "realtime"
    assert sess["output_modalities"] == ["text"]
    assert sess["reasoning"] == {"effort": "minimal"}
    assert sess["truncation"]["type"] == "retention_ratio"
    assert sess["truncation"]["retention_ratio"] == 0.6
    assert "算了，也没辙" in sess["instructions"]
    assert "不会吧，怎么可能" in sess["instructions"]
    assert "绝对禁止回答" in sess["instructions"]
    assert "重启人生" in sess["instructions"]

    inp = sess["audio"]["input"]
    assert inp["transcription"] == {
        "model": "gpt-realtime-whisper",
        "delay": "minimal",
        "language": "ja",
    }
    assert inp["turn_detection"]["type"] == "server_vad"
    assert inp["turn_detection"]["create_response"] is True
    assert inp["turn_detection"]["interrupt_response"] is False
    assert inp["noise_reduction"] == {"type": "far_field", "strength": 0.6}


async def test_direct_translator_zero_backlog_and_event_mapping():
    sent_payloads: list[dict] = []
    events_log: list[tuple[str, str, str]] = []

    class FakeWS:
        async def send(self, data: str) -> None:
            sent_payloads.append(json.loads(data))

    async def on_src_d(iid: str, txt: str):
        events_log.append(("src_d", iid, txt))

    async def on_src_c(iid: str, txt: str):
        events_log.append(("src_c", iid, txt))

    async def on_tr_d(iid: str, txt: str):
        events_log.append(("tr_d", iid, txt))

    async def on_tr_c(iid: str, txt: str):
        events_log.append(("tr_c", iid, txt))

    client = DirectRealtimeTranslator(
        AppConfig(api_key="sk-test"),
        on_source_delta=on_src_d,
        on_source_completed=on_src_c,
        on_translation_delta=on_tr_d,
        on_translation_done=on_tr_c,
        on_status=lambda s: None,
        on_error=lambda e: None,
    )
    client._running = True
    client._ws = FakeWS()

    # Before session.updated -> audio MUST be dropped (ZERO connect backlog).
    await client.append_audio(b"\x01" * 4000, flush=True)
    assert sent_payloads == []

    # Simulate session.updated -> clears pending buffer and opens gate.
    await client._handle_event({"type": "session.updated"})
    assert client.is_connected

    # Now 40ms audio sends immediately.
    await client.append_audio(b"\x02" * 1920)
    assert len(sent_payloads) == 1
    assert sent_payloads[0]["type"] == "input_audio_buffer.append"

    # committed -> response.created -> output_text.delta / done binds to exact item_id.
    await client._handle_event({"type": "input_audio_buffer.committed", "item_id": "u_01"})
    await client._handle_event({"type": "response.created", "response": {"id": "r_01"}})
    await client._handle_event(
        {"type": "conversation.item.input_audio_transcription.delta", "item_id": "u_01", "delta": "まさか"}
    )
    await client._handle_event(
        {"type": "response.output_text.delta", "response_id": "r_01", "delta": "不会吧"}
    )
    await client._handle_event(
        {"type": "response.output_text.done", "response_id": "r_01", "text": "不会吧，怎么可能"}
    )
    assert events_log == [
        ("src_d", "u_01", "まさか"),
        ("tr_d", "u_01", "不会吧"),
        ("tr_c", "u_01", "不会吧，怎么可能"),
    ]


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

    cfg = AppConfig(
        asr_model_realtime="gpt-live-transcribe",
        source_language="ja",
        drama_context="剧名：半泽直树\n角色：半泽直树、大和田晓",
        noise_reduction=True,
    )
    payload = build_session_update_payload(cfg)
    inp = payload["session"]["audio"]["input"]
    assert inp["format"] == {"type": "audio/pcm", "rate": 24000}
    assert inp["turn_detection"] is None
    assert inp["noise_reduction"] == {"type": "far_field", "strength": 0.6}
    tr = inp["transcription"]
    assert tr["model"] == "gpt-live-transcribe"
    assert tr["languages"] == ["ja"]
    assert "language" not in tr
    assert "大和田晓" in tr["keywords"]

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


def test_simultaneous_ws_url_language_map():
    assert (
        build_translation_ws_url("https://api.openai.com/v1")
        == "wss://api.openai.com/v1/realtime/translations?model=gpt-realtime-translate"
    )
    assert map_output_language("简体中文") == "zh"
    assert map_output_language("繁体中文") == "zh"
    assert map_output_language("zh-CN") == "zh"

    cfg = AppConfig(target_language="简体中文", noise_reduction=True)
    upd = build_translation_session_update(cfg)
    assert upd["session"]["audio"]["output"] == {"language": "zh"}
    assert upd["session"]["audio"]["input"]["transcription"] == {"model": "gpt-realtime-whisper"}


async def test_simultaneous_translator_zero_backlog_and_exact_padding():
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

    # Disconnected -> MUST drop audio (ZERO connect backlog).
    await client.append_audio(b"\x09" * TRANSLATION_FRAME_BYTES)
    assert sent_payloads == []

    # Connected -> exact 200ms framing + exact silence deficit padding.
    client._connected_event.set()
    await client.append_audio(b"\x01" * 5000)
    assert sent_payloads == []

    await client.append_silence_if_idle()
    assert len(sent_payloads) == 1
    assert sent_payloads[0]["type"] == "session.input_audio_buffer.append"
    decoded = base64.b64decode(sent_payloads[0]["audio"])
    assert len(decoded) == TRANSLATION_FRAME_BYTES
    assert decoded[:5000] == b"\x01" * 5000
    assert decoded[5000:] == b"\x00" * (TRANSLATION_FRAME_BYTES - 5000)
    assert len(client._pending_audio) == 0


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
    assert "严禁硬翻译和翻译腔" in msgs[0]["content"]
    assert "算了，也没辙" in msgs[0]["content"]
    assert "半泽直树" in msgs[0]["content"]
    assert "台詞2" not in msgs[1]["content"]
    assert "台詞3 → 台词3" in msgs[1]["content"]
    assert "台詞12 → 台词12" in msgs[1]["content"]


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
