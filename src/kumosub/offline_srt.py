"""Offline local video/audio -> diarized bilingual .srt generator."""

from __future__ import annotations

import csv
import json
import logging
import re
import shutil
import subprocess
import tempfile
import threading
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import httpx
from openai import AsyncOpenAI

from kumosub.config import AppConfig, extract_keywords
from kumosub.engines.translator import (
    _supports_http2,
    is_reasoning_model,
    is_stage_direction_or_noise,
)
from kumosub.models import format_srt_timestamp
from kumosub.providers import estimate_audio_cost_usd, estimate_text_cost_usd

logger = logging.getLogger(__name__)

ProgressCallback = Callable[[int, str], None]

SUPPORTED_MEDIA_EXTS = {".mp4", ".mkv", ".mov", ".avi", ".webm", ".mp3", ".wav", ".m4a", ".flac"}


@dataclass
class TimedSegment:
    """Single transcribed & optionally translated subtitle segment."""

    start: float
    end: float
    text: str
    speaker: str = ""
    translated: str = ""


@dataclass
class OfflineSrtResult:
    """Output summary produced by generate_srt_for_video."""

    output_path: Path
    segments: list[TimedSegment]
    asr_model: str
    translate_model: str
    duration_seconds: float
    prompt_tokens: int
    completion_tokens: int
    audio_cost_usd: float
    text_cost_usd: float
    total_cost_usd: float
    fallback_used: bool = False


def find_ffmpeg() -> str:
    """Locate ffmpeg executable in PATH or raise a friendly RuntimeError."""
    exe = shutil.which("ffmpeg")
    if not exe:
        raise RuntimeError(
            "未检测到 ffmpeg。请先安装 ffmpeg 并加入系统 PATH（例如：winget install Gyan.FFmpeg）。"
        )
    return exe


def _check_cancelled(cancel_event: threading.Event | None) -> None:
    if cancel_event is not None and cancel_event.is_set():
        raise InterruptedError("任务已取消")


def extract_audio_chunks(
    video_path: Path,
    work_dir: Path,
    *,
    chunk_seconds: int = 600,
    ffmpeg_bin: str | None = None,
) -> list[tuple[Path, float]]:
    """Extract mono 16kHz MP3 chunks from video/audio using ffmpeg."""
    src = Path(video_path)
    if not src.exists():
        raise FileNotFoundError(f"找不到媒体文件：{src}")
    ffmpeg = ffmpeg_bin or find_ffmpeg()
    work_dir.mkdir(parents=True, exist_ok=True)
    pattern = work_dir / "chunk_%04d.mp3"
    seg_list = work_dir / "segments.csv"

    cmd = [
        ffmpeg,
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        "-i",
        str(src),
        "-vn",
        "-ac",
        "1",
        "-ar",
        "16000",
        "-c:a",
        "libmp3lame",
        "-b:a",
        "64k",
        "-f",
        "segment",
        "-segment_time",
        str(max(30, int(chunk_seconds))),
        "-segment_list",
        str(seg_list),
        "-segment_list_type",
        "csv",
        "-reset_timestamps",
        "1",
        str(pattern),
    ]
    proc = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace")
    if proc.returncode != 0:
        detail = (proc.stderr or proc.stdout or "").strip()
        raise RuntimeError(f"ffmpeg 提取音轨失败：{detail[:300]}")

    chunks: list[tuple[Path, float]] = []
    if seg_list.exists():
        with seg_list.open("r", encoding="utf-8", errors="replace", newline="") as fh:
            for row in csv.reader(fh):
                if len(row) >= 2:
                    name = row[0].strip()
                    p = work_dir / name
                    try:
                        start_sec = float(row[1])
                    except ValueError:
                        start_sec = len(chunks) * float(chunk_seconds)
                    if p.exists():
                        chunks.append((p, max(0.0, start_sec)))

    if not chunks:
        for idx, p in enumerate(sorted(work_dir.glob("chunk_*.mp3"))):
            chunks.append((p, float(idx * chunk_seconds)))

    if not chunks:
        raise RuntimeError("ffmpeg 未输出任何音频分片，请确认文件包含音轨。")
    return chunks


def _get_field(obj: Any, name: str, default: Any = None) -> Any:
    if isinstance(obj, dict):
        return obj.get(name, default)
    return getattr(obj, name, default)


def _should_fallback_from_diarize(exc: Exception) -> bool:
    status = getattr(exc, "status_code", None)
    if status in (400, 404, 422):
        return True
    msg = str(exc).lower()
    return any(
        token in msg
        for token in (
            "diarize",
            "diarized_json",
            "does not exist",
            "not found",
            "unsupported",
            "invalid model",
        )
    )


