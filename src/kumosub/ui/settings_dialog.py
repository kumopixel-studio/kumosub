"""Tabbed dark Settings dialog for KumoSub."""

from __future__ import annotations

import asyncio
import copy
import threading

from PySide6.QtCore import Qt, Signal
from PySide6.QtWidgets import (
    QCheckBox,
    QComboBox,
    QDialog,
    QDialogButtonBox,
    QDoubleSpinBox,
    QFormLayout,
    QHBoxLayout,
    QLabel,
    QLineEdit,
    QPlainTextEdit,
    QProgressBar,
    QPushButton,
    QSlider,
    QSpinBox,
    QTabWidget,
    QVBoxLayout,
    QWidget,
)

from kumosub.audio.capture import AudioDeviceInfo, list_audio_devices
from kumosub.config import (
    MODE_DIRECT,
    MODE_REALTIME,
    MODE_SEGMENT,
    MODE_SIMULTANEOUS,
    AppConfig,
)
from kumosub.engines.translator import test_connection
from kumosub.providers import PROVIDER_PRESETS, get_provider_preset

_DARK_QSS = """
QDialog {
    background-color: #161922;
    color: #E8ECF4;
    font-family: "Microsoft YaHei UI";
    font-size: 13px;
}
QTabWidget::pane {
    border: 1px solid #2A3142;
    border-radius: 6px;
    background-color: #1B1F2B;
    padding: 8px;
}
QTabBar::tab {
    background-color: #161922;
    color: #9AA6BC;
    padding: 7px 16px;
    border-top-left-radius: 6px;
    border-top-right-radius: 6px;
    margin-right: 2px;
}
QTabBar::tab:selected {
    background-color: #1B1F2B;
    color: #FFFFFF;
    font-weight: bold;
}
QLabel { color: #D7DFEC; }
QLineEdit, QComboBox, QSpinBox, QDoubleSpinBox, QPlainTextEdit {
    background-color: #11141C;
    color: #F0F4FA;
    border: 1px solid #30384B;
    border-radius: 5px;
    padding: 5px 8px;
}
QLineEdit:focus, QComboBox:focus, QPlainTextEdit:focus {
    border-color: #4C94FF;
}
QPushButton {
    background-color: #252C3B;
    color: #EDF2F8;
    border: 1px solid #384359;
    border-radius: 5px;
    padding: 5px 12px;
}
QPushButton:hover { background-color: #313B4F; }
QCheckBox { color: #D7DFEC; spacing: 8px; }
QProgressBar {
    background-color: #11141C;
    border: 1px solid #30384B;
    border-radius: 4px;
    height: 10px;
}
QProgressBar::chunk {
    background-color: #38C172;
    border-radius: 3px;
}
"""

_LANGUAGE_OPTIONS = [
    ("ja", "日语 (ja)"),
    ("en", "英语 (en)"),
    ("ko", "韩语 (ko)"),
    ("auto", "自动检测 (auto)"),
]

_TARGET_OPTIONS = ["简体中文", "繁体中文"]


