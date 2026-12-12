import { reviews } from "./reviews";
import type { Database } from "bun:sqlite";
import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  createHash,
  timingSafeEqual,
} from "node:crypto";
import { boundedBytes } from "./dropbox";
import {
  type Send,
  send,
  today,
  validDay,
  hash,
  installation,
  checkApp,
  githubDay,
  diaryFile,
  boxCheck,
  boxDay,
  exchange,
  thumbnail,
  readJson,
  scopes,
} from "./sources";

const nonce = () => randomBytes(24).toString("base64url");
const headers = {
  "Cache-Control": "private, no-store",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
};
const answer = (
  data: unknown,
  status = 200,
  extra: Record<string, string> = {},
) => Response.json(data, { headers: { ...headers, ...extra }, status });
const fail = (error: string, status = 400) => answer({ error }, status);
const equal = (x: string, y: string) =>
  !!x &&
  !!y &&
  Buffer.byteLength(x) === Buffer.byteLength(y) &&
  timingSafeEqual(Buffer.from(x), Buffer.from(y));
const prefix = "/v1/sources/";
const allowedErr =
  /^(github_install|repo_scope|app_permissions|github_read|box_scope|busy|missing|telegram_busy|pair_expired|webhook_unknown|review_exists|review_unknown|snapshot_limit|scope_changed|upstream_\d{3}|day_invalid|not_configured|reconnect|invalid_input)$/;
const safe = (e: unknown) =>
  e instanceof Error && allowedErr.test(e.message)
    ? e.message
    : "source_unavailable";
