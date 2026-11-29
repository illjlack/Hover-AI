#!/usr/bin/env node
/**
 * 统一测试入口（设计 05 §2.2 / D8 / REVIEW G-8）。
 *
 * 为什么不能直接用 `node --test '<glob>'`：Node 的 `--test` 在 glob 零匹配时
 * 输出 `1..0` / `# tests 0` 并**退出 0**——它把「没有测试」当成「没有失败」。
 * 于是「测试全绿」可以在一条测试都没有时成立，这就是假绿（K11）。
 *
 * 本脚本做三道闸：
 *   1. 自己用 fs.globSync 解析文件，零匹配直接 exit 1；
 *   2. 解析子进程 TAP 的 `# tests N`，N === 0 或缺该行也 exit 1；
 *   3. 统计 TAP 里「真正的测试用例条目数」，为 0 也 exit 1。
 *
 * 第三道闸补的是第二类假绿：`node --test` 会把「只有注释、没有任何 test()
 * 调用的 .test.ts 文件」本身记作一条通过的测试（顶层出现
 * `ok 1 - test/unit/xxx.test.ts`，诊断块 `type: 'test'`）。此时 `# tests N`
 * 里的 N 至少为 1，闸 2 拦不住。闸 3 认「name 是某个待测文件路径」的条目为
 * 文件级条目并排除，只看剩下的真用例条目。
 *
 * `--cov` 另加两道：
 *   4. 覆盖率口径由 Node 22 内置阈值执行（`--test-coverage-include=src/core/**`、
 *      行 70 / 分支 60），低于阈值时 node 报 `does not meet threshold` 并非 0
 *      退出——本脚本原样传出该退出码（实测 v22.23.2 有效）；
 *   5. 报告里必须真的出现文件行。Node 只统计被加载的模块，若测试没 import
 *      src/core 下任何代码，报告为空且 `all files | 100.00`、Node 退出 0。
 *      这种「空报告 100%」是假绿，故本脚本在 Node 判定之外自行拦下。
 *
 * 依赖的输出形态（Node v22.23.2 实测）：
 *   - 顶层结果行无缩进：`ok N - <name>` / `not ok N - <name>`；
 *   - 文件级条目 name 是传给 node --test 的文件路径（相对或绝对，随入参形态），
 *     诊断块为 `type: 'test'`，与真用例同型；
 *   - 真用例 name 是测试描述（如 `resolveMaxTokens: L0 按层取值`）；
 *   - 套件（describe）条目诊断块为 `type: 'suite'`，按非用例排除。
 * 若 Node 未来改变文件级条目的命名/type（例如不再用文件路径作 name），
 * 闸 3 可能把空壳文件重又算成真用例而失效——届时需按新版输出修订此处。
 * 反过来若把真用例 name 改成文件路径，闸 3 会误判为失败（不会静默放行）。
 */

import { spawn } from 'node:child_process';
import { globSync } from 'node:fs';
import { resolve } from 'node:path';

/** 默认测试集。 */
const DEFAULT_GLOB = 'test/unit/**/*.test.ts';

/**
 * 覆盖率口径（设计 05 §2.2 + `docs/notes/m2-status.md` 裁定 25）：统计 `src/core/**`
 * 与 `eval/*.ts`，行 ≥ 70、分支 ≥ 60。
 *
 * `eval/*.ts` 是 M2 新增的评估器（rules / judge / report / run）。裁定时（T4/T5 未落地）
 * 加进去会让门槛恒亮红灯，故推迟到三个模块落地后；现在已满足条件，按裁定 25 补上。
 *
 * **写成两条 `--test-coverage-include`**（Node 22 支持重复参数，取并集），而不是写成
 * `{src/core,eval}/**`：后者是 sh 的 brace expansion 语法，Node 自己的 glob 不认。
 */
const COVERAGE_INCLUDES = ['src/core/**', 'eval/*.ts'];
const COVERAGE_LINES = 70;
const COVERAGE_BRANCHES = 60;

/**
 * 覆盖率报告里**必须出现**的顶层目录。故意**不复用** `COVERAGE_INCLUDES`：
 * 若守卫从 include 派生，那么「有人把 `eval/*.ts` 从 include 里删掉」时守卫也会
 * 跟着不再检查 eval——**同源自洽，等于没守卫**（`docs/notes/m2-status.md` 裁定 25 /
 * 裁定 33 的同一类错误）。这里的值必须独立写死，改动需经过裁定。
 */
