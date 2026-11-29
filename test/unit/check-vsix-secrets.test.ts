/**
 * 分发包凭据扫描（`src/core/secret-scan.ts` + `scripts/check-vsix-secrets.mjs`）的测试。
 *
 * 这条防线针对的错误：用户把网关令牌放在仓库根（`./key`、51 字节、无扩展名、`sk-` 开头），
 * 0.3.3 的包里恰好没有它——那是 vsce 默认不打包无扩展名文件的**巧合**。改名叫
 * `api-key.txt` / `.env` 就会被放行，且没有任何自动检查会发现。本文件证明那条防线
 * 真的会报红、而且**报红时不会把令牌本身写进输出**。
 *
 * 分两层：
 *   1. 纯函数层（`scanEntries`）：直接喂文本，覆盖每条规则与不误报；
 *   2. CLI 层：`spawnSync` 真跑 `scripts/check-vsix-secrets.mjs`，断言三态退出码。
 *      CLI 的「有命中 → 1」也在这里用**手工构造的含假令牌 zip**跑一遍（反向验证），
 *      夹具全在 mkdtemp 的一次性目录里，不碰真实 `release/`。
 *
 * 铁律：本文件里出现的令牌一律是**随机假令牌**，绝不用真实令牌的任何片段。
 * 脱敏断言（`evidence` 不含完整令牌）是硬要求，故意放在独立的 test 里。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { scanEntries, FILENAME_REASON_PREFIX } from '../../src/core/secret-scan.ts';
import type { ScanInputEntry } from '../../src/core/secret-scan.ts';

/* ------------------------------------------------------------------ */
/* 仓库定位                                                            */
/* ------------------------------------------------------------------ */

