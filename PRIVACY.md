# Privacy Policy / 隐私政策

Last updated / 更新日期：2026-12-26

KumoSub（含浏览器扩展与 Windows 桌面端）坚持 **本地优先、零遥测、无中转服务器** 原则。

## 中文说明

1. **本地存储的数据**
   - 你的 API Key、Base URL、服务商预设、模型选择、字幕样式与剧集上下文仅保存在本机：
     - 浏览器扩展：`chrome.storage.local`
     - 桌面端：`%APPDATA%\KumoSub\config.json`
   - 字幕翻译缓存仅保存在浏览器本地 **IndexedDB**（`kumosub_cache_v1`），可随时在弹窗点击「清缓存」删除。
2. **网络请求去向**
   - KumoSub **不**向 KumoPixel Studio 或任何第三方统计/广告服务器发送数据。
   - 只有当你主动开启翻译、点击「🎙️ 实时听译」或测试连接时，字幕文本（或音频流/本地音轨分片）才会**直接发送至你自己配置的 API 端点**（例如 OpenAI、DeepSeek、阿里云百炼、Google Gemini、本地 Ollama 或自定义 OpenAI 兼容地址）。
3. **浏览器权限说明**
   - `storage`：在本地保存配置与样式偏好。
   - `content_scripts`（仅 `https://*.netflix.com/*` 与 `https://*.youtube.com/*`，`all_frames: false`）：**仅在 Netflix 和 YouTube 顶层页面启动**，识别 `<video>` 播放器与字幕轨道并渲染双语字幕叠层，不注入其他任何网站。
   - `host_permissions`（`<all_urls>`）：仅用于后台 Service Worker 直连字幕 CDN（如 `nflxvideo.net`）及你自行配置的 API 端点（如 OpenAI、DeepSeek、百炼、Gemini、本地 Ollama 或自定义代理地址），避免 CORS 限制；不会收集、上传或出售浏览历史。
   - `tabCapture` & `offscreen`：**仅在你手动点击弹窗中的「🎙️ 实时听译」按钮时触发**，用于捕获当前标签页音频（同时保持正常播放外放）并在浏览器后台实时直连你配置的 OpenAI Realtime 端点生成字幕；**不录音、不落盘保存音频、不自动开启**，关闭标签页或点击停止后立即释放。
4. **本地视频转 SRT**
   - 桌面端使用本机 `ffmpeg` 在系统临时目录提取音轨分片，任务结束或取消后自动清理临时文件，仅在你指定的位置写入 `.srt` 字幕文件。
5. **联系与源码透明**
   - KumoSub 完全开源，源码仓库：`https://github.com/kumopixel-studio/kumosub`。如发现安全或隐私问题，请通过 GitHub Issues 反馈。

---

## English

KumoSub (both the Chrome/Edge extension and the Windows desktop app) is designed to be **local-first, zero-telemetry, and direct-to-provider** with no intermediary backend server.

1. **Local Storage**
   - Your API key, base URL, provider preset, model choice, subtitle styling, and drama context are stored solely on your device:
     - Browser extension: `chrome.storage.local`
     - Desktop app: `%APPDATA%\KumoSub\config.json`
   - Translation cache is stored locally in browser **IndexedDB** (`kumosub_cache_v1`) and can be cleared anytime from the popup.
2. **Network Requests**
   - KumoSub sends **zero** telemetry, analytics, or browsing data to KumoPixel Studio or any third-party tracking server.
   - Subtitle text (or audio streams when you explicitly click Live Listen / run local video-to-SRT) is sent **directly from your device to the API endpoint you configure** (e.g., OpenAI, DeepSeek, Alibaba Cloud Model Studio / DashScope, Google Gemini, local Ollama, or a custom OpenAI-compatible URL).
3. **Browser Permissions**
   - `storage`: save your configuration and style preferences locally.
   - `content_scripts` (`https://*.netflix.com/*` and `https://*.youtube.com/*`, `all_frames: false`): injected **only on top-level Netflix and YouTube pages** to detect `<video>` elements and caption tracks and render the bilingual subtitle overlay. No other websites or embedded iframes are injected.
   - `host_permissions` (`<all_urls>`): used solely by the background service worker to fetch subtitle CDNs (e.g., `nflxvideo.net`) and reach user-configured API endpoints (OpenAI, DeepSeek, Bailian, Gemini, local Ollama, or custom proxies) without CORS errors.
   - `tabCapture` & `offscreen`: activated **only when you manually click "Live Listen" (`🎙️ 实时听译`)** in the popup to stream the active tab's audio (while keeping playback audible) directly to your configured OpenAI Realtime endpoint for uncaptioned videos or foreign-language scenes. Audio is never recorded or saved locally and stops immediately when you click Stop or close the tab.
4. **Local Video-to-SRT**
   - Audio chunks extracted via local `ffmpeg` are placed in a temporary directory and automatically deleted after the job finishes or is cancelled. Only the final `.srt` file is saved locally.
5. **Open Source & Contact**
   - Full source code is publicly auditable at `https://github.com/kumopixel-studio/kumosub`. For privacy or security inquiries, please open a GitHub Issue.
