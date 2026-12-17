"use strict";
const T = window.__TAURI__;
const invoke = T.core.invoke, listen = T.event.listen, fileSrc = T.core.convertFileSrc;
const $ = (id) => document.getElementById(id);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const QUALITY = { fast: 6, balanced: 10, best: 16 };
const QLABEL = { fast: "Fast", balanced: "Balanced", best: "Best" };
const LANG = { km: "Khmer", en: "English", mix: "Khmer + English" };
const COLORS = ["#7462E9", "#9B5DE5", "#D9558A", "#D9823C", "#1FA37A", "#3A8DDE", "#B8962A", "#D9534F"];
const CHARS_PER_SEC = 13;
const DEFAULTS = { quality: "balanced", similarity: 2.0, threads: 0, format: "wav", sample_rate: 44100, normalize: true, trim: true, default_lang: "km", device: "cpu" };
const TIPS = [
  "Tip: one sentence per line gives the clearest Khmer speech.",
  "Tip: a clean 6–9 second clip with no background noise clones best.",
  "Tip: type the clip's words exactly as spoken for the best match.",
  "Tip: add (happy and cheerful tone) at the start of a line to change emotion.",
  "Tip: saved voices load faster the second time you use them.",
];

const S = {
  st: null, settings: {}, voices: [], history: [], ready: false, engineDevice: "cpu", engineThreads: 0,
  studioVoice: null, insp: null, draft: null, histSel: null, busy: false, recording: false, prepping: false,
  result: null, job: null, timer: null, part: [0, 0], wizFrom: "first", layer: "splash", quality: "balanced", gpuPick: false,
};

/* ---------------- helpers ---------------- */
const fmt = (s) => { s = Math.max(0, Math.round(s || 0)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`; };
const human = (s) => { s = Math.round(s); return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min${s % 60 ? " " + (s % 60) + " s" : ""}`; };
const dateStr = (ms) => new Date(ms).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
const rel = (ms) => {
  const d = (Date.now() - ms) / 1000;
  if (d < 60) return "Just now";
  if (d < 3600) return `${Math.floor(d / 60)}m ago`;
  if (d < 86400) return `${Math.floor(d / 3600)}h ago`;
  return new Date(ms).toLocaleDateString(undefined, { day: "numeric", month: "short" });
};
const initials = (n) => (n || "?").trim().split(/\s+/).map((w) => [...w][0]).slice(0, 2).join("").toUpperCase();
const baseName = (p) => String(p).split(/[\\/]/).pop();
const ext = (p) => (baseName(p).split(".").pop() || "wav").toUpperCase();
const mb = (b) => b > 1e9 ? (b / 1e9).toFixed(2) + " GB" : (b / 1e6).toFixed(b > 1e7 ? 0 : 1) + " MB";
const send = (msg) => invoke("send", { msg }).catch((e) => toast(String(e), "err"));
const ICON = { ok: "check_circle", err: "error", "": "info" };

function toast(msg, kind = "", ms = 3800) {
  const t = document.createElement("div");
  t.className = "toast " + kind;
  t.innerHTML = `<span class="ms">${ICON[kind] || "info"}</span><span>${esc(msg)}</span>`;
  $("toasts").appendChild(t);
  setTimeout(() => { t.classList.add("out"); setTimeout(() => t.remove(), 260); }, ms);
}

function modal({ title, body = "", buttons = [{ label: "OK", kind: "primary", value: true }] }) {
  return new Promise((resolve) => {
    $("modalTitle").textContent = title;
    $("modalBody").innerHTML = body;
    const btns = $("modalBtns");
    btns.innerHTML = "";
    const close = (v) => { $("modal").classList.add("hidden"); resolve(v); };
    buttons.forEach((b) => {
      const el = document.createElement("button");
      el.className = "btn " + (b.kind || "");
      el.textContent = b.label;
      el.onclick = () => close(typeof b.value === "function" ? b.value() : b.value);
      btns.appendChild(el);
    });
    $("modal").classList.remove("hidden");
    $("modal").onclick = (e) => { if (e.target.id === "modal") close(null); };
    setTimeout(() => ($("modalBody").querySelector("input,textarea") || btns.lastChild)?.focus(), 50);
  });
}

function showLayer(id) {
  S.layer = id;
  ["splash", "wizard", "app"].forEach((l) => $(l).classList.toggle("show", l === id));
}
function setSeg(id, key, val) { $$(`#${id} button`).forEach((b) => b.classList.toggle("on", b.dataset[key] === String(val))); }
async function saveSettings() { await invoke("save_settings", { settings: S.settings }); }
function avatarHTML(v, cls = "av") { return `<div class="${cls}" style="background:${v.color || COLORS[0]}">${esc(initials(v.name))}</div>`; }

/* ---------------- waveform ---------------- */
function drawWave(canvas, peaks, progress = 0) {
  if (!canvas || !peaks) return;
  const dpr = window.devicePixelRatio || 1;
  // Fixed display height from the markup (height="64" etc.). Never read it back from the canvas:
  // with Windows display scaling (dpr > 1) that made the canvas grow on every redraw.
  if (!canvas.dataset.h) canvas.dataset.h = canvas.getAttribute("height") || "48";
  const h = +canvas.dataset.h;
  canvas.style.height = h + "px";
  canvas.style.width = "100%";
  const w = canvas.clientWidth || 300;
  canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr);
  const ctx = canvas.getContext("2d");
  ctx.scale(dpr, dpr);
  const n = Math.max(24, Math.floor(w / 6));
  const bw = w / n;
  for (let i = 0; i < n; i++) {
    const p = peaks[Math.floor((i / n) * peaks.length)] || 0;
    const bh = Math.max(3, p * (h - 4));
    const played = progress > 0 && i / n <= progress;
    ctx.fillStyle = progress > 0 ? (played ? "#C7BFFF" : "#4A4860") : "#C7BFFF";
    ctx.globalAlpha = progress > 0 ? 1 : (p < 0.2 ? 0.5 : 1);
    const x = i * bw + (bw - 2) / 2, y = (h - bh) / 2;
    ctx.beginPath();
    ctx.roundRect ? ctx.roundRect(x, y, 2, bh, 1) : ctx.rect(x, y, 2, bh);
    ctx.fill();
  }
}

