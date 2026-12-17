import { createPublicKey, verify } from "node:crypto";
import type { Database } from "bun:sqlite";

// Offline owner permits are separate from signed Work confirmations. A bearer, job budget, or
// approval in the editor cannot issue a permit. One scene per grant.
export const terms = (job: string, requestHash: string, account: string, cap: number) => ({
  action: "take.spend.v1",
  job,
  requestHash,
  account,
  provider: "MixMedia",
  model: "grok-imagine-1.5-lite",
  resolution: "480p",
  aspect: "3:4",
  seconds: 3,
  attempts: 1,
  uploadLimitMicros: 13000,
  capMicros: cap,
});
export function speechTerms(
  order: { id: string; requestHash: string; model: string; input: { voice: string } },
  account: string,
  capMicros: number,
) {
  return {
    action: "take.speech.v1",
    job: order.id,
    requestHash: order.requestHash,
    account,
    provider: "MixMedia",
    model: order.model,
    voice: order.input.voice,
    attempts: 1,
    uploadLimitMicros: 0,
    capMicros,
  };
}

export function permits(db: Database, publicKey?: string) {
  db.exec(`CREATE TABLE IF NOT EXISTS spend_permits(
    job TEXT PRIMARY KEY, grant_id TEXT UNIQUE NOT NULL, document TEXT NOT NULL,
    signature TEXT NOT NULL, created INTEGER NOT NULL, stage TEXT NOT NULL)`);
  function read(input: any, expected: ReturnType<typeof terms> | ReturnType<typeof speechTerms>) {
    if (!publicKey || typeof input !== "string" || input.length > 5000) return null;
    try {
      const { document, signature } = JSON.parse(input);
      const key = createPublicKey(publicKey);
      if (
        key.asymmetricKeyType !== "ed25519" ||
        typeof document !== "string" ||
        !verify(null, Buffer.from(document), key, Buffer.from(signature, "base64"))
      )
        return null;
      const d = JSON.parse(document);
      if (
        !Object.entries(expected).every(([k, v]) => d[k] === v) ||
        ![d.scriptSha256, d.animaticSha256, d.storyboardSha256].every(
          (x) => typeof x === "string" && /^[a-f0-9]{64}$/.test(x),
        ) ||
        ![d.grant, d.film, d.scene].every((x) => typeof x === "string" && /^[\w-]{1,100}$/.test(x)) ||
        d.releaseToProvider !== true ||
        !Number.isSafeInteger(d.expires) ||
        d.expires <= Date.now() ||
        !Number.isSafeInteger(d.quoteMicros) ||
        d.quoteMicros <= 0 ||
        !Number.isSafeInteger(d.capMicros) ||
        d.capMicros > 100000 ||
        d.quoteMicros + d.uploadLimitMicros > d.capMicros
      )
        return null;
      return { document, signature, id: d.grant };
    } catch {
      return null;
    }
  }
  function reserve(job: string, p: NonNullable<ReturnType<typeof read>>) {
    db.run("INSERT INTO spend_permits VALUES (?,?,?,?,?,'reserved')", [
      job,
      p.id,
      p.document,
      p.signature,
      Date.now(),
    ]);
  }
  function advance(job: string, from: "reserved" | "upload", quote: number) {
    const row = db.query<any, [string]>("SELECT document FROM spend_permits WHERE job=?").get(job);
    if (!row) throw Error("permit_missing");
    const d = JSON.parse(row.document);
    const speech = d.action === "take.speech.v1";
    if (
      (speech && from !== "reserved") ||
      d.expires <= Date.now() ||
      Math.ceil(quote * 1000000) !== d.quoteMicros
    )
      throw Error("permit_stale");
    const result = db.run("UPDATE spend_permits SET stage=? WHERE job=? AND stage=?", [
      !speech && from === "reserved" ? "upload" : "submitted",
      job,
      from,
    ]);
    if (result.changes !== 1) throw Error("permit_consumed");
  }
  function matches(p: NonNullable<ReturnType<typeof read>>, expected: ReturnType<typeof terms> | ReturnType<typeof speechTerms>) {
    const d = JSON.parse(p.document);
    return d.grant === p.id && d.expires > Date.now() && d.releaseToProvider === true &&
      Object.entries(expected).every(([k,v])=>d[k]===v) && d.capMicros<=100000 &&
      d.quoteMicros + d.uploadLimitMicros <= d.capMicros;
  }
  return { read, reserve, advance, matches };
}
