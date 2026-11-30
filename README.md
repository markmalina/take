# TAKE

TAKE runs a single short video pilot. It reads a temporary Dropbox download URL, uploads the image to MixMedia, generates video and Russian speech, and assembles an MP4 with FFmpeg. A persistent volume stores the task IDs and result so that restarting the service can resume an accepted job.

## Run

Run `bun install && bun run start`, or build the included Dockerfile. For a Railway Function, use `index.ts` as the function source. Mount persistent storage at `/data`, or set `TAKE_DATA_DIR` to the mount path.

- `MIXMEDIA_API_KEY` — MixMedia API key, supplied by the server environment.
- `TAKE_ACCESS_TOKEN` — a random access token of at least 32 characters.
- `TAKE_PILOT_ID` — a stable run ID. Keep it across restarts so the provider can deduplicate submissions.
- `TAKE_VIDEO_MODEL` — optional `wan-2.2-i2v-fast` fallback. The default is Seedance 1.0 Pro Fast.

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
| `GET` | `/v1/videos/{id}` | Read job status, provider quote and reported cost. |
| `GET` | `/v1/videos/{id}/result` | Download the completed MP4. |

Use a fresh ID of 8–64 letters, digits, underscores or hyphens for each new video. Use the same ID and payload when retrying a submission. If the provider's acceptance is unknown, inspect the provider's history before submitting a new job. The service quotes the fixed three-second 480p video before transferring the image and permits one generation at a time. The persistent `/data` volume stores completed videos and job IDs across restarts.
