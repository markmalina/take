import { createHash } from "node:crypto";

const api = "https://api.dropboxapi.com/2";
const content = "https://content.dropboxapi.com/2";
const blockSize = 4 * 1024 * 1024;
const basePath = "/Alpha/TAKE";

export function validDropboxPath(value: unknown): value is string {
  return typeof value === "string" && value.length <= 500 &&
    value.toLowerCase().startsWith(basePath.toLowerCase() + "/") &&
    value.split("/").slice(1).every(part => part && part !== "." && part !== ".." && !/[\x00-\x1f\\]/.test(part));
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

export function createDropbox(env: typeof Bun.env) {
  const appKey = env.DROPBOX_APP_KEY;
  const secret = env.DROPBOX_APP_SECRET;
  const refreshToken = env.DROPBOX_REFRESH_TOKEN;
  const namespace = env.DROPBOX_NAMESPACE_ID;
  const results = env.TAKE_DROPBOX_RESULTS || basePath + "/Готовые результаты";
  const originals = env.TAKE_DROPBOX_ORIGINALS || basePath + "/Исходники";
  const configured = Boolean(appKey && secret && refreshToken &&
    (!namespace || /^\d+$/.test(namespace)) && validDropboxPath(results) && validDropboxPath(originals));
  let access: { token: string; until: number } | undefined;
  let refreshing: Promise<string> | undefined;

  async function token() {
    if (!configured) throw new Error("dropbox_not_configured");
    if (access && access.until > Date.now() + 30_000) return access.token;
    if (refreshing) return refreshing;
    refreshing = (async () => {
      const response = await fetch("https://api.dropboxapi.com/oauth2/token", {
        method: "POST",
        body: new URLSearchParams({
          grant_type: "refresh_token", refresh_token: refreshToken!, client_id: appKey!, client_secret: secret!,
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

  async function download(path: string, maximum: number) {
    if (!validDropboxPath(path)) throw new Error("invalid_dropbox_path");
    const response = await call(content, "download", null, undefined, { path });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error("dropbox_download_" + response.status);
    }
    return boundedBytes(response, maximum);
  }

  async function upload(folder: string, name: string, file: Blob) {
    if (folder !== results && folder !== originals) throw new Error("invalid_dropbox_path");
    const path = folder + "/" + name;
    if (!validDropboxPath(path)) throw new Error("invalid_dropbox_path");
    const hash = await dropboxHash(file);
    const send = () => call(content, "upload", file, "application/octet-stream",
      { path, mode: "add", autorename: false, strict_conflict: true, content_hash: hash });
    let response = await send();
    if (response.status === 409) {
      const conflict = await response.json().catch(() => null) as { error_summary?: string } | null;
      if (conflict?.error_summary?.startsWith("path/not_found")) {
        const created = await metadata("create_folder_v2", { path: folder, autorename: false });
        const exists = created.ok || (created.status === 409 && (await created.text()).includes("path/conflict/folder"));
        if (!exists) {
          await created.body?.cancel().catch(() => {});
          throw new Error("dropbox_folder_" + created.status);
        }
        if (created.ok) await created.body?.cancel();
        response = await send();
      }
      if (response.status === 409) {
        if (!response.bodyUsed) await response.body?.cancel();
        const existing = await metadata("get_metadata", { path });
        if (!existing.ok) {
          await existing.body?.cancel();
          throw new Error("dropbox_upload_conflict");
        }
        const saved = await existing.json() as { content_hash?: string; path_display?: string };
        if (saved.content_hash !== hash) throw new Error("dropbox_upload_conflict");
        return saved.path_display || path;
      }
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error("dropbox_upload_" + response.status);
    }
    const saved = await response.json() as { path_display?: string };
    return saved.path_display || path;
  }

  return { configured, results, originals, download, upload };
}

