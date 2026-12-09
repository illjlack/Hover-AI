import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const onlyUnix = { skip: process.platform === 'win32' };
const CONFIG_TOKEN = 'fixture-config-token-not-real-DO-NOT-LEAK';
const REQUEST_TOKEN = 'Bearer fixture-request-token-not-real';

interface SeenRequest { path: string; method: string; authorization: string | undefined; contentType: string | undefined; accept: string | undefined; body: string }
async function upstream(label: string) {
  const seen: SeenRequest[] = [];
  const server = createServer((request, response) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      const item: SeenRequest = { path: request.url ?? '', method: request.method ?? '', authorization: request.headers.authorization,
        contentType: request.headers['content-type'], accept: request.headers.accept, body: Buffer.concat(chunks).toString('utf8') };
      seen.push(item);
      const content = JSON.stringify({ server: label, ...item });
      response.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(content) });
      response.end(content);
    })().catch(() => { response.writeHead(500); response.end(); });
  });
  await new Promise<void>((done, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', done);
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return { server, seen, url: `http://127.0.0.1:${address.port}` };
}

async function stopServer(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((done) => { server.close(() => done()); });
}

async function fixture(t: { after(fn: () => Promise<void>): void }) {
  const directory = await mkdtemp(join(tmpdir(), 'hover-ai-gateway-relay-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const first = await upstream('first');
  t.after(() => stopServer(first.server));
  const second = await upstream('second');
  t.after(() => stopServer(second.server));
  const path = join(directory, 'config.json');
  async function configure(target: string) {
    await writeFile(path, JSON.stringify({ provider: 'gateway', baseUrl: 'http://127.0.0.1', model: 'test', token: CONFIG_TOKEN, upstreamUrl: target }), { mode: 0o600 });
    await chmod(path, 0o600);
  }
  await configure(first.url);
  const relay = spawn('python3', [resolve('scripts/gateway-relay.py'), '--config', path, '--port', '0'], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  relay.stderr.on('data', (data: Buffer) => { stderr += data.toString(); });
  t.after(async () => {
    if (relay.pid === undefined || relay.exitCode !== null || relay.signalCode !== null) return;
    const ended = new Promise<void>((done) => relay.once('exit', () => done()));
    relay.kill('SIGTERM');
    const timer = setTimeout(() => relay.kill('SIGKILL'), 1000);
    timer.unref();
    try { await ended; } finally { clearTimeout(timer); }
  });
  const port = await new Promise<number>((done, reject) => {
    const timer = setTimeout(() => reject(new Error('Gateway relay did not report its local port.')), 5000);
    timer.unref();
    let output = '';
    relay.once('error', (error) => { clearTimeout(timer); reject(error); });
    relay.once('exit', () => { clearTimeout(timer); reject(new Error('Gateway relay exited before reporting its port.')); });
    relay.stdout.on('data', (data: Buffer) => {
      output += data.toString();
      if (!output.includes('\n')) return;
      const line = output.split('\n')[0]!.trim();
      clearTimeout(timer);
      if (!/^\d+$/.test(line) || Number(line) < 1 || Number(line) > 65535) reject(new Error('Gateway relay returned an invalid local port.'));
      else done(Number(line));
    });
  });
  return { first, second, path, configure, port, url: `http://127.0.0.1:${port}`, relay, stderr: () => stderr };
}

test('gateway relay forwards GET models and POST body/Authorization without rewriting them', onlyUnix, async (t) => {
  const f = await fixture(t);
  const models = await fetch(`${f.url}/v1/models`, { headers: { Authorization: REQUEST_TOKEN, Accept: 'application/json' } });
  assert.equal(models.status, 200);
  assert.equal((await models.json() as { server: string }).server, 'first');
  assert.equal(f.first.seen[0]?.path, '/v1/models');
  assert.equal(f.first.seen[0]?.method, 'GET');
  assert.equal(f.first.seen[0]?.authorization, REQUEST_TOKEN);
  const body = '{"model":"fixture","messages":[{"role":"user","content":"解释调用"}],"stream":false}\n';
  const response = await fetch(`${f.url}/v1/chat/completions`, { method: 'POST', body,
    headers: { Authorization: REQUEST_TOKEN, 'Content-Type': 'application/json', Accept: 'application/json' } });
  assert.equal(response.status, 200);
  await response.text();
  assert.deepEqual(f.first.seen[1], { path: '/v1/chat/completions', method: 'POST', authorization: REQUEST_TOKEN,
    contentType: 'application/json', accept: 'application/json', body });
  assert.equal(f.second.seen.length, 0);
});

test('gateway relay rereads upstreamUrl on the next request without restarting its process', onlyUnix, async (t) => {
  const f = await fixture(t);
  const first = await fetch(`${f.url}/v1/models`);
  assert.equal((await first.json() as { server: string }).server, 'first');
  const pid = f.relay.pid;
  await f.configure(f.second.url);
  const second = await fetch(`${f.url}/v1/models`);
  assert.equal((await second.json() as { server: string }).server, 'second');
  assert.equal(f.relay.pid, pid);
  assert.equal(f.first.seen.length, 1);
  assert.equal(f.second.seen.length, 1);
});

test('gateway relay adds a v1 prefix once and preserves an upstream path prefix', onlyUnix, async (t) => {
  const f = await fixture(t);
  for (const [suffix, expected] of [['/', '/v1/models'], ['/v1', '/v1/models'], ['/service/v1/', '/service/v1/models']]) {
    await f.configure(f.first.url + suffix);
    const response = await fetch(`${f.url}/v1/models`);
    assert.equal(response.status, 200);
    await response.text();
    assert.equal(f.first.seen.at(-1)?.path, expected);
  }
  await f.configure(`${f.first.url}/v1/`);
  const response = await fetch(`${f.url}/v1/chat/completions`, { method: 'POST', body: '{}' });
  await response.text();
  assert.equal(f.first.seen.at(-1)?.path, '/v1/chat/completions');
});

test('malformed JSON returns a sanitized 502 and recovers after the configuration is repaired', onlyUnix, async (t) => {
  const f = await fixture(t);
  await writeFile(f.path, `{"token":"${CONFIG_TOKEN}","upstreamUrl":broken`);
  const response = await fetch(`${f.url}/v1/models`);
  assert.equal(response.status, 502);
  const body = await response.text();
  assert.equal(body.includes(CONFIG_TOKEN), false);
  assert.equal(body.includes('JSONDecodeError'), false);
  assert.equal(body.includes('upstreamUrl'), false);
  assert.equal(f.stderr().includes(CONFIG_TOKEN), false);
  assert.equal(f.first.seen.length, 0);
  await f.configure(f.second.url);
  const repaired = await fetch(`${f.url}/v1/models`);
  assert.equal(repaired.status, 200);
  assert.equal((await repaired.json() as { server: string }).server, 'second');
});

test('invalid permissions and unsupported routes never forward a credential-bearing request', onlyUnix, async (t) => {
  const f = await fixture(t);
  await chmod(f.path, 0o644);
  const denied = await fetch(`${f.url}/v1/models`, { headers: { Authorization: REQUEST_TOKEN } });
  assert.equal(denied.status, 502);
  assert.equal((await denied.text()).includes(CONFIG_TOKEN), false);
  await chmod(f.path, 0o600);
  const other = await fetch(`${f.url}/unrelated`, { headers: { Authorization: REQUEST_TOKEN } });
  assert.equal(other.status, 404);
  await other.text();
  assert.equal(f.first.seen.length, 0);
  assert.equal(f.stderr().includes(CONFIG_TOKEN), false);
});

test('JSON with a non-object top level returns a sanitized 502 rather than closing the connection', onlyUnix, async (t) => {
  const f = await fixture(t);
  for (const invalid of [[], CONFIG_TOKEN, null]) {
    await writeFile(f.path, JSON.stringify(invalid));
    const response = await fetch(`${f.url}/v1/models`);
    assert.equal(response.status, 502);
    assert.equal((await response.text()).includes(CONFIG_TOKEN), false);
  }
  assert.equal(f.first.seen.length, 0);
  assert.equal(f.stderr().includes(CONFIG_TOKEN), false);
});
