import {approvals} from "./approvals";
import {speech} from "./speech";
import {connections} from "./connections";
import {permits,terms} from "./spending";
import {studio} from "./studio";
import ffmpeg from "@ffmpeg-installer/ffmpeg";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { createHash, timingSafeEqual } from "node:crypto";
import { Database } from "bun:sqlite";
import { createHistory, safeJobId } from "./history";
import { cabinet } from "./cabinet";
import { dropboxCallbackPath } from "./dropbox";
import { maxEditAudio, maxEditVideo, resultMetadata } from "./editor";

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

async function mix(path: string, body?: FormData | object, idempotencyKey?: string,
  onPaymentRequired: ((changes: Partial<State>) => Promise<void>) | null = save) {
  const headers = new Headers({ Authorization: `Bearer ${key}` });
  if (body && !(body instanceof FormData)) headers.set("Content-Type", "application/json");
  if (idempotencyKey) headers.set("Idempotency-Key", idempotencyKey);
  const res = await fetch(`${mediaApi}${path}`, { method: body ? "POST" : "GET", headers, redirect:"error",
    body: body instanceof FormData ? body : body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30000) });
  const endpoint = path.split("?")[0].split("/").at(-1);
  const result = await res.json().catch(() => null) as { code?: number; msg?: string; data?: any } | null;
  if (!result) throw new Error(`mixmedia_${endpoint}_nonjson_${res.status}`);
  if (onPaymentRequired && endpoint === "createTask" && (res.status === 402 || result.code === 402)) {
    const amount = (value: unknown) => /^\d+(?:\.\d+)?$/.test(String(value)) ? String(value) : undefined;
    const message = typeof result.msg === "string" ? result.msg
      .replace(/https?:\/\/\S+/g, "[URL]")
      .replace(/\b[A-Za-z0-9_=-]{24,}\b/g, "[redacted]").slice(0, 240) : undefined;
    await onPaymentRequired({ requiredUsd: amount(result.data?.required), providerBalance: amount(result.data?.balance), providerMessage: message });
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
      const reportedCost = data.costUsd ?? result.costUsd;
      const cost = typeof reportedCost === "number" ||
        (typeof reportedCost === "string" && /^\d+(\.\d+)?$/.test(reportedCost)) ? Number(reportedCost) : NaN;
      return { url: trustedUrl(result.resultUrls[0], "mixmedia.tech"),
        cost: Number.isFinite(cost) && cost >= 0 ? cost : undefined };
    }
    await Bun.sleep(4000);
  }
  throw new Error(`${kind}_provider_timeout`);
}

function imageForm(photo: Uint8Array) {
  const isPng = [...photo.subarray(0, 8)].join(",") === "137,80,78,71,13,10,26,10";
  const isJpeg = photo[0] === 255 && photo[1] === 216 && photo[2] === 255;
  if (!isPng && !isJpeg) throw new Error("expected_image");
  const kind = isPng ? "png" : "jpeg";
  const form = new FormData();
  form.set("file", new Blob([Uint8Array.from(photo)], { type: `image/${kind}` }), `granola.${kind}`);
  return form;
}

async function storeVideo(bytes: ArrayBuffer, outputPath: string) {
  const temporary = `${outputPath}.pending.mp4`;
  await Bun.write(temporary, bytes);
  const check = Bun.spawnSync([ffmpeg.path, "-nostdin", "-v", "error", "-i", temporary,
    "-map", "0:v:0", "-map", "0:a:0", "-f", "null", "-"]);
  if (check.exitCode !== 0) throw new Error("video_or_native_audio_missing");
  await rename(temporary, outputPath);
}

