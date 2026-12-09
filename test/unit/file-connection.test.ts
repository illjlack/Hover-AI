import assert from 'node:assert/strict';
import test from 'node:test';
import { chmodSync, mkdtempSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DEFAULT_CONFIG, DEFAULT_HOVER_SETTINGS } from '../../src/core/config.ts';
import { FileConnection } from '../../src/vscode/file-connection.ts';
import type { HoverAiConfigSnapshot } from '../../src/vscode/config.ts';

function baseSnapshot(): HoverAiConfigSnapshot {
  return {
    ...DEFAULT_HOVER_SETTINGS, enabledLanguages: [...DEFAULT_HOVER_SETTINGS.enabledLanguages],
    baseUrl: 'https://settings.example.test', model: 'settings-model', authMode: 'secretStorage',
    autoExplainSelection: true, openAiModel: 'settings-openai-model',
    layerMaxTokens: { ...DEFAULT_CONFIG.layerMaxTokens },
    noteAutosaveDebounceMs: 800, noteMaxChars: 20000, noteExportDir: '',
    noticeDetails: [], notices: [],
    runtime: { ...DEFAULT_CONFIG, provider: 'openai', baseUrl: 'https://settings.example.test', model: 'settings-model' },
  };
}
const gateway = { provider: 'gateway', baseUrl: 'https://file.example.test', model: 'file-model', token: 'file-fixture-token' };
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'hover-ai-file-connection-'));
  const path = join(dir, 'config.json');
  const connection = new FileConnection(path);
  return { dir, path, connection, write: (value: unknown) => { writeFileSync(path, JSON.stringify(value), { mode: 0o600 }); chmodSync(path, 0o600); },
    cleanup: () => { connection.dispose(); rmSync(dir, { recursive: true, force: true }); } };
}

test('完整文件统一覆盖设置中的 provider、地址、模型和凭据通道，凭据不写入快照', (t) => {
  const f = fixture(); t.after(f.cleanup);
  for (const value of [gateway, { ...gateway, provider: 'openai', baseUrl: 'https://api.openai.com', model: 'gpt-file' }]) {
    f.write(value);
    const base = baseSnapshot();
    const snapshot = f.connection.apply(base);
    assert.notEqual(snapshot, base);
    assert.equal(snapshot.baseUrl, value.baseUrl);
    assert.equal(snapshot.model, value.model);
    assert.equal(snapshot.runtime.baseUrl, value.baseUrl);
    assert.equal(snapshot.runtime.model, value.model);
    assert.equal(snapshot.runtime.provider, value.provider === 'openai' ? 'openai' : undefined);
    assert.equal(snapshot.authMode, 'configFile');
    assert.deepEqual(f.connection.tokenFor(snapshot), { managed: true, token: value.token });
    assert.equal(JSON.stringify(snapshot).includes(value.token), false);
    assert.equal(snapshot.runtime.maxOutputTokens, base.runtime.maxOutputTokens);
    assert.equal(base.authMode, 'secretStorage', '不修改传入的设置快照');
  }
});

test('初次缺失或旧版令牌文件保留兼容，但完整文件空令牌仍为托管状态', (t) => {
  const f = fixture(); t.after(f.cleanup);
  const base = baseSnapshot();
  assert.equal(f.connection.apply(base), base);
  assert.deepEqual(f.connection.tokenFor(base), { managed: false, token: null });
  f.write({ token: 'legacy-fixture' });
  assert.equal(f.connection.apply(base), base);
  assert.deepEqual(f.connection.tokenFor(base), { managed: false, token: null });
  f.write({ ...gateway, token: '   ' });
  const empty = f.connection.apply(base);
  assert.deepEqual(f.connection.tokenFor(empty), { managed: true, token: null });
  assert.equal(empty.baseUrl, gateway.baseUrl);
});

