"""OpenAI native simultaneous speech translation client (`gpt-realtime-translate`)."""

from __future__ import annotations

import asyncio
import base64
import json
import logging
from collections.abc import Awaitable, Callable
from urllib.parse import urlencode, urlparse, urlunparse

import websockets
from websockets.exceptions import ConnectionClosed, InvalidStatus

from kumosub.config import AppConfig

logger = logging.getLogger(__name__)

# 24kHz mono PCM16 = 48,000 bytes/sec => 200 ms engine frame = 9,600 bytes.
TRANSLATION_FRAME_BYTES = 9600
_SILENCE_FRAME_200MS = b"\x00" * TRANSLATION_FRAME_BYTES

DeltaCallback = Callable[[str], Awaitable[None]]
StatusCallback = Callable[[str], None]
ErrorCallback = Callable[[str], None]
UnsupportedCallback = Callable[[str], Awaitable[None]]

_TARGET_LANGUAGE_MAP = {
    "简体中文": "zh",
    "繁体中文": "zh",
    "中文": "zh",
    "zh-cn": "zh",
    "zh-tw": "zh",
    "zh-hk": "zh",
    "zh-hans": "zh",
    "zh-hant": "zh",
    "japanese": "ja",
    "english": "en",
    "korean": "ko",
}

_UNSUPPORTED_MARKERS = (
    "model_not_found",
    "does not exist",
    "not supported",
    "invalid_model",
    "unknown model",
    "access",
    "permission",
    "translations",
    "404",
    "403",
)


def map_output_language(target_language: str) -> str:
    """Map display language labels to coarse ISO-639-1 codes expected by API."""
    raw = (target_language or "zh").strip()
    lowered = raw.lower()
    if lowered in _TARGET_LANGUAGE_MAP:
        return _TARGET_LANGUAGE_MAP[lowered]
    if "-" in lowered:
        return lowered.split("-", 1)[0]
    if "_" in lowered:
        return lowered.split("_", 1)[0]
    return lowered or "zh"


def build_translation_ws_url(
    base_url: str, model: str = "gpt-realtime-translate"
) -> str:
    """Build GA Realtime translations WebSocket URL from HTTP(S) base_url."""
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
    if not path.endswith("/realtime/translations"):
        if path.endswith("/realtime"):
            path = f"{path}/translations"
        else:
            path = f"{path}/realtime/translations"
    query = urlencode({"model": (model or "gpt-realtime-translate").strip()})
    return urlunparse((scheme, parsed.netloc, path, "", query, ""))


def build_translation_session_update(config: AppConfig) -> dict:
    """Build `session.update` payload for `/v1/realtime/translations`.

    Note: `gpt-realtime-translate` only allows coarse ISO-639-1 output language
    codes (e.g. `zh`, never `zh-CN`).
    """
    audio_input: dict = {}
    input_asr = config.simultaneous_input_asr.strip()
    if input_asr:
        audio_input["transcription"] = {"model": input_asr}
    if config.noise_reduction:
        audio_input["noise_reduction"] = {"type": "far_field", "strength": 0.6}

    return {
        "type": "session.update",
        "session": {
            "audio": {
                "input": audio_input,
                "output": {"language": map_output_language(config.target_language)},
            }
        },
    }


def _looks_unsupported(status_or_msg: str) -> bool:
    text = (status_or_msg or "").lower()
    return any(marker in text for marker in _UNSUPPORTED_MARKERS)


