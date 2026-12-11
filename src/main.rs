// VoxPocket Clone — Rust (Tauri) app.
// The Khmer voice model runs in a hidden Python process (engine/worker.py) that this app
// installs on first run (with the bundled `uv`) and talks to over JSON lines.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::fs::{self, File};
use std::io::{BufRead, BufReader, Write};
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, RunEvent, State};

const NOWIN: u32 = 0x0800_0000;
const MODEL_REPO: &str = "muyleanging/VoxPocket-TTS-Khmer";
const MODEL_FILES: [&str; 4] = ["model.safetensors", "config.json", "audiovae.pth", "tokenizer.json"];
const MODEL_TOTAL_BYTES: u64 = 3_557_000_000;

#[derive(Serialize, Deserialize, Clone)]
#[serde(default)]
struct Settings {
    model_dir: String,
    output_dir: String,
    device: String,
    quality: String,
    similarity: f64,
    theme: String,
    last_voice: String,
    speed_factor: f64,
    python_override: String,
    threads: u32,
    format: String,
    sample_rate: u32,
    normalize: bool,
    trim: bool,
    default_lang: String,
}

impl Default for Settings {
    fn default() -> Self {
        Settings {
            model_dir: String::new(),
            output_dir: String::new(),
            device: "cpu".into(),
            quality: "balanced".into(),
            similarity: 2.0,
            theme: "auto".into(),
            last_voice: String::new(),
            speed_factor: 12.0,
            python_override: String::new(),
            threads: 0,
            format: "wav".into(),
            sample_rate: 44100,
            normalize: true,
            trim: true,
            default_lang: "km".into(),
        }
    }
}

struct AppState {
    data: PathBuf,
    resources: PathBuf,
    settings: Mutex<Settings>,
    worker_in: Mutex<Option<ChildStdin>>,
    worker: Mutex<Option<Child>>,
    worker_gen: Arc<AtomicU64>,
    ready: Arc<AtomicBool>,
    task: Mutex<Option<Child>>,
    task_running: AtomicBool,
}

impl AppState {
    fn engine_dir(&self) -> PathBuf {
        self.data.join("engine")
    }
    fn venv_python(&self) -> PathBuf {
        self.engine_dir().join("venv").join("Scripts").join("python.exe")
    }
    fn python(&self) -> PathBuf {
        let o = self.settings.lock().unwrap().python_override.clone();
        if !o.is_empty() && Path::new(&o).exists() {
            return PathBuf::from(o);
        }
        self.venv_python()
    }
    fn engine_info(&self) -> Value {
        let marker = read_json(&self.engine_dir().join("ready.json"));
        let override_on = !self.settings.lock().unwrap().python_override.is_empty();
        let installed = self.python().exists() && (marker.is_some() || override_on);
        json!({
            "installed": installed,
            "variant": marker.as_ref().and_then(|m| m.get("variant").cloned()).unwrap_or(json!("cpu")),
            "torch": marker.as_ref().and_then(|m| m.get("torch").cloned()).unwrap_or(Value::Null),
            "python": self.python(),
        })
    }
    fn save_settings_file(&self) {
        let s = self.settings.lock().unwrap().clone();
        let _ = write_json(&self.data.join("settings.json"), &json!(s));
    }
    fn uv(&self) -> PathBuf {
        self.resources.join("engine").join("uv.exe")
    }
    fn worker_script(&self) -> PathBuf {
        self.resources.join("engine").join("worker.py")
    }
}

// ---------- helpers ----------
fn now_ms() -> u128 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0)
}
fn read_json(p: &Path) -> Option<Value> {
    serde_json::from_str(&fs::read_to_string(p).ok()?).ok()
}
fn write_json(p: &Path, v: &Value) -> Result<(), String> {
    if let Some(d) = p.parent() {
        fs::create_dir_all(d).map_err(|e| e.to_string())?;
    }
    fs::write(p, serde_json::to_string_pretty(v).unwrap()).map_err(|e| e.to_string())
}
fn dir_size(p: &Path) -> u64 {
    let Ok(rd) = fs::read_dir(p) else { return 0 };
    rd.flatten()
        .map(|e| match e.metadata() {
            Ok(m) if m.is_dir() => dir_size(&e.path()),
            Ok(m) => m.len(),
            _ => 0,
        })
        .sum()
}
fn validate(dir: &str) -> Value {
    let p = Path::new(dir);
    let files: Vec<Value> = MODEL_FILES
        .iter()
        .map(|f| {
            let m = fs::metadata(p.join(f)).ok();
            json!({ "name": f, "ok": m.as_ref().map(|m| m.len() > 0).unwrap_or(false), "size": m.map(|m| m.len()).unwrap_or(0) })
        })
        .collect();
    let ok = !dir.is_empty() && files.iter().all(|f| f["ok"] == true);
    json!({ "ok": ok, "dir": dir, "files": files })
}

