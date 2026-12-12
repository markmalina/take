# Take video requests

For a new talking-jar video, use the deployed `/v1/videos` API with the existing `TAKE_ACCESS_TOKEN` from the authorized connection. Pass the photo or its temporary Dropbox URL, speech, optional prompt and approved budget in the request. Keep the token and temporary URL out of commits and logs.

Poll the job by ID and download its MP4 when complete. Reuse the same ID and payload if the request is retried. If the API reports `submission_unknown`, check MixMedia for the existing submission before creating another job.

A request to make, retry, or download a video is an application request. Do not change Railway variables or function source, and do not stage, apply, or redeploy to fulfill it. A Railway release is a separate task and requires its own instruction.

Before the first paid submission in a Work session, verify the existing credential with an authenticated `GET /v1/videos/{fresh-id}` on the deployed service. A `404` response with `video_not_found` verifies access without creating a job. If the credential is unavailable, the service rejects access, or the deployed API cannot fulfill the brief, report the concrete blocker and stop the submission. Do not fall back to a Railway change or ask for deployment confirmation.

The README has the request and result formats.

## Code releases

Release ordinary application code through GitHub `main`. After a push or merge, check the `Take production checks` run and the Railway deployment for the same commit SHA. Railway waits for the checks and deploys automatically. Changes to the Railway infrastructure are managed separately.

## Studio release

The spending rules in docs/knowledge-base/studio.md supersede the older submission examples above. Never substitute a bearer or maxUsd for an owner-signed permit. No automatic retries of uncertain submissions. Keep private imports outside this public repository.
