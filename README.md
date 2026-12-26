# KumoSub

面向日剧 / 外语剧观看体验的 **0 延迟双语字幕工具套件**，包含：

1. **Chrome / Edge 浏览器插件（强烈推荐 · 追剧 0 延迟对齐嘴型）** — 位于 [`extension/`](extension/)
2. **Windows 桌面悬浮窗应用（适合单人网课、播客、会议或无字幕直播）** — 位于 [`src/kumosub/`](src/kumosub/)

> 为什么看多人快节奏日剧**强烈推荐浏览器插件**？
> 抓系统声音做实时听译受限于物理因果律 + 日语动词在句尾，永远慢画面 1~3 秒，一到多人抢话就会“张冠李戴”。而浏览器插件直接**预读网页现成的日语 CC 字幕轨道**（或挂载本地 `.srt/.vtt`），提前 20~40 句批量送给 OpenAI 精译成地道中国口语再贴回播放器——**0.00 秒严丝合缝对齐画面、分得清多说话人、而且一集只需几毛钱**。

---

## 🌟 方案一：Chrome / Edge 浏览器插件（追剧推荐）

### 核心特性

- **三层字幕捕获 + 本地导入**：
  1. **网络轨道拦截（`page_hook.js`）**：无感拦截 WebVTT、Netflix TTML/XML（支持 `ttp:tickRate` 与振假名剔除）、YouTube `json3`、Bilibili BCC JSON 与分段 HLS 字幕，自动跳过视频/音频/图片二进制请求，不影响播放流畅度。
  2. **原生 HTML5 `<video>.textTracks` 读取**。
  3. **DOM 字幕兜底**（仅当未捕获到时间轴轨道时启用）。
  4. **纯生肉网页支持**：点击插件弹窗 →「导入 `.srt` / `.vtt`」，直接把本地日文字幕挂到当前视频，同样享受 0 延迟 AI 精译双语字幕。
- **提前批量精译（Look-Ahead）**：每次批量精译 20 句（附带前 6~8 句上下文与剧集背景），拖动进度条时立即优先翻译当前画面；JSON 结构按 ID 一一映射，绝不串行错位。
- **地道中文字幕组语感**：内置反硬翻译口语对照示例（`しょうがないなあ` →「算了，也没辙」、`まさか` →「不会吧」等），保留多说话人 `- ` 换行分隔，去掉句尾多余句号。
- **全屏无忧 Shadow DOM 叠层**：隔离宿主页 CSS，自动随 `fullscreenchange` 挂载进全屏容器；支持双语/仅中文、隐藏网页原字幕、字号/底部高度/背景透明度调节。
- **本地安全存储**：API Key 仅保存在 `chrome.storage.local`，不会同步到云端或写入仓库。

### 安装方式（无需打包 / 无需 `npm install`）

1. 打开 Chrome `chrome://extensions` 或 Edge `edge://extensions`。
2. 开启右上角 **开发者模式**。
3. 点击 **加载已解压的扩展程序**，选择本仓库中的：
   ```text
   C:\Users\HavocZhang\workspace\kumosub\extension
   ```
4. 打开任意带日语 CC 字幕的视频网页（Netflix、YouTube、TVer、ABEMA、Prime Video、Bilibili 等），**打开网页自带的日语字幕**。
5. 点击浏览器工具栏的 KumoSub 图标，填入 OpenAI API Key（推荐模型 `gpt-5.4-mini`，追求极致语感可选 `gpt-5.4`）和剧集上下文，点击 **保存并应用**。
6. 刷新页面开始播放，看到提示 `KumoSub · 已捕获 N 条字幕 · 预译就绪` 即可享受 0 延迟地道双语字幕！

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
# 浏览器插件测试（解析器、TimelineStore、批量精译参数）
node --test extension/tests/parsers.test.mjs

# 桌面端 Python 测试
uv run pytest -v
```

### 目录结构

```text
extension/                       # Chrome / Edge MV3 零构建插件
├── manifest.json
├── icons/                       # 16 / 48 / 128 图标
├── content/
│   ├── page_hook.js             # MAIN 世界 fetch/XHR 字幕拦截（跳过二进制流）
│   ├── parsers.js               # VTT/SRT/TTML/YouTube json3/Bilibili 解析 + TimelineStore
│   └── content.js               # Shadow DOM 全屏叠层 + 预译调度 + DOM 兜底
├── background/
│   ├── translator_core.js       # 批量 JSON 精译核心（GPT-5.4 reasoning_effort=none）
│   └── service_worker.js        # storage.local 配置与去重缓存
├── popup/                       # 深色设置弹窗 + 本地 .srt/.vtt 挂载
└── tests/parsers.test.mjs       # Node 内置测试

src/kumosub/                     # Windows PySide6 桌面实时字幕应用
tests/                           # pytest 单元测试
```

## License

MIT License © 2026 KumoPixel Studio
