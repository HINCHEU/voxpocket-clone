# VoxPocket Clone

A Windows desktop app for **Khmer voice cloning and text-to-speech** that runs fully offline.
It's built with **Rust (Tauri 2)** and runs the open
[VoxPocket-TTS-Khmer](https://huggingface.co/muyleanging/VoxPocket-TTS-Khmer) model (VoxPocket v5, Apache-2.0).

**🌐 Website: [hincheu.github.io/voxpocket-clone](https://hincheu.github.io/voxpocket-clone/) · ⬇️ [Download for Windows](https://github.com/HINCHEU/voxpocket-clone/releases/latest/download/VoxPocket-Clone-x64-setup.exe)**

![VoxPocket Clone Studio](docs/assets/studio.png)

Drop or record a 5–10 second clip of a voice, type what was said, write a Khmer script, and click **Generate**.

## Features

- **First-run setup wizard**: installs Python and PyTorch into the app's own folder using the bundled `uv`, then lets you pick or download the model.
- **Model folder picker**: point the app at a folder that contains `model.safetensors`, or let it download the model from Hugging Face (3.5 GB).
- **Built-in demo voices**: Woman 1, Woman 2 and Man 1 from the official [VoxPocket demo](https://huggingface.co/spaces/muyleanging/VoxPocket-TTS-Demo) (Apache-2.0), ready to use with no clip of your own.
- **Voice library**: a list of saved voices beside an inspector (waveform player, name, language, reference transcript); rename, edit, delete, or use a voice in the Studio.
- **Microphone recording**: built-in recorder with a level meter that stops automatically at 10 s.
- **Clip clean-up**: any audio format is accepted; silence is trimmed and the clip is cut to 10 s and normalised.
- **Emotion styles**: buttons for Happy, Sad, Whisper, Angry, Surprised and News insert a style tag on the current line.
- **Quality presets**: Fast, Balanced and Best, plus a voice-similarity slider.
- **Progress and time estimates**: estimates learn this PC's speed; generation can be cancelled between parts.
- **Result player**: waveform with seeking, **Save WAV / Save MP3**, and Show in folder.
- **History**: a list of everything generated beside a preview panel for the selected clip; search, export, reopen in the Studio, or clear.
- **Settings**: device (CPU or NVIDIA GPU), CPU threads, default quality, output format (WAV or MP3), sample rate (44.1 or 24 kHz), export folder, default voice language, loudness normalisation (−16 LUFS), silence trimming, and clip cache clean-up.
- **Look and feel**: a dark interface (based on a Google Stitch design) with an animated loading screen. Fonts are Space Grotesk, Geist, Space Mono and **Noto Sans Khmer**, with Material Symbols icons, all bundled for offline use.

## How it works

```
┌──────────────────────────┐   JSON lines    ┌───────────────────────────────┐
│ Rust / Tauri app         │ ◄─────────────► │ engine/worker.py (hidden)     │
│ • window + UI (ui/)      │  stdin/stdout   │ • VoxCPM 1.5 (voxcpm package) │
│ • setup / download tasks │                 │ • prompt cache per voice      │
│ • voice library, history │                 │ • ffmpeg (imageio-ffmpeg)     │
└──────────────────────────┘                 └───────────────────────────────┘
```

- The model only runs in Python (PyTorch). On first launch the app creates a private Python 3.12 environment with the bundled `uv`:
  `%LOCALAPPDATA%\com.hincheu.voxpocketclone\engine`.
- On CPU the model runs in float32. The user's model folder is never modified.
- Voices, history and settings are stored in the same app-data folder. Generated audio goes to `Documents\VoxPocket Clone` by default.

## Project layout

| Path | What |
|---|---|
| `src/main.rs` | Rust backend: engine process, setup and download tasks, voices, history, dialogs |
| `ui/` | Front end: `index.html`, `styles.css`, `app.js`, fonts |
| `engine/worker.py` | Python voice engine (bundled with the installer) |
| `engine/uv.exe` | *Not in git.* Run `scripts/fetch-uv.ps1` before building |
| `scripts/make_icon.py` | Regenerates `icons/icon.ico` and `icons/icon.png` |
| `tauri.conf.json` | App and NSIS installer config |

## Build

Requirements: Windows 10/11, [Rust](https://rustup.rs) (MSVC toolchain), Visual Studio Build Tools (C++), Node.js (for the Tauri CLI).

```powershell
# 1. put uv.exe into engine/ (it gets bundled into the installer)
.\scripts\fetch-uv.ps1
# (demo voices are already in engine/demo_voices; to refresh them: python scripts/fetch_demo_voices.py)

# 2. build the app + NSIS installer
npx @tauri-apps/cli@2 build
# -> target\release\bundle\nsis\VoxPocket Clone_<version>_x64-setup.exe
```

For a quick dev build without the installer: `cargo build --release`.

## Speed

On an Intel i7-10750H (CPU only), Balanced quality takes about 10–12 seconds per second of speech. A saved voice is processed once and cached, which makes short follow-up generations much faster.

## Credits and notes

- Demo voices (`engine/demo_voices`): from [muyleanging/VoxPocket-TTS-Demo](https://huggingface.co/spaces/muyleanging/VoxPocket-TTS-Demo), Apache-2.0. Style phrases follow that demo.
- Tone tags work best with short (5–8 s), exactly transcribed reference clips. In testing, a 9.2 s clip made the model read the tag aloud, while the 6.4 s demo clip applied it as a tone.
- Model: [muyleanging/VoxPocket-TTS-Khmer](https://huggingface.co/muyleanging/VoxPocket-TTS-Khmer) by Ing Muyleang, built on [VoxCPM](https://github.com/OpenBMB/VoxCPM).
- Only clone voices you have permission to use. Don't impersonate real people or make deceptive audio.
