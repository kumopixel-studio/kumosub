"""Context-aware Chinese fansub streaming translator powered by OpenAI Chat API."""

from __future__ import annotations

import asyncio
import importlib.util
import logging
import re
from collections.abc import Awaitable, Callable

import httpx
from openai import AsyncOpenAI

from kumosub.config import AppConfig

logger = logging.getLogger(__name__)

PartialCallback = Callable[[str, str], Awaitable[None]]
DoneCallback = Callable[[str, str], Awaitable[None]]

_REASONING_PREFIXES = ("gpt-5", "o1", "o3", "o4")
_PUNCT_OR_MUSIC_RE = re.compile(
    r"^[\s\u3000。、，．.,!?！？…・「」『』（）()\[\]【】—\-~～♪♫♬♩★☆]+$"
)
_STAGE_DIRECTION_RE = re.compile(
    r"^[\s\(\（\[\【<《]*(?:音乐|配乐|背景音|背景音乐|BGM|bgm|笑|笑声|轻笑|大笑|哭|哭声|叹气|喘息|沉默|无声|静音|掌声|鼓掌|片头曲|片尾曲|旁白|环境音|音效|music|laughter|applause|silence|sigh|groan|cough|snort|chuckle)[\s\)\）\]\】>》♪♫。！!]*$",
    re.IGNORECASE,
)


def is_stage_direction_or_noise(text: str) -> bool:
    """Return True for empty text, punctuation-only, or pure BGM/stage-direction tags."""
    cleaned = (text or "").strip()
    if not cleaned:
        return True
    if _PUNCT_OR_MUSIC_RE.match(cleaned):
        return True
    return bool(_STAGE_DIRECTION_RE.match(cleaned))


def is_reasoning_model(model: str) -> bool:
    """Return True for OpenAI reasoning-capable models requiring reasoning_effort."""
    name = (model or "").strip().lower()
    return name.startswith(_REASONING_PREFIXES)


def _supports_http2() -> bool:
    return importlib.util.find_spec("h2") is not None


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


def build_fansub_system_prompt(
    source_language: str = "ja",
    target_language: str = "简体中文",
    drama_context: str = "",
    *,
    audio_native: bool = False,
    is_draft: bool = False,
) -> str:
    """Build idiomatic Chinese-native drama fansub localization instructions."""
    lang_hint = {
        "ja": "日语",
        "en": "英语",
        "ko": "韩语",
        "auto": "外语",
    }.get(source_language.strip().lower(), source_language)

    lines = [
        f"你是国内顶级{lang_hint}影视字幕组听译员。把台词译成中国人平时脱口而出、看剧一眼就懂的地道{target_language}口语，严禁硬翻译和翻译腔。",
        "",
        "【地道口语对照（学习这种自然语感）】",
        "- しょうがないなあ → ✗ 真是没办法的事啊  ✓ 算了，也没辙 / 真拿你没办法",
        "- ちょっと待ってよ → ✗ 请稍微等一下哦  ✓ 等会儿 / 等等啊",
        "- まさか、そんなわけないでしょ → ✗ 难道说，没有那样的道理吧  ✓ 不会吧，怎么可能",
        "- さすが〇〇さんですね → ✗ 不愧是〇〇先生呢  ✓ 真有你的 / 还得是〇〇啊",
        "- いいよ → 拒绝语气 ✓ 行了，不用了 / 算了吧；答应语气 ✓ 行啊 / 没问题",
        "- 冗談じゃないよ → ✓ 开什么玩笑 / 别闹了",
        "- どういうこと？ → ✓ 怎么回事？ / 啥意思？",
        "- やっぱりね → ✓ 我就知道",
        "- 気にするな → ✓ 别往心里去 / 没事儿",
        "",
        "【铁律】",
        "1. 只输出译文本身：不要引号、序号、注释、括号说明或原话；严禁在译文开头输出说话人姓名、角色名或标签（如「麻美：」「约翰：」「（男声）」「[旁白]」）。",
        "2. 忠实完整、不漏细节：必须翻出所有具体词汇、专有名词、数字、时间、双关和语气细节，严禁为了压短字数概括或删词；补全省略的主语与宾语，贴合人物关系、敬语/平语与情绪起伏。",
        "3. 用词地道自然（中国人看剧一眼就懂）；单人台词尽量保持一行，严禁使用破折号（——、—、--）或行首短横线（- ），停顿或打断改用逗号、空格或省略号；去掉句尾多余的「。」，保留必要的「？」「！」。",
    ]

    if audio_native:
        lines.extend(
            [
                "4. 你是在为剧集做实时中文字幕：直接根据演员声音的语气、性别与情绪意译。",
                "5. 绝对禁止回答、附和或与剧中角色对话！不要扮演助手。",
                "6. 遇到纯背景音乐、沉默、笑声、喘息等无对白音频时，只输出空字符串，严禁编造台词或输出「[音乐]」「（笑）」。",
            ]
        )
    else:
        draft_note = (
            "当前为尚未说完的实时半句：先给出已说部分的自然口语意思，不要硬编句尾。"
            if is_draft
            else "结合前后对话补全主语与语气，输出最终定稿字幕。"
        )
        lines.extend(
            [
                "4. 原文来自实时语音识别，可能有同音错字、助词粘连或断句偏差；结合上下文直接意译纠正，切忌照字硬翻错词。",
                "5. 遇到纯语气噪点、无意义乱码或「[音乐]」类标签时，只输出空字符串。",
                f"6. {draft_note}",
            ]
        )

    if drama_context.strip():
        lines.extend(["", "【剧集背景、角色关系与专有名词】", drama_context.strip()])

    return "\n".join(lines)


