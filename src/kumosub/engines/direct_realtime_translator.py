"""Audio-native single-hop Realtime Chinese fansub translator (`gpt-realtime-2.1`)."""

from __future__ import annotations

import asyncio
import base64
import json
import logging
from collections import deque
from collections.abc import Awaitable, Callable
from urllib.parse import urlencode, urlparse, urlunparse

import websockets
from websockets.exceptions import ConnectionClosed, InvalidStatus

from kumosub.config import AppConfig
from kumosub.engines.translator import build_fansub_system_prompt

logger = logging.getLogger(__name__)

# 24kHz mono PCM16 = 48,000 bytes/sec => 40 ms = 1,920 bytes.
DIRECT_BATCH_BYTES = 1920

ItemDeltaCallback = Callable[[str, str], Awaitable[None]]
ItemDoneCallback = Callable[[str, str], Awaitable[None]]
StatusCallback = Callable[[str], None]
ErrorCallback = Callable[[str], None]
UnsupportedCallback = Callable[[str], Awaitable[None]]

_UNSUPPORTED_MARKERS = (
    "model_not_found",
    "does not exist",
    "not supported",
    "invalid_model",
    "unknown model",
    "access",
    "permission",
    "404",
    "403",
)


def build_direct_ws_url(
    base_url: str, model: str = "gpt-realtime-2.1-mini"
) -> str:
    """Build GA Realtime WebSocket URL for audio-native text-only translation."""
    raw = (base_url or "https://api.openai.com/v1").strip().rstrip("/")
    parsed = urlparse(raw)
    if parsed.scheme in ("https", "wss"):
        scheme = "wss"
    elif parsed.scheme in ("http", "ws"):
        scheme = "ws"
    else:
        scheme = "wss"
    path = parsed.path.rstrip("/")
    if not path:
        path = "/v1"
    if not path.endswith("/realtime"):
        path = f"{path}/realtime"
    query = urlencode({"model": (model or "gpt-realtime-2.1-mini").strip()})
    return urlunparse((scheme, parsed.netloc, path, "", query, ""))


def build_direct_session_update(config: AppConfig) -> dict:
    """Build GA `session.update` payload for audio-native Chinese fansub subtitles."""
    model = (config.direct_model or "gpt-realtime-2.1-mini").strip()
    transcription: dict = {
        "model": "gpt-realtime-whisper",
        "delay": "minimal",
    }
    lang = config.source_language.strip()
    if lang and lang.lower() != "auto":
        transcription["language"] = lang

    audio_input: dict = {
        "format": {"type": "audio/pcm", "rate": 24000},
        "transcription": transcription,
        "turn_detection": {
            "type": "server_vad",
            "threshold": round(max(0.25, min(0.85, float(config.vad_threshold) + 0.15)), 2),
            "prefix_padding_ms": 200,
            "silence_duration_ms": max(180, min(400, int(config.silence_duration_ms) - 80)),
            "create_response": True,
            "interrupt_response": False,
        },
    }
    if config.noise_reduction:
        audio_input["noise_reduction"] = {"type": "far_field", "strength": 0.6}

    session: dict = {
        "type": "realtime",
        "output_modalities": ["text"],
        "max_output_tokens": 120,
        "instructions": build_fansub_system_prompt(
            source_language=config.source_language,
            target_language=config.target_language,
            drama_context=config.drama_context,
            audio_native=True,
        ),
        "truncation": {
            "type": "retention_ratio",
            "retention_ratio": 0.6,
            "token_limits": {"post_instructions": 4000},
        },
        "audio": {"input": audio_input},
    }
    if "2.1" in model:
        session["reasoning"] = {"effort": "minimal"}

    return {
        "type": "session.update",
        "session": session,
    }


def _looks_unsupported(status_or_msg: str) -> bool:
    text = (status_or_msg or "").lower()
    return any(marker in text for marker in _UNSUPPORTED_MARKERS)


