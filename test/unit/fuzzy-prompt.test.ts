/**
 * `src/core/prompt/fuzzy.ts` 的单元测试。
 *
 * 钉住两件事：
 * 1. **候选超过 30 条时只展示前 30 条**，并在 user 段注明「仅展示前 N 条」；
 * 2. **id 约束文案**（只从给定候选里选、不许编造 id、最多 5 个、只输出 JSON）
 *    必须始终出现在 system 段——它是防止模型编造 id 的第一道闸，白名单是第二道。
 *
 * 无 vscode、无网络。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { MAX_PICKS } from '../../src/core/fuzzy.ts';
import type { FuzzyCandidate } from '../../src/core/fuzzy.ts';
import {
  FUZZY_MAX_PICKS, FUZZY_PROMPT_CANDIDATE_LIMIT, buildFuzzyPrompt,
} from '../../src/core/prompt/fuzzy.ts';

function candidate(index: number): FuzzyCandidate {
  return {
    id: `src/f${index}.cpp:${index + 1}:1`,
    name: `ReadConfig${index}`,
    kind: 'function',
    path: `src/f${index}.cpp`,
    line: index + 1,
    column: 1,
    signature: `int ReadConfig${index}(const char* path)`,
  };
}

test('候选上限常量与 core 同源：30 条展示上限、5 条挑选上限', () => {
  assert.equal(FUZZY_PROMPT_CANDIDATE_LIMIT, 30);
  assert.equal(FUZZY_MAX_PICKS, 5);
  assert.equal(MAX_PICKS, 5, 'parsePicks 的上限与 prompt 的上限必须一致');
});

test('少于 30 条：全部列出，不加截断说明', () => {
  const candidates = Array.from({ length: 12 }, (_, index) => candidate(index));
  const prompt = buildFuzzyPrompt('读配置的函数', candidates);
  assert.equal(prompt.meta.listed, 12);
  assert.equal(prompt.meta.total, 12);
  assert.equal(prompt.meta.truncated, false);
  assert.ok(!prompt.user.includes('仅展示前'), '未截断时不应出现「仅展示前」');
  for (const item of candidates) {
    assert.ok(prompt.user.includes(item.id), `候选 ${item.id} 应出现在 user 段`);
  }
});

test('超过 30 条：只取前 30 条，并注明「仅展示前 30 条」', () => {
  const candidates = Array.from({ length: 45 }, (_, index) => candidate(index));
  const prompt = buildFuzzyPrompt('读配置的函数', candidates);
  assert.equal(prompt.meta.listed, 30);
  assert.equal(prompt.meta.total, 45);
  assert.equal(prompt.meta.truncated, true);
  assert.ok(prompt.user.includes('仅展示前 30 条'), '截断时必须说明只展示了前 30 条');
  assert.ok(prompt.user.includes('候选共 45 条'), '应说明候选总数');
  for (let index = 0; index < 30; index += 1) {
    assert.ok(prompt.user.includes(candidates[index]?.id ?? ''), `前 30 条里的 ${index} 应出现`);
  }
  assert.ok(!prompt.user.includes(candidates[30]?.id ?? 'never'), '第 31 条不应出现');
});

test('system 段写明了 id 约束：只从候选选、不许编造、最多 5 个、只输出 JSON', () => {
  const prompt = buildFuzzyPrompt('x', [candidate(0)]);
  assert.match(prompt.system, /只能从给定候选里选/);
  assert.match(prompt.system, /最多 5 个/);
  assert.match(prompt.system, /不许编造/);
  assert.match(prompt.system, /\{"picks":\[/);
  assert.match(prompt.system, /只输出 JSON/);
});

test('user 段给出 id、名字、种类、path:line 与一行签名，且要求输出 picks', () => {
  const prompt = buildFuzzyPrompt('ReadConfig', [candidate(7)]);
  assert.ok(prompt.user.includes('src/f7.cpp:8:1'), '应包含 id');
  assert.ok(prompt.user.includes('ReadConfig7'), '应包含名字');
  assert.ok(prompt.user.includes('function'), '应包含种类');
  assert.ok(prompt.user.includes('src/f7.cpp:8'), '应包含 path:line');
  assert.ok(prompt.user.includes('int ReadConfig7(const char* path)'), '应包含一行签名');
  assert.match(prompt.user, /【输出】只输出 JSON/);
});

test('空候选：仍组装出可解析的 prompt 并说明无候选', () => {
  const prompt = buildFuzzyPrompt('读配置的函数', []);
  assert.equal(prompt.meta.listed, 0);
  assert.equal(prompt.meta.total, 0);
  assert.ok(prompt.user.includes('（无候选）'));
});

test('签名被压成一行并截断：多行/超长签名不进 prompt 原文', () => {
  const long = {
    ...candidate(0),
    signature: `${'x'.repeat(400)}\nsecond line`,
  };
  const prompt = buildFuzzyPrompt('x', [long]);
  assert.ok(!prompt.user.includes('second line'), '签名里的换行应被压平');
  const signatureLine = prompt.user.split('\n').find((line) => line.startsWith('- src/f0.cpp'));
  assert.ok(signatureLine !== undefined);
  assert.ok(signatureLine.length <= 30 + 220, `候选行过长：${signatureLine.length}`);
});

test('system 段不随候选变化（同一 system，可命中前缀缓存）', () => {
  const a = buildFuzzyPrompt('x', [candidate(0)]).system;
  const b = buildFuzzyPrompt('完全不同的查询', [candidate(1), candidate(2)]).system;
  assert.equal(a, b);
});

test('查询为空白：user 段的查询行不含正文，不抛错', () => {
  const prompt = buildFuzzyPrompt('   ', [candidate(0)]);
  assert.ok(prompt.user.startsWith('查询：'));
  assert.ok(!prompt.user.includes('查询：    '));
});