test('无效配置不可回退到旧凭据，错误提示不包含文件内容或令牌', (t) => {
  const f = fixture(); t.after(f.cleanup);
  for (const raw of ['{"token":"invalid-secret",', JSON.stringify({ ...gateway, provider: 'unknown' }), JSON.stringify({ ...gateway, baseUrl: 'not a URL' })]) {
    writeFileSync(f.path, raw, { mode: 0o600 });
    chmodSync(f.path, 0o600);
    const snapshot = f.connection.apply(baseSnapshot());
    assert.deepEqual(f.connection.tokenFor(snapshot), { managed: true, token: null });
    assert.equal(snapshot.baseUrl, 'http://gateway.example.invalid');
    assert.ok(snapshot.notices.length > 0);
    assert.doesNotMatch(JSON.stringify(snapshot), /invalid-secret|file-fixture-token|not a URL/);
  }
});

test('已使用完整文件后删除或退回旧版格式，始终停止发新凭据而不回退', (t) => {
  const f = fixture(); t.after(f.cleanup);
  f.write(gateway);
  const initial = f.connection.apply(baseSnapshot());
  unlinkSync(f.path);
  const missing = f.connection.apply(baseSnapshot());
  assert.deepEqual(f.connection.tokenFor(missing), { managed: true, token: null });
  assert.equal(missing.baseUrl, 'http://gateway.example.invalid');
  f.write({ token: 'legacy-token-must-not-be-used' });
  const legacy = f.connection.apply(baseSnapshot());
  assert.deepEqual(f.connection.tokenFor(legacy), { managed: true, token: null });
  assert.deepEqual(f.connection.tokenFor(initial), { managed: true, token: gateway.token }, '在途请求仍使用其最初捕获的令牌');
});

test('令牌与同一快照绑定，热更新和损坏不会改变已捕获的地址和令牌对', (t) => {
  const f = fixture(); t.after(f.cleanup);
  f.write(gateway);
  const first = f.connection.apply(baseSnapshot());
  const next = { ...gateway, baseUrl: 'https://next.example.test', model: 'next-model', token: 'next-fixture-token' };
  f.write(next);
  const second = f.connection.apply(baseSnapshot());
  assert.equal(first.baseUrl, gateway.baseUrl);
  assert.equal(second.baseUrl, next.baseUrl);
  assert.equal(f.connection.tokenFor(first).token, gateway.token);
  assert.equal(f.connection.tokenFor(second).token, next.token);
  assert.deepEqual(f.connection.tokenFor({ ...second }), { managed: false, token: null }, '复制快照不能读取 WeakMap 内的凭据');
  assert.equal(JSON.stringify(first).includes(gateway.token), false);
  assert.equal(JSON.stringify(second).includes(next.token), false);
});

test('目录监听能连续观察原子替换，dispose 后不再派发更新', async (t) => {
  const f = fixture(); t.after(f.cleanup);
  f.write(gateway);
  f.connection.apply(baseSnapshot());
  const models: string[] = [];
  let events = 0;
  f.connection.observe(() => { ++events; models.push(f.connection.apply(baseSnapshot()).model); });
  const atomic = (model: string) => {
    const temporary = join(f.dir, 'next.json');
    writeFileSync(temporary, JSON.stringify({ ...gateway, model }), { mode: 0o600 });
    renameSync(temporary, f.path);
  };
  const waitFor = async (model: string) => {
    const deadline = Date.now() + 3000;
    while (!models.includes(model) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.ok(models.includes(model), `未收到原子保存后的 ${model}`);
  };
  atomic('atomic-1'); await waitFor('atomic-1');
  atomic('atomic-2'); await waitFor('atomic-2');
  f.connection.dispose();
  const before = events;
  atomic('after-dispose');
  await new Promise((resolve) => setTimeout(resolve, 220));
  assert.equal(events, before);
  assert.equal(JSON.parse(readFileSync(f.path, 'utf8')).model, 'after-dispose');
});
