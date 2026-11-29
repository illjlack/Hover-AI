#!/usr/bin/env node
/**
 * release 产物过期检测（`npm run check:release`）。
 *
 * 一条命令回答：`release/` 下最新的 vsix 是否落后于当前工作树？
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 为什么需要这个脚本（它是被同一个错误逼出来的）
 * ─────────────────────────────────────────────────────────────────────────
 * 0.3.0 与 0.3.1 都是打包之后又落了修复：0.3.1 的 vsix 生成于 16:38，
 * 而 `src/extension.ts` 的 openPanel 修复在 16:55 才完成（`dist/extension.js`
 * 同时刻重编）。结果是「包在、代码对、包里的代码不对」，且**没有任何自动检查**
 * 能发现——只能靠人记得重新打包。这个脚本把「包是否落后」变成一条可执行的断言。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 为什么以「内容比对」为主判据，而不是 mtime
 * ─────────────────────────────────────────────────────────────────────────
 * mtime 可以轻易被伪造或误改：`git checkout` 会把文件 mtime 刷成当前时间，
 * `cp -p` 能保留任意时间戳，NFS/容器的时钟也可能漂。用 mtime 判「包过期」会
 * 同时产生漏报（包比源码旧但 mtime 被刷新）与误报（内容其实一致）。
 *
 * 所以主判据是**逐字节内容比对**：把 vsix 解包，用 `cmp` 把包内关键产物与工作树
 * 同名文件比。内容一致 = 包就是这份源码打的；任一文件不同 = 包落后（或被改过）。
 *
 * mtime 只做**补充检查**，且方向是「打包链上游」：dist/ 自身是否比它的构建输入
 * （`src/**\/*.ts`、`esbuild.mjs`、`package.json`）旧。这一条补的是内容比对覆盖
 * 不到的角落——如果改完源码忘了 `npm run build`，那么「包 == dist」照样成立，
 * 但 dist 本身已经过期，包仍然不含最新源码。该检查在内容比对之外，单独判定。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 关键产物清单
 * ─────────────────────────────────────────────────────────────────────────
 * 只比「改一行就影响运行时行为或用户读到的内容」的文件：
 *   dist/extension.js、dist/cli.js（esbuild 产物）
 *   media/panel.js、media/panel.css（手写 webview 资源，直接进包、不经构建）
 *   README.md（vsce 打进包内的 `extension/readme.md`，是用户在扩展市场页读到的正文）
 * 其余随包文件（wasm、vendor、glossary）要么是二进制外部副本，要么与源码改动无关，
 * 不在这条防线的射程内。
 *
 * **README 为什么必须在清单里**（2026-11-28 补）：原清单只有四份构建产物，于是
 * 「README 已经按实测重写、包内还是旧版」这种过期**完全不会被发现**——而 README 是
 * 用户装扩展时唯一会读的文字。`package.sh` 用 vsce 打包时会把它一起放进包，
 * 所以它和 `dist/` 一样是「包内副本必须在打包时刻等于工作树」的东西。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 退出码（三者语义不同，方便 CI / 脚本区分）
 * ─────────────────────────────────────────────────────────────────────────
 *   0  最新包与工作树逐字节一致（且 dist 不比构建输入旧）
 *   1  包过期 / 包内版本与工作树不符 / dist 自身过期
 *   2  release 下没有任何 vsix：「从未打包过」，与「打包过但已过期」区分开
 *
 * 用法：
 *   node scripts/check-release-freshness.mjs
 *   node scripts/check-release-freshness.mjs --json
 *   node scripts/check-release-freshness.mjs --repo-root <dir> --release-dir <dir>   # 测试夹具用
 *
 * 本文件在 tsconfig.scripts.json 的 include 范围内且开了 checkJs，必须零类型错误。
 */

import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const DEFAULT_REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const EXIT_OK = 0;
const EXIT_STALE = 1;
const EXIT_MISSING = 2;

