/* KumoSub extension popup logic (ES module): 2-tab style studio + live audio toggle. */
import { PROVIDER_PRESETS, STYLE_PRESETS } from "../background/translator_core.js";

const USD_TO_CNY = 7.2;
const $ = (id) => document.getElementById(id);

let activeStylePreset = "cinema";
let liveAudioActive = false;
let currentTimeOffsetSec = 0;

function sendBg(msg) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(msg, (resp) => {
      if (chrome.runtime.lastError) {
        resolve(null);
        return;
      }
      resolve(resp || null);
    });
  });
}

async function getActiveTab() {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  return tabs && tabs[0] ? tabs[0] : null;
}

async function sendTab(msg) {
  const tab = await getActiveTab();
  if (!tab || tab.id == null) return null;
  return new Promise((resolve) => {
    chrome.tabs.sendMessage(tab.id, msg, (resp) => {
      if (chrome.runtime.lastError) {
        resolve(null);
        return;
      }
      resolve(resp || null);
    });
  });
}

function getTabMediaStreamId(targetTabId) {
  return new Promise((resolve, reject) => {
    if (!chrome.tabCapture || typeof chrome.tabCapture.getMediaStreamId !== "function") {
      reject(new Error("当前浏览器不支持 tabCapture"));
      return;
    }
    chrome.tabCapture.getMediaStreamId({ targetTabId }, (streamId) => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message || "获取音频权限失败"));
        return;
      }
      if (!streamId) {
        reject(new Error("未获取到标签页音频流"));
        return;
      }
      resolve(streamId);
    });
  });
}

function switchTab(name) {
  const isStyle = name === "style";
  $("tabStyleBtn").classList.toggle("active", isStyle);
  $("tabModelBtn").classList.toggle("active", !isStyle);
  $("panelStyle").classList.toggle("active", isStyle);
  $("panelModel").classList.toggle("active", !isStyle);
}

function updateModelDatalist(providerKey) {
  const preset = PROVIDER_PRESETS[providerKey] || PROVIDER_PRESETS.custom;
  const list = $("modelList");
  list.textContent = "";
  for (const modelName of preset.models || []) {
    const opt = document.createElement("option");
    opt.value = modelName;
    list.appendChild(opt);
  }
  const keyInput = $("apiKey");
  if (providerKey === "ollama") {
    keyInput.placeholder = "Ollama 本地模式可留空（仅保存在本地）";
  } else if (providerKey === "openai") {
    keyInput.placeholder = "sk-...（仅保存在本地）";
  } else {
    keyInput.placeholder = "填写对应服务商 API Key（仅保存在本地）";
  }
}

function formatTokens(n) {
  const num = Math.max(0, Math.round(Number(n) || 0));
  if (num >= 10000) return `${(num / 1000).toFixed(1)}k`;
  if (num >= 1000) return `${(num / 1000).toFixed(2)}k`;
  return String(num);
}

function formatUsageBar(usage, cacheEntries) {
  const u = usage || { promptTokens: 0, completionTokens: 0, costUsd: 0, cacheHits: 0 };
  const totalTok = (Number(u.promptTokens) || 0) + (Number(u.completionTokens) || 0);
  const usd = Math.max(0, Number(u.costUsd) || 0);
  const cny = usd * USD_TO_CNY;
  const hits = Math.max(0, Number(u.cacheHits) || 0);
  const usdStr = usd < 0.01 ? usd.toFixed(4) : usd.toFixed(3);
  $("usageText").textContent = `Token: ${formatTokens(totalTok)} · 约 $${usdStr} (¥${cny.toFixed(2)}) · 缓存命中 ${hits} 句`;
  if (typeof cacheEntries === "number") {
    $("usageBar").title = `持久化缓存共 ${cacheEntries} 条字幕（点击右侧清缓存）`;
  }
}

function updateLiveBar(active, hintText) {
  liveAudioActive = Boolean(active);
  const btn = $("liveAudioBtn");
  btn.classList.toggle("active", liveAudioActive);
  btn.textContent = liveAudioActive ? "⏹ 停止听译" : "🎙️ 实时听译";
  if (hintText) {
    $("liveHint").textContent = hintText;
  } else {
    $("liveHint").textContent = liveAudioActive
      ? "正在听译当前标签页音频..."
      : "无字幕 / 外语片段没字幕？";
  }
}

