# KumoSub

面向 Windows 的 **低延迟、地道中文字幕悬浮窗工具**，专为追日剧、美剧、生肉视频与直播设计。直接通过 **WASAPI Loopback** 捕获系统声音（无需安装虚拟声卡），默认采用 **OpenAI 听音精译（`gpt-realtime-2.1-mini` / `gpt-realtime-2.1`）** 单跳直出地道中国口语字幕，告别硬翻译和连接积压滞后。

## ✨ 核心特性

- **零虚拟声卡采集系统声音**：基于 `PyAudioWPatch` 的 WASAPI Loopback（20ms 低缓冲、最多 ~240ms 队列，零历史积压）直接捕获浏览器、播放器、TVer、Netflix 等任意窗口音频，也支持切换麦克风。
- **四种模式一键切换**（点击悬浮窗「听译 / 流式 / 同传 / 分句」循环切换）：
  1. **听音精译 · 低延迟说人话（默认，推荐）**：直连 GA Realtime API（`gpt-realtime-2.1-mini` / `gpt-realtime-2.1`），`output_modalities: ["text"]` + `reasoning: {"effort": "minimal"}` + **国内字幕组级地道口语提示词**。单跳直接听声音语气与情绪并流式输出自然中文，同时用 `gpt-realtime-whisper`（`delay: "minimal"`）同步显示原文，自动过滤 `[音乐]` / `（笑）` 等舞台提示噪音。若当前 Key 暂不支持该模型，自动无缝降级到「流式精翻」模式。
  2. **流式精翻 · 字幕组级**：实时转写（`gpt-live-transcribe` 或 `gpt-realtime-whisper`）+ 160ms 空闲预译 + 句末标点 140ms 快速提交 + 10 句上下文精译（可选 `gpt-5.4-mini` / `gpt-5.4`）。
  3. **纯速记同传**：OpenAI 原生 `gpt-realtime-translate`（不支持自定义提示词，译文偏直译，适合应急参考）。
  4. **省钱精翻 · 分句模式**：本地 Silero VAD 切句后调用 `gpt-transcribe` + 上下文精译，成本最低，也兼容不支持 WebSocket 的代理。
- **零连接积压设计**：所有 WebSocket 模式在 `session.updated` 确认前直接丢弃连接期间的旧音频，并在确认瞬间清空本地缓冲，杜绝刚连上就固定慢 1~2 秒的问题。
- **地道中文字幕本地化**：内置多组日剧口语反硬翻对照示例（例如 `しょうがないなあ` →「算了，也没辙」而不是「真是没办法的事啊」），自动补全省略主语、理顺称谓与语气，并去掉句尾多余句号。
- **看剧专用桌面悬浮窗**：无边框圆角半透明深色底、始终置顶、无「翻译中...」闪烁、鼠标穿透（`WS_EX_TRANSPARENT`）、双语 / 仅中文切换、历史上一句预览、导出 `.srt`。

## 📊 四种模式对比

| 模式 | 核心模型 | 延迟体验 | 译文地道程度 |
| :--- | :--- | :--- | :--- |
| **听音精译（默认）** | `gpt-realtime-2.1-mini` / `gpt-realtime-2.1` | **低（单跳直出）** | **自然口语、像字幕组**（支持自定义提示词与语气感知） |
| **流式精翻** | `gpt-live-transcribe` / `gpt-realtime-whisper` + `gpt-5.4-mini` / `gpt-5.4` | 较低（160ms 预译 + 标点快提交） | **高（10 句上下文 + 自动纠错）** |
| **纯速记同传** | `gpt-realtime-translate` | 低（受限于语音节奏） | 一般（无法自定义提示词，偏直译） |
| **省钱精翻（分句）** | `gpt-transcribe` + `gpt-5.4-mini` | 约 `1~2s` | 高（成本最低，约 `$0.14 / 集`） |

> 追日剧调优建议：在设置 →「API 与模型」中若追求极致译文质量，可将 **听译模型** 切为 **`gpt-realtime-2.1`**；并在「剧集上下文」填写剧名、角色关系与性格语气，效果立竿见影。

## 🚀 快速开始

### 1. 环境准备

- Windows 10 / 11
- 已安装 [uv](https://docs.astral.sh/uv/)（项目使用 Python 3.12）
- 有效的 OpenAI API Key

### 2. 安装与启动

```powershell
git clone https://github.com/kumopixel-studio/kumosub.git
cd kumosub
uv sync
uv run kumosub
```

之后也可以直接双击项目根目录的 `start.bat` 一键启动（旧版 `config.json` 会在启动时自动平滑迁移至 v3 优化默认值）。

### 3. 全局快捷键

| 快捷键 | 功能 |
| :--- | :--- |
| `Ctrl+Alt+S` | 开始 / 暂停实时字幕 |
| `Ctrl+Alt+L` | 开启 / 解锁鼠标穿透（全屏看剧必备） |
| `Ctrl+Alt+B` | 切换「双语 / 仅中文」显示 |

> 提示：所有配置保存在 `%APPDATA%\KumoSub\config.json`，不会写入仓库目录。

## 🛠️ 开发与测试

```powershell
uv run pytest -v
```

### 目录结构

```text
src/kumosub/
├── config.py                        # %APPDATA%\KumoSub\config.json、v1/v2->v3 迁移与关键词提取
├── models.py                        # SubtitleStore、ContinuousStreamSegmenter 与 SRT 导出
├── pipeline.py                      # 四模式异步流水线（含零积压静音尾帧、标点快提交与自动降级）
├── audio/
│   ├── capture.py                   # PyAudioWPatch WASAPI Loopback（20ms 低缓冲、12 帧上限）
│   └── vad.py                       # silero-vad-lite 轻量 VAD 与 pre-roll SpeechGate
├── engines/
│   ├── direct_realtime_translator.py # 听音精译单跳实时引擎 (gpt-realtime-2.1-mini / 2.1)
│   ├── realtime_asr.py              # 流式转写 (gpt-live-transcribe / gpt-realtime-whisper)
│   ├── simultaneous_asr.py          # 纯速记同传 (gpt-realtime-translate，精确静音补齐)
│   ├── segment_asr.py               # 分句 WAV 上传转写 (gpt-transcribe)
│   └── translator.py                # 地道中文字幕组提示词、噪音过滤与流式翻译
└── ui/
    ├── overlay.py                   # 透明置顶双语悬浮字幕窗
    ├── settings_dialog.py           # 深色分页设置对话框
    ├── tray.py                      # 系统托盘菜单与程序化图标
    └── win32_utils.py               # WS_EX_TRANSPARENT 穿透与全局热键
```

## License

MIT License © 2026 KumoPixel Studio
