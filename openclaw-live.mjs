#!/usr/bin/env node
/**
 * openclaw-live — streams live OpenClaw agent activity into a 3D view.
 *
 *   node openclaw-live.mjs                 # start, then open http://localhost:7788
 *   node openclaw-live.mjs --inspect       # print every record it sees, to tune the adapter
 *   node openclaw-live.mjs --no-otlp       # log stream only
 *
 * Two independent sources, merged into one event stream:
 *
 *   LOG   `openclaw logs --follow --json`  → immediate liveness. Low latency, coarse detail.
 *   OTLP  a receiver on :4318             → structure and token counts. Richer, a few seconds behind.
 *
 * Run with neither and you get nothing; run with both and the log stream keeps the
 * view alive between OTLP batches. See ADAPTER below for the one function you may
 * need to adjust once you've seen your own log lines.
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

/* ---------------------------------------------------- configuration */
const argv = process.argv.slice(2);
const flag = n => argv.includes('--' + n);
const opt = n => { const i = argv.indexOf('--' + n); return i >= 0 ? argv[i + 1] : undefined; };
const env = (names, fallback) => {
  for (const name of names) if (process.env[name] !== undefined) return process.env[name];
  return fallback;
};
const setting = (cli, names, fallback) => opt(cli) ?? env(names, fallback);
const bool = (value, fallback) => {
  if (value === undefined || value === '') return fallback;
  if (/^(1|true|yes|on)$/i.test(String(value))) return true;
  if (/^(0|false|no|off)$/i.test(String(value))) return false;
  return fallback;
};
const enabled = (name, envName, fallback = true) =>
  flag('no-' + name) ? false : flag(name) ? true : bool(process.env[envName], fallback);
const integer = (cli, names, fallback) => Number(setting(cli, names, fallback));
const list = value => String(value || '').split(',').map(x => x.trim()).filter(Boolean);
const defaultTranscriptRoot = path.join(process.env.HOME || '', '.openclaw');

const CFG = {
  uiHost:    setting('host', ['UI_HOST'], '127.0.0.1'),
  port:      integer('port', ['UI_PORT', 'PORT'], 7788),
  otlpHost:  setting('otlp-host', ['OTLP_HOST'], '127.0.0.1'),
  otlpPort:  integer('otlp-port', ['OTLP_PORT'], 4318),
  otlp:      enabled('otlp', 'OTLP_ENABLED'),
  logs:      enabled('logs', 'OPENCLAW_LOGS_ENABLED'),
  cmd:       setting('cmd', ['OPENCLAW_CMD'], 'openclaw'),
  inspect:   flag('inspect'),
  retainMs:  integer('retain', ['RETAIN_MS'], 600000),
  transcripts: enabled('transcripts', 'TRANSCRIPTS_ENABLED'),
  transcriptRoots: list(setting('transcript-paths', ['TRANSCRIPT_PATHS'],
    setting('transcript-dir', ['TRANSCRIPT_PATH'], defaultTranscriptRoot))),
  historyFile: setting('history-file', ['HISTORY_FILE'],
    path.join(HERE, '.openclaw-live-history.jsonl')),
  historyMax: integer('history-max', ['HISTORY_MAX'], 20000),
  historyMaxBytes: integer('history-max-bytes', ['HISTORY_MAX_BYTES'], 52428800),
  payloadVisibility: setting('payload-visibility', ['PAYLOAD_VISIBILITY'], 'redacted').toLowerCase(),
  allowedOrigins: list(setting('allowed-origins', ['ALLOWED_ORIGINS'], '')),
  maxRequestBytes: integer('max-request-bytes', ['MAX_REQUEST_BYTES'], 4194304),
  rateLimit: integer('rate-limit', ['RATE_LIMIT_REQUESTS'], 120),
  rateWindowMs: integer('rate-window-ms', ['RATE_LIMIT_WINDOW_MS'], 60000),
  instanceId: setting('instance-id', ['INSTANCE_ID'], 'local-openclaw'),
  instanceName: setting('instance-name', ['INSTANCE_NAME'], 'Local OpenClaw'),
  environment: setting('environment', ['INSTANCE_ENVIRONMENT', 'DEPLOYMENT_ENVIRONMENT'], 'development')
};

const log = (...a) => console.log('[live]', ...a);
const seen = { log: 0, otlp: 0, transcript: 0, lastLog: 0, lastOtlp: 0,
               spanNames: new Set(), attrKeys: new Set() };
const readiness = { ui: false, otlp: !CFG.otlp, history: false };

function validateConfig() {
  const errors = [];
  const port = (name, value) => {
    if (!Number.isInteger(value) || value < 1 || value > 65535)
      errors.push(`${name} must be an integer from 1 to 65535 (received ${JSON.stringify(value)})`);
  };
  const positive = (name, value) => {
    if (!Number.isFinite(value) || value <= 0) errors.push(`${name} must be greater than zero`);
  };
  port('UI_PORT/--port', CFG.port);
  port('OTLP_PORT/--otlp-port', CFG.otlpPort);
  if (!CFG.uiHost) errors.push('UI_HOST/--host must not be empty');
  if (!CFG.otlpHost) errors.push('OTLP_HOST/--otlp-host must not be empty');
  positive('RETAIN_MS', CFG.retainMs);
  positive('HISTORY_MAX', CFG.historyMax);
  positive('HISTORY_MAX_BYTES', CFG.historyMaxBytes);
  positive('MAX_REQUEST_BYTES', CFG.maxRequestBytes);
  positive('RATE_LIMIT_REQUESTS', CFG.rateLimit);
  positive('RATE_LIMIT_WINDOW_MS', CFG.rateWindowMs);
  if (!['metadata', 'redacted', 'full'].includes(CFG.payloadVisibility))
    errors.push('PAYLOAD_VISIBILITY must be metadata, redacted, or full');
  if (!CFG.instanceId.trim()) errors.push('INSTANCE_ID must not be empty');
  if (errors.length) {
    console.error('[live] configuration error:\n  - ' + errors.join('\n  - '));
    process.exit(1);
  }

  const historyDir = path.dirname(path.resolve(CFG.historyFile));
  try {
    fs.mkdirSync(historyDir, { recursive: true });
    fs.accessSync(historyDir, fs.constants.R_OK | fs.constants.W_OK);
    const probe = path.join(historyDir, `.openclaw-live-write-test-${process.pid}`);
    fs.writeFileSync(probe, '');
    fs.unlinkSync(probe);
    readiness.history = true;
  } catch (e) {
    console.error(`[live] configuration error: history directory is not writable: ${historyDir}\n  ${e.message}`);
    process.exit(1);
  }
  if (!fs.existsSync(path.join(HERE, 'live-view.html'))) {
    console.error(`[live] startup error: live-view.html was not found in ${HERE}`);
    process.exit(1);
  }
}

validateConfig();

/* ---------------------------------------------------------- event bus */
const clients = new Set();
const buffer = [];                        // replay for late-joining browsers
let historyWrites = 0;
let historyErrorLogged = false;

