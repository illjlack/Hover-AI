import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { ServerResponse } from 'node:http';

// 注：M1 实测 24 次真实调用（12 样本 × 冷热）finishReason 全部为 stop，
// 本文件覆盖的 truncated 路径从未在真实数据上触发。这是合成测试，不是实测证据。
// 详见 docs/notes/m1-report.md。

import { makeConfig } from '../../../src/core/config.ts';
import type { RuntimeConfig } from '../../../src/core/config.ts';
import {
  LlmClient,
  listModels,
  promptTokenEstimate,
} from '../../../src/core/llm/client.ts';
import type { ChatMessage, CompletionResult } from '../../../src/core/llm/client.ts';
import { GatewayError } from '../../../src/core/llm/errors.ts';
import type { ErrorKind } from '../../../src/core/llm/errors.ts';

/** 假令牌。测试里绝不使用真实 token。 */
const FAKE_TOKEN = 'test-token-not-real';

/** 一条被服务器捕获的请求（05 §4.2 第一层：fixture 回放的观测点）。 */
interface CapturedRequest {
  method: string;
  url: string;
  body: string;
  authorization: string | undefined;
}

/** 请求体里我们关心的字段（对应 client.ts 的 completeOnce 构造）。 */
interface CapturedBody {
  model?: string;
  messages?: ChatMessage[];
  max_tokens?: number;
  temperature?: number;
  thinking?: { type?: string };
  stream?: boolean;
  response_format?: { type?: string };
}

/** 本地回放服务器：按请求序号决定怎么回。 */
type Reply = (res: ServerResponse, request: CapturedRequest) => void;

interface TestServer {
  baseUrl: string;
  requests: CapturedRequest[];
  close: () => Promise<void>;
}

/**
 * 起一个本地 node:http 服务器，记录收到的每个请求。
 *
 * 用内置 http 而不是 undici/nock：Node 内置 fetch 只暴露 fetch 本身，
 * MockAgent 需要额外依赖（05 §4.2 明确不引入）。
 */
async function startServer(reply: Reply): Promise<TestServer> {
  const requests: CapturedRequest[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
    });
    req.on('end', () => {
      const captured: CapturedRequest = {
        method: req.method ?? '',
        url: req.url ?? '',
        body: Buffer.concat(chunks).toString('utf8'),
        authorization: req.headers.authorization,
      };
      requests.push(captured);
      reply(res, captured);
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });

  const address = server.address();
  assert.ok(address !== null && typeof address === 'object', '服务器没有拿到监听地址');

  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        // 先断开挂着的连接（超时用例里客户端已取消、服务器还压着一个延迟响应），
        // 否则 server.close 会一直等 keep-alive 连接结束，测试进程不退出。
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/** 回一个 JSON 响应。 */
function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(payload));
}

/** 回一个原样文本（用于造非法 JSON）。 */
function sendRaw(res: ServerResponse, status: number, text: string): void {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(text);
}

/** 延迟回包；客户端中途 abort 时写入可能抛错，吞掉即可。 */
function sendJsonLater(res: ServerResponse, status: number, payload: unknown, delayMs: number): void {
  setTimeout(() => {
    try {
      sendJson(res, status, payload);
    } catch {
      // 连接已被客户端关闭，忽略。
    }
  }, delayMs);
}

/** 正常 chat completion 的响应形状（与网关实测一致）。 */
function completionPayload(overrides: {
  content?: string;
  finishReason?: string;
  model?: string;
  usage?: unknown;
} = {}): unknown {
  return {
    id: 'chatcmpl-test',
    model: overrides.model ?? 'deepseek-v4-1-flash-261017',
    choices: [
      {
        index: 0,
        message: { role: 'assistant', content: overrides.content ?? '{"text":"帧同步"}' },
        finish_reason: overrides.finishReason ?? 'stop',
      },
    ],
    usage: overrides.usage ?? {
      prompt_tokens: 1200,
      completion_tokens: 40,
      prompt_tokens_details: { cached_tokens: 0 },
      completion_tokens_details: { reasoning_tokens: 0 },
    },
  };
}

/** 解析请求体。 */
function parseBody(request: CapturedRequest): CapturedBody {
  return JSON.parse(request.body) as CapturedBody;
}

/** 造一个客户端；默认关闭重试以免测试等 0.5s/1.5s。 */
function makeClient(baseUrl: string, overrides: Partial<RuntimeConfig> = {}): LlmClient {
  const config = makeConfig({ baseUrl, maxRetries: 0, ...overrides });
  return new LlmClient(config, FAKE_TOKEN);
}

/** 断言 promise 抛出指定 kind 的 GatewayError，并返回它。 */
async function rejectsWithKind(
  promise: Promise<unknown>,
  kind: ErrorKind,
): Promise<GatewayError> {
  try {
    await promise;
  } catch (err) {
    assert.ok(err instanceof GatewayError, `期望 GatewayError，实际 ${String(err)}`);
    assert.equal(err.kind, kind);
    return err;
  }
  assert.fail(`期望抛出 kind=${kind} 的 GatewayError，实际成功返回`);
}

const MESSAGES: ChatMessage[] = [{ role: 'user', content: '解释这个函数' }];

// ---------------------------------------------------------------------------
// 成功路径
// ---------------------------------------------------------------------------