// ---------- state & settings ----------
#[tauri::command]
fn get_state(s: State<'_, AppState>) -> Value {
    let set = s.settings.lock().unwrap().clone();
    json!({
        "settings": set,
        "data_dir": s.data,
        "engine": s.engine_info(),
        "engine_ready": s.ready.load(Ordering::SeqCst),
        "model": validate(&set.model_dir),
        "version": env!("CARGO_PKG_VERSION"),
        "repo": MODEL_REPO,
        "cpu_count": thread::available_parallelism().map(|n| n.get()).unwrap_or(4),
    })
}

#[tauri::command]
fn save_settings(settings: Settings, s: State<'_, AppState>) {
    *s.settings.lock().unwrap() = settings;
    s.save_settings_file();
}

#[tauri::command]
fn validate_model(dir: String) -> Value {
    validate(&dir)
}

// ---------- dialogs & shell ----------
#[tauri::command]
async fn pick_folder(window: tauri::WebviewWindow, title: String) -> Option<String> {
    rfd::AsyncFileDialog::new().set_parent(&window).set_title(&title).pick_folder().await.map(|f| f.path().to_string_lossy().into_owned())
}

#[tauri::command]
async fn pick_audio(window: tauri::WebviewWindow) -> Option<String> {
    rfd::AsyncFileDialog::new()
        .set_parent(&window)
        .set_title("Choose a voice clip")
        .add_filter("Audio", &["wav", "mp3", "m4a", "ogg", "opus", "flac", "aac", "webm", "wma", "mp4"])
        .pick_file()
        .await
        .map(|f| f.path().to_string_lossy().into_owned())
}

#[tauri::command]
async fn pick_save(window: tauri::WebviewWindow, name: String, ext: String) -> Option<String> {
    let label = if ext == "mp3" { "MP3 audio" } else { "WAV audio" };
    rfd::AsyncFileDialog::new()
        .set_parent(&window)
        .set_title("Save audio")
        .set_file_name(&name)
        .add_filter(label, &[ext.as_str()])
        .save_file()
        .await
        .map(|f| f.path().to_string_lossy().into_owned())
}

#[tauri::command]
fn copy_file(src: String, dest: String) -> Result<(), String> {
    fs::copy(src, dest).map(|_| ()).map_err(|e| e.to_string())
}

#[tauri::command]
fn reveal(path: String) {
    let _ = Command::new("explorer").arg(format!("/select,{}", path)).spawn();
}

#[tauri::command]
fn open_dir(path: String) {
    let _ = fs::create_dir_all(&path);
    let _ = Command::new("explorer").arg(path).spawn();
}

#[tauri::command]
fn open_url(url: String) {
    if url.starts_with("https://") {
        let _ = Command::new("rundll32").args(["url.dll,FileProtocolHandler", &url]).spawn();
    }
}

// ---------- long tasks (engine install / model download) ----------
fn emit_setup(app: &AppHandle, v: Value) {
    let _ = app.emit("setup", v);
}

/// Run a process, stream its output as "setup" log lines, allow cancel via cancel_task.
fn run_logged(app: &AppHandle, mut cmd: Command, step: usize) -> Result<(), String> {
    let s = app.state::<AppState>();
    cmd.stdout(Stdio::piped()).stderr(Stdio::piped()).creation_flags(NOWIN);
    let mut child = cmd.spawn().map_err(|e| format!("Could not start: {e}"))?;
    let mut readers = vec![];
    for stream in [child.stdout.take().map(|o| Box::new(o) as Box<dyn std::io::Read + Send>),
                   child.stderr.take().map(|e| Box::new(e) as Box<dyn std::io::Read + Send>)].into_iter().flatten() {
        let a = app.clone();
        readers.push(thread::spawn(move || {
            for line in BufReader::new(stream).lines().map_while(Result::ok) {
                let line = line.trim().to_string();
                if !line.is_empty() {
                    emit_setup(&a, json!({ "event": "log", "step": step, "line": line }));
                }
            }
        }));
    }
    *s.task.lock().unwrap() = Some(child);
    let result = loop {
        thread::sleep(Duration::from_millis(250));
        let mut g = s.task.lock().unwrap();
        match g.as_mut() {
            None => break Err("Cancelled".to_string()),
            Some(c) => match c.try_wait() {
                Ok(Some(st)) => {
                    g.take();
                    break if st.success() { Ok(()) } else { Err(format!("step failed (exit code {:?})", st.code())) };
                }
                Ok(None) => {}
                Err(e) => {
                    g.take();
                    break Err(e.to_string());
                }
            },
        }
    };
    for r in readers {
        let _ = r.join();
    }
    result
}

