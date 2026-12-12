import { createHash, sign } from "node:crypto";
import { boundedBytes } from "./dropbox";

export const hash = (s: string) => createHash("sha256").update(s).digest("hex");
export const today = (offset = 0, now = Date.now()) =>
  new Date(now + 10800000 + offset * 86400000).toISOString().slice(0, 10);
export function validDay(d: string) {
  return (
    /^\d{4}-\d\d-\d\d$/.test(d) &&
    Number.isFinite(Date.parse(d)) &&
    new Date(d).toISOString().slice(0, 10) === d
  );
}
const ownerId = 23397294;
const approvedRepoIds = new Set([
  "ce59b37dcd1416d648236ac73b47b18f",
  "f3e2b37d69a6879767278f34a58666a3",
  "c84b4068556fe58527fe01fee01497e9",
  "b712322d7e4b72d68172894acf2374dd",
  "10171290d6c9af2f654d3d815bb2f655",
  "7673a1762c67e61dd6dc8030e7ee3315",
  "611e296e3b5e9369913aace946082800",
  "7a707f14f8c4719eb2a898ec12ca4f61",
  "1b7712381162c4ea75a9333d3fb566ed",
]);
const github = "https://api.github.com";
export type Send = (url: string, options: RequestInit) => Promise<Response>;
export const send: Send = (url, options) =>
  fetch(url, {
    ...options,
    signal: AbortSignal.timeout(12000),
    redirect: "error",
  });
export async function readJson(r: Response) {
  if (!r.ok) {
    await r.body?.cancel();
    throw Error("upstream_" + r.status);
  }
  return JSON.parse((await boundedBytes(r, 1_000_000)).toString());
}
const json = (data: object) => ({
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(data),
});
export const ghHeaders = (token: string) => ({
  "User-Agent": "Take-private-studio",
  Accept: "application/vnd.github+json",
  Authorization: "Bearer " + token,
});
export function checkApp(app: any) {
  if (
    app.owner?.id !== ownerId ||
    !Number.isSafeInteger(app.id) ||
    !app.pem ||
    !/^[a-z0-9-]+$/.test(app.slug) ||
    app.permissions?.contents !== "read" ||
    Object.entries(app.permissions).some(
      ([p, v]) => !["contents", "metadata"].includes(p) || v !== "read",
    )
  )
    throw Error("app_permissions");
  return { id: app.id, pem: app.pem, slug: app.slug };
}

export async function installation(app: any, wire = send) {
  const enc = (obj: any) =>
    Buffer.from(JSON.stringify(obj)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const message =
    enc({ alg: "RS256", typ: "JWT" }) +
    "." +
    enc({ iss: String(app.id), iat: now - 60, exp: now + 420 });
  const jwt =
    message +
    "." +
    sign("RSA-SHA256", Buffer.from(message), app.pem).toString("base64url");
  const headers = ghHeaders(jwt);
  const list = await readJson(
    await wire(github + "/app/installations", { headers }),
  );
  const match = list.find(
    (x: any) =>
      x.account?.id === ownerId &&
      x.repository_selection === "selected" &&
      !x.suspended_at,
  );
  if (!match || !Number.isSafeInteger(match.id)) throw Error("github_install");
  const reply = await readJson(
    await wire(github + "/app/installations/" + match.id + "/access_tokens", {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ permissions: { contents: "read" } }),
    }),
  );
  if (
    !reply.token ||
    reply.permissions?.contents !== "read" ||
    Object.entries(reply.permissions).some(
      ([p, v]) => !["contents", "metadata"].includes(p) || v !== "read",
    )
  )
    throw Error("app_permissions");
  const page = await readJson(
    await wire(github + "/installation/repositories?per_page=100", {
      headers: ghHeaders(reply.token),
    }),
  );
  if (
    !page.repositories?.length ||
    page.total_count !== page.repositories.length ||
    !page.repositories.every(
      (r: any) =>
        r.owner?.id === ownerId &&
        approvedRepoIds.has(hash(String(r.id)).slice(0, 32)) &&
        /^[\w.-]+\/[\w.-]+$/.test(r.full_name),
    )
  )
    throw Error("repo_scope");
  return {
    token: reply.token,
    repos: page.repositories.map((r: any) => r.full_name) as string[],
  };
}

