"""Download the demo voices from the official VoxPocket demo Space (Apache-2.0)
into engine/demo_voices/<id>/ (ref.wav + voice.json) so the installer bundles them.

Run once before building:  python scripts/fetch_demo_voices.py
"""
import json, os, sys
import numpy as np, soundfile as sf
from huggingface_hub import hf_hub_download

SPACE = "muyleanging/VoxPocket-TTS-Demo"
VOICES = [("woman-1", "Woman 1", "#D9558A"), ("woman-2", "Woman 2", "#9B5DE5"), ("man-1", "Man 1", "#3A8DDE")]
root = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "engine", "demo_voices")

for vid, name, color in VOICES:
    wav = hf_hub_download(SPACE, f"voices/{vid}.wav", repo_type="space")
    txt = open(hf_hub_download(SPACE, f"voices/{vid}.txt", repo_type="space"), encoding="utf-8").read().strip()
    a, sr = sf.read(wav, dtype="float32", always_2d=True)
    a = a.mean(1)[: int(sr * 9)]
    d = os.path.join(root, "demo-" + vid)
    os.makedirs(d, exist_ok=True)
    sf.write(os.path.join(d, "ref.wav"), a, sr)
    p = np.array([c.max() if c.size else 0 for c in np.array_split(np.abs(a), 160)])
    p = (p / (p.max() or 1)).round(3).tolist()
    json.dump({"id": "demo-" + vid, "name": name, "ref_text": txt, "duration": round(len(a) / sr, 1), "peaks": p,
               "color": color, "language": "km", "builtin": True, "created": 0,
               "source": f"https://huggingface.co/spaces/{SPACE} (Apache-2.0)"},
              open(os.path.join(d, "voice.json"), "w", encoding="utf-8"), ensure_ascii=False)
    print(name, round(len(a) / sr, 1), "s:", txt[:60])