function syncSliderLabels() {
  $("zhFontVal").textContent = $("zhFontSize").value;
  $("srcFontVal").textContent = $("srcFontSize").value;
  $("strokeVal").textContent = Number($("strokeWidth").value).toFixed(1);
  $("letterSpacingVal").textContent = Number($("letterSpacing").value).toFixed(1);
  $("lineGapVal").textContent = $("lineGap").value;
  $("bottomOffsetVal").textContent = $("bottomOffsetPct").value;
  $("maxWidthVal").textContent = $("maxWidthPct").value;
  $("bgOpacityVal").textContent = $("bgOpacity").value;
  $("srcOpacityVal").textContent = $("srcOpacity").value;
  const offset = Number(currentTimeOffsetSec) || 0;
  $("timeOffsetVal").textContent = `${offset > 0 ? "+" : ""}${offset.toFixed(1)}s`;
}

function highlightPresetAndSwatches(presetKey, zhColor) {
  document.querySelectorAll(".preset-btn").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.preset === presetKey);
  });
  const normColor = String(zhColor || "#FFFFFF").toUpperCase();
  document.querySelectorAll(".swatch").forEach((sw) => {
    sw.classList.toggle("active", String(sw.dataset.color || "").toUpperCase() === normColor);
  });
}

function applyPreviewPill(el, cfg) {
  if (cfg.bgOpacity <= 0) {
    el.style.background = "transparent";
    el.style.backdropFilter = "none";
    el.style.border = "none";
    el.style.borderRadius = "0";
    el.style.padding = "0 3px";
  } else if (cfg.stylePreset === "glass") {
    el.style.background = `rgba(12, 16, 26, ${(cfg.bgOpacity / 100).toFixed(2)})`;
    el.style.backdropFilter = "blur(10px)";
    el.style.border = "1px solid rgba(255,255,255,0.14)";
    el.style.borderRadius = "5px";
    el.style.padding = "2px 8px";
  } else {
    el.style.background = `rgba(10, 12, 18, ${(cfg.bgOpacity / 100).toFixed(2)})`;
    el.style.backdropFilter = "none";
    el.style.border = "none";
    el.style.borderRadius = "5px";
    el.style.padding = "2px 8px";
  }
}

function renderLivePreview() {
  const cfg = readForm();
  const box = $("previewBox");
  const src = $("previewSrc");
  const zh = $("previewZh");

  src.className = "preview-src preview-line";
  zh.className = "preview-zh preview-line";

  box.style.background = "transparent";
  box.style.borderColor = "transparent";
  box.style.gap = `${Math.max(2, Math.round(cfg.lineGap * 0.65))}px`;

  src.style.display = cfg.bilingual ? "inline-block" : "none";
  if (cfg.sourceOnTop) {
    box.appendChild(src);
    box.appendChild(zh);
  } else {
    box.appendChild(zh);
    box.appendChild(src);
  }

  const zhStroke =
    cfg.strokeWidth > 0 ? `${(cfg.strokeWidth * 0.62).toFixed(1)}px rgba(0,0,0,0.92)` : "0px transparent";
  const srcStroke =
    cfg.strokeWidth > 0 ? `${(cfg.strokeWidth * 0.42).toFixed(1)}px rgba(0,0,0,0.86)` : "0px transparent";

  src.style.fontSize = `${Math.max(9, Math.round(cfg.srcFontSize * 0.58))}px`;
  src.style.color = cfg.srcColor;
  src.style.opacity = String(cfg.srcOpacity / 100);
  src.style.letterSpacing = `${(cfg.letterSpacing * 0.35).toFixed(1)}px`;
  src.style.webkitTextStroke = srcStroke;
  src.style.textShadow = "0 1px 2px rgba(0,0,0,0.94), 0 2px 5px rgba(0,0,0,0.78)";
  applyPreviewPill(src, cfg);

  zh.style.fontSize = `${Math.max(12, Math.round(cfg.zhFontSize * 0.58))}px`;
  zh.style.color = cfg.zhColor;
  zh.style.fontWeight = String(cfg.fontWeight || 600);
  zh.style.letterSpacing = `${(cfg.letterSpacing * 0.58).toFixed(1)}px`;
  zh.style.webkitTextStroke = zhStroke;
  zh.style.textShadow = "0 1px 2px rgba(0,0,0,0.96), 0 2px 7px rgba(0,0,0,0.85)";
  applyPreviewPill(zh, cfg);

  highlightPresetAndSwatches(cfg.stylePreset, cfg.zhColor);
}

