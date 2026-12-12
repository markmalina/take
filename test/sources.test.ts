import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { generateKeyPairSync } from "node:crypto";
import { connections } from "../connections";
import { studio } from "../studio";
import {
  meals,
  journal,
  githubDay,
  permittedPath,
  diaryFile,
  today,
  validDay,
  hash,
  boxDay,
  type Send,
} from "../sources";

const date = "2026-03-20",
  origin = "https://example.test",
  key = "z".repeat(48);
const ok = (x: any) => Response.json(x);
function client(db: Database, wire: Send, password = key) {
  const app = connections(db, origin, password, wire);
  const call = async (
    path: string,
    data?: any,
    headers: Record<string, string> = {},
    auth = true,
  ) => {
    const url = new URL("/v1/sources/" + path, origin);
    const req = new Request(url, {
      method: data ? "POST" : "GET",
      headers: {
        ...(data && !(data instanceof FormData)
          ? { "Content-Type": "application/json" }
          : {}),
        ...headers,
      },
      body: data
        ? data instanceof FormData
          ? data
          : JSON.stringify(data)
        : undefined,
    });
    return (await app.route(req, url, auth))!;
  };
  return { call, tick: app.tick };
}
test("Moscow cutover, closed journal, bounded watch lookup, meal estimates", async () => {
  expect(today(0, Date.parse("2026-03-19T21:02Z"))).toBe(date);
  expect(validDay("2026-02-31")).toBeFalse();
  const j = journal(
    "# Мысли\n- Пример записи.\n- Пример записи.\n- Личная переписка.\n[1](../../ledger/raw/2026/03/2026-03-20-watch-42.txt)\n[2](/ledger/raw/2026/03/2026-03-21-watch-44.txt)",
    date,
  );
  expect(j).toHaveLength(3);
  expect(j[1].sensitive).toBeTrue();
  expect(j[2].watch).toBe("42");
  const [m] = meals(
    "|Продукт|ккал|Б|Клетчатка|\n|Рис, 30 + 40 г|100|2,3|—|\n|Итого|100|2,3|—|",
    date,
  );
  expect(m.meal.grams).toBe(70);
  expect(m.meal.basis).toContain("сухой");
  expect(m.meal.calculated).toEqual({ kcal: 100, protein: 2.3 });
  expect(m.public).toBeFalse();
  await expect(
    diaryFile(
      { repos: ["test/diary"], token: "token" },
      date,
      "ledger/raw",
      async () => {
        throw Error("unexpected");
      },
      "../bad",
    ),
  ).rejects.toThrow("diary_scope");
  const data = await githubDay(
    { repos: ["test/diary", "test/money"], token: "token" },
    date,
    async (url) => {
      if (url.includes("/contents/"))
        return new Response(null, { status: 404 });
      return ok(
        ["feat: example", "release", "chore"].map((message, i) => ({
          sha: "s" + i,
          commit: { message },
        })),
      );
    },
  );
  expect(data.gaps).toEqual(["journal", "nutrition"]);
  expect(data.rows).toHaveLength(1);
  expect(data.rows[0].refs).toHaveLength(2);
  expect(data.rows[0].detail).not.toContain("example");
});
test("private GitHub manifest, selected installations, read-only exchange, encrypted restart", async () => {
  const db = new Database(":memory:");
  const pem = generateKeyPairSync("rsa", { modulusLength: 2048 })
    .privateKey.export({ format: "pem", type: "pkcs8" })
    .toString();
  let repo = 1293746267,
    selection = "selected",
    calls = 0;
  const wire: Send = async (url, opt) => {
    calls++;
    if (url.includes("/app-manifests/"))
      return ok({
        owner: { id: 23397294 },
        id: 11,
        pem,
        slug: "example",
        permissions: { contents: "read", metadata: "read" },
      });
    if (url.endsWith("/app/installations"))
      return ok([
        { id: 88, account: { id: 23397294 }, repository_selection: selection },
      ]);
    if (url.endsWith("/access_tokens")) {
      expect(JSON.parse(String(opt.body))).toEqual({
        permissions: { contents: "read" },
      });
      return ok({ permissions: { contents: "read" }, token: "temp" });
    }
    if (url.includes("/installation/repositories"))
      return ok({
        total_count: 1,
        repositories: [
          { owner: { id: 23397294 }, id: repo, full_name: "test/repo" },
        ],
      });
    if (url.includes("/commits?"))
      return ok([{ sha: "a", commit: { message: "release" } }]);
    throw Error("unexpected");
  };
  const { call, tick } = client(db, wire);
  await tick();
  expect(calls).toBe(0);
  const start = await call("github/start", {}),
    v = await start.json();
  expect(v.manifest.public).toBeFalse();
  const cookie = start.headers.get("set-cookie")!.split(";")[0];
  const path =
    "github/return?code=abcdef&state=" +
    new URL(v.action).searchParams.get("state");
  expect((await call(path)).status).toBe(403);
  expect((await call(path + "bad", undefined, { cookie })).status).toBe(403);
  expect((await call(path, undefined, { cookie })).status).toBe(303);
  expect((await call(path, undefined, { cookie })).status).toBe(403);
  const next = client(db, wire);
  const result = await (await next.call("sync", { date })).json();
  expect(result.events).toHaveLength(1);
  expect(result.github.repos).toBe(1);
  selection = "all";
  expect((await (await call("sync", { date })).json()).errors.github).toBe(
    "github_install",
  );
  selection = "selected";
  repo = 1;
  const stale = await (await call("sync", { date })).json();
  expect(stale.errors.github).toBe("repo_scope");
  expect(stale.events).toHaveLength(1);
  expect(
    (await (await client(db, wire, "k".repeat(40)).call("status")).json())
      .error,
  ).toBe("reconnect");
  expect(
    Buffer.from(
      (
        db
          .query("select payload from source_store where id='github'")
          .get() as any
      ).payload,
    ).toString(),
  ).not.toContain("PRIVATE KEY");
  await call("disconnect", { provider: "github" });
  expect((await (await call("day", { date })).json()).events).toHaveLength(0);
});
test("Dropbox PKCE, restricted lookup, thumbnail, opt-in and yesterday refresh", async () => {
  const db = new Database(":memory:");
  let count = 0,
    challenge = "",
    broad = true;
  const file = {
    ".tag": "file",
    name: date + " 14.20.01.jpg",
    id: "id:1",
    size: 105,
    path_display: "/Camera Uploads/" + date + " 14.20.01.jpg",
  };
  const wire: Send = async (url, opt) => {
    if (url.endsWith("oauth2/token")) {
      const params = opt.body as URLSearchParams;
      if (params.has("code_verifier"))
        expect(
          Buffer.from(hash(params.get("code_verifier")!), "hex").toString(
            "base64url",
          ),
        ).toBe(challenge);
      return ok({
        access_token: "a",
        refresh_token: "b",
        scope:
          "files.metadata.read files.content.read" +
          (broad ? " files.content.write" : ""),
      });
    }
    if (url.endsWith("/get_metadata"))
      return ok({
        ".tag": "folder",
        path_lower: JSON.parse(String(opt.body)).path.toLowerCase(),
      });
    if (url.endsWith("/get_thumbnail_v2"))
      return new Response(new Uint8Array([255, 216, 255]));
    if (url.endsWith("search_v2")) {
      count++;
      const q = JSON.parse(String(opt.body));
      if (q.query !== date) return ok({ matches: [] });
      return ok({
        has_more: true,
        cursor: "example",
        matches: [
          { metadata: { metadata: { ...file, path_display: "/other/a.jpg" } } },
        ],
      });
    }
    if (url.endsWith("search/continue_v2"))
      return ok({
        matches: [file, file].map((metadata) => ({ metadata: { metadata } })),
      });
    throw Error("unexpected");
  };
  const { call, tick } = client(db, wire);
  async function connect() {
    const start = await call("dropbox/start", { appKey: "example1" });
    const v = new URL((await start.json()).link);
    challenge = v.searchParams.get("code_challenge")!;
    const cookie = start.headers.get("set-cookie")!.split(";")[0];
    return call(
      "dropbox/return?code=abcdef&state=" + v.searchParams.get("state"),
      undefined,
      { cookie },
    );
  }
  expect((await connect()).status).toBe(400);
  broad = false;
  expect((await connect()).status).toBe(303);
  await tick();
  expect(count).toBe(0);
  await call("schedule", { hours: 3 });
  const t = Date.now() + 1000;
  await tick(t);
  await tick(t + 10000);
  expect(count).toBe(4);
  expect(
    (await (await call("day", { date: today(-1, t) })).json()).checked,
  ).toBeGreaterThan(0);
  const result = await (await call("sync", { date })).json();
  expect(result.events).toHaveLength(1);
  expect(result.events[0].time).toBe("14:20:01");
  expect(permittedPath("/Camera Uploads/nested/file.jpg")).toBeFalse();
  expect((await call("photo", { date, id: "arbitrary" })).status).toBe(404);
  expect(
    (await call("photo", { date, id: result.events[0].id })).headers.get(
      "content-type",
    ),
  ).toBe("image/jpeg");
  expect((await call("watch", { date, id: result.events[0].id })).status).toBe(
    404,
  );
  await call("disconnect", { provider: "dropbox" });
  expect((await (await call("status")).json()).plan).toBeNull();
});
test("Telegram only accepts verified owner and a single decision on the exact saved version", async () => {
  const db = new Database(":memory:");
  studio(db, {} as any);
  let hook = "https://other.invalid",
    secret = "",
    sent = 0,
    uncertain = false;
  const token = "123456:" + "a".repeat(30);
  const wire: Send = async (url, opt) => {
    const response = (result: any) => ok({ ok: true, result });
    if (url.endsWith("/getMe"))
      return response({ id: 123456, is_bot: true, username: "example_bot" });
    if (url.endsWith("/getWebhookInfo")) return response({ url: hook });
    if (url.endsWith("/setWebhook")) {
      const p = JSON.parse(String(opt.body));
      secret = p.secret_token;
      hook = p.url;
      return response(true);
    }
    if (url.endsWith("/sendMessage") || url.endsWith("/sendVideo")) {
      const body = opt.body as FormData;
      expect(body.get("chat_id")).toBe("48");
      expect(body.get("protect_content")).toBe("true");
      sent++;
      if (uncertain) throw Error("timeout");
      return response({ chat: { id: 48 }, message_id: sent });
    }
    throw Error("unexpected");
  };
  const { call } = client(db, wire);
  expect((await call("telegram/start", { token })).status).toBe(400);
  hook = "";
  expect((await call("telegram/start", { token })).status).toBe(200);
  const pair = await (await call("telegram/pair", {})).json();
  const start = "/start " + new URL(pair.link).searchParams.get("start");
  let n = 1;
  const update = async (
    id: number,
    text: string,
    type = "private",
    seq = n++,
  ) => {
    const message = { from: { id }, chat: { type, id }, text };
    const payload = text.includes(":")
      ? { callback_query: { id: "c", from: { id }, message, data: text } }
      : { message };
    return (
      await call(
        "telegram/update",
        { update_id: seq, ...payload },
        { "X-Telegram-Bot-Api-Secret-Token": secret },
        false,
      )
    ).json();
  };
  expect((await call("telegram/update", {}, {}, false)).status).toBe(401);
  expect(await update(48, start, "group")).toEqual({});
  expect((await update(48, start)).chat_id).toBe(48);
  expect(await update(48, "/today")).toEqual({});
  expect((await call("telegram/confirm", { id: "49" })).status).toBe(400);
  expect((await call("telegram/confirm", { id: "48" })).status).toBe(200);
  expect(await update(49, "/today")).toEqual({});
  expect((await update(48, "/budget")).text).toContain("не может");
  const { recipient } = await (await call("status")).json();
  function save(rev: number, stage: number) {
    const payload = JSON.stringify({
      date,
      events: [],
      stories: [
        {
          title: "test",
          stage,
          clipHashes: { preview: hash("0000ftyp" + "x".repeat(48)) },
          revision: rev,
          scenes: [{ title: "x", seconds: 3, text: "sample" }],
        },
      ],
    });
    db.run("INSERT INTO studio_days VALUES('owner',?,?,?,?,?)", [
      date,
      rev,
      payload,
      hash(payload),
      Date.now(),
    ]);
    return hash(payload);
  }
  const offer = async (digest: string, phase = 0, byte = "x") => {
    const form = new FormData();
    for (const [k, v] of Object.entries({
      date,
      index: "0",
      phase: String(phase),
      digest,
      recipient,
      consent: "private-review",
    }))
      form.set(k, v);
    if (phase)
      form.set("clip", new Blob(["0000ftyp" + byte.repeat(48)]), "clip.mp4");
    return (
      await call("telegram/review", form, { "content-length": "1234" })
    ).json();
  };
  const digest = save(1, 0);
  expect((await offer("not-current")).error).toBe("scope_changed");
  const offer1 = await offer(digest);
  expect(offer1.status).toBe("sent");
  expect((await offer(digest)).error).toBe("review_exists");
  expect(sent).toBe(1);
  const decision = "ok:" + offer1.id;
  expect(await update(47, decision)).toEqual({});
  expect((await update(48, decision, "private", 500)).text).toContain("принят");
  expect(await update(48, decision, "private", 500)).toEqual({});
  expect((await update(48, decision)).text).toContain("устарела");
  const latest = () =>
    db
      .query<any, []>(
        "select * from studio_days order by revision desc limit 1",
      )
      .get()!;
  expect(JSON.parse(latest().payload).stories[0].stage).toBe(1);
  expect((await offer(latest().digest, 1, "y")).error).toBe("scope_changed");
  const next = await offer(latest().digest, 1);
  expect(next.status).toBe("sent");
  const altered = save(3, 1);
  expect((await update(48, "ok:" + next.id)).text).toContain("изменилась");
  uncertain = true;
  expect((await offer(altered, 1)).error).toBe("review_unknown");
  expect((await offer(altered, 1)).error).toBe("review_exists");
  expect(sent).toBe(3);
});