test('complete: 成功路径返回 text / usage 四字段 / responseModel / latencyMs / finishReason', async () => {
  const server = await startServer((res) => {
    sendJson(res, 200, completionPayload({
      content: '{"text":"这是解释"}',
      usage: {
        prompt_tokens: 1200,
        completion_tokens: 40,
        prompt_tokens_details: { cached_tokens: 2560 },
        completion_tokens_details: { reasoning_tokens: 7 },
      },
    }));
  });
  try {
    const result: CompletionResult = await makeClient(server.baseUrl).complete({ messages: MESSAGES });
    assert.equal(result.text, '{"text":"这是解释"}');
    assert.deepEqual(result.usage, {
      promptTokens: 1200,
      completionTokens: 40,
      cachedTokens: 2560,
      reasoningTokens: 7,
    });
    assert.equal(result.responseModel, 'deepseek-v4-1-flash-261017');
    assert.equal(result.finishReason, 'stop');
    assert.equal(typeof result.latencyMs, 'number');
    assert.ok(Number.isFinite(result.latencyMs));
    assert.ok(result.latencyMs >= 0);
  } finally {
    await server.close();
  }
});

test('complete: 打到 /v1/chat/completions，带 Bearer 令牌', async () => {
  const server = await startServer((res) => {
    sendJson(res, 200, completionPayload());
  });
  try {
    await makeClient(server.baseUrl).complete({ messages: MESSAGES });
    const request = server.requests[0];
    assert.ok(request, '服务器应收到 1 个请求');
    assert.equal(request.method, 'POST');
    assert.equal(request.url, '/v1/chat/completions');
    assert.equal(request.authorization, `Bearer ${FAKE_TOKEN}`);
  } finally {
    await server.close();
  }
});

test('complete: baseUrl 末尾斜杠不会拼出双斜杠', async () => {
  const server = await startServer((res) => {
    sendJson(res, 200, completionPayload());
  });
  try {
    await makeClient(`${server.baseUrl}//`).complete({ messages: MESSAGES });
    assert.equal(server.requests[0]?.url, '/v1/chat/completions');
  } finally {
    await server.close();
  }
});

test('complete: 响应缺 usage 时四个字段补 0，缺 model/finish_reason 时给空串/unknown', async () => {
  const server = await startServer((res) => {
    sendJson(res, 200, { choices: [{ message: { content: 'ok' } }] });
  });
  try {
    const result = await makeClient(server.baseUrl).complete({ messages: MESSAGES });
    assert.deepEqual(result.usage, {
      promptTokens: 0,
      completionTokens: 0,
      cachedTokens: 0,
      reasoningTokens: 0,
    });
    assert.equal(result.responseModel, '');
    assert.equal(result.finishReason, 'unknown');
  } finally {
    await server.close();
  }
});

// ---------------------------------------------------------------------------
// 请求体构造
// ---------------------------------------------------------------------------

test('请求体: model / thinking.disabled / stream=false / temperature=0.2', async () => {
  const server = await startServer((res) => {
    sendJson(res, 200, completionPayload());
  });
  try {
    await makeClient(server.baseUrl).complete({ messages: MESSAGES });
    const request = server.requests[0];
    assert.ok(request, '服务器应收到 1 个请求');
    const body = parseBody(request);
    assert.equal(body.model, 'deepseek-v4.1-flash');
    assert.equal(body.thinking?.type, 'disabled');
    assert.equal(body.stream, false);
    assert.equal(body.temperature, 0.2);
    assert.deepEqual(body.messages, MESSAGES);
  } finally {
    await server.close();
  }
});

test('请求体: layerId=L0 → max_tokens=66', async () => {
  const server = await startServer((res) => {
    sendJson(res, 200, completionPayload());
  });
  try {
    await makeClient(server.baseUrl).complete({ messages: MESSAGES, layerId: 'L0' });
    assert.equal(parseBody(server.requests[0] as CapturedRequest).max_tokens, 66);
  } finally {
    await server.close();
  }
});

test('请求体: layerId=L3 → max_tokens=710', async () => {
  const server = await startServer((res) => {
    sendJson(res, 200, completionPayload());
  });
  try {
    await makeClient(server.baseUrl).complete({ messages: MESSAGES, layerId: 'L3' });
    assert.equal(parseBody(server.requests[0] as CapturedRequest).max_tokens, 710);
  } finally {
    await server.close();
  }
});

test('请求体: 不传 layerId → 用全局 cap（800）', async () => {
  const server = await startServer((res) => {
    sendJson(res, 200, completionPayload());
  });
  try {
    await makeClient(server.baseUrl).complete({ messages: MESSAGES });
    assert.equal(parseBody(server.requests[0] as CapturedRequest).max_tokens, 800);
  } finally {
    await server.close();
  }
});

test('请求体: cap 调小会压低分层值；显式 maxTokens 覆盖一切', async () => {
  const server = await startServer((res) => {
    sendJson(res, 200, completionPayload());
  });
  try {
    const client = makeClient(server.baseUrl, { maxOutputTokens: 300 });
    await client.complete({ messages: MESSAGES, layerId: 'L3' });
    await client.complete({ messages: MESSAGES, layerId: 'L3', maxTokens: 500 });
    await client.complete({ messages: MESSAGES, layerId: 'L3', temperature: 1 });
    assert.equal(parseBody(server.requests[0] as CapturedRequest).max_tokens, 300);
    assert.equal(parseBody(server.requests[1] as CapturedRequest).max_tokens, 500);
    const third = parseBody(server.requests[2] as CapturedRequest);
    assert.equal(third.max_tokens, 300);
    assert.equal(third.temperature, 1);
  } finally {
    await server.close();
  }
});

