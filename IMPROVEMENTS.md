# OpenClaw Live Observability — enhanced release

## Added

- Trace/case selector using OTLP trace IDs, with session fallback.
- Trace-level duration, agent, tool-call, token, retry, and failure metrics.
- Automatic process-phase grouping.
- Architecture-assurance checks for start/completion events, failures, repeated loops, and suspicious/unknown execution tools.
- Architecture, business, and engineering view selector foundation.
- Three payload privacy modes: metadata only, redacted, and full.
- Default redaction for IBAN-like values, long identifiers, email addresses, and common secret/token fields.
- Trace ID and phase metadata in event details.
- Persistent local JSONL event history with bounded compaction and restart restore.
- Trace-aware filtering without changing the existing SSE, transcript, or OTLP ingestion paths.

## Reusable distribution upgrade

- Production-oriented non-root Dockerfile with container health check.
- Sidecar and standalone Docker Compose examples.
- Environment-driven bind addresses, ports, history, privacy, transcripts, origins, and ingestion limits.
- Multi-instance identity propagation and dashboard filtering.
- Read-only transcript mounts and read-only container filesystems in Compose.
- Liveness and readiness endpoints with startup configuration validation.
- OTLP body/decompression limits, per-client rate limiting, and explicit origin handling.
- Server-side metadata/redaction policy applied before history persistence and SSE delivery.
- Local, Docker, sidecar, host-to-container, and multi-instance installation guides.
- Automated integration coverage for health, security limits, OTLP decoding, SSE, history, and identity.

## Runtime options

```bash
node openclaw-live.mjs \
  --history-file ./openclaw-history.jsonl \
  --history-max 20000 \
  --payload-visibility redacted
```

The history file is local. Do not place it in a shared folder unless its access controls match the sensitivity of the observed telemetry.

## Notes

The expected-versus-actual panel currently performs automatic baseline checks derived from the observed event types. A future release can load an explicit process contract containing permitted participants, required approvals, maximum retries, and allowed tool sequences.
