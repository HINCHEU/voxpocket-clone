"use strict";
const T = window.__TAURI__;
const invoke = T.core.invoke, listen = T.event.listen, fileSrc = T.core.convertFileSrc;
const $ = (id) => document.getElementById(id);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const QUALITY = { fast: 6, balanced: 10, best: 16 };
const COLORS = ["#5b6cff", "#9a5cff", "#ff5a8a", "#ff8a3d", "#12a588", "#2f9bff", "#d4a20c", "#e5484d"];
const CHARS_PER_SEC = 13;
const TIPS = [
  "Tip: one sentence per line gives the clearest Khmer speech.",
  "Tip: a clean 6–9 second clip with no background noise clones best.",
  "Tip: type the clip's words exactly as spoken for the best match.",
  "Tip: add (happy and cheerful tone) at the start of a line to change emotion.",
  "Tip: saved voices load faster the second time you use them.",
];

const S = {
  st: null, settings: {}, voices: [], history: [], ready: false, sel: null, draft: null, busy: false,
  recording: false, result: null, job: null, timer: null, part: [0, 0], wizFrom: "first", layer: "splash",
  quality: "balanced", gpuPick: false, setupRunning: false,
};

/* ---------------- small helpers ---------------- */
const fmt = (s) => { s = Math.max(0, Math.round(s)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`; };
const human = (s) => { s = Math.round(s); return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60 ? (s % 60) + " s" : ""}`.trim(); };
const dateStr = (ms) => new Date(ms).toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
const initials = (n) => (n || "?").trim().split(/\s+/).map((w) => [...w][0]).slice(0, 2).join("").toUpperCase();
const baseName = (p) => String(p).split(/[\\/]/).pop();
const send = (msg) => invoke("send", { msg }).catch((e) => toast(String(e), "err"));

function toast(msg, kind = "", ms = 3800) {
  const t = document.createElement("div");
  t.className = "toast " + kind;
  t.textContent = msg;
  $("toasts").appendChild(t);
  setTimeout(() => { t.classList.add("out"); setTimeout(() => t.remove(), 320); }, ms);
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

function applyTheme() {
  const t = S.settings.theme || "auto";
  const dark = t === "dark" || (t === "auto" && matchMedia("(prefers-color-scheme: dark)").matches);
  document.documentElement.dataset.theme = dark ? "dark" : "light";
  setSeg("setTheme", "t", t);
}
matchMedia("(prefers-color-scheme: dark)").addEventListener("change", applyTheme);

function setSeg(id, key, val) { $$(`#${id} button`).forEach((b) => b.classList.toggle("on", b.dataset[key] === val)); }

async function saveSettings() { await invoke("save_settings", { settings: S.settings }); }

/* ---------------- waveform drawing ---------------- */
function drawWave(canvas, peaks, progress = 0) {
  if (!canvas || !peaks) return;
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth || 300, h = canvas.clientHeight || +canvas.getAttribute("height") || 50;
  canvas.width = w * dpr; canvas.height = h * dpr;
  const ctx = canvas.getContext("2d");
  ctx.scale(dpr, dpr);
  const css = getComputedStyle(document.documentElement);
  const a1 = css.getPropertyValue("--accent").trim(), a2 = css.getPropertyValue("--accent2").trim();
  const dim = css.getPropertyValue("--line").trim();
  const n = Math.max(20, Math.floor(w / 4));
  const bw = w / n;
  const grad = ctx.createLinearGradient(0, 0, w, 0);
  grad.addColorStop(0, a1); grad.addColorStop(1, a2);
  for (let i = 0; i < n; i++) {
    const p = peaks[Math.floor((i / n) * peaks.length)] || 0;
    const bh = Math.max(2, p * (h - 4));
    ctx.fillStyle = i / n <= progress ? grad : (progress > 0 ? dim : grad);
    ctx.globalAlpha = i / n <= progress || progress === 0 ? 1 : 0.9;
    const x = i * bw + 1, y = (h - bh) / 2;
    ctx.beginPath();
    ctx.roundRect ? ctx.roundRect(x, y, Math.max(1.5, bw - 2), bh, 1.5) : ctx.rect(x, y, Math.max(1.5, bw - 2), bh);
    ctx.fill();
  }
}

/* ---------------- audio player ---------------- */
const audio = $("audio");
let playing = { path: null, btn: null, canvas: null, peaks: null };
function setBtn(btn, on) { if (btn) btn.textContent = on ? "❚❚" : "▶"; }
function play(path, btn, canvas = null, peaks = null) {
  if (playing.path === path && !audio.paused) { audio.pause(); return; }
  if (playing.path !== path) {
    setBtn(playing.btn, false);
    audio.src = fileSrc(path);
  }
  playing = { path, btn, canvas, peaks };
  audio.play().catch((e) => toast("Can't play this file: " + e.message, "err"));
}
audio.addEventListener("play", () => setBtn(playing.btn, true));
audio.addEventListener("pause", () => setBtn(playing.btn, false));
audio.addEventListener("ended", () => { setBtn(playing.btn, false); if (playing.canvas) drawWave(playing.canvas, playing.peaks, 0); });
audio.addEventListener("timeupdate", () => {
  if (playing.canvas && audio.duration) drawWave(playing.canvas, playing.peaks, audio.currentTime / audio.duration);
  if (S.result && playing.path === S.result.path) $("resCur").textContent = fmt(audio.currentTime);
});
audio.addEventListener("error", () => { if (audio.src) toast("Audio file not found or unreadable.", "err"); });
function stopAudio() { audio.pause(); }

/* ---------------- splash ---------------- */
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
  try {
    await invoke("start_engine");
  } catch (e) {
    splashError(String(e));
    updatePill("err", "Not running");
  }
}

function updatePill(state, text) {
  const p = $("enginePill");
  p.className = "engine-pill " + (state === "ok" ? "ok" : state === "err" ? "err" : "busy");
  p.querySelector("span").textContent = text;
  const set = $("setEngine");
  if (set) set.textContent = text;
}

/* ---------------- wizard ---------------- */
const WIZ_ORDER = ["welcome", "engine", "model", "finish"];
function openWizard(page, from = "first") {
  S.wizFrom = from;
  wizGo(page);
  showLayer("wizard");
}
function wizGo(page) {
  $$(".wiz-page").forEach((p) => p.classList.toggle("active", p.dataset.page === page));
  const idx = WIZ_ORDER.indexOf(page);
  $$(".wiz-steps span").forEach((s) => {
    const i = WIZ_ORDER.indexOf(s.dataset.s);
    s.className = i < idx ? "done" : i === idx ? "active" : "";
  });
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
function renderEngineSteps(current, failed = false, labels = null) {
  $("engineSteps").innerHTML = ENGINE_STEPS.map((l, i) => {
    const cls = i < current ? "ok" : i === current ? (failed ? "fail" : "run") : "";
    const icon = i < current ? "✓" : i === current && failed ? "✕" : "";
    return `<div class="step-item ${cls}"><span class="dot">${icon}</span>${esc(labels?.[i] || l)}</div>`;
  }).join("");
  const done = STEP_WEIGHT.slice(0, Math.max(0, current)).reduce((a, b) => a + b, 0);
  $("engineBar").style.width = (current < 0 ? 0 : done + (failed ? 0 : STEP_WEIGHT[current] * 0.15)) + "%";
}

function showModelCheck(v) {
  const box = $("modelCheck");
  box.classList.remove("hidden");
  box.innerHTML = `<div class="row"><b>${v.ok ? "✅ Model folder looks good" : "⚠️ Some files are missing"}</b></div>
    <div class="muted small path">${esc(v.dir)}</div>` +
    v.files.map((f) => `<div class="f ${f.ok ? "ok" : "no"}">${f.ok ? "✓" : "✕"} ${esc(f.name)} <span class="muted small">${f.ok ? (f.size / 1e6).toFixed(f.size > 1e7 ? 0 : 1) + " MB" : "missing"}</span></div>`).join("");
}

async function useModelFolder(dir) {
  const v = await invoke("validate_model", { dir });
  showModelCheck(v);
  if (v.ok) {
    S.settings.model_dir = dir;
    S.st.model = v;
    await saveSettings();
  }
  $("modelNext").disabled = !v.ok;
  return v;
}

/* ---------------- data ---------------- */
async function loadVoices() { S.voices = await invoke("list_voices"); }
async function loadHistory() { S.history = await invoke("list_history"); }

/* ---------------- studio: voices ---------------- */
function avatar(v, cls = "av") {
  return `<div class="${cls}" style="background:linear-gradient(135deg, ${v.color || COLORS[0]}, ${v.color || COLORS[0]}aa)">${esc(initials(v.name))}</div>`;
}

function renderVoiceStrip() {
  const strip = $("voiceStrip");
  strip.innerHTML = `<div class="vcard new ${S.sel === "new" ? "sel" : ""}" data-id="new"><div><div class="plus">＋</div><b>New voice</b><span>upload or record</span></div></div>` +
    S.voices.map((v) => `<div class="vcard ${S.sel === v.id ? "sel" : ""}" data-id="${v.id}">${avatar(v)}<b title="${esc(v.name)}">${esc(v.name)}</b><span>${v.duration}s clip</span></div>`).join("");
  $$(".vcard", strip).forEach((c) => (c.onclick = () => {
    // clicking "New voice" again (or with no clip yet) goes straight to choosing a clip
    if (c.dataset.id === "new" && (S.sel === "new" || !S.draft)) { selectVoice("new"); browseClip(); return; }
    selectVoice(c.dataset.id);
  }));
  $("navVoiceCount").textContent = S.voices.length || "";
  const isNew = S.sel === "new";
  $("newVoice").classList.toggle("hidden", !isNew);
  $("voiceInfo").classList.toggle("hidden", isNew || !S.sel);
  if (!isNew && S.sel) {
    const v = S.voices.find((x) => x.id === S.sel);
    if (v) {
      $("voiceName").textContent = v.name;
      $("voiceText").textContent = v.ref_text || "— no transcript —";
      requestAnimationFrame(() => drawWave($("voiceCanvas"), v.peaks));
    }
  }
  $("voiceHint").textContent = isNew ? "Add a clip of the voice to clone" : S.voices.length ? "Saved voice selected" : "";
}

function selectVoice(id) {
  S.sel = id;
  if (id !== "new") { S.settings.last_voice = id; saveSettings(); }
  renderVoiceStrip();
  updateGen();
}

function showDraft() {
  const d = S.draft;
  $("draft").classList.toggle("hidden", !d);
  if (!d) return;
  $("draftInfo").textContent = `${d.duration}s` + (d.full_duration > 10.05 ? ` (first 10 s of ${d.full_duration}s)` : "") + (d.duration < 3 ? " · short, 5–10 s is better" : "");
  requestAnimationFrame(() => drawWave($("draftCanvas"), d.peaks));
  if (!$("draftName").value) $("draftName").value = S.voices.length ? `Voice ${S.voices.length + 1}` : "My voice";
  setTimeout(() => $("draftText").focus(), 100);
}

function addClip(path) {
  if (!path) return;
  goto("studio");
  selectVoice("new");
  setTab("upload");
  $("drop").classList.add("hover");
  $("drop").querySelector("b").textContent = "Preparing clip…";
  send({ cmd: "set_ref", path });
}

function setTab(tab) {
  $$(".tab").forEach((t) => t.classList.toggle("active", t.dataset.tab === tab));
  $$(".tab-body").forEach((b) => b.classList.toggle("hidden", b.dataset.tab !== tab));
}

function currentVoice() {
  if (S.sel === "new") {
    if (!S.draft) return null;
    return { wav: S.draft.path, text: $("draftText").value.trim(), name: $("draftName").value.trim() || "New voice", id: null };
  }
  const v = S.voices.find((x) => x.id === S.sel);
  return v ? { wav: v.wav, text: v.ref_text || "", name: v.name, id: v.id } : null;
}

/* ---------------- studio: script ---------------- */
function scriptStats() {
  const raw = $("script").value;
  const clean = raw.replace(/\([^)]*\)/g, "").replace(/\s+/g, " ").trim();
  const chars = clean.length;
  const sec = chars / CHARS_PER_SEC;
  const wait = sec * (S.settings.speed_factor || 12) * (QUALITY[S.quality] / 10);
  $("scriptStats").textContent = chars ? `${chars} characters · ≈ ${human(sec)} of audio · about ${human(Math.max(5, wait))} to generate` : "0 characters";
  localStorage.setItem("vp_script", raw);
  return { chars, sec, wait };
}

function insertStyle(style) {
  const ta = $("script");
  const pos = ta.selectionStart, val = ta.value;
  const ls = val.lastIndexOf("\n", pos - 1) + 1;
  let le = val.indexOf("\n", pos); if (le < 0) le = val.length;
  const line = val.slice(ls, le).replace(/^\s*\([^)]*\)\s*/, "");
  const newLine = `(${style}) ${line}`;
  ta.value = val.slice(0, ls) + newLine + val.slice(le);
  ta.focus();
  ta.selectionStart = ta.selectionEnd = ls + newLine.length;
  scriptStats();
}

