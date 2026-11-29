/**
 * `scripts/check-release-freshness.mjs` 的**行为**测试。
 *
 * 背景（这次必须根治的那个错误）：0.3.1 的 vsix 打在 16:38，而 `src/extension.ts`
 * 的修复 16:55 才完成——**包里没有最新代码**。同一个坑已经踩过三次（0.3.0、0.3.1
 * 都是打完包又出新修复），根因不是谁忘了，而是「产物是否落后于源码」从来没被自动检查。
 * 那个脚本就是补这条防线的；本文件证明**那条防线真的会报红**。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 为什么用「临时仓库 + 真实 vsix 结构」而不是 import 脚本内部函数
 * ─────────────────────────────────────────────────────────────────────────
 * 要防的错误有两类：
 *   1. 判定逻辑写错（一致却报红 / 不一致却放行）；
 *   2. 退出码或输出写错（报红了但 exit 0，或消息里不说是哪个文件）。
 * 只在进程内调用内部函数只能覆盖第 1 类——而「命令整体是不是真的按预期退出、
 * 输出里到底有没有点名文件」才是贴报告时要依赖的东西。所以这里用 `spawnSync`
 * **真跑一遍 CLI**，断言退出码与 stdout 文案。
 *
 * 夹具是 mkdtempSync 造的一次性目录：里面有一份最小的「仓库」（package.json +
 * dist/ + media/），和一个用 `zip` 打出来的 vsix（布局与 vsce 产物一致：
 * `extension/package.json`、`extension/dist/...`）。**绝不碰真实的 release/**——
 * 那条 release 目录里是待交付的包，测试写进去等于污染交付物。
 *
 * `zip` 若不存在，测试直接失败（不是 skip）：本仓库的打包含 `unzip` 是硬依赖
 * （package.sh 第 0 步就查），跳过会让这条防线在缺工具时静默消失。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

/* ------------------------------------------------------------------ */
/* 仓库定位与脚本路径                                                  */
/* ------------------------------------------------------------------ */

/** 仓库根（含 `src/core` 的那一层）；与其它单测的 findRepoRoot 同法，避开 import.meta 的 TS1470。 */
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
const SCRIPT = join(REPO_ROOT, 'scripts', 'check-release-freshness.mjs');

/** 先证明工具在：`zip` 造夹具、`unzip`/`cmp` 是脚本自身的依赖。缺了直接失败，不 skip。 */
test('前置：zip / unzip / cmp 可用（夹具与检查脚本都依赖它们）', () => {
  for (const cmd of ['zip', 'unzip', 'cmp']) {
    const r = spawnSync('sh', ['-c', `command -v ${cmd}`], { encoding: 'utf8' });
    assert.equal(r.status, 0, `缺少命令 ${cmd}：本测试用它造夹具/跑检查，不能跳过`);
  }
  assert.ok(existsSync(SCRIPT), `检查脚本不存在：${SCRIPT}`);
});

/* ------------------------------------------------------------------ */
/* 夹具：临时仓库 + vsix                                               */
/* ------------------------------------------------------------------ */

/**
 * 关键产物的固定内容。内容只需**可区分**（`dist/extension.js` 与包内不同时能被
 * cmp 抓到），不要求是真 JS。
 */
const WORK_TREE_FILES: Record<string, string> = {
  'dist/extension.js': '// extension bundle v0.3.2\nconsole.log("extension");\n',
  'dist/cli.js': '#!/usr/bin/env node\nconsole.log("cli");\n',
  'media/panel.js': 'console.log("panel");\n',
  'media/panel.css': '.panel { color: red; }\n',
  // 这两份也是不经构建的普通文件，检查清单里有它们，夹具就必须有对应物
  'data/glossary.json': '{"entries":[]}\n',
  'media/panel.svg': '<svg xmlns="http://www.w3.org/2000/svg"/>\n',
};

/**
 * 包内 `extension/readme.md` 对应的工作树文件。
 *
 * 单独一份映射而不是塞进 `WORK_TREE_FILES`，因为两者的**包内路径规则不同**：
 * 前者是 vsce 的 `extension/readme.md`（小写重命名），后者是原样路径。
 * 混在一起会让 `packedOverrides` 的键既可能是包内路径又可能是工作树路径。
 *
 * 这一项是 2026-11-28 补的：README 是用户装扩展时唯一会读的文字，原清单只比构建产物，
 * 于是「README 已重写、包内还是旧版」永远不会被发现。
 */
