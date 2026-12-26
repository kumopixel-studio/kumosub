<div align="center">

<img src="assets/banner.png" alt="KumoSub — Zero-Latency Bilingual Subtitles" width="100%" />

<br />

# KumoSub

**0 延迟追剧双语字幕工具套件 · 浏览器插件（Manifest V3）+ Windows 桌面悬浮窗 + 本地视频一键生成 SRT**

[![CI](https://github.com/kumopixel-studio/kumosub/actions/workflows/ci.yml/badge.svg)](https://github.com/kumopixel-studio/kumosub/actions/workflows/ci.yml)
[![Version](https://img.shields.io/badge/version-v1.4.2-18B8C9?style=flat-square)](https://github.com/kumopixel-studio/kumosub/releases/tag/v1.4.2)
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
> 抓系统声音实时听译受限于物理因果律 + 日语动词在句尾，永远慢画面 1~3 秒，一到多人抢话就会“张冠李戴”。而浏览器插件直接**预读网页现成的 CC 字幕轨道**（或挂载本地 `.srt` / `.vtt`），只预译播放位置前方 3 分钟并贴回**影院级无底框描边双语字幕**——**0.00 秒严丝合缝对齐画面**；遇到个别无字幕或 `[speaking Japanese]` 外语片段时，还可手动一键开启 **🎙️ 实时听译** 补位。

---

## 📸 界面预览

### 浏览器插件 · 影院级自适应无底框描边双语字幕
<p align="center">
  <img src="assets/screenshots/extension-player.png" alt="KumoSub Chrome/Edge Extension Cinema Subtitle Overlay" width="100%" />
</p>

### 插件弹窗（极简单屏 + 4 套预设 + 实时听译）& 桌面端工具
<table>
  <tr>
    <td align="center" width="38%">
      <img src="assets/screenshots/extension-popup.png" alt="KumoSub Extension Popup v1.4.2" width="315" /><br />
      <sub>Chrome / Edge 极简弹窗（自动字号、字幕中心位置滑块、4 套预设、🎙️ 实时听译）</sub>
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

- **Netflix 深度专项优化（直连 Manifest + 自动选最佳原声轨）**：通过轻量 `JSON.parse` 与 Cadmium 播放器桥接直接读取 `timedtexttracks`（优先 `imsc1.1` > `dfxp-ls-sdh`），**即使奈飞关掉字幕或默认选中中文也能自动下载完整原声非 SDH 字幕轨**；同时自动避开 `forced narrative` 干扰、在切集时即时重置同步、在 Post-Play 缩小窗口自动隐藏叠层。
- **动态避让底部控制栏 & 60fps 帧同步**：监听 Netflix `[data-uia="watch-video--bottom-controls-container"]` 显隐状态并平滑抬升双层字幕；播放时采用 `requestAnimationFrame` 帧级同步，拖动进度条触发 `4` 句微批极速首屏翻译，随后切回 `12` 句限窗预译前方 3 分钟。
- **IMSC 1.1 `<styling>` 振假名精准剥离**：解析 TTML `<style xml:id="..." tts:ruby="text"/>` 与继承链，彻底去掉日文注音假名而不破坏汉字正文。
- **YouTube 深度专项优化（ASR 去重合并 + PO Token 兼容 + Shorts 竖屏适配）**：重构 `parseYouTubeJson3` 处理自动字幕 `wWinId`/`aAppend` 续写、截断滚动重叠并合并碎句；支持直连字幕轨及 PO Token 失效自动唤起原生轨捕获；广告播放与 Miniplayer 自动隐藏、动态避让 `.ytp-chrome-bottom` 控制栏（遵循 `ytp-autohide`）、同视频跳时间戳不重置，并为 Shorts 竖屏提供安全区与当前激活视频锁定。
- **影院级自适应排版 & 双层中心接缝锚点**：字号、行距、字间距与描边按视频高度自动计算（`720p -> 22px`、`1080p -> 33px`，`line-height: 1.28`，带底部防裁切保护），双语叠层围绕可调的**垂直中心线**对称展开；弹窗仅保留一枚实时滑块 **`字幕中心位置`**（默认距底 `20%`，范围 `8%–45%`，点击数字一键恢复默认），全程鼠标穿透不挡播放器操作；内置 **影院描边 / 经典黄字 / 毛玻璃胶囊 / Netflix黑底** 四档一键预设。
- **单人自动单行、零破折号、忠实不漏译 & 去人名**：自动合并 Netflix 单人 `<br/>` 折行（仅真正多人对话保留双行，且彻底清除 `——`/`—`/`―`/`--`/`- ` 等破折号并保留负号与连字符词）；采用**串行上下文链**（前 `12` 句已译 + 后 `4` 句预览 + 跨句完整性对齐 + 停顿换场标记 `g` + 只读剧名 `scene` + 分场景缓存 `v5|`）保证语气、称呼与多义短句贴合当前剧情；自动去除 SDH 人名标注且不误伤正常冒号句，并隐藏 `[speaking Japanese]` / `（日语对白）` 等无意义占位提示。
- **可选标签页音频「🎙️ 实时听译」**：增强 `nflxvideo.net` 文本字幕探测；遇到纯音频无字幕或 `[speaking Japanese]` 等未收录外语对白片段时，手动点击弹窗按钮即可捕获当前标签页音频（保持正常播放），直连 OpenAI Realtime API 实时补上中文字幕。
- **三层字幕捕获 + 本地挂载**：无感拦截 WebVTT、Netflix TTML/XML（支持 `ttp:tickRate` 与振假名 `<rt>` / `tts:ruby="text"` 剥离）、YouTube `json3`、Bilibili BCC JSON 与分段 HLS 字幕；支持导入本地 `.srt` / `.vtt` 与一键导出双语 `.srt`。
- **IndexedDB 持久化缓存（`kumosub_cache_v1`）**：内存 LRU + 本地 IndexedDB（上限 50,000 句），二刷/刷新零重复扣费；弹窗实时显示本集 **Token 用量、预估费用（USD/CNY）与缓存命中数**，支持一键「清缓存」。
- **默认多语混合识别 & 隐私友好**：默认 `sourceLanguage: "auto"` 适合英/日/韩混合对白；详见 [PRIVACY.md](PRIVACY.md)——零遥测、无中转服务器，API Key 仅存储在本地。

### 安装方式（无需打包 / 无需 `npm install`）

- **方式 A（推荐）**：前往 [GitHub Releases v1.4.2](https://github.com/kumopixel-studio/kumosub/releases/tag/v1.4.2) 下载 `kumosub-extension-v1.4.2.zip` 并解压。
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
└── screenshots/                 # 插件与桌面端高分截图
extension/                       # Chrome / Edge MV3 零构建插件 (v1.4.2)
├── background/
│   ├── cache_db.js              # IndexedDB 持久化缓存 (50,000 条 + 内存回退)
│   ├── translator_core.js       # 多服务商/样式预设、费用估算与 Realtime 辅助
│   └── service_worker.js        # 分层缓存、CORS-free API 与实时听译中继
├── offscreen/                   # 可选标签页音频捕获 + OpenAI Realtime 实时听译
├── content/                     # 预览守卫、Netflix TTML 探测与双层中心锚点叠层
├── popup/                       # 极简单屏弹窗（字幕中心位置、4 套预设、实时听译）
└── tests/parsers.test.mjs       # Node 内置测试
src/kumosub/                     # Windows PySide6 桌面端 + 本地视频转 SRT (v1.4.2)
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
