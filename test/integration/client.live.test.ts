/**
 * 第二层集成测试：真实网关契约检查（05 §4.2）。
 *
 * 这不是每次提交都跑的测试：只有在设置 `HOVER_AI_LIVE=1`（`npm run test:live`
 * 已经带了这个变量）且有真实凭据时才真正打网关。默认环境下 4 条用例全部
 * `skip`，零网络请求、零成本。
 *
 * 为什么用 `test(..., { skip })` 而不是 `if (LIVE) { test(...) }`：
 * `scripts/run-tests.mjs` 的闸 3 会统计 TAP 里真正的用例条目数，用 if 包住
 * 整份文件时非 live 环境下文件里零个 `test()`，会被判成「空壳测试文件」
 * （G-8 的第二类假绿）而 exit 1。`skip` 的用例仍会产出 TAP 条目，计数正常。
 *
 * 这一层存在的理由（05 §4.2）：网关是内部服务，参数语义随时可能变，
 * 「上次能用」不等于「现在能用」。
 *
 * 调用次数：2 次网络请求（设计上界是 4 次，这里省一半）。
 *   - `GET /v1/models` 1 次：证明网关还在、模型别名还认；
 *   - `POST /v1/chat/completions` 1 次（`jsonMode: true`），一次调用同时验证
 *     `thinking: disabled`（reasoning_tokens === 0）、`response_format` 还支持
 *     （返回文本能被 JSON.parse）、延迟在量级内——三项断言共用一次响应。
 * 其余 3 条用例消费这次调用的缓存结果，不额外发请求。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { LlmClient, listModels } from '../../src/core/llm/client.ts';
import type { CompletionResult } from '../../src/core/llm/client.ts';
import { makeConfig } from '../../src/core/config.ts';
import type { RuntimeConfig } from '../../src/core/config.ts';
import { resolveCredentials, CredentialError } from '../../src/core/credentials.ts';
import type { Credentials } from '../../src/core/credentials.ts';

/** 只有显式打开才跑；`npm run test:live` 会设它。 */
const LIVE = process.env['HOVER_AI_LIVE'] === '1';

/** 非 live 时的跳过原因（会出现在 TAP 的 `# SKIP` 后）。 */
const SKIP_REASON = '未设置 HOVER_AI_LIVE=1，跳过真实网关调用';

/** 延迟上界。故意放宽：服务器侧网络与设计时环境不同，紧边界会误杀。 */
const LATENCY_UPPER_MS = 30_000;

/** 请求超时也要 ≥ 上界，否则断言还没执行就被客户端自己掐断。 */
const LIVE_TIMEOUT_MS = 30_000;

/** 模型别名。改了模型必须先改这里和 `src/core/config.ts`。 */
const EXPECTED_MODEL_ALIAS = 'deepseek-v4.1-flash';

/** 最小 prompt：只要求一句话 JSON，L0 的 66 token 够用。 */
const MINIMAL_MESSAGES = [
  { role: 'system' as const, content: '你是代码讲解员，只输出 JSON' },
  { role: 'user' as const, content: '用一句话说明 int main() 做什么，输出 {"text": "..."}' },
];

/**
 * 取凭据。
 *
 * 能走到这里的只有 live 模式（非 live 的用例已整体 skip）。用户显式要求跑
 * live 时缺凭据应当**失败**而不是静默跳过——否则「live 全绿」可以在一次
 * 网关调用都没发生时成立。`CredentialError` 换成带上下文的普通 Error，
 * 让失败信息直接告诉你缺什么。
 */
function requireLiveCredentials(): Credentials {
  try {
    return resolveCredentials();
  } catch (err) {
    if (err instanceof CredentialError) {
      throw new Error(`HOVER_AI_LIVE=1 但拿不到凭据：${err.message}`);
    }
    throw err;
  }
}

/** 网关根地址来自凭据；其余用默认值，只把超时放宽到延迟上界。 */
function liveConfig(creds: Credentials): RuntimeConfig {
  return makeConfig({ baseUrl: creds.baseUrl, timeoutMs: LIVE_TIMEOUT_MS });
}

/** 打码：日志/断言消息里绝不出现 token 明文。 */
function maskToken(token: string): string {
  return token.length <= 6 ? '***' : `${token.slice(0, 6)}…`;
}

