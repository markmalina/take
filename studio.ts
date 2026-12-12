import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import type { createDropbox } from "./dropbox";

const headers = {
  "Cache-Control": "private, no-store",
  "X-Content-Type-Options": "nosniff",
};
const answer = (data: unknown, status = 200) =>
  Response.json(data, { headers, status });
const day = /^\d{4}-\d{2}-\d{2}$/;
const maxBytes = 1024 * 1024;
export function studio(db: Database, box: ReturnType<typeof createDropbox>) {
  db.exec(`CREATE TABLE IF NOT EXISTS studio_days(
    owner TEXT, day TEXT, revision INTEGER, payload TEXT, digest TEXT, updated INTEGER,
    PRIMARY KEY(owner,day,revision))`);
  const latest = db.query<any, [string]>(
    "SELECT * FROM studio_days WHERE owner='owner' AND day=? ORDER BY revision DESC LIMIT 1",
  );
  const save = db.transaction(
    (date: string, revision: number, data: string) => {
      const row = latest.get(date);
      const digest = createHash("sha256").update(data).digest("hex");
      if (row?.digest === digest)
        return answer({ revision: row.revision, digest });
      if (revision !== (row?.revision ?? 0))
        return answer({ error: "stale_revision" }, 409);
      if (
        db
          .query<any, []>(
            "SELECT sum(length(CAST(payload AS BLOB))) as size FROM studio_days",
          )
          .get().size +
          Buffer.byteLength(data) >
        32 * maxBytes
      )
        return answer({ error: "metadata_quota" }, 507);
      db.run("INSERT INTO studio_days VALUES ('owner',?,?,?,?,?)", [
        date,
        revision + 1,
        data,
        digest,
        Date.now(),
      ]);
      return answer({ revision: revision + 1, digest });
    },
  );
  return async (req: Request, url: URL) => {
    const date = url.searchParams.get("date") ?? "";
    if (!day.test(date)) return answer({ error: "date_required" }, 400);
    if (url.pathname === "/v1/studio/dropbox" && req.method === "GET") {
      if (!box.configured) return answer({ error: "dropbox_offline" }, 503);
      try {
        const bytes = await box.download(
          box.originals + "/Take-" + date + ".json",
          25 * maxBytes,
        );
        return new Response(bytes, {
          headers: { ...headers, "Content-Type": "application/json" },
        });
      } catch {
        return answer({ error: "package_unavailable" }, 404);
      }
    }
    if (url.pathname !== "/v1/studio/day")
      return answer({ error: "unknown_route" }, 404);
    if (req.method === "GET") {
      const row = latest.get(date);
      return answer({
        revision: row?.revision ?? 0,
        digest: row?.digest ?? null,
        project: row ? JSON.parse(row.payload) : null,
        dropbox: box.configured,
      });
    }
    if (req.method !== "PUT") return answer({ error: "method" }, 405);
    if (
      !req.headers.get("content-length") ||
      Number(req.headers.get("content-length")) > maxBytes
    )
      return answer({ error: "size" }, 413);
    const data = (await req.json().catch(() => null)) as any;
    const p = data?.project;
    if (
      !p ||
      p.date !== date ||
      !Array.isArray(p.events) ||
      !Array.isArray(p.stories) ||
      p.media ||
      !Number.isSafeInteger(data.revision)
    )
      return answer({ error: "metadata_only" }, 400);
    const raw = JSON.stringify(p);
    if (
      Buffer.byteLength(raw) > maxBytes ||
      /data:[^"]{0,80};base64,|[A-Za-z0-9+/]{4096}/.test(raw)
    )
      return answer({ error: "metadata_only" }, 413);
    return save.immediate(date, data.revision, raw);
  };
}
