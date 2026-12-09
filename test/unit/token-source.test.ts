/**
 * 三通道令牌读取器（`src/core/token-source.ts`）的单测，外加一条 `extension.ts`
 * 的**同源性**源码守卫。
 *
 * 为什么要有同源性守卫：本次修复的核心不是「多读两个来源」，而是**探测与 hover 收敛到
 * 同一个读取器实例**。如果 `extension.ts` 的 `getToken` 又变回直接 `secrets.get(...)`，
 * 行为测试（每种通道的读取结果）会全部保持绿色，而线上会出现「探测说有令牌、hover
 * 说没有」的分裂。所以这里额外扫一遍源码：扩展入口不得自己碰 `SecretStorage`。
 *
 * 反向验证记录在交付说明里：分别把权限检查去掉、把 hover 换回直读 SecretStorage、
 * 把 authMode 闭包成常量，三条测试各自变红。
 *
 * 测试里的令牌一律是假字符串；断言日志字段时**只允许**出现路径与类别，不得出现令牌
 * 或其片段。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';

import { createAuthTokenReader } from '../../src/core/token-source.ts';
import type { AuthMode } from '../../src/core/token-source.ts';

const FAKE_TOKEN = 'fake-token-not-real-0001';
const FILE_TOKEN = 'file-token-not-real-0002';

/** 仓库根（含 `src/core` 的那一层）；不用 `import.meta`，与其它守卫测试同法。 */
function findRepoRoot(startDir: string = process.cwd()): string {
  let dir = startDir;
  for (;;) {
    if (existsSync(join(dir, 'src', 'core'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) throw new Error(`找不到含 src/core 的仓库根（从 ${startDir} 向上查找）`);
    dir = parent;
  }
}

const REPO_ROOT = findRepoRoot();

/** 建临时目录，测试结束删除。 */
function tempDir(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'hover-ai-token-'));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/** 写配置文件并设定权限位，返回路径。 */
function writeConfig(dir: string, content: unknown, mode = 0o600): string {
  const path = join(dir, 'config.json');
  writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content), 'utf8');
  chmodSync(path, mode);
  return path;
}

/** 一个记录全部调用的假 logger（只实现读取器需要的 `warn`）。 */
function spyLogger(): {
  warnings: { event: string; fields?: Record<string, unknown> }[];
  logger: { warn(event: string, fields?: Record<string, unknown>): void };
} {
  const warnings: { event: string; fields?: Record<string, unknown> }[] = [];
  return {
    warnings,
    logger: {
      warn(event, fields) {
        warnings.push({ event, fields });
      },
    },
  };
}

/** 构造一个只测单通道的读取器；`mode` 可变，用来测「切换后生效」。 */
function makeReader(opts: {
  mode: AuthMode;
  secret?: () => Promise<string | null>;
  configPath?: string;
  env?: Record<string, string | undefined>;
}): {
  reader: ReturnType<typeof createAuthTokenReader>;
  setMode(mode: AuthMode): void;
  warnings: { event: string; fields?: Record<string, unknown> }[];
  secretCalls: () => number;
} {
  let mode = opts.mode;
  let secretCalls = 0;
  const spy = spyLogger();
  const reader = createAuthTokenReader({
    getAuthMode: () => mode,
    readSecret: () => {
      secretCalls += 1;
      return opts.secret === undefined ? Promise.resolve(null) : opts.secret();
    },
    logger: spy.logger,
    ...(opts.configPath === undefined ? {} : { configPath: opts.configPath }),
    ...(opts.env === undefined ? {} : { env: opts.env }),
  });
  return {
    reader,
    setMode: (next) => {
      mode = next;
    },
    warnings: spy.warnings,
    secretCalls: () => secretCalls,
  };
}

/* ------------------------------------------------------------------ */
/* 三个通道各自的读取结果                                              */
/* ------------------------------------------------------------------ */