#[tauri::command]
fn cancel_task(s: State<'_, AppState>) {
    if let Some(mut c) = s.task.lock().unwrap().take() {
        let _ = c.kill();
    }
}

#[tauri::command]
fn install_engine(app: AppHandle, gpu: bool, s: State<'_, AppState>) -> Result<(), String> {
    if s.task_running.swap(true, Ordering::SeqCst) {
        return Err("Another task is already running".into());
    }
    stop_worker(&s);
    let app2 = app.clone();
    thread::spawn(move || {
        let s = app2.state::<AppState>();
        let eng = s.engine_dir();
        let _ = fs::create_dir_all(&eng);
        let uv = s.uv();
        let venv = eng.join("venv");
        let py = s.venv_python();
        let variant = if gpu { "cu126" } else { "cpu" };
        let env = |c: &mut Command| {
            c.env("UV_PYTHON_INSTALL_DIR", eng.join("python")).env("UV_NO_PROGRESS", "1").current_dir(&eng);
        };
        let steps: Vec<(&str, Command)> = {
            let mut v = vec![];
            let mut c = Command::new(&uv);
            c.args(["venv", "--allow-existing", "--python", "3.12", "--python-preference", "only-managed"]).arg(&venv);
            env(&mut c);
            v.push(("Downloading Python", c));
            let mut c = Command::new(&uv);
            c.args(["pip", "install", "--python"]).arg(&py)
                .args(["torch", "torchaudio", "--reinstall-package", "torch", "--reinstall-package", "torchaudio", "--index-url"])
                .arg(format!("https://download.pytorch.org/whl/{variant}"));
            env(&mut c);
            v.push((if gpu { "Installing PyTorch with GPU support (≈ 2.5 GB)" } else { "Installing PyTorch (≈ 250 MB)" }, c));
            let mut c = Command::new(&uv);
            c.args(["pip", "install", "--python"]).arg(&py)
                .args(["voxcpm", "soundfile", "imageio-ffmpeg", "sounddevice", "huggingface_hub"]);
            env(&mut c);
            v.push(("Installing the voice engine", c));
            let mut c = Command::new(&py);
            c.args(["-c", "import torch, voxcpm, imageio_ffmpeg, sounddevice, soundfile; print('torch', torch.__version__, 'cuda', torch.cuda.is_available())"]);
            env(&mut c);
            v.push(("Checking the installation", c));
            v
        };
        let total = steps.len();
        let mut failed = None;
        for (i, (label, cmd)) in steps.into_iter().enumerate() {
            emit_setup(&app2, json!({ "event": "step", "step": i, "total": total, "label": label }));
            if let Err(e) = run_logged(&app2, cmd, i) {
                failed = Some(format!("{label}: {e}"));
                break;
            }
        }
        match failed {
            None => {
                let torch = Command::new(&py)
                    .args(["-c", "import torch; print(torch.__version__)"])
                    .creation_flags(NOWIN)
                    .output()
                    .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
                    .unwrap_or_default();
                let _ = write_json(&eng.join("ready.json"), &json!({ "variant": variant, "torch": torch, "installed": now_ms() as u64 }));
                emit_setup(&app2, json!({ "event": "done", "variant": variant, "torch": torch }));
            }
            Some(e) => emit_setup(&app2, json!({ "event": "error", "message": e })),
        }
        s.task_running.store(false, Ordering::SeqCst);
    });
    Ok(())
}