const README_WORK_PATH = 'README.md';
const README_PACKED_PATH = 'readme.md';
const README_BODY = '# hover-ai\n\n新的项目说明。\n';

/**
 * 检查脚本 `KEY_ARTIFACTS` 的条目数：`WORK_TREE_FILES` 的四个构建产物 + README。
 *
 * 从清单推导而不是写死数字：将来再加一份被检查的文件，只需要在这里加一行，
 * 断言自动跟上。写死会让「加了文件但断言没跟上」表现成一条假红——那种红最容易被
 * 当成噪音忽略，然后整条防线失去信用。
 */
const KEY_ARTIFACT_COUNT = Object.keys(WORK_TREE_FILES).length + 1;

/**
 * 造一个临时“仓库”，返回根目录。
 * @param {{ version?: string, overrides?: Record<string, string> }} init
 *   version：package.json 的版本；overrides：覆盖工作树里的某个文件内容（造“不一致”用）
 */
function makeFakeRepo(init: { version?: string; overrides?: Record<string, string> } = {}): string {
  const root = mkdtempSync(join(tmpdir(), 'hover-ai-freshness-repo-'));
  const version = init.version ?? '0.3.2';
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({ name: 'hover-ai', version, main: './dist/extension.js' }, null, 2) + '\n'
  );
  // 构建输入：脚本会拿它们的 mtime 与 dist 比，必须存在且“不新于 dist”（先写它、再写 dist）
  writeFileSync(join(root, 'esbuild.mjs'), '// build script\n');
  mkdirSync(join(root, 'src', 'core'), { recursive: true });
  writeFileSync(join(root, 'src', 'extension.ts'), 'export {};\n');
  writeFileSync(join(root, 'src', 'core', 'x.ts'), 'export const x = 1;\n');

  for (const [rel, body] of Object.entries(WORK_TREE_FILES)) {
    const full = join(root, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, body);
  }
  // README 在仓库根，不在 WORK_TREE_FILES 里（那份表的键是「工作树相对路径」，
  // 而 README 的包内路径被 vsce 改了名，见 README_PACKED_PATH 的注释）
  writeFileSync(join(root, README_WORK_PATH), init.overrides?.[README_WORK_PATH] ?? README_BODY);
  // overrides 在基础文件之后写，模拟“工作树又改了但包没重打”
  for (const [rel, body] of Object.entries(init.overrides ?? {})) {
    if (rel === README_WORK_PATH) continue; // 上面已按 override 写过
    const full = join(root, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, body);
  }
  return root;
}

/**
 * 在工作树之外造一个“包内容”目录，用 zip 打成 vsix。
 *
 * 参数 packedOverrides 决定包内文件内容：不传则与工作树一致（“新鲜包”）；
 * 传 {$file: content} 就能只让包里的某个文件不同（“过期包”）。
 *
 * @param {string} repoRoot 临时仓库根
 * @param {string} version vsix 文件名与包内 package.json 的版本
 * @param {{ packedOverrides?: Record<string, string>, packedVersion?: string, releaseDir?: string, fileName?: string }} opts
 * @returns {{ vsixPath: string, releaseDir: string }}
 */
