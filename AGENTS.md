# Take video requests

For a new talking-jar video, use the deployed `/v1/videos` API with the existing `TAKE_ACCESS_TOKEN` from the authorized connection. Pass the photo or its temporary Dropbox URL, speech, optional prompt and approved budget in the request. Keep the token and temporary URL out of commits and logs.

Poll the job by ID and download its MP4 when complete. Reuse the same ID and payload if the request is retried. If the API reports `submission_unknown`, check MixMedia for the existing submission before creating another job.

Per-video parameters belong in the API request. Railway variables and deploys are for service changes. The README has the request and result formats.