const REQUIRED_COVERAGE_ROOTS = ['src', 'eval'];

const argv = process.argv.slice(2);
const wantCov = argv.includes('--cov');

// 第一个非 flag 参数当作路径或 glob，替代默认；其余 flag 忽略（本脚本只认 --cov）。
const target = argv.find((a) => !a.startsWith('-')) ?? DEFAULT_GLOB;

let files;
try {
  files = globSync(target);
} catch (err) {
  console.error(`✗ 无法解析测试路径/glob：${target}\n  ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}

if (files.length === 0) {
  console.error(
    `✗ 没有找到任何测试文件：${target} 零匹配\n` +
      '  这不是"通过"，是"没有测试"。空测试集按失败处理（G-8）。'
  );
  process.exit(1);
}

files.sort();

const nodeArgs = ['--test', '--test-reporter=tap'];
if (wantCov) {
  // Node 22 内置阈值判定：低于阈值时 node 自身打印
  // `... does not meet threshold of N%` 并以非 0 退出（实测 v22.23.2，见下）。
  nodeArgs.push(
    '--experimental-test-coverage',
    ...COVERAGE_INCLUDES.map((pattern) => `--test-coverage-include=${pattern}`),
    `--test-coverage-lines=${COVERAGE_LINES}`,
    `--test-coverage-branches=${COVERAGE_BRANCHES}`
  );
}
nodeArgs.push(...files);

const child = spawn(process.execPath, nodeArgs, { stdio: ['inherit', 'pipe', 'pipe'] });

let output = '';
child.stdout.on('data', (chunk) => {
  output += chunk;
  process.stdout.write(chunk);
});
child.stderr.on('data', (chunk) => {
  output += chunk;
  process.stderr.write(chunk);
});

child.on('error', (err) => {
  console.error(`✗ 无法启动 node --test：${err.message}`);
  process.exit(1);
});

child.on('close', (code, signal) => {
  if (signal) {
    console.error(`✗ 测试进程被信号 ${signal} 终止`);
    process.exit(1);
  }

  // 解析 TAP 汇总行 `# tests N`。取最后一次出现（多文件合并后仍只有一处汇总）。
  const matches = [...output.matchAll(/^# tests (\d+)$/gm)];
  const last = matches.at(-1);

  if (!last) {
    console.error(
      '✗ 未能从 TAP 输出中读到 `# tests N` 汇总行。\n' +
        '  无法确认测试数量时不按通过处理（D8 / G-8）。'
    );
    process.exit(1);
  }

  const tests = Number(last[1]);
  if (tests === 0) {
    console.error(
      '✗ node --test 报告 `# tests 0`：匹配到文件但没有执行任何测试。\n' +
        '  空测试集按失败处理（G-8）。'
    );
    process.exit(1);
  }

  // 闸 3：统计「真正的测试用例条目数」。文件级条目（name 是待测文件路径）不算。
  const testFiles = new Set(files);
  for (const f of files) testFiles.add(resolve(f));

  /**
   * 解析 TAP 结果行，返回 [{ name, type }]（含嵌套子测试，缩进不影响判定）。
   * @param {string} tap
   * @returns {{ name: string, type: string | undefined }[]}
   */
  function tapEntries(tap) {
    const lines = tap.split('\n');
    /** @type {{ name: string, type: string | undefined }[]} */
    const entries = [];
    for (let i = 0; i < lines.length; i++) {
      // 匹配任意缩进层级的结果行：顶层 `/^ok N - name/` 与子测试 `    ok N - name/`。
      const m = /^(?:not ok|ok) \d+ - (.*)$/.exec(lines[i].trimStart());
      if (!m) continue;
      // 紧随其后的 YAML 诊断块（`  ---` ... `  ...`）里读 `type: '...'`。
      // 诊断块缩进比结果行更深，故以「缩进不深于结果行」为结束条件。
      const baseIndent = lines[i].length - lines[i].trimStart().length;
      let type;
      for (let j = i + 1; j < lines.length; j++) {
        const l = lines[j];
        if (/^\s*$/.test(l)) continue;
        const indent = l.length - l.trimStart().length;
        if (indent <= baseIndent) break; // 回到同级或更浅层，诊断块结束
        if (/^type: '(test|suite)'\s*$/.test(l.trim())) {
          type = l.trim().split("'")[1];
        }
        if (/^\.\.\.\s*$/.test(l.trim())) break;
      }
      entries.push({ name: m[1], type });
    }
    return entries;
  }

  const realCases = tapEntries(output).filter((entry) => {
    // 主判据：name 是某个待测文件（相对或绝对形态）→ 文件级条目，不是用例。
    if (testFiles.has(entry.name) || testFiles.has(resolve(entry.name))) return false;
    // 次判据：套件条目不是用例。type 缺失时按用例计（宁松不误杀；零测试仍由闸 2 兜底）。
    if (entry.type === 'suite') return false;
    return true;
  });

  if (realCases.length === 0) {
    console.error(
      '✗ TAP 里没有任何真正的测试用例条目：匹配到的文件只含注释/空壳，没有 test() 调用。\n' +
        '  这不是"通过"，是"没有测试"。空壳测试文件按失败处理（G-8）。'
    );
    process.exit(1);
  }

  // 闸 4（仅 --cov）：覆盖率报告里必须真的出现 src/core/ 下的文件。
  //
  // 为什么需要这道闸：Node 22 的覆盖率只统计**被测试加载过**的模块，
  // `--test-coverage-include` 只做过滤，不负责把未加载的文件补进来。于是当
  // 测试一个 src/core 文件都没 import 时，报告为空、`all files | 100.00`，
  // 阈值判定**通过并 exit 0**（v22.23.2 实测：include 指向不存在的目录，
  // 输出空报告 + EXIT=0）。这正是"看起来在检查、实际不检查"的假绿形态，
  // 故此处在 Node 阈值之外自行补一道负向闸。
  if (wantCov) {
    const covSection = output.match(
      /# start of coverage report\n([\s\S]*?)# end of coverage report/
    );
    // 数据行形如 `#    tokens.ts |  67.03 |   100.00 |   20.00 | ...`（目录层级逐行缩进，
    // 真正带数字的行以文件名 + ` | ` 开头）。
    //
    // `covSection` 为 null 的情况**必须显式处理**：子进程崩在覆盖率输出之前、
    // 或 Node 改了报告的分隔行文案时，`match()` 返回 null，直接取 `covSection[1]`
    // 会抛 TypeError（`tsc` 也会报 TS18047）。那会把「没有覆盖率报告」变成
    // 「脚本自己崩了」，退出码同样是 1，但错误信息完全误导人。归入「报告为空」分支。
    const coverageRows = covSection
      ? [...covSection[1].matchAll(/^#\s+(\S+)\s+\|\s+[\d.]+\s+\|/gm)].map((m) => m[1])
      : [];
    // 负向闸（裁定 25）：**每个 include 的顶层目录都要有「目录行」或「文件行」**，
    // 而不是"总数非空"。只检查总数时，`eval/` 被整个漏掉也能靠 `src/core/` 的行数
    // 蒙混过关——那正是裁定 25 要求"必须证明 eval/ 确实在扫描范围内"的原因。
    //
    // 为什么不能只看文件行：Node 覆盖率的文件行只有一个**缩进后的文件名**（`rules.ts`），
    // 目录信息在独立的「目录行」上（`# eval | | | |`，带缩进表示层级）。因此按
    // 「该顶层目录是否出现过目录行」判，比猜文件名去匹配可靠。
    const topLevelDirs = covSection
      ? new Set([...covSection[1].matchAll(/^#(\s+)(\S+)\s+\|\s+\|/gm)].map((m) => m[2]))
      : new Set();
    const missingRoots = REQUIRED_COVERAGE_ROOTS
      .filter((root) => !topLevelDirs.has(root))
      .map((root) => ({ pattern: `${root}/**` }));

    if (coverageRows.length === 0 || missingRoots.length > 0) {
      console.error(
        '✗ 覆盖率报告缺少某些目录：\n' +
          (coverageRows.length === 0
            ? '  整个报告为空。\n'
            : missingRoots.map(({ pattern }) => `  ${pattern} 下零行\n`).join('')) +
          '  Node 只统计被加载过的模块；报告缺行时它会照常输出 `all files` 并退出 0，\n' +
          '  不能当作达标。请确认测试确实 import 了这些目录下的代码。'
      );
      process.exit(1);
    }
  }

  // 有测试：原样传出子进程退出码（0 表示全过；非 0 表示有失败/覆盖率未达标）。
  process.exit(code ?? 1);
});