/* ---------------- audio ---------------- */
const audio = $("audio");
let playing = { path: null, btn: null, canvas: null, peaks: null, cur: null };
function setBtn(btn, on) { const ic = btn?.querySelector(".ms"); if (ic) ic.textContent = on ? "pause" : "play_arrow"; }
function play(path, btn, canvas = null, peaks = null, cur = null) {
  if (!path) return;
  if (playing.path === path && !audio.paused) { audio.pause(); return; }
  if (playing.path !== path) {
    setBtn(playing.btn, false);
    if (playing.canvas) drawWave(playing.canvas, playing.peaks, 0);
    audio.src = fileSrc(path);
  }
  playing = { path, btn, canvas, peaks, cur };
  audio.play().catch((e) => toast("Can't play this file: " + e.message, "err"));
}
audio.addEventListener("play", () => setBtn(playing.btn, true));
audio.addEventListener("pause", () => setBtn(playing.btn, false));
audio.addEventListener("ended", () => { setBtn(playing.btn, false); if (playing.canvas) drawWave(playing.canvas, playing.peaks, 0); if (playing.cur) playing.cur.textContent = "0:00"; });
audio.addEventListener("timeupdate", () => {
  if (playing.canvas && audio.duration) drawWave(playing.canvas, playing.peaks, audio.currentTime / audio.duration);
  if (playing.cur) playing.cur.textContent = fmt(audio.currentTime);
});
audio.addEventListener("error", () => { if (audio.getAttribute("src")) toast("Audio file not found or unreadable.", "err"); });
function stopAudio() { audio.pause(); }
function seekOn(canvas, getPath, btn, getPeaks, cur, dur) {
  canvas.onclick = (e) => {
    const path = getPath(); if (!path) return;
    const r = canvas.getBoundingClientRect();
    const frac = (e.clientX - r.left) / r.width;
    if (playing.path !== path) play(path, btn, canvas, getPeaks(), cur);
    const go = () => { audio.currentTime = frac * (audio.duration || dur()); };
    audio.readyState > 0 ? go() : audio.addEventListener("loadedmetadata", go, { once: true });
  };
}

/* ---------------- splash & engine ---------------- */
let tipTimer = null;
function splash(stage, pct) {
  if (stage) $("splashStage").textContent = stage;
  if (pct != null) $("splashBar").style.width = Math.max(3, pct) + "%";
}
function splashError(msg) {
  $("splashErrorText").textContent = msg;
  $("splashError").classList.remove("hidden");
  $("splash").querySelector(".eq").style.opacity = .25;
}
function startTips() {
  let i = 0;
  clearInterval(tipTimer);
  tipTimer = setInterval(() => {
    const el = $("splashTip");
    el.style.opacity = 0;
    setTimeout(() => { el.textContent = TIPS[++i % TIPS.length]; el.style.opacity = 1; }, 400);
  }, 5000);
}
async function startEngine() {
  S.ready = false;
  updatePill("busy", "Loading model…");
  updateGen();
  $("splashError").classList.add("hidden");
  $("splash").querySelector(".eq").style.opacity = 1;
  splash("Starting the voice engine…", 4);
  showLayer("splash");
  startTips();
  try { await invoke("start_engine"); }
  catch (e) { splashError(String(e)); updatePill("err", "Not running"); }
}
function engineLabel() { return `${S.engineDevice === "cuda" ? "GPU" : "CPU"} · Ready`; }
function updatePill(state, text) {
  const p = $("enginePill");
  p.className = "status-pill " + state;
  p.querySelector("span").textContent = text;
  if ($("setEngine")) $("setEngine").textContent = text + (S.ready && S.engineThreads ? ` · ${S.engineThreads} threads` : "");
}

/* ---------------- wizard ---------------- */
const WIZ_ORDER = ["welcome", "engine", "model", "finish"];
function openWizard(page, from = "first") { S.wizFrom = from; wizGo(page); showLayer("wizard"); }
function wizGo(page) {
  $$(".wiz-page").forEach((p) => p.classList.toggle("active", p.dataset.page === page));
  const idx = WIZ_ORDER.indexOf(page);
  $$(".wiz-steps span").forEach((s) => { const i = WIZ_ORDER.indexOf(s.dataset.s); s.className = i < idx ? "done" : i === idx ? "active" : ""; });
  if (page === "engine") {
    $("wizGpu").checked = S.gpuPick || S.st?.engine?.variant === "cu126";
    $("engineSkip").classList.toggle("hidden", !S.st?.engine?.installed);
    $("engineError").classList.add("hidden");
    renderEngineSteps(-1);
  }
  if (page === "model") {
    $("modelNext").disabled = !S.st?.model?.ok;
    if (S.st?.model?.ok) showModelCheck(S.st.model);
  }
}
const ENGINE_STEPS = ["Downloading Python", "Installing PyTorch", "Installing the voice engine", "Checking the installation"];
const STEP_WEIGHT = [6, 55, 34, 5];
function renderEngineSteps(current, failed = false) {
  const labels = [...ENGINE_STEPS];
  labels[1] = S.gpuPick ? "Installing PyTorch with GPU support (≈ 2.5 GB)" : "Installing PyTorch (≈ 250 MB)";
  $("engineSteps").innerHTML = labels.map((l, i) => {
    const cls = i < current ? "ok" : i === current ? (failed ? "fail" : "run") : "";
    const icon = i < current ? '<span class="ms">check</span>' : i === current && failed ? '<span class="ms">close</span>' : "";
    return `<div class="step-item ${cls}"><span class="dot">${icon}</span><span class="t-body">${esc(l)}</span></div>`;
  }).join("");
  const done = STEP_WEIGHT.slice(0, Math.max(0, current)).reduce((a, b) => a + b, 0);
  $("engineBar").style.width = (current < 0 ? 0 : done + (failed ? 0 : STEP_WEIGHT[Math.min(current, 3)] * 0.15)) + "%";
}
function showModelCheck(v) {
  const box = $("modelCheck");
  box.classList.remove("hidden");
  box.innerHTML = `<span class="t-label-lg">${v.ok ? "Model folder looks good" : "Some files are missing"}</span><span class="mono muted path">${esc(v.dir)}</span>` +
    v.files.map((f) => `<div class="f ${f.ok ? "ok" : "no"}"><span class="ms">${f.ok ? "check_circle" : "cancel"}</span><span class="t-body-sm">${esc(f.name)}</span><span class="mono muted">${f.ok ? mb(f.size) : "missing"}</span></div>`).join("");
}
async function useModelFolder(dir) {
  const v = await invoke("validate_model", { dir });
  showModelCheck(v);
  if (v.ok) { S.settings.model_dir = dir; S.st.model = v; await saveSettings(); }
  $("modelNext").disabled = !v.ok;
  return v;
}

/* ---------------- data ---------------- */
async function loadVoices() { S.voices = await invoke("list_voices"); }
async function loadHistory() { S.history = await invoke("list_history"); }
function counts() {
  $("navVoiceCount").textContent = S.voices.length || "";
  $("navHistCount").textContent = S.history.length || "";
}

