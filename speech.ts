import { createHash, createPublicKey } from "node:crypto";
import type { Database } from "bun:sqlite";
import { type permits, speechTerms } from "./spending";
import { safeJobId } from "./history";

const mini = "minimax-speech-2.8-hd";
const eleven = "elevenlabs-v4";
const miniVoices = [
  "ReliableMan",
  "HandsomeChildhoodFriend",
  "AttractiveGuy",
  "BrightHeroine",
  "AmbitiousWoman",
  "CrazyQueen",
  "PessimisticGirl",
].map((name) => "Russian_" + name);
const emotions = [
  "auto",
  "neutral",
  "happy",
  "sad",
  "angry",
  "fearful",
  "disgusted",
  "surprised",
  "calm",
  "fluent",
];
const versions = ["v4", "v4-turbo"];
const voices =
  "Liam Adam Brian Bill Callum Charlie Chris Daniel Eric George Harry Roger Will River Sarah Jessica Laura Alice Lily Matilda".split(
    " ",
  );
const catalog = [
  { model: mini, voices: miniVoices, emotions, speed: [0.5, 2] },
  { model: eleven, voices, versions, language_code: "ru", stability: [0, 1], similarity_boost: [0, 1] },
];
const maxMicros = 100_000;
const maxBytes = 16_000_000;
const path = "/v1/speech";
const json = (body: object, status = 200, headers = {}) =>
  Response.json(body, { status, headers: { "Cache-Control": "private, no-store", ...headers } });
const error = (code: string, status: number) => json({ error: code }, status);
const range = (n: unknown, min: number, max: number) =>
  typeof n === "number" && Number.isFinite(n) && n >= min && n <= max;
const hash = (s: string) => createHash("sha256").update(s).digest("hex");

export function parseRequest(data: any) {
  if (
    !data ||
    typeof data.id !== "string" ||
    !safeJobId.test(data.id) ||
    ![mini, eleven].includes(data.model) ||
    typeof data.text !== "string" ||
    !data.text.trim() ||
    data.text.length > 10000 ||
    /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\ud800-\udfff]/u.test(data.text)
  )
    return;
  const {
    id,
    model,
    text,
    voice,
    speed = 1,
    emotion = "calm",
    version = "v4",
    stability = 0.5,
    similarity_boost = 0.75,
  } = data;
  const isMini = model === mini;
  const allowed = [
    "id",
    "model",
    "text",
    "voice",
    "permit",
    "capMicros",
    ...(isMini ? ["speed", "emotion"] : ["version", "stability", "similarity_boost"]),
  ];
  if (Object.keys(data).some((k) => !allowed.includes(k))) return;
  if (
    isMini
      ? !miniVoices.includes(voice) || !emotions.includes(emotion) || !range(speed, 0.5, 2)
      : !voices.includes(voice) ||
        !versions.includes(version) ||
        !range(stability, 0, 1) ||
        !range(similarity_boost, 0, 1)
  )
    return;
  const input = isMini
    ? { text, voice, speed, emotion }
    : { text, voice, version, language_code: "ru", stability, similarity_boost };
  const requestHash = hash(JSON.stringify({ model, input }));
  const chars = Array.from(text).reduce(
    (n, c) =>
      n +
      (isMini && /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(c) ? 2 : 1),
    0,
  );
  return { id, model, input, requestHash, chars };
}
type Order = NonNullable<ReturnType<typeof parseRequest>>;

export async function quote({ model, input, chars }: Order) {
  const params = new URLSearchParams({ model, chars: String(chars) });
  if (input.version) params.set("version", input.version);
  const res = await fetch("https://api.mixmedia.tech/v1/pricing/calculate?" + params, {
    redirect: "error",
    signal: AbortSignal.timeout(12000),
  });
  const q = await res.json();
  const micros = Math.round(q?.price_usd * 1e6);
  if (
    !res.ok ||
    q?.ok !== true ||
    q.model !== model ||
    q.currency !== "USD" ||
    q.unit !== "1000_chars" ||
    q.params?.chars !== chars ||
    (model === eleven && q.params?.version !== input.version) ||
    typeof q.price_usd !== "number" ||
    !Number.isSafeInteger(micros) ||
    micros <= 0 ||
    micros / 1e6 !== q.price_usd
  )
    throw Error("quote_unavailable");
  return {
    quoteMicros: micros,
    quoteUsd: q.price_usd,
    approxRub: typeof q.price_rub === "number" ? q.price_rub : null,
  };
}

