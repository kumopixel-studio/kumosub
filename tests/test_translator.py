"""Tests for translator prompt building, latency params, cancellation, and GA WS payload."""

import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock

from kumosub.config import AppConfig
from kumosub.engines.realtime_asr import (
    build_realtime_ws_url,
    build_session_update_payload,
)
from kumosub.engines.translator import (
    ContextTranslator,
    build_translation_messages,
    build_translation_params,
)


def test_realtime_ws_url_and_ga_payload():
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

    cfg = AppConfig(source_language="ja", drama_context="半泽直树")
    payload = build_session_update_payload(cfg)
    assert payload["type"] == "session.update"
    assert payload["session"]["type"] == "transcription"
    inp = payload["session"]["audio"]["input"]
    assert inp["format"] == {"type": "audio/pcm", "rate": 24000}
    assert inp["turn_detection"] is None
    assert inp["transcription"]["model"] == "gpt-live-transcribe"
    assert inp["transcription"]["language"] == "ja"
    assert inp["transcription"]["prompt"] == "半泽直树"

    cfg_auto = AppConfig(source_language="auto", drama_context="")
    payload_auto = build_session_update_payload(cfg_auto)
    tr_auto = payload_auto["session"]["audio"]["input"]["transcription"]
    assert "language" not in tr_auto
    assert "prompt" not in tr_auto


def test_reasoning_params_for_gpt5_vs_legacy():
    msgs = [{"role": "user", "content": "hi"}]
    for model in ("gpt-5.4-mini", "gpt-5.4-nano", "gpt-5-mini", "o3-mini"):
        params = build_translation_params(model, msgs)
        assert params["reasoning_effort"] == "none"
        assert params["max_completion_tokens"] == 256
        assert "temperature" not in params

    legacy = build_translation_params("gpt-4.1-mini", msgs)
    assert "reasoning_effort" not in legacy
    assert legacy["max_completion_tokens"] == 256
    assert legacy["temperature"] == 0.2


def test_build_translation_messages_includes_context_and_drama():
    msgs = build_translation_messages(
        "それは本当ですか？",
        [("昨日、部長に会ったんだ。", "昨天我见了部长。")],
        target_language="简体中文",
        source_language="ja",
        drama_context="剧名：半泽直树",
        is_draft=False,
    )
    assert len(msgs) == 2
    assert "半泽直树" in msgs[0]["content"]
    assert "昨日、部長に会ったんだ。" in msgs[1]["content"]
    assert "昨天我见了部长。" in msgs[1]["content"]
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

    partials: list[tuple[str, bool]] = []
    finals: list[str] = []

    async def on_draft_p(iid: str, txt: str):
        partials.append((txt, False))

    async def on_draft_d(iid: str, txt: str):
        partials.append((txt, False))

    async def on_final_p(iid: str, txt: str):
        partials.append((txt, True))

    async def on_final_d(iid: str, txt: str):
        finals.append(txt)

    draft_task = translator.schedule_translation(
        "item_1", "テスト", [], is_draft=True, on_partial=on_draft_p, on_done=on_draft_d
    )
    await asyncio.wait_for(started_draft.wait(), timeout=1.0)
    await asyncio.sleep(0.01)

    final_task = translator.schedule_translation(
        "item_1", "テストです", [], is_draft=False, on_partial=on_final_p, on_done=on_final_d
    )
    await final_task
    await asyncio.sleep(0.01)

    assert draft_task.cancelled() or cancelled_draft.is_set()
    assert finals == ["最终译文"]
    await translator.close()
