FROM oven/bun:1
WORKDIR /app
COPY package.json .
RUN bun install --production
COPY tools/speech.ts ./tools/
COPY speech.ts connections.ts sources.ts reviews.ts studio.html studio.ts spending.ts index.ts cabinet.ts dropbox.ts editor.ts history.ts title-font.txt title-font.LICENSE ./
ENV PORT=8080 TAKE_DATA_DIR=/data
EXPOSE 8080
CMD ["bun", "run", "index.ts"]
