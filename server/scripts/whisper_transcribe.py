#!/usr/bin/env python3
"""Local transcription sidecar using faster-whisper.

Usage:
  python3 whisper_transcribe.py <input_media> <output_json> [--model base] [--fast]
"""

from __future__ import annotations

import argparse
import json
import sys


def main() -> int:
    parser = argparse.ArgumentParser(description="Transcribe media with faster-whisper")
    parser.add_argument("input", help="Path to video/audio file")
    parser.add_argument("output", help="Path to write transcript JSON")
    parser.add_argument("--model", default="base", help="Whisper model size (default: base)")
    parser.add_argument(
        "--device",
        default="auto",
        help="cpu, cuda, or auto (default: auto)",
    )
    parser.add_argument(
        "--compute-type",
        default="auto",
        help="int8, float16, float32, or auto",
    )
    parser.add_argument(
        "--fast",
        action="store_true",
        help="Faster CPU settings (no word timestamps, beam_size=1)",
    )
    parser.add_argument(
        "--no-words",
        action="store_true",
        help="Disable word-level timestamps",
    )
    parser.add_argument(
        "--language",
        default=None,
        help="Force language code (e.g. hi, en). Default: auto-detect",
    )
    args = parser.parse_args()

    try:
        from faster_whisper import WhisperModel
    except ImportError:
        print(
            "Error: faster-whisper is not installed. Run: pip3 install faster-whisper",
            file=sys.stderr,
        )
        return 1

    device = args.device
    compute_type = args.compute_type

    if device == "auto":
        device = "cpu"
    if compute_type == "auto":
        compute_type = "int8" if device == "cpu" else "float16"

    word_timestamps = not (args.fast or args.no_words)
    beam_size = 1 if args.fast else 5

    try:
        print(
            f"Loading model={args.model} device={device} compute={compute_type} "
            f"fast={args.fast} words={word_timestamps}",
            flush=True,
        )
        model = WhisperModel(args.model, device=device, compute_type=compute_type)
        language = (args.language or "").strip() or None
        if language and language.lower() in ("auto", "detect"):
            language = None
        print(
            f"Transcribe language={language or 'auto'} task=transcribe",
            flush=True,
        )
        segments_iter, info = model.transcribe(
            args.input,
            language=language,
            task="transcribe",
            word_timestamps=word_timestamps,
            vad_filter=True,
            beam_size=beam_size,
            best_of=beam_size,
            condition_on_previous_text=False if args.fast else True,
        )

        segments = []
        for i, seg in enumerate(segments_iter):
            item = {
                "start": round(float(seg.start), 3),
                "end": round(float(seg.end), 3),
                "text": (seg.text or "").strip(),
            }
            if word_timestamps and seg.words:
                item["words"] = [
                    {
                        "start": round(float(w.start), 3),
                        "end": round(float(w.end), 3),
                        "word": (w.word or "").strip(),
                    }
                    for w in seg.words
                ]
            segments.append(item)
            if i % 20 == 0:
                print(f"… transcribed through {item['end']:.1f}s ({i + 1} segments)", flush=True)

        payload = {
            "language": getattr(info, "language", None),
            "duration": round(float(getattr(info, "duration", 0) or 0), 3),
            "segments": segments,
        }

        with open(args.output, "w", encoding="utf-8") as f:
            json.dump(payload, f, ensure_ascii=False, indent=2)

        print(f"Wrote {len(segments)} segments to {args.output}", flush=True)
        return 0
    except Exception as exc:  # noqa: BLE001
        print(f"Transcription error: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
