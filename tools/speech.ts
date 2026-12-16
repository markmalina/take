// Take client only. No MixMedia credentials or signing keys belong here.
import { writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";

const token = Bun.env.TAKE_ACCESS_TOKEN;
const endpoint = new URL(Bun.env.TAKE_URL || "https://take-runtime-production.up.railway.app");
if (
  (endpoint.protocol !== "https:" && !(endpoint.protocol === "http:" && endpoint.hostname === "127.0.0.1")) ||
  endpoint.username ||
  endpoint.password ||
  endpoint.pathname !== "/" ||
  endpoint.search ||
  endpoint.hash
)
  throw Error("Set TAKE_URL to the trusted Take HTTPS origin");
if (!token || token.length < 32) throw Error("TAKE_ACCESS_TOKEN is not configured");

const {
  positionals: [command, arg, file],
  values,
} = parseArgs({
  args: Bun.argv.slice(2),
  allowPositionals: true,
  options: { permit: { type: "string" } },
});
async function call(suffix: string, body?: object) {
  const res = await fetch(new URL("/v1/speech" + suffix, endpoint), {
    method: body ? "POST" : "GET",
    redirect: "error",
    signal: AbortSignal.timeout(45000),
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    const reason = (await res.json().catch(() => ({}))).error;
    throw Error("Take HTTP " + res.status + " " + (/^[a-z_]+$/.test(reason) ? reason : "request_failed"));
  }
  return res;
}
function job(id: string) {
  if (typeof id !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{7,63}$/.test(id))
    throw Error("Invalid speech ID");
  return "/" + id;
}
async function run() {
  if (command === "models") return (await call("/models")).json();
  if (command === "quote" || command === "submit") {
    const input = await Bun.file(arg).json();
    job(input.id);
    if ("permit" in input || "capMicros" in input) throw Error("Use a separate signed permit file");
    if (command === "quote") return (await call("/quote", input)).json();
    if (!values.permit) throw Error("Specify --permit with a signed envelope");
    const envelope = await Bun.file(values.permit).json();
    const d = JSON.parse(envelope.document);
    if (d.job !== input.id || d.action !== "take.speech.v1") throw Error("Wrong permit");
    return (
      await call("", {
        ...input,
        capMicros: d.capMicros,
        permit: JSON.stringify({ document: envelope.document, signature: envelope.signature }),
      })
    ).json();
  }
  if (command === "status") return (await call(job(arg))).json();
  if (command === "download" && file) {
    for (let i = 0; i < 100; i++) {
      const state = await (await call(job(arg))).json();
      if (state.status === "complete") {
        const response = await call(job(arg) + "/result");
        if (response.headers.get("content-type") !== "audio/mpeg") throw Error("Invalid response");
        const data = await response.arrayBuffer();
        if (!data.byteLength) throw Error("Empty MP3");
        await writeFile(file, new Uint8Array(data), { flag: "wx", mode: 0o600 });
        return { id: arg, status: state.status, costUsd: state.costUsd, bytes: data.byteLength };
      }
      if (!["submitting", "running"].includes(state.status)) throw Error(state.status + " " + state.error);
      await Bun.sleep(4000);
    }
    throw Error("Still pending. Check status with the same ID");
  }
  throw Error(
    "Usage: models | quote request.json | submit request.json --permit signed.json | status ID | download ID output.mp3",
  );
}
try {
  console.log(JSON.stringify(await run(), null, 2));
} catch (e) {
  console.error(e instanceof Error ? e.message : "Request failed");
  process.exitCode = 1;
}
