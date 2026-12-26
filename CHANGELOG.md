# Changelog

All notable changes to KumoSub are documented in this file.

## [1.4.3] - 2026-12-26

### Changed
- **Restricted Extension Injection Strictly to Netflix & YouTube**:
  - Updated `extension/manifest.json` `content_scripts` to match only `https://*.netflix.com/*` and `https://*.youtube.com/*` with `all_frames: false` (no scripts run on any other site or embedded iframe).
  - Kept `host_permissions: ["<all_urls>"]` solely so the background service worker can reach user-configured API endpoints and subtitle CDNs without CORS errors.
  - Added `isSupportedSite` defense-in-depth guards at the top of `page_hook.js` and `content.js`, plus popup status messaging (`仅在 Netflix 和 YouTube 生效（当前网站未启动）`) and a live-listen host check in `popup.js`.
  - Updated `PRIVACY.md` and `README.md` to document the scoped injection policy.

## [1.4.2] - 2026-12-26

### Fixed
- **Fixed Missing Chinese Translations While Original Subtitles Stay Visible**:
  - **No More Manifest Reload Wipes**: Computed a stable `trackKey` fallback (`language|rawTrackType|profile`) when Netflix `trackId` is empty, and added `isSameTimelineCues` so matching Netflix/YouTube manifest refreshes preserve all already-translated Chinese cues instead of calling `resetTimeline()`.
  - **No More Single-Slot Deadlocks or Stalled Requests**: Added 20-second `AbortController` timeouts per attempt in `translateBatch`, 26-second `sendRuntimeWithTimeout` guarding MV3 service worker sleep, `timelineEpoch` stale-response isolation, seek preemption (`±15s`) so jumping forward never waits behind an old far-away batch, and per-cue retry limits (`cueAttempts >= 2`).
  - **Resilient JSON Parsing & Truncated-JSON Salvage**: Extended `parseBatchTranslationResponse` to accept alternate wrappers (`items`/`results`/`data`/`subtitles`/`output`), nested `translations` maps, alternate ID/text fields (`id`/`index`, `text`/`zh`/`translation`/`target`), and regex salvage of complete entries from truncated responses.
  - **Bound `fetch`, Non-Empty Cache Read Guard & Visible Error Toasts**: Passed bound `(u, init) => fetch(u, init)` in `service_worker.js`, ignored empty cached strings, surfaced throttled on-screen error toasts (including missing API key warning), and relaxed `shouldStartTranslatingVideo` dimensions for narrow portrait Shorts (`280×500`).

## [1.4.1] - 2026-12-26

### Fixed
- **Eliminated Intrusive Dashes (`——`, `—`, `–`, `―`, `─`, `--`, `- `) From Netflix & Translated Subtitles**:
  - Added `cleanSubtitleDashes` (`extension/content/parsers.js`) and `cleanTranslatedDashes` (`extension/background/translator_core.js`) to strip leading/trailing dialogue and em dashes (including Japanese `―` U+2015 and box-drawing `─` U+2500) and cleanly replace mid-sentence dashes (comma in CJK, empty next to punctuation, space in Latin) while preserving negative numbers (`-5℃`) and hyphenated words (`Wi-Fi`, `F-22`, `well-known`).
  - Kept genuine multi-speaker cues cleanly separated across two lines without leading `- ` prefixes (tracking `hadLeadingDash` in `parseTTML` and `sourceItems` multiline flags in `parseBatchTranslationResponse`), while unwrapping single-speaker continuations starting line 1 with `--` / `—`.
  - Updated batch, realtime, and desktop fansub prompts (`translator_core.js`, `src/kumosub/engines/translator.py`) to explicitly ban dashes and leading `- `.
