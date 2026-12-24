import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const backendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function reserveAndReleasePort() {
  const server = net.createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return address.port;
}

async function waitForHealth(port) {
  let lastError;
  for (let attempt = 0; attempt < 100; attempt++) {
    try { return await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(300) }); }
    catch (error) { lastError = error; await delay(50); }
  }
  throw lastError ?? new Error('HTTP health listener did not start');
}

async function waitForTcpListener(port) {
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      await new Promise((resolve, reject) => {
        const socket = net.connect(port, '127.0.0.1', resolve);
        socket.once('error', reject);
        socket.once('connect', () => socket.end());
      });
      return;
    } catch { await delay(50); }
  }
  throw new Error('Worker gRPC listener did not start');
}

test('Backend does not open HTTP readiness when required Worker gRPC TLS files are unavailable', async () => {
  const httpPort = await reserveAndReleasePort();
  const child = spawn(process.execPath, ['dist/src/server.js'], {
    cwd: backendRoot,
    env: {
      ...process.env,
      NODE_ENV: 'test',
      DATABASE_URL: 'postgresql://test:test@127.0.0.1:5432/worker_lifecycle_test',
      JWT_SECRET: 'worker-lifecycle-test-secret',
      RATE_LIMIT_ENABLED: 'false',
      RESULT_WORKER_ENABLED: 'false',
      HOST_AGENT_API_ENABLED: 'false',
      ARTIFACT_STORAGE_ENABLED: 'false',
      PORT: String(httpPort),
      WORKER_GRPC_ENABLED: 'true',
      WORKER_GRPC_HOST: '127.0.0.1',
      WORKER_GRPC_PORT: String(await reserveAndReleasePort()),
      WORKER_GRPC_CA_FILE: '/tmp/be-2-3-3-missing-ca.pem',
      WORKER_GRPC_TLS_CERT_FILE: '/tmp/be-2-3-3-missing-server.pem',
      WORKER_GRPC_TLS_KEY_FILE: '/tmp/be-2-3-3-missing-server-key.pem',
      WORKER_GRPC_TRUST_DOMAIN: 'test.local',
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });

  const closed = once(child, 'close');
  const timeout = setTimeout(() => child.kill('SIGKILL'), 10000);
  const [code] = await closed;
  clearTimeout(timeout);

  assert.notEqual(code, 0, 'startup must fail if the required mTLS configuration cannot be loaded');
  assert.match(stderr, /be-2-3-3-missing-(ca|server|server-key)\.pem/);
  await assert.rejects(fetch(`http://127.0.0.1:${httpPort}/health`),
    'HTTP health endpoint must not listen when the required gRPC listener fails startup');
});

test('Backend binds Worker gRPC before HTTP and shuts both listeners down cleanly', { timeout: 20000 }, async () => {
  const certDir = await mkdtemp(path.join(tmpdir(), 'judge-worker-lifecycle-'));
  const files = Object.fromEntries(['ca.key', 'ca.pem', 'server.key', 'server.csr', 'server.pem', 'server.ext'].map(name => [name, path.join(certDir, name)]));
  const httpPort = await reserveAndReleasePort();
  const grpcPort = await reserveAndReleasePort();
  let child;
  try {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', files['ca.key'], '-out', files['ca.pem'], '-subj', '/CN=Worker Lifecycle Test CA', '-days', '1'], { stdio: 'ignore' });
    execFileSync('openssl', ['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', files['server.key'], '-out', files['server.csr'], '-subj', '/CN=localhost'], { stdio: 'ignore' });
    await writeFile(files['server.ext'], 'subjectAltName=DNS:localhost\nextendedKeyUsage=serverAuth\n');
    execFileSync('openssl', ['x509', '-req', '-in', files['server.csr'], '-CA', files['ca.pem'], '-CAkey', files['ca.key'], '-CAcreateserial', '-out', files['server.pem'], '-days', '1', '-extfile', files['server.ext']], { stdio: 'ignore' });

    child = spawn(process.execPath, ['dist/src/server.js'], {
      cwd: backendRoot,
      env: {
        ...process.env,
        NODE_ENV: 'test',
        DATABASE_URL: 'postgresql://test:test@127.0.0.1:1/worker_lifecycle_test',
        REDIS_URL: 'redis://127.0.0.1:1',
        JWT_SECRET: 'worker-lifecycle-test-secret',
        RATE_LIMIT_ENABLED: 'false',
        RESULT_WORKER_ENABLED: 'false',
        HOST_AGENT_API_ENABLED: 'false',
        ARTIFACT_STORAGE_ENABLED: 'false',
        PORT: String(httpPort),
        WORKER_GRPC_ENABLED: 'true',
        WORKER_GRPC_HOST: '127.0.0.1',
        WORKER_GRPC_PORT: String(grpcPort),
        WORKER_GRPC_CA_FILE: files['ca.pem'],
        WORKER_GRPC_TLS_CERT_FILE: files['server.pem'],
        WORKER_GRPC_TLS_KEY_FILE: files['server.key'],
        WORKER_GRPC_TRUST_DOMAIN: 'test.local',
      },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    const childExit = once(child, 'close');

    const health = await waitForHealth(httpPort);
    assert.equal(health.status, 503, 'HTTP responds but remains unready while PostgreSQL/Redis are unavailable');
    await waitForTcpListener(grpcPort);

    child.kill('SIGTERM');
    const exitTimer = setTimeout(() => child.kill('SIGKILL'), 15000);
    const [code, signal] = await childExit;
    clearTimeout(exitTimer);
    assert.equal(signal, null, `Backend should exit through graceful shutdown; stderr: ${stderr}`);
    assert.equal(code, 0, `Backend should close gRPC/HTTP and dependencies cleanly; stderr: ${stderr}`);
    await assert.rejects(fetch(`http://127.0.0.1:${httpPort}/health`), 'HTTP listener is closed after SIGTERM');
  } finally {
    if (child && child.exitCode === null) child.kill('SIGKILL');
    await rm(certDir, { recursive: true, force: true });
  }
});
