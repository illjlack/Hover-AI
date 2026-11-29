/**
 * 术语表 lint（`scripts/lint-glossary.mjs`）的单元测试。
 *
 * 为什么要测：`docs/design/01-content-layers.md` §3.4 把「术语表由 lint + 人工维护」
 * 写成了规则，但 lint 坏了不会报错——它只会安安静静地放行一条超长、带禁用词、
 * 或指向已删 id 的条目，而故障要到用户悬停时才以「解释很糟」的形态出现。
 * 所以每条规则都要证明它**真的会报红，且报的是哪一条 id 的哪个字段**。
 *
 * 喂给 `lintGlossary` 的是**临时 JSON 文件**（mkdtemp 造、读回来再传），
 * 走一遍真实的「写文件 → 解析 → 校验」路径，而不是直接塞对象。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// 脚本是无类型声明的 .mjs：主 tsconfig 未开 allowJs，导入会报 TS7016，
// 故显式忽略。运行期 Node 直接执行 .mjs，类型只是检查期噪音。
// @ts-expect-error 无类型声明的 .mjs
import { lintGlossary, summarize, MAX_ONE_LINE } from '../../scripts/lint-glossary.mjs';

/** 一条合法条目；测试只覆盖关心的字段。 */
function entry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const id = (overrides['id'] as string | undefined) ?? 'alpha';
  return {
    id,
    term: 'Alpha',
    aliases: ['alpha'],
    kind: 'concept',
    first_layer: 0,
    one_line: '一句话解释这个术语。',
    analogy: '像一个日常事物。',
    detail: '详细说明。',
    forbidden_in_one_line: [],
    related: [],
    source_refs: [],
    verified: 'model_draft',
    version: 1,
    ...overrides,
  };
}

/**
 * 把条目写成临时 JSON 再读回来，返回解析后的数组与清理函数。
 * 走真实文件路径：能顺带证明 JSON 可序列化，且与 CLI 的输入形态一致。
 */