test('secretStorage：读到值原样返回，且不触碰配置文件与环境变量', async () => {
  const { dir, cleanup } = tempDir();
  try {
    // 故意给一个合法的 0600 配置文件与一个不同的环境变量：走 secretStorage 时都不该被读。
    const path = writeConfig(dir, { token: FILE_TOKEN }, 0o600);
    const { reader, warnings } = makeReader({
      mode: 'secretStorage',
      secret: async () => FAKE_TOKEN,
      configPath: path,
      env: { ANTHROPIC_AUTH_TOKEN: 'env-token' },
    });
    assert.equal(await reader.getToken(), FAKE_TOKEN);
    assert.equal(warnings.length, 0, `secretStorage 正常读取不应有 warn，实际：${JSON.stringify(warnings)}`);
  } finally {
    cleanup();
  }
});

test('secretStorage：空串与 undefined 都视为没有令牌（与改造前判定逐字一致）', async () => {
  const empty = makeReader({ mode: 'secretStorage', secret: async () => '' });
  assert.equal(await empty.reader.getToken(), null);

  const missing = makeReader({ mode: 'secretStorage', secret: async () => null });
  assert.equal(await missing.reader.getToken(), null);
});

test('configFile：文件不存在 → null，且记一条 warn（reason=missing，不含令牌）', async () => {
  const { dir, cleanup } = tempDir();
  try {
    const missing = join(dir, 'definitely-missing', 'config.json');
    const { reader, warnings } = makeReader({ mode: 'configFile', configPath: missing });
    assert.equal(await reader.getToken(), null);
    assert.equal(warnings.length, 1, `应记一条 warn，实际 ${warnings.length} 条`);
    assert.equal(warnings[0]?.event, 'auth.config-file-unusable');
    assert.equal(warnings[0]?.fields?.['reason'], 'missing');
    assert.equal(warnings[0]?.fields?.['path'], missing);
    // 安全：日志里不得出现令牌（这里本来也没有，但把「字段只有 path/reason」钉死）。
    assert.deepEqual(Object.keys(warnings[0]?.fields ?? {}).sort(), ['path', 'reason']);
  } finally {
    cleanup();
  }
});

test('configFile：权限 0644 → null 并记 warn（reason=permissions），不返回令牌', async () => {
  const { dir, cleanup } = tempDir();
  try {
    const path = writeConfig(dir, { token: FILE_TOKEN }, 0o644);
    const { reader, warnings } = makeReader({ mode: 'configFile', configPath: path });
    assert.equal(await reader.getToken(), null, '权限过宽时不得返回令牌');
    assert.equal(warnings.length, 1, `应记一条 warn，实际 ${warnings.length} 条`);
    assert.equal(warnings[0]?.fields?.['reason'], 'permissions');
    const serialized = JSON.stringify(warnings);
    assert.ok(!serialized.includes('file-token'), `warn 字段里不得出现令牌：${serialized}`);
  } finally {
    cleanup();
  }
});

test('configFile：权限 0600 且 JSON 合法 → 返回文件里的 token，不记 warn', async () => {
  const { dir, cleanup } = tempDir();
  try {
    const path = writeConfig(dir, { baseUrl: 'http://example.invalid', token: FILE_TOKEN }, 0o600);
    const { reader, warnings, secretCalls } = makeReader({ mode: 'configFile', configPath: path });
    assert.equal(await reader.getToken(), FILE_TOKEN);
    assert.equal(warnings.length, 0, `正常读取不应有 warn，实际：${JSON.stringify(warnings)}`);
    assert.equal(secretCalls(), 0, 'configFile 通道不得触碰 SecretStorage');
  } finally {
    cleanup();
  }
});

