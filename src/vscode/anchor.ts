/**
 * 光标处单词的锚点。
 *
 * 为什么单拆一个文件：`definition.ts` 要做「目标行是否真的含这个符号名」的校验，
 * 它需要与悬停完全相同的取词规则；如果两处各写一份正则，clangd 生效与否会让
 * 「悬停认的符号」与「校验认的符号」悄悄漂移。这里只放一个正则与一个函数，
 * `adapters.ts` 原样转出，既有 import 路径不变。
 */

import * as vscode from 'vscode';

/**
 * 光标处的单词正则（`03` §2.2 步骤 1，逐字）。
 * `[\w:~]+` 允许 `Class::method` 与 `obj->member` 这类限定名整体命中。
 */
export const WORD_PATTERN = /[\w:~]+/;

/** 一次悬停锚点上的全部 vscode 事实，供两个 provider 共用。 */
export interface AnchorInDocument {
  /** 与 `03` §2.3 要求逐字符相同的那个范围，两个 provider 都拿它构造 `Hover` */
  wordRange: vscode.Range;
  /** 光标处单词；取不到为 `null` */
  word: string | null;
}

/**
 * 取锚点（`03` §2.2 步骤 1）。两个 provider **都调这一个函数**，不各自重算：
 * 同一 `(document, position)` 下返回值确定，因此两个 `Hover.range` 逐字符相同
 * （`03` §2.3 的硬要求：不一致时同一行内微移鼠标会让后到的块被静默过滤）。
 */
export function anchorAt(
  document: vscode.TextDocument,
  position: vscode.Position,
): AnchorInDocument | null {
  const wordRange = document.getWordRangeAtPosition(position, WORD_PATTERN);
  if (wordRange === undefined || wordRange === null) return null;
  const word = document.getText(wordRange);
  return { wordRange, word: word === '' ? null : word };
}
