# TAKE

**Для ChatGPT Work** · [Как сохранить, открыть и продолжить проект через Dropbox без ключа Take](docs/knowledge-base/work-dropbox.md)

[Private studio, offline collection and spending controls](docs/knowledge-base/studio.md) · Open `/studio`.
[Снять с Мурмалиной](docs/duet.md) · Открыть `/duet`.

[Private sources and Telegram reviews](docs/knowledge-base/private-sources.md) · Open `/studio#sources`.

**Spending change:** New pilot submissions are disabled. The older request examples below describe payloads, not authorization. A new paid video requires an uploaded photo and a separate signed, single-scene permit. URL and path inputs cannot start a new paid job. Use an offline owner signature or a [registered Work relay with an explicit Work or Telegram decision](docs/knowledge-base/confirmations.md). Both paths fail closed without their own verifier. Existing result downloads, journal, edits and read-only quotes remain available.

TAKE is a private workspace for short video jobs and basic edits. It runs on Bun and keeps a SQLite job journal and MP4 results on a persistent volume. The plain browser client at `/` uses the same HTTP API as automated clients.

## База знаний

[Как мы делаем ролики в Take](docs/knowledge-base/README.md)

## Run

Run `bun install && bun run start`, or build the included Dockerfile. Mount persistent storage at `/data`, or set `TAKE_DATA_DIR` to its path. Use one replica with this SQLite and file-based queue.

Railway production deploys `main` with `Wait for CI`. The `Take production checks` workflow builds the Docker image and runs the tests with external access disabled. After the checks pass, Railway deploys the commit to the existing `take-runtime` service, retaining its `/data` volume and service variables.

The image includes a DejaVu Sans subset for Latin and Cyrillic titles. Set `TAKE_FFMPEG_FONT` to an existing TrueType font only when a different character repertoire is needed.

- `MIXMEDIA_API_KEY` — MixMedia API key, supplied by the server environment.
- `TAKE_ACCESS_TOKEN` — a random access token of at least 32 characters.
- `MIXMEDIA_KEY_ALIAS` — optional non-secret connection label shown in the journal. Defaults to `mixmedia-main`.
- `TAKE_PILOT_ID` — a stable run ID. Keep it across restarts so the provider can deduplicate submissions.
- `TAKE_VIDEO_MODEL` — optional `wan-2.2-i2v-fast` fallback. The default is Seedance 1.0 Pro Fast.

## Speech without video

[MixMedia speech API and command-line client](docs/knowledge-base/speech.md). Quote Russian text, submit one owner-authorized take, check its status and download the MP3. The MixMedia key stays on the server. Check `speechReady` separately from video readiness.

## HTTP API

`GET /healthz` reports readiness. The following routes require `Authorization: Bearer <TAKE_ACCESS_TOKEN>`.

| Method | Path | Result |
| --- | --- | --- |
| `POST` | `/v1/pilot` | Start or resume using `{"dropboxUrl":"<temporary Dropbox download URL>"}`. |
| `GET` | `/v1/pilot` | Read the status, duration and recorded provider costs. |
| `GET` | `/v1/pilot/result` | Download the assembled MP4 after completion. |

The calling client can copy the authenticated MP4 into Dropbox. MixMedia may require an initial account top-up before it accepts video jobs. Rejected jobs wait for an explicit retry even after a top-up.

## New talking-jar videos

Use the existing `TAKE_ACCESS_TOKEN` as a bearer credential. A video is an application request. The image, prompt and speech can change on every request.

| Method | Path | Result |
| --- | --- | --- |
| `POST` | `/v1/videos` | Start a video. Send JSON with `id`, `dropboxUrl`, `speech`, optional `prompt`, and an authorized `maxUsd` up to `0.10`. A multipart request can send a JPEG or PNG as `photo` in place of the Dropbox URL. |
| `GET` | `/v1/video-quote` | Estimate the full video request, including the allowance used in the budget check. This reads the provider's price and creates no work. |
| `GET` | `/v1/videos/{id}` | Read job status, provider quote and reported cost. |
| `GET` | `/v1/videos/{id}/result` | Download the completed MP4. |

Use a fresh ID of 8–64 letters, digits, underscores or hyphens for each new video. Use the same ID and payload when retrying a submission. If the provider's acceptance is unknown, inspect the provider's history before submitting a new job. The service quotes the fixed three-second 480p video before transferring the image and permits one generation at a time. The persistent `/data` volume stores completed videos and job IDs across restarts.

Use `sourcePath` to read a photo from the connected Dropbox instead of passing a temporary URL or uploading an image. Include `brief` for the verbatim instruction and `parentId` for a new version. `promptMode: "replace"` uses your prompt in place of the jar's default visual directions and keeps the exact Russian speech request. The default `append` behavior preserves the existing API.

## Journal and editing

Enter the TAKE access token at `/`. It stays in page memory and signs requests with an Authorization header. All the routes below require this same bearer token.

