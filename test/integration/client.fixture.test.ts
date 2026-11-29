/**
 * 第一层集成测试：fixture 回放（05 §4.2）。
 *
 * 做法：把真实网关响应的形状存成 `test/fixtures/*.json`，用本地 `node:http`
 * 服务器回放；客户端把 baseUrl 指到 `http://127.0.0.1:<port>`，于是走的是真实的
 * `fetch` 路径、真实的响应解析与错误分类，零成本、确定性。
 *
 * 刻意不引入 undici / nock / msw：Node 内置 fetch 只暴露 fetch 本身，
 * `MockAgent` 要额外装包，而本项目的 `dependencies` 必须保持为空
 * （m1-contracts §0 第 6 条）。
 *
 * 状态码表达方式：每份 fixture 自带 `__httpStatus` 字段，回放时读它决定
 * 响应状态码，转发前删掉——一份 fixture 自描述，不依赖文件名。
 *
 * 注意：client.ts 对 5xx / truncated 有指数退避重试（0.5s、1.5s），本测试
 * 统一用 `makeConfig({ maxRetries: 0 })` 规避，不改源码里的延迟常量。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer as httpCreateServer } from 'node:http';
import type { IncomingHttpHeaders, Server } from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { LlmClient } from '../../src/core/llm/client.ts';
import { GatewayError } from '../../src/core/llm/errors.ts';
import { parseLayerOutput } from '../../src/core/llm/schema.ts';
import { makeConfig } from '../../src/core/config.ts';

/**
 * 定位 `test/fixtures/`。
 *
 * 不用 `__dirname`（Node 把 .ts 当 ESM 跑，ESM 里没有它），也不用
 * `import.meta.url`（本仓库按 CommonJS 做类型检查，tsc 报 TS1470）。
 * 从 cwd 往上找，找到含 `test/fixtures` 的目录为止——无论从仓库根还是
 * 子目录调用都对。
 */
function findFixtureDir(startDir: string = process.cwd()): string {
  let dir = startDir;
  for (;;) {
    const candidate = join(dir, 'test', 'fixtures');
    if (existsSync(candidate)) return candidate;
    const parent = dirname(dir);
    if (parent === dir) {
      throw new Error(`找不到 test/fixtures（从 ${startDir} 向上查找到根）`);
    }
    dir = parent;
  }
}

const FIXTURE_DIR = findFixtureDir();

/** 测试用的假 token。不得写真实 token。 */
const FIXTURE_TOKEN = 'fixture-token-not-real';

/** 发出去的请求体里我们关心的字段（与 client.ts 的构造保持一致）。 */
interface RecordedRequestBody {
  model?: string;
  messages?: { role?: string; content?: string }[];
  max_tokens?: number;
  temperature?: number;
  thinking?: { type?: string };
  stream?: boolean;
  response_format?: { type?: string };
}

/** 服务器侧记录到的一次请求。 */
interface RecordedRequest {
  method: string | undefined;
  path: string | undefined;
  headers: IncomingHttpHeaders;
  parsedBody: RecordedRequestBody | null;
}

interface FixtureServer {
  /** 形如 `http://127.0.0.1:34567`，不带尾斜杠 */
  baseUrl: string;
  requests: RecordedRequest[];
  close: () => Promise<void>;
}

/** 读 fixture：拆出 `__httpStatus`，返回纯响应体。 */
function loadFixture(name: string): { status: number; body: Record<string, unknown> } {
  const raw = readFileSync(join(FIXTURE_DIR, name), 'utf8');
  const parsed = JSON.parse(raw) as Record<string, unknown>;
  const status = typeof parsed['__httpStatus'] === 'number' ? parsed['__httpStatus'] : 200;
  delete parsed['__httpStatus'];
  return { status, body: parsed };
}

/**
 * 起一个回放服务器。按 `__httpStatus` 决定状态码，记录每次请求。
 * 调用方负责 `await close()`（放在 finally 里），否则 keep-alive 连接会让进程挂住。
 */
async function createServer(fixtureName: string): Promise<FixtureServer> {
  const { status, body } = loadFixture(fixtureName);
  const requests: RecordedRequest[] = [];

  const server: Server = httpCreateServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      let parsedBody: RecordedRequestBody | null = null;
      try {
        parsedBody = JSON.parse(text) as RecordedRequestBody;
      } catch {
        parsedBody = null;
      }
      requests.push({ method: req.method, path: req.url, headers: req.headers, parsedBody });

      res.writeHead(status, {
        'Content-Type': 'application/json',
        // 真实网关上有这些头（05 §6.2）；这里用假值，只证明形状相容。
        'X-Oneapi-Request-Id': 'req-fixture-0001',
        'X-Request-Id': 'req-fixture-0001',
        'X-Envoy-Upstream-Service-Time': '12',
      });
      res.end(JSON.stringify(body));
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      resolve();
    });
  });

  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('回放服务器没有拿到 TCP 端口');
  }

  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    requests,
    close: async () => {
      // fetch 的连接池会保留 keep-alive 连接，server.close 单独调用可能一直等。
      server.closeIdleConnections();
      await new Promise<void>((resolve, reject) => {
        server.close((err) => {
          if (err) reject(err);
          else resolve();
        });
        server.closeAllConnections();
      });
    },
  };
}

