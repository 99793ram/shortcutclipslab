#!/usr/bin/env python3
"""Detect facecam region for OpusClip-style Shorts (face on top, gameplay bottom).

Uses FFmpeg frame grabs + OpenCV Haar. Returns both a face crop (top panel)
and a gameplay crop that avoids the face (bottom panel) so the face is not
duplicated.

Usage:
  python detect_face.py <video> --start 12.5 --end 40 --json
"""

from __future__ import annotations

import argparse
import json
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path


# Output panel aspect used by renderer (1080x720 top)
TOP_ASPECT = 1080 / 720
BOT_ASPECT = 1080 / 1200
# Vertical Short crop in source pixels (width/height)
FILL_ASPECT = 9 / 16


def main() -> int:
    parser = argparse.ArgumentParser(description="Detect face region for Shorts layouts")
    parser.add_argument("video", help="Path to video file")
    parser.add_argument("--start", type=float, default=0.0)
    parser.add_argument("--end", type=float, default=None)
    parser.add_argument("--samples", type=int, default=12)
    parser.add_argument(
        "--mode",
        choices=("split", "fill"),
        default="split",
        help="split=facecam+game; fill=smart 9:16 reframe (multi-speaker aware)",
    )
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args()

    try:
        import cv2
    except ImportError:
        print("Error: opencv-python-headless is not installed", file=sys.stderr)
        return 1

    video = Path(args.video)
    if not video.exists():
        print(f"Error: video not found: {video}", file=sys.stderr)
        return 1

    width, height, duration = probe_media(video)
    start = max(0.0, float(args.start or 0.0))
    end = float(args.end) if args.end is not None else min(duration or start + 20.0, start + 20.0)
    if end <= start:
        end = start + 1.0

    cascades = load_cascades(cv2)
    if not cascades:
        print("Error: failed to load Haar cascades", file=sys.stderr)
        return 1

    samples = max(6, int(args.samples))
    times = [start + (end - start) * (i + 0.5) / samples for i in range(samples)]
    detections = []

    with tempfile.TemporaryDirectory(prefix="localclip_face_") as tmp:
        tmp_path = Path(tmp)
        for i, t in enumerate(times):
            frame_path = tmp_path / f"frame_{i:02d}.jpg"
            if not extract_frame(video, t, frame_path):
                continue
            img = cv2.imread(str(frame_path))
            if img is None:
                continue
            if width <= 0 or height <= 0:
                height, width = img.shape[:2]
            gray = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)
            gray = cv2.equalizeHist(gray)
            min_side = max(28, min(width, height) // 50)
            for cascade in cascades:
                faces = cascade.detectMultiScale(
                    gray,
                    scaleFactor=1.08,
                    minNeighbors=4,
                    minSize=(min_side, min_side),
                    flags=cv2.CASCADE_SCALE_IMAGE,
                )
                for (x, y, w, h) in faces:
                    cy = y + h / 2
                    cx = x + w / 2
                    area_ratio = (w * h) / max(1, width * height)
                    score = float(w * h)
                    if args.mode == "split":
                        # Prefer OBS webcam bubbles — bottom corners first (Carry/Twitch style)
                        in_left = cx < width * 0.42
                        in_right = cx > width * 0.58
                        in_top = cy < height * 0.38
                        in_bot = cy > height * 0.58
                        in_corner = (in_left or in_right) and (in_top or in_bot)
                        if in_bot and (in_left or in_right) and 0.004 <= area_ratio <= 0.08:
                            score *= 6.0  # classic bottom webcam
                        elif in_bot and (in_left or in_right):
                            score *= 4.0
                        elif in_corner and 0.004 <= area_ratio <= 0.08:
                            score *= 2.2  # top-corner cam (less common)
                        elif in_corner:
                            score *= 1.5
                        elif in_left or in_right:
                            score *= 1.2
                        # Center / mid-frame faces are usually game characters — downrank hard
                        if width * 0.3 < cx < width * 0.7 and height * 0.25 < cy < height * 0.7:
                            score *= 0.2
                        if area_ratio > 0.12:
                            score *= 0.3
                        elif 0.008 <= area_ratio <= 0.06:
                            score *= 1.25
                    else:
                        # Fill / talk: prefer real talking-head faces, not tiny noise
                        if area_ratio < 0.004:
                            score *= 0.15
                        elif area_ratio >= 0.02:
                            score *= 1.8  # clear talking-head size
                        elif area_ratio >= 0.01:
                            score *= 1.35
                        # Prefer mid-frame desk / podcast speakers
                        if 0.18 * height < cy < 0.72 * height and 0.18 * width < cx < 0.82 * width:
                            score *= 1.45
                        # Downrank tiny corner faces (often game/webcam PIP)
                        if (cx < width * 0.2 or cx > width * 0.8) and (
                            cy < height * 0.25 or cy > height * 0.75
                        ):
                            score *= 0.35
                    detections.append(
                        {
                            "x": int(x),
                            "y": int(y),
                            "w": int(w),
                            "h": int(h),
                            "area": int(w * h),
                            "score": score,
                            "t": float(t),
                            "mouth": mouth_activity(gray, x, y, w, h),
                        }
                    )

    if width <= 0 or height <= 0:
        width, height = 1920, 1080

    if args.mode == "fill":
        payload = build_fill_payload(
            video, detections, width, height, start, end, times=times
        )
        print(json.dumps(payload) if args.json else ("SMART" if payload.get("found") else "GAME"))
        return 0

    # Already a vertical Short with stacked layout — don't re-split (avoids double face)
    if height > width * 1.2:
        payload = {
            "found": False,
            "layout": "fill",
            "reason": "already_vertical",
            "videoWidth": width,
            "videoHeight": height,
            "fillCrop": fill_crop_around(width / 2, width, height),
        }
        print(json.dumps(payload) if args.json else "FILL")
        return 0

    # Facecam/split: prefer bottom-corner webcam (classic OBS), then any corner
    bottom_dets = [d for d in detections if is_bottom_webcam(d, width, height)]
    corner_dets = [d for d in detections if is_corner_face(d, width, height)]
    face_box = pick_face(bottom_dets, width, height) if bottom_dets else None
    if face_box is None and corner_dets:
        face_box = pick_face(corner_dets, width, height)
    if face_box is None:
        face_box = pick_face(detections, width, height)
    if face_box is None or not reliable_facecam(face_box, detections, width, height):
        # Still force a bottom-left OBS bubble so Facecam style can put face on top
        face_box = heuristic_webcam(width, height, prefer="bottom_left")

    # Tight crop centered on the webcam face (head visible on TOP panel)
    face_crop = expand_facecam_crop(face_box, width, height)
    game_crop = gameplay_crop(face_crop, width, height)
    # Cover rect: hide original webcam on the bottom gameplay panel
    cover = cover_rect_for_face(face_box, width, height)

    coverage = (face_crop["w"] * face_crop["h"]) / max(1, width * height)
    found = True

    payload = {
        "found": bool(found),
        "layout": "split",
        "videoWidth": width,
        "videoHeight": height,
        "face": {
            "x": int(face_box["x"]),
            "y": int(face_box["y"]),
            "w": int(face_box["w"]),
            "h": int(face_box["h"]),
        },
        "crop": face_crop,
        "gameCrop": game_crop,
        "cover": cover,
        "samples": len(detections),
        "coverage": round(coverage, 4),
    }
    print(json.dumps(payload) if args.json else "SPLIT")
    return 0


def is_corner_face(d, width, height) -> bool:
    cx = d["x"] + d["w"] / 2
    cy = d["y"] + d["h"] / 2
    in_side = cx < width * 0.45 or cx > width * 0.55
    in_band = cy < height * 0.42 or cy > height * 0.55
    area_ratio = (d["w"] * d["h"]) / max(1, width * height)
    return in_side and in_band and area_ratio <= 0.12


def is_bottom_webcam(d, width, height) -> bool:
    """True when face looks like a bottom-corner OBS webcam overlay."""
    cx = d["x"] + d["w"] / 2
    cy = d["y"] + d["h"] / 2
    in_side = cx < width * 0.45 or cx > width * 0.55
    in_bot = cy > height * 0.58
    area_ratio = (d["w"] * d["h"]) / max(1, width * height)
    return in_side and in_bot and 0.003 <= area_ratio <= 0.12


def expand_facecam_crop(box, width, height):
    """Crop webcam so the face stays visible and centered in the TOP panel."""
    ax, ay, aw, ah = float(box["x"]), float(box["y"]), float(box["w"]), float(box["h"])
    cx = ax + aw / 2
    cy = ay + ah / 2
    # ~2.6x face size, locked to top-panel aspect
    pw = max(aw * 2.6, width * 0.24)
    ph = pw / TOP_ASPECT
    max_w = width * 0.48
    max_h = height * 0.55
    if pw > max_w:
        pw = max_w
        ph = pw / TOP_ASPECT
    if ph > max_h:
        ph = max_h
        pw = ph * TOP_ASPECT
    # Keep face in the vertical center of the crop (slightly lower = more forehead)
    x1 = cx - pw / 2
    y1 = cy - ph * 0.48
    return even_box(x1, y1, pw, ph, width, height)


def cover_rect_for_face(box, width, height):
    """Slightly padded rect to black-out the original webcam on gameplay."""
    pad = 0.35
    ax, ay, aw, ah = float(box["x"]), float(box["y"]), float(box["w"]), float(box["h"])
    cx, cy = ax + aw / 2, ay + ah / 2
    pw, ph = aw * (1 + pad * 2), ah * (1 + pad * 2)
    # Cover typical circular/square cam bubble
    side = max(pw, ph) * 1.15
    return even_box(cx - side / 2, cy - side / 2, side, side, width, height)


def mouth_activity(gray, x, y, w, h) -> float:
    """Rough speaking proxy: contrast in the lower-third mouth band."""
    import cv2

    x1, y1 = max(0, x), max(0, y)
    x2, y2 = min(gray.shape[1], x + w), min(gray.shape[0], y + h)
    if x2 <= x1 or y2 <= y1:
        return 0.0
    face = gray[y1:y2, x1:x2]
    if face.size < 16:
        return 0.0
    mh = max(2, face.shape[0] // 3)
    mouth = face[face.shape[0] - mh :, :]
    # Laplacian variance rises when mouth moves / opens
    return float(cv2.Laplacian(mouth, cv2.CV_64F).var())


def cluster_people(detections, width, height, max_people=4):
    """Greedy cluster detections into distinct people by face center."""
    if not detections:
        return []
    dets = sorted(detections, key=lambda d: d["score"], reverse=True)
    clusters = []
    for d in dets:
        cx = d["x"] + d["w"] / 2
        cy = d["y"] + d["h"] / 2
        matched = None
        for c in clusters:
            if abs(cx - c["cx"]) < width * 0.16 and abs(cy - c["cy"]) < height * 0.2:
                matched = c
                break
        if matched is None:
            if len(clusters) >= max_people:
                continue
            clusters.append(
                {
                    "cx": cx,
                    "cy": cy,
                    "items": [d],
                    "mouth": d.get("mouth", 0.0),
                    "score": d["score"],
                }
            )
        else:
            matched["items"].append(d)
            n = len(matched["items"])
            matched["cx"] = (matched["cx"] * (n - 1) + cx) / n
            matched["cy"] = (matched["cy"] * (n - 1) + cy) / n
            matched["mouth"] += d.get("mouth", 0.0)
            matched["score"] += d["score"]

    people = []
    for c in clusters:
        items = c["items"]
        ax = sum(i["x"] for i in items) / len(items)
        ay = sum(i["y"] for i in items) / len(items)
        aw = sum(i["w"] for i in items) / len(items)
        ah = sum(i["h"] for i in items) / len(items)
        if aw * ah < (width * height) * 0.002:
            continue
        people.append(
            {
                "x": ax,
                "y": ay,
                "w": aw,
                "h": ah,
                "cx": ax + aw / 2,
                "cy": ay + ah / 2,
                "mouth": c["mouth"] / max(1, len(items)),
                "score": c["score"] / max(1, len(items)),
                "hits": len(items),
            }
        )
    people.sort(key=lambda p: p["cx"])
    return people


def stereo_side_energy(video: Path, start: float, end: float) -> tuple[float, float]:
    """Return (left_rms, right_rms) as a voice-side hint when audio is stereo."""
    ffmpeg = resolve_ffmpeg()
    if not ffmpeg:
        return (0.0, 0.0)
    dur = max(0.3, end - start)
    cmd = [
        ffmpeg,
        "-hide_banner",
        "-ss",
        f"{start:.3f}",
        "-t",
        f"{min(dur, 45):.3f}",
        "-i",
        str(video),
        "-vn",
        "-ac",
        "2",
        "-f",
        "f32le",
        "-",
    ]
    try:
        proc = subprocess.run(cmd, capture_output=True, timeout=45)
        raw = proc.stdout or b""
        if len(raw) < 16:
            return (0.0, 0.0)
        import array
        import math

        samples = array.array("f")
        samples.frombytes(raw[: len(raw) - (len(raw) % 8)])
        if len(samples) < 4:
            return (0.0, 0.0)
        left = samples[0::2]
        right = samples[1::2]
        def rms(seq):
            if not seq:
                return 0.0
            s = 0.0
            for v in seq:
                s += float(v) * float(v)
            return math.sqrt(s / len(seq))

        return (rms(left), rms(right))
    except Exception:
        return (0.0, 0.0)


def fill_crop_around(cx, width, height, pad_faces=None):
    """Build a 9:16 source crop centered on speaker(s) — face stays in frame."""
    crop_h = float(height)
    crop_w = crop_h * FILL_ASPECT
    if crop_w > width:
        crop_w = float(width)
        crop_h = crop_w / FILL_ASPECT

    face_cy = None
    if pad_faces:
        x1 = min(f["x"] for f in pad_faces)
        x2 = max(f["x"] + f["w"] for f in pad_faces)
        y1f = min(f["y"] for f in pad_faces)
        y2f = max(f["y"] + f["h"] for f in pad_faces)
        face_cy = (y1f + y2f) / 2
        span = (x2 - x1) * 1.35
        # Single talking head: slight zoom so the person fills the Short
        if len(pad_faces) == 1:
            face_w = max(pad_faces[0]["w"], 1)
            # Aim ~2.8x face width, clamped to available 9:16 strip
            desired = min(width, max(crop_w * 0.85, face_w * 2.8))
            if desired < crop_w:
                crop_w = desired
                crop_h = crop_w / FILL_ASPECT
                if crop_h > height:
                    crop_h = float(height)
                    crop_w = crop_h * FILL_ASPECT
        elif span > crop_w and span <= width:
            # Can't fit both at full height — widen by shortening vertical (zoom out)
            crop_w = min(width, span)
            crop_h = crop_w / FILL_ASPECT
            if crop_h > height:
                crop_h = float(height)
                crop_w = crop_h * FILL_ASPECT
        cx = (x1 + x2) / 2

    x1 = cx - crop_w / 2
    # Keep face in upper-middle third when we have vertical room
    if face_cy is not None and crop_h < height * 0.98:
        y1 = face_cy - crop_h * 0.38
    else:
        y1 = (height - crop_h) / 2
    return even_box(x1, y1, crop_w, crop_h, width, height)


def reliable_facecam(face_box, detections, width, height) -> bool:
    """Reject random game-UI false positives as 'webcam' for split layout."""
    if not face_box:
        return False
    area_ratio = (face_box["w"] * face_box["h"]) / max(1, width * height)
    # Facecam overlays are small; huge boxes are usually wrong for split
    if area_ratio > 0.22 or area_ratio < 0.003:
        return False
    cx = face_box["x"] + face_box["w"] / 2
    cy = face_box["y"] + face_box["h"] / 2
    in_corner = (cx < width * 0.45 or cx > width * 0.55) and (
        cy < height * 0.45 or cy > height * 0.52
    )
    hits = 0
    for d in detections:
        dx = d["x"] + d["w"] / 2
        dy = d["y"] + d["h"] / 2
        if abs(dx - cx) < width * 0.2 and abs(dy - cy) < height * 0.22:
            hits += 1
    # Corner webcams: accept with fewer hits; center needs more proof
    if in_corner:
        return hits >= 2
    return hits >= 4


def reliable_talk_people(people, width, height):
    """Keep talking-head faces; prefer a single stable person over dropping to gameplay."""
    out = []
    for p in people:
        area_ratio = (p["w"] * p["h"]) / max(1, width * height)
        hits = p.get("hits", 0)
        # Need a repeated detection, but don't require many hits (Haar is flaky)
        if hits < 2:
            continue
        if area_ratio < 0.004:
            continue
        # Tiny edge blips with no mouth activity are usually HUD noise
        if area_ratio < 0.01 and p.get("mouth", 0) < 12 and hits < 4:
            continue
        out.append(p)
    if out:
        return out
    # Soft fallback: keep the strongest face so Talk style still frames someone
    if people:
        ranked = sorted(
            people,
            key=lambda p: (p.get("hits", 0) * 2.0)
            + (p["w"] * p["h"]) / max(1, width * height) * 40
            + p.get("mouth", 0) * 0.05,
            reverse=True,
        )
        best = ranked[0]
        if best.get("hits", 0) >= 1 and (best["w"] * best["h"]) / max(1, width * height) >= 0.003:
            return [best]
    return []


def motion_focus_x(video: Path, times, width, height) -> float:
    """Horizontal center of action via frame differences (good for no-face gameplay)."""
    import cv2
    import numpy as np

    prev = None
    acc = None
    for t in times:
        with tempfile.TemporaryDirectory(prefix="localclip_mot_") as tmp:
            fp = Path(tmp) / "f.jpg"
            if not extract_frame(video, t, fp):
                continue
            img = cv2.imread(str(fp), cv2.IMREAD_GRAYSCALE)
            if img is None:
                continue
            img = cv2.resize(img, (320, max(1, int(320 * height / max(1, width)))))
            blur = cv2.GaussianBlur(img, (5, 5), 0)
            if prev is not None:
                diff = cv2.absdiff(blur, prev)
                _, th = cv2.threshold(diff, 18, 255, cv2.THRESH_BINARY)
                acc = th.astype("float64") if acc is None else acc + th.astype("float64")
            prev = blur
    if acc is None:
        return width / 2
    # Column energy → focus x in full-res coords
    col = acc.sum(axis=0)
    total = float(col.sum())
    if total < 1:
        return width / 2
    xs = np.arange(len(col), dtype="float64")
    cx_small = float((col * xs).sum() / total)
    return (cx_small / max(1, len(col) - 1)) * width


def build_fill_payload(
    video, detections, width, height, start, end, times=None, force_gameplay=False
):
    people = cluster_people(detections, width, height)
    people = reliable_talk_people(people, width, height)
    left_rms, right_rms = stereo_side_energy(video, start, end)
    voice_side = "center"
    if left_rms + right_rms > 1e-6:
        ratio = left_rms / max(1e-9, right_rms)
        if ratio > 1.25:
            voice_side = "left"
        elif ratio < 0.8:
            voice_side = "right"

    focus = "center"
    fill_crop = None
    faces_meta = []
    found = False

    use_gameplay = force_gameplay or not people
    if use_gameplay:
        # No reliable face: still return a center 9:16 strip (Talk can use this)
        # Prefer mild motion bias so framing isn't empty edge letterbox
        times = times or [start + (end - start) * 0.5]
        step = max(1, len(times) // 8)
        mx = motion_focus_x(video, times[::step], width, height)
        cx = mx * 0.35 + (width / 2) * 0.65
        focus = "center"
        fill_crop = fill_crop_around(cx, width, height)
        # found=False only when forced gameplay; Talk style still uses fillCrop
        found = False if force_gameplay else bool(fill_crop and fill_crop.get("w", 0) > 2)
        if force_gameplay:
            focus = "gameplay"
    elif len(people) == 1:
        focus = "single"
        fill_crop = fill_crop_around(people[0]["cx"], width, height, pad_faces=people)
        found = True
        faces_meta = people
    else:
        # Two+ speakers: keep both if they fit; else follow active speaker (mouth + voice side)
        top = people[:2] if len(people) == 2 else people[:3]
        faces_meta = top
        span = max(p["x"] + p["w"] for p in top) - min(p["x"] for p in top)
        need_w = span * 1.2
        max_w = height * FILL_ASPECT
        if max_w > width:
            max_w = width

        if need_w <= max_w * 1.05:
            focus = "both"
            fill_crop = fill_crop_around(sum(p["cx"] for p in top) / len(top), width, height, pad_faces=top)
        else:
            ranked = sorted(top, key=lambda p: p["mouth"] * 1.5 + p["score"] * 0.001, reverse=True)
            active = ranked[0]
            if voice_side == "left":
                leftish = min(top, key=lambda p: p["cx"])
                if leftish["mouth"] >= active["mouth"] * 0.7:
                    active = leftish
            elif voice_side == "right":
                rightish = max(top, key=lambda p: p["cx"])
                if rightish["mouth"] >= active["mouth"] * 0.7:
                    active = rightish
            focus = "speaker"
            fill_crop = fill_crop_around(active["cx"], width, height, pad_faces=[active])
        found = True

    return {
        "found": found,
        "layout": "fill",
        "mode": "fill",
        "focus": focus,
        "voiceSide": voice_side,
        "videoWidth": width,
        "videoHeight": height,
        "fillCrop": fill_crop,
        "faces": [
            {
                "x": int(p["x"]),
                "y": int(p["y"]),
                "w": int(p["w"]),
                "h": int(p["h"]),
                "mouth": round(float(p["mouth"]), 2),
            }
            for p in faces_meta
        ],
        "samples": len(detections),
        "people": len(people),
    }


def load_cascades(cv2):
    names = [
        "haarcascade_frontalface_default.xml",
        "haarcascade_frontalface_alt2.xml",
        "haarcascade_profileface.xml",
    ]
    out = []
    for name in names:
        path = cv2.data.haarcascades + name
        c = cv2.CascadeClassifier(path)
        if not c.empty():
            out.append(c)
    return out


def pick_face(detections, width, height):
    if not detections:
        return None
    # Build clusters, then prefer corner webcam-like clusters for split
    detections = sorted(detections, key=lambda d: d["score"], reverse=True)
    clusters = []
    for d in detections:
        cx = d["x"] + d["w"] / 2
        cy = d["y"] + d["h"] / 2
        matched = None
        for c in clusters:
            if abs(cx - c["cx"]) < width * 0.16 and abs(cy - c["cy"]) < height * 0.18:
                matched = c
                break
        if matched is None:
            if len(clusters) >= 6:
                continue
            clusters.append({"cx": cx, "cy": cy, "items": [d], "score": d["score"]})
        else:
            matched["items"].append(d)
            n = len(matched["items"])
            matched["cx"] = (matched["cx"] * (n - 1) + cx) / n
            matched["cy"] = (matched["cy"] * (n - 1) + cy) / n
            matched["score"] += d["score"]

    def cluster_rank(c):
        items = c["items"]
        aw = sum(i["w"] for i in items) / len(items)
        ah = sum(i["h"] for i in items) / len(items)
        area_ratio = (aw * ah) / max(1, width * height)
        cx, cy = c["cx"], c["cy"]
        in_side = cx < width * 0.42 or cx > width * 0.58
        in_bot = cy > height * 0.58
        in_top = cy < height * 0.38
        in_corner = in_side and (in_bot or in_top)
        rank = c["score"] / max(1, len(items))
        # Bottom-corner OBS webcam beats top-edge game/UI false faces
        if in_bot and in_side and 0.004 <= area_ratio <= 0.1:
            rank *= 7.0
        elif in_bot and in_side:
            rank *= 4.5
        elif in_corner and 0.004 <= area_ratio <= 0.1:
            rank *= 2.5
        elif in_corner:
            rank *= 1.6
        if width * 0.3 < cx < width * 0.7 and height * 0.25 < cy < height * 0.7:
            rank *= 0.15
        rank *= 1.0 + min(8, len(items)) * 0.18
        return rank

    clusters.sort(key=cluster_rank, reverse=True)
    if not clusters:
        return None
    best = clusters[0]
    items = best["items"]
    ax = sum(d["x"] for d in items) / len(items)
    ay = sum(d["y"] for d in items) / len(items)
    aw = sum(d["w"] for d in items) / len(items)
    ah = sum(d["h"] for d in items) / len(items)
    if aw * ah < (width * height) * 0.0015:
        return None
    return {"x": ax, "y": ay, "w": aw, "h": ah}


def heuristic_webcam(width, height, prefer="bottom_left"):
    """Fallback when Haar misses: assume classic OBS webcam bubble."""
    w = width * 0.28
    h = w / TOP_ASPECT
    if h > height * 0.42:
        h = height * 0.38
        w = h * TOP_ASPECT
    if prefer == "bottom_left":
        return {"x": width * 0.02, "y": height - h - height * 0.02, "w": w, "h": h}
    if prefer == "bottom_right":
        return {"x": width - w - width * 0.02, "y": height - h - height * 0.02, "w": w, "h": h}
    if prefer == "top_right":
        return {"x": width - w - width * 0.02, "y": height * 0.02, "w": w, "h": h}
    # top_left
    return {"x": width * 0.02, "y": height * 0.02, "w": w, "h": h}


def expand_to_aspect(box, width, height, aspect, pad=0.55):
    ax, ay, aw, ah = box["x"], box["y"], box["w"], box["h"]
    cx = ax + aw / 2
    cy = ay + ah / 2
    # Expand with padding around the face so head/shoulders stay visible
    pw = aw * (1 + pad)
    ph = ah * (1 + pad * 1.15)
    if pw / max(ph, 1) < aspect:
        pw = ph * aspect
    else:
        ph = pw / aspect

    # Cap crop so top panel stays a facecam zoom, not almost the whole frame
    max_w = width * 0.42
    max_h = height * 0.48
    if pw > max_w:
        pw = max_w
        ph = pw / aspect
    if ph > max_h:
        ph = max_h
        pw = ph * aspect

    # Keep face vertically biased toward upper third of the crop (forehead room)
    cy = cy - ph * 0.08
    x1 = cx - pw / 2
    y1 = cy - ph / 2
    x2 = cx + pw / 2
    y2 = cy + ph / 2
    # Clamp into frame
    if x1 < 0:
        x2 -= x1
        x1 = 0
    if y1 < 0:
        y2 -= y1
        y1 = 0
    if x2 > width:
        x1 -= x2 - width
        x2 = width
    if y2 > height:
        y1 -= y2 - height
        y2 = height
    x1 = max(0, x1)
    y1 = max(0, y1)
    x2 = min(width, x2)
    y2 = min(height, y2)
    return even_box(x1, y1, x2 - x1, y2 - y1, width, height)


def gameplay_crop(face_crop, width, height):
    """
    Bottom panel: content region that avoids the facecam.
    Prefer the large area opposite the webcam so the face is not shown twice.
    """
    fx, fy, fw, fh = face_crop["x"], face_crop["y"], face_crop["w"], face_crop["h"]
    face_bottom = fy + fh
    face_top = fy
    face_right = fx + fw
    face_left = fx
    face_cx = fx + fw / 2
    face_cy = fy + fh / 2

    # Bottom-corner webcam (common Carry/OBS layout) → use upper band for gameplay
    if face_cy > height * 0.55 and face_bottom > height * 0.65:
        y2 = max(height * 0.62, face_top - height * 0.02)
        box_h = max(height * 0.55, y2)
        box_w = box_h * BOT_ASPECT
        if box_w > width:
            box_w = width
            box_h = box_w / BOT_ASPECT
        # Bias away from webcam side
        if face_cx < width * 0.45:
            cx = width * 0.58
        elif face_cx > width * 0.55:
            cx = width * 0.42
        else:
            cx = width * 0.5
        x1 = cx - box_w / 2
        y1 = max(0, y2 - box_h)
        return even_box(x1, y1, box_w, box_h, width, height)

    # Case 1: face in upper band → take lower ~72% as gameplay
    if face_bottom < height * 0.55:
        y1 = min(height * 0.28, face_bottom + height * 0.02)
        y1 = max(0, y1)
        box_h = height - y1
        box_w = box_h * BOT_ASPECT
        if box_w > width:
            box_w = width
            box_h = box_w / BOT_ASPECT
        if face_cx < width * 0.35:
            cx = width * 0.58
        elif face_cx > width * 0.65:
            cx = width * 0.42
        else:
            cx = width * 0.5
        x1 = cx - box_w / 2
        return even_box(x1, y1, box_w, box_h, width, height)

    # Case 2: side webcam → full-height crop on the opposite side
    if face_cx < width * 0.4:
        x1 = min(width * 0.28, face_right + width * 0.02)
        box_w = width - x1
        box_h = box_w / BOT_ASPECT
        if box_h > height:
            box_h = height
            box_w = box_h * BOT_ASPECT
        y1 = (height - box_h) / 2
        return even_box(x1, y1, box_w, box_h, width, height)

    if face_cx > width * 0.6:
        x2 = max(width * 0.72, face_left - width * 0.02)
        box_w = x2
        box_h = box_w / BOT_ASPECT
        if box_h > height:
            box_h = height
            box_w = box_h * BOT_ASPECT
        x1 = x2 - box_w
        y1 = (height - box_h) / 2
        return even_box(x1, y1, box_w, box_h, width, height)

    # Fallback: center crop of full frame
    box_h = height
    box_w = box_h * BOT_ASPECT
    if box_w > width:
        box_w = width
        box_h = box_w / BOT_ASPECT
    x1 = (width - box_w) / 2
    y1 = (height - box_h) / 2
    return even_box(x1, y1, box_w, box_h, width, height)


def even_box(x, y, w, h, width, height):
    fx = int(round(x))
    fy = int(round(y))
    fw = int(round(w))
    fh = int(round(h))
    fw -= fw % 2
    fh -= fh % 2
    fx -= fx % 2
    fy -= fy % 2
    fx = max(0, min(fx, width - 2))
    fy = max(0, min(fy, height - 2))
    fw = max(2, min(fw, width - fx))
    fh = max(2, min(fh, height - fy))
    fw -= fw % 2
    fh -= fh % 2
    return {"x": fx, "y": fy, "w": fw, "h": fh}


def probe_media(video: Path):
    if shutil.which("ffprobe"):
        try:
            out = subprocess.check_output(
                [
                    "ffprobe",
                    "-v",
                    "error",
                    "-select_streams",
                    "v:0",
                    "-show_entries",
                    "stream=width,height,duration",
                    "-of",
                    "json",
                    str(video),
                ],
                stderr=subprocess.DEVNULL,
                text=True,
            )
            data = json.loads(out)
            stream = (data.get("streams") or [{}])[0]
            width = int(stream.get("width") or 0)
            height = int(stream.get("height") or 0)
            duration = float(stream.get("duration") or 0)
            if not duration:
                out2 = subprocess.check_output(
                    [
                        "ffprobe",
                        "-v",
                        "error",
                        "-show_entries",
                        "format=duration",
                        "-of",
                        "json",
                        str(video),
                    ],
                    stderr=subprocess.DEVNULL,
                    text=True,
                )
                duration = float((json.loads(out2).get("format") or {}).get("duration") or 0)
            return width, height, duration
        except Exception:
            pass

    import cv2

    cap = cv2.VideoCapture(str(video))
    width = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH) or 0)
    height = int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT) or 0)
    fps = float(cap.get(cv2.CAP_PROP_FPS) or 0)
    frames = float(cap.get(cv2.CAP_PROP_FRAME_COUNT) or 0)
    cap.release()
    duration = frames / fps if fps > 0 else 0.0
    return width, height, duration


def resolve_ffmpeg() -> str | None:
    try:
        import imageio_ffmpeg

        p = imageio_ffmpeg.get_ffmpeg_exe()
        if p and Path(p).exists():
            return p
    except Exception:
        pass
    for candidate in (
        shutil.which("ffmpeg"),
        str(Path.home() / ".local/bin/ffmpeg"),
        "/usr/bin/ffmpeg",
    ):
        if candidate and Path(candidate).exists():
            return candidate
    return None


def extract_frame(video: Path, t: float, out_path: Path) -> bool:
    ffmpeg = resolve_ffmpeg()
    if not ffmpeg:
        return False
    cmd = [
        ffmpeg,
        "-y",
        "-ss",
        f"{t:.3f}",
        "-i",
        str(video),
        "-frames:v",
        "1",
        "-q:v",
        "2",
        str(out_path),
    ]
    try:
        subprocess.run(cmd, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        return out_path.exists() and out_path.stat().st_size > 0
    except Exception:
        return False


if __name__ == "__main__":
    raise SystemExit(main())
