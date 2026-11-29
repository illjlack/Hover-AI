import test from 'node:test';
import assert from 'node:assert/strict';

import {
  GatewayError,
  classifyHttpError,
  classifyNetworkError,
} from '../../../src/core/llm/errors.ts';
import type { ErrorKind } from '../../../src/core/llm/errors.ts';

/** 05 §4.1 的全部 kind。遍历它保证 toUserMessage 覆盖每个分支。 */
const ALL_KINDS: readonly ErrorKind[] = [
  'auth',
  'model',
  'rate-limit',
  'server',
  'timeout',
  'cancelled',
  'network',
  'truncated',
  'bad-json',
  'unknown',
];

/** 断言一条中文用户消息：非空、无堆栈痕迹。 */
function assertUserMessage(kind: ErrorKind): string {
  const err = new GatewayError(kind, '底层原因', { retryable: false });
  const message = err.toUserMessage();
  assert.ok(message.length > 0, `${kind} 的 toUserMessage 为空`);
  assert.ok(!message.includes('\n    at '), `${kind} 的消息含堆栈痕迹：${message}`);
  assert.ok(!message.includes('undefined'), `${kind} 的消息含 undefined：${message}`);
  return message;
}

test('classifyHttpError: 401 → auth，不重试', () => {
  const err = classifyHttpError(401, '{"error":{"message":"Invalid token"}}');
  assert.equal(err.kind, 'auth');
  assert.equal(err.retryable, false);
  assert.equal(err.status, 401);
});

test('classifyHttpError: 401 的 body 不是 JSON 也能归为 auth', () => {
  // 网关有时返回纯文本 "Invalid token"，此时 parseErrorBody 走 catch 分支。
  const err = classifyHttpError(401, 'Invalid token');
  assert.equal(err.kind, 'auth');
  assert.equal(err.retryable, false);
  assert.ok(err.message.includes('Invalid token'));
});

test('classifyHttpError: 200 + invalid_token 也归为 auth（先看 code 再看状态码）', () => {
  const err = classifyHttpError(200, '{"error":{"code":"invalid_token","message":"bad"}}');
  assert.equal(err.kind, 'auth');
  assert.equal(err.retryable, false);
});

test('classifyHttpError: 503 + model_not_found → model，不重试', () => {
  // 实测模型名写错返回 503，若不先看 code 会误判成可重试的 5xx，
  // 白白重试两次。
  const err = classifyHttpError(503, '{"error":{"code":"model_not_found"}}');
  assert.equal(err.kind, 'model');
  assert.equal(err.retryable, false);
  assert.equal(err.status, 503);
});

test('classifyHttpError: 状态码非 5xx 但消息含 "model not found" → model', () => {
  const err = classifyHttpError(404, '{"error":{"message":"The model xyz was not found"}}');
  assert.equal(err.kind, 'model');
  assert.equal(err.retryable, false);
});

test('classifyHttpError: 500 + Database error → server，可重试', () => {
  const err = classifyHttpError(500, 'Database error, please contact the administrator');
  assert.equal(err.kind, 'server');
  assert.equal(err.retryable, true);
  assert.equal(err.status, 500);
});

test('classifyHttpError: 502/504 等其它 5xx 也归 server', () => {
  for (const status of [502, 503, 504, 599]) {
    const err = classifyHttpError(status, '');
    assert.equal(err.kind, 'server', `status=${status} 应归 server`);
    assert.equal(err.retryable, true);
  }
});

test('classifyHttpError: 429 → rate-limit，可重试', () => {
  const err = classifyHttpError(429, '{"error":{"message":"Too many requests"}}');
  assert.equal(err.kind, 'rate-limit');
  assert.equal(err.retryable, true);
  assert.equal(err.status, 429);
});

test('classifyHttpError: 其它状态码（400/403/404）落到 unknown，不重试', () => {
  for (const status of [400, 403, 404]) {
    const err = classifyHttpError(status, '{"error":{"message":"whatever"}}');
    assert.equal(err.kind, 'unknown', `status=${status} 应归 unknown`);
    assert.equal(err.retryable, false);
    assert.equal(err.status, status);
  }
});

test('classifyHttpError: 从消息里抠出 request id', () => {
  const err = classifyHttpError(
    500,
    '{"error":{"message":"boom (request id: abc-123)"}}',
  );
  assert.equal(err.requestId, 'abc-123');
});

test('classifyHttpError: body 不是 JSON 时 message 截到 200 字符以内', () => {
  const long = 'x'.repeat(500);
  const err = classifyHttpError(500, long);
  assert.equal(err.message.length, 200);
});

test('classifyNetworkError: TimeoutError → timeout，可重试，消息带毫秒数', () => {
  const raw = new Error('The operation was aborted due to timeout');
  raw.name = 'TimeoutError';
  const err = classifyNetworkError(raw, 20_000);
  assert.equal(err.kind, 'timeout');
  assert.equal(err.retryable, true);
  assert.ok(err.message.includes('20000ms'));
});