test('configFile：JSON 损坏 → null 并记 warn（reason=invalid-json），日志只带 path/reason', async () => {
  const { dir, cleanup } = tempDir();
  try {
    // 让 token 出现在出错文件里，用来钉住「日志中不得出现令牌」。
    //
    // 注意（诚实说明）：Node 22 的 JSON.parse 错误消息形如
    // `Expected ',' or '}' after property value in JSON at position 64`，**不含**原文，
    // 所以「把 message 原样记录」在本机不会泄出令牌，单靠 includes(token) 断言无法
    // 反向验证。真正能抓住这种实现的是**字段形状**：这里断言日志字段只有
    // path 与 reason 两个键——任何把 message/detail 塞进去的实现都会变红
    // （已实测：改成 `fields: { path, reason, error: message }` 时本条失败）。
    const path = writeConfig(dir, `{"baseUrl":"http://x.invalid","token":"${FAKE_TOKEN}"`, 0o600);
    const { reader, warnings } = makeReader({ mode: 'configFile', configPath: path });
    assert.equal(await reader.getToken(), null);
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0]?.fields?.['reason'], 'invalid-json');
    assert.deepEqual(
      Object.keys(warnings[0]?.fields ?? {}).sort(),
      ['path', 'reason'],
      `warn 字段只允许 path 与 reason，实际：${JSON.stringify(warnings[0]?.fields)}`,
    );
    const serialized = JSON.stringify(warnings);
    assert.ok(!serialized.includes(FAKE_TOKEN), `日志不得包含令牌：${serialized}`);
    assert.ok(!serialized.includes('fake-token'), `日志不得包含令牌片段：${serialized}`);
  } finally {
    cleanup();
  }
});

test('configFile：JSON 合法但缺 token 字段 → null（reason=no-token）', async () => {
  const { dir, cleanup } = tempDir();
  try {
    const path = writeConfig(dir, { baseUrl: 'http://example.invalid' }, 0o600);
    const { reader, warnings } = makeReader({ mode: 'configFile', configPath: path });
    assert.equal(await reader.getToken(), null);
    assert.equal(warnings[0]?.fields?.['reason'], 'no-token');
  } finally {
    cleanup();
  }
});

test('env：未设置 → null；空串 → null；有值 → 原样返回', async () => {
  const unset = makeReader({ mode: 'env', env: {} });
  assert.equal(await unset.reader.getToken(), null);
  assert.equal(unset.warnings.length, 0, '未设置环境变量不是错误，不该 warn');

  const blank = makeReader({ mode: 'env', env: { ANTHROPIC_AUTH_TOKEN: '' } });
  assert.equal(await blank.reader.getToken(), null, '空串视同没有令牌');

  const present = makeReader({ mode: 'env', env: { ANTHROPIC_AUTH_TOKEN: FAKE_TOKEN } });
  assert.equal(await present.reader.getToken(), FAKE_TOKEN);
});

/* ------------------------------------------------------------------ */
/* authMode 变更生效（与「闭包捕获成常量」的坑对照）                    */
/* ------------------------------------------------------------------ */

test('authMode 从 secretStorage 切到 configFile：同一个读取器的下一次 getToken 读到文件值', async () => {
  const { dir, cleanup } = tempDir();
  try {
    const path = writeConfig(dir, { token: FILE_TOKEN }, 0o600);
    const { reader, setMode } = makeReader({
      mode: 'secretStorage',
      secret: async () => FAKE_TOKEN,
      configPath: path,
      // 显式注入空环境：宿主自己可能真的设了 ANTHROPIC_AUTH_TOKEN（本机实测有），
      // 不隔离的话「切到 env 后应为 null」会读到宿主的值，测试就测不出东西。
      env: {},
    });

    assert.equal(await reader.getToken(), FAKE_TOKEN, '切换前走 SecretStorage');
    setMode('configFile');
    assert.equal(await reader.getToken(), FILE_TOKEN, '切换后必须走配置文件（不能仍走旧通道）');
    setMode('env');
    // 环境变量没给，应当回落成 null 而不是继续返回文件或 secret 的值。
    assert.equal(await reader.getToken(), null, '切到 env 后不得再读到前两个通道的值');
  } finally {
    cleanup();
  }
});

