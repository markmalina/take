"""Offline proxy index for a local synced folder. No copying of originals."""

import argparse
import hashlib
import json
import re
import subprocess as sp
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo


def inspect_file(f):
    streams = json.loads(
        sp.check_output(
            [
                "ffprobe",
                "-v",
                "error",
                "-show_format",
                "-show_streams",
                "-of",
                "json",
                f,
            ],
            timeout=30,
        )
    )
    fmt = streams["format"]
    video = next((x for x in streams["streams"] if x["codec_type"] == "video"), {})
    audio = any(x["codec_type"] == "audio" for x in streams["streams"])
    w, h = video.get("width"), video.get("height")
    rotation = next(
        (x["rotation"] for x in video.get("side_data_list", []) if "rotation" in x), 0
    )
    if rotation % 180:
        w, h = h, w
    capture = fmt.get("tags", {}).get("creation_time")
    if capture:
        capture = datetime.fromisoformat(capture.replace("Z", "+00:00"))
        capture = (
            capture.astimezone(ZoneInfo("Europe/Moscow")).isoformat()
            if capture.tzinfo
            else None
        )
    guessed = re.search(
        r"(\d{4})-?(\d{2})-?(\d{2})[ _](\d\d)\.?([0-5]\d)\.?([0-5]\d)", f.stem
    )
    name_date = "{}-{}-{}T{}:{}:{}".format(*guessed.groups()) if guessed else None
    with f.open("rb") as fp:
        digest = hashlib.file_digest(fp, "sha256").hexdigest()
    seconds = float(fmt.get("duration", 0))
    hashes = []
    if video:
        for t in [0.15, 0.5, 0.85] if seconds else [0]:
            frame = sp.check_output(
                [
                    "ffmpeg",
                    "-nostdin",
                    "-v",
                    "error",
                    "-ss",
                    str(seconds * t),
                    "-i",
                    f,
                    "-frames:v",
                    "1",
                    "-vf",
                    "scale=9:8,format=gray",
                    "-f",
                    "rawvideo",
                    "-",
                ],
                timeout=20,
            )
            if len(frame) == 72:
                bits = "".join(
                    "1" if frame[i] > frame[i + 1] else "0"
                    for i in range(72)
                    if i % 9 != 8
                )
                hashes.append(f"{int(bits, 2):016x}")
    return dict(
        name=f.name,
        sha256=digest,
        bytes=f.stat().st_size,
        capture=capture,
        filenameTime=name_date,
        seconds=seconds or None,
        width=w,
        height=h,
        orientation=("portrait" if w < h else "square" if w == h else "landscape")
        if w and h
        else None,
        audioTrack=audio,
        speech=None,
        visualHashes=hashes,
        privacy="private",
        public=False,
    )


def index(folder):
    files = {}
    failures = []
    for f in sorted(folder.iterdir()):
        if (
            f.is_symlink()
            or not f.is_file()
            or f.suffix.lower()
            not in {".mp4", ".mov", ".wav", ".m4a", ".jpg", ".png", ".jpeg", ".mp3"}
        ):
            continue
        try:
            item = inspect_file(f)
        except (ValueError, OSError, sp.SubprocessError):
            failures.append(f.name)
            continue
        if item["sha256"] in files:
            files[item["sha256"]]["duplicates"].append(f.name)
            continue
        item.update(duplicates=[], similar=[])
        hashes = item["visualHashes"]
        if hashes:
            for prev in files.values():
                old = prev["visualHashes"]
                if len(old) == len(hashes) and all(
                    (int(a, 16) ^ int(b, 16)).bit_count() <= 6
                    for a, b in zip(old, hashes)
                ):
                    item["similar"].append(prev["sha256"])
        files[item["sha256"]] = item
    return dict(assets=list(files.values()), failed=failures)


if __name__ == "__main__":
    p = argparse.ArgumentParser()
    p.add_argument("folder", type=Path)
    args = p.parse_args()
    print(json.dumps(index(args.folder), ensure_ascii=False))
