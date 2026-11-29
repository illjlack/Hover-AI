/**
 * 符号抽取：`extractSymbol` / `truncateBody` / `nonFunctionBody`。
 *
 * 接口契约（唯一来源）：`docs/notes/m1-contracts.md` §3.3。
 * 字段表：`docs/design/04-symbol-resolution.md` §8.2（19 个字段，`null` 与 `[]` 的
 * 区别必须逐字段照做）。
 * 截断：`04` §4.3 的四档 + §4.3.1 的省略标记唯一格式（A 族嵌 `code_body`、B 族进
 * `degraded.notes`，两族的 `N` / `M` 必须逐字相同）+ §4.7 的三条硬规则。
 * 非函数符号：`04` §4.4 的表。
 *
 * M1 的简化（都写在对应函数上方，不静默）：
 * - 结构摘要用**行首扫描**从 `body` 文本里抽顶层控制流与调用链，不用 AST。
 *   `truncateBody(body, detail)` 的签名只收文本（契约固定），M3 换成 AST 版。
 * - 兄弟符号列表用本地一趟轻量 AST 走查（`cpp.ts` 只暴露 `findSymbolAt` /
 *   `findSymbolByName`，没有"列出全部符号"的接口）。
 * - `return/throw` 计数按行计，只剥行注释与字符串字面量，不处理跨行块注释。
 * - **语言分派**：`.ets` 走 `arkts.ts`（`extractArktsContext`），其余（`cpp` / `c` /
 *   `ts`）仍走本文件的 C++ 实现。判据是 `langFromPath(relPath) === 'ets'`，不是
 *   `arktsLangFromPath`——后者把 `.ts` 也判成 `'typescript'`，用它会把 `.ts` 一起送进
 *   ArkTS 路径，那是错的（见 `extractArktsContext` 的说明）。
 *
 * 本文件属于 `src/core/**`：**禁止** import `vscode`；`web-tree-sitter` 只允许
 * `import type`（D5）。
 */

import type { Node } from 'web-tree-sitter';

import { findSymbolAt } from './cpp.ts';
import type { RawSymbol } from './cpp.ts';
import type { SyntaxHandle } from './treesitter.ts';
import { extractArktsSymbol, toArktsContextShape } from './arkts.ts';
import { langFromPath } from '../cache/key.ts';
import { collectSameFileCalls, createTagsResolver } from '../index/calls.ts';
import type { CallGraphOptions } from '../index/calls.ts';
import type { TagIndex } from '../index/ctags.ts';
import type {
  Degraded,
  SymbolContext,
  SymbolKind,
  Truncation,
} from '../types.ts';

// ---------------------------------------------------------------------------
// 常量：分档阈值全部来自 04 §4.3 的表，不要在别处另写一套
// ---------------------------------------------------------------------------

/** ≤ 80 行：全给，不加任何标记。 */
const TIER_FULL_MAX = 80;
/** 81–200：前 40 + 标记 + 后 20。 */
const TIER_MID_MAX = 200;
/** 201–500：前 20 + 标记 + 结构摘要 + 后 10。 */
const TIER_LONG_MAX = 500;
/** > 500：前 15 + 标记 + 结构摘要（不给后段）。 */
const TIER_HUGE_MAX = 2000;

const HEAD_MID = 40;
const TAIL_MID = 20;
const HEAD_LONG = 20;
const TAIL_LONG = 10;
const HEAD_HUGE = 15;

/** `detail: 'brief'` 的名义前段行数（04 §8.1）；实际可能因 §4.7 回退而更少。 */
const BRIEF_LINES = 10;

/** 切点回退的预算（04 §4.7 第 1 条：最多回退 5 行）。 */
const MAX_CUT_BACKTRACK = 5;

/** 结构摘要最多几行内容（M1 的防爆上限；标记行的「以下 N 行」按实际数写）。 */
const SUMMARY_MAX_ITEMS = 30;
/** 顶层控制流的判据是「顶格或单层缩进」，4 空格算一层。 */
const SUMMARY_MAX_INDENT = 4;
/** 摘要里条件表达式的单行长度上限（超出直接切掉，不加省略号）。 */
const SUMMARY_COND_MAX_CHARS = 100;

/** 文件头注释取前 15 行（04 §2.8）。 */
const FILE_HEADER_LINES = 15;

/**
 * 文件头许可块之后的「设计说明」最多再看多少行（0-based 行数，从许可块结束行往后数）。
 *
 * 许可块在真实树里几乎全在前 14 行收尾，`@file` / `@brief` 这类设计注释紧接其后；
 * 给 20 行的窗口足以覆盖「一个空行 + 一段块注释」的常见布局，又不会把 `#include`
 * 之后的东西误当成文件头。超出窗口就不再找——那是「读整份文件猜意图」，不做。
 */
const HEADER_DESIGN_WINDOW = 20;

/**
 * 判定「许可 / 版权噪声」的单行特征。命中即为噪声，不进 `fileHeaderComment`。
 *
 * 为什么按**整行**判而不是删子串：许可证正文的每一行本身就是一句声明（`You may
 * obtain a copy of the License at`、`AS IS" BASIS`），整行命中的识别率在真实树上
 * 是 100%（见 `fileHeaderComment` 的实测说明）；而删子串会把 `Copyright (c) 2021
 * Huawei Device Co., Ltd.` 这类「版权行里夹着设计说明」的形态切坏。
 */
const HEADER_LICENSE_PATTERNS: readonly RegExp[] = [
  // 匹配 `copyright` / `copyrights`：BSD-3 的 OpenCV 版有独立一行
  // `Third party copyrights are property of their respective owners.`，`\b` 会漏掉复数。
  /copyright/i,
  /licen[cs]e/i,
  /spdx-license-identifier/i,
  /apache\.org/i,
  /redistribution and use/i,
  /"as is" basis/i,
  /without warrant/i,
  /permission is hereby granted/i,
  /all rights reserved/i,
  /limitations under/i,
  /unless required by applicable law/i,
  // MIT / BSD 的正文续行：首行（`Permission is hereby granted` / `Redistribution
  // and use`）命中后，后面几行只剩这些不含关键字的散文，单独列出来补召回。
  // MIT / BSD / ISC / MPL 等「条款正文」的续行：首行往往有 `Permission is hereby
  // granted` / `Redistribution and use` / `Permission to use, copy, modify` 这类
  // 关键字，但条款正文是一整段（MIT 约 9 行、BSD-3 约 15 行），后半段的免责声明
  // 通篇大写、一个关键字都不含（`IMPLIED WARRANTIES OF MERCHANTABILITY AND
  // FITNESS FOR A PARTICULAR PURPOSE ARE DISCLAIMED`）。这些片段都是从条款正文里
  // 逐字取的，而不是 `/software/` 这种宽词——宽词会把「这层负责合并 software
  // 脏区」之类的真设计说明一起删掉。
  /free of charge/i,
  /\bof (?:this|the) software\b/i,
  /without restriction, including without limitation/i,
  /copies of the software/i,
  /sublicense/i,
  /deal in the software/i,
  /conditions? (?:are|is) met/i,
  /provided that the following conditions/i,
  /the copyright notice/i,
  /furnished to do so/i,
  // BSD-3 的免责段（大写来源）
  /without limitation the rights/i,
  /merchantability/i,
  /fitness for a particular purpose/i,
  /in no event shall/i,
  /contributors be liable/i,
  /business interruption/i,
  /even if advised of the possibility/i,
  /loss of use, data, or profits/i,
  /theory of liability/i,
  /procurement of substitute goods/i,
  // ISC
  /permission to use, copy, modify/i,
  // MPL
  /mozilla public license/i,
  /this source code form is subject to/i,
  // BSD-3 在真实头文件里被硬折行（每行 ~78 字符）后，单独一行往往只剩半句：
  // `notice, this list of conditions and the following disclaimer.`、`are met:`、
  // `provided with the distribution.` 一个关键词都不含。以上片段取自
  // `drivers/hdf_core/.../platform_assert.h` 与 opencv 的 BSD 块，逐字枚举；
  // 不写 `/software/` 这种宽词（会把设计注释里的 software 一起删掉）。
  /conditions? and the following disclaimer/i,
  /^are met:?$/i,
  /provided with the distribution/i,
  /notice, this list of conditions/i,
  /without specific prior written/i,
  /shall be liable/i,
  // ISC（Atheros 版）的免责段：`THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR
  // DISCLAIMS ALL WARRANTIES ... MERCHANTABILITY AND FITNESS ... WHATSOEVER ...`
  /is hereby granted/i,
  /disclaims? all warranties/i,
  /implied warranties/i,
  /^with regard to this software/i,
  /\bmerchantab\w*/i,
  /whatsoever/i,
  /tortious/i,
  /(?:action of contract, )?negligence/i,
  /in connection with the use/i,
  /"as is" condition/i,
  // LGPL（`kernel/linux/.../atm/he.c` 这类）的引导段与免责段
  /free software; you can redistribute/i,
  /under the terms of the gnu/i,
  /distributed in the hope that/i,
  /any warranty/i,
  /you should have received a copy/i,
  // OpenCV 的 `/*M////` 横幅与 `IMPORTANT: READ BEFORE ...` 引导句
  /^M\/{3,}$/,
  /read before downloading/i,
  /you agree to this license/i,
  /copy or use the software/i,
  /^\s*(?:https?:\/\/|\{?@?license\b)/i,
];

/** 类/struct/union 的成员名最多 20 个（04 §4.4）。 */
const MAX_CLASS_MEMBERS = 20;

/**
 * 命名空间摘要里最多列几个成员（不是「有几个」，总数另算在摘要首行）。
 *
 * 上限的目的不是完整性，是**防爆**：P0 审计里悬停 `namespace OHOS {` 会拿到
 * 204,662 字 / 59k tokens 的整段命名空间（最坏 382,517 字 / 109k tokens）。给 8 个
 * 代表性的签名，足够让读者知道「这个命名空间里放了什么」，又不会撑破 prompt 预算。
 */
const NAMESPACE_MAX_ITEMS = 8;

/** 摘要里单个成员签名的字符上限（超出截断，不加省略号——与结构摘要同口径）。 */
const NAMESPACE_ITEM_MAX_CHARS = 100;

/** 宏定义最多跟进几行续行（04 §4.4：实测最多 4 行）。 */
const MAX_MACRO_LINES = 8;

// ---------------------------------------------------------------------------
// 模板字面（04 §4.3.1，一个字都不能改）
// ---------------------------------------------------------------------------

/** A 族：嵌在 `code_body` 里的截断标记（单行 `//`，不写 `...`，不写行号区间）。 */
function renderTruncationMarker(truncation: Truncation): string {
  return (
    `// [已截断] 已省略 ${truncation.omitted} 行，共 ${truncation.total} 行；` +
    `省略区间含 ${truncation.returns} 处 return/throw`
  );
}

/**
 * B 族：进 `degraded.notes[]` 的句子（不带 `//`、不带 tag、不含 `K`）。
 * 与 A 族是同一份 `Truncation` 的两种渲染，`N` / `M` 逐字相同。
 */
function renderTruncationNote(truncation: Truncation): string {
  return `函数体已截断（省略 ${truncation.omitted} 行，共 ${truncation.total} 行）`;
}

/** 结构摘要块的开头行；`n` 是内容行数（04 §4.3.1）。 */
function renderSummaryHeader(n: number): string {
  return `// [结构摘要] 以下 ${n} 行是顶层控制流骨架与去重后的被调链，不是源码`;
}

const SUMMARY_FOOTER = '// [结构摘要结束]';

// ---------------------------------------------------------------------------
// 公共工具
// ---------------------------------------------------------------------------

/** 一律按 LF 切行：`code_body` 只进 prompt，不参与 `body_hash`（04 §4.3.1 约定 ②）。 */
function splitLines(text: string): string[] {
  return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
}

/**
 * 合法切点：第 `i` 行之前能不能断（`lines[0..i)` 是被保留的前段）。
 *
 * 04 §4.7 第 1 条：只能在「空行」或「顶格 `}`」之后断开。`i === 0`（一行都不留）
 * 永远合法。
 */
function isLegalBoundaryAfter(line: string | undefined): boolean {
  if (line === undefined) return false;
  if (line.trim() === '') return true;
  // 顶格 `}`：必须是第 0 列，缩进的 `}` 是块尾而不是结构边界。
  return line.startsWith('}');
}

/**
 * 兜底切点（仅在目标方向上找不到任何 §4.7 主判据切点时启用）。
 *
 * 判据与 §4.7 的实测口径对齐：完整语句或完整块的收尾行（去掉注释与字符串后以
 * `;` 或 `}` 结尾）不算"截断在表达式中间"。**不接受以 `{` 结尾的行**——那会在
 * 保留段里留下一个没有闭合的块，正是 §4.7 第 1 条要防的情形。
 *
 * 这条兜底的必要性：真实代码里确实存在整段无空行的函数体（生成代码、紧凑写法），
 * 若只认空行，就只能在「一行都不给」和「不截断」之间二选一，前者丢光内容、
 * 后者突破 token 预算。**这是 M1 对 §4.7 第 1 条的扩展，不是替代**：主判据能
 * 找到时永远优先用主判据。
 */
function isStatementEndBoundary(line: string | undefined): boolean {
  if (line === undefined) return false;
  if (isLegalBoundaryAfter(line)) return true;
  const code = stripNoise(line).trimEnd();
  if (code === '') return false;
  return /[;}]$/.test(code);
}