/**
 * 缓存一次 completion 的结果（成功或失败），供 3 条用例共用。
 * 只发 1 次请求：失败后重试由 client.ts 内部处理，不在这里重放。
 */
type CompletionOutcome =
  | { ok: true; result: CompletionResult }
  | { ok: false; error: unknown };

let completionPromise: Promise<CompletionOutcome> | null = null;

function getLiveCompletion(): Promise<CompletionOutcome> {
  if (completionPromise === null) {
    completionPromise = (async (): Promise<CompletionOutcome> => {
      const creds = requireLiveCredentials();
      const client = new LlmClient(liveConfig(creds), creds.token);
      try {
        const result = await client.complete({
          messages: MINIMAL_MESSAGES,
          layerId: 'L0',
          jsonMode: true,
        });
        return { ok: true, result };
      } catch (error) {
        return { ok: false, error };
      }
    })();
  }
  return completionPromise;
}

/** 取共享结果；失败时在调用方这一条用例里报错（带网关错误原文）。 */
async function expectSharedCompletion(): Promise<CompletionResult> {
  const outcome = await getLiveCompletion();
  if (!outcome.ok) {
    throw outcome.error;
  }
  return outcome.result;
}

// ---------------------------------------------------------------------------
// 4 条用例，2 次网络请求（见文件头注释）。
// ---------------------------------------------------------------------------

test('live: 网关可用且模型别名 ' + EXPECTED_MODEL_ALIAS + ' 仍存在', { skip: LIVE ? false : SKIP_REASON }, async () => {
  const creds = requireLiveCredentials();

  const models = await listModels(liveConfig(creds), creds.token);

  assert.ok(models.length > 0, '网关返回的模型列表为空');
  assert.ok(
    models.includes(EXPECTED_MODEL_ALIAS),
    `模型别名 ${EXPECTED_MODEL_ALIAS} 不在了（凭据来源 ${creds.source}，token ${maskToken(creds.token)}）。` +
      `网关当前列表：${models.join(', ') || '（空）'}`,
  );
});

test('live: thinking 仍被关闭（reasoning_tokens === 0）', { skip: LIVE ? false : SKIP_REASON }, async () => {
  const result = await expectSharedCompletion();

  assert.equal(
    result.usage.reasoningTokens,
    0,
    `思考链没关掉：reasoning_tokens=${result.usage.reasoningTokens}，` +
      '说明 `thinking: { type: "disabled" }` 的语义可能变了（05 §4.2）',
  );
  assert.equal(result.finishReason, 'stop', `finish_reason 应为 stop，实际 ${result.finishReason}`);
});

test('live: response_format json_object 仍被支持（返回文本可 JSON.parse）', { skip: LIVE ? false : SKIP_REASON }, async () => {
  const result = await expectSharedCompletion();

  // 网关若忽略 response_format，模型很可能直接回一段自然语言，parse 会炸。
  let parsed: unknown;
  assert.doesNotThrow(() => {
    parsed = JSON.parse(result.text);
  }, `jsonMode 下返回的不是合法 JSON，response_format 可能已失效。原文前 200 字：${result.text.slice(0, 200)}`);

  assert.equal(typeof parsed, 'object', `期望 JSON 对象，实际 ${typeof parsed}`);
  assert.ok(parsed !== null, 'JSON.parse 结果是 null');

  // 字段结构不做硬断言（模型措辞会变，而且这不是契约的重点）；
  // 但 `text` 存在时必须是非空字符串，否则层解析在真实链路上会退化。
  const fields = parsed as Record<string, unknown>;
  if ('text' in fields) {
    assert.equal(typeof fields['text'], 'string', '`text` 字段应为字符串');
    assert.ok((fields['text'] as string).length > 0, '`text` 字段不应为空字符串');
  }
});

test('live: 延迟在量级内（0 < latencyMs < ' + String(LATENCY_UPPER_MS) + '）', { skip: LIVE ? false : SKIP_REASON }, async () => {
  const result = await expectSharedCompletion();

  assert.equal(typeof result.latencyMs, 'number', 'latencyMs 缺失');
  assert.ok(result.latencyMs > 0, `latencyMs 应为正数，实际 ${result.latencyMs}`);
  assert.ok(
    result.latencyMs < LATENCY_UPPER_MS,
    `单次调用耗时 ${result.latencyMs}ms，超过 ${LATENCY_UPPER_MS}ms 的宽松上界（响应模型 ${result.responseModel}）`,
  );
});
