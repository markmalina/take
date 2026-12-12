"""Offline video assembly. Run with a trusted local project, Pillow, numpy, FFmpeg and ffprobe."""

import argparse
import hashlib
import json
import os
import shutil
import subprocess as sp
import tempfile
import wave
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFont


def execute(*args):
    return sp.check_output(["ffmpeg", "-nostdin", "-v", "error", "-y", *map(str, args)])


def stamp(sec):
    return f"{sec // 3600:02}:{sec // 60 % 60:02}:{sec % 60:02},000"


def score(path, seconds, cuts, root):
    rate = 44100
    t = np.arange(rate * seconds) / rate
    audio = np.zeros_like(t)
    rng = np.random.default_rng(42)
    for i in range(seconds * 2):
        at = i * rate // 2
        x = t[: min(rate * 2, len(t) - at)]
        f = root * 2 ** (
            [0, 7, 10, 14, 3, 7, 12, 10, 5, 12, 15, 19, 7, 10, 14, 7][i % 16] / 12
        )
        signal = (
            (np.sin(x * 6.283 * f) + 0.27 * np.sin(x * 12.566 * f))
            * np.exp(-5 * x)
            * 0.095
        )
        if not i % 2:
            signal += (
                np.sin(6.283 * (61 * x - 1.6 * np.exp(-35 * x))) * np.exp(-13 * x) * 0.2
            )
        signal += rng.normal(0, 0.035, len(x)) * np.exp(-48 * x)
        if i / 2 in cuts:
            signal += np.sin(x * 6.283 * f * 4) * np.exp(-8 * x) * 0.06
        audio[at : at + len(x)] += signal * np.minimum(1, x * 400)
    audio *= np.minimum(1, (seconds - t) * 2)
    with wave.open(str(path), "wb") as w:
        w.setparams((1, 2, rate, 0, "NONE", ""))
        w.writeframes((audio.clip(-0.95, 0.95) * 32767).astype("<i2").tobytes())


def card(path, scene, index, total, draft):
    im = Image.new("RGBA", (1080, 1920), "#142626")
    d = ImageDraw.Draw(im)
    fg = "#fff8e6"
    accent = "#e7ff85" if draft else "#ffc276"

    def font(n):
        return ImageFont.truetype(os.getenv("TAKE_FONT", "DejaVuSans-Bold.ttf"), n)

    d.text(
        (82, 128),
        "TAKE    /    " + ("АНИМАТИК" if draft else "МАРК МАЛИНОВСКИЙ"),
        font=font(28),
        fill=fg,
    )
    d.text(
        (930, 128),
        f"{index + 1:02}   /   {total:02}",
        font=font(28),
        anchor="ra",
        fill=accent,
    )
    d.rounded_rectangle((64, 206, 1016, 1030), radius=55, fill=(0, 0, 0, 0))
    d.text((82, 1090), scene["label"], font=font(30), fill=accent)
    n = 90
    while (
        d.multiline_textbbox((0, 0), scene["title"], font=font(n))[2] > 850 and n > 28
    ):
        n -= 2
    d.multiline_text((78, 1160), scene["title"], font=font(n), fill=fg, spacing=2)
    y = 1405
    lines = [""]
    for word in scene["text"].split():
        test = (lines[-1] + " " + word).strip()
        if d.textlength(test, font=font(38)) > 840:
            lines.append(word)
        else:
            lines[-1] = test
    if len(lines) > 4:
        raise ValueError("Shorten the caption")
    d.multiline_text(
        (82, y), "\n".join(lines), font=font(38), fill="#cfdbd6", spacing=9
    )
    im.save(path)