/**
 * 关键产物：包内路径 → 工作树路径。
 * 包内一律在 `extension/` 前缀下（vsce 的打包布局，package.sh 第 7 步也按此前缀断言）。
 * @type {readonly { packed: string, work: string }[]}
 */
const KEY_ARTIFACTS = [
  { packed: 'extension/dist/extension.js', work: 'dist/extension.js' },
  { packed: 'extension/dist/cli.js', work: 'dist/cli.js' },
  { packed: 'extension/media/panel.js', work: 'media/panel.js' },
  { packed: 'extension/media/panel.css', work: 'media/panel.css' },
  // vsce 把仓库根的 README.md 打进 `extension/readme.md`（小写，vsce 自己的重命名）。
  // 它在包内是**普通文件**，改动不会触发任何构建，所以只能靠这条比对兜住。
  { packed: 'extension/readme.md', work: 'README.md' },
  // 下面两份同样是不经构建的普通文件，但它们更隐蔽：改了它们连 `npm run build`
  // 都不会重跑，也不会有任何测试变红。
  //   - `data/glossary.json`：术语表，直接进 prompt，改错了会静默改变模型输出质量
  //   - `media/panel.svg`：webview 图标，手写源码（`.vscodeignore` 注释里就写明它是
  //     「手写源码，已入库」，与 panel.js/css 同级），只是因为它小、很少改而没进清单
  { packed: 'extension/data/glossary.json', work: 'data/glossary.json' },
  { packed: 'extension/media/panel.svg', work: 'media/panel.svg' },
];

/**
 * dist 的构建输入（mtime 补充检查用）：这些文件变了，dist 必须重编。
 * `package.json` 也在内——esbuild.mjs 把 version 通过 define 注入产物，bump 后
 * 不重编会让包内 `__HOVER_AI_VERSION__` 停在旧版本。
 *
 * 为什么按入口分开列输入，而不是「src/ 下任意 .ts 都算所有产物的输入」：
 * `src/cli.ts` 的 import 链不含 `src/vscode/**`（D5），改 `src/vscode/panel.ts`
 * 并不会改变 `dist/cli.js`。一刀切会把「改扩展代码」误报成「cli.js 过期」，
 * 让检查从此被当成噪音忽略——守卫误报一次就失去信用。
 */
/** @type {Record<string, string[]>} */
const BUILD_INPUT_FILES = {
  'dist/extension.js': ['esbuild.mjs', 'package.json'],
  'dist/cli.js': ['esbuild.mjs', 'package.json'],
};
/** @type {Record<string, string[]>} */
const BUILD_INPUT_DIRS = {
  'dist/extension.js': ['src'],
  // cli 只从 src/core、src/cli.ts 与 eval/ 取代码；src/vscode 不在链上
  'dist/cli.js': ['src/core', 'eval'],
};

/** @typedef {{ repoRoot: string, releaseDir: string, json: boolean }} Options */

/** 打印用法并退出。 @returns {never} */
function usage() {
  console.log(
    '用法：node scripts/check-release-freshness.mjs [--json] [--repo-root <dir>] [--release-dir <dir>]\n' +
      '\n' +
      '  --json               只输出机器可读 JSON（stdout），人读消息仍在 stderr\n' +
      '  --repo-root <dir>    仓库根（默认本脚本上一级目录），测试夹具有用\n' +
      '  --release-dir <dir>  release 目录（默认 <repo-root>/release）\n' +
      '\n' +
      '退出码：0 一致；1 过期/版本不符/dist 自旧；2 release 下没有任何 vsix。\n'
  );
  process.exit(EXIT_OK);
}

/**
 * 解析命令行。未知参数直接报错退出——静默忽略会让「以为检查了某个目录」变成假绿。
 * @param {string[]} argv
 * @returns {Options}
 */
