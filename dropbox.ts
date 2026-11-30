import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { rename, writeFile } from "node:fs/promises";

const api = "https://api.dropboxapi.com/2";
const content = "https://content.dropboxapi.com/2";
const blockSize = 4 * 1024 * 1024;
const legacyRoot = "/Alpha/TAKE";

function validSegment(part: string) {
  return part !== "" && part !== "." && part !== ".." && !/[\x00-\x1f\\]/.test(part);
}

function pathIn(root: string, value: unknown): value is string {
  return typeof value === "string" && value.length <= 500 &&
    value.toLowerCase().startsWith(root.toLowerCase() + "/") &&
    value.split("/").slice(1).every(validSegment);
}

function fileNameArg(value: object) {
  return JSON.stringify(value).replace(/[\u007f-\uffff]/g, char =>
    "\\u" + char.charCodeAt(0).toString(16).padStart(4, "0"));
}

async function dropboxHash(file: Blob) {
  const contentHash = createHash("sha256");
  for (let start = 0; start < file.size; start += blockSize) {
    const block = new Uint8Array(await file.slice(start, start + blockSize).arrayBuffer());
    contentHash.update(createHash("sha256").update(block).digest());
  }
  return contentHash.digest("hex");
}

export async function boundedBytes(response: Response, maximum: number) {
  if (!response.body || Number(response.headers.get("content-length")) > maximum) {
    await response.body?.cancel();
    throw new Error("file_too_large");
  }
  const chunks = [];
  let length = 0;
  for await (const chunk of response.body) {
    length += chunk.length;
    if (length > maximum) throw new Error("file_too_large");
    chunks.push(chunk);
  }
  if (length === 0) throw new Error("empty_file");
  return Buffer.concat(chunks, length);
}

export const dropboxCallbackPath = "/v1/integrations/dropbox/callback";

