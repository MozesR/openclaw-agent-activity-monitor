/* Smoke test. Encodes a genuine OTLP ExportTraceServiceRequest describing a small
   agent run and posts it to the bridge, so you can confirm the pipeline works
   before wiring up OpenClaw itself.

     node openclaw-live.mjs            # terminal 1
     node smoke-test.mjs               # terminal 2, then watch the browser  */

const varint = n => {
  let v = BigInt(n); const out = [];
  do { let b = Number(v & 0x7fn); v >>= 7n; if (v) b |= 0x80; out.push(b); } while (v);
  return Buffer.from(out);
};
const tag = (f, w) => varint((f << 3) | w);
const ld = (f, buf) => Buffer.concat([tag(f, 2), varint(buf.length), buf]);   // length-delimited
const vi = (f, n) => Buffer.concat([tag(f, 0), varint(n)]);                   // varint
const f64 = (f, big) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(big)); return Buffer.concat([tag(f, 1), b]); };
const s = (f, v) => ld(f, Buffer.from(v, 'utf8'));

const kvBody = (k, valBuf) => Buffer.concat([s(1, k), ld(2, valBuf)]);
const strVal = v => s(1, v);
const intVal = n => vi(3, n);

function span({ name, spanId, parentId, traceId, start, end, attributes = {} }) {
  const parts = [
    ld(1, Buffer.from(traceId, 'hex')),
    ld(2, Buffer.from(spanId, 'hex')),
    ...(parentId ? [ld(4, Buffer.from(parentId, 'hex'))] : []),
    s(5, name),
    vi(6, 1),
    f64(7, BigInt(start) * 1000000n),
    f64(8, BigInt(end) * 1000000n)
  ];
  for (const [k, v] of Object.entries(attributes)) {
    parts.push(ld(9, kvBody(k, typeof v === 'number' ? intVal(v) : strVal(String(v)))));
  }
  return Buffer.concat(parts);
}

function request(spans, resource = {}) {
  const resAttrs = Object.entries(resource).map(([k, v]) => ld(1, kvBody(k, strVal(String(v)))));
  const resourceMsg = ld(1, Buffer.concat(resAttrs));
  const scopeSpans = ld(2, Buffer.concat(spans.map(sp => ld(2, sp))));
  return ld(1, Buffer.concat([resourceMsg, scopeSpans]));
}

const now = Date.now();
const T = '4bf92f3577b34da6a3ce929d0e0e4736';
const payload = request([
  span({ name: 'openclaw.run', traceId: T, spanId: 'aaaa0000aaaa0001', start: now - 9000, end: now - 200,
         attributes: { 'openclaw.agent': 'main', 'openclaw.outcome': 'ok', 'openclaw.channel': 'telegram' } }),
  span({ name: 'openclaw.context.assembled', traceId: T, spanId: 'aaaa0000aaaa0002', parentId: 'aaaa0000aaaa0001',
         start: now - 8500, end: now - 8400, attributes: { 'openclaw.agent': 'main', 'openclaw.context.tokens': 4200 } }),
  span({ name: 'openclaw.tool.execution', traceId: T, spanId: 'aaaa0000aaaa0003', parentId: 'aaaa0000aaaa0001',
         start: now - 8000, end: now - 6500, attributes: { 'openclaw.agent': 'main', 'gen_ai.tool.name': 'web_search' } }),
  span({ name: 'openclaw.model.usage', traceId: T, spanId: 'aaaa0000aaaa0004', parentId: 'aaaa0000aaaa0001',
         start: now - 6000, end: now - 4000,
         attributes: { 'openclaw.agent': 'main', 'openclaw.model': 'claude-opus-5',
                       'openclaw.tokens.input': 18400, 'openclaw.tokens.output': 900 } }),
  span({ name: 'openclaw.context.assembled', traceId: T, spanId: 'aaaa0000aaaa0005', parentId: 'aaaa0000aaaa0001',
         start: now - 3900, end: now - 3800, attributes: { 'openclaw.agent': 'main', 'openclaw.context.tokens': 23100 } }),
  // a subagent, as a child run span
  span({ name: 'openclaw.run', traceId: T, spanId: 'aaaa0000aaaa0006', parentId: 'aaaa0000aaaa0001',
         start: now - 3500, end: now - 900,
         attributes: { 'openclaw.agent': 'researcher', 'openclaw.outcome': 'ok' } }),
  // context drop on the parent
  span({ name: 'openclaw.context.assembled', traceId: T, spanId: 'aaaa0000aaaa0007', parentId: 'aaaa0000aaaa0001',
         start: now - 800, end: now - 700, attributes: { 'openclaw.agent': 'main', 'openclaw.context.tokens': 6100 } })
], {
  'service.name': process.env.OTEL_SERVICE_NAME || 'openclaw-gateway',
  'service.instance.id': process.env.OPENCLAW_INSTANCE_ID || 'smoke-openclaw-01',
  'deployment.environment.name': process.env.OPENCLAW_ENVIRONMENT || 'test'
});

const res = await fetch(`http://127.0.0.1:${process.env.OTLP_PORT || 4318}/v1/traces`, {
  method: 'POST',
  headers: { 'content-type': 'application/x-protobuf' },
  body: payload
});
console.log('POST /v1/traces →', res.status, `(${payload.length} bytes)`);
