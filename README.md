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
