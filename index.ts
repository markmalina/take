import ffmpeg from "@ffmpeg-installer/ffmpeg";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { timingSafeEqual } from "node:crypto";

const env = Bun.env;
const directory = env.TAKE_DATA_DIR || "/data";
const statePath = `${directory}/pilot.json`;
const output = `${directory}/granola-hello-world.mp4`;
const mediaApi = "https://mixmedia.tech/api/v1";
const line = "Привет, мир! Я гранола.";
const duration = 3;
const maxUsd = 0.10;
const useWan = env.TAKE_VIDEO_MODEL === "wan-2.2-i2v-fast";
const videoModel = useWan ? "wan-2.2-i2v-fast" : "seedance-1.0-pro-fast";
const videoDuration = useWan ? 5 : duration;
const videoEstimateUsd = videoDuration * (useWan ? 0.017 : 0.012);
const speechModel = "minimax-speech-2.8-hd";
const plannedUsd = videoEstimateUsd + Math.ceil(0.13 * line.length) / 1000;
const key = env.MIXMEDIA_API_KEY || "";
const accessToken = env.TAKE_ACCESS_TOKEN || "";
const ffmpegReady = Bun.spawnSync([ffmpeg.path, "-version"]).exitCode === 0;
type State = { status: string; step?: string; photoUrl?: string; videoTask?: string; speechTask?: string;
  videoCost?: number; speechCost?: number; requiredUsd?: string; providerBalance?: string;
  providerMessage?: string; submittedModel?: string; error?: string };

await mkdir(directory, { recursive: true });
const state: State = await Bun.file(statePath).exists()
  ? JSON.parse(await readFile(statePath, "utf8")) : { status: "ready" };

async function save(changes: Partial<State>) {
  Object.assign(state, changes);
  await writeFile(`${statePath}.tmp`, JSON.stringify(state), { mode: 0o600 });
  await rename(`${statePath}.tmp`, statePath);
}

function trustedUrl(value: string, domain: string) {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || url.port ||
      (url.hostname !== domain && !url.hostname.endsWith(`.${domain}`))) {
    throw new Error("unexpected_media_host");
  }
  return url;
}

async function externalFile(url: URL, maxBytes: number) {
  const response = await fetch(url, { signal: AbortSignal.timeout(35000) });
  if (!response.ok || Number(response.headers.get("content-length")) > maxBytes) {
    throw new Error(`media_download_${response.status}`);
  }
  const bytes = await response.arrayBuffer();
  if (!bytes.byteLength || bytes.byteLength > maxBytes) throw new Error("media_size");
  return bytes;
}

async function mix(path: string, body?: FormData | object, idempotencyKey?: string) {
  const headers = new Headers({ Authorization: `Bearer ${key}` });
  if (body && !(body instanceof FormData)) headers.set("Content-Type", "application/json");
  if (idempotencyKey) headers.set("Idempotency-Key", idempotencyKey);
  const res = await fetch(`${mediaApi}${path}`, { method: body ? "POST" : "GET", headers,
    body: body instanceof FormData ? body : body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30000) });
  const endpoint = path.split("?")[0].split("/").at(-1);
  const result = await res.json().catch(() => null) as { code?: number; msg?: string; data?: any } | null;
  if (!result) throw new Error(`mixmedia_${endpoint}_nonjson_${res.status}`);
  if (endpoint === "createTask" && (res.status === 402 || result.code === 402)) {
    const amount = (value: unknown) => /^\d+(?:\.\d+)?$/.test(String(value)) ? String(value) : undefined;
    const message = typeof result.msg === "string" ? result.msg
      .replace(/https?:\/\/\S+/g, "[URL]")
      .replace(/\b[A-Za-z0-9_=-]{24,}\b/g, "[redacted]").slice(0, 240) : undefined;
    await save({ requiredUsd: amount(result.data?.required), providerBalance: amount(result.data?.balance), providerMessage: message });
  }
  if (!res.ok || result.code !== 200 || !result.data) {
    throw new Error(`mixmedia_${endpoint}_${res.status}_${Number(result.code) || 0}`);
  }
  return result.data;
}

async function startTask(model: string, input: object, suffix: string) {
  const runId = env.TAKE_PILOT_ID || "take-granola-pilot-v1";
  const data = await mix("/jobs/createTask", { model, input }, `${runId}-${suffix}`);
  if (typeof data.taskId !== "string" || !data.taskId) throw new Error("missing_mixmedia_task_id");
  return data.taskId as string;
}