async function run(inputUrl: string) {
  if (!state.videoTask || !state.speechTask) throw Error("legacy_spend_disabled");
  const newSourceAfterRejection = Boolean(inputUrl && !state.videoTask && state.error === "mixmedia_createTask_402_402");
  await save({ status: "running", error: undefined,
    photoUrl: newSourceAfterRejection ? undefined : state.photoUrl });
  if (!state.videoTask) {
    if (!state.photoUrl) {
      await save({ step: "dropbox_source" });
      const host = new URL(inputUrl).hostname;
      const domain = host.endsWith(".dropboxusercontent.com") ? "dropboxusercontent.com" : "dropbox.com";
      const photo = new Uint8Array(await externalFile(trustedUrl(inputUrl, domain), 8_000_000));
      await save({ step: "mixmedia_upload" });
      const uploaded = await mix("/files/upload", imageForm(photo));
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
const jobVideoModel = "grok-imagine-1.5-lite";
const videoReady = Boolean(key && !key.startsWith("${{") && ffmpegReady);
const jobsDirectory = `${env.TAKE_DATA_DIR || "/data"}/video-jobs`;
await mkdir(jobsDirectory, { recursive: true, mode: 0o700 });
const jobs = new Database(`${jobsDirectory}/jobs.sqlite`, { create: true, strict: true });
jobs.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS jobs (
    id TEXT PRIMARY KEY,
    request_hash TEXT NOT NULL,
    status TEXT NOT NULL,
    source TEXT,
    photo BLOB,
    speech TEXT,
    prompt TEXT,
    budget REAL NOT NULL,
    quote REAL,
    cost REAL,
    task TEXT,
    error TEXT
  );
  CREATE UNIQUE INDEX IF NOT EXISTS one_active_job ON jobs ((1))
    WHERE status IN ('queued', 'submitting', 'running');
`);

type VideoJob = {
  id: string; request_hash: string; status: string; source: string | null;
  photo: Uint8Array | null;
  speech: string | null; prompt: string | null; budget: number;
  quote: number | null; cost: number | null; task: string | null; error: string | null;
};
const maxImageBytes = 8_000_000;
const byId = jobs.query<VideoJob, [string]>("SELECT * FROM jobs WHERE id = ?");
const activeJob = jobs.query<VideoJob, []>("SELECT * FROM jobs WHERE status IN ('queued', 'submitting', 'running')");
const guard = permits(jobs,env.TAKE_OWNER_PUBLIC_KEY);
const speechApi = speech({db:jobs, guard, ready:videoReady, mix, ffmpeg:ffmpeg.path, trustedUrl,
  publicKey:env.TAKE_OWNER_PUBLIC_KEY, account:env.MIXMEDIA_KEY_ALIAS || "mixmedia-main"});
const relay=approvals({db:jobs,account:env.MIXMEDIA_KEY_ALIAS || "mixmedia-main",key:env.TAKE_WORK_VERIFIER,
  ready:videoReady && accessToken.length>=32, videoQuote:quoteVideo,video:requestVideo,speech:speechApi.route,videoRead:readVideo});
const history = createHistory(jobs, jobsDirectory, ffmpeg.path, output, env);
history.importPilot(state);
const studioRoute = studio(jobs,history.dropbox);
const privateSources=connections(jobs,env.TAKE_DROPBOX_OAUTH_ORIGIN || (env.RAILWAY_PUBLIC_DOMAIN?"https://"+env.RAILWAY_PUBLIC_DOMAIN:""),accessToken);
const refreshSources=()=>privateSources.tick().catch(()=>console.warn("take_sources_locked"));
if(accessToken.length>=32){
  setInterval(refreshSources, 15*60000).unref();
  void refreshSources();
}

function readVideo(id:string,file:boolean){
    const job = byId.get(id);
    if (!job) return Response.json({ error: "video_not_found" }, { status: 404 });
    if (!file) return Response.json(videoStatus(job));
    if (job.status !== "complete") return Response.json(videoStatus(job), { status: 409 });
    return new Response(Bun.file(`${jobsDirectory}/${job.id}.mp4`), { headers: {
      "Content-Type": "video/mp4", "Content-Disposition": `attachment; filename="take-${job.id}.mp4"`,
      "Cache-Control": "private, no-store",
    } });
}
function videoStatus(job: VideoJob) {
  return { id: job.id, status: job.status, model: jobVideoModel, duration,
    maxUsd: job.budget, quotedUsd: job.quote, costUsd: job.cost, error: job.error };
}

function failVideo(id: string, status: "error" | "submission_unknown", error: string) {
  jobs.transaction(() => {
    jobs.run("UPDATE jobs SET status = ?, error = ?, source = NULL, photo = NULL, speech = NULL, prompt = NULL WHERE id = ?",
      [status, error, id]);
    history.videoFinished(id, status);
  })();
}

function dropboxUrl(input: string) {
  const url = new URL(input);
  const host = url.hostname;
  const domain = host === "dropboxusercontent.com" || host.endsWith(".dropboxusercontent.com")
    ? "dropboxusercontent.com" : "dropbox.com";
  return trustedUrl(input, domain);
}

async function downloadImage(input: string) {
  let url = dropboxUrl(input);
  const signal = AbortSignal.timeout(35_000);
  for (let hop = 0; hop < 5; hop++) {
    const res = await fetch(url, { redirect: "manual", signal });
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const next = res.headers.get("location");
      await res.body?.cancel();
      if (!next) break;
      url = dropboxUrl(new URL(next, url).href);
      continue;
    }
    if (!res.ok || !res.body || Number(res.headers.get("content-length")) > maxImageBytes) {
      await res.body?.cancel();
      break;
    }
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of res.body) {
      size += chunk.length;
      if (size > maxImageBytes) throw new Error("image_too_large");
      chunks.push(chunk);
    }
    return Buffer.concat(chunks, size);
  }
  throw new Error("dropbox_download_failed");
}

async function quoteVideo() {
  const query = new URLSearchParams({ model: jobVideoModel, resolution: "480p", duration: String(duration) });
  const response = await fetch(`https://api.mixmedia.tech/v1/pricing/calculate?${query}`, {
    signal: AbortSignal.timeout(12_000), redirect: "error",
  });
  const result = await response.json().catch(() => null) as {
    ok?: boolean; currency?: string; model?: string; output_seconds?: number; price_usd?: number;
  } | null;
  if (!response.ok || result?.ok !== true || result.currency !== "USD" || result.model !== jobVideoModel ||
      result.output_seconds !== duration || typeof result.price_usd !== "number" ||
      !Number.isFinite(result.price_usd) || result.price_usd <= 0) throw new Error("quote_unavailable");
  return result.price_usd;
}

