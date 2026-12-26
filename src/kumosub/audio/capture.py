"""Windows WASAPI loopback and microphone capture via PyAudioWPatch."""

from __future__ import annotations

import logging
import math
import queue
from dataclasses import dataclass
from typing import Any

import numpy as np
from scipy.signal import resample_poly

logger = logging.getLogger(__name__)

VAD_SAMPLE_RATE = 16000
OPENAI_SAMPLE_RATE = 24000


@dataclass(frozen=True)
class AudioDeviceInfo:
    """Selectable input or WASAPI loopback audio device."""

    index: int
    name: str
    is_loopback: bool
    is_default: bool
    sample_rate: int
    channels: int

    @property
    def display_label(self) -> str:
        prefix = "系统声音" if self.is_loopback else "麦克风"
        suffix = " (默认)" if self.is_default else ""
        return f"[{prefix}] {self.name}{suffix}"


def _import_pyaudio() -> Any:
    import pyaudiowpatch as pyaudio

    return pyaudio


def list_audio_devices() -> list[AudioDeviceInfo]:
    """Enumerate WASAPI loopback devices (first) and microphones."""
    pyaudio = _import_pyaudio()
    devices: list[AudioDeviceInfo] = []

    with pyaudio.PyAudio() as pa:
        default_output_name = ""
        default_input_idx = -1
        try:
            wasapi = pa.get_host_api_info_by_type(pyaudio.paWASAPI)
            default_output_idx = int(wasapi.get("defaultOutputDevice", -1))
            if default_output_idx >= 0:
                out_info = pa.get_device_info_by_index(default_output_idx)
                default_output_name = str(out_info.get("name", ""))
        except OSError:
            logger.warning("WASAPI host API unavailable; loopback capture disabled.")

        try:
            default_in = pa.get_default_input_device_info()
            default_input_idx = int(default_in.get("index", -1))
        except OSError:
            default_input_idx = -1

        seen_loopback_default = False
        try:
            for dev in pa.get_loopback_device_info_generator():
                name = str(dev.get("name", ""))
                is_default = (
                    not seen_loopback_default
                    and bool(default_output_name)
                    and name.startswith(default_output_name)
                )
                if is_default:
                    seen_loopback_default = True
                devices.append(
                    AudioDeviceInfo(
                        index=int(dev["index"]),
                        name=name,
                        is_loopback=True,
                        is_default=is_default,
                        sample_rate=int(round(float(dev.get("defaultSampleRate", 48000)))),
                        channels=max(1, int(dev.get("maxInputChannels", 2))),
                    )
                )
        except OSError:
            pass

        # If fuzzy prefix match didn't mark a default loopback, mark the first one.
        if not seen_loopback_default and devices:
            first = devices[0]
            devices[0] = AudioDeviceInfo(
                index=first.index,
                name=first.name,
                is_loopback=first.is_loopback,
                is_default=True,
                sample_rate=first.sample_rate,
                channels=first.channels,
            )

        for idx in range(pa.get_device_count()):
            try:
                dev = pa.get_device_info_by_index(idx)
            except OSError:
                continue
            if dev.get("isLoopbackDevice"):
                continue
            max_in = int(dev.get("maxInputChannels", 0))
            if max_in <= 0:
                continue
            # Prefer WASAPI or MME inputs to avoid huge duplicate lists from WDM-KS.
            host_name = ""
            try:
                host_info = pa.get_host_api_info_by_index(int(dev["hostApi"]))
                host_name = str(host_info.get("name", ""))
            except OSError:
                pass
            if "WDM-KS" in host_name:
                continue
            devices.append(
                AudioDeviceInfo(
                    index=idx,
                    name=str(dev.get("name", f"Input {idx}")),
                    is_loopback=False,
                    is_default=(idx == default_input_idx),
                    sample_rate=int(round(float(dev.get("defaultSampleRate", 48000)))),
                    channels=max(1, min(max_in, 2)),
                )
            )

    return devices


def resolve_device(
    device_index: int | None = None,
    device_name: str = "",
) -> AudioDeviceInfo:
    """Resolve user-selected device or default to primary WASAPI loopback."""
    devices = list_audio_devices()
    if not devices:
        raise RuntimeError("未检测到可用的音频输入或系统回环设备。")

    if device_name:
        for dev in devices:
            if dev.name == device_name:
                return dev

    if device_index is not None:
        for dev in devices:
            if dev.index == device_index:
                return dev

    for dev in devices:
        if dev.is_loopback and dev.is_default:
            return dev
    for dev in devices:
        if dev.is_loopback:
            return dev
    return devices[0]


def _resample_mono(audio: np.ndarray, src_rate: int, dst_rate: int) -> np.ndarray:
    """Resample 1D float32 mono audio using polyphase filtering."""
    if src_rate == dst_rate or audio.size == 0:
        return audio.astype(np.float32, copy=False)
    gcd = math.gcd(src_rate, dst_rate)
    up = dst_rate // gcd
    down = src_rate // gcd
    resampled = resample_poly(audio, up, down)
    return np.clip(resampled, -1.0, 1.0).astype(np.float32, copy=False)


