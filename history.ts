import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import { createDropbox } from "./dropbox";
import { mediaExtension, maxEditAudio, maxEditVideo, parseEditSettings, renderEdit, type EditSettings } from "./editor";

export const safeJobId = /^[a-zA-Z0-9][a-zA-Z0-9_-]{7,63}$/;
const ratings = ["satisfied", "partly", "unsatisfied"] as const;
const now = () => new Date().toISOString();
const fail = (error: string, status: number) => Response.json({ error }, { status });
const codeOf = (error: unknown, fallback: string) =>
  error instanceof Error && /^[a-z0-9_]{1,80}$/.test(error.message) ? error.message : fallback;
const dollars = (amount: number | null) => amount === null ? null : amount / 1_000_000;

export function micros(value: unknown) {
  const amount = typeof value === "number" ? value :
    typeof value === "string" && /^\d+(\.\d+)?$/.test(value) ? Number(value) : NaN;
  return Number.isFinite(amount) && amount >= 0 && Number.isSafeInteger(Math.round(amount * 1_000_000))
    ? Math.round(amount * 1_000_000) : null;
}

type Entry = {
  id: string; kind: "video" | "edit" | "pilot"; parent_id: string | null; request_hash: string | null;
  brief: string | null; prompt: string | null; prompt_sent: number; settings: string | null; result_info: string | null;
  provider: string; model: string;
  key_alias: string | null; budget_micros: number | null; quote_micros: number | null; actual_micros: number | null;
  parts: string | null; created_at: string | null; finished_at: string | null; phase: string | null;
  status: string; error: string | null; source_path: string | null; audio_path: string | null;
  source_extension: string | null; audio_extension: string | null; source_uploaded: number; audio_uploaded: number;
  rating: string | null; feedback: string | null; delivery: string; result_path: string | null;
  delivery_error: string | null; original_error: string | null; live_status: string | null; live_error: string | null;
  live_budget: number | null; live_quote: number | null; live_actual: number | null;
};

