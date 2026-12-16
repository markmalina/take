import { createHash } from "node:crypto";
import { appendFileSync } from "node:fs";

const realFetch = globalThis.fetch;
let failDelivery = Bun.env.TAKE_TEST_FAIL_DELIVERY === "1";
const saved = new Map<string, { path_display: string; content_hash: string }>();
const folders = new Set<string>([""]);
const ok = (data: unknown) => Response.json({ code: 200, data });
function track(kind: string, detail?: unknown) {
  appendFileSync(Bun.env.TAKE_TEST_TRACE!, JSON.stringify({ kind, detail }) + "\n");
}

globalThis.fetch = Object.assign(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.hostname === "127.0.0.1") return realFetch(input, init);
  const headers = new Headers(init?.headers);
  if (url.hostname === "api.mixmedia.tech" && url.pathname === "/v1/pricing/calculate") {
    const model = url.searchParams.get("model");
    if (model === "minimax-speech-2.8-hd" || model === "elevenlabs-v4") {
      const version = url.searchParams.get("version") ?? undefined;
      const chars = Number(url.searchParams.get("chars"));
      track("speech-quote",url.search);
      const rate = version === "v4" ? 84 : version === "v4-turbo" ? 42 : 130;
      return Response.json({ok:true, currency:"USD", model, unit:"1000_chars", params:{chars,version},
        price_usd:Math.ceil(chars*rate/1000)/1000, price_rub:1.63});
    }
    track("quote");
    return Response.json({ ok: true, currency: "USD", model: "grok-imagine-1.5-lite", output_seconds: 3, price_usd: 0.078 });
  }
  if (url.hostname === "mixmedia.tech") {
    if (url.pathname.endsWith("/files/upload")) {
      track("photo");
      return ok({ url: "https://mixmedia.tech/fixture.png", costUsd: "0.013" });
    }
    if (url.pathname.endsWith("/jobs/createTask")) {
      const key = headers.get("idempotency-key");
      if(key?.startsWith("take-speech-")) {
        const payload = JSON.parse(String(init?.body));
        track("speech-submit",{key,...payload});
        if(key.endsWith("-lost")) throw Error("connection lost after submit");
        return ok({taskId:key});
      }
      track("submit", JSON.parse(String(init?.body)));
      return ok({ taskId: "fixture-task" });
    }
    if (url.pathname.endsWith("/jobs/recordInfo")) {
      const task=url.searchParams.get("taskId");
      if(task?.startsWith("take-speech-")){
        track("speech-poll",task);
        if(task.endsWith("-fail")) return ok({state:"fail"});
        const file=task.endsWith("-bad")?"https://example.invalid/bad":"https://mixmedia.tech/sample.mp3";
        return ok({state:"success",costUsd:"0.018",resultJson:JSON.stringify({resultUrls:[file]})});
      }
      return ok({ state: "success", costUsd: "0.091", resultJson: { resultUrls: ["https://mixmedia.tech/fixture.mp4"] } });
    }
    if (url.pathname === "/sample.mp3") return new Response(Bun.file(Bun.env.TAKE_TEST_AUDIO!+".mp3"));
    if (url.pathname === "/fixture.mp4") return new Response(Bun.file(Bun.env.TAKE_TEST_VIDEO!));
  }
  if (url.hostname === "api.dropboxapi.com" && url.pathname === "/oauth2/token") {
    const body = init?.body as URLSearchParams;
    if (body.get("grant_type") === "authorization_code") {
      if (body.get("code") !== "oauth-test-code" || (body.get("code_verifier")?.length ?? 0) < 43 ||
          body.has("client_secret")) return new Response(null, { status: 400 });
      return Response.json({ access_token: "dropbox-fixture-access", expires_in: 3600, refresh_token: "test-only-refresh" });
    }
    return Response.json({ access_token: "dropbox-fixture-access", expires_in: 3600 });
  }
  if (url.hostname === "content.dropboxapi.com") {
    if (headers.get("Authorization") !== "Bearer dropbox-fixture-access") return new Response(null, { status: 401 });
    if (Bun.env.TAKE_DROPBOX_APP_FOLDER && headers.has("Dropbox-API-Path-Root")) {
      throw new Error("App Folder calls must stay at the OAuth root");
    }
    const metadata = JSON.parse(headers.get("Dropbox-API-Arg")!);
    if (url.pathname.endsWith("/files/download")) {
      track("download", metadata.path);
      const file = Bun.file(metadata.path.endsWith(".wav") ? Bun.env.TAKE_TEST_AUDIO! : Bun.env.TAKE_TEST_VIDEO!);
      return new Response(file);
    }
    if (url.pathname.endsWith("/files/upload")) {
      track("delivery", metadata.path);
      if (Bun.env.TAKE_DROPBOX_WORKSPACE && !folders.has(metadata.path.slice(0, metadata.path.lastIndexOf("/")))) {
        return Response.json({ error_summary: "path/not_found/..." }, { status: 409 });
      }
      if (failDelivery && metadata.path.includes("Готовые результаты")) {
        failDelivery = false;
        return new Response(null, { status: 503 });
      }
      const file = new Uint8Array(await (init?.body as Blob).arrayBuffer());
      const inner = createHash("sha256").update(file).digest();
      const hash = createHash("sha256").update(inner).digest("hex");
      if (metadata.mode !== "add" || metadata.autorename || hash !== metadata.content_hash) return new Response(null, { status: 400 });
      if (saved.has(metadata.path)) return Response.json({ error_summary: "path/conflict/file/..." }, { status: 409 });
      const record = { path_display: metadata.path, content_hash: hash };
      saved.set(metadata.path, record);
      return Response.json(record);
    }
  }
  if (url.hostname === "api.dropboxapi.com" && url.pathname.endsWith("/files/create_folder_v2")) {
    const { path } = JSON.parse(String(init?.body));
    track("create_folder", path);
    if (!folders.has(path.slice(0, path.lastIndexOf("/")))) {
      return Response.json({ error_summary: "path/not_found/..." }, { status: 409 });
    }
    if (folders.has(path)) return Response.json({ error_summary: "path/conflict/folder/..." }, { status: 409 });
    folders.add(path);
    return Response.json({ metadata: { path_display: path } });
  }
  if (url.hostname === "api.dropboxapi.com" && url.pathname.endsWith("/files/get_metadata")) {
    return Response.json(saved.get(JSON.parse(String(init?.body)).path) ?? {}, { status: saved.size ? 200 : 404 });
  }
  throw new Error("Test requested an unmocked host: " + url.hostname);
}, { preconnect: realFetch.preconnect });