/** 在 `[from, to)` 内向 `step` 方向找第一个满足 `accept` 的切点（切点 = 行号 `i`，表示在其后断）。 */
function scanCut(
  lines: readonly string[],
  from: number,
  to: number,
  step: 1 | -1,
  accept: (line: string | undefined) => boolean,
): number | null {
  for (let cut = from; cut !== to; cut += step) {
    if (cut <= 0) return null;
    if (cut >= lines.length) continue;
    if (accept(lines[cut - 1])) return cut;
  }
  return null;
}

/**
 * 前段的切点：从名义切点向前回退到最近的合法切点（04 §4.7 第 1 条）。
 *
 * 优先级（**先近距离、后远距离**，先强判据、后兜底判据）：
 * 1. 5 行预算内、主判据（空行 / 顶格 `}`）；
 * 2. 5 行预算内、兜底判据（完整语句收尾）——先近距离能保住 40 / 20 / 15 的
 *    行数预算，不至于为了一个远方的空行白丢 5 行；
 * 3. 整段向前找主判据（「绝不截断在不完整的位置」是绝对规则，预算只是常态收敛）；
 * 4. 整段向前找兜底判据。
 *
 * 返回 0 表示一行都不给（整段向前没有任何合法切点，例如前 10 行是一条跨行初始化
 * 语句或宏块）。**绝不返回一个半截语句的位置，也绝不越过名义切点**：越过会让前段
 * 突破档位的行数预算（brief 的「只给前 10 行」、40 / 20 / 15 的上限都会失效）。
 * 调用方对 0 的处理见 `truncateBody`：能整段给就不截断，给不了就只给标记。
 */
function backToLegalCut(lines: readonly string[], nominal: number): number {
  const start = Math.min(Math.max(nominal, 0), lines.length);
  if (start <= 0) return 0;
  // 名义切点就在末尾 = "一行都不省略"，这本身就是合法切点（不是裁在语句中间）。
  if (start >= lines.length) return lines.length;
  const budgetFloor = Math.max(start - MAX_CUT_BACKTRACK, 1);

  const nearMain = scanCut(lines, start, budgetFloor, -1, isLegalBoundaryAfter);
  if (nearMain !== null) return nearMain;

  const nearFallback = scanCut(lines, start, budgetFloor, -1, isStatementEndBoundary);
  if (nearFallback !== null) return nearFallback;

  const farMain = scanCut(lines, start, 0, -1, isLegalBoundaryAfter);
  if (farMain !== null) return farMain;

  const farFallback = scanCut(lines, start, 0, -1, isStatementEndBoundary);
  return farFallback ?? 0;
}

/**
 * 后段的起点：从名义起点向后推进到最近的合法切点（与 `backToLegalCut` 对称，
 * 同样先近距离后远距离、先主判据后兜底判据）。返回 `lines.length` 表示后段为空。
 */
function forwardToLegalCut(lines: readonly string[], nominal: number): number {
  const total = lines.length;
  const start = Math.min(Math.max(nominal, 1), total);
  if (start >= total) return total;
  const budgetCeil = Math.min(start + MAX_CUT_BACKTRACK + 1, total);

  const nearMain = scanCut(lines, start, budgetCeil, 1, isLegalBoundaryAfter);
  if (nearMain !== null) return nearMain;

  const nearFallback = scanCut(lines, start, budgetCeil, 1, isStatementEndBoundary);
  if (nearFallback !== null) return nearFallback;

  const farMain = scanCut(lines, start, total, 1, isLegalBoundaryAfter);
  if (farMain !== null) return farMain;

  const farFallback = scanCut(lines, start, total, 1, isStatementEndBoundary);
  return farFallback ?? total;
}

/**
 * 一对切点：前段 `[0, headEnd)` 与后段 `[tailStart, total)`。
 *
 * 先按名义方向找最近的合法点（前段向前、后段向后）。名义方向上预算内都找不到
 * （例如一整段没有任何空行、也没有顶格 `}`）时，改朝**扩大保留区**的方向找一次——
 * 多给几行仍然合法，比丢掉前段或后段更符合 §4.7 的意图。
 *
 * 返回的 `headEnd` 可能为 0、`tailStart` 可能为 `total`（该方向上整段都没有合法点），
 * 由调用方决定退化行为。任何情况下 `headEnd <= tailStart`，不会产生负的省略数。
 */
function resolveCut(
  lines: readonly string[],
  nominalHead: number,
  nominalTail: number,
): { headEnd: number; tailStart: number } {
  const headEnd = backToLegalCut(lines, nominalHead);
  const tailStart = forwardToLegalCut(lines, nominalTail);
  // 后段夹到前段之后：两个方向各自合法，但夹紧后仍必须是合法切点，否则宁可让
  // 省略区间为零（`N = 0`，标记如实写 0，不会骗模型）。
  if (tailStart < headEnd) return { headEnd, tailStart: headEnd };
  return { headEnd, tailStart };
}

