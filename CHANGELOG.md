# Changelog

All notable changes to KumoSub are documented in this file.

## [1.1.1] - 2026-12-26

### Removed
- Removed the collapsible right-side transcript timeline drawer (`📜 台词`) and the `侧边台词本` popup checkbox from the Chrome/Edge extension to keep the player overlay minimal and uncluttered.

### Changed
- Restored the popup display options row to a clean 3-checkbox single row.
- Refreshed `assets/screenshots/extension-player.png`, `assets/screenshots/extension-popup.png`, and `assets/store/marquee-1280x800.png` without the side panel.

## [1.1.0] - 2026-12-26

### Added
- **Browser Extension (`extension/`)**:
  - **Persistent IndexedDB Translation Cache** (`extension/background/cache_db.js`, `kumosub_cache_v1`, up to 50,000 entries) layered behind the in-memory LRU cache, with automatic in-memory fallback and `GET_CACHE_STATS` / `CLEAR_CACHE`.
  - **Collapsible Right-Side Transcript Timeline Drawer** inside the fullscreen-safe Shadow DOM overlay (`📜 台词` edge tab): frosted dark drawer displaying timestamped original + Chinese cues, active-cue highlight, auto-scroll (pauses 4s on manual scroll), and click-to-seek `<video>`.
  - **Multi-Provider Presets** (`openai`, `deepseek`, `bailian`, `gemini`, `ollama`, `custom`) with editable model `<datalist>` suggestions, zero-key Ollama local mode, and automatic HTTP 400 `response_format` retry fallback.
  - **Per-Episode Token & Cost Estimator** in the popup (`Token` count, estimated USD/CNY cost, cache hit count, and one-click cache clear).
  - **Display Toggle**: new `侧边台词本` checkbox in a clean 2×2 popup layout.
- **Windows Desktop App (`src/kumosub/`)**:
  - **Shared Provider Presets & Pricing Module** (`src/kumosub/providers.py`) wired into `SettingsDialog` and `AppConfig` (`provider`, `offline_asr_model`, `offline_bilingual`, `offline_include_speaker`).
  - **Local Video → Diarized Bilingual `.srt` Generator** (`src/kumosub/offline_srt.py`): `ffmpeg` mono 16kHz MP3 chunk extraction, `gpt-4o-transcribe-diarize` (`diarized_json`) with automatic `whisper-1` fallback, noise filtering, duration clamping, multi-speaker `"- "` prefixing, context-aware JSON batch translation, and cost breakdown.
  - **Drag-and-Drop GUI (`VideoSrtDialog`)** reachable from the overlay hover bar (`🎬 视频SRT`) and system tray (`本地视频生成 SRT...`).
  - **CLI Entrypoint (`kumosub-srt`)** registered in `pyproject.toml`.
- **Productization & Automation**:
  - Bilingual privacy policy ([PRIVACY.md](PRIVACY.md)).
  - Chrome Web Store promo assets (`assets/store/marquee-1280x800.png`, `assets/store/promo-small-440x280.png`) and refreshed v1.1 screenshots (`extension-player.png`, `extension-popup.png`, `desktop-video-srt.png`).
  - GitHub Actions CI (`.github/workflows/ci.yml`: Node 22 extension checks + Windows Python 3.12 pytest) and automated tag release packaging (`.github/workflows/release.yml`).

### Changed
- `translateBatch` now returns `{ translations, usage: { promptTokens, completionTokens, costUsd } }`.
- Cache keys now include provider and source language to prevent cross-provider cache collisions.

## [1.0.0] - 2026-12-26

### Added
- **Chrome / Edge Browser Extension (Manifest V3, zero-build)** in `extension/`:
  - Three-layer subtitle capture: MAIN-world `fetch`/`XHR` interceptor (skips binary media streams), native `<video>.textTracks`, and DOM caption fallback.
  - Format parsers for WebVTT, SRT, Netflix TTML/XML (`ttp:tickRate` + Japanese `<rt>`/`tts:ruby="text"` furigana stripping), YouTube `json3`, and Bilibili BCC JSON.
  - `TimelineStore` with segmented HLS merging, deduplication, overlapping multi-speaker support, and seek-aware look-ahead batch pre-translation (`20` cues per request with 6–8 context lines).
  - Fullscreen-safe Shadow DOM bilingual overlay with configurable font size, bottom offset, backdrop opacity, source-language selector, live slider updates, and native caption hiding.
  - Local `.srt` / `.vtt` / `.ttml` subtitle file import for raw sites without CC tracks, plus one-click `.srt` bilingual / Chinese-only export.
  - Automatic track-switch detection (prevents mixing languages when changing CC tracks), retry backoff cooldown on API errors, `ResizeObserver` video tracking, and smart `all_frames` iframe reply priority.
  - Pure JS test suite (`extension/tests/parsers.test.mjs`).
- **Windows Desktop Real-Time Subtitle App (Python 3.12 + PySide6)** in `src/kumosub/`:
  - WASAPI Loopback capture via `PyAudioWPatch` (20ms buffers, max 12-frame queue, zero virtual audio cable needed).
  - Four switchable modes: **听音精译** (`gpt-realtime-2.1-mini` / `gpt-realtime-2.1`), **流式精翻** (`gpt-live-transcribe` / `gpt-realtime-whisper` + `gpt-5.4-mini` / `gpt-5.4`), **纯速记同传** (`gpt-realtime-translate`), and **省钱精翻** (`gpt-transcribe`).
  - Zero connect-backlog WebSocket handling, `silero-vad-lite` local VAD (no PyTorch), global hotkeys (`Ctrl+Alt+S/L/B`), Win32 click-through (`WS_EX_TRANSPARENT`), system tray, and SRT export.
- **Brand Visuals & Release Assets**:
  - Custom KumoSub icon (`16x16`, `48x48`, `128x128`), hero banner, high-DPI extension & desktop screenshots, and downloadable `kumosub-extension-v1.0.0.zip`.