export function createDropbox(env: typeof Bun.env, dataDirectory: string) {
  const appKey = env.DROPBOX_APP_KEY;
  const secret = env.DROPBOX_APP_SECRET;
  let refreshToken = env.DROPBOX_REFRESH_TOKEN;
  const namespace = env.DROPBOX_NAMESPACE_ID;
  const appFolder = env.TAKE_DROPBOX_APP_FOLDER;
  const workspace = env.TAKE_DROPBOX_WORKSPACE;
  const root = appFolder ? appFolder + (workspace ? "/" + workspace : "") : legacyRoot;
  const publicAppFolder = env.TAKE_DROPBOX_DISPLAY_FOLDER || appFolder;
  const publicRoot = publicAppFolder ? publicAppFolder + (workspace ? "/" + workspace : "") : legacyRoot;
  const validPath = (value: unknown): value is string => pathIn(root, value) || pathIn(publicRoot, value);
  const journalPath = (value: string | null) => value && pathIn(root, value) ? publicRoot + value.slice(root.length) : value;
  const validHistoryPath = (value: unknown): value is string => validPath(value) || pathIn(legacyRoot, value);
  const results = env.TAKE_DROPBOX_RESULTS || root + "/Готовые результаты";
  const originals = env.TAKE_DROPBOX_ORIGINALS || root + "/Исходники";
  const validRoot = appFolder
    ? /^\/Apps\/[^/]+$/.test(appFolder) && validSegment(appFolder.slice(6)) && (!workspace || (validSegment(workspace) && !workspace.includes("/"))) && !namespace
    : !workspace && (!namespace || /^\d+$/.test(namespace));
  const validDisplay = !env.TAKE_DROPBOX_DISPLAY_FOLDER ||
    Boolean(appFolder && /^\/[^/]+\/[^/]+$/.test(publicAppFolder!) &&
      publicAppFolder!.split("/").slice(1).every(validSegment) &&
      publicAppFolder!.split("/").at(-1) === appFolder.split("/").at(-1));
  const validFolders = validRoot && validDisplay && validPath(results) && validPath(originals);
  const oauthOrigin = env.TAKE_DROPBOX_OAUTH_ORIGIN;
  const callback = oauthOrigin && /^https:\/\/[a-z0-9.-]+$/.test(oauthOrigin) ? oauthOrigin + dropboxCallbackPath : null;
  const canConnect = Boolean(callback && appKey && appFolder && workspace && validFolders && !secret);
  const credentialFile = dataDirectory + "/dropbox-connection.json";
  if (canConnect && !refreshToken) {
    try {
      const saved = JSON.parse(readFileSync(credentialFile, "utf8"));
      if (saved.appKey === appKey && saved.root === root && typeof saved.refreshToken === "string") refreshToken = saved.refreshToken;
    } catch {}
  }
  const configured = () => Boolean(appKey && refreshToken && (secret || canConnect) && validFolders);
  let access: { token: string; until: number } | undefined;
  let refreshing: Promise<string> | undefined;
  let pending: { state: string; verifier: string; expires: number } | undefined;
  let connecting = false;
  const apiPath = (path: string) => appFolder
    ? path.slice((path.toLowerCase().startsWith(appFolder.toLowerCase() + "/") ? appFolder : publicAppFolder!).length)
    : path;

  function displayPath(returned: string | undefined, expected: string) {
    if (!returned) return expected;
    const expanded = appFolder && returned.toLowerCase() === apiPath(expected).toLowerCase() ? appFolder + returned : returned;
    return validPath(expanded) && expanded.toLowerCase() === expected.toLowerCase() ? expanded : expected;
  }

  async function token() {
    if (!configured()) throw new Error("dropbox_not_configured");
    if (access && access.until > Date.now() + 30_000) return access.token;
    if (refreshing) return refreshing;
    refreshing = (async () => {
      const response = await fetch("https://api.dropboxapi.com/oauth2/token", {
        method: "POST",
        body: new URLSearchParams({
          grant_type: "refresh_token", refresh_token: refreshToken!, client_id: appKey!,
          ...(secret ? { client_secret: secret } : {}),
        }),
        signal: AbortSignal.timeout(15_000), redirect: "error",
      });
      const result = await response.json().catch(() => null) as { access_token?: string; expires_in?: number } | null;
      if (!response.ok || !result?.access_token || !(Number(result.expires_in) > 0)) throw new Error("dropbox_auth_failed");
      access = { token: result.access_token, until: Date.now() + Number(result.expires_in) * 1000 };
      return access.token;
    })().finally(() => { refreshing = undefined; });
    return refreshing;
  }

  async function call(host: string, endpoint: string, body: BodyInit | null, type?: string, arg?: object) {
    async function request() {
      const headers = new Headers({ Authorization: "Bearer " + await token() });
      if (namespace) headers.set("Dropbox-API-Path-Root", JSON.stringify({ ".tag": "namespace_id", namespace_id: namespace }));
      if (type) headers.set("Content-Type", type);
      if (arg) headers.set("Dropbox-API-Arg", fileNameArg(arg));
      return fetch(host + "/files/" + endpoint, { method: "POST", body, headers,
        signal: AbortSignal.timeout(60_000), redirect: "error" });
    }
    const response = await request();
    if (response.status !== 401) return response;
    await response.body?.cancel();
    access = undefined;
    return request();
  }

  function metadata(endpoint: string, args: object) {
    return call(api, endpoint, JSON.stringify(args), "application/json");
  }

  async function ensureFolder(path: string) {
    const response = await metadata("create_folder_v2", { path: apiPath(path), autorename: false });
    if (response.ok) {
      await response.body?.cancel();
      return;
    }
    if (response.status === 409 && (await response.text()).includes("path/conflict/folder")) return;
    if (!response.bodyUsed) await response.body?.cancel();
    throw new Error("dropbox_folder_" + response.status);
  }

  async function download(path: string, maximum: number) {
    if (!validPath(path)) throw new Error("invalid_dropbox_path");
    const response = await call(content, "download", null, undefined, { path: apiPath(path) });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error("dropbox_download_" + response.status);
    }
    return boundedBytes(response, maximum);
  }

  async function upload(folder: string, name: string, file: Blob) {
    if (folder !== results && folder !== originals) throw new Error("invalid_dropbox_path");
    const path = folder + "/" + name;
    if (!validPath(path)) throw new Error("invalid_dropbox_path");
    const target = apiPath(path);
    const hash = await dropboxHash(file);
    const send = () => call(content, "upload", file, "application/octet-stream",
      { path: target, mode: "add", autorename: false, strict_conflict: true, content_hash: hash });
    let response = await send();
    if (response.status === 409) {
      const conflict = await response.json().catch(() => null) as { error_summary?: string } | null;
      if (conflict?.error_summary?.startsWith("path/not_found")) {
        if (workspace) await ensureFolder(root);
        await ensureFolder(folder);
        response = await send();
      }
      if (response.status === 409) {
        if (!response.bodyUsed) await response.body?.cancel();
        const existing = await metadata("get_metadata", { path: target });
        if (!existing.ok) {
          await existing.body?.cancel();
          throw new Error("dropbox_upload_conflict");
        }
        const saved = await existing.json() as { content_hash?: string; path_display?: string };
        if (saved.content_hash !== hash) throw new Error("dropbox_upload_conflict");
        return displayPath(saved.path_display, path);
      }
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error("dropbox_upload_" + response.status);
    }
    const saved = await response.json() as { path_display?: string };
    return displayPath(saved.path_display, path);
  }

  const privateHeaders = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" };

  function startOAuth() {
    if (!canConnect) return Response.json({ error: "dropbox_oauth_not_configured" }, { status: 503, headers: privateHeaders });
    if (configured() || connecting) return Response.json({ error: "dropbox_connection_exists" }, { status: 409, headers: privateHeaders });
    pending = { state: randomBytes(32).toString("base64url"), verifier: randomBytes(48).toString("base64url"),
      expires: Date.now() + 15 * 60 * 1000 };
    const url = new URL("https://www.dropbox.com/oauth2/authorize");
    url.search = new URLSearchParams({ response_type: "code", client_id: appKey!, redirect_uri: callback!,
      token_access_type: "offline", state: pending.state, code_challenge_method: "S256", force_reapprove: "true",
      code_challenge: createHash("sha256").update(pending.verifier).digest("base64url") }).toString();
    return Response.json({ authorizationUrl: url.href }, { headers: privateHeaders });
  }

  async function finishOAuth(url: URL, onConnected: () => void) {
    const plain = (message: string, status: number) => new Response(message, { status, headers: {
      ...privateHeaders, "Content-Type": "text/plain; charset=utf-8",
    } });
    if (!canConnect || !pending || pending.expires < Date.now() || pending.state !== url.searchParams.get("state")) {
      return plain("Ссылка подключения Dropbox недействительна.", 400);
    }
    const { verifier } = pending;
    pending = undefined;
    const code = url.searchParams.get("code");
    if (!code || code.length > 4096) return plain("Dropbox не выдал разрешение.", 400);
    connecting = true;
    try {
      const res = await fetch("https://api.dropboxapi.com/oauth2/token", { method: "POST",
        body: new URLSearchParams({ grant_type: "authorization_code", code, client_id: appKey!,
          redirect_uri: callback!, code_verifier: verifier }), signal: AbortSignal.timeout(15_000), redirect: "error" });
      const result = await res.json().catch(() => null) as {
        refresh_token?: string; access_token?: string; expires_in?: number
      } | null;
      if (!res.ok || !result?.refresh_token || !result.access_token || !(Number(result.expires_in) > 0)) throw new Error("dropbox_oauth_failed");
      refreshToken = result.refresh_token;
      access = { token: result.access_token, until: Date.now() + Number(result.expires_in) * 1000 };
      await ensureFolder(root);
      await writeFile(credentialFile + ".tmp", JSON.stringify({ appKey, root, refreshToken }), { mode: 0o600 });
      await rename(credentialFile + ".tmp", credentialFile);
      onConnected();
      return new Response(null, { status: 303, headers: { ...privateHeaders, Location: "/?dropbox=connected" } });
    } catch {
      refreshToken = undefined;
      access = undefined;
      return plain("Подключение Dropbox не завершилось. Запусти подключение TAKE ещё раз.", 502);
    } finally {
      connecting = false;
    }
  }

  return { get configured() { return configured(); }, root: publicRoot, results, originals, validPath, validHistoryPath, journalPath,
    download, upload, startOAuth, finishOAuth };
}