class DirectRealtimeTranslator:
    """Single-hop audio-native Realtime translator outputting idiomatic Chinese text.

    Drops audio before `session.updated` to guarantee ZERO connect backlog lag.
    """

    def __init__(
        self,
        config: AppConfig,
        *,
        on_source_delta: ItemDeltaCallback,
        on_source_completed: ItemDoneCallback,
        on_translation_delta: ItemDeltaCallback,
        on_translation_done: ItemDoneCallback,
        on_status: StatusCallback,
        on_error: ErrorCallback,
        on_unsupported: UnsupportedCallback | None = None,
    ) -> None:
        self._config = config
        self._on_source_delta = on_source_delta
        self._on_source_completed = on_source_completed
        self._on_translation_delta = on_translation_delta
        self._on_translation_done = on_translation_done
        self._on_status = on_status
        self._on_error = on_error
        self._on_unsupported = on_unsupported

        self._ws: websockets.ClientConnection | None = None
        self._send_lock = asyncio.Lock()
        self._running = False
        self._connected_event = asyncio.Event()
        self._runner_task: asyncio.Task[None] | None = None
        self._pending_audio = bytearray()
        self._fallback_triggered = False

        self._committed_items: deque[str] = deque()
        self._response_to_item: dict[str, str] = {}
        self._synth_seq = 0

    @property
    def is_connected(self) -> bool:
        return self._connected_event.is_set() and self._ws is not None

    async def start(self) -> None:
        if self._running:
            return
        self._running = True
        self._fallback_triggered = False
        self._runner_task = asyncio.create_task(self._connection_loop())

    async def stop(self) -> None:
        self._running = False
        self._connected_event.clear()
        ws = self._ws
        self._ws = None
        if ws is not None:
            try:
                await ws.close()
            except Exception:
                pass
        if self._runner_task is not None:
            self._runner_task.cancel()
            try:
                await self._runner_task
            except asyncio.CancelledError:
                pass
            self._runner_task = None
        self._pending_audio.clear()
        self._committed_items.clear()
        self._response_to_item.clear()

    async def append_audio(self, pcm24k: bytes, *, flush: bool = False) -> None:
        """Stream 40ms 24kHz PCM16 chunks; drop immediately when disconnected."""
        if not self._running or not pcm24k or not self.is_connected:
            return
        self._pending_audio.extend(pcm24k)
        if not flush and len(self._pending_audio) < DIRECT_BATCH_BYTES:
            return
        chunk = bytes(self._pending_audio)
        self._pending_audio.clear()
        b64 = base64.b64encode(chunk).decode("ascii")
        await self._send_json({"type": "input_audio_buffer.append", "audio": b64})

    async def _send_json(self, payload: dict) -> bool:
        async with self._send_lock:
            ws = self._ws
            if ws is None:
                return False
            try:
                await ws.send(json.dumps(payload, ensure_ascii=False))
                return True
            except Exception as exc:
                logger.warning("Direct Realtime WS send failed: %s", exc)
                return False

    async def _trigger_unsupported(self, reason: str) -> None:
        if self._fallback_triggered or not self._running:
            return
        self._fallback_triggered = True
        self._running = False
        logger.warning("Direct Realtime translator unsupported: %s", reason)
        if self._on_unsupported is not None:
            await self._on_unsupported(reason)

    async def _handle_event(self, event: dict) -> bool:
        """Process a single GA Realtime server event. Returns False to abort loop."""
        etype = event.get("type", "")

        if etype == "session.created":
            await self._send_json(build_direct_session_update(self._config))
            return True

        if etype == "session.updated":
            # ZERO connect backlog: drop any pre-ready buffered bytes cleanly.
            self._pending_audio.clear()
            self._committed_items.clear()
            self._response_to_item.clear()
            self._connected_event.set()
            model_name = (self._config.direct_model or "gpt-realtime-2.1-mini").strip()
            self._on_status(f"已连接 · 听音精译 ({model_name})")
            logger.info("Direct Realtime session ready (%s).", model_name)
            return True

        if etype == "input_audio_buffer.committed":
            item_id = str(event.get("item_id", ""))
            if item_id:
                self._committed_items.append(item_id)
            return True

        if etype == "response.created":
            resp = event.get("response") or {}
            resp_id = str(resp.get("id", ""))
            if resp_id:
                if self._committed_items:
                    user_item_id = self._committed_items.popleft()
                else:
                    self._synth_seq += 1
                    user_item_id = f"direct_{self._synth_seq:06d}"
                self._response_to_item[resp_id] = user_item_id
            return True

        if etype == "conversation.item.input_audio_transcription.delta":
            item_id = str(event.get("item_id", ""))
            delta = str(event.get("delta", ""))
            if item_id and delta:
                await self._on_source_delta(item_id, delta)
            return True

        if etype == "conversation.item.input_audio_transcription.completed":
            item_id = str(event.get("item_id", ""))
            transcript = str(event.get("transcript", ""))
            if item_id:
                await self._on_source_completed(item_id, transcript)
            return True

        if etype in ("response.output_text.delta", "response.text.delta"):
            resp_id = str(event.get("response_id", ""))
            item_id = self._response_to_item.get(resp_id) or str(event.get("item_id", ""))
            delta = str(event.get("delta", ""))
            if item_id and delta:
                await self._on_translation_delta(item_id, delta)
            return True

        if etype in ("response.output_text.done", "response.text.done"):
            resp_id = str(event.get("response_id", ""))
            item_id = self._response_to_item.pop(resp_id, None) or str(
                event.get("item_id", "")
            )
            text = str(event.get("text", ""))
            if item_id:
                await self._on_translation_done(item_id, text)
            return True

        if etype == "error":
            err = event.get("error") or {}
            code = str(err.get("code", ""))
            msg = str(err.get("message") or err)
            logger.error("Direct Realtime API error (%s): %s", code, msg)
            if _looks_unsupported(f"{code} {msg}"):
                await self._trigger_unsupported(msg)
                return False
            self._on_error(f"听译错误：{msg}")
        return True

    async def _connection_loop(self) -> None:
        backoff = 1.0
        model = (self._config.direct_model or "gpt-realtime-2.1-mini").strip()
        ws_url = build_direct_ws_url(self._config.normalized_base_url(), model)
        api_key = self._config.effective_api_key()
        proxy_arg: str | bool = self._config.normalized_proxy() or True

        # GA Realtime API: NEVER send OpenAI-Beta header!
        headers = {"Authorization": f"Bearer {api_key}"}

        while self._running:
            try:
                self._on_status("正在连接 OpenAI 听音精译...")
                logger.info("Connecting to %s", ws_url)
                async with websockets.connect(
                    ws_url,
                    additional_headers=headers,
                    proxy=proxy_arg,
                    open_timeout=15,
                    ping_interval=20,
                    ping_timeout=20,
                    max_size=4 * 1024 * 1024,
                ) as ws:
                    self._ws = ws
                    backoff = 1.0
                    async for raw in ws:
                        if not self._running:
                            break
                        try:
                            event = json.loads(raw)
                        except json.JSONDecodeError:
                            continue
                        keep_going = await self._handle_event(event)
                        if not keep_going:
                            return
            except asyncio.CancelledError:
                break
            except InvalidStatus as exc:
                status_code = getattr(exc.response, "status_code", 0)
                body = ""
                try:
                    raw_body = getattr(exc.response, "body", b"") or b""
                    body = raw_body.decode("utf-8", errors="ignore")
                except Exception:
                    pass
                detail = f"HTTP {status_code}: {body or exc}"
                logger.warning("Direct Realtime handshake rejected: %s", detail)
                if status_code in (400, 403, 404) or _looks_unsupported(detail):
                    await self._trigger_unsupported(detail)
                    return
                if self._running:
                    self._on_error(f"听译连接异常：{detail}")
                    self._on_status(f"重连中（{backoff:.0f}s）...")
            except ConnectionClosed as exc:
                logger.warning("Direct Realtime WS closed: %s", exc)
                if self._running:
                    self._on_status(f"听译断开，{backoff:.0f}s 后重连...")
            except Exception as exc:
                logger.warning("Direct Realtime WS error: %s", exc)
                if self._running:
                    self._on_error(f"听译连接异常：{exc}")
                    self._on_status(f"重连中（{backoff:.0f}s）...")
            finally:
                self._connected_event.clear()
                self._ws = None
                self._pending_audio.clear()

            if self._running:
                await asyncio.sleep(backoff)
                backoff = min(15.0, backoff * 2.0)
