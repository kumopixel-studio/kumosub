"""Shared provider presets and rough token/audio cost estimators for KumoSub."""

from __future__ import annotations

from dataclasses import dataclass


@dataclass(frozen=True)
class ProviderPreset:
    """OpenAI-compatible LLM provider preset."""

    key: str
    label: str
    base_url: str
    default_model: str
    models: tuple[str, ...]
    requires_api_key: bool = True


PROVIDER_PRESETS: dict[str, ProviderPreset] = {
    "openai": ProviderPreset(
        key="openai",
        label="OpenAI",
        base_url="https://api.openai.com/v1",
        default_model="gpt-5.4-mini",
        models=("gpt-5.4-mini", "gpt-5.4", "gpt-5.4-nano", "gpt-4.1-mini"),
    ),
    "deepseek": ProviderPreset(
        key="deepseek",
        label="DeepSeek",
        base_url="https://api.deepseek.com/v1",
        default_model="deepseek-chat",
        models=("deepseek-chat", "deepseek-reasoner"),
    ),
    "bailian": ProviderPreset(
        key="bailian",
        label="阿里云百炼 (Qwen)",
        base_url="https://dashscope.aliyuncs.com/compatible-mode/v1",
        default_model="qwen-plus",
        models=("qwen-plus", "qwen-turbo", "qwen-max"),
    ),
    "gemini": ProviderPreset(
        key="gemini",
        label="Google Gemini",
        base_url="https://generativelanguage.googleapis.com/v1beta/openai",
        default_model="gemini-2.5-flash",
        models=("gemini-2.5-flash", "gemini-2.5-pro"),
    ),
    "ollama": ProviderPreset(
        key="ollama",
        label="本地 Ollama",
        base_url="http://127.0.0.1:11434/v1",
        default_model="qwen2.5:14b",
        models=("qwen2.5:14b", "qwen2.5:7b", "gemma3:12b"),
        requires_api_key=False,
    ),
    "custom": ProviderPreset(
        key="custom",
        label="自定义 OpenAI 兼容",
        base_url="",
        default_model="",
        models=(),
    ),
}

# Approximate list prices in USD per 1M tokens (for per-episode cost estimation).
MODEL_PRICING_PER_1M: dict[str, tuple[float, float]] = {
    "gpt-5.4": (2.50, 15.00),
    "gpt-5.4-mini": (0.75, 4.50),
    "gpt-5.4-nano": (0.20, 1.25),
    "gpt-4.1-mini": (0.40, 1.60),
    "deepseek-chat": (0.27, 1.10),
    "deepseek-reasoner": (0.55, 2.19),
    "qwen-plus": (0.40, 1.20),
    "qwen-turbo": (0.05, 0.20),
    "qwen-max": (1.60, 6.40),
    "gemini-2.5-flash": (0.30, 2.50),
    "gemini-2.5-pro": (1.25, 10.00),
}

# Approximate audio transcription prices in USD per minute.
AUDIO_PRICING_PER_MIN: dict[str, float] = {
    "gpt-4o-transcribe-diarize": 0.006,
    "gpt-4o-transcribe": 0.006,
    "gpt-4o-mini-transcribe": 0.003,
    "whisper-1": 0.006,
}


def get_provider_preset(key: str) -> ProviderPreset:
    """Return provider preset by key, falling back to OpenAI."""
    normalized = (key or "").strip().lower()
    return PROVIDER_PRESETS.get(normalized, PROVIDER_PRESETS["openai"])


def estimate_text_cost_usd(
    model: str, prompt_tokens: int = 0, completion_tokens: int = 0
) -> float:
    """Estimate USD cost for chat completion tokens (0.0 for Ollama / unknown)."""
    key = (model or "").strip().lower()
    if not key:
        return 0.0
    pricing = MODEL_PRICING_PER_1M.get(key)
    if pricing is None:
        for prefix in sorted(MODEL_PRICING_PER_1M.keys(), key=len, reverse=True):
            if key.startswith(f"{prefix}-") or key == prefix:
                pricing = MODEL_PRICING_PER_1M[prefix]
                break
    if pricing is None:
        return 0.0
    inp_rate, out_rate = pricing
    pt = max(0, int(prompt_tokens or 0))
    ct = max(0, int(completion_tokens or 0))
    return (pt / 1_000_000.0) * inp_rate + (ct / 1_000_000.0) * out_rate


def estimate_audio_cost_usd(model: str, duration_seconds: float) -> float:
    """Estimate USD cost for transcription audio duration (0.0 for unknown)."""
    key = (model or "").strip().lower()
    if not key or duration_seconds <= 0:
        return 0.0
    rate = AUDIO_PRICING_PER_MIN.get(key)
    if rate is None:
        for prefix in sorted(AUDIO_PRICING_PER_MIN.keys(), key=len, reverse=True):
            if key.startswith(f"{prefix}-") or key == prefix:
                rate = AUDIO_PRICING_PER_MIN[prefix]
                break
    if rate is None:
        return 0.0
    return (max(0.0, float(duration_seconds)) / 60.0) * rate