/* ---------------- generate ---------------- */
function updateGen() {
  const btn = $("genBtn");
  btn.disabled = !S.ready || S.busy;
  btn.classList.toggle("busy", S.busy);
  $("genLabel").textContent = S.busy ? "Generating…" : S.ready ? "Generate" : "Loading…";
  $("cancelBtn").classList.toggle("hidden", !S.busy);
}

async function generate() {
  if (!S.ready || S.busy) return;
  const v = currentVoice();
  if (!v) { toast(S.sel === "new" ? "Add a voice clip first: upload or record one." : "Choose a voice first.", "err"); return; }
  if (!v.text) { toast("Type exactly what is said in the voice clip; it makes the clone much better.", "err"); $("draftText")?.focus(); return; }
  const script = $("script").value.trim();
  if (!script) { toast("Write the script you want spoken.", "err"); $("script").focus(); return; }
  const est = Math.max(8, scriptStats().wait);
  S.busy = true;
  S.job = { id: "h" + Date.now(), voice: v, script, est, t0: Date.now() };
  S.part = [1, 0];
  stopAudio();
  updateGen();
  $("genTitle").textContent = "Generating…";
  $("genSub").textContent = `Voice: ${v.name} · ${S.quality} quality`;
  $("genBar").style.width = "2%";
  updatePill("busy", "Generating…");
  clearInterval(S.timer);
  S.timer = setInterval(tickGen, 500);
  send({ cmd: "generate", ref_wav: v.wav, ref_text: v.text, script, cfg: S.settings.similarity || 2.0,
         steps: QUALITY[S.quality], out_dir: S.settings.output_dir, voice_name: v.name, job: S.job.id });
}

