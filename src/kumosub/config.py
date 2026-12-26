"""Persistent application configuration stored in %APPDATA%\\KumoSub\\config.json."""

from __future__ import annotations

import json
import os
import tempfile
from dataclasses import asdict, dataclass, fields
from pathlib import Path
from typing import Any

DEFAULT_CONFIG_DIR = Path(os.environ.get("APPDATA", Path.home())) / "KumoSub"
DEFAULT_CONFIG_PATH = DEFAULT_CONFIG_DIR / "config.json"

DEFAULT_BASE_URL = "https://api.openai.com/v1"
MODE_REALTIME = "realtime"
MODE_SEGMENT = "segment"


@dataclass
class AppConfig:
    """User-configurable settings for KumoSub."""

    # OpenAI connection
    api_key: str = ""
    base_url: str = DEFAULT_BASE_URL
    proxy: str = ""

    # ASR & Translation
    mode: str = MODE_REALTIME  # "realtime" | "segment"
    asr_model_realtime: str = "gpt-live-transcribe"
    asr_model_segment: str = "gpt-transcribe"
    translate_model: str = "gpt-5.4-mini"
    draft_translate_model: str = "gpt-5.4-nano"
    source_language: str = "ja"  # ISO-639-1 or "auto"
    target_language: str = "简体中文"
    drama_context: str = ""

    # Audio capture
    audio_device_index: int | None = None
    audio_device_name: str = ""

    # Local VAD / turn segmentation
    vad_threshold: float = 0.45
    silence_duration_ms: int = 500
    max_turn_seconds: float = 6.5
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
        """Return configured API key or fall back to OPENAI_API_KEY env var."""
        return self.api_key.strip() or os.environ.get("OPENAI_API_KEY", "").strip()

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
        return MODE_SEGMENT if self.mode == MODE_SEGMENT else MODE_REALTIME


def load_config(path: Path | None = None) -> AppConfig:
    """Load config from disk, ignoring unknown keys and filling defaults."""
    target = path or DEFAULT_CONFIG_PATH
    if not target.exists():
        return AppConfig()
    try:
        raw: Any = json.loads(target.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return AppConfig()
    if not isinstance(raw, dict):
        return AppConfig()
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