async def transcribe_audio_chunks(
    chunks: list[tuple[Path, float]],
    client: Any,
    *,
    model: str = "gpt-4o-transcribe-diarize",
    source_language: str = "ja",
    drama_context: str = "",
    progress_cb: ProgressCallback | None = None,
    cancel_event: threading.Event | None = None,
) -> tuple[list[TimedSegment], float, str, bool]:
    """Transcribe audio chunks with speaker diarization and automatic whisper-1 fallback."""
    active_model = (model or "gpt-4o-transcribe-diarize").strip()
    fallback_used = False
    lang = (source_language or "").strip().lower()
    keywords = extract_keywords(drama_context, limit=25)
    hint_prompt = "、".join(keywords)[:220] if keywords else ""

    segments: list[TimedSegment] = []
    total_duration = 0.0
    total_chunks = max(1, len(chunks))

    for idx, (chunk_path, offset_sec) in enumerate(chunks):
        _check_cancelled(cancel_event)
        if progress_cb:
            pct = 12 + int((idx / total_chunks) * 42)
            progress_cb(pct, f"正在转写音频分片 {idx + 1}/{total_chunks}（{active_model}）...")

        try:
            chunk_segs, chunk_dur = await _transcribe_single_chunk(
                client,
                chunk_path,
                offset_sec,
                model=active_model,
                lang=lang,
                hint_prompt=hint_prompt,
            )
        except Exception as exc:
            if (
                active_model == "gpt-4o-transcribe-diarize"
                and not fallback_used
                and _should_fallback_from_diarize(exc)
            ):
                logger.warning("Diarize model rejected (%s); falling back to whisper-1", exc)
                active_model = "whisper-1"
                fallback_used = True
                if progress_cb:
                    progress_cb(
                        15,
                        "当前接口不支持 gpt-4o-transcribe-diarize，已自动回退 whisper-1 重新转写...",
                    )
                # Restart from beginning so speaker/model output is consistent.
                fb_segs, fb_dur, fb_model, _ = await transcribe_audio_chunks(
                    chunks,
                    client,
                    model="whisper-1",
                    source_language=source_language,
                    drama_context=drama_context,
                    progress_cb=progress_cb,
                    cancel_event=cancel_event,
                )
                return fb_segs, fb_dur, fb_model, True
            raise

        segments.extend(chunk_segs)
        if chunk_dur > 0:
            total_duration = max(total_duration, offset_sec + chunk_dur)
        elif chunk_segs:
            total_duration = max(total_duration, chunk_segs[-1].end)

    return segments, total_duration, active_model, fallback_used


async def _transcribe_single_chunk(
    client: Any,
    chunk_path: Path,
    offset_sec: float,
    *,
    model: str,
    lang: str,
    hint_prompt: str,
) -> tuple[list[TimedSegment], float]:
    kwargs: dict[str, Any] = {"model": model}
    if model == "gpt-4o-transcribe-diarize":
        kwargs["response_format"] = "diarized_json"
        kwargs["chunking_strategy"] = "auto"
        if lang and lang != "auto":
            kwargs["language"] = lang
    else:
        kwargs["response_format"] = "verbose_json"
        kwargs["timestamp_granularities"] = ["segment"]
        if lang and lang != "auto":
            kwargs["language"] = lang
        if hint_prompt:
            kwargs["prompt"] = hint_prompt

    with chunk_path.open("rb") as audio_fh:
        resp = await client.audio.transcriptions.create(file=audio_fh, **kwargs)

    raw_segs = _get_field(resp, "segments", None) or []
    dur = float(_get_field(resp, "duration", 0.0) or 0.0)
    out: list[TimedSegment] = []
    for seg in raw_segs:
        text = str(_get_field(seg, "text", "") or "").strip()
        start = max(0.0, float(_get_field(seg, "start", 0.0) or 0.0) + offset_sec)
        end = max(start, float(_get_field(seg, "end", start) or start) + offset_sec)
        speaker = str(_get_field(seg, "speaker", "") or "").strip()
        out.append(TimedSegment(start=start, end=end, text=text, speaker=speaker))

    if not out:
        fallback_text = str(_get_field(resp, "text", "") or "").strip()
        if fallback_text:
            out.append(
                TimedSegment(
                    start=offset_sec,
                    end=offset_sec + (dur if dur > 0 else 2.5),
                    text=fallback_text,
                )
            )
    return out, dur