/* ================= STUDIO ================= */
function renderStudio() {
  counts();
  if (S.studioVoice && !S.voices.some((v) => v.id === S.studioVoice)) S.studioVoice = null;
  if (!S.studioVoice && S.voices.length) S.studioVoice = S.voices[0].id;
  const has = S.voices.length > 0;
  $("voiceEmpty").classList.toggle("hidden", has);
  $("voiceChips").classList.toggle("hidden", !has);
  $("voiceSel").classList.toggle("hidden", !has);
  $("voiceChips").innerHTML = S.voices.map((v) =>
    `<div class="vchip ${v.id === S.studioVoice ? "sel" : ""} ${v.builtin ? "demo" : ""}" data-id="${v.id}" title="${esc(v.ref_text || "")}">${avatarHTML(v)}<span class="t-label-lg">${esc(v.name)}</span>${v.builtin ? '<span class="mono muted">demo</span>' : ""}</div>`).join("");
  $$(".vchip").forEach((c) => (c.onclick = () => { S.studioVoice = c.dataset.id; S.settings.last_voice = c.dataset.id; saveSettings(); renderStudio(); }));
  const v = S.voices.find((x) => x.id === S.studioVoice);
  if (v) {
    $("voiceMeta").textContent = `${v.duration}s · ${LANG[v.language] || "Khmer"}${v.builtin ? " · demo" : v.ref_text ? "" : " · no transcript"}`;
    requestAnimationFrame(() => drawWave($("voiceCanvas"), v.peaks));
  }
  renderResult();
  updateGen();
}

function scriptStats() {
  const raw = $("script").value;
  const clean = raw.replace(/\([^)]*\)/g, "").replace(/\s+/g, " ").trim();
  const chars = clean.length;
  const sec = chars / CHARS_PER_SEC;
  const wait = sec * (S.settings.speed_factor || 12) * (QUALITY[S.quality] / 10);
  $("scriptStats").textContent = chars ? `${chars} chars · ≈ ${human(sec)} audio · ~${human(Math.max(5, wait))} to generate` : "0 characters";
  localStorage.setItem("vp_script", raw);
  return { chars, sec, wait };
}
function insertStyle(style) {
  const ta = $("script");
  const pos = ta.selectionStart, val = ta.value;
  const ls = val.lastIndexOf("\n", pos - 1) + 1;
  let le = val.indexOf("\n", pos); if (le < 0) le = val.length;
  const line = val.slice(ls, le).replace(/^\s*\([^)]*\)\s*/, "");
  // the model was trained on "(style)text": no space between the tag and the text
  const nl = style ? `(${style})${line}` : line;
  ta.value = val.slice(0, ls) + nl + val.slice(le);
  ta.focus();
  ta.selectionStart = ta.selectionEnd = ls + nl.length;
  scriptStats();
}

function updateGen() {
  const btn = $("genBtn");
  btn.disabled = !S.ready || S.busy;
  btn.classList.toggle("busy", S.busy);
  $("genLabel").textContent = S.busy ? "Generating…" : S.ready ? "Generate" : "Loading model…";
  $("cancelBtn").classList.toggle("hidden", !S.busy);
}

async function generate() {
  if (!S.ready || S.busy) return;
  const v = S.voices.find((x) => x.id === S.studioVoice);
  if (!v) { toast("Create a voice first: add a reference clip on the Voices page.", "err"); return; }
  if (!v.ref_text) { toast(`“${v.name}” has no transcript. Add the clip's words on the Voices page.`, "err", 6000); openVoice(v.id); goto("voices"); return; }
  const script = $("script").value.trim();
  if (!script) { toast("Write the script you want spoken.", "err"); $("script").focus(); return; }
  // tones on English-only lines are often read aloud as words (known model limitation)
  // a tag alone on its line applies to the next line (same as the engine)
  const engStyled = script.replace(/^(\s*\([^)]*\))\s*\n\s*(?![\s(])/gm, "$1").split("\n").filter((l) => { const rest = l.replace(/^\s*\([^)]*\)/, "").trim(); return rest !== l.trim() && rest && !/[ក-៿]/.test(rest); });
  if (engStyled.length) toast("Tones work best on Khmer text. On English-only lines the model may read the tag aloud.", "", 6500);
  const est = Math.max(8, scriptStats().wait);
  S.busy = true;
  S.job = { id: "h" + Date.now(), voice: v, script, est, t0: Date.now(), quality: S.quality };
  S.part = [1, 0];
  stopAudio();
  updateGen();
  $("genTitle").textContent = "Generating…";
  $("genSub").textContent = `${v.name} · ${QLABEL[S.quality]} · ${S.settings.format.toUpperCase()}`;
  $("genBar").style.width = "2%";
  updatePill("busy", "Generating…");
  clearInterval(S.timer);
  S.timer = setInterval(tickGen, 500);
  send({ cmd: "generate", ref_wav: v.wav, ref_text: v.ref_text, script, cfg: S.settings.similarity || 2.0, steps: QUALITY[S.quality],
         out_dir: S.settings.output_dir, voice_name: v.name, job: S.job.id, format: S.settings.format, sample_rate: S.settings.sample_rate });
}
function tickGen() {
  if (!S.job) return;
  const el = (Date.now() - S.job.t0) / 1000;
  const [p, n] = S.part;
  const pct = Math.min(97, Math.max(n ? (p - 1) / n : 0, (el / S.job.est) * 0.9) * 100);
  $("genBar").style.width = pct + "%";
  const left = S.job.est - el;
  $("genTime").textContent = fmt(el) + (left > 3 ? ` · ~${human(left)} left` : " · almost done");
  $("genTitle").textContent = n > 1 ? `Generating part ${p} of ${n}…` : "Generating…";
}
function finishGen() {
  clearInterval(S.timer);
  S.busy = false;
  S.job = null;
  updateGen();
  updatePill(S.ready ? "ok" : "busy", S.ready ? engineLabel() : "Loading…");
}
async function onDone(p) {
  const job = S.job;
  finishGen();
  $("genBar").style.width = "100%";
  $("genTitle").textContent = "Done";
  $("genTime").textContent = `${human(p.took)} for ${p.duration}s`;
  $("genSub").textContent = "Saved to your export folder";
  const f = p.took / Math.max(0.5, p.duration) / (QUALITY[job?.quality || S.quality] / 10);
  S.settings.speed_factor = +(0.6 * (S.settings.speed_factor || 12) + 0.4 * f).toFixed(2);
  saveSettings();
  const entry = { id: job?.id || "h" + Date.now(), path: p.path, name: p.name, text: job?.script || "", voice: job?.voice?.name || "",
    voice_id: job?.voice?.id || null, duration: p.duration, took: p.took, peaks: p.peaks, quality: job?.quality || S.quality,
    device: S.engineDevice, created: Date.now() };
  S.result = entry;
  await invoke("add_history", { entry });
  await loadHistory();
  S.histSel = entry.id;
  counts();
  renderResult();
  play(p.path, $("resPlay"), $("resCanvas"), p.peaks, $("resCur"));
}
function renderResult() {
  const r = S.result;
  $("resultEmpty").classList.toggle("hidden", !!r);
  $("resultBody").classList.toggle("hidden", !r);
  if (!r) { $("resultMeta").textContent = "—"; $("resultFile").textContent = ""; return; }
  $("resultMeta").textContent = `${r.duration}s · ${r.voice}`;
  $("resultFile").textContent = r.name;
  $("resDur").textContent = fmt(r.duration);
  requestAnimationFrame(() => drawWave($("resCanvas"), r.peaks, playing.path === r.path && audio.duration ? audio.currentTime / audio.duration : 0));
}
async function saveAs(path, kind) {
  const name = baseName(path).replace(/\.(wav|mp3)$/i, "." + kind);
  const dest = await invoke("pick_save", { name, ext: kind });
  if (!dest) return;
  if (ext(path).toLowerCase() === kind) {
    try { await invoke("copy_file", { src: path, dest }); toast("Saved to " + dest, "ok"); } catch (e) { toast(String(e), "err"); }
  } else {
    toast(`Converting to ${kind.toUpperCase()}…`);
    send({ cmd: "export", src: path, dest });
  }
}