#[tauri::command]
fn download_model(app: AppHandle, dest: String, s: State<'_, AppState>) -> Result<(), String> {
    if !s.engine_info()["installed"].as_bool().unwrap_or(false) {
        return Err("Install the voice engine first".into());
    }
    if s.task_running.swap(true, Ordering::SeqCst) {
        return Err("Another task is already running".into());
    }
    let app2 = app.clone();
    thread::spawn(move || {
        let s = app2.state::<AppState>();
        let _ = fs::create_dir_all(&dest);
        let script = format!(
            "import sys\nfrom huggingface_hub import snapshot_download\nsnapshot_download(repo_id='{MODEL_REPO}', local_dir=sys.argv[1], allow_patterns=['config.json','model.safetensors','audiovae.pth','tokenizer.json','tokenizer_config.json','special_tokens_map.json'])\nprint('download complete')"
        );
        let mut cmd = Command::new(s.python());
        cmd.args(["-c", &script]).arg(&dest).env("HF_HUB_DISABLE_XET", "1").env("PYTHONIOENCODING", "utf-8");
        let done = Arc::new(AtomicBool::new(false));
        let (d2, a2, dest2) = (done.clone(), app2.clone(), dest.clone());
        let started = now_ms();
        thread::spawn(move || {
            while !d2.load(Ordering::SeqCst) {
                let bytes = dir_size(Path::new(&dest2));
                let secs = ((now_ms() - started) as f64 / 1000.0).max(1.0);
                let _ = a2.emit("download", json!({
                    "event": "progress",
                    "pct": (bytes as f64 / MODEL_TOTAL_BYTES as f64 * 100.0).min(99.5),
                    "mb": bytes / 1_000_000, "total_mb": MODEL_TOTAL_BYTES / 1_000_000,
                    "speed": (bytes as f64 / secs / 1_000_000.0),
                }));
                thread::sleep(Duration::from_millis(1000));
            }
        });
        let r = run_logged(&app2, cmd, 0);
        done.store(true, Ordering::SeqCst);
        let v = validate(&dest);
        match r {
            Ok(()) if v["ok"] == true => {
                s.settings.lock().unwrap().model_dir = dest.clone();
                s.save_settings_file();
                let _ = app2.emit("download", json!({ "event": "done", "model": v }));
            }
            Ok(()) => { let _ = app2.emit("download", json!({ "event": "error", "message": "Download finished but some model files are missing." })); }
            Err(e) => { let _ = app2.emit("download", json!({ "event": "error", "message": e })); }
        }
        s.task_running.store(false, Ordering::SeqCst);
    });
    Ok(())
}

// ---------- voice engine process ----------
fn stop_worker(s: &AppState) {
    s.worker_gen.fetch_add(1, Ordering::SeqCst);
    s.ready.store(false, Ordering::SeqCst);
    *s.worker_in.lock().unwrap() = None;
    if let Some(mut c) = s.worker.lock().unwrap().take() {
        let _ = c.kill();
        let _ = c.wait();
    }
}

#[tauri::command]
fn start_engine(app: AppHandle, s: State<'_, AppState>) -> Result<(), String> {
    stop_worker(&s);
    let set = s.settings.lock().unwrap().clone();
    if !validate(&set.model_dir)["ok"].as_bool().unwrap_or(false) {
        return Err("The model folder is not set or incomplete.".into());
    }
    let py = s.python();
    let script = s.worker_script();
    if !py.exists() {
        return Err("The voice engine is not installed.".into());
    }
    if !script.exists() {
        return Err(format!("Engine script missing: {}", script.display()));
    }
    let log = File::create(s.data.join("engine.log")).map_err(|e| e.to_string())?;
    let mut child = Command::new(&py)
        .arg("-u")
        .arg(&script)
        .current_dir(&s.data)
        .env("VOXPOCKET_DATA", &s.data)
        .env("PYTHONIOENCODING", "utf-8")
        .env("HF_HUB_OFFLINE", "1")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::from(log))
        .creation_flags(NOWIN)
        .spawn()
        .map_err(|e| format!("Could not start the voice engine: {e}"))?;

    let my_gen = s.worker_gen.load(Ordering::SeqCst);
    let stdout = child.stdout.take().ok_or("no stdout")?;
    let (handle, ready, gen_now) = (app.clone(), s.ready.clone(), s.worker_gen.clone());
    thread::spawn(move || {
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            let Some(payload) = line.strip_prefix("@@") else { continue };
            let Ok(v) = serde_json::from_str::<Value>(payload) else { continue };
            if gen_now.load(Ordering::SeqCst) != my_gen {
                return;
            }
            if v["event"] == "ready" {
                ready.store(true, Ordering::SeqCst);
            }
            let _ = handle.emit("engine", v);
        }
        if gen_now.load(Ordering::SeqCst) == my_gen {
            ready.store(false, Ordering::SeqCst);
            let _ = handle.emit("engine", json!({ "event": "exit", "message": "The voice engine stopped unexpectedly. See engine.log." }));
        }
    });

    let mut stdin = child.stdin.take().ok_or("no stdin")?;
    writeln!(stdin, "{}", json!({ "cmd": "load", "model_dir": set.model_dir, "device": set.device, "threads": set.threads, "normalize": set.normalize, "trim": set.trim })).map_err(|e| e.to_string())?;
    stdin.flush().map_err(|e| e.to_string())?;
    *s.worker_in.lock().unwrap() = Some(stdin);
    *s.worker.lock().unwrap() = Some(child);
    Ok(())
}