function readForm() {
  const provider = $("provider").value || "openai";
  const preset = PROVIDER_PRESETS[provider] || PROVIDER_PRESETS.openai;
  const stylePresetObj = STYLE_PRESETS[activeStylePreset] || STYLE_PRESETS.cinema;
  return {
    enabled: $("enabled").checked,
    provider,
    apiKey: $("apiKey").value.trim(),
    baseUrl: $("baseUrl").value.trim() || preset.baseUrl || "https://api.openai.com/v1",
    model: $("model").value.trim() || preset.defaultModel || "gpt-5.4-mini",
    sourceLanguage: $("sourceLanguage").value,
    targetLanguage: $("targetLanguage").value,
    dramaContext: $("dramaContext").value.trim(),
    bilingual: $("bilingual").checked,
    hideNativeSubtitles: $("hideNativeSubtitles").checked,
    sourceOnTop: $("sourceOnTop").checked,
    stylePreset: activeStylePreset,
    zhFontSize: Number($("zhFontSize").value) || 28,
    srcFontSize: Number($("srcFontSize").value) || 15,
    zhColor: $("zhColor").value || stylePresetObj.zhColor,
    srcColor: stylePresetObj.srcColor,
    srcOpacity: Number($("srcOpacity").value) || 82,
    strokeWidth: Number($("strokeWidth").value),
    lineGap: Number($("lineGap").value),
    letterSpacing: Number($("letterSpacing").value),
    maxWidthPct: Number($("maxWidthPct").value) || 76,
    fontWeight: stylePresetObj.fontWeight || 600,
    bottomOffsetPct: Number($("bottomOffsetPct").value) || 4,
    bgOpacity: Number($("bgOpacity").value),
    timeOffsetSec: Number(currentTimeOffsetSec) || 0,
  };
}

function populateForm(s) {
  const provider = s.provider && PROVIDER_PRESETS[s.provider] ? s.provider : "openai";
  activeStylePreset = s.stylePreset && STYLE_PRESETS[s.stylePreset] ? s.stylePreset : "cinema";

  $("enabled").checked = Boolean(s.enabled);
  $("provider").value = provider;
  updateModelDatalist(provider);
  $("apiKey").value = s.apiKey || "";
  $("baseUrl").value = s.baseUrl || PROVIDER_PRESETS[provider].baseUrl || "https://api.openai.com/v1";
  $("model").value = s.model || PROVIDER_PRESETS[provider].defaultModel || "gpt-5.4-mini";
  $("sourceLanguage").value = s.sourceLanguage || "auto";
  $("targetLanguage").value = s.targetLanguage || "简体中文";
  $("dramaContext").value = s.dramaContext || "";
  $("bilingual").checked = Boolean(s.bilingual);
  $("hideNativeSubtitles").checked = Boolean(s.hideNativeSubtitles);
  $("sourceOnTop").checked = Boolean(s.sourceOnTop);

  $("zhColor").value = s.zhColor || "#FFFFFF";
  $("srcOpacity").value = s.srcOpacity != null ? s.srcOpacity : 82;
  $("zhFontSize").value = s.zhFontSize || 28;
  $("srcFontSize").value = s.srcFontSize || 15;
  $("strokeWidth").value = s.strokeWidth != null ? s.strokeWidth : 1.0;
  $("letterSpacing").value = s.letterSpacing != null ? s.letterSpacing : 1.5;
  $("lineGap").value = s.lineGap != null ? s.lineGap : 8;
  $("bottomOffsetPct").value = s.bottomOffsetPct != null ? s.bottomOffsetPct : 4;
  $("maxWidthPct").value = s.maxWidthPct || 76;
  $("bgOpacity").value = s.bgOpacity != null ? s.bgOpacity : 0;
  currentTimeOffsetSec = Number(s.timeOffsetSec) || 0;

  syncSliderLabels();
  renderLivePreview();
}