/* ================= VOICES ================= */
function renderVoiceList() {
  counts();
  const own = S.voices.filter((v) => !v.builtin).length, demo = S.voices.length - own;
  $("voiceCountLbl").textContent = `${own} profile${own === 1 ? "" : "s"}${demo ? ` · ${demo} demo` : ""}`;
  const list = $("voiceList");
  if (!S.voices.length) { list.innerHTML = `<div class="empty-inline"><span class="ms">info</span><div><span class="t-body-sm muted">No saved voices yet. Add a reference clip below.</span></div></div>`; return; }
  let firstDemo = true;
  list.innerHTML = S.voices.map((v, i) => (v.builtin && firstDemo && !(firstDemo = false) ? `<div class="list-label mono muted">Demo voices · from the official VoxPocket demo</div>` : "") + `
    <div class="item ${S.insp?.mode === "voice" && S.insp.id === v.id ? "sel" : ""}" data-id="${v.id}" style="animation-delay:${i * 25}ms">
      <div class="l">${avatarHTML(v)}<div class="txt"><span class="t-label-lg">${esc(v.name)}</span><span class="t-body-sm muted">${v.duration}s clip · ${LANG[v.language] || "Khmer"}</span></div></div>
      ${v.id === S.studioVoice ? '<span class="badge ok sm">Selected</span>' : v.builtin ? '<span class="badge dim sm">Demo</span>' : v.ref_text ? "" : '<span class="badge warn sm">No transcript</span>'}
    </div>`).join("");
  $$(".item", list).forEach((el) => (el.onclick = () => openVoice(el.dataset.id)));
}

function openVoice(id) { S.insp = { mode: "voice", id }; renderInspector(); renderVoiceList(); }
function openDraft() { S.insp = { mode: "draft" }; renderInspector(); renderVoiceList(); }

function renderInspector() {
  const mode = S.insp?.mode;
  const v = mode === "voice" ? S.voices.find((x) => x.id === S.insp.id) : null;
  const d = mode === "draft" ? S.draft : null;
  const show = !!(v || d);
  $("inspEmpty").classList.toggle("hidden", show);
  $("inspBody").classList.toggle("hidden", !show);
  if (!show) return;
  if (v) {
    $("inspAv").outerHTML = avatarHTML(v, "av lg").replace('class="av lg"', 'class="av lg" id="inspAv"');
    $("inspName").textContent = v.name;
    $("inspMeta").textContent = v.builtin ? `${v.duration}s · built-in demo voice · Apache-2.0` : `${v.duration}s · 44.1 kHz mono · added ${dateStr(v.created)}`;
    setBadge(v.ref_text);
    if (v.builtin) { $("inspBadge").className = "badge ok"; $("inspBadge").title = ""; $("inspBadge").innerHTML = `<span class="ms fill">verified</span>Demo voice`; }
    ["inspNameIn", "inspLang", "inspText"].forEach((id) => ($(id).disabled = !!v.builtin));
    $("inspDelete").classList.toggle("hidden", !!v.builtin);
    $("inspSave").classList.toggle("hidden", !!v.builtin);
    $("inspNameIn").value = v.name;
    $("inspLang").value = v.language || "km";
    $("inspText").value = v.ref_text || "";
    $("inspDur").textContent = fmt(v.duration);
    $("inspDeleteLbl").textContent = "Delete voice";
    $("inspUse").innerHTML = '<span class="ms">mic</span>Use in Studio';
    requestAnimationFrame(() => drawWave($("inspCanvas"), v.peaks));
  } else {
    $("inspAv").outerHTML = `<div class="av lg" id="inspAv" style="background:var(--sc);color:var(--primary)"><span class="ms">add</span></div>`;
    $("inspName").textContent = "New voice";
    $("inspMeta").textContent = `${d.duration}s · ${d.source === "mic" ? "microphone" : esc(d.name)}${d.full_duration > 9.05 ? ` · first 9 s of ${d.full_duration}s` : ""}`;
    setBadge($("inspText").value.trim(), true);
    if (!$("inspNameIn").value) $("inspNameIn").value = `Voice ${S.voices.length + 1}`;
    $("inspDur").textContent = fmt(d.duration);
    ["inspNameIn", "inspLang", "inspText"].forEach((id) => ($(id).disabled = false));
    $("inspDelete").classList.remove("hidden");
    $("inspDeleteLbl").textContent = "Discard";
    $("inspSave").classList.add("hidden");
    $("inspUse").innerHTML = '<span class="ms">save</span>Save voice';
    requestAnimationFrame(() => drawWave($("inspCanvas"), d.peaks));
  }
}
function setBadge(hasText, draft = false) {
  const b = $("inspBadge");
  const dur = draft ? S.draft?.duration : S.voices.find((x) => x.id === S.insp?.id)?.duration;
  if (hasText && dur > 8.05) { b.className = "badge warn"; b.title = "Clips longer than 8 s often make the model read tone tags aloud. Re-record a 5–8 s sentence for tones."; b.innerHTML = `<span class="ms">timer</span>Long clip: tones may not work`; return; }
  b.title = "";
  if (hasText) { b.className = "badge ok"; b.innerHTML = `<span class="ms fill">verified</span>${draft ? "Ready to save" : "Ready for cloning"}`; }
  else { b.className = "badge warn"; b.innerHTML = `<span class="ms">edit_note</span>Needs transcript`; }
}
function inspCurrent() {
  if (S.insp?.mode === "voice") { const v = S.voices.find((x) => x.id === S.insp.id); return v && { path: v.wav, peaks: v.peaks, dur: v.duration }; }
  if (S.insp?.mode === "draft" && S.draft) return { path: S.draft.path, peaks: S.draft.peaks, dur: S.draft.duration };
  return null;
}

