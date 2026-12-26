"""Dark drag-and-drop dialog for generating diarized bilingual .srt from local videos."""

from __future__ import annotations

import asyncio
import copy
import os
import subprocess
import sys
import threading
from pathlib import Path

from PySide6.QtCore import Qt, Signal
from PySide6.QtGui import QDragEnterEvent, QDropEvent
from PySide6.QtWidgets import (
    QCheckBox,
    QComboBox,
    QDialog,
    QFileDialog,
    QFormLayout,
    QHBoxLayout,
    QLabel,
    QPlainTextEdit,
    QProgressBar,
    QPushButton,
    QVBoxLayout,
    QWidget,
)

from kumosub.config import AppConfig
from kumosub.offline_srt import (
    SUPPORTED_MEDIA_EXTS,
    OfflineSrtResult,
    default_output_srt_path,
    generate_srt_for_video,
)

_DIALOG_QSS = """
QDialog {
    background-color: #161922;
    color: #E8ECF4;
    font-family: "Microsoft YaHei UI";
    font-size: 13px;
}
QLabel { color: #D7DFEC; }
QComboBox, QPlainTextEdit {
    background-color: #11141C;
    color: #F0F4FA;
    border: 1px solid #30384B;
    border-radius: 6px;
    padding: 5px 8px;
}
QComboBox:focus, QPlainTextEdit:focus {
    border-color: #4C94FF;
}
QPushButton {
    background-color: #252C3B;
    color: #EDF2F8;
    border: 1px solid #384359;
    border-radius: 6px;
    padding: 6px 14px;
}
QPushButton:hover { background-color: #313B4F; }
QPushButton:disabled {
    background-color: #1E2430;
    color: #6B778F;
    border-color: #293142;
}
QPushButton#primaryBtn {
    background: qlineargradient(x1:0, y1:0, x2:1, y2:1, stop:0 #2D5BFF, stop:1 #18B8C9);
    border: none;
    color: #FFFFFF;
    font-weight: bold;
}
QPushButton#primaryBtn:hover {
    background: qlineargradient(x1:0, y1:0, x2:1, y2:1, stop:0 #3D69FF, stop:1 #24C7D8);
}
QCheckBox { color: #D7DFEC; spacing: 7px; }
QProgressBar {
    background-color: #11141C;
    border: 1px solid #30384B;
    border-radius: 6px;
    height: 16px;
    text-align: center;
    color: #EAF2FF;
    font-size: 11px;
}
QProgressBar::chunk {
    background: qlineargradient(x1:0, y1:0, x2:1, y2:0, stop:0 #2D5BFF, stop:1 #18B8C9);
    border-radius: 5px;
}
"""


class DropZoneLabel(QLabel):
    """Drag-and-drop media selector zone."""

    file_dropped = Signal(str)

    def __init__(self, parent: QWidget | None = None) -> None:
        super().__init__(parent)
        self.setAcceptDrops(True)
        self.setAlignment(Qt.AlignmentFlag.AlignCenter)
        self.setWordWrap(True)
        self.setMinimumHeight(78)
        self.setText("拖拽视频或音频到这里（.mp4 / .mkv / .mov / .avi / .webm / .mp3 / .wav / .m4a）\n或点击右侧「浏览文件」选择")
        self._set_active(False)

    def _set_active(self, active: bool) -> None:
        border = "#38BDF8" if active else "#3B4A68"
        bg = "rgba(56, 189, 248, 0.10)" if active else "#111622"
        self.setStyleSheet(
            f"QLabel {{ background-color: {bg}; border: 1.5px dashed {border}; "
            "border-radius: 8px; padding: 12px; color: #C5D4EC; font-size: 12px; }"
        )

    def dragEnterEvent(self, event: QDragEnterEvent) -> None:  # type: ignore[override]
        mime = event.mimeData()
        if mime and mime.hasUrls():
            for url in mime.urls():
                p = Path(url.toLocalFile())
                if p.suffix.lower() in SUPPORTED_MEDIA_EXTS:
                    self._set_active(True)
                    event.acceptProposedAction()
                    return
        event.ignore()

    def dragLeaveEvent(self, event) -> None:  # type: ignore[override]
        self._set_active(False)
        super().dragLeaveEvent(event)

    def dropEvent(self, event: QDropEvent) -> None:  # type: ignore[override]
        self._set_active(False)
        mime = event.mimeData()
        if mime and mime.hasUrls():
            for url in mime.urls():
                local = url.toLocalFile()
                if local and Path(local).suffix.lower() in SUPPORTED_MEDIA_EXTS:
                    self.file_dropped.emit(local)
                    event.acceptProposedAction()
                    return
        event.ignore()