test('请求体: jsonMode=true → response_format.type=json_object', async () => {
  const server = await startServer((res) => {
    sendJson(res, 200, completionPayload());
  });
  try {
    await makeClient(server.baseUrl).complete({ messages: MESSAGES, jsonMode: true });
    assert.equal(parseBody(server.requests[0] as CapturedRequest).response_format?.type, 'json_object');
  } finally {
    await server.close();
  }
});

test('请求体: 不开 jsonMode 时不带 response_format 键', async () => {
  const server = await startServer((res) => {
    sendJson(res, 200, completionPayload());
  });
  try {
    await makeClient(server.baseUrl).complete({ messages: MESSAGES });
    const body = parseBody(server.requests[0] as CapturedRequest);
    assert.equal('response_format' in body, false);
  } finally {
    await server.close();
  }
});

// ---------------------------------------------------------------------------
// 错误路径
// ---------------------------------------------------------------------------

test('finish_reason=length → GatewayError truncated，可重试', async () => {
  const server = await startServer((res) => {
    sendJson(res, 200, completionPayload({ content: '{"text":"半截', finishReason: 'length' }));
  });
  try {
    const err = await rejectsWithKind(
      makeClient(server.baseUrl).complete({ messages: MESSAGES }),
      'truncated',
    );
    assert.equal(err.retryable, true);
    assert.ok(err.message.includes('max_tokens'));
    assert.equal(server.requests.length, 1);
  } finally {
    await server.close();
  }
});

test('truncated 重试：第二次请求的 max_tokens 放大 50%（05 §4.1 / R7）', async () => {
  // layerId=L3 → 710，cap 800 → 首次 710；重试 min(ceil(710×1.5)=1065, 800)=800。
  let calls = 0;
  const server = await startServer((res) => {
    calls += 1;
    if (calls === 1) sendJson(res, 200, completionPayload({ finishReason: 'length' }));
    else sendJson(res, 200, completionPayload({ content: '{"text":"补全"}' }));
  });
  try {
    const result = await makeClient(server.baseUrl, { maxRetries: 1 }).complete({
      messages: MESSAGES,
      layerId: 'L3',
    });
    assert.equal(result.text, '{"text":"补全"}');
    assert.equal(server.requests.length, 2);
    assert.equal(parseBody(server.requests[0] as CapturedRequest).max_tokens, 710);
    assert.equal(parseBody(server.requests[1] as CapturedRequest).max_tokens, 800, '放大后不得超过 cap');
  } finally {
    await server.close();
  }
});

test('truncated 重试：未到 cap 时按 1.5 倍精确放大', async () => {
  // maxOutputTokens=1000、layerId=L3(710) → 首次 710；重试 ceil(1065, 1000 cap)=1000。
  // 换成 cap=2000 看精确倍数：首次 710 → 重试 1065。
  let calls = 0;
  const server = await startServer((res) => {
    calls += 1;
    if (calls === 1) sendJson(res, 200, completionPayload({ finishReason: 'length' }));
    else sendJson(res, 200, completionPayload());
  });
  try {
    await makeClient(server.baseUrl, { maxRetries: 1, maxOutputTokens: 2000 }).complete({
      messages: MESSAGES,
      layerId: 'L3',
    });
    assert.equal(parseBody(server.requests[1] as CapturedRequest).max_tokens, 1065);
  } finally {
    await server.close();
  }
});

test('truncated 重试：已经顶到 cap 仍是 length → 不再重试，只发 1 次', async () => {
  // 首次就已等于 cap（无 layerId、maxOutputTokens=800 → 直接 800）。
  // 放大到同样 800 无意义，必须立刻抛，而不是白等退避。
  const server = await startServer((res) => {
    sendJson(res, 200, completionPayload({ finishReason: 'length' }));
  });
  try {
    const err = await rejectsWithKind(
      makeClient(server.baseUrl, { maxRetries: 2 }).complete({ messages: MESSAGES }),
      'truncated',
    );
    assert.equal(err.retryable, true);
    assert.equal(server.requests.length, 1, '到 cap 后不该再发重试请求');
  } finally {
    await server.close();
  }
});

test('truncated 重试只发生一次：maxRetries=3 时最多 2 次请求（05 §4.1「重试一次」）', async () => {
  // 服务器始终回 length。首次 710 → 放大到 800（cap）；800 仍截断后必须停，
  // 不能因为 maxRetries=3 再发第三次同样的 800。
  const server = await startServer((res) => {
    sendJson(res, 200, completionPayload({ finishReason: 'length' }));
  });
  try {
    await rejectsWithKind(
      makeClient(server.baseUrl, { maxRetries: 3 }).complete({ messages: MESSAGES, layerId: 'L3' }),
      'truncated',
    );
    assert.equal(server.requests.length, 2, '1 次原始 + 1 次放大重试，之后不再重试');
    assert.equal(parseBody(server.requests[1] as CapturedRequest).max_tokens, 800);
  } finally {
    await server.close();
  }
});

test('401 → auth，且不重试（默认 maxRetries=2 也只收到 1 次请求）', async () => {
  const server = await startServer((res) => {
    sendRaw(res, 401, '{"error":{"message":"Invalid token"}}');
  });
  try {
    const config = makeConfig({ baseUrl: server.baseUrl }); // 保持默认 maxRetries=2
    const err = await rejectsWithKind(
      new LlmClient(config, FAKE_TOKEN).complete({ messages: MESSAGES }),
      'auth',
    );
    assert.equal(err.retryable, false);
    assert.equal(err.status, 401);
    assert.equal(server.requests.length, 1, 'auth 错误不该重试');
  } finally {
    await server.close();
  }
});