async function browseClip() {
  if (S.prepping) return;
  try {
    const p = await invoke("pick_audio");
    if (p) addClip(p);
  } catch (e) { toast("Couldn't open the file picker: " + e, "err", 7000); }
}
function addClip(path) {
  if (!path) return;
  goto("voices");
  S.prepping = true;
  $("drop").classList.add("busy");
  $("drop").querySelector(".ms").textContent = "progress_activity";
  $("drop").querySelector(".t-label-lg").textContent = "Preparing clip…";
  send({ cmd: "set_ref", path });
}
function resetDrop() {
  S.prepping = false;
  $("drop").classList.remove("busy", "hover");
  $("drop").querySelector(".ms").textContent = "upload_file";
  $("drop").querySelector(".t-label-lg").textContent = "Drop a voice clip here";
}
function setRecUI(on) {
  S.recording = on;
  $("recBox").classList.toggle("hidden", !on);
  $("drop").classList.toggle("hidden", on);
  $("recBtnLbl").textContent = on ? "Stop recording" : "Record mic";
  $("recBtn").querySelector(".ms").textContent = on ? "stop_circle" : "mic";
  if (!on) $("recMeter").style.width = "0";
}

async function inspDelete() {
  if (S.insp?.mode === "draft") { S.draft = null; $("inspText").value = ""; $("inspNameIn").value = ""; S.insp = null; renderInspector(); return; }
  const v = S.voices.find((x) => x.id === S.insp?.id); if (!v) return;
  const ok = await modal({ title: `Delete “${v.name}”?`, body: `<p>The saved clip is removed from your library. Audio you already generated is kept.</p>`,
    buttons: [{ label: "Cancel", value: false }, { label: "Delete voice", kind: "primary", value: true }] });
  if (!ok) return;
  await invoke("delete_voice", { id: v.id });
  await loadVoices();
  S.insp = S.voices[0] ? { mode: "voice", id: S.voices[0].id } : null;
  renderVoiceList(); renderInspector(); renderStudio();
  toast("Voice deleted");
}
async function inspSaveChanges() {
  const v = S.voices.find((x) => x.id === S.insp?.id); if (!v) return;
  await invoke("update_voice", { id: v.id, name: $("inspNameIn").value.trim() || v.name, refText: $("inspText").value.trim(), language: $("inspLang").value });
  await loadVoices();
  renderVoiceList(); renderInspector(); renderStudio();
  toast("Voice updated", "ok");
}
async function inspPrimary() {
  if (S.insp?.mode === "draft") {
    const name = $("inspNameIn").value.trim(), text = $("inspText").value.trim();
    if (!text) { toast("Type exactly what is said in the clip before saving.", "err"); $("inspText").focus(); return; }
    if (!name) { toast("Give the voice a name.", "err"); $("inspNameIn").focus(); return; }
    try {
      const v = await invoke("save_voice", { name, refText: text, language: $("inspLang").value, tempPath: S.draft.path, duration: S.draft.duration,
                                             peaks: S.draft.peaks, color: COLORS[S.voices.length % COLORS.length] });
      S.draft = null;
      await loadVoices();
      S.studioVoice = v.id; S.settings.last_voice = v.id; saveSettings();
      openVoice(v.id); renderStudio();
      toast(`“${v.name}” saved and selected for the Studio`, "ok");
    } catch (e) { toast(String(e), "err"); }
    return;
  }
  const v = S.voices.find((x) => x.id === S.insp?.id); if (!v) return;
  if ($("inspText").value.trim() !== (v.ref_text || "") || $("inspNameIn").value.trim() !== v.name || $("inspLang").value !== (v.language || "km")) await inspSaveChanges();
  S.studioVoice = v.id; S.settings.last_voice = v.id; saveSettings();
  goto("studio");
  toast(`Using “${v.name}”`, "ok", 2000);
}

/* ================= HISTORY ================= */
function renderHistory() {
  counts();
  const q = $("histSearch").value.trim().toLowerCase();
  const items = S.history.filter((h) => !q || (h.text || "").toLowerCase().includes(q) || (h.voice || "").toLowerCase().includes(q));
  $("histSub").textContent = `${S.history.length} generation${S.history.length === 1 ? "" : "s"} stored locally.`;
  $("histCountLbl").textContent = `${items.length} item${items.length === 1 ? "" : "s"}`;
  $("histEmpty").classList.toggle("hidden", items.length > 0);
  if (!S.histSel || !S.history.some((h) => h.id === S.histSel)) S.histSel = S.history[0]?.id || null;
  $("histList").innerHTML = items.map((h, i) => `
    <div class="item ${h.id === S.histSel ? "sel" : ""} ${h.exists === false ? "missing" : ""}" data-id="${h.id}" style="animation-delay:${Math.min(i, 12) * 20}ms">
      <div class="l"><button class="mini-play" data-act="play" aria-label="Play"><span class="ms">play_arrow</span></button>
        <div class="txt"><span lang="km" class="t-body">${esc((h.text || "").replace(/\s+/g, " "))}</span>
        <span class="mono muted">${esc(h.voice)} · ${h.duration}s · ${QLABEL[h.quality] || "Balanced"} · ${rel(h.created)}${h.exists === false ? " · file missing" : ""}</span></div></div>
      <span class="badge sm ${h.id === S.histSel ? "" : "dim"}">${ext(h.path)}</span>
    </div>`).join("");
  $$("#histList .item").forEach((row) => {
    const h = S.history.find((x) => x.id === row.dataset.id);
    row.onclick = () => { S.histSel = h.id; renderHistory(); };
    row.querySelector('[data-act="play"]').onclick = (e) => { e.stopPropagation(); S.histSel = h.id; renderHistory(); play(h.path, $("clipPlay"), $("clipCanvas"), h.peaks, $("clipCur")); };
  });
  renderClip();
}
function renderClip() {
  const h = S.history.find((x) => x.id === S.histSel);
  $("clipEmpty").classList.toggle("hidden", !!h);
  $("clipBody").classList.toggle("hidden", !h);
  if (!h) return;
  $("clipMeta").textContent = `${h.duration}s · ${h.voice}`;
  $("clipFile").textContent = h.name || baseName(h.path);
  $("clipDur").textContent = fmt(h.duration);
  $("clipCur").textContent = playing.path === h.path ? fmt(audio.currentTime) : "0:00";
  setBtn($("clipPlay"), playing.path === h.path && !audio.paused);
  $("clipText").textContent = h.text;
  $("clipInfo").textContent = `${QLABEL[h.quality] || "Balanced"} · ${Math.round(h.took || 0)} s render time · ${(h.device || "cpu").toUpperCase()}`;
  requestAnimationFrame(() => drawWave($("clipCanvas"), h.peaks, playing.path === h.path && audio.duration ? audio.currentTime / audio.duration : 0));
}
const curClip = () => S.history.find((x) => x.id === S.histSel);

