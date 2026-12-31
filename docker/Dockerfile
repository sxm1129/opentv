# EXTERNAL_OP: pin node:22.19-bookworm-slim to an immutable @sha256:<digest> from Docker Hub when online.
# Stage 1: build web/dist static assets
FROM node:22.19-bookworm-slim AS builder
WORKDIR /app
ENV OPENTV_SKIP_YTDLP_DOWNLOAD=1
COPY package.json package-lock.json ./
RUN npm ci --include=optional --ignore-scripts
COPY . .
RUN npm run build

# Stage 2: minimal production runtime (FFmpeg/ffprobe + root prod deps + cloud deps)
FROM node:22.19-bookworm-slim AS runtime
RUN apt-get -o Acquire::Retries=5 -o Acquire::http::Timeout=30 update \
    && apt-get -o Acquire::Retries=5 -o Acquire::http::Timeout=30 install -y --no-install-recommends ffmpeg ca-certificates fonts-noto-cjk fontconfig \
    && fc-cache -f \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
ENV NODE_ENV=production \
    OPENTV_SKIP_YTDLP_DOWNLOAD=1 \
    OPENTV_TELEMETRY=0

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --include=optional --ignore-scripts && npm cache clean --force

COPY cloud/package.json cloud/package-lock.json ./cloud/
RUN npm --prefix cloud ci --omit=dev --ignore-scripts && npm cache clean --force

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

RUN mkdir -p /data/opentv/.users /data/opentv/workspaces /data/opentv/config /data/opentv/tmp \
    && echo '{}' > /data/opentv/config/empty-readonly.json \
    && chmod 444 /data/opentv/config/empty-readonly.json \
    && chown -R node:node /data/opentv
USER node
EXPOSE 41730
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 CMD ["node", "-e", "fetch('http://127.0.0.1:41730/api/health?media=0').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
CMD ["node", "--experimental-strip-types", "cloud/entry.ts"]