const REDACTIONS = [
  [/\b[A-Z]{2}\d{2}[A-Z0-9]{10,30}\b/g, '[REDACTED IBAN]'],
  [/\b\d{8,18}\b/g, '[REDACTED NUMBER]'],
  [/[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}/g, '[REDACTED EMAIL]'],
  [/(token|secret|password|authorization|api[-_]?key)\s*[:=]\s*[^,\s]+/ig, '$1=[REDACTED]'],
  [/\bBearer\s+[A-Za-z0-9._~+/-]+=*/ig, 'Bearer [REDACTED]']
];

function redactValue(value, depth = 0) {
  if (depth > 6 || value == null) return value;
  if (typeof value === 'string') {
    let result = value;
    for (const [pattern, replacement] of REDACTIONS) result = result.replace(pattern, replacement);
    return result;
  }
  if (Array.isArray(value)) return value.map(x => redactValue(x, depth + 1));
  if (typeof value === 'object')
    return Object.fromEntries(Object.entries(value).map(([k, v]) =>
      [k, /token|secret|password|authorization|api[-_]?key/i.test(k) ? '[REDACTED]' : redactValue(v, depth + 1)]));
  return value;
}

function sanitizeEvent(input) {
  const ev = { ...input };
  if (CFG.payloadVisibility === 'metadata') {
    delete ev.full;
    delete ev.detail;
    delete ev.text;
    if (ev.params) ev.params = {};
  } else if (CFG.payloadVisibility === 'redacted') {
    for (const key of ['full', 'detail', 'text', 'params'])
      if (ev[key] !== undefined) ev[key] = redactValue(ev[key]);
  }
  return ev;
}

function trimHistoryLines(lines) {
  const kept = [];
  let bytes = 0;
  for (let i = lines.length - 1; i >= 0 && kept.length < CFG.historyMax; i--) {
    const size = Buffer.byteLength(lines[i]) + 1;
    if (bytes + size > CFG.historyMaxBytes) break;
    kept.push(lines[i]);
    bytes += size;
  }
  return kept.reverse();
}

function loadHistory() {
  if (!fs.existsSync(CFG.historyFile)) return;
  try {
    const lines = trimHistoryLines(fs.readFileSync(CFG.historyFile, 'utf8').split('\n').filter(Boolean));
    for (const line of lines) {
      const ev = JSON.parse(line);
      if (ev.k === 'node' && ev.id) knownNodes.set(`${ev.instanceId || CFG.instanceId}\0${ev.id}`, ev);
      buffer.push(ev);
    }
    log(`history: restored ${buffer.length} events from ${CFG.historyFile}`);
  } catch (e) { log('history restore failed:', e.message); }
}

function persistEvent(ev) {
  try {
    fs.appendFileSync(CFG.historyFile, JSON.stringify(ev) + '\n');
    readiness.history = true;
    historyErrorLogged = false;
    if (++historyWrites % 500 === 0) {
      const lines = fs.readFileSync(CFG.historyFile, 'utf8').split('\n').filter(Boolean);
      const bytes = fs.statSync(CFG.historyFile).size;
      if (lines.length > CFG.historyMax * 1.2 || bytes > CFG.historyMaxBytes)
        fs.writeFileSync(CFG.historyFile, trimHistoryLines(lines).join('\n') + '\n');
    }
  } catch (e) {
    readiness.history = false;
    if (!historyErrorLogged) {
      historyErrorLogged = true;
      log('history write failed:', e.message);
    }
  }
}

function emit(input) {
  const ev = sanitizeEvent({
    instanceId: CFG.instanceId,
    instanceName: CFG.instanceName,
    environment: CFG.environment,
    ...input
  });
  ev.at = ev.at ?? Date.now();
  buffer.push(ev);
  persistEvent(ev);
  const cut = Date.now() - CFG.retainMs;
  while (buffer.length && buffer[0].at < cut) buffer.shift();
  const line = `data: ${JSON.stringify(ev)}\n\n`;
  for (const c of clients) c.write(line);
  if (CFG.inspect) console.log('  →', JSON.stringify(ev));
}

const knownNodes = new Map();
function node(id, label, kind, parent, context = {}) {
  if (!id) return;
  const instanceId = context.instanceId || CFG.instanceId;
  const key = `${instanceId}\0${id}`;
  const prev = knownNodes.get(key);
  if (prev && prev.kind === kind && (prev.parent || null) === (parent || null)) return;
  knownNodes.set(key, { id, label, kind, parent, ...context });
  emit({ k: 'node', id, label: label || id, kind, parent: parent || null, ...context });
}

/* ============================================================
   PROTOBUF — enough of the wire format to read OTLP traces.
   No dependencies: walks fields by number, returns raw buffers
   for length-delimited values and lets callers interpret them.
   ============================================================ */
function varint(buf, p) {
  let r = 0n, s = 0n, b;
  do { b = buf[p++]; r |= BigInt(b & 0x7f) << s; s += 7n; } while (b & 0x80);
  return [r, p];
}
function fields(buf) {
  const out = new Map();
  let p = 0;
  while (p < buf.length) {
    let key; [key, p] = varint(buf, p);
    const f = Number(key >> 3n), wire = Number(key & 7n);
    let v;
    if (wire === 0) { [v, p] = varint(buf, p); }
    else if (wire === 1) { v = buf.subarray(p, p + 8); p += 8; }
    else if (wire === 2) { let len; [len, p] = varint(buf, p); const n = Number(len); v = buf.subarray(p, p + n); p += n; }
    else if (wire === 5) { v = buf.subarray(p, p + 4); p += 4; }
    else throw new Error('unsupported wire type ' + wire);
    if (!out.has(f)) out.set(f, []);
    out.get(f).push(v);
  }
  return out;
}
const many = (m, f) => m.get(f) || [];
const one  = (m, f) => (m.get(f) || [])[0];
const str  = (m, f) => { const v = one(m, f); return v ? Buffer.from(v).toString('utf8') : undefined; };
const hex  = (m, f) => { const v = one(m, f); return v ? Buffer.from(v).toString('hex') : undefined; };
const nanoMs = v => v ? Number(Buffer.from(v).readBigUInt64LE() / 1000000n) : undefined;

function anyValue(buf) {
  const m = fields(buf);
  if (m.has(1)) return Buffer.from(one(m, 1)).toString('utf8');
  if (m.has(2)) return Number(one(m, 2)) !== 0;
  if (m.has(3)) return Number(one(m, 3));                       // int64
  if (m.has(4)) return Buffer.from(one(m, 4)).readDoubleLE();   // double
  if (m.has(7)) return Buffer.from(one(m, 7)).toString('base64');
  return undefined;
}
function attrs(list) {
  const o = {};
  for (const kvBuf of list) {
    const kv = fields(kvBuf);
    const k = str(kv, 1);
    const v = one(kv, 2);
    if (k !== undefined) o[k] = v === undefined ? true : anyValue(v);
  }
  return o;
}