/* ================= SETTINGS ================= */
function renderSettings() {
  const st = S.st, set = S.settings;
  $("verText").textContent = "v" + st.version;
  setDevice(set.device);
  $("setQuality").value = set.quality || "balanced";
  const n = st.cpu_count || 8;
  const opts = [0, 2, 4, 6, 8, 12, 16].filter((x) => x === 0 || x <= n);
  $("setThreads").innerHTML = opts.map((x) => `<option value="${x}">${x === 0 ? `Auto${S.engineThreads ? ` (${S.engineThreads})` : ""}` : x + " threads"}</option>`).join("");
  $("setThreads").value = String(set.threads || 0);
  $("setModel").value = set.model_dir || "";
  modelOk(st.model.ok);
  $("setFormat").value = set.format || "wav";
  $("setRate").value = String(set.sample_rate || 44100);
  $("setOut").value = set.output_dir;
  $("setLang").value = set.default_lang || "km";
  $("setSim").value = set.similarity; $("setSimVal").textContent = (+set.similarity).toFixed(1);
  $("setNorm").checked = set.normalize !== false;
  $("setTrim").checked = set.trim !== false;
  $("setData").textContent = st.data_dir;
  $("setActive").textContent = `${S.engineDevice === "cuda" ? "GPU" : "CPU"} active`;
  updatePill($("enginePill").classList.contains("ok") ? "ok" : $("enginePill").classList.contains("err") ? "err" : "busy", $("enginePill").querySelector("span").textContent);
  invoke("cache_info").then((c) => { $("cacheInfo").textContent = `${mb(c.temp_bytes)} temp · ${S.history.length} history clips · engine ${mb(c.engine_bytes)}`; });
}
function setDevice(d) { $$("#setDevice .dev-btn").forEach((b) => b.classList.toggle("on", b.dataset.d === d)); $("setDevice").dataset.val = d; }
function modelOk(ok) { $("setModelOk").innerHTML = ok ? '<span style="color:var(--on-ok-c)">✓ all model files found</span>' : '<span style="color:var(--error)">✕ files missing</span>'; }

async function saveSettingsForm() {
  const set = S.settings, old = { ...set };
  set.device = $("setDevice").dataset.val || "cpu";
  set.quality = $("setQuality").value;
  set.threads = +$("setThreads").value;
  set.model_dir = $("setModel").value;
  set.format = $("setFormat").value;
  set.sample_rate = +$("setRate").value;
  set.output_dir = $("setOut").value;
  set.default_lang = $("setLang").value;
  set.similarity = +$("setSim").value;
  set.normalize = $("setNorm").checked;
  set.trim = $("setTrim").checked;
  if (set.device === "cuda" && S.st.engine.variant !== "cu126") {
    const ok = await modal({ title: "Install GPU support?", body: `<p>Running on an NVIDIA GPU needs the GPU version of the engine (about 2.5 GB download). Older GPUs (GTX series) can be slower than the CPU.</p>`,
      buttons: [{ label: "Cancel", value: false }, { label: "Install GPU engine", kind: "primary", value: true }] });
    if (!ok) { set.device = old.device; setDevice(old.device); return; }
    await saveSettings(); S.gpuPick = true; openWizard("engine", "settings"); return;
  }
  await saveSettings();
  S.quality = set.quality; setSeg("qualitySeg", "q", S.quality); scriptStats();
  const restart = set.device !== old.device || set.model_dir !== old.model_dir || set.threads !== old.threads;
  if (set.normalize !== old.normalize || set.trim !== old.trim) send({ cmd: "options", normalize: set.normalize, trim: set.trim });
  if (restart) { toast("Settings saved, restarting the engine…", "ok"); startEngine(); }
  else toast("Settings saved", "ok");
}

/* ---------------- navigation ---------------- */
function goto(page) {
  $$("nav a").forEach((a) => a.classList.toggle("active", a.dataset.nav === page));
  $$(".page").forEach((p) => p.classList.toggle("active", p.dataset.page === page));
  if (page === "studio") renderStudio();
  if (page === "voices") {
    if (!S.insp) S.insp = S.draft ? { mode: "draft" } : S.voices[0] ? { mode: "voice", id: S.studioVoice || S.voices[0].id } : null;
    renderVoiceList(); renderInspector();
  }
  if (page === "history") renderHistory();
  if (page === "settings") renderSettings();
}

/* ================= EVENTS FROM RUST ================= */
listen("engine", ({ payload: p }) => {
  switch (p.event) {
    case "status": splash(p.stage, p.pct); updatePill("busy", p.stage.replace("…", "")); break;
    case "ready":
      S.ready = true; S.engineDevice = p.device; S.engineThreads = p.threads || 0;
      splash("Ready!", 100);
      updatePill("ok", engineLabel());
      updateGen();
      clearInterval(tipTimer);
      setTimeout(() => { if (S.layer === "splash") { showLayer("app"); goto(document.querySelector("nav a.active")?.dataset.nav || "studio"); } }, 450);
      break;
    case "notice": toast(p.message, "", 6000); break;
    case "ref":
      resetDrop();
      S.draft = p;
      $("inspText").value = ""; $("inspNameIn").value = ""; $("inspLang").value = S.settings.default_lang || "km";
      goto("voices"); openDraft();
      setTimeout(() => $("inspText").focus(), 150);
      toast(p.source === "mic" ? "Recording ready. Type what you said, then save." : "Clip loaded. Type what is said in it, then save.", "ok", 3000);
      break;
    case "rec_started": setRecUI(true); $("recSub").textContent = "Mic: " + p.device; break;
    case "rec_level": $("recMeter").style.width = p.level * 100 + "%"; $("recTime").textContent = p.t.toFixed(1) + "s"; break;
    case "rec_stopped": setRecUI(false); S.prepping = true; $("drop").classList.add("busy"); $("drop").querySelector(".t-label-lg").textContent = "Processing recording…"; break;
    case "progress": S.part = [p.part, p.total]; tickGen(); break;
    case "done": onDone(p); break;
    case "cancelling": $("genTitle").textContent = "Stopping after this part…"; break;
    case "cancelled": finishGen(); $("genTitle").textContent = "Cancelled"; $("genBar").style.width = "0"; $("genTime").textContent = ""; break;
    case "exported": toast("Saved to " + p.path, "ok"); break;
    case "error":
      if (p.where === "load") { splashError(p.message); updatePill("err", "Failed to load"); }
      else if (p.where === "generate") { finishGen(); $("genTitle").textContent = "Failed"; $("genBar").style.width = "0"; toast(p.message, "err", 7000); }
      else if (p.where === "record") { setRecUI(false); resetDrop(); toast(p.message, "err"); }
      else { resetDrop(); toast(p.message, "err", 6000); }
      break;
    case "exit":
      S.ready = false;
      if (S.busy) finishGen();
      updatePill("err", "Stopped"); updateGen();
      if (S.layer === "splash") splashError(p.message); else toast(p.message + " Use Settings → Restart.", "err", 9000);
      break;
  }
});