class VideoSrtDialog(QDialog):
    """Modal/tool dialog to extract, diarize, translate, and export local video SRT."""

    _progress_signal = Signal(int, str)
    _finished_signal = Signal(object)
    _failed_signal = Signal(str)

    def __init__(self, config: AppConfig, parent: QWidget | None = None) -> None:
        super().__init__(parent)
        self._config = copy.deepcopy(config)
        self._selected_path: Path | None = None
        self._last_output_path: Path | None = None
        self._cancel_event: threading.Event | None = None
        self._running = False

        self.setWindowTitle("KumoSub · 本地视频一键生成双语 SRT")
        self.resize(640, 560)
        self.setStyleSheet(_DIALOG_QSS)

        self._progress_signal.connect(self._on_progress)
        self._finished_signal.connect(self._on_finished)
        self._failed_signal.connect(self._on_failed)

        self._build_ui()

    def _build_ui(self) -> None:
        root = QVBoxLayout(self)
        root.setSpacing(10)

        top_row = QHBoxLayout()
        self._drop_zone = DropZoneLabel(self)
        self._drop_zone.file_dropped.connect(self.set_media_file)
        self._browse_btn = QPushButton("浏览文件...", self)
        self._browse_btn.setMinimumHeight(78)
        self._browse_btn.clicked.connect(self._on_browse)
        top_row.addWidget(self._drop_zone, 1)
        top_row.addWidget(self._browse_btn)
        root.addLayout(top_row)

        self._output_label = QLabel("输出路径：选择文件后自动生成到同目录", self)
        self._output_label.setStyleSheet("color: #8FA3C2; font-size: 11px;")
        self._output_label.setWordWrap(True)
        root.addWidget(self._output_label)

        form = QFormLayout()
        form.setSpacing(8)

        self._asr_combo = QComboBox(self)
        self._asr_combo.addItem("gpt-4o-transcribe-diarize（推荐 · 区分说话人）", "gpt-4o-transcribe-diarize")
        self._asr_combo.addItem("whisper-1（兼容备用）", "whisper-1")
        if self._config.offline_asr_model == "whisper-1":
            self._asr_combo.setCurrentIndex(1)
        form.addRow("转写模型：", self._asr_combo)

        opts_row = QHBoxLayout()
        self._bilingual_chk = QCheckBox("生成双语对照字幕", self)
        self._bilingual_chk.setChecked(self._config.offline_bilingual)
        self._bilingual_chk.toggled.connect(self._refresh_output_preview)
        self._speaker_chk = QCheckBox("多人换人加「- 」前缀", self)
        self._speaker_chk.setChecked(self._config.offline_include_speaker)
        opts_row.addWidget(self._bilingual_chk)
        opts_row.addWidget(self._speaker_chk)
        opts_row.addStretch(1)
        form.addRow("字幕格式：", opts_row)

        self._context_edit = QPlainTextEdit(self)
        self._context_edit.setFixedHeight(64)
        self._context_edit.setPlaceholderText("可选：剧名、角色人名、敬语关系与风格说明（提升人名与口语准确度）")
        self._context_edit.setPlainText(self._config.drama_context)
        form.addRow("剧集上下文：", self._context_edit)

        root.addLayout(form)

        self._progress_bar = QProgressBar(self)
        self._progress_bar.setRange(0, 100)
        self._progress_bar.setValue(0)
        root.addWidget(self._progress_bar)

        self._cost_label = QLabel("预估费用：尚未运行", self)
        self._cost_label.setStyleSheet("color: #7DD3FC; font-size: 12px;")
        root.addWidget(self._cost_label)

        self._log_edit = QPlainTextEdit(self)
        self._log_edit.setReadOnly(True)
        self._log_edit.setPlaceholderText("处理日志会在这里实时显示...")
        root.addWidget(self._log_edit, 1)

        btn_row = QHBoxLayout()
        self._open_dir_btn = QPushButton("打开输出文件夹", self)
        self._open_dir_btn.setEnabled(False)
        self._open_dir_btn.clicked.connect(self._on_open_output_dir)
        btn_row.addWidget(self._open_dir_btn)
        btn_row.addStretch(1)

        self._cancel_btn = QPushButton("取消任务", self)
        self._cancel_btn.setEnabled(False)
        self._cancel_btn.clicked.connect(self._on_cancel)
        btn_row.addWidget(self._cancel_btn)

        self._start_btn = QPushButton("开始生成 SRT", self)
        self._start_btn.setObjectName("primaryBtn")
        self._start_btn.setEnabled(False)
        self._start_btn.clicked.connect(self._on_start)
        btn_row.addWidget(self._start_btn)

        self._close_btn = QPushButton("关闭", self)
        self._close_btn.clicked.connect(self.close)
        btn_row.addWidget(self._close_btn)
        root.addLayout(btn_row)

    def _on_browse(self) -> None:
        exts = " ".join(f"*{e}" for e in sorted(SUPPORTED_MEDIA_EXTS))
        path, _ = QFileDialog.getOpenFileName(
            self,
            "选择视频或音频文件",
            "",
            f"媒体文件 ({exts});;所有文件 (*.*)",
        )
        if path:
            self.set_media_file(path)

    def set_media_file(self, path: str | Path) -> None:
        p = Path(path)
        self._selected_path = p
        self._drop_zone.setText(f"已选择：{p.name}\n{p}")
        self._start_btn.setEnabled(not self._running)
        self._refresh_output_preview()

    def _refresh_output_preview(self) -> None:
        if self._selected_path is None:
            return
        out = default_output_srt_path(
            self._selected_path,
            bilingual=self._bilingual_chk.isChecked(),
        )
        self._output_label.setText(f"输出路径：{out}")

    def append_log(self, text: str) -> None:
        self._log_edit.appendPlainText(text)

    def set_progress_summary(self, pct: int, cost_text: str) -> None:
        self._progress_bar.setValue(max(0, min(100, int(pct))))
        self._cost_label.setText(cost_text)

    def _on_start(self) -> None:
        if self._selected_path is None or self._running:
            return
        self._running = True
        self._cancel_event = threading.Event()
        self._start_btn.setEnabled(False)
        self._browse_btn.setEnabled(False)
        self._cancel_btn.setEnabled(True)
        self._open_dir_btn.setEnabled(False)
        self._progress_bar.setValue(0)
        self._cost_label.setText("预估费用：处理中...")
        self._log_edit.clear()

        cfg = copy.deepcopy(self._config)
        cfg.offline_asr_model = str(self._asr_combo.currentData() or "gpt-4o-transcribe-diarize")
        cfg.offline_bilingual = self._bilingual_chk.isChecked()
        cfg.offline_include_speaker = self._speaker_chk.isChecked()
        cfg.drama_context = self._context_edit.toPlainText().strip()
        src = self._selected_path
        cancel_ev = self._cancel_event

        def _worker() -> None:
            try:
                result = asyncio.run(
                    generate_srt_for_video(
                        src,
                        cfg,
                        progress_cb=lambda pct, msg: self._progress_signal.emit(pct, msg),
                        cancel_event=cancel_ev,
                    )
                )
                self._finished_signal.emit(result)
            except InterruptedError:
                self._failed_signal.emit("已取消生成任务。")
            except Exception as exc:
                self._failed_signal.emit(str(exc))

        threading.Thread(target=_worker, daemon=True).start()

    def _on_cancel(self) -> None:
        if self._cancel_event is not None:
            self._cancel_event.set()
            self._cancel_btn.setEnabled(False)
            self.append_log("正在请求取消...")

    def _on_progress(self, pct: int, msg: str) -> None:
        self._progress_bar.setValue(max(0, min(100, pct)))
        self.append_log(f"[{pct:3d}%] {msg}")

    def _on_finished(self, obj: object) -> None:
        self._running = False
        self._start_btn.setEnabled(True)
        self._browse_btn.setEnabled(True)
        self._cancel_btn.setEnabled(False)
        if not isinstance(obj, OfflineSrtResult):
            return
        self._last_output_path = obj.output_path
        self._open_dir_btn.setEnabled(True)
        self._progress_bar.setValue(100)
        total_tok = obj.prompt_tokens + obj.completion_tokens
        cny = obj.total_cost_usd * 7.2
        self._cost_label.setText(
            f"预估费用：约 ${obj.total_cost_usd:.4f} (¥{cny:.2f})"
            f" · 转写 {obj.duration_seconds / 60.0:.1f} 分钟 (${obj.audio_cost_usd:.4f})"
            f" · 翻译 {total_tok:,} Token (${obj.text_cost_usd:.4f})"
        )
        self.append_log(f"✓ 导出成功：{obj.output_path}（共 {len(obj.segments)} 条）")
        if obj.fallback_used:
            self.append_log("提示：接口不支持 diarized_json，已自动回退 whisper-1 完成转写。")

    def _on_failed(self, msg: str) -> None:
        self._running = False
        self._start_btn.setEnabled(self._selected_path is not None)
        self._browse_btn.setEnabled(True)
        self._cancel_btn.setEnabled(False)
        self._cost_label.setText("预估费用：任务未完成")
        self.append_log(f"✗ {msg}")

    def _on_open_output_dir(self) -> None:
        target = self._last_output_path
        if target is None:
            return
        folder = target.parent
        if sys.platform == "win32":
            os.startfile(str(folder))  # type: ignore[attr-defined]
        elif sys.platform == "darwin":
            subprocess.Popen(["open", str(folder)])
        else:
            subprocess.Popen(["xdg-open", str(folder)])

    def closeEvent(self, event) -> None:  # type: ignore[override]
        if self._cancel_event is not None and self._running:
            self._cancel_event.set()
        super().closeEvent(event)