- **Context- & Scene-Aware Sequential Translation Overhaul**:
  - Switched scheduler concurrency from `2` to **`1`** (`extension/content/content.js`) so every batch receives completed `t` translations from prior batches in `context`, ensuring consistent terminology, character names, pronouns, and tone.
  - Upgraded `TimelineStore.pickNextBatch` (`parsers.js`) with bidirectional context (`contextSize: 12` before + `afterSize: 4` read-only look-ahead), sentence-boundary alignment (`alignSentence: true`, extends up to `+3` cues across `<= 2.0s` gaps), pause-gap markers (`g >= 3s` for scene shifts), and read-only `scene` media title detection (Netflix/YouTube DOM without mutating `dramaContext`).
  - Scoped IndexedDB cache keys (`v5|`) by `mediaKey` + `prevSig` + `text` + `nextSig` so polysemous short lines never poison different scenes, and sent contiguous `firstMiss..lastMiss` slices in `service_worker.js` so cached hits never leave Swiss-cheese dialogue gaps.
  - Raised `max_completion_tokens` from `2048` to `3072` and strengthened scene/tone/pronoun coherence instructions in `buildBatchSystemPrompt`.

## [1.4.0] - 2026-12-26

### Added
- **YouTube Display & Capture Deep Optimization (`youtube_direct` + ASR Cleanup)**:
  - Overhauled `parseYouTubeJson3` in `extension/content/parsers.js` to detect auto-generated rolling ASR tracks (`aAppend` / `tOffsetMs`), fold `wWinId` window continuations, clamp overlapping `dDurationMs` durations so rolling lines never stack into duplicates, and merge choppy consecutive fragments (`<= 350ms` gap) into natural single-line phrases.
  - Added `extractYouTubeVideoId`, `extractYouTubeCaptionTracks`, and `selectBestYouTubeTrack` plus a YouTube-only MAIN-world player bridge (`page_hook.js`) with PO-token (`pot`) caching and organic track activation fallback (`KUMOSUB_YOUTUBE_ACTIVATE_TRACK`) when direct `timedtext` fetches return empty `200`.
  - Added YouTube ad auto-hide (`.ad-showing` / `.ad-interrupting`), Miniplayer hiding (`ytd-miniplayer[active]`), dynamic `.ytp-chrome-bottom` avoidance (respects `.ytp-autohide`), same-video timestamp-seek safety (`&t=`), and `yt-navigate-finish` SPA syncing.
  - Added YouTube Shorts support: active-reel targeting (`ytd-reel-video-renderer[is-active] video`), visible viewport intersection scoring in `findBestVideo`, portrait typography/safe-zone metrics in `computeResponsiveSubtitleMetrics(h, w)` (`maxWidthPct: 88`, `centerOffsetPct: 24`), and Shorts overlay avoidance.
  - Ignored YouTube auto-translated Chinese `tlang=zh*` responses when non-Chinese tracks exist, and added `YouTube直连` + `· 自动` ASR badge to the popup status bar.

## [1.3.0] - 2026-12-26

### Added
- **Netflix Deep Optimization Suite (`netflix_manifest` Direct Mode)**:
  - Added a lightweight Netflix-only `JSON.parse` manifest hook and Cadmium player bridge (`getTimedTextTrack` / `getAudioTrack`) in `extension/content/page_hook.js`, keeping existing `fetch` / `XHR` sniffing as fallback.
  - Added pure manifest parsing and smart track selection (`extractNetflixWatchId`, `extractNetflixManifestTracks`, `selectBestNetflixTrack`) in `extension/content/parsers.js`: prioritizes `imsc1.1` > `dfxp-ls-sdh` > `simplesdh` > `webvtt-lssdh-ios8`, filters out forced-narrative / `isNoneTrack`, prefers non-SDH `SUBTITLES` over `CLOSEDCAPTIONS`, and automatically selects the original-audio subtitle track when Netflix captions are OFF or set to Chinese.
  - Added CORS-free `FETCH_SUBTITLE_URL` handler in `extension/background/service_worker.js` to download full signed Netflix subtitle tracks immediately without waiting for chunked sniffs.
