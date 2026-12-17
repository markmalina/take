// Run only in the trusted Work session. No provider credentials or general Take token.
import {
  generateKeyPairSync,
  sign,
  createPublicKey,
  createPrivateKey,
} from "node:crypto";
import { writeFile, readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";

const [action, file, arg, extra] = Bun.argv.slice(2);
const secret = process.env.TAKE_WORK_KEY;
if (!secret || resolve(secret).startsWith(process.cwd() + "/"))
  throw Error("Set TAKE_WORK_KEY outside the repository");
const url = new URL(
  process.env.TAKE_URL || "https://take-runtime-production.up.railway.app",
);
if (url.protocol !== "https:" && url.hostname !== "127.0.0.1")
  throw Error("HTTPS required");
if (action === "enroll") {
  const pair = generateKeyPairSync("ed25519");
  await writeFile(
    secret,
    pair.privateKey.export({ format: "pem", type: "pkcs8" }),
    { mode: 0o600, flag: "wx" },
  );
  const publicPart = pair.publicKey
    .export({ type: "spki", format: "der" })
    .toString("base64url");
  console.log(publicPart + "." + (Date.now() + 7 * 86400000));
  process.exit(0);
}
if ((await stat(secret)).mode & 0o077)
  throw Error("Work key must be owner-only");
const signingKey = createPrivateKey(await readFile(secret));
if (createPublicKey(signingKey).asymmetricKeyType !== "ed25519")
  throw Error("Expected Ed25519");
async function call(data: any, output?: string) {
  const body = JSON.stringify({ ...data, at: Date.now() });
  const signature = sign(
    null,
    Buffer.from("take.confirm.v1\n" + body),
    signingKey,
  ).toString("base64url");
  const res = await fetch(new URL("/v1/confirmations", url), {
    method: "POST",
    body,
    redirect: "error",
    signal: AbortSignal.timeout(60000),
    headers: {
      "Content-Type": "application/json",
      "X-Take-Signature": signature,
      "Cache-Control": "no-store",
    },
  });
  if (
    output &&
    res.ok &&
    ["audio/mpeg", "video/mp4"].includes(res.headers.get("content-type") || "")
  ) {
    const bytes = Buffer.from(await res.arrayBuffer());
    await writeFile(output, bytes, { mode: 0o600, flag: "wx" });
    return { bytes: bytes.length };
  }
  if (!res.headers.get("content-type")?.includes("application/json"))
    throw Error("HTTP " + res.status + " — check status");
  const dataOut = await res.json();
  if (!res.ok) {
    console.error(JSON.stringify(dataOut));
    process.exit(1);
  }
  return dataOut;
}
const load = async (p: string) => JSON.parse(await readFile(p, "utf8"));
if (action === "prepare") {
  const { kind, input } = await load(file);
  const proposal = await call({ op: "prepare", kind, input });
  const receipt = { ...proposal, input };
  await writeFile(arg, JSON.stringify(receipt), { mode: 0o600, flag: "wx" });
  console.log(
    JSON.stringify({
      ...proposal,
      telegram:
        "Подтверждаю " +
        proposal.code +
        " $" +
        (proposal.capMicros / 1e6).toFixed(6),
    }),
  );
} else {
  const { code, input, capMicros, digest } = await load(file);
  if (["status", "result"].includes(action)) {
    console.log(
      JSON.stringify(
        await call({ op: action, code }, action === "result" ? arg : undefined),
      ),
    );
  } else if (["approve", "reject", "telegram"].includes(action)) {
    if (arg !== code) throw Error("Enter the specific confirmation code");
    const channel = action === "telegram" ? "telegram" : "work";
    const feed = channel === "telegram" ? await load(extra) : undefined;
    if (channel === "telegram" && feed?.messages?.length !== 1)
      throw Error("Pass just one matching owner decision");
    console.log(
      JSON.stringify(
        await call({
          op: "decide",
          channel,
          decision: action,
          code,
          capMicros,
          digest,
          input,
          feed,
          attempts: 1,
          releaseToProvider: action !== "reject",
        }),
      ),
    );
  } else
    throw Error(
      "Expected prepare, approve, reject, telegram, status or result",
    );
}
