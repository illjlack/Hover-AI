/**
 * T9：`src/core/log.ts` 单测。
 *
 * 对应设计 `05` §6.1（分级/位置/保留 14 天/绝不记 token 明文）与 §6.2
 * （每次 LLM 调用的固定字段集合）。所有落盘测试都在 `os.tmpdir()` 下的
 * 临时目录里做，测试结束清理，不在仓库里留垃圾。
 */

import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { createLogger, redact } from '../../src/core/log.ts';
import type { LogLevel } from '../../src/core/log.ts';

/** 建一个本测试专用的临时目录，并注册 after 清理。 */
function makeTempDir(t: TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hover-ai-log-test-'));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

/** 本地日历的 `YYYYMMDD`，与实现的当日文件名口径一致。 */
function stampOf(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}${m}${day}`;
}

/**
 * 造「N 天前」的日期戳。清理按 UTC 日历日判断，这里也用 UTC 算，
 * 避免本地时区比 UTC 早/晚时算错一天。
 */
function stampDaysAgo(days: number): string {
  const now = new Date();
  const base = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  const target = new Date(base - days * 86_400_000);
  const y = target.getUTCFullYear();
  const m = String(target.getUTCMonth() + 1).padStart(2, '0');
  const d = String(target.getUTCDate()).padStart(2, '0');
  return `${y}${m}${d}`;
}

function readLines(file: string): unknown[] {
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as unknown);
}

test('createLogger: dir 为 null 时只写 stderr，不落盘', (t) => {
  const chunks: string[] = [];
  const mock = t.mock.method(process.stderr, 'write', (chunk: unknown) => {
    chunks.push(String(chunk));
    return true;
  });

  const logger = createLogger({ dir: null, level: 'debug' });
  logger.info('llm.call', { source: 'hover', ok: true });

  assert.equal(mock.mock.callCount(), 1);
  const line = chunks.join('');
  const record = JSON.parse(line.trim()) as Record<string, unknown>;
  assert.equal(record['level'], 'info');
  assert.equal(record['event'], 'llm.call');
  assert.equal(record['source'], 'hover');
  assert.equal(record['ok'], true);
  assert.equal(typeof record['ts'], 'string');
});

test('createLogger: 写文件后每行是合法 JSON 且含 ts / level / event', (t) => {
  const dir = makeTempDir(t);
  const logger = createLogger({ dir, level: 'debug' });

  logger.debug('cache.lookup', { cacheLayer: 'memory', cacheLookupMs: 3 });
  logger.info('cache.hit');
  logger.warn('llm.retry', { retries: 1 });
  logger.error('gateway.down', { code: 'transient' });

  const file = path.join(dir, `hover-ai-${stampOf(new Date())}.jsonl`);
  assert.ok(fs.existsSync(file), `应生成当天文件：${file}`);

  const records = readLines(file).map((r) => r as Record<string, unknown>);
  assert.equal(records.length, 4);

  const levels = records.map((r) => r['level']);
  assert.deepEqual(levels, ['debug', 'info', 'warn', 'error']);

  for (const record of records) {
    assert.equal(typeof record['ts'], 'string');
    assert.doesNotThrow(() => new Date(String(record['ts'])).toISOString());
    assert.equal(typeof record['level'], 'string');
    assert.equal(typeof record['event'], 'string');
  }

  // 字段透传：05 §6.2 的固定集合按传入原样出现。
  const retry = records[2];
  assert.equal(retry?.['retries'], 1);
});

test('createLogger: level=warn 时 info 不写、warn 写', (t) => {
  const dir = makeTempDir(t);
  const logger = createLogger({ dir, level: 'warn' });

  logger.debug('x.debug');
  logger.info('x.info');
  logger.warn('x.warn');
  logger.error('x.error');

  const file = path.join(dir, `hover-ai-${stampOf(new Date())}.jsonl`);
  const events = readLines(file).map((r) => (r as Record<string, unknown>)['event']);
  assert.deepEqual(events, ['x.warn', 'x.error']);
});

test('createLogger: level 缺省为 info', (t) => {
  const dir = makeTempDir(t);
  const logger = createLogger({ dir });

  logger.debug('x.debug');
  logger.info('x.info');

  const file = path.join(dir, `hover-ai-${stampOf(new Date())}.jsonl`);
  const events = readLines(file).map((r) => (r as Record<string, unknown>)['event']);
  assert.deepEqual(events, ['x.info']);
});

test('createLogger: 05 §6.2 的 LLM 调用记录字段可原样产出', (t) => {
  const dir = makeTempDir(t);
  const logger = createLogger({ dir, level: 'info' });

  const callFields: Record<string, unknown> = {
    source: 'hover',
    requestId: '0217957041646060aad2a8f0ee50cb25d523518e9d71cb158fca9',
    gatewayRequestId: '202611261442445730778498268d9d6M1GpwFct',
    model: 'deepseek-v4.1-flash',
    modelServed: 'deepseek-v4-1-flash-261017',
    promptVersionLayer: 'L1',
    promptVersionValue: 3,
    promptHash: '9f2c…',
    file: 'rosen/modules/render_service/core/pipeline/main_thread/rs_main_thread.cpp',
    symbol: 'ConsumeFrozenSurfaceBuffers',
    line: 268,
    contentHash: 'a1b2…',
    cacheKey: 'd4e5…',
    cacheLayer: 'sqlite',
    cacheLookupMs: 3,
    promptTokens: 2660,
    cachedTokens: 2560,
    completionTokens: 62,
    reasoningTokens: 0,
    finishReason: 'stop',
    latencyMs: 1372,
    upstreamMs: 547,
    retries: 0,
    budgetUsedToday: 143,
    budgetLimitToday: 1500,
    ok: true,
  };
  logger.info('llm.call', callFields);

  const file = path.join(dir, `hover-ai-${stampOf(new Date())}.jsonl`);
  const record = readLines(file)[0] as Record<string, unknown>;

  assert.equal(record['event'], 'llm.call');
  for (const key of Object.keys(callFields)) {
    assert.deepEqual(record[key], callFields[key], `字段 ${key} 应原样出现`);
  }
});

test('redact: token 取前 6 位 + …', () => {
  assert.deepEqual(redact({ token: 'abcdef123456' }), { token: 'abcdef…' });
});

test('redact: 不足 6 位的 token 全换成 …', () => {
  assert.deepEqual(redact({ token: 'abc' }), { token: '…' });
});

test('redact: 恰好 6 位仍取前 6 位 + …', () => {
  assert.deepEqual(redact({ token: 'abcdef' }), { token: 'abcdef…' });
});

test('redact: Bearer 前缀保留，凭据本体脱敏', () => {
  assert.deepEqual(redact({ Authorization: 'Bearer abcdefgh' }), {
    Authorization: 'Bearer abcdef…',
  });
  // 大小写不敏感
  assert.deepEqual(redact({ authorization: 'bearer abcdefgh' }), {
    authorization: 'bearer abcdef…',
  });
});

test('redact: secret / password 同样脱敏', () => {
  assert.deepEqual(redact({ clientSecret: 's3cr3t-value', password: 'hunter22' }), {
    clientSecret: 's3cr3t…',
    password: 'hunter…',
  });
});

test('redact: 非敏感键不动', () => {
  assert.deepEqual(
    redact({ model: 'deepseek-v4.1-flash', line: 268, ok: true, file: '/a/b.cpp' }),
    { model: 'deepseek-v4.1-flash', line: 268, ok: true, file: '/a/b.cpp' }
  );
});

test('redact: 不修改入参对象', () => {
  const input: Record<string, unknown> = { token: 'abcdef123456' };
  redact(input);
  assert.equal(input['token'], 'abcdef123456');
});

test('redact: 嵌套对象里的敏感键也处理', () => {
  assert.deepEqual(redact({ headers: { Authorization: 'Bearer abcdefgh' } }), {
    headers: { Authorization: 'Bearer abcdef…' },
  });
});

test('redact: 敏感键下的字符串数组逐项脱敏', () => {
  assert.deepEqual(redact({ tokens: ['abcdef123456', 'abc'] }), {
    tokens: ['abcdef…', '…'],
  });
});

test('createLogger: 落盘时敏感字段已脱敏（token 不出现在文件里）', (t) => {
  const dir = makeTempDir(t);
  const logger = createLogger({ dir, level: 'info' });

  logger.info('llm.call', { apiToken: 'abcdef123456', ok: true });

  const file = path.join(dir, `hover-ai-${stampOf(new Date())}.jsonl`);
  const raw = fs.readFileSync(file, 'utf8');
  assert.ok(!raw.includes('abcdef123456'), '文件里不得出现 token 明文');
  const record = JSON.parse(raw.trim()) as Record<string, unknown>;
  assert.equal(record['apiToken'], 'abcdef…');
});

test('createLogger: 清理超过 14 天的旧日志，保留 14 天内的', (t) => {
  const dir = makeTempDir(t);

  const old15 = path.join(dir, `hover-ai-${stampDaysAgo(15)}.jsonl`);
  const old30 = path.join(dir, `hover-ai-${stampDaysAgo(30)}.jsonl`);
  const fresh13 = path.join(dir, `hover-ai-${stampDaysAgo(13)}.jsonl`);
  const freshToday = path.join(dir, `hover-ai-${stampOf(new Date())}.jsonl`);

  fs.writeFileSync(old15, '{"old":true}\n');
  fs.writeFileSync(old30, '{"old":true}\n');
  fs.writeFileSync(fresh13, '{"fresh":true}\n');
  fs.writeFileSync(freshToday, '{"fresh":true}\n');

  // 无关文件不应被删。
  const unrelated = path.join(dir, 'notes.txt');
  fs.writeFileSync(unrelated, 'keep me\n');

  createLogger({ dir, level: 'debug' });

  assert.equal(fs.existsSync(old15), false, '15 天前的应被删');
  assert.equal(fs.existsSync(old30), false, '30 天前的应被删');
  assert.equal(fs.existsSync(fresh13), true, '13 天前的应保留');
  assert.equal(fs.existsSync(freshToday), true, '当天的应保留');
  assert.equal(fs.existsSync(unrelated), true, '非日志文件应保留');
});

test('createLogger: 恰好 14 天前的日志仍保留（边界不早删）', (t) => {
  const dir = makeTempDir(t);

  const exact14 = path.join(dir, `hover-ai-${stampDaysAgo(14)}.jsonl`);
  fs.writeFileSync(exact14, '{"edge":true}\n');

  createLogger({ dir, level: 'debug' });

  assert.equal(fs.existsSync(exact14), true, '14 天前整的应保留（>14 才删）');
});

test('createLogger: 文件名日期非法的日志不动', (t) => {
  const dir = makeTempDir(t);

  const bogus = path.join(dir, 'hover-ai-20261399.jsonl');
  fs.writeFileSync(bogus, '{"bogus":true}\n');

  createLogger({ dir, level: 'debug' });

  assert.equal(fs.existsSync(bogus), true, '非法日期不应被当成旧日志删掉');
});

test('createLogger: 目录不存在时自动创建', (t) => {
  const parent = makeTempDir(t);
  const dir = path.join(parent, 'nested', 'logs');

  const logger = createLogger({ dir, level: 'info' });
  logger.info('x.info');

  const file = path.join(dir, `hover-ai-${stampOf(new Date())}.jsonl`);
  assert.ok(fs.existsSync(file));
});

test('createLogger: 空字段与自保留键都被正确隔离', (t) => {
  const dir = makeTempDir(t);
  const logger = createLogger({ dir, level: 'info' });

  // 调用方误传 ts/level/event 不应覆盖固定槽位。
  const fakeLevel = 'debug' as unknown as LogLevel;
  logger.info('real.event', { ts: 'FIXED', level: fakeLevel, event: 'fake.event' });

  const file = path.join(dir, `hover-ai-${stampOf(new Date())}.jsonl`);
  const record = readLines(file)[0] as Record<string, unknown>;
  assert.notEqual(record['ts'], 'FIXED');
  assert.equal(record['level'], 'info');
  assert.equal(record['event'], 'real.event');
});