/** ExportTraceServiceRequest → flat span objects */
function decodeTraces(buf) {
  const spans = [];
  for (const rsBuf of many(fields(buf), 1)) {                 // resource_spans
    const rs = fields(rsBuf);
    const resAttrs = one(rs, 1) ? attrs(many(fields(one(rs, 1)), 1)) : {};
    for (const ssBuf of many(rs, 2)) {                        // scope_spans
      for (const sBuf of many(fields(ssBuf), 2)) {            // spans
        const s = fields(sBuf);
        spans.push({
          traceId:  hex(s, 1),
          spanId:   hex(s, 2),
          parentId: hex(s, 4),
          name:     str(s, 5),
          start:    nanoMs(one(s, 7)),
          end:      nanoMs(one(s, 8)),
          attrs:    attrs(many(s, 9)),
          resource: resAttrs
        });
      }
    }
  }
  return spans;
}

/* ============================================================
   OTLP → view events
   ============================================================ */
const spanAgent = new Map();      // spanId → agent id
const lastCtx = new Map();        // agent  → last context token count
const measuredCtx = new Set();    // agents with real context.assembled spans

const A = (a, ...keys) => { for (const k of keys) if (a[k] !== undefined) return a[k]; };



const traceAgent = new Map();      // traceId -> agent id
const held = new Map();            // traceId -> spans awaiting attribution

function spanContext(sp) {
  return {
    instanceId: String(A(sp.attrs, 'openclaw.instance.id', 'service.instance.id')
      ?? A(sp.resource, 'service.instance.id', 'openclaw.instance.id')
      ?? CFG.instanceId),
    instanceName: String(A(sp.attrs, 'openclaw.instance.name')
      ?? A(sp.resource, 'openclaw.instance.name', 'service.name')
      ?? CFG.instanceName),
    environment: String(A(sp.attrs, 'deployment.environment.name', 'deployment.environment', 'environment')
      ?? A(sp.resource, 'deployment.environment.name', 'deployment.environment', 'environment')
      ?? CFG.environment)
  };
}
const traceMapKey = sp => `${spanContext(sp).instanceId}\0${sp.traceId || ''}`;
const spanMapKey = (sp, id) => `${spanContext(sp).instanceId}\0${id || ''}`;
const scopedNode = (context, id) =>
  context.instanceId === CFG.instanceId ? id : `instance:${context.instanceId}:${id}`;

/** Child spans close first, so a tool span usually arrives before the run span
 *  that names the agent. Hold unattributed spans briefly and flush them once
 *  the trace reveals its agent. */
function onSpan(sp) {
  seen.otlp++; seen.lastOtlp = Date.now();
  seen.spanNames.add(sp.name);
  for (const k of Object.keys(sp.attrs)) seen.attrKeys.add(k);
  if (CFG.inspect) console.log('  otlp span', sp.name, JSON.stringify(sp.attrs));
  const traceKey = traceMapKey(sp);

  const declared = A(sp.attrs, 'openclaw.agent', 'agent_id', 'openclaw.agentId',
                               'gen_ai.agent.id', 'gen_ai.agent.name', 'openclaw.agent.id')
                ?? A(sp.resource, 'openclaw.agent', 'agent_id');
  if (declared && sp.traceId) traceAgent.set(traceKey, String(declared));

  const known = declared ?? (sp.traceId && traceAgent.get(traceKey))
                        ?? (sp.parentId && spanAgent.get(spanMapKey(sp, sp.parentId)));

  if (!known && sp.traceId) {
    const q = held.get(traceKey) || [];
    q.push(sp);
    held.set(traceKey, q);
    if (q.length === 1) setTimeout(() => flushTrace(traceKey), 5000);
    return;
  }
  emitSpan(sp, String(known || 'agent'));
  if (sp.traceId && held.has(traceKey)) flushTrace(traceKey);
}

function flushTrace(traceKey) {
  const q = held.get(traceKey);
  if (!q) return;
  held.delete(traceKey);
  const agent = String(traceAgent.get(traceKey) || 'agent');
  for (const sp of q) emitSpan(sp, agent);
}