function quoteWithReserve(quote: number) {
  return (Math.ceil(quote * 1000) + 13) / 1000;
}

function videoPrompt(speech: string, prompt: string | null, mode: "append" | "replace") {
  // Existing clients can still append visual directions to the pilot defaults.
  const direction = mode === "replace" && prompt ? [prompt] : [
    "Keep the exact jar front-facing and still, with a locked camera and the entire label and logo visible.",
    "Add a small cartoon mouth below the label. Only the mouth moves, synchronized to the spoken syllables.",
  ];
  const ending = mode === "replace" && prompt ? [] : [prompt];
  return [...direction,
    `The jar speaks this exact line in Russian: «${speech}». No captions, other voices, music or camera movement.`,
    ...ending,
  ].filter(Boolean).join(" ");
}

async function runVideoJob(job: VideoJob) {
  try {
    let task = job.task;
    if (!task) {
      history.phase(job.id, "quoting");
      const quote = await quoteVideo();
      jobs.run("UPDATE jobs SET quote = ? WHERE id = ?", [quote, job.id]);
      history.videoQuote(job.id, quoteWithReserve(quote));
      // Preserve the existing allowance for native audio in the spending check.
      if (Math.ceil(quote * 1000) + 13 > Math.floor(job.budget * 1000)) throw new Error("over_budget");
      const photo = job.photo ?? (history.dropbox.validPath(job.source)
        ? await history.dropbox.download(job.source, maxImageBytes) : await downloadImage(job.source!));
      const form = imageForm(photo);
      guard.advance(job.id,"reserved",quote);
      history.phase(job.id, "uploading_photo");
      let uploaded;
      try {
        uploaded = await mix("/files/upload", form, "take-photo-" + job.id);
      } catch (error) {
        const code = error instanceof Error ? error.message : "";
        if (/^mixmedia_upload_(400|401|402|403|413|422)_/.test(code)) throw error;
        failVideo(job.id, "submission_unknown", "photo_upload_acceptance_unknown");
        return;
      }
      history.charge(job.id, "photo_upload", uploaded.costUsd);
      if (!/^\d+(?:\.\d{1,6})?$/.test(String(uploaded.costUsd)) || Number(uploaded.costUsd)>0.013)
        throw Error("upload_charge_needs_review");
      guard.advance(job.id,"upload",quote);
      const photoUrl = trustedUrl(uploaded.url, "mixmedia.tech").href;
      const prompt = history.sentPrompt(job.id) ?? videoPrompt(job.speech!, job.prompt, "append");
      jobs.run("UPDATE jobs SET status = 'submitting' WHERE id = ?", [job.id]);
      history.markPromptSent(job.id, prompt);
      let submitted;
      try {
        const providerKey = `take-video-${job.id}`;
        submitted = await mix("/jobs/createTask", { model: jobVideoModel, input: {
          image_urls: [photoUrl], prompt, resolution: "480p", aspect_ratio: "3:4", duration: String(duration),
        } }, providerKey, null);
      } catch (error) {
        if (error instanceof Error && /^(mixmedia_createTask_402_402|mixmedia_createTask_400_400)$/.test(error.message)) {
          failVideo(job.id, "error", error.message);
        } else {
          failVideo(job.id, "submission_unknown", "provider_acceptance_unknown");
        }
        return;
      }
      if (typeof submitted.taskId !== "string" || !submitted.taskId) {
        failVideo(job.id, "submission_unknown", "provider_acceptance_unknown");
        return;
      }
      task = submitted.taskId;
      jobs.run("UPDATE jobs SET status = 'running', task = ?, source = NULL, photo = NULL, speech = NULL, prompt = NULL WHERE id = ?",
        [task, job.id]);
    }
    history.phase(job.id, "waiting_for_video");
    const video = await resultOf(task!, "video");
    jobs.run("UPDATE jobs SET cost = ? WHERE id = ?", [video.cost ?? null, job.id]);
    history.charge(job.id, "provider_total", video.cost);
    history.phase(job.id, "saving_result");
    await storeVideo(await externalFile(video.url, 35_000_000), `${jobsDirectory}/${job.id}.mp4`);
    const metadata = await resultMetadata(ffmpeg.path, jobsDirectory, job.id + ".mp4").catch(() => null);
    if (metadata) history.describeOutput(job.id, metadata);
    jobs.transaction(() => {
      jobs.run("UPDATE jobs SET status = 'complete' WHERE id = ?", [job.id]);
      history.videoFinished(job.id, "complete");
    })();
  } catch (error) {
    const response = error instanceof Error ? error.message : "";
    failVideo(job.id, "error", /^[a-z0-9_]{1,80}$/.test(response) ? response : "video_job_failed");
  }
}

