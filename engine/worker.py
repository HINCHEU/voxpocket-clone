"""VoxPocket Clone - voice engine.

Runs hidden behind the Rust app. Reads JSON commands (one per line) on stdin and
writes events on stdout as lines starting with "@@".
"""
import os, sys, json, time, re, threading, subprocess, copy, traceback

PROTO = sys.stdout          # protocol channel to the Rust app
sys.stdout = sys.stderr     # anything libraries print goes to the log instead

import numpy as np
import soundfile as sf

NOWIN = 0x08000000
DATA = os.environ.get("VOXPOCKET_DATA") or os.path.dirname(os.path.abspath(__file__))
TMP = os.path.join(DATA, "temp")
os.makedirs(TMP, exist_ok=True)
_lock = threading.Lock()


def emit(event, **data):
    with _lock:
        PROTO.write("@@" + json.dumps({"event": event, **data}, ensure_ascii=False) + "\n")
        PROTO.flush()


def ffmpeg_exe():
    try:
        import imageio_ffmpeg
        return imageio_ffmpeg.get_ffmpeg_exe()
    except Exception:
        import shutil
        return shutil.which("ffmpeg")


def peaks(wav, n=160):
    a = np.abs(np.asarray(wav, dtype=np.float32).reshape(-1))
    if a.size == 0:
        return [0.0] * n
    p = np.array([c.max() if c.size else 0.0 for c in np.array_split(a, n)])
    m = float(p.max()) or 1.0
    return [round(float(x) / m, 3) for x in p]


STYLE_RE = re.compile(r"^\s*[\(（]([^()（）]{2,120})[\)）]\s*")

# The exact style phrases the model was fine-tuned on (same wording as the official
# VoxPocket demo). Anything else in brackets risks being read aloud as words.
STYLES = {
    "happy": "happy, smiling tone",
    "sad": "sad, low and slow tone",
    "excited": "excited and energetic",
    "calm": "calm, slow and steady",
    "whisper": "whispering quietly",
    "angry": "angry and upset tone",
    "surprised": "surprised and amazed tone",
    "news": "serious and clear news-reader tone",
    "friendly": "warm and friendly tone",
    "soft": "soft and gentle tone",
}
TAG_RE = re.compile(r"[\(（]([^()（）]{2,120})[\)）]")
TRAINED = set(STYLES.values())
KHMER_ONLY_STYLES = {STYLES["excited"], STYLES["angry"], STYLES["surprised"]}
_CANON = {re.sub(r"[^a-z]", "", v): v for v in STYLES.values()}
_KHMER = re.compile(r"[ក-៿]")


def canonical_style(raw):
    """Map '(Happy)', '(happy smiling tone)', '(sad and gentle tone)' ... to a trained phrase.
    Unknown text (e.g. a voice description) is kept as written."""
    key = re.sub(r"[^a-z]", "", raw.lower())
    if key in _CANON:
        return _CANON[key]
    if key in STYLES:
        return STYLES[key]
    for word, phrase in STYLES.items():   # short / older wording that starts with the style word
        if key.startswith(word) and len(key) <= len(word) + 25 and ("tone" in raw.lower() or len(key) <= len(word) + 2):
            return phrase
    if key.startswith("whisper"):
        return STYLES["whisper"]
    return raw.strip()


def tidy_text(s):
    """Remove spaces between Khmer words (the model reads Khmer without word spaces)."""
    s = re.sub(r"\s+", " ", s).strip()
    return re.sub(r"(?<=[ក-៿])\s+(?=[ក-៿])", "", s)


