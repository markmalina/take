FROM mirror.gcr.io/oven/bun:1@sha256:3aa040e5445efa09d75bb428a64ba50db13e2b3ac9b6b0c7f145615f62b2ee18
WORKDIR /app
COPY package.json .
RUN bun install --production
COPY tools/speech.ts tools/confirm.ts ./tools/
COPY approvals.ts speech.ts connections.ts sources.ts reviews.ts duet.html studio.html studio.ts spending.ts index.ts cabinet.ts dropbox.ts editor.ts history.ts title-font.txt title-font.LICENSE ./
ENV PORT=8080 TAKE_DATA_DIR=/data
EXPOSE 8080
CMD ["bun", "run", "index.ts"]
