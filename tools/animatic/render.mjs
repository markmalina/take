import { createServer } from "node:http";
import { createReadStream } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { chromium } from "playwright";

const root = fileURLToPath(new URL(".", import.meta.url));
const output = resolve(process.argv[2] || "animatic.mp4");
const fps = 24;
const files = new Map([
  ["/", ["index.html", "text/html; charset=utf-8"]],
  ["/scene.mjs", ["scene.mjs", "text/javascript"]],
  ["/node_modules/three/build/three.module.js", ["node_modules/three/build/three.module.js", "text/javascript"]],
  ["/node_modules/three/build/three.core.js", ["node_modules/three/build/three.core.js", "text/javascript"]],
]);
const server = createServer((request, response) => {
  const entry = files.get(new URL(request.url, "http://127.0.0.1").pathname);
  if (!entry) { response.writeHead(404).end(); return; }
  const [file, type] = entry;
  const stream = createReadStream(join(root, file));
  stream.on("error", () => response.destroy());
  response.writeHead(200, { "Content-Type": type });
  stream.pipe(response);
});
const frames = await mkdtemp(join(tmpdir(), "take-animatic-"));
let browser;
try {
  await new Promise((accept, reject) => server.once("error", reject).listen(0, "127.0.0.1", accept));
  browser = await chromium.launch({
    executablePath: process.env.TAKE_CHROMIUM || undefined,
    args: ["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader"],
  });
  const page = await browser.newPage({ viewport: { width: 450, height: 800 }, deviceScaleFactor: 1 });
  await page.goto("http://127.0.0.1:" + server.address().port + "/?export=1");
  await page.waitForFunction(() => typeof window.takeAnimatic?.renderAt === "function");
  const count = Math.round(await page.evaluate(() => window.takeAnimatic.duration) * fps);
  for (let frame = 0; frame < count; frame++) {
    await page.evaluate(t => window.takeAnimatic.renderAt(t), frame / fps);
    await page.screenshot({ path: join(frames, String(frame).padStart(4, "0") + ".png") });
  }
  const result = spawnSync("ffmpeg", [
    "-hide_banner", "-loglevel", "error", "-y", "-framerate", String(fps), "-i", join(frames, "%04d.png"),
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-movflags", "+faststart", output,
  ], { stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error("Could not encode the animatic.");
  console.log(output);
} finally {
  if (browser) await browser.close();
  server.close();
  await rm(frames, { recursive: true, force: true });
}