function tickGen() {
  if (!S.job) return;
  const el = (Date.now() - S.job.t0) / 1000;
  const [p, n] = S.part;
  const byTime = el / S.job.est;
  const byPart = n ? (p - 1) / n : 0;
  const pct = Math.min(97, Math.max(byPart, byTime * 0.9) * 100);
  $("genBar").style.width = pct + "%";
  const left = S.job.est - el;
  $("genTime").textContent = `${fmt(el)} elapsed` + (left > 3 ? ` · ~${human(left)} left` : " · almost done…");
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
  $("genTitle").textContent = "✓ Done!";
  $("genTime").textContent = `${human(p.took)} for ${human(p.duration)} of audio`;
  $("genSub").textContent = p.name;
  // learn this PC's speed for better estimates
  const f = p.took / Math.max(0.5, p.duration) / (QUALITY[S.quality] / 10);
  S.settings.speed_factor = +(0.6 * (S.settings.speed_factor || 12) + 0.4 * f).toFixed(2);
  saveSettings();
  S.result = { path: p.path, peaks: p.peaks, duration: p.duration, name: p.name };
  showResult(job);
  const entry = { id: job?.id || "h" + Date.now(), path: p.path, name: p.name, text: job?.script || "", voice: job?.voice?.name || "",
                  voice_id: job?.voice?.id || null, duration: p.duration, took: p.took, peaks: p.peaks, quality: S.quality, created: Date.now() };
  await invoke("add_history", { entry });
  await loadHistory();
  renderHistory();
  play(p.path, $("resPlay"), $("resCanvas"), p.peaks);
}