async function resultOf(taskId: string, kind: string) {
  for (let attempt = 0; attempt < 90; attempt++) {
    const data = await mix(`/jobs/recordInfo?taskId=${encodeURIComponent(taskId)}`);
    if (data.state === "fail") throw new Error(`${kind}_provider_failed`);
    if (data.state === "success") {
      const result = typeof data.resultJson === "string" ? JSON.parse(data.resultJson) : data.resultJson;
      if (typeof result?.resultUrls?.[0] !== "string") throw new Error(`${kind}_missing_result`);
      const cost = Number(data.costUsd ?? result.costUsd);
      return { url: trustedUrl(result.resultUrls[0], "mixmedia.tech"),
        cost: Number.isFinite(cost) ? cost : undefined };
    }
    await Bun.sleep(4000);
  }
  throw new Error(`${kind}_provider_timeout`);
}

async function run(inputUrl: string) {
  const newSourceAfterRejection = Boolean(inputUrl && !state.videoTask && state.error === "mixmedia_createTask_402_402");
  await save({ status: "running", error: undefined,
    photoUrl: newSourceAfterRejection ? undefined : state.photoUrl });
  if (!state.videoTask) {
    if (!state.photoUrl) {
      await save({ step: "dropbox_source" });
      const host = new URL(inputUrl).hostname;
      const domain = host.endsWith(".dropboxusercontent.com") ? "dropboxusercontent.com" : "dropbox.com";
      const photo = new Uint8Array(await externalFile(trustedUrl(inputUrl, domain), 8_000_000));
      const isPng = [...photo.subarray(0, 8)].join(",") === "137,80,78,71,13,10,26,10";
      const isJpeg = photo[0] === 255 && photo[1] === 216 && photo[2] === 255;
      if (!isPng && !isJpeg) throw new Error("expected_image");
      await save({ step: "mixmedia_upload" });
      const form = new FormData();
      const kind = isPng ? "png" : "jpeg";
      form.set("file", new Blob([Uint8Array.from(photo)], { type: `image/${kind}` }), `granola.${kind}`);
      const uploaded = await mix("/files/upload", form);
      await save({ photoUrl: trustedUrl(uploaded.url, "mixmedia.tech").toString() });
    }
    await save({ step: "video_submit" });
    const videoTask = await startTask(videoModel, { first_frame_url: state.photoUrl,
      prompt: "Product shot of the exact granola jar in the reference. Static camera. A tiny playful nod in the first second, then settle. Keep the packaging, logo and Cyrillic label intact and legible. Preserve the original jar, background and lighting. No new text, no mouth, no face, no cuts.",
      resolution: "480p", ...(!useWan ? { aspect_ratio: "3:4" } : {}),
      duration: String(videoDuration) }, useWan ? "wan-video" : "video");
    await save({ videoTask, submittedModel: videoModel });
  }

  await save({ step: "video_result" });
  const video = await resultOf(state.videoTask!, "video");
  await save({ videoCost: video.cost });
  if ((video.cost ?? videoEstimateUsd) + 0.004 > maxUsd) throw new Error("voice_budget_exceeded");
  if (!state.speechTask) {
    await save({ step: "voice_submit" });
    await save({ speechTask: await startTask(speechModel, { text: line,
      voice: "Russian_BrightHeroine", speed: 1.12, emotion: "happy" }, "speech") });
  }
  await save({ step: "voice_result" });
  const speech = await resultOf(state.speechTask!, "speech");
  await save({ speechCost: speech.cost });
  await save({ step: "download_outputs" });
  const [videoBytes, speechBytes] = await Promise.all([
    externalFile(video.url, 35_000_000), externalFile(speech.url, 2_000_000)
  ]);
  await Bun.write(`${directory}/animation.mp4`, videoBytes);
  await Bun.write(`${directory}/voice.mp3`, speechBytes);
  await save({ step: "mux" });
  const mux = Bun.spawnSync([ffmpeg.path, "-nostdin", "-loglevel", "error", "-y",
    "-i", `${directory}/animation.mp4`, "-i", `${directory}/voice.mp3`,
    "-map", "0:v:0", "-map", "1:a:0", "-af", "apad", "-t", String(duration),
    "-c:v", "copy", "-c:a", "aac", "-movflags", "+faststart", `${directory}/pilot.pending.mp4`]);
  if (mux.exitCode !== 0) throw new Error("ffmpeg_mux_failed");
  await rename(`${directory}/pilot.pending.mp4`, output);
  await save({ status: "complete", step: undefined, photoUrl: undefined });
  console.info(JSON.stringify({ event: "take_pilot_complete", bytes: Bun.file(output).size,
    videoCost: state.videoCost, speechCost: state.speechCost }));
}

function authorized(req: Request) {
  const supplied = Buffer.from(req.headers.get("Authorization") || "");
  const desired = Buffer.from(`Bearer ${accessToken}`);
  return accessToken.length >= 32 && supplied.length === desired.length && timingSafeEqual(supplied, desired);
}

function status() {
  const { photoUrl, ...publicState } = state;
  return { ...publicState, duration, plannedUsd, maxUsd, videoModel, speechModel };
}