test('classifyNetworkError: AbortError → cancelled，不可重试', () => {
  // node v22.23.2 实测：用户 controller.abort() 抛 DOMException(name=AbortError)，
  // AbortSignal.timeout() 抛 DOMException(name=TimeoutError)，两者可区分。
  const raw = new Error('This operation was aborted');
  raw.name = 'AbortError';
  const err = classifyNetworkError(raw, 5000);
  assert.equal(err.kind, 'cancelled');
  assert.equal(err.retryable, false);
  assert.ok(err.toUserMessage().includes('取消'), '消息应说明是取消而非超时');
  assert.ok(!err.toUserMessage().includes('超时'), '不该把用户取消说成超时');
});

test('classifyNetworkError: fetch failed → network，可重试', () => {
  const err = classifyNetworkError(new TypeError('fetch failed'), 20_000);
  assert.equal(err.kind, 'network');
  assert.equal(err.retryable, true);
  assert.ok(err.message.includes('fetch failed'));
});

test('classifyNetworkError: timeout 与 network 的 cause 都保留原始错误', () => {
  const raw = new TypeError('fetch failed');
  const err = classifyNetworkError(raw, 1000);
  assert.equal(err.cause, raw);
});

test('GatewayError: 未传 status/requestId 时这两个字段不存在', () => {
  const err = new GatewayError('auth', 'x', { retryable: false });
  assert.equal(err.status, undefined);
  assert.equal(err.requestId, undefined);
  assert.equal(err.name, 'GatewayError');
});

test('GatewayError: status/requestId 传入时可见', () => {
  const err = new GatewayError('server', 'x', { retryable: true, status: 503, requestId: 'r-1' });
  assert.equal(err.status, 503);
  assert.equal(err.requestId, 'r-1');
});

test('GatewayError: cause 在传 undefined 时不挂 cause', () => {
  const err = new GatewayError('unknown', 'x', { retryable: false, cause: undefined });
  assert.equal('cause' in err, false);
});

test('toUserMessage: 每个 ErrorKind 都返回非空中文串且不含堆栈', () => {
  for (const kind of ALL_KINDS) {
    const message = assertUserMessage(kind);
    // 中文：至少含一个汉字（一-鿿）。
    assert.match(message, /[一-鿿]/, `${kind} 的消息不含中文：${message}`);
  }
});

test('toUserMessage: auth 提示检查 ANTHROPIC_AUTH_TOKEN', () => {
  assertUserMessage('auth');
  const message = new GatewayError('auth', 'x', { retryable: false }).toUserMessage();
  assert.ok(message.includes('ANTHROPIC_AUTH_TOKEN'));
});

test('toUserMessage: model 提示检查 hoverAi.model', () => {
  const message = new GatewayError('model', 'model_not_found', { retryable: false }).toUserMessage();
  assert.ok(message.includes('hoverAi.model'));
  assert.ok(message.includes('model_not_found'), '应带出底层原因');
});

test('toUserMessage: model 提示不含任何本地文件路径（打包后 docs/ 不在产物里）', () => {
  // 回归保护：`.vscodeignore` 排除了 `docs/**`，打包后的扩展里没有这些文件。
  // 消息里出现 `docs/` 或 `.md` 文件名，就等于让用户在发布版里找一个不存在的文件。
  const message = new GatewayError('model', 'model_not_found', { retryable: false }).toUserMessage();
  assert.ok(!message.includes('docs/'), `model 消息不该指向 docs/ 路径：${message}`);
  assert.ok(!message.includes('.md'), `model 消息不该指向 .md 文件：${message}`);
  // 仍要给出可操作的下一步。
  assert.ok(message.includes('hoverAi.model') || message.includes('网关管理员'), `应给出可操作提示：${message}`);
});

test('toUserMessage: truncated 提示调大 maxOutputTokens', () => {
  const message = new GatewayError('truncated', 'x', { retryable: true }).toUserMessage();
  assert.ok(message.includes('maxOutputTokens'));
});

test('toUserMessage: unknown 走默认分支仍带底层原因', () => {
  const message = new GatewayError('unknown', '神秘故障', { retryable: false }).toUserMessage();
  assert.ok(message.includes('神秘故障'));
});

test('toUserMessage: cancelled 说明是用户取消，不是超时', () => {
  const message = new GatewayError('cancelled', '请求已被调用方取消', { retryable: false }).toUserMessage();
  assert.ok(message.includes('取消'));
  assert.ok(!message.includes('超时'));
});

test('classifyNetworkError: AbortError 与 TimeoutError 分类不同（实证差异）', () => {
  // 两者都是 DOMException，唯一稳定的区分点是 name（node v22.23.2 实测：
  // abort() → AbortError/code 20；AbortSignal.timeout() → TimeoutError/code 23）。
  const userAbort = new DOMException('This operation was aborted', 'AbortError');
  const ownTimeout = new DOMException('The operation was aborted due to timeout', 'TimeoutError');
  const a = classifyNetworkError(userAbort, 1000);
  const b = classifyNetworkError(ownTimeout, 1000);
  assert.equal(a.kind, 'cancelled');
  assert.equal(a.retryable, false);
  assert.equal(b.kind, 'timeout');
  assert.equal(b.retryable, true);
});
