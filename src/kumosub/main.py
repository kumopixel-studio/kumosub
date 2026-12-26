"""Application entrypoint wiring OverlayWindow, SettingsDialog, Tray, and Pipeline."""

from __future__ import annotations

import logging
import sys
from datetime import datetime

from PySide6.QtCore import QObject
from PySide6.QtWidgets import QApplication, QFileDialog, QSystemTrayIcon

from kumosub.config import (
    MODE_DIRECT,
    MODE_REALTIME,
    MODE_SEGMENT,
    MODE_SIMULTANEOUS,
    AppConfig,
    load_config,
    save_config,
)
from kumosub.pipeline import SubtitlePipeline
from kumosub.ui.overlay import OverlayWindow
from kumosub.ui.settings_dialog import SettingsDialog
from kumosub.ui.tray import TrayController, create_app_icon
from kumosub.ui.video_srt_dialog import VideoSrtDialog
from kumosub.ui.win32_utils import GlobalHotkeyFilter, HotkeyEmitter

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
)
logger = logging.getLogger(__name__)


class KumoSubApp(QObject):
    """Coordinates desktop UI, global hotkeys, tray icon, and async pipeline."""

    def __init__(self, app: QApplication) -> None:
        super().__init__()
        self._app = app
        self._config: AppConfig = load_config()
        self._pipeline = SubtitlePipeline(self._config, self)
        self._overlay = OverlayWindow(self._config)
        self._tray = TrayController(self._overlay)
        self._active_settings_dialog: SettingsDialog | None = None

        self._hotkey_emitter = HotkeyEmitter(self)
        self._hotkey_filter = GlobalHotkeyFilter(self._hotkey_emitter)

        self._wire_signals()
        failed_hotkeys = self._hotkey_filter.register_defaults()
        self._app.installNativeEventFilter(self._hotkey_filter)
        if failed_hotkeys:
            logger.warning("Failed hotkeys: %s", ", ".join(failed_hotkeys))

        if QSystemTrayIcon.isSystemTrayAvailable():
            self._tray.show()
        self._overlay.show()
        self._tray.update_state(running=False, click_through=False)

    def _wire_signals(self) -> None:
        # Overlay controls
        self._overlay.toggle_run_requested.connect(self.toggle_running)
        self._overlay.toggle_bilingual_requested.connect(self.toggle_bilingual)
        self._overlay.toggle_mode_requested.connect(self.toggle_mode)
        self._overlay.settings_requested.connect(self.open_settings)
        self._overlay.toggle_lock_requested.connect(self.toggle_lock)
        self._overlay.video_srt_requested.connect(self.open_video_srt_dialog)
        self._overlay.export_srt_requested.connect(self.export_srt)
        self._overlay.quit_requested.connect(self.quit)
        self._overlay.geometry_changed.connect(self._on_geometry_changed)

        # Tray controls
        self._tray.toggle_visibility_requested.connect(self.toggle_visibility)
        self._tray.toggle_run_requested.connect(self.toggle_running)
        self._tray.toggle_lock_requested.connect(self.toggle_lock)
        self._tray.toggle_bilingual_requested.connect(self.toggle_bilingual)
        self._tray.video_srt_requested.connect(self.open_video_srt_dialog)
        self._tray.export_srt_requested.connect(self.export_srt)
        self._tray.settings_requested.connect(self.open_settings)
        self._tray.quit_requested.connect(self.quit)

        # Global hotkeys
        self._hotkey_emitter.toggle_lock.connect(self.toggle_lock)
        self._hotkey_emitter.toggle_start.connect(self.toggle_running)
        self._hotkey_emitter.toggle_bilingual.connect(self.toggle_bilingual)

        # Pipeline signals
        self._pipeline.display_updated.connect(self._overlay.update_subtitles)
        self._pipeline.status_changed.connect(self._overlay.set_status)
        self._pipeline.error_occurred.connect(lambda msg: self._overlay.show_toast(msg, 4200))
        self._pipeline.running_changed.connect(self._on_running_changed)
        self._pipeline.level_updated.connect(self._on_level_updated)
        self._pipeline.mode_auto_fallback.connect(self._on_mode_auto_fallback)

    def _on_mode_auto_fallback(self, new_mode: str, msg: str) -> None:
        self._config.mode = new_mode
        self._overlay.apply_config(self._config)
        self._overlay.show_toast(msg, 4500)

    def _on_running_changed(self, running: bool) -> None:
        self._overlay.set_running(running)
        self._tray.update_state(
            running=running, click_through=self._overlay.is_click_through()
        )

    def _on_level_updated(self, level: float) -> None:
        if self._active_settings_dialog is not None:
            self._active_settings_dialog.set_level(level)

    def _on_geometry_changed(self, x: int, y: int, w: int, h: int) -> None:
        self._config.window_x = x
        self._config.window_y = y
        self._config.window_w = w
        self._config.window_h = h
        save_config(self._config)

    def toggle_visibility(self) -> None:
        if self._overlay.isVisible():
            self._overlay.hide()
        else:
            self._overlay.show()
            self._overlay.raise_()

    def toggle_running(self) -> None:
        if self._pipeline.is_running:
            self._pipeline.stop()
            self._overlay.show_toast("已暂停字幕")
        else:
            if not self._config.effective_api_key():
                self.open_settings()
                return
            self._pipeline.update_config(self._config)
            self._pipeline.start()

    def toggle_bilingual(self) -> None:
        self._config.bilingual = not self._config.bilingual
        save_config(self._config)
        self._overlay.apply_config(self._config)
        self._overlay.show_toast("已切换为双语字幕" if self._config.bilingual else "已切换为仅中文字幕")

    def toggle_mode(self) -> None:
        cycle = {
            MODE_DIRECT: MODE_REALTIME,
            MODE_REALTIME: MODE_SIMULTANEOUS,
            MODE_SIMULTANEOUS: MODE_SEGMENT,
            MODE_SEGMENT: MODE_DIRECT,
        }
        labels = {
            MODE_DIRECT: "听音精译 · 低延迟说人话 (gpt-realtime-2.1)",
            MODE_REALTIME: "流式精翻 · 字幕组级",
            MODE_SIMULTANEOUS: "纯速记同传 (gpt-realtime-translate)",
            MODE_SEGMENT: "省钱精翻 · 分句模式 (gpt-transcribe)",
        }
        new_mode = cycle.get(self._config.normalized_mode(), MODE_DIRECT)
        self._config.mode = new_mode
        save_config(self._config)
        self._overlay.apply_config(self._config)
        self._overlay.show_toast(f"已切换模式：{labels[new_mode]}")
        if self._pipeline.is_running:
            self._pipeline.stop()
            self._pipeline.update_config(self._config)
            self._pipeline.start()

    def toggle_lock(self) -> None:
        new_state = not self._overlay.is_click_through()
        self._overlay.set_click_through(new_state)
        self._tray.update_state(
            running=self._pipeline.is_running, click_through=new_state
        )
        if QSystemTrayIcon.isSystemTrayAvailable() and new_state:
            self._tray.showMessage(
                "KumoSub 已开启鼠标穿透",
                "按 Ctrl+Alt+L 可随时解锁并调整字幕窗位置。",
                QSystemTrayIcon.MessageIcon.Information,
                2500,
            )
        elif not new_state:
            self._overlay.show_toast("已解锁鼠标穿透")

    def open_settings(self) -> None:
        if self._overlay.is_click_through():
            self.toggle_lock()
        dialog = SettingsDialog(self._config, self._overlay)
        self._active_settings_dialog = dialog
        try:
            if dialog.exec():
                new_cfg = dialog.result_config()
                was_running = self._pipeline.is_running
                restart_needed = was_running and (
                    new_cfg.provider != self._config.provider
                    or new_cfg.api_key != self._config.api_key
                    or new_cfg.base_url != self._config.base_url
                    or new_cfg.proxy != self._config.proxy
                    or new_cfg.mode != self._config.mode
                    or new_cfg.direct_model != self._config.direct_model
                    or new_cfg.asr_model_realtime != self._config.asr_model_realtime
                    or new_cfg.simultaneous_model != self._config.simultaneous_model
                    or new_cfg.simultaneous_input_asr != self._config.simultaneous_input_asr
                    or new_cfg.noise_reduction != self._config.noise_reduction
                    or new_cfg.audio_device_name != self._config.audio_device_name
                    or new_cfg.source_language != self._config.source_language
                    or new_cfg.drama_context != self._config.drama_context
                    or new_cfg.vad_threshold != self._config.vad_threshold
                    or new_cfg.silence_duration_ms != self._config.silence_duration_ms
                    or new_cfg.max_turn_seconds != self._config.max_turn_seconds
                )
                self._config = new_cfg
                save_config(self._config)
                self._overlay.apply_config(self._config)
                self._pipeline.update_config(self._config)
                if restart_needed:
                    self._pipeline.stop()
                    self._pipeline.start()
                self._overlay.show_toast("设置已保存")
        finally:
            self._active_settings_dialog = None

    def open_video_srt_dialog(self) -> None:
        if self._overlay.is_click_through():
            self.toggle_lock()
        dialog = VideoSrtDialog(self._config, self._overlay)
        dialog.exec()

    def export_srt(self) -> None:
        if self._overlay.is_click_through():
            self.toggle_lock()
        default_name = f"kumosub_{datetime.now().strftime('%Y%m%d_%H%M%S')}.srt"
        path, _ = QFileDialog.getSaveFileName(
            self._overlay,
            "导出 SRT 字幕",
            default_name,
            "SRT 字幕文件 (*.srt);;所有文件 (*.*)",
        )
        if not path:
            return
        count = self._pipeline.export_srt(path, bilingual=self._config.bilingual)
        self._overlay.show_toast(f"已导出 {count} 条字幕")

    def quit(self) -> None:
        self._hotkey_filter.unregister_all()
        self._pipeline.stop()
        self._tray.hide()
        self._overlay.close()
        self._app.quit()


def main() -> int:
    app = QApplication(sys.argv)
    app.setApplicationName("KumoSub")
    app.setQuitOnLastWindowClosed(False)
    app.setWindowIcon(create_app_icon())
    controller = KumoSubApp(app)
    # Keep controller alive for the full event loop lifetime.
    app.setProperty("kumosub_controller", controller)
    return app.exec()


if __name__ == "__main__":
    raise SystemExit(main())
