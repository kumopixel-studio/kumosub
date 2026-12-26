# KumoSub

面向 Windows 的 **低延迟、高准确度实时双语字幕悬浮窗工具**，专为追日剧、美剧、生肉视频与直播设计。直接通过 **WASAPI Loopback** 捕获系统声音（无需安装虚拟声卡），结合本地轻量 **Silero VAD**（无 PyTorch 依赖）与 OpenAI 最新一代语音转写和上下文翻译模型，提供流畅自然的实时双语字幕。

## ✨ 核心特性

- **零虚拟声卡采集系统声音**：基于 `PyAudioWPatch` 的 WASAPI Loopback 直接捕获浏览器、播放器、TVer、Netflix 等任意窗口音频，也支持切换麦克风。
- **双模式一键切换**：
  - **极速流式 · 低延迟（默认）**：基于 GA Realtime Transcription API（`gpt-live-transcribe`），边说边出原文（`< 0.5s`），同时由 `gpt-5.4-nano` 实时预译半句、`gpt-5.4-mini` 在句末完成带上下文精译。
  - **省钱精翻 · 分句模式**：本地 Silero VAD 切分完整句子后调用 `gpt-transcribe` 转写并上下文精译（成本约降低 4 倍，适合对延迟不敏感或代理不支持 WebSocket 的环境）。
- **剧集上下文记忆**：保留最近 6 句已定稿的 `(原文, 译文)` 上下文，并支持填写剧名、角色关系与术语词表，显著改善日语省略主语、敬语与专有名词翻译效果。
- **为看剧优化的桌面悬浮窗**：
  - 无边框、圆角半透明深色底、始终置顶、文字阴影高对比可读。
  - 鼠标移入自动显示控制条，移出自动隐藏；支持拖拽移动、右下角缩放并记忆窗口位置。
  - 一键开启 **鼠标穿透**（Win32 `WS_EX_TRANSPARENT`），全屏播放器也能正常点暂停/进度条。
  - 支持双语 / 仅中文切换、原文/译文上下顺序调整、历史上一句预览、导出 `.srt` 双语/中文字幕。
- **轻量本地 VAD**：使用 `silero-vad-lite`（内置 ONNX Runtime，无需安装 PyTorch），静音与纯配乐不浪费 API 费用，并内置 32ms 静音心跳防止 WASAPI 回环静音挂起。

## 📊 两种模式对比（按 45 分钟剧集、约 30 分钟有效对白估算）

| 模式 | 转写模型 | 翻译模型 | 延迟体验 | 估算成本 |
| :--- | :--- | :--- | :--- | :--- |
| **极速流式（默认）** | `gpt-live-transcribe` | 草稿 `gpt-5.4-nano` + 精译 `gpt-5.4-mini` | 原文 `< 0.5s`，译文实时刷新 + 句末精译 | 约 `$0.5~$0.76 / 集` |
| **省钱精翻（分句）** | `gpt-transcribe` | 精译 `gpt-5.4-mini`（可改 `gpt-5.4-nano`） | 约 `1~2s` | 约 `$0.14 / 集` |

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

之后也可以直接双击项目根目录的 `start.bat` 一键启动。

### 3. 首次配置

1. 启动后点击字幕窗右上角的 **⚙ 设置**。
2. 在 **API 与模型** 填入 OpenAI API Key（留空会自动读取环境变量 `OPENAI_API_KEY`），如需代理可在「网络代理」填写（如 `http://127.0.0.1:7897`），点击 **测试连接** 验证。
3. 在 **音频与字幕** 选择声音来源（默认自动使用当前系统默认扬声器的 WASAPI Loopback）与源语言（默认 `ja` 日语）。
4. 推荐在 **剧集上下文** 填写剧名和主要角色关系，例如：
   ```text
   剧名：半泽直树
   角色：半泽直树（男主，东京中央银行）、大和田晓（常务）、渡真利忍（好友）
   风格：职场商战日剧，台词干练自然，注意敬语和语气张力。
   ```
5. 保存后点击 **▶ 开始**（或按 `Ctrl+Alt+S`），播放视频即可看到实时双语字幕。

## ⌨️ 全局快捷键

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
├── config.py              # %APPDATA%\KumoSub\config.json 持久化配置
├── models.py              # SubtitleStore（防乱序 item_id 索引）与 SRT 导出
├── pipeline.py            # 异步采集 -> VAD -> ASR -> 流式翻译编排
├── audio/
│   ├── capture.py         # PyAudioWPatch WASAPI Loopback 与重采样
│   └── vad.py             # silero-vad-lite 轻量 VAD 与 pre-roll SpeechGate
├── engines/
│   ├── realtime_asr.py    # OpenAI GA Realtime WebSocket (gpt-live-transcribe)
│   ├── segment_asr.py     # 分句 WAV 上传转写 (gpt-transcribe)
│   └── translator.py      # 上下文流式翻译（gpt-5.4-* 自动禁用 reasoning）
└── ui/
    ├── overlay.py         # 透明置顶双语悬浮字幕窗
    ├── settings_dialog.py # 深色分页设置对话框
    ├── tray.py            # 系统托盘菜单与程序化图标
    └── win32_utils.py     # WS_EX_TRANSPARENT 穿透与全局热键
```

## License

MIT License © 2026 KumoPixel Studio
