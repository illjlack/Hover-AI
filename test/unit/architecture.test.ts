/**
 * 架构守卫测试：`src/core/**` 与 `eval/**` 不得依赖 vscode；`web-tree-sitter` 只能 `import type`。
 *
 * 任务来源：`docs/notes/m1-contracts.md` §0 全局约束第 1 条（任务 T8），
 * M2 扩展见 `docs/notes/m2-contracts.md` §0 第 1 条、§8.1 / §8.4（任务 T7）。
 * 设计依据：`docs/design/05-engineering.md` §4.1 表格最后一行 + §2.1 目录树注释。
 *
 * 为什么 `eval/` 也要进这道闸（M2 §0.1 的前提）：评估器要能脱离 VS Code 在纯 Node 下
 * 跑（`npm run eval` 走 `dist/cli.js`）。一旦 `eval/**` 摸了 vscode，CLI 路径就绑死宿主，
 * 评估只能在扩展宿主里跑，M2 的「6~8 分钟一次评估」直接落空。同理，evaluator 若
 * value import 了 `web-tree-sitter`，`dist/cli.js` 就会多出 `require("web-tree-sitter")`，
 * 破坏 D5 的「运行期从 dist/vendor 加载」。
 *
 * 为什么这条测试是**唯一防线**而不是兜底（05 §4.1 的实测依据）：
 *   - 同一段加载代码，`import type` 版本 esbuild 产物 1,036 B，全文没有 `require(`；
 *   - 改成 value import 后 1,106 B，产物多出 `require("web-tree-sitter")`；
 *   - `tsc`（含 `erasableSyntaxOnly`）对两者都 exit 0 —— 类型层面完全合规，拦不住。
 * 所以只能「扫源码文本」（本文件）+「扫产物」（`scripts/verify-dist.mjs`），两条都要有。
 *
 * 扫描是**纯文本**的，不 import `src/` 下任何模块，也不解析 AST。
 * 为了让「检测逻辑本身有效」可验证，本文件自带 `checkSource()`，
 * 用一段故意违规的代码文本做自检（见文件末尾的「自检」用例）。
 * **只扫仓库证明不了检测逻辑有效**（M1 T8 的教训）：新增 `eval/` 范围时必须同时补
 * 一条「把违规文本按 eval 路径喂进扫描管线，必须报出来」的自检，否则 glob 写错、范围
 * 没生效时仍然全绿。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, globSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

/**
 * 仓库根目录（含 `src/core` 的那一层）。
 *
 * 不用 `import.meta.dirname` / `import.meta.url`：本仓库按 CommonJS 做类型检查，
 * `tsc -p tsconfig.json --noEmit` 会对 `import.meta` 报 TS1470（与
 * `test/integration/client.fixture.test.ts` 的处理一致）。改用「从 cwd 逐级向上找
 * `src/core`」，无论从仓库根还是子目录调用都能定位。
 */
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

/**
 * 扫描范围。M2 把「不得 import vscode」的闸从 `src/core/**` 扩到 `eval/**`
 * （m2-contracts §0 第 1 条 / §8.1）。两个目录的约束**完全相同**：
 * vscode 一律不许（连 `import type` 也不许），web-tree-sitter 只许 `import type`。
 * 用数据描述范围而不是复制一遍扫描函数，避免两个目录的判定规则各写一套后漂移。
 */
interface ScanScope {
  /** 报告里显示的范围名，也是 file 路径的前缀 */
  label: string;
  glob: string;
}

const SCOPES: readonly ScanScope[] = [
  { label: 'src/core', glob: 'src/core/**/*.ts' },
  { label: 'eval', glob: 'eval/**/*.ts' },
];

const VSCODE = 'vscode';
const TREE_SITTER = 'web-tree-sitter';
/** M4 起唯一允许出现 `node:sqlite` 的文件（02 §1.0 断言 3）。 */
const NODE_SQLITE = 'node:sqlite';
const NODE_SQLITE_ALLOWED_FILE = 'src/core/cache/sqlite.ts';

