import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  CredentialError,
  defaultConfigPath,
  resolveCredentials,
} from '../../src/core/credentials.ts';

/** 测试里一律用假令牌，绝不写真实 token。 */
const FAKE_TOKEN = 'test-token-not-real';
const FAKE_BASE = 'http://127.0.0.1:1';

const ENV_KEYS = ['ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN'] as const;

/** 清空两个凭据环境变量，返回恢复函数（保证测试互不污染、也不受宿主环境影响）。 */
function clearCredentialEnv(): () => void {
  const saved = new Map<string, string | undefined>();
  for (const key of ENV_KEYS) {
    saved.set(key, process.env[key]);
    delete process.env[key];
  }
  return () => {
    for (const key of ENV_KEYS) {
      const value = saved.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

/** 建一个临时目录，测试结束时删除。 */
function tempDir(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'hover-ai-cred-'));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/** 写一个配置文件并设定权限位，返回路径。 */
function writeConfig(dir: string, content: unknown, mode = 0o600): string {
  const path = join(dir, 'config.json');
  writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content), 'utf8');
  chmodSync(path, mode);
  return path;
}

/** 断言抛 CredentialError，且消息含指定片段（中文错误信息的统一判据）。 */
function assertCredentialError(fn: () => unknown, snippet: string): void {
  assert.throws(fn, (err: unknown) => {
    assert.ok(err instanceof CredentialError, `期望 CredentialError，实际 ${String(err)}`);
    assert.equal(err.name, 'CredentialError');
    assert.ok(err.message.includes(snippet), `消息应包含「${snippet}」，实际：${err.message}`);
    return true;
  });
}

test('defaultConfigPath: 指向 ~/.config/hover-ai/config.json', () => {
  const path = defaultConfigPath();
  assert.ok(
    path.endsWith(join('.config', 'hover-ai', 'config.json')),
    `路径后缀不对：${path}`,
  );
});

test('defaultConfigPath: 跟随 HOME 解析家目录（Linux 上 homedir 读 HOME）', () => {
  const { dir, cleanup } = tempDir();
  const savedHome = process.env['HOME'];
  try {
    process.env['HOME'] = dir;
    assert.equal(defaultConfigPath(), join(dir, '.config', 'hover-ai', 'config.json'));
  } finally {
    if (savedHome === undefined) delete process.env['HOME'];
    else process.env['HOME'] = savedHome;
    cleanup();
  }
});

test('resolveCredentials: 显式 baseUrl + token 优先，不读 env 也不读文件', () => {
  const restore = clearCredentialEnv();
  try {
    // 故意让 env 和文件都给出不同的值（文件路径指向不存在的地方），
    // 显式参数正确时根本不该走到读文件那一步。
    process.env['ANTHROPIC_BASE_URL'] = 'http://env-should-not-win';
    process.env['ANTHROPIC_AUTH_TOKEN'] = 'env-token-should-not-win';
    const creds = resolveCredentials({
      baseUrl: FAKE_BASE,
      token: FAKE_TOKEN,
      configPath: join(tmpdir(), 'hover-ai-definitely-missing', 'config.json'),
    });
    assert.deepEqual(creds, { baseUrl: FAKE_BASE, token: FAKE_TOKEN, source: 'arg' });
  } finally {
    restore();
  }
});

test('resolveCredentials: 只传 token 时 baseUrl 从环境变量补齐，source 仍是 arg', () => {
  const restore = clearCredentialEnv();
  try {
    process.env['ANTHROPIC_BASE_URL'] = 'http://env-base.example';
    const creds = resolveCredentials({ token: FAKE_TOKEN });
    assert.equal(creds.token, FAKE_TOKEN);
    assert.equal(creds.baseUrl, 'http://env-base.example');
    assert.equal(creds.source, 'arg');
  } finally {
    restore();
  }
});

test('resolveCredentials: 两个环境变量齐全时用 env，不读配置文件', () => {
  const restore = clearCredentialEnv();
  try {
    process.env['ANTHROPIC_BASE_URL'] = 'http://env-base.example';
    process.env['ANTHROPIC_AUTH_TOKEN'] = FAKE_TOKEN;
    const creds = resolveCredentials({
      // 指向不存在路径：若实现错误地去读文件，会抛"配置文件不存在"。
      configPath: join(tmpdir(), 'hover-ai-definitely-missing', 'config.json'),
    });
    assert.deepEqual(creds, {
      baseUrl: 'http://env-base.example',
      token: FAKE_TOKEN,
      source: 'env',
    });
  } finally {
    restore();
  }
});

test('resolveCredentials: 环境变量只有一个时不当作 env，落到配置文件', () => {
  const restore = clearCredentialEnv();
  const { dir, cleanup } = tempDir();
  try {
    process.env['ANTHROPIC_AUTH_TOKEN'] = FAKE_TOKEN;
    const path = writeConfig(dir, { baseUrl: 'http://file-base.example', token: 'file-token' });
    const creds = resolveCredentials({ configPath: path });
    assert.equal(creds.baseUrl, 'http://file-base.example');
    // 令牌仍取环境变量（env 优先于文件），但来源标记按实现是 'file'。
    assert.equal(creds.token, FAKE_TOKEN);
    assert.equal(creds.source, 'file');
  } finally {
    restore();
    cleanup();
  }
});