function event(
  date: string,
  kind: string,
  title: string,
  detail: string,
  source: string,
  identity: string,
  sensitive = true,
) {
  return {
    id: "src-" + hash(date + ":" + identity).slice(0, 24),
    date,
    time: null,
    kind,
    title: title.slice(0, 110),
    detail: detail.slice(0, 1800),
    source,
    sensitive,
    privacy: "private",
    public: false,
    confidence: "recorded",
  };
}
const restricted =
  /ребён|дет[ие]|семь[яие]|мам[ауе]|пап[ауе]|банк|карт[аыу]|телефон|адрес|переписк|паспорт|личн|болез|диагноз|интим|секс|врач|лекарств|парол|секрет|@|https?:|[0-9]{7}/i;
export function journal(doc: string, date: string) {
  const rows: any[] = [];
  let kind = "Дневник";
  const seen = new Set<string>();
  for (const line of doc.split(/\r?\n/)) {
    if (line.startsWith("#")) kind = line.replace(/^#+\s*/, "").slice(0, 60);
    if (!/^\s*(?:[-*]|\d+\.)\s+/.test(line)) continue;
    const body = line
      .replace(/^\s*(?:[-*]|\d+\.)\s+/, "")
      .replace(/\*\*/g, "")
      .replace(/\[([^\]]*)\]\([^)]+\)/g, "$1")
      .trim();
    if (body.length < 5 || seen.has(body)) continue;
    seen.add(body);
    rows.push(
      event(
        date,
        kind,
        body.split(". ")[0],
        body,
        "Diary",
        "journal:" + body,
        restricted.test(kind + " " + body),
      ),
    );
    if (rows.length >= 100) break;
  }
  // Only watch exports linked by this day's journal, never arbitrary Markdown URLs.
  const links = new Set(
    [
      ...doc.matchAll(
        /\/ledger\/raw\/(\d{4})\/(\d\d)\/(\d{4}-\d\d-\d\d)-watch-(\d{1,8})\.txt(?=\))/g,
      ),
    ]
      .filter(
        (m) =>
          m[3] === date && m[1] + m[2] === date.slice(0, 7).replace("-", ""),
      )
      .map((m) => m[4]),
  );
  for (const n of [...links].slice(0, 60)) {
    const clock =
      doc
        .split("\n")
        .find((x) => x.includes(date + "-watch-" + n + ".txt)"))
        ?.match(/\b\d\d:\d\d:\d\d\b/)?.[0] ?? null;
    rows.push({
      ...event(
        date,
        "Аудиозаметка",
        "Запись с часов №" + n,
        "Связана с дневником. Текст открывается отдельно.",
        "Gate через Diary",
        "watch:" + n,
      ),
      time: clock,
      watch: n,
    });
  }
  return rows;
}
export function meals(doc: string, date: string) {
  const result: any[] = [];
  let columns: string[] = [];
  for (const raw of doc.split(/\r?\n/)) {
    if (!raw.startsWith("|")) continue;
    const row = raw
      .replace(/^\||\|$/g, "")
      .replace(/\*/g, "")
      .split("|")
      .map((x) => x.trim());
    if (/ккал/i.test(raw)) {
      columns = row.map((cell) =>
        /ккал/i.test(cell)
          ? "kcal"
          : /^б/i.test(cell)
            ? "protein"
            : /^ж/i.test(cell)
              ? "fat"
              : /^у/i.test(cell)
                ? "carbs"
                : /сах/i.test(cell)
                  ? "sugar"
                  : /клет/i.test(cell)
                    ? "fiber"
                    : "",
      );
      continue;
    }
    const label = row[0];
    if (
      !columns.length ||
      !/[а-яa-z]/i.test(label) ||
      /^(итог|всего)/i.test(label)
    )
      continue;
    const calculated: Record<string, number> = {};
    columns.forEach((key, i) => {
      const v = row[i]?.replace(/\s/g, "").replace(",", ".");
      if (key && v && /^\d+(\.\d+)?$/.test(v) && Number.isFinite(+v))
        calculated[key] = +v;
    });
    const grams =
      label
        .match(/(\d+(?:[.,]\d+)?(?:\s*\+\s*\d+)*)\s*г(?![а-яё])/i)?.[1]
        ?.split("+")
        .reduce((n, g) => n + Number(g.replace(",", ".")), 0) ?? null;
    const basis = /готов|вар[её]н/i.test(label)
      ? "готовое"
      : /греч|горох|нут(?![а-я])|чечевиц|фасол|рис(?![а-я])|пшено|крупа/i.test(
            label,
          )
        ? "сухой вес по умолчанию"
        : "как записано";
    result.push({
      ...event(
        date,
        "Питание",
        label,
        label,
        "Diary / nutrition",
        "meal:" + result.length + ":" + label,
        restricted.test(label),
      ),
      meal: {
        name: label.split(",")[0],
        grams,
        basis,
        calculated,
        time: null,
        estimated: /[~≈]/.test(label),
      },
    });
    if (result.length >= 100) break;
  }
  return result;
}
type Install = Awaited<ReturnType<typeof installation>>;
const diary = (auth: Install) =>
  auth.repos.find((x) => x.toLowerCase().endsWith("/diary"));