async function requestVideo(req: Request, delegated?: Parameters<typeof guard.reserve>[1]) {
  const multipart = req.headers.get("content-type")?.startsWith("multipart/form-data");
  const form = multipart ? await req.formData().catch(() => null) : null;
  const body = (form ? Object.fromEntries(form) : await req.json().catch(() => null)) as Record<string, unknown> | null;
  const { id, dropboxUrl: source, sourcePath = null, photo, speech, prompt = "", promptMode = "append",
    brief = null, parentId = null, maxUsd: inputBudget } = body ?? {};
  const budget = multipart && typeof inputBudget === "string" ? Number(inputBudget) : inputBudget;
  const image = multipart && photo instanceof File ? photo : null;
  const sourceUrl = typeof source === "string" ? source : null;
  if (typeof id !== "string" || !safeJobId.test(id) || [sourceUrl, image, sourcePath].filter(Boolean).length !== 1 ||
      (sourcePath !== null && !history.dropbox.validPath(sourcePath)) ||
      (brief !== null && (typeof brief !== "string" || brief.length > 5000)) ||
      (parentId !== null && (typeof parentId !== "string" || !history.exists(parentId) || id === parentId)) ||
      (sourceUrl && sourceUrl.length > 4096) || (image && (image.size === 0 || image.size > maxImageBytes)) ||
      typeof speech !== "string" || !speech.trim() || speech.length > 120 ||
      (promptMode !== "append" && promptMode !== "replace") ||
      typeof prompt !== "string" || prompt.length > 600 ||
      typeof budget !== "number" || !Number.isFinite(budget) || budget <= 0 || budget > maxUsd) {
    return Response.json({ error: "invalid_video_request" }, { status: 400 });
  }
  try {
    if (sourceUrl) dropboxUrl(sourceUrl);
  } catch {
    return Response.json({ error: "invalid_dropbox_url" }, { status: 400 });
  }
  const bytes = image ? new Uint8Array(await image.arrayBuffer()) : null;
  let extension: string | null = null;
  if (bytes) {
    try {
      extension = (imageForm(bytes).get("file") as File).name.split(".").at(-1)!;
    } catch {
      return Response.json({ error: "expected_image" }, { status: 400 });
    }
  }
  const inputKey = [sourceUrl, speech.trim(), prompt.trim(), budget];
  if (sourcePath || brief !== null || parentId || promptMode !== "append") {
    inputKey.push(JSON.stringify([sourcePath, brief, parentId, promptMode]));
  }
  const hash = createHash("sha256")
    .update(JSON.stringify(inputKey))
    .update(bytes ?? "").digest("hex");
  const existing = byId.get(id);
  if (existing) {
    return existing.request_hash === hash ? Response.json(videoStatus(existing)) :
      Response.json({ error: "video_id_conflict" }, { status: 409 });
  }
  // External URLs can change after approval. Sign the actual uploaded bytes.
  const expected=terms(id,hash,env.MIXMEDIA_KEY_ALIAS || "mixmedia-main",budget*1e6);
  if(delegated && !guard.matches(delegated,expected)) return Response.json({error:"terms_changed"},{status:409});
  const permit = bytes && (delegated ?? guard.read(body?.permit,expected));
  if(!permit) return Response.json({error:"signed_spend_permit_required",requestHash:hash},{status:403});
  if (history.exists(id)) return Response.json({ error: "video_id_conflict" }, { status: 409 });
  if (sourcePath && !history.dropbox.configured) return Response.json({ error: "dropbox_not_configured" }, { status: 503 });
  if (!videoReady) return Response.json({ error: "not_ready" }, { status: 503 });
  if (active || activeJob.get()) return Response.json({ error: "another_video_in_progress" }, { status: 409 });
  try {
    history.saveVideoInput(id, bytes, extension);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      return Response.json({ error: "job_input_in_progress" }, { status: 409 });
    }
    throw error;
  }
  try { jobs.transaction(() => {
    guard.reserve(id,permit);
    history.addVideo({ id, parentId, brief, prompt: videoPrompt(speech.trim(), prompt.trim(), promptMode), budget,
      sourcePath, extension, settings: { speech: speech.trim(), aspectRatio: "3:4", resolution: "480p", durationSec: duration } });
    jobs.run("INSERT INTO jobs (id, request_hash, status, source, photo, speech, prompt, budget) VALUES (?, ?, 'queued', ?, ?, ?, ?, ?)",
      [id, hash, sourcePath ?? sourceUrl, bytes, speech.trim(), prompt.trim(), budget]);
  })(); } catch {return Response.json({error:"reservation_conflict"},{status:409})}
  const job = byId.get(id)!;
  void runVideoJob(job);
  return Response.json(videoStatus(job), { status: 202, headers: { Location: `/v1/videos/${id}` } });
}

