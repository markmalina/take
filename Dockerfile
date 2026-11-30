FROM oven/bun:1
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends fontconfig fonts-dejavu-core && rm -rf /var/lib/apt/lists/*
COPY package.json .
RUN bun install --production
COPY index.ts cabinet.ts dropbox.ts editor.ts history.ts ./
ENV PORT=8080 TAKE_DATA_DIR=/data
EXPOSE 8080
CMD ["bun", "run", "index.ts"]