function showResult(job) {
  const r = S.result;
  $("resultCard").classList.remove("hidden");
  $("resultMeta").textContent = `${r.duration}s · ${job?.voice?.name || ""} · ${r.name}`;
  $("resDur").textContent = fmt(r.duration);
  $("resCur").textContent = "0:00";
  requestAnimationFrame(() => {
    drawWave($("resCanvas"), r.peaks);
    $("resultCard").scrollIntoView({ behavior: "smooth", block: "nearest" });
  });
}

async function saveAs(path, ext) {
  const name = baseName(path).replace(/\.wav$/i, "." + ext);
  const dest = await invoke("pick_save", { name, ext });
  if (!dest) return;
  if (ext === "wav") {
    try { await invoke("copy_file", { src: path, dest }); toast("Saved to " + dest, "ok"); }
    catch (e) { toast(String(e), "err"); }
  } else {
    toast("Converting to MP3…");
    send({ cmd: "export", src: path, dest });
  }
}

/* ---------------- recording ---------------- */
function setRecUI(on) {
  S.recording = on;
  $("recBtn").classList.toggle("on", on);
  $("recTitle").textContent = on ? "Recording… press to stop" : "Press to record";
  if (!on) $("recMeter").style.width = "0";
}

/* ---------------- voices page ---------------- */
function renderVoices() {
  const g = $("voiceGrid");
  $("voicesEmpty").classList.toggle("hidden", S.voices.length > 0);
  g.innerHTML = S.voices.map((v, i) => `
    <div class="vtile" style="animation-delay:${i * 40}ms" data-id="${v.id}">
      <div class="top">${avatar(v)}<div class="grow" style="min-width:0"><b>${esc(v.name)}</b><div class="muted small">${v.duration}s clip · ${dateStr(v.created)}</div></div>
        <button class="play-mini" data-act="play">▶</button></div>
      <canvas height="34"></canvas>
      <div class="txt km">${esc(v.ref_text || "— no transcript —")}</div>
      <div class="acts"><button class="btn primary tiny" data-act="use">Use voice</button><button class="btn ghost tiny" data-act="edit">Edit</button>
        <span class="grow"></span><button class="btn ghost tiny" data-act="del">🗑 Delete</button></div>
    </div>`).join("");
  $$(".vtile", g).forEach((t) => {
    const v = S.voices.find((x) => x.id === t.dataset.id);
    const cv = t.querySelector("canvas");
    requestAnimationFrame(() => drawWave(cv, v.peaks));
    t.querySelector('[data-act="play"]').onclick = (e) => play(v.wav, e.currentTarget, cv, v.peaks);
    t.querySelector('[data-act="use"]').onclick = () => { selectVoice(v.id); goto("studio"); toast(`Using “${v.name}”`, "ok", 2000); };
    t.querySelector('[data-act="edit"]').onclick = () => editVoice(v);
    t.querySelector('[data-act="del"]').onclick = () => deleteVoice(v);
  });
}

