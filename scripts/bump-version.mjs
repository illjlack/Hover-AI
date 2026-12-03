#!/usr/bin/env node
/**
 * 版本号计算与写回（设计 05 §1 / §3.5）。
 *
 * 用法：
 *   node scripts/bump-version.mjs <major|minor|patch|x.y.z> [--build]
 *   node scripts/bump-version.mjs --patch [--build]      # 05 §3.3 的写法（--major/--minor 同理）
 *
 * 口径（05 §3.5）：
 *   - 里程碑发布前用 --minor（0.2.x → 0.3.0）；同一里程碑内重打包才用 patch（0.3.0 → 0.3.1）。
 *   - 每次分发版本号必须唯一（同版本 vsix 重复安装会静默成功并留下旧目录）。
 *   - --build 追加构建号 `+YYYYMMDD.N`（05 §1：0.3.0+20261127.1）。N 从 package.json
 *     现有的同名日期构建号推导：同一天再 bump 则 +1，换一天从 1 开始。
 *     没有单独的构建号文件（避免第二个真源），package.json 的 version 就是唯一记录处。
 *
 * 行为：
 *   - 只改 package.json 里 `"version"` 的**值**，其余字节原样保留（缩进 2 空格、末尾换行不受影响）；
 *   - 同步 package-lock.json 的两处根包版本，并更新 CHANGELOG.md 顶部；
 *   - 任何解析/校验失败都先报中文错误并 exit 1，**不落盘**。
 *
 * 本文件在 tsconfig.scripts.json 的 include 范围里且开了 checkJs，必须零类型错误。
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PKG_PATH = path.join(REPO_ROOT, 'package.json');
const LOCK_PATH = path.join(REPO_ROOT, 'package-lock.json');
const CHANGELOG_PATH = path.join(REPO_ROOT, 'CHANGELOG.md');

/** package.json 里只关心 version（其余键原样保留，不做 JSON 重排）。 @typedef {{ version: string }} PackageManifest */

/** @typedef {{ major: number, minor: number, patch: number }} Core */

/** @typedef {{ date: string, serial: number }} BuildTag */

const USAGE = `用法：node scripts/bump-version.mjs <major|minor|patch|x.y.z> [--build]
      node scripts/bump-version.mjs --major|--minor|--patch [--build]   （与位置参数等价）

  major        0.3.1 → 1.0.0
  minor        0.3.1 → 0.4.0   （里程碑发布前用）
  patch        0.3.1 → 0.3.2   （同一里程碑内重打包用）
  x.y.z        直接指定核心版本，如 0.4.0
  --build      追加构建号 +YYYYMMDD.N（同一天再次执行则 N 递增）

示例：
  node scripts/bump-version.mjs patch            # 0.3.0 → 0.3.1
  node scripts/bump-version.mjs --patch          # 同上（05 §3.3 的写法）
  node scripts/bump-version.mjs minor --build    # 0.2.0 → 0.3.0+20261127.1
`;

/**
 * 报中文错误并立即退出。返回类型标成 never，好让 TS 在调用点收窄（下方 fail 之后的代码视为不可达）。
 * @param {string} message
 * @returns {never}
 */
function fail(message) {
  console.error(`错误：${message}`);
  process.exit(1);
}

/** @param {number} n */
function pad2(n) {
  return String(n).padStart(2, '0');
}

/**
 * 本地时区的 YYYYMMDD 与 YYYY-MM-DD（构建号/CHANGELOG 都用本地日期，不用 UTC 以免跨日错位）。
 * @param {Date} now
 * @returns {{ compact: string, dashed: string }}
 */
function formatDate(now) {
  const y = now.getFullYear();
  const m = pad2(now.getMonth() + 1);
  const d = pad2(now.getDate());
  return { compact: `${y}${m}${d}`, dashed: `${y}-${m}-${d}` };
}

/**
 * 解析版本号：核心段必须是 x.y.z，可选 `+YYYYMMDD.N` 构建号。
 * @param {string} value
 * @returns {{ core: Core, build: BuildTag | null }}
 */
