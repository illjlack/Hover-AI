/**
 * `src/core/followup-session.ts`（追问公共底层）的单元测试。
 *
 * 这个文件是两条追问路径（符号 / 选区）共用的中间段。它一旦改坏，`followup.test.ts`
 * 与 `code-analysis.test.ts` 当然会红，但那种红只说「某条路径坏了」，说不清是
 * 「公共段自己坏了」，还是「哪条路径把它接歪了」。本文件单独钉住公共段自己的契约：
 *
 * 1. 历史裁剪恰好取最近 2 轮、保持时间正序（两条路径同一口径）；
 * 2. 请求形状是 system + user 两条、layerId / jsonMode / signal 原样透传；
 * 3. 失败归一：abort → 取消文案；GatewayError → 它自己的中文；裸 Error →
 *    固定中文且**绝不含原始消息**；
 * 4. 清洗 + 截断：按码点切、提示计入上限、`forceTruncate` 生效、先清洗后计量；
 * 5. 工具循环钩子的接入点：返回 undefined 时照常发普通请求；返回结果时接管；
 *    钩子抛错时不把原始异常漏出去（默认不传钩子等价的路径也覆盖）。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  SESSION_CANCELLED_MESSAGE,
  SESSION_GENERIC_FAILURE_MESSAGE,
  SESSION_HISTORY_TURNS,
  cleanSessionAnswer,
  normalizeSessionFailure,
  requestSessionAnswer,
  trimSessionHistory,
} from '../../src/core/followup-session.ts';
import { GatewayError } from '../../src/core/llm/errors.ts';
import type { CompleteOptions, CompletionResult } from '../../src/core/llm/client.ts';

/** 一个合法的 `CompletionResult`（字段与 `followup.test.ts` 同口径）。 */
function makeResult(text: string): CompletionResult {
  return {
    text,
    usage: { promptTokens: 10, completionTokens: 5, cachedTokens: 0, reasoningTokens: 0 },
    responseModel: 'deepseek-v4-1-flash-261017',
    latencyMs: 1,
    finishReason: 'stop',
    upstreamMs: null,
  };
}

/** 记录入参的假网关。 */
function makeGateway(text = '{"answer":"好的"}'): CompleteOptions[] & {
  complete: (options: CompleteOptions) => Promise<CompletionResult>;
} {
  const calls: CompleteOptions[] = [] as CompleteOptions[];
  Object.defineProperty(calls, 'complete', {
    value: async (options: CompleteOptions) => {
      calls.push(options);
      return makeResult(text);
    },
  });
  return calls as CompleteOptions[] & { complete: (options: CompleteOptions) => Promise<CompletionResult> };
}

/* ------------------------------------------------------------------ */
/* 1. 历史裁剪                                                         */
/* ------------------------------------------------------------------ */

test('历史裁剪：恰好最近 2 轮，保持时间正序', () => {
  const history = [
    { question: 'a', answer: 'A', at: 1 },
    { question: 'b', answer: 'B', at: 2 },
    { question: 'c', answer: 'C', at: 3 },
  ];
  const kept = trimSessionHistory(history);
  assert.equal(SESSION_HISTORY_TURNS, 2);
  assert.deepEqual(kept.map((turn) => turn.question), ['b', 'c']);
  // 附加字段随条目一起保留：裁剪不该要求调用方先剥字段。
  assert.equal(kept[0]?.at, 2);
  // 不改入参（纯函数）。
  assert.equal(history.length, 3);
});

test('历史裁剪：不足 2 轮时原样返回，空数组返回空数组', () => {
  assert.deepEqual(trimSessionHistory([{ question: 'a', answer: 'A' }]).map((t) => t.question), ['a']);
  assert.deepEqual(trimSessionHistory([]), []);
});

/* ------------------------------------------------------------------ */
/* 2. 请求形状                                                         */
/* ------------------------------------------------------------------ */

test('请求：system + user 两条消息，layerId / jsonMode / signal 原样透传', async () => {
  const gateway = makeGateway();
  const controller = new AbortController();
  const outcome = await requestSessionAnswer({
    system: '系统前缀',
    user: '用户材料',
    layerId: 'L4',
    jsonMode: true,
    signal: controller.signal,
  }, { complete: gateway.complete });

  assert.equal(outcome.kind, 'gateway');
  assert.equal(gateway.length, 1);
  const call = gateway[0];
  assert.deepEqual(call?.messages, [
    { role: 'system', content: '系统前缀' },
    { role: 'user', content: '用户材料' },
  ]);
  assert.equal(call?.layerId, 'L4');
  assert.equal(call?.jsonMode, true);
  // 同一个 signal 对象：断连靠它，而不是只让面板不再等。
  assert.equal(call?.signal, controller.signal);
});

