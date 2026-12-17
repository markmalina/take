import { createHash, createPublicKey, randomBytes, verify } from "node:crypto";
import type { Database } from "bun:sqlite";
import { safeJobId } from "./history";
import { terms, speechTerms, type permits } from "./spending";
import { parseRequest, quote as speechQuote } from "./speech";

type Permit = Parameters<ReturnType<typeof permits>["reserve"]>[1];
type Bridge = {
  db: Database;
  account: string;
  key?: string;
  ready: boolean;
  videoQuote: () => Promise<number>;
  video: (req: Request, permit: Permit) => Promise<Response>;
  speech: (req: Request, url: URL, permit?: Permit) => Promise<Response>;
  videoRead: (id: string, file: boolean) => Response;
};
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const response = (data: object, status = 200) =>
  Response.json(data, {
    status,
    headers: { "Cache-Control": "private, no-store" },
  });
const fail = (error: string, status = 400) => response({ error }, status);
const lifetime = 30 * 60_000;
const prefix = "take.confirm.v1\n";
const maxSize = 11_000_000;
type Row = {
  id: string;
  kind: string;
  job: string;
  digest: string;
  terms: string;
  created: number;
  state: string;
  signer: string;
};

// Gate's owner-only Saved Messages response is read by the trusted Work relay.
// Forwarded copies, truncated text, replies to other quotes and stale replies cannot decide.
export function telegramDecision(
  feed: any,
  row: { id: string; created: number; capMicros: number },
  now: number,
) {
  if (
    feed?.account !== "RU" ||
    feed.dialog !== "saved_messages" ||
    !Array.isArray(feed.messages)
  )
    return null;
  const suffix = " " + row.id + " $" + (row.capMicros / 1e6).toFixed(6);
  const hits = feed.messages.filter(
    (m: any) =>
      m?.kind === "owned" &&
      m.text_truncated === false &&
      Number.isSafeInteger(m.telegram_message_id) &&
      m.telegram_message_id > 0 &&
      typeof m.telegram_saved_at === "string" &&
      Date.parse(m.telegram_saved_at) >= row.created &&
      Date.parse(m.telegram_saved_at) <= now &&
      ["Подтверждаю" + suffix, "Отменяю" + suffix].includes(m.text),
  );
  if (hits.length !== 1) return null;
  return {
    approve: hits[0].text === "Подтверждаю" + suffix,
    ref: "ru-saved-" + hits[0].telegram_message_id,
  };
}