| Method | Path | Result |
| --- | --- | --- |
| `GET` | `/v1/jobs` | Results and confirmed spend for the filters. Query options: `q`, `from`, `to` (ISO dates in Moscow time), `status`, `provider`, `model`, `rating`, `offset`. |
| `GET` | `/v1/jobs/{id}` | Job details, model and connection alias, brief, sent prompt, costs, rating, assets and delivery state. |
| `GET` | `/v1/jobs/{id}/result` | Authenticated MP4 download. |
| `PUT` | `/v1/jobs/{id}/rating` | Save `rating` as `satisfied`, `partly`, `unsatisfied` or null, plus an optional `comment`. |
| `PATCH` | `/v1/jobs/{id}/legacy` | Record verified `brief`, `prompt`, `sourcePath` or `resultPath` for a completed legacy job. |
| `POST` | `/v1/jobs/{id}/delivery` | Retry delivery to Dropbox from the existing result. |
| `POST` | `/v1/edits` | Queue a basic clip edit. |

Send edit requests as JSON with `sourcePath`, or as multipart with an MP4/MOV file in `video`. Set an `id` and optionally `brief` and `parentId`. Accepts `start` and `end` in seconds, `audioMode` (`keep`, `replace` or `mix`), `audioGain` (0–1), `audioPath` or uploaded `audio` (WAV, MP3, M4A, AAC or FLAC), and `title` (up to 140 characters on at most two lines). Replace and mix need an audio source, and mix also needs an original audio track. The added track starts at the beginning of the edit. Limits are 60 MB input video, 15 MB added audio, three minutes, and 4K input. Files above the processing limits are reported in the job. Editing has no external model charge. Any Railway usage is separate.

Existing SQLite video jobs appear in the journal. Missing historical dates and text stay unknown. For new photo-to-video jobs the total cost reported by MixMedia is recorded separately from the reserved budget, the quote and any separately reported phase charges. The journal never adds a phase charge again to a reported provider total. If the total is missing, confirmed phase charges still contribute to the sum.

## Dropbox connection for Railway

In the [Dropbox App Console](https://www.dropbox.com/developers/apps), choose Scoped access and App folder. Enable `files.content.read`, `files.content.write` and `files.metadata.read` and authorize offline access to obtain a refresh token. [Dropbox OAuth guide](https://developers.dropbox.com/oauth-guide)

Set `DROPBOX_APP_KEY`, `DROPBOX_APP_SECRET` and `DROPBOX_REFRESH_TOKEN` on the TAKE service in Railway. Set `TAKE_DROPBOX_APP_FOLDER` to the actual folder Dropbox shows in the account, for example `/Apps/TAKE`. TAKE displays full paths and passes app-relative paths to Dropbox. The default subfolders are `Готовые результаты` and `Исходники`. Overrides via `TAKE_DROPBOX_RESULTS` and `TAKE_DROPBOX_ORIGINALS` must be under the same root. Leave `DROPBOX_NAMESPACE_ID` unset for an app-folder connection.

To give a single operator a workspace inside the app folder, set `TAKE_DROPBOX_WORKSPACE` to a single path component such as `Mark`. With an app folder `/Apps/Take`, new source paths and deliveries are restricted to `/Apps/Take/Mark`. TAKE creates the workspace and its delivery folders as needed.

If Dropbox localizes `Apps`, set `TAKE_DROPBOX_DISPLAY_FOLDER` to the visible folder, for example `/Приложения/Take`. Keep the original `TAKE_DROPBOX_APP_FOLDER` so an existing authorization stays valid. The journal and cabinet use the visible path and the application also accepts its original path.

For authorization without handling the authorization code or tokens manually, set `DROPBOX_APP_KEY`, `TAKE_DROPBOX_APP_FOLDER`, `TAKE_DROPBOX_WORKSPACE` and `TAKE_DROPBOX_OAUTH_ORIGIN` (the public HTTPS origin). Register `/v1/integrations/dropbox/callback` on that origin as an exact Dropbox redirect URI. The authenticated `POST /v1/integrations/dropbox/connect` gives a one-time PKCE authorization URL. TAKE saves the offline grant on its private data volume and creates the workspace after consent.

The journal retains historical links under `/Alpha/TAKE`. Copy any older source you want the app to process into its new Dropbox folder. Installations explicitly using legacy Dropbox credentials can omit `TAKE_DROPBOX_APP_FOLDER` to continue using `/Alpha/TAKE`.

Until Dropbox is configured, a direct upload can be processed and its MP4 downloaded from TAKE. Jobs remain visible with the delivery status `not_configured` and are queued for delivery after a correctly configured restart. Dropbox retries use a deterministic path and compare the content hash if the file already exists.

## Checks

Run `bun test`. The integration tests generate their own MP4 and audio fixtures and mock both external providers. A test does not need a Dropbox account or paid credits.
