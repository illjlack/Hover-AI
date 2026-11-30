/**
 * 模糊跳转的 prompt 组装（纯 core）。
 *
 * 用途：用户在长句选区（例如「读配置的那个函数」）上触发命令时，本地打分不足以
 * 判断他到底指哪一个定义，于是把本地打分最高的若干候选交给模型挑 5 个。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 为什么只给「候选摘要」而不是候选的源码
 * ─────────────────────────────────────────────────────────────────────────
 * 网关有输入侧 token 硬闸（`llm/client.ts` 的 `assertPromptWithinLimit`，超了直接
 * 抛错而不是截断）。把 30 个定义原文塞进 prompt，一个中等仓库就能顶破闸门。这里
 * 每条候选只给 id、名字、种类、`path:line` 和**一行**签名（再截到
 * `PROMPT_SIGNATURE_CHARS`），既能区分同名重载，又不会失控。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 为什么要求严格 JSON 且只允许回传 id
 * ─────────────────────────────────────────────────────────────────────────
 * 模型回传的 id 由 `core/fuzzy.ts` 的 `parsePicks` 对照候选清单白名单校验——编造
 * 的 id 一律丢弃。prompt 里把这条规则写死（「不许编造 id」「不许解释」），是为了
 * 让正常模型不必走到白名单兜底，也避免把回答长度浪费在无关说明上。
 *
 * 不读文件、不发请求、不 import vscode。
 */

import { PROMPT_CANDIDATE_LIMIT, PROMPT_SIGNATURE_CHARS } from '../fuzzy.ts';
import type { FuzzyCandidate } from '../fuzzy.ts';

/** prompt 里最多列出的候选数；与 `PROMPT_CANDIDATE_LIMIT` 同源，避免两处漂移。 */
export const FUZZY_PROMPT_CANDIDATE_LIMIT = PROMPT_CANDIDATE_LIMIT;

/** 模型最多挑几个。 */
export const FUZZY_MAX_PICKS = 5;

/** `buildFuzzyPrompt` 的返回值。 */
export interface FuzzyPromptParts {
  system: string;
  user: string;
  meta: {
    /** 实际列进 prompt 的候选数。 */
    listed: number;
    /** 传入的候选总数。 */
    total: number;
    /** 是否因为超过上限而只展示了前 N 条。 */
    truncated: boolean;
  };
}

/**
 * system 段。
 *
 * 刻意**不**放任何随候选变化的内容（候选全在 user 段），这样同一套 system 在多次
 * 调用间逐字相同，能命中网关的前缀缓存；也让「哪些是数据、哪些是指令」的边界清楚。
 */
const SYSTEM_PROMPT = [
  '你是代码导航助手。用户给出一个查询，以及一个候选定义清单。',
  '你要从候选里挑出最可能是用户想跳转的定义，按相关度从高到低排序。',
  '',
  '规则：',
  `- 只能从给定候选里选，最多 ${FUZZY_MAX_PICKS} 个。`,
  '- 只能使用清单里出现的 id，不许编造、改写或猜测 id。',
  '- 按相关度排序，最相关的放第一个。',
  '- 只输出 JSON，不要解释、不要 Markdown、不要多余文字。',
  '- 输出格式：{"picks":["id1","id2"]}',
  '',
  '如果没有任何候选符合查询，输出 {"picks":[]}。',
].join('\n');

/** 把签名压成一行并截断（去掉换行与多余空白）。 */
function oneLineSignature(signature: string): string {
  const flat = signature.replace(/\s+/gu, ' ').trim();
  return flat.length > PROMPT_SIGNATURE_CHARS
    ? `${flat.slice(0, PROMPT_SIGNATURE_CHARS - 1)}…`
    : flat;
}

/** 一行候选：`- <id> | <name> | <kind> | <path>:<line> | <signature>`。 */
function renderCandidate(candidate: FuzzyCandidate): string {
  const signature = oneLineSignature(candidate.signature);
  return `- ${candidate.id} | ${candidate.name} | ${candidate.kind} | ${candidate.path}:${candidate.line} | ${signature}`;
}

/**
 * 组装模糊跳转的 system / user 两段。
 *
 * 候选超过 `FUZZY_PROMPT_CANDIDATE_LIMIT` 条时，只取**传入顺序的前 N 条**：
 * 调用方（vscode 层）必须先用 `rankCandidates` 按分数降序排好再传进来，因此
 * 「前 N 条」就是「打分最高的 N 条」。这样本模块不重复实现打分，也不会和
 * QuickPick 的排序口径分叉。同时在 user 段注明「仅展示前 N 条」，让模型知道
 * 清单不是全集，不要断言「没有更合适的」。
 */
export function buildFuzzyPrompt(
  query: string,
  candidates: readonly FuzzyCandidate[],
): FuzzyPromptParts {
  const trimmed = query.trim();
  const total = candidates.length;
  const listed = candidates.slice(0, FUZZY_PROMPT_CANDIDATE_LIMIT);
  const truncated = total > listed.length;

  const lines: string[] = [
    `查询：${trimmed}`,
    '',
    '候选定义：',
  ];
  if (listed.length === 0) {
    lines.push('（无候选）');
  } else {
    for (const candidate of listed) lines.push(renderCandidate(candidate));
  }
  if (truncated) {
    lines.push(
      '',
      `注：候选共 ${total} 条，仅展示前 ${listed.length} 条（按本地相关度排序）。`,
    );
  }

  lines.push(
    '',
    '【输出】只输出 JSON：',
    '{"picks":["id1","id2"]}',
  );

  return {
    system: SYSTEM_PROMPT,
    user: lines.join('\n'),
    meta: { listed: listed.length, total, truncated },
  };
}
