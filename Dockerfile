# --- STAGE 1: NODE BUILDER ---
FROM node:26-bookworm AS builder
WORKDIR /app

# Tool di base
RUN apt-get update && apt-get install -y build-essential git python3 && rm -rf /var/lib/apt/lists/*

# Il progetto usa npm: `package-lock.json` è il lockfile mantenuto.
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts && npm rebuild @discordjs/opus

COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev --ignore-scripts

# onnxruntime-node (Silero VAD, `probeVoiceNet`) ships binaries for every platform, ~290 MB:
# keep only this image's own, ~25 MB.
RUN cd node_modules/onnxruntime-node/bin/napi-v* \
    && rm -rf darwin win32 \
    && find linux -mindepth 1 -maxdepth 1 ! -name "$(node -p process.arch)" -exec rm -rf {} +

# Rebuild the tagged command with patched Go modules until upstream binaries catch up.
FROM golang:1.27.5-alpine AS litestream-builder
WORKDIR /build
RUN go mod init build.local/litestream \
    && go get github.com/benbjohnson/litestream/cmd/litestream@v0.5.21 \
        github.com/go-jose/go-jose/v4@v4.1.6 \
    && CGO_ENABLED=0 go build -trimpath -ldflags="-s -w -X main.Version=0.5.21" -o /litestream github.com/benbjohnson/litestream/cmd/litestream

# --- STAGE 3: PRODUCTION RUNNER (BOOKWORM = FFmpeg 5.1+) ---
FROM node:26-bookworm-slim
WORKDIR /app

# Installiamo dipendenze runtime
# - ffmpeg: audio processing (BOOKWORM = v5.1+ con supporto normalize)
# - curl: container health check
# - procps: process monitoring (htop/top)
# - libgomp1: OpenMP, required by the native dependencies
# - ca-certificates: REQUIRED for HTTPS (Discord, Oracle, AI providers)
#
# python3 and yt-dlp used to be here for the YouTube branch of
# `$debug teststream`, now removed: it was arbitrary command execution plus a
# YouTube downloader shipped alongside the bot.
ARG OS_PATCH_DATE
RUN apt-get update && apt-get upgrade -y && apt-get install -y --no-install-recommends \
    ffmpeg \
    curl \
    procps \
    libgomp1 \
    ca-certificates \
    && rm -rf /var/lib/apt/lists/*

COPY --from=litestream-builder /litestream /usr/local/bin/litestream

ENV NODE_ENV=production

# Node 26 runs the maintenance scripts directly via node --run.
# Keep npm and its bundled copy of tar out of the runtime filesystem.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx

# Copia App Node & Config
COPY --from=builder /app/package.json ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
COPY public ./public
# Silero VAD weights, read by `probeVoiceNet` from dist/../models.
COPY models ./models
COPY litestream.yml /etc/litestream.yml

# La trascrizione avviene fuori da questo container (PC remoto del tavolo o
# provider cloud con la chiave dell'utente): nessun binario Whisper a bordo.
COPY docker-entrypoint.sh /app/docker-entrypoint.sh
RUN chmod +x /app/docker-entrypoint.sh

# Cartelle dati
# temp_emails is the only one that is not a volume: /app stays root's, so
# anything else the process writes has to live under one of these.
RUN mkdir -p recordings batch_processing data mixed_sessions temp_mix transcripts audio_diagnostics temp_emails \
    && chown node:node recordings batch_processing data mixed_sessions temp_mix transcripts audio_diagnostics temp_emails

# Volumes keep the owner they already have: `volume-owner` in
# docker-compose.prod.yml hands them over before this user starts.
USER node

ENTRYPOINT ["/app/docker-entrypoint.sh"]
CMD ["node", "dist/index.js"]