test('400 → unknown，不重试', async () => {
  const server = await startServer((res) => {
    sendRaw(res, 400, '{"error":{"message":"bad request"}}');
  });
  try {
    const config = makeConfig({ baseUrl: server.baseUrl });
    const err = await rejectsWithKind(
      new LlmClient(config, FAKE_TOKEN).complete({ messages: MESSAGES }),
      'unknown',
    );
    assert.equal(err.retryable, false);
    assert.equal(server.requests.length, 1);
  } finally {
    await server.close();
  }
});

test('500 → 可重试：maxRetries=0 时只发 1 次并立即失败', async () => {
  const server = await startServer((res) => {
    sendRaw(res, 500, 'Database error, please contact the administrator');
  });
  try {
    const err = await rejectsWithKind(
      makeClient(server.baseUrl).complete({ messages: MESSAGES }),
      'server',
    );
    assert.equal(err.retryable, true);
    assert.equal(server.requests.length, 1);
  } finally {
    await server.close();
  }
});

test('500 → maxRetries=1 时共发 2 次（1 原始 + 1 重试）', async () => {
  // 重试间隔 500ms（源码常量，不改）。用 maxRetries=1 验证"次数上限"的
  // 语义，同时避免默认 maxRetries=2 的 0.5s + 1.5s 两次等待。
  const server = await startServer((res) => {
    sendRaw(res, 500, 'Database error, please contact the administrator');
  });
  try {
    const err = await rejectsWithKind(
      makeClient(server.baseUrl, { maxRetries: 1 }).complete({ messages: MESSAGES }),
      'server',
    );
    assert.equal(err.retryable, true);
    assert.equal(server.requests.length, 2, '1 次原始 + 1 次重试');
  } finally {
    await server.close();
  }
});

test('500 后恢复：重试拿到 200 时正常返回', async () => {
  let calls = 0;
  const server = await startServer((res) => {
    calls += 1;
    if (calls === 1) sendRaw(res, 500, 'Database error');
    else sendJson(res, 200, completionPayload({ content: '恢复' }));
  });
  try {
    const result = await makeClient(server.baseUrl, { maxRetries: 1 }).complete({
      messages: MESSAGES,
    });
    assert.equal(result.text, '恢复');
    assert.equal(server.requests.length, 2);
  } finally {
    await server.close();
  }
});

test('响应不是合法 JSON → bad-json，不重试（默认 maxRetries=2）', async () => {
  const server = await startServer((res) => {
    sendRaw(res, 200, '这不是 JSON');
  });
  try {
    const config = makeConfig({ baseUrl: server.baseUrl });
    const err = await rejectsWithKind(
      new LlmClient(config, FAKE_TOKEN).complete({ messages: MESSAGES }),
      'bad-json',
    );
    assert.equal(err.retryable, false);
    assert.equal(server.requests.length, 1, 'bad-json 不该重试');
  } finally {
    await server.close();
  }
});

test('响应缺 choices[0].message.content → bad-json', async () => {
  const server = await startServer((res) => {
    sendJson(res, 200, { choices: [{ message: {} }] });
  });
  try {
    const err = await rejectsWithKind(
      makeClient(server.baseUrl).complete({ messages: MESSAGES }),
      'bad-json',
    );
    assert.ok(err.message.includes('choices[0].message.content'));
    assert.equal(server.requests.length, 1);
  } finally {
    await server.close();
  }
});

test('响应没有 choices 数组 → bad-json', async () => {
  const server = await startServer((res) => {
    sendJson(res, 200, {});
  });
  try {
    await rejectsWithKind(
      makeClient(server.baseUrl).complete({ messages: MESSAGES }),
      'bad-json',
    );
  } finally {
    await server.close();
  }
});

test('超时：timeoutMs=50、服务器延迟 500ms → timeout 类错误', async () => {
  const server = await startServer((res) => {
    sendJsonLater(res, 200, completionPayload(), 500);
  });
  try {
    const err = await rejectsWithKind(
      makeClient(server.baseUrl, { timeoutMs: 50 }).complete({ messages: MESSAGES }),
      'timeout',
    );
    assert.equal(err.retryable, true);
    assert.ok(err.message.includes('50ms'));
  } finally {
    await server.close();
  }
});

test('外部 signal 已取消 → cancelled（不可重试，不报"超时"）', async () => {
  const server = await startServer((res) => {
    sendJson(res, 200, completionPayload());
  });
  try {
    const controller = new AbortController();
    controller.abort();
    const err = await rejectsWithKind(
      makeClient(server.baseUrl).complete({ messages: MESSAGES, signal: controller.signal }),
      'cancelled',
    );
    assert.equal(err.retryable, false, '用户取消不该重试');
    assert.ok(err.toUserMessage().includes('取消'));
    assert.ok(!err.toUserMessage().includes('超时'));
  } finally {
    await server.close();
  }
});

test('外部 signal 在请求中途取消 → cancelled，且只发 1 次（不重试）', async () => {
  // 服务器延迟 500ms 才回；客户端 50ms 时由用户取消。用默认 maxRetries=2，
  // 若被误判成可重试会看到 2 次以上请求并白等 0.5s+1.5s。
  const server = await startServer((res) => {
    sendJsonLater(res, 200, completionPayload(), 500);
  });
  try {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 50);
    const config = makeConfig({ baseUrl: server.baseUrl, timeoutMs: 5000 }); // 默认 maxRetries=2
    const err = await rejectsWithKind(
      new LlmClient(config, FAKE_TOKEN).complete({ messages: MESSAGES, signal: controller.signal }),
      'cancelled',
    );
    assert.equal(err.retryable, false);
    assert.equal(server.requests.length, 1, '用户取消后不该重试');
  } finally {
    await server.close();
  }
});

