<div align="center">

<img src="assets/banner.png" alt="KumoSub — Zero-Latency Bilingual Subtitles" width="100%" />

<br />

# KumoSub

**0 延迟追剧双语字幕工具套件 · 浏览器插件（Manifest V3）+ Windows 桌面实时悬浮窗**

[![Version](https://img.shields.io/badge/version-v1.0.0-18B8C9?style=flat-square)](https://github.com/kumopixel-studio/kumosub/releases/tag/v1.0.0)
[![Extension](https://img.shields.io/badge/Chrome%20%2F%20Edge-Manifest%20V3-2D5BFF?style=flat-square)](extension/)
[![Desktop](https://img.shields.io/badge/Windows-Python%203.12%20%2B%20PySide6-3B82F6?style=flat-square)](src/kumosub/)
[![License](https://img.shields.io/badge/license-MIT-3AD17F?style=flat-square)](LICENSE)

</div>

---

KumoSub 包含两种形态，覆盖不同看剧与学习场景：

1. **Chrome / Edge 浏览器插件（强烈推荐 · 追剧 0 延迟对齐嘴型）** — 位于 [`extension/`](extension/)
2. **Windows 桌面悬浮窗应用（适合单人网课、播客、会议或无字幕直播）** — 位于 [`src/kumosub/`](src/kumosub/)

> **为什么看多人快节奏日剧推荐浏览器插件？**
> 抓系统声音实时听译受限于物理因果律 + 日语动词在句尾，永远慢画面 1~3 秒，一到多人抢话就会“张冠李戴”。而浏览器插件直接**预读网页现成的日语 CC 字幕轨道**（或挂载本地 `.srt` / `.vtt`），提前 20~40 句批量送给 OpenAI 精译成地道中国口语再贴回播放器——**0.00 秒严丝合缝对齐画面、分得清多说话人、而且一集只需几毛钱**。

---

## 📸 界面预览

### 浏览器插件 · 0 延迟双语字幕叠层
<p align="center">
  <img src="assets/screenshots/extension-player.png" alt="KumoSub Chrome/Edge Extension Player Overlay" width="100%" />
</p>

### 浏览器插件弹窗 & Windows 桌面端
<table>
  <tr>
    <td align="center" width="38%">
      <img src="assets/screenshots/extension-popup.png" alt="KumoSub Extension Popup" width="310" /><br />
      <sub>Chrome / Edge 插件弹窗（含源语言、本地导入与导出 SRT）</sub>
    </td>
    <td align="center" width="62%">
      <img src="assets/screenshots/desktop-overlay.png" alt="KumoSub Desktop Overlay" width="100%" /><br />
      <sub>Windows 桌面实时双语悬浮窗（四模式切换 + 鼠标穿透）</sub><br /><br />
      <img src="assets/screenshots/desktop-settings.png" alt="KumoSub Desktop Settings" width="96%" /><br />
      <sub>桌面端深色设置界面</sub>
    </td>
  </tr>
</table>

---

## 🌟 方案一：Chrome / Edge 浏览器插件（追剧首选）

### 核心特性

- **三层字幕捕获 + 本地挂载**：
  1. **网络轨道拦截（`page_hook.js`）**：无感拦截 WebVTT、Netflix TTML/XML（支持 `ttp:tickRate` 与振假名 `<rt>` / `tts:ruby="text"` 自动剥离）、YouTube `json3`、Bilibili BCC JSON 与分段 HLS 字幕，自动跳过视频/音频/图片二进制请求。
  2. **原生 HTML5 `<video>.textTracks` 读取**与 `ResizeObserver` 紧贴画面追踪。
  3. **DOM 字幕兜底**（仅当未捕获到时间轴轨道时启用）。
  4. **纯生肉网页支持**：点击弹窗 → **导入 `.srt` / `.vtt`** 挂载本地日文字幕，同样享受 0 延迟 AI 精译；也支持一键 **导出 `.srt`**。
- **稳健的追剧细节**：自动识别 CC 语言轨道切换防混语、API 错误 6s 冷却退避、嵌入播放器 `iframe` 智能响应优先级、拖动滑块实时生效。
- **提前批量精译（Look-Ahead）**：按 `video.currentTime` 提前批量精译接下来 20 句（附带前 6~8 句上下文与剧集背景），拖动进度条立刻优先翻译新画面；JSON 按 ID 严格一一映射，绝不串行错位。
- **地道中文字幕组语感**：内置反硬翻译口语对照示例（`しょうがないなあ` →「算了，也没辙」、`まさか` →「不会吧」等），保留多说话人 `- ` 换行分隔，去掉句尾多余句号。
- **全屏无忧 Shadow DOM 叠层**：隔离宿主页 CSS，随 `fullscreenchange` 自动挂载进全屏容器；支持双语 / 仅中文、隐藏网页原字幕。
- **本地安全存储**：API Key 仅保存在 `chrome.storage.local`，不会同步到云端或写入仓库。

### 安装方式（无需打包 / 无需 `npm install`）

- **方式 A（推荐）**：前往 [GitHub Releases v1.0.0](https://github.com/kumopixel-studio/kumosub/releases/tag/v1.0.0) 下载 `kumosub-extension-v1.0.0.zip` 并解压。
- **方式 B**：克隆本仓库，直接使用 `extension/` 目录。

然后：
1. 打开 Chrome `chrome://extensions` 或 Edge `edge://extensions`，开启右上角 **开发者模式**。
2. 点击 **加载已解压的扩展程序**，选择解压后的文件夹（或本仓库的 `extension/`）。
3. 点击工具栏的 KumoSub 图标，填入 OpenAI API Key（推荐 `gpt-5.4-mini`，追求极致语感可选 `gpt-5.4`）、源语言与剧集上下文，点击 **保存并应用**。
4. 打开带日语 CC 字幕的视频网页（Netflix / YouTube / TVer / ABEMA / Prime Video / B站等），**开启网页自带日语字幕**并刷新，看到 `KumoSub · 已捕获 N 条字幕 · 预译就绪` 即可观看！

---

## 🖥️ 方案二：Windows 桌面实时悬浮窗

适合 **单人播客、公开课、发布会、会议、或无法获取字幕轨的直播**。基于 `PyAudioWPatch` WASAPI Loopback 捕获系统声音（免虚拟声卡），内置四种模式：

| 模式 | 核心模型 | 特点 |
| :--- | :--- | :--- |
| **听音精译（默认）** | `gpt-realtime-2.1-mini` / `gpt-realtime-2.1` | 单跳听声直出地道中文口语，零连接积压 |
| **流式精翻** | `gpt-live-transcribe` / `gpt-realtime-whisper` + `gpt-5.4-mini` / `gpt-5.4` | 10 句上下文纠错 + 160ms 空闲预译 + 标点快提交 |
| **纯速记同传** | `gpt-realtime-translate` | 原生连续流同传（偏直译） |
| **省钱精翻（分句）** | `gpt-transcribe` + `gpt-5.4-mini` | 成本最低，兼容纯 HTTP 代理 |

### 启动桌面端

```powershell
uv sync
uv run kumosub
```

或双击根目录的 `start.bat`。全局快捷键：`Ctrl+Alt+S` 开始/暂停、`Ctrl+Alt+L` 鼠标穿透、`Ctrl+Alt+B` 双语/仅中文。

---

## 🛠️ 运行自动化测试

```powershell
# 浏览器插件测试（解析器、TimelineStore、SRT 导出、批量精译参数）
node --test extension/tests/parsers.test.mjs

# 桌面端 Python 测试
uv run pytest -v
```

### 目录结构

```text
assets/                          # 品牌图标、Hero Banner 与高分截图
extension/                       # Chrome / Edge MV3 零构建插件 (v1.0.0)
├── manifest.json
├── icons/                       # 16 / 48 / 128 圆角图标
├── content/
│   ├── page_hook.js             # MAIN 世界 fetch/XHR 字幕拦截（跳过二进制流）
│   ├── parsers.js               # VTT/SRT/TTML/YouTube json3/Bilibili 解析 + TimelineStore + SRT 导出
│   └── content.js               # Shadow DOM 全屏叠层 + 切轨重置 + 退避调度 + DOM 兜底
├── background/
│   ├── translator_core.js       # 批量 JSON 精译核心（GPT-5.4 reasoning_effort=none）
│   └── service_worker.js        # storage.local 配置与去重缓存
├── popup/                       # 深色设置弹窗 + 源语言 + 本地 .srt/.vtt 导入与导出
└── tests/parsers.test.mjs       # Node 内置测试

src/kumosub/                     # Windows PySide6 桌面实时字幕应用 (v1.0.0)
tests/                           # pytest 单元测试
```

变更日志见 [CHANGELOG.md](CHANGELOG.md)。

## License

MIT License © 2026 KumoPixel Studio
