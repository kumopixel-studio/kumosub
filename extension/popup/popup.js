/* KumoSub extension popup logic (ES module). */
import { PROVIDER_PRESETS } from "../background/translator_core.js";

const USD_TO_CNY = 7.2;
const $ = (id) => document.getElementById(id);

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
  const txt = `Token: ${formatTokens(totalTok)} · 约 $${usdStr} (¥${cny.toFixed(2)}) · 缓存命中 ${hits} 句`;
  $("usageText").textContent = txt;
  if (typeof cacheEntries === "number") {
    $("usageBar").title = `持久化缓存共 ${cacheEntries} 条字幕（点击右侧清缓存）`;
  }
}

function readForm() {
  const provider = $("provider").value || "openai";
  const preset = PROVIDER_PRESETS[provider] || PROVIDER_PRESETS.openai;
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
    showSidePanel: $("showSidePanel").checked,
    zhFontSize: Number($("zhFontSize").value) || 26,
    bottomOffsetPct: Number($("bottomOffsetPct").value) || 8,
    bgOpacity: Number($("bgOpacity").value),
  };
}

function populateForm(s) {
  const provider = s.provider && PROVIDER_PRESETS[s.provider] ? s.provider : "openai";
  $("enabled").checked = Boolean(s.enabled);
  $("provider").value = provider;
  updateModelDatalist(provider);
  $("apiKey").value = s.apiKey || "";
  $("baseUrl").value = s.baseUrl || PROVIDER_PRESETS[provider].baseUrl || "https://api.openai.com/v1";
  $("model").value = s.model || PROVIDER_PRESETS[provider].defaultModel || "gpt-5.4-mini";
  $("sourceLanguage").value = s.sourceLanguage || "ja";
  $("targetLanguage").value = s.targetLanguage || "简体中文";
  $("dramaContext").value = s.dramaContext || "";
  $("bilingual").checked = Boolean(s.bilingual);
  $("hideNativeSubtitles").checked = Boolean(s.hideNativeSubtitles);
  $("sourceOnTop").checked = Boolean(s.sourceOnTop);
  $("showSidePanel").checked = Boolean(s.showSidePanel);
  $("zhFontSize").value = s.zhFontSize || 26;
  $("zhFontVal").textContent = String(s.zhFontSize || 26);
  $("bottomOffsetPct").value = s.bottomOffsetPct || 8;
  $("bottomOffsetVal").textContent = String(s.bottomOffsetPct || 8);
  $("bgOpacity").value = s.bgOpacity != null ? s.bgOpacity : 72;
  $("bgOpacityVal").textContent = String(s.bgOpacity != null ? s.bgOpacity : 72);
}

async function refreshStatus() {
  const dot = $("statusDot");
  const txt = $("statusText");
  const [status, stats] = await Promise.all([
    sendTab({ type: "GET_PAGE_STATUS" }),
    sendBg({ type: "GET_CACHE_STATS" }),
  ]);
  const cacheEntries = stats && stats.ok ? Number(stats.entries) : undefined;
  formatUsageBar(status && status.usage, cacheEntries);

  dot.className = "dot";

  if (!status) {
    txt.textContent = "请在普通视频网页中打开本插件";
    return;
  }
  if (typeof status.panelOpen === "boolean" && document.activeElement !== $("showSidePanel")) {
    $("showSidePanel").checked = status.panelOpen;
  }
  if (status.lastError) {
    dot.classList.add("err");
    txt.textContent = status.lastError;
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
    txt.textContent = "DOM 字幕兜底翻译中（建议开启网页日语 CC）";
    return;
  }
  if (status.hasVideo) {
    txt.textContent = "已检测到视频 · 等待网页加载 CC 字幕（或导入 .srt/.vtt）";
    return;
  }
  txt.textContent = "等待播放带字幕的视频...";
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

// Bind UI events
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

$("zhFontSize").addEventListener("input", () => {
  $("zhFontVal").textContent = $("zhFontSize").value;
});
$("zhFontSize").addEventListener("change", saveAndApply);
$("bottomOffsetPct").addEventListener("input", () => {
  $("bottomOffsetVal").textContent = $("bottomOffsetPct").value;
});
$("bottomOffsetPct").addEventListener("change", saveAndApply);
$("bgOpacity").addEventListener("input", () => {
  $("bgOpacityVal").textContent = $("bgOpacity").value;
});
$("bgOpacity").addEventListener("change", saveAndApply);

["enabled", "bilingual", "hideNativeSubtitles", "sourceOnTop"].forEach((id) => {
  $(id).addEventListener("change", saveAndApply);
});

$("showSidePanel").addEventListener("change", async () => {
  const open = $("showSidePanel").checked;
  await sendBg({ type: "SAVE_SETTINGS", settings: { showSidePanel: open } });
  await sendTab({ type: "TOGGLE_SIDE_PANEL", open });
  refreshStatus();
});

$("clearCacheBtn").addEventListener("click", async () => {
  const resEl = $("testResult");
  await sendBg({ type: "CLEAR_CACHE" });
  resEl.className = "hint ok";
  resEl.textContent = "已清空本地翻译缓存";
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
  const resEl = $("testResult");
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
  const resEl = $("testResult");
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

// Boot
sendBg({ type: "GET_SETTINGS" }).then((resp) => {
  if (resp && resp.ok && resp.settings) {
    populateForm(resp.settings);
  }
  refreshStatus();
});
setInterval(refreshStatus, 2000);