function packFakeVsix(
  repoRoot: string,
  version: string,
  opts: {
    packedOverrides?: Record<string, string>;
    packedVersion?: string;
    releaseDir?: string;
    fileName?: string;
    /** 追加到包内 package.json 的字段，用于造「版本相同、内容不同」的夹具。 */
    packedPackageJsonExtra?: Record<string, unknown>;
  } = {}
): { vsixPath: string; releaseDir: string } {
  const stage = mkdtempSync(join(tmpdir(), 'hover-ai-freshness-stage-'));
  const extDir = join(stage, 'extension');
  mkdirSync(extDir, { recursive: true });

  const packedVersion = opts.packedVersion ?? version;
  // `packedPackageJsonExtra` 用来造「版本号相同、内容不同」的包：这正是
  // 0.3.9 那个真实事故的形态（清单描述改了但没重打包），只比版本号的守卫发现不了。
  writeFileSync(
    join(extDir, 'package.json'),
    JSON.stringify(
      { name: 'hover-ai', version: packedVersion, main: './dist/extension.js', ...opts.packedPackageJsonExtra },
      null,
      2
    ) + '\n'
  );
  for (const [rel, body] of Object.entries(WORK_TREE_FILES)) {
    const full = join(extDir, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, opts.packedOverrides?.[rel] ?? body);
  }
  // README：包内落在 `extension/readme.md`（vsce 的布局），内容默认与工作树一致
  writeFileSync(
    join(extDir, README_PACKED_PATH),
    opts.packedOverrides?.[README_PACKED_PATH] ?? README_BODY
  );

  const releaseDir = opts.releaseDir ?? join(repoRoot, 'release');
  mkdirSync(releaseDir, { recursive: true });
  const vsixPath = join(releaseDir, opts.fileName ?? `hover-ai-${version}.vsix`);
  // 用 zip 打真实 vsix 结构：脚本靠 unzip 解包，必须是合法 zip
  const z = spawnSync('zip', ['-q', '-r', vsixPath, 'extension'], { cwd: stage, encoding: 'utf8' });
  assert.equal(z.status, 0, `造夹具 vsix 失败：${z.stderr}`);
  rmSync(stage, { recursive: true, force: true });
  return { vsixPath, releaseDir };
}

/**
 * 跑检查脚本。--repo-root / --release-dir 都显式传入，脚本绝不读真实仓库。
 * @returns {{ status: number | null, stdout: string, stderr: string }}
 */
