"""Tests for AppConfig persistence, v1/v2->v3 migration, keyword extraction, and env fallback."""

import json
from pathlib import Path

from kumosub.config import (
    CURRENT_CONFIG_VERSION,
    MODE_DIRECT,
    MODE_REALTIME,
    MODE_SIMULTANEOUS,
    AppConfig,
    extract_keywords,
    load_config,
    save_config,
)


def test_config_roundtrip_and_unknown_keys(tmp_path: Path):
    cfg_path = tmp_path / "config.json"
    cfg = AppConfig(
        api_key="sk-demo",
        mode="segment",
        direct_model="gpt-realtime-2.1",
        translate_model="gpt-5.4",
        drama_context="半泽直树",
        noise_reduction=True,
        bilingual=False,
        zh_font_size=30,
        window_x=120,
        window_y=840,
    )
    save_config(cfg, cfg_path)
    loaded = load_config(cfg_path)
    assert loaded.config_version == CURRENT_CONFIG_VERSION
    assert loaded.api_key == "sk-demo"
    assert loaded.mode == "segment"
    assert loaded.direct_model == "gpt-realtime-2.1"
    assert loaded.translate_model == "gpt-5.4"
    assert loaded.drama_context == "半泽直树"
    assert loaded.noise_reduction is True
    assert loaded.bilingual is False
    assert loaded.zh_font_size == 30
    assert loaded.window_x == 120
    assert loaded.window_y == 840

    # Inject unknown key and verify load succeeds cleanly.
    raw = cfg_path.read_text(encoding="utf-8")
    cfg_path.write_text(raw[:-2] + ',\n  "legacy_removed_key": true\n}\n', encoding="utf-8")
    loaded2 = load_config(cfg_path)
    assert loaded2.api_key == "sk-demo"


def test_v1_and_v2_to_v3_migration_preserves_custom(tmp_path: Path):
    cfg_path = tmp_path / "v1_config.json"
    v1_payload = {
        "api_key": "sk-preserve-me",
        "mode": MODE_REALTIME,
        "draft_translate_model": "gpt-5.4-nano",
        "vad_threshold": 0.45,
        "silence_duration_ms": 500,
        "max_turn_seconds": 6.5,
        "drama_context": "半泽直树",
        "window_x": 1539,
    }
    cfg_path.write_text(json.dumps(v1_payload), encoding="utf-8")

    loaded = load_config(cfg_path)
    assert loaded.config_version == 3
    assert loaded.api_key == "sk-preserve-me"
    assert loaded.drama_context == "半泽直树"
    assert loaded.window_x == 1539
    assert loaded.mode == MODE_DIRECT
    assert loaded.draft_translate_model == "gpt-5.4-mini"
    assert loaded.vad_threshold == 0.30
    assert loaded.silence_duration_ms == 320
    assert loaded.max_turn_seconds == 4.0

    # v2 config using default simultaneous mode upgrades to direct.
    v2_payload = {
        "config_version": 2,
        "api_key": "sk-v2",
        "mode": MODE_SIMULTANEOUS,
        "drama_context": "重启人生",
        "window_x": 1798,
    }
    cfg_path.write_text(json.dumps(v2_payload), encoding="utf-8")
    loaded_v2 = load_config(cfg_path)
    assert loaded_v2.config_version == 3
    assert loaded_v2.mode == MODE_DIRECT
    assert loaded_v2.api_key == "sk-v2"
    assert loaded_v2.drama_context == "重启人生"
    assert loaded_v2.window_x == 1798

    # Explicit segment mode and custom VAD values must NOT be overwritten.
    v2_custom = dict(v1_payload, config_version=2, mode="segment", vad_threshold=0.60, silence_duration_ms=700)
    cfg_path.write_text(json.dumps(v2_custom), encoding="utf-8")
    loaded_custom = load_config(cfg_path)
    assert loaded_custom.mode == "segment"
    assert loaded_custom.vad_threshold == 0.60
    assert loaded_custom.silence_duration_ms == 700


def test_extract_keywords_from_drama_context():
    ctx = (
        "剧名：半泽直树\n"
        "角色：半泽直树（银行职员）、大和田晓、渡真利忍\n"
        "关键词：倍返し, 东京中央银行, 半泽直树"
    )
    kws = extract_keywords(ctx)
    assert "半泽直树" in kws
    assert "大和田晓" in kws
    assert "渡真利忍" in kws
    assert "倍返し" in kws
    assert "东京中央银行" in kws
    assert kws.count("半泽直树") == 1


def test_effective_api_key_env_fallback(monkeypatch):
    monkeypatch.setenv("OPENAI_API_KEY", "sk-from-env")
    cfg = AppConfig(api_key="")
    assert cfg.effective_api_key() == "sk-from-env"

    cfg_override = AppConfig(api_key="sk-explicit")
    assert cfg_override.effective_api_key() == "sk-explicit"
