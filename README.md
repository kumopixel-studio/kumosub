# KumoSub

面向 Windows 的 **逐字实时、高准确度双语字幕悬浮窗工具**，专为追日剧、美剧、生肉视频与直播设计。直接通过 **WASAPI Loopback** 捕获系统声音（无需安装虚拟声卡），结合 OpenAI 原生同声传译（`gpt-realtime-translate`）、低延迟流式转写与字幕组级上下文精译，提供流畅自然的实时双语字幕。

## ✨ 核心特性

- **零虚拟声卡采集系统声音**：基于 `PyAudioWPatch` 的 WASAPI Loopback 直接捕获浏览器、播放器、TVer、Netflix 等任意窗口音频，也支持切换麦克风。
- **三种模式一键切换**（点击悬浮窗「同传 / 流式 / 分句」循环切换）：
  1. **同声传译 · 逐字实时（默认）**：直连 OpenAI `/v1/realtime/translations`（`gpt-realtime-translate`），以 200ms 连续帧流式输出逐字中文字幕（可选 `gpt-realtime-whisper` 同步输出原文），延迟最低；若当前 API Key 暂不支持该模型，会自动无缝降级到「流式精翻」模式。
  2. **流式精翻 · 字幕组级**：实时转写（支持 `gpt-live-transcribe` 带剧集提示词/角色关键词，或 `gpt-realtime-whisper` 的 `delay="minimal"` 极低延迟出字）+ 220ms 空闲预译 + 句末 10 句上下文精译，兼顾速度与日剧字幕组级译文质量。
  3. **省钱精翻 · 分句模式**：本地 Silero VAD 切分完整句子后调用 `gpt-transcribe` 转写并上下文精译（成本最低，也兼容不支持 WebSocket 的代理）。
- **日剧字幕组级翻译调优**：
  - 保留最近 10 句对话上下文，自动补全日语省略主语、理顺人物关系与敬语语气。
  - 自动纠正实时 ASR 同音误字/助词粘连，按口语化简洁节奏输出。
  - 支持填写剧名、角色关系与关键词表（自动提取为 `keywords` 传给 `gpt-live-transcribe` / `gpt-transcribe`），精译模型可选 `gpt-5.4-mini` 或旗舰 `gpt-5.4`。
- **为看剧优化的桌面悬浮窗**：
  - 无边框、圆角半透明深色底、始终置顶、文字阴影高对比可读，无「翻译中...」闪烁。
  - 鼠标移入自动显示控制条，移出自动隐藏；支持拖拽移动、右下角缩放并记忆窗口位置。
  - 一键开启 **鼠标穿透**（Win32 `WS_EX_TRANSPARENT`），全屏播放器也能正常点暂停/进度条。
  - 支持双语 / 仅中文切换、原文/译文上下顺序调整、历史上一句预览、导出 `.srt` 双语/中文字幕。
- **轻量本地 VAD 与降噪**：使用 `silero-vad-lite`（内置 ONNX Runtime，无 PyTorch 依赖），静音心跳防止 WASAPI 回环静音挂起；背景音嘈杂时可在设置勾选「云端降噪」。

## 📊 三种模式对比

| 模式 | 核心模型 | 延迟体验 | 特点 / 适用场景 |
| :--- | :--- | :--- | :--- |
| **同声传译（默认）** | `gpt-realtime-translate` + `gpt-realtime-whisper` | **最低（逐字实时）** | 像同传一样边说边出中文，体感最接近直播字幕 |
| **流式精翻** | `gpt-live-transcribe` / `gpt-realtime-whisper` + `gpt-5.4-mini` / `gpt-5.4` | 低（220ms 预译 + 句末精译） | **译文最自然**，支持剧集背景、角色关键词与 10 句上下文纠错 |
| **省钱精翻（分句）** | `gpt-transcribe` + `gpt-5.4-mini` | 约 `1~2s` | 成本最低（约 `$0.14 / 集`），适合预算敏感或纯 HTTP 代理 |

> 追日剧建议：追求「逐字同步感」直接用默认**同传模式**；追求「字幕组级别信达雅 + 人物称谓精准」，切换到**流式模式**并在「剧集上下文」填写剧名与角色，精译模型选 `gpt-5.4-mini` 或 `gpt-5.4`。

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

之后也可以直接双击项目根目录的 `start.bat` 一键启动（老版本 `config.json` 会在启动时自动平滑迁移至 v2 优化默认值）。

### 3. 首次配置

1. 启动后点击字幕窗右上角的 **⚙ 设置**。
2. 在 **API 与模型** 填入 OpenAI API Key（留空会自动读取环境变量 `OPENAI_API_KEY`），如需代理可在「网络代理」填写（如 `http://127.0.0.1:7897`），点击 **测试连接** 验证。
3. 在 **音频与字幕** 选择声音来源（默认自动使用当前系统默认扬声器的 WASAPI Loopback）与源语言（默认 `ja` 日语）；若剧集 BGM 较大可勾选 **开启云端降噪**。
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
├── config.py                # %APPDATA%\KumoSub\config.json 配置、v1->v2 迁移与关键词提取
├── models.py                # SubtitleStore、ContinuousStreamSegmenter 与 SRT 导出
├── pipeline.py              # 三模式异步流水线（含同传自动降级与 220ms 空闲预译）
├── audio/
│   ├── capture.py           # PyAudioWPatch WASAPI Loopback 与重采样
│   └── vad.py               # silero-vad-lite 轻量 VAD 与 pre-roll SpeechGate
├── engines/
│   ├── simultaneous_asr.py  # OpenAI 原生同声传译 (gpt-realtime-translate)
│   ├── realtime_asr.py      # 流式转写 (gpt-live-transcribe / gpt-realtime-whisper)
│   ├── segment_asr.py       # 分句 WAV 上传转写 (gpt-transcribe)
│   └── translator.py        # 字幕组级上下文流式翻译（gpt-5.4* 自动禁用 reasoning）
└── ui/
    ├── overlay.py           # 透明置顶双语悬浮字幕窗（无「翻译中...」闪烁）
    ├── settings_dialog.py   # 深色分页设置对话框
    ├── tray.py              # 系统托盘菜单与程序化图标
    └── win32_utils.py       # WS_EX_TRANSPARENT 穿透与全局热键
```

## License

MIT License © 2026 KumoPixel Studio
