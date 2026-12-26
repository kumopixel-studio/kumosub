"""Tests for AppConfig persistence, resilience, and API key env fallback."""

from pathlib import Path

from kumosub.config import AppConfig, load_config, save_config


def test_config_roundtrip_and_unknown_keys(tmp_path: Path):
    cfg_path = tmp_path / "config.json"
    cfg = AppConfig(
        api_key="sk-demo",
        mode="segment",
        translate_model="gpt-5.4-nano",
        drama_context="半泽直树",
        bilingual=False,
        zh_font_size=30,
        window_x=120,
        window_y=840,
    )
    save_config(cfg, cfg_path)
    loaded = load_config(cfg_path)
    assert loaded.api_key == "sk-demo"
    assert loaded.mode == "segment"
    assert loaded.translate_model == "gpt-5.4-nano"
    assert loaded.drama_context == "半泽直树"
    assert loaded.bilingual is False
    assert loaded.zh_font_size == 30
    assert loaded.window_x == 120
    assert loaded.window_y == 840

    # Inject unknown key and verify load succeeds cleanly.
    raw = cfg_path.read_text(encoding="utf-8")
    cfg_path.write_text(raw[:-2] + ',\n  "legacy_removed_key": true\n}\n', encoding="utf-8")
    loaded2 = load_config(cfg_path)
    assert loaded2.api_key == "sk-demo"


def test_effective_api_key_env_fallback(monkeypatch):
    monkeypatch.setenv("OPENAI_API_KEY", "sk-from-env")
    cfg = AppConfig(api_key="")
    assert cfg.effective_api_key() == "sk-from-env"

    cfg_override = AppConfig(api_key="sk-explicit")
    assert cfg_override.effective_api_key() == "sk-explicit"