def normalize_segments(
    segments: list[TimedSegment],
    *,
    min_duration: float = 1.1,
    include_speaker: bool = True,
) -> list[TimedSegment]:
    """Filter noise, enforce readable minimum durations, and mark speaker changes."""
    cleaned: list[TimedSegment] = []
    for seg in segments:
        text = re.sub(r"\s+", " ", (seg.text or "").strip())
        if is_stage_direction_or_noise(text):
            continue
        cleaned.append(
            TimedSegment(
                start=max(0.0, float(seg.start)),
                end=max(float(seg.start), float(seg.end)),
                text=text,
                speaker=(seg.speaker or "").strip(),
                translated=(seg.translated or "").strip(),
            )
        )

    cleaned.sort(key=lambda s: (s.start, s.end))

    distinct_speakers = {s.speaker for s in cleaned if s.speaker}
    use_speaker_dash = include_speaker and len(distinct_speakers) >= 2
    prev_speaker = ""

    for idx, seg in enumerate(cleaned):
        desired_end = max(seg.end, seg.start + min_duration)
        if idx + 1 < len(cleaned):
            next_start = cleaned[idx + 1].start
            if next_start > seg.start:
                desired_end = min(desired_end, max(seg.start + 0.25, next_start - 0.02))
        if desired_end <= seg.start:
            desired_end = seg.start + 0.35
        seg.end = round(desired_end, 3)
        seg.start = round(seg.start, 3)

        if use_speaker_dash and seg.speaker:
            if prev_speaker and seg.speaker != prev_speaker and not seg.text.startswith("- "):
                seg.text = f"- {seg.text}"
            prev_speaker = seg.speaker

    return cleaned


def _build_offline_system_prompt(
    *,
    source_language: str,
    target_language: str,
    drama_context: str,
) -> str:
    lang_hint = {
        "ja": "日语",
        "en": "英语",
        "ko": "韩语",
        "auto": "外语",
    }.get((source_language or "ja").strip().lower(), source_language)

    lines = [
        f"你是国内顶级{lang_hint}影视字幕组译者。请把一批带序号的台词译成中国人平时脱口而出、看剧一眼就懂的地道{target_language}字幕，严禁硬翻译和翻译腔。",
        "",
        "【地道口语对照】",
        "- しょうがないなあ → ✗ 真是没办法的事啊  ✓ 算了，也没辙 / 真拿你没办法",
        "- ちょっと待ってよ → ✗ 请稍微等一下哦  ✓ 等会儿 / 等等啊",
        "- まさか、そんなわけないでしょ → ✗ 难道说，没有那样的道理吧  ✓ 不会吧，怎么可能",
        "- さすが〇〇さんですね → ✗ 不愧是〇〇先生呢  ✓ 真有你的 / 还得是〇〇啊",
        "- 冗談じゃないよ → ✓ 开什么玩笑 / 别闹了",
        "- どういうこと？ → ✓ 怎么回事？ / 啥意思？",
        "- やっぱりね → ✓ 我就知道",
        "",
        "【翻译与格式铁律】",
        "1. 结合 context 中的前几句对白和 sp（说话人编号，如 A/B）补全省略主语，理顺人物关系、敬语与情绪；严禁把 sp 标签、说话人姓名或角色名打印进译文开头（如「麻美：」「约翰：」）。",
        "2. 如果原文以「- 」开头表示换人说话，译文也保留开头的「- 」。",
        "3. 忠实完整、不漏细节：翻出所有实词、专有名词、数字与语气细节，严禁为了压短字数概括或删词；用词地道自然，去掉句尾多余的「。」，保留必要的「？」「！」。",
        "4. 纯音乐符号、无意义噪点或舞台提示返回空字符串 \"\"。",
        "5. 严格返回 JSON 对象，且 id 字段 `i` 与输入 items 一一对应：",
        '   {"translations":[{"i":0,"t":"译文"}]}',
    ]
    if (drama_context or "").strip():
        lines.extend(["", "【剧集背景、角色关系与专有名词】", drama_context.strip()])
    return "\n".join(lines)


