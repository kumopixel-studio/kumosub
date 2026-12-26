/* KumoSub MV3 offscreen document: captures tab audio while keeping playback audible,
 * streams 24kHz PCM16 over WebSocket to OpenAI Realtime API, and forwards live subtitles.
 */
import {
  buildRealtimeSessionUpdate,
  buildRealtimeWsUrl,
  effectiveApiKey,
  normalizedBaseUrl,
  stripTranslatedSpeakerPrefix,
} from "../background/translator_core.js";

let activeState = null;

function bytesToBase64(arrayBuffer) {
  const bytes = new Uint8Array(arrayBuffer);
  let binary = "";
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode(...bytes.subarray(i, i + step));
  }
  return btoa(binary);
}

function sendStatus(tabId, active, status, error = "") {
  chrome.runtime
    .sendMessage({
      type: "OFFSCREEN_LIVE_STATUS",
      tabId,
      active,
      status,
      error,
    })
    .catch(() => {});
}

function sendSubtitleUpdate(tabId, sourceText, translatedText, final) {
  chrome.runtime
    .sendMessage({
      type: "OFFSCREEN_LIVE_UPDATE",
      tabId,
      sourceText,
      translatedText: stripTranslatedSpeakerPrefix(translatedText),
      final,
    })
    .catch(() => {});
}

async function mintWsToken(settings, model) {
  const apiKey = effectiveApiKey(settings);
  const baseUrl = normalizedBaseUrl(settings.baseUrl);
  try {
    const resp = await fetch(`${baseUrl}/realtime/client_secrets`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        session: {
          type: "realtime",
          model,
        },
      }),
    });
    if (resp.ok) {
      const data = await resp.json();
      const val = data && (data.value || (data.client_secret && data.client_secret.value));
      if (typeof val === "string" && val.trim()) {
        return val.trim();
      }
    }
    if (resp.status === 404 || resp.status === 405) {
      return apiKey;
    }
    const errText = await resp.text().catch(() => "");
    throw new Error(`Realtime 鉴权失败 (${resp.status}): ${errText.slice(0, 160)}`);
  } catch (err) {
    if (/Realtime 鉴权失败/.test(String(err && err.message))) {
      throw err;
    }
    return apiKey;
  }
}

async function stopCapture(reason = "已停止实时听译") {
  const s = activeState;
  activeState = null;
  if (!s) return;

  s.stopped = true;
  if (s.ws) {
    try {
      s.ws.onclose = null;
      s.ws.onerror = null;
      s.ws.close();
    } catch (_) {}
  }
  if (s.workletNode) {
    try {
      s.workletNode.port.onmessage = null;
      s.workletNode.disconnect();
    } catch (_) {}
  }
  if (s.sourceNode) {
    try {
      s.sourceNode.disconnect();
    } catch (_) {}
  }
  if (s.zeroGain) {
    try {
      s.zeroGain.disconnect();
    } catch (_) {}
  }
  if (s.stream) {
    try {
      s.stream.getTracks().forEach((t) => t.stop());
    } catch (_) {}
  }
  if (s.audioCtx) {
    try {
      await s.audioCtx.close();
    } catch (_) {}
  }
  sendStatus(s.tabId, false, reason, "");
}