async function refreshStatus() {
  const dot = $("statusDot");
  const txt = $("statusText");
  const [status, stats, live] = await Promise.all([
    sendTab({ type: "GET_PAGE_STATUS" }),
    sendBg({ type: "GET_CACHE_STATS" }),
    sendBg({ type: "GET_LIVE_AUDIO_STATUS" }),
  ]);

  const cacheEntries = stats && stats.ok ? Number(stats.entries) : undefined;
  formatUsageBar(status && status.usage, cacheEntries);

  const isLive = Boolean((live && live.active) || (status && status.liveAudioActive));
  const liveHint =
    (live && live.error) ||
    (live && live.active && live.status) ||
    (status && status.liveAudioActive && status.liveAudioStatus) ||
    "";
  updateLiveBar(isLive, liveHint);

  dot.className = "dot";

  if (!status) {
    txt.textContent = "请在普通视频网页中打开本插件";
    return;
  }
  if (status.isPreviewPage) {
    txt.textContent = "预览页面已自动静默（打开正片后生效）";
    return;
  }
  if (status.lastError) {
    dot.classList.add("err");
    txt.textContent = status.lastError;
    return;
  }
  if (isLive) {
    dot.classList.add("ok");
    txt.textContent = liveHint || "实时听译中...";
    return;
  }
  if (status.cueCount > 0) {
    dot.classList.add("ok");
    const modeName =
      {
        network: "轨道拦截",
        texttrack: "原生轨道",
        import: "本地字幕",
      }[status.captureMode] || "时间轴";
    txt.textContent = `已捕获 ${status.cueCount} 条字幕 · 已预译 ${status.translatedCount} 条 · ${modeName} 0延迟同步`;
    return;
  }
  if (status.captureMode === "dom") {
    dot.classList.add("ok");
    txt.textContent = "DOM 字幕兜底翻译中（建议开启网页 CC）";
    return;
  }
  if (status.hasVideo) {
    txt.textContent = "已检测到正片 · 播放并开启 CC 后自动预译前方 3 分钟";
    return;
  }
  txt.textContent = "等待播放带字幕的视频...";
}

async function applyLiveToTab() {
  await sendTab({ type: "SETTINGS_UPDATED", settings: readForm() });
}

async function saveAndApply() {
  const cfg = readForm();
  const res = await sendBg({ type: "SAVE_SETTINGS", settings: cfg });
  if (res && res.ok) {
    await sendTab({ type: "SETTINGS_UPDATED", settings: res.settings });
    const btn = $("saveBtn");
    btn.textContent = "已保存并应用 ✓";
    setTimeout(() => (btn.textContent = "保存并应用"), 1400);
    refreshStatus();
  }
}

function applyStylePreset(key) {
  const preset = STYLE_PRESETS[key];
  if (!preset) return;
  activeStylePreset = key;
  $("bgOpacity").value = preset.bgOpacity;
  $("zhColor").value = preset.zhColor;
  $("srcOpacity").value = preset.srcOpacity;
  $("strokeWidth").value = preset.strokeWidth;
  $("letterSpacing").value = preset.letterSpacing;
  $("lineGap").value = preset.lineGap;
  $("maxWidthPct").value = preset.maxWidthPct;
  syncSliderLabels();
  renderLivePreview();
  saveAndApply();
}

// --- Bind Events ---
$("tabStyleBtn").addEventListener("click", () => switchTab("style"));
$("tabModelBtn").addEventListener("click", () => switchTab("model"));

document.querySelectorAll(".preset-btn").forEach((btn) => {
  btn.addEventListener("click", () => applyStylePreset(btn.dataset.preset));
});

document.querySelectorAll(".swatch").forEach((sw) => {
  sw.addEventListener("click", () => {
    $("zhColor").value = sw.dataset.color;
    renderLivePreview();
    saveAndApply();
  });
});

$("zhColor").addEventListener("input", () => {
  renderLivePreview();
  applyLiveToTab();
});
$("zhColor").addEventListener("change", saveAndApply);

[
  "zhFontSize",
  "srcFontSize",
  "srcOpacity",
  "strokeWidth",
  "letterSpacing",
  "lineGap",
  "bottomOffsetPct",
  "maxWidthPct",
  "bgOpacity",
].forEach((id) => {
  $(id).addEventListener("input", () => {
    syncSliderLabels();
    renderLivePreview();
    applyLiveToTab();
  });
  $(id).addEventListener("change", saveAndApply);
});

document.querySelectorAll(".btn-step").forEach((btn) => {
  btn.addEventListener("click", () => {
    const delta = Number(btn.dataset.delta) || 0;
    const next = Math.round(Math.max(-5, Math.min(5, currentTimeOffsetSec + delta)) * 10) / 10;
    currentTimeOffsetSec = next;
    syncSliderLabels();
    saveAndApply();
  });
});

$("timeOffsetVal").addEventListener("click", () => {
  currentTimeOffsetSec = 0;
  syncSliderLabels();
  saveAndApply();
});

