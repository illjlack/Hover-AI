#!/usr/bin/env node
/**
 * 分发包凭据检查（`npm run check:secrets`）。
 *
 * 一条命令回答：`release/` 下最新的 vsix 里，有没有任何凭据？
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 为什么需要这个脚本
 * ─────────────────────────────────────────────────────────────────────────
 * 用户 2026-11-28 把网关令牌放在仓库根（`./key`，51 字节、无扩展名、以 `sk-` 开头），
 * 并已加进 `.gitignore` 与 `.vscodeignore`。0.3.3 的包（13 个文件、805989 字节）人工
 * 验过不含它——但那是**巧合**：vsce 默认不打包无扩展名文件。把文件改名成
 * `api-key.txt` 或 `.env`，默认规则就会放行，而且**没有任何自动检查**会发现。
 * 分发出去的包至少会传到 Remote 主机，一旦带上令牌就等于公开。
 *
 * 本脚本把「包里没有凭据」从一次人工确认变成一条可执行断言。判定逻辑在
 * `src/core/secret-scan.ts`（纯函数，单测可脱离 zip 直接喂文本）；本文件只负责
 * 「找到包 → 解包 → 读文件 → 调纯函数 → 出结论」。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 为什么要解包到临时目录，而不是直接 `unzip -p` 拼 stdout
 * ─────────────────────────────────────────────────────────────────────────
 * `unzip -p` 把多个文件拼成一条流，无法知道某个命中属于哪个文件；而「是哪个文件
 * 泄露了」正是报告里最要紧的信息。所以解包到 `mkdtempSync` 造的一次性目录，逐个
 * 文件读，结束后 `rmSync` 删掉。
 *
 * **临时目录必须在仓库之外**（`os.tmpdir()` 下）：解出来的内容里如果真的有令牌，
 * 写进仓库就等于换了个地方泄露，还可能被下一次 `git add -A` 带走。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 二进制文件
 * ─────────────────────────────────────────────────────────────────────────
 * 扩展名属于 `.wasm` / `.png` / `.jpg` / `.zip` / `.vsix` 的文件按二进制处理
 * （`text: null`），不跑内容规则——把 3.4MB 的 wasm 当 UTF-8 解析没有意义。
 * 但**文件名规则照跑**：`evil.pem` 不管里面是什么都该拦。
 * 另外加了「前 8KB 有 NUL 字节也按二进制处理」：扩展名清单不可能穷尽，而文本文件
 * 不会含 NUL。这条只会让内容规则少跑，不会放过文件名规则。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 退出码（三者语义不同，方便 CI / 脚本区分）
 * ─────────────────────────────────────────────────────────────────────────
 *   0  扫描完成，无命中
 *   1  扫描完成，有命中（逐条列出 path / reason / evidence）
 *   2  无法扫描：release 下没有 vsix、`unzip` 不存在、包损坏/解包失败
 *
 * 用法：
 *   node scripts/check-vsix-secrets.mjs
 *   node scripts/check-vsix-secrets.mjs --vsix release/hover-ai-0.3.3.vsix
 *   node scripts/check-vsix-secrets.mjs --release-dir <dir>    # 测试夹具用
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

import {
  FILENAME_REASON_PREFIX,
  scanEntries,
} from '../src/core/secret-scan.ts';

const DEFAULT_REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const EXIT_CLEAN = 0;
const EXIT_FOUND = 1;
const EXIT_UNSCANNABLE = 2;

/** 按二进制处理的扩展名（小写比较）。 */
const BINARY_EXTS = new Set(['.wasm', '.png', '.jpg', '.jpeg', '.zip', '.vsix']);

/** 判断二进制用的采样长度：只看文件头 8KB，足够覆盖常见魔数与 NUL。 */
const SNIFF_BYTES = 8192;

/** @typedef {{ repoRoot: string, releaseDir: string, vsix: string | null }} Options */