async function editVoice(v) {
  const r = await modal({
    title: "Edit voice",
    body: `<label class="field"><span>Name</span><input id="mName" value="${esc(v.name)}"></label>
           <label class="field"><span>What is said in the clip</span><textarea id="mText" class="km" rows="3">${esc(v.ref_text)}</textarea></label>`,
    buttons: [{ label: "Cancel", kind: "ghost", value: null }, { label: "Save", kind: "primary", value: () => ({ name: $("mName").value.trim(), text: $("mText").value.trim() }) }],
  });
  if (!r) return;
  await invoke("update_voice", { id: v.id, name: r.name || v.name, refText: r.text });
  await loadVoices();
  renderVoices(); renderVoiceStrip();
  toast("Voice updated", "ok");
}

async function deleteVoice(v) {
  const ok = await modal({ title: `Delete “${v.name}”?`, body: `<p class="muted">The saved clip is removed from your library. Audio you already generated is kept.</p>`,
    buttons: [{ label: "Cancel", kind: "ghost", value: false }, { label: "Delete voice", kind: "primary", value: true }] });
  if (!ok) return;
  await invoke("delete_voice", { id: v.id });
  if (S.sel === v.id) S.sel = null;
  await loadVoices();
  if (!S.sel) S.sel = S.voices[0]?.id || "new";
  renderVoices(); renderVoiceStrip();
  toast("Voice deleted");
}

/* ---------------- history page ---------------- */
function renderHistory() {
  const q = $("histSearch").value.trim().toLowerCase();
  const items = S.history.filter((h) => !q || (h.text || "").toLowerCase().includes(q) || (h.voice || "").toLowerCase().includes(q));
  $("navHistCount").textContent = S.history.length || "";
  $("histEmpty").classList.toggle("hidden", items.length > 0);
  $("histList").innerHTML = items.map((h, i) => `
    <div class="hrow ${h.exists === false ? "missing" : ""}" data-id="${h.id}" style="animation-delay:${Math.min(i, 12) * 30}ms">
      <button class="play-mini" data-act="play" ${h.exists === false ? "disabled" : ""}>▶</button>
      <div class="info"><span class="t km">${esc((h.text || "").replace(/\s+/g, " "))}</span>
        <span class="muted small">${esc(h.voice)} · ${h.duration}s · ${dateStr(h.created)}${h.exists === false ? " · file missing" : ""}</span></div>
      <div class="acts">
        <button class="btn ghost tiny" data-act="reuse" title="Put this text back in the Studio">↺ Reuse</button>
        <button class="btn ghost tiny" data-act="save">⬇ Save</button>
        <button class="btn ghost tiny" data-act="show">📂</button>
        <button class="btn ghost tiny" data-act="del">🗑</button>
      </div>
    </div>`).join("");
  $$(".hrow").forEach((row) => {
    const h = S.history.find((x) => x.id === row.dataset.id);
    row.querySelector('[data-act="play"]').onclick = (e) => play(h.path, e.currentTarget);
    row.querySelector('[data-act="reuse"]').onclick = () => {
      $("script").value = h.text; scriptStats();
      if (h.voice_id && S.voices.some((v) => v.id === h.voice_id)) selectVoice(h.voice_id);
      goto("studio");
    };
    row.querySelector('[data-act="save"]').onclick = () => saveAs(h.path, "wav");
    row.querySelector('[data-act="show"]').onclick = () => invoke("reveal", { path: h.path });
    row.querySelector('[data-act="del"]').onclick = async () => {
      const r = await modal({ title: "Remove from history?", body: `<label class="check"><input type="checkbox" id="mDelFile"><span>Also delete the audio file from disk</span></label>`,
        buttons: [{ label: "Cancel", kind: "ghost", value: null }, { label: "Remove", kind: "primary", value: () => ({ file: $("mDelFile").checked }) }] });
      if (!r) return;
      await invoke("delete_history", { id: h.id, deleteFile: r.file });
      await loadHistory(); renderHistory();
    };
  });
}

/* ---------------- settings page ---------------- */
function engineLabel() { return `${(S.engineDevice || S.settings.device) === "cuda" ? "GPU" : "CPU"} · Ready`; }
function renderSettings() {
  const st = S.st, set = S.settings;
  $("verText").textContent = `Version ${st.version} · model ${st.repo}`;
  $("setModel").textContent = set.model_dir || "not set";
  $("setModelOk").innerHTML = st.model.ok ? '<span style="color:var(--ok)">✓ all model files found</span>' : '<span style="color:var(--err)">✕ files missing</span>';
  $("setOut").textContent = set.output_dir;
  setSeg("setQuality", "q", set.quality);
  $("setSim").value = set.similarity; $("setSimVal").textContent = (+set.similarity).toFixed(1);
  setSeg("setDevice", "d", set.device);
  $("setData").textContent = st.data_dir;
  setSeg("setTheme", "t", set.theme);
}