def _parse_json_translations(raw_content: str, expected_ids: list[int]) -> dict[int, str]:
    text = (raw_content or "").strip()
    if not text:
        return {}
    fence = re.search(r"```(?:json)?\s*([\s\S]*?)```", text, re.IGNORECASE)
    if fence:
        text = fence.group(1).strip()

    parsed: Any = None
    try:
        parsed = json.loads(text)
    except json.JSONDecodeError:
        start = text.find("{")
        end = text.rfind("}")
        if start != -1 and end > start:
            try:
                parsed = json.loads(text[start : end + 1])
            except json.JSONDecodeError:
                return {}
        else:
            return {}

    expected_set = set(expected_ids)
    entries = (
        parsed
        if isinstance(parsed, list)
        else parsed.get("translations")
        if isinstance(parsed, dict) and isinstance(parsed.get("translations"), list)
        else None
    )

    result: dict[int, str] = {}
    if entries is not None:
        for item in entries:
            if not isinstance(item, dict):
                continue
            raw_id = item.get("i", item.get("id"))
            try:
                idx = int(raw_id)
            except (TypeError, ValueError):
                continue
            if idx not in expected_set:
                continue
            val = item.get("t", item.get("text", ""))
            result[idx] = str(val).strip() if isinstance(val, str) else ""
    elif isinstance(parsed, dict):
        for k, v in parsed.items():
            try:
                idx = int(k)
            except (TypeError, ValueError):
                continue
            if idx in expected_set and isinstance(v, str):
                result[idx] = v.strip()
    return result


async def translate_segments_batch(
    segments: list[TimedSegment],
    client: Any,
    *,
    model: str = "gpt-5.4-mini",
    source_language: str = "ja",
    target_language: str = "简体中文",
    drama_context: str = "",
    batch_size: int = 25,
    progress_cb: ProgressCallback | None = None,
    cancel_event: threading.Event | None = None,
) -> tuple[list[TimedSegment], int, int]:
    """Translate timed segments in context-aware JSON batches."""
    if not segments:
        return [], 0, 0

    system_prompt = _build_offline_system_prompt(
        source_language=source_language,
        target_language=target_language,
        drama_context=drama_context,
    )
    use_response_format = True
    total_prompt_tokens = 0
    total_completion_tokens = 0
    step = max(1, int(batch_size))
    total = len(segments)
    context_history: list[dict[str, str]] = []

    for start_idx in range(0, total, step):
        _check_cancelled(cancel_event)
        end_idx = min(total, start_idx + step)
        if progress_cb:
            pct = 58 + int((start_idx / max(1, total)) * 38)
            progress_cb(pct, f"正在精译字幕 {start_idx + 1}-{end_idx} / {total}...")

        items = []
        expected_ids: list[int] = []
        for i in range(start_idx, end_idx):
            seg = segments[i]
            expected_ids.append(i)
            entry: dict[str, Any] = {"i": i, "s": seg.text}
            if seg.speaker:
                entry["sp"] = seg.speaker
            items.append(entry)

        payload = {"context": context_history[-8:], "items": items}
        params: dict[str, Any] = {
            "model": model,
            "messages": [
                {"role": "system", "content": system_prompt},
                {"role": "user", "content": json.dumps(payload, ensure_ascii=False)},
            ],
            "max_completion_tokens": 4096,
        }
        if use_response_format:
            params["response_format"] = {"type": "json_object"}
        if is_reasoning_model(model):
            params["reasoning_effort"] = "none"
        else:
            params["temperature"] = 0.2

        try:
            resp = await client.chat.completions.create(**params)
        except Exception as exc:
            status = getattr(exc, "status_code", None)
            msg = str(exc).lower()
            if (
                use_response_format
                and (status == 400 or "400" in msg)
                and ("response_format" in msg or "json_object" in msg)
            ):
                use_response_format = False
                params.pop("response_format", None)
                resp = await client.chat.completions.create(**params)
            else:
                raise

        usage = getattr(resp, "usage", None)
        if usage is not None:
            total_prompt_tokens += max(0, int(_get_field(usage, "prompt_tokens", 0) or 0))
            total_completion_tokens += max(0, int(_get_field(usage, "completion_tokens", 0) or 0))

        choices = getattr(resp, "choices", None) or []
        raw_content = ""
        if choices:
            message = _get_field(choices[0], "message", None)
            raw_content = str(_get_field(message, "content", "") or "")

        mapped = _parse_json_translations(raw_content, expected_ids)
        for i in range(start_idx, end_idx):
            zh = mapped.get(i, "").strip()
            if seg_starts_with_dash(segments[i].text) and zh and not zh.startswith("- "):
                zh = f"- {zh}"
            segments[i].translated = zh
            context_history.append({"s": segments[i].text, "t": zh})

    return segments, total_prompt_tokens, total_completion_tokens


def seg_starts_with_dash(text: str) -> bool:
    return (text or "").startswith("- ")