/* ------------------------------------------------------------------ */
/* 同源性：探测与 hover 必须共用同一个读取器（源码守卫）                */
/* ------------------------------------------------------------------ */

/**
 * 为什么用源码守卫而不是行为断言：`extension.ts` 依赖 vscode 运行时，纯 Node 无法
 * 直接 import；而这里要守的恰恰是「入口文件里有没有第二处 `secrets.get`」。行为层面
 * 「两条路径都返回同一个值」可以由同一次实例复用保证，但「有没有绕过实例直读」只有
 * 源码能回答。作为补充，`extension-host.test.ts` 另有一条端到端用例：
 * authMode=configFile 时，hover 的网关请求必须带配置文件里的令牌（若直读 SecretStorage
 * 会拿不到令牌、根本不发请求）。
 */
test('同源性：extension.ts 不得直接读 SecretStorage，且探测与面板都用同一个读取器', () => {
  const source = readFileSync(join(REPO_ROOT, 'src', 'extension.ts'), 'utf8');

  // 1) 入口文件不得自己碰 SecretStorage：既不该 import 键名常量，也不该调 secrets.get。
  assert.ok(
    !/\bsecrets\s*\.\s*(get|store)\s*\(/.test(source),
    'extension.ts 不得直接调用 secrets.get / secrets.store：令牌读取必须收敛到 createExtensionTokenReader',
  );
  assert.ok(
    !/TOKEN_SECRET_KEY/.test(source),
    'extension.ts 不得再引用 TOKEN_SECRET_KEY：键名只应由 adapters 的 SecretStorage 通道持有',
  );

  // 2) 只构造一次读取器。
  const constructions = source.match(/createExtensionTokenReader\s*\(/g) ?? [];
  assert.equal(constructions.length, 1, `读取器必须只构造一次，实际 ${constructions.length} 处`);

  // 3) hover 与面板的 getToken 都走同一个实例，而不是各自写一段。
  assert.match(
    source,
    /const getToken: ReadConnectionToken = \(config\) => \{[\s\S]*?fileConnection\.tokenFor\(config\)[\s\S]*?fileToken\.managed[\s\S]*?config\.runtime\.provider === 'openai'/,
    '共享读取器必须按调用方捕获的连接快照选择凭据',
  );
  assert.match(
    source,
    /const panelDeps: PanelDepsCtx = \{[\s\S]*?\n\s*getToken,/,
    '面板依赖必须复用共享 getToken（同一个读取器），不得另写一份',
  );

  // 4) 探测也拿同一个共享读取器。
  const probeCalls = source.match(/runGatewayProbe\(stateRef,[^)]*\)/g) ?? [];
  assert.ok(probeCalls.length >= 2, `runGatewayProbe 应有 activate 与 reprobeGateway 两处调用，实际 ${probeCalls.length}`);
  for (const call of probeCalls) {
    assert.match(call, /\bgetToken\b/, `runGatewayProbe 必须以共享读取器 getToken 为令牌来源：${call}`);
  }

  // 5) authMode 必须是**现读**的 getter，不得在 activate 时闭包成常量。
  //    只断言行为测不出这一条：`createAuthTokenReader` 本身确实每次现读它拿到的
  //    getter，把 getter 的返回值在构造时固定住也能通过所有行为用例（实测如此）。
  //    而在扩展里，被固定的是「activate 那一刻的 authMode」，用户改设置就不生效。
  assert.match(
    source,
    /getAuthMode:\s*\(\)\s*=>\s*stateRef\.config\.authMode/,
    'getAuthMode 必须是每次现读 stateRef.config.authMode 的箭头函数；在 activate 时闭包成常量会让改设置不生效',
  );
  assert.ok(
    !/getAuthMode:\s*\(\(\)\s*=>\s*\{/.test(source),
    'getAuthMode 不得写成 IIFE 形式（那等于在构造时把当时的值固定下来）',
  );
});
