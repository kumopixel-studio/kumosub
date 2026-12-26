# Changelog

All notable changes to KumoSub are documented in this file.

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