function parseArgs(argv) {
  /** @type {Options} */
  const opts = { repoRoot: DEFAULT_REPO_ROOT, releaseDir: '', json: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--json') {
      opts.json = true;
    } else if (arg === '-h' || arg === '--help') {
      usage();
    } else if (arg === '--repo-root' || arg === '--release-dir') {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('-')) {
        console.error(`错误：${arg} 需要一个目录参数。`);
        process.exit(EXIT_STALE);
      }
      if (arg === '--repo-root') {
        opts.repoRoot = path.resolve(value);
      } else {
        opts.releaseDir = path.resolve(value);
      }
      i += 1;
    } else {
      console.error(`错误：未知参数 ${arg}。用 --help 查看用法。`);
      process.exit(EXIT_STALE);
    }
  }
  if (opts.releaseDir === '') {
    opts.releaseDir = path.join(opts.repoRoot, 'release');
  }
  return opts;
}

/** 依赖的外部命令缺失时直接报错——「命令不存在」不能被当成「检查通过」。 */
function requireCommands() {
  const missing = ['unzip', 'cmp'].filter(
    (cmd) => spawnSync('sh', ['-c', `command -v ${cmd}`], { stdio: 'ignore' }).status !== 0
  );
  if (missing.length > 0) {
    console.error(
      `错误：缺少命令 ${missing.join('、')}。本检查用 unzip 解包 vsix、用 cmp 做逐字节比对；` +
        '在 Debian/Ubuntu 上安装 unzip 与 diffutils 后重试。'
    );
    process.exit(EXIT_STALE);
  }
}

/**
 * 从文件名里抽版本号：`hover-ai-0.3.2.vsix` → `0.3.2`；`hover-ai-0.3.2+20261128.1.vsix` → 带构建号。
 * 不符合命名的 .vsix 返回 null（不是本项目的包，不参与「最新包」评选）。
 * @param {string} file 文件名（不是路径）
 * @returns {{ core: number[], build: number[] | null } | null}
 */
function parseVersionOfFile(file) {
  const m = /^hover-ai-(.+)\.vsix$/.exec(file);
  if (!m || m[1] === undefined) return null;
  const raw = m[1];
  const plusAt = raw.indexOf('+');
  const coreText = plusAt === -1 ? raw : raw.slice(0, plusAt);
  const core = coreText.split('.').map((n) => Number(n));
  if (core.some((n) => !Number.isInteger(n) || n < 0)) return null;
  if (plusAt === -1) return { core, build: null };
  // 构建号形如 20261128.1：按数字分段比较（字符串比较会把 .10 判成小于 .9）
  const build = raw
    .slice(plusAt + 1)
    .split('.')
    .map((n) => Number(n));
  if (build.some((n) => !Number.isInteger(n) || n < 0)) return null;
  return { core, build };
}

/**
 * 版本比较：core 逐段比，core 相同则比构建号（无构建号视为最低）。
 * @param {{ core: number[], build: number[] | null }} a
 * @param {{ core: number[], build: number[] | null }} b
 * @returns {number} a<b 负数，a>b 正数，相等 0
 */