test('外部 signal 用自定义 reason 取消 → cancelled（不认 name 也能判别）', async () => {
  // 实测：abort(new Error(...)) 时 fetch 抛的是那个 Error 本身（name 不是
  // AbortError），只靠 name 会漏判成 network。这里断言信号状态优先。
  const server = await startServer((res) => {
    sendJsonLater(res, 200, completionPayload(), 500);
  });
  try {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error('user cancelled')), 30);
    const err = await rejectsWithKind(
      makeClient(server.baseUrl, { timeoutMs: 5000 }).complete({
        messages: MESSAGES,
        signal: controller.signal,
      }),
      'cancelled',
    );
    assert.equal(err.retryable, false);
  } finally {
    await server.close();
  }
});

test('响应体读到一半连接断开 → 包裹成 GatewayError，而不是把裸 TypeError 漏给上层', async () => {
  // 不带 Content-Length（chunked）写一半就断：fetch 本身成功，失败发生在
  // response.text()，那一步不在 client 的 try/catch 里。complete() 的外层
  // 必须把非 GatewayError 统一包成 GatewayError（否则上层 err instanceof 判断失配）。
  const server = await startServer((res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.write('{"choices":');
    setTimeout(() => {
      res.destroy();
    }, 20);
  });
  try {
    const err = await rejectsWithKind(
      makeClient(server.baseUrl).complete({ messages: MESSAGES }),
      'unknown',
    );
    // 非网关错误默认不可重试；消息保留原始原因，便于排障。
    assert.equal(err.retryable, false);
    assert.ok(err instanceof GatewayError);
  } finally {
    await server.close();
  }
});

test('maxRetries=-1（配置写坏）时一次请求都不发，抛 unknown 而不是静默成功', async () => {
  // 循环条件 attempt <= maxRetries 在 -1 时一次都不成立，若没有末尾的兜底
  // throw，complete() 会直接返回 undefined，上层拿到的"成功"是假的。
  const server = await startServer((res) => {
    sendJson(res, 200, completionPayload());
  });
  try {
    const err = await rejectsWithKind(
      makeClient(server.baseUrl, { maxRetries: -1 }).complete({ messages: MESSAGES }),
      'unknown',
    );
    assert.equal(err.retryable, false);
    assert.equal(server.requests.length, 0, '不该发出任何请求');
  } finally {
    await server.close();
  }
});

test('连不上服务器 → network 类错误', async () => {
  // 先起再关，拿一个确定没人监听的端口。
  const server = await startServer((res) => {
    sendJson(res, 200, completionPayload());
  });
  const baseUrl = server.baseUrl;
  await server.close();

  const err = await rejectsWithKind(
    makeClient(baseUrl).complete({ messages: MESSAGES }),
    'network',
  );
  assert.equal(err.retryable, true);
});

// ---------------------------------------------------------------------------
// listModels / promptTokenEstimate
// ---------------------------------------------------------------------------

test('listModels: 返回 data[].id 列表', async () => {
  const server = await startServer((res) => {
    sendJson(res, 200, { data: [{ id: 'a' }, { id: 'b' }] });
  });
  try {
    const ids = await listModels(makeConfig({ baseUrl: server.baseUrl }), FAKE_TOKEN);
    assert.deepEqual(ids, ['a', 'b']);
    assert.equal(server.requests[0]?.url, '/v1/models');
    assert.equal(server.requests[0]?.authorization, `Bearer ${FAKE_TOKEN}`);
  } finally {
    await server.close();
  }
});

test('listModels: 缺 data / 缺 id / 空 id 都被过滤掉', async () => {
  const server = await startServer((res) => {
    sendJson(res, 200, { data: [{ id: 'a' }, {}, { id: '' }, { id: 'c' }] });
  });
  try {
    const ids = await listModels(makeConfig({ baseUrl: server.baseUrl }), FAKE_TOKEN);
    assert.deepEqual(ids, ['a', 'c']);
  } finally {
    await server.close();
  }
});

test('listModels: 没有 data 键 → 空数组', async () => {
  const server = await startServer((res) => {
    sendJson(res, 200, {});
  });
  try {
    assert.deepEqual(await listModels(makeConfig({ baseUrl: server.baseUrl }), FAKE_TOKEN), []);
  } finally {
    await server.close();
  }
});

test('listModels: 401 → auth', async () => {
  const server = await startServer((res) => {
    sendRaw(res, 401, '{"error":{"message":"Invalid token"}}');
  });
  try {
    const err = await rejectsWithKind(
      listModels(makeConfig({ baseUrl: server.baseUrl }), 'wrong-token'),
      'auth',
    );
    assert.equal(err.status, 401);
  } finally {
    await server.close();
  }
});

// ---------------------------------------------------------------------------
// listModels 的异常包裹（M1 DoD 第 4 条：网络/超时/解析失败都必须走 GatewayError）
// ---------------------------------------------------------------------------

test('listModels: 超时 → GatewayError(timeout)，toUserMessage 是中文', async () => {
  const server = await startServer((res) => {
    sendJsonLater(res, 200, { data: [] }, 500);
  });
  try {
    const err = await rejectsWithKind(
      listModels(makeConfig({ baseUrl: server.baseUrl, timeoutMs: 50 }), FAKE_TOKEN),
      'timeout',
    );
    assert.ok(err instanceof GatewayError);
    assert.ok(err.retryable);
    assert.match(err.toUserMessage(), /[一-鿿]/);
    assert.ok(err.toUserMessage().includes('超时'));
  } finally {
    await server.close();
  }
});