def convert_frame(
    raw_bytes: bytes,
    channels: int,
    src_rate: int,
    is_float32: bool,
) -> tuple[np.ndarray, np.ndarray, float]:
    """Convert raw PCM bytes to (16kHz float32, 24kHz int16, rms 0..1)."""
    if is_float32:
        samples = np.frombuffer(raw_bytes, dtype=np.float32)
    else:
        samples = np.frombuffer(raw_bytes, dtype=np.int16).astype(np.float32) / 32768.0

    if samples.size == 0:
        empty_f = np.zeros(0, dtype=np.float32)
        empty_i = np.zeros(0, dtype=np.int16)
        return empty_f, empty_i, 0.0

    if channels > 1:
        usable = (samples.size // channels) * channels
        mono = samples[:usable].reshape(-1, channels).mean(axis=1)
    else:
        mono = samples

    mono = np.clip(mono, -1.0, 1.0).astype(np.float32, copy=False)
    rms = float(np.sqrt(np.mean(mono * mono))) if mono.size else 0.0
    pcm16k = _resample_mono(mono, src_rate, VAD_SAMPLE_RATE)
    pcm24k_f = _resample_mono(mono, src_rate, OPENAI_SAMPLE_RATE)
    pcm24k_i16 = np.clip(pcm24k_f * 32767.0, -32768.0, 32767.0).astype(np.int16)
    return pcm16k, pcm24k_i16, min(1.0, rms)


class AudioCapture:
    """Non-blocking callback-based audio capture stream.

    Windows WASAPI loopback streams stop firing callbacks while system output
    is silent, so consumers must also drive a periodic silence heartbeat.
    """

    def __init__(
        self,
        device_index: int | None = None,
        device_name: str = "",
        max_queue_size: int = 120,
    ) -> None:
        self._device_index = device_index
        self._device_name = device_name
        self._queue: queue.Queue[tuple[np.ndarray, np.ndarray, float]] = queue.Queue(
            maxsize=max_queue_size
        )
        self._pa: Any = None
        self._stream: Any = None
        self.device: AudioDeviceInfo | None = None

    def start(self) -> AudioDeviceInfo:
        """Open and start the PyAudioWPatch input/loopback stream."""
        if self._stream is not None:
            return self.device  # type: ignore[return-value]

        pyaudio = _import_pyaudio()
        dev = resolve_device(self._device_index, self._device_name)
        self.device = dev

        self._pa = pyaudio.PyAudio()
        channels = dev.channels
        src_rate = dev.sample_rate
        frames_per_buffer = max(256, int(round(src_rate * 0.032)))

        # Prefer float32 for loopback clarity; fall back to int16 if rejected.
        open_formats = [(pyaudio.paFloat32, True), (pyaudio.paInt16, False)]
        last_err: Exception | None = None

        for pa_fmt, is_float32 in open_formats:
            def _callback(
                in_data: bytes | None,
                frame_count: int,
                time_info: dict[str, Any],
                status_flags: int,
                _is_float: bool = is_float32,
            ) -> tuple[None, int]:
                if in_data:
                    pcm16k, pcm24k, rms = convert_frame(
                        in_data, channels, src_rate, _is_float
                    )
                    if pcm16k.size > 0:
                        try:
                            self._queue.put_nowait((pcm16k, pcm24k, rms))
                        except queue.Full:
                            try:
                                self._queue.get_nowait()
                            except queue.Empty:
                                pass
                            try:
                                self._queue.put_nowait((pcm16k, pcm24k, rms))
                            except queue.Full:
                                pass
                return (None, pyaudio.paContinue)

            try:
                self._stream = self._pa.open(
                    format=pa_fmt,
                    channels=channels,
                    rate=src_rate,
                    input=True,
                    input_device_index=dev.index,
                    frames_per_buffer=frames_per_buffer,
                    stream_callback=_callback,
                )
                self._stream.start_stream()
                logger.info(
                    "Audio capture started: %s (%d Hz, %d ch, float32=%s)",
                    dev.name,
                    src_rate,
                    channels,
                    is_float32,
                )
                return dev
            except Exception as exc:
                last_err = exc
                self._stream = None

        self.stop()
        raise RuntimeError(f"无法打开音频设备 “{dev.name}”: {last_err}")

    def read_nowait(self) -> tuple[np.ndarray, np.ndarray, float] | None:
        """Pop the next captured audio chunk, or return None if empty."""
        try:
            return self._queue.get_nowait()
        except queue.Empty:
            return None

    def drain_queue(self) -> None:
        """Clear any buffered audio chunks."""
        while True:
            try:
                self._queue.get_nowait()
            except queue.Empty:
                break

    def stop(self) -> None:
        """Close audio stream and terminate PyAudio instance."""
        if self._stream is not None:
            try:
                self._stream.stop_stream()
            except Exception:
                pass
            try:
                self._stream.close()
            except Exception:
                pass
            self._stream = None
        if self._pa is not None:
            try:
                self._pa.terminate()
            except Exception:
                pass
            self._pa = None
        self.drain_queue()
