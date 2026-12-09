import assert from 'node:assert/strict';
import test from 'node:test';
import { chmod, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { readConnectionFile, ensureConnectionFile, type ConnectionFile } from '../../src/core/connection-file.ts';

const FAKE_TOKEN = 'test-only-secret-never-a-real-key';
const seed: ConnectionFile = { provider: 'gateway', baseUrl: 'http://127.0.0.1:18765', model: 'test-model', token: FAKE_TOKEN,
  upstreamUrl: 'https://gateway.example.invalid' };

async function fixture(t: { after(fn: () => Promise<void>): void }) {
  const directory = await mkdtemp(join(tmpdir(), 'hover-ai-connection-file-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return { directory, path: join(directory, 'config.json') };
}
async function config(path: string, data: unknown): Promise<string> {
  const raw = typeof data === 'string' ? data : JSON.stringify(data);
  await writeFile(path, raw, { mode: 0o600 });
  await chmod(path, 0o600);
  return raw;
}
function withoutSecrets(value: unknown): void {
  const text = value instanceof Error ? value.message : JSON.stringify(value);
  assert.equal(text.includes(FAKE_TOKEN), false);
  assert.equal(text.includes('secret-user:secret-password'), false);
}

test('missing and untrusted paths return fixed structured failures without creating a file', async (t) => {
  const { path, directory } = await fixture(t);
  assert.equal(readConnectionFile(path).kind, 'missing');
  assert.equal(readConnectionFile(`relative-${FAKE_TOKEN}.json`).kind, 'invalid');
  assert.equal(readConnectionFile('file:///workspace/config.json').kind, 'invalid');
  withoutSecrets(readConnectionFile(`relative-${FAKE_TOKEN}.json`));
  assert.deepEqual(await readdir(directory), []);
  await assert.rejects(ensureConnectionFile(seed, 'relative.json'), /可信/);
});

test('complete gateway/OpenAI schemas allow an empty token and expose only validated fields', async (t) => {
  const { path } = await fixture(t);
  await config(path, { ...seed, token: '', unknown: 'preserved on disk' });
  assert.deepEqual(readConnectionFile(path), { kind: 'ready', connection: { ...seed, token: '' } });
  const official: ConnectionFile = { provider: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'test-official', token: '' };
  await config(path, official);
  assert.deepEqual(readConnectionFile(path), { kind: 'ready', connection: official });
});

test('parse and schema failures never return raw JSON, parser diagnostics, URLs, or credentials', async (t) => {
  const { path } = await fixture(t);
  for (const data of [
    `{"token":"${FAKE_TOKEN}", broken`, null, [], {}, { provider: 'gateway', token: FAKE_TOKEN },
    { ...seed, token: 5 }, { ...seed, token: `key\n${FAKE_TOKEN}` }, { ...seed, model: '' }, { ...seed, provider: 'unknown' },
  ]) {
    await config(path, data);
    const result = readConnectionFile(path);
    assert.equal(result.kind, 'invalid');
    withoutSecrets(result);
    await assert.rejects(ensureConnectionFile(seed, path), (error: unknown) => {
      withoutSecrets(error); return error instanceof Error;
    });
  }
});

test('HTTP URL validation rejects credentials, fragments, control characters, and non-HTTP schemes', async (t) => {
  const { path } = await fixture(t);
  for (const baseUrl of [
    'file:///workspace/key', 'ftp://example.invalid', 'https://secret-user:secret-password@example.invalid',
    'https://@example.invalid', 'https://example.invalid/#fragment', 'https://example.invalid/#',
    ' https://example.invalid', 'https://example.invalid\n', 'https:\\example.invalid',
  ]) {
    await config(path, { ...seed, baseUrl });
    const result = readConnectionFile(path);
    assert.equal(result.kind, 'invalid');
    withoutSecrets(result);
  }
  await config(path, { ...seed, upstreamUrl: 'https://example.invalid/#fragment' });
  assert.equal(readConnectionFile(path).kind, 'invalid');
});

test('legacy credentials remain distinguishable from malformed new schemas', async (t) => {
  const { path } = await fixture(t);
  for (const data of [{ token: FAKE_TOKEN }, { baseUrl: 'https://old.example.invalid' }, { token: '', extra: { key: 1 } }]) {
    await config(path, data);
    const result = readConnectionFile(path);
    assert.equal(result.kind, 'legacy');
    withoutSecrets(result);
  }
  await config(path, { provider: 'gateway', baseUrl: seed.baseUrl, token: FAKE_TOKEN });
  assert.equal(readConnectionFile(path).kind, 'invalid', 'partial new schema must not be auto-migrated');
});

test('private file rules reject broad permissions, symlinks, directories, and oversized input', async (t) => {
  const { path, directory } = await fixture(t);
  await config(path, seed);
  if (process.platform !== 'win32') {
    await chmod(path, 0o644);
    assert.equal(readConnectionFile(path).kind, 'invalid');
    await chmod(path, 0o600);
    const target = join(directory, 'linked.json');
    await symlink(path, target);
    assert.equal(readConnectionFile(target).kind, 'invalid');
  }
  assert.equal(readConnectionFile(directory).kind, 'invalid');
  await config(path, 'x'.repeat(1_048_577));
  const result = readConnectionFile(path);
  assert.equal(result.kind, 'invalid');
  withoutSecrets(result);
});

test('creation publishes a complete private file and leaves no lock or temporary file', async (t) => {
  const { path, directory } = await fixture(t);
  await ensureConnectionFile(seed, path);
  assert.deepEqual(readConnectionFile(path), { kind: 'ready', connection: seed });
  assert.deepEqual(await readdir(directory), ['config.json']);
  if (process.platform !== 'win32') {
    assert.equal((await stat(directory)).mode & 0o777, 0o700);
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    assert.equal((await stat(path)).uid, process.getuid!());
  }
});

test('an existing complete file keeps its exact bytes and unknown settings', async (t) => {
  const { path } = await fixture(t);
  const raw = await config(path, `  ${JSON.stringify({ ...seed, extra: { keep: true } })}\n\n`);
  await ensureConnectionFile({ ...seed, model: 'different-model', token: 'different-test-token' }, path);
  assert.equal(await readFile(path, 'utf8'), raw);
  assert.equal(existsSync(`${path}.legacy.bak`), false);
});

test('legacy migration preserves credentials/unknown fields and first backs up the exact original bytes', async (t) => {
  const { path, directory } = await fixture(t);
  const legacy = { token: 'legacy-test-token', baseUrl: 'https://old.example.invalid', extra: { remember: ['one', 'two'] } };
  const raw = await config(path, ` ${JSON.stringify(legacy)}\n`);
  await ensureConnectionFile(seed, path);
  assert.equal(await readFile(`${path}.legacy.bak`, 'utf8'), raw);
  const migrated = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
  assert.equal(migrated.token, legacy.token);
  assert.equal(migrated.baseUrl, legacy.baseUrl);
  assert.equal(migrated.provider, seed.provider);
  assert.equal(migrated.model, seed.model);
  assert.deepEqual(migrated.extra, legacy.extra);
  assert.equal(readConnectionFile(path).kind, 'ready');
  assert.deepEqual((await readdir(directory)).sort(), ['config.json', 'config.json.legacy.bak']);
  if (process.platform !== 'win32') assert.equal((await stat(`${path}.legacy.bak`)).mode & 0o777, 0o600);
});

test('an explicitly empty legacy token stays empty instead of silently adopting another credential', async (t) => {
  const { path } = await fixture(t);
  await config(path, { token: '', extra: 1 });
  await ensureConnectionFile(seed, path);
  const result = readConnectionFile(path);
  assert.equal(result.kind, 'ready');
  if (result.kind === 'ready') assert.equal(result.connection.token, '');
});

test('conflicting legacy backups and invalid files are never overwritten', async (t) => {
  const { path, directory } = await fixture(t);
  const raw = await config(path, { token: 'current-test-token' });
  const backup = await config(`${path}.legacy.bak`, { token: 'older-test-token' });
  await assert.rejects(ensureConnectionFile(seed, path), /备份已存在/);
  assert.equal(await readFile(path, 'utf8'), raw);
  assert.equal(await readFile(`${path}.legacy.bak`, 'utf8'), backup);
  assert.deepEqual((await readdir(directory)).sort(), ['config.json', 'config.json.legacy.bak']);
  const bad = await config(path, `{"token":"${FAKE_TOKEN}",broken`);
  await assert.rejects(ensureConnectionFile(seed, path), (error: unknown) => { withoutSecrets(error); return true; });
  assert.equal(await readFile(path, 'utf8'), bad);
});

test('a matching previous legacy backup can be reused without rewriting it', async (t) => {
  const { path } = await fixture(t);
  const raw = await config(path, { token: 'legacy-test-token' });
  await config(`${path}.legacy.bak`, raw);
  await ensureConnectionFile(seed, path);
  assert.equal(readConnectionFile(path).kind, 'ready');
  assert.equal(await readFile(`${path}.legacy.bak`, 'utf8'), raw);
});

test('concurrent creators expose only missing or complete JSON and preserve the winning configuration', async (t) => {
  const { path, directory } = await fixture(t);
  const observed: string[] = [];
  const timer = setInterval(() => observed.push(readConnectionFile(path).kind), 1);
  try {
    await Promise.all(Array.from({ length: 16 }, (_, index) => ensureConnectionFile({ ...seed, model: `model-${index}` }, path)));
  } finally { clearInterval(timer); }
  const result = readConnectionFile(path);
  assert.equal(result.kind, 'ready');
  if (result.kind === 'ready') assert.match(result.connection.model, /^model-\d+$/);
  assert.equal(observed.includes('invalid'), false, 'readers must never observe a partial JSON file');
  assert.deepEqual(await readdir(directory), ['config.json']);
});

test('concurrent legacy migrations preserve one original backup and never expose truncated JSON', async (t) => {
  const { path, directory } = await fixture(t);
  const raw = await config(path, { token: 'legacy-test-token', baseUrl: 'https://legacy.example.invalid', extra: 42 });
  const observed: string[] = [];
  const timer = setInterval(() => observed.push(readConnectionFile(path).kind), 1);
  try { await Promise.all(Array.from({ length: 12 }, () => ensureConnectionFile(seed, path))); }
  finally { clearInterval(timer); }
  assert.equal(observed.includes('invalid'), false);
  assert.equal(readConnectionFile(path).kind, 'ready');
  assert.equal(await readFile(`${path}.legacy.bak`, 'utf8'), raw);
  assert.deepEqual((await readdir(directory)).sort(), ['config.json', 'config.json.legacy.bak']);
});

test('independent extension-host processes coordinate legacy migration through the same lock', async (t) => {
  const { path } = await fixture(t);
  const raw = await config(path, { token: 'legacy-process-token', extra: 'unchanged' });
  const moduleUrl = pathToFileURL(resolve('src/core/connection-file.ts')).href;
  async function child(index: number): Promise<void> {
    const script = `const {ensureConnectionFile}=await import(${JSON.stringify(moduleUrl)}); await ensureConnectionFile(JSON.parse(process.argv[2]),process.argv[1]);`;
    const processChild = spawn(process.execPath, ['--input-type=module', '--eval', script, path, JSON.stringify({ ...seed, model: `process-${index}` })], { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    processChild.stderr.on('data', (data: Buffer) => { stderr += data.toString(); });
    await new Promise<void>((resolveChild, reject) => {
      processChild.once('error', reject);
      processChild.once('exit', (code) => code === 0 ? resolveChild() : reject(new Error(stderr)));
    });
  }
  await Promise.all([child(1), child(2), child(3)]);
  assert.equal(readConnectionFile(path).kind, 'ready');
  assert.equal(await readFile(`${path}.legacy.bak`, 'utf8'), raw);
});

test('invalid seeds fail with a fixed error before creating a file', async (t) => {
  const { path } = await fixture(t);
  await assert.rejects(ensureConnectionFile({ ...seed, baseUrl: `https://secret-user:secret-password@example.invalid/${FAKE_TOKEN}` }, path),
    (error: unknown) => { withoutSecrets(error); return error instanceof Error; });
  assert.equal(existsSync(path), false);
});
