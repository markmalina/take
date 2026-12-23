import { generateKeyPairSync,sign } from "node:crypto";
import {terms,permits} from "../spending";
const owner=generateKeyPairSync("ed25519");
const publicKey=owner.publicKey.export({format:"pem",type:"spki"}).toString();
function signed(id:string,hash:string,cap:number,quote=78000,expires=Date.now()+60000) {
  const document=JSON.stringify({...terms(id,hash,"mixmedia-main",cap),expires,film:"film-01",grant:id,
    scriptSha256:"a".repeat(64),animaticSha256:"b".repeat(64),storyboardSha256:"c".repeat(64),
    releaseToProvider:true,scene:"1",quoteMicros:quote});
  return JSON.stringify({document,signature:sign(null,Buffer.from(document),owner.privateKey).toString("base64")});
}
import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import ffmpeg from "@ffmpeg-installer/ffmpeg";

const token = "fixture-only-access-token-48bb4713a2";
const base = "/Alpha/TAKE";
const png = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]);

async function fixture() {
  const directory = await mkdtemp(tmpdir() + "/take-test-");
  const video = directory + "/source.mp4";
  const audio = directory + "/audio.wav";
  const trace = directory + "/requests.jsonl";
  const result = Bun.spawnSync([ffmpeg.path, "-v", "error", "-f", "lavfi", "-i", "color=blue:s=160x120:r=15",
    "-f", "lavfi", "-i", "sine=frequency=440", "-t", "1.4", "-c:v", "libx264", "-c:a", "aac", video]);
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  const tone = Bun.spawnSync([ffmpeg.path, "-v", "error", "-f", "lavfi", "-i", "sine=frequency=700", "-t", "0.5", audio]);
  if (tone.exitCode !== 0) throw new Error(tone.stderr.toString());
  await writeFile(trace, "");
  return { directory, video, audio, trace, data: directory + "/data",
    calls: async () => (await Bun.file(trace).text()).trim().split("\n").filter(Boolean).map(line => JSON.parse(line)) };
}

async function boot(files: Awaited<ReturnType<typeof fixture>>,
  options: { relay?:string; noOwner?:boolean; dropbox?: boolean; failDelivery?: boolean; appFolder?: string; displayFolder?: string; workspace?: string; oauth?: boolean } = {}) {
  const reserve = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() { return new Response(); } });
  const port = reserve.port;
  reserve.stop(true);
  const process = Bun.spawn([Bun.argv[0], "run", "--preload", "./test/mock-providers.ts",
    Bun.env.TAKE_TEST_BUNDLE === "1" ? "dist/index.js" : "index.ts"], {
    stdout: "ignore", stderr: "pipe", env: { ...Bun.env,
      TAKE_WORK_VERIFIER: options.relay ?? "", TAKE_OWNER_PUBLIC_KEY: options.noOwner ? "" : publicKey, PORT: String(port), TAKE_ACCESS_TOKEN: token, TAKE_DATA_DIR: files.data, MIXMEDIA_API_KEY: "test-only",
      DROPBOX_APP_KEY: options.dropbox || options.oauth ? "test-app" : "", DROPBOX_APP_SECRET: options.dropbox ? "test-secret" : "",
      DROPBOX_REFRESH_TOKEN: options.dropbox ? "test-refresh" : "", DROPBOX_NAMESPACE_ID: "",
      TAKE_DROPBOX_APP_FOLDER: options.appFolder ?? "",
      TAKE_DROPBOX_DISPLAY_FOLDER: options.displayFolder ?? "",
      TAKE_DROPBOX_WORKSPACE: options.workspace ?? "",
      TAKE_DROPBOX_OAUTH_ORIGIN: options.oauth ? "https://take.example" : "",
      TAKE_TEST_VIDEO: files.video, TAKE_TEST_AUDIO: files.audio, TAKE_TEST_TRACE: files.trace,
      TAKE_TEST_FAIL_DELIVERY: options.failDelivery ? "1" : "0",
    },
  });
  async function call(path: string, init: RequestInit = {}, withToken = true) {
    const headers = new Headers(init.headers);
    if (withToken) headers.set("Authorization", "Bearer " + token);
    return fetch("http://127.0.0.1:" + port + path, { ...init, headers });
  }
  for (let i = 0; i < 80; i++) {
    if (process.exitCode !== null) throw new Error(await new Response(process.stderr).text());
    try { if ((await call("/healthz")).ok) break; } catch {}
    if (i === 79) {
      process.kill();
      throw new Error("TAKE did not open its port");
    }
    await Bun.sleep(25);
  }
  return { process, call, origin:"http://127.0.0.1:"+port, stop: async () => { process.kill(); await process.exited; } };
}