type Row = {
  id: string;
  hash: string;
  model: string;
  voice: string;
  status: string;
  cap: number;
  quoted: number;
  task: string | null;
  cost: number | null;
  error: string | null;
};
type Options = {
  db: Database;
  guard: ReturnType<typeof permits>;
  account: string;
  publicKey?: string;
  ready: boolean;
  ffmpeg: string;
  mix: (path: string, body?: object, idempotency?: string, notify?: null) => Promise<any>;
  trustedUrl: (url: string, domain: string) => URL;
};

async function audioBytes(url: URL, ffmpeg: string) {
  const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(35000) });
  if (!response.ok || !response.body || Number(response.headers.get("content-length")) > maxBytes) {
    await response.body?.cancel();
    throw Error("download_failed");
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > maxBytes) throw Error("audio_too_large");
    chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks, size);
  if (!size) throw Error("audio_empty");
  const check = Bun.spawn(
    [
      ffmpeg,
      "-nostdin",
      "-v",
      "error",
      "-xerror",
      "-protocol_whitelist",
      "pipe",
      "-f",
      "mp3",
      "-i",
      "pipe:0",
      "-map",
      "0:a:0",
      "-f",
      "null",
      "-",
    ],
    { stdin: bytes, stdout: "ignore", stderr: "ignore", timeout: 15000 },
  );
  if ((await check.exited) !== 0) throw Error("invalid_audio");
  return bytes;
}