/* ---------------- navigation ---------------- */
function goto(page) {
  $$("nav a").forEach((a) => a.classList.toggle("active", a.dataset.nav === page));
  $$(".page").forEach((p) => p.classList.toggle("active", p.dataset.page === page));
  if (page === "voices") renderVoices();
  if (page === "history") renderHistory();
  if (page === "settings") renderSettings();
  if (page === "studio") requestAnimationFrame(() => { renderVoiceStrip(); if (S.draft) drawWave($("draftCanvas"), S.draft.peaks); if (S.result) drawWave($("resCanvas"), S.result.peaks); });
}

/* ================= EVENTS FROM RUST ================= */
listen("engine", ({ payload: p }) => {
  switch (p.event) {
    case "status": splash(p.stage, p.pct); updatePill("busy", p.stage.replace("…", "")); break;
    case "ready":
      S.ready = true; S.engineDevice = p.device;
      splash("Ready!", 100);
      updatePill("ok", engineLabel());
      updateGen();
      clearInterval(tipTimer);
      setTimeout(() => { showLayer("app"); goto(document.querySelector("nav a.active")?.dataset.nav || "studio"); }, 450);
      break;
    case "notice": toast(p.message, "", 6000); break;
    case "ref":
      $("drop").classList.remove("hover");
      $("drop").querySelector("b").textContent = "Drop a voice clip here";
      S.draft = p;
      if (S.sel !== "new") selectVoice("new");
      showDraft();
      toast(p.source === "mic" ? "Recording ready, now type what you said" : "Clip loaded, now type what is said in it", "ok", 2500);
      break;
    case "rec_started": setRecUI(true); $("recSub").textContent = "Mic: " + p.device; break;
    case "rec_level": $("recMeter").style.width = p.level * 100 + "%"; $("recTime").textContent = p.t.toFixed(1) + "s"; break;
    case "rec_stopped": setRecUI(false); $("recSub").textContent = "Processing…"; break;
    case "progress": S.part = [p.part, p.total]; tickGen(); break;
    case "done": onDone(p); break;
    case "cancelling": $("genTitle").textContent = "Stopping after this part…"; break;
    case "cancelled": finishGen(); $("genTitle").textContent = "Cancelled"; $("genBar").style.width = "0"; $("genTime").textContent = ""; break;
    case "exported": toast("Saved MP3 to " + p.path, "ok"); break;
    case "error":
      if (p.where === "load") { splashError(p.message); updatePill("err", "Failed to load"); }
      else if (p.where === "generate") { finishGen(); $("genTitle").textContent = "Failed"; $("genBar").style.width = "0"; toast(p.message, "err", 7000); }
      else if (p.where === "record") { setRecUI(false); $("recSub").textContent = p.message; toast(p.message, "err"); }
      else { $("drop").classList.remove("hover"); $("drop").querySelector("b").textContent = "Drop a voice clip here"; toast(p.message, "err", 6000); }
      break;
    case "exit":
      S.ready = false;
      if (S.busy) finishGen();
      updatePill("err", "Stopped"); updateGen();
      if (S.layer === "splash") splashError(p.message); else toast(p.message + " Use Settings → Restart engine.", "err", 9000);
      break;
  }
});

listen("setup", ({ payload: p }) => {
  if (p.event === "step") {
    S.setupStep = p.step;
    renderEngineSteps(p.step, false, [, S.gpuPick ? "Installing PyTorch with GPU support (≈ 2.5 GB)" : "Installing PyTorch (≈ 250 MB)"]);
  } else if (p.event === "log") {
    const log = $("engineLog");
    log.textContent = (log.textContent + p.line + "\n").split("\n").slice(-200).join("\n");
    log.scrollTop = log.scrollHeight;
    const b = $("engineBar"), cur = parseFloat(b.style.width) || 0;
    const cap = STEP_WEIGHT.slice(0, (S.setupStep ?? 0) + 1).reduce((a, c) => a + c, 0) - 1;
    b.style.width = Math.min(cap, cur + 0.6) + "%";
  } else if (p.event === "done") {
    S.setupRunning = false;
    renderEngineSteps(ENGINE_STEPS.length);
    $("engineBar").style.width = "100%";
    $("engineInstall").disabled = false; $("engineCancel").disabled = true; $("wizGpu").disabled = false;
    $("engineInstall").textContent = "Reinstall";
    S.st.engine.installed = true; S.st.engine.variant = p.variant;
    toast("Voice engine installed ✓", "ok");
    setTimeout(() => {
      if (S.wizFrom === "settings") { startEngine(); }
      else wizGo(S.st.model.ok ? "finish" : "model");
    }, 700);
  } else if (p.event === "error") {
    S.setupRunning = false;
    renderEngineSteps(S.setupStep ?? 0, true);
    $("engineError").textContent = p.message + ". Check your internet connection and try again.";
    $("engineError").classList.remove("hidden");
    $("engineInstall").disabled = false; $("engineCancel").disabled = true; $("wizGpu").disabled = false;
    $("engineInstall").textContent = "Retry";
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
    toast("Model downloaded ✓", "ok");
  } else if (p.event === "error") {
    $("dlBox").classList.add("hidden");
    toast("Download failed: " + p.message, "err", 8000);
  }
});

