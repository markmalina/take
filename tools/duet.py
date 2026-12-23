"""Offline preparation and optional split-frame finishing for TAKE duet captures."""
import argparse
import base64
import json
from pathlib import Path
import subprocess


def media(value, kind):
    header, separator, body = value.partition(";base64,")
    if not separator or not header.startswith("data:" + kind + "/"):
        raise ValueError("Invalid embedded " + kind)
    return base64.b64decode(body, validate=True)


def ff(*args):
    subprocess.run(["ffmpeg", "-v", "error", "-nostdin", "-n", *map(str, args)], check=True)


def source(path):
    return ["-protocol_whitelist", "file,pipe", "-format_whitelist",
            "mov,matroska,webm,mp3,ogg,wav,flac,aac,png_pipe,jpeg_pipe,image2", "-i", str(path.resolve())]


def probe(path):
    return json.loads(subprocess.check_output([
        "ffprobe", "-v", "error", "-protocol_whitelist", "file,pipe",
        "-show_entries", "stream=codec_type,width,height:format=duration",
        "-of", "json", str(path.resolve())]))


def stamp(ms):
    return f"00:{ms//60000:02d}:{ms//1000%60:02d},{ms%1000:03d}"


def prepare(opts):
    if opts.capture.stat().st_size > 85000000:
        raise ValueError("Capture too large")
    doc = json.loads(opts.capture.read_text(encoding="utf-8"))
    if (doc.get("format") != "take.duet.v1" or not doc.get("complete")
            or doc.get("actorSide") != "right"):
        raise ValueError("Expected complete right-side TAKE duet")
    lines, timing = doc["scene"]["scenes"], doc["timing"]
    if len(lines) != len(timing) or not 3 <= len(lines) <= 31 or not len(lines) % 2:
        raise ValueError("Missing or incomplete dialogue")
    clips, subs, notes = [], [], []
    last = 0
    for i, (line, event) in enumerate(zip(lines, timing)):
        start, end = event["startMs"], event["endMs"]
        expected = "actor" if i % 2 else "partner"
        if (event["speaker"] != expected or line["speaker"] != expected or
                type(start) is not int or type(end) is not int or not last <= start <= end <= 62000):
            raise ValueError(f"Check turn {i+1}")
        last = end
        speaker = "Справа" if i % 2 else "Слева"
        text = " ".join(line["text"].split())
        subs.append(f"{i+1}\n{stamp(start)} --> {stamp(max(start+1,end))}\n{speaker} · {text}\n")
        notes.append(f"{start/1000:.3f}–{end/1000:.3f} {speaker} · {text}\n{line.get('visual','')}")
    dest = opts.output.resolve()
    dest.mkdir(parents=True, exist_ok=False)
    raw = dest / "original.bin"
    raw.write_bytes(media(doc["video"], "video"))
    video, mic = dest / "video1.mp4", dest / "mic.wav"
    ff(*source(raw), "-map", "0:v:0", "-map", "0:a:0", "-t", 62, "-pix_fmt", "yuv420p",
       "-c:v", "libx264", "-preset", "veryfast", "-crf", 16, "-c:a", "aac", "-movflags", "+faststart", video,
       "-map", "0:a:0", "-t", 62, "-ar", 48000, "-ac", 1, mic)
    info = probe(video)
    duration = float(info["format"]["duration"])
    if duration * 1000 + 200 < last:
        raise ValueError("Capture shorter than dialogue")
    ff(*source(video), "-frames:v", 1, dest/"image1.png")
    (dest/"dialogue.srt").write_text("\n".join(subs), encoding="utf-8")
    (dest/"prompt.txt").write_text(
        "Один неподвижный план. Сохранить человека справа, комнату и движение в @video1. "
        "Слева добавить собеседницу из @image2 по композиции @image3. Исходный свет и масштаб из @image1. "
        "Партнёры на равных, без флирта и прикосновений. Взгляды встречаются. "
        "Синхронизация с @audio1. Слева говорит только в своих интервалах, в остальное время слушает. "
        "Без титров и смены камеры.\n\n"+"\n".join(notes), encoding="utf-8")
    missing = []
    for n, picture in [(2, opts.portrait), (3, opts.composition)]:
        if picture:
            ff(*source(picture), "-frames:v", 1, dest/f"image{n}.png")
        else:
            missing.append(f"image{n}")
    for i in range(0, len(lines), 2):
        voice = opts.voices / f"{i+1}.mp3" if opts.voices else None
        if not voice or not voice.exists():
            if not lines[i].get("duetAudio"):
                missing.append(f"voice {i+1}")
                continue
            voice = dest/f"cue-{i+1}.bin"
            voice.write_bytes(media(lines[i]["duetAudio"], "audio"))
        clips.append((voice, timing[i]["startMs"], timing[i]["endMs"]))
    mix = dest/"audio1.wav"
    if len(clips) == (len(lines)+1)//2:
        args, filters = source(mic), []
        for n, (clip, ms, end) in enumerate(clips,1):
            args.extend(source(clip))
            if float(probe(clip)["format"]["duration"])*1000 > end-ms+150:
                raise ValueError(f"Voice {2*n-1} exceeds recorded slot")
            filters.append(f"[{n}:a]aresample=48000,adelay={ms}:all=1[a{n}]")
        tracks = "[0:a]"+"".join(f"[a{n+1}]" for n in range(len(clips)))
        filters.append(tracks+f"amix=inputs={len(clips)+1}:duration=first:normalize=0,alimiter=latency=1[mix]")
        ff(*args, "-filter_complex", ";".join(filters), "-map", "[mix]", mix)
        ff(*source(video), *source(mix), "-map", "0:v", "-map", "1:a", "-c:v", "copy", "-c:a", "aac", dest/"review.mp4")
    if opts.generated:
        if not mix.exists():
            raise ValueError("All partner lines required for final mix")
        stream = next(s for s in info["streams"] if s["codec_type"] == "video")
        w, h = stream["width"], stream["height"]
        generated = probe(opts.generated)
        second = next(s for s in generated["streams"] if s["codec_type"] == "video")
        if (abs(second["width"]/second["height"] - w/h) > .02 or
                abs(float(generated["format"]["duration"]) - duration) > .25):
            raise ValueError("Generated framing or duration mismatch")
        # A is the original take. Retain the entire right half with a narrow feather on the left.
        blend = (f"[1:v]scale={w}:{h},format=yuv420p,setsar=1,setpts=PTS-STARTPTS[left];"
                 "[0:v]setsar=1,setpts=PTS-STARTPTS[right];"
                 "[right][left]blend=all_expr='A+(B-A)*clip((0.5-X/W)*40,0,1)'[out]")
        ff(*source(video), *source(opts.generated), *source(mix), "-filter_complex", blend, "-map", "[out]",
           "-map", "2:a", "-c:v", "libx264", "-preset", "veryfast", "-crf", 16, "-c:a", "aac",
           "-movflags", "+faststart", dest/"duet.mp4")
    print(json.dumps({"duration":duration,"missing":missing,"merged":bool(opts.generated)}))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("capture", type=Path)
    parser.add_argument("output", type=Path)
    for name in ("voices", "portrait", "composition", "generated"):
        parser.add_argument("--"+name, type=Path)
    prepare(parser.parse_args())