/** 去掉字符串字面量与行注释，只留代码骨架（K 计数与摘要都用它）。 */
function stripNoise(line: string): string {
  let out = '';
  let i = 0;
  while (i < line.length) {
    const ch = line[i];
    if (ch === '/' && line[i + 1] === '/') break;
    if (ch === '/' && line[i + 1] === '*') {
      const end = line.indexOf('*/', i + 2);
      if (end === -1) break;
      i = end + 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i++;
      while (i < line.length) {
        if (line[i] === '\\') {
          i += 2;
          continue;
        }
        if (line[i] === quote) {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

/** K：省略区间内 `return` / `throw` 的处数（按行计，一行最多算 1 处）。 */
function countReturns(lines: readonly string[]): number {
  let k = 0;
  for (const line of lines) {
    if (/\b(?:return|throw)\b/.test(stripNoise(line))) k++;
  }
  return k;
}

/** 控制流关键字：抽调用链时必须排除，否则 `if (` 会被当成函数调用。 */
const NON_CALL_WORDS: ReadonlySet<string> = new Set([
  'if', 'for', 'while', 'switch', 'return', 'throw', 'sizeof', 'catch', 'do',
  'else', 'case', 'new', 'delete', 'alignof', 'decltype', 'static_assert',
  'defined', 'typeid', 'noexcept', 'template', 'operator',
]);

const CALL_CHAIN_RE = /([A-Za-z_]\w*(?:(?:->|\.|::)[A-Za-z_]\w*)*)\s*\(/g;

/** 找与 `open` 位置 `(` 配对的 `)`；找不到返回 -1。 */
function matchParen(text: string, open: number): number {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    const ch = text[i];
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** 把 `（条件）` 折成一行；跨行条件给 `(...)`（M1 简化，M3 用 AST 的 condition 字段）。 */
function formatCondition(text: string): string {
  const open = text.indexOf('(');
  if (open === -1) return '';
  const close = matchParen(text, open);
  if (close === -1) return '(...)';
  let inner = text.slice(open + 1, close).replace(/\s+/g, ' ').trim();
  if (inner === '') return '(...)';
  if (inner.length > SUMMARY_COND_MAX_CHARS) inner = inner.slice(0, SUMMARY_COND_MAX_CHARS);
  return `(${inner})`;
}

/**
 * 结构摘要的内容行（04 §4.3 / §4.3.1）：顶层控制流骨架 + 去重后的被调链。
 *
 * **M1 的简化实现**：`truncateBody` 的签名只收 `body: string`（契约 §3.3 固定），
 * 拿不到 AST，所以这里用行首扫描代替 `if_statement` / `for_statement` /
 * `call_expression` 节点遍历：
 * - 骨架 = 顶格或单层缩进（≤ 4 空格）的 `if` / `for` / `while` / `switch` 行；
 * - 被调链 = 全文正则抽 `a->b::c(` 形式的完整 receiver 链，去重。
 * 两个来源都跨行折叠，控制流在前、调用链在后。M3 换成 AST 版。
 */
function buildStructuralSummary(lines: readonly string[]): string[] {
  const control: string[] = [];
  const calls: string[] = [];
  const seen = new Set<string>();
  const push = (bucket: string[], item: string, limit: number): void => {
    if (bucket.length >= limit) return;
    const key = item.trim();
    if (key === '' || seen.has(key)) return;
    seen.add(key);
    bucket.push(key);
  };

  const controlLimit = Math.floor(SUMMARY_MAX_ITEMS / 2);
  for (const raw of lines) {
    const trimmed = raw.trim();
    if (trimmed === '' || trimmed.startsWith('//') || trimmed.startsWith('*')) continue;
    const indent = raw.length - raw.trimStart().length;
    if (indent > SUMMARY_MAX_INDENT) continue;
    const m = /^(if|for|while|switch)\s*(\(.*)$/.exec(trimmed);
    if (m === null) continue;
    const keyword = m[1];
    const rest = m[2];
    if (keyword === undefined || rest === undefined) continue;
    const cond = formatCondition(rest);
    if (cond === '') continue;
    push(control, `${keyword} ${cond}`, controlLimit);
  }

  const callLimit = SUMMARY_MAX_ITEMS - control.length;
  for (const raw of lines) {
    const code = stripNoise(raw);
    for (const m of code.matchAll(CALL_CHAIN_RE)) {
      const chain = m[1];
      if (chain === undefined) continue;
      const root = chain.split(/->|\.|::/)[0];
      if (root === undefined || NON_CALL_WORDS.has(root)) continue;
      if (NON_CALL_WORDS.has(chain)) continue;
      push(calls, chain, callLimit);
    }
  }

  // 控制流在前、被调链在后：先给"这个函数有哪些分支"，再给"它调了谁"。
  return [...control, ...calls];
}

/** 结构摘要块（含开头行与结束行，两条边界行是必须的，04 §4.3.1）。 */
function renderSummaryBlock(items: readonly string[]): string[] {
  return [renderSummaryHeader(items.length), ...items, SUMMARY_FOOTER];
}

// ---------------------------------------------------------------------------
// truncateBody：code_body 的四档截断 + brief 裁剪（04 §4.3 / §4.3.1 / §4.7 / §8.1）
// ---------------------------------------------------------------------------

/**
 * 开头连续空白行的行数（`04` §2.4 的取体口径：`body` 的第一行是 `{` 所在行的
 * **剩余部分**，Allman 写法 `void F()` 换行 `{` 时它就是空串）。
 *
 * 这些行不承载任何信息，却会白占 40 / 20 / 15 / 10 的行数预算，而且恰好满足
 * §4.7 第 1 条的「空行」判据，会把前段切点一路拉回到只剩一个空行。所以截断前
 * 先跳过它们：**只跳过开头连续的空白行**，中间和结尾的空行照旧（它们是合法切点）。
 *
 * 跳过的行仍计入 `M`，并且计入 `N`（`N + 实际给出的正文行数 = M`，04 §4.3.1）。
 */
function countLeadingBlank(lines: readonly string[]): number {
  let n = 0;
  while (n < lines.length && (lines[n] ?? '').trim() === '') n++;
  return n;
}

/**
 * `code_body` 截断：`detail: 'full'` 走 04 §4.3 的四档；`detail: 'brief'` 是
 * 「前 10 行 + 有省略时加标记」这一个固定动作（不是第 5 档，04 §8.1）。
 * **brief 的切点同样受 §4.7 第 1 条约束**（回退到空行 / 顶格 `}` 之后，最多 5 行），
 * 因此回退后给的正文可能少于 10 行，`N` 是实际省略数而不是名义的 `M − 10`。
 *
 * `body` 的取体口径与 `04` §2.4 一致：`{` 与 `}` 之间的原始文本、**不含花括号
 * 本身，也不含签名行**。因此 `M` = `body` 按行切分的行数，`lines[0]` 是 `{` 所在
 * 行的剩余部分，`lines[M-1]` 是 `}` 所在行的前半部分。
 *
 * 标记行不计入 40 / 20 / 10 / 15 的行数预算（04 §4.3.1 实现约定 ①）。
 */
export function truncateBody(
  body: string,
  detail: 'brief' | 'full',
): { codeBody: string; truncation: Truncation | null } {
  const lines = splitLines(body);
  const total = lines.length;
  // 开头连续空白行不承载信息，却会白占前段预算（而且恰好满足 §4.7 的「空行」
  // 判据，会把切点一路拉回到只剩一个空行）。截断前跳过它们，但**至少保留 1 行**，
  // 避免整段空白被剥空、也避免给出 0 行正文。跳过的行仍计入 `M`，并计入 `N`。
  const leading = Math.min(countLeadingBlank(lines), Math.max(total - 1, 0));
  const effective = lines.slice(leading);

  if (detail === 'brief') {
    // brief 是四档之外的裁剪：前 10 行 + 有省略时加标记（04 §8.1）。
    // 但切点同样受 §4.7 第 1 条约束——回退到合法位置，宁可少于 10 行也不给半截
    // 语句（brief 是 M3 悬停首帧的默认档，坏切点会每次首屏都出现）。
    // 回退后 N 是实际省略数，不再恒等于 M − 10。
    if (total <= BRIEF_LINES) {
      return { codeBody: lines.join('\n'), truncation: null };
    }
    const headEnd = backToLegalCut(effective, BRIEF_LINES);
    // 前 10 行内一个合法切点都没有（整段是一条跨行语句 / 宏块）：此时"切"本身就
    // 违反 §4.7 第 1 条，唯一合法的选择是**不截断**。函数体又不超 full 档的 ≤80
    // 上限，所以与 full 的档 1 同口径——整段给出、不加标记（也就没有 B 族 note）。
    // 这里给的是 `effective`（已剥掉开头空白行）：brief 的语义本来就是"函数体的
    // 一个裁剪视图"，不是"body 逐字"，剥掉无信息的首行正是要修的那个缺陷。
    // 超过 80 行时不能整段给（会突破预算），退回"只有标记"的 N = M 形态。
    if (headEnd === 0 && total <= TIER_FULL_MAX) {
      return { codeBody: effective.join('\n'), truncation: null };
    }
    const head = effective.slice(0, headEnd);
    const omittedLines = effective.slice(headEnd);
    const truncation: Truncation = {
      omitted: total - head.length,
      total,
      returns: countReturns(omittedLines),
    };
    return {
      codeBody: [...head, renderTruncationMarker(truncation)].join('\n'),
      truncation,
    };
  }

  // 档 1：≤ 80 行全给，不加任何标记（任何标记都会让模型以为缺了内容）。
  // 这一档没有预算压力，也不裁剪任何行，所以**不剥前导空行**：`code_body` 与
  // `body` 逐字一致（剥掉却不加标记，等于悄悄改了内容）。
  if (total <= TIER_FULL_MAX) {
    return { codeBody: lines.join('\n'), truncation: null };
  }

  if (total <= TIER_MID_MAX) {
    // 档 2：前 40 + 标记 + 后 20。
    const { headEnd, tailStart } = resolveCut(effective, HEAD_MID, effective.length - TAIL_MID);
    const head = effective.slice(0, headEnd);
    const tail = effective.slice(tailStart);
    const truncation: Truncation = {
      omitted: total - head.length - tail.length,
      total,
      returns: countReturns(effective.slice(headEnd, tailStart)),
    };
    return {
      codeBody: [...head, renderTruncationMarker(truncation), ...tail].join('\n'),
      truncation,
    };
  }

  const summary = buildStructuralSummary(effective);

  if (total <= TIER_LONG_MAX) {
    // 档 3：前 20 + 标记 + 结构摘要块 + 后 10。
    const { headEnd, tailStart } = resolveCut(effective, HEAD_LONG, effective.length - TAIL_LONG);
    const head = effective.slice(0, headEnd);
    const tail = effective.slice(tailStart);
    const truncation: Truncation = {
      omitted: total - head.length - tail.length,
      total,
      returns: countReturns(effective.slice(headEnd, tailStart)),
    };
    return {
      codeBody: [
        ...head,
        renderTruncationMarker(truncation),
        ...renderSummaryBlock(summary),
        ...tail,
      ].join('\n'),
      truncation,
    };
  }

  if (total <= TIER_HUGE_MAX) {
    // 档 4：前 15 + 标记 + 结构摘要块（不给后段）。
    const headEnd = backToLegalCut(effective, HEAD_HUGE);
    const head = effective.slice(0, headEnd);
    const truncation: Truncation = {
      omitted: total - head.length,
      total,
      returns: countReturns(effective.slice(headEnd)),
    };
    return {
      codeBody: [
        ...head,
        renderTruncationMarker(truncation),
        ...renderSummaryBlock(summary),
      ].join('\n'),
      truncation,
    };
  }

  // 档 5（> 2000，> 500 的子档）：一行 body 都不给，N = M；排列为「标记 → 摘要」。
  const truncation: Truncation = {
    omitted: total,
    total,
    returns: countReturns(lines),
  };
  return {
    codeBody: [renderTruncationMarker(truncation), ...renderSummaryBlock(summary)].join('\n'),
    truncation,
  };
}

// ---------------------------------------------------------------------------
// nonFunctionBody：非函数符号的 code_body（04 §4.4 的表）
// ---------------------------------------------------------------------------

/** 按 1-based 闭区间切源码行；越界自动夹紧。 */
function sliceLines(lines: readonly string[], startLine: number, endLine: number): string {
  const start = Math.max(startLine - 1, 0);
  const end = Math.min(endLine, lines.length);
  if (end <= start) return '';
  return lines.slice(start, end).join('\n');
}

/** 行首缩进宽度；tab 按 4 个空格算（只用于"同层字段"的判据）。 */
function indentWidth(line: string): number {
  let w = 0;
  for (const ch of line) {
    if (ch === ' ') w++;
    else if (ch === '\t') w += 4;
    else break;
  }
  return w;
}

/** 宏定义：定义行 + 尾部 `\` 的续行（04 §4.4）。 */
function macroBody(lines: readonly string[], startLine: number): string {
  const out: string[] = [];
  for (let i = startLine - 1; i < lines.length && out.length < MAX_MACRO_LINES; i++) {
    const line = lines[i] ?? '';
    out.push(line);
    if (!line.trimEnd().endsWith('\\')) break;
  }
  return out.join('\n');
}

/** 字段：声明行 + 同一 struct 的相邻 3 个字段（优先向前取 2 个，再向后补）。 */
function fieldBody(lines: readonly string[], startLine: number): string {
  const index = startLine - 1;
  const own = lines[index];
  if (own === undefined) return '';
  const baseIndent = indentWidth(own);
  const looksLikeField = (line: string | undefined): boolean => {
    if (line === undefined) return false;
    const t = line.trim();
    if (t === '' || t.startsWith('//') || t.startsWith('*') || t.startsWith('#')) return false;
    return indentWidth(line) === baseIndent && t.endsWith(';');
  };

  const before: string[] = [];
  for (let i = index - 1; i >= 0 && before.length < 2; i--) {
    const line = lines[i];
    // 中间出现空行或不同缩进就停止：只取"紧邻"的同级字段。
    if (line === undefined || line.trim() === '') {
      if (before.length > 0) break;
      continue;
    }
    if (indentWidth(line) < baseIndent) break;
    if (looksLikeField(line)) before.unshift(line);
    else if (before.length > 0) break;
    else continue;
  }

  const after: string[] = [];
  const need = 3 - before.length;
  for (let i = index + 1; i < lines.length && after.length < need; i++) {
    const line = lines[i];
    if (line === undefined || line.trim() === '') break;
    if (indentWidth(line) < baseIndent) break;
    if (looksLikeField(line)) after.push(line);
  }

  return [...before, own, ...after].join('\n');
}

/**
 * 按**单个** `:` 切分，`::` 不算分隔符。
 *
 * `memberNameFromLine` 要剥的是「位域 / 构造初始化列表」意义上的冒号，不是作用域
 * 限定符。`head.split(':')[0]` 会把 `std::shared_ptr<X> Create()` 切成 `std`——真实
 * `rs_node.h` 里的 3 个静态工厂因此变成了 3 个同名成员 `std`。
 */
function splitSingleColon(head: string): string[] {
  const parts: string[] = [];
  let from = 0;
  for (let i = 0; i < head.length; i++) {
    if (head[i] !== ':') continue;
    // 任一侧紧邻 `:` 就是作用域限定符的一部分，不切。
    if (head[i + 1] === ':' || head[i - 1] === ':') continue;
    parts.push(head.slice(from, i));
    from = i + 1;
  }
  parts.push(head.slice(from));
  return parts;
}

/**
 * 从一行成员声明里抽名字（M1 简化：取首个 `(` `;` `=` `[` `{` `:` 之前的最后
 * 一个标识符）。
 *
 * `className` 用于排掉构造函数 / 析构函数：它们的名字与类同名，本身不携带成员信息，
 * 却总排在 `MAX_CLASS_MEMBERS = 20` 个名额的最前面（真实 `RSNode` 前 20 个里有 3 个
 * `RSNode`）。`operator`（`operator=`）同理：成员清单只列名字，`operator` 这个裸词
 * 说明不了是哪个运算符，与「类不可拷贝」的信息相比更是噪声。
 *
 * 取舍：`= delete` 的拷贝构造/赋值因此**不单独出现在成员名列表里**。不可拷贝的语义
 * 由 `signature` / `code_body` 的声明行承载，不为它挤占成员名额。
 */
function memberNameFromLine(line: string, className: string): string | null {
  const t = line.trim();
  if (t === '' || t.startsWith('//') || t.startsWith('/*') || t.startsWith('*')) return null;
  if (t.startsWith('#')) return null;
  if (/^(?:public|private|protected)\s*:/.test(t)) return null;
  if (/^(?:friend|typedef|template)\b/.test(t)) return null;
  if (/^using\s+namespace\b/.test(t)) return null;
  if (t.startsWith('using ')) {
    const alias = /^using\s+([A-Za-z_]\w*)/.exec(t);
    return alias?.[1] === className ? null : (alias?.[1] ?? null);
  }

  let stop = t.length;
  for (const ch of ['(', ';', '=', '[', '{']) {
    const idx = t.indexOf(ch);
    if (idx >= 0 && idx < stop) stop = idx;
  }
  const head = t.slice(0, stop).trim();
  if (head === '') return null;
  if (/operator\s*[=!<>+\-*/%&|^~]*$/.test(head)) return null;
  // 立即数初始化、位域等：取**单个** `:` 之前的部分（`::` 是作用域限定符，不能切）。
  const beforeColon = splitSingleColon(head)[0]?.trim() ?? '';
  const source = beforeColon === '' ? head : beforeColon;
  const m = /([A-Za-z_]\w*)$/.exec(source);
  const name = m?.[1] ?? null;
  // 与类同名 = 构造/析构函数；不占成员名额。
  if (name !== null && name === className) return null;
  return name;
}

/**
 * 类/struct/union：**不给完整类体**（04 §4.4）。
 *
 * 给：类声明行（含基类子句，去掉开头的 `{` 以免留下不配对的花括号）+ 成员名列表
 * （最多 20 个，按声明顺序）。没有 tree-sitter 的 `base_class_clause` 可用时，
 * 基类子句就是声明行里 `:` 之后的部分，原样保留。
 *
 * M1 对格式的取舍（设计只规定"给什么"，没规定"长什么样"）：成员名写成一行
 * `// 本类成员：...` 注释，沿用 04 §4.3.1 的 tag 机制，让模型知道这行
 * 不是源码。类的花括号不输出，避免 `code_body` 里出现不配对的 `{`。
 */
function classBody(lines: readonly string[], raw: RawSymbol): string {
  const startIndex = Math.max(raw.startLine - 1, 0);
  const endIndex = Math.min(raw.endLine, lines.length);

  // 1) 声明行（可能跨行，直到 `{` 或 `;` 或最多 4 行）。
  const header: string[] = [];
  let braceLine = -1;
  for (let i = startIndex; i < endIndex && header.length < 4; i++) {
    const line = lines[i] ?? '';
    const braceAt = line.indexOf('{');
    if (braceAt >= 0) {
      const head = line.slice(0, braceAt).trimEnd();
      if (head.trim() !== '') header.push(head);
      braceLine = i;
      break;
    }
    header.push(line);
    if (line.includes(';')) break;
  }
  if (header.length === 0) {
    const fallback = lines[startIndex] ?? '';
    header.push(fallback.replace(/\{.*$/, '').trimEnd());
  }

  // 2) 成员名（只给名字，最多 20 个）。
  //
  // 类体在**缩进不深于类声明行**的 `}` 处结束。只判 `line.trim() === '}'` 是错的：
  // 类内联方法体的结束花括号同样满足，真实 `rs_node.h` 的 `class RSNode`（类体 2175
  // 行）因此在第 103 行 `GetType()` 的 `}` 处提前 break，成员数从 500+ 掉到 5。
  // 类声明行的缩进按 `raw.startLine` 那一行的首个非空白字符算（`startLine` 是 1-based）。
  //
  // 穿过内联方法体后，行首缩进不再足以区分「成员」与「方法体内的行」：
  // - `depth`：类体内已打开的内层 `{` 层数，>0 表示正处在内联方法体/嵌套类型里；
  // - `paren`：跨行声明（`void AttachTransition(` 换行）的续行标志。
  // 两者都只按字符计，不认字符串字面量里的括号——M1 的行扫描简化，写在这里不静默。
  const declLine = lines[startIndex] ?? '';
  const classIndent = Math.max(declLine.search(/\S/), 0);
  const memberStart = braceLine >= 0 ? braceLine + 1 : startIndex + 1;
  const names: string[] = [];
  let totalMembers = 0;
  let depth = 0;
  let paren = 0;
  for (let i = memberStart; i < endIndex; i++) {
    const line = lines[i];
    if (line === undefined) break;
    const trimmedStart = line.trimStart();
    // `};` / `} // namespace` 之类的收尾都从 `}` 起行；深于类声明行的 `}` 是内联方法体。
    if (depth === 0 && paren === 0 && trimmedStart.startsWith('}') && indentWidth(line) <= classIndent) {
      break;
    }
    const insideBody = depth > 0 || paren > 0;
    for (const ch of line) {
      if (ch === '{') depth++;
      else if (ch === '}') depth = Math.max(depth - 1, 0);
      else if (ch === '(') paren++;
      else if (ch === ')') paren = Math.max(paren - 1, 0);
    }
    // 内联方法体内部 / 跨行声明的续行：不是成员。
    if (insideBody) continue;
    // 深缩进却处在成员层：是某个嵌套块（如 `};` 后的注释）的收尾，跳过。
    if (trimmedStart.startsWith('}')) continue;
    const name = memberNameFromLine(line, raw.name);
    if (name === null) continue;
    totalMembers++;
    if (names.length < MAX_CLASS_MEMBERS) names.push(name);
  }

  const out = [...header];
  if (names.length > 0) {
    const suffix = totalMembers > names.length ? `（共 ${totalMembers} 个，以下 ${names.length} 个）` : '';
    // 标记文本刻意**不含产品名**：术语表里有一个 `hoverai` 词条，而 `explain-deep.ts`
    // 会把 codeBody 拼进术语选择的材料，产物里出现产品名会反向自触发（实测注入过
    // 一条「悬停在代码上就给出中文讲解的编辑器扩展」）。用中性词，语义不变。
    out.push(`// 本类成员${suffix}：${names.join(', ')}`);
  }
  return out.join('\n');
}

/**
 * 剥掉一行里的行注释 / 块注释 / 字符串字面量，返回**剩下的代码**与「本行末尾是否
 * 仍在块注释里」。
 *
 * 与 `stripNoise` 的区别：`stripNoise` 只处理单行，碰到未闭合的 `/*` 就整行截断，
 * 无法跨行推进块注释状态；命名空间摘要要扫描几百到上千行的命名空间体，必须带上
 * 跨行状态，否则 `/** ... *\/` 里的 `{` `}` 会被当成语法括号、把深度算错。
 */
function stripLineNoise(line: string, inBlock: boolean): { code: string; inBlock: boolean } {
  let out = '';
  let i = 0;
  let block = inBlock;
  while (i < line.length) {
    const ch = line[i];
    if (block) {
      const end = line.indexOf('*/', i);
      if (end === -1) return { code: out, inBlock: true };
      i = end + 2;
      block = false;
      continue;
    }
    if (ch === '/' && line[i + 1] === '/') break;
    if (ch === '/' && line[i + 1] === '*') {
      block = true;
      i += 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i++;
      while (i < line.length) {
        if (line[i] === '\\') {
          i += 2;
          continue;
        }
        if (line[i] === quote) {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    out += ch;
    i++;
  }
  return { code: out, inBlock: block };
}

/**
 * 命名空间的 `code_body`：声明行 + 一段顶层声明摘要（**永不**给整段命名空间体）。
 *
 * ## 为什么必须有上限
 *
 * 悬停落在 `namespace OHOS {` / 空行 / 注释行上时，`findSymbolAt` 会返回最近的
 * 外层命名空间。此前的 `default` 分支直接 `sliceLines(startLine, endLine)`，于是
 * 整段命名空间都进了 `code_body`。实测（2026-11-29，graphic_2d）：
 * `rs_rect.h:28` 15,142 字、`rs_render_node.cpp:83` 204,662 字 / 5,392 行、最坏
 * `rs_uni_render_visitor_test.cpp` 382,517 字 / 8,813 行（≈109k tokens）。这些是
 * **纯英文**，L2 prompt 的汉字预算（`deep.ts` 的 3,300 汉字）根本拦不住，
 * 只能在这里截。
 *
 * ## 给什么
 *
 * 1. 声明头（`namespace OHOS {`，最多 3 行，应对 `namespace A::B {` 换行写法）；
 * 2. 一行摘要：`// 命名空间共 N 行，含 M 个顶层声明`——**省略了什么都如实说**，
 *    与 04 §4.3.1 的省略标记同一意图（不让模型以为看到的就是全部）；
 * 3. 最多 `NAMESPACE_MAX_ITEMS` 个顶层声明的签名（每行一个 `//`）。
 *
 * ## 顶层声明怎么数（行扫描，不是 AST）
 *
 * `nonFunctionBody` 的签名只收 `raw` / `source`（与 `truncateBody` 同口径，契约
 * 固定），拿不到语法树。这里的判据是**大括号深度 0 上出现一个声明边界**：
 * - `;`（`typedef` / 变量 / `using` / 函数声明）；
 * - 一个新打开的块收拢（`struct X { ... };` 的 `}` 回到深度 0）。
 *
 * 与 AST 的 `namespace_definition.body.namedChildren`（去掉 comment）对照抽样
 * 219 个真实命名空间：212 个完全相等、214 个相差 ≤1；剩余偏差全部是可解释的
 * 行扫描简化（宏续行 `\` 被拆成两条、`#ifdef` 分支被合并或拆开），已在
 * `test/unit/parse/extract-namespace.test.ts` 用真实文件钉住数量级。
 */
function namespaceBody(lines: readonly string[], raw: RawSymbol): string {
  const startIndex = Math.max(raw.startLine - 1, 0);
  const endIndex = Math.min(Math.max(raw.endLine, raw.startLine), lines.length);

  // 1) 声明头：到 `{` 所在行，最多 3 行（`namespace A::B` 换行写的形态）。
  // 声明头保留行尾的 `{`：它是「这一行是一段定义的开头」的视觉凭据；命名空间的
  // 花括号在 `code_body` 里本就不配对（与函数体一样只给内部文本，见 04 §2.4），
  // 这里保留开头那个 `{` 不会误导模型以为后面有闭合。
  const header: string[] = [];
  let braceIndex = -1;
  for (let i = startIndex; i < endIndex && header.length < 3; i++) {
    const line = lines[i] ?? '';
    header.push(line.trimEnd());
    if (line.includes('{')) {
      braceIndex = i;
      break;
    }
  }
  if (braceIndex < 0) {
    // 只有声明没有体（`namespace A::B;`，C++17 命名空间别名式前向声明）：给声明行。
    return header.join('\n').trimEnd();
  }

  // 2) 体：从 `{` 所在行之后到结尾 `}` 之前，按大括号深度切顶层声明。
  const bodyEnd = Math.max(endIndex - 1, braceIndex + 1);
  const items: string[] = [];
  let total = 0;
  let depth = 0;
  // 命名空间自身的 `{` 已经打开，体内的顶层深度基准就是它而非 0——若拿 0 当基准，
  // 体内第一层 `enum {` / `class {` 收拢后深度仍停在 1，顶层声明会被整段吞成一条。
  let baseDepth = 0;
  let inBlock = false;
  // 当前正在累积的声明片段；`signatureDone` 表示已经进入该声明的体内。
  let current: string[] | null = null;
  let sawBrace = false;
  let signatureDone = false;

  const finish = (): void => {
    if (current === null) return;
    total++;
    const text = current.join(' ').replace(/\{.*$/, '').replace(/\s+/g, ' ').trim();
    if (text !== '' && items.length < NAMESPACE_MAX_ITEMS) {
      items.push(
        text.length > NAMESPACE_ITEM_MAX_CHARS ? text.slice(0, NAMESPACE_ITEM_MAX_CHARS) : text,
      );
    }
    current = null;
    sawBrace = false;
    signatureDone = false;
  };

  for (let i = braceIndex; i < bodyEnd; i++) {
    const stripped = stripLineNoise(lines[i] ?? '', inBlock);
    inBlock = stripped.inBlock;
    const code = stripped.code;
    // `{` 所在行的前缀是声明头本身，只算进括号深度，不当作声明的起始行。
    if (i === braceIndex) {
      for (const ch of code) {
        if (ch === '{') depth++;
        else if (ch === '}') depth = Math.max(depth - 1, 0);
      }
      baseDepth = depth;
      continue;
    }
    const trimmed = code.trim();
    if (current === null) {
      // 空行、预处理行、收尾的 `}`、上一声明的续行碎片都不开启新声明。
      if (trimmed === '' || trimmed.startsWith('#') || trimmed.startsWith('}') ||
          /^[)\]},;:]/.test(trimmed)) {
        continue;
      }
      current = [trimmed];
    } else if (!signatureDone && trimmed !== '') {
      current.push(trimmed);
    }

    let topLevelSemicolon = false;
    for (const ch of code) {
      if (ch === '{') {
        if (depth === baseDepth) sawBrace = true;
        depth++;
      } else if (ch === '}') {
        depth = Math.max(depth - 1, 0);
      } else if (ch === ';' && depth === baseDepth) {
        topLevelSemicolon = true;
      }
    }
    if (depth > baseDepth) signatureDone = true;
    // 回到基准深度且（遇到顶层 `;` 或刚收拢一个块）→ 一条顶层声明结束。
    // `sawBrace` 的判定不额外要求 `signatureDone`：一行写完的 `struct X { int a; };`
    // 在遍历该行时 `depth` 已经回到基准，但块的边界仍然成立（实测这类单行结构在
    // `graphic_2d` 的测试代码里很常见，漏判会少算一半的成员）。
    if (current !== null && depth === baseDepth && (topLevelSemicolon || sawBrace)) finish();
  }
  finish();

  // 3) 渲染：摘要行 + 成员签名。行数按源码闭区间算（1-based 闭区间，含首尾两行）。
  const lineCount = Math.max(endIndex - startIndex, 1);
  const summary = `// 命名空间共 ${lineCount} 行，含 ${total} 个顶层声明`;
  return [...header, summary, ...items.map((item) => `// ${item}`)].join('\n');
}

/**
 * 非函数符号的 `code_body`（04 §4.4 的表；该表覆盖 04 §2.4 的 `null` 规则：
 * 非函数符号一律给定义行/定义块，不给 `null`）。
 *
 * `null` 只留给"函数体真的取不到"，由调用方判断（这里恒有返回值）。
 */
export function nonFunctionBody(
  raw: RawSymbol,
  source: string,
  kind: SymbolKind,
): string | null {
  const lines = splitLines(source);
  const startLine = raw.startLine;
  const endLine = Math.max(raw.endLine, raw.startLine);

  switch (kind) {
    case 'macro':
      // 定义行 + 续行（处理尾部 `\`）。
      return macroBody(lines, startLine);
    case 'constant':
      // 定义行。
      return sliceLines(lines, startLine, startLine);
    case 'enumerator':
      // 所在 enum 的值行。
      return sliceLines(lines, startLine, endLine);
    case 'typedef':
      // 定义全部（通常 1–3 行）。
      return sliceLines(lines, startLine, endLine);
    case 'enum':
      // 整个 enum 定义（实测通常 <50 行，不另截）。
      return sliceLines(lines, startLine, endLine);
    case 'field':
      // 声明行 + 同一 struct 的相邻 3 个字段。
      return fieldBody(lines, startLine);
    case 'class':
    case 'struct':
    case 'union':
      // 不给完整类体：声明行 + 继承列表 + 成员名（最多 20 个）。
      return classBody(lines, raw);
    case 'namespace':
      // 不给整段命名空间体：声明行 + 行数/顶层声明数摘要 + 前 N 个签名（见 `namespaceBody`）。
      // P0 修复点：此前 namespace 落进下面的 `default` 分支，会把 200k+ 字的命名空间
      // 原样交给 prompt（纯英文，汉字预算拦不住）。
      return namespaceBody(lines, raw);
    default:
      // unknown：给定义首行，取不到给全定义。
      if (endLine === startLine) return sliceLines(lines, startLine, startLine);
      return sliceLines(lines, startLine, endLine);
  }
}

// ---------------------------------------------------------------------------
// extractSymbol：04 §8.2 的 19 个字段（M1 只做单文件就地解析）
// ---------------------------------------------------------------------------

/** 函数体类符号：只有它们的 `code_body` 走四档截断。 */
function isFunctionLike(kind: SymbolKind): boolean {
  return kind === 'function' || kind === 'method' || kind === 'unknown';
}

/** 走查全树的指定类型节点（不用 `root.hasError` 作解析质量判据）。 */
function collectNodesOfType(root: Node, type: string): Node[] {
  const out: Node[] = [];
  const stack: Node[] = [root];
  while (stack.length > 0) {
    const node = stack.pop();
    if (node === undefined) continue;
    if (node.type === type) out.push(node);
    for (const child of node.children) {
      if (child !== null) stack.push(child);
    }
  }
  return out;
}

/**
 * 置信度：只有「ERROR 节点落在符号自己的范围内」才记 `'low'`（04 §8.2 第 16 行）。
 *
 * **不用 `rootNode.hasError` 当判据**：基准文件 `rs_main_thread.cpp`（5315 行）解析后
 * `hasError === true`，5 处 ERROR 全在宏拼接字符串（`"..." PRIu64 "..."`）上，是
 * grammar 对 C 整数格式宏的固有误判。用它会把整份文件的所有函数都判成解析失败。
 *
 * **也不接受「符号被 ERROR 包住」**：`third_party/vixl/.../simulator-aarch64.cc`
 * 整棵 `translation_unit` 落在 `ERROR:27-14722` 里，其中 411 个函数定义全部
 * "在 ERROR 子树内"。判据因此收窄成**归属关系**：ERROR 的区间必须被符号区间
 * 包含（可相等），才说明"这个符号自身的语法结构坏了"。
 */
function errorInsideSymbol(root: Node, startLine: number, endLine: number): boolean {
  // 快速路径：`hasError === false` 说明整棵树里一个 ERROR / MISSING 节点都没有
  // （tree-sitter 的 `hasError` 是「子树内存在 ERROR **或** MISSING」的聚合位），
  // 此时下面的全树遍历必然返回 false，可以整段跳过。
  //
  // **这不是把 `hasError` 当判据**——判据仍然是「ERROR 区间被符号区间包含」。
  // 上面注释否决的是「用 `hasError` 直接决定置信度」（那会把整份文件的所有函数判失败），
  // 而这里只用它排除「根本不可能命中」的情况，两者不等价：
  //   - `hasError === true` → 仍然走完整遍历，结论与优化前逐字节相同；
  //   - `hasError === false` → 不可能有 ERROR 节点，返回 false 是**同一结论的短路**。
  //
  // 等价性的边界：只有 MISSING 节点、没有 ERROR 节点的文件（实测 `vmlinux.h` 有 3,057 个
  // MISSING、0 个 ERROR）会走进完整遍历——只是没享受到加速，**结论不受影响**。
  //
  // 实测（2026-11-29，graphic_2d 抽样 300 个文件）：`hasError === false` 的 251 个文件
  // 全部不含 ERROR 节点，无例外。全树扫描在 `Serializers.h`（6.3MB）上耗时 515–736ms，
  // 占该文件悬停总耗时的 ~32%。
  if (!root.hasError) return false;
  for (const err of collectNodesOfType(root, 'ERROR')) {
    const from = err.startPosition.row + 1;
    const to = err.endPosition.row + 1;
    if (from >= startLine && to <= endLine) return true;
  }
  return false;
}

/**
 * declarator 链取名字（`function_declarator` → `pointer_declarator` → `reference_declarator`
 * → …）。
 *
 * 注意 `reference_declarator` / `parenthesized_declarator` / `attributed_declarator` 在
 * tree-sitter-cpp 0.23.4 里**没有 `declarator` 字段**（grammar 写的是
 * `seq(choice('&', '&&'), $._declarator)`），必须回退到「第一个像 declarator 的具名
 * 子节点」。漏了这条，`RSOcclusionConfig& RSOcclusionConfig::GetInstance()` 这类
 * 「返回自定义类型引用」的定义就取不到名字，`siblingSymbols` 会少一项。
 */
function declaratorName(node: Node | null): string | null {
  let current = node;
  for (let depth = 0; current !== null && depth < 12; depth++) {
    switch (current.type) {
      case 'identifier':
      case 'field_identifier':
      case 'type_identifier':
      case 'namespace_identifier':
      case 'destructor_name':
        return current.text;
      case 'qualified_identifier': {
        const name = current.childForFieldName('name');
        return name === null ? current.text : name.text;
      }
      case 'operator_name':
        return current.text;
      default: {
        const inner = current.childForFieldName('declarator') ?? firstDeclaratorChild(current);
        if (inner === null) return null;
        current = inner;
      }
    }
  }
  return null;
}

/** 无 `declarator` 字段的包装节点（reference / parenthesized / attributed）：取首个像 declarator 的子节点。 */
function firstDeclaratorChild(node: Node): Node | null {
  for (const child of node.namedChildren) {
    if (child === null) continue;
    // `type_identifier` / `primitive_type` 是返回类型，不是 declarator 本体；跳过。
    if (child.type === 'type_identifier' || child.type === 'primitive_type') continue;
    if (child.type.endsWith('declarator') || child.type === 'identifier' ||
        child.type === 'qualified_identifier' || child.type === 'field_identifier' ||
        child.type === 'destructor_name' || child.type === 'operator_name') {
      return child;
    }
  }
  return null;
}

/** 文件级符号（供 `siblingSymbols` 用）。 */
interface NamedSymbolAt {
  name: string;
  line: number;
}

const SIBLING_NODE_TYPES: ReadonlySet<string> = new Set([
  'function_definition',
  'class_specifier',
  'struct_specifier',
  'union_specifier',
  'enum_specifier',
  'preproc_def',
  'preproc_function_def',
  'type_definition',
]);

/** 递归收集文件级符号（进入 namespace / linkage / template 一层）。 */
function collectFileSymbols(node: Node, out: NamedSymbolAt[], depth: number): void {
  if (depth > 6) return;
  for (const child of node.namedChildren) {
    if (child === null) continue;
    if (child.type === 'namespace_definition' || child.type === 'linkage_specification') {
      const body = child.childForFieldName('body');
      collectFileSymbols(body ?? child, out, depth + 1);
      continue;
    }
    if (child.type === 'template_declaration') {
      collectFileSymbols(child, out, depth + 1);
      continue;
    }
    if (!SIBLING_NODE_TYPES.has(child.type)) continue;
    const name =
      child.type === 'preproc_def' || child.type === 'preproc_function_def'
        ? child.childForFieldName('name')?.text ?? null
        : child.type === 'type_definition'
          ? declaratorName(child.childForFieldName('declarator'))
          : child.type === 'function_definition'
            ? declaratorName(child.childForFieldName('declarator'))
            : child.childForFieldName('name')?.text ??
              declaratorName(child.childForFieldName('declarator'));
    if (name === null || name.trim() === '') continue;
    out.push({ name, line: child.startPosition.row + 1 });
  }
}

/** 同文件前后各 3 个符号名（04 §8.2 第 11 行）。 */
function siblingSymbolsFor(root: Node, self: RawSymbol): string[] {
  const all: NamedSymbolAt[] = [];
  collectFileSymbols(root, all, 0);
  if (all.length === 0) return [];
  all.sort((a, b) => a.line - b.line);

  let index = all.findIndex((s) => s.line === self.startLine && s.name === self.name);
  if (index === -1) {
    // 名字对不上（限定名 / 模板）时只用行号定位。
    index = all.findIndex((s) => s.line === self.startLine);
  }
  if (index === -1) return [];

  const before = all.slice(Math.max(index - 3, 0), index).map((s) => s.name);
  const after = all.slice(index + 1, index + 4).map((s) => s.name);
  const result = [...before, ...after];
  // 去掉与自身同名的兄弟（重载 / 条件编译的多份定义）。
  return result.filter((name) => name !== self.name);
}

/**
 * 文件头注释：前 15 行里连续的注释块（04 §2.8 第 1 档），**许可/版权块不算设计意图**。
 *
 * ## 为什么必须去掉许可块
 *
 * `deep.ts` 把这一字段渲染成「文件头注释（可能含设计意图）：…」，但真实
 * `graphic_2d` 树里 **5,067/5,067 个 .h/.hpp/.cpp/.cc 文件的文件头注释 100% 是
 * Apache 许可 + 华为版权**（2026-11-29 全树实测）。那段文字对读者零信息，却占
 * L2 prompt 的 10–20%。原样保留就是把「可能含设计意图」这句话变成一句假话。
 *
 * ## 怎么区分「许可块」和「真设计说明」
 *
 * 1. **第 1 步**：照旧取前 15 行的连续注释块（`collectHeaderComment`）。
 * 2. **第 2 步**：逐行判定 `HEADER_LICENSE_PATTERNS`，**命中即丢弃该行**。许可证
 *    正文的每一行本身就是一句声明，整行命中的召回见 `test/unit/parse/extract-header.test.ts`
 *    的真实样本；按行丢而不是按整块丢，是为了保住「版权行后面紧跟一行 `@brief`」
 *    这种混合形态（实测 120 个文件的前 40 行里有 `@file`/`@brief`，其中 80 行在
 *    前 20 行内，紧贴许可块）。
 * 3. **第 3 步**：去噪后为空 → `null`（01 对「没有注释」填「（无）」；「只有许可」
 *    等同于没有可用注释，不撒谎说「有设计意图」）。
 * 4. **第 4 步（补许可块之后的设计注释）**：若第 1 步只拿到许可块、去噪后为空，
 *    而许可块结束行之后的 `HEADER_DESIGN_WINDOW` 行内还有一段连续注释，就用它。
 *    这是 `@file` / `@brief` doxygen 头的常见布局：许可块在前 14 行收尾，设计注释
 *    紧跟其后的独立块注释里。第 1 步因「前 15 行」先碰到 `#include`/空行就截断，
 *    拿不到它，所以在这里补一次。
 *
 * 结果字段的契约（`null` 与字符串两种取值）不变，变的只是内容：不会再吐出许可正文。
 */
function fileHeaderComment(source: string): string | null {
  const allLines = splitLines(source);
  const kept = collectHeaderComment(allLines.slice(0, FILE_HEADER_LINES));
  const stripped = kept === null ? null : stripLicenseNoise(kept.join('\n'));
  if (stripped !== null) return stripped;

  // 第 4 步：前 15 行只有许可块（或原样没有注释）时，去许可块之后再看一个窗口。
  const designLines = collectHeaderCommentAfterLicense(allLines);
  return designLines === null ? null : stripLicenseNoise(designLines.join('\n'));
}

/**
 * 前 `limit` 行里**从第一个注释开始的连续注释块**，剥掉 `//` / `/*` / `*` / `*\/`
 * 标记后按行返回；一个注释都没有返回 `null`。
 *
 * 条块注释收尾的顺序有讲究：先去掉结尾的 `*\/`，再去掉行首的 `*`——顺序反了会把
 * `*\/` 变成孤立的 `/`。
 */
function collectHeaderComment(lines: readonly string[]): string[] | null {
  const kept: string[] = [];
  let inBlock = false;
  let started = false;
  for (const line of lines) {
    const t = line.trim();
    if (inBlock) {
      const body = t.replace(/\*\/\s*$/, '').replace(/^\*\s?/, '').trimEnd();
      if (body !== '') kept.push(body);
      if (t.includes('*/')) inBlock = false;
      continue;
    }
    if (t === '') {
      if (started) kept.push('');
      continue;
    }
    if (t.startsWith('//')) {
      started = true;
      kept.push(t.replace(/^\/\/+ ?/, ''));
      continue;
    }
    if (t.startsWith('/*')) {
      started = true;
      inBlock = !t.includes('*/');
      const inner = t.replace(/^\/\*+/, '').replace(/\*\/\s*$/, '').trim();
      if (inner !== '') kept.push(inner);
      continue;
    }
    break;
  }
  return kept.length === 0 ? null : kept;
}

/** 单行是否是许可 / 版权噪声（空行与管理性标记如块注释的闭合行不算噪声，由调用方决定去留）。 */
function isLicenseNoiseLine(line: string): boolean {
  const t = line.trim();
  if (t === '') return false;
  return HEADER_LICENSE_PATTERNS.some((re) => re.test(t));
}

/**
 * 去掉许可/版权行后的文本；全是噪声 -> `null`。
 *
 * 只删**整行**命中的行，不在行内删子串：`Copyright (c) 2021 Huawei Device Co., Ltd.`
 * 这种整行就是版权的形态会被整行删掉；而「版权行 + 同一段里的一行 `@brief`」的
 * 混合注释会被保留下来，`@brief` 那一行原样留下。
 */
function stripLicenseNoise(text: string): string | null {
  const kept = text.split('\n').filter((line) => !isLicenseNoiseLine(line));
  while (kept.length > 0 && (kept[0] ?? '').trim() === '') kept.shift();
  while (kept.length > 0 && (kept[kept.length - 1] ?? '').trim() === '') kept.pop();
  const out = kept.join('\n').trim();
  return out === '' ? null : out;
}

/**
 * 许可块**之后**那段设计注释（`HEADER_DESIGN_WINDOW` 行窗口内）；没有返回 `null`。
 *
 * 只在前 15 行去噪后为空时才会被调用（见 `fileHeaderComment` 第 4 步），因此这里
 * 不需要再判「前 15 行有没有设计说明」——那一步已经保证了没有。
 *
 * 扫描方式：把文件头区域（第一个代码行之前）按空行切成若干注释块，找到**第一个
 * 含许可/版权行**的块，取它之后的第一块当设计说明。不能只看「许可行之后到下一个
 * 空行为止」：真实布局里许可块的闭合行与设计注释块之间隔着一个空行
 * （实测 `rs_interfaces.h` 的 `@file` 块就在第 16–19 行），按行扫会停在空行处、
 * 把设计注释漏掉。
 *
 * 窗口按行数算：设计块的首行距离许可块末行不得超过 `HEADER_DESIGN_WINDOW` 行。
 */
function collectHeaderCommentAfterLicense(lines: readonly string[]): string[] | null {
  // 从第一个注释开始扫，不跨过任何代码行（`#include` / 声明）：许可块之后、代码之前
  // 才是文件头区域，跳过代码去更远的地方找注释会把函数内注释当成文件头。
  let i = 0;
  while (i < lines.length && (lines[i] ?? '').trim() === '') i++;
  if (i >= Math.min(lines.length, 60)) return null;
  const first = (lines[i] ?? '').trim();
  if (!first.startsWith('//') && !first.startsWith('/*')) return null;

  let sawLicenseBlock = false;
  let licenseEnd = -1;
  while (i < lines.length && i < 60) {
    // 跳过块之间的空行。
    while (i < lines.length && (lines[i] ?? '').trim() === '') i++;
    if (i >= lines.length) break;
    const head = (lines[i] ?? '').trim();
    if (!head.startsWith('//') && !head.startsWith('/*')) break;

    // 收集一个注释块（行注释连续行，或一个块注释）。
    const block: string[] = [];
    let hasLicense = false;
    if (head.startsWith('//')) {
      while (i < lines.length) {
        const t = (lines[i] ?? '').trim();
        if (!t.startsWith('//')) break;
        if (isLicenseNoiseLine(t)) hasLicense = true;
        block.push(t);
        i++;
      }
    } else {
      while (i < lines.length) {
        const t = (lines[i] ?? '').trim();
        if (isLicenseNoiseLine(t)) hasLicense = true;
        block.push(t);
        i++;
        if (t.includes('*/')) break;
      }
    }

    if (sawLicenseBlock) {
      // 许可块之后的第一块：窗口内才算文件头，否则放弃。
      if (i - licenseEnd - 1 > HEADER_DESIGN_WINDOW) return null;
      // 与第 1 步同一套标记剥离口径，避免同一个字段出现两种正文形态。
      return collectHeaderComment(block);
    }
    if (hasLicense) {
      sawLicenseBlock = true;
      licenseEnd = i - 1;
    }
  }
  return null;
}

/**
 * `extractSymbol` 的可选依赖：符号索引与调用图。
 *
 * **两个字段都缺省时行为与改造前逐字段相同**（`callers` / `callees` = `null`，
 * `degraded.callers = 'deferred'`）。这条是硬要求：`explain.ts` / `explain-deep.ts` /
 * CLI / 扩展宿主现在都不传它，任何缺省行为的漂移都会同时改掉 L0–L3 四条链路的
 * 内容与缓存键（`body_hash` 不含它，但 prompt 会变）。
 */
export interface ExtractIndexDeps {
  /**
   * tags 索引（`src/core/index/ctags.ts`）。提供时：
   * - `callees` 的每条边都带**真实定义位置**（`relPath` + `line`），跨文件靠它；
   * - 同文件解析不了的限定名（`A::B::f`）也走它，但只认**唯一命中**。
   */
  tagIndex?: TagIndex;
  /**
   * 调用图选项。`resolver` 缺省时由 `tagIndex` 现造（`createTagsResolver`）；
   * 两者都缺省就只解析同文件定义。
   *
   * 与 `tagIndex` 分开是因为 `explain-deep.ts` 已经有「测试注入缝」的惯例
   * （`ExplainDeps.extractSymbol`），单测要能在不建 tags 文件的前提下喂假解析器。
   */
  callGraph?: CallGraphOptions;
}

/**
 * 04 §8 的 `resolveSymbol` 实现。
 *
 * ## 调用关系（`callers` / `callees`）现在做到哪一步
 *
 * 改造前两者恒为 `null`、`degraded.callers = 'deferred'`（04 §7.6.1 最后一行）。
 * 现在**同文件**的那一层是真算的（`src/core/index/calls.ts`，tree-sitter 就地解析：
 * 调用点与「覆盖它的最内层具名函数」都是语法树里的事实，不是推断）：
 *
 * - `callees`：本函数体内的调用点 → 定义位置（同文件同名唯一命中，或限定名 + tags
 *   唯一命中）。**穷举**本函数体，截断到 8 条（04 §4.4）并写固定措辞的 note。
 * - `callers`：本文件里调用链末段等于本符号裸名的调用点 → 调用方定义位置。
 *   **只有同文件**，跨文件那一层没做（tags 不含引用，裸名 grep 在 202,231 条 tags
 *   上必然把 `SystemTime` 的 5 份定义混成一锅，见 `index/calls.ts` 文件头 1–3 条）。
 *   因此：找到 → 非空数组 + 范围 note；没找到 → **仍是 `null`**（「没查全」），
 *   **绝不返回 `[]`**（`[]` 的契约含义是「三层都搜过、确实没有」，那是假事实）。
 * - `degraded.callers` **恒为 `'deferred'`**：跨文件那一层确实还是推迟状态。
 *   不置 `'ok'`（那会声称整条链路正常），也不置 `'l1'`（那是 build-scope grep 的
 *   搜索档，我们连 grep 都没跑）。
 *
 * ## 仍然恒为缺省值的字段
 *
 * - `relatedConstants` = `[]`、`referencedTypes` = `null`、`alternatives` = `[]`、
 *   `moduleRole` = `null`；
 * - `declFile` = `null`：它的契约含义是「**声明**所在头文件」（04 §8.2 第 14 行、
 *   §6.2）。本机 tags 里 **`p`（prototype）kind 为 0 条**（04 §1.3.2 硬伤 2 实测），
 *   头文件里的纯声明根本不进索引，因此无法从索引得到「声明在哪」，而按文件同名去
 *   猜头文件正是 04 §6.2 末尾禁止的「猜一个错的比 null 更糟」。callees 的**定义**
 *   位置不叫 declFile，它在 `CallEdge.relPath` / `CallEdge.line` 上（见 §8.1）。
 *
 * 找不到符号 → `null`（连名字都取不到时不应有悬停，04 §7.5 末）。
 */
export function extractSymbol(
  source: string,
  relPath: string,
  line: number,
  opts: {
    detail: 'brief' | 'full';
    syntax: SyntaxHandle;
    word?: string | null;
    character?: number;
    /** 可选索引依赖；缺省时调用关系保持改造前的值（见类型说明）。 */
    index?: ExtractIndexDeps;
  },
): SymbolContext | null {
  // wasm 侧的 `Tree` 是**堆外内存**，GC 看不见它、也不会替我们回收；不显式 delete
  // 就是每次悬停泄漏一棵完整语法树（实测 1,473 行文件 1,000 次累计 +845MB external，
  // 1,803 次直接 `RuntimeError: Aborted()` 把进程带崩）。因此 `parse` 的产物从拿到
  // 那一刻起就必须有配对的 `delete()`，以下是全部出口的释放点归属：
  // - ArkTS 分支：在 `parse` **之后**才分派（它要用 `tree.rootNode` 做 AST 定位），
  //   所以它**同样**要释放，用下面第一个 `try/finally` 兜住。别误以为它提前返回就不漏。
  // - `tree === null`：没有可释放的资源，直接返回。
  // - `findSymbolAt` 返回 null / 正常返回 / 中途抛异常：全部由第二个 `try/finally` 兜住。
  //
  // 不抽 `withTree(syntax, …)` 辅助函数：全仓 `SyntaxHandle.parse` 只有三个调用点，
  // 其中 `index/build.ts` 与 `cli.ts` 已经是就地 `try/finally`，再抽等于为**一处**
  // 泄漏点加一层间接、并改动 `SyntaxHandle` 契约，收益不抵成本。
  const tree = opts.syntax.parse(source, relPath);

  // 语言分派（在解析之后、定位之前）：`.ets` 走 `arkts.ts`。
  //
  // 判据用 `langFromPath`（`'cpp' | 'c' | 'ets' | 'ts' | null`）而不是
  // `arktsLangFromPath`：后者把 `.ts`/`.tsx` 判成 `'typescript'`，语义是「语言 ID
  // 展示」，拿它当分派条件会让 `.ts` 也进 ArkTS 路径——那是错的。
  //
  // `tree === null` 时仍走 ArkTS：此时语言是 `'ets'`，`parse` 返回 null 只可能是
  // grammar 加载失败或解析异常，正是 04 §5.8 最后一档要降级的情形，
  // `extractArktsSymbol(root = null, …)` 会给出文本兜底 + `mode: 'none'`。
  // 语言不支持（`lang === null`）时**不**进 ArkTS 分支，仍返回 null（下方 `tree === null`）。
  if (langFromPath(relPath) === 'ets') {
    // `tree === null` 时没有可释放对象，`tree?.` 已处理这种情况。
    try {
      return extractArktsContext(source, relPath, line, {
        detail: opts.detail,
        root: tree?.rootNode ?? null,
      });
    } finally {
      tree?.delete();
    }
  }

  if (tree === null) return null;

  try {
    return buildCppContext(tree.rootNode, source, relPath, line, opts);
  } finally {
    tree.delete();
  }
}

/**
 * `extractSymbol` 的 C++/C 分支主体（`.ets` 之外的路径）。
 *
 * 单独拆出来是为了让 `tree` 的生命周期只有一处：`extractSymbol` 负责 `parse` 与
 * `delete`，本函数只消费 `root`。这样后续在函数体内加任何提前 `return` 或抛出，
 * 都不会绕过释放点（`finally` 在 `extractSymbol` 里）。
 */
function buildCppContext(
  root: Node,
  source: string,
  relPath: string,
  line: number,
  opts: {
    detail: 'brief' | 'full';
    word?: string | null;
    character?: number;
    index?: ExtractIndexDeps;
  },
): SymbolContext | null {
  const raw = findSymbolAt(root, source, line, opts.character);
  if (raw === null) return null;

  // `opts.word` 在 M1 不参与定位：悬停入口的语义是"光标所在的最内层具名符号"，
  // 用单词反查会把注释 / `#include` 里的名字误认成定义（04 §7.7 第 1 条：宁可 null
  // 不要猜）。它预留给 `--symbol` 路径（T11 走 findSymbolByName）。
  const notes: string[] = [];

  // code_body：函数体走四档截断；非函数符号走 04 §4.4 的表。
  let codeBody: string | null;
  if (isFunctionLike(raw.kindTag) && raw.body !== null) {
    const truncated = truncateBody(raw.body, opts.detail);
    codeBody = truncated.codeBody;
    if (truncated.truncation !== null) {
      // B 族：与 A 族同一份 Truncation，N / M 逐字相同（04 §4.3.1）。
      notes.push(renderTruncationNote(truncated.truncation));
    }
  } else if (isFunctionLike(raw.kindTag)) {
    // 纯声明 / 函数体真的取不到：codeBody = null（04 §2.4 的统一口径）。
    codeBody = null;
  } else {
    codeBody = nonFunctionBody(raw, source, raw.kindTag);
  }

  // 置信度与解析降级：只看「ERROR 落在符号自身范围内」，不看 rootNode.hasError。
  const insideError = errorInsideSymbol(root, raw.startLine, raw.endLine);
  if (insideError) {
    notes.push('该符号所在区域有解析失败，函数体结构可能不准确');
  }

  // 调用关系：同文件 AST 扫描（见函数头的「做到哪一步」）。
  //
  // 只对**函数类**符号做：类 / 宏 / 常量的「调用方」语义不同（`Foo` 的调用方是
  // `new Foo` / 构造，不是函数调用），本模块的 `call_expression` 扫描对它们会给出
  // 半截结论。`isFunctionLike` 与 codeBody 的分支用同一个判据，两处必须一致。
  //
  // 缺省（`opts.index` 未传）时严格保持改造前的值：`callers` / `callees` = `null`。
  let callers: SymbolContext['callers'] = null;
  let callees: SymbolContext['callees'] = null;
  if (opts.index !== undefined && isFunctionLike(raw.kindTag)) {
    const resolver = opts.index.callGraph?.resolver ??
      (opts.index.tagIndex === undefined ? undefined : createTagsResolver(opts.index.tagIndex));
    const collected = collectSameFileCalls(root, raw, relPath, {
      ...opts.index.callGraph,
      ...(resolver !== undefined ? { resolver } : {}),
    });
    callers = collected.callers;
    // 空数组代表「函数体里没有任何能定位的调用」——这也是查过的事实，按 `[]` 给。
    callees = collected.callees;
    for (const note of collected.notes) notes.push(note);
  }

  const signature = raw.signature.trim();
  const degraded: Degraded = {
    index: 'ok',
    callers: 'deferred',
    notes,
  };

  return {
    name: raw.name,
    kind: raw.kindTag,
    signature: signature === '' ? null : signature,
    relPath,
    moduleRole: null,
    enclosingContext: raw.scope === null || raw.scope.trim() === '' ? '全局' : raw.scope,
    codeBody,
    relatedConstants: [],
    callers,
    callees,
    siblingSymbols: siblingSymbolsFor(root, raw),
    fileHeaderComment: fileHeaderComment(source),
    referencedTypes: null,
    declFile: null,
    alternatives: [],
    confidence: insideError ? 'low' : 'high',
    degraded,
  };
}

// ---------------------------------------------------------------------------
// ArkTS / .ets 分支（04 §5.8 的 tree-sitter 档）
// ---------------------------------------------------------------------------

/**
 * `toArktsContextShape().kind`（`string`）→ `SymbolKind` 的**显式映射表**。
 *
 * 不写 `kind as SymbolKind`：那是把类型检查关掉，ArkTS 侧多出的标签会静默流进
 * prompt。这里用一张逐项写死的 `Map`，表外取值落到 `'unknown'`（不猜）。
 * 13 个键与 `SymbolKind` 联合逐字相同，少写一个不会报错，但改动 `SymbolKind`
 * 时这张表是「新旧标签对照」的唯一落点，`test/unit/arkts-extract-integration.test.ts`
 * 会断言它的键集与 `SymbolKind` 的取值集一致。
 */
const ARKTS_KIND_MAP: ReadonlyMap<string, SymbolKind> = new Map<string, SymbolKind>([
  ['function', 'function'],
  ['method', 'method'],
  ['class', 'class'],
  ['struct', 'struct'],
  ['union', 'union'],
  ['enum', 'enum'],
  ['enumerator', 'enumerator'],
  ['macro', 'macro'],
  ['constant', 'constant'],
  ['typedef', 'typedef'],
  ['field', 'field'],
  ['namespace', 'namespace'],
  ['unknown', 'unknown'],
]);

/** `kind: string` → `SymbolKind`，取值域外一律 `'unknown'`（不猜）。 */
function toSymbolKind(kind: string): SymbolKind {
  return ARKTS_KIND_MAP.get(kind) ?? 'unknown';
}

/**
 * `.ets` 的符号抽取：`extractSymbol` 的语言分派目标（语言判据是
 * `langFromPath(relPath) === 'ets'`，不是 `arktsLangFromPath`）。
 *
 * 这一层只做「ArkTS 抽取结果 → `SymbolContext` 的字段适配」，定位与降级说明都在
 * `arkts.ts`（`extractArktsSymbol` / `toArktsContextShape`）。
 *
 * ## 每个 `null` / `[]` 的决定与理由（`01` §2.6 纪律 2：两者行为不同，不能乱填）
 *
 * | 字段 | 值 | 为什么这不是撒谎 |
 * |---|---|---|
 * | `moduleRole` | `null` | 契约的定义是「缺失为 `null`」（M1 不做模块映射表），ArkTS 也没有模块角色来源 |
 * | `callers` / `callees` | `null` | `null` = 「没查成」。ArkTS 的 L3 按 `01` §6.5 直接置灰，**确实没查**；填 `[]` 会变成「查过、确实没有」，那是假事实 |
 * | `degraded.callers` | **不填**（`undefined`） | `Degraded.callers` 的取值域是 `'ok' \| 'failed' \| 'l1' \| 'deferred'`，没有 `'disabled'`（`arkts.ts` 的 `'disabled'` 是它自己的形状，不是本接口的）。填 `'deferred'` 会暗示「稍后回填」，而 ArkTS 永远不会回填。置灰语义由 `notes` 里的「当前语言暂不支持调用关系（01 §6.5）」承载（`toArktsContextShape` 恒加） |
 * | `relatedConstants` | `[]` | 契约 §3.3 对 M1 的固定口径（与 C++ 路径同一份缺省），C++ 路径 `extractSymbol` 也填 `[]`；M1 两侧都不做常量收集，口径一致不算新谎 |
 * | `siblingSymbols` | `[]` | **未实现**，不是「确实没有兄弟符号」。`types.ts` 把 `[]` 定义为该字段的「缺失」哨兵；`arkts.ts` 没有「列出同文件前后 3 个符号」的 AST 走查（只有按行/按名的定位），补它要在 `arkts.ts` 里新写 AST 遍历，超出本次接线范围 |
 * | `alternatives` | `[]` | 同上，`types.ts` 定义为「缺失为 `[]`」；ArkTS 的 `#ifdef` 等价物（条件编译）本模块不识别，`[]` 是声明的缺失值 |
 * | `referencedTypes` | `null` | 「查不到为 `null`」，ArkTS 本档不做类型引用解析 |
 * | `declFile` | `null` | 「绝不猜」；ArkTS 没有头文件这一层 |
 * | `fileHeaderComment` | **实填** `fileHeaderComment(source)` | 与任务书建议的 `null` 不同：`null` 会让 prompt 渲染「（无）」，而 OHOS 的 `.ets` 文件普遍有版权头，那是把有说成无。`fileHeaderComment()` 只做前 15 行的注释剥离、与语言无关，直接复用 |
 *
 * ## `codeBody`：不做四档截断（选 (a)）
 *
 * `toArktsContextShape()` 直接给 `raw.body`（tree-sitter 给的节点文本），**不**走
 * `truncateBody` 的四档。实测 1,416 个真实 `.ets` 方法体（`applications/standard`
 * 的 400 文件等距抽样）：
 *
 * - 行数 p50=8 / p90=32 / p95=48 / p99=171 / max=934；**97.7% 在 80 行以内**；
 * - 汉字数 p99=192 / max=707 —— 离 prompt 的 3,300 汉字预算很远；
 * - 若套 `truncateBody(..., 'brief')`，有 7/1,416（0.5%）会**只剩一行截断标记、一行
 *   正文都给不出**（ArkUI 的 `build()` 经常是一整条跨行 DSL 链，前 10 行内没有合法
 *   切点）；另有 143/1,416 会被改写。
 *
 * 所以选 (a)：保持节点原文，靠 prompt 层的 3,300 汉字兜底裁剪。**已知风险**（见报告）：
 * 英文为主的超长方法体（max 48KB）不会被汉字预算拦住，属于待办的 token 预算问题，
 * 不是本次接线能改的。
 *
 * `opts.detail` 因此目前不参与 codeBody 的生成（保留在签名里是为了接口一致与
 * 将来接截断时不用改调用点）。
 */
function extractArktsContext(
  source: string,
  relPath: string,
  line: number,
  opts: { detail: 'brief' | 'full'; root: Node | null },
): SymbolContext | null {
  // `word` 不参与定位：理由与 C++ 路径相同（04 §7.7 第 1 条：宁可 null 不要猜）。
  const extraction = extractArktsSymbol(opts.root, source, line);
  if (extraction.symbol === null) return null;

  const shaped = toArktsContextShape(extraction.symbol, relPath, extraction.degradations);

  // `enclosingContext`：`SymbolContext` 要的是「qual_name 去掉自身」，缺失填 '全局'。
  // `shaped.qualName` 是 `enclosing::name`（含自身，02 §2.2 口径）或 `null`（顶层）。
  // 不含 `::` 时 `lastIndexOf` 返回 -1，`slice(0, 0)` 是空串 —— 必须显式落回 '全局'，
  // 否则 prompt 里会出现「所属类/命名空间：」后面空着。
  const qualName = shaped.qualName;
  const cut = qualName === null ? -1 : qualName.lastIndexOf('::');
  const outer = qualName === null || cut < 0 ? '' : qualName.slice(0, cut);
  const enclosingContext = outer.trim() === '' ? '全局' : outer;

  // 置信度与索引状态：`shaped.degraded.index` 的 `'degraded'` 是 `arkts.ts` 自己的
  // 形状（符号来自 `struct` 文本兜底），不是本接口的四值联合。映射到 `'missing'`：
  // 该档的含义正是「AST 没能定位这个符号，结果由就地文本扫描得出」，与 04 §7.6.1
  // 给 `'missing'` 配的说明同义；`'ok'` 保留给 AST 命中。
  const astHit = shaped.degraded.index === 'ok';
  const degraded: Degraded = {
    index: astHit ? 'ok' : 'missing',
    // `callers` 有意缺席：见函数表的说明（ArkTS 的 L3 是 disabled，不是 deferred）。
    notes: shaped.degraded.notes,
  };

  return {
    name: shaped.name,
    kind: toSymbolKind(shaped.kind),
    signature: shaped.signature === null ? null : shaped.signature.trim(),
    relPath: shaped.relPath,
    moduleRole: null,
    enclosingContext,
    codeBody: shaped.codeBody,
    relatedConstants: [],
    callers: null,
    callees: null,
    siblingSymbols: [],
    fileHeaderComment: fileHeaderComment(source),
    referencedTypes: null,
    declFile: null,
    alternatives: [],
    confidence: astHit ? 'high' : 'low',
    degraded,
  };
}