// drag & drop anywhere in the window
listen("tauri://drag-enter", () => { if (S.layer === "app") $("dragOverlay").classList.remove("hidden"); });
listen("tauri://drag-leave", () => $("dragOverlay").classList.add("hidden"));
listen("tauri://drag-drop", (e) => {
  $("dragOverlay").classList.add("hidden");
  const paths = e.payload?.paths || [];
  if (S.layer === "app" && paths.length) addClip(paths[0]);
});

/* ================= UI WIRING ================= */
$$("nav a").forEach((a) => (a.onclick = () => goto(a.dataset.nav)));

// splash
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
    S.setupRunning = true;
    $("engineInstall").disabled = true; $("engineCancel").disabled = false; $("wizGpu").disabled = true;
    renderEngineSteps(0);
  } catch (e) { toast(String(e), "err"); }
};
$("engineCancel").onclick = () => invoke("cancel_task");
$("engineSkip").onclick = () => wizGo(S.st.model.ok && S.wizFrom === "first" ? "finish" : "model");
$("modelBrowse").onclick = async () => {
  const dir = await invoke("pick_folder", { title: "Choose the folder that contains model.safetensors" });
  if (dir) useModelFolder(dir);
};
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

// studio: voices
$$(".tab").forEach((t) => (t.onclick = () => setTab(t.dataset.tab)));
async function browseClip() {
  setTab("upload");
  $("drop").classList.add("hover");
  try {
    const p = await invoke("pick_audio");
    if (p) addClip(p); else $("drop").classList.remove("hover");
  } catch (e) {
    $("drop").classList.remove("hover");
    toast("Couldn't open the file picker: " + e, "err", 7000);
  }
}
$("drop").onclick = browseClip;
$("recBtn").onclick = () => send({ cmd: S.recording ? "record_stop" : "record_start" });
$("draftPlay").onclick = (e) => S.draft && play(S.draft.path, e.currentTarget, $("draftCanvas"), S.draft.peaks);
$("draftSave").onclick = async () => {
  if (!S.draft) return;
  const name = $("draftName").value.trim(), text = $("draftText").value.trim();
  if (!text) { toast("Type what is said in the clip before saving.", "err"); $("draftText").focus(); return; }
  if (!name) { toast("Give the voice a name.", "err"); $("draftName").focus(); return; }
  try {
    const v = await invoke("save_voice", { name, refText: text, tempPath: S.draft.path, duration: S.draft.duration, peaks: S.draft.peaks,
                                           color: COLORS[S.voices.length % COLORS.length] });
    S.draft = null; $("draftText").value = ""; $("draftName").value = "";
    showDraft();
    await loadVoices();
    selectVoice(v.id);
    toast(`“${v.name}” saved to your library`, "ok");
  } catch (e) { toast(String(e), "err"); }
};
$("voicePlay").onclick = (e) => { const v = S.voices.find((x) => x.id === S.sel); if (v) play(v.wav, e.currentTarget, $("voiceCanvas"), v.peaks); };
$("voiceEdit").onclick = () => { const v = S.voices.find((x) => x.id === S.sel); if (v) editVoice(v); };

// studio: script
$("script").addEventListener("input", scriptStats);
$$("#chips button").forEach((b) => (b.onclick = () => insertStyle(b.dataset.style)));
$$("#qualitySeg button").forEach((b) => (b.onclick = () => { S.quality = b.dataset.q; setSeg("qualitySeg", "q", S.quality); scriptStats(); }));
$("genBtn").onclick = generate;
$("cancelBtn").onclick = () => send({ cmd: "cancel" });
document.addEventListener("keydown", (e) => {
  if (e.ctrlKey && e.key === "Enter" && S.layer === "app") { e.preventDefault(); generate(); }
  if (e.key === "Escape") $("modal").classList.add("hidden");
});

// result
$("resPlay").onclick = (e) => S.result && play(S.result.path, e.currentTarget, $("resCanvas"), S.result.peaks);
$("resCanvas").onclick = (e) => {
  if (!S.result) return;
  const r = e.currentTarget.getBoundingClientRect();
  const frac = (e.clientX - r.left) / r.width;
  if (playing.path !== S.result.path) play(S.result.path, $("resPlay"), $("resCanvas"), S.result.peaks);
  const seek = () => { audio.currentTime = frac * (audio.duration || S.result.duration); };
  audio.readyState > 0 ? seek() : audio.addEventListener("loadedmetadata", seek, { once: true });
};
$("resWav").onclick = () => S.result && saveAs(S.result.path, "wav");
$("resMp3").onclick = () => S.result && saveAs(S.result.path, "mp3");
$("resShow").onclick = () => S.result && invoke("reveal", { path: S.result.path });
$("resAgain").onclick = generate;

