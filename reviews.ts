import type { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { hash, validDay, type Send, readJson } from "./sources";

export function reviews(db: Database, wire: Send) {
  db.exec(
    "CREATE TABLE IF NOT EXISTS source_reviews (id TEXT PRIMARY KEY, bot TEXT, owner TEXT, day TEXT, position INTEGER, digest TEXT, media TEXT, phase INTEGER, status TEXT, created INTEGER, UNIQUE(bot,owner,day,position,digest,phase))",
  );
  const latest = (date: string) =>
    db
      .query<any, [string]>(
        "SELECT revision,payload,digest FROM studio_days WHERE owner='owner' AND day=? ORDER BY revision DESC LIMIT 1",
      )
      .get(date);
  async function offer(bot: any, req: Request, stillOwner: () => boolean) {
    if (
      !bot?.owner ||
      !req.headers.get("content-type")?.startsWith("multipart/form-data") ||
      !Number(req.headers.get("content-length")) ||
      Number(req.headers.get("content-length")) > 19900000
    )
      throw Error("invalid_input");
    const form = await req.formData(),
      day = String(form.get("date")),
      pos = Number(form.get("index")),
      phase = Number(form.get("phase"));
    if (form.get("recipient") !== hash(bot.secret + ":" + bot.owner))
      throw Error("scope_changed");
    if (
      !validDay(day) ||
      !Number.isInteger(pos) ||
      pos < 0 ||
      ![0, 1, 2].includes(phase) ||
      form.get("consent") !== "private-review"
    )
      throw Error("invalid_input");
    const current = latest(day);
    if (!current || current.digest !== form.get("digest"))
      throw Error("scope_changed");
    const s = JSON.parse(current.payload).stories[pos];
    if (
      !s ||
      !Array.isArray(s.scenes) ||
      !s.scenes.length ||
      (s.stage ?? 0) !== phase
    )
      throw Error("scope_changed");
    const title = String(s.title).slice(0, 160);
    const caption =
      ["Сценарий", "Аниматик", "Монтаж"][phase] +
      " · " +
      day +
      " · v" +
      Number(s.revision) +
      "\n" +
      title +
      "\nЛокальная сборка · $0 / 0 ₽. Без оплаты и публикации.";
    let media = "",
      body: FormData = new FormData(),
      method = "sendMessage";
    const file = form.get("clip");
    if (phase) {
      if (!(file instanceof File) || file.size < 32 || file.size > 19500000)
        throw Error("invalid_input");
      const sig = Buffer.from(await file.slice(0, 8).arrayBuffer());
      const mp4 = sig.subarray(4).toString() === "ftyp";
      if (!mp4 && sig.subarray(0, 4).toString("hex") !== "1a45dfa3")
        throw Error("invalid_input");
      method = mp4 ? "sendVideo" : "sendDocument";
      media = new Bun.CryptoHasher("sha256")
        .update(await file.arrayBuffer())
        .digest("hex");
      if (media !== s.clipHashes?.[phase === 1 ? "preview" : "master"])
        throw Error("scope_changed");
      body.set(
        mp4 ? "video" : "document",
        file,
        mp4 ? "take.mp4" : "take.webm",
      );
      body.set("caption", caption + "\nSHA-256 " + media);
    } else {
      const text =
        caption +
        "\n\n" +
        s.scenes
          .map(
            (x: any, i: number) =>
              i + 1 + ". " + x.title + " · " + x.seconds + " с\n" + x.text,
          )
          .join("\n\n");
      if (text.length > 3900) throw Error("invalid_input");
      body.set("text", text);
      body.set("link_preview_options", '{"is_disabled":true}');
    }
    if (!stillOwner() || latest(day)?.digest !== current.digest)
      throw Error("scope_changed");
    const id = randomBytes(16).toString("hex");
    body.set("chat_id", String(bot.owner));
    body.set("protect_content", "true");
    body.set(
      "reply_markup",
      JSON.stringify({
        inline_keyboard: [
          [
            { text: "Принять", callback_data: "ok:" + id },
            { text: "На доработку", callback_data: "edit:" + id },
          ],
        ],
      }),
    );
    const inserted = db.run(
      "INSERT OR IGNORE INTO source_reviews VALUES (?,?,?,?,?,?,?,?,?,?)",
      [
        id,
        String(bot.id),
        String(bot.owner),
        day,
        pos,
        current.digest,
        media,
        phase,
        "unconfirmed",
        Date.now(),
      ],
    );
    if (!inserted.changes) throw Error("review_exists");
    // A timeout may mean Telegram accepted the message. Never send it twice.
    try {
      const reply = await readJson(
        await wire("https://api.telegram.org/bot" + bot.token + "/" + method, {
          method: "POST",
          body,
        }),
      );
      if (
        !reply.ok ||
        reply.result?.chat?.id !== bot.owner ||
        !reply.result?.message_id
      )
        throw Error();
      db.run(
        "UPDATE source_reviews SET status='sent' WHERE id=? AND status='unconfirmed'",
        [id],
      );
      return { id, status: "sent", messageId: reply.result.message_id };
    } catch {
      throw Error("review_unknown");
    }
  }
  const decide = db.transaction((bot: any, action: string, id: string) => {
    const row = db
      .query<any, [string]>("SELECT * FROM source_reviews WHERE id=?")
      .get(id);
    if (
      !row ||
      row.bot !== String(bot.id) ||
      row.owner !== String(bot.owner) ||
      !["ok", "edit"].includes(action) ||
      !["sent", "unconfirmed"].includes(row.status) ||
      Date.now() - row.created > 86400000
    )
      return "Кнопка уже использована или устарела.";
    const day = latest(row.day);
    if (!day || day.digest !== row.digest)
      return "Версия изменилась. Откройте свежую сборку.";
    const p = JSON.parse(day.payload),
      s = p.stories[row.position];
    if (!s || (s.stage ?? 0) !== row.phase) return "Этап изменился.";
    s.stage = action === "ok" ? row.phase + 1 : 0;
    s.status =
      action === "ok"
        ? ["Сценарий принят", "Аниматик принят", "Монтаж принят"][row.phase]
        : "На доработке";
    s.telegramDecision = {
      id,
      phase: row.phase,
      decision: action,
      mediaSha256: row.media,
      at: Date.now(),
    };
    const data = JSON.stringify(p);
    const bytes =
      db
        .query<any, []>(
          "SELECT sum(length(CAST(payload AS BLOB))) as n FROM studio_days",
        )
        .get()?.n || 0;
    if (
      Buffer.byteLength(data) > 1048576 ||
      bytes + Buffer.byteLength(data) > 33554432
    )
      return "Нет места для новой версии.";
    db.run("INSERT INTO studio_days VALUES ('owner',?,?,?,?,?)", [
      row.day,
      day.revision + 1,
      data,
      hash(data),
      Date.now(),
    ]);
    db.run("UPDATE source_reviews SET status=? WHERE id=?", [action, id]);
    return s.status + ". Расходы и публикация закрыты.";
  });
  return { offer, decide };
}
