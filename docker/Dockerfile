# Stage 1: build web/dist static assets
FROM node:22.19-bookworm-slim AS builder
WORKDIR /app
ENV OPENTV_SKIP_YTDLP_DOWNLOAD=1
COPY package.json package-lock.json ./
RUN npm ci --include=optional
COPY . .
RUN npm run build

# Stage 2: minimal production runtime (FFmpeg/ffprobe + root prod deps + cloud deps)
FROM node:22.19-bookworm-slim AS runtime
RUN apt-get -o Acquire::Retries=5 -o Acquire::http::Timeout=30 update \
    && apt-get -o Acquire::Retries=5 -o Acquire::http::Timeout=30 install -y --no-install-recommends ffmpeg ca-certificates \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
ENV NODE_ENV=production \
    OPENTV_SKIP_YTDLP_DOWNLOAD=1 \
    OPENTV_TELEMETRY=0

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --include=optional && npm cache clean --force

COPY cloud/package.json cloud/package-lock.json ./cloud/
RUN npm --prefix cloud ci --omit=dev && npm cache clean --force

COPY shared ./shared
COPY server ./server
COPY scripts/local-h3/weights.mjs scripts/local-h3/fl2va.json scripts/local-h3/h3-ncnn.json ./scripts/local-h3/
COPY mcp/turn-bridge.ts ./mcp/
COPY examples/short-drama-neon-rain ./examples/short-drama-neon-rain
COPY examples/comic-drama-cyber-changan ./examples/comic-drama-cyber-changan
COPY cloud ./cloud
COPY templates ./templates
COPY skills ./skills
COPY --from=builder /app/web/dist ./web/dist

RUN mkdir -p /data/opentv/.users /data/opentv/workspaces /data/opentv/config \
    && echo '{}' > /data/opentv/config/empty-readonly.json \
    && chmod 444 /data/opentv/config/empty-readonly.json \
    && chown -R node:node /data/opentv
USER node
EXPOSE 41730
CMD ["node", "--experimental-strip-types", "cloud/entry.ts"]