function runCheck(repoRoot: string, releaseDir?: string) {
  const args = [SCRIPT, '--repo-root', repoRoot];
  if (releaseDir !== undefined) args.push('--release-dir', releaseDir);
  const r = spawnSync(process.execPath, args, { encoding: 'utf8' });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

/** 临时目录登记与统一清理（每个用例自己 finally 清掉，避免泄漏到 /tmp）。 */
function withTemp<T>(fn: () => T): T {
  return fn();
}

/* ------------------------------------------------------------------ */
/* 1. 正向：包与工作树一致 → 通过                                      */
/* ------------------------------------------------------------------ */

test('check-release-freshness：包与工作树逐字节一致 → 退出 0，且报告“未过期”', () => {
  const repo = makeFakeRepo();
  try {
    const { releaseDir } = packFakeVsix(repo, '0.3.2');
    const r = runCheck(repo, releaseDir);
    assert.equal(r.status, 0, `应通过，实际退出 ${r.status}\nstdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
    assert.match(r.stdout, /与工作树逐字节一致/, '结论里必须明确说「逐字节一致」');
    assert.match(r.stdout, /hover-ai-0\.3\.2\.vsix/, '结论里必须点名最新包');
    assert.match(r.stdout, /版本 0\.3\.2/);
    // 四份构建产物 + README 都应标 ✓
    // 数量从 KEY_ARTIFACT_COUNT 推导而不是写死 4/5：清单将来再加一份文件时，
    // 这里不该跟着改（写死会让「加了文件但测试没跟上」表现成一条假红）。
    const ticks = r.stdout.match(/✓/g) ?? [];
    assert.equal(
      ticks.length,
      KEY_ARTIFACT_COUNT,
      `应有 ${KEY_ARTIFACT_COUNT} 个 ✓（关键产物清单长度），实际 ${ticks.length}\n${r.stdout}`
    );
    assert.equal((r.stdout.match(/✗/g) ?? []).length, 0, '通过时不应有 ✗');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ */
/* 2. 负向：某一关键文件不一致 → 非 0，且点出是哪个文件                  */
/* ------------------------------------------------------------------ */

/**
 * 四个关键产物各造一次“包内与工作树不同”，逐个断言。
 * 这是本文件最核心的覆盖：如果检查只写死比 extension.js，替换成 cli.js 漏检也测不出。
 */
for (const keyFile of Object.keys(WORK_TREE_FILES)) {
  test(`check-release-freshness：包内 ${keyFile} 与工作树不同 → 非 0 退出并点名该文件`, () => {
    const repo = makeFakeRepo();
    try {
      // 让包里这个文件少一行：内容不同，但仍是合法 zip
      const { releaseDir } = packFakeVsix(repo, '0.3.2', {
        packedOverrides: { [keyFile]: `${WORK_TREE_FILES[keyFile]}// stale\n` },
      });
      const r = runCheck(repo, releaseDir);
      assert.notEqual(r.status, 0, `应报红，实际退出 0\nstdout:\n${r.stdout}`);
      assert.equal(r.status, 1, '「包过期」的退出码必须是 1（与「没有包」的 2 区分）');
      assert.match(
        r.stdout,
        new RegExp(`${keyFile.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*[·:]?`),
        `消息里必须点名 ${keyFile}`
      );
      assert.match(r.stdout, /落后于当前源码/, '结论必须是「落后」');
      // 且只点名这一个文件：其余仍应是 ✓
      assert.equal(
        (r.stdout.match(/✓/g) ?? []).length,
        KEY_ARTIFACT_COUNT - 1,
        `应恰好 ${KEY_ARTIFACT_COUNT - 1} 个 ✓\n${r.stdout}`
      );
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
}

test('check-release-freshness：包内 readme.md 与工作树不同 → 报红并点名 README.md', () => {
  // 这条是 README 进清单的回归守卫。没有它，把 KEY_ARTIFACTS 里那行 README 删掉
  // 也不会有任何测试变红——而 README 是用户装扩展时唯一会读的正文。
  const repo = makeFakeRepo();
  try {
    const { releaseDir } = packFakeVsix(repo, '0.3.2', {
      // 包内还是旧版 README，工作树已经重写过
      packedOverrides: { [README_PACKED_PATH]: '# hover-ai\n\n旧版说明。\n' },
    });
    const r = runCheck(repo, releaseDir);
    assert.equal(r.status, 1, `README 过期应报红，实际退出 ${r.status}\n${r.stdout}`);
    assert.match(r.stdout, /README\.md/, '消息里必须点名 README.md（工作树路径，不是包内小写名）');
    assert.match(r.stdout, /落后于当前源码/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('check-release-freshness：包内 extension.js 多一段（模拟打完后改代码）→ 报红并给出差异位置', () => {
  const repo = makeFakeRepo();
  try {
    // 包是“打完后工作树又加了一行”的形态：包里短、工作树长
    const { releaseDir } = packFakeVsix(repo, '0.3.2', {
      packedOverrides: { 'dist/extension.js': '// old bundle\n' },
    });
    const r = runCheck(repo, releaseDir);
    assert.equal(r.status, 1);
    assert.match(r.stdout, /dist\/extension\.js/);
    // cmp 的差异位置必须被翻译成人能读的一句话，而不是原始英文行
    assert.match(r.stdout, /(第 \d+ 字节.*起不同|长度不同)/, `应给出差异位置，实际：\n${r.stdout}`);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ */
/* 3. 没有 vsix → 非 0，且消息必须是「从未打包」而非「过期」              */
/* ------------------------------------------------------------------ */

test('check-release-freshness：release 下没有 vsix → 退出 2，消息是“从未打包”而不是“过期”', () => {
  const repo = makeFakeRepo();
  try {
    mkdirSync(join(repo, 'release'), { recursive: true });
    const r = runCheck(repo);
    assert.equal(r.status, 2, `「没有包」的退出码必须是 2，实际 ${r.status}\n${r.stdout}`);
    assert.match(r.stdout, /没有任何 hover-ai-\*\.vsix|从未打包/);
    assert.doesNotMatch(r.stdout, /落后于当前源码/, '不能把“没有包”误说成“包过期”——两者修法不同');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('check-release-freshness：release 目录整个不存在 → 同样按「从未打包」退出 2', () => {
  const repo = makeFakeRepo();
  try {
    // 不创建 release/
    const r = runCheck(repo);
    assert.equal(r.status, 2, `实际退出 ${r.status}\n${r.stdout}${r.stderr}`);
    assert.match(r.stdout, /release 目录不存在|从.*打过包/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ */
/* 4. 版本号：bump 了没重打包 → 报红                                    */
/* ------------------------------------------------------------------ */

test('check-release-freshness：package.json 版本比最新包高（bump 后没重打包）→ 退出 1', () => {
  const repo = makeFakeRepo({ version: '0.3.3' });
  try {
    // 包里是与工作树一致的旧 0.3.2
    const { releaseDir } = packFakeVsix(repo, '0.3.2');
    const r = runCheck(repo, releaseDir);
    assert.equal(r.status, 1, `版本不一致应报红，实际退出 ${r.status}\n${r.stdout}`);
    assert.match(r.stdout, /0\.3\.2/);
    assert.match(r.stdout, /0\.3\.3/);
    assert.match(r.stdout, /不一致/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('check-release-freshness：包内 package.json 版本与文件名不符 → 退出 1', () => {
  const repo = makeFakeRepo();
  try {
    // 文件名 0.3.2，但包内写的是 0.3.1：手工改名/拼错的形态
    const { releaseDir } = packFakeVsix(repo, '0.3.2', { packedVersion: '0.3.1' });
    const r = runCheck(repo, releaseDir);
    assert.equal(r.status, 1, `实际退出 ${r.status}\n${r.stdout}`);
    assert.match(r.stdout, /包内 package\.json 版本 0\.3\.1/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ */
/* 5. 多版本：必须选“最新”的那个，不是文件列表第一个                    */
/* ------------------------------------------------------------------ */

test('check-release-freshness：release 下有多个版本时，以版本号最高者为准', () => {
  const repo = makeFakeRepo();
  try {
    const releaseDir = join(repo, 'release');
    // 先打旧版本（数字比较：0.3.10 > 0.3.9，字符串比较会反过来）
    packFakeVsix(repo, '0.3.9', { releaseDir });
    packFakeVsix(repo, '0.3.10', { releaseDir });
    const r = runCheck(repo, releaseDir);
    // 工作树版本是 0.3.2，0.3.10 是最高版本 → 版本不一致必然报红；
    // 关键是消息里点名的是 0.3.10 而不是 0.3.9 或 0.3.2
    assert.equal(r.status, 1);
    assert.match(r.stdout, /最新包\s*：hover-ai-0\.3\.10\.vsix/, `应选版本号最高的包，实际：\n${r.stdout}`);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ */
/* 6. dist 自身过期：包 == dist，但 dist 落后于 src（改完忘了 build）      */
/* ------------------------------------------------------------------ */

test('check-release-freshness：包与 dist 一致、但 src 比 dist 新（忘了 build）→ 退出 1', () => {
  const repo = makeFakeRepo();
  try {
    const { releaseDir } = packFakeVsix(repo, '0.3.2');
    // 先确认基线是通过的
    assert.equal(runCheck(repo, releaseDir).status, 0);

    // 只动 src：包与 dist 仍然逐字节一致（内容比对通过），但 dist 已落后于构建输入。
    // 这一条防的正是「内容比对覆盖不到的角」——必须由 mtime 补充检查兜住。
    const srcFile = join(repo, 'src', 'extension.ts');
    // utimesSync 显式把 mtime 拨到未来，避免文件系统 mtime 精度导致比较不过；
    // 这里不依赖“写入得快”，判定是确定的。
    const future = new Date(Date.now() + 60_000);
    writeFileSync(srcFile, 'export const changed = true;\n');
    utimesSync(srcFile, future, future);

    const r = runCheck(repo, releaseDir);
    assert.equal(r.status, 1, `dist 比源码旧必须报红，实际 ${r.status}\n${r.stdout}`);
    assert.match(r.stdout, /dist\/extension\.js 比构建输入旧/);
    assert.match(r.stdout, /src\/extension\.ts/, '消息里必须点名是哪个源码文件更新了');
    assert.match(r.stdout, /npm run build/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('check-release-freshness：只改 src/cli.ts 的依赖链之外（src/vscode）不误报 cli.js 过期', () => {
  const repo = makeFakeRepo();
  try {
    const { releaseDir } = packFakeVsix(repo, '0.3.2');
    // src/vscode/** 不在 src/cli.ts 的 import 链上（D5）；把它调新不该判 cli.js 过期。
    // 误报一次，检查就会被当成噪音忽略——所以要钉住这条。
    const file = join(repo, 'src', 'vscode', 'panel.ts');
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, 'export const panel = 1;\n');
    const future = new Date(Date.now() + 60_000);
    utimesSync(file, future, future);

    const r = runCheck(repo, releaseDir);
    // extension.js 会因 src/ 下有更新文件而报「比构建输入旧」，这是正确行为；
    // 断言的是 cli.js 不被牵连。
    assert.match(r.stdout, /✓ dist\/cli\.js/, `cli.js 内容一致应仍打 ✓\n${r.stdout}`);
    assert.doesNotMatch(r.stdout, /dist\/cli\.js 比构建输入旧/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ */
/* 7. 自检：夹具本身是有效的反对照（防止“一致”其实是因为都没比）          */
/* ------------------------------------------------------------------ */

test('check-release-freshness 自检：同一夹具下改工作树即可把“通过”翻成“报红”', () => {
  withTemp(() => {
    const repo = makeFakeRepo();
    try {
      const { releaseDir } = packFakeVsix(repo, '0.3.2');
      assert.equal(runCheck(repo, releaseDir).status, 0, '初始状态应通过（否则后面翻红没有意义）');

      // 只改工作树的 media/panel.css：唯一的变化点就是“包比源码旧”
      writeFileSync(join(repo, 'media', 'panel.css'), '.panel { color: blue; }\n');
      const after = runCheck(repo, releaseDir);
      assert.equal(after.status, 1, `改工作树后必须报红，实际 ${after.status}\n${after.stdout}`);
      assert.match(after.stdout, /media\/panel\.css/, '必须点名改变的文件');

      // 把包也重打一份到新版本，应重新回到流畅状态 —— 证明报红不是夹具坏掉
      packFakeVsix(repo, '0.3.2', {
        releaseDir,
        packedOverrides: { 'media/panel.css': '.panel { color: blue; }\n' },
        fileName: 'hover-ai-0.3.2.vsix',
      });
      const repack = runCheck(repo, releaseDir);
      assert.equal(repack.status, 0, `重打包后应恢复通过，实际 ${repack.status}\n${repack.stdout}`);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});

/* ------------------------------------------------------------------ */
/* 6. 包内 package.json 的**内容**（不止版本号）                        */
/* ------------------------------------------------------------------ */

/**
 * 这一组守卫的是 0.3.9 的真实事故（`commander-open-issues.md` §64.8）：
 * `contributes.configuration` 里 11 项「暂未生效，预留项」的诚实描述只改了工作区
 * 的 package.json，**从未重新打包**。用户在设置面板看到的是旧描述——
 * 「每日网关调用上限。超出后只允许缓存命中」——而那个功能根本没有实现。
 *
 * 原有的守卫全都发现不了：`KEY_ARTIFACTS` 只比 dist/media/README/glossary，
 * package.json 只比了 `version` 字段。版本号一致、dist 也一致，但描述文本漂了。
 *
 * 所以这里造的是「版本号相同、只有描述不同」的夹具——如果检查退回成「只比版本」，
 * 这些用例会全绿，等于没有守卫。
 */

test('check-release-freshness：版本号相同但 package.json 描述不同 → 退出 1 并点名内容不一致', () => {
  const repo = makeFakeRepo({ version: '0.3.2' });
  try {
    // 让包内的 package.json 带一个工作树没有的字段：模拟「描述改了但没重打包」
    const { releaseDir } = packFakeVsix(repo, '0.3.2', {
      packedPackageJsonExtra: { contributes: { configuration: { properties: { 'hoverAi.x': { description: '旧描述' } } } } },
    });
    const r = runCheck(repo, releaseDir);
    assert.equal(r.status, 1, `包内 package.json 内容不一致应报红，实际退出 ${r.status}\n${r.stdout}`);
    assert.match(r.stdout, /包内 package\.json 的内容与工作树不一致/);
    // 版本号必须仍然一致——证明报红的原因不是版本，而是内容
    assert.match(r.stdout, /包内版本：0\.3\.2（与文件名一致）/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('check-release-freshness：内容一致时不得因该检查误报（避免守卫被当噪音）', () => {
  const repo = makeFakeRepo({ version: '0.3.2' });
  try {
    const { releaseDir } = packFakeVsix(repo, '0.3.2');
    const r = runCheck(repo, releaseDir);
    assert.equal(r.status, 0, `新鲜包不应报红，实际退出 ${r.status}\n${r.stdout}`);
    assert.doesNotMatch(r.stdout, /包内 package\.json 的内容与工作树不一致/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
