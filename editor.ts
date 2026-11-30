import { copyFile, writeFile } from "node:fs/promises";
import embeddedTitleFont from "./title-font.txt";

export const maxEditVideo = 60_000_000;
export const maxEditAudio = 15_000_000;
export const maxEditSeconds = 180;

export type EditSettings = {
  start: number;
  end: number | null;
  audioMode: "keep" | "replace" | "mix";
  audioGain: number;
  title: string;
};

export function parseEditSettings(body: Record<string, unknown>): EditSettings | null {
  const number = (value: unknown, fallback: number) => value === undefined || value === "" ? fallback :
    typeof value === "number" || typeof value === "string" ? Number(value) : NaN;
  const start = number(body.start, 0);
  const end = body.end === undefined || body.end === "" || body.end === null ? null : number(body.end, NaN);
  const audioMode = body.audioMode ?? "keep";
  const audioGain = number(body.audioGain, audioMode === "mix" ? 0.55 : 1);
  const title = body.title ?? "";
  if (!Number.isFinite(start) || start < 0 || start >= maxEditSeconds ||
      (end !== null && (!Number.isFinite(end) || end <= start || end > maxEditSeconds)) ||
      (audioMode !== "keep" && audioMode !== "replace" && audioMode !== "mix") ||
      !Number.isFinite(audioGain) || audioGain < 0 || audioGain > 1 ||
      typeof title !== "string" || title.length > 140 || /[\x00-\x09\x0b-\x1f]/.test(title) ||
      title.split("\n").length > 2) return null;
  return { start, end, audioMode, audioGain, title };
}

const audioFormats: Record<string, string> = { wav: "wav", mp3: "mp3", m4a: "mov", aac: "aac", flac: "flac" };

export function mediaExtension(name: string, kind: "video" | "audio") {
  const extension = name.split(".").at(-1)?.toLowerCase() ?? "";
  return (kind === "video" ? extension === "mp4" || extension === "mov" :
    Object.hasOwn(audioFormats, extension)) ? extension : null;
}

function input(path: string, extension: string, video: boolean) {
  const format = video ? "mov" : audioFormats[extension];
  return ["-protocol_whitelist", "file", "-f", format,
    ...(format === "mov" ? ["-enable_drefs", "0"] : []), "-i", path];
}

async function ffmpegCall(binary: string, args: string[], directory: string, timeout: number) {
  const child = Bun.spawn([binary, "-hide_banner", "-nostdin", ...args], {
    cwd: directory, stdout: "ignore", stderr: "pipe",
    signal: AbortSignal.timeout(timeout),
  });
  const [status, diagnostics] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  return { status, diagnostics };
}

async function probe(binary: string, directory: string, path: string, extension: string, video: boolean) {
  const { diagnostics } = await ffmpegCall(binary, input(path, extension, video), directory, 15_000);
  const duration = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(diagnostics);
  const seconds = duration ? Number(duration[1]) * 3600 + Number(duration[2]) * 60 + Number(duration[3]) : 0;
  const dimensions = /Video:.*?\b(\d{2,5})x(\d{2,5})\b/.exec(diagnostics);
  const audio = /Stream .*Audio:/.test(diagnostics);
  if (!seconds || (video ? !dimensions : !audio)) throw new Error(video ? "invalid_video_file" : "invalid_audio_file");
  if (video && (seconds > maxEditSeconds || Number(dimensions![1]) * Number(dimensions![2]) > 3840 * 2160)) {
    throw new Error("edit_input_limit");
  }
  if (!video && seconds > maxEditSeconds) throw new Error("edit_audio_limit");
  return { seconds, audio, width: dimensions ? Number(dimensions[1]) : null, height: dimensions ? Number(dimensions[2]) : null };
}

export async function resultMetadata(binary: string, directory: string, filename: string) {
  const { seconds, audio, width, height } = await probe(binary, directory, filename, "mp4", true);
  return { durationSec: seconds, width, height, hasAudio: audio };
}

export async function renderEdit(
  binary: string, directory: string, videoExtension: string, audioExtension: string | null, settings: EditSettings,
) {
  const video = await probe(binary, directory, "source." + videoExtension, videoExtension, true);
  const end = settings.end ?? video.seconds;
  if (settings.start >= video.seconds || end > video.seconds + 0.05 || end - settings.start < 0.2) {
    throw new Error("invalid_trim_range");
  }
  if (settings.audioMode === "mix" && !video.audio) throw new Error("source_audio_missing");
  if (audioExtension) await probe(binary, directory, "sound." + audioExtension, audioExtension, false);

  // Seek only the original. The supplied voice track always starts at the beginning of the edit.
  const args = ["-v", "error", "-y", "-ss", String(settings.start),
    ...input("source." + videoExtension, videoExtension, true)];
  if (audioExtension) args.push(...input("sound." + audioExtension, audioExtension, false));
  args.push("-t", String(Math.min(end, video.seconds) - settings.start), "-map", "0:v:0");
  const videoFilters = ["scale='min(1920,iw)':'min(1920,ih)':force_original_aspect_ratio=decrease", "scale=trunc(iw/2)*2:trunc(ih/2)*2"];
  if (settings.title) {
    await writeFile(directory + "/title.txt", settings.title, { mode: 0o600 });
    const titleFont = directory + "/title.ttf";
    if (Bun.env.TAKE_FFMPEG_FONT) {
      await copyFile(Bun.env.TAKE_FFMPEG_FONT, titleFont).catch(() => { throw new Error("edit_font_missing"); });
    } else {
      await writeFile(titleFont, Bun.gunzipSync(Buffer.from(embeddedTitleFont, "base64")), { mode: 0o600 });
    }
    // The user text is a file with expansion disabled, never an FFmpeg filter expression.
    videoFilters.push("drawtext=fontfile=title.ttf:textfile=title.txt:expansion=none:fontcolor=white:fontsize=h/18:box=1:boxcolor=black@0.68:boxborderw=9:x=(w-tw)/2:y=h-th-h/12");
  }
  args.push("-vf", videoFilters.join(","));
  if (settings.audioMode === "replace") {
    args.push("-map", "1:a:0", "-af", "volume=" + settings.audioGain + ",apad");
  } else if (settings.audioMode === "mix") {
    args.push("-filter_complex",
      "[0:a:0]volume=0.6[a];[1:a:0]volume=" + settings.audioGain + "[b];[a][b]amix=inputs=2:duration=first:dropout_transition=0[mix]",
      "-map", "[mix]");
  } else {
    args.push("-map", "0:a:0?");
  }
  args.push("-c:v", "libx264", "-preset", "veryfast", "-crf", "22", "-pix_fmt", "yuv420p", "-threads", "2",
    "-c:a", "aac", "-movflags", "+faststart", "result.mp4");
  const result = await ffmpegCall(binary, args, directory, 180_000);
  if (result.status !== 0) throw new Error(settings.title ? "edit_render_or_font_failed" : "edit_render_failed");
  const file = Bun.file(directory + "/result.mp4");
  if (!await file.exists() || file.size < 128 || file.size > 100_000_000) throw new Error("edit_output_limit");
  return resultMetadata(binary, directory, "result.mp4");
}