class SettingsDialog(QDialog):
    """Dark-themed settings dialog with API test and live volume bar."""

    _test_finished = Signal(bool, str)

    def __init__(self, config: AppConfig, parent: QWidget | None = None) -> None:
        super().__init__(parent)
        self._config = copy.deepcopy(config)
        self._devices: list[AudioDeviceInfo] = []
        self._populating = False

        self.setWindowTitle("KumoSub 设置")
        self.resize(620, 550)
        self.setStyleSheet(_DARK_QSS)

        self._test_finished.connect(self._on_test_result)

        layout = QVBoxLayout(self)
        tabs = QTabWidget(self)
        tabs.addTab(self._build_api_tab(), "API 与模型")
        tabs.addTab(self._build_audio_display_tab(), "音频与字幕")
        tabs.addTab(self._build_context_tab(), "剧集上下文")
        layout.addWidget(tabs, 1)

        buttons = QDialogButtonBox(
            QDialogButtonBox.StandardButton.Save | QDialogButtonBox.StandardButton.Cancel,
            self,
        )
        buttons.button(QDialogButtonBox.StandardButton.Save).setText("保存")
        buttons.button(QDialogButtonBox.StandardButton.Cancel).setText("取消")
        buttons.accepted.connect(self._on_save)
        buttons.rejected.connect(self.reject)
        layout.addWidget(buttons)

        self._populate_values()

    def _build_api_tab(self) -> QWidget:
        page = QWidget(self)
        form = QFormLayout(page)
        form.setSpacing(10)

        self._provider_combo = QComboBox(page)
        for preset in PROVIDER_PRESETS.values():
            self._provider_combo.addItem(preset.label, preset.key)
        self._provider_combo.currentIndexChanged.connect(self._on_provider_changed)
        form.addRow("服务商预设：", self._provider_combo)

        key_row = QHBoxLayout()
        self._api_key_edit = QLineEdit(page)
        self._api_key_edit.setEchoMode(QLineEdit.EchoMode.Password)
        self._api_key_edit.setPlaceholderText("sk-...（留空则自动读取 OPENAI_API_KEY 环境变量）")
        self._toggle_key_btn = QPushButton("显示", page)
        self._toggle_key_btn.setFixedWidth(54)
        self._toggle_key_btn.clicked.connect(self._toggle_api_key_visibility)
        key_row.addWidget(self._api_key_edit, 1)
        key_row.addWidget(self._toggle_key_btn)
        form.addRow("API Key：", key_row)

        self._base_url_edit = QLineEdit(page)
        self._base_url_edit.setPlaceholderText("https://api.openai.com/v1")
        form.addRow("Base URL：", self._base_url_edit)

        self._proxy_edit = QLineEdit(page)
        self._proxy_edit.setPlaceholderText("可选，例如 http://127.0.0.1:7897 或 socks5://127.0.0.1:1080")
        form.addRow("网络代理：", self._proxy_edit)

        self._mode_combo = QComboBox(page)
        self._mode_combo.addItem("听音精译 · 低延迟说人话 (gpt-realtime-2.1，推荐)", MODE_DIRECT)
        self._mode_combo.addItem("流式精翻 · 字幕组级 (实时转写 + 上下文精译)", MODE_REALTIME)
        self._mode_combo.addItem("纯速记同传 (gpt-realtime-translate，偏直译)", MODE_SIMULTANEOUS)
        self._mode_combo.addItem("省钱精翻 · 分句模式 (gpt-transcribe)", MODE_SEGMENT)
        form.addRow("识别模式：", self._mode_combo)

        self._direct_model_combo = QComboBox(page)
        self._direct_model_combo.setEditable(True)
        self._direct_model_combo.addItems(["gpt-realtime-2.1-mini", "gpt-realtime-2.1"])
        self._direct_model_combo.setToolTip(
            "gpt-realtime-2.1-mini 响应更快、更省钱；\n"
            "gpt-realtime-2.1 旗舰级中文口语意译质量最佳。"
        )
        form.addRow("听译模型：", self._direct_model_combo)

        self._realtime_asr_combo = QComboBox(page)
        self._realtime_asr_combo.setEditable(True)
        self._realtime_asr_combo.addItems(["gpt-live-transcribe", "gpt-realtime-whisper"])
        self._realtime_asr_combo.setToolTip(
            "gpt-live-transcribe 支持剧集提示词与角色关键词；\n"
            "gpt-realtime-whisper 支持 delay=\"minimal\" 极低延迟出字（不支持 prompt）。"
        )
        form.addRow("流式转写模型：", self._realtime_asr_combo)

        self._translate_model_combo = QComboBox(page)
        self._translate_model_combo.setEditable(True)
        self._translate_model_combo.addItems(["gpt-5.4-mini", "gpt-5.4", "gpt-5.4-nano", "gpt-4.1-mini"])
        form.addRow("精译模型：", self._translate_model_combo)

        self._draft_model_combo = QComboBox(page)
        self._draft_model_combo.setEditable(True)
        self._draft_model_combo.addItems(["gpt-5.4-mini", "gpt-5.4-nano", "gpt-4.1-mini"])
        form.addRow("草稿预译模型：", self._draft_model_combo)

        test_row = QHBoxLayout()
        self._test_btn = QPushButton("测试连接", page)
        self._test_btn.clicked.connect(self._on_test_clicked)
        self._test_status = QLabel("", page)
        self._test_status.setWordWrap(True)
        test_row.addWidget(self._test_btn)
        test_row.addWidget(self._test_status, 1)
        form.addRow("", test_row)

        tip = QLabel(
            "说明：精译模型用于句末定稿的高质量上下文翻译；草稿预译模型仅在「极速流式」模式下用于半句低延迟预览。"
            "gpt-5.4-* 模型会自动启用 reasoning_effort=\"none\" 消除思考延迟。",
            page,
        )
        tip.setWordWrap(True)
        tip.setStyleSheet("color: #8E9BB2; font-size: 11px; margin-top: 6px;")
        form.addRow("", tip)
        return page

    def _build_audio_display_tab(self) -> QWidget:
        page = QWidget(self)
        form = QFormLayout(page)
        form.setSpacing(9)

        dev_row = QHBoxLayout()
        self._device_combo = QComboBox(page)
        self._refresh_dev_btn = QPushButton("刷新", page)
        self._refresh_dev_btn.setFixedWidth(56)
        self._refresh_dev_btn.clicked.connect(self._refresh_devices)
        dev_row.addWidget(self._device_combo, 1)
        dev_row.addWidget(self._refresh_dev_btn)
        form.addRow("声音来源：", dev_row)

        self._level_bar = QProgressBar(page)
        self._level_bar.setRange(0, 100)
        self._level_bar.setTextVisible(False)
        form.addRow("实时音量：", self._level_bar)

        lang_row = QHBoxLayout()
        self._src_lang_combo = QComboBox(page)
        for code, label in _LANGUAGE_OPTIONS:
            self._src_lang_combo.addItem(label, code)
        self._tgt_lang_combo = QComboBox(page)
        self._tgt_lang_combo.addItems(_TARGET_OPTIONS)
        lang_row.addWidget(QLabel("源语言:", page))
        lang_row.addWidget(self._src_lang_combo, 1)
        lang_row.addWidget(QLabel("目标:", page))
        lang_row.addWidget(self._tgt_lang_combo, 1)
        form.addRow("语言设置：", lang_row)

        checks_row = QHBoxLayout()
        self._bilingual_chk = QCheckBox("显示双语", page)
        self._history_chk = QCheckBox("显示上一句", page)
        self._src_top_chk = QCheckBox("原文在上", page)
        checks_row.addWidget(self._bilingual_chk)
        checks_row.addWidget(self._history_chk)
        checks_row.addWidget(self._src_top_chk)
        form.addRow("显示选项：", checks_row)

        self._noise_reduction_chk = QCheckBox("开启云端降噪（背景音嘈杂时建议勾选）", page)
        form.addRow("音频增强：", self._noise_reduction_chk)

        font_row = QHBoxLayout()
        self._zh_size_spin = QSpinBox(page)
        self._zh_size_spin.setRange(14, 52)
        self._src_size_spin = QSpinBox(page)
        self._src_size_spin.setRange(10, 36)
        font_row.addWidget(QLabel("中文字号:", page))
        font_row.addWidget(self._zh_size_spin)
        font_row.addWidget(QLabel("原文字号:", page))
        font_row.addWidget(self._src_size_spin)
        form.addRow("字体大小：", font_row)

        opacity_row = QHBoxLayout()
        self._opacity_slider = QSlider(Qt.Orientation.Horizontal, page)
        self._opacity_slider.setRange(40, 245)
        self._opacity_val = QLabel("185", page)
        self._opacity_slider.valueChanged.connect(lambda v: self._opacity_val.setText(str(v)))
        opacity_row.addWidget(self._opacity_slider, 1)
        opacity_row.addWidget(self._opacity_val)
        form.addRow("背景不透明度：", opacity_row)

        vad_row = QHBoxLayout()
        self._vad_threshold_spin = QDoubleSpinBox(page)
        self._vad_threshold_spin.setRange(0.15, 0.90)
        self._vad_threshold_spin.setSingleStep(0.05)
        self._silence_ms_spin = QSpinBox(page)
        self._silence_ms_spin.setRange(250, 1500)
        self._silence_ms_spin.setSingleStep(50)
        self._silence_ms_spin.setSuffix(" ms")
        self._max_turn_spin = QDoubleSpinBox(page)
        self._max_turn_spin.setRange(3.0, 15.0)
        self._max_turn_spin.setSingleStep(0.5)
        self._max_turn_spin.setSuffix(" s")
        vad_row.addWidget(QLabel("阈值:", page))
        vad_row.addWidget(self._vad_threshold_spin)
        vad_row.addWidget(QLabel("停顿:", page))
        vad_row.addWidget(self._silence_ms_spin)
        vad_row.addWidget(QLabel("最长:", page))
        vad_row.addWidget(self._max_turn_spin)
        form.addRow("断句灵敏度：", vad_row)
        return page

    def _build_context_tab(self) -> QWidget:
        page = QWidget(self)
        vbox = QVBoxLayout(page)
        vbox.setSpacing(8)

        desc = QLabel(
            "填写正在观看的剧集信息、角色人名、称谓关系或专有名词。\n"
            "这些信息会同时作为语音识别提示词与翻译上下文，大幅提升日语省略主语、人名和敬语的准确度。",
            page,
        )
        desc.setWordWrap(True)
        desc.setStyleSheet("color: #A8B5CB;")
        vbox.addWidget(desc)

        self._context_edit = QPlainTextEdit(page)
        self._context_edit.setPlaceholderText(
            "例如：\n"
            "剧名：半泽直树\n"
            "角色：半泽直树（男主，东京中央银行）、大和田晓（常务）、渡真利忍（好友）\n"
            "风格：职场商战日剧，台词干练自然，保持人物语气张力。"
        )
        vbox.addWidget(self._context_edit, 1)

        preset_row = QHBoxLayout()
        for label, sample in [
            ("填充日剧示例", "剧名：（填写剧名）\n角色：（主要角色与关系）\n风格：日常口语自然流畅，注意敬语与省略主语补全。"),
            ("填充美剧示例", "Show: (Title)\nCharacters: (Names & relations)\nStyle: Natural colloquial Chinese subtitles, concise and idiomatic."),
            ("清空", ""),
        ]:
            btn = QPushButton(label, page)
            btn.clicked.connect(lambda _checked=False, s=sample: self._context_edit.setPlainText(s))
            preset_row.addWidget(btn)
        preset_row.addStretch(1)
        vbox.addLayout(preset_row)
        return page

    def _refresh_devices(self) -> None:
        selected_name = self._config.audio_device_name
        if self._device_combo.count() > 0:
            data = self._device_combo.currentData()
            if isinstance(data, AudioDeviceInfo):
                selected_name = data.name

        self._device_combo.clear()
        try:
            self._devices = list_audio_devices()
        except Exception as exc:
            self._devices = []
            self._device_combo.addItem(f"无法枚举音频设备：{exc}", None)
            return

        self._device_combo.addItem("自动选择默认系统声音 (WASAPI Loopback)", None)
        select_idx = 0
        for i, dev in enumerate(self._devices, start=1):
            self._device_combo.addItem(dev.display_label, dev)
            if selected_name and dev.name == selected_name:
                select_idx = i
        self._device_combo.setCurrentIndex(select_idx)

    def _update_provider_hints(self, provider_key: str) -> None:
        preset = get_provider_preset(provider_key)
        if not preset.requires_api_key:
            self._api_key_edit.setPlaceholderText("Ollama 本地模式可留空（仅保存在本地）")
        elif preset.key == "openai":
            self._api_key_edit.setPlaceholderText("sk-...（留空则自动读取 OPENAI_API_KEY 环境变量）")
        else:
            self._api_key_edit.setPlaceholderText("填写对应服务商 API Key（仅保存在本地）")

    def _on_provider_changed(self) -> None:
        if self._populating:
            return
        key = str(self._provider_combo.currentData() or "openai")
        preset = get_provider_preset(key)
        self._update_provider_hints(key)
        if key != "custom":
            self._base_url_edit.setText(preset.base_url)
            self._translate_model_combo.clear()
            self._translate_model_combo.addItems(list(preset.models))
            self._translate_model_combo.setCurrentText(preset.default_model)
            self._draft_model_combo.clear()
            self._draft_model_combo.addItems(list(preset.models))
            self._draft_model_combo.setCurrentText(preset.default_model)

    def _populate_values(self) -> None:
        self._populating = True
        try:
            c = self._config
            provider_key = c.provider if c.provider in PROVIDER_PRESETS else "openai"
            for i in range(self._provider_combo.count()):
                if self._provider_combo.itemData(i) == provider_key:
                    self._provider_combo.setCurrentIndex(i)
                    break
            preset = get_provider_preset(provider_key)
            self._update_provider_hints(provider_key)
            self._api_key_edit.setText(c.api_key)
            self._base_url_edit.setText(c.base_url or preset.base_url)
            self._proxy_edit.setText(c.proxy)

            mode_map = {
                MODE_DIRECT: 0,
                MODE_REALTIME: 1,
                MODE_SIMULTANEOUS: 2,
                MODE_SEGMENT: 3,
            }
            self._mode_combo.setCurrentIndex(mode_map.get(c.normalized_mode(), 0))
            self._direct_model_combo.setCurrentText(c.direct_model)
            self._realtime_asr_combo.setCurrentText(c.asr_model_realtime)
            if preset.models:
                self._translate_model_combo.clear()
                self._translate_model_combo.addItems(list(preset.models))
                self._draft_model_combo.clear()
                self._draft_model_combo.addItems(list(preset.models))
            self._translate_model_combo.setCurrentText(c.translate_model)
            self._draft_model_combo.setCurrentText(c.draft_translate_model)

            self._refresh_devices()

            for i in range(self._src_lang_combo.count()):
                if self._src_lang_combo.itemData(i) == c.source_language:
                    self._src_lang_combo.setCurrentIndex(i)
                    break
            if c.target_language in _TARGET_OPTIONS:
                self._tgt_lang_combo.setCurrentText(c.target_language)

            self._bilingual_chk.setChecked(c.bilingual)
            self._history_chk.setChecked(c.show_history_line)
            self._src_top_chk.setChecked(c.source_on_top)
            self._noise_reduction_chk.setChecked(c.noise_reduction)
            self._zh_size_spin.setValue(c.zh_font_size)
            self._src_size_spin.setValue(c.source_font_size)
            self._opacity_slider.setValue(c.bg_opacity)
            self._opacity_val.setText(str(c.bg_opacity))
            self._vad_threshold_spin.setValue(c.vad_threshold)
            self._silence_ms_spin.setValue(c.silence_duration_ms)
            self._max_turn_spin.setValue(c.max_turn_seconds)
            self._context_edit.setPlainText(c.drama_context)
        finally:
            self._populating = False

    def _toggle_api_key_visibility(self) -> None:
        if self._api_key_edit.echoMode() == QLineEdit.EchoMode.Password:
            self._api_key_edit.setEchoMode(QLineEdit.EchoMode.Normal)
            self._toggle_key_btn.setText("隐藏")
        else:
            self._api_key_edit.setEchoMode(QLineEdit.EchoMode.Password)
            self._toggle_key_btn.setText("显示")

    def _collect_config(self) -> AppConfig:
        c = copy.deepcopy(self._config)
        c.provider = str(self._provider_combo.currentData() or "openai")
        preset = get_provider_preset(c.provider)
        c.api_key = self._api_key_edit.text().strip()
        c.base_url = self._base_url_edit.text().strip() or preset.base_url or "https://api.openai.com/v1"
        c.proxy = self._proxy_edit.text().strip()
        c.mode = str(self._mode_combo.currentData())
        c.direct_model = self._direct_model_combo.currentText().strip() or "gpt-realtime-2.1-mini"
        c.asr_model_realtime = self._realtime_asr_combo.currentText().strip() or "gpt-live-transcribe"
        c.translate_model = self._translate_model_combo.currentText().strip() or "gpt-5.4-mini"
        c.draft_translate_model = self._draft_model_combo.currentText().strip() or "gpt-5.4-mini"

        dev = self._device_combo.currentData()
        if isinstance(dev, AudioDeviceInfo):
            c.audio_device_index = dev.index
            c.audio_device_name = dev.name
        else:
            c.audio_device_index = None
            c.audio_device_name = ""

        c.source_language = str(self._src_lang_combo.currentData() or "ja")
        c.target_language = self._tgt_lang_combo.currentText() or "简体中文"
        c.bilingual = self._bilingual_chk.isChecked()
        c.show_history_line = self._history_chk.isChecked()
        c.source_on_top = self._src_top_chk.isChecked()
        c.noise_reduction = self._noise_reduction_chk.isChecked()
        c.zh_font_size = self._zh_size_spin.value()
        c.source_font_size = self._src_size_spin.value()
        c.bg_opacity = self._opacity_slider.value()
        c.vad_threshold = self._vad_threshold_spin.value()
        c.silence_duration_ms = self._silence_ms_spin.value()
        c.max_turn_seconds = self._max_turn_spin.value()
        c.drama_context = self._context_edit.toPlainText().strip()
        return c

    def _on_test_clicked(self) -> None:
        self._test_btn.setEnabled(False)
        self._test_status.setStyleSheet("color: #A8B5CB;")
        self._test_status.setText("正在测试连接...")
        cfg = self._collect_config()

        def _worker() -> None:
            ok, msg = asyncio.run(test_connection(cfg))
            self._test_finished.emit(ok, msg)

        threading.Thread(target=_worker, daemon=True).start()

    def _on_test_result(self, ok: bool, msg: str) -> None:
        self._test_btn.setEnabled(True)
        color = "#5BE09A" if ok else "#FF7B7B"
        self._test_status.setStyleSheet(f"color: {color};")
        self._test_status.setText(msg)

    def set_level(self, level: float) -> None:
        self._level_bar.setValue(max(0, min(100, int(round(level * 100)))))

    def _on_save(self) -> None:
        self._config = self._collect_config()
        self.accept()

    def result_config(self) -> AppConfig:
        return copy.deepcopy(self._config)
