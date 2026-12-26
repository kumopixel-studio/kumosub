"""Context-aware low-latency streaming translator powered by OpenAI Chat API."""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Awaitable, Callable

import httpx
from openai import AsyncOpenAI

from kumosub.config import AppConfig

logger = logging.getLogger(__name__)

PartialCallback = Callable[[str, str], Awaitable[None]]
DoneCallback = Callable[[str, str], Awaitable[None]]

_REASONING_PREFIXES = ("gpt-5", "o1", "o3", "o4")


def is_reasoning_model(model: str) -> bool:
    """Return True for OpenAI reasoning-capable models requiring reasoning_effort."""
    name = (model or "").strip().lower()
    return name.startswith(_REASONING_PREFIXES)


def build_translation_params(
    model: str,
    messages: list[dict[str, str]],
    *,
    stream: bool = True,
    max_completion_tokens: int = 256,
) -> dict:
    """Build Chat Completions kwargs tuned for minimal subtitle latency."""
    params: dict = {
        "model": model,
        "messages": messages,
        "stream": stream,
        "max_completion_tokens": max_completion_tokens,
    }
    if is_reasoning_model(model):
        # Critical: prevent hidden reasoning tokens from stalling real-time subtitles.
        params["reasoning_effort"] = "none"
    else:
        params["temperature"] = 0.2
    return params


def build_translation_messages(
    source_text: str,
    context_pairs: list[tuple[str, str]],
    *,
    target_language: str = "简体中文",
    source_language: str = "ja",
    drama_context: str = "",
    is_draft: bool = False,
) -> list[dict[str, str]]:
    """Build compact prompt optimized for natural TV/drama subtitle translation."""
    lang_hint = {
        "ja": "日语",
        "en": "英语",
        "ko": "韩语",
        "auto": "外语",
    }.get(source_language.strip().lower(), source_language)

    draft_note = (
        "当前为尚未说完的实时半句，请先给出最通顺自然的预译，不要补全猜测。"
        if is_draft
        else "请结合上下文补全省略的主语、理顺称谓与语气，输出最终精译字幕。"
    )

    system_lines = [
        f"你是一名专业影视字幕译者，负责把实时识别的{lang_hint}对白翻译为自然、口语化、简洁的{target_language}字幕。",
        "规则：",
        "1. 只输出译文本身，不要加引号、序号、解释或前后缀。",
        "2. 贴合人物关系与情绪语气（敬语/口语/吐槽/情绪词自然落地），符合观看习惯。",
        "3. 尽量简洁流畅，避免生硬直译；如果原文只是无意义的语气噪点或乱码，输出空字符串。",
        f"4. {draft_note}",
    ]
    if drama_context.strip():
        system_lines.append("")
        system_lines.append("【剧集背景与专有名词参考】")
        system_lines.append(drama_context.strip())

    messages: list[dict[str, str]] = [
        {"role": "system", "content": "\n".join(system_lines)}
    ]

    recent = context_pairs[-6:]
    if recent:
        ctx_lines = ["【前几句对白参考（仅供语境衔接，不要重复翻译）】"]
        for src, zh in recent:
            ctx_lines.append(f"- 原文：{src}")
            ctx_lines.append(f"  译文：{zh}")
        ctx_lines.append("")
        ctx_lines.append(f"【需要翻译的当前台词】\n{source_text}")
        user_content = "\n".join(ctx_lines)
    else:
        user_content = source_text

    messages.append({"role": "user", "content": user_content})
    return messages