listen("setup", ({ payload: p }) => {
  if (p.event === "step") { S.setupStep = p.step; renderEngineSteps(p.step); }
  else if (p.event === "log") {
    const log = $("engineLog");
    log.textContent = (log.textContent + p.line + "\n").split("\n").slice(-200).join("\n");
    log.scrollTop = log.scrollHeight;
    const b = $("engineBar"), cur = parseFloat(b.style.width) || 0;
    const cap = STEP_WEIGHT.slice(0, (S.setupStep ?? 0) + 1).reduce((a, c) => a + c, 0) - 1;
    b.style.width = Math.min(cap, cur + 0.6) + "%";
  } else if (p.event === "done") {
    renderEngineSteps(ENGINE_STEPS.length);
    $("engineBar").style.width = "100%";
    $("engineInstall").disabled = false; $("engineCancel").disabled = true; $("wizGpu").disabled = false;
    $("engineInstall").innerHTML = '<span class="ms">refresh</span>Reinstall';
    S.st.engine.installed = true; S.st.engine.variant = p.variant;
    toast("Voice engine installed", "ok");
    setTimeout(() => { if (S.wizFrom === "settings") startEngine(); else wizGo(S.st.model.ok ? "finish" : "model"); }, 700);
  } else if (p.event === "error") {
    renderEngineSteps(S.setupStep ?? 0, true);
    $("engineError").textContent = p.message + ". Check your internet connection and try again.";
    $("engineError").classList.remove("hidden");
    $("engineInstall").disabled = false; $("engineCancel").disabled = true; $("wizGpu").disabled = false;
    $("engineInstall").innerHTML = '<span class="ms">refresh</span>Retry';
  }
});

listen("download", ({ payload: p }) => {
  if (p.event === "progress") {
    $("dlBar").style.width = p.pct + "%";
    $("dlText").textContent = `Downloading… ${(p.mb / 1000).toFixed(2)} / ${(p.total_mb / 1000).toFixed(1)} GB (${p.pct.toFixed(0)}%)`;
    const left = p.speed > 0.01 ? (p.total_mb - p.mb) / p.speed : 0;
    $("dlSpeed").textContent = `${p.speed.toFixed(1)} MB/s` + (left ? ` · ~${human(left)} left` : "");
  } else if (p.event === "done") {
    $("dlBox").classList.add("hidden");
    S.settings.model_dir = p.model.dir; S.st.model = p.model;
    showModelCheck(p.model);
    $("modelNext").disabled = false;
    toast("Model downloaded", "ok");
  } else if (p.event === "error") {
    $("dlBox").classList.add("hidden");
    toast("Download failed: " + p.message, "err", 8000);
  }
});

listen("tauri://drag-enter", () => { if (S.layer === "app") $("dragOverlay").classList.remove("hidden"); });
listen("tauri://drag-leave", () => $("dragOverlay").classList.add("hidden"));
listen("tauri://drag-drop", (e) => {
  $("dragOverlay").classList.add("hidden");
  const paths = e.payload?.paths || [];
  if (S.layer === "app" && paths.length) addClip(paths[0]);
});

/* ================= UI WIRING ================= */
$$("nav a").forEach((a) => (a.onclick = () => goto(a.dataset.nav)));
$("splashRetry").onclick = () => startEngine();
$("splashSettings").onclick = () => { showLayer("app"); goto("settings"); };

// wizard
$("wizStart").onclick = () => wizGo("engine");
$("engineInstall").onclick = async () => {
  S.gpuPick = $("wizGpu").checked;
  $("engineLog").textContent = "";
  $("engineError").classList.add("hidden");
  try {
    await invoke("install_engine", { gpu: S.gpuPick });
    $("engineInstall").disabled = true; $("engineCancel").disabled = false; $("wizGpu").disabled = true;
    renderEngineSteps(0);
  } catch (e) { toast(String(e), "err"); }
};
$("engineCancel").onclick = () => invoke("cancel_task");
$("engineSkip").onclick = () => wizGo(S.st.model.ok && S.wizFrom === "first" ? "finish" : "model");
$("modelBrowse").onclick = async () => { const dir = await invoke("pick_folder", { title: "Choose the folder that contains model.safetensors" }); if (dir) useModelFolder(dir); };
$("modelDownload").onclick = async () => {
  const dir = await invoke("pick_folder", { title: "Choose where to save the model (3.5 GB)" });
  if (!dir) return;
  const dest = dir.replace(/[\\/]+$/, "") + "\\VoxPocket-TTS-Khmer";
  try {
    await invoke("download_model", { dest });
    $("dlBox").classList.remove("hidden"); $("modelCheck").classList.add("hidden");
    $("dlBar").style.width = "0"; $("dlText").textContent = "Starting download…"; $("dlSpeed").textContent = "";
  } catch (e) { toast(String(e), "err"); }
};
$("dlCancel").onclick = () => invoke("cancel_task");
$("hfLink").onclick = (e) => { e.preventDefault(); invoke("open_url", { url: "https://huggingface.co/muyleanging/VoxPocket-TTS-Khmer/tree/main" }); };
$("copyCmd").onclick = () => navigator.clipboard.writeText($("hfCmd").textContent).then(() => toast("Command copied", "ok", 1800));
$("modelNext").onclick = () => { if (S.wizFrom === "settings") startEngine(); else wizGo("finish"); };
$("wizLaunch").onclick = () => startEngine();

// studio
$("studioNewVoice").onclick = $("voiceEmptyBtn").onclick = () => { goto("voices"); browseClip(); };
$("voicePlay").onclick = (e) => { const v = S.voices.find((x) => x.id === S.studioVoice); if (v) play(v.wav, e.currentTarget, $("voiceCanvas"), v.peaks); };
$("script").addEventListener("input", scriptStats);
$$("#chips button").forEach((b) => (b.onclick = () => insertStyle(b.dataset.style)));
$$("#qualitySeg button").forEach((b) => (b.onclick = () => { S.quality = b.dataset.q; setSeg("qualitySeg", "q", S.quality); scriptStats(); }));
$("genBtn").onclick = generate;
$("cancelBtn").onclick = () => send({ cmd: "cancel" });
$("resPlay").onclick = (e) => S.result && play(S.result.path, e.currentTarget, $("resCanvas"), S.result.peaks, $("resCur"));
seekOn($("resCanvas"), () => S.result?.path, $("resPlay"), () => S.result?.peaks, $("resCur"), () => S.result?.duration || 0);
$("resWav").onclick = () => S.result && saveAs(S.result.path, "wav");
$("resMp3").onclick = () => S.result && saveAs(S.result.path, "mp3");
$("resShow").onclick = () => S.result && invoke("reveal", { path: S.result.path });
$("resAgain").onclick = generate;
document.addEventListener("keydown", (e) => {
  if (e.ctrlKey && e.key === "Enter" && S.layer === "app") { e.preventDefault(); generate(); }
  if (e.key === "Escape") $("modal").classList.add("hidden");
});