test('请求：没给 signal / jsonMode 时对象里不出现这两个键', async () => {
  const gateway = makeGateway();
  await requestSessionAnswer({ system: 's', user: 'u' }, { complete: gateway.complete });
  const call = gateway[0];
  assert.equal(call !== undefined && 'signal' in call, false);
  assert.equal(call !== undefined && 'jsonMode' in call, false);
  assert.equal(call !== undefined && 'layerId' in call, false);
});

/* ------------------------------------------------------------------ */
/* 3. 失败归一                                                         */
/* ------------------------------------------------------------------ */

test('失败归一：signal 已 abort → 取消文案，且标记 cancelled', () => {
  const controller = new AbortController();
  controller.abort();
  const failure = normalizeSessionFailure(new Error('boom'), controller.signal);
  assert.equal(failure.message, SESSION_CANCELLED_MESSAGE);
  assert.equal(failure.cancelled, true);
});

test('失败归一：GatewayError(cancelled) → 取消文案', () => {
  const failure = normalizeSessionFailure(
    new GatewayError('cancelled', 'aborted by caller', { retryable: false }),
    undefined,
  );
  assert.equal(failure.message, SESSION_CANCELLED_MESSAGE);
  assert.equal(failure.cancelled, true);
});

test('失败归一：其它 GatewayError → 它自己的 toUserMessage', () => {
  const err = new GatewayError('auth', 'Invalid token', { retryable: false, status: 401 });
  const failure = normalizeSessionFailure(err, undefined);
  assert.equal(failure.message, err.toUserMessage());
  assert.match(failure.message, /令牌/);
});

test('失败归一：裸 Error → 固定中文，绝不透出原始消息', () => {
  const failure = normalizeSessionFailure(
    new Error('ECONNRESET at /home/user/src/core/llm/client.ts:220'),
    undefined,
  );
  assert.equal(failure.message, SESSION_GENERIC_FAILURE_MESSAGE);
  assert.ok(!failure.message.includes('ECONNRESET'));
  assert.ok(!failure.message.includes('client.ts'));
  // 原始异常留给调用方写日志，不是给用户看的。
  assert.ok(failure.error instanceof Error);
});

test('请求失败：网关抛错时返回 failed（不抛），带归一后的 message 与原始 error', async () => {
  const err = new Error('socket hang up');
  const outcome = await requestSessionAnswer(
    { system: 's', user: 'u' },
    { complete: async () => { throw err; } },
  );
  assert.equal(outcome.kind, 'failed');
  assert.equal(outcome.kind === 'failed' ? outcome.failure.message : '', SESSION_GENERIC_FAILURE_MESSAGE);
  assert.equal(outcome.kind === 'failed' ? outcome.failure.error : undefined, err);
});

/* ------------------------------------------------------------------ */
/* 4. 清洗 + 截断                                                      */
/* ------------------------------------------------------------------ */

test('清洗截断：未超上限时原样返回，但 command 链接已退化', () => {
  const answer = cleanSessionAnswer('见[点我](command:foo.bar)。', {
    allowedCommands: [],
    charLimit: 300,
    truncationNote: '（已截断）',
    forceTruncate: false,
  });
  assert.ok(!answer.includes('command:'));
  assert.ok(answer.includes('点我'));
});

test('清洗截断：按码点切，且提示计入上限（整段 ≤ 上限）', () => {
  // 用扩展区字符（代理对）验证按码点切：`.slice` 会把它们切成两半。
  const emoji = '𠀀'; // U+20000，UTF-16 下是代理对
  const answer = cleanSessionAnswer(emoji.repeat(20), {
    allowedCommands: [],
    charLimit: 10,
    truncationNote: '…',
    forceTruncate: false,
  });
  assert.equal(Array.from(answer).length, 10);
  assert.ok(answer.endsWith('…'));
  // 每个切出来的字符仍是完整码点，不是半个代理对。
  assert.equal(Array.from(answer.slice(0, -1)).every((char) => char === emoji), true);
});