/**
 * 模块引用的语法形态。
 *
 * M4 追加两种「间接取模块」的形态（`node:sqlite` 的唯一允许用法就是间接取，见
 * `src/core/cache/sqlite.ts` 文件头）：
 * - `create-require`：`createRequire(anchor)('x')`——specifier 是字面量，但 `require` 是
 *   `createRequire` 的返回值，`REQUIRE_RE` 的 `\brequire\s*(` 抓不到它；
 * - `builtin`：`process.getBuiltinModule('x')`——Node 22 的同步取内置模块 API。
 */
type ModuleForm = 'static' | 'side-effect' | 'dynamic' | 'require' | 'create-require' | 'builtin';

/** 违规类别。分类到 rule 一级，方便每个 test() 只断言自己的那一类。 */
type ViolationRule =
  | 'vscode-value'
  | 'vscode-type'
  | 'vscode-require'
  | 'web-tree-sitter-value'
  | 'web-tree-sitter-require'
  | 'node-sqlite-outside-cache';

/** 从源码文本里抽出来的一条模块引用（`import` / `export ... from` / `require` / 动态 `import()`）。 */
interface ModuleRef {
  /** 在「剥注释后文本」中的字符偏移，用于换算行号。 */
  index: number;
  specifier: string;
  form: ModuleForm;
  /** 仅 `import type ...` / `export type ...` 为 true（`{ type X }` 内联写法不算，见 stripComments 说明）。 */
  isTypeOnly: boolean;
  /** 命中语句的原文（空白压成单空格），用于错误消息。 */
  statement: string;
}

/** 一条违规。错误消息必须能直接定位：文件名 + 行号 + 该行原文。 */
interface Violation {
  file: string;
  /** 1-based */
  line: number;
  rule: ViolationRule;
  statement: string;
  /** 该行的**原始**文本（未剥注释），方便对照。 */
  sourceLine: string;
  message: string;
}

const RULE_MESSAGES: Readonly<Record<ViolationRule, string>> = {
  'vscode-value':
    "src/core 与 eval 不得 import/export vscode 的值（含 require、动态 import、副作用 import）——CLI 与扩展共用 core，评估器也从 CLI 跑，一旦碰 vscode 就无法在纯 Node 下运行",
  'vscode-type':
    "src/core 与 eval 连 `import type ... from 'vscode'` 都不允许：@types/vscode 只服务 src/vscode/**，core 与 eval 的类型必须自给自足（m1/m2-contracts §0 第 1 条）",
  'vscode-require': "src/core 与 eval 不得 require('vscode')",
  'web-tree-sitter-value':
    'src/core 与 eval 里 web-tree-sitter 只能是 `import type ...`（D5）：任何 value import 都会让 esbuild 产物出现 require("web-tree-sitter")，而 tsc 拦不住',
  'web-tree-sitter-require':
    "src/core 与 eval 不得 require('web-tree-sitter')；运行时模块只能由 treesitter.ts 通过 createRequire 取（m1-contracts §3.1）",
  'node-sqlite-outside-cache':
    "node:sqlite 只允许在 src/core/cache/sqlite.ts 出现（02 §1.0 断言 3 / M4）：持久缓存库是唯一需要 SQLite 连接的地方，" +
    '其它模块必须通过 cache/sqlite.ts 的封装（openDatabase / migrate / evictIfOverSize）使用，' +
    '否则 PRAGMA、只读断言、STRICT 之外的静默转换都会绕过唯一实现',
};

/* ------------------------------------------------------------------ */
/* 1. 剥注释                                                            */
/* ------------------------------------------------------------------ */

/**
 * 判断一段文本里的单/双引号是否为奇数个。
 *
 * 这是**刻意简化**的「是否在字符串里」判定，局限（均可接受，且缺失方向是
 * 「漏剥注释」而不是「漏报违规」以外的情况见下）：
 *   - 不处理转义引号（`\'`）、模板字符串、多行字符串；
 *   - 只统计整段的引号总数，不做真正的词法状态机。
 * 它的用途只有一个：当 `//` 或 `/*` 出现在疑似字符串里时，宁可**不剥**该行，
 * 也不要误吃后面的代码。已知残余偏差：若某行字符串里含 `//` 且该行后面还有
 * 真实违规，会因「整行不处理」而漏报——已知且接受（见文件末尾「遗留风险」）。
 */