- **IMSC 1.1 `<styling>` Ruby Reference Stripping**:
  - Added `extractRubyTextStyleIds` and balanced `stripRubyStyleSpans` in `parseTTML` to strip Japanese furigana referenced via `<style xml:id="..." tts:ruby="text"/>` (including inherited style chains and nested spans).
- **Dynamic Control-Bar Avoidance, Post-Play Guard, 60fps Sync & Fast-Seek Micro-Batch**:
  - Added `computeOverlayBottomPx` + throttled `MutationObserver` on `[data-uia="watch-video--bottom-controls-container"]` with smooth `transition: bottom 0.16s ease-out` so dual-layer subtitles lift cleanly whenever Netflix bottom controls appear.
  - Added Post-Play minimized-player hiding (`isNetflixMinimizedPostPlay`), episode-switch manifest reset/re-sync, expanded `NATIVE_HIDE_CSS` (`.player-timedtext-text-container`, `svg`, `img`), 60fps `requestAnimationFrame` active playback sync, and fast-seek micro-batching (`batchSize: 4` when cues inside `[t-1, t+6]` are untranslated).
  - Updated popup status display to show `奈飞直连` and active track language (e.g. `(ja)`).

## [1.2.5] - 2026-12-26

### Fixed
- **Prevented Single-Speaker Subtitles From Splitting Into Two Stacked Layers**:
  - Added `normalizeSingleSpeakerLineBreaks` in `extension/content/parsers.js` (invoked by `stripRubyAndTags` and same-timestamp TTML merges) to unwrap `<br/>` line wraps into one clean sentence while preserving genuine `- ` multi-speaker dialogue breaks.
  - Added `collapseSingleSpeakerNewlines` inside `stripTranslatedSpeakerPrefix` (`extension/background/translator_core.js`) so single-speaker Chinese lines never render split across two layers even if a model emits `\n`.
- **Restored Missing Translation Details & Narrowed Speaker Colon Stripping**:
  - Upgraded batch, realtime, and desktop fansub prompts (`translator_core.js`, `src/kumosub/engines/translator.py`, `src/kumosub/offline_srt.py`) to require faithful, complete translation of every word, proper noun, number, and wordplay (removed hard `4~20` / `4~22` / `4~24` truncation pressure and narrowed empty-string output strictly to music/SFX/foreign-language placeholders).
  - Reduced batch size from `20` to `12`, stopped caching empty `""` translations in `service_worker.js`, and bumped IndexedDB cache key prefix to `v4|`.
  - Tightened colon speaker-label stripping (`stripSingleLineSpeakerLabel` / `stripTranslatedSpeakerPrefix`) to skip clause prefixes containing grammar particles (`原因很简单：`, `只有一个办法：`, `我跟你说：`, etc.) while still stripping names like `麻美：`, `托尼·斯塔克：`, and `JOHN:`.
- **Refined Cinema Sizing, Anti-Clipping & Track/Overlay Hygiene**:
  - Tuned `computeResponsiveSubtitleMetrics` to balanced cinema proportions (`360p -> 18px`, `720p -> 22px`, `1080p -> 33px`, `1440p -> 36px`, `maxWidthPct: 84`, `centerOffsetPct: 20`) with crisp `line-height: 1.28`.
  - Added a bottom-edge anti-clipping guard in `content.js` so wrapped lines never clip beneath the video frame, removed stale `#kumosub-ext-overlay` nodes on mount, added `[data-uia="player-timedtext"]` to `NATIVE_HIDE_CSS`, and improved track-switch resets (`texttrack -> network`, query-param track IDs, `cues.length >= 5 && span > 15`).

## [1.2.4] - 2026-12-26

