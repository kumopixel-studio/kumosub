"""OpenAI GA Realtime API live transcription client (`gpt-live-transcribe`)."""

from __future__ import annotations

import asyncio
import base64
import json
import logging
from collections.abc import Awaitable, Callable
from urllib.parse import urlparse, urlunparse

import websockets
from websockets.exceptions import ConnectionClosed

from kumosub.config import AppConfig

logger = logging.getLogger(__name__)

# 24kHz mono PCM16 = 48,000 bytes/sec => 100 ms = 4,800 bytes.
MIN_COMMIT_BYTES = 4800
APPEND_BATCH_BYTES = 4800  # ~100ms chunks keep latency crisp and overhead low.

DeltaCallback = Callable[[str, str], Awaitable[None]]
CompletedCallback = Callable[[str, str], Awaitable[None]]
StatusCallback = Callable[[str], None]
ErrorCallback = Callable[[str], None]


def build_realtime_ws_url(base_url: str) -> str:
    """Convert HTTP(S) OpenAI base_url into GA Realtime transcription WSS URL."""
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
    return urlunparse((scheme, parsed.netloc, path, "", "intent=transcription", ""))


def build_session_update_payload(config: AppConfig) -> dict:
    """Build GA Realtime transcription `session.update` payload.

    CRITICAL: For `gpt-live-transcribe`, `turn_detection` must be `None` (JSON null),
    and the legacy `OpenAI-Beta: realtime=v1` header must NOT be sent.
    """
    transcription: dict[str, str] = {
        "model": config.asr_model_realtime.strip() or "gpt-live-transcribe",
    }
    lang = config.source_language.strip()
    if lang and lang.lower() != "auto":
        transcription["language"] = lang

    prompt_parts: list[str] = []
    if config.drama_context.strip():
        prompt_parts.append(config.drama_context.strip())
    if prompt_parts:
        transcription["prompt"] = "\n".join(prompt_parts)

    return {
        "type": "session.update",
        "session": {
            "type": "transcription",
            "audio": {
                "input": {
                    "format": {
                        "type": "audio/pcm",
                        "rate": 24000,
                    },
                    "transcription": transcription,
                    "turn_detection": None,
                }
            },
        },
    }