// voices + history pages
$("voicesNew").onclick = $("voicesEmptyNew").onclick = () => { goto("studio"); selectVoice("new"); browseClip(); };

// never fail silently: show unexpected errors as a message
window.addEventListener("error", (e) => toast("Error: " + (e.message || e), "err", 8000));
window.addEventListener("unhandledrejection", (e) => toast("Error: " + (e.reason?.message || e.reason || "unknown"), "err", 8000));
$("histSearch").addEventListener("input", renderHistory);

// settings
$("setModelBtn").onclick = async () => {
  const dir = await invoke("pick_folder", { title: "Choose the folder that contains model.safetensors" });
  if (!dir) return;
  const v = await invoke("validate_model", { dir });
  if (!v.ok) {
    await modal({ title: "That folder isn't complete", body: `<p class="muted">Missing: ${v.files.filter((f) => !f.ok).map((f) => `<code>${f.name}</code>`).join(" ")}</p>` });
    return;
  }
  S.settings.model_dir = dir; S.st.model = v; await saveSettings(); renderSettings();
  toast("Model folder changed, restarting the engine…", "ok");
  startEngine();
};
$("setModelDl").onclick = () => openWizard("model", "settings");
$("setOutBtn").onclick = async () => {
  const dir = await invoke("pick_folder", { title: "Where should generated audio be saved?" });
  if (dir) { S.settings.output_dir = dir; await saveSettings(); renderSettings(); toast("Output folder updated", "ok"); }
};
$("setOutOpen").onclick = () => invoke("open_dir", { path: S.settings.output_dir });
$$("#setQuality button").forEach((b) => (b.onclick = async () => {
  S.settings.quality = S.quality = b.dataset.q; setSeg("setQuality", "q", b.dataset.q); setSeg("qualitySeg", "q", b.dataset.q); await saveSettings();
}));
$("setSim").oninput = () => { $("setSimVal").textContent = (+$("setSim").value).toFixed(1); };
$("setSim").onchange = async () => { S.settings.similarity = +$("setSim").value; await saveSettings(); };
$$("#setDevice button").forEach((b) => (b.onclick = async () => {
  const d = b.dataset.d;
  if (d === S.settings.device) return;
  if (d === "cuda" && S.st.engine.variant !== "cu126") {
    const ok = await modal({ title: "Install GPU support?", body: `<p class="muted">Running on an NVIDIA GPU needs the GPU version of the engine (about 2.5 GB download). Older GPUs (GTX series) may be slower than the CPU.</p>`,
      buttons: [{ label: "Cancel", kind: "ghost", value: false }, { label: "Install GPU engine", kind: "primary", value: true }] });
    if (!ok) return;
    S.settings.device = "cuda"; await saveSettings(); S.gpuPick = true;
    openWizard("engine", "settings");
    return;
  }
  S.settings.device = d; await saveSettings(); setSeg("setDevice", "d", d);
  toast(`Switching to ${d === "cuda" ? "GPU" : "CPU"}…`, "ok"); startEngine();
}));
$("setRestart").onclick = () => startEngine();
$("setReinstall").onclick = () => { S.gpuPick = S.settings.device === "cuda"; openWizard("engine", "settings"); };
$$("#setTheme button").forEach((b) => (b.onclick = async () => { S.settings.theme = b.dataset.t; applyTheme(); await saveSettings(); goto("settings"); }));
$("setDataOpen").onclick = () => invoke("open_dir", { path: S.st.data_dir });
window.addEventListener("resize", () => { if (S.result) drawWave($("resCanvas"), S.result.peaks, audio.duration ? audio.currentTime / audio.duration : 0); });

/* ================= BOOT ================= */
(async function boot() {
  try {
    S.st = await invoke("get_state");
    S.settings = S.st.settings;
    S.quality = S.settings.quality || "balanced";
    applyTheme();
    setSeg("qualitySeg", "q", S.quality);
    $("script").value = localStorage.getItem("vp_script") || "";
    await Promise.all([loadVoices(), loadHistory()]);
    S.sel = S.voices.some((v) => v.id === S.settings.last_voice) ? S.settings.last_voice : S.voices[0]?.id || "new";
    renderVoiceStrip(); renderHistory(); scriptStats(); updateGen();
    if (!S.st.engine.installed) return openWizard("welcome", "first");
    if (!S.st.model.ok) return openWizard("model", "first");
    startEngine();
  } catch (e) {
    splashError("Startup failed: " + e);
  }
})();
