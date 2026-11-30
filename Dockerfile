FROM oven/bun:1
WORKDIR /app
COPY package.json .
RUN bun install --production
COPY index.ts .
ENV PORT=8080 TAKE_DATA_DIR=/data
EXPOSE 8080
CMD ["bun", "run", "index.ts"]