export async function diaryFile(
  auth: Install,
  date: string,
  section: "journal" | "nutrition" | "ledger/raw",
  wire: Send,
  n?: string,
) {
  const repo = diary(auth);
  if (
    !repo ||
    !validDay(date) ||
    (section === "ledger/raw" && !/^\d{1,8}$/.test(n ?? ""))
  )
    throw Error("diary_scope");
  const filename =
    section === "ledger/raw" ? date + "-watch-" + n + ".txt" : date + ".md";
  const path =
    "data/" +
    section +
    "/" +
    date.slice(0, 7).replace("-", "/") +
    "/" +
    filename;
  const r = await wire(github + "/repos/" + repo + "/contents/" + path, {
    headers: {
      ...ghHeaders(auth.token),
      Accept: "application/vnd.github.raw+json",
    },
  });
  if (r.status === 404) {
    await r.body?.cancel();
    return null;
  }
  if (!r.ok) {
    await r.body?.cancel();
    throw Error("github_read");
  }
  return (await boundedBytes(r, 200000)).toString();
}
export async function githubDay(auth: Install, date: string, wire: Send) {
  const rows: any[] = [],
    gaps: string[] = [];
  if (diary(auth)) {
    const doc = await diaryFile(auth, date, "journal", wire);
    if (doc) rows.push(...journal(doc, date));
    else gaps.push("journal");
    const food = await diaryFile(auth, date, "nutrition", wire);
    if (food) rows.push(...meals(food, date));
    else gaps.push("nutrition");
  } else gaps.push("diary");
  for (const repo of auth.repos) {
    if (repo === diary(auth)) continue;
    const params = new URLSearchParams({
      since: date + "T00:00:00+03:00",
      until: date + "T23:59:59+03:00",
      per_page: "60",
    });
    let list;
    try {
      const response = await wire(
        github + "/repos/" + repo + "/commits?" + params,
        { headers: ghHeaders(auth.token) },
      );
      if (response.status === 409) {
        await response.body?.cancel();
        continue;
      }
      list = await readJson(response);
      if (!Array.isArray(list)) throw Error("github_read");
    } catch {
      gaps.push("unavailable:" + repo);
      continue;
    }
    if (list.length === 60) gaps.push("limit:" + repo);
    const hits = list.filter(
      (x: any) =>
        typeof x.sha === "string" &&
        x.commit?.message &&
        /merge pull request|\(#\d+\)|release|запуск|выпуск|сохранить|исследован|результат|^feat[:(]/i.test(
          x.commit.message.split("\n")[0],
        ),
    );
    if (!hits.length) continue;
    const name = repo.split("/")[1];
    const text =
      name.toLowerCase() === "money"
        ? "Изменения финансового проекта скрыты"
        : hits
            .slice(0, 5)
            .map((x: any) => x.commit.message.split("\n")[0].slice(0, 165))
            .join(" · ");
    rows.push({
      ...event(
        date,
        "Проект",
        name + " · на проверку",
        text,
        "GitHub",
        "repo:" + repo,
      ),
      projects: [name],
      confidence: "candidate",
      refs: hits.map((x: any) => x.sha),
    });
  }
  return { rows, gaps, repos: auth.repos.length };
}
export const folders = ["/Camera Uploads", "/Alpha/Voice"];
const boxAPI = "https://api.dropboxapi.com/2/files/";
export const scopes = "files.metadata.read files.content.read";
export async function exchange(form: Record<string, string>, wire: Send) {
  const res = await readJson(
    await wire("https://api.dropboxapi.com/oauth2/token", {
      method: "POST",
      body: new URLSearchParams(form),
    }),
  );
  if (
    !res.access_token ||
    (res.scope &&
      res.scope.split(" ").some((s: string) => !scopes.split(" ").includes(s)))
  )
    throw Error("box_scope");
  return res;
}
export async function boxCheck(token: string, wire: Send) {
  for (const path of folders) {
    const res = await readJson(
      await wire(boxAPI + "get_metadata", {
        ...json({ path }),
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer " + token,
        },
      }),
    );
    if (res[".tag"] !== "folder" || res.path_lower !== path.toLowerCase())
      throw Error("box_scope");
  }
}
export function permittedPath(path: string) {
  return (
    typeof path === "string" &&
    folders.some(
      (root) =>
        path.toLowerCase().startsWith(root.toLowerCase() + "/") &&
        !/[\/\\\x00-\x1f]/.test(path.slice(root.length + 1)),
    ) &&
    /\.(jpg|jpeg|png|heic|mov|mp4|wav|m4a|mp3)$/i.test(path)
  );
}
export async function boxDay(token: string, date: string, wire: Send) {
  const rows: any[] = [],
    gaps: string[] = [],
    seen = new Set<string>();
  const headers = {
    "Content-Type": "application/json",
    Authorization: "Bearer " + token,
  };
  for (const path of folders) {
    const query = path === folders[0] ? date : date.replaceAll("-", "");
    let cursor = "";
    for (let page = 0; page < 4; page++) {
      const body = cursor
        ? { cursor }
        : { query, options: { path, filename_only: true, max_results: 100 } };
      const result = await readJson(
        await wire(boxAPI + (cursor ? "search/continue_v2" : "search_v2"), {
          ...json(body),
          headers,
        }),
      );
      for (const hit of result.matches) {
        const f = hit.metadata?.metadata;
        if (
          f?.[".tag"] !== "file" ||
          !permittedPath(f.path_display) ||
          !f.path_display.toLowerCase().startsWith(path.toLowerCase() + "/") ||
          !f.name.includes(query)
        )
          continue;
        const id = f.content_hash || f.id;
        if (!id || seen.has(id)) continue;
        seen.add(id);
        const kind = /\.(mov|mp4)$/i.test(f.name)
          ? "Видео"
          : /\.(m4a|mp3|wav)$/i.test(f.name)
            ? "Аудио"
            : "Фото";
        const m = f.name
          .slice(f.name.indexOf(query) + query.length)
          .match(/^[ _](\d\d)\.?(\d\d)\.?(\d\d)/);
        const time = m ? [m[1], m[2], m[3]].join(":") : null;
        const number =
          path === folders[1]
            ? f.name.match(/Голос\s+(\d{1,8})/i)?.[1]
            : undefined;
        rows.push({
          ...event(
            date,
            kind,
            kind + (time ? " · " + time : ""),
            "Время по имени файла · " + Math.ceil(f.size / 1024) + " КБ",
            "Dropbox",
            "file:" + id,
          ),
          time,
          asset: {
            path: f.path_display,
            hash: f.content_hash,
            size: f.size,
            ref: f.id,
          },
          voice: number,
        });
      }
      if (!result.has_more) break;
      if (!result.cursor || page === 3) {
        gaps.push("limit:" + path);
        break;
      }
      cursor = result.cursor;
    }
  }
  return { rows, gaps };
}
export async function thumbnail(token: string, path: string, wire: Send) {
  if (
    !permittedPath(path) ||
    !path.toLowerCase().startsWith("/camera uploads/") ||
    !/\.(jpe?g|png|heic)$/i.test(path)
  )
    throw Error("box_scope");
  const arg = JSON.stringify({
    resource: { ".tag": "path", path },
    format: "jpeg",
    size: "w640h480",
    mode: "bestfit",
  }).replace(
    /[\u007f-\uffff]/g,
    (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"),
  );
  const r = await wire(
    "https://content.dropboxapi.com/2/files/get_thumbnail_v2",
    {
      method: "POST",
      headers: { Authorization: "Bearer " + token, "Dropbox-API-Arg": arg },
    },
  );
  if (!r.ok) throw Error("thumbnail");
  const data = await boundedBytes(r, 600000);
  if (data[0] !== 255 || data[1] !== 216) throw Error("thumbnail");
  return data;
}