#[tauri::command]
fn send(msg: Value, s: State<'_, AppState>) -> Result<(), String> {
    let mut g = s.worker_in.lock().unwrap();
    let stdin = g.as_mut().ok_or("The voice engine is not running")?;
    writeln!(stdin, "{msg}").map_err(|e| e.to_string())?;
    stdin.flush().map_err(|e| e.to_string())
}

// ---------- voice library ----------
fn voices_dir(s: &AppState) -> PathBuf {
    s.data.join("voices")
}

#[tauri::command]
fn list_voices(s: State<'_, AppState>) -> Vec<Value> {
    let mut out = vec![];
    if let Ok(rd) = fs::read_dir(voices_dir(&s)) {
        for e in rd.flatten() {
            if let Some(mut v) = read_json(&e.path().join("voice.json")) {
                v["wav"] = json!(e.path().join("ref.wav"));
                out.push(v);
            }
        }
    }
    out.sort_by(|a, b| b["created"].as_u64().cmp(&a["created"].as_u64()));
    // built-in demo voices (from the official VoxPocket demo, Apache-2.0), listed after the user's own
    if let Ok(rd) = fs::read_dir(s.resources.join("engine").join("demo_voices")) {
        let mut demos: Vec<Value> = rd.flatten().filter_map(|e| {
            let mut v = read_json(&e.path().join("voice.json"))?;
            v["wav"] = json!(e.path().join("ref.wav"));
            v["builtin"] = json!(true);
            Some(v)
        }).collect();
        demos.sort_by(|a, b| a["name"].as_str().cmp(&b["name"].as_str()));
        out.extend(demos);
    }
    out
}

#[tauri::command]
fn save_voice(name: String, ref_text: String, language: String, temp_path: String, duration: f64, peaks: Value, color: String, s: State<'_, AppState>) -> Result<Value, String> {
    let id = format!("v{}", now_ms());
    let dir = voices_dir(&s).join(&id);
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    fs::copy(&temp_path, dir.join("ref.wav")).map_err(|e| format!("Could not save the clip: {e}"))?;
    let mut v = json!({ "id": id, "name": name, "ref_text": ref_text, "duration": duration, "peaks": peaks, "color": color, "language": language, "created": now_ms() as u64 });
    write_json(&dir.join("voice.json"), &v)?;
    v["wav"] = json!(dir.join("ref.wav"));
    Ok(v)
}

#[tauri::command]
fn update_voice(id: String, name: String, ref_text: String, language: String, s: State<'_, AppState>) -> Result<(), String> {
    if id.starts_with("demo-") {
        return Err("Demo voices can't be edited".into());
    }
    let p = voices_dir(&s).join(&id).join("voice.json");
    let mut v = read_json(&p).ok_or("Voice not found")?;
    v["name"] = json!(name);
    v["ref_text"] = json!(ref_text);
    v["language"] = json!(language);
    write_json(&p, &v)
}

#[tauri::command]
fn delete_voice(id: String, s: State<'_, AppState>) -> Result<(), String> {
    if id.is_empty() || id.starts_with("demo-") || id.contains(['/', '\\', '.']) {
        return Err("bad id".into());
    }
    fs::remove_dir_all(voices_dir(&s).join(id)).map_err(|e| e.to_string())
}

// ---------- history ----------
fn history_path(s: &AppState) -> PathBuf {
    s.data.join("history.json")
}

