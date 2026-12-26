"""Frameless translucent always-on-top bilingual subtitle overlay window."""

from __future__ import annotations

from PySide6.QtCore import QEvent, QPoint, QRectF, Qt, QTimer, Signal
from PySide6.QtGui import (
    QColor,
    QFont,
    QGuiApplication,
    QMouseEvent,
    QPainter,
    QPainterPath,
    QPen,
)
from PySide6.QtWidgets import (
    QGraphicsDropShadowEffect,
    QHBoxLayout,
    QLabel,
    QPushButton,
    QSizePolicy,
    QVBoxLayout,
    QWidget,
)

from kumosub.config import (
    MODE_DIRECT,
    MODE_REALTIME,
    MODE_SEGMENT,
    MODE_SIMULTANEOUS,
    AppConfig,
)
from kumosub.models import SubtitleEntry
from kumosub.ui.win32_utils import set_click_through

_RESIZE_MARGIN = 16


def _apply_text_shadow(label: QLabel, blur: int = 8, alpha: int = 210) -> None:
    effect = QGraphicsDropShadowEffect(label)
    effect.setBlurRadius(blur)
    effect.setOffset(0, 1)
    effect.setColor(QColor(0, 0, 0, alpha))
    label.setGraphicsEffect(effect)


class OverlayWindow(QWidget):
    """Sleek floating subtitle bar with auto-hiding hover controls."""

    toggle_run_requested = Signal()
    toggle_bilingual_requested = Signal()
    toggle_mode_requested = Signal()
    settings_requested = Signal()
    toggle_lock_requested = Signal()
    video_srt_requested = Signal()
    export_srt_requested = Signal()
    quit_requested = Signal()
    geometry_changed = Signal(int, int, int, int)

    def __init__(self, config: AppConfig, parent: QWidget | None = None) -> None:
        super().__init__(parent)
        self._config = config
        self._hovered = False
        self._is_running = False
        self._click_through = False
        self._status_text = "准备就绪"
        self._prev_entry: SubtitleEntry | None = None
        self._curr_entry: SubtitleEntry | None = None

        self._drag_pos: QPoint | None = None
        self._resizing = False
        self._resize_start_global: QPoint | None = None
        self._resize_start_geo = (0, 0)

        self._toast_timer = QTimer(self)
        self._toast_timer.setSingleShot(True)
        self._toast_timer.timeout.connect(self._on_toast_timeout)
        self._toast_text = ""

        self.setWindowTitle("KumoSub")
        self.setWindowFlags(
            Qt.WindowType.FramelessWindowHint
            | Qt.WindowType.WindowStaysOnTopHint
            | Qt.WindowType.Tool
        )
        self.setAttribute(Qt.WidgetAttribute.WA_TranslucentBackground, True)
        self.setAttribute(Qt.WidgetAttribute.WA_NoSystemBackground, True)
        self.setMouseTracking(True)
        self.setMinimumSize(460, 118)

        self._build_ui()
        self.apply_config(config)
        self._restore_geometry(config)
        self._refresh_text()

    def _build_ui(self) -> None:
        root = QVBoxLayout(self)
        root.setContentsMargins(20, 10, 20, 14)
        root.setSpacing(4)

        # Hover toolbar
        self._toolbar = QWidget(self)
        tb_layout = QHBoxLayout(self._toolbar)
        tb_layout.setContentsMargins(0, 0, 0, 2)
        tb_layout.setSpacing(6)

        self._status_label = QLabel("● 准备就绪", self._toolbar)
        self._status_label.setStyleSheet(
            "color: rgba(200, 212, 230, 220); font-size: 11px; padding: 2px 6px;"
        )
        tb_layout.addWidget(self._status_label)
        tb_layout.addStretch(1)

        btn_style = (
            "QPushButton {"
            "  background-color: rgba(32, 38, 48, 225);"
            "  color: #EEF2F8;"
            "  border: 1px solid rgba(255, 255, 255, 38);"
            "  border-radius: 6px;"
            "  padding: 3px 9px;"
            "  font-size: 12px;"
            "}"
            "QPushButton:hover {"
            "  background-color: rgba(58, 72, 96, 240);"
            "  border-color: rgba(130, 190, 255, 130);"
            "}"
            "QPushButton:pressed {"
            "  background-color: rgba(26, 32, 42, 245);"
            "}"
        )

        self._run_btn = QPushButton("▶ 开始", self._toolbar)
        self._run_btn.setStyleSheet(btn_style)
        self._run_btn.setCursor(Qt.CursorShape.PointingHandCursor)
        self._run_btn.setToolTip("开始 / 暂停字幕 (Ctrl+Alt+S)")
        self._run_btn.clicked.connect(self.toggle_run_requested.emit)
        tb_layout.addWidget(self._run_btn)

        self._bilingual_btn = QPushButton("双语", self._toolbar)
        self._bilingual_btn.setStyleSheet(btn_style)
        self._bilingual_btn.setCursor(Qt.CursorShape.PointingHandCursor)
        self._bilingual_btn.setToolTip("切换双语 / 仅中文 (Ctrl+Alt+B)")
        self._bilingual_btn.clicked.connect(self.toggle_bilingual_requested.emit)
        tb_layout.addWidget(self._bilingual_btn)

        self._mode_btn = QPushButton("听译", self._toolbar)
        self._mode_btn.setStyleSheet(btn_style)
        self._mode_btn.setCursor(Qt.CursorShape.PointingHandCursor)
        self._mode_btn.setToolTip("点击切换：听音精译 / 流式精翻 / 纯同传 / 分句精翻")
        self._mode_btn.clicked.connect(self.toggle_mode_requested.emit)
        tb_layout.addWidget(self._mode_btn)

        self._settings_btn = QPushButton("⚙ 设置", self._toolbar)
        self._settings_btn.setStyleSheet(btn_style)
        self._settings_btn.setCursor(Qt.CursorShape.PointingHandCursor)
        self._settings_btn.clicked.connect(self.settings_requested.emit)
        tb_layout.addWidget(self._settings_btn)

        self._lock_btn = QPushButton("🔒 穿透", self._toolbar)
        self._lock_btn.setStyleSheet(btn_style)
        self._lock_btn.setCursor(Qt.CursorShape.PointingHandCursor)
        self._lock_btn.setToolTip("开启鼠标穿透，按 Ctrl+Alt+L 解锁")
        self._lock_btn.clicked.connect(self.toggle_lock_requested.emit)
        tb_layout.addWidget(self._lock_btn)

        self._video_srt_btn = QPushButton("🎬 视频SRT", self._toolbar)
        self._video_srt_btn.setStyleSheet(btn_style)
        self._video_srt_btn.setCursor(Qt.CursorShape.PointingHandCursor)
        self._video_srt_btn.setToolTip("本地视频一键生成区分说话人的双语 SRT 字幕")
        self._video_srt_btn.clicked.connect(self.video_srt_requested.emit)
        tb_layout.addWidget(self._video_srt_btn)

        self._export_btn = QPushButton("💾 导出SRT", self._toolbar)
        self._export_btn.setStyleSheet(btn_style)
        self._export_btn.setCursor(Qt.CursorShape.PointingHandCursor)
        self._export_btn.clicked.connect(self.export_srt_requested.emit)
        tb_layout.addWidget(self._export_btn)

        close_style = btn_style.replace(
            "rgba(58, 72, 96, 240)", "rgba(185, 58, 58, 240)"
        )
        self._quit_btn = QPushButton("✕", self._toolbar)
        self._quit_btn.setStyleSheet(close_style)
        self._quit_btn.setFixedWidth(28)
        self._quit_btn.setCursor(Qt.CursorShape.PointingHandCursor)
        self._quit_btn.setToolTip("退出 KumoSub")
        self._quit_btn.clicked.connect(self.quit_requested.emit)
        tb_layout.addWidget(self._quit_btn)

        root.addWidget(self._toolbar)

        # Subtitle lines container
        self._lines_container = QWidget(self)
        self._lines_layout = QVBoxLayout(self._lines_container)
        self._lines_layout.setContentsMargins(0, 0, 0, 0)
        self._lines_layout.setSpacing(3)

        self._history_label = QLabel("", self._lines_container)
        self._history_label.setAlignment(Qt.AlignmentFlag.AlignCenter)
        self._history_label.setWordWrap(True)
        self._history_label.setSizePolicy(
            QSizePolicy.Policy.Expanding, QSizePolicy.Policy.Preferred
        )
        _apply_text_shadow(self._history_label, blur=6, alpha=180)

        self._source_label = QLabel("", self._lines_container)
        self._source_label.setAlignment(Qt.AlignmentFlag.AlignCenter)
        self._source_label.setWordWrap(True)
        self._source_label.setSizePolicy(
            QSizePolicy.Policy.Expanding, QSizePolicy.Policy.Preferred
        )
        _apply_text_shadow(self._source_label, blur=7, alpha=200)

        self._zh_label = QLabel("", self._lines_container)
        self._zh_label.setAlignment(Qt.AlignmentFlag.AlignCenter)
        self._zh_label.setWordWrap(True)
        self._zh_label.setSizePolicy(
            QSizePolicy.Policy.Expanding, QSizePolicy.Policy.Expanding
        )
        _apply_text_shadow(self._zh_label, blur=10, alpha=230)

        root.addWidget(self._lines_container, 1)
        self._rebuild_line_order()

    def _rebuild_line_order(self) -> None:
        while self._lines_layout.count():
            self._lines_layout.takeAt(0)
        self._lines_layout.addWidget(self._history_label)
        if self._config.source_on_top:
            self._lines_layout.addWidget(self._source_label)
            self._lines_layout.addWidget(self._zh_label)
        else:
            self._lines_layout.addWidget(self._zh_label)
            self._lines_layout.addWidget(self._source_label)

    def _restore_geometry(self, config: AppConfig) -> None:
        w = max(460, int(config.window_w or 980))
        h = max(118, int(config.window_h or 176))
        if config.window_x is not None and config.window_y is not None:
            self.setGeometry(int(config.window_x), int(config.window_y), w, h)
            return
        screen = QGuiApplication.primaryScreen()
        if screen is not None:
            avail = screen.availableGeometry()
            x = avail.x() + (avail.width() - w) // 2
            y = avail.y() + avail.height() - h - 56
            self.setGeometry(x, y, w, h)
        else:
            self.resize(w, h)

    def apply_config(self, config: AppConfig) -> None:
        self._config = config
        self._bilingual_btn.setText("双语" if config.bilingual else "仅中文")
        mode_text = {
            MODE_DIRECT: "听译",
            MODE_REALTIME: "流式",
            MODE_SIMULTANEOUS: "同传",
            MODE_SEGMENT: "分句",
        }.get(config.normalized_mode(), "听译")
        self._mode_btn.setText(mode_text)

        hist_font = QFont("Microsoft YaHei UI", max(10, int(config.source_font_size) - 2))
        self._history_label.setFont(hist_font)
        self._history_label.setStyleSheet("color: rgba(210, 220, 232, 165);")

        src_font = QFont("Yu Gothic UI", max(11, int(config.source_font_size)))
        src_font.setFamilies(["Yu Gothic UI", "Meiryo", "Microsoft YaHei UI"])
        self._source_label.setFont(src_font)

        zh_font = QFont("Microsoft YaHei UI", max(14, int(config.zh_font_size)))
        zh_font.setBold(True)
        self._zh_label.setFont(zh_font)

        self._rebuild_line_order()
        self._update_toolbar_visibility()
        self._refresh_text()
        self.update()

    def set_running(self, running: bool) -> None:
        self._is_running = running
        self._run_btn.setText("⏸ 暂停" if running else "▶ 开始")
        self._update_toolbar_visibility()
        self._refresh_text()
        self.update()

    def set_status(self, status: str) -> None:
        self._status_text = status
        dot = "🟢" if self._is_running and ("已连接" in status or "运行中" in status) else "●"
        self._status_label.setText(f"{dot} {status}")

    def show_toast(self, text: str, duration_ms: int = 2600) -> None:
        self._toast_text = text
        self._status_label.setText(f"✦ {text}")
        self._toolbar.setVisible(True)
        self._toast_timer.start(duration_ms)

    def _on_toast_timeout(self) -> None:
        self._toast_text = ""
        self.set_status(self._status_text)
        self._update_toolbar_visibility()

    def set_click_through(self, enabled: bool) -> None:
        self._click_through = enabled
        self._lock_btn.setText("🔓 解锁" if enabled else "🔒 穿透")
        set_click_through(int(self.winId()), enabled)
        if enabled:
            self._hovered = False
        self._update_toolbar_visibility()
        self.update()

    def is_click_through(self) -> bool:
        return self._click_through

    def update_subtitles(
        self, prev_entry: SubtitleEntry | None, curr_entry: SubtitleEntry | None
    ) -> None:
        self._prev_entry = prev_entry
        self._curr_entry = curr_entry
        self._refresh_text()

    def _refresh_text(self) -> None:
        if self._curr_entry is None:
            self._history_label.setVisible(False)
            self._source_label.setVisible(False)
            self._zh_label.setVisible(True)
            if not self._config.effective_api_key():
                hint = "点击右上角 ⚙ 设置 OpenAI API Key 后即可开始追剧字幕"
            elif not self._is_running:
                hint = "点击 ▶ 开始（或按 Ctrl+Alt+S）开启实时双语字幕"
            else:
                hint = "正在监听系统声音，等待台词..."
            self._zh_label.setStyleSheet("color: rgba(235, 240, 248, 200);")
            self._zh_label.setText(hint)
            return

        show_hist = self._config.show_history_line and self._prev_entry is not None
        if show_hist and self._prev_entry is not None:
            hist_text = self._prev_entry.translated_text or self._prev_entry.source_text
            self._history_label.setText(hist_text)
            self._history_label.setVisible(bool(hist_text.strip()))
        else:
            self._history_label.setVisible(False)

        show_src = self._config.bilingual and bool(self._curr_entry.source_text.strip())
        self._source_label.setVisible(show_src)
        if show_src:
            src_color = (
                "rgba(225, 232, 242, 238)"
                if self._curr_entry.source_final
                else "rgba(182, 198, 222, 205)"
            )
            self._source_label.setStyleSheet(f"color: {src_color};")
            self._source_label.setText(self._curr_entry.source_text)

        zh_text = self._curr_entry.translated_text.strip()
        if zh_text:
            zh_color = (
                "#FFFFFF"
                if self._curr_entry.translation_final
                else "rgba(255, 232, 178, 235)"
            )
            self._zh_label.setStyleSheet(f"color: {zh_color};")
            self._zh_label.setText(zh_text)
        elif not show_src:
            self._zh_label.setStyleSheet("color: rgba(210, 220, 235, 190);")
            self._zh_label.setText("...")
        else:
            self._zh_label.setText("")
        self._zh_label.setVisible(bool(zh_text) or not show_src)

    def _update_toolbar_visibility(self) -> None:
        if self._click_through:
            self._toolbar.setVisible(False)
            return
        should_show = (
            self._hovered
            or not self._is_running
            or not self._config.effective_api_key()
            or bool(self._toast_text)
        )
        self._toolbar.setVisible(should_show)

    def paintEvent(self, event) -> None:  # type: ignore[override]
        painter = QPainter(self)
        painter.setRenderHint(QPainter.RenderHint.Antialiasing, True)
        rect = QRectF(self.rect()).adjusted(1.5, 1.5, -1.5, -1.5)
        path = QPainterPath()
        path.addRoundedRect(rect, 14.0, 14.0)

        alpha = max(0, min(255, int(self._config.bg_opacity)))
        if self._curr_entry is None and alpha < 140:
            alpha = 140
        painter.fillPath(path, QColor(12, 14, 18, alpha))

        if self._hovered and not self._click_through:
            pen = QPen(QColor(150, 195, 255, 120), 1.2)
            painter.setPen(pen)
            painter.drawPath(path)

            # Subtle bottom-right resize grip indicator
            grip_pen = QPen(QColor(210, 220, 238, 130), 1.5)
            painter.setPen(grip_pen)
            r = self.rect()
            for offset in (5, 10):
                painter.drawLine(
                    r.right() - offset,
                    r.bottom() - 3,
                    r.right() - 3,
                    r.bottom() - offset,
                )

    def enterEvent(self, event: QEvent) -> None:  # type: ignore[override]
        if not self._click_through:
            self._hovered = True
            self._update_toolbar_visibility()
            self.update()
        super().enterEvent(event)

    def leaveEvent(self, event: QEvent) -> None:  # type: ignore[override]
        self._hovered = False
        self._update_toolbar_visibility()
        self.update()
        super().leaveEvent(event)

    def _in_resize_corner(self, pos: QPoint) -> bool:
        return (
            pos.x() >= self.width() - _RESIZE_MARGIN
            and pos.y() >= self.height() - _RESIZE_MARGIN
        )

    def mousePressEvent(self, event: QMouseEvent) -> None:  # type: ignore[override]
        if event.button() == Qt.MouseButton.LeftButton and not self._click_through:
            pos = event.position().toPoint()
            if self._in_resize_corner(pos):
                self._resizing = True
                self._resize_start_global = event.globalPosition().toPoint()
                self._resize_start_geo = (self.width(), self.height())
            else:
                self._drag_pos = event.globalPosition().toPoint() - self.frameGeometry().topLeft()
            event.accept()
            return
        super().mousePressEvent(event)

    def mouseMoveEvent(self, event: QMouseEvent) -> None:  # type: ignore[override]
        if self._click_through:
            return
        pos = event.position().toPoint()
        if self._resizing and self._resize_start_global is not None:
            delta = event.globalPosition().toPoint() - self._resize_start_global
            new_w = max(self.minimumWidth(), self._resize_start_geo[0] + delta.x())
            new_h = max(self.minimumHeight(), self._resize_start_geo[1] + delta.y())
            self.resize(new_w, new_h)
            event.accept()
            return
        if self._drag_pos is not None:
            self.move(event.globalPosition().toPoint() - self._drag_pos)
            event.accept()
            return
        if self._in_resize_corner(pos):
            self.setCursor(Qt.CursorShape.SizeFDiagCursor)
        else:
            self.setCursor(Qt.CursorShape.OpenHandCursor)
        super().mouseMoveEvent(event)

    def mouseReleaseEvent(self, event: QMouseEvent) -> None:  # type: ignore[override]
        if self._resizing or self._drag_pos is not None:
            self._resizing = False
            self._drag_pos = None
            self._resize_start_global = None
            geo = self.geometry()
            self.geometry_changed.emit(geo.x(), geo.y(), geo.width(), geo.height())
            event.accept()
            return
        super().mouseReleaseEvent(event)