function emitSpan(sp, rawAgent) {
  const context = spanContext(sp);
  const E = ev => emit({ ...context, traceId: sp.traceId, ...ev });
  const agent = scopedNode(context, 'agent:' + rawAgent);
  const traceKey = traceMapKey(sp);
  if (sp.traceId && !traceAgent.has(traceKey)) traceAgent.set(traceKey, rawAgent);
  const t0 = sp.start ?? Date.now();
  const t1 = sp.end ?? t0;
  const name = sp.name || '';

  // --- agent runs: the span tree is the delegation tree -----------------
  if (name === 'openclaw.run' || name === 'openclaw.harness.run') {
    spanAgent.set(spanMapKey(sp, sp.spanId), rawAgent);
    const pa = sp.parentId ? spanAgent.get(spanMapKey(sp, sp.parentId)) : null;
    const parentAgent = pa && pa !== rawAgent ? scopedNode(context, 'agent:' + pa) : null;
    node(agent, rawAgent, 'agent', parentAgent, context);
    E({ k: 'span', node: agent, t0, t1, label: A(sp.attrs, 'openclaw.outcome') || 'run' });
    if (parentAgent && parentAgent !== agent) {
      E({ k: 'arc', t: t0, type: 'delegate', from: parentAgent, to: agent, tokens: 0, label: 'subagent run' });
      E({ k: 'arc', t: t1, type: 'return', from: agent, to: parentAgent, tokens: 0, label: 'returned' });
    }
    return;
  }
  spanAgent.set(spanMapKey(sp, sp.spanId), rawAgent);
  node(agent, rawAgent, 'agent', null, context);

  // --- context size: this is what drives lane width --------------------
  if (name === 'openclaw.context.assembled') {
    const tok = A(sp.attrs, 'openclaw.context.tokens');
    if (typeof tok === 'number') {
      measuredCtx.add(agent);            // measured beats derived
      const prev = lastCtx.get(agent);
      lastCtx.set(agent, tok);
      E({ k: 'ctx', node: agent, t: t1, tokens: tok,
             prompt:  A(sp.attrs, 'openclaw.prompt.size'),
             history: A(sp.attrs, 'openclaw.history.size') });
      if (prev !== undefined && tok < prev * 0.85) {
        E({ k: 'arc', t: t1, type: 'drop', from: agent, to: agent,
               tokens: prev - tok, label: `context ${prev} → ${tok}` });
      }
    }
    return;
  }

  // --- tools ------------------------------------------------------------
  if (name === 'openclaw.tool.execution') {
    const tool = String(A(sp.attrs, 'gen_ai.tool.name', 'openclaw.toolName') || 'tool');
    const id = scopedNode(context, 'tool:' + tool);
    node(id, tool, 'tool', agent, context);
    E({ k: 'arc', t: t0, type: 'tool_call', from: agent, to: id, tokens: 0, label: tool,
           dedupe: `${agent}>${id}:tool_call` });
    E({ k: 'span', node: id, t0, t1, label: tool });
    const err = A(sp.attrs, 'openclaw.errorCategory');
    E({ k: 'arc', t: t1, type: 'tool_result', from: id, to: agent, tokens: 0,
           label: err ? 'error' : 'ok', err: !!err,
           session: A(sp.attrs, 'openclaw.session.id', 'session_id', 'openclaw.sessionId'),
           dedupe: `${id}>${agent}:tool_result` });
    // bounded parameter identifiers only — never raw tool input
    const params = {};
    for (const [k, v] of Object.entries(sp.attrs))
      if (k.startsWith('openclaw.tool.params.')) params[k.slice(21)] = v;
    E({ k: 'tool', node: agent, tool, t0, t1, ms: t1 - t0, ok: !err, error: err || null, params });
    return;
  }

  if (name === 'openclaw.exec') {
    const target = String(A(sp.attrs, 'openclaw.exec.target') || 'exec');
    const id = scopedNode(context, 'exec:' + target);
    node(id, target, 'tool', agent, context);
    E({ k: 'arc', t: t0, type: 'tool_call', from: agent, to: id, tokens: 0, label: 'exec' });
    E({ k: 'span', node: id, t0, t1, label: target });
    E({ k: 'arc', t: t1, type: 'tool_result', from: id, to: agent,
           tokens: 0, label: 'exit ' + (A(sp.attrs, 'openclaw.exec.exit_code') ?? '?'),
           err: (A(sp.attrs, 'openclaw.exec.exit_code') ?? 0) !== 0 });
    return;
  }

  // --- model calls ------------------------------------------------------
  if (name === 'openclaw.model.usage' || name === 'openclaw.model.call') {
    const model = String(A(sp.attrs, 'openclaw.model', 'gen_ai.request.model') || 'model');
    const id = scopedNode(context, 'model:' + model);
    node(id, model, 'model', agent, context);
    const inTok  = A(sp.attrs, 'openclaw.tokens.input',  'gen_ai.usage.input_tokens')  || 0;
    const outTok = A(sp.attrs, 'openclaw.tokens.output', 'gen_ai.usage.output_tokens') || 0;
    const cacheR = A(sp.attrs, 'openclaw.tokens.cache_read',
                     'gen_ai.usage.cache_read_input_tokens') || 0;
    const cacheW = A(sp.attrs, 'openclaw.tokens.cache_write',
                     'gen_ai.usage.cache_creation_input_tokens') || 0;

    /* Context size, derived. The prompt sent to the model IS the context at that
       moment, so input + cached tokens approximates it closely. Only used when
       no context.assembled spans exist for this agent, since those are measured. */
    const promptTokens = inTok + cacheR + cacheW;
    if (promptTokens > 0 && !measuredCtx.has(agent)) {
      const prev = lastCtx.get(agent);
      lastCtx.set(agent, promptTokens);
      E({ k: 'ctx', node: agent, t: t0, tokens: promptTokens, derived: true });
      if (prev !== undefined && promptTokens < prev * 0.85)
        E({ k: 'arc', t: t0, type: 'drop', from: agent, to: agent,
               tokens: prev - promptTokens, derived: true,
               label: `context ${prev.toLocaleString('en-US')} \u2192 ${promptTokens.toLocaleString('en-US')}` });
    }
    E({ k: 'arc', t: t0, type: 'model_call', from: agent, to: id, tokens: inTok,
           label: model, detail: `${inTok.toLocaleString('en-US')} tokens in` });
    E({ k: 'arc', t: t1, type: 'model_result', from: id, to: agent, tokens: outTok,
           label: 'completion', detail: `${outTok.toLocaleString('en-US')} tokens out · ${t1 - t0} ms` });
    E({ k: 'usage', node: agent, t: t1, model, ms: t1 - t0,
           input: inTok, output: outTok,
           cacheRead: cacheR, cacheWrite: cacheW,
           total: A(sp.attrs, 'openclaw.tokens.total') || (inTok + outTok),
           provider: A(sp.attrs, 'openclaw.provider', 'gen_ai.system') || null });
    return;
  }

  // --- inbound messages -------------------------------------------------
  if (name === 'openclaw.message.processed' || name === 'openclaw.webhook.processed') {
    const ch = String(A(sp.attrs, 'openclaw.channel') || 'channel');
    const id = scopedNode(context, 'channel:' + ch);
    node(id, ch, 'channel', null, context);
    E({ k: 'arc', t: t1, type: 'inbound', from: id, to: agent, tokens: 0,
           label: A(sp.attrs, 'openclaw.outcome') || 'message' });
    return;
  }

  E({ k: 'pulse', id: agent, t: t1, label: name.replace(/^openclaw\./, ''), level: 'info' });
}

/* ============================================================
   ADAPTER — maps OpenClaw log records onto lanes.
   Records vary by subsystem and nest their fields differently,
   so this searches the whole record rather than assuming a shape.
   Run with --inspect to see your real records.
   ============================================================ */
function deepFind(o, keys, depth = 0) {
  if (!o || typeof o !== 'object' || depth > 4) return undefined;
  for (const k of keys) {
    const v = o[k];
    if (v !== undefined && v !== null && v !== '') return v;
  }
  for (let v of Object.values(o)) {
    if (typeof v === 'string' && v.length > 1 && (v[0] === '{' || v[0] === '[')) {
      try { v = JSON.parse(v); } catch { continue; }
    }
    const r = deepFind(v, keys, depth + 1);
    if (r !== undefined) return r;
  }
  return undefined;
}

function onLogLine(rec) {
  seen.log++; seen.lastLog = Date.now();
  if (CFG.inspect) console.log('  log', JSON.stringify(rec).slice(0, 500));

  const agent = deepFind(rec, ['agent_id', 'agentId', 'agent']);
  const sub   = deepFind(rec, ['subsystem', 'logger', 'module', 'name']);
  const chan  = deepFind(rec, ['channel']);
  const level = String(deepFind(rec, ['level', 'logLevelName']) || 'info').toLowerCase();
  const t     = Date.parse(deepFind(rec, ['time', 'timestamp', 'date']) || '') || Date.now();

  // human text, minus any embedded JSON blob that just repeats the metadata
  let text = String(deepFind(rec, ['message', 'msg', 'text']) ?? '');
  if (text.trim().startsWith('{')) text = '';
  text = text.replace(/\s+/g, ' ').trim().slice(0, 110);

  // one lane per agent when we know it; otherwise one lane per subsystem,
  // which at least separates the gateway's concerns instead of merging them
  let id, label, kind;
  if (agent)      { id = 'agent:' + agent;  label = String(agent);       kind = 'agent'; }
  else if (chan)  { id = 'channel:' + chan; label = String(chan);        kind = 'channel'; }
  else if (sub)   { id = 'sub:' + sub;      label = String(sub);         kind = 'gateway'; }
  else            { id = 'gateway';         label = 'gateway';           kind = 'gateway'; }

  node(id, label, kind, null);
  emit({ k: 'pulse', id, t, label: text || String(sub || 'activity'), level });
}

