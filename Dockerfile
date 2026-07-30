FROM node:22-alpine

LABEL org.opencontainers.image.title="OpenClaw Live Observability" \
      org.opencontainers.image.description="Live sequence and trace observability for OpenClaw"

WORKDIR /app

COPY --chown=node:node package.json openclaw-live.mjs live-view.html IMPROVEMENTS.md README.md ./

RUN mkdir -p /data && chown node:node /data

ENV NODE_ENV=production \
    UI_HOST=0.0.0.0 \
    UI_PORT=7788 \
    OTLP_HOST=0.0.0.0 \
    OTLP_PORT=4318 \
    HISTORY_FILE=/data/openclaw-history.jsonl \
    HISTORY_MAX=20000 \
    HISTORY_MAX_BYTES=52428800 \
    PAYLOAD_VISIBILITY=redacted \
    OPENCLAW_LOGS_ENABLED=false

EXPOSE 7788 4318

USER node

HEALTHCHECK --interval=15s --timeout=3s --start-period=10s --retries=3 \
  CMD wget -q -O - "http://127.0.0.1:${UI_PORT}/ready" >/dev/null || exit 1

CMD ["node", "openclaw-live.mjs"]
