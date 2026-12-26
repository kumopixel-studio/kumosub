"""System tray icon with programmatic QPainter artwork."""

from __future__ import annotations

from PySide6.QtCore import QRectF, Qt, Signal
from PySide6.QtGui import QAction, QColor, QFont, QIcon, QLinearGradient, QPainter, QPixmap
from PySide6.QtWidgets import QMenu, QSystemTrayIcon, QWidget


def create_app_icon(size: int = 64) -> QIcon:
    """Generate a crisp dark-indigo 'KS' subtitle icon without external assets."""
    pixmap = QPixmap(size, size)
    pixmap.fill(Qt.GlobalColor.transparent)
    painter = QPainter(pixmap)
    painter.setRenderHint(QPainter.RenderHint.Antialiasing, True)

    grad = QLinearGradient(0, 0, size, size)
    grad.setColorAt(0.0, QColor("#2D5BFF"))
    grad.setColorAt(1.0, QColor("#18B8C9"))
    painter.setBrush(grad)
    painter.setPen(Qt.PenStyle.NoPen)
    painter.drawRoundedRect(QRectF(4, 4, size - 8, size - 8), size * 0.24, size * 0.24)

    # Small subtitle bars near bottom
    painter.setBrush(QColor(255, 255, 255, 215))
    painter.drawRoundedRect(QRectF(size * 0.20, size * 0.66, size * 0.60, size * 0.08), 3, 3)
    painter.setBrush(QColor(255, 232, 178, 225))
    painter.drawRoundedRect(QRectF(size * 0.28, size * 0.78, size * 0.44, size * 0.07), 3, 3)

    painter.setPen(QColor("#FFFFFF"))
    font = QFont("Microsoft YaHei UI", int(size * 0.34))
    font.setBold(True)
    painter.setFont(font)
    painter.drawText(QRectF(0, 0, size, size * 0.70), Qt.AlignmentFlag.AlignCenter, "字")
    painter.end()
    return QIcon(pixmap)


class TrayController(QSystemTrayIcon):
    """System tray controller synced with overlay and pipeline state."""

    toggle_visibility_requested = Signal()
    toggle_run_requested = Signal()
    toggle_lock_requested = Signal()
    toggle_bilingual_requested = Signal()
    video_srt_requested = Signal()
    export_srt_requested = Signal()
    settings_requested = Signal()
    quit_requested = Signal()

    def __init__(self, parent: QWidget | None = None) -> None:
        super().__init__(create_app_icon(), parent)
        self.setToolTip("KumoSub 实时双语字幕")

        menu = QMenu(parent)
        self._vis_action = QAction("显示 / 隐藏字幕窗", menu)
        self._vis_action.triggered.connect(self.toggle_visibility_requested.emit)
        menu.addAction(self._vis_action)

        self._run_action = QAction("开始字幕 (Ctrl+Alt+S)", menu)
        self._run_action.triggered.connect(self.toggle_run_requested.emit)
        menu.addAction(self._run_action)

        self._lock_action = QAction("开启鼠标穿透 (Ctrl+Alt+L)", menu)
        self._lock_action.triggered.connect(self.toggle_lock_requested.emit)
        menu.addAction(self._lock_action)

        self._bi_action = QAction("切换双语 / 仅中文 (Ctrl+Alt+B)", menu)
        self._bi_action.triggered.connect(self.toggle_bilingual_requested.emit)
        menu.addAction(self._bi_action)

        menu.addSeparator()
        video_srt_action = QAction("本地视频生成 SRT...", menu)
        video_srt_action.triggered.connect(self.video_srt_requested.emit)
        menu.addAction(video_srt_action)

        export_action = QAction("导出 SRT 字幕...", menu)
        export_action.triggered.connect(self.export_srt_requested.emit)
        menu.addAction(export_action)

        settings_action = QAction("设置...", menu)
        settings_action.triggered.connect(self.settings_requested.emit)
        menu.addAction(settings_action)

        menu.addSeparator()
        quit_action = QAction("退出 KumoSub", menu)
        quit_action.triggered.connect(self.quit_requested.emit)
        menu.addAction(quit_action)

        self.setContextMenu(menu)
        self.activated.connect(self._on_activated)

    def _on_activated(self, reason: QSystemTrayIcon.ActivationReason) -> None:
        if reason == QSystemTrayIcon.ActivationReason.DoubleClick:
            self.toggle_visibility_requested.emit()

    def update_state(self, *, running: bool, click_through: bool) -> None:
        self._run_action.setText(
            "暂停字幕 (Ctrl+Alt+S)" if running else "开始字幕 (Ctrl+Alt+S)"
        )
        self._lock_action.setText(
            "解锁鼠标穿透 (Ctrl+Alt+L)" if click_through else "开启鼠标穿透 (Ctrl+Alt+L)"
        )