class ContextTranslator:
    """Streams draft and final subtitle translations, cancelling stale drafts."""

    def __init__(self, config: AppConfig) -> None:
        self._config = config
        proxy = config.normalized_proxy()
        self._http_client = (
            httpx.AsyncClient(proxy=proxy, timeout=25.0)
            if proxy
            else httpx.AsyncClient(timeout=25.0)
        )
        self._client = AsyncOpenAI(
            api_key=config.effective_api_key(),
            base_url=config.normalized_base_url(),
            http_client=self._http_client,
        )
        self._active_tasks: dict[str, asyncio.Task[None]] = {}
        self._task_tokens: dict[str, int] = {}
        self._next_token = 1

    def cancel_item(self, item_id: str) -> None:
        """Cancel any in-flight translation task for a given item."""
        task = self._active_tasks.pop(item_id, None)
        if task is not None and not task.done():
            task.cancel()

    def schedule_translation(
        self,
        item_id: str,
        source_text: str,
        context_pairs: list[tuple[str, str]],
        *,
        is_draft: bool,
        on_partial: PartialCallback,
        on_done: DoneCallback,
    ) -> asyncio.Task[None]:
        """Cancel older task for `item_id` and start a new streaming translation."""
        self.cancel_item(item_id)
        token = self._next_token
        self._next_token += 1
        self._task_tokens[item_id] = token

        task = asyncio.create_task(
            self.translate_stream(
                item_id,
                source_text,
                context_pairs,
                is_draft=is_draft,
                token=token,
                on_partial=on_partial,
                on_done=on_done,
            )
        )
        self._active_tasks[item_id] = task

        def _cleanup(t: asyncio.Task[None]) -> None:
            if self._active_tasks.get(item_id) is t:
                self._active_tasks.pop(item_id, None)

        task.add_done_callback(_cleanup)
        return task

    async def translate_stream(
        self,
        item_id: str,
        source_text: str,
        context_pairs: list[tuple[str, str]],
        *,
        is_draft: bool,
        on_partial: PartialCallback,
        on_done: DoneCallback,
        token: int | None = None,
    ) -> str:
        """Run a streaming translation call and return the final text."""
        text = source_text.strip()
        if not text:
            await on_done(item_id, "")
            return ""

        model = (
            (self._config.draft_translate_model or "gpt-5.4-nano").strip()
            if is_draft
            else (self._config.translate_model or "gpt-5.4-mini").strip()
        )
        messages = build_translation_messages(
            text,
            context_pairs,
            target_language=self._config.target_language,
            source_language=self._config.source_language,
            drama_context=self._config.drama_context,
            is_draft=is_draft,
        )
        params = build_translation_params(model, messages, stream=True)

        accumulated = ""
        try:
            stream = await self._client.chat.completions.create(**params)
            async for chunk in stream:
                if token is not None and self._task_tokens.get(item_id) != token:
                    return ""
                choices = getattr(chunk, "choices", None)
                if not choices:
                    continue
                delta = getattr(choices[0], "delta", None)
                content = getattr(delta, "content", None) if delta else None
                if content:
                    accumulated += content
                    await on_partial(item_id, accumulated.strip())

            final_text = accumulated.strip()
            if token is not None and self._task_tokens.get(item_id) != token:
                return ""
            await on_done(item_id, final_text)
            return final_text
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            logger.warning(
                "Translation error (%s, model=%s, draft=%s): %s",
                item_id,
                model,
                is_draft,
                exc,
            )
            return accumulated.strip()

    async def close(self) -> None:
        for item_id in list(self._active_tasks.keys()):
            self.cancel_item(item_id)
        await self._client.close()
        await self._http_client.aclose()


async def test_connection(config: AppConfig) -> tuple[bool, str]:
    """Quick connectivity test using the configured API key, base URL, and proxy."""
    api_key = config.effective_api_key()
    if not api_key:
        return False, "请先填写 OpenAI API Key（或设置 OPENAI_API_KEY 环境变量）。"

    proxy = config.normalized_proxy()
    http_client = (
        httpx.AsyncClient(proxy=proxy, timeout=12.0)
        if proxy
        else httpx.AsyncClient(timeout=12.0)
    )
    client = AsyncOpenAI(
        api_key=api_key,
        base_url=config.normalized_base_url(),
        http_client=http_client,
    )
    try:
        model = (config.draft_translate_model or config.translate_model or "gpt-5.4-nano").strip()
        params = build_translation_params(
            model,
            [
                {"role": "system", "content": "Reply with OK only."},
                {"role": "user", "content": "ping"},
            ],
            stream=False,
            max_completion_tokens=16,
        )
        resp = await client.chat.completions.create(**params)
        reply = (resp.choices[0].message.content or "").strip() if resp.choices else "OK"
        return True, f"连接成功！（模型 {model} 响应：{reply or 'OK'}）"
    except Exception as exc:
        return False, f"连接失败：{exc}"
    finally:
        await client.close()
        await http_client.aclose()