def split_script(text, max_chars=110):
    """Lines -> Khmer sentences -> chunks of at most max_chars.

    A style tag at the start of a line, e.g. "(sad low and slow tone) ...", is applied to
    every chunk of that line, written the way the model was trained: "(style)text" with
    no space between the bracket and the text.
    """
    # a known tone tag mid-line starts a new piece in that tone; other brackets stay as text
    text = TAG_RE.sub(lambda m: "\n" + m.group(0) if canonical_style(m.group(1)) in TRAINED else m.group(0), text)
    parts, pending = [], ""
    for line in text.splitlines():
        line = line.strip()
        if not line:
            continue
        if pending and not STYLE_RE.match(line):
            line = pending + line
        pending = ""
        style = ""
        m = STYLE_RE.match(line)
        if m:
            phrase = canonical_style(m.group(1))
            line = line[m.end():].strip()
            if not line:
                pending = m.group(0).strip()  # a tag alone on its line applies to the next line
                continue
            # like the official demo: these tones are read aloud on English-only text, so skip them there
            if phrase in KHMER_ONLY_STYLES and not _KHMER.search(line):
                emit("notice", message=f"“{phrase}” works only with Khmer text for now, so that line was read in a plain tone.")
            else:
                style = "(" + phrase + ")"
        line = tidy_text(line)
        before = len(parts)
        sents = [s.strip() for s in re.split(r"(?<=[។៕!?])\s*", line) if s.strip()]
        buf = ""
        for s in sents:
            if buf and len(buf) + len(s) + 1 > max_chars:
                parts.append(buf)
                buf = s
            else:
                buf = (buf + " " + s).strip()
        if buf:
            parts.append(buf)
        if style:
            for i in range(before, len(parts)):
                parts[i] = style + parts[i]
    return parts


def safe_name(s):
    s = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "", s).strip() or "voice"
    return s[:40]


CLIP_OPTS = {"normalize": True, "trim": True}


def prepare_ref(src, source="file"):
    """Convert any audio to clean mono 44.1 kHz wav, trim silence, max 10 s, normalise."""
    ff = ffmpeg_exe()
    if not ff:
        raise RuntimeError("Audio converter (ffmpeg) is missing - reinstall the engine in Settings.")
    raw = os.path.join(TMP, f"conv_{int(time.time() * 1000)}.wav")
    filters = []
    if CLIP_OPTS["trim"]:
        filters.append("silenceremove=start_periods=1:start_threshold=-45dB:start_silence=0.15,areverse,"
                       "silenceremove=start_periods=1:start_threshold=-45dB:start_silence=0.15,areverse")
    if CLIP_OPTS["normalize"]:
        filters.append("loudnorm=I=-16:TP=-1.5:LRA=11")
    af = ["-af", ",".join(filters)] if filters else []
    r = subprocess.run([ff, "-y", "-loglevel", "error", "-i", src, "-ac", "1", "-ar", "44100", *af, raw],
                       capture_output=True, text=True, creationflags=NOWIN)
    if r.returncode != 0 or not os.path.exists(raw):
        raise RuntimeError("Couldn't read this audio file. " + (r.stderr or "").strip()[-200:])
    audio, sr = sf.read(raw, dtype="float32")
    os.remove(raw)
    full = len(audio) / sr
    if full < 0.5:
        raise RuntimeError("No speech found in this clip - it looks silent.")
    audio = audio[: int(sr * 9)]  # the model was trained on short prompts (<= 9 s)
    peak = float(np.max(np.abs(audio))) or 1.0
    if peak > 0.89 or CLIP_OPTS["normalize"]:
        audio = audio * (min(1.0, 0.89 / peak) if CLIP_OPTS["normalize"] else 0.89 / peak)  # never clip
    out = os.path.join(TMP, f"ref_{int(time.time() * 1000)}.wav")
    sf.write(out, audio, sr)
    emit("ref", path=out, duration=round(len(audio) / sr, 1), full_duration=round(full, 1),
         peaks=peaks(audio), source=source, name=os.path.basename(src) if source == "file" else "Microphone recording")


class Recorder:
    MAX_SECONDS = 8.0

    def __init__(self):
        self.stream = None
        self.frames = []
        self.level = 0.0

    def start(self):
        import sounddevice as sd
        if self.stream:
            return
        try:
            dev = sd.query_devices(kind="input")
        except Exception:
            raise RuntimeError("No microphone found. Plug one in or check Windows privacy settings.")
        self.sr = int(dev["default_samplerate"]) or 44100
        self.frames, self.level, self.t0 = [], 0.0, time.time()

        def cb(indata, frames, t, status):
            self.frames.append(indata.copy())
            self.level = float(np.sqrt(np.mean(indata ** 2)))

        self.stream = sd.InputStream(samplerate=self.sr, channels=1, dtype="float32", callback=cb)
        self.stream.start()
        emit("rec_started", device=dev.get("name", "Microphone"))
        threading.Thread(target=self._meter, daemon=True).start()

    def _meter(self):
        while self.stream:
            t = time.time() - self.t0
            emit("rec_level", level=round(min(1.0, self.level * 6), 3), t=round(t, 1))
            if t >= self.MAX_SECONDS:
                self.stop()
                break
            time.sleep(0.08)

    def stop(self):
        st, self.stream = self.stream, None
        if not st:
            return
        st.stop()
        st.close()
        emit("rec_stopped")
        if not self.frames:
            return emit("error", where="record", message="Nothing was recorded.")
        audio = np.concatenate(self.frames).reshape(-1)
        raw = os.path.join(TMP, f"rec_{int(time.time() * 1000)}.wav")
        sf.write(raw, audio, self.sr)
        try:
            prepare_ref(raw, source="mic")
        except Exception as e:
            emit("error", where="record", message=str(e))


