"""OpenAI segment transcription client (`gpt-transcribe`) using in-memory WAV."""

from __future__ import annotations

import asyncio
import io
import logging
import wave
from collections.abc import Awaitable, Callable

import httpx
from openai import AsyncOpenAI

from kumosub.config import AppConfig, extract_keywords
from kumosub.engines.realtime_asr import uses_languages_array

logger = logging.getLogger(__name__)

# 24kHz mono PCM16 => 250ms = 12,000 bytes.
MIN_SEGMENT_BYTES = 12000

CompletedCallback = Callable[[str, str, float, float], Awaitable[None]]
ErrorCallback = Callable[[str], None]


def pcm24k_to_wav_bytes(pcm24k: bytes, sample_rate: int = 24000) -> bytes:
    """Wrap raw mono PCM16 bytes in a standard RIFF WAV container in memory."""
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        wf.writeframes(pcm24k)
    return buf.getvalue()


class SegmentTranscriber:
    """Transcribes VAD-sliced utterances via `/v1/audio/transcriptions`."""

    def __init__(
        self,
        config: AppConfig,
        *,
        on_completed: CompletedCallback,
        on_error: ErrorCallback,
        max_concurrency: int = 2,
    ) -> None:
        self._config = config
        self._on_completed = on_completed
        self._on_error = on_error
        self._semaphore = asyncio.Semaphore(max(1, max_concurrency))
        self._tasks: set[asyncio.Task[None]] = set()
        self._seq = 0

        proxy = config.normalized_proxy()
        http_client = (
            httpx.AsyncClient(proxy=proxy, timeout=30.0)
            if proxy
            else httpx.AsyncClient(timeout=30.0)
        )
        self._http_client = http_client
        self._client = AsyncOpenAI(
            api_key=config.effective_api_key(),
            base_url=config.normalized_base_url(),
            http_client=http_client,
        )

    def submit_segment(
        self,
        pcm24k: bytes,
        started_at: float,
        ended_at: float,
        recent_source_lines: list[str] | None = None,
    ) -> str | None:
        """Schedule async transcription for a speech segment."""
        if len(pcm24k) < MIN_SEGMENT_BYTES:
            return None
        self._seq += 1
        item_id = f"seg_{self._seq:06d}"
        task = asyncio.create_task(
            self._run_one(item_id, pcm24k, started_at, ended_at, recent_source_lines or [])
        )
        self._tasks.add(task)
        task.add_done_callback(self._tasks.discard)
        return item_id

    async def _run_one(
        self,
        item_id: str,
        pcm24k: bytes,
        started_at: float,
        ended_at: float,
        recent_source_lines: list[str],
    ) -> None:
        async with self._semaphore:
            try:
                wav_data = pcm24k_to_wav_bytes(pcm24k)
                bio = io.BytesIO(wav_data)
                model = self._config.asr_model_segment.strip() or "gpt-transcribe"
                kwargs: dict = {
                    "model": model,
                    "file": ("segment.wav", bio, "audio/wav"),
                }
                lang = self._config.source_language.strip()
                if lang and lang.lower() != "auto":
                    if uses_languages_array(model):
                        # `gpt-transcribe` requires `languages` array (never `language`).
                        kwargs["languages"] = [lang]
                    else:
                        kwargs["language"] = lang

                if uses_languages_array(model):
                    keywords = extract_keywords(self._config.drama_context)
                    if keywords:
                        kwargs["keywords"] = keywords

                prompt_parts: list[str] = []
                if self._config.drama_context.strip():
                    prompt_parts.append(self._config.drama_context.strip())
                if recent_source_lines:
                    prompt_parts.append(" ".join(recent_source_lines[-2:]))
                if prompt_parts:
                    kwargs["prompt"] = "\n".join(prompt_parts)

                result = await self._client.audio.transcriptions.create(**kwargs)
                text = (getattr(result, "text", "") or "").strip()
                if text:
                    await self._on_completed(item_id, text, started_at, ended_at)
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                logger.warning("Segment transcription error (%s): %s", item_id, exc)
                self._on_error(f"分句转写失败：{exc}")

    async def close(self) -> None:
        for task in list(self._tasks):
            task.cancel()
        if self._tasks:
            await asyncio.gather(*self._tasks, return_exceptions=True)
        await self._client.close()
        await self._http_client.aclose()