function hasUnbalancedQuote(text: string): boolean {
  let single = 0;
  let double = 0;
  for (const ch of text) {
    if (ch === "'") single++;
    else if (ch === '"') double++;
  }
  return single % 2 === 1 || double % 2 === 1;
}

/**
 * 剥掉 `//` 行注释与 `/* *\/` 块注释，**保留换行数量**（以便行号与原文件一致）。
 *
 * 逐行处理，块注释用 `inBlock` 状态机跨行开关；行内若同时出现 `//` 与 `/*`，
 * 取更靠前的那个。字符串内的注释符用 `hasUnbalancedQuote` 粗判后跳过。
 *
 * 简化带来的两个已知偏差（都不改变「有违规必须报」的主方向）：
 *   1. 字符串里含 `//` 时整行不剥注释，该行后面的真实注释不会被剥；
 *   2. 不识别正则字面量里的 `//`。
 */
function stripComments(source: string): string {
  const out: string[] = [];
  let inBlock = false;

  for (const line of source.split('\n')) {
    let rest = line;
    let kept = '';

    for (;;) {
      if (inBlock) {
        const end = rest.indexOf('*/');
        if (end === -1) {
          rest = '';
          break;
        }
        rest = rest.slice(end + 2);
        inBlock = false;
        continue;
      }

      const lineComment = rest.indexOf('//');
      const blockStart = rest.indexOf('/*');

      if (lineComment === -1 && blockStart === -1) {
        kept += rest;
        break;
      }

      // `//` 在前（或只有 `//`）→ 行注释；否则是块注释起点。
      const isLineComment = blockStart === -1 || (lineComment !== -1 && lineComment < blockStart);
      const cut = isLineComment ? lineComment : blockStart;

      if (hasUnbalancedQuote(kept + rest.slice(0, cut))) {
        // 疑似字符串里的注释符：整行原样保留，不再剥（简单可靠的取舍）。
        kept += rest;
        break;
      }

      kept += rest.slice(0, cut);
      rest = rest.slice(cut + 2);

      if (isLineComment) {
        rest = '';
        break;
      }

      const end = rest.indexOf('*/');
      if (end === -1) {
        inBlock = true;
        rest = '';
        break;
      }
      rest = rest.slice(end + 2);
    }

    out.push(kept);
  }

  return out.join('\n');
}

/* ------------------------------------------------------------------ */
/* 2. 抽取模块引用                                                      */
/* ------------------------------------------------------------------ */

/**
 * `import ... from 'x'` / `export ... from 'x'`。
 * 中间段排除 `;`、引号、反引号：既不允许跨语句（分号），也不允许跨字符串；
 * 非贪婪 + `\bfrom\b` 让 `import { from } from 'x'` 这类也能正确落到后一个 from。
 * 注意：若源文件**完全不用分号**且相邻语句间无引号，这条正则会跨语句匹配，
 * 表现为把两条语句并成一条报错——只影响错误消息里的 statement 原文，不影响「有违规要报」。
 */