test('resolveCredentials: 无参数无 env 时读配置文件（0600）', () => {
  const restore = clearCredentialEnv();
  const { dir, cleanup } = tempDir();
  try {
    const path = writeConfig(dir, { baseUrl: FAKE_BASE, token: FAKE_TOKEN }, 0o600);
    const creds = resolveCredentials({ configPath: path });
    assert.deepEqual(creds, { baseUrl: FAKE_BASE, token: FAKE_TOKEN, source: 'file' });
  } finally {
    restore();
    cleanup();
  }
});

test('resolveCredentials: 默认路径走 HOME 重定向后能读到 ~/.config/hover-ai/config.json', () => {
  const restore = clearCredentialEnv();
  const { dir, cleanup } = tempDir();
  const savedHome = process.env['HOME'];
  try {
    process.env['HOME'] = dir;
    mkdirSync(join(dir, '.config', 'hover-ai'), { recursive: true });
    const path = join(dir, '.config', 'hover-ai', 'config.json');
    writeFileSync(path, JSON.stringify({ baseUrl: FAKE_BASE, token: FAKE_TOKEN }), 'utf8');
    chmodSync(path, 0o600);

    const creds = resolveCredentials();
    assert.deepEqual(creds, { baseUrl: FAKE_BASE, token: FAKE_TOKEN, source: 'file' });
  } finally {
    if (savedHome === undefined) delete process.env['HOME'];
    else process.env['HOME'] = savedHome;
    restore();
    cleanup();
  }
});

test('resolveCredentials: 配置文件权限 0644 被拒绝，并提示 chmod 600', () => {
  const restore = clearCredentialEnv();
  const { dir, cleanup } = tempDir();
  try {
    const path = writeConfig(dir, { baseUrl: FAKE_BASE, token: FAKE_TOKEN }, 0o644);
    assertCredentialError(() => resolveCredentials({ configPath: path }), '权限过宽');
    assertCredentialError(() => resolveCredentials({ configPath: path }), 'chmod 600');
  } finally {
    restore();
    cleanup();
  }
});

test('resolveCredentials: 配置文件不存在时报中文错误', () => {
  const restore = clearCredentialEnv();
  try {
    const missing = join(tmpdir(), 'hover-ai-definitely-missing', 'config.json');
    assertCredentialError(() => resolveCredentials({ configPath: missing }), '凭据配置文件不存在');
  } finally {
    restore();
  }
});

test('resolveCredentials: 路径存在但不是普通文件（EISDIR）时报"无法读取"', () => {
  const restore = clearCredentialEnv();
  const { dir, cleanup } = tempDir();
  try {
    // readFileSync 对目录会抛 EISDIR，不是 ENOENT，走另一个错误分支。
    assertCredentialError(() => resolveCredentials({ configPath: dir }), '无法读取凭据配置文件');
  } finally {
    restore();
    cleanup();
  }
});

test('resolveCredentials: 配置文件不是合法 JSON 时报中文错误', () => {  const restore = clearCredentialEnv();
  const { dir, cleanup } = tempDir();
  try {
    const path = writeConfig(dir, '{ baseUrl: 没有引号 }', 0o600);
    assertCredentialError(() => resolveCredentials({ configPath: path }), '不是合法 JSON');
  } finally {
    restore();
    cleanup();
  }
});

test('resolveCredentials: 配置文件顶层不是对象也按 JSON 错误处理', () => {
  const restore = clearCredentialEnv();
  const { dir, cleanup } = tempDir();
  try {
    const path = writeConfig(dir, 'null', 0o600);
    assertCredentialError(() => resolveCredentials({ configPath: path }), '不是合法 JSON');
  } finally {
    restore();
    cleanup();
  }
});

test('resolveCredentials: 配置文件缺 baseUrl 时报"缺少网关地址"并说明怎么补', () => {
  const restore = clearCredentialEnv();
  const { dir, cleanup } = tempDir();
  try {
    const path = writeConfig(dir, { token: FAKE_TOKEN }, 0o600);
    assertCredentialError(() => resolveCredentials({ configPath: path }), '缺少网关地址');
    assertCredentialError(() => resolveCredentials({ configPath: path }), 'ANTHROPIC_BASE_URL');
  } finally {
    restore();
    cleanup();
  }
});

test('resolveCredentials: 配置文件缺 token 时报"缺少网关令牌"并提示权限 600', () => {
  const restore = clearCredentialEnv();
  const { dir, cleanup } = tempDir();
  try {
    const path = writeConfig(dir, { baseUrl: FAKE_BASE }, 0o600);
    assertCredentialError(() => resolveCredentials({ configPath: path }), '缺少网关令牌');
    assertCredentialError(() => resolveCredentials({ configPath: path }), '权限 600');
  } finally {
    restore();
    cleanup();
  }
});

test('resolveCredentials: 环境变量 baseUrl 覆盖配置文件里的 baseUrl', () => {
  const restore = clearCredentialEnv();
  const { dir, cleanup } = tempDir();
  try {
    process.env['ANTHROPIC_BASE_URL'] = 'http://env-base.example';
    const path = writeConfig(dir, { baseUrl: 'http://file-base.example', token: FAKE_TOKEN });
    const creds = resolveCredentials({ configPath: path });
    assert.equal(creds.baseUrl, 'http://env-base.example');
    assert.equal(creds.token, FAKE_TOKEN);
  } finally {
    restore();
    cleanup();
  }
});