const json = (method: string, payload: unknown) => ({
  method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload),
});
async function poll(server: Awaited<ReturnType<typeof boot>>, id: string, matches: (job: any) => boolean) {
  let job: any;
  for (let i = 0; i < 120; i++) {
    job = await (await server.call("/v1/jobs/" + id)).json();
    if (matches(job)) return job;
    await Bun.sleep(50);
  }
  throw new Error(JSON.stringify(job));
}

test("migrates legacy jobs, persists rating and retains precise provider receipts", async () => {
  const files = await fixture();
  let app = await boot(files);
  try {
    const unauthenticated = await app.call("/v1/jobs", {}, false);
    expect(unauthenticated.status).toBe(401);
    const page = await app.call("/", {}, false);
    expect(page.headers.get("cache-control")).toBe("private, no-store");
    const html = await page.text();
    expect(html).toContain("История обработок");
    expect(html).not.toContain(token);
    expect(() => new Function(/<script nonce="[^"]+">([\s\S]+?)<\/script>/.exec(html)![1])).not.toThrow();
    await app.stop();
    const database = new Database(files.data + "/video-jobs/jobs.sqlite");
    database.run("INSERT INTO jobs (id, request_hash, status, budget, quote, cost) VALUES (?, 'old', 'complete', 0.10, 0.078, 0.091)",
      ["fixture-legacy"]);
    database.close();
    app = await boot(files);
    const legacy = await (await app.call("/v1/jobs/fixture-legacy")).json();
    expect(legacy).toMatchObject({ brief: null, prompt: null, actualUsd: 0.091, createdAt: null });
    await app.call("/v1/jobs/fixture-legacy/legacy", json("PATCH", { brief: "Старый ролик", resultPath: base + "/готовый.mp4" }));
    await app.call("/v1/jobs/fixture-legacy/rating", json("PUT", { rating: "satisfied", comment: "Хорошо" }));
    const build = (budget = "0.091", id = "fixture-new-video") => {
      const form = new FormData();
      for (const [key, value] of Object.entries({ id, maxUsd: budget, speech: "Привет!", brief: "  Живая банка  ",
        parentId: "fixture-legacy", prompt: "Make the whole jar move.", promptMode: "replace" })) form.set(key, value);
      form.set("photo", new File([png], "sample.png", { type: "image/png" }));
      return { method: "POST", body: form };
    };
    const request = async (data:ReturnType<typeof build>)=>{
      const response=await app.call("/v1/videos",data);
      expect(response.status).toBe(403);
      return (await response.json()).requestHash;
    };
    expect((await app.call("/v1/pilot",{method:"POST"})).status).toBe(403);
    const over=await request(build("0.080","fixture-over-budget"));
    const poor=build("0.080","fixture-over-budget");
    poor.body.set("permit",signed("fixture-over-budget",over,80000));
    await request(poor);
    const hash=await request(build());
    const approved=()=>{
      const init=build();
      init.body.set("permit",signed("fixture-new-video",hash,91000));
      return init;
    };
    const altered=approved();
    altered.body.set("speech","Другой текст");
    await request(altered);
    expect(await files.calls()).toHaveLength(0);
    expect(await (await app.call("/v1/video-quote")).json()).toMatchObject({quoteUsd:0.091,providerUsd:0.078});
    const race=await Promise.all([app.call("/v1/videos",approved()),app.call("/v1/videos",approved())]);
    expect(race.filter(r=>r.status===202)).toHaveLength(1);
    const video = await poll(app, "fixture-new-video", job => job.status === "complete");
    expect(video).toMatchObject({ brief: "  Живая банка  ", parentId: "fixture-legacy", model: "grok-imagine-1.5-lite",
      keyAlias: "mixmedia-main", budgetUsd: 0.091, quoteUsd: 0.091, actualUsd: 0.091,
      charges: { photo_upload: { amountUsd: 0.013 }, provider_total: { amountUsd: 0.091 } }, delivery: "not_configured" });
    const sent = (await files.calls()).find(item => item.kind === "submit");
    expect(sent.detail.input.prompt).toBe(video.prompt);
    expect(video.prompt).toContain("Make the whole jar move.");
    expect((await app.call("/v1/videos", build())).status).toBe(200);
    expect((await files.calls()).filter(item => item.kind === "submit")).toHaveLength(1);
    expect((await app.call("/v1/videos/fixture-new-video")).status).toBe(200);
    expect((await app.call("/v1/videos/fixture-new-video/result")).status).toBe(200);
    const list = await (await app.call("/v1/jobs?q=" + encodeURIComponent("ЖИВАЯ") + "&provider=MixMedia&status=complete")).json();
    expect(list.total).toBe(1);
    expect(list.confirmedSpendUsd).toBe(0.091);
    await app.stop();
    app = await boot(files);
    const reloaded = await (await app.call("/v1/jobs/fixture-legacy")).json();
    expect(reloaded).toMatchObject({ rating: "satisfied", comment: "Хорошо", actualUsd: 0.091, delivery: "recorded" });
  } finally {
    await app.stop();
    await rm(files.directory, { recursive: true, force: true });
  }
}, 20_000);

test("edits Dropbox inputs, mixes replacement audio and retries delivery independently", async () => {
  const files = await fixture();
  const app = await boot(files, { dropbox: true, failDelivery: true });
  try {
    const payload = { id: "fixture-montage", brief: "Сделай подпись и подмешай мой голос.", sourcePath: base + "/фильм.mp4",
      audioPath: base + "/голос.wav", start: 0.1, end: 1.2, audioMode: "mix", audioGain: 0.7, title: "Мой текст: '%{безопасно}'" };
    expect((await app.call("/v1/edits", json("POST", { ...payload, sourcePath: "/Other/source.mp4" }))).status).toBe(400);
    expect((await app.call("/v1/edits", json("POST", payload))).status).toBe(202);
    const failed = await poll(app, payload.id, job => job.delivery === "error" || job.status === "error");
    expect(failed).toMatchObject({ status: "complete", actualUsd: 0, delivery: "error", deliveryError: "dropbox_upload_503" });
    const output = await app.call("/v1/jobs/" + payload.id + "/result");
    expect(output.headers.get("Content-Type")).toBe("video/mp4");
    const outputFile = files.directory + "/output.mp4";
    await Bun.write(outputFile, output);
    const probe = Bun.spawnSync([ffmpeg.path, "-hide_banner", "-i", outputFile]).stderr.toString();
    expect(probe).toMatch(/Duration: 00:00:01\./);
    expect(probe).toContain("Video: h264");
    expect(probe).toContain("Audio: aac");
    expect((await app.call("/v1/jobs/" + payload.id + "/delivery", { method: "POST" })).status).toBe(202);
    const saved = await poll(app, payload.id, job => job.delivery === "delivered");
    expect(saved.resultPath).toBe(base + "/Готовые результаты/fixture-montage.mp4");
    expect((await app.call("/v1/edits", json("POST", payload))).status).toBe(200);
    expect((await app.call("/v1/edits", json("POST", { ...payload, title: "changed" }))).status).toBe(409);
    expect((await files.calls()).map(item => item.kind)).toEqual(["download", "download", "delivery", "delivery"]);
  } finally {
    await app.stop();
    await rm(files.directory, { recursive: true, force: true });
  }
}, 20_000);

test("saves directly uploaded originals without resubmitting the render", async () => {
  const files = await fixture();
  const app = await boot(files, { dropbox: true });
  try {
    const form = new FormData();
    const id = "fixture-local-uploads";
    form.set("id", id);
    form.set("brief", "Замени дорожку");
    form.set("audioMode", "replace");
    form.set("video", new File([await Bun.file(files.video).arrayBuffer()], "demo.mp4"));
    form.set("audio", new File([await Bun.file(files.audio).arrayBuffer()], "demo.wav"));
    expect((await app.call("/v1/edits", { method: "POST", body: form })).status).toBe(202);
    const done = await poll(app, id, job => job.delivery === "delivered" || job.status === "error");
    expect(done).toMatchObject({ status: "complete", sourcePath: base + "/Исходники/" + id + "-source.mp4",
      audioPath: base + "/Исходники/" + id + "-audio.wav", resultPath: base + "/Готовые результаты/" + id + ".mp4" });
    expect((await files.calls()).every(item => item.kind === "delivery")).toBe(true);
  } finally {
    await app.stop();
    await rm(files.directory, { recursive: true, force: true });
  }
}, 20_000);

test("keeps Dropbox API paths inside a single app folder", async () => {
  const files = await fixture();
  const appFolder = "/Apps/Take";
  const displayFolder = "/Приложения/Take";
  const app = await boot(files, { dropbox: true, appFolder, displayFolder, workspace: "Mark" });
  try {
    const id = "fixture-app-folder";
    const root = displayFolder + "/Mark";
    const payload = { id, sourcePath: root + "/фильм.mp4", end: 1.2 };
    const list = await (await app.call("/v1/jobs")).json();
    expect(list).toMatchObject({ dropboxConfigured: true, dropboxRoot: root });
    for (const other of [base + "/фильм.mp4", root + " extra/фильм.mp4", root + "/../фильм.mp4", appFolder + "/фильм.mp4"]) {
      expect((await app.call("/v1/edits", json("POST", { ...payload, sourcePath: other }))).status).toBe(400);
    }
    expect((await app.call("/v1/edits", json("POST", payload))).status).toBe(202);
    const saved = await poll(app, id, job => job.delivery === "delivered" || job.status === "error");
    expect(saved).toMatchObject({ status: "complete", sourcePath: payload.sourcePath,
      resultPath: root + "/Готовые результаты/" + id + ".mp4" });
    const target = "/Mark/Готовые результаты";
    expect(await files.calls()).toEqual([
      { kind: "download", detail: "/Mark/фильм.mp4" },
      { kind: "delivery", detail: target + "/" + id + ".mp4" },
      { kind: "create_folder", detail: "/Mark" },
      { kind: "create_folder", detail: target },
      { kind: "delivery", detail: target + "/" + id + ".mp4" },
    ]);
  } finally {
    await app.stop();
    await rm(files.directory, { recursive: true, force: true });
  }
}, 20_000);

test("connects a folder-scoped Dropbox account once and remembers the connection after restart", async () => {
  const files = await fixture();
  const options = { oauth: true, appFolder: "/Apps/Take", workspace: "Mark" };
  let app = await boot(files, options);
  try {
    const start = "/v1/integrations/dropbox/connect";
    expect((await app.call(start, { method: "POST" }, false)).status).toBe(401);
    const begun = await (await app.call(start, { method: "POST" })).json();
    const grant = new URL(begun.authorizationUrl);
    expect(grant.origin).toBe("https://www.dropbox.com");
    expect(grant.searchParams.get("code_challenge_method")).toBe("S256");
    expect(grant.searchParams.get("token_access_type")).toBe("offline");
    const callback = new URL(grant.searchParams.get("redirect_uri")!).pathname;
    expect((await app.call(callback + "?state=wrong&code=oauth-test-code", {}, false)).status).toBe(400);
    const target = callback + "?state=" + grant.searchParams.get("state") + "&code=oauth-test-code";
    const connected = await app.call(target, { redirect: "manual" }, false);
    expect(connected.status).toBe(303);
    expect(connected.headers.get("location")).toBe("/?dropbox=connected");
    expect((await app.call(target, {}, false)).status).toBe(400);
    expect((await app.call(start, { method: "POST" })).status).toBe(409);
    expect(await files.calls()).toEqual([{ kind: "create_folder", detail: "/Mark" }]);
    await app.stop();
    app = await boot(files, options);
    expect(await (await app.call("/v1/jobs")).json()).toMatchObject({ dropboxConfigured: true, dropboxRoot: "/Apps/Take/Mark" });
  } finally {
    await app.stop();
    await rm(files.directory, { recursive: true, force: true });
  }
}, 20_000);

test("CAS and grant consumption survive reopening and block replays",async()=>{
  const files=await fixture();
  try{
    const path=files.directory+"/limit.sqlite";
    const db=new Database(path);
    const g=permits(db,publicKey);
    const t=terms("scene-job","hash","mixmedia-main",91000);
    expect(g.read(signed(t.job,"hash",91000,78000,1),t)).toBeNull();
    expect(g.read(signed(t.job,"hash",91000),{...t,account:"wrong"})).toBeNull();
    const p=g.read(signed(t.job,"hash",91000),t)!;
    g.reserve(t.job,p);
    expect(()=>g.advance(t.job,"reserved",0.079)).toThrow();
    g.advance(t.job,"reserved",0.078);
    db.close();
    const again=new Database(path);
    const r=permits(again,publicKey);
    expect(()=>r.reserve("other",p)).toThrow();
    expect(()=>r.advance(t.job,"reserved",0.078)).toThrow();
    r.advance(t.job,"upload",0.078);
    expect(()=>r.advance(t.job,"upload",0.078)).toThrow();
    again.close();
  }finally{await rm(files.directory,{recursive:true,force:true})}
});
test("studio stays private, limits metadata and refuses stale versions after restart",async()=>{
  const files=await fixture();
  let app=await boot(files);
  const date="2026-02-02",path="/v1/studio/day?date="+date;
  const post=(title:string,media?:any)=>json("PUT",{revision:0,project:{date,events:[{title}],stories:[],media}});
  try{
    expect((await app.call("/v1/sources/status",{},false)).status).toBe(401);
    expect((await app.call("/v1/sources/github/start",json("POST",{}),false)).status).toBe(401);
    expect((await app.call("/v1/sources/status")).status).toBe(200);
    expect((await app.call(path,{},false)).status).toBe(401);
    expect((await app.call(path,post("x",{}))).status).toBe(400);
    expect((await app.call(path,post("first"))).status).toBe(200);
    expect((await app.call(path,post("first"))).status).toBe(200);
    await app.stop(); app=await boot(files);
    expect((await app.call(path,post("other"))).status).toBe(409);
    expect((await (await app.call(path)).json()).project.events[0].title).toBe("first");
    expect(await files.calls()).toHaveLength(0);
  }finally{await app.stop();await rm(files.directory,{recursive:true,force:true})}
});

test("speech has its own signed quote, MP3 and restart-safe duplicate protection", async () => {
  const files=await fixture();
  const mp3=files.audio+".mp3";
  expect(Bun.spawnSync([ffmpeg.path,"-v","error","-i",files.audio,"-c:a","libmp3lame",mp3]).exitCode).toBe(0);
  let app=await boot(files,{noOwner:true});
  const path="/v1/speech";
  const request={id:"voice-sample",model:"minimax-speech-2.8-hd",voice:"Russian_PessimisticGirl",text:"я".repeat(134)};
  const post=(body:object, suffix="")=>app.call(path+suffix,json("POST",body));
  const quote=async(body:object)=>await (await post(body,"/quote")).json();
  const approve=async(body:any,changes={})=>{
    const q=await quote(body);
    const document=JSON.stringify({...q.terms,film:"test",scene:"1",grant:body.id,expires:Date.now()+60000,
      scriptSha256:"a".repeat(64),animaticSha256:"b".repeat(64),storyboardSha256:"c".repeat(64),
      releaseToProvider:true,...changes});
    return {...body,capMicros:q.quoteMicros,permit:JSON.stringify({document,
      signature:sign(null,Buffer.from(document),owner.privateKey).toString("base64")})};
  };
  const wait=async(id:string,expected:string)=>{
    for(let i=0;i<80;i++){
      const row=await (await app.call(path+"/"+id)).json();
      if(row.status===expected || row.error===expected)return row;
      await Bun.sleep(30);
    }
    throw Error("speech status timeout "+expected);
  };
  try {
    expect((await app.call(path,json("POST",request),false)).status).toBe(401);
    expect((await app.call(path+"/quote",json("POST",request),false)).status).toBe(401);
    expect((await quote(request))).toMatchObject({chars:134,enabled:false,quoteMicros:18000});
    expect((await post(await approve(request))).status).toBe(503);
    await app.stop(); app=await boot(files);
    expect((await (await app.call(path+"/models")).json()).enabled).toBe(true);
    const other={...request,id:"other-voice",model:"elevenlabs-v4",voice:"Sarah"};
    expect(await quote(other)).toMatchObject({quoteUsd:0.012,enabled:true});
    expect(await quote({...other,version:"v4-turbo"})).toMatchObject({quoteUsd:0.006});
    for(const delta of [{speed:3},{text:" "},{id:"bad"},{voice:"Sarah"},{text:"hey",callback:"invalid"}])
      expect((await post({...request,...delta},"/quote")).status).toBe(400);
    const order=await approve(request);
    for(const delta of [{permit:null},{text:"другой текст"},{speed:0.9},{emotion:"happy"},{voice:"Russian_BrightHeroine"}])
      expect((await post({...order,...delta})).status).toBe(403);
    expect((await post(await approve(request,{expires:1}))).status).toBe(403);
    expect((await post(await approve(request,{quoteMicros:17000}))).status).toBe(409);
    expect((await files.calls()).some(c=>c.kind==="speech-submit")).toBe(false);
    const responses=await Promise.all([post(order),post(order)]);
    expect(responses.map(r=>r.status)).toContain(202);
    const row=await wait(request.id,"complete");
    expect(row).toMatchObject({costUsd:0.018,quoteUsd:0.018,result:path+"/"+request.id+"/result"});
    expect((await app.call(row.result,{},false)).status).toBe(401);
    expect((await post({...order,text:"Подмена"})).status).toBe(409);
    expect((await post(await approve(other,{grant:order.id}))).status).toBe(409);
    const trace=await files.calls();
    expect(trace.filter(c=>c.kind==="speech-submit").map(c=>c.detail)).toEqual([
      {key:"take-speech-"+order.id,model:request.model,input:{text:request.text,voice:request.voice,emotion:"calm",speed:1}}
    ]);
    expect(trace.filter(c=>c.kind==="speech-quote").every(c=>!c.detail.includes("text"))).toBe(true);
    expect(trace.some(c=>["photo","submit"].includes(c.kind))).toBe(false);
    const lost=await approve({...other,id:"voice-lost"});
    await post(lost); await wait(lost.id,"submission_unknown");
    const broken=await approve({...other,id:"voice-bad"});
    await post(broken);await wait(broken.id,"result_pending");
    expect((await app.call(path+"/voice-bad/result")).status).toBe(409);
    await app.stop();
    const db=new Database(files.data+"/video-jobs/jobs.sqlite");
    db.run("UPDATE speech_jobs SET status='submitting' WHERE id='voice-lost'");
    db.run("UPDATE speech_jobs SET task='take-speech-recovered' WHERE id='voice-bad'");
    db.close();
    app=await boot(files);
    expect((await (await post(lost)).json()).status).toBe("submission_unknown");
    await wait(broken.id,"complete");
    expect((await (await post(order)).json()).status).toBe("complete");
    expect((await files.calls()).filter(c=>c.kind==="speech-submit")).toHaveLength(3);
    const result=await app.call(row.result);
    expect(result.headers.get("content-type")).toBe("audio/mpeg");
    expect(Buffer.from(await result.arrayBuffer()).equals(Buffer.from(await Bun.file(mp3).arrayBuffer()))).toBe(true);
    const cli=async(...args:string[])=>{
      const proc=Bun.spawn([Bun.argv[0],"tools/speech.ts",...args],{env:{...Bun.env,
        TAKE_URL:app.origin,TAKE_ACCESS_TOKEN:token},stderr:"pipe",stdout:"pipe"});
      const out=await new Response(proc.stdout).text();
      if(await proc.exited)throw Error(await new Response(proc.stderr).text());
      return JSON.parse(out);
    };
    const input=files.directory+"/speech.json", envelope=files.directory+"/permit.json";
    const copy=files.directory+"/download.mp3";
    await writeFile(input,JSON.stringify(other));
    expect((await cli("quote",input)).quoteMicros).toBe(12000);
    await writeFile(envelope,(await approve(other)).permit);
    expect((await cli("submit",input,"--permit",envelope)).id).toBe(other.id);
    await wait(other.id,"complete");
    expect((await cli("download",other.id,copy)).bytes).toBe(Bun.file(mp3).size);
    expect((await cli("status",other.id)).status).toBe("complete");
    const fail=await approve({...other,id:"voice-fail"});
    await post(fail);await wait(fail.id,"failed");
  } finally {await app.stop();await rm(files.directory,{recursive:true,force:true});}
},90000);

test("Work and Gate decisions bind one job, exact terms, recipient, time and immutable media",async()=>{
  const files=await fixture();
  Bun.spawnSync([ffmpeg.path,"-v","error","-i",files.audio,"-c:a","libmp3lame",files.audio+".mp3"]);
  const keys=generateKeyPairSync("ed25519");
  const der=keys.publicKey.export({format:"der",type:"spki"}).toString("base64url");
  const relay=der+"."+(Date.now()+3600000);
  let app=await boot(files,{relay,noOwner:true});
  const path="/v1/confirmations";
  const send=(data:any,privateKey=keys.privateKey)=>{
    const body=JSON.stringify({at:Date.now(),...data});
    const sig=sign(null,Buffer.from("take.confirm.v1\n"+body),privateKey).toString("base64url");
    return app.call(path,{method:"POST",headers:{"X-Take-Signature":sig,"Content-Type":"application/json"},body},false);
  };
  const input={id:"voice-work",model:"minimax-speech-2.8-hd",voice:"Russian_PessimisticGirl",text:"я".repeat(134)};
  const prepare=(input:any,kind="speech")=>send({op:"prepare",input,kind});
  const decision=({code,digest,capMicros}:any,input:any)=>({op:"decide",channel:"work",decision:"approve",
    code,digest,capMicros,attempts:1,releaseToProvider:true,input});
  const status=async(code:string)=>await (await send({op:"status",code})).json();
  const wait=async(code:string)=>{
    for(let i=0;i<100;i++){const s=await status(code);if(s.status==="complete")return s;await Bun.sleep(35);}
    throw Error("confirmation timed out");
  };
  try {
    expect((await app.call(path,json("POST",{}))).status).toBe(401);
    expect((await send({op:"prepare",input,kind:"speech"},owner.privateKey)).status).toBe(401);
    expect((await send({op:"status",at:1})).status).toBe(403);
    expect((await prepare({...input,text:"я".repeat(9999)})).status).toBe(400);
    const q=await (await prepare(input)).json();
    expect(q).toMatchObject({status:"pending",capMicros:18000});
    expect((await (await prepare(input)).json()).code).toBe(q.code);
    expect((await prepare({...input,text:"подмена"})).status).toBe(409);
    const order=decision(q,input);
    for(const delta of [{input:{...input,text:"отказ"}},{capMicros:19000},{digest:"oops"},{attempts:2},{releaseToProvider:false}]){
      expect((await send({...order,...delta})).status).toBe(409);
    }
    const feed={account:"RU",dialog:"saved_messages",messages:[{kind:"owned",telegram_message_id:371,
      text:"Подтверждаю "+q.code+" $0.018000",telegram_saved_at:new Date().toISOString(),text_truncated:false}]};
    for(const delta of [{kind:"saved_copy"},{text_truncated:true},{text:"Да"},{telegram_saved_at:"2020-01-01T10:00:00Z"}]){
      expect((await send({...order,channel:"telegram",feed:{...feed,messages:[{...feed.messages[0],...delta}]}})).status).toBe(403);
    }
    expect((await files.calls()).every(c=>c.kind==="speech-quote")).toBe(true);
    const race=await Promise.all([send(order),send({...order,channel:"telegram",feed})]);
    expect(race.filter(r=>r.status===202)).toHaveLength(1);
    expect((await wait(q.code)).costUsd).toBe(0.018);
    expect((await send({op:"result",code:q.code})).headers.get("content-type")).toBe("audio/mpeg");
    await app.stop(); app=await boot(files,{relay,noOwner:true});
    expect((await send(order)).status).toBe(409);
    expect((await status(q.code)).status).toBe("complete");
    const declined={...input,id:"voice-declined"};
    const d=await (await prepare(declined)).json();
    expect((await send({...decision(d,declined),decision:"reject"})).status).toBe(200);
    expect((await send(decision(d,declined))).status).toBe(409);
    const video={id:"video-work",photo:Buffer.from(png).toString("base64"),speech:"Привет!",prompt:""};
    const v=await (await prepare(video,"video")).json();
    expect(v.capMicros).toBe(91000);
    expect((await send(decision(v,{...video,speech:"Иное"}))).status).toBe(409);
    const reply={...feed,messages:[{...feed.messages[0],telegram_message_id:372,telegram_saved_at:new Date().toISOString(),
      text:"Подтверждаю "+v.code+" $0.091000"}]};
    expect((await send({...decision(v,video),channel:"telegram",feed:reply})).status).toBe(202);
    expect((await wait(v.code)).status).toBe("complete");
    expect((await files.calls()).filter(c=>c.kind==="speech-submit")).toHaveLength(1);
    expect((await files.calls()).filter(c=>c.kind==="submit")).toHaveLength(1);
    await app.stop();app=await boot(files,{noOwner:true,relay:der+".1"});
    expect((await send({op:"status",code:q.code})).status).toBe(401);
  }finally{await app.stop();await rm(files.directory,{recursive:true,force:true});}
},90000);

test("duet is local, accepts private scene files and waits for a complete turn",async()=>{
  const files=await fixture(),app=await boot(files);
  try{
    const studio=await (await app.call("/studio",{},false)).text();
    expect(studio).toContain('href="/duet"');
    const page=await app.call("/duet",{},false);
    expect(page.status).toBe(200);
    expect(page.headers.get("content-security-policy")).toContain("connect-src 'none'");
    expect(page.headers.get("permissions-policy")).toContain("camera=(self), microphone=(self)");
    const html=await page.text();
    const source=html.split("<script>")[1].split("</script>")[0];
    const stub={textContent:"null",addEventListener(){}};
    const {parseScene,detect}=new Function("document","window",source+"\nreturn {parseScene,detect}")(
      {getElementById:()=>stub,addEventListener(){}},stub);
    const scenes=["alpha","beta","gamma"].map(text=>({text}));
    expect(parseScene({stories:[{scenes}]}).scenes[1].speaker).toBe("actor");
    expect(()=>parseScene({scenes:scenes.slice(1)})).toThrow();
    expect(()=>parseScene({scenes:[{...scenes[0],duetAudio:"https://example.org/a"},...scenes.slice(1)]})).toThrow();
    const state={};
    for(const t of [0,700,4000])expect(detect(state,t,0,.02,850)).toBe(false);
    expect(detect(state,4100,.1,.02,850)).toBe(false);
    expect(detect(state,5800,0,.02,850)).toBe(false);
    for(const t of [6200,6280,6360,6430])expect(detect(state,t,.1,.02,850)).toBe(false);
    expect(state.onset).toBe(6200);
    expect(detect(state,7170,0,.02,850)).toBe(false);
    expect(detect(state,7280,0,.02,850)).toBe(true);
    expect(detect(state,9000,0,.02,0)).toBe(false);
    expect(await files.calls()).toHaveLength(0);
  }finally{await app.stop();await rm(files.directory,{recursive:true,force:true})}
});