/** 仓库根（含 `src/core` 的那一层）；与其它单测同法，避开 import.meta 的 TS1470。 */
function findRepoRoot(startDir: string = process.cwd()): string {
  let dir = startDir;
  for (;;) {
    if (existsSync(join(dir, 'src', 'core'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) {
      throw new Error(`找不到含 src/core 的仓库根（从 ${startDir} 向上查找到文件系统根）`);
    }
    dir = parent;
  }
}

const REPO_ROOT = findRepoRoot();
const SCRIPT = join(REPO_ROOT, 'scripts', 'check-vsix-secrets.mjs');
const REAL_VSIX = join(REPO_ROOT, 'release', 'hover-ai-0.3.3.vsix');

/** 造一个 `ScanInputEntry`（byteLength 默认按 UTF-8 估，测试里不关心具体值时可省）。 */
function entry(path: string, text: string | null): ScanInputEntry {
  return { path, text, byteLength: text === null ? 0 : Buffer.byteLength(text, 'utf8') };
}

/* ------------------------------------------------------------------ */
/* 1. 文件名规则                                                        */
/* ------------------------------------------------------------------ */

for (const file of ['extension/key', 'extension/.env', 'extension/api.pem', 'extension/config.json']) {
  test(`secret-scan 文件名规则：${file} 命中，且 reason 非空`, () => {
    const findings = scanEntries([entry(file, null)]);
    assert.equal(findings.length, 1, `${file} 应命中 1 项\n${JSON.stringify(findings)}`);
    const hit = findings[0];
    assert.ok(hit !== undefined);
    assert.equal(hit.path, file);
    assert.ok(hit.reason.length > 0, 'reason 不能为空');
    assert.ok(
      hit.reason.startsWith(FILENAME_REASON_PREFIX),
      `reason 应属于文件名规则，实际「${hit.reason}」`
    );
    assert.ok(hit.evidence.length > 0, 'evidence 不能为空');
  });
}

test('secret-scan 文件名规则：大小写不敏感，二进制文件（text=null）也跑', () => {
  const findings = scanEntries([
    entry('extension/KEY', null),
    entry('extension/Creds.PEM', null),
    entry('extension/.env.production', null),
  ]);
  assert.equal(findings.length, 3, JSON.stringify(findings));
  assert.ok(findings.every((f) => f.reason.startsWith(FILENAME_REASON_PREFIX)));
});

test('secret-scan 文件名规则：正常文件不误报', () => {
  const findings = scanEntries([
    entry('extension/package.json', '{}'),
    entry('extension/dist/extension.js', 'console.log(1);'),
    entry('extension/media/tree-sitter-c.wasm', null),
    entry('extension/readme.md', '# hi'),
  ]);
  assert.deepEqual(findings, []);
});

/* ------------------------------------------------------------------ */
/* 2. 内容规则                                                          */
/* ------------------------------------------------------------------ */

/** 30 位随机的假令牌后缀（不用真实令牌任何片段）。 */
const FAKE_SUFFIX = 'Zx7Qw2Lm9Rt4Bv6Nc1Kp8Hd3Ys5Ju0';
const FAKE_TOKEN = `sk-${FAKE_SUFFIX}`;

test('secret-scan 内容规则：含 sk- + 30 位字符的假令牌 → 命中「疑似网关令牌」', () => {
  const text = `{\n  "note": "x",\n  "value": "${FAKE_TOKEN}"\n}\n`;
  const findings = scanEntries([entry('extension/extension/dist/cli.js', text)]);
  const hit = findings.find((f) => f.reason.includes('网关令牌'));
  assert.ok(hit !== undefined, `应命中网关令牌，实际 ${JSON.stringify(findings)}`);
  assert.match(hit.evidence, /第 3 行/, `evidence 应带行号，实际「${hit.evidence}」`);
});

test('secret-scan 内容规则：含 "token":"<24 位>" 的 JSON → 命中「明文 token 字段」', () => {
  const text = '{"baseUrl":"http://x","token":"aaaaaaaaaaaaaaaaaaaaaaaa"}';
  const findings = scanEntries([entry('extension/config.json', text)]);
  const hit = findings.find((f) => f.reason.includes('明文 token 字段'));
  assert.ok(hit !== undefined, `应命中 token 字段，实际 ${JSON.stringify(findings)}`);
});

test('secret-scan 内容规则：sk- 后面不足 20 位不算（sk-... 只是示例占位）', () => {
  const findings = scanEntries([entry('extension/dist/cli.js', '写 {"token": "sk-..."}（权限 600）')]);
  assert.deepEqual(findings, [], '示例占位串不能当令牌');
});

test('secret-scan 内容规则：task-xxx 里的 sk- 段不算网关令牌前缀', () => {
  // 前边界 (?<![A-Za-z0-9_-])：task-Zx7Qw... 里的 sk- 不是前缀
  const text = 'const name = "task-Zx7Qw2Lm9Rt4Bv6Nc1Kp8Hd3Ys5Ju0";';
  const findings = scanEntries([entry('extension/dist/cli.js', text)]);
  assert.deepEqual(findings, []);
});

test('secret-scan 内容规则：ANTHROPIC_AUTH_TOKEN 带真实长值 → 命中「明文环境变量凭据」', () => {
  const text = `ANTHROPIC_AUTH_TOKEN=${FAKE_TOKEN}\n`;
  const findings = scanEntries([entry('extension/.env', text)]);
  // .env 文件名规则也会命中；这里只看内容规则那一条
  const hit = findings.find((f) => f.reason.includes('环境变量凭据'));
  assert.ok(hit !== undefined, `应命中环境变量凭据，实际 ${JSON.stringify(findings)}`);
});

/* ------------------------------------------------------------------ */
/* 3. 不误报                                                            */
/* ------------------------------------------------------------------ */

test('secret-scan 不误报：读环境变量的代码 process.env.ANTHROPIC_AUTH_TOKEN', () => {
  const text =
    'const envToken = process.env["ANTHROPIC_AUTH_TOKEN"];\n' +
    'if (!envToken) throw new Error("缺少网关令牌，请设置 ANTHROPIC_AUTH_TOKEN");\n' +
    'const u = "ANTHROPIC_BASE_URL / ANTHROPIC_AUTH_TOKEN，或 ~/.config/hover-ai/config.json（权限 600）";\n' +
    // 真实产物第 7126 行的形态：转义中文提示 + 路径（路径单独就有 23 个字母数字，必须不命中）
    '  ANTHROPIC_BASE_URL / ANTHROPIC_AUTH_TOKEN\\uFF0C\\u6216 ~/.config/hover-ai/config.json\\uFF08\\u6743\\u9650 600\\uFF09\n';
  const findings = scanEntries([entry('extension/dist/cli.js', text)]);
  assert.deepEqual(findings, [], `代码里的字面量不该命中：${JSON.stringify(findings)}`);
});

test('secret-scan 不误报：esbuild 把中文提示语转义成 \\uXXXX 的长串', () => {
  // 真实产物里 5 处 ANTHROPIC_AUTH_TOKEN 全都是这种形态；先去掉 \uXXXX 再看值长度
  const text =
    '"\\u7F3A\\u5C11\\u7F51\\u5173\\u4EE4\\u724C\\u3002\\u8BF7\\u8BBE\\u7F6E\\u73AF\\u5883\\u53D8\\u91CF ANTHROPIC_AUTH_TOKEN\\uFF0C\\u6216"';
  const findings = scanEntries([entry('extension/dist/cli.js', text)]);
  assert.deepEqual(findings, []);
});

test('secret-scan 不误报：白名单只排除「没有值」的形态，不跳过 .js 里的真实值', () => {
  // 同样是 .js，但真的写了长值 → 必须命中（证明白名单没放宽到「跳过所有 .js」）
  const text = 'process.env["ANTHROPIC_AUTH_TOKEN"] = "' + FAKE_TOKEN + '";\n';
  const findings = scanEntries([entry('extension/dist/cli.js', text)]);
  assert.ok(
    findings.some((f) => f.reason.includes('环境变量凭据')),
    `带真实值的 .js 必须命中，实际 ${JSON.stringify(findings)}`
  );
});

/* ------------------------------------------------------------------ */
/* 4. 脱敏（硬约束）                                                    */
/* ------------------------------------------------------------------ */

test('secret-scan 脱敏：evidence 不含完整令牌（网关令牌）', () => {
  const findings = scanEntries([entry('extension/dist/cli.js', `const t = "${FAKE_TOKEN}";`)]);
  assert.ok(findings.length > 0, '应命中');
  for (const hit of findings) {
    assert.ok(
      !hit.evidence.includes(FAKE_TOKEN),
      `evidence 不能回显完整令牌，实际「${hit.evidence}」`
    );
    assert.ok(!hit.evidence.includes(FAKE_SUFFIX), 'evidence 不能含令牌后缀');
    assert.ok(!hit.reason.includes(FAKE_SUFFIX), 'reason 也不能含令牌内容');
  }
});

test('secret-scan 脱敏：evidence 不含 token 字段的值', () => {
  const value = 'aaaaaaaaaaaaaaaaaaaaaaaa';
  const findings = scanEntries([entry('extension/config.json', `{"token":"${value}"}`)]);
  const hit = findings.find((f) => f.reason.includes('明文 token 字段'));
  assert.ok(hit !== undefined);
  assert.ok(!hit.evidence.includes(value), `evidence 不能回显字段值，实际「${hit.evidence}」`);
});

test('secret-scan 脱敏：evidence 不含环境变量凭据的值', () => {
  const findings = scanEntries([entry('extension/.env', `ANTHROPIC_AUTH_TOKEN=${FAKE_TOKEN}`)]);
  const hit = findings.find((f) => f.reason.includes('环境变量凭据'));
  assert.ok(hit !== undefined);
  assert.ok(!hit.evidence.includes(FAKE_SUFFIX), `evidence 不能回显值，实际「${hit.evidence}」`);
});

/* ------------------------------------------------------------------ */
/* 5. CLI 三态退出码                                                    */
/* ------------------------------------------------------------------ */

function runScript(args: string[]) {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

test('CLI：--vsix 指向不存在的路径 → 退出 2', () => {
  const missing = join(tmpdir(), 'hover-ai-no-such-vsix-1234567890.vsix');
  assert.equal(existsSync(missing), false, '前提：这个路径不该存在');
  const r = runScript(['--vsix', missing]);
  assert.equal(r.status, 2, `无法扫描应退出 2，实际 ${r.status}\n${r.stdout}${r.stderr}`);
  assert.match(r.stdout, /无法扫描/);
});

test('CLI：release 目录里没有任何 vsix → 退出 2', () => {
  const emptyDir = mkdtempSync(join(tmpdir(), 'hover-ai-sec-empty-'));
  try {
    const r = runScript(['--release-dir', emptyDir]);
    assert.equal(r.status, 2, `实际 ${r.status}\n${r.stdout}${r.stderr}`);
    assert.match(r.stdout, /无法扫描/);
  } finally {
    rmSync(emptyDir, { recursive: true, force: true });
  }
});

/**
 * 造一个含指定文件的最小 vsix（真实 zip 结构：`extension/...`）。
 * 用 `zip` 打；缺 `zip` 直接失败（与 check-release-freshness 测试同口径——
 * 本仓库的打包链硬依赖 zip/unzip，跳过会让防线在缺工具时静默消失）。
 */
function packFakeVsix(files: Record<string, string>): string {
  const stage = mkdtempSync(join(tmpdir(), 'hover-ai-sec-stage-'));
  const outDir = mkdtempSync(join(tmpdir(), 'hover-ai-sec-out-'));
  try {
    // zip 时把 stage 整体打成 extension/：先建 extension 子目录放文件
    const extDir = join(stage, 'extension');
    mkdirSync(extDir, { recursive: true });
    writeFileSync(join(stage, 'extension.vsixmanifest'), '<xml/>\n');
    writeFileSync(join(stage, '[Content_Types].xml'), '<Types/>\n');
    for (const [rel, body] of Object.entries(files)) {
      const full = join(extDir, rel);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, body);
    }
    const vsixPath = join(outDir, 'hover-ai-0.0.0.vsix');
    const z = spawnSync('zip', ['-q', '-r', vsixPath, 'extension', 'extension.vsixmanifest', '[Content_Types].xml'], {
      cwd: stage,
      encoding: 'utf8',
    });
    assert.equal(z.status, 0, `造夹具 vsix 失败：${z.stderr}`);
    return vsixPath;
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

test('CLI 反向验证：手工构造的含假令牌 zip → 退出 1 并列出命中项', () => {
  const cleaner = packFakeVsix({ 'dist/extension.js': 'console.log("clean");\n' });
  const dirty = packFakeVsix({
    'dist/extension.js': 'console.log("x");\n',
    'dist/leak.js': `const k = "${FAKE_TOKEN}";\n`,
  });
  try {
    // 干净包 → 0
    const cleanRes = runScript(['--vsix', cleaner]);
    assert.equal(cleanRes.status, 0, `干净包应退出 0，实际 ${cleanRes.status}\n${cleanRes.stdout}${cleanRes.stderr}`);
    assert.match(cleanRes.stdout, /未发现凭据泄露/);

    // 脏包 → 1，且逐条列出，但**不回显令牌**
    const dirtyRes = runScript(['--vsix', dirty]);
    assert.equal(dirtyRes.status, 1, `含假令牌应退出 1，实际 ${dirtyRes.status}\n${dirtyRes.stdout}${dirtyRes.stderr}`);
    assert.match(dirtyRes.stdout, /extension\/dist\/leak\.js/, '必须点名泄露文件');
    assert.match(dirtyRes.stdout, /疑似网关令牌/);
    assert.ok(!dirtyRes.stdout.includes(FAKE_TOKEN), 'stdio 不能回显完整令牌');
    assert.ok(!dirtyRes.stderr.includes(FAKE_TOKEN), 'stderr 不能回显完整令牌');
  } finally {
    rmSync(dirname(cleaner), { recursive: true, force: true });
    rmSync(dirname(dirty), { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ */
/* 6. 真实包烟测（不存在则跳过，不失败）                                 */
/* ------------------------------------------------------------------ */

const REAL_VSIX_EXISTS = existsSync(REAL_VSIX);

test(
  '真实包烟测：release/hover-ai-0.3.3.vsix 扫描结果为空',
  { skip: REAL_VSIX_EXISTS ? false : 'release/hover-ai-0.3.3.vsix 不存在，跳过烟测' },
  () => {
    const r = runScript(['--vsix', REAL_VSIX]);
    assert.equal(
      r.status,
      0,
      `真实包应无命中，实际退出 ${r.status}\nstdout:\n${r.stdout}\nstderr:\n${r.stderr}`
    );
    assert.match(r.stdout, /未发现凭据泄露/);
    // 文件数与人工确认的 13 个一致（防止脚本其实没解出东西却报干净）
    assert.match(r.stdout, /共 13 个文件/, `应解出 13 个文件，实际：\n${r.stdout}`);
  }
);

test('真实包存在时：包大小与 stat 一致（防止扫描的是别的文件）', () => {
  if (!REAL_VSIX_EXISTS) return;
  const bytes = statSync(REAL_VSIX).size;
  const r = runScript(['--vsix', REAL_VSIX]);
  assert.ok(r.stdout.includes(`${bytes} 字节`), `输出应含真实字节数 ${bytes}，实际：\n${r.stdout}`);
});