### Added
- **True Center-Seam Dual-Layer Anchor & Live Position Slider**:
  - Anchored bilingual subtitles around a zero-height vertical **center seam** (`centerOffsetPct: 20`, setting key `subtitleCenterPct`, range `8%–45%` from the video bottom) so the top layer grows upward above the seam and the bottom layer grows downward below the seam without shifting or clipping; in single-language mode, Line 1 centers on the seam.
  - Added a single live-updating **`字幕中心位置（距底 20%）`** slider in the popup (`extension/popup/popup.{html,css,js}`) with click-value-to-reset to `20%`, while keeping font sizing automatic and the video overlay 100% click-through (`pointer-events: none`).

### Changed
- Covered the full video rect with `.ks-wrap` (`overflow: hidden`) and moved `.ks-toast` to the top center of the player (`top: 18px`) so status toasts never collide with subtitles.
- Refreshed `extension-player.png` and `extension-popup.png`.

## [1.2.3] - 2026-12-26

### Changed
- **Automatic Responsive Sizing & Fixed Cinema Placement**:
  - Added `computeResponsiveSubtitleMetrics(videoHeight)` in `extension/content/parsers.js` so font sizes, line gap, letter spacing, and stroke thickness automatically adapt to windowed/fullscreen playback heights (`360p -> 20px`, `720p -> 27px`, `1080p -> 41px`, `1440p -> 46px`) at a fixed `6%` bottom baseline (`76%` width).
  - Removed the hover quick-adjust toolbar and vertical drag handler from the video overlay (`pointer-events: none` throughout so clicks never conflict with Netflix).
  - Streamlined the popup back to a clean single-screen layout with zero tabs and zero size/position sliders (keeps the 4 style presets, 3 display toggles, live audio listen, provider config, drama context, and SRT import/export).

### Fixed
- **Suppressed `[speaking ...]` / `（日语对白）` / `（外语对白）` Placeholders Completely**:
  - Expanded `isForeignLanguagePlaceholder` to cover `[speaking in ...]`, `[continues in ...]`, `[talking in ...]`, `[chatting in ...]`, `[dialogue in ...]`, `（外语对白）`, `（用日语说）`, `（日语）`, `[外语]`, etc.
  - Skipped placeholder cues locally before calling the translation API (never wastes tokens) and hid them during playback unless live audio listen is actively producing real dialogue.
  - Updated `stripTranslatedSpeakerPrefix` and `buildBatchSystemPrompt` to drop any foreign-language placeholder outputs and bumped IndexedDB cache key namespace to `v3|`.

## [1.2.2] - 2026-12-26

### Fixed
- **Eliminated Stray Speaker-Name Prefixes in Subtitles**:
  - Added `stripSdhSpeakerLabels` in `extension/content/parsers.js` (invoked via `stripRubyAndTags`) to remove SDH labels like `JOHN:`, `- DR. SMITH:`, `[John]`, `（麻美）`, and `麻美：` while preserving standalone foreign-language placeholders (`[speaking Japanese]`), timestamps (`12:30`), and normal phrases.
  - Added `stripTranslatedSpeakerPrefix` in `extension/background/translator_core.js` (applied inside `parseBatchTranslationResponse` and `offscreen/offscreen.js`) to sanitize stray character/role prefixes while preserving standalone `（日语对白）` and Chinese phrases (`比如：`, `问题是：`, `12:30见`).
  - Strengthened batch, realtime, and desktop fansub prompts (`translator_core.js`, `src/kumosub/engines/translator.py`, `src/kumosub/offline_srt.py`) to explicitly ban outputting speaker names.
  - Bumped IndexedDB cache key prefix to `v2|` so older speaker-prefixed cached lines are bypassed automatically.

## [1.2.1] - 2026-12-26

### Fixed
- **Zero Vertical Jumping Between 1-Line and Multi-Line Subtitles**:
  - Replaced single bottom-aligned flex stack with a **Fixed-Seam Dual-Slot Anchor** (`.ks-slot-top` anchored above the seam, `.ks-slot-bottom` reserving a stable 2-line height below the seam so Line 1 never bounces up or down when lines wrap or translations arrive).
  - Took `.ks-toast` and `.ks-hover-bar` out of normal flex flow (`position: absolute`) and removed `text-wrap: balance` premature line splits.