/** 打印用法。退出码 0——`--help` 不是「无法扫描」。 @returns {void} */
function usage() {
  console.log(
    '用法：node scripts/check-vsix-secrets.mjs [--vsix <path>] [--release-dir <dir>]\n' +
      '\n' +
      '  --vsix <path>         指定要检查的 vsix（默认取 release 下 mtime 最新的一个）\n' +
      '  --release-dir <dir>   release 目录（默认 <仓库根>/release），测试夹具有用\n' +
      '\n' +
      '退出码：0 无命中；1 有命中；2 无法扫描（没有包 / 缺 unzip / 解包失败）。\n'
  );
}

/**
 * 解析命令行。未知参数直接退出 2——静默忽略会让「以为检查了某个包」变成假绿。
 * 返回 null 表示「参数处理已给出退出码」，调用方直接结束。
 * @param {string[]} argv
 * @returns {Options | null}
 */
function parseArgs(argv) {
  /** @type {Options} */
  const opts = { repoRoot: DEFAULT_REPO_ROOT, releaseDir: '', vsix: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      usage();
      process.exitCode = EXIT_CLEAN;
      return null;
    }
    if (arg === '--vsix' || arg === '--release-dir') {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('-')) {
        console.error(`错误：${arg} 需要一个路径参数。用 --help 查看用法。`);
        process.exitCode = EXIT_UNSCANNABLE;
        return null;
      }
      if (arg === '--vsix') {
        opts.vsix = path.resolve(value);
      } else {
        opts.releaseDir = path.resolve(value);
      }
      i += 1;
      continue;
    }
    console.error(`错误：未知参数 ${arg}。用 --help 查看用法。`);
    process.exitCode = EXIT_UNSCANNABLE;
    return null;
  }
  if (opts.releaseDir === '') {
    opts.releaseDir = path.join(opts.repoRoot, 'release');
  }
  return opts;
}

/** 依赖的外部命令缺失时按「无法扫描」退出——「命令不存在」不能被当成「检查通过」。 */
function hasUnzip() {
  return spawnSync('sh', ['-c', 'command -v unzip'], { stdio: 'ignore' }).status === 0;
}

/**
 * 找 release 下 mtime 最新的 `.vsix`；没有返回 null。
 * @param {string} dir
 * @returns {string | null}
 */
function newestVsix(dir) {
  if (!existsSync(dir)) return null;
  /** @type {{ file: string, mtime: number } | null} */
  let newest = null;
  for (const name of readdirSync(dir)) {
    if (!name.toLowerCase().endsWith('.vsix')) continue;
    const full = path.join(dir, name);
    let st;
    try {
      st = statSync(full);
    } catch {
      continue;
    }
    if (!st.isFile()) continue;
    if (newest === null || st.mtimeMs > newest.mtime) {
      newest = { file: full, mtime: st.mtimeMs };
    }
  }
  return newest === null ? null : newest.file;
}

/** 相对 cwd 的路径用于展示；不在 cwd 下时给绝对路径。 @param {string} full */
function displayPath(full) {
  const rel = path.relative(process.cwd(), full);
  return rel !== '' && !rel.startsWith('..') ? rel : full;
}

/**
 * 收集解包目录下的全部文件（POSIX 相对路径，已排序）。
 * @param {string} root
 * @returns {string[]}
 */
function listFilesRecursive(root) {
  /** @type {string[]} */
  const out = [];
  /** @param {string} dir @param {string} prefix */
  const walk = (dir, prefix) => {
    /** @type {import('node:fs').Dirent[]} */
    const entries = readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full, rel);
      } else if (entry.isFile()) {
        out.push(rel);
      }
    }
  };
  walk(root, '');
  return out.sort();
}

/**
 * 读一个包内文件，产出 `ScanInputEntry`。二进制（按扩展名或 NUL 采样）的 text 为 null。
 * @param {string} root 解包目录
 * @param {string} rel 包内 POSIX 相对路径（与 vsix 内的布局一致，如 `extension/dist/cli.js`）
 */