export function createHistory(db: Database, directory: string, binary: string, legacyOutput: string, env: typeof Bun.env) {
  const dropbox = createDropbox(env, directory);
  const configuredAlias = env.MIXMEDIA_KEY_ALIAS || "mixmedia-main";
  const keyAlias = /^[a-zA-Z0-9_-]{1,40}$/.test(configuredAlias) ? configuredAlias : "mixmedia-main";
  db.exec(`
    CREATE TABLE IF NOT EXISTS history (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      parent_id TEXT REFERENCES history(id),
      request_hash TEXT,
      brief TEXT,
      prompt TEXT,
      prompt_sent INTEGER NOT NULL DEFAULT 0,
      settings TEXT,
      result_info TEXT,
      provider TEXT NOT NULL,
      model TEXT NOT NULL,
      key_alias TEXT,
      budget_micros INTEGER,
      quote_micros INTEGER,
      actual_micros INTEGER,
      parts TEXT,
      created_at TEXT,
      finished_at TEXT,
      phase TEXT,
      status TEXT NOT NULL,
      error TEXT,
      source_path TEXT,
      audio_path TEXT,
      source_extension TEXT,
      audio_extension TEXT,
      source_uploaded INTEGER NOT NULL DEFAULT 0,
      audio_uploaded INTEGER NOT NULL DEFAULT 0,
      rating TEXT,
      feedback TEXT,
      delivery TEXT NOT NULL DEFAULT 'none',
      result_path TEXT,
      delivery_error TEXT,
      original_error TEXT
    );
    CREATE INDEX IF NOT EXISTS history_by_date ON history(created_at DESC);
    INSERT OR IGNORE INTO history (id, kind, provider, model, status)
      SELECT id, 'video', 'MixMedia', 'grok-imagine-1.5-lite', status FROM jobs;
  `);
  const joined = `SELECT h.*, j.status AS live_status, j.error AS live_error, j.budget AS live_budget,
    j.quote AS live_quote, j.cost AS live_actual
    FROM history h LEFT JOIN jobs j ON h.kind = 'video' AND h.id = j.id`;
  const get = (id: string) => db.query<Entry, [string]>(joined + " WHERE h.id = ?").get(id);
  const workdir = (id: string) => directory + "/" + id;
  const resultFile = (entry: Entry) => Bun.file(entry.kind === "pilot" ? legacyOutput : directory + "/" + entry.id + ".mp4");

  const publicEntry = (entry: Entry) => ({
    id: entry.id, kind: entry.kind, parentId: entry.parent_id, brief: entry.brief,
    prompt: entry.prompt_sent ? entry.prompt : null, plannedPrompt: entry.prompt_sent ? null : entry.prompt,
    settings: entry.settings ? JSON.parse(entry.settings) : null,
    resultInfo: entry.result_info ? JSON.parse(entry.result_info) : null,
    provider: entry.provider, model: entry.model, keyAlias: entry.key_alias,
    budgetUsd: dollars(entry.budget_micros ?? micros(entry.live_budget)),
    quoteUsd: dollars(entry.quote_micros ?? micros(entry.live_quote)),
    actualUsd: dollars(entry.actual_micros ?? micros(entry.live_actual)),
    charges: entry.parts ? JSON.parse(entry.parts) : null,
    createdAt: entry.created_at, finishedAt: entry.finished_at, phase: entry.phase,
    status: entry.live_status ?? entry.status, error: entry.live_error ?? entry.error,
    sourcePath: dropbox.journalPath(entry.source_path), audioPath: dropbox.journalPath(entry.audio_path),
    rating: entry.rating, comment: entry.feedback,
    delivery: entry.delivery, resultPath: dropbox.journalPath(entry.result_path), deliveryError: entry.delivery_error, originalError: entry.original_error,
    resultUrl: (entry.live_status ?? entry.status) === "complete" ? "/v1/jobs/" + entry.id + "/result" : null,
  });

  function phase(id: string, step: string) {
    db.run("UPDATE history SET phase = ? WHERE id = ?", [step, id]);
  }

  function videoQuote(id: string, amount: number) {
    db.run("UPDATE history SET quote_micros = ? WHERE id = ?", [micros(amount), id]);
  }

  function markPromptSent(id: string, prompt: string) {
    db.run("UPDATE history SET prompt = ?, prompt_sent = 1, phase = 'submitting_video' WHERE id = ?", [prompt, id]);
  }

  function describeOutput(id: string, metadata: object) {
    db.run("UPDATE history SET result_info = ? WHERE id = ?", [JSON.stringify(metadata), id]);
  }

  function charge(id: string, step: "photo_upload" | "provider_total", amount: unknown) {
    const item = get(id);
    if (!item) return;
    const value = micros(amount);
    if (value === null) return;
    const charges = item.parts ? JSON.parse(item.parts) : {};
    charges[step] = { provider: "MixMedia", model: item.model, keyAlias: item.key_alias, amountUsd: dollars(value) };
    db.run("UPDATE history SET parts = ?, actual_micros = COALESCE(?, actual_micros) WHERE id = ?",
      [JSON.stringify(charges), step === "provider_total" ? value : null, id]);
  }

  function videoFinished(id: string, status: string) {
    const needsDelivery = status === "complete";
    db.run("UPDATE history SET phase = ?, finished_at = ?, delivery = ? WHERE id = ?",
      [status, now(), needsDelivery ? (dropbox.configured ? "queued" : "not_configured") : "none", id]);
    if (needsDelivery) queueMicrotask(schedule);
  }

  function saveVideoInput(id: string, bytes: Uint8Array | null, extension: string | null) {
    if (!bytes || !extension) return;
    const dir = workdir(id);
    mkdirSync(dir, { mode: 0o700 });
    writeFileSync(dir + "/source." + extension, bytes, { mode: 0o600 });
  }

  function addVideo(input: { id: string; parentId: string | null; brief: string | null; prompt: string;
      settings: object; budget: number; sourcePath: string | null; extension: string | null }) {
    db.run(`INSERT INTO history (id, kind, parent_id, brief, prompt, settings, provider, model, key_alias,
      budget_micros, created_at, phase, status, source_path, source_extension, source_uploaded)
      VALUES (?, 'video', ?, ?, ?, ?, 'MixMedia', 'grok-imagine-1.5-lite', ?, ?, ?, 'queued', 'queued', ?, ?, ?)`,
      [input.id, input.parentId, input.brief, input.prompt, JSON.stringify(input.settings), keyAlias,
        micros(input.budget), now(), input.sourcePath, input.extension, input.extension ? 1 : 0]);
  }

  function importPilot(state: { status: string; submittedModel?: string; videoCost?: number; speechCost?: number }) {
    if (state.status !== "complete") return;
    const video = micros(state.videoCost);
    const speech = micros(state.speechCost);
    const total = video !== null && speech !== null ? video + speech : null;
    const charges = { video: { provider: "MixMedia", model: state.submittedModel ?? null, amountUsd: dollars(video) },
      voice: { provider: "MixMedia", model: "minimax-speech-2.8-hd", amountUsd: dollars(speech) } };
    db.run(`INSERT OR IGNORE INTO history (id, kind, provider, model, status, actual_micros, parts)
      VALUES ('legacy-pilot-v1', 'pilot', 'MixMedia', ?, 'complete', ?, ?)`,
      [state.submittedModel ?? "Неизвестно", total, JSON.stringify(charges)]);
  }

  async function editRequest(req: Request) {
    const multipart = req.headers.get("content-type")?.startsWith("multipart/form-data");
    const body = (multipart ? await req.formData().then(form => Object.fromEntries(form)).catch(() => null)
      : await req.json().catch(() => null)) as Record<string, unknown> | null;
    const { id, brief = null, parentId = null, sourcePath = null, audioPath = null } = body ?? {};
    const video = body?.video instanceof File ? body.video : null;
    const audio = body?.audio instanceof File ? body.audio : null;
    const settings = body && parseEditSettings(body);
    const videoExt = mediaExtension(video?.name ?? String(sourcePath ?? ""), "video");
    const audioExt = mediaExtension(audio?.name ?? String(audioPath ?? ""), "audio");
    if (typeof id !== "string" || !safeJobId.test(id) || !settings ||
        (brief !== null && (typeof brief !== "string" || brief.length > 5000)) ||
        (parentId !== null && (typeof parentId !== "string" || !get(parentId))) ||
        Boolean(video) === Boolean(sourcePath) || !videoExt ||
        (sourcePath !== null && !dropbox.validPath(sourcePath)) || (audioPath !== null && !dropbox.validPath(audioPath)) ||
        (settings.audioMode === "keep" ? Boolean(audio || audioPath) : Boolean(audio) === Boolean(audioPath) || !audioExt) ||
        (video && (!video.size || video.size > maxEditVideo)) || (audio && (!audio.size || audio.size > maxEditAudio))) {
      return fail("invalid_edit_request", 400);
    }
    if ((sourcePath || audioPath) && !dropbox.configured) return fail("dropbox_not_configured", 503);
    const videoBytes = video ? new Uint8Array(await video.arrayBuffer()) : null;
    const audioBytes = audio ? new Uint8Array(await audio.arrayBuffer()) : null;
    const hashOf = (value: Uint8Array | null) => value ? createHash("sha256").update(value).digest("hex") : null;
    const hash = createHash("sha256").update(JSON.stringify([parentId, brief, sourcePath, audioPath, settings,
      videoExt, audioExt, hashOf(videoBytes), hashOf(audioBytes)])).digest("hex");
    const existing = get(id);
    if (existing) return existing.request_hash === hash ? Response.json(publicEntry(existing)) : fail("job_id_conflict", 409);
    if (db.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM history WHERE kind = 'edit' AND status IN ('queued','running')").get()!.count >= 6) {
      return fail("edit_queue_full", 429);
    }
    const dir = workdir(id);
    // The directory itself claims the ID before subsequent asynchronous writes.
    try {
      await mkdir(dir, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return fail("job_input_in_progress", 409);
      throw error;
    }
    try {
      if (videoBytes) await Bun.write(dir + "/source." + videoExt, videoBytes);
      if (audioBytes) await Bun.write(dir + "/sound." + audioExt, audioBytes);
      db.run(`INSERT INTO history (id, kind, parent_id, request_hash, brief, settings, provider, model,
        budget_micros, quote_micros, actual_micros, created_at, phase, status, source_path, audio_path,
        source_extension, audio_extension, source_uploaded, audio_uploaded)
        VALUES (?, 'edit', ?, ?, ?, ?, 'Railway', 'FFmpeg', 0, 0, 0, ?, 'queued', 'queued', ?, ?, ?, ?, ?, ?)`,
        [id, parentId, hash, brief, JSON.stringify(settings), now(), sourcePath, audioPath, videoExt, audioExt,
          video ? 1 : 0, audio ? 1 : 0]);
    } catch (error) {
      await rm(dir, { recursive: true, force: true });
      throw error;
    }
    schedule();
    return Response.json(publicEntry(get(id)!), { status: 202, headers: { Location: "/v1/jobs/" + id } });
  }

  async function render(entry: Entry) {
    db.run("UPDATE history SET status = 'running', phase = 'reading_source' WHERE id = ?", [entry.id]);
    const dir = workdir(entry.id);
    try {
      if (entry.source_path && !entry.source_uploaded) {
        const bytes = await dropbox.download(entry.source_path, maxEditVideo);
        await Bun.write(dir + "/source." + entry.source_extension, bytes);
      }
      if (entry.audio_path && !entry.audio_uploaded) {
        const bytes = await dropbox.download(entry.audio_path, maxEditAudio);
        await Bun.write(dir + "/sound." + entry.audio_extension, bytes);
      }
      phase(entry.id, "rendering");
      const metadata = await renderEdit(binary, dir, entry.source_extension!, entry.audio_extension, JSON.parse(entry.settings!) as EditSettings);
      await rename(dir + "/result.mp4", directory + "/" + entry.id + ".mp4");
      db.run("UPDATE history SET status = 'complete', phase = 'complete', finished_at = ?, delivery = ?, result_info = ? WHERE id = ?",
        [now(), dropbox.configured ? "queued" : "not_configured", JSON.stringify(metadata), entry.id]);
      if (!entry.source_uploaded && !entry.audio_uploaded) await rm(dir, { recursive: true, force: true });
    } catch (error) {
      db.run("UPDATE history SET status = 'error', phase = 'error', finished_at = ?, error = ? WHERE id = ?",
        [now(), codeOf(error, "edit_failed"), entry.id]);
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }

  async function deliver(entry: Entry) {
    db.run("UPDATE history SET delivery = 'uploading', delivery_error = NULL WHERE id = ?", [entry.id]);
    if (entry.source_uploaded || entry.audio_uploaded) {
      try {
        const dir = workdir(entry.id);
        if (entry.source_uploaded && !entry.source_path) {
          const extension = entry.source_extension!;
          const file = Bun.file(dir + "/source." + extension);
          if (!await file.exists()) throw new Error("local_original_missing");
          const path = await dropbox.upload(dropbox.originals, entry.id + "-source." + extension, file);
          db.run("UPDATE history SET source_path = ? WHERE id = ?", [path, entry.id]);
        }
        if (entry.audio_uploaded && !entry.audio_path) {
          const extension = entry.audio_extension!;
          const file = Bun.file(dir + "/sound." + extension);
          if (!await file.exists()) throw new Error("local_original_missing");
          const path = await dropbox.upload(dropbox.originals, entry.id + "-audio." + extension, file);
          db.run("UPDATE history SET audio_path = ? WHERE id = ?", [path, entry.id]);
        }
        db.run("UPDATE history SET original_error = NULL WHERE id = ?", [entry.id]);
        await rm(dir, { recursive: true, force: true });
      } catch (error) {
        db.run("UPDATE history SET original_error = ? WHERE id = ?", [codeOf(error, "dropbox_original_failed"), entry.id]);
      }
    }
    try {
      const file = resultFile(entry);
      if (!await file.exists()) throw new Error("local_result_missing");
      const path = await dropbox.upload(dropbox.results, entry.id + ".mp4", file);
      db.run("UPDATE history SET delivery = 'delivered', result_path = ? WHERE id = ?", [path, entry.id]);
    } catch (error) {
      db.run("UPDATE history SET delivery = 'error', delivery_error = ? WHERE id = ?",
        [codeOf(error, "dropbox_delivery_failed"), entry.id]);
    }
  }

  let editing = false;
  let delivering = false;
  function schedule() {
    if (!editing) {
      const next = db.query<Entry, []>(joined + " WHERE h.kind = 'edit' AND h.status = 'queued' ORDER BY h.created_at LIMIT 1").get();
      if (next) {
        editing = true;
        void render(next).finally(() => { editing = false; schedule(); });
      }
    }
    if (dropbox.configured && !delivering) {
      const next = db.query<Entry, []>(joined + " WHERE h.delivery = 'queued' ORDER BY h.created_at LIMIT 1").get();
      if (next) {
        delivering = true;
        void deliver(next).finally(() => { delivering = false; schedule(); });
      }
    }
  }

  function resume() {
    db.run("UPDATE history SET status = 'queued', phase = 'queued' WHERE kind = 'edit' AND status = 'running'");
    db.run("UPDATE history SET delivery = ? WHERE delivery IN ('uploading', 'queued', 'not_configured')",
      [dropbox.configured ? "queued" : "not_configured"]);
    schedule();
  }

  db.function("take_casefold", (value: string) => value.toLocaleLowerCase("ru"));

  function list(params: URLSearchParams) {
    const filters: string[] = [];
    const values: Array<string | number> = [];
    const filter = (clause: string, value: string | number) => { filters.push(clause); values.push(value); };
    if (params.get("status")) filter("COALESCE(j.status, h.status) = ?", params.get("status")!);
    if (params.get("provider")) filter("h.provider = ?", params.get("provider")!);
    if (params.get("model")) filter("h.model = ?", params.get("model")!);
    if (params.get("rating")) filter("COALESCE(h.rating, 'unrated') = ?", params.get("rating")!);
    for (const name of ["from", "to"]) {
      const date = params.get(name);
      if (!date) continue;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(Date.parse(date))) return fail("invalid_date_filter", 400);
      filter("date(h.created_at, '+3 hours') " + (name === "from" ? ">=" : "<=") + " ?", date);
    }
    const q = params.get("q")?.trim().slice(0, 150).toLocaleLowerCase("ru");
    if (q) {
      filter("instr(take_casefold(COALESCE(h.brief, '') || ' ' || COALESCE(h.prompt, '') || ' ' || h.id), ?) > 0", q);
    }
    const conditions = filters.length ? " WHERE " + filters.join(" AND ") : "";
    const offset = Math.max(0, parseInt(params.get("offset") || "0", 10) || 0);
    const summary = db.query<{ total: number; spent: number }, (string | number)[]>(`SELECT COUNT(*) AS total,
      COALESCE(SUM(COALESCE(h.actual_micros, ROUND(j.cost * 1000000),
        ROUND(json_extract(h.parts, '$.photo_upload.amountUsd') * 1000000))), 0) AS spent
      FROM history h LEFT JOIN jobs j ON h.kind = 'video' AND h.id = j.id` + conditions).get(...values)!;
    const rows = db.query<Entry, (string | number)[]>(joined + conditions +
      " ORDER BY h.created_at DESC NULLS LAST, h.id DESC LIMIT 50 OFFSET ?").all(...values, offset);
    return Response.json({ items: rows.map(publicEntry), total: summary.total, confirmedSpendUsd: dollars(summary.spent),
      nextOffset: offset + rows.length < summary.total ? offset + rows.length : null,
      dropboxConfigured: dropbox.configured, dropboxRoot: dropbox.root });
  }

  async function route(req: Request, url: URL) {
    const path = url.pathname;
    if (path === "/v1/jobs" && req.method === "GET") return list(url.searchParams);
    if (path === "/v1/edits" && req.method === "POST") return editRequest(req);
    const match = /^\/v1\/jobs\/([a-zA-Z0-9_-]+)(?:\/(result|rating|delivery|legacy))?$/.exec(path);
    if (!match || !safeJobId.test(match[1])) return null;
    const entry = get(match[1]);
    if (!entry) return fail("job_not_found", 404);
    if (!match[2] && req.method === "GET") return Response.json(publicEntry(entry));
    if (match[2] === "result" && req.method === "GET") {
      if ((entry.live_status ?? entry.status) !== "complete") return fail("result_not_ready", 409);
      const file = resultFile(entry);
      if (!await file.exists()) return fail("result_not_found", 404);
      return new Response(file, { headers: { "Content-Type": "video/mp4", "Content-Disposition": "attachment; filename=take-" +
        entry.id + ".mp4", "Cache-Control": "private, no-store" } });
    }
    if (match[2] === "rating" && req.method === "PUT") {
      const body = await req.json().catch(() => null) as { rating?: string | null; comment?: string } | null;
      if (!body || (body.rating !== null && !(ratings as readonly string[]).includes(body.rating ?? "")) ||
          (body.comment !== undefined && (typeof body.comment !== "string" || body.comment.length > 2000))) {
        return fail("invalid_rating", 400);
      }
      db.run("UPDATE history SET rating = ?, feedback = ? WHERE id = ?", [body.rating ?? null, body.comment ?? null, entry.id]);
      return Response.json(publicEntry(get(entry.id)!));
    }
    if (match[2] === "delivery" && req.method === "POST") {
      if ((entry.live_status ?? entry.status) !== "complete") return fail("result_not_ready", 409);
      if (!dropbox.configured) return fail("dropbox_not_configured", 503);
      if (!["queued", "uploading"].includes(entry.delivery) && (entry.delivery !== "delivered" || entry.original_error)) {
        db.run("UPDATE history SET delivery = 'queued', delivery_error = NULL WHERE id = ?", [entry.id]);
        schedule();
      }
      return Response.json(publicEntry(get(entry.id)!), { status: 202 });
    }
    if (match[2] === "legacy" && req.method === "PATCH") {
      if (entry.created_at !== null || (entry.live_status ?? entry.status) !== "complete") return fail("not_legacy_job", 409);
      const body = await req.json().catch(() => null) as { brief?: string; prompt?: string; resultPath?: string; sourcePath?: string } | null;
      if (!body || Object.keys(body).some(key => !["brief", "prompt", "resultPath", "sourcePath"].includes(key)) ||
          [body.brief, body.prompt].some(value => value !== undefined && (typeof value !== "string" || value.length > 5000)) ||
          [body.resultPath, body.sourcePath].some(value => value !== undefined && !dropbox.validHistoryPath(value))) {
        return fail("invalid_legacy_metadata", 400);
      }
      db.run(`UPDATE history SET brief = COALESCE(?, brief), prompt = COALESCE(?, prompt),
        prompt_sent = CASE WHEN ? IS NULL THEN prompt_sent ELSE 1 END,
        source_path = COALESCE(?, source_path), result_path = COALESCE(?, result_path),
        delivery = CASE WHEN ? IS NULL THEN delivery ELSE 'recorded' END WHERE id = ?`,
        [body.brief ?? null, body.prompt ?? null, body.prompt ?? null, body.sourcePath ?? null, body.resultPath ?? null, body.resultPath ?? null, entry.id]);
      return Response.json(publicEntry(get(entry.id)!));
    }
    return fail("method_not_allowed", 405);
  }

  return { dropbox, exists: (id: string) => Boolean(get(id)), sentPrompt: (id: string) => get(id)?.prompt,
    importPilot, saveVideoInput, addVideo, phase, videoQuote, charge, videoFinished, markPromptSent, describeOutput,
    resume, route };
}