test('listModels: 连不上（127.0.0.1:1 必拒端口）→ GatewayError(network)，中文消息', async () => {
  // 127.0.0.1:1 是特权端口且无人监听，连接必被拒（实测 TypeError: fetch failed）。
  const err = await rejectsWithKind(
    listModels(makeConfig({ baseUrl: 'http://127.0.0.1:1', timeoutMs: 2000 }), FAKE_TOKEN),
    'network',
  );
  assert.ok(err instanceof GatewayError);
  assert.ok(err.retryable);
  assert.match(err.toUserMessage(), /[一-鿿]/);
  assert.ok(err.toUserMessage().includes('无法连接网关'));
});

test('listModels: DNS 解析失败 → GatewayError(network)，中文消息', async (t) => {
  // Inject the error produced by Node fetch for DNS failure; the classifier must
  // not depend on how long a host resolver or an HTTP proxy takes to answer.
  t.mock.method(globalThis, 'fetch', async () => {
    const cause = Object.assign(new Error('getaddrinfo ENOTFOUND no-such-host.invalid'), { code: 'ENOTFOUND' });
    throw new TypeError('fetch failed', { cause });
  });
  const err = await rejectsWithKind(
    listModels(makeConfig({ baseUrl: 'http://no-such-host.invalid', timeoutMs: 10_000 }), FAKE_TOKEN),
    'network',
  );
  assert.ok(err instanceof GatewayError);
  assert.match(err.toUserMessage(), /[一-鿿]/);
});

test('listModels: 200 但响应不是合法 JSON → GatewayError(bad-json)，不是裸 SyntaxError', async () => {
  const server = await startServer((res) => {
    sendRaw(res, 200, '这不是 JSON');
  });
  try {
    const err = await rejectsWithKind(
      listModels(makeConfig({ baseUrl: server.baseUrl }), FAKE_TOKEN),
      'bad-json',
    );
    assert.ok(err instanceof GatewayError);
    assert.equal(err.retryable, false);
    assert.match(err.toUserMessage(), /[一-鿿]/);
  } finally {
    await server.close();
  }
});

test('listModels: 响应体读到一半断开 → GatewayError（不把裸 TypeError 漏出去）', async () => {
  const server = await startServer((res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.write('{"data": [');
    setTimeout(() => res.destroy(), 20);
  });
  try {
    try {
      await listModels(makeConfig({ baseUrl: server.baseUrl, timeoutMs: 5000 }), FAKE_TOKEN);
      assert.fail('期望抛 GatewayError');
    } catch (err) {
      assert.ok(err instanceof GatewayError, `期望 GatewayError，实际 ${String(err)}`);
    }
  } finally {
    await server.close();
  }
});

test('promptTokenEstimate: 返回正数，长文本估算更大', () => {
  const short = promptTokenEstimate([{ role: 'user', content: '你好' }]);
  const long = promptTokenEstimate([{ role: 'user', content: '你好，'.repeat(100) }]);
  assert.ok(short > 0, `估算应为正数，实际 ${short}`);
  assert.ok(long > short);
});

test('promptTokenEstimate: 多条消息累加，空数组为 0', () => {
  assert.equal(promptTokenEstimate([]), 0);
  const one = promptTokenEstimate([{ role: 'system', content: 'abc' }, { role: 'user', content: 'def' }]);
  const two = promptTokenEstimate([{ role: 'user', content: 'abcdef' }]);
  assert.equal(one, two);
});

/* ------------------------------------------------------------------ */
/* upstreamMs：网关自报的上游耗时（X-Envoy-Upstream-Service-Time）        */
/* ------------------------------------------------------------------ */

/**
 * 为什么要测这个字段：它是区分「慢在模型」与「慢在网络+排队」的唯一判据
 * （设计 05 §6.2 要求记录，但此前代码一处都没读，见
 * `docs/notes/commander-open-issues.md` §66）。
 *
 * 关键行为是**拿不到就是 null，绝不猜 0**：Envoy 在请求没到达上游时会写 0，
 * 把 0 当成「上游瞬间返回」会让人误判成「全是网络慢」，比缺字段更有害。
 * 下面每条用例都把「假头 → 期望结果」写死，包括那些看起来「差不多能用」的近似值。
 */

/** 起服务器并让响应带指定头（`headers === null` 表示刻意不设这个头）。 */
async function completeWithUpstreamHeader(
  headerValue: string | null,
): Promise<CompletionResult> {
  const server = await startServer((res) => {
    const payload = completionPayload({ content: '{"text":"ok"}' });
    if (headerValue === null) {
      sendJson(res, 200, payload);
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'X-Envoy-Upstream-Service-Time': headerValue,
    });
    res.end(JSON.stringify(payload));
  });
  try {
    const client = new LlmClient(makeConfig({ baseUrl: server.baseUrl }), FAKE_TOKEN);
    return await client.complete({ messages: [{ role: 'user', content: 'hi' }] });
  } finally {
    await server.close();
  }
}

test('upstreamMs: 响应带头部 → 解析为整数毫秒', async () => {
  const r = await completeWithUpstreamHeader('547');
  assert.equal(r.upstreamMs, 547);
  // latencyMs 是客户端视角的计时，必须仍在（两者口径不同，不是替代关系）。
  assert.ok(r.latencyMs >= 0);
});