test('清洗截断：forceTruncate 在长度恰好等于上限时也补提示', () => {
  const text = '汉'.repeat(10);
  const answer = cleanSessionAnswer(text, {
    allowedCommands: [],
    charLimit: 10,
    truncationNote: '…',
    forceTruncate: true,
  });
  assert.ok(answer.endsWith('…'));
  assert.equal(Array.from(answer).length, 10, '提示计入上限');
});

test('清洗截断：先清洗后计量（HTML 转义变长后仍不超上限）', () => {
  const answer = cleanSessionAnswer('<b>x</b>'.repeat(100), {
    allowedCommands: [],
    charLimit: 30,
    truncationNote: '（已截断）',
    forceTruncate: false,
  });
  assert.ok(Array.from(answer).length <= 30);
  assert.ok(!answer.includes('<b>'), 'HTML 必须已转义');
});

/* ------------------------------------------------------------------ */
/* 5. 工具循环钩子                                                     */
/* ------------------------------------------------------------------ */

test('钩子：返回 undefined 时照常发普通请求（钩子不改变默认路径）', async () => {
  const gateway = makeGateway();
  let hooked = 0;
  const outcome = await requestSessionAnswer(
    { system: 's', user: 'u', layerId: 'L4', jsonMode: true },
    {
      complete: gateway.complete,
      agent: async () => { hooked += 1; return undefined; },
    },
  );
  assert.equal(hooked, 1, '钩子必须被调用一次（接入点存在）');
  assert.equal(outcome.kind, 'gateway');
  assert.equal(gateway.length, 1);
});

test('钩子：返回 ok 时接管本次追问，不再发普通请求', async () => {
  const gateway = makeGateway();
  const outcome = await requestSessionAnswer(
    { system: 's', user: 'u' },
    {
      complete: gateway.complete,
      agent: async ({ system, user }) => {
        assert.equal(system, 's');
        assert.equal(user, 'u');
        return { kind: 'ok', answer: '工具查到的答案', toolCalls: 2 };
      },
    },
  );
  assert.deepEqual(outcome, { kind: 'agent', answer: '工具查到的答案', toolCalls: 2 });
  assert.equal(gateway.length, 0, '钩子接管后不得再发普通请求');
});

test('钩子：返回 failed 时归一成 failed，且不泄露原始异常', async () => {
  const outcome = await requestSessionAnswer(
    { system: 's', user: 'u' },
    {
      complete: async () => makeResult('{"answer":"不应到达"}'),
      agent: async () => ({ kind: 'failed', message: '追问失败：需要查询的资料过多，请缩小问题范围。' }),
    },
  );
  assert.equal(outcome.kind, 'failed');
  assert.match(outcome.kind === 'failed' ? outcome.failure.message : '', /资料过多/);
});

test('钩子：钩子自己抛错时归一成中文失败，不把原始异常抛给调用方', async () => {
  const outcome = await requestSessionAnswer(
    { system: 's', user: 'u' },
    {
      complete: async () => makeResult('{"answer":"不应到达"}'),
      agent: async () => { throw new Error('tool executor exploded'); },
    },
  );
  assert.equal(outcome.kind, 'failed');
  const message = outcome.kind === 'failed' ? outcome.failure.message : '';
  assert.equal(message, SESSION_GENERIC_FAILURE_MESSAGE);
  assert.ok(!message.includes('tool executor exploded'));
});

test('钩子：failed 分支必须带一个真实的 Error，供选区路径「原样上抛」', async () => {
  // 选区路径的契约是 `throw outcome.failure.error`。这里若给 `undefined`，
  // 面板会显示「请求失败：undefined」，把循环写好的中文原因整个丢掉。
  const outcome = await requestSessionAnswer(
    { system: 's', user: 'u' },
    {
      complete: async () => makeResult('{"answer":"不应到达"}'),
      agent: async () => ({ kind: 'failed', message: '追问失败：需要查询的资料过多，请缩小问题范围。' }),
    },
  );
  assert.equal(outcome.kind, 'failed');
  if (outcome.kind !== 'failed') return;
  assert.ok(outcome.failure.error instanceof Error, 'failure.error 必须是 Error 实例');
  assert.equal(outcome.failure.error.name, 'SessionFailureError');
  // 抛出来之后调用方拿到的 msg 必须仍是那句中文（而不是 undefined）。
  assert.equal((outcome.failure.error as Error).message, outcome.failure.message);
});
