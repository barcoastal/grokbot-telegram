#!/usr/bin/env bash
# Transcribe a voice note / audio / video_note file on the box with local faster-whisper (no upload, no cost).
# Usage: scripts/transcribe-audio.sh <audio_file> [language|auto] [model]
#   language defaults to auto-detect (use "he" for Hebrew, "en" for English).
#   model defaults to "small" (multilingual; ~1-3x real time on the box CPU). Use "medium" or
#   "large-v3-turbo" for harder Hebrew audio; slower.
# Prints the transcript text on stdout and writes <audio_file>.txt next to it.
# One-time setup (rebuildable): python3 -m venv /workspace/telegram-tools/venv &&
#   /workspace/telegram-tools/venv/bin/pip install faster-whisper
set -euo pipefail
in="${1:?usage: transcribe-audio.sh <audio_file> [language|auto] [model]}"
lang="${2:-auto}"
model="${3:-small}"
py=/workspace/telegram-tools/venv/bin/python
if [ ! -x "$py" ]; then
  echo "transcribe-audio: faster-whisper venv missing; run the one-time setup in this script's header" >&2
  exit 2
fi
exec "$py" - "$in" "$lang" "$model" <<'PY'
import subprocess, sys
import numpy as np
from faster_whisper import WhisperModel
path, lang, model = sys.argv[1], sys.argv[2], sys.argv[3]
# Decode with the system ffmpeg (handles Telegram OGG/Opus, MP3, M4A, MP4 video notes) to 16 kHz mono float.
raw = subprocess.run(["ffmpeg", "-nostdin", "-loglevel", "error", "-i", path, "-f", "f32le", "-ac", "1", "-ar", "16000", "-"],
                     check=True, capture_output=True).stdout
audio = np.frombuffer(raw, dtype=np.float32)
m = WhisperModel(model, device="cpu", compute_type="int8")
segments, info = m.transcribe(audio, language=None if lang == "auto" else lang, vad_filter=True)
text = " ".join(s.text.strip() for s in segments).strip()
with open(path + ".txt", "w", encoding="utf-8") as fh:
    fh.write(text + "\n")
sys.stderr.write(f"language={info.language} p={info.language_probability:.2f} duration={info.duration:.1f}s\n")
print(text)
PY
