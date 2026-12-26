"""CLI entrypoint `kumosub-srt` for one-click local video -> bilingual .srt generation."""

from __future__ import annotations

import argparse
import asyncio
import sys
from pathlib import Path

from kumosub.config import load_config
from kumosub.offline_srt import generate_srt_for_video
from kumosub.providers import get_provider_preset


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="kumosub-srt",
        description="将本地视频/音频一键转写（含说话人区分）并精译为中文字幕 .srt",
    )
    parser.add_argument("video", help="输入视频或音频文件路径")
    parser.add_argument("-o", "--output", default=None, help="输出 .srt 文件路径（默认输出到同目录）")
    parser.add_argument("--provider", default=None, help="服务商预设：openai/deepseek/bailian/gemini/ollama/custom")
    parser.add_argument("--base-url", default=None, help="覆盖 API Base URL")
    parser.add_argument("--asr-model", default=None, help="转写模型（默认 gpt-4o-transcribe-diarize）")
    parser.add_argument("--translate-model", default=None, help="翻译模型（默认跟随配置）")
    parser.add_argument("--source-lang", default=None, help="源语言（ja/en/ko/auto）")
    parser.add_argument("--target-lang", default=None, help="目标语言（简体中文/繁体中文）")
    parser.add_argument("--context", default=None, help="剧集背景、角色人名或专有名词提示")
    parser.add_argument("--zh-only", action="store_true", help="仅输出中文字幕（默认双语对照）")
    parser.add_argument("--no-speaker", action="store_true", help="禁用多人换人「- 」前缀")
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    cfg = load_config()

    if args.provider:
        preset = get_provider_preset(args.provider)
        cfg.provider = preset.key
        if preset.base_url and not args.base_url:
            cfg.base_url = preset.base_url
        if preset.default_model and not args.translate_model:
            cfg.translate_model = preset.default_model
    if args.base_url:
        cfg.base_url = args.base_url
    if args.asr_model:
        cfg.offline_asr_model = args.asr_model
    if args.translate_model:
        cfg.translate_model = args.translate_model
    if args.source_lang:
        cfg.source_language = args.source_lang
    if args.target_lang:
        cfg.target_language = args.target_lang
    if args.context is not None:
        cfg.drama_context = args.context
    if args.zh_only:
        cfg.offline_bilingual = False
    if args.no_speaker:
        cfg.offline_include_speaker = False

    def _progress(pct: int, msg: str) -> None:
        print(f"[{pct:3d}%] {msg}", flush=True)

    try:
        result = asyncio.run(
            generate_srt_for_video(
                Path(args.video),
                cfg,
                output_path=args.output,
                progress_cb=_progress,
            )
        )
    except Exception as exc:
        print(f"生成失败：{exc}", file=sys.stderr)
        return 1

    cny = result.total_cost_usd * 7.2
    print(
        f"完成！共 {len(result.segments)} 条字幕 -> {result.output_path}\n"
        f"转写模型：{result.asr_model}（时长 {result.duration_seconds / 60.0:.1f} 分钟） | "
        f"翻译模型：{result.translate_model}\n"
        f"Token：{result.prompt_tokens + result.completion_tokens:,} "
        f"(输入 {result.prompt_tokens:,} / 输出 {result.completion_tokens:,})\n"
        f"预估费用：约 ${result.total_cost_usd:.4f} (¥{cny:.2f})"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