test('upstreamMs: 头部缺失 → null，不抛错、不影响主流程', async () => {
  const r = await completeWithUpstreamHeader(null);
  assert.equal(r.upstreamMs, null);
  assert.equal(r.text, '{"text":"ok"}', '缺一个诊断头不应影响正文');
});

test('upstreamMs: 值为 0 → null（Envoy 未到达上游时写 0，不能当成「上游 0ms」）', async () => {
  const r = await completeWithUpstreamHeader('0');
  assert.equal(r.upstreamMs, null, '0 会被误读成「模型瞬间返回」，必须当作缺失');
});

test('upstreamMs: 非数字 / 负数 / 空串 → 一律 null', async () => {
  for (const bad of ['abc', '-5', '', '   ']) {
    const r = await completeWithUpstreamHeader(bad);
    assert.equal(r.upstreamMs, null, `值 ${JSON.stringify(bad)} 应回落为 null`);
  }
});

test('upstreamMs: 带小数或前后空白 → 取整（网关实现变化时仍可用）', async () => {
  assert.equal((await completeWithUpstreamHeader(' 615.4 ')).upstreamMs, 615);
  assert.equal((await completeWithUpstreamHeader('615.9')).upstreamMs, 616);
});

/* ------------------------------------------------------------------ */
/* 退避可被 abort 打断                                                  */
/* ------------------------------------------------------------------ */

/**
 * 这一组对应一个已用定位栈在真实测试里抓到的生产缺陷：`complete()` 的退避是纯
 * `setTimeout`，不看 `options.signal`。面板 8s 超时（`withTimeout` 调
 * `controller.abort()`）或用户点「停止」（`stopAll()` 走同一条 abort 路径）之后，
 * **正在退避的那条链照样睡满 500ms / 1500ms，醒来再发一次新请求**——于是一次超时
 * 最多变成 3 次网关请求，全部计入 `stateRef.budget` 配额。这与
 * `src/vscode/panel.ts` 里「超时后 abort 底层控制器，保证链路真的停，而不是只让 UI
 * 不再等（底层仍然占着网关连接与配额）」的承诺直接矛盾。
 *
 * 计时用 `node:test` 的 `mock.timers`（Node 22 实验特性，v22.23.2 实测可用，本仓
 * `test/unit/panel-stop-button.test.ts` 已在用），`setImmediate` 不被它接管，用来
 * 排空微任务、让退避前后的 promise 链推进。不用真实 8 秒，也不依赖真实 500ms 退避。
 *
 * 这里用假 `fetch`（`mock.method(globalThis, 'fetch')`）而不是 `startServer`：我们
 * 断言的是「fetch 被调用了几次」，一条本地 HTTP 服务器会把这条判据埋进 socket 细节里。
 *
 * 每个用例都**立刻**给 `complete()` 的 promise 挂上拒绝处理器（见 `watchSettlement`），
 * 再推进时钟；否则「promise 已 reject、`await` 还没轮到」之间会被 node 报成
 * unhandledRejection，测试会在真正断言之前就被判红。
 */

/** 排空微任务：`setImmediate` 不被 `mock.timers` 接管，仍能正常推进。 */
async function flushMicrotasks(rounds = 20): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

interface Settlement {
  /** promise 是否已落定。 */
  readonly done: boolean;
  /** reject 时的错误（成功或尚未落定时为 `undefined`）。 */
  readonly error: unknown;
  /** 推进假时钟直到落定，返回落定错误。 */
  drive(stepMs?: number): Promise<{ error: unknown }>;
}

/**
 * 立刻给 `promise` 挂上拒绝处理器，把「挂处理器」与「推进时钟」拆成两步。
 *
 * 拆开的必要性：调用方常常要在 **abort 之前** 先确认「第一次请求已发出、正在退避」，
 * 而那需要只排空微任务、**不**推进时钟（一推进退避就跨过去了）。
 * 所以这里只挂处理器（消除 unhandledRejection 窗口），推进时钟交给 `drive()`。
 */
function watchSettlement<T>(promise: Promise<T>): Settlement {
  let done = false;
  let error: unknown;
  promise.then(
    () => { done = true; },
    (err: unknown) => { done = true; error = err; },
  );
  const drive = async (stepMs = 600): Promise<{ error: unknown }> => {
    // 每轮先排空微任务（让已到点、续在微任务里的链推进，可能挂出新的 setTimeout），
    // 再 tick 一档让时钟跨过退避；落定即停。
    for (let i = 0; i < 200 && !done; i += 1) {
      await flushMicrotasks();
      mock.timers.tick(stepMs);
      await flushMicrotasks();
    }
    return { error };
  };
  return {
    get done() { return done; },
    get error() { return error; },
    drive,
  };
}

/** 让假 fetch 永远抛出「网络不可达」，并数调用次数。返回读取次数的函数。 */
function countFailingFetch(): () => number {
  let calls = 0;
  mock.method(globalThis, 'fetch', async () => {
    calls += 1;
    // TypeError('fetch failed') 走 classifyNetworkError 的 network 分支：retryable=true。
    throw new TypeError('fetch failed');
  });
  return () => calls;
}