/** 起服务器 → 跑用例 → 一定关掉。 */
async function withServer(fixtureName: string, fn: (srv: FixtureServer) => Promise<void>): Promise<void> {
  const srv = await createServer(fixtureName);
  try {
    await fn(srv);
  } finally {
    await srv.close();
  }
}

function makeClient(baseUrl: string, token: string = FIXTURE_TOKEN): LlmClient {
  return new LlmClient(
    makeConfig({ baseUrl, maxRetries: 0, timeoutMs: 5000 }),
    token,
  );
}

/** 取单值 header（`req.headers` 的值可能是 string[]）。 */
function headerValue(headers: IncomingHttpHeaders, name: string): string | undefined {
  const value = headers[name];
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value[0];
  return undefined;
}

/** 取记录到的唯一一次请求，顺带断言请求体解析成功。 */
function singleRequest(srv: FixtureServer): RecordedRequest {
  assert.equal(srv.requests.length, 1, `期望 1 次请求，实际 ${srv.requests.length}`);
  const req = srv.requests[0];
  assert.ok(req, '请求记录缺失');
  return req;
}

const L0_MESSAGES = [{ role: 'user' as const, content: '解释 ConsumeFrozenSurfaceBuffers' }];

test('fixture 回放：200 冷启动，解析内容 / usage，cachedTokens 为 0', async () => {
  await withServer('llm-normal-cold.json', async (srv) => {
    const result = await makeClient(srv.baseUrl).complete({ messages: L0_MESSAGES, layerId: 'L0' });

    // 内容是该层 schema 的合法 JSON：直接喂给端到端解析器验证。
    const layerOut = parseLayerOutput(result.text, 'L0');
    assert.deepEqual(layerOut.fields, { text: '它把冻结表面的缓冲区领走' });
    assert.deepEqual(layerOut.terms, ['surface']);
    assert.deepEqual(layerOut.truncatedFields, []);

    assert.equal(result.finishReason, 'stop');
    assert.equal(result.responseModel, 'deepseek-v4-1-flash-261017');
    assert.equal(result.usage.promptTokens, 2601);
    assert.equal(result.usage.completionTokens, 21);
    assert.equal(result.usage.cachedTokens, 0);
    assert.equal(result.usage.reasoningTokens, 0);
    assert.ok(result.latencyMs >= 0, 'latencyMs 应为非负数');
  });
});

test('fixture 回放：200 命中前缀缓存，cachedTokens 提取为 2560', async () => {
  await withServer('llm-normal-cached.json', async (srv) => {
    const result = await makeClient(srv.baseUrl).complete({ messages: L0_MESSAGES, layerId: 'L0' });

    assert.equal(result.usage.cachedTokens, 2560);
    assert.equal(result.usage.promptTokens, 2660);
    assert.equal(result.usage.completionTokens, 62);
    assert.equal(result.usage.reasoningTokens, 0);
    assert.equal(result.finishReason, 'stop');
  });
});

test('fixture 回放：finish_reason=length 抛 truncated', async () => {
  await withServer('llm-truncated.json', async (srv) => {
    await assert.rejects(
      makeClient(srv.baseUrl).complete({ messages: L0_MESSAGES, layerId: 'L0' }),
      (err: unknown) => {
        assert.ok(err instanceof GatewayError, `期望 GatewayError，实际 ${String(err)}`);
        assert.equal(err.kind, 'truncated');
        assert.equal(err.retryable, true, 'truncated 应可重试（加大 max_tokens）');
        assert.equal(err.status, undefined, '截断是 200 响应，不该带 status');
        return true;
      },
    );
  });
});

test('fixture 形状：截断 fixture 的 content 确实是残缺 JSON', () => {
  // 不是测 client，而是防 fixture 本身写成合法 JSON——那会让 truncated 用例失去意义。
  const { body } = loadFixture('llm-truncated.json');
  const choices = body['choices'] as { message?: { content?: string }; finish_reason?: string }[];
  const first = choices[0];
  assert.ok(first, 'fixture 缺少 choices[0]');
  assert.equal(first.finish_reason, 'length');
  const content = first.message?.content;
  assert.equal(typeof content, 'string');
  assert.throws(() => JSON.parse(content ?? ''), '截断 fixture 的 content 不应是合法 JSON');
});

test('fixture 回放：401 Invalid token → auth，不重试', async () => {
  await withServer('llm-401.json', async (srv) => {
    await assert.rejects(
      makeClient(srv.baseUrl).complete({ messages: L0_MESSAGES, layerId: 'L0' }),
      (err: unknown) => {
        assert.ok(err instanceof GatewayError, `期望 GatewayError，实际 ${String(err)}`);
        assert.equal(err.kind, 'auth');
        assert.equal(err.retryable, false);
        assert.equal(err.status, 401);
        assert.ok(err.message.includes('Invalid token'), `消息应含 Invalid token，实际：${err.message}`);
        return true;
      },
    );
  });
});