const deliveryPage = `<!doctype html><html lang="ru"><meta charset="utf-8">
<meta name="referrer" content="no-referrer"><title>TAKE — MP4</title>
<button id="download" type="button">Скачать MP4</button><output id="status" role="status"></output>
<script>
const token = location.hash.slice(1);
history.replaceState(null, "", location.pathname);
const button = document.getElementById("download");
const status = document.getElementById("status");
button.onclick = async () => {
  button.disabled = true;
  try {
    const response = await fetch("/delivery/file", { headers: { Authorization: "Bearer " + token }, cache: "no-store" });
    if (!response.ok) throw new Error(await response.text());
    const url = URL.createObjectURL(await response.blob());
    const link = document.createElement("a");
    link.href = url;
    link.download = "granola-hello-world.mp4";
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
    status.textContent = "MP4 получен";
  } catch (error) {
    status.textContent = error.message;
    button.disabled = false;
  }
};
</script></html>`;

function deliverable() {
  return new Response(Bun.file(output), { headers: { "Content-Type": "video/mp4",
    "Content-Disposition": 'attachment; filename="granola-hello-world.mp4"', "Cache-Control": "private, no-store" } });
}

let active: Promise<void> | undefined;
function start(input: string) {
  if (!active && state.status !== "complete") {
    active = run(input).catch(async (error: unknown) => {
      const message = error instanceof Error ? error.message : "unexpected_error";
      const name = error instanceof Error ? error.name : "Error";
      const transport = /^[a-zA-Z]+$/.test(name) ? name : "Error";
      const code = /^[a-zA-Z0-9_]+$/.test(message) ? message : transport;
      await save({ status: "error", error: code });
      console.info(JSON.stringify({ event: "take_pilot_error", code }));
    }).finally(() => { active = undefined; });
  }
}

const ready = Boolean(key && !key.startsWith("${{") && ffmpegReady && plannedUsd <= maxUsd);
Bun.serve({ port: Number(env.PORT || 8080), hostname: "0.0.0.0", async fetch(req: Request) {
  const path = new URL(req.url).pathname;
  if (path === "/healthz") return Response.json({ ready, mixConfigured: Boolean(key), ffmpegReady });
  if (path === "/delivery" && req.method === "GET") {
    return new Response(deliveryPage, { headers: { "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "private, no-store", "Referrer-Policy": "no-referrer" } });
  }
  if (path === "/delivery/file" && req.method === "GET") {
    const token = env.TAKE_DELIVERY_TOKEN || "";
    const expiration = Number(env.TAKE_DELIVERY_EXPIRES || 0);
    const sent = Buffer.from(req.headers.get("Authorization") || "");
    const expected = Buffer.from(`Bearer ${token}`);
    if (token.length < 32 || Date.now() >= expiration || sent.length !== expected.length ||
        !timingSafeEqual(sent, expected)) return new Response("Ссылка на скачивание недействительна", { status: 401 });
    if (state.status !== "complete") {
      const reference = state.videoTask ? "video submitted" : "video not yet recorded";
      let balance = "";
      if (state.error === "mixmedia_createTask_402_402") {
        const data = await mix("/user/balance").catch(() => null);
        if (data && /^\d+(?:\.\d+)?$/.test(String(data.balance))) balance = ` – balance USD ${data.balance}`;
      }
      const quote = state.requiredUsd ? ` – requested USD ${state.requiredUsd}` : "";
      const available = state.providerBalance ? ` – available at submit USD ${state.providerBalance}` : "";
      const reason = state.providerMessage ? ` – ${state.providerMessage}` : "";
      return new Response(`TAKE: ${state.status} – ${state.step || "ready"}${state.error ? ` (${state.error})` : ""} – ${reference}${balance}${quote}${available}${reason}`, { status: 409 });
    }
    return deliverable();
  }
  if (!authorized(req)) return new Response("Unauthorized", { status: 401 });
  if (path === "/v1/pilot" && req.method === "GET") return Response.json(status());
  if (path === "/v1/pilot" && req.method === "POST") {
    if (!ready) return Response.json({ error: "not_ready" }, { status: 503 });
    const body = await req.json().catch(() => null) as { dropboxUrl?: string } | null;
    if (!state.photoUrl && !state.videoTask && typeof body?.dropboxUrl !== "string") {
      return Response.json({ error: "dropbox_url_required" }, { status: 400 });
    }
    start(body?.dropboxUrl || "");
    return Response.json(status(), { status: 202 });
  }
  if (path === "/v1/pilot/result" && req.method === "GET" && state.status === "complete") {
    return deliverable();
  }
  return new Response("Not found", { status: 404 });
} });

if (ready && state.status === "running" && (state.videoTask || state.photoUrl)) start("");
if (state.status === "complete") console.info(JSON.stringify({ event: "take_pilot_restored", bytes: Bun.file(output).size,
  videoCost: state.videoCost, speechCost: state.speechCost }));