async function startCapture(tabId, streamId, settings) {
  await stopCapture("切换听译标签页");

  const apiKey = effectiveApiKey(settings);
  if (!apiKey) {
    sendStatus(tabId, false, "", "请先填写 OpenAI API Key");
    return { ok: false, error: "请先填写 OpenAI API Key" };
  }

  const model = String(settings.realtimeModel || "gpt-realtime-2.1-mini").trim();
  const state = {
    tabId,
    stopped: false,
    ready: false,
    stream: null,
    audioCtx: null,
    sourceNode: null,
    workletNode: null,
    zeroGain: null,
    ws: null,
    committedItems: [],
    responseToItem: new Map(),
    sourceByItem: new Map(),
    zhByItem: new Map(),
    synthSeq: 0,
  };
  activeState = state;
  sendStatus(tabId, true, "正在捕获标签页音频并连接实时听译...");

  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        mandatory: {
          chromeMediaSource: "tab",
          chromeMediaSourceId: streamId,
        },
      },
      video: false,
    });
    if (state.stopped) {
      stream.getTracks().forEach((t) => t.stop());
      return { ok: false, error: "已取消" };
    }
    state.stream = stream;

    const audioCtx = new AudioContext();
    state.audioCtx = audioCtx;
    await audioCtx.resume().catch(() => {});

    const sourceNode = audioCtx.createMediaStreamSource(stream);
    state.sourceNode = sourceNode;
    // CRITICAL: Keep tab playback audible to the user!
    sourceNode.connect(audioCtx.destination);

    await audioCtx.audioWorklet.addModule(chrome.runtime.getURL("offscreen/pcm_processor.js"));
    const workletNode = new AudioWorkletNode(audioCtx, "kumosub-pcm-processor");
    state.workletNode = workletNode;
    const zeroGain = audioCtx.createGain();
    zeroGain.gain.value = 0;
    state.zeroGain = zeroGain;

    sourceNode.connect(workletNode);
    workletNode.connect(zeroGain);
    zeroGain.connect(audioCtx.destination);

    const wsToken = await mintWsToken(settings, model);
    if (state.stopped) return { ok: false, error: "已取消" };

    const wsUrl = buildRealtimeWsUrl(settings.baseUrl, model);
    const ws = new WebSocket(wsUrl, ["realtime", `openai-insecure-api-key.${wsToken}`]);
    state.ws = ws;

    ws.onopen = () => {
      sendStatus(tabId, true, `已建立连接，初始化听译 (${model})...`);
    };

    ws.onmessage = (ev) => {
      if (state.stopped) return;
      let event;
      try {
        event = JSON.parse(String(ev.data || ""));
      } catch (_) {
        return;
      }
      const etype = event.type || "";

      if (etype === "session.created") {
        ws.send(JSON.stringify(buildRealtimeSessionUpdate(settings)));
        return;
      }
      if (etype === "session.updated") {
        state.ready = true;
        state.committedItems = [];
        state.responseToItem.clear();
        sendStatus(tabId, true, `实时听译中 (${model})`);
        return;
      }
      if (etype === "input_audio_buffer.committed") {
        const itemId = String(event.item_id || "");
        if (itemId) state.committedItems.push(itemId);
        return;
      }
      if (etype === "response.created") {
        const respId = String((event.response && event.response.id) || "");
        if (respId) {
          const itemId =
            state.committedItems.shift() || `live_${String(++state.synthSeq).padStart(6, "0")}`;
          state.responseToItem.set(respId, itemId);
        }
        return;
      }
      if (etype === "conversation.item.input_audio_transcription.delta") {
        const itemId = String(event.item_id || "");
        const delta = String(event.delta || "");
        if (itemId && delta) {
          const next = (state.sourceByItem.get(itemId) || "") + delta;
          state.sourceByItem.set(itemId, next);
          sendSubtitleUpdate(tabId, next.trim(), (state.zhByItem.get(itemId) || "").trim(), false);
        }
        return;
      }
      if (etype === "conversation.item.input_audio_transcription.completed") {
        const itemId = String(event.item_id || "");
        const transcript = String(event.transcript || "").trim();
        if (itemId) {
          state.sourceByItem.set(itemId, transcript);
          sendSubtitleUpdate(tabId, transcript, (state.zhByItem.get(itemId) || "").trim(), false);
        }
        return;
      }
      if (etype === "response.output_text.delta" || etype === "response.text.delta") {
        const respId = String(event.response_id || "");
        const itemId = state.responseToItem.get(respId) || String(event.item_id || "");
        const delta = String(event.delta || "");
        if (itemId && delta) {
          const next = (state.zhByItem.get(itemId) || "") + delta;
          state.zhByItem.set(itemId, next);
          sendSubtitleUpdate(tabId, (state.sourceByItem.get(itemId) || "").trim(), next.trim(), false);
        }
        return;
      }
      if (etype === "response.output_text.done" || etype === "response.text.done") {
        const respId = String(event.response_id || "");
        const itemId = state.responseToItem.get(respId) || String(event.item_id || "");
        if (respId) state.responseToItem.delete(respId);
        const text = String(event.text || "").trim();
        if (itemId) {
          state.zhByItem.set(itemId, text);
          sendSubtitleUpdate(tabId, (state.sourceByItem.get(itemId) || "").trim(), text, true);
          if (state.sourceByItem.size > 40) {
            const first = state.sourceByItem.keys().next().value;
            state.sourceByItem.delete(first);
            state.zhByItem.delete(first);
          }
        }
        return;
      }
      if (etype === "error") {
        const msg = String((event.error && event.error.message) || "Realtime API 错误");
        sendStatus(tabId, false, "", `听译错误：${msg}`);
        stopCapture(`听译错误：${msg}`);
      }
    };

    ws.onerror = () => {
      if (!state.stopped) {
        sendStatus(tabId, false, "", "Realtime WebSocket 连接失败，请检查网络或 API 权限");
        stopCapture("连接失败");
      }
    };

    ws.onclose = (ev) => {
      if (!state.stopped) {
        const reason = ev.reason ? `连接已断开：${ev.reason}` : "实时听译连接已断开";
        sendStatus(tabId, false, "", reason);
        stopCapture(reason);
      }
    };

    workletNode.port.onmessage = (msg) => {
      if (state.stopped || !state.ready || !state.ws || state.ws.readyState !== WebSocket.OPEN) {
        return;
      }
      const b64 = bytesToBase64(msg.data);
      state.ws.send(JSON.stringify({ type: "input_audio_buffer.append", audio: b64 }));
    };

    return { ok: true };
  } catch (err) {
    const msg = String((err && err.message) || err);
    sendStatus(tabId, false, "", msg);
    await stopCapture(msg);
    return { ok: false, error: msg };
  }
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  const type = message && message.type;
  if (type === "OFFSCREEN_START_AUDIO") {
    startCapture(message.tabId, message.streamId, message.settings || {})
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ ok: false, error: String((err && err.message) || err) }));
    return true;
  }
  if (type === "OFFSCREEN_STOP_AUDIO") {
    stopCapture("已停止实时听译")
      .then(() => sendResponse({ ok: true }))
      .catch((err) => sendResponse({ ok: false, error: String((err && err.message) || err) }));
    return true;
  }
  return false;
});