class RealtimeTranscriber:
    """Manages a persistent OpenAI Realtime transcription WebSocket session."""

    def __init__(
        self,
        config: AppConfig,
        *,
        on_delta: DeltaCallback,
        on_completed: CompletedCallback,
        on_status: StatusCallback,
        on_error: ErrorCallback,
    ) -> None:
        self._config = config
        self._on_delta = on_delta
        self._on_completed = on_completed
        self._on_status = on_status
        self._on_error = on_error

        self._ws: websockets.ClientConnection | None = None
        self._send_lock = asyncio.Lock()
        self._running = False
        self._connected_event = asyncio.Event()
        self._runner_task: asyncio.Task[None] | None = None
        self._pending_audio = bytearray()
        self._appended_since_commit = 0

    @property
    def is_connected(self) -> bool:
        return self._connected_event.is_set() and self._ws is not None

    async def start(self) -> None:
        if self._running:
            return
        self._running = True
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
        self._appended_since_commit = 0

    async def append_audio(self, pcm24k: bytes, *, flush: bool = False) -> None:
        """Buffer and stream 24kHz mono PCM16 bytes via `input_audio_buffer.append`."""
        if not self._running or not pcm24k:
            return
        self._pending_audio.extend(pcm24k)
        if not flush and len(self._pending_audio) < APPEND_BATCH_BYTES:
            return
        await self._flush_pending_audio()

    async def commit_turn(self) -> bool:
        """Flush buffered audio and send `input_audio_buffer.commit` if >= 100ms."""
        if not self._running:
            return False
        await self._flush_pending_audio()
        if self._appended_since_commit < MIN_COMMIT_BYTES:
            return False
        sent = await self._send_json({"type": "input_audio_buffer.commit"})
        if sent:
            self._appended_since_commit = 0
        return sent

    async def _flush_pending_audio(self) -> None:
        if not self._pending_audio:
            return
        if not self.is_connected:
            # Cap offline buffer to 2 seconds to avoid stale bursts on reconnect.
            max_offline = 24000 * 2 * 2
            if len(self._pending_audio) > max_offline:
                del self._pending_audio[:-max_offline]
            return

        chunk = bytes(self._pending_audio)
        self._pending_audio.clear()
        b64 = base64.b64encode(chunk).decode("ascii")
        sent = await self._send_json(
            {
                "type": "input_audio_buffer.append",
                "audio": b64,
            }
        )
        if sent:
            self._appended_since_commit += len(chunk)

    async def _send_json(self, payload: dict) -> bool:
        async with self._send_lock:
            ws = self._ws
            if ws is None:
                return False
            try:
                await ws.send(json.dumps(payload, ensure_ascii=False))
                return True
            except Exception as exc:
                logger.warning("Realtime WS send failed: %s", exc)
                return False

    async def _connection_loop(self) -> None:
        backoff = 1.0
        ws_url = build_realtime_ws_url(self._config.normalized_base_url())
        api_key = self._config.effective_api_key()
        proxy_arg: str | bool = self._config.normalized_proxy() or True

        # GA Realtime API: NEVER send OpenAI-Beta: realtime=v1 header!
        headers = {
            "Authorization": f"Bearer {api_key}",
        }

        while self._running:
            try:
                self._on_status("正在连接 OpenAI 实时流...")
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
                    self._appended_since_commit = 0
                    session_configured = False
                    backoff = 1.0

                    # Some servers emit session.created immediately; listen & configure.
                    async for raw in ws:
                        if not self._running:
                            break
                        try:
                            event = json.loads(raw)
                        except json.JSONDecodeError:
                            continue
                        etype = event.get("type", "")

                        if etype == "session.created" and not session_configured:
                            session_configured = True
                            payload = build_session_update_payload(self._config)
                            await self._send_json(payload)
                        elif etype == "session.updated":
                            self._connected_event.set()
                            self._on_status("已连接 · 极速流式监听中")
                            logger.info("Realtime transcription session ready.")
                        elif etype == "conversation.item.input_audio_transcription.delta":
                            item_id = str(event.get("item_id", ""))
                            delta = str(event.get("delta", ""))
                            if item_id and delta:
                                await self._on_delta(item_id, delta)
                        elif etype == "conversation.item.input_audio_transcription.completed":
                            item_id = str(event.get("item_id", ""))
                            transcript = str(event.get("transcript", ""))
                            if item_id:
                                await self._on_completed(item_id, transcript)
                        elif etype == "conversation.item.input_audio_transcription.failed":
                            err = event.get("error") or {}
                            msg = err.get("message") or str(event)
                            logger.warning("Transcription item failed: %s", msg)
                            self._on_error(f"转写失败：{msg}")
                        elif etype == "error":
                            err = event.get("error") or {}
                            code = str(err.get("code", ""))
                            msg = str(err.get("message") or err)
                            if code == "input_audio_buffer_commit_empty":
                                logger.debug("Ignored empty commit notice.")
                                continue
                            logger.error("Realtime API error (%s): %s", code, msg)
                            self._on_error(f"Realtime 错误：{msg}")

            except asyncio.CancelledError:
                break
            except ConnectionClosed as exc:
                logger.warning("Realtime WS closed: %s", exc)
                if self._running:
                    self._on_status(f"连接断开，{backoff:.0f}s 后重连...")
            except Exception as exc:
                logger.warning("Realtime WS error: %s", exc)
                if self._running:
                    self._on_error(f"实时连接异常：{exc}")
                    self._on_status(f"重连中（{backoff:.0f}s）...")
            finally:
                self._connected_event.clear()
                self._ws = None
                self._appended_since_commit = 0

            if self._running:
                await asyncio.sleep(backoff)
                backoff = min(15.0, backoff * 2.0)