def export_segments_to_srt(segments: list[TimedSegment], *, bilingual: bool = True) -> str:
    """Format timed segments as standard UTF-8 SRT content."""
    blocks: list[str] = []
    idx = 1
    for seg in segments:
        src = (seg.text or "").strip()
        zh = (seg.translated or "").strip()
        lines: list[str] = []
        if bilingual:
            if src:
                lines.append(src)
            if zh:
                lines.append(zh)
        else:
            body = zh or src
            if body:
                lines.append(body)
        if not lines:
            continue
        blocks.append(
            f"{idx}\n"
            f"{format_srt_timestamp(seg.start)} --> {format_srt_timestamp(seg.end)}\n"
            + "\n".join(lines)
        )
        idx += 1
    return "\n\n".join(blocks) + ("\n" if blocks else "")


def default_output_srt_path(video_path: Path, *, bilingual: bool = True) -> Path:
    suffix = ".bilingual.srt" if bilingual else ".zh.srt"
    return video_path.with_name(f"{video_path.stem}{suffix}")


async def generate_srt_for_video(
    video_path: str | Path,
    config: AppConfig,
    *,
    output_path: str | Path | None = None,
    progress_cb: ProgressCallback | None = None,
    cancel_event: threading.Event | None = None,
) -> OfflineSrtResult:
    """Extract audio, transcribe with diarization, translate, and write UTF-8 .srt."""
    src_path = Path(video_path).expanduser().resolve()
    if not src_path.exists():
        raise FileNotFoundError(f"找不到视频文件：{src_path}")

    api_key = config.effective_api_key()
    if not api_key:
        raise RuntimeError("请先在设置中填写 API Key（本地 Ollama 模式可留空）。")

    out_path = (
        Path(output_path).expanduser().resolve()
        if output_path
        else default_output_srt_path(src_path, bilingual=config.offline_bilingual)
    )
    asr_model = (config.offline_asr_model or "gpt-4o-transcribe-diarize").strip()
    translate_model = (config.translate_model or "gpt-5.4-mini").strip()

    proxy = config.normalized_proxy()
    http2 = _supports_http2()
    http_client = (
        httpx.AsyncClient(proxy=proxy, timeout=180.0, http2=http2)
        if proxy
        else httpx.AsyncClient(timeout=180.0, http2=http2)
    )
    client = AsyncOpenAI(
        api_key=api_key,
        base_url=config.normalized_base_url(),
        http_client=http_client,
    )

    try:
        with tempfile.TemporaryDirectory(prefix="kumosub_srt_") as tmp:
            _check_cancelled(cancel_event)
            if progress_cb:
                progress_cb(4, f"正在用 ffmpeg 提取音轨：{src_path.name}")
            chunks = extract_audio_chunks(src_path, Path(tmp))

            segments, duration_sec, used_asr_model, fallback_used = await transcribe_audio_chunks(
                chunks,
                client,
                model=asr_model,
                source_language=config.source_language,
                drama_context=config.drama_context,
                progress_cb=progress_cb,
                cancel_event=cancel_event,
            )

            segments = normalize_segments(
                segments,
                min_duration=1.1,
                include_speaker=config.offline_include_speaker,
            )
            if not segments:
                raise RuntimeError("未识别出有效对白，请检查视频音轨或源语言设置。")

            segments, prompt_tokens, completion_tokens = await translate_segments_batch(
                segments,
                client,
                model=translate_model,
                source_language=config.source_language,
                target_language=config.target_language,
                drama_context=config.drama_context,
                batch_size=25,
                progress_cb=progress_cb,
                cancel_event=cancel_event,
            )

            _check_cancelled(cancel_event)
            srt_content = export_segments_to_srt(segments, bilingual=config.offline_bilingual)
            out_path.parent.mkdir(parents=True, exist_ok=True)
            out_path.write_text(srt_content, encoding="utf-8")

            audio_cost = estimate_audio_cost_usd(used_asr_model, duration_sec)
            text_cost = estimate_text_cost_usd(translate_model, prompt_tokens, completion_tokens)
            total_cost = audio_cost + text_cost

            if progress_cb:
                progress_cb(100, f"已完成：{out_path.name}（共 {len(segments)} 条字幕）")

            return OfflineSrtResult(
                output_path=out_path,
                segments=segments,
                asr_model=used_asr_model,
                translate_model=translate_model,
                duration_seconds=duration_sec,
                prompt_tokens=prompt_tokens,
                completion_tokens=completion_tokens,
                audio_cost_usd=audio_cost,
                text_cost_usd=text_cost,
                total_cost_usd=total_cost,
                fallback_used=fallback_used,
            )
    finally:
        await client.close()
        await http_client.aclose()