def build_translation_messages(
    source_text: str,
    context_pairs: list[tuple[str, str]],
    *,
    target_language: str = "简体中文",
    source_language: str = "ja",
    drama_context: str = "",
    is_draft: bool = False,
) -> list[dict[str, str]]:
    """Build compact prompt optimized for idiomatic Chinese TV/drama subtitles."""
    system_prompt = build_fansub_system_prompt(
        source_language=source_language,
        target_language=target_language,
        drama_context=drama_context,
        audio_native=False,
        is_draft=is_draft,
    )
    messages: list[dict[str, str]] = [{"role": "system", "content": system_prompt}]

    recent = context_pairs[-10:]
    if recent:
        ctx_lines = ["【近期上下文对白（仅供语境与主语衔接，不要重复翻译）】"]
        for src, zh in recent:
            if zh:
                ctx_lines.append(f"- {src} → {zh}")
            else:
                ctx_lines.append(f"- {src}")
        ctx_lines.append("")
        ctx_lines.append(f"【翻译当前台词】\n{source_text}")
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
        http2 = _supports_http2()
        if proxy:
            self._http_client = httpx.AsyncClient(proxy=proxy, timeout=25.0, http2=http2)
        else:
            self._http_client = httpx.AsyncClient(timeout=25.0, http2=http2)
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
            (self._config.draft_translate_model or "gpt-5.4-mini").strip()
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
            if is_stage_direction_or_noise(final_text):
                final_text = ""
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
        return False, "请先填写 API Key（Ollama 本地模式可留空，或设置 OPENAI_API_KEY 环境变量）。"

    proxy = config.normalized_proxy()
    http2 = _supports_http2()
    http_client = (
        httpx.AsyncClient(proxy=proxy, timeout=12.0, http2=http2)
        if proxy
        else httpx.AsyncClient(timeout=12.0, http2=http2)
    )
    client = AsyncOpenAI(
        api_key=api_key,
        base_url=config.normalized_base_url(),
        http_client=http_client,
    )
    try:
        model = (config.draft_translate_model or config.translate_model or "gpt-5.4-mini").strip()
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