async function body(req: Request, max = 8192) {
  if (
    !req.headers.get("content-type")?.startsWith("application/json") ||
    !req.body
  )
    throw Error("invalid_input");
  const data = JSON.parse(
    (await boundedBytes(new Response(req.body), max)).toString(),
  );
  if (!data || typeof data !== "object") throw Error("invalid_input");
  return data;
}
export function connections(
  db: Database,
  origin: string,
  access: string,
  wire: Send = send,
) {
  const review = reviews(db, wire);
  const key = createHash("sha256")
    .update("take-sources-v1\0" + access)
    .digest();
  db.exec(
    "CREATE TABLE IF NOT EXISTS source_store(id TEXT PRIMARY KEY, payload BLOB NOT NULL, updated INTEGER NOT NULL); CREATE TABLE IF NOT EXISTS source_updates(bot TEXT, seq INTEGER, ts INTEGER, PRIMARY KEY(bot,seq))",
  );
  function get(id: string) {
    const row = db
      .query<any, [string]>("SELECT payload FROM source_store WHERE id=?")
      .get(id);
    if (!row) return null;
    try {
      const sealed = Buffer.from(row.payload),
        c = createDecipheriv("aes-256-gcm", key, sealed.subarray(0, 12));
      c.setAAD(Buffer.from(id));
      c.setAuthTag(sealed.subarray(12, 28));
      return JSON.parse(
        Buffer.concat([c.update(sealed.subarray(28)), c.final()]).toString(),
      );
    } catch {
      throw Error("reconnect");
    }
  }
  function put(id: string, obj: any) {
    const iv = randomBytes(12),
      c = createCipheriv("aes-256-gcm", key, iv);
    c.setAAD(Buffer.from(id));
    const data = Buffer.concat([c.update(JSON.stringify(obj)), c.final()]);
    const sealed = Buffer.concat([iv, c.getAuthTag(), data]);
    if (sealed.length > 480000) throw Error("snapshot_limit");
    db.run("INSERT OR REPLACE INTO source_store VALUES(?,?,?)", [
      id,
      sealed,
      Date.now(),
    ]);
  }
  const remove = (id: string) =>
    db.run("DELETE FROM source_store WHERE id=?", [id]);
  const busy = new Set<string>();
  async function once<T>(id: string, f: () => Promise<T>) {
    if (busy.has(id)) throw Error("busy");
    busy.add(id);
    try {
      return await f();
    } finally {
      busy.delete(id);
    }
  }
  const originOK = /^https:\/\/[a-zA-Z0-9.-]+$/.test(origin);
  const callback = (kind: string) => origin + prefix + kind + "/return";
  const start = (kind: string, data: any) => {
    if (!originOK) throw Error("not_configured");
    const browser = nonce(),
      state = nonce();
    const ticket = {
      ...data,
      state,
      browser: hash(browser),
      until: Date.now() + 600000,
    };
    put("pending-" + kind, ticket);
    const cookie = {
      "Set-Cookie":
        "__Host-take-" +
        kind +
        "=" +
        browser +
        "; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=600",
    };
    if (kind === "github") {
      return answer(
        {
          action: "https://github.com/settings/apps/new?state=" + state,
          manifest: {
            name: "Take private " + nonce().slice(0, 8),
            url: origin + "/studio",
            public: false,
            redirect_url: callback(kind),
            hook_attributes: { url: origin + prefix + "unused", active: false },
            default_permissions: { contents: "read" },
            default_events: [],
            request_oauth_on_install: false,
            description: "Private read-only editorial sources for Take",
          },
        },
        200,
        cookie,
      );
    }
    const query = new URLSearchParams({
      client_id: data.appKey,
      redirect_uri: callback(kind),
      response_type: "code",
      scope: scopes,
      state,
      token_access_type: "offline",
      code_challenge_method: "S256",
      code_challenge: createHash("sha256")
        .update(data.verifier)
        .digest("base64url"),
    });
    return answer(
      { link: "https://www.dropbox.com/oauth2/authorize?" + query },
      200,
      cookie,
    );
  };
  async function finish(kind: string, req: Request, url: URL) {
    const ticket = get("pending-" + kind),
      code = url.searchParams.get("code") ?? "";
    const cookie = (req.headers.get("cookie") || "")
      .split(/;\s*/)
      .find((x) => x.startsWith("__Host-take-" + kind + "="))
      ?.split("=")[1];
    if (
      !ticket ||
      ticket.until < Date.now() ||
      !equal(ticket.state, url.searchParams.get("state") || "") ||
      !cookie ||
      !equal(ticket.browser, hash(cookie)) ||
      !/^[-A-Za-z0-9_.]{6,512}$/.test(code)
    )
      return fail("authorization_expired", 403);
    remove("pending-" + kind);
    let link = "/studio#sources";
    if (kind === "github") {
      const reply = await readJson(
        await wire(
          "https://api.github.com/app-manifests/" + code + "/conversions",
          {
            method: "POST",
            headers: {
              "User-Agent": "Take-private-studio",
              Accept: "application/vnd.github+json",
            },
          },
        ),
      );
      const app = checkApp(reply);
      put(kind, app);
      link = "https://github.com/apps/" + app.slug + "/installations/new";
    } else {
      const grant = await exchange(
        {
          grant_type: "authorization_code",
          code,
          client_id: ticket.appKey,
          code_verifier: ticket.verifier,
          redirect_uri: callback(kind),
        },
        wire,
      );
      if (
        !grant.refresh_token ||
        !grant.scope ||
        !scopes.split(" ").every((x) => grant.scope.split(" ").includes(x))
      )
        throw Error("box_scope");
      await boxCheck(grant.access_token, wire);
      put(kind, { appKey: ticket.appKey, refresh: grant.refresh_token });
    }
    return new Response(null, {
      status: 303,
      headers: {
        ...headers,
        Location: link,
        "Set-Cookie":
          "__Host-take-" +
          kind +
          "=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0",
      },
    });
  }
  const dbToken = async (app: any) =>
    (
      await exchange(
        {
          grant_type: "refresh_token",
          client_id: app.appKey,
          refresh_token: app.refresh,
        },
        wire,
      )
    ).access_token;
  const snapshot = (date: string) => get("day:" + date);
  function events(day: any) {
    const rows = [...(day?.github?.rows || [])];
    for (const item of day?.dropbox?.rows || []) {
      const link =
        item.voice &&
        rows.find(
          (x: any) => x.watch && Number(x.watch) === Number(item.voice),
        );
      if (link) {
        link.asset = item.asset;
        link.source = "Gate через Diary + Dropbox";
      } else rows.push(item);
    }
    return rows.sort((a, b) => (a.time || "99").localeCompare(b.time || "99"));
  }
  function view(date: string) {
    const day = snapshot(date);
    return {
      date,
      events: events(day),
      stories: [],
      preliminary: true,
      checked: day?.checked,
      errors: day?.errors || {},
      github: day?.github && {
        repos: day.github.repos,
        at: day.github.at,
        gaps: day.github.gaps,
      },
      dropbox: day?.dropbox && { at: day.dropbox.at, gaps: day.dropbox.gaps },
    };
  }
  async function collect(dates: string[]) {
    return once("sync", async () => {
      const gh = get("github"),
        drop = get("dropbox");
      if (!gh && !drop) throw Error("missing");
      let auth, token, ghError, dropError;
      if (gh)
        try {
          auth = await installation(gh, wire);
        } catch (e) {
          ghError = safe(e);
        }
      if (drop)
        try {
          token = await dbToken(drop);
        } catch (e) {
          dropError = safe(e);
        }
      for (const date of dates) {
        const previous = snapshot(date) || {};
        const record: any = { checked: Date.now(), errors: {} };
        if (gh) {
          try {
            if (!auth || ghError) throw Error(ghError);
            record.github = {
              ...(await githubDay(auth, date, wire)),
              at: Date.now(),
            };
          } catch (e) {
            ghError = safe(e);
            record.errors.github = ghError;
            record.github = previous.github;
          }
        }
        if (drop) {
          try {
            if (!token || dropError) throw Error(dropError);
            record.dropbox = {
              ...(await boxDay(token, date, wire)),
              at: Date.now(),
            };
          } catch (e) {
            dropError = safe(e);
            record.errors.dropbox = dropError;
            record.dropbox = previous.dropbox;
          }
        }
        if (
          JSON.stringify(get("github")) !== JSON.stringify(gh) ||
          JSON.stringify(get("dropbox")) !== JSON.stringify(drop)
        )
          throw Error("scope_changed");
        db.transaction(() => {
          put("day:" + date, record);
          db.run(
            "DELETE FROM source_store WHERE id LIKE 'day:%' AND id NOT IN (SELECT id FROM source_store WHERE id LIKE 'day:%' ORDER BY updated DESC LIMIT 31)",
          );
        })();
      }
      return view(dates[0]);
    });
  }
  async function botAPI(token: string, action: string, params: object = {}) {
    const reply = await readJson(
      await wire("https://api.telegram.org/bot" + token + "/" + action, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(params),
      }),
    );
    if (!reply.ok) throw Error("telegram_failed");
    return reply.result;
  }
  const webhook = origin + prefix + "telegram/update";
  async function connectBot(token: string) {
    if (
      !originOK ||
      typeof token !== "string" ||
      !/^\d{6,16}:[\w-]{25,80}$/.test(token)
    )
      throw Error("invalid_input");
    const existing = get("telegram");
    if (existing && !equal(existing.token, token)) throw Error("telegram_busy");
    const me = await botAPI(token, "getMe"),
      info = await botAPI(token, "getWebhookInfo");
    if (
      !me.is_bot ||
      !Number.isSafeInteger(me.id) ||
      !/^[a-z0-9_]{5,32}$/i.test(me.username) ||
      (info.url && (!existing || info.url !== webhook)) ||
      (!existing && info.pending_update_count > 0)
    )
      throw Error("telegram_busy");
    const bot = existing || {
      token,
      name: me.username,
      id: me.id,
      secret: nonce(),
    };
    put("telegram", bot);
    if (info.url !== webhook) {
      try {
        await botAPI(token, "setWebhook", {
          url: webhook,
          secret_token: bot.secret,
          allowed_updates: ["message", "callback_query"],
          max_connections: 1,
          drop_pending_updates: false,
        });
      } catch {
        throw Error("webhook_unknown");
      }
      if ((await botAPI(token, "getWebhookInfo")).url !== webhook)
        throw Error("webhook_unknown");
    }
    bot.ready = true;
    put("telegram", bot);
    return answer({ name: bot.name, ready: true });
  }
  function pair() {
    const bot = get("telegram");
    if (!bot?.ready || bot.owner) throw Error("telegram_busy");
    const key = nonce();
    put("pair", { nonce: hash(key), expires: Date.now() + 600000 });
    return answer({ link: "https://t.me/" + bot.name + "?start=" + key });
  }
  function confirm(id: string) {
    const bot = get("telegram"),
      attempt = get("pair");
    if (
      !bot?.ready ||
      bot.owner ||
      !attempt?.candidate ||
      attempt.expires < Date.now() ||
      String(attempt.candidate) !== id
    )
      throw Error("pair_expired");
    bot.owner = attempt.candidate;
    put("telegram", bot);
    remove("pair");
    return answer({ paired: true });
  }
  const project = (date: string) =>
    db
      .query<any, [string]>(
        "SELECT revision,payload,digest FROM studio_days WHERE owner='owner' AND day=? ORDER BY revision DESC LIMIT 1",
      )
      .get(date);
  function botReply(bot: any, u: any) {
    const msg = u.message || u.callback_query?.message;
    const sender = u.callback_query?.from || msg?.from;
    if (
      !Number.isSafeInteger(u.update_id) ||
      msg?.chat?.type !== "private" ||
      !Number.isSafeInteger(sender?.id) ||
      sender.is_bot ||
      sender.id !== msg.chat.id
    )
      return answer({});
    if (!bot.owner) {
      const attempt = get("pair");
      const start = /^\/start ([\w-]{32})$/.exec(u.message?.text || "");
      if (
        start &&
        attempt &&
        !attempt.candidate &&
        attempt.expires > Date.now() &&
        equal(attempt.nonce, hash(start[1]))
      ) {
        put("pair", { candidate: sender.id, expires: attempt.expires });
        return answer({
          method: "sendMessage",
          chat_id: sender.id,
          text:
            "Вернитесь в Take и сверьте свой Telegram ID " +
            sender.id +
            ". До подтверждения доступ закрыт.",
        });
      }
      return answer({});
    }
    if (sender.id !== bot.owner) return answer({});
    const fresh = db.run("INSERT OR IGNORE INTO source_updates VALUES(?,?,?)", [
      String(bot.id),
      u.update_id,
      Date.now(),
    ]);
    if (!fresh.changes) return answer({});
    db.run("DELETE FROM source_updates WHERE ts<?", [
      Date.now() - 3 * 86400000,
    ]);
    const command = String(u.message?.text ?? u.callback_query?.data ?? "")
      .toLowerCase()
      .trim();
    const receipt = /^(ok|edit):([a-f0-9]{32})$/.exec(
      u.callback_query?.data || "",
    );
    if (receipt)
      return answer({
        method: "answerCallbackQuery",
        callback_query_id: u.callback_query.id,
        text: review.decide.immediate(bot, receipt[1], receipt[2]),
        show_alert: true,
      });
    const date = today(/вчера|yesterday/.test(command) ? -1 : 0);
    const item = project(date),
      p = item && JSON.parse(item.payload),
      rows = events(snapshot(date));
    const count = rows.length || p?.events?.length || 0;
    const countIdeas =
      p?.stories?.length ??
      Math.min(10, rows.filter((x: any) => !x.sensitive).length);
    let text =
      "Take · " +
      date +
      " МСК\nСобытия: " +
      count +
      " · идеи: " +
      countIdeas +
      ".";
    if (/расход|бюджет|\/budget/.test(command))
      text =
        "Бесплатная сборка в браузере · $0 / 0 ₽. Платная смета не рассчитана. Бот не может разрешать расходы или публикации.";
    else if (/сценари|\/scripts/.test(command))
      text =
        "Сохранённых сценариев за " +
        date +
        ": " +
        (p?.stories?.length || 0) +
        ". Просмотр в закрытой студии.";
    else if (/аниматик|ролик|видео/.test(command))
      text =
        "Откройте раздел «Студия» в Take. Передать файл себе можно в разделе «Согласования».";
    else if (u.message?.voice)
      text =
        "Для голосовых используйте запись с часов через Gate. Бот не запускает распознавание.";
    if (u.callback_query)
      return answer({
        method: "answerCallbackQuery",
        callback_query_id: u.callback_query.id,
        text: text.slice(0, 190),
        show_alert: true,
      });
    return answer({
      method: "sendMessage",
      chat_id: bot.owner,
      protect_content: true,
      text,
      reply_markup: {
        inline_keyboard: [
          [
            { text: "Сегодня", callback_data: "/today" },
            { text: "Вчера", callback_data: "/yesterday" },
            { text: "Сценарии", callback_data: "/scripts" },
          ],
          [{ text: "Открыть Take", url: origin + "/studio#sources" }],
        ],
      },
    });
  }
  function status() {
    const gh = get("github"),
      bot = get("telegram"),
      attempt = get("pair"),
      plan = get("plan");
    return answer({
      github: gh?.slug ?? null,
      dropbox: !!get("dropbox"),
      telegram: bot?.name ?? null,
      ready: !!bot?.ready,
      paired: !!bot?.owner,
      recipient: bot?.owner ? hash(bot.secret + ":" + bot.owner) : null,
      candidate: attempt?.expires > Date.now() ? attempt.candidate : null,
      plan,
      origin: originOK,
      day: snapshot(today())?.checked ?? null,
    });
  }
  async function disconnect(kind: string) {
    if (!["github", "dropbox", "telegram"].includes(kind))
      return fail("invalid_input");
    if (kind === "telegram") {
      const t = get(kind);
      if (t) {
        const result = await botAPI(t.token, "getWebhookInfo");
        if (result.url === webhook)
          await botAPI(t.token, "deleteWebhook", {
            drop_pending_updates: false,
          });
      }
      remove("pair");
    } else {
      db.run("DELETE FROM source_store WHERE id LIKE 'day:%'");
      remove("plan");
    }
    remove(kind);
    remove("pending-" + kind);
    return status();
  }
  const tick = async (now = Date.now()) => {
    const plan = get("plan");
    if (!plan?.hours || plan.next > now || busy.has("sync")) return;
    put("plan", { hours: plan.hours, next: now + plan.hours * 3600000 });
    try {
      await collect([today(0, now), today(-1, now)]);
    } catch (e) {
      if (get("plan")) put("plan", { ...get("plan"), error: safe(e) });
    }
  };
  async function route(req: Request, url: URL, authenticated: boolean) {
    if (!url.pathname.startsWith(prefix)) return null;
    if (access.length < 32) return fail("not_configured", 503);
    const path = url.pathname.slice(prefix.length);
    try {
      if (path === "telegram/update" && req.method === "POST") {
        const bot = get("telegram");
        if (
          !bot?.ready ||
          !equal(
            req.headers.get("X-Telegram-Bot-Api-Secret-Token") || "",
            bot.secret,
          )
        )
          return fail("unauthorized", 401);
        const update = await body(req, 65536);
        if (!equal(get("telegram")?.secret || "", bot.secret))
          return fail("unauthorized", 401);
        return botReply(bot, update);
      }
      if (
        (path === "github/return" || path === "dropbox/return") &&
        req.method === "GET"
      ) {
        return await once("link", () => finish(path.split("/")[0], req, url));
      }
      if (!authenticated) return fail("unauthorized", 401);
      if (path === "status" && req.method === "GET") return status();
      if (req.method !== "POST") return fail("method", 405);
      if (path === "telegram/review") {
        const bot = get("telegram");
        return answer(
          await review.offer(
            bot,
            req,
            () =>
              get("telegram")?.owner === bot?.owner &&
              get("telegram")?.secret === bot?.secret,
          ),
        );
      }
      const data = await body(req);
      if (
        path === "sync" ||
        path === "day" ||
        path === "watch" ||
        path === "photo"
      ) {
        if (typeof data.date !== "string" || !validDay(data.date))
          return fail("day_invalid");
        if (path === "sync") return answer(await collect([data.date]));
        const v = view(data.date);
        if (path === "day") return answer(v);
        const row = v.events.find((x: any) => x.id === data.id);
        if (path === "watch" && row?.watch) {
          const auth = await installation(get("github"), wire);
          const text = await diaryFile(
            auth,
            data.date,
            "ledger/raw",
            wire,
            row.watch,
          );
          return text ? answer({ text }) : fail("missing", 404);
        }
        if (path === "photo" && row?.kind === "Фото" && row.asset) {
          const bytes = await thumbnail(
            await dbToken(get("dropbox")),
            row.asset.path,
            wire,
          );
          return new Response(bytes, {
            headers: { ...headers, "Content-Type": "image/jpeg" },
          });
        }
        return fail("missing", 404);
      }
      return await once("link", async () => {
        if (path === "github/start" && !get("github"))
          return start("github", {});
        if (
          path === "dropbox/start" &&
          !get("dropbox") &&
          typeof data.appKey === "string" &&
          /^[a-z0-9]{8,50}$/i.test(data.appKey)
        )
          return start("dropbox", {
            appKey: data.appKey,
            verifier: nonce() + nonce(),
          });
        if (path === "telegram/start") return connectBot(data.token);
        if (path === "telegram/pair") return pair();
        if (path === "telegram/confirm") return confirm(data.id);
        if (path === "disconnect") return disconnect(data.provider);
        if (path === "schedule" && [0, 3, 6, 12, 24].includes(data.hours)) {
          if (data.hours && !get("github") && !get("dropbox"))
            return fail("missing");
          put("plan", { hours: data.hours, next: Date.now() });
          return status();
        }
        return fail("invalid_input");
      });
    } catch (e) {
      return fail(safe(e), safe(e) === "busy" ? 409 : 400);
    }
  }
  return { route, tick };
}
