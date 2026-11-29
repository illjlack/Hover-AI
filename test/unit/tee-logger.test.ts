/**
 * `teeLogger`（`src/core/log.ts`）单测。
 *
 * 它在 `extension.ts` 里把「JSONL 落盘」与「输出通道」两个 Logger 合成一个出口。
 * 三条不可退让的契约：
 *   1. 两侧收到**同一个**事件与同一份 fields；
 *   2. 任何一侧抛错，另一侧仍然收到，且错误**不抛给调用方**——日志失败不该让悬停 /
 *      网关探测跟着失败；
 *   3. 四个级别逐一转发，不是只转发 info/warn。
 *
 * 用假的 Logger（记录调用）而不是真文件：本测试只验组合语义，落盘行为由
 * `log.test.ts` 覆盖，两者分工不重叠。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { teeLogger } from '../../src/core/log.ts';
import type { Logger } from '../../src/core/log.ts';

type Level = 'debug' | 'info' | 'warn' | 'error';

interface Call {
  level: Level;
  event: string;
  fields: Record<string, unknown> | undefined;
}

/**
 * 记录型假 Logger。`throwOn` 里的级别被调用时抛错，用来验证「一侧失败不影响另一侧」。
 */
function makeRecorder(throwOn: readonly Level[] = []): { logger: Logger; calls: Call[] } {
  const calls: Call[] = [];
  const make =
    (level: Level) =>
    (event: string, fields?: Record<string, unknown>): void => {
      calls.push({ level, event, fields });
      if (throwOn.includes(level)) {
        throw new Error(`模拟 ${level} 出口故障`);
      }
    };
  return {
    logger: { debug: make('debug'), info: make('info'), warn: make('warn'), error: make('error') },
    calls,
  };
}

test('teeLogger: 两侧都收到同一个事件与同一份 fields', () => {
  const primary = makeRecorder();
  const secondary = makeRecorder();
  const logger = teeLogger(primary.logger, secondary.logger);

  const fields = { relPath: 'src/a.cpp', line: 42, word: 'Foo' };
  logger.info('hover.registered', fields);

  assert.equal(primary.calls.length, 1);
  assert.equal(secondary.calls.length, 1);
  assert.deepEqual(primary.calls[0], { level: 'info', event: 'hover.registered', fields });
  assert.deepEqual(secondary.calls[0], { level: 'info', event: 'hover.registered', fields });
  // 同一份对象（不复制、不重排）：下游看到的字段必须与调用点传入的一致。
  assert.equal(primary.calls[0]?.fields, fields);
  assert.equal(secondary.calls[0]?.fields, fields);
});

test('teeLogger: 没传 fields 时两侧都收到 undefined，不补空对象', () => {
  const primary = makeRecorder();
  const secondary = makeRecorder();
  const logger = teeLogger(primary.logger, secondary.logger);

  logger.warn('gateway.offline');

  assert.equal(primary.calls[0]?.fields, undefined);
  assert.equal(secondary.calls[0]?.fields, undefined);
});

test('teeLogger: 第一个出口抛错时，第二个仍收到且不抛给调用方', () => {
  const primary = makeRecorder(['info']);
  const secondary = makeRecorder();
  const logger = teeLogger(primary.logger, secondary.logger);

  assert.doesNotThrow(() => logger.info('llm.call', { ok: true }));

  assert.equal(primary.calls.length, 1, '抛错的一侧确实被调用过（不是被跳过）');
  assert.equal(secondary.calls.length, 1, '另一侧不能被前一例的异常带走');
  assert.equal(secondary.calls[0]?.event, 'llm.call');
});

test('teeLogger: 第二个出口抛错时，第一个不受影响且不抛给调用方', () => {
  const primary = makeRecorder();
  const secondary = makeRecorder(['error']);
  const logger = teeLogger(primary.logger, secondary.logger);

  assert.doesNotThrow(() => logger.error('command.setToken.failed', { error: 'x' }));

  assert.equal(primary.calls.length, 1);
  assert.equal(primary.calls[0]?.level, 'error');
  assert.equal(secondary.calls.length, 1);
});

test('teeLogger: debug / info / warn / error 四个级别都转发到两侧', () => {
  const primary = makeRecorder();
  const secondary = makeRecorder();
  const logger = teeLogger(primary.logger, secondary.logger);

  logger.debug('a');
  logger.info('b');
  logger.warn('c');
  logger.error('d');

  const levels = (calls: readonly Call[]): Level[] => calls.map((c) => c.level);
  assert.deepEqual(levels(primary.calls), ['debug', 'info', 'warn', 'error']);
  assert.deepEqual(levels(secondary.calls), ['debug', 'info', 'warn', 'error']);
  assert.deepEqual(primary.calls.map((c) => c.event), ['a', 'b', 'c', 'd']);
  assert.deepEqual(secondary.calls.map((c) => c.event), ['a', 'b', 'c', 'd']);
});

test('teeLogger: 两侧同时抛错也不抛给调用方（顺序调用，互不阻断）', () => {
  const primary = makeRecorder(['debug', 'info', 'warn', 'error']);
  const secondary = makeRecorder(['debug', 'info', 'warn', 'error']);
  const logger = teeLogger(primary.logger, secondary.logger);

  assert.doesNotThrow(() => {
    logger.debug('a');
    logger.info('b');
    logger.warn('c');
    logger.error('d');
  });

  // 每一侧每个级别都仍被调用：吞错不等于「这一侧之后就别写了」。
  assert.equal(primary.calls.length, 4);
  assert.equal(secondary.calls.length, 4);
});
