/**
 * `hover-ai models` 子命令的端到端单测。
 *
 * 直接调 `main()`，用本地 node:http fixture 当网关（与 `test/unit/llm/client.test.ts`
 * 起服务器的方式一致），凭据走环境变量（`ANTHROPIC_BASE_URL` / `ANTHROPIC_AUTH_TOKEN`）。
 * 覆盖：默认按行排序、`--json` 单行对象、空列表 exit 0、401 → exit 2 纯中文无堆栈、
 * 位置参数 → exit 1、`--help` 里能搜到 models。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { ServerResponse } from 'node:http';

import { main } from '../../src/cli.ts';

const FAKE_TOKEN = 'test-token-not-real';

interface TestServer {
  baseUrl: string;
  close: () => Promise<void>;
}

/** 起一个本地回放服务器；`reply` 决定每个请求怎么回。 */
async function startServer(reply: (res: ServerResponse) => void): Promise<TestServer> {
  const server = createServer((_req, res) => {
    reply(res);
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  assert.ok(address !== null && typeof address === 'object', '服务器没有拿到监听地址');
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(payload));
}

/**
 * 在指定网关下跑一次 main，并收集 stdout / stderr。
 *
 * 环境变量只在本调用期间设置，结束后恢复，避免污染同进程的其他用例。
 */
async function runCli(
  argv: string[],
  baseUrl?: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const savedBase = process.env['ANTHROPIC_BASE_URL'];
  const savedToken = process.env['ANTHROPIC_AUTH_TOKEN'];

  const out: string[] = [];
  const err: string[] = [];
  const realLog = console.log;
  const realError = console.error;
  console.log = (...args: unknown[]) => {
    out.push(args.map(String).join(' '));
  };
  console.error = (...args: unknown[]) => {
    err.push(args.map(String).join(' '));
  };

  try {
    if (baseUrl !== undefined) {
      process.env['ANTHROPIC_BASE_URL'] = baseUrl;
      process.env['ANTHROPIC_AUTH_TOKEN'] = FAKE_TOKEN;
    }
    const code = await main(argv);
    return { code, stdout: out.join('\n'), stderr: err.join('\n') };
  } finally {
    console.log = realLog;
    console.error = realError;
    if (savedBase === undefined) delete process.env['ANTHROPIC_BASE_URL'];
    else process.env['ANTHROPIC_BASE_URL'] = savedBase;
    if (savedToken === undefined) delete process.env['ANTHROPIC_AUTH_TOKEN'];
    else process.env['ANTHROPIC_AUTH_TOKEN'] = savedToken;
  }
}

test('models: 默认输出每行一个 id，按字典序排序', async () => {
  const server = await startServer((res) => {
    sendJson(res, 200, { data: [{ id: 'zeta' }, { id: 'alpha' }, { id: 'beta' }] });
  });
  try {
    const { code, stdout } = await runCli(['models'], server.baseUrl);
    assert.equal(code, 0);
    assert.deepEqual(stdout.split('\n'), ['alpha', 'beta', 'zeta']);
  } finally {
    await server.close();
  }
});

test('models --json: 输出单行 JSON，可 JSON.parse 且是 {models: [...]}', async () => {
  const server = await startServer((res) => {
    sendJson(res, 200, { data: [{ id: 'zeta' }, { id: 'alpha' }] });
  });
  try {
    const { code, stdout } = await runCli(['models', '--json'], server.baseUrl);
    assert.equal(code, 0);
    assert.equal(stdout.includes('\n'), false, '--json 必须是单行');
    const parsed = JSON.parse(stdout) as { models?: unknown };
    assert.deepEqual(parsed, { models: ['alpha', 'zeta'] });
  } finally {
    await server.close();
  }
});

test('models: 空列表默认输出 exit 0 且无输出行', async () => {
  const server = await startServer((res) => {
    sendJson(res, 200, { data: [] });
  });
  try {
    const { code, stdout } = await runCli(['models'], server.baseUrl);
    assert.equal(code, 0);
    assert.equal(stdout, '');
  } finally {
    await server.close();
  }
});

test('models --json: 空列表 exit 0 且是 {"models":[]}', async () => {
  const server = await startServer((res) => {
    sendJson(res, 200, {});
  });
  try {
    const { code, stdout } = await runCli(['models', '--json'], server.baseUrl);
    assert.equal(code, 0);
    assert.equal(stdout, '{"models":[]}');
  } finally {
    await server.close();
  }
});

test('models: 网关 401 → exit 2，纯中文报错且不打印堆栈', async () => {
  const server = await startServer((res) => {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end('{"error":{"message":"Invalid token"}}');
  });
  try {
    const { code, stderr } = await runCli(['models'], server.baseUrl);
    assert.equal(code, 2);
    assert.match(stderr, /[一-鿿]/, `应包含中文：${stderr}`);
    assert.ok(stderr.includes('网关令牌无效'), `应复用 explain 的 auth 文案：${stderr}`);
    assert.ok(!/^\s+at /m.test(stderr), `不该打印堆栈：${stderr}`);
    assert.ok(!stderr.includes('Error:'), `不该出现英文异常行：${stderr}`);
  } finally {
    await server.close();
  }
});

test('models: 无法连接网关 → exit 2，中文报错无堆栈', async () => {
  // 先起再关，拿一个确定没人监听的端口。
  const server = await startServer((res) => {
    sendJson(res, 200, { data: [] });
  });
  const baseUrl = server.baseUrl;
  await server.close();

  const { code, stderr } = await runCli(['models'], baseUrl);
  assert.equal(code, 2);
  assert.match(stderr, /[一-鿿]/);
  assert.ok(stderr.includes('无法连接网关'));
  assert.ok(!/^\s+at /m.test(stderr));
});

test('models: 带位置参数 → exit 1 + 中文用法错误', async () => {
  const { code, stderr } = await runCli(['models', 'somefile.cpp']);
  assert.equal(code, 1);
  assert.match(stderr, /[一-鿿]/);
  assert.ok(stderr.includes('models 不接受位置参数'), stderr);
});

test('models: explain 专属选项（--dry-run）→ exit 1，不静默忽略', async () => {
  const { code, stderr } = await runCli(['models', '--dry-run']);
  assert.equal(code, 1);
  assert.ok(stderr.includes('models 不支持'), stderr);
});

test('--help: 帮助文案里能搜到 models，且点明不消耗解释配额', async () => {
  const { code, stdout } = await runCli(['--help']);
  assert.equal(code, 0);
  assert.ok(stdout.includes('hover-ai models'), stdout);
  assert.ok(stdout.includes('--json'), stdout);
  assert.ok(stdout.includes('不消耗解释配额'), stdout);
});