test('退避中途 abort → 不再发后续请求（fetch 只调用 1 次）', async (t) => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const fetchCalls = countFailingFetch();
    const controller = new AbortController();
    const config = makeConfig({ baseUrl: 'http://127.0.0.1:9', maxRetries: 3, timeoutMs: 5000 });
    const client = new LlmClient(config, FAKE_TOKEN);

    const promise = client.complete({ messages: MESSAGES, signal: controller.signal });
    // 先挂处理器（避免 unhandledRejection），只排空微任务、**不**推进时钟。
    const settlement = watchSettlement(promise);
    await flushMicrotasks();
    assert.equal(fetchCalls(), 1, '第一次请求应已发出并失败');

    // 退避进行中取消（真实场景：面板 8s 超时 abort / 用户点「停止」）。
    // clock 尚未推进，退避的 setTimeout 还没到点——即「睡到一半」被 abort。
    controller.abort();
    await flushMicrotasks();
    assert.equal(settlement.done, true, 'abort 后应立刻落定，不必等满退避');
    const { error } = await settlement.drive();

    assert.ok(error instanceof GatewayError, `期望 GatewayError，实际 ${String(error)}`);
    console.log(`[证据] 退避中途 abort 后 fetch 调用次数 = ${fetchCalls()}`);
    assert.equal(fetchCalls(), 1, '退避中 abort 后绝不能再发请求（缺陷时会是 2 或 3 次）');
  } finally {
    mock.timers.reset();
  }
});

test('abort 后 complete() 抛出的错误是 cancelled，不是 unknown', async (t) => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    countFailingFetch();
    const controller = new AbortController();
    const config = makeConfig({ baseUrl: 'http://127.0.0.1:9', maxRetries: 3, timeoutMs: 5000 });
    const client = new LlmClient(config, FAKE_TOKEN);

    const promise = client.complete({ messages: MESSAGES, signal: controller.signal });
    const settlement = watchSettlement(promise);
    await flushMicrotasks();
    controller.abort();
    await flushMicrotasks();
    const { error } = await settlement.drive();

    assert.ok(error instanceof GatewayError, `期望 GatewayError，实际 ${String(error)}`);
    assert.equal(error.kind, 'cancelled', '取消必须归类为 cancelled，不能是 unknown');
    assert.equal(error.retryable, false);
  } finally {
    mock.timers.reset();
  }
});

test('不 abort 时重试照常发生（反向守卫：修法没有把正常重试废掉）', async (t) => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const fetchCalls = countFailingFetch();
    const config = makeConfig({ baseUrl: 'http://127.0.0.1:9', maxRetries: 3, timeoutMs: 5000 });
    const client = new LlmClient(config, FAKE_TOKEN);

    // 不传 signal：每次退避都是纯睡眠，靠 tick 到点推进（600ms 一档，跨过 500/1500）。
    const promise = client.complete({ messages: MESSAGES });
    const settlement = watchSettlement(promise);
    const { error } = await settlement.drive();

    assert.ok(error instanceof GatewayError, `期望 GatewayError，实际 ${String(error)}`);
    console.log(`[反向守卫] 不 abort 时 fetch 调用次数 = ${fetchCalls()}`);
    assert.ok(
      fetchCalls() > 1,
      `正常重试必须发生；实际只调用 ${fetchCalls()} 次，说明修法误伤了重试`,
    );
    assert.equal(fetchCalls(), 4, 'maxRetries=3 → 1 原始 + 3 重试 = 4 次');
  } finally {
    mock.timers.reset();
  }
});

test('退避刚睡完那一刻 signal 已 abort → 也不发下一次请求', async (t) => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const fetchCalls = countFailingFetch();
    const controller = new AbortController();
    const config = makeConfig({ baseUrl: 'http://127.0.0.1:9', maxRetries: 3, timeoutMs: 5000 });
    const client = new LlmClient(config, FAKE_TOKEN);

    const promise = client.complete({ messages: MESSAGES, signal: controller.signal });
    const settlement = watchSettlement(promise);
    await flushMicrotasks();
    assert.equal(fetchCalls(), 1, '第一次请求应已发出');

    // 关键手法：把 abort 定时器与 sleep 定时器**注册在同一条 500ms 时限上**，且
    // abort 在 sleep 之后注册。`mock.timers.tick` 会按注册顺序在同一次推进里
    // 跑完两者：先 resolve sleep（续推迟到微任务），再 abort——于是「退避刚睡完」
    // 那一刻 signal 已经 aborted，而「sleep 被 abort 提前打断」并未发生。这正是
    // 用例 1 覆盖不到、只有「退避结束后再判一次」才能挡住的那一跳。
    // （`settlement.drive()` 第一次 tick 600ms 就会同时跨过两者。）
    setTimeout(() => controller.abort(), 500);
    const { error } = await settlement.drive();

    assert.ok(error instanceof GatewayError, `期望 GatewayError，实际 ${String(error)}`);
    assert.equal(error.kind, 'cancelled');
    console.log(`[证据] 退避刚睡完时已 abort，fetch 调用次数 = ${fetchCalls()}`);
    assert.equal(fetchCalls(), 1, '退避结束后 signal 已 abort，不能发第二次请求');
  } finally {
    mock.timers.reset();
  }
});

test('a retry must recheck host permission before resending a request with source evidence',async t=>{
  let sends=0,allowed=true;
  t.mock.method(globalThis,'fetch',async()=>{sends++;allowed=false;return new Response('busy',{status:429});});
  const client=new LlmClient(makeConfig({baseUrl:'http://127.0.0.1:9',maxRetries:1}),FAKE_TOKEN);
  await assert.rejects(client.complete({messages:MESSAGES,assertMaySend(){if(!allowed)throw Error('revoked');}}),/revoked/);
  assert.equal(sends,1);
});