/* ============================================================
   SOURCE 1 — openclaw logs --follow --json
   ============================================================ */
function startLogStream() {
  if (!CFG.logs) return;
  let child, backoff = 1000;

  const connect = () => {
    log(`log stream: ${CFG.cmd} logs --follow --json`);
    child = spawn(CFG.cmd, ['logs', '--follow', '--json'], { stdio: ['ignore', 'pipe', 'pipe'] });

    let buf = '';
    child.stdout.on('data', d => {
      buf += d.toString('utf8');
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line) continue;
        try {
          const o = JSON.parse(line);
          // --json emits type-tagged objects: meta | log | notice | raw
          if (o.type === 'log' && o.entry) onLogLine(o.entry);
          else if (o.type === 'log') onLogLine(o);
          else if (o.type === 'raw' || o.type === 'notice' || o.type === 'meta') {
            if (CFG.inspect) console.log('  log/' + o.type, line.slice(0, 200));
          } else onLogLine(o);
          backoff = 1000;
        } catch { if (CFG.inspect) console.log('  log/unparsed', line.slice(0, 200)); }
      }
    });

    child.stderr.on('data', d => { if (CFG.inspect) process.stderr.write('  log/err ' + d); });
    child.on('error', e => log('log stream failed to start:', e.message));
    child.on('exit', code => {
      log(`log stream exited (${code}); retrying in ${backoff / 1000}s`);
      setTimeout(connect, backoff);
      backoff = Math.min(backoff * 2, 30000);
    });
  };

  connect();
  process.on('exit', () => child && child.kill());
}

/* ============================================================
   SOURCE 2 — OTLP/HTTP receiver
   ============================================================ */
const rateBuckets = new Map();
let otlpServer = null;