def produce(story, folder, output, draft):
    w, h = (540, 960) if draft else (1080, 1920)
    fps = 24
    scenes = story["scenes"]
    name = story["id"] + ("-preview" if draft else "-master")
    if not name.replace("-", "").isalnum():
        raise ValueError("id")
    if shutil.disk_usage(output).free < 220_000_000:
        raise RuntimeError("insufficient local space")
    cache = output / ".cache"
    cache.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(dir=output) as temp:
        temp = Path(temp)
        cuts = []
        sources = []
        elapsed = 0
        subs = ""
        for i, s in enumerate(scenes):
            seconds = s["seconds"]
            if not isinstance(seconds, int) or not 1 <= seconds <= 60:
                raise ValueError("duration")
            cuts.append(elapsed)
            subs += f"{i + 1}\n{stamp(elapsed)} --> {stamp(elapsed + seconds)}\n{s['text']}\n\n"
            elapsed += seconds
            file = (folder / s["asset"]).resolve()
            if file.parent != folder.resolve():
                raise ValueError("asset path")
            with file.open("rb") as f:
                digest = hashlib.file_digest(f, "sha256").hexdigest()
            overlay = temp / "title.png"
            card(overlay, s, i, len(scenes), draft)
            key = hashlib.sha256(
                overlay.read_bytes()
                + str((digest, s, w, Path(__file__).read_bytes())).encode()
            ).hexdigest()
            clip = cache / (key + ".mp4")
            sources.append(
                "file '" + clip.resolve().as_posix().replace("'", "'\\''") + "'"
            )
            if clip.exists():
                continue
            crop = {
                "hands": "crop=iw:trunc(ih*0.50/2)*2:0:ih*0.36,",
                "archive": "crop=iw:trunc(ih*0.52/2)*2:0:0,",
                "white": "crop=iw/2:ih:iw/2:0,",
                "jar": "crop=iw:iw:0:(ih-iw)/2,",
                "pair": "",
            }[s["style"]]
            # The window is a matte. Leave both products visible in the wide shot.
            fit = "scale=970:842:force_original_aspect_ratio=increase,crop=970:842"
            if s["style"] in ("pair", "white"):
                fit = "scale=970:842:force_original_aspect_ratio=decrease,pad=970:842:(ow-iw)/2:(oh-ih)/2:color=0xefe1ce"
            vf = f"[0:v]{crop}{fit},setsar=1,fps={fps},tpad=stop_mode=clone:stop_duration={seconds},pad=1080:1920:55:196:color=0x142626[clip];[clip][1:v]overlay,drawbox=x=82:y=1650:w=824:h=6:color=0x425658:t=fill,drawbox=x=82:y=1650:w={int(824 * (i + 1) / len(scenes)) + 1}:h=6:color=white:t=fill,scale={w}:{h},format=yuv420p[out]"
            execute(
                "-ss",
                s["start"],
                "-i",
                file,
                "-i",
                overlay,
                "-filter_complex",
                vf,
                "-map",
                "[out]",
                "-frames:v",
                fps * seconds,
                "-c:v",
                "libx264",
                "-preset",
                "veryfast",
                "-crf",
                19,
                "-threads",
                3,
                temp / "scene.mp4",
            )
            (temp / "scene.mp4").replace(clip)
        (temp / "list").write_text("\n".join(sources))
        srt = output / (name + ".srt")
        srt.write_text(subs)
        score(temp / "score.wav", elapsed, cuts, [174.61, 220, 196][len(scenes) % 3])
        with wave.open(str(temp / "score.wav"), "rb") as src:
            sound = (
                np.frombuffer(src.readframes(src.getnframes()), dtype="<i2").astype(
                    float
                )
                * 0.65
            )
        for scene, at in zip(scenes, cuts):
            if scene.get("locationSound") is not True:
                continue
            raw = execute(
                "-ss",
                scene["start"],
                "-i",
                folder / scene["asset"],
                "-t",
                scene["seconds"],
                "-vn",
                "-ac",
                1,
                "-ar",
                44100,
                "-f",
                "s16le",
                "-",
            )
            sample = np.frombuffer(raw, dtype="<i2").astype(float)[
                : scene["seconds"] * 44100
            ]
            sample *= min(8, 17000 / max(1, np.abs(sample).max()))
            sample[:400] *= np.linspace(0, 1, 400)
            sample[-400:] *= np.linspace(1, 0, 400)
            sound[at * 44100 : at * 44100 + len(sample)] += sample
        with wave.open(str(temp / "score.wav"), "wb") as wv:
            wv.setparams((1, 2, 44100, 0, "NONE", ""))
            wv.writeframes(sound.clip(-32000, 32000).astype("<i2").tobytes())
        execute(
            "-f",
            "concat",
            "-safe",
            0,
            "-i",
            temp / "list",
            "-i",
            temp / "score.wav",
            "-i",
            srt,
            "-map",
            "0:v",
            "-map",
            "1:a",
            "-map",
            "2:s",
            "-c:v",
            "copy",
            "-c:a",
            "aac",
            "-af",
            "loudnorm=I=-16:TP=-1.5:LRA=7",
            "-ar",
            44100,
            "-c:s",
            "mov_text",
            "-metadata:s:s:0",
            "language=rus",
            "-disposition:s:0",
            "0",
            "-movflags",
            "+faststart",
            temp / "out.mp4",
        )
        movie = temp / "out.mp4"
        info = json.loads(
            sp.check_output(
                ["ffprobe", "-v", "error", "-show_streams", "-of", "json", movie]
            )
        )["streams"]
        if [x["codec_type"] for x in info] != ["video", "audio", "subtitle"] or any(
            abs(float(x["duration"]) - elapsed) > 0.1 for x in info[:2]
        ):
            raise ValueError(info)
        check = sp.run(
            [
                "ffmpeg",
                "-nostdin",
                "-v",
                "info",
                "-xerror",
                "-i",
                movie,
                "-vf",
                "blackdetect=d=0.15:pix_th=0.05",
                "-f",
                "null",
                "-",
            ],
            capture_output=True,
            check=True,
        )
        if b"black_start" in check.stderr:
            raise ValueError("black frame interval")
        execute(
            "-ss", 1, "-i", movie, "-frames:v", 1, "-q:v", 2, output / (name + ".jpg")
        )
        movie.replace(output / (name + ".mp4"))
        print(name, elapsed, "s", w, h, flush=True)


if __name__ == "__main__":
    p = argparse.ArgumentParser()
    p.add_argument("project", type=Path)
    p.add_argument("output", type=Path)
    p.add_argument("--master", help="also render the specified story at full size")
    args = p.parse_args()
    args.output.mkdir(exist_ok=True)
    for item in json.loads(args.project.read_text())["stories"]:
        produce(item, args.project.parent, args.output, True)
        if args.master == item["id"]:
            produce(item, args.project.parent, args.output, False)
