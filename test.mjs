import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'openclaw-live-test-'));
const history = path.join(temp, 'history.jsonl');

const freePort = () => new Promise((resolve, reject) => {
  const server = net.createServer();
  server.once('error', reject);
  server.listen(0, '127.0.0.1', () => {
    const { port } = server.address();
    server.close(error => error ? reject(error) : resolve(port));
  });
});

const waitFor = async (fn, timeoutMs = 8000) => {
  const started = Date.now();
  let lastError;
  while (Date.now() - started < timeoutMs) {
    try {
      const result = await fn();
      if (result) return result;
    } catch (error) {
      lastError = error;
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw lastError || new Error(`condition not met within ${timeoutMs}ms`);
};

const run = (file, env = {}) => new Promise((resolve, reject) => {
  const child = spawn(process.execPath, [file], {
    cwd: HERE,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let stdout = '', stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  child.once('error', reject);
  child.once('exit', code => code === 0 ? resolve({ stdout, stderr })
    : reject(new Error(`${path.basename(file)} exited ${code}\n${stdout}\n${stderr}`)));
});

const readSseReplay = (port, needle) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => {
    request.destroy();
    reject(new Error(`SSE replay did not contain ${needle}`));
  }, 4000);
  let data = '';
  const request = http.get(`http://127.0.0.1:${port}/events`, response => {
    response.setEncoding('utf8');
    response.on('data', chunk => {
      data += chunk;
      if (data.includes(needle)) {
        clearTimeout(timer);
        request.destroy();
        resolve(data);
      }
    });
  });
  request.once('error', error => {
    if (error.code !== 'ECONNRESET') {
      clearTimeout(timer);
      reject(error);
    }
  });
});

const invalid = spawnSync(process.execPath, ['openclaw-live.mjs', '--port', 'invalid'], {
  cwd: HERE,
  encoding: 'utf8'
});
assert.equal(invalid.status, 1);
assert.match(invalid.stderr, /configuration error/i);

const uiPort = await freePort();
const otlpPort = await freePort();
const server = spawn(process.execPath, [
  'openclaw-live.mjs',
  '--port', String(uiPort),
  '--otlp-port', String(otlpPort),
  '--history-file', history,
  '--no-logs',
  '--no-transcripts'
], {
  cwd: HERE,
  env: {
    ...process.env,
    UI_HOST: '127.0.0.1',
    OTLP_HOST: '127.0.0.1',
    INSTANCE_ID: 'test-fallback',
    INSTANCE_NAME: 'Test fallback',
    PAYLOAD_VISIBILITY: 'redacted',
    MAX_REQUEST_BYTES: '4096'
  },
  stdio: ['ignore', 'pipe', 'pipe']
});
let serverOutput = '';
server.stdout.on('data', chunk => { serverOutput += chunk; });
server.stderr.on('data', chunk => { serverOutput += chunk; });

try {
  const ready = await waitFor(async () => {
    const response = await fetch(`http://127.0.0.1:${uiPort}/ready`);
    return response.ok ? response.json() : false;
  });
  assert.equal(ready.status, 'ready');
  assert.deepEqual(ready.checks, { ui: true, otlp: true, history: true });

  const health = await fetch(`http://127.0.0.1:${uiPort}/health`).then(r => r.json());
  assert.equal(health.status, 'ok');

  const page = await fetch(`http://127.0.0.1:${uiPort}/`).then(r => r.text());
  assert.match(page, /id="instance"/);
  assert.match(page, /Live sequence diagram/);

  const blocked = await fetch(`http://127.0.0.1:${uiPort}/stats`, {
    headers: { Origin: 'https://untrusted.example' }
  });
  assert.equal(blocked.status, 403);

  const oversized = await fetch(`http://127.0.0.1:${otlpPort}/v1/traces`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-protobuf' },
    body: Buffer.alloc(5000)
  });
  assert.equal(oversized.status, 413);

  const smoke = await run(path.join(HERE, 'smoke-test.mjs'), {
    OTLP_PORT: String(otlpPort),
    OPENCLAW_INSTANCE_ID: 'smoke-openclaw-01',
    OPENCLAW_ENVIRONMENT: 'integration'
  });
  assert.match(smoke.stdout, /→ 200/);

  const stats = await waitFor(async () => {
    const value = await fetch(`http://127.0.0.1:${uiPort}/stats`).then(r => r.json());
    return value.otlp >= 7 ? value : false;
  });
  assert.equal(stats.otlp, 7);
  assert.equal(stats.payloadVisibility, 'redacted');

  const replay = await readSseReplay(uiPort, '4bf92f3577b34da6a3ce929d0e0e4736');
  assert.match(replay, /"instanceId":"smoke-openclaw-01"/);
  assert.match(replay, /"environment":"integration"/);
  assert.ok(fs.existsSync(history));

  console.log('integration test: health, readiness, security limits, OTLP, SSE, history, and instance identity passed');
} finally {
  server.kill('SIGTERM');
  await new Promise(resolve => {
    if (server.exitCode !== null) return resolve();
    server.once('exit', resolve);
    setTimeout(resolve, 2000).unref();
  });
  fs.rmSync(temp, { recursive: true, force: true });
}

if (server.exitCode && server.exitCode !== 0)
  throw new Error(`server exited ${server.exitCode}\n${serverOutput}`);