export function speech({ db, guard, account, publicKey, ready, mix, ffmpeg, trustedUrl }: Options) {
  let canSign = false;
  try {
    canSign = Boolean(publicKey && createPublicKey(publicKey).asymmetricKeyType === "ed25519");
  } catch {}
  const enabled = ready && canSign;
  db.exec(`CREATE TABLE IF NOT EXISTS speech_jobs (
    id TEXT PRIMARY KEY, hash TEXT NOT NULL, model TEXT NOT NULL, voice TEXT NOT NULL, status TEXT NOT NULL,
    cap INTEGER NOT NULL, quoted INTEGER NOT NULL, task TEXT UNIQUE, audio BLOB, cost REAL, error TEXT,
    created INTEGER NOT NULL
  );
  UPDATE speech_jobs SET status='submission_unknown',error='check_provider'
    WHERE status='submitting' AND task IS NULL;`);
  const byId = db.query<Row, [string]>(
    "SELECT id,hash,model,voice,status,cap,quoted,task,cost,error FROM speech_jobs WHERE id=?",
  );
  // Separate namespace from video job ids. Grants still share the global unique index.
  const jobKey = (id: string) => "speech:" + id;
  function status(row: Row) {
    return {
      id: row.id,
      status: row.status,
      model: row.model,
      voice: row.voice,
      requestHash: row.hash,
      quoteUsd: row.quoted / 1e6,
      maxUsd: row.cap / 1e6,
      costUsd: row.cost,
      error: row.error,
      result: row.status === "complete" ? path + "/" + row.id + "/result" : null,
    };
  }
  // Reserve and consume one signed grant before the only paid POST. Never replay a POST on restart.
  const reserve = db.transaction(
    (o: Order, cap: number, price: number, permit: Parameters<typeof guard.reserve>[1]) => {
      guard.reserve(jobKey(o.id), permit);
      db.run(
        "INSERT INTO speech_jobs(id,hash,model,voice,status,cap,quoted,created) VALUES(?,?,?,?,'submitting',?,?,?)",
        [o.id, o.requestHash, o.model, o.input.voice, cap, price, Date.now()],
      );
      guard.advance(jobKey(o.id), "reserved", price / 1e6);
    },
  );
  const polling = new Set<string>();
  async function poll(id: string, task: string) {
    if (polling.has(id) || !ready) return;
    polling.add(id);
    try {
      for (let i = 0; i < 90; i++) {
        if (i) await Bun.sleep(4000);
        const info = await mix("/jobs/recordInfo?taskId=" + encodeURIComponent(task));
        if (info.state === "fail") {
          db.run("UPDATE speech_jobs SET status='failed',error='provider_failed' WHERE id=?", [id]);
          return;
        }
        if (info.state !== "success") continue;
        const result = typeof info.resultJson === "string" ? JSON.parse(info.resultJson) : info.resultJson;
        const raw = info.costUsd ?? result?.costUsd;
        const cost =
          typeof raw === "number" || (typeof raw === "string" && /^\d+(\.\d+)?$/.test(raw))
            ? Number(raw)
            : NaN;
        if (Number.isFinite(cost) && cost >= 0)
          db.run("UPDATE speech_jobs SET cost=? WHERE id=?", [cost, id]);
        const url = result?.resultUrls?.[0];
        if (typeof url !== "string") throw Error("result_missing");
        const bytes = await audioBytes(trustedUrl(url, "mixmedia.tech"), ffmpeg);
        db.run(
          "UPDATE speech_jobs SET status='complete',audio=?,error=CASE WHEN cost>cap/1000000.0 THEN 'cost_over_cap' END WHERE id=?",
          [bytes, id],
        );
        return;
      }
    } catch {
      /* A later status request resumes only the read side. */
    } finally {
      polling.delete(id);
    }
    db.run("UPDATE speech_jobs SET error='result_pending' WHERE id=? AND status='running'", [id]);
  }
  async function submit(o: Order) {
    try {
      const result = await mix(
        "/jobs/createTask",
        { model: o.model, input: o.input },
        "take-speech-" + o.id,
        null,
      );
      if (typeof result.taskId !== "string" || !result.taskId || result.taskId.length > 256)
        throw Error("missing_task");
      db.run("UPDATE speech_jobs SET task=?, status='running' WHERE id=?", [result.taskId, o.id]);
      void poll(o.id, result.taskId);
    } catch (e) {
      const rejected = e instanceof Error && /^mixmedia_createTask_402_/.test(e.message);
      db.run("UPDATE speech_jobs SET status=?,error=? WHERE id=? AND status='submitting'", [
        rejected ? "failed" : "submission_unknown",
        rejected ? "payment_required" : "check_provider",
        o.id,
      ]);
    }
  }
  if (ready)
    for (const row of db
      .query<{ id: string; task: string }, []>(
        "SELECT id,task FROM speech_jobs WHERE status='running' AND task IS NOT NULL",
      )
      .all())
      void poll(row.id, row.task);

  async function route(req: Request, url: URL, delegated?: Parameters<typeof guard.reserve>[1]) {
    const p = url.pathname;
    if (p === path + "/models" && req.method === "GET") return json({ models: catalog, enabled, maxMicros });
    if ((p === path || p === path + "/quote") && req.method === "POST") {
      if (req.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json")
        return error("expected_json", 415);
      if (Number(req.headers.get("content-length")) > 80000) return error("request_too_large", 413);
      let body: any;
      try {
        let n = 0;
        const chunks: Uint8Array[] = [];
        for await (const part of req.body!) {
          n += part.length;
          if (n > 80000) return error("request_too_large", 413);
          chunks.push(part);
        }
        body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
      } catch {
        return error("invalid_json", 400);
      }
      const o = parseRequest(body);
      if (!o) return error("invalid_speech_request", 400);
      const old = byId.get(o.id);
      if (old)
        return old.hash === o.requestHash && (body.capMicros === undefined || old.cap === body.capMicros)
          ? json(status(old))
          : error("speech_id_conflict", 409);
      const cap = body.capMicros;
      if (p === path + "/quote") {
        const q = await quote(o).catch(() => null);
        if (!q) return error("quote_unavailable", 503);
        return json({
          ...q,
          chars: o.chars,
          enabled,
          maxMicros,
          withinLimit: q.quoteMicros <= maxMicros,
          terms: { ...speechTerms(o, account, q.quoteMicros), quoteMicros: q.quoteMicros },
        });
      }
      if (!ready || (!enabled && !delegated)) return error(canSign ? "speech_not_ready" : "owner_key_required", 503);
      if (!Number.isSafeInteger(cap) || cap <= 0 || cap > maxMicros) return error("invalid_cap", 400);
      const expected = speechTerms(o,account,cap);
      const permit = delegated ?? guard.read(body.permit, expected);
      if (delegated && !guard.matches(delegated,expected)) return error("terms_changed",409);
      if (!permit) return error("signed_spend_permit_required", 403);
      const q = await quote(o).catch(() => null);
      if (!q) return error("quote_unavailable", 503);
      if (q.quoteMicros > cap || JSON.parse(permit.document).quoteMicros !== q.quoteMicros)
        return error("quote_changed", 409);
      try {
        reserve(o, cap, q.quoteMicros, permit);
      } catch {
        return error("reservation_conflict", 409);
      }
      void submit(o);
      return json(status(byId.get(o.id)!), 202, { Location: path + "/" + o.id });
    }
    const match = /^\/v1\/speech\/([^/]+)(\/result)?$/.exec(p);
    if (req.method !== "GET" || !match || !safeJobId.test(match[1])) return error("not_found", 404);
    const row = byId.get(match[1]);
    if (!row) return error("speech_not_found", 404);
    if (row.status === "running" && row.task) void poll(row.id, row.task);
    if (!match[2]) return json(status(row));
    if (row.status !== "complete") return json(status(row), 409);
    const audio = db
      .query<{ audio: Uint8Array }, [string]>("SELECT audio FROM speech_jobs WHERE id=?")
      .get(row.id)!.audio;
    return new Response(audio, {
      headers: {
        "Content-Type": "audio/mpeg",
        "Content-Disposition": 'attachment; filename="take-' + row.id + '.mp3"',
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  }
  return { route, enabled };
}