const STATIC_FROM_RE = /\b(import|export)\b([^;'"`]*?)\bfrom\s*(['"])([^'"\n]+)\3/g;
/** 副作用 import：`import 'x'`。 */
const SIDE_EFFECT_RE = /\bimport\s*(['"])([^'"\n]+)\1/g;
/** 动态 import：`import('x')`（运行时取值，等同 value import）。 */
const DYNAMIC_RE = /\bimport\s*\(\s*(['"])([^'"\n]+)\1\s*\)/g;
/** CommonJS：`require('x')`。 */
const REQUIRE_RE = /\brequire\s*\(\s*(['"])([^'"\n]+)\1\s*\)/g;
/**
 * `createRequire(anchor)('x')`（M4）。`REQUIRE_RE` 只抓 `require('literal')`，
 * 抓不到 `createRequire(...)('literal')`——`require` 在源码里是变量名 `createRequire` 的后缀，
 * 后面跟的是 `(` 而不是引号。宽松匹配 `createRequire(任意非贪婪参数)` 之后的 `('x')`。
 * 不处理 `const r = createRequire(x); r('node:sqlite')` 这种先赋值再调用的形态——
 * 本仓库统一写一行式（见 `parse/treesitter.ts`），多行式若出现，按注释里的「遗留风险」另行补。
 */
const CREATE_REQUIRE_RE = /\bcreateRequire\s*\([^)]*\)\s*\(\s*(['"])([^'"\n]+)\1\s*\)/g;
/**
 * `process.getBuiltinModule('x')`（M4）。`src/core/cache/sqlite.ts` 用它取 `node:sqlite`：
 * 同步、ESM/CJS 都能用、不需要 `createRequire` 的 anchor。架构守卫必须认识这种形态，
 * 否则「node:sqlite 只在 cache/sqlite.ts」这条判定在真实写法上等于没写。
 */
const GET_BUILTIN_MODULE_RE = /\bgetBuiltinModule\s*\(\s*(['"])([^'"\n]+)\1\s*\)/g;

/** 抽出所有模块引用（按出现顺序，已按 `偏移:specifier:形态` 去重）。 */
function collectModuleRefs(text: string): ModuleRef[] {
  const refs: ModuleRef[] = [];
  const seen = new Set<string>();

  const push = (
    index: number,
    specifier: string,
    form: ModuleForm,
    isTypeOnly: boolean,
    statement: string
  ): void => {
    const id = `${index}:${specifier}:${form}`;
    if (seen.has(id)) return;
    seen.add(id);
    refs.push({ index, specifier, form, isTypeOnly, statement: statement.replace(/\s+/g, ' ').trim() });
  };

  for (const m of text.matchAll(STATIC_FROM_RE)) {
    const clause = m[2] ?? '';
    // 只认 `import type ...` / `export type ...` 这一前缀形态。
    // `import { type Node }`（内联 type 修饰符）**不**当作允许：M1 统一写 `import type`。
    push(m.index ?? 0, m[4] ?? '', 'static', /^\s*type\b/.test(clause), m[0]);
  }
  for (const m of text.matchAll(SIDE_EFFECT_RE)) {
    push(m.index ?? 0, m[2] ?? '', 'side-effect', false, m[0]);
  }
  for (const m of text.matchAll(DYNAMIC_RE)) {
    push(m.index ?? 0, m[2] ?? '', 'dynamic', false, m[0]);
  }
  for (const m of text.matchAll(REQUIRE_RE)) {
    push(m.index ?? 0, m[2] ?? '', 'require', false, m[0]);
  }
  for (const m of text.matchAll(CREATE_REQUIRE_RE)) {
    push(m.index ?? 0, m[2] ?? '', 'create-require', false, m[0]);
  }
  for (const m of text.matchAll(GET_BUILTIN_MODULE_RE)) {
    push(m.index ?? 0, m[2] ?? '', 'builtin', false, m[0]);
  }

  return refs;
}

/* ------------------------------------------------------------------ */
/* 3. 判定                                                              */
/* ------------------------------------------------------------------ */

/** 把一条模块引用分类；不违规返回 null。 */
function classify(ref: ModuleRef, file: string): ViolationRule | null {
  if (ref.specifier === VSCODE) {
    // src/core 里连 vscode 的类型都不该出现（任务要求，严于 05 §4.1 字面）。
    if (ref.form === 'require') return 'vscode-require';
    if (ref.form === 'dynamic') return 'vscode-value';
    return ref.isTypeOnly ? 'vscode-type' : 'vscode-value';
  }

  if (ref.specifier === TREE_SITTER) {
    if (ref.form === 'require') return 'web-tree-sitter-require';
    if (ref.form === 'dynamic') return 'web-tree-sitter-value';
    if (ref.form === 'side-effect') return 'web-tree-sitter-value';
    // 唯一允许的形态：`import type ...` / `export type ...`。
    return ref.isTypeOnly ? null : 'web-tree-sitter-value';
  }

  // 断言 3（M4 已落地）：`node:sqlite` 只允许在 `src/core/cache/sqlite.ts` 出现。
  // 覆盖全部形态：值 import、`import('node:sqlite')`、`require('node:sqlite')`、
  // `createRequire(...)('node:sqlite')`、`process.getBuiltinModule('node:sqlite')`。
  // 不区分 form：specifier 是 node:sqlite 且文件不是白名单那一个 → 一律违规。
  // 用 `endsWith` 而不是严格相等：报告里的文件名是相对仓库根的路径（`src/core/...`），
  // 但自检用例可能喂别的形态（见自检用例）。
  if (ref.specifier === NODE_SQLITE && !file.endsWith(NODE_SQLITE_ALLOWED_FILE)) {
    return 'node-sqlite-outside-cache';
  }

  return null;
}

/** 字符偏移 → 1-based 行号。 */
function lineOf(text: string, index: number): number {
  let line = 1;
  const limit = Math.min(index, text.length);
  for (let i = 0; i < limit; i++) {
    if (text.charCodeAt(i) === 10 /* \n */) line++;
  }
  return line;
}

/**
 * 扫描一段源码文本，返回全部违规。纯函数，供仓库扫描与自检用例共用。
 * @param source 源码原文
 * @param file 报告里显示的文件名
 */
function checkSource(source: string, file = '<inline>'): Violation[] {
  const stripped = stripComments(source);
  const originalLines = source.split('\n');
  const violations: Violation[] = [];

  for (const ref of collectModuleRefs(stripped)) {
    const rule = classify(ref, file);
    if (rule === null) continue;
    const line = lineOf(stripped, ref.index);
    violations.push({
      file,
      line,
      rule,
      statement: ref.statement,
      sourceLine: originalLines[line - 1] ?? '',
      message: RULE_MESSAGES[rule],
    });
  }

  // 按行号排序：多个正则各扫一遍，输出顺序与源码顺序一致才好对比与阅读。
  violations.sort((a, b) => a.line - b.line || a.rule.localeCompare(b.rule));
  return violations;
}

/** 把违规列表格式化成可直接贴进失败消息的文本：文件:行号 + 规则 + 原文。 */
function formatViolations(violations: readonly Violation[]): string {
  return violations
    .map(
      (v) =>
        `  ${v.file}:${v.line} [${v.rule}] ${v.message}\n` +
        `    命中语句: ${v.statement}\n` +
        `    该行原文: ${v.sourceLine.trim()}`
    )
    .join('\n');
}

/* ------------------------------------------------------------------ */
/* 4. 仓库扫描                                                          */
/* ------------------------------------------------------------------ */

/** @returns 某个范围内的相对路径列表（相对仓库根，已排序）。 */
function scopeFiles(scope: ScanScope): string[] {
  return globSync(scope.glob, { cwd: REPO_ROOT }).sort();
}

/** 扫描指定目录范围，返回所有违规。 */
function scanScope(scope: ScanScope): Violation[] {
  const all: Violation[] = [];
  for (const rel of scopeFiles(scope)) {
    const source = readFileSync(resolve(REPO_ROOT, rel), 'utf8');
    all.push(...checkSource(source, rel));
  }
  return all;
}

/** 断言某一类违规在整个 `SCOPES` 范围内为零；失败消息带文件名/行号/原文。 */
function assertNoRule(rule: ViolationRule, hint: string): void {
  const violations = SCOPES.flatMap((s) => scanScope(s)).filter((v) => v.rule === rule);
  assert.equal(
    violations.length,
    0,
    `${hint}\n扫描范围：${SCOPES.map((s) => s.glob).join(' + ')}\n` +
      `共 ${violations.length} 处违规：\n${formatViolations(violations)}`
  );
}

/* ------------------------------------------------------------------ */
/* 5. 用例                                                              */
/* ------------------------------------------------------------------ */

test('闸 1：每个扫描范围都必须扫到文件（零匹配按失败处理，不是通过）', () => {
  for (const scope of SCOPES) {
    const files = scopeFiles(scope);
    assert.ok(
      files.length > 0,
      `扫不到任何 ${scope.label} 文件（glob: ${scope.glob}，根目录: ${REPO_ROOT}）。\n` +
        '这条测试等于没跑，按失败处理——同 scripts/run-tests.mjs 闸 1 的假绿教训（D8）。'
    );
  }
});

test('闸 2：`eval/**` 在扫描范围内，且扫到了库文件（不是只靠一个空目录）', () => {
  const evalScope = SCOPES.find((s) => s.label === 'eval');
  assert.ok(
    evalScope !== undefined,
    'SCOPES 里没有 eval 范围——M2 的核心交付之一就是把它加进来（m2-contracts §8.1）'
  );
  // eval/ 下必有 eval/rules.ts（Agent A 已交付）与 eval/types.ts（本任务），
  // 断言扫描确实落到真实库文件，而不是碰巧扫到一个探针或空 glob。
  const files = scopeFiles(evalScope);
  assert.ok(
    files.includes('eval/rules.ts'),
    `eval 范围没扫到 eval/rules.ts（实际扫到：${files.join(', ') || '无'}）。glob 写错或范围没生效。`
  );
  assert.ok(
    files.includes('eval/types.ts'),
    `eval 范围没扫到 eval/types.ts（实际扫到：${files.join(', ') || '无'}）。glob 写错或范围没生效。`
  );
});

test('闸 3：扫描管线对 eval 路径同样报违规（把违规文本按 eval 路径喂进去必须红）', () => {
  // 这是「只改了 glob」的反证：证明扫描逻辑对 eval 文件本身有效，而不是靠仓库当前恰好干净。
  const probe = "import * as vscode from 'vscode';\nexport const x = vscode;\n";
  assert.deepEqual(
    checkSource(probe, 'eval/__guard_probe.ts').map((v) => `${v.file}:${v.line}:${v.rule}`),
    ['eval/__guard_probe.ts:1:vscode-value']
  );
});

test('断言 1a：src/core 与 eval 无 vscode 的 value 引用（import/export/动态 import/副作用 import）', () => {
  assertNoRule(
    'vscode-value',
    "src/core/** 或 eval/** 出现了 vscode 的 value 引用（含 `export ... from 'vscode'`、`import 'vscode'`、`import('vscode')`）。" +
      'core 与 eval 必须在纯 Node 下可运行（CLI 走 dist/cli.js），不得依赖 vscode 模块（m1/m2-contracts §0 第 1 条）。'
  );
});

test("断言 1b：src/core 与 eval 无 `import type ... from 'vscode'`（连类型都不允许）", () => {
  assertNoRule(
    'vscode-type',
    "src/core/** 或 eval/** 出现了 `import type ... from 'vscode'`。@types/vscode 只服务 src/vscode/**；" +
      'core 与 eval 的类型必须独立，否则 CLI 侧类型也会被 vscode 绑定。'
  );
});

test("断言 1c：src/core 与 eval 无 require('vscode')", () => {
  assertNoRule(
    'vscode-require',
    "src/core/** 或 eval/** 出现了 require('vscode')：CommonJS 形式同样是运行时依赖 vscode。"
  );
});

test('断言 2a：src/core 与 eval 无 web-tree-sitter 的 value import / 动态 import / 副作用 import', () => {
  assertNoRule(
    'web-tree-sitter-value',
    "src/core/** 或 eval/** 出现了 web-tree-sitter 的 value 引用（允许的只有 `import type ...`）。\n" +
      'D5 实测：`import type` 产物无 require(；改成 value import 后产物多出 require("web-tree-sitter")，' +
      '而 tsc 两种情况都 exit 0。'
  );
});

test("断言 2b：src/core 与 eval 无 require('web-tree-sitter')", () => {
  assertNoRule(
    'web-tree-sitter-require',
    "src/core/** 或 eval/** 出现了 require('web-tree-sitter')。运行时模块只能由 treesitter.ts 通过 createRequire 取（m1-contracts §3.1）。"
  );
});

test('断言 3：node:sqlite 只出现在 src/core/cache/sqlite.ts（02 §1.0 断言 3 / M4）', () => {
  assertNoRule(
    'node-sqlite-outside-cache',
    'src/core/** 或 eval/** 出现了 node:sqlite，但它只允许在 src/core/cache/sqlite.ts 里出现。\n' +
      '持久缓存库是唯一持有 SQLite 连接的地方；其它模块必须通过 cache/sqlite.ts 的封装' +
      '（openDatabase / migrate / evictIfOverSize）使用，否则 PRAGMA、只读断言与 STRICT 之外的类型检查都会被绕过。\n' +
      '允许的写法见 cache/sqlite.ts 的 defaultOpenDatabase：process.getBuiltinModule("node:sqlite")' +
      '（以及 import type 取类型）。'
  );
});

test("断言 3b：白名单文件自身确实用到了 node:sqlite（否则这条判定可以靠'没人用'通过）", () => {
  const source = readFileSync(resolve(REPO_ROOT, NODE_SQLITE_ALLOWED_FILE), 'utf8');
  assert.ok(
    source.includes(NODE_SQLITE),
    `${NODE_SQLITE_ALLOWED_FILE} 里没有出现 node:sqlite。\n` +
      '要么实现改了取用方式（改为 import/require），要么文件路径变了——' +
      '无论哪种都要同步更新本判定，不能让它靠"没人引用"而恒为绿。'
  );
  // 白名单文件本身不该被判定为违规。
  assert.deepEqual(
    checkSource(source, NODE_SQLITE_ALLOWED_FILE).filter((v) => v.rule === 'node-sqlite-outside-cache'),
    []
  );
});

/* ------------------------------------------------------------------ */
/* 6. 自检：证明检测逻辑真的有效                                        */
/* ------------------------------------------------------------------ */

test('自检：checkSource 能抓到 vscode 的各种违规形态，并给出文件/行号/原文', () => {
  const text = [
    "import { window } from 'vscode';", // 1 value
    "import type { Uri } from 'vscode';", // 2 type
    "const v = require('vscode');", // 3 require
    "export * from 'vscode';", // 4 value（re-export）
    "import 'vscode';", // 5 value（副作用 import）
    "const lazy = await import('vscode');", // 6 value（动态）
  ].join('\n');

  const violations = checkSource(text, 'demo.ts');
  assert.deepEqual(
    violations.map((v) => `${v.line}:${v.rule}`),
    [
      '1:vscode-value',
      '2:vscode-type',
      '3:vscode-require',
      '4:vscode-value',
      '5:vscode-value',
      '6:vscode-value',
    ]
  );

  // 定位信息齐全：文件名、行号、该行原文。
  const first = violations[0];
  assert.ok(first !== undefined, '自检失败：一条违规都没抓到，检测逻辑失效');
  assert.equal(first.file, 'demo.ts');
  assert.equal(first.line, 1);
  assert.match(first.sourceLine, /import \{ window \} from 'vscode'/);
  assert.match(formatViolations([first]), /demo\.ts:1/);
});

test('自检：checkSource 能抓到 web-tree-sitter 的所有 value 形态', () => {
  const text = [
    "import { Node } from 'web-tree-sitter';", // 1 具名 value
    "import Parser from 'web-tree-sitter';", // 2 default value
    "import * as TS from 'web-tree-sitter';", // 3 namespace value
    "const m = require('web-tree-sitter');", // 4 require
    "const lazy = await import('web-tree-sitter');", // 5 动态
    "import 'web-tree-sitter';", // 6 副作用
  ].join('\n');

  assert.deepEqual(
    checkSource(text, 'demo.ts').map((v) => `${v.line}:${v.rule}`),
    [
      '1:web-tree-sitter-value',
      '2:web-tree-sitter-value',
      '3:web-tree-sitter-value',
      '4:web-tree-sitter-require',
      '5:web-tree-sitter-value',
      '6:web-tree-sitter-value',
    ]
  );
});

test('自检：允许的写法零违规（`import type` 两种形态 + 其它模块）', () => {
  const text = [
    "import type { Node } from 'web-tree-sitter';",
    "import type * as TS from 'web-tree-sitter';",
    "import { readFileSync } from 'node:fs';",
    "import type { SymbolRef } from './types.ts';",
    'export type { Node } from \'web-tree-sitter\';',
  ].join('\n');

  assert.deepEqual(checkSource(text, 'ok.ts'), []);
});

test('自检：注释里的违规文本被剥掉，不算违规', () => {
  const text = [
    "// import { window } from 'vscode';",
    '/*',
    "import Parser from 'web-tree-sitter';",
    '*/',
    "const s = 1; // require('web-tree-sitter')",
    '/** 文档注释里提到 `import ... from \'vscode\'` 也不该算 */',
    'const t = 2;',
  ].join('\n');

  assert.deepEqual(checkSource(text, 'commented.ts'), []);
});

test('自检：多行 import 语句也能识别，行号落在语句起始行', () => {
  const text = [
    'const before = 1;',
    'import {',
    '  Node,',
    '  Tree,',
    "} from 'web-tree-sitter';",
  ].join('\n');

  assert.deepEqual(
    checkSource(text, 'multiline.ts').map((v) => `${v.line}:${v.rule}`),
    ['2:web-tree-sitter-value']
  );
});

test('自检：node:sqlite 的各种取用形态在非白名单路径下都必须报出来（M1 T8 的教训）', () => {
  // 只扫仓库证明不了检测逻辑有效：这里把违规文本按「别的路径」喂进扫描管线，必须报。
  const text = [
    "import { DatabaseSync } from 'node:sqlite';", // 1 值 import
    "const lazy = await import('node:sqlite');", // 2 动态 import
    "const a = require('node:sqlite');", // 3 裸 require
    "const { createRequire } = require('node:module');", // 4 取 createRequire（不算违规）
    "const b = createRequire(anchor)('node:sqlite');", // 5 createRequire 间接取
    "const c = process.getBuiltinModule('node:sqlite');", // 6 getBuiltinModule
  ].join('\n');

  assert.deepEqual(
    checkSource(text, 'src/core/cache/other.ts').map((v) => `${v.line}:${v.rule}`),
    [
      '1:node-sqlite-outside-cache',
      '2:node-sqlite-outside-cache',
      '3:node-sqlite-outside-cache',
      '5:node-sqlite-outside-cache',
      '6:node-sqlite-outside-cache',
    ]
  );

  // 同一段文本按白名单路径喂进去：只保留 import type 取类型这一种（不违规），其余全报。
  // 这正是 cache/sqlite.ts 的真实写法：`import type { DatabaseSync } from 'node:sqlite'`
  // + `process.getBuiltinModule('node:sqlite')`——后者在真实文件里被放行，靠的是路径。
  const allowedOnWhitelist = [
    "import type { DatabaseSync } from 'node:sqlite';",
    "const c = process.getBuiltinModule('node:sqlite');",
  ].join('\n');
  assert.deepEqual(checkSource(allowedOnWhitelist, NODE_SQLITE_ALLOWED_FILE), []);
});

test('自检：getBuiltinModule / createRequire 的普通内置模块不算违规', () => {
  const text = [
    "const sq = process.getBuiltinModule('node:sqlite');", // 违规（非白名单）
    "const fs = process.getBuiltinModule('node:fs');", // 允许
    // createRequire('literal') 拿到的是运行时模块：走 web-tree-sitter 的 value 分支
    // （treesitter.ts 真实写法是 `createRequire(anchor)(file)`，anchor 是变量，不命中字面量正则）。
    "const cr = createRequire('/x/y.cjs')('web-tree-sitter');",
  ].join('\n');

  assert.deepEqual(
    checkSource(text, 'src/core/demo.ts').map((v) => `${v.line}:${v.rule}`),
    ['1:node-sqlite-outside-cache', '3:web-tree-sitter-value']
  );
});