// voices
$("voicesNew").onclick = () => browseClip();
$("drop").onclick = browseClip;
$("browseBtn").onclick = browseClip;
$("recBtn").onclick = () => send({ cmd: S.recording ? "record_stop" : "record_start" });
$("inspPlay").onclick = (e) => { const c = inspCurrent(); if (c) play(c.path, e.currentTarget, $("inspCanvas"), c.peaks, $("inspCur")); };
seekOn($("inspCanvas"), () => inspCurrent()?.path, $("inspPlay"), () => inspCurrent()?.peaks, $("inspCur"), () => inspCurrent()?.dur || 0);
$("inspText").addEventListener("input", () => setBadge($("inspText").value.trim(), S.insp?.mode === "draft"));
$("inspDelete").onclick = inspDelete;
$("inspSave").onclick = inspSaveChanges;
$("inspUse").onclick = inspPrimary;

// history
$("histSearch").addEventListener("input", renderHistory);
$("clipPlay").onclick = (e) => { const h = curClip(); if (h) play(h.path, e.currentTarget, $("clipCanvas"), h.peaks, $("clipCur")); };
seekOn($("clipCanvas"), () => curClip()?.path, $("clipPlay"), () => curClip()?.peaks, $("clipCur"), () => curClip()?.duration || 0);
$("clipWav").onclick = () => curClip() && saveAs(curClip().path, "wav");
$("clipMp3").onclick = () => curClip() && saveAs(curClip().path, "mp3");
$("clipShow").onclick = () => curClip() && invoke("reveal", { path: curClip().path });
$("clipOpen").onclick = () => {
  const h = curClip(); if (!h) return;
  $("script").value = h.text; scriptStats();
  if (h.voice_id && S.voices.some((v) => v.id === h.voice_id)) S.studioVoice = h.voice_id;
  S.result = h;
  goto("studio");
};
$("clipDelete").onclick = async () => {
  const h = curClip(); if (!h) return;
  const r = await modal({ title: "Remove from history?", body: `<label class="toggle-row"><div><span class="t-label-lg">Also delete the audio file</span><span class="t-body-sm muted">${esc(h.name || baseName(h.path))}</span></div><input type="checkbox" class="switch" id="mDelFile"></label>`,
    buttons: [{ label: "Cancel", value: null }, { label: "Remove", kind: "primary", value: () => ({ file: $("mDelFile").checked }) }] });
  if (!r) return;
  await invoke("delete_history", { id: h.id, deleteFile: r.file });
  if (S.result?.id === h.id) S.result = null;
  S.histSel = null;
  await loadHistory(); renderHistory();
};
$("histClear").onclick = async () => {
  if (!S.history.length) return;
  const r = await modal({ title: "Clear all history?", body: `<p>This removes all ${S.history.length} entries from the list.</p><br><label class="toggle-row"><div><span class="t-label-lg">Also delete the audio files</span><span class="t-body-sm muted">Permanently removes them from your export folder</span></div><input type="checkbox" class="switch" id="mDelAll"></label>`,
    buttons: [{ label: "Cancel", value: null }, { label: "Clear history", kind: "primary", value: () => ({ files: $("mDelAll").checked }) }] });
  if (!r) return;
  await invoke("clear_history", { deleteFiles: r.files });
  S.result = null; S.histSel = null;
  await loadHistory(); renderHistory();
  toast("History cleared");
};

// settings
$$("#setDevice .dev-btn").forEach((b) => (b.onclick = () => setDevice(b.dataset.d)));
$("setSim").oninput = () => { $("setSimVal").textContent = (+$("setSim").value).toFixed(1); };
$("setModelBtn").onclick = async () => {
  const dir = await invoke("pick_folder", { title: "Choose the folder that contains model.safetensors" });
  if (!dir) return;
  const v = await invoke("validate_model", { dir });
  if (!v.ok) { await modal({ title: "That folder isn't complete", body: `<p>Missing: ${v.files.filter((f) => !f.ok).map((f) => `<code>${f.name}</code>`).join(" ")}</p>` }); return; }
  $("setModel").value = dir; S.st.model = v; modelOk(true);
  toast("Click Save settings to use this model folder");
};
$("setModelDl").onclick = () => openWizard("model", "settings");
$("setOutBtn").onclick = async () => { const dir = await invoke("pick_folder", { title: "Where should generated audio be saved?" }); if (dir) $("setOut").value = dir; };
$("setOutOpen").onclick = () => invoke("open_dir", { path: $("setOut").value });
$("setSave").onclick = saveSettingsForm;
$("setRestart").onclick = () => startEngine();
$("setReinstall").onclick = () => { S.gpuPick = S.settings.device === "cuda"; openWizard("engine", "settings"); };
$("setDataOpen").onclick = () => invoke("open_dir", { path: S.st.data_dir });
$("cacheClear").onclick = async () => { const freed = await invoke("clear_cache"); toast(`Freed ${mb(freed)}`, "ok"); renderSettings(); };
$("setReset").onclick = () => {
  setDevice(DEFAULTS.device); $("setQuality").value = DEFAULTS.quality; $("setThreads").value = "0"; $("setFormat").value = DEFAULTS.format;
  $("setRate").value = String(DEFAULTS.sample_rate); $("setLang").value = DEFAULTS.default_lang; $("setSim").value = DEFAULTS.similarity;
  $("setSimVal").textContent = DEFAULTS.similarity.toFixed(1); $("setNorm").checked = true; $("setTrim").checked = true;
  toast("Defaults restored. Click Save settings to apply.");
};
window.addEventListener("resize", () => { if ($$(".page.active")[0]?.dataset.page === "studio") renderResult(); });
window.addEventListener("error", (e) => toast("Error: " + (e.message || e), "err", 8000));
window.addEventListener("unhandledrejection", (e) => toast("Error: " + (e.reason?.message || e.reason || "unknown"), "err", 8000));

/* ================= BOOT ================= */
(async function boot() {
  try {
    S.st = await invoke("get_state");
    S.settings = { ...DEFAULTS, ...S.st.settings };
    S.quality = S.settings.quality || "balanced";
    setSeg("qualitySeg", "q", S.quality);
    $("script").value = localStorage.getItem("vp_script") || "";
    await Promise.all([loadVoices(), loadHistory()]);
    S.studioVoice = S.voices.some((v) => v.id === S.settings.last_voice) ? S.settings.last_voice : S.voices[0]?.id || null;
    S.result = S.history[0] || null;
    renderStudio(); scriptStats(); updateGen();
    if (!S.st.engine.installed) return openWizard("welcome", "first");
    if (!S.st.model.ok) return openWizard("model", "first");
    startEngine();
  } catch (e) {
    splashError("Startup failed: " + e);
  }
})();