test('fixture 回放：503 model_not_found → model，不按 5xx 重试', async () => {
  await withServer('llm-503-model.json', async (srv) => {
    await assert.rejects(
      makeClient(srv.baseUrl).complete({ messages: L0_MESSAGES, layerId: 'L0' }),
      (err: unknown) => {
        assert.ok(err instanceof GatewayError, `期望 GatewayError，实际 ${String(err)}`);
        // 503 但 body 里是 model_not_found：优先级高于 5xx 判定（errors.ts 注释）。
        assert.equal(err.kind, 'model');
        assert.equal(err.retryable, false);
        assert.equal(err.status, 503);
        return true;
      },
    );
  });
});

test('fixture 回放：500 Database error → server，可重试且带 requestId', async () => {
  await withServer('llm-500-db.json', async (srv) => {
    await assert.rejects(
      makeClient(srv.baseUrl).complete({ messages: L0_MESSAGES, layerId: 'L0' }),
      (err: unknown) => {
        assert.ok(err instanceof GatewayError, `期望 GatewayError，实际 ${String(err)}`);
        // 源码 errors.ts 的 kind 名是 'server'（05 §4.1 表中写作 transient，措辞差异已报）。
        assert.equal(err.kind, 'server');
        assert.equal(err.retryable, true);
        assert.equal(err.status, 500);
        assert.ok(
          err.message.includes('Database error, please contact the administrator'),
          `消息应含网关原文，实际：${err.message}`,
        );
        assert.equal(err.requestId, 'req-fixture-0001');
        return true;
      },
    );
    // maxRetries: 0，所以只应发一次；重试逻辑本身在 05 §4.1 的单测范围。
    assert.equal(srv.requests.length, 1);
  });
});

test('请求体合规：thinking.disabled / stream=false / max_tokens 按层 / Authorization', async () => {
  await withServer('llm-normal-cold.json', async (srv) => {
    await makeClient(srv.baseUrl).complete({ messages: L0_MESSAGES, layerId: 'L0' });

    const req = singleRequest(srv);
    assert.equal(req.method, 'POST');
    assert.equal(req.path, '/v1/chat/completions');

    const body = req.parsedBody;
    assert.ok(body, '请求体应是合法 JSON');

    assert.equal(body.model, 'deepseek-v4.1-flash', '应使用 config 里的模型别名');
    assert.deepEqual(body.thinking, { type: 'disabled' }, '必须显式关闭思维链');
    assert.equal(body.stream, false, '不做流式');
    assert.equal(body.max_tokens, 66, 'L0 按层取 66');
    assert.equal(body.temperature, 0.2, '默认温度 0.2');
    assert.equal(body.response_format, undefined, '未开 jsonMode 时不该带 response_format');

    assert.deepEqual(body.messages, [{ role: 'user', content: '解释 ConsumeFrozenSurfaceBuffers' }]);

    assert.equal(
      headerValue(req.headers, 'authorization'),
      `Bearer ${FIXTURE_TOKEN}`,
      'Authorization 应为 Bearer <传入的 token>',
    );
    assert.equal(headerValue(req.headers, 'content-type'), 'application/json');
  });
});

test('请求体合规：jsonMode → response_format json_object，L1 max_tokens 为 158', async () => {
  await withServer('llm-normal-cached.json', async (srv) => {
    await makeClient(srv.baseUrl).complete({
      messages: L0_MESSAGES,
      layerId: 'L1',
      jsonMode: true,
    });

    const req = singleRequest(srv);
    const body = req.parsedBody;
    assert.ok(body, '请求体应是合法 JSON');

    assert.deepEqual(body.response_format, { type: 'json_object' });
    assert.equal(body.max_tokens, 158, 'L1 按层取 158');
  });
});

test('请求体合规：显式 maxTokens 覆盖层表', async () => {
  await withServer('llm-normal-cold.json', async (srv) => {
    await makeClient(srv.baseUrl).complete({
      messages: L0_MESSAGES,
      layerId: 'L0',
      maxTokens: 123,
    });

    const body = singleRequest(srv).parsedBody;
    assert.ok(body, '请求体应是合法 JSON');
    assert.equal(body.max_tokens, 123, '显式覆盖优先于层表');
  });
});

test('token 透传：换一个 token 时 Authorization 跟着变', async () => {
  await withServer('llm-normal-cold.json', async (srv) => {
    const token = 'another-fixture-token';
    await makeClient(srv.baseUrl, token).complete({ messages: L0_MESSAGES, layerId: 'L0' });

    const req = singleRequest(srv);
    assert.equal(headerValue(req.headers, 'authorization'), `Bearer ${token}`);
  });
});
