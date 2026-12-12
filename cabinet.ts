import { randomBytes } from "node:crypto";

export function cabinet() {
  const nonce = randomBytes(18).toString("base64");
  return new Response(`<!doctype html>
<html lang="ru">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>TAKE</title>
<style nonce="${nonce}">
:root{color-scheme:light;--ink:#132322;--accent:#006854;--line:#d4dfd9;--surface:#fff;--muted:#486058}
*{box-sizing:border-box}body{margin:0;background:#f5f8f6;color:var(--ink);font:16px/1.5 system-ui,sans-serif}
main{margin:0 auto;max-width:1120px;padding:26px 20px 48px}h1,h2,h3,p{margin:0}h1{font-size:34px;font-weight:800;letter-spacing:-.05em}
h2{font-size:23px}h3{font-size:18px}.row,.formgrid,.toolbar{display:flex;gap:12px;flex-wrap:wrap;align-items:end}
header{display:flex;align-items:center;justify-content:space-between;margin-bottom:24px}.pane{background:var(--surface);border:1px solid var(--line);border-radius:14px;padding:18px;margin-bottom:18px}
label{display:grid;grid-template-columns:minmax(0,1fr);gap:4px;min-width:115px;color:var(--muted);font-size:13px;font-weight:600}.wide{width:100%}.grow{flex:1}
input,select,textarea,button{font:inherit;font-size:15px;color:var(--ink);border:1px solid var(--line);border-radius:8px;background:#fff;padding:8px 10px;max-width:100%}
input[type=file]{width:100%;min-width:0}
textarea{min-height:70px;resize:vertical}button{cursor:pointer;font-weight:650}button.primary{background:var(--accent);color:white;border-color:var(--accent)}a{color:var(--accent)}
section h2,form h2,.subhead{margin-bottom:12px}.summary,.hint{color:var(--muted);font-size:14px;margin:12px 0}#notice{padding:8px 0;color:var(--ink);white-space:pre-wrap}
table{width:100%;border-collapse:collapse}th,td{text-align:left;padding:9px 8px;border-bottom:1px solid var(--line);vertical-align:top}th{color:var(--muted);font-size:13px}.scroll{overflow-x:auto}
#content pre{border-radius:6px;background:#f5f8f6;padding:10px;font:inherit;white-space:pre-wrap;overflow-wrap:anywhere}
video{display:block;max-width:100%;max-height:65vh;margin-top:10px;background:#1c2825}
[hidden]{display:none!important}button:disabled{opacity:.55}small{color:var(--muted)}
</style>
<main>
<header><h1>TAKE</h1><a style="color:inherit" href="/studio">Студия ↗</a><button id="logout" hidden>Выйти</button></header>
<form id="login" class="pane">
  <h2>Вход</h2>
  <div class="row"><label class="grow">Ключ TAKE<input name="token" type="password" required autocomplete="off"></label><button class="primary">Войти</button></div>
</form>
<output id="notice" role="status"></output>
<div id="cabinet" hidden>
  <section class="pane">
    <h2>Новое задание</h2>
    <label>Операция<select id="mode"><option value="edit">Монтаж видео</option><option value="video" disabled>Фото → видео · требуется подпись</option></select></label>
    <form id="new" class="formgrid">
      <label class="wide">Моё задание<textarea name="brief" required maxlength="5000" placeholder="Что нужно сделать?"></textarea></label>
      <label class="grow">Путь в Dropbox<input name="dropboxPath" placeholder="Путь к файлу" maxlength="500"></label>
      <label class="grow" id="source-label"><span>Или загрузить исходник</span><input id="source" type="file" accept=".mp4,.mov"></label>
      <label class="grow">ID предыдущей версии<input name="parentId" maxlength="64"></label>
      <div id="edit-fields" class="formgrid wide">
        <label>Начало, сек<input name="start" type="number" min="0" max="179" step="0.01" value="0"></label>
        <label>Конец, сек<input name="end" type="number" min="0.2" max="180" step="0.01"></label>
        <label>Звук<select name="audioMode"><option value="keep">Оставить</option><option value="replace">Заменить</option><option value="mix">Подмешать</option></select></label>
        <label>Громкость новой дорожки<input name="audioGain" type="number" min="0" max="1" step="0.05"></label>
        <label class="grow">Путь аудио в Dropbox<input name="audioPath" maxlength="500"></label>
        <label class="grow">Или загрузить аудио<input id="audio" type="file" accept=".wav,.mp3,.m4a,.aac,.flac"></label>
        <label class="wide">Текст в кадре<textarea name="title" maxlength="140"></textarea></label>
      </div>
      <div id="video-fields" class="formgrid wide" hidden>
        <label class="wide">Промпт<textarea name="prompt" maxlength="600"></textarea></label>
        <label class="grow">Реплика<input name="speech" maxlength="120"></label>
        <label>Лимит, USD<input name="maxUsd" type="number" min=".001" max=".10" step=".001"></label>
        <p id="quote" class="hint wide" aria-live="polite"></p>
      </div>
      <button id="launch" class="primary">Запустить монтаж</button>
    </form>
    <p id="dropbox-note" class="hint" hidden>Подключение Dropbox не настроено. Можно загрузить исходник и скачать MP4 из TAKE.</p>
  </section>
  <section class="pane">
    <h2>История обработок</h2>
    <form id="filters" class="toolbar">
      <label class="grow">Поиск<input name="q" placeholder="Задание, промпт или ID"></label>
      <label>С даты<input type="date" name="from"></label><label>По дату<input type="date" name="to"></label>
      <label>Провайдер<select name="provider"><option value="">Все</option><option>MixMedia</option><option>Railway</option></select></label>
      <label>Модель<select name="model"><option value="">Все</option><option>grok-imagine-1.5-lite</option><option>FFmpeg</option><option>seedance-1.0-pro-fast</option><option>wan-2.2-i2v-fast</option></select></label>
      <label>Статус<select name="status"><option value="">Все</option><option value="queued">В очереди</option><option value="running">В работе</option><option value="complete">Готово</option><option value="error">Ошибка</option><option value="submission_unknown">Проверка у провайдера</option></select></label>
      <label>Оценка<select name="rating"><option value="">Все</option><option value="satisfied">Полностью доволен</option><option value="partly">Частично доволен</option><option value="unsatisfied">Не доволен</option><option value="unrated">Без оценки</option></select></label>
      <button>Показать</button>
    </form>
    <p id="summary" class="summary"></p>
    <div class="scroll"><table><thead><tr><th>Дата и задание</th><th>Статус</th><th>Провайдер и модель</th><th>Списано</th><th>Оценка</th></tr></thead><tbody id="rows"></tbody></table></div>
    <button id="more" hidden>Ещё задания</button>
  </section>
  <section class="pane" id="detail" hidden aria-labelledby="detail-title">
    <h2 id="detail-title">Карточка задания</h2>
    <div id="content"></div>
    <div class="row" id="files"></div>
    <video id="preview" controls hidden></video>
    <form id="rating" class="formgrid">
      <label>Моя оценка<select name="rating"><option value="">Без оценки</option><option value="satisfied">Полностью доволен</option><option value="partly">Частично доволен</option><option value="unsatisfied">Не доволен</option></select></label>
      <label class="grow">Комментарий<input name="comment" maxlength="2000"></label>
      <button>Сохранить оценку</button>
    </form>
  </section>
</div>
</main>
<script nonce="${nonce}">
const byId = id => document.getElementById(id);
let token = "", activeId = null, previewUrl = null, nextOffset = null, pendingRequest = null, refreshing = false;
const flags = { queued: "В очереди", running: "В работе", submitting: "Отправляется", complete: "Готово", error: "Ошибка",
  submission_unknown: "Проверка у провайдера", none: "—", delivered: "В Dropbox", recorded: "В Dropbox", uploading: "Загружается",
  not_configured: "Dropbox не подключён" };
const ratings = { satisfied: "Полностью доволен", partly: "Частично доволен", unsatisfied: "Не доволен" };
const prices = value => value === null || value === undefined ? "Нет данных" :
  new Intl.NumberFormat("ru", { minimumFractionDigits: 2, maximumFractionDigits: 6 }).format(value) + " USD";
const notice = message => { byId("notice").textContent = message; };
async function request(path, init = {}) {
  const headers = new Headers(init.headers);
  headers.set("Authorization", "Bearer " + token);
  const response = await fetch(path, { ...init, headers, cache: "no-store" });
  if (!response.ok) {
    const problem = await response.json().catch(() => null);
    throw new Error(problem?.error ?? (response.status === 401 ? "Проверь ключ TAKE" : "HTTP " + response.status));
  }
  return response;
}
async function json(path, init) { return (await request(path, init)).json(); }
const jsonBody = value => ({ headers: { "Content-Type": "application/json" }, body: JSON.stringify(value) });
const time = value => value ? new Date(value).toLocaleString("ru", { timeZone: "Europe/Moscow" }) + " МСК" : "Дата неизвестна";
function node(name, text) {
  const result = document.createElement(name);
  if (text !== undefined) result.textContent = text;
  return result;
}
function button(text, action) {
  const element = node("button", text);
  element.type = "button";
  element.onclick = async () => {
    element.disabled = true;
    try { await action(); } catch (error) { notice(error.message); }
    finally { element.disabled = false; }
  };
  return element;
}
async function list(append = false) {
  const params = new URLSearchParams();
  for (const [key, value] of new FormData(byId("filters"))) if (value) params.set(key, value);
  if (append) params.set("offset", nextOffset);
  const data = await json("/v1/jobs?" + params);
  byId("dropbox-note").hidden = data.dropboxConfigured;
  const placeholder = data.dropboxRoot ? data.dropboxRoot + "/…" : "Путь к файлу";
  byId("new").elements.dropboxPath.placeholder = placeholder;
  byId("new").elements.audioPath.placeholder = placeholder;
  byId("summary").textContent = "Заданий " + data.total + " · Подтверждённые списания " + prices(data.confirmedSpendUsd);
  const body = byId("rows");
  if (!append) body.replaceChildren();
  for (const entry of data.items) {
    const row = node("tr");
    const title = node("td");
    title.append(button(entry.brief?.slice(0, 90) || entry.id, () => detail(entry.id)), node("br"), node("small", time(entry.createdAt)));
    row.append(title, node("td", flags[entry.status] ?? entry.status), node("td", entry.provider + " · " + entry.model),
      node("td", prices(entry.actualUsd)), node("td", ratings[entry.rating] || "Без оценки"));
    body.append(row);
  }
  nextOffset = data.nextOffset;
  byId("more").hidden = !nextOffset;
}
function clearPreview() {
  if (previewUrl) URL.revokeObjectURL(previewUrl);
  previewUrl = null;
  byId("preview").removeAttribute("src");
  byId("preview").hidden = true;
}
function dropbox(text, path) {
  const link = node("a", text);
  link.href = "https://www.dropbox.com/preview" + path.split("/").map(encodeURIComponent).join("/");
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  return link;
}
async function showFile(url, save, id) {
  const file = await (await request(url)).blob();
  if (save) {
    const target = URL.createObjectURL(file);
    const link = node("a");
    link.href = target;
    link.download = "take-" + id + ".mp4";
    link.click();
    setTimeout(() => URL.revokeObjectURL(target), 10000);
  } else {
    clearPreview();
    previewUrl = URL.createObjectURL(file);
    byId("preview").src = previewUrl;
    byId("preview").hidden = false;
  }
}
async function detail(id) {
  const item = await json("/v1/jobs/" + id);
  if (activeId !== id) clearPreview();
  activeId = id;
  byId("detail").hidden = false;
  const content = byId("content");
  content.replaceChildren(node("p", id + " · " + time(item.createdAt) + " · " + (flags[item.status] ?? item.status)));
  for (const [label, value] of [
    ["Моё задание", item.brief], ["Промпт, отправленный провайдеру", item.prompt],
    ["Подготовленный промпт", item.plannedPrompt],
    ["Модель и подключение", [item.provider, item.model, item.keyAlias].filter(Boolean).join(" · ")],
    ["Расходы", "Смета " + prices(item.quoteUsd) + " · Лимит " + prices(item.budgetUsd) + " · Списано " + prices(item.actualUsd)],
    ["Списание по этапам", item.charges && Object.entries(item.charges).map(([step, charge]) =>
      ({ provider_total: "Итого у провайдера", photo_upload: "Загрузка фото", video: "Видео", voice: "Озвучка" }[step] || step) +
      " · " + (charge.model || "") + " · " + prices(charge.amountUsd)).join("\\n")],
    ["Параметры", item.settings && JSON.stringify(item.settings, null, 2)], ["Предыдущая версия", item.parentId],
    ["Готовый файл", item.resultInfo && item.resultInfo.durationSec + " сек. · " + item.resultInfo.width + " × " + item.resultInfo.height],
    ["Доставка", [flags[item.delivery] || item.delivery, item.deliveryError, item.originalError].filter(Boolean).join(" · ")],
    ["Ошибка", item.error],
  ]) {
    if (!value && !["Промпт, отправленный провайдеру", "Моё задание"].includes(label)) continue;
    content.append(node("h3", label), node("pre", value || "Нет данных"));
  }
  const files = byId("files");
  files.replaceChildren();
  if (item.sourcePath) files.append(dropbox("Исходник в Dropbox", item.sourcePath));
  if (item.audioPath) files.append(dropbox("Аудио в Dropbox", item.audioPath));
  if (item.resultPath) files.append(dropbox("Результат в Dropbox", item.resultPath));
  if (item.resultUrl) {
    files.append(button("Смотреть MP4", () => showFile(item.resultUrl, false, id)),
      button("Скачать MP4", () => showFile(item.resultUrl, true, id)));
    if (["error", "none", "not_configured"].includes(item.delivery) || item.originalError) {
      files.append(button("Повторить доставку", async () => {
        await json("/v1/jobs/" + id + "/delivery", { method: "POST" });
        await detail(id);
      }));
    }
  }
  byId("rating").elements.rating.value = item.rating || "";
  byId("rating").elements.comment.value = item.comment || "";
}
function mode() {
  const video = byId("mode").value === "video";
  byId("edit-fields").hidden = video;
  byId("video-fields").hidden = !video;
  byId("source").accept = video ? ".png,.jpg,.jpeg" : ".mp4,.mov";
  byId("launch").textContent = video ? "Создать видео в пределах лимита" : "Запустить монтаж";
  pendingRequest = null;
  if (video) {
    byId("quote").textContent = "Проверяю смету…";
    json("/v1/video-quote").then(value => {
      byId("quote").textContent = "Смета " + prices(value.quoteUsd) + " · " + value.durationSec + " сек. · " + value.model;
    }).catch(() => {
      byId("quote").textContent = "Смета пока недоступна";
    });
  }
}
byId("mode").onchange = mode;
byId("login").onsubmit = async event => {
  event.preventDefault();
  token = event.currentTarget.elements.token.value.trim();
  try {
    await list();
    event.target.reset();
    byId("login").hidden = true;
    byId("cabinet").hidden = false;
    byId("logout").hidden = false;
    notice("");
  } catch (error) { token = ""; notice(error.message); }
};
byId("logout").onclick = () => location.reload();
byId("filters").onsubmit = event => {
  event.preventDefault();
  list().catch(error => notice(error.message));
};
byId("more").onclick = () => list(true).catch(error => notice(error.message));
byId("rating").onsubmit = async event => {
  event.preventDefault();
  const { rating, comment } = Object.fromEntries(new FormData(event.currentTarget));
  try {
    await json("/v1/jobs/" + activeId + "/rating", { method: "PUT", ...jsonBody({ rating: rating || null, comment }) });
    notice("Оценка сохранена");
    await list();
  } catch (error) { notice(error.message); }
};
byId("new").oninput = () => { pendingRequest = null; };
byId("new").onsubmit = async event => {
  event.preventDefault();
  const form = event.currentTarget;
  const isVideo = byId("mode").value === "video";
  const data = new FormData();
  for (const key of isVideo ? ["brief", "parentId", "prompt", "speech", "maxUsd"] :
    ["brief", "parentId", "start", "end", "audioMode", "audioGain", "audioPath", "title"]) {
    if (form.elements[key].value) data.set(key, form.elements[key].value);
  }
  if (isVideo && (!data.get("speech") || !data.get("maxUsd"))) { notice("Укажи реплику и лимит"); return; }
  if (isVideo && data.get("prompt")) data.set("promptMode", "replace");
  if (form.elements.dropboxPath.value) data.set("sourcePath", form.elements.dropboxPath.value);
  if (byId("source").files[0]) data.set(isVideo ? "photo" : "video", byId("source").files[0]);
  if (!isVideo && byId("audio").files[0]) data.set("audio", byId("audio").files[0]);
  pendingRequest ||= "take-" + crypto.randomUUID();
  data.set("id", pendingRequest);
  byId("launch").disabled = true;
  try {
    const result = await json(isVideo ? "/v1/videos" : "/v1/edits", { method: "POST", body: data });
    pendingRequest = null;
    notice("Задание принято");
    form.reset();
    await list();
    await detail(result.id);
  } catch (error) { notice(error.message); }
  finally { byId("launch").disabled = false; }
};
setInterval(async () => {
  if (!token || byId("cabinet").hidden || refreshing || nextOffset !== null) return;
  refreshing = true;
  try { await list(); } catch {}
  finally { refreshing = false; }
}, 10000);
</script>
</html>`, {
    headers: {
      "Content-Type": "text/html; charset=utf-8", "Cache-Control": "private, no-store", "Referrer-Policy": "no-referrer",
      "Content-Security-Policy": "default-src 'none'; connect-src 'self'; media-src blob:; script-src 'nonce-" + nonce +
        "'; style-src 'nonce-" + nonce + "'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    },
  });
}