Bun.serve({ port: Number(env.PORT || 8080), hostname: "0.0.0.0",
    maxRequestBodySize: maxEditVideo + maxEditAudio + 64 * 1024, async fetch(req: Request, server) {
  const url = new URL(req.url);
  const path = url.pathname;
  if(path.startsWith("/v1/sources/") && authorized(req)) server.timeout(req,180);
  const sourcesResponse=await privateSources.route(req,url,authorized(req));
  if(sourcesResponse)return sourcesResponse;
  if (path === dropboxCallbackPath && req.method === "GET") return history.dropbox.finishOAuth(url, history.resume);
  if (path === "/v1/confirmations") {
    server.timeout(req,60);
    try {
      const result=await relay.route(req);
      result.headers.set("Cache-Control","private, no-store");
      return result;
    } catch {return Response.json({error:"check_status_before_retry"},{status:503});}
  }
  if (path === "/healthz") return Response.json({ ready, mixConfigured: Boolean(key), ffmpegReady, videoJobs: true, speechJobs:true, speechReady:(speechApi.enabled && accessToken.length>=32)||relay.enabled(),workApprovals:relay.enabled() });
  if (path === "/duet" && req.method === "GET") {
    return new Response(Bun.file("duet.html"), { headers: {
      "Content-Type": "text/html; charset=utf-8", "Cache-Control": "private, no-store",
      "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff",
      "Permissions-Policy": "camera=(self), microphone=(self)",
      "Content-Security-Policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src blob: data:; media-src blob: data:; connect-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"
    }});
  }
  if (path === "/studio" && req.method==="GET") return new Response(Bun.file("studio.html"), {headers:{
    "Content-Type":"text/html; charset=utf-8","Cache-Control":"no-store","Referrer-Policy":"no-referrer",
    "Content-Security-Policy":"default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src blob: data:; media-src blob: data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action https://github.com"
  }});
  if (path === "/" && req.method === "GET") return cabinet();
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
  if(path==="/v1/speech" || path.startsWith("/v1/speech/")) return speechApi.route(req,url);
  if(path.startsWith("/v1/studio/")) return studioRoute(req,url);
  if (path === "/v1/integrations/dropbox/connect" && req.method === "POST") return history.dropbox.startOAuth();
  if (path === "/v1/video-quote" && req.method === "GET") {
    if (!videoReady) return Response.json({ error: "not_ready" }, { status: 503 });
    try {
      const providerUsd = await quoteVideo();
      return Response.json({ model: jobVideoModel, providerUsd, quoteUsd: quoteWithReserve(providerUsd),
        durationSec: duration, resolution: "480p" }, { headers: { "Cache-Control": "private, no-store" } });
    } catch {
      return Response.json({ error: "quote_unavailable" }, { status: 503 });
    }
  }
  const historyResponse = await history.route(req, url);
  if (historyResponse) {
    historyResponse.headers.set("Cache-Control", "private, no-store");
    return historyResponse;
  }
  if (path === "/v1/videos" && req.method === "POST") return requestVideo(req);
  const videoRoute = /^\/v1\/videos\/([^/]+)(\/result)?$/.exec(path);
  if (videoRoute && safeJobId.test(videoRoute[1]) && req.method === "GET") {
    return readVideo(videoRoute[1],!!videoRoute[2]);
  }
  if (path === "/v1/pilot" && req.method === "GET") return Response.json(status());
  if (path === "/v1/pilot" && req.method === "POST") {
    if (!state.videoTask || !state.speechTask) return Response.json({error:"legacy_spend_disabled"},{status:403});
    if (!ready) return Response.json({ error: "not_ready" }, { status: 503 });
    const body = await req.json().catch(() => null) as { dropboxUrl?: string } | null;
    if (!state.photoUrl && !state.videoTask && typeof body?.dropboxUrl !== "string") {
      return Response.json({ error: "dropbox_url_required" }, { status: 400 });
    }
    if (activeJob.get()) return Response.json({ error: "another_video_in_progress" }, { status: 409 });
    start(body?.dropboxUrl || "");
    return Response.json(status(), { status: 202 });
  }
  if (path === "/v1/pilot/result" && req.method === "GET" && state.status === "complete") {
    return deliverable();
  }
  return new Response("Not found", { status: 404 });
} });

for (const previous of jobs.query<{ id: string; status: string }, []>(`
  SELECT j.id, j.status FROM jobs j LEFT JOIN history h ON j.id = h.id
  WHERE j.status = 'submitting' OR (j.status = 'queued' AND h.phase = 'uploading_photo')`).all()) {
  failVideo(previous.id, "submission_unknown",
    previous.status === "submitting" ? "provider_acceptance_unknown" : "photo_upload_acceptance_unknown");
}
history.resume();
const pendingVideo = activeJob.get();
if (pendingVideo && !pendingVideo.task) failVideo(pendingVideo.id,"submission_unknown","restart_needs_review");
else if (videoReady && pendingVideo?.task) void runVideoJob(pendingVideo);
else if (ready && state.status === "running" && state.videoTask && state.speechTask) start("");
if (state.status === "complete") console.info(JSON.stringify({ event: "take_pilot_restored", bytes: Bun.file(output).size,
  videoCost: state.videoCost, speechCost: state.speechCost }));
