import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'openclaw-installer-test-'));

function makeFixture(name) {
  const dir = path.join(tempRoot, name);
  fs.mkdirSync(dir, { recursive: true });
  for (const file of ['install.sh', 'install.ps1'])
    fs.copyFileSync(path.join(HERE, file), path.join(dir, file));
  fs.chmodSync(path.join(dir, 'install.sh'), 0o755);
  return dir;
}

function runBash(profile, extra = [], env = {}) {
  const dir = makeFixture(`${profile}-${Math.random().toString(16).slice(2)}`);
  const args = [
    path.join(dir, 'install.sh'),
    '--profile', profile,
    '--non-interactive',
    '--no-start',
    '--force',
    ...extra
  ];
  const result = spawnSync('bash', args, {
    cwd: dir,
    encoding: 'utf8',
    env: {
      ...process.env,
      INSTALL_INSTANCE_ID: `${profile}-01`,
      INSTALL_INSTANCE_NAME: `${profile} test`,
      INSTALL_ENVIRONMENT: 'integration',
      INSTALL_OPENCLAW_DATA_DIR: path.join(dir, 'openclaw-data'),
      INSTALL_OPENCLAW_IMAGE: 'example/openclaw:test',
      ...env
    }
  });
  return { dir, result };
}

try {
  for (const profile of ['local', 'docker-openclaw', 'docker-standalone', 'docker-sidecar']) {
    const { dir, result } = runBash(profile);
    assert.equal(result.status, 0, `${profile}\n${result.stdout}\n${result.stderr}`);
    const dotenv = fs.readFileSync(path.join(dir, '.env'), 'utf8');
    assert.match(dotenv, new RegExp(`INSTALL_PROFILE='${profile}'`));
    assert.match(dotenv, new RegExp(`INSTANCE_ID='${profile}-01'`));
    assert.match(dotenv, /PAYLOAD_VISIBILITY='redacted'/);
    if (profile === 'local') {
      assert.match(dotenv, /UI_HOST='127\.0\.0\.1'/);
      assert.match(dotenv, /OPENCLAW_LOGS_ENABLED='true'/);
    } else if (profile === 'docker-openclaw') {
      assert.match(dotenv, /UI_HOST='127\.0\.0\.1'/);
      assert.match(dotenv, /OTLP_HOST='0\.0\.0\.0'/);
      assert.match(dotenv, /OPENCLAW_LOGS_ENABLED='false'/);
    } else {
      assert.match(dotenv, /UI_HOST='0\.0\.0\.0'/);
      assert.match(dotenv, /OPENCLAW_LOGS_ENABLED='false'/);
    }
    if (process.platform !== 'win32')
      assert.equal(fs.statSync(path.join(dir, '.env')).mode & 0o777, 0o600);
  }

  const centralBlocked = runBash('central');
  assert.notEqual(centralBlocked.result.status, 0);
  assert.match(centralBlocked.result.stdout + centralBlocked.result.stderr, /cancelled/i);

  const central = runBash('central', ['--accept-network-risk'], {
    INSTALL_ALLOWED_ORIGINS: 'https://observability.internal'
  });
  assert.equal(central.result.status, 0, central.result.stderr);
  const centralEnv = fs.readFileSync(path.join(central.dir, '.env'), 'utf8');
  assert.match(centralEnv, /UI_BIND_ADDRESS='0\.0\.0\.0'/);
  assert.match(centralEnv, /OTLP_BIND_ADDRESS='0\.0\.0\.0'/);
  assert.match(centralEnv, /TRANSCRIPTS_ENABLED='false'/);
  assert.match(centralEnv, /ALLOWED_ORIGINS='https:\/\/observability\.internal'/);

  const invalid = runBash('local', [], { INSTALL_UI_PORT: 'not-a-port' });
  assert.notEqual(invalid.result.status, 0);
  assert.match(invalid.result.stderr, /Dashboard port/);

  const backupFixture = runBash('local');
  assert.equal(backupFixture.result.status, 0);
  const second = spawnSync('bash', [
    path.join(backupFixture.dir, 'install.sh'),
    '--profile', 'local',
    '--non-interactive',
    '--no-start',
    '--force'
  ], {
    cwd: backupFixture.dir,
    encoding: 'utf8',
    env: process.env
  });
  assert.equal(second.status, 0, second.stderr);
  assert.ok(fs.readdirSync(backupFixture.dir).some(name => name.startsWith('.env.backup.')));

  const pwshCheck = spawnSync('pwsh', ['-NoProfile', '-Command', '$PSVersionTable.PSVersion.Major'], {
    encoding: 'utf8'
  });
  if (!pwshCheck.error && pwshCheck.status === 0) {
    const psDir = makeFixture('powershell-local');
    const result = spawnSync('pwsh', [
      '-NoProfile',
      '-File', path.join(psDir, 'install.ps1'),
      '-Profile', 'local',
      '-NonInteractive',
      '-NoStart',
      '-Force'
    ], {
      cwd: psDir,
      encoding: 'utf8',
      env: { ...process.env, INSTALL_INSTANCE_ID: 'powershell-01' }
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(fs.readFileSync(path.join(psDir, '.env'), 'utf8'), /INSTANCE_ID='powershell-01'/);
  }

  console.log('installer test: local, Docker OpenClaw, standalone, sidecar, central safety, validation, and backups passed');
} finally {
  fs.rmSync(tempRoot, { recursive: true, force: true });
}