function parseVersion(value) {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:\+(\d{8})\.(\d+))?$/.exec(value);
  if (m === null) {
    fail(
      `package.json 的 version 不是可识别的语义化版本：${JSON.stringify(value)}。` +
        '期望形如 0.3.0 或 0.3.0+20261127.1；请手工改回合法值后再执行。'
    );
  }
  return {
    core: { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]) },
    build: m[4] === undefined || m[5] === undefined ? null : { date: m[4], serial: Number(m[5]) }
  };
}

/**
 * @param {Core} core
 * @param {string} part
 * @returns {Core}
 */
function bumpCore(core, part) {
  if (part === 'major') {
    return { major: core.major + 1, minor: 0, patch: 0 };
  }
  if (part === 'minor') {
    return { major: core.major, minor: core.minor + 1, patch: 0 };
  }
  return { major: core.major, minor: core.minor, patch: core.patch + 1 };
}

/**
 * 显式 x.y.z 参数校验。
 * @param {string} value
 * @returns {Core}
 */
function parseExplicitCore(value) {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(value);
  if (m === null) {
    fail(`目标版本 ${JSON.stringify(value)} 不合法：必须是 x.y.z（如 0.4.0），不接受预发布/构建号后缀。`);
  }
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]) };
}

/** @param {Core} core */
function coreToString(core) {
  return `${core.major}.${core.minor}.${core.patch}`;
}

/**
 * 读 package.json 原文并解析。解析失败不改文件。
 * @returns {{ raw: string, version: string }}
 */
function readPackage() {
  if (!existsSync(PKG_PATH)) {
    fail(`找不到 ${PKG_PATH}。请在 hover-ai 仓库内执行本脚本（脚本自身已按所在目录定位仓库根）。`);
  }
  const raw = readFileSync(PKG_PATH, 'utf8');
  /** @type {PackageManifest} */
  let pkg;
  try {
    pkg = JSON.parse(raw);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    fail(`package.json 不是合法 JSON，未做任何修改：${detail}`);
  }
  if (typeof pkg.version !== 'string') {
    fail('package.json 缺少字符串类型的 version 字段，未做任何修改。');
  }
  return { raw, version: pkg.version };
}

/**
 * 只替换 version 的值，保留文件其余字节（缩进、键顺序、行尾）。
 * @param {string} raw
 * @param {string} next
 * @returns {string}
 */
function replaceVersionValue(raw, next) {
  const re = /("version"\s*:\s*")([^"]*)(")/;
  if (!re.test(raw)) {
    fail('package.json 里找不到 `"version": "..."` 字段，未做任何修改（格式可能异常）。');
  }
  const updated = raw.replace(re, (_all, before, _old, after) => `${before}${next}${after}`);
  // 双保险：改完必须仍能解析且值就是新版本，否则宁可不写
  /** @type {PackageManifest} */
  let check;
  try {
    check = JSON.parse(updated);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    fail(`替换版本号后 package.json 不再是合法 JSON，已放弃写入：${detail}`);
  }
  if (check.version !== next) {
    fail(`替换版本号后的校验失败（期望 ${next}，实际 ${check.version}），已放弃写入。`);
  }
  return updated.endsWith('\n') ? updated : `${updated}\n`;
}

/**
 * 构造 CHANGELOG 条目。--build 时标题里带完整版本（含 +构建号），
 * 否则同一天多次 bump 会出现两个同名标题，无法区分。
 * @param {string} version
 * @param {string} date
 */
function changelogEntry(version, date) {
  return `## [${version}] - ${date}\n\n- 版本更新\n`;
}

/**
 * 更新 CHANGELOG.md 顶部；已存在同一版本标题则跳过（幂等）。
 * @param {string} version
 * @param {string} date
 * @returns {'created' | 'prepended' | 'skipped'}
 */