function requestOriginAllowed(req) {
  const origin = req.headers.origin;
  if (!origin) return true; // normal OTLP exporters and same-machine clients do not send Origin
  if (CFG.allowedOrigins.includes('*') || CFG.allowedOrigins.includes(origin)) return true;
  const protocol = String(req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim();
  return origin === `${protocol}://${req.headers.host}`;
}

function securityHeaders(req, extra = {}) {
  const headers = {
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
    'referrer-policy': 'no-referrer',
    'permissions-policy': 'camera=(), microphone=(), geolocation=()',
    'content-security-policy': "default-src 'self'; connect-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com data:; img-src 'self' data: blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
    ...extra
  };
  const origin = req.headers.origin;
  if (origin && requestOriginAllowed(req)) {
    headers['access-control-allow-origin'] = origin;
    headers.vary = 'Origin';
  }
  return headers;
}

function sendJson(req, res, status, body, extra = {}) {
  res.writeHead(status, securityHeaders(req, { 'content-type': 'application/json; charset=utf-8', ...extra }));
  res.end(JSON.stringify(body));
}

function rateAllowed(req) {
  const now = Date.now();
  const key = req.socket.remoteAddress || 'unknown';
  let bucket = rateBuckets.get(key);
  if (!bucket || now - bucket.started >= CFG.rateWindowMs)
    rateBuckets.set(key, bucket = { started: now, count: 0 });
  bucket.count++;
  return bucket.count <= CFG.rateLimit;
}

function startOtlp() {
  if (!CFG.otlp) return;

  const srv = http.createServer((req, res) => {
    const pathname = new URL(req.url || '/', 'http://localhost').pathname;
    if (!requestOriginAllowed(req)) {
      sendJson(req, res, 403, { error: 'origin_not_allowed' });
      return;
    }
    if (req.method === 'OPTIONS') {
      res.writeHead(204, securityHeaders(req, {
        'access-control-allow-methods': 'POST, OPTIONS',
        'access-control-allow-headers': 'content-type, content-encoding'
      }));
      res.end();
      return;
    }
    if (req.method !== 'POST') {
      sendJson(req, res, 405, { error: 'method_not_allowed' }, { allow: 'POST, OPTIONS' });
      return;
    }
    if (!['/v1/traces', '/v1/metrics', '/v1/logs'].includes(pathname)) {
      sendJson(req, res, 404, { error: 'not_found' });
      return;
    }
    if (!rateAllowed(req)) {
      sendJson(req, res, 429, { error: 'rate_limit_exceeded' }, {
        'retry-after': String(Math.ceil(CFG.rateWindowMs / 1000))
      });
      return;
    }
    const declaredLength = Number(req.headers['content-length'] || 0);
    if (!Number.isFinite(declaredLength) || declaredLength > CFG.maxRequestBytes) {
      sendJson(req, res, 413, { error: 'payload_too_large', maxBytes: CFG.maxRequestBytes });
      req.resume();
      return;
    }

    const chunks = [];
    let received = 0;
    let tooLarge = false;
    req.on('data', c => {
      received += c.length;
      if (received > CFG.maxRequestBytes) tooLarge = true;
      else chunks.push(c);
    });
    req.on('end', () => {
      if (tooLarge) {
        sendJson(req, res, 413, { error: 'payload_too_large', maxBytes: CFG.maxRequestBytes });
        return;
      }
      let body = Buffer.concat(chunks);
      const enc = req.headers['content-encoding'];
      try {
        if (enc === 'gzip') body = zlib.gunzipSync(body);
        else if (enc === 'deflate') body = zlib.inflateSync(body);
        else if (enc && enc !== 'identity') {
          sendJson(req, res, 415, { error: 'unsupported_content_encoding', encoding: enc });
          return;
        }
      } catch (e) {
        log('otlp decompress failed:', e.message);
        sendJson(req, res, 400, { error: 'invalid_compressed_payload' });
        return;
      }
      if (body.length > CFG.maxRequestBytes) {
        sendJson(req, res, 413, { error: 'decompressed_payload_too_large', maxBytes: CFG.maxRequestBytes });
        return;
      }

      if (pathname === '/v1/traces') {
        try { for (const sp of decodeTraces(body)) onSpan(sp); }
        catch (e) {
          log('otlp decode failed:', e.message);
          sendJson(req, res, 400, { error: 'invalid_otlp_payload', message: e.message });
          return;
        }
      }
      // metrics and logs are accepted and ignored so the exporter stays healthy
      res.writeHead(200, securityHeaders(req, { 'content-type': 'application/x-protobuf' }));
      res.end();
    });
  });

  srv.requestTimeout = 15000;
  srv.headersTimeout = 10000;
  srv.on('error', e => {
    readiness.otlp = false;
    console.error(`[live] OTLP receiver failed on ${CFG.otlpHost}:${CFG.otlpPort}: ${e.message}`);
    process.exitCode = 1;
  });
  srv.listen(CFG.otlpPort, CFG.otlpHost, () => {
    readiness.otlp = true;
    log(`otlp receiver: http://${CFG.otlpHost}:${CFG.otlpPort}  (point diagnostics.otel.endpoint here)`);
  });
  otlpServer = srv;
}

/* ============================================================
   SOURCE 3 — local session transcripts
   Content stays on this machine: the bridge reads the same .jsonl
   files OpenClaw already writes, so prompts and tool results never
   go near the OTLP exporter.
   ============================================================ */
function extractText(c, depth = 0) {
  if (depth > 4 || c == null) return '';
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.map(part => {
    if (typeof part === 'string') return part;
    if (!part || typeof part !== 'object') return '';
    if (part.type === 'text')        return part.text || '';
    if (part.type === 'tool_use')    return `\u2192 ${part.name}(${JSON.stringify(part.input || {}).slice(0, 300)})`;
    if (part.type === 'tool_result') return `\u2190 ${extractText(part.content, depth + 1).slice(0, 600)}`;
    if (part.type === 'thinking')    return '';
    return '';
  }).filter(Boolean).join('\n');
  if (typeof c === 'object') return extractText(c.content ?? c.text ?? c.message ?? '', depth + 1);
  return '';
}

function startTranscripts() {
  if (!CFG.transcripts) return;
  const roots = CFG.transcriptRoots.filter(root => {
    if (fs.existsSync(root)) return true;
    log('transcripts: nothing at ' + root);
    return false;
  });
  if (!roots.length) return;
  for (const root of roots) log('transcripts: scanning ' + root);

  const offsets = new Map();

  const readTail = (file, agentId, session) => {
    let st; try { st = fs.statSync(file); } catch { return; }
    let from = offsets.get(file);

    if (from === undefined) {                       // first sight: last 32 KB only
      from = Math.max(0, st.size - 32768);
      offsets.set(file, st.size);
      if (st.size === 0) return;
      let chunk;
      try { const fd = fs.openSync(file, 'r');
            const b = Buffer.alloc(st.size - from);
            fs.readSync(fd, b, 0, b.length, from); fs.closeSync(fd); chunk = b.toString('utf8'); }
      catch { return; }
      const lines = chunk.split('\n').filter(Boolean);
      if (from > 0) lines.shift();                  // partial first line
      lines.slice(-5).forEach(l => emitMsg(l, agentId, session));
      return;
    }

    if (st.size < from) { offsets.set(file, 0); from = 0; }   // truncated / rotated
    if (st.size === from) return;
    try {
      const fd = fs.openSync(file, 'r');
      const b = Buffer.alloc(st.size - from);
      fs.readSync(fd, b, 0, b.length, from); fs.closeSync(fd);
      offsets.set(file, st.size);
      b.toString('utf8').split('\n').filter(Boolean).forEach(l => emitMsg(l, agentId, session));
    } catch {}
  };

  const pendingTool = new Map();

  /* Transcript formats vary between builds, so rather than assume Anthropic-style
     role/content records, classify each record structurally: find a role-ish
     discriminator, then walk for parts that look like text, tool calls or results. */

  const ROLE = {
    user:'user', human:'user', person:'user', prompt:'user', input:'user', request:'user',
    assistant:'assistant', model:'assistant', ai:'assistant', agent:'assistant',
    completion:'assistant', response:'assistant', reply:'assistant',
    tool:'tool', observation:'tool', tool_result:'tool', function:'tool', result:'tool',
    system:'system', developer:'system'
  };

  const roleOf = rec => {
    for (const k of ['role', 'kind', 'type', 'author', 'speaker', 'sender']) {
      const v = deepFind(rec, [k]);
      if (typeof v === 'string' && ROLE[v.toLowerCase()]) return ROLE[v.toLowerCase()];
    }
    return null;
  };

  const timeOf = rec => {
    const v = deepFind(rec, ['timestamp', 'ts', 'time', 'createdAt', 'created_at', 'at', 'date']);
    if (typeof v === 'number') return v < 1e12 ? v * 1000 : v;
    const p = Date.parse(v || '');
    return Number.isFinite(p) ? p : Date.now();
  };

  // strings only count as message text when they arrive under a content-ish key,
  // otherwise discriminator values like "human" get mistaken for what was said
  const CONTENT_KEYS = new Set(['text','body','content','message','output','result',
    'value','prompt','reply','answer','stdout','data']);
  const CONTAINER_KEYS = ['parts','content','blocks','items','messages','segments','chunks'];
  const META_KEYS = new Set(['type','kind','role','id','name','tool','tool_name','toolName',
    'function','author','speaker','sender','tool_use_id','callId','sessionId','session_id',
    'session','v','ts','time','timestamp','at','date','createdAt','created_at','is_error',
    'isError','index','model','provider','stop_reason','stopReason','usage','metadata','meta',
    'uuid','parentId','cache_control','agent','agentId','agent_id']);

  /** collect text / tool-call / tool-result parts from an arbitrarily nested record */
  function walkParts(n, out, depth = 0, key = null) {
    if (n == null || depth > 7 || out.length > 24) return;
    if (Array.isArray(n)) { for (const x of n) walkParts(x, out, depth + 1, key); return; }
    if (typeof n === 'string') {
      if (n.trim() && (key === null || CONTENT_KEYS.has(key))) out.push({ kind:'text', text:n });
      return;
    }
    if (typeof n !== 'object') return;

    const tag = String(n.type ?? n.kind ?? '').toLowerCase();
    if (/thinking|reasoning|redacted/.test(tag)) return;

    const tool = n.name ?? n.tool ?? n.tool_name ?? n.toolName ?? n.function;
    const args = n.input ?? n.args ?? n.arguments ?? n.parameters ?? n.params;
    const body = n.text ?? n.body ?? n.output ?? n.result ?? n.value ?? n.message;

    if (tool && args && typeof args === 'object' && !Array.isArray(args)) {
      out.push({ kind:'call', tool:String(tool), args, id:n.id ?? n.tool_use_id ?? n.callId });
      return;
    }

    const hasBody = body !== undefined || n.content !== undefined;
    if ((/result|output|observation|return/.test(tag) || tool) && hasBody) {
      out.push({ kind:'result', tool: tool ? String(tool) : null,
                 id: n.tool_use_id ?? n.callId ?? n.id,
                 text: extractText(body !== undefined ? body : n.content),
                 error: !!(n.is_error ?? n.isError ?? n.error) });
      return;
    }

    // descend into a container of parts before giving up on this node
    for (const ck of CONTAINER_KEYS)
      if (n[ck] != null && typeof n[ck] === 'object') { walkParts(n[ck], out, depth + 1, ck); return; }

    if (typeof body === 'string' && body.trim()) { out.push({ kind:'text', text:body }); return; }

    for (const [k, v] of Object.entries(n)) {
      if (META_KEYS.has(k)) continue;
      walkParts(v, out, depth + 1, k);
    }
  }

  const emitMsg = (line, agentId, session) => {
    let rec; try { rec = JSON.parse(line); } catch { return; }
    seen.transcript++;
    seen.samples = seen.samples || [];
    seen.samples.push({ file: session, rec });
    if (seen.samples.length > 400) seen.samples.shift();
    seen.perFile = seen.perFile || {};
    seen.perFile[session] = (seen.perFile[session] || 0) + 1;
    if (CFG.inspect) console.log('  transcript', JSON.stringify(rec).slice(0, 400));

    const me = 'agent:' + agentId;
    const t = timeOf(rec);
    const parts = [];
    walkParts(rec.content ?? rec.entry ?? rec.message ?? rec.parts ?? rec, parts);
    if (!parts.length) return;

    let role = roleOf(rec);
    if (!role) role = parts.some(p => p.kind === 'call') ? 'assistant'
                    : parts.some(p => p.kind === 'result') ? 'tool' : null;
    if (!role) return;

    node('user', 'user', 'channel', null);
    node(me, agentId, 'agent', null);
    seen.parsed = (seen.parsed || 0) + 1;

    let said = '';
    for (const p of parts) {
      if (p.kind === 'text') {
        const text = p.text.replace(/\s+/g, ' ').trim();
        if (!text) continue;
        said += text + ' ';
        const sig = text.slice(0, 80);
        if (role === 'user')
          emit({ k:'arc', t, type:'prompt', from:'user', to:me, tokens:0,
                 label:'prompt', detail:text.slice(0, 160), full:text.slice(0, 16000),
                 session, dedupe:`prompt:${me}:${sig}` });
        else if (role === 'assistant')
          emit({ k:'arc', t, type:'reply', from:me, to:'user', tokens:0,
                 label:'reply', detail:text.slice(0, 160), full:text.slice(0, 16000),
                 session, dedupe:`reply:${me}:${sig}` });
        continue;
      }

      if (p.kind === 'call') {
        const id = 'tool:' + p.tool;
        node(id, p.tool, 'tool', me);
        if (p.id) pendingTool.set(p.id, { tool:p.tool, agent:me, t });
        emit({ k:'arc', t, type:'tool_call', from:me, to:id, tokens:0,
               label:p.tool, detail:summarise(p.args),
               full:JSON.stringify(p.args ?? {}, null, 2).slice(0, 16000),
               session, dedupe:`${me}>${id}:tool_call:${JSON.stringify(p.args ?? {}).slice(0, 80)}` });
        continue;
      }

      if (p.kind === 'result') {
        let tool = p.tool;
        if (!tool && p.id && pendingTool.has(p.id)) tool = pendingTool.get(p.id).tool;
        if (!tool) {                               // fall back to this agent's latest open call
          let best = null;
          for (const [k, v] of pendingTool)
            if (v.agent === me && (!best || v.t >= best[1].t)) best = [k, v];
          if (best) { tool = best[1].tool; pendingTool.delete(best[0]); }
        }
        tool = tool || 'tool';
        const id = 'tool:' + tool;
        node(id, tool, 'tool', me);
        const text = String(p.text || '');
        emit({ k:'arc', t, type:'tool_result', from:id, to:me, tokens:0,
               label:p.error ? 'error' : `${text.length.toLocaleString('en-US')} chars`,
               detail:firstLine(text), full:text.slice(0, 16000),
               session, err:!!p.error,
               dedupe:`${id}>${me}:tool_result:${text.slice(0, 80)}` });
        if (p.id) pendingTool.delete(p.id);
      }
    }

    const usage = rec.usage || rec.tokens || null;
    emit({ k:'msg', node:me, session, t, role, text:said.slice(0, 2000),
           tokens: usage ? (usage.input_tokens ?? usage.in ?? usage.prompt_tokens ?? usage.total ?? null) : null });
  };

  const firstLine = txt => String(txt).replace(/\s+/g, ' ').trim().slice(0, 160);

  function summarise(input) {
    if (input == null) return '';
    if (typeof input !== 'object') return String(input).slice(0, 120);
    const parts = [];
    for (const [k, v] of Object.entries(input)) {
      let val = typeof v === 'string' ? v
              : Array.isArray(v) ? `[${v.length}]`
              : typeof v === 'object' ? '{\u2026}' : String(v);
      val = String(val).replace(/\s+/g, ' ').trim();
      if (val.length > 46) val = val.slice(0, 45) + '\u2026';
      parts.push(`${k}=${val}`);
      if (parts.join(', ').length > 130) break;
    }
    return parts.join(', ');
  }

  const found = new Set();

  /** walk ~/.openclaw looking for any sessions directory holding .jsonl files */
  const discover = (dir, depth = 0) => {
    if (depth > 4) return;
    let ents; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) { if (e.name !== 'node_modules') discover(full, depth + 1); continue; }
      if (!/\.jsonl$/.test(e.name)) continue;
      if (!/sessions?/.test(dir) && !/session/.test(e.name)) continue;
      // agent id = the directory above sessions/, else the parent directory
      const parts = full.split(path.sep);
      const si = parts.lastIndexOf('sessions');
      const agentId = si > 0 ? parts[si - 1] : parts[parts.length - 2] || 'agent';
      if (!found.has(full)) {
        found.add(full);
        (seen.files = seen.files || []).push(full);
        log(`transcripts: watching ${agentId} \u2190 ${full}`);
      }
      readTail(full, agentId, e.name.replace(/\.jsonl$/, ''));
    }
  };

  const sweep = () => roots.forEach(root => discover(root));

  sweep();
  setInterval(sweep, 1500);
}