class Engine:
    def __init__(self):
        self.model = None
        self.device = "cpu"
        self.cache = {}
        self.cancel = False
        self.busy = False

    def load(self, model_dir, device, threads=0):
        t0 = time.time()
        emit("status", stage="Starting PyTorch…", pct=10)
        import torch, torchaudio

        def _sf_load(path, *a, **k):  # avoid torchcodec (needs FFmpeg DLLs on Windows)
            d, sr = sf.read(path, dtype="float32", always_2d=True)
            return torch.from_numpy(d.T.copy()), sr

        torchaudio.load = _sf_load
        import voxcpm.model.voxcpm as vm
        orig_pick = vm.pick_runtime_dtype
        # CPU has no fast bfloat16: run in float32 without touching the user's model folder.
        vm.pick_runtime_dtype = lambda dev, cfg: "float32" if dev == "cpu" else orig_pick(dev, cfg)

        if device == "cuda" and not torch.cuda.is_available():
            emit("notice", message="NVIDIA GPU not available with this engine - using CPU instead.")
            device = "cpu"
        if device == "cpu":
            n = os.cpu_count() or 2
            torch.set_num_threads(int(threads) if threads and int(threads) > 0 else max(1, n // 2 if n > 4 else n))
        self.threads = torch.get_num_threads()
        emit("status", stage="Loading voice model…", pct=35)
        from voxcpm import VoxCPM
        m = VoxCPM(voxcpm_model_path=model_dir, enable_denoiser=False, optimize=False, device=device)
        tm = m.tts_model
        orig_bpc = tm.build_prompt_cache

        def cached_bpc(prompt_text, prompt_wav_path, *a, **k):
            key = (prompt_text, prompt_wav_path, os.path.getmtime(prompt_wav_path))
            if key not in self.cache:
                if len(self.cache) >= 6:
                    self.cache.pop(next(iter(self.cache)))
                self.cache[key] = orig_bpc(prompt_text=prompt_text, prompt_wav_path=prompt_wav_path, *a, **k)
            return copy.deepcopy(self.cache[key])

        tm.build_prompt_cache = cached_bpc
        self.model, self.device = m, device
        emit("status", stage="Warming up…", pct=90)
        emit("ready", device=device, torch=torch.__version__, load_seconds=round(time.time() - t0, 1),
             gpu=(torch.cuda.get_device_name(0) if device == "cuda" else None), threads=self.threads)

    def generate(self, msg):
        if self.busy:
            return emit("error", where="generate", message="Already generating.")
        self.busy, self.cancel = True, False
        try:
            chunks = split_script(msg.get("script", ""))
            if not chunks:
                return emit("error", where="generate", message="The script is empty.")
            ref, ref_text = msg["ref_wav"], msg.get("ref_text", "").strip()
            if not os.path.exists(ref):
                return emit("error", where="generate", message="The voice clip file is missing.")
            cfg = float(msg.get("cfg", 2.0))
            steps = int(msg.get("steps", 10))
            out_dir = msg.get("out_dir") or os.path.join(DATA, "outputs")
            os.makedirs(out_dir, exist_ok=True)
            sr = getattr(self.model.tts_model, "sample_rate", 44100)
            gap = np.zeros(int(sr * 0.3), dtype=np.float32)
            pieces, t0, made = [], time.time(), 0.0
            import torch
            seed = int(msg.get("seed", 0))
            for i, text in enumerate(chunks):
                torch.manual_seed(seed + i)  # same text -> same take (change the seed for a different one)
                if self.cancel:
                    return emit("cancelled")
                emit("progress", part=i + 1, total=len(chunks), audio=round(made, 1), elapsed=round(time.time() - t0, 1))
                wav = self.model.generate(text=text, prompt_wav_path=ref, prompt_text=ref_text or None,
                                          cfg_value=cfg, inference_timesteps=steps)
                wav = np.asarray(wav, dtype=np.float32).reshape(-1)
                pieces += [wav, gap]
                made += len(wav) / sr
            if self.cancel:
                return emit("cancelled")
            audio = np.concatenate(pieces[:-1])
            stamp = time.strftime("%Y%m%d-%H%M%S")
            out = os.path.join(out_dir, f"{safe_name(msg.get('voice_name', 'voice'))}_{stamp}.wav")
            sf.write(out, audio, sr)
            # optional resample / MP3 according to the output settings
            want_sr = int(msg.get("sample_rate") or sr)
            fmt = (msg.get("format") or "wav").lower()
            if want_sr != sr or fmt == "mp3":
                ff = ffmpeg_exe()
                final = out[:-4] + (".mp3" if fmt == "mp3" else "_r.wav")
                args = [ff, "-y", "-loglevel", "error", "-i", out, "-ar", str(want_sr)]
                if fmt == "mp3":
                    args += ["-codec:a", "libmp3lame", "-b:a", "192k"]
                r = subprocess.run(args + [final], capture_output=True, text=True, creationflags=NOWIN)
                if r.returncode == 0:
                    os.remove(out)
                    if fmt != "mp3":
                        os.replace(final, out)
                        final = out
                    out = final
            emit("done", path=out, name=os.path.basename(out), duration=round(len(audio) / sr, 1),
                 took=round(time.time() - t0, 1), parts=len(chunks), peaks=peaks(audio), job=msg.get("job"))
        except Exception as e:
            traceback.print_exc()
            emit("error", where="generate", message=f"Generation failed: {e}")
        finally:
            self.busy = False

    def export(self, src, dest):
        ff = ffmpeg_exe()
        args = [ff, "-y", "-loglevel", "error", "-i", src]
        if dest.lower().endswith(".mp3"):
            args += ["-codec:a", "libmp3lame", "-b:a", "192k"]
        r = subprocess.run(args + [dest], capture_output=True, text=True, creationflags=NOWIN)
        if r.returncode != 0:
            return emit("error", where="export", message="Export failed: " + (r.stderr or "")[-200:])
        emit("exported", path=dest)


def main():
    eng, rec = Engine(), Recorder()

    def run(fn, *a, where="engine"):
        def wrapped():
            try:
                fn(*a)
            except Exception as e:
                traceback.print_exc()
                emit("error", where=where, message=str(e))
        threading.Thread(target=wrapped, daemon=True).start()

    emit("status", stage="Engine started", pct=5)
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            msg = json.loads(line)
        except Exception:
            continue
        cmd = msg.get("cmd")
        if cmd == "load":
            CLIP_OPTS["normalize"] = bool(msg.get("normalize", True))
            CLIP_OPTS["trim"] = bool(msg.get("trim", True))
            run(eng.load, msg["model_dir"], msg.get("device", "cpu"), msg.get("threads", 0), where="load")
        elif cmd == "options":
            CLIP_OPTS["normalize"] = bool(msg.get("normalize", CLIP_OPTS["normalize"]))
            CLIP_OPTS["trim"] = bool(msg.get("trim", CLIP_OPTS["trim"]))
        elif cmd == "set_ref":
            run(prepare_ref, msg["path"], where="ref")
        elif cmd == "record_start":
            run(rec.start, where="record")
        elif cmd == "record_stop":
            run(rec.stop, where="record")
        elif cmd == "generate":
            if eng.model is None:
                emit("error", where="generate", message="The voice model is still loading.")
            else:
                threading.Thread(target=eng.generate, args=(msg,), daemon=True).start()
        elif cmd == "cancel":
            eng.cancel = True
            emit("cancelling")
        elif cmd == "export":
            run(eng.export, msg["src"], msg["dest"], where="export")
        elif cmd == "ping":
            emit("pong", ready=eng.model is not None, busy=eng.busy)


if __name__ == "__main__":
    main()
