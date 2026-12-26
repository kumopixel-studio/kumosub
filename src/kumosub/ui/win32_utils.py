"""Windows Win32 helpers for click-through overlay and global hotkeys."""

from __future__ import annotations

import ctypes
import logging
import sys
from ctypes import wintypes

from PySide6.QtCore import QAbstractNativeEventFilter, QObject, Signal

logger = logging.getLogger(__name__)

GWL_EXSTYLE = -20
WS_EX_LAYERED = 0x00080000
WS_EX_TRANSPARENT = 0x00000020

WM_HOTKEY = 0x0312
MOD_ALT = 0x0001
MOD_CONTROL = 0x0002
MOD_NOREPEAT = 0x4000

HOTKEY_LOCK_ID = 1001  # Ctrl+Alt+L
HOTKEY_START_ID = 1002  # Ctrl+Alt+S
HOTKEY_BILINGUAL_ID = 1003  # Ctrl+Alt+B


def set_click_through(hwnd: int, enabled: bool) -> bool:
    """Toggle WS_EX_TRANSPARENT on a top-level HWND without flickering."""
    if sys.platform != "win32" or not hwnd:
        return False
    try:
        user32 = ctypes.windll.user32
        style = user32.GetWindowLongW(int(hwnd), GWL_EXSTYLE)
        if enabled:
            new_style = style | WS_EX_LAYERED | WS_EX_TRANSPARENT
        else:
            new_style = style & ~WS_EX_TRANSPARENT
        user32.SetWindowLongW(int(hwnd), GWL_EXSTYLE, new_style)
        return True
    except Exception as exc:
        logger.warning("Failed to set click-through=%s: %s", enabled, exc)
        return False


class GlobalHotkeyFilter(QAbstractNativeEventFilter):
    """Listens for WM_HOTKEY on Windows and emits Qt signals."""

    def __init__(self, emitter: HotkeyEmitter) -> None:
        super().__init__()
        self._emitter = emitter
        self._registered: list[int] = []

    def register_defaults(self) -> list[str]:
        """Register Ctrl+Alt+L / S / B global hotkeys. Returns failed labels."""
        if sys.platform != "win32":
            return []
        user32 = ctypes.windll.user32
        bindings = [
            (HOTKEY_LOCK_ID, MOD_CONTROL | MOD_ALT | MOD_NOREPEAT, ord("L"), "Ctrl+Alt+L"),
            (HOTKEY_START_ID, MOD_CONTROL | MOD_ALT | MOD_NOREPEAT, ord("S"), "Ctrl+Alt+S"),
            (HOTKEY_BILINGUAL_ID, MOD_CONTROL | MOD_ALT | MOD_NOREPEAT, ord("B"), "Ctrl+Alt+B"),
        ]
        failed: list[str] = []
        for hk_id, mods, vk, label in bindings:
            ok = bool(user32.RegisterHotKey(None, hk_id, mods, vk))
            if ok:
                self._registered.append(hk_id)
            else:
                logger.warning("Could not register global hotkey %s.", label)
                failed.append(label)
        return failed

    def unregister_all(self) -> None:
        if sys.platform != "win32":
            return
        user32 = ctypes.windll.user32
        for hk_id in self._registered:
            try:
                user32.UnregisterHotKey(None, hk_id)
            except Exception:
                pass
        self._registered.clear()

    def nativeEventFilter(self, eventType: bytes, message: int):  # type: ignore[override]
        if sys.platform != "win32":
            return False, 0
        if eventType not in (b"windows_generic_MSG", b"windows_dispatcher_MSG"):
            return False, 0
        try:
            msg = wintypes.MSG.from_address(int(message))
            if msg.message == WM_HOTKEY:
                hk_id = int(msg.wParam)
                if hk_id == HOTKEY_LOCK_ID:
                    self._emitter.toggle_lock.emit()
                    return True, 0
                if hk_id == HOTKEY_START_ID:
                    self._emitter.toggle_start.emit()
                    return True, 0
                if hk_id == HOTKEY_BILINGUAL_ID:
                    self._emitter.toggle_bilingual.emit()
                    return True, 0
        except Exception:
            pass
        return False, 0


class HotkeyEmitter(QObject):
    """Qt signal bridge for GlobalHotkeyFilter."""

    toggle_lock = Signal()
    toggle_start = Signal()
    toggle_bilingual = Signal()