/* ============================================================
   /shape — structure of transcript records, values withheld.
   Reports keys, types and enum-like discriminators so the reader
   can be matched to the real format without exposing content.
   ============================================================ */
function typeShape(v, depth = 0) {
  if (v === null) return 'null';
  if (Array.isArray(v)) {
    if (depth > 3) return 'array';
    const inner = [...new Set(v.slice(0, 6).map(x => JSON.stringify(typeShape(x, depth + 1))))];
    return { array: inner.slice(0, 3).map(x => JSON.parse(x)) };
  }
  if (typeof v === 'object') {
    if (depth > 3) return 'object';
    const o = {};
    for (const [k, x] of Object.entries(v)) o[k] = typeShape(x, depth + 1);
    return o;
  }
  if (typeof v === 'string') return v.length > 40 ? 'string(long)' : 'string';
  return typeof v;
}

const ENUMISH = ['role', 'type', 'kind', 'name', 'event', 'op', 'channel', 'source', 'direction'];
function collectEnums(v, out, depth = 0) {
  if (!v || typeof v !== 'object' || depth > 4) return;
  for (const [k, x] of Object.entries(v)) {
    if (ENUMISH.includes(k) && typeof x === 'string' && x.length <= 40) {
      (out[k] = out[k] || new Set()).add(x);
    }
    collectEnums(x, out, depth + 1);
  }
}

