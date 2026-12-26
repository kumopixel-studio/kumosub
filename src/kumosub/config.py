"""Persistent application configuration stored in %APPDATA%\\KumoSub\\config.json."""

from __future__ import annotations

import json
import os
import re
import tempfile
from dataclasses import asdict, dataclass, fields
from pathlib import Path
from typing import Any

DEFAULT_CONFIG_DIR = Path(os.environ.get("APPDATA", Path.home())) / "KumoSub"
DEFAULT_CONFIG_PATH = DEFAULT_CONFIG_DIR / "config.json"

DEFAULT_BASE_URL = "https://api.openai.com/v1"
MODE_DIRECT = "direct"
MODE_SIMULTANEOUS = "simultaneous"
MODE_REALTIME = "realtime"
MODE_SEGMENT = "segment"
VALID_MODES = (MODE_DIRECT, MODE_REALTIME, MODE_SIMULTANEOUS, MODE_SEGMENT)
CURRENT_CONFIG_VERSION = 3

_KEYWORD_PREFIX_RE = re.compile(
    r"^(?:角色|人物|关键词|专有名词|词表|术语|Characters?|Keywords?|Terms?)\s*[:：]\s*(.+)$",
    re.IGNORECASE,
)
_KEYWORD_SPLIT_RE = re.compile(r"[、,，;/；|（）()【】\[\]\s]+")


@dataclass
class AppConfig:
    """User-configurable settings for KumoSub."""

    config_version: int = CURRENT_CONFIG_VERSION

    # OpenAI-compatible provider connection
    provider: str = "openai"
    api_key: str = ""
    base_url: str = DEFAULT_BASE_URL
    proxy: str = ""

    # ASR & Translation
    mode: str = MODE_DIRECT  # "direct" | "realtime" | "simultaneous" | "segment"
    direct_model: str = "gpt-realtime-2.1-mini"
    simultaneous_model: str = "gpt-realtime-translate"
    simultaneous_input_asr: str = "gpt-realtime-whisper"
    asr_model_realtime: str = "gpt-live-transcribe"
    asr_model_segment: str = "gpt-transcribe"
    translate_model: str = "gpt-5.4-mini"
    draft_translate_model: str = "gpt-5.4-mini"
    source_language: str = "ja"  # ISO-639-1 or "auto"
    target_language: str = "简体中文"
    drama_context: str = ""
    noise_reduction: bool = False

    # Offline local video -> SRT settings
    offline_asr_model: str = "gpt-4o-transcribe-diarize"
    offline_bilingual: bool = True
    offline_include_speaker: bool = True

    # Audio capture
    audio_device_index: int | None = None
    audio_device_name: str = ""

    # Local VAD / turn segmentation
    vad_threshold: float = 0.30
    silence_duration_ms: int = 320
    max_turn_seconds: float = 4.0
    pre_roll_ms: int = 320

    # Subtitle display & overlay appearance
    bilingual: bool = True
    show_history_line: bool = True
    source_on_top: bool = True
    zh_font_size: int = 26
    source_font_size: int = 16
    bg_opacity: int = 185

    # Saved overlay geometry (None = auto-position near bottom center)
    window_x: int | None = None
    window_y: int | None = None
    window_w: int = 980
    window_h: int = 176

    def effective_api_key(self) -> str:
        """Return configured API key, OPENAI_API_KEY env var, or 'ollama' for local mode."""
        key = self.api_key.strip() or os.environ.get("OPENAI_API_KEY", "").strip()
        if key:
            return key
        if (self.provider or "").strip().lower() == "ollama":
            return "ollama"
        return ""

    def normalized_base_url(self) -> str:
        """Return base URL without trailing slash, defaulting to OpenAI v1."""
        url = (self.base_url or DEFAULT_BASE_URL).strip().rstrip("/")
        return url or DEFAULT_BASE_URL

    def normalized_proxy(self) -> str | None:
        """Return proxy string if configured, else None."""
        proxy = (self.proxy or "").strip()
        return proxy or None

    def normalized_mode(self) -> str:
        """Return valid ASR mode string."""
        if self.mode in VALID_MODES:
            return self.mode
        return MODE_DIRECT


def extract_keywords(drama_context: str, limit: int = 30) -> list[str]:
    """Extract concise proper nouns / character names from drama context notes."""
    text = (drama_context or "").strip()
    if not text:
        return []

    candidates: list[str] = []
    for raw_line in text.splitlines():
        line = raw_line.strip()
        if not line:
            continue
        match = _KEYWORD_PREFIX_RE.match(line)
        if match:
            payload = match.group(1)
            candidates.extend(_KEYWORD_SPLIT_RE.split(payload))
        else:
            title_match = re.match(r"^(?:剧名|片名|作品|Show|Title)\s*[:：]\s*(.+)$", line, re.IGNORECASE)
            if title_match:
                candidates.append(title_match.group(1).strip())

    seen: set[str] = set()
    keywords: list[str] = []
    for item in candidates:
        cleaned = item.strip(" \t\r\n。！？!?·\"'「」『』")
        if len(cleaned) < 2 or len(cleaned) > 20:
            continue
        key = cleaned.lower()
        if key in seen:
            continue
        seen.add(key)
        keywords.append(cleaned)
        if len(keywords) >= limit:
            break
    return keywords


def _migrate_config(data: dict[str, Any]) -> dict[str, Any]:
    """Upgrade untouched v1/v2 defaults while preserving user custom settings."""
    try:
        version = int(data.get("config_version", 1))
    except (TypeError, ValueError):
        version = 1
    if version >= CURRENT_CONFIG_VERSION:
        return data

    migrated = dict(data)
    if version < 2:
        if migrated.get("vad_threshold") == 0.45:
            migrated["vad_threshold"] = 0.30
        if migrated.get("silence_duration_ms") == 500:
            migrated["silence_duration_ms"] = 320
        if migrated.get("max_turn_seconds") == 6.5:
            migrated["max_turn_seconds"] = 4.0
        if migrated.get("draft_translate_model") == "gpt-5.4-nano":
            migrated["draft_translate_model"] = "gpt-5.4-mini"

    if version < 3:
        if migrated.get("mode") in (MODE_SIMULTANEOUS, MODE_REALTIME):
            migrated["mode"] = MODE_DIRECT

    migrated["config_version"] = CURRENT_CONFIG_VERSION
    return migrated


def load_config(path: Path | None = None) -> AppConfig:
    """Load config from disk, migrate older defaults, and ignore unknown keys."""
    target = path or DEFAULT_CONFIG_PATH
    if not target.exists():
        return AppConfig()
    try:
        raw: Any = json.loads(target.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return AppConfig()
    if not isinstance(raw, dict):
        return AppConfig()
    raw = _migrate_config(raw)
    valid_keys = {f.name for f in fields(AppConfig)}
    filtered = {k: v for k, v in raw.items() if k in valid_keys}
    try:
        return AppConfig(**filtered)
    except TypeError:
        defaults = AppConfig()
        for k, v in filtered.items():
            setattr(defaults, k, v)
        return defaults


def save_config(config: AppConfig, path: Path | None = None) -> Path:
    """Atomically write config JSON to disk."""
    target = path or DEFAULT_CONFIG_PATH
    target.parent.mkdir(parents=True, exist_ok=True)
    payload = json.dumps(asdict(config), ensure_ascii=False, indent=2)
    fd, tmp_name = tempfile.mkstemp(
        prefix=".kumosub-", suffix=".tmp", dir=str(target.parent)
    )
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(payload)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp_name, target)
    except Exception:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise
    return target