#[tauri::command]
fn list_history(s: State<'_, AppState>) -> Value {
    let v = read_json(&history_path(&s)).unwrap_or(json!([]));
    let items: Vec<Value> = v.as_array().cloned().unwrap_or_default().into_iter()
        .map(|mut e| { let exists = Path::new(e["path"].as_str().unwrap_or("")).exists(); e["exists"] = json!(exists); e })
        .collect();
    json!(items)
}

#[tauri::command]
fn add_history(entry: Value, s: State<'_, AppState>) -> Result<(), String> {
    let p = history_path(&s);
    let mut list = read_json(&p).and_then(|v| v.as_array().cloned()).unwrap_or_default();
    list.insert(0, entry);
    list.truncate(500);
    write_json(&p, &json!(list))
}

#[tauri::command]
fn delete_history(id: String, delete_file: bool, s: State<'_, AppState>) -> Result<(), String> {
    let p = history_path(&s);
    let mut list = read_json(&p).and_then(|v| v.as_array().cloned()).unwrap_or_default();
    if delete_file {
        if let Some(e) = list.iter().find(|e| e["id"] == json!(id)) {
            let _ = fs::remove_file(e["path"].as_str().unwrap_or(""));
        }
    }
    list.retain(|e| e["id"] != json!(id));
    write_json(&p, &json!(list))
}

#[tauri::command]
fn clear_history(delete_files: bool, s: State<'_, AppState>) -> Result<(), String> {
    let p = history_path(&s);
    if delete_files {
        for e in read_json(&p).and_then(|v| v.as_array().cloned()).unwrap_or_default() {
            let _ = fs::remove_file(e["path"].as_str().unwrap_or(""));
        }
    }
    write_json(&p, &json!([]))
}

#[tauri::command]
fn cache_info(s: State<'_, AppState>) -> Value {
    json!({ "temp_bytes": dir_size(&s.data.join("temp")), "engine_bytes": dir_size(&s.engine_dir()) })
}

#[tauri::command]
fn clear_cache(s: State<'_, AppState>) -> Result<u64, String> {
    let dir = s.data.join("temp");
    let before = dir_size(&dir);
    if let Ok(rd) = fs::read_dir(&dir) {
        for e in rd.flatten() {
            let _ = fs::remove_file(e.path());
        }
    }
    Ok(before.saturating_sub(dir_size(&dir)))
}

fn resolve_resources(app: &AppHandle) -> PathBuf {
    let candidates = [
        app.path().resource_dir().ok(),
        std::env::current_exe().ok().and_then(|e| e.parent().map(Path::to_path_buf)),
        Some(PathBuf::from(env!("CARGO_MANIFEST_DIR"))),
    ];
    for c in candidates.into_iter().flatten() {
        if c.join("engine").join("worker.py").exists() {
            return c;
        }
    }
    app.path().resource_dir().unwrap_or_default()
}

fn main() {
    tauri::Builder::default()
        .setup(|app| {
            let h = app.handle();
            let data = h.path().app_local_data_dir()?;
            fs::create_dir_all(&data)?;
            let mut settings: Settings = read_json(&data.join("settings.json"))
                .and_then(|v| serde_json::from_value(v).ok())
                .unwrap_or_default();
            if settings.output_dir.is_empty() {
                let docs = h.path().document_dir().unwrap_or_else(|_| data.clone());
                settings.output_dir = docs.join("VoxPocket Clone").to_string_lossy().into_owned();
            }
            let state = AppState {
                data: data.clone(),
                resources: resolve_resources(h),
                settings: Mutex::new(settings),
                worker_in: Mutex::new(None),
                worker: Mutex::new(None),
                worker_gen: Arc::new(AtomicU64::new(0)),
                ready: Arc::new(AtomicBool::new(false)),
                task: Mutex::new(None),
                task_running: AtomicBool::new(false),
            };
            state.save_settings_file();
            app.manage(state);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_state, save_settings, validate_model, pick_folder, pick_audio, pick_save, copy_file, reveal,
            open_dir, open_url, cancel_task, install_engine, download_model, start_engine, send, list_voices,
            save_voice, update_voice, delete_voice, list_history, add_history, delete_history, clear_history, cache_info, clear_cache
        ])
        .build(tauri::generate_context!())
        .expect("error while building app")
        .run(|app, event| {
            if let RunEvent::Exit = event {
                let s = app.state::<AppState>();
                stop_worker(&s);
                if let Some(mut c) = s.task.lock().unwrap().take() {
                    let _ = c.kill();
                }
            }
        });
}
