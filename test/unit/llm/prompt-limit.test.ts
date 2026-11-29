/**
 * `LlmClient` 的输入侧 token 护栏（`PromptTooLargeError`）。
 *
 * 单独一个文件而不是塞进 `client.test.ts`：后者属于并发改动区，本文件是本次
 * 新加护栏的全部证据，零共享状态即可独立运行：
 *   node --test --experimental-strip-types --test-reporter=tap test/unit/llm/prompt-limit.test.ts
 *
 * 覆盖点：
 * 1. 超限 → 抛 `PromptTooLargeError`，**且服务器零请求**（护栏在发送前）；
 * 2. 错误带 `estimatedTokens` / `limit` / `promptChars`，且 `toUserMessage` 可读；
 * 3. 未超限 → 正常发送（证明不是把一切都拦掉）；
 * 4. `maxPromptTokens <= 0` → 关闭护栏（标定对照组）；
 * 5. 同一份超限 prompt 只发 0 次请求、不走重试（`maxRetries` 调到 5 也不多发）；
 * 6. 日志事件 `llm.prompt-too-large` 只在超限时出现，字段能区分「确实超限」。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { ServerResponse } from 'node:http';

import { DEFAULT_CONFIG, makeConfig } from '../../../src/core/config.ts';
import type { RuntimeConfig } from '../../../src/core/config.ts';
import {
  LlmClient,
  PromptTooLargeError,
  isPromptTooLargeError,
  promptTokenEstimate,
} from '../../../src/core/llm/client.ts';
import type { ChatMessage } from '../../../src/core/llm/client.ts';
import type { Logger, LogLevel } from '../../../src/core/log.ts';

const FAKE_TOKEN = 'test-token-not-real';

interface TestServer {
  baseUrl: string;
  requests: number;
  close: () => Promise<void>;
}

/** 恒回一个合法 completion 的本地服务器；只统计请求次数。 */
async function startServer(): Promise<TestServer> {
  let requests = 0;
  const server = createServer((req, res) => {
    req.on('data', () => {});
    req.on('end', () => {
      requests += 1;
      const body = JSON.stringify({
        model: 'deepseek-v4-1-flash-261017',
        choices: [
          { index: 0, message: { role: 'assistant', content: '{"text":"ok"}' }, finish_reason: 'stop' },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      });
      const send = (): void => {
        try {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(body);
        } catch {
          // 连接已关，忽略。
        }
      };
      send();
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address !== null && typeof address === 'object');

  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    get requests(): number {
      return requests;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  } as TestServer;
}

/** 记录所有调用的内存 logger。 */
interface RecordingLogger extends Logger {
  calls: { level: LogLevel; event: string; fields?: Record<string, unknown> }[];
}

function makeLogger(): RecordingLogger {
  const calls: RecordingLogger['calls'] = [];
  const record =
    (level: LogLevel) =>
    (event: string, fields?: Record<string, unknown>): void => {
      calls.push({ level, event, ...(fields !== undefined ? { fields } : {}) });
    };
  return { calls, debug: record('debug'), info: record('info'), warn: record('warn'), error: record('error') };
}

/** 造一个必然超过 `tokens` 的纯 ASCII 消息（1 字符 ≈ 1/3.5 token）。 */
function bigMessage(tokens: number): ChatMessage[] {
  return [{ role: 'user', content: 'x'.repeat(tokens * 4) }];
}

function clientFor(
  server: TestServer,
  overrides: Partial<RuntimeConfig> = {},
  logger?: Logger,
): LlmClient {
  return new LlmClient(makeConfig({ baseUrl: server.baseUrl, maxRetries: 0, ...overrides }), FAKE_TOKEN, logger);
}

test('超限：抛 PromptTooLargeError，且一个请求都不发', async () => {
  const server = await startServer();
  try {
    const messages = bigMessage(500);
    const estimate = promptTokenEstimate(messages);
    const client = clientFor(server, { maxPromptTokens: 100 });

    await assert.rejects(
      client.complete({ messages }),
      (err: unknown) => {
        assert.ok(err instanceof PromptTooLargeError, `期望 PromptTooLargeError，实际 ${String(err)}`);
        assert.equal(err.estimatedTokens, estimate);
        assert.equal(err.limit, 100);
        assert.ok(err.promptChars > 0, 'promptChars 必须带上，排障要它区分「真超」与「估算离谱」');
        return true;
      },
    );
    assert.equal(server.requests, 0, '护栏必须在发送前生效，一个包都不能发出去');
  } finally {
    await server.close();
  }
});

test('超限：错误名与 toUserMessage 可读（含估算值与上限）', () => {
  const err = new PromptTooLargeError(59_819, 8192, 207_505);
  assert.equal(err.name, 'PromptTooLargeError');
  assert.match(err.message, /59,?819|59819/);
  assert.match(err.message, /8192/);
  assert.match(err.toUserMessage(), /调大 hoverAi\.maxPromptTokens/);
  assert.ok(isPromptTooLargeError(err));
  assert.equal(isPromptTooLargeError(new Error('x')), false);
});

test('未超限：正常发送并返回结果（证明护栏不是把一切都拦掉）', async () => {
  const server = await startServer();
  try {
    const client = clientFor(server, { maxPromptTokens: 8192 });
    const result = await client.complete({ messages: [{ role: 'user', content: '你好' }] });
    assert.equal(result.text, '{"text":"ok"}');
    assert.equal(server.requests, 1);
  } finally {
    await server.close();
  }
});

test('maxPromptTokens <= 0：关闭护栏（标定对照组）', async () => {
  const server = await startServer();
  try {
    const client = clientFor(server, { maxPromptTokens: 0 });
    await client.complete({ messages: bigMessage(2000) });
    assert.equal(server.requests, 1, '关闭护栏时必须照常发送');
  } finally {
    await server.close();
  }
});

test('默认阈值存在且保守（不依赖显式覆盖的用例才能守住默认值）', () => {
  // 只断言"存在且是正数"不够——把默认值误设成 1 也会过。这里钉住一条语义：
  // 默认值必须容得下探针里最大的健康 prompt（约 2,039 tokens），
  // 否则正常函数都会被拦。下限取 4096 远宽于该观测，同时远小于病态样例（≥17k）。
  assert.ok(
    Number.isFinite(DEFAULT_CONFIG.maxPromptTokens) && DEFAULT_CONFIG.maxPromptTokens >= 4096,
    `默认 maxPromptTokens=${String(DEFAULT_CONFIG.maxPromptTokens)} 太小，连正常函数都会被拦`,
  );
});

test('默认阈值：走 makeConfig 无覆盖时，超大 prompt 也被拦（不改上限的路径）', async () => {
  const server = await startServer();
  try {
    // 不传 maxPromptTokens：用 DEFAULT_CONFIG 的那一份。3 倍于默认值，必超。
    const client = new LlmClient(
      makeConfig({ baseUrl: server.baseUrl, maxRetries: 0 }),
      FAKE_TOKEN,
    );
    const messages = bigMessage(DEFAULT_CONFIG.maxPromptTokens * 3);
    const estimate = promptTokenEstimate(messages);
    await assert.rejects(
      client.complete({ messages }),
      (err: unknown) => {
        assert.ok(err instanceof PromptTooLargeError, `期望 PromptTooLargeError，实际 ${String(err)}`);
        // 错误信息里必须同时含「实际估算值」与「阈值」两个数——这是用户能据以行动的唯一信息。
        const msg = err.message;
        assert.ok(msg.includes(String(DEFAULT_CONFIG.maxPromptTokens)), `信息缺阈值 ${DEFAULT_CONFIG.maxPromptTokens}：${msg}`);
        assert.ok(msg.includes(String(estimate)), `信息缺实际估算值 ${estimate}：${msg}`);
        assert.equal(err.estimatedTokens, estimate);
        assert.equal(err.limit, DEFAULT_CONFIG.maxPromptTokens);
        return true;
      },
    );
    assert.equal(server.requests, 0);
  } finally {
    await server.close();
  }
});

test('超限不进重试链：maxRetries=5 也零请求（重试必得同样结果）', async () => {
  const server = await startServer();
  try {
    const client = clientFor(server, { maxPromptTokens: 50, maxRetries: 5 });
    await assert.rejects(client.complete({ messages: bigMessage(300) }), PromptTooLargeError);
    assert.equal(server.requests, 0, '同一段代码的估算每次一样，重试只会白等');
  } finally {
    await server.close();
  }
});

test('日志：llm.prompt-too-large 只在超限时出现，字段可判定「确实超限」', async () => {
  const server = await startServer();
  try {
    const logger = makeLogger();
    const blocked = clientFor(server, { maxPromptTokens: 50 }, logger);
    await assert.rejects(blocked.complete({ messages: bigMessage(300) }), PromptTooLargeError);

    const hits = logger.calls.filter((c) => c.event === 'llm.prompt-too-large');
    assert.equal(hits.length, 1, '超限应恰好记一条');
    assert.equal(hits[0]?.level, 'warn');
    const f = hits[0]?.fields ?? {};
    assert.ok(typeof f['promptTokens'] === 'number' && (f['promptTokens'] as number) > 50);
    assert.equal(f['limit'], 50);
    assert.equal(f['estimator'], 'heuristic', '必须标明估算器是启发式，不是真实 usage');
    assert.ok((f['promptChars'] as number) > 0);

    // 未超限的请求不该记这个事件。
    logger.calls.length = 0;
    const ok = clientFor(server, { maxPromptTokens: 8192 }, logger);
    await ok.complete({ messages: [{ role: 'user', content: '你好' }] });
    assert.equal(
      logger.calls.filter((c) => c.event === 'llm.prompt-too-large').length,
      0,
      '未超限不该出现超限日志',
    );
  } finally {
    await server.close();
  }
});