function compareVersion(a, b) {
  for (let i = 0; i < Math.max(a.core.length, b.core.length); i++) {
    const d = (a.core[i] ?? 0) - (b.core[i] ?? 0);
    if (d !== 0) return d;
  }
  if (a.build === null && b.build === null) return 0;
  if (a.build === null) return -1;
  if (b.build === null) return 1;
  for (let i = 0; i < Math.max(a.build.length, b.build.length); i++) {
    const d = (a.build[i] ?? 0) - (b.build[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/**
 * 逐字节比对两个文件（用 cmp，不用读进内存再 ===；大文件与二进制都安全）。
 * @param {string} a
 * @param {string} b
 * @returns {{ same: boolean, detail: string }}
 */
function cmpFiles(a, b) {
  // LC_ALL=C 让 cmp 的报错是英文、格式稳定（中文 locale 下是「不同：第 N 字节（第 M 行）」），
  // 便于把「差异位置」抽出来，而不是把两个绝对路径整段塞进报告。
  const r = spawnSync('cmp', [a, b], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } });
  if (r.error) {
    return { same: false, detail: `无法执行 cmp：${r.error.message}` };
  }
  if (r.status === 0) {
    return { same: true, detail: '逐字节相同' };
  }
  const out = `${r.stdout ?? ''}${r.stderr ?? ''}`.trim();
  // GNU cmp：`<a> <b> differ: char 238510, line 6329`
  const m = /differ: (?:char|byte) (\d+), line (\d+)/.exec(out);
  if (m && m[1] !== undefined) {
    return { same: false, detail: `第 ${m[1]} 字节（第 ${m[2] ?? '?'} 行）起不同` };
  }
  if (/EOF on/.test(out)) {
    return { same: false, detail: '长度不同（一方在另一方结束处截断）' };
  }
  return { same: false, detail: out === '' ? `cmp 退出码 ${r.status}` : out.split('\n').pop() ?? '' };
}

/**
 * 递归找目录下指定后缀的最新 mtime；没有文件返回 null。
 * @param {string} dir
 * @param {string[]} exts
 * @returns {{ file: string, mtime: number } | null}
 */
function newestFileWithExt(dir, exts) {
  if (!existsSync(dir)) return null;
  /** @type {{ file: string, mtime: number } | null} */
  let newest = null;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    /** @type {{ file: string, mtime: number } | null} */
    let candidate = null;
    if (entry.isDirectory()) {
      candidate = newestFileWithExt(full, exts);
    } else if (entry.isFile() && exts.some((e) => entry.name.endsWith(e))) {
      candidate = { file: full, mtime: statSync(full).mtimeMs };
    }
    if (candidate !== null && (newest === null || candidate.mtime > newest.mtime)) {
      newest = candidate;
    }
  }
  return newest;
}

/** 把 mtime 格式化成可读的本地时间（报告里要能直接对上 `stat` 输出）。 @param {number} ms */
function fmtTime(ms) {
  const d = new Date(ms);
  /** @param {number} n */
  const p = (n) => String(n).padStart(2, '0');
  return (
    `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ` +
    `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
  );
}

function main() {
  requireCommands();
  const opts = parseArgs(process.argv.slice(2));

  /** 收集所有失败原因；为空才判「一致」。 @type {string[]} */
  const failures = [];
  /** 机器可读结果（--json）。 @type {Record<string, unknown>} */
  const report = {
    ok: false,
    code: EXIT_OK,
    repoRoot: opts.repoRoot,
    releaseDir: opts.releaseDir,
    vsix: null,
    version: null,
    artifacts: [],
    failures,
  };

  // ---------- 1. 找最新 vsix ----------
  if (!existsSync(opts.releaseDir)) {
    const msg =
      `release 目录不存在：${opts.releaseDir}\n` +
      '说明这个仓库从未打过包（或 release/ 被清空）。这**不是**「包过期」，是「还没有包」。\n' +
      '先跑 npm run package -- --no-bump（或完整流程 npm run package）。';
    report.code = EXIT_MISSING;
    return finish(opts, report, failures, msg);
  }

  const vsixFiles = readdirSync(opts.releaseDir)
    .filter((f) => f.endsWith('.vsix'))
    .map((f) => ({ file: f, version: parseVersionOfFile(f) }))
    .filter((x) => x.version !== null)
    .map((x) => ({
      file: x.file,
      version: /** @type {{core:number[],build:number[]|null}} */ (x.version),
      mtime: statSync(path.join(opts.releaseDir, x.file)).mtimeMs,
      size: statSync(path.join(opts.releaseDir, x.file)).size,
    }));

  if (vsixFiles.length === 0) {
    const msg =
      `release 下没有任何 hover-ai-*.vsix：${opts.releaseDir}\n` +
      '这是「从未打包」而不是「包过期」——两者都不该发版，但修法不同：先打包。\n' +
      '  npm run package -- --no-bump';
    report.code = EXIT_MISSING;
    return finish(opts, report, failures, msg);
  }

  // 按版本排序取最高；版本相同再比 mtime（同版本重打包在 --no-bump 下可能出现）
  vsixFiles.sort((a, b) => {
    const d = compareVersion(a.version, b.version);
    return d !== 0 ? d : a.mtime - b.mtime;
  });
  const latest = vsixFiles[vsixFiles.length - 1];
  const latestPath = path.join(opts.releaseDir, latest.file);
  const versionText = latest.file.replace(/^hover-ai-/, '').replace(/\.vsix$/, '');
  report.vsix = latest.file;
  report.version = versionText;

  // ---------- 2. 工作树 package.json 的版本 ----------
  /** @type {string | null} */
  let repoVersion = null;
  try {
    const pkg = JSON.parse(readFileSync(path.join(opts.repoRoot, 'package.json'), 'utf8'));
    if (typeof pkg.version === 'string') repoVersion = pkg.version;
  } catch {
    failures.push(
      `读不到工作树 package.json 的 version（${path.join(opts.repoRoot, 'package.json')}）：这不是一个完整的仓库根，` +
        '请用 --repo-root 指向 hover-ai 仓库根。'
    );
  }
  if (repoVersion !== null && repoVersion !== versionText) {
    failures.push(
      `包版本与工作树 package.json 不一致：最新包是 ${versionText}，package.json 是 ${repoVersion}。` +
        'bump 后没有重新打包（或包是旧版本的）。'
    );
  }

  // ---------- 3. 解包 + 逐字节比对 ----------
  const tmp = mkdtempSync(path.join(tmpdir(), 'hover-ai-release-check-'));
  try {
    const unzip = spawnSync('unzip', ['-q', '-o', latestPath, '-d', tmp], { encoding: 'utf8' });
    if (unzip.error || unzip.status !== 0) {
      const reason =
        unzip.error?.message ?? ((unzip.stderr ?? '').trim() || `unzip 退出码 ${unzip.status}`);
      failures.push(`无法解包 ${latest.file}：${reason}`);
    } else {
      // 包内 package.json 的版本（三处版本号之一，任务 C 第 3 条）
      /** @type {string | null} */
      let packedVersion = null;
      const packedPkgPath = path.join(tmp, 'extension', 'package.json');
      if (existsSync(packedPkgPath)) {
        try {
          const pkg = JSON.parse(readFileSync(packedPkgPath, 'utf8'));
          if (typeof pkg.version === 'string') packedVersion = pkg.version;
        } catch {
          failures.push('包内 extension/package.json 不是合法 JSON。');
        }
      } else {
        failures.push('包内缺少 extension/package.json（不是 vsce 的布局？）。');
      }
      report.packedVersion = packedVersion;
      if (packedVersion !== null && packedVersion !== versionText) {
        failures.push(
          `包内 package.json 版本 ${packedVersion} ≠ 文件名版本 ${versionText}（包是手工改过名或拼错的）。`
        );
      }
      if (packedVersion !== null && repoVersion !== null && packedVersion !== repoVersion) {
        failures.push(`包内 package.json 版本 ${packedVersion} ≠ 工作树 ${repoVersion}。`);
      }

      // 包内 package.json 的**内容**是否与工作树一致（除 version 外逐字段比）。
      //
      // 为什么版本号对上了还不够：0.3.9 就是一个活例子。`contributes.configuration`
      // 里 11 个「暂未生效，预留项」的诚实描述是 §50 的产物，只改了工作区的
      // package.json，**从未重新打包**。于是用户在设置面板看到的是旧描述——
      // 「每日网关调用上限。超出后只允许缓存命中」——而那个功能根本没有实现。
      // 版本号比对（以及 KEY_ARTIFACTS 的 dist/media 比对）全都发现不了这一条，
      // 因为 package.json 不在 KEY_ARTIFACTS 里，只比了它的 version 字段。
      //
      // 比较方式：把 version 剔掉后做规范化 JSON 比较。不逐字节比原文，是因为
      // vsce 会重写 package.json（补字段、改缩进），逐字节比永远不等；
      // 剔掉 version 是因为版本差异已由上面两条单独报错，不必重复报。
      // 不做深排序：键顺序由源文件决定，持久化 JSON.parse 保留插入顺序，
      // 工作树与包内出自同一份源，顺序天然一致；若将来真出现顺序漂移，
      // 报出来也是「包与源不一致」，仍然成立。
      if (existsSync(packedPkgPath)) {
        try {
          const packedPkg = JSON.parse(readFileSync(packedPkgPath, 'utf8'));
          const workPkg = JSON.parse(readFileSync(path.join(opts.repoRoot, 'package.json'), 'utf8'));
          const stripVersion = (/** @type {Record<string, unknown>} */ o) => {
            const clone = { ...o };
            delete clone.version;
            return JSON.stringify(clone);
          };
          if (stripVersion(packedPkg) !== stripVersion(workPkg)) {
            failures.push(
              '包内 package.json 的内容与工作树不一致（version 已排除在外）：' +
                '包的清单描述/配置项定义已经落后于源码。用户看到的设置说明会是旧版。' +
                '重新 `npm run package` 打包。'
            );
          }
        } catch {
          // 包内 JSON 解析失败已在上面单独报过；工作树解析失败不是本检查的职责
          // （repoVersion 那一步会先失败）。
        }
      }

      for (const art of KEY_ARTIFACTS) {
        const packedPath = path.join(tmp, art.packed);
        const workPath = path.join(opts.repoRoot, art.work);
        /** @type {{ file: string, same: boolean|null, detail: string, packedSize: number|null, workSize: number|null, workMtime: string|null }} */
        const row = {
          file: art.work,
          same: null,
          detail: '',
          packedSize: null,
          workSize: null,
          workMtime: null,
        };
        if (!existsSync(packedPath)) {
          row.same = false;
          row.detail = `包内缺少 ${art.packed}`;
          failures.push(`${art.work}：包内缺少对应文件（${art.packed}）。`);
        } else if (!existsSync(workPath)) {
          row.same = false;
          row.detail = `工作树缺少 ${art.work}（先 npm run build）`;
          failures.push(`${art.work}：工作树里不存在。先 npm run build 生成产物。`);
        } else {
          row.packedSize = statSync(packedPath).size;
          row.workSize = statSync(workPath).size;
          row.workMtime = fmtTime(statSync(workPath).mtimeMs);
          const res = cmpFiles(packedPath, workPath);
          row.same = res.same;
          row.detail = res.detail;
          if (!res.same) {
            failures.push(`${art.work}：包内与工作树不同（${res.detail}）。`);
          }
        }
        /** @type {any[]} */ (report.artifacts).push(row);
      }
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }

  // ---------- 4. 补充检查：dist 是否比构建输入旧 ----------
  // 内容比对只能证明「包 == dist」。若改完 src 忘了 build，包与 dist 仍然一致，
  // 但 dist 本身已过期，包照样不含最新源码。这里用 mtime 补住这个角。
  //
  // 局限要写明：mtime 判不出 `git checkout` / `cp -p` 造出来的旧内容新时间戳；
  // 它只补「改完没 build」这一种最常见形态。主判据仍是第 3 步的逐字节比对。
  report.buildInputs = {};
  for (const work of Object.keys(BUILD_INPUT_FILES)) {
    const distPath = path.join(opts.repoRoot, work);
    if (!existsSync(distPath)) continue;
    /** @type {{ file: string, mtime: number } | null} */
    let newest = null;
    for (const rel of /** @type {string[]} */ (BUILD_INPUT_FILES[work])) {
      const p = path.join(opts.repoRoot, rel);
      if (!existsSync(p)) continue;
      const mtime = statSync(p).mtimeMs;
      if (newest === null || mtime > newest.mtime) newest = { file: p, mtime };
    }
    for (const dir of /** @type {string[]} */ (BUILD_INPUT_DIRS[work])) {
      const found = newestFileWithExt(path.join(opts.repoRoot, dir), ['.ts']);
      if (found !== null && (newest === null || found.mtime > newest.mtime)) newest = found;
    }
    if (newest === null) continue;
    const relInput = path.relative(opts.repoRoot, newest.file);
    /** @type {any} */ (report.buildInputs)[work] = {
      newestInput: relInput,
      newestInputMtime: fmtTime(newest.mtime),
    };
    const distMtime = statSync(distPath).mtimeMs;
    if (newest.mtime > distMtime) {
      failures.push(
        `${work} 比构建输入旧：最新输入 ${relInput}（${fmtTime(newest.mtime)}）` +
          `晚于 ${work}（${fmtTime(distMtime)}）。dist 自己就过期了——先 npm run build 再打包。`
      );
    }
  }

  // ---------- 5. 出结论 ----------
  let headline;
  if (failures.length === 0) {
    report.ok = true;
    report.code = EXIT_OK;
    headline =
      `最新包 ${latest.file}（版本 ${versionText}，${latest.size} 字节）与工作树逐字节一致，未过期。`;
  } else {
    report.code = EXIT_STALE;
    headline = `最新包 ${latest.file}（版本 ${versionText}）落后于当前源码/工作树，共 ${failures.length} 项不一致。`;
  }
  return finish(opts, report, failures, headline, {
    latest,
    latestPath,
    versionText,
    vsixCount: vsixFiles.length,
  });
}

/**
 * 统一出口：人读消息走 stdout（--json 时改走 stderr），--json 时 stdout 只放 JSON。
 * @param {Options} opts
 * @param {Record<string, unknown>} report
 * @param {string[]} failures
 * @param {string} headline
 * @param {{ latest: { file: string, size: number, mtime: number }, latestPath: string, versionText: string, vsixCount: number } | undefined} [detail]
 * @returns {never}
 */
function finish(opts, report, failures, headline, detail) {
  /** @type {string[]} */
  const lines = [];
  lines.push(`检查目录：${opts.releaseDir}`);
  if (detail !== undefined) {
    lines.push(
      `最新包  ：${detail.latest.file}（版本 ${detail.versionText}，${detail.latest.size} 字节，` +
        `mtime ${fmtTime(detail.latest.mtime)}；release 下共 ${detail.vsixCount} 个 vsix）`
    );
    const packedVersion = report.packedVersion;
    if (typeof packedVersion === 'string') {
      lines.push(`包内版本：${packedVersion}${packedVersion === detail.versionText ? '（与文件名一致）' : `（与文件名 ${detail.versionText} 不一致）`}`);
    }
    lines.push('逐字节比对（vsix 解包 vs 工作树）：');
    const artifacts = /** @type {any[]} */ (report.artifacts);
    for (const row of artifacts) {
      const mark = row.same === true ? '✓' : '✗';
      const sizes =
        row.packedSize !== null && row.workSize !== null
          ? `包内 ${row.packedSize} 字节 / 工作树 ${row.workSize} 字节`
          : '缺文件';
      lines.push(`  ${mark} ${row.file}  ${sizes}  ${row.detail}`);
    }
  }
  lines.push('');
  if (failures.length === 0) {
    lines.push(`结论：${headline}`);
  } else {
    lines.push(`结论：${headline}`);
    for (const f of failures) {
      lines.push(`  - ${f}`);
    }
    lines.push('');
    lines.push('修复：改完源码后按 npm run build → npm run verify:dist → npm run package -- --no-bump 重新打包；');
    lines.push('     如果是版本号问题，先 node scripts/bump-version.mjs patch 再走同一流程。');
  }

  if (opts.json) {
    const code = typeof report.code === 'number' ? report.code : EXIT_STALE;
    console.log(JSON.stringify({ ...report, code, message: lines.join('\n') }, null, 2));
    console.error(headline);
    process.exit(code);
  }
  console.log(lines.join('\n'));
  process.exit(typeof report.code === 'number' ? report.code : EXIT_STALE);
}

main();