- **Eliminated Subtitle Crowding, Outline Clumping & Duplicate Piling**:
  - Merged consecutive same-timestamp TTML `<p>` nodes (`±0.05s`) and dropped shadow duplicates in `parsers.js`.
  - Added fuzzy near-duplicate filtering (`±0.8s`) in `TimelineStore.addCues` and capped simultaneous active cues to max `2` in `content.js` (plus identical Chinese translation deduplication).
  - Removed the `×2` CSS stroke multiplier; switched to thin proportional outer stroke (`1.0px` Chinese / `0.65px` original), layered soft cinema drop shadows, airy `line-height` (`1.50` / `1.46`), `font-weight: 600`, `letter-spacing: 1.5px`, and snug per-line rounded pills when backdrop is enabled (`毛玻璃胶囊` / `Netflix黑底`).

### Changed
- Added **字间距** slider (`0–4px`) and replaced the time-offset range slider with precise `±0.5s / ±0.1s` stepper buttons (click value to reset) in the popup.
- Refreshed `extension-player.png` and `extension-popup.png`.

## [1.2.0] - 2026-12-26

### Added
- **Smart Netflix Preview Guard & Bounded 3-Minute Look-Ahead**:
  - Added `isPreviewPage`, `shouldStartTranslatingVideo`, and `isForeignLanguagePlaceholder` in `extension/content/parsers.js`.
  - Automatically stays silent on Netflix browse/hover preview pages (`/browse`, `/title/...`, etc.) and only activates on `/watch/` after playback starts.
  - Capped look-ahead batch pre-translation to 180 seconds ahead (`lookAheadSec = 180`) to avoid burning tokens on previews or unwatched endings; seeking translates the new window immediately.
- **Improved Netflix TTML Interception & Optional Tab Audio Live Listen (`🎙️ 实时听译`)**:
  - Enhanced `page_hook.js` to probe small `nflxvideo.net` text/octet-stream responses (checking the first 32 bytes for `<` or `WEBVTT` before decoding).
  - Added MV3 `tabCapture` + `offscreen` (`extension/offscreen/{offscreen.html,offscreen.js,pcm_processor.js}`) live audio translation using OpenAI Realtime API (`gpt-realtime-2.1-mini`), keeping tab playback audible and automatically overlaying live Chinese subtitles when a video has no captions or hits `[speaking Japanese]` / `[in Spanish]` placeholders.
  - Added mixed-language `auto` prompt guidance and concise foreign-language placeholder localization in `translator_core.js`.
- **Cinema-Grade Subtitle Rendering & Live Adjustment**:
  - Four one-click style presets: **影院描边** (`cinema`, default borderless outer stroke), **经典黄字** (`classic`), **极简毛玻璃** (`glass`), and **深色底框** (`box`).
  - Uses `paint-order: stroke fill`, balanced line wrapping (`text-wrap: balance`), customizable font sizes, colors, source opacity, stroke width, line gap, max width, backdrop opacity, and subtitle time offset (`-5.0s ~ +5.0s`).
  - Added fullscreen-safe hover quick-adjust pill (`A-` / `A+` / `样式` / `双语` / `⏹ 停听译`) and vertical drag-to-reposition directly on the subtitle overlay without pausing playback.
  - Redesigned the popup into a compact 2-tab layout (**字幕样式** with live miniature preview + **模型配置**), auto-opening `模型配置` when no API key is configured.

### Changed
- Added `tabCapture` and `offscreen` permissions to `extension/manifest.json` and documented them in [PRIVACY.md](PRIVACY.md).
- Default `sourceLanguage` changed to `"auto"` (mixed multi-language dialogue) and default style switched to borderless `cinema` preset.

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