export function approvals(b: Bridge) {
  const { db } = b;
  let key,
    until = 0;
  try {
    const [der, expiry] = (b.key || "").split(".");
    const parsed = createPublicKey({
      key: Buffer.from(der, "base64url"),
      format: "der",
      type: "spki",
    });
    if (
      parsed.asymmetricKeyType === "ed25519" &&
      Number.isSafeInteger(Number(expiry))
    ) {
      key = parsed;
      until = Number(expiry);
    }
  } catch {}
  const signer = hash(b.key || "");
  const enabled = () => !!key && b.ready && Date.now() < until;
  db.exec(`CREATE TABLE IF NOT EXISTS take_confirmations (
    id TEXT PRIMARY KEY, kind TEXT, job TEXT, digest TEXT, terms TEXT, created INTEGER, state TEXT,
    signer TEXT, channel TEXT, evidence TEXT UNIQUE, decided INTEGER, UNIQUE(kind,job))`);
  const lookup = db.query<Row, [string]>(
    "SELECT * FROM take_confirmations WHERE id=?",
  );
  const find = db.query<Row, [string, string]>(
    "SELECT * FROM take_confirmations WHERE kind=? AND job=?",
  );
  const jobs = (k: string, id: string) =>
    db
      .query(
        k === "speech"
          ? "SELECT 1 FROM speech_jobs WHERE id=?"
          : "SELECT 1 FROM jobs WHERE id=?",
      )
      .get(id);
  const info = (row: Row) => {
    const data = JSON.parse(row.terms);
    return {
      code: row.id,
      status: row.state,
      kind: row.kind,
      job: row.job,
      created: row.created,
      expires: Math.min(row.created + lifetime, until),
      digest: row.digest,
      ...data,
    };
  };
  async function prepare(kind: string, input: any) {
    if (!safeJobId.test(input?.id) || typeof input.id !== "string") return;
    if (kind === "speech") {
      if (input.permit !== undefined || input.capMicros !== undefined) return;
      const order = parseRequest(input);
      if (!order) return;
      const q = await speechQuote(order);
      return {
        ...speechTerms(order, b.account, q.quoteMicros),
        quoteMicros: q.quoteMicros,
        approxRub: q.approxRub,
      };
    }
    if (
      kind !== "video" ||
      typeof input.photo !== "string" ||
      !input.photo ||
      typeof input.speech !== "string" ||
      !input.speech.trim() ||
      input.speech.length > 120 ||
      typeof input.prompt !== "string" ||
      input.prompt.length > 600 ||
      Object.keys(input).some(
        (k) => !["id", "speech", "prompt", "photo"].includes(k),
      )
    )
      return;
    const bytes = Buffer.from(input.photo, "base64");
    if (bytes.length > 8000000 || bytes.toString("base64") !== input.photo)
      return;
    const q = await b.videoQuote();
    const cap = (Math.ceil(q * 1000) + 13) * 1000;
    const digest = createHash("sha256")
      .update(
        JSON.stringify([
          null,
          input.speech.trim(),
          input.prompt.trim(),
          cap / 1e6,
        ]),
      )
      .update(bytes)
      .digest("hex");
    return {
      ...terms(input.id, digest, b.account, cap),
      quoteMicros: Math.ceil(q * 1e6),
    };
  }
  async function route(req: Request) {
    if (req.method !== "POST" || !enabled() || !key)
      return fail("unauthorized", 401);
    const length = Number(req.headers.get("content-length"));
    if (
      !Number.isSafeInteger(length) ||
      length < 1 ||
      length > maxSize ||
      req.headers.get("content-type") !== "application/json"
    )
      return fail("invalid_body");
    const bytes = await req.arrayBuffer();
    if (
      bytes.byteLength !== length ||
      !verify(
        null,
        Buffer.concat([Buffer.from(prefix), Buffer.from(bytes)]),
        key,
        Buffer.from(req.headers.get("X-Take-Signature") || "", "base64url"),
      )
    )
      return fail("unauthorized", 401);
    let command;
    try {
      command = JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(bytes),
      );
    } catch {
      return fail("invalid_json");
    }
    if (
      !Number.isSafeInteger(command?.at) ||
      Math.abs(Date.now() - command.at) > 90_000
    )
      return fail("stale_command", 403);
    const { op, kind, input, code } = command;
    if (op === "prepare") {
      if (
        !["speech", "video"].includes(kind) ||
        typeof input?.id !== "string" ||
        !safeJobId.test(input.id)
      )
        return fail("invalid_request");
      const digest = hash(JSON.stringify(input));
      const known = find.get(kind, input.id);
      if (known)
        return known.signer === signer && known.digest === digest
          ? response(info(known))
          : fail("job_conflict", 409);
      if (jobs(kind, input.id)) return fail("job_conflict", 409);
      const data = await prepare(kind, input).catch(() => null);
      if (data === null) return fail("quote_unavailable", 503);
      if (
        !data ||
        !Number.isSafeInteger(data.capMicros) ||
        data.capMicros > 100000 ||
        data.capMicros < 1
      )
        return fail("invalid_request_or_cap");
      const id = randomBytes(6).toString("hex");
      if (
        !db.run(
          "INSERT OR IGNORE INTO take_confirmations(id,kind,job,digest,terms,created,state,signer) VALUES(?,?,?,?,?,?,'pending',?)",
          [
            id,
            kind,
            input.id,
            digest,
            JSON.stringify(data),
            Date.now(),
            signer,
          ],
        ).changes
      )
        return fail("job_conflict", 409);
      return response(info(lookup.get(id)!));
    }
    const row = typeof code === "string" && lookup.get(code);
    if (!row || row.signer !== signer) return fail("unknown_code", 404);
    const details = info(row);
    const read = async (file: boolean) => {
      if (row.kind === "video") return b.videoRead(row.job, file);
      const url = new URL(
        "/v1/speech/" + row.job + (file ? "/result" : ""),
        req.url,
      );
      return b.speech(new Request(url), url);
    };
    if (op === "status" || op === "result") {
      if (row.state === "used" && jobs(row.kind, row.job))
        return read(op === "result");
      return response(
        {
          ...details,
          status:
            row.state === "pending" && Date.now() >= details.expires
              ? "expired"
              : row.state,
        },
        op === "result" ? 409 : 200,
      );
    }
    if (op !== "decide" || row.state !== "pending")
      return fail("already_decided", 409);
    if (Date.now() >= details.expires) return fail("expired", 410);
    const { channel, capMicros } = command;
    if (details.capMicros !== capMicros || command.digest !== row.digest)
      return fail("terms_changed", 409);
    const decision =
      channel === "telegram"
        ? telegramDecision(
            command.feed,
            { id: row.id, created: row.created, capMicros },
            Date.now(),
          )
        : channel === "work" && ["approve", "reject"].includes(command.decision)
          ? { approve: command.decision === "approve", ref: "work-" + row.id }
          : null;
    if (!decision) return fail("owner_decision_required", 403);
    if (
      decision.approve &&
      (!input ||
        hash(JSON.stringify(input)) !== row.digest ||
        command.releaseToProvider !== true ||
        command.attempts !== 1)
    )
      return fail("terms_changed", 409);
    const evidence = hash(decision.ref);
    const set = (state: string) =>
      db.run(
        "UPDATE OR IGNORE take_confirmations SET state=?,channel=?,evidence=?,decided=? WHERE id=? AND state='pending'",
        [state, channel, evidence, Date.now(), code],
      ).changes;
    if (!decision.approve)
      return set("rejected")
        ? response({ status: "rejected" })
        : fail("already_decided", 409);
    if (jobs(row.kind, row.job)) return fail("job_conflict", 409);
    if (!set("used")) return fail("already_decided", 409);
    const document = JSON.stringify({
      ...JSON.parse(row.terms),
      grant: "work-" + row.id,
      expires: details.expires,
      releaseToProvider: true,
      channel,
      evidence,
      signer,
      commandHash: hash(Buffer.from(bytes).toString()),
      decisionAt: command.at,
    });
    const permit = {
      document,
      signature: req.headers.get("X-Take-Signature")!,
      id: "work-" + row.id,
    };
    let result: Response;
    if (row.kind === "speech") {
      const url = new URL("/v1/speech", req.url);
      result = await b.speech(
        new Request(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ...input, capMicros }),
        }),
        url,
        permit,
      );
    } else {
      const data = new FormData();
      for (const field of ["id", "speech", "prompt"])
        data.set(field, input[field]);
      data.set(
        "photo",
        new File([Buffer.from(input.photo, "base64")], "photo"),
      );
      data.set("maxUsd", String(capMicros / 1e6));
      result = await b.video(
        new Request(new URL("/v1/videos", req.url), {
          method: "POST",
          body: data,
        }),
        permit,
      );
    }
    if (!result.ok && !jobs(row.kind, row.job))
      db.run("UPDATE take_confirmations SET state='blocked' WHERE id=?", [
        row.id,
      ]);
    return result;
  }
  return { route, enabled };
}