function updateChangelog(version, date) {
  const entry = changelogEntry(version, date);
  if (!existsSync(CHANGELOG_PATH)) {
    writeFileSync(CHANGELOG_PATH, `# Changelog\n\n${entry}`, 'utf8');
    return 'created';
  }
  const existing = readFileSync(CHANGELOG_PATH, 'utf8');
  if (existing.includes(`## [${version}] - `)) {
    return 'skipped';
  }
  const firstSection = existing.search(/^## /m);
  if (firstSection >= 0) {
    const head = existing.slice(0, firstSection);
    const tail = existing.slice(firstSection);
    const sep = head.endsWith('\n\n') ? '' : head.endsWith('\n') ? '\n' : '\n\n';
    writeFileSync(CHANGELOG_PATH, `${head}${sep}${entry}\n${tail}`, 'utf8');
    return 'prepended';
  }
  const firstHeading = existing.search(/^# /m);
  if (firstHeading === 0) {
    const lineEnd = existing.indexOf('\n');
    if (lineEnd >= 0) {
      const head = existing.slice(0, lineEnd + 1);
      const tail = existing.slice(lineEnd + 1).replace(/^\n+/, '');
      writeFileSync(CHANGELOG_PATH, `${head}\n${entry}${tail.length > 0 ? `\n${tail}` : ''}`, 'utf8');
      return 'prepended';
    }
  }
  writeFileSync(CHANGELOG_PATH, `${entry}\n${existing}`, 'utf8');
  return 'prepended';
}

function main() {
  const args = process.argv.slice(2);
  if (args.length === 0 || args.includes('-h') || args.includes('--help')) {
    console.log(USAGE);
    process.exit(args.length === 0 ? 1 : 0);
  }

  const withBuild = args.includes('--build');
  // 05 §3.3 里写的是 `bump-version.mjs --patch`；两种写法都接受（位置参数与 flag 各取一个）
  /** @type {string[]} */
  const flags = [];
  /** @type {string[]} */
  const parts = [];
  for (const a of args) {
    if (a === '--build') continue;
    if (a === '--major' || a === '--minor' || a === '--patch') flags.push(a.slice(2));
    else if (a.startsWith('-')) fail(`未知参数：${a}。只接受 --build、--major、--minor、--patch（见 --help）。`);
    else parts.push(a);
  }
  const partsPlusFlags = parts.length + flags.length;
  if (partsPlusFlags !== 1) {
    fail(`需要一个版本参数（major|minor|patch|x.y.z），实际给了 ${partsPlusFlags} 个。\n${USAGE}`);
  }
  const target = parts[0] ?? flags[0] ?? '';

  const { raw, version: oldVersion } = readPackage();
  const parsedOld = parseVersion(oldVersion);

  /** @type {Core} */
  let nextCore;
  if (target === 'major' || target === 'minor' || target === 'patch') {
    nextCore = bumpCore(parsedOld.core, target);
  } else {
    nextCore = parseExplicitCore(target);
  }

  const today = formatDate(new Date());
  /** @type {string} */
  let nextVersion = coreToString(nextCore);
  if (withBuild) {
    const previous = parsedOld.build;
    const serial = previous !== null && previous.date === today.compact ? previous.serial + 1 : 1;
    if (serial > 9999) {
      fail(`构建号序号过大（${serial}），看起来不像一天的构建次数，已放弃写入。`);
    }
    nextVersion = `${nextVersion}+${today.compact}.${serial}`;
  }

  if (nextVersion === oldVersion) {
    fail(
      `新版本与当前版本相同（${oldVersion}），拒绝写入：同版本重复打包会产生无法区分的产物（05 §3.5）。` +
        `${withBuild ? '同一天内构建号本应递增，请检查 package.json 的现有构建号。' : '换 major/minor/patch 或显式指定更高的 x.y.z。'}`
    );
  }

  const updated = replaceVersionValue(raw, nextVersion);
  const lock = JSON.parse(readFileSync(LOCK_PATH, 'utf8'));
  lock.version = nextVersion;
  lock.packages[''].version = nextVersion;
  const updatedLock = JSON.stringify(lock, null, 2) + '\n';
  writeFileSync(LOCK_PATH, updatedLock, 'utf8');
  writeFileSync(PKG_PATH, updated, 'utf8');
  const changelogState = updateChangelog(nextVersion, today.dashed);

  console.log(`版本：${oldVersion} → ${nextVersion}`);
  console.log(`已写入：${PKG_PATH}`);
  const changelogNote = {
    created: `已创建 ${CHANGELOG_PATH} 并写入新条目`,
    prepended: `已在 ${CHANGELOG_PATH} 顶部插入新条目`,
    skipped: `${CHANGELOG_PATH} 已有 ${nextVersion} 的条目，未重复插入`
  };
  console.log(changelogNote[changelogState]);
}

main();