class SimultaneousTranslator:
    """Persistent WebSocket client for OpenAI native simultaneous translation.

    Streams continuous 200ms 24kHz PCM16 frames (including silence while idle)
    using `session.input_audio_buffer.append` and emits append-only source and
    translated transcript deltas immediately.
    """

    def __init__(
        self,
        config: AppConfig,
        *,
        on_input_delta: DeltaCallback,
        on_output_delta: DeltaCallback,
        on_status: StatusCallback,
        on_error: ErrorCallback,
        on_unsupported: UnsupportedCallback | None = None,
    ) -> None:
        self._config = config
        self._on_input_delta = on_input_delta
        self._on_output_delta = on_output_delta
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
                await ws.send(json.dumps({"type": "session.close"}))
            except Exception:
                pass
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

    async def append_audio(self, pcm24k: bytes) -> None:
        """Buffer incoming 24kHz PCM16 bytes and send exact 200ms frames.

        Drops audio while disconnected so reconnect never replays stale bursts.
        """
        if not self._running or not pcm24k or not self.is_connected:
            return
        self._pending_audio.extend(pcm24k)
        await self._drain_complete_frames()

    async def append_silence_if_idle(self) -> None:
        """Pad exact deficit to 200ms with silence when no real audio arrived.

        Per OpenAI spec, translation sessions must keep receiving silence so
        model time stays aligned with real pauses instead of merging scenes.
        """
        if not self._running or not self.is_connected:
            return
        deficit = TRANSLATION_FRAME_BYTES - len(self._pending_audio)
        if deficit > 0:
            self._pending_audio.extend(_SILENCE_FRAME_200MS[:deficit])
        await self._drain_complete_frames()

    async def _drain_complete_frames(self) -> None:
        if not self.is_connected:
            self._pending_audio.clear()
            return

        while len(self._pending_audio) >= TRANSLATION_FRAME_BYTES:
            frame = bytes(self._pending_audio[:TRANSLATION_FRAME_BYTES])
            del self._pending_audio[:TRANSLATION_FRAME_BYTES]
            b64 = base64.b64encode(frame).decode("ascii")
            sent = await self._send_json(
                {
                    "type": "session.input_audio_buffer.append",
                    "audio": b64,
                }
            )
            if not sent:
                break

    async def _send_json(self, payload: dict) -> bool:
        async with self._send_lock:
            ws = self._ws
            if ws is None:
                return False
            try:
                await ws.send(json.dumps(payload, ensure_ascii=False))
                return True
            except Exception as exc:
                logger.warning("Simultaneous translation WS send failed: %s", exc)
                return False

    async def _trigger_unsupported(self, reason: str) -> None:
        if self._fallback_triggered or not self._running:
            return
        self._fallback_triggered = True
        self._running = False
        logger.warning("Simultaneous translation unsupported: %s", reason)
        if self._on_unsupported is not None:
            await self._on_unsupported(reason)

    async def _connection_loop(self) -> None:
        backoff = 1.0
        model = self._config.simultaneous_model.strip() or "gpt-realtime-translate"
        ws_url = build_translation_ws_url(self._config.normalized_base_url(), model)
        api_key = self._config.effective_api_key()
        proxy_arg: str | bool = self._config.normalized_proxy() or True

        # GA Realtime Translations API: NEVER send OpenAI-Beta header!
        headers = {"Authorization": f"Bearer {api_key}"}

        while self._running:
            try:
                self._on_status("正在连接 OpenAI 同声传译...")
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
                    session_configured = False
                    backoff = 1.0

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
                            await self._send_json(
                                build_translation_session_update(self._config)
                            )
                        elif etype == "session.updated":
                            self._pending_audio.clear()
                            self._connected_event.set()
                            self._on_status("已连接 · 纯速记同传")
                            logger.info("Simultaneous translation session ready.")
                        elif etype == "session.input_transcript.delta":
                            delta = str(event.get("delta", ""))
                            if delta:
                                await self._on_input_delta(delta)
                        elif etype == "session.output_transcript.delta":
                            delta = str(event.get("delta", ""))
                            if delta:
                                await self._on_output_delta(delta)
                        elif etype == "session.output_audio.delta":
                            # Text-only subtitle overlay: ignore synthesized audio.
                            continue
                        elif etype == "session.closed":
                            break
                        elif etype == "error":
                            err = event.get("error") or {}
                            code = str(err.get("code", ""))
                            msg = str(err.get("message") or err)
                            logger.error("Translation API error (%s): %s", code, msg)
                            if _looks_unsupported(f"{code} {msg}"):
                                await self._trigger_unsupported(msg)
                                return
                            self._on_error(f"同传错误：{msg}")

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
                logger.warning("Simultaneous translation handshake rejected: %s", detail)
                if status_code in (400, 403, 404) or _looks_unsupported(detail):
                    await self._trigger_unsupported(detail)
                    return
                if self._running:
                    self._on_error(f"同传连接异常：{detail}")
                    self._on_status(f"重连中（{backoff:.0f}s）...")
            except ConnectionClosed as exc:
                logger.warning("Simultaneous translation WS closed: %s", exc)
                if self._running:
                    self._on_status(f"同传断开，{backoff:.0f}s 后重连...")
            except Exception as exc:
                logger.warning("Simultaneous translation WS error: %s", exc)
                if self._running:
                    self._on_error(f"同传连接异常：{exc}")
                    self._on_status(f"重连中（{backoff:.0f}s）...")
            finally:
                self._connected_event.clear()
                self._ws = None

            if self._running:
                await asyncio.sleep(backoff)
                backoff = min(15.0, backoff * 2.0)
