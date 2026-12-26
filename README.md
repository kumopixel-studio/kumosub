<div align="center">

<img src="assets/banner.png" alt="KumoSub — Zero-Latency Bilingual Subtitles" width="100%" />

<br />

# KumoSub

**0 延迟追剧双语字幕工具套件 · 浏览器插件（Manifest V3）+ Windows 桌面悬浮窗 + 本地视频一键生成 SRT**

[![CI](https://github.com/kumopixel-studio/kumosub/actions/workflows/ci.yml/badge.svg)](https://github.com/kumopixel-studio/kumosub/actions/workflows/ci.yml)
[![Version](https://img.shields.io/badge/version-v1.1.0-18B8C9?style=flat-square)](https://github.com/kumopixel-studio/kumosub/releases/tag/v1.1.0)
[![Extension](https://img.shields.io/badge/Chrome%20%2F%20Edge-Manifest%20V3-2D5BFF?style=flat-square)](extension/)
[![Desktop](https://img.shields.io/badge/Windows-Python%203.12%20%2B%20PySide6-3B82F6?style=flat-square)](src/kumosub/)
[![License](https://img.shields.io/badge/license-MIT-3AD17F?style=flat-square)](LICENSE)

</div>

---

KumoSub 包含三大核心能力，覆盖追剧、生肉视频与实时直播场景：

1. **Chrome / Edge 浏览器插件（强烈推荐 · 追剧 0 延迟对齐嘴型）** — 位于 [`extension/`](extension/)
2. **Windows 桌面本地视频一键生成双语 `.srt`（区分说话人 · GUI + CLI）** — `kumosub-srt` / 悬浮窗 `🎬 视频SRT`
3. **Windows 桌面实时悬浮窗应用（适合单人网课、播客、会议或无字幕直播）** — 位于 [`src/kumosub/`](src/kumosub/)

> **为什么看多人快节奏日剧推荐浏览器插件？**
> 抓系统声音实时听译受限于物理因果律 + 日语动词在句尾，永远慢画面 1~3 秒，一到多人抢话就会“张冠李戴”。而浏览器插件直接**预读网页现成的日语 CC 字幕轨道**（或挂载本地 `.srt` / `.vtt`），提前 20~40 句批量精译成地道中国口语再贴回播放器——**0.00 秒严丝合缝对齐画面、分得清多说话人、并支持 IndexedDB 持久化缓存与侧边台词本点哪跳哪**。

---

## 📸 界面预览

### 浏览器插件 · 0 延迟双语字幕叠层 + 侧边台词时间轴
<p align="center">
  <img src="assets/screenshots/extension-player.png" alt="KumoSub Chrome/Edge Extension Player Overlay and Side Timeline" width="100%" />
</p>

### 插件弹窗（多服务商预设 + 费用统计）& 桌面端工具
<table>
  <tr>
    <td align="center" width="38%">
      <img src="assets/screenshots/extension-popup.png" alt="KumoSub Extension Popup v1.1" width="315" /><br />
      <sub>Chrome / Edge 弹窗（服务商预设、Token 费用条、侧边台词本）</sub>
    </td>
    <td align="center" width="62%">
      <img src="assets/screenshots/desktop-video-srt.png" alt="KumoSub Local Video to SRT Dialog" width="100%" /><br />
      <sub>本地视频一键生成区分说话人的双语 SRT（拖拽导入 + 费用估算）</sub><br /><br />
      <img src="assets/screenshots/desktop-overlay.png" alt="KumoSub Desktop Overlay" width="96%" /><br />
      <sub>Windows 桌面实时双语悬浮窗（四模式切换 + 鼠标穿透）</sub>
    </td>
  </tr>
</table>

---

## 🌐 多服务商预设（插件 & 桌面端通用）

| 预设 | Base URL | 默认模型 | 说明 |
| :--- | :--- | :--- | :--- |
| **OpenAI** | `https://api.openai.com/v1` | `gpt-5.4-mini` | 推荐，`gpt-5.4*` 自动启用 `reasoning_effort="none"` 消除思考延迟 |
| **DeepSeek** | `https://api.deepseek.com/v1` | `deepseek-chat` | 性价比高，中文口语自然 |
| **阿里云百炼 (Qwen)** | `https://dashscope.aliyuncs.com/compatible-mode/v1` | `qwen-plus` | 国内直连低延迟，支持 `qwen-turbo` / `qwen-max` |
| **Google Gemini** | `https://generativelanguage.googleapis.com/v1beta/openai` | `gemini-2.5-flash` | OpenAI 兼容接口，支持 `gemini-2.5-pro` |
| **本地 Ollama** | `http://127.0.0.1:11434/v1` | `qwen2.5:14b` | 无需 API Key，零费用离线运行 |
| **自定义 OpenAI 兼容** | 自由填写 | 自由填写 | 若端点不支持 `response_format` 会自动重试兼容模式 |

---

## 🌟 方案一：Chrome / Edge 浏览器插件（追剧首选）

### 核心特性

- **三层字幕捕获 + 本地挂载**：无感拦截 WebVTT、Netflix TTML/XML（支持 `ttp:tickRate` 与振假名 `<rt>` / `tts:ruby="text"` 剥离）、YouTube `json3`、Bilibili BCC JSON 与分段 HLS 字幕；也支持导入本地 `.srt` / `.vtt` 与一键导出双语 `.srt`。
- **IndexedDB 持久化缓存（`kumosub_cache_v1`）**：内存 LRU + 本地 IndexedDB（上限 50,000 句），二刷/刷新零重复扣费；弹窗实时显示本集 **Token 用量、预估费用（USD/CNY）与缓存命中数**，支持一键「清缓存」。
- **可折叠右侧台词时间轴（`📜 台词`）**：Shadow DOM 毛玻璃抽屉，高亮当前播放台词并自动滚动（手动滚动暂停 4s），**点击任意一句直接跳转 `<video>` 进度**。
- **提前批量精译（Look-Ahead）**：按 `video.currentTime` 提前批量精译接下来 20 句（附带前 6~8 句上下文与剧集背景），拖动进度条立刻优先翻译新画面；内置反硬翻译口语对照示例，保留多说话人 `- ` 换行分隔。
- **全屏无忧 & 稳健细节**：自动识别 CC 语言轨道切换防混语、API 错误 6s 冷却退避、`ResizeObserver` 视频追踪、嵌入播放器 `iframe` 智能响应优先级、拖动滑块实时生效。
- **隐私友好**：详见 [PRIVACY.md](PRIVACY.md)——零遥测、无中转服务器，API Key 仅存储在本地。

### 安装方式（无需打包 / 无需 `npm install`）

- **方式 A（推荐）**：前往 [GitHub Releases v1.1.0](https://github.com/kumopixel-studio/kumosub/releases/tag/v1.1.0) 下载 `kumosub-extension-v1.1.0.zip` 并解压。
- **方式 B**：克隆本仓库，直接使用 `extension/` 目录。

然后：
1. 打开 Chrome `chrome://extensions` 或 Edge `edge://extensions`，开启右上角 **开发者模式**。
2. 点击 **加载已解压的扩展程序**，选择解压后的文件夹（或本仓库的 `extension/`）。
3. 点击工具栏的 KumoSub 图标，选择服务商预设并填入 API Key（Ollama 本地模式可留空），点击 **保存并应用**。
4. 打开带外语 CC 字幕的视频网页（Netflix / YouTube / TVer / ABEMA / Prime Video / B站等），**开启网页自带字幕**并刷新即可观看！

---

## 🎬 方案二：本地视频一键生成双语 SRT（桌面端 + CLI）

需要本机安装 `ffmpeg`（例如 `winget install Gyan.FFmpeg`）。支持 `.mp4/.mkv/.mov/.avi/.webm/.mp3/.wav/.m4a`：
- **GUI**：启动桌面端后点击悬浮窗工具栏 **🎬 视频SRT**（或托盘 → **本地视频生成 SRT...**），拖入视频即可一键提取音轨、区分说话人（`gpt-4o-transcribe-diarize`，若接口不支持则自动回退 `whisper-1`）、按上下文批量精译并导出双语 `.srt`。
- **CLI**：
  ```powershell
  uv run kumosub-srt "D:\Dramas\EP01.mp4" --source-lang ja --context "剧名：重启人生"
  # 常用参数：-o 输出路径 / --provider / --asr-model / --translate-model / --zh-only / --no-speaker
  ```

---

## 🖥️ 方案三：Windows 桌面实时悬浮窗

适合 **单人播客、公开课、发布会、会议、或无法获取字幕轨的直播**。基于 `PyAudioWPatch` WASAPI Loopback 捕获系统声音（免虚拟声卡），内置四种模式：

| 模式 | 核心模型 | 特点 |
| :--- | :--- | :--- |
| **听音精译（默认）** | `gpt-realtime-2.1-mini` / `gpt-realtime-2.1` | 单跳听声直出地道中文口语，零连接积压 |
| **流式精翻** | `gpt-live-transcribe` / `gpt-realtime-whisper` + `gpt-5.4-mini` | 10 句上下文纠错 + 160ms 空闲预译 + 标点快提交 |
| **纯速记同传** | `gpt-realtime-translate` | 原生连续流同传（偏直译） |
| **省钱精翻（分句）** | `gpt-transcribe` + `gpt-5.4-mini` | 成本最低，兼容纯 HTTP 代理 |

```powershell
uv sync
uv run kumosub
```

或双击根目录的 `start.bat`。全局快捷键：`Ctrl+Alt+S` 开始/暂停、`Ctrl+Alt+L` 鼠标穿透、`Ctrl+Alt+B` 双语/仅中文。

---

## 🛠️ 运行自动化测试

```powershell
# 浏览器插件测试（解析器、TimelineStore、SRT 导出、多服务商、费用估算、缓存）
node --test extension/tests/parsers.test.mjs

# 桌面端 Python 测试（含本地视频转 SRT 与自动回退 mock 测试）
uv run pytest -v
```

### 目录结构

```text
assets/
├── banner.png / logo.png
├── store/                       # Chrome Web Store 宣传图 (1280×800 / 440×280)
└── screenshots/                 # 插件、侧边台词本与桌面端高分截图
extension/                       # Chrome / Edge MV3 零构建插件 (v1.1.0)
├── background/
│   ├── cache_db.js              # IndexedDB 持久化缓存 (50,000 条 + 内存回退)
│   ├── translator_core.js       # 多服务商预设、费用估算与批量 JSON 精译
│   └── service_worker.js        # 分层缓存与 CORS-free API 调度
├── content/                     # page_hook.js / parsers.js / content.js (含侧边台词时间轴)
├── popup/                       # 深色设置弹窗（服务商预设、费用统计、清缓存、侧边台词本）
└── tests/parsers.test.mjs       # Node 内置测试
src/kumosub/                     # Windows PySide6 桌面端 + 本地视频转 SRT (v1.1.0)
├── providers.py                 # 服务商预设与 Token / 音频费用估算
├── offline_srt.py               # ffmpeg 分片、说话人转写与批量精译
├── cli_srt.py                   # kumosub-srt CLI
└── ui/video_srt_dialog.py       # 拖拽式视频转 SRT 对话框
tests/                           # pytest 单元测试
.github/workflows/               # ci.yml & release.yml 自动化流水线
```

隐私政策见 [PRIVACY.md](PRIVACY.md)，变更日志见 [CHANGELOG.md](CHANGELOG.md)。

## License

MIT License © 2026 KumoPixel Studio