function roundTrip(entries: unknown[]): { entries: unknown[]; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'hover-ai-glossary-lint-'));
  const file = join(dir, 'glossary.json');
  writeFileSync(file, JSON.stringify(entries, null, 2), 'utf8');
  const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown[];
  return { entries: parsed, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/** 跑一次 lint，默认跳过 ref 检查（不依赖 L2 环境）。 */
function lint(entries: unknown[], opts: Record<string, unknown> = {}) {
  return lintGlossary(entries, { skipRefs: true, ...opts });
}

/**
 * 断言存在一条形如要求的发现，并返回它。
 * 同时断言 id 与字段名都精确，避免「报了个错但报错了地方」也算过。
 */
function expectFinding(
  result: { findings: { level: string; id: string; field: string; message: string }[] },
  level: string,
  id: string,
  field: string,
) {
  const hit = result.findings.find((f) => f.level === level && f.id === id && f.field === field);
  assert.ok(
    hit !== undefined,
    `应有 ${level} ${id} ${field}，实际：\n${JSON.stringify(result.findings, null, 2)}`,
  );
  return hit;
}

/* ------------------------------------------------------------------ */
/* 1. 每条规则都会报红，且报对 id 与字段                                */
/* ------------------------------------------------------------------ */

test('超长 one_line → ERROR，报出实际字数', () => {
  const tooLong = '这是一句明显超过二十个汉字的解释用来触发长度规则的报错';
  assert.ok(Array.from(tooLong).length > MAX_ONE_LINE, '测试数据本身必须超长');
  const { entries, cleanup } = roundTrip([entry({ one_line: tooLong })]);
  try {
    const result = lint(entries);
    const hit = expectFinding(result, 'ERROR', 'alpha', 'one_line');
    assert.match(hit.message, /超过 20 字/);
    assert.match(hit.message, new RegExp(`长度 ${Array.from(tooLong).length}`));
    assert.ok(result.errorCount >= 1);
  } finally {
    cleanup();
  }
});

test('one_line 恰好 20 字不报（边界：≤ 而非 <）', () => {
  const exactly20 = '一二三四五六七八九十一二三四五六七八九十';
  assert.equal(Array.from(exactly20).length, 20);
  const { entries, cleanup } = roundTrip([entry({ one_line: exactly20 })]);
  try {
    const result = lint(entries);
    assert.equal(result.errorCount, 0, JSON.stringify(result.findings));
  } finally {
    cleanup();
  }
});

test('one_line 含禁用词 → ERROR；大小写不敏感', () => {
  const { entries, cleanup } = roundTrip([
    entry({ one_line: '这里用 Buffer 存放画面。', forbidden_in_one_line: ['buffer'] }),
  ]);
  try {
    const result = lint(entries);
    const hit = expectFinding(result, 'ERROR', 'alpha', 'one_line');
    assert.match(hit.message, /禁用词「buffer」/);
  } finally {
    cleanup();
  }
});

test('重复 id → ERROR，并指向第一次出现的条目', () => {
  const { entries, cleanup } = roundTrip([
    entry({ id: 'dup' }),
    entry({ id: 'dup', term: 'Dup2' }),
  ]);
  try {
    const result = lint(entries);
    const hit = expectFinding(result, 'ERROR', 'dup', 'id');
    assert.match(hit.message, /第 1 条重复/);
  } finally {
    cleanup();
  }
});

test('id 含非法字符 → ERROR', () => {
  const { entries, cleanup } = roundTrip([entry({ id: 'Bad-ID' })]);
  try {
    const result = lint(entries);
    expectFinding(result, 'ERROR', 'Bad-ID', 'id');
  } finally {
    cleanup();
  }
});

test('related 指向不存在的 id → ERROR（悬空引用）', () => {
  const { entries, cleanup } = roundTrip([
    entry({ id: 'alpha', related: ['ghost'] }),
    entry({ id: 'beta' }),
  ]);
  try {
    const result = lint(entries);
    const hit = expectFinding(result, 'ERROR', 'alpha', 'related');
    assert.match(hit.message, /不存在的 id「ghost」/);
  } finally {
    cleanup();
  }
});

test('related 指向后面才出现的条目不算悬空', () => {
  // beta 在 alpha 之后定义；只看「已遍历过的 id」会误报，这里守住顺序无关。
  const { entries, cleanup } = roundTrip([
    entry({ id: 'alpha', related: ['beta'] }),
    entry({ id: 'beta' }),
  ]);
  try {
    const result = lint(entries);
    assert.equal(result.errorCount, 0, JSON.stringify(result.findings));
  } finally {
    cleanup();
  }
});

test('related 含自身 id → ERROR', () => {
  const { entries, cleanup } = roundTrip([entry({ id: 'alpha', related: ['alpha'] })]);
  try {
    const result = lint(entries);
    const hit = expectFinding(result, 'ERROR', 'alpha', 'related');
    assert.match(hit.message, /自身/);
  } finally {
    cleanup();
  }
});

test('verified / first_layer / kind 取值非法 → 各自 ERROR', () => {
  const { entries, cleanup } = roundTrip([
    entry({ id: 'bad_verified', verified: 'reviewed' }),
    entry({ id: 'bad_layer', first_layer: 9 }),
    entry({ id: 'bad_kind', kind: 'thing' }),
  ]);
  try {
    const result = lint(entries);
    expectFinding(result, 'ERROR', 'bad_verified', 'verified');
    expectFinding(result, 'ERROR', 'bad_layer', 'first_layer');
    expectFinding(result, 'ERROR', 'bad_kind', 'kind');
  } finally {
    cleanup();
  }
});

test('first_layer = 4 被拒：L4 不在术语注入范围（比 validateEntry 更严）', () => {
  const { entries, cleanup } = roundTrip([entry({ first_layer: 4 })]);
  try {
    const result = lint(entries);
    expectFinding(result, 'ERROR', 'alpha', 'first_layer');
  } finally {
    cleanup();
  }
});

test('缺必填字段 → ERROR，字段名精确', () => {
  const incomplete: Record<string, unknown> = entry();
  delete incomplete['detail'];
  const { entries, cleanup } = roundTrip([incomplete]);
  try {
    const result = lint(entries);
    expectFinding(result, 'ERROR', 'alpha', 'detail');
  } finally {
    cleanup();
  }
});

/* ------------------------------------------------------------------ */
/* 2. 合法输入零错误                                                    */
/* ------------------------------------------------------------------ */

test('合法输入 → 零 ERROR（空 source_refs 只给 WARN）', () => {
  const { entries, cleanup } = roundTrip([
    entry({ id: 'alpha', related: ['beta'], source_refs: [] }),
    entry({ id: 'beta', related: ['alpha'] }),
  ]);
  try {
    const result = lint(entries);
    assert.equal(result.errorCount, 0, JSON.stringify(result.findings));
    assert.equal(result.warnCount, 2, '两条空 source_refs 各一条 WARN');
    assert.match(summarize(result), /术语表 lint：2 条，ERROR 0，WARN 2/);
  } finally {
    cleanup();
  }
});

/* ------------------------------------------------------------------ */
/* 3. --skip-refs 完全不碰文件系统                                      */
/* ------------------------------------------------------------------ */

test('skipRefs：即使 source_refs 指向不存在的路径，也不调用 fileExists', () => {
  let calls = 0;
  const spy = (): boolean => {
    calls += 1;
    return true;
  };
  const { entries, cleanup } = roundTrip([
    entry({ source_refs: ['rosen/modules/does_not_exist.h'] }),
  ]);
  try {
    const result = lintGlossary(entries, { skipRefs: true, fileExists: spy });
    assert.equal(calls, 0, 'skipRefs 时不应发起任何文件系统查询');
    assert.equal(result.errorCount, 0, JSON.stringify(result.findings));
  } finally {
    cleanup();
  }
});

test('未 skipRefs：基准在、ref 不存在 → ERROR，且真的查了文件系统', () => {
  // 基准目录本身必须「存在」，否则脚本会按设计只给一条基准缺失 WARN 并跳过全部
  // ref 检查（那是无 L2 环境的正常路径，不是本用例要测的）。
  const checked: string[] = [];
  const spy = (p: string): boolean => {
    checked.push(p);
    // 让两个基线目录「存在」，具体 ref 文件「不存在」。
    return p === '/fake/base' || p === '/fake/repo';
  };
  const { entries, cleanup } = roundTrip([entry({ source_refs: ['nope/missing.h'] })]);
  try {
    const result = lintGlossary(entries, {
      skipRefs: false,
      refsBase: '/fake/base',
      repoRoot: '/fake/repo',
      fileExists: spy,
    });
    assert.ok(checked.length >= 3, `应查询基线与 ref，实际 ${checked.length} 次：${checked.join(', ')}`);
    assert.ok(checked.some((p) => p.endsWith('nope/missing.h')), '应查询具体 ref 文件');
    expectFinding(result, 'ERROR', 'alpha', 'source_refs');
  } finally {
    cleanup();
  }
});
