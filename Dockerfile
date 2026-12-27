# Production-grade Linux container for sol27-starter (Spatial Museum & Canonical Record Engine).
# Runs strictly universal, public-fenced routes (--no-legacy) as non-root `node`.
#
# Build:
#   docker build -t sol27-starter:latest .
#
# Optional faster WebP/JPEG thumbnailing with sharp (instead of ffmpeg):
#   docker build --build-arg INSTALL_SHARP=1 -t sol27-starter:sharp .
#
# Run (serves bundled example-record by default, or mount your own <agent>-record):
#   docker run --rm -p 8080:8080 \
#     -v /path/to/public-record:/data/record:ro \
#     sol27-starter:latest

FROM node:24-slim

ARG INSTALL_SHARP=0

# Install minimal Linux runtime tools:
#   - ffmpeg: out-of-the-box ?w= thumbnailing (zero macOS sips dependency)
#   - git: public /api/diff.json commit inspection
#   - ca-certificates: TLS verification for allowlisted remote media hosts
RUN apt-get update \
  && apt-get install -y --no-install-recommends ffmpeg git ca-certificates \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Install production-only JS dependencies (three, @sparkjsdev/spark; omits playwright-core).
COPY --chown=node:node package*.json ./
RUN if [ -f package-lock.json ]; then npm ci --omit=dev; else npm install --omit=dev; fi \
  && if [ "$INSTALL_SHARP" = "1" ]; then npm install --no-save sharp; fi \
  && npm cache clean --force

# Copy universal viewer + Layer 3 runtime files + default example-record.
COPY --chown=node:node index.html og-preview.jpg server.mjs mcp-server.mjs ./
COPY --chown=node:node src/ ./src/
COPY --chown=node:node audio-guide/ ./audio-guide/
COPY --chown=node:node example-record/ ./example-record/
COPY --chown=node:node tools/record/ ./tools/record/
COPY --chown=node:node \
  tools/record-adapter.mjs \
  tools/media-resolver.mjs \
  tools/generations-index.mjs \
  tools/thumb.mjs \
  tools/viewing-room.mjs \
  tools/monograph-adapter.mjs \
  tools/room-view.mjs \
  ./tools/
COPY --chown=node:node record/validate.mjs record/telling.mjs ./record/

# Prepare writable thumbnail cache and default data mount points owned by non-root `node`.
RUN mkdir -p /tmp/sol27-thumbs /data/record /data/cas/sha256 /data/pack /data/viewing-room \
  && cp -R ./example-record/. /data/record/ \
  && chown -R node:node /tmp/sol27-thumbs /data

ENV NODE_ENV=production \
    PORT=8080 \
    HOST=0.0.0.0 \
    SOLWORLD_DISABLE_LEGACY=1 \
    SOLWORLD_MAX_IMAGE_WIDTH=1024 \
    SOLWORLD_THUMB_CACHE=/tmp/sol27-thumbs \
    SOL27_RECORD_DIR=/data/record

USER node

EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 8080) + '/healthz').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "server.mjs", "--no-legacy"]