["enabled", "bilingual", "hideNativeSubtitles", "sourceOnTop"].forEach((id) => {
  $(id).addEventListener("change", () => {
    renderLivePreview();
    saveAndApply();
  });
});

$("provider").addEventListener("change", () => {
  const key = $("provider").value;
  const preset = PROVIDER_PRESETS[key];
  updateModelDatalist(key);
  if (preset && key !== "custom") {
    $("baseUrl").value = preset.baseUrl;
    $("model").value = preset.defaultModel;
  }
});

$("toggleKeyBtn").addEventListener("click", () => {
  const inp = $("apiKey");
  if (inp.type === "password") {
    inp.type = "text";
    $("toggleKeyBtn").textContent = "隐藏";
  } else {
    inp.type = "password";
    $("toggleKeyBtn").textContent = "显示";
  }
});

$("liveAudioBtn").addEventListener("click", async () => {
  if (liveAudioActive) {
    await sendBg({ type: "STOP_LIVE_AUDIO" });
    updateLiveBar(false, "已停止实时听译");
    refreshStatus();
    return;
  }
  const tab = await getActiveTab();
  if (!tab || tab.id == null) {
    updateLiveBar(false, "未找到当前视频标签页");
    return;
  }
  try {
    updateLiveBar(false, "正在请求标签页音频权限...");
    const streamId = await getTabMediaStreamId(tab.id);
    const res = await sendBg({
      type: "START_LIVE_AUDIO",
      tabId: tab.id,
      streamId,
    });
    if (!res || !res.ok) {
      updateLiveBar(false, (res && res.error) || "启动实时听译失败");
      return;
    }
    updateLiveBar(true, "正在连接实时听译...");
    refreshStatus();
  } catch (err) {
    updateLiveBar(false, String((err && err.message) || err));
  }
});

$("clearCacheBtn").addEventListener("click", async () => {
  await sendBg({ type: "CLEAR_CACHE" });
  $("fileResult").className = "hint ok";
  $("fileResult").textContent = "已清空本地翻译缓存";
  refreshStatus();
});

$("saveBtn").addEventListener("click", saveAndApply);

$("testBtn").addEventListener("click", async () => {
  const resEl = $("testResult");
  resEl.className = "hint";
  resEl.textContent = "测试中...";
  const res = await sendBg({ type: "TEST_CONNECTION", settings: readForm() });
  if (res && res.ok) {
    resEl.className = "hint ok";
    resEl.textContent = res.message || "连接成功！";
  } else {
    resEl.className = "hint err";
    resEl.textContent = (res && res.message) || "连接失败";
  }
});

$("importBtn").addEventListener("click", () => $("subtitleFile").click());
$("subtitleFile").addEventListener("change", async (e) => {
  const file = e.target.files && e.target.files[0];
  if (!file) return;
  const content = await file.text();
  const res = await sendTab({
    type: "IMPORT_SUBTITLE_FILE",
    filename: file.name,
    content,
  });
  const resEl = $("fileResult");
  if (res && res.ok) {
    resEl.className = "hint ok";
    resEl.textContent = `已挂载 ${res.cueCount} 条字幕`;
  } else {
    resEl.className = "hint err";
    resEl.textContent = "未能解析该字幕文件";
  }
  e.target.value = "";
  refreshStatus();
});

$("exportBtn").addEventListener("click", async () => {
  const resEl = $("fileResult");
  const res = await sendTab({ type: "EXPORT_SRT" });
  if (!res || !res.ok || !res.srt) {
    resEl.className = "hint err";
    resEl.textContent = "当前没有可导出的字幕";
    return;
  }
  const blob = new Blob([res.srt], { type: "text/plain;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = "kumosub.srt";
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  resEl.className = "hint ok";
  resEl.textContent = `已导出 ${res.count} 条字幕`;
});

$("clearBtn").addEventListener("click", async () => {
  await sendTab({ type: "CLEAR_SUBTITLES" });
  refreshStatus();
});

// Boot: open Model tab automatically if API key missing (except Ollama).
sendBg({ type: "GET_SETTINGS" }).then((resp) => {
  if (resp && resp.ok && resp.settings) {
    populateForm(resp.settings);
    const needsKey =
      !String(resp.settings.apiKey || "").trim() &&
      String(resp.settings.provider || "openai").toLowerCase() !== "ollama";
    switchTab(needsKey ? "model" : "style");
  }
  refreshStatus();
});
setInterval(refreshStatus, 2000);