function readEntry(root, rel) {
  const full = path.join(root, ...rel.split('/'));
  const buf = readFileSync(full);
  const ext = path.extname(rel).toLowerCase();
  /** @type {string | null} */
  let text = null;
  if (!BINARY_EXTS.has(ext)) {
    const head = buf.subarray(0, SNIFF_BYTES);
    const hasNul = head.includes(0);
    if (!hasNul) text = buf.toString('utf8');
  }
  return { path: rel, text, byteLength: buf.length };
}

/**
 * 打印结论并设置退出码（不用 process.exit()：让 stdout/stderr 正常 flush，
 * 也避免在 finally 清理临时目录前就把进程掐掉）。
 * @param {string} headline
 * @param {number} code
 */
function conclude(headline, code) {
  console.log(`结论：${headline}`);
  process.exitCode = code;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts === null) return;

  if (!hasUnzip()) {
    console.error(
      '错误：缺少命令 unzip。本检查用 unzip 解包 vsix；在 Debian/Ubuntu 上安装 unzip 后重试。'
    );
    conclude('无法扫描（缺少 unzip）。', EXIT_UNSCANNABLE);
    return;
  }

  // ---------- 1. 定位 vsix ----------
  const vsixPath = opts.vsix ?? newestVsix(opts.releaseDir);
  if (vsixPath === null) {
    console.error(
      `错误：${opts.releaseDir} 下没有任何 .vsix。\n` +
        '这是「还没有包」，不是「包里干净」——先 npm run package（或 --no-bump）再检查。'
    );
    conclude('无法扫描（release 下没有 vsix）。', EXIT_UNSCANNABLE);
    return;
  }
  if (!existsSync(vsixPath)) {
    console.error(`错误：指定的 vsix 不存在：${vsixPath}`);
    conclude('无法扫描（vsix 不存在）。', EXIT_UNSCANNABLE);
    return;
  }
  let vsixSize;
  try {
    vsixSize = statSync(vsixPath).size;
  } catch (err) {
    console.error(`错误：无法读取 ${vsixPath}：${err instanceof Error ? err.message : String(err)}`);
    conclude('无法扫描（读取 vsix 失败）。', EXIT_UNSCANNABLE);
    return;
  }

  // ---------- 2. 先确认是合法 zip，并拿到条目清单 ----------
  const listing = spawnSync('unzip', ['-l', vsixPath], { encoding: 'utf8' });
  if (listing.error || listing.status !== 0) {
    const reason =
      listing.error?.message ?? ((listing.stderr ?? '').trim() || `unzip -l 退出码 ${listing.status}`);
    console.error(`错误：无法列出 ${displayPath(vsixPath)} 的内容：${reason}`);
    conclude('无法扫描（不是合法的 zip/vsix）。', EXIT_UNSCANNABLE);
    return;
  }

  // `unzip -Z1` 是 zipinfo 的「只列名字」模式，一行一个条目，比解析 `unzip -l` 的
  // 表尾「N files」稳（后者会把目录条目也算进去，还可能因文件名含空格而错位）。
  // 用它做两件事：排除目录条目后与解包结果**交叉核对**（丢文件时「无命中」不可信）。
  const names = spawnSync('unzip', ['-Z1', vsixPath], { encoding: 'utf8' });
  /** @type {string[]} */
  const listedFiles =
    names.status === 0
      ? (names.stdout ?? '')
          .split('\n')
          .map((s) => s.trim())
          .filter((s) => s !== '' && !s.endsWith('/'))
      : [];
  // `unzip -l` 末尾两行是分隔线与「N files, M bytes」。这里只用来交叉核对解包数：
  // 它能证明「包是合法 zip」，但**不作为展示计数**——vsix 顶层还有 2 个元数据条目
  // （`extension.vsixmanifest`、`[Content_Types].xml`），展示时要把它们和扩展负载
  // 分开说，否则「共 15 个文件」会与人工确认的「13 个文件」对不上。
  const filesLine = /(\d+)\s+files?\s*,/.exec(listing.stdout);
  const listedCount = filesLine?.[1];

  // ---------- 3. 解包到仓库外的临时目录 ----------
  const tmp = mkdtempSync(path.join(tmpdir(), 'hover-ai-vsix-secrets-'));
  /** @type {import('../src/core/secret-scan.ts').ScanInputEntry[]} */
  const entries = [];
  let scanError = null;
  try {
    const unzip = spawnSync('unzip', ['-q', '-o', vsixPath, '-d', tmp], { encoding: 'utf8' });
    if (unzip.error || unzip.status !== 0) {
      scanError =
        unzip.error?.message ?? ((unzip.stderr ?? '').trim() || `unzip 退出码 ${unzip.status}`);
    } else {
      for (const rel of listFilesRecursive(tmp)) {
        entries.push(readEntry(tmp, rel));
      }
    }
  } finally {
    // 不论成败都把临时目录删掉：里面若真有令牌，留在磁盘上就是另一个泄露面。
    rmSync(tmp, { recursive: true, force: true });
  }

  if (scanError !== null) {
    console.error(`错误：解包 ${displayPath(vsixPath)} 失败：${scanError}`);
    conclude('无法扫描（解包失败）。', EXIT_UNSCANNABLE);
    return;
  }

  // ---------- 4. 扫描 ----------
  // 先按 `extension/` 前缀分组统计（扫描范围仍是全部条目，元数据文件照扫）。
  const extensionEntries = entries.filter((e) => e.path.startsWith('extension/'));
  const metadataEntries = entries.filter((e) => !e.path.startsWith('extension/'));
  if (listedFiles.length > 0 && listedFiles.length !== entries.length) {
    // 清单里的文件数与实际解出的不符：可能解包时丢了文件，
    // 此时「无命中」不可信，按无法扫描处理。
    console.error(
      `错误：包内清单有 ${listedFiles.length} 个文件，但解包后只读到 ${entries.length} 个。` +
        '包可能损坏，扫描结果不可信。'
    );
    conclude('无法扫描（解包结果不完整）。', EXIT_UNSCANNABLE);
    return;
  }

  const findings = scanEntries(entries);

  const countText =
    metadataEntries.length === 0
      ? `共 ${extensionEntries.length} 个文件`
      : `共 ${extensionEntries.length} 个文件，另有 ${metadataEntries.length} 个包元数据文件`;
  console.log(`检查包：${displayPath(vsixPath)}（${vsixSize} 字节，${countText}）`);
  console.log('凭据扫描：');

  const filenameHits = findings.filter((f) => f.reason.startsWith(FILENAME_REASON_PREFIX));
  const contentHits = findings.filter((f) => !f.reason.startsWith(FILENAME_REASON_PREFIX));

  /** @type {(label: string, hits: readonly import('../src/core/secret-scan.ts').SecretFinding[]) => void} */
  const printGroup = (label, hits) => {
    if (hits.length === 0) {
      console.log(`  ✓ ${label}：未命中`);
      return;
    }
    console.log(`  ✗ ${label}：命中 ${hits.length} 项`);
    for (const hit of hits) {
      console.log(`    - ${hit.path}`);
      console.log(`        原因：${hit.reason}`);
      console.log(`        证据：${hit.evidence}`);
    }
  };

  printGroup('文件名规则', filenameHits);
  printGroup('内容规则', contentHits);

  console.log('');
  if (findings.length === 0) {
    conclude('未发现凭据泄露。', EXIT_CLEAN);
    return;
  }
  console.log('修复：把命中的文件从打包范围排除（.vscodeignore），再重新打包后复跑本检查。');
  conclude(`发现 ${findings.length} 项疑似凭据，**不得分发此包**。`, EXIT_FOUND);
}

main();