function shapeReport() {
  const samples = seen.samples || [];
  const shapes = new Map(), enums = {};
  for (const { rec } of samples) {
    const sig = JSON.stringify(typeShape(rec));
    shapes.set(sig, (shapes.get(sig) || 0) + 1);
    collectEnums(rec, enums);
  }
  return {
    recordsRead: seen.transcript,
    recordsParsed: seen.parsed || 0,
    filesWatched: (seen.files || []).length,
    perFile: seen.perFile || {},
    distinctShapes: shapes.size,
    enums: Object.fromEntries(Object.entries(enums).map(([k, v]) => [k, [...v].slice(0, 40)])),
    topShapes: [...shapes.entries()]
      .sort((a, b) => b[1] - a[1]).slice(0, 6)
      .map(([sig, n]) => ({ count: n, shape: JSON.parse(sig) })),
    topLevelKeys: [...new Set(samples.flatMap(s => Object.keys(s.rec)))].sort()
  };
}

/* ============================================================
   HTTP: viewer + SSE
   ============================================================ */
const server = http.createServer((req, res) => {
  const pathname = new URL(req.url || '/', 'http://localhost').pathname;
  if (!requestOriginAllowed(req)) {
    sendJson(req, res, 403, { error: 'origin_not_allowed' });
    return;
  }
  if (req.method === 'OPTIONS') {
    res.writeHead(204, securityHeaders(req, {
      'access-control-allow-methods': 'GET, OPTIONS',
      'access-control-allow-headers': 'content-type'
    }));
    res.end();
    return;
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    sendJson(req, res, 405, { error: 'method_not_allowed' }, { allow: 'GET, HEAD, OPTIONS' });
    return;
  }

  if (pathname === '/health') {
    sendJson(req, res, 200, {
      status: 'ok',
      uptimeSeconds: Math.round(process.uptime()),
      instanceId: CFG.instanceId
    });
    return;
  }

  if (pathname === '/ready') {
    const ready = readiness.ui && readiness.history && readiness.otlp;
    sendJson(req, res, ready ? 200 : 503, {
      status: ready ? 'ready' : 'not_ready',
      checks: { ...readiness }
    }, ready ? {} : { 'retry-after': '2' });
    return;
  }

  if (pathname === '/config') {
    const modes = CFG.payloadVisibility === 'full'
      ? ['metadata', 'redacted', 'full']
      : CFG.payloadVisibility === 'redacted' ? ['metadata', 'redacted'] : ['metadata'];
    sendJson(req, res, 200, {
      instance: {
        id: CFG.instanceId,
        name: CFG.instanceName,
        environment: CFG.environment
      },
      payloadVisibility: CFG.payloadVisibility,
      allowedPayloadModes: modes,
      sources: { logs: CFG.logs, otlp: CFG.otlp, transcripts: CFG.transcripts }
    });
    return;
  }

  if (pathname === '/events') {
    res.writeHead(200, securityHeaders(req, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
      'x-accel-buffering': 'no'
    }));
    res.write(`data: ${JSON.stringify({ k: 'hello', now: Date.now(), sources: {
      logs: CFG.logs, otlp: CFG.otlp, transcripts: CFG.transcripts },
      instanceId: CFG.instanceId, instanceName: CFG.instanceName,
      environment: CFG.environment, payloadVisibility: CFG.payloadVisibility })}\n\n`);
    for (const n of knownNodes.values())
      res.write(`data: ${JSON.stringify({ k: 'node', ...n })}\n\n`);
    for (const ev of buffer) if (ev.k !== 'node') res.write(`data: ${JSON.stringify(ev)}\n\n`);
    clients.add(res);
    const ka = setInterval(() => res.write(': ping\n\n'), 15000);
    req.on('close', () => { clearInterval(ka); clients.delete(res); });
    return;
  }

  if (pathname === '/shape') {
    sendJson(req, res, 200, shapeReport());
    return;
  }

  if (pathname === '/stats') {
    sendJson(req, res, 200, {
      log: seen.log, otlp: seen.otlp, transcript: seen.transcript,
      clients: clients.size, nodes: knownNodes.size,
      transcriptRoots: CFG.transcriptRoots,
      transcriptFiles: seen.files || [],
      instanceId: CFG.instanceId,
      payloadVisibility: CFG.payloadVisibility,
      spanNames: [...seen.spanNames].sort(),
      attrKeys: [...seen.attrKeys].sort()
    });
    return;
  }

  if (pathname !== '/') {
    sendJson(req, res, 404, { error: 'not_found' });
    return;
  }

  const file = path.join(HERE, 'live-view.html');
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(500); res.end('live-view.html not found next to the script'); return; }
    res.writeHead(200, securityHeaders(req, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store'
    }));
    res.end(req.method === 'HEAD' ? undefined : data);
  });
});

loadHistory();

server.requestTimeout = 15000;
server.headersTimeout = 10000;
server.on('error', e => {
  readiness.ui = false;
  console.error(`[live] UI server failed on ${CFG.uiHost}:${CFG.port}: ${e.message}`);
  process.exitCode = 1;
});

server.listen(CFG.port, CFG.uiHost, () => {
  readiness.ui = true;
  log(`view: http://${CFG.uiHost}:${CFG.port}`);
  log(`instance: ${CFG.instanceName} (${CFG.instanceId}) · ${CFG.environment}`);
  log(`privacy: ${CFG.payloadVisibility}; OTLP limit: ${CFG.maxRequestBytes} bytes, ${CFG.rateLimit} requests/${CFG.rateWindowMs}ms`);
  if (CFG.otlpHost === '0.0.0.0' || CFG.otlpHost === '::')
    log('SECURITY: OTLP accepts network connections. Keep it on a private Docker/VPN network; do not publish it publicly.');
  startLogStream();
  startOtlp();
  startTranscripts();
  if (CFG.inspect) log('inspect mode: every record is printed. Ctrl-C to stop.');
  if (CFG.transcripts) setTimeout(() => {
    if (!seen.transcript) log('WARNING: no transcript records read from ' + CFG.transcriptRoots.join(', ') +
      '\n         Prompts, replies and tool arguments come from there.' +
      '\n         Check: ls -R ~/.openclaw | grep -i session');
  }, 45000);
  if (CFG.otlp) {
    let warned = false;
    setInterval(() => {
      if (warned || seen.otlp) return;
      if (!seen.log && !seen.transcript) return;      // simply idle, not broken
      warned = true;
      log('WARNING: agent activity seen, but no OTLP spans have arrived.\n' +
          '         Context width and delegation come from that path. Check:\n' +
          '           openclaw plugins list\n' +
          '           openclaw config get diagnostics');
    }, 30000);
  }
});

function shutdown(signal) {
  log(`${signal}: shutting down`);
  for (const client of clients) client.end();
  server.close();
  if (otlpServer) otlpServer.close();
  setTimeout(() => process.exit(0), 1000).unref();
}
process.once('SIGTERM', () => shutdown('SIGTERM'));
process.once('SIGINT', () => shutdown('SIGINT'));
