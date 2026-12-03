/**
 * 「clangd 环节」的三态回填与对外措辞的守卫。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 要防的两类缺陷
 * ─────────────────────────────────────────────────────────────────────────
 * 1. **状态没回填**：`DefinitionProbe` 已经算出 `'ok' | 'timeout' | 'unavailable'`，
 *    但 `explain()` 忘了写进 `ctx.degraded.clangd`，下游（L3 提示、日志、诊断）就永远
 *    看不到「这次有没有语言服务参与」。三态各断言一次，缺一态都会红。
 * 2. **措辞过度承诺**：诊断曾在 clangd 缺失时说「hover-ai 卡片不依赖 clangd」。
 *    补上「定义位置」以后这句话不再成立——调用关系（L3）与部分「定义位置」确实来自
 *    语言服务。这里把三种环境状态下的报告都跑一遍，禁止出现「不依赖 clangd」这类
 *    与实现相反的断言，并要求缺编译库时给出可执行的补救办法。
 *
 * 另外钉住「可选即逐字节不变」：不传 `definitionProbe` 时 prompt 与改造前完全相同，
 * `degraded` 也不会凭空多出 `clangd` 键；传了但 `degraded === null` 时不伪造记录。
 *
 * 全部是纯数据（`explain()` 走注入的 `extractSymbol`，不发网络），不需要 vscode 桩。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { explain } from '../../src/core/explain.ts';
import type { ExplainDeps } from '../../src/core/explain.ts';
import { buildDiagnoseReport, type DiagnoseInput } from '../../src/core/diagnose.ts';
import type { DefinitionProbe, SymbolContext, SymbolRef } from '../../src/core/types.ts';
import type { SyntaxHandle } from '../../src/core/parse/treesitter.ts';
import { DEFAULT_CONFIG } from '../../src/core/config.ts';
import type { CompletionResult, LlmClient } from '../../src/core/llm/client.ts';
import type { Logger } from '../../src/core/log.ts';

/* ------------------------------------------------------------------ */
/* 脚手架                                                              */
/* ------------------------------------------------------------------ */

function makeCtx(overrides: Partial<SymbolContext> = {}): SymbolContext {
  return {
    name: 'init',
    kind: 'method',
    signature: 'void Application::init()',
    relPath: 'src/app.cpp',
    moduleRole: null,
    enclosingContext: 'Application',
    codeBody: '{ Start(); }',
    relatedConstants: [],
    callers: null,
    callees: null,
    siblingSymbols: [],
    fileHeaderComment: null,
    referencedTypes: null,
    declFile: null,
    alternatives: [],
    confidence: 'high',
    // 生产 C++ 路径恒为非 null（`extract.ts`）；clangd 状态只能写进已有记录。
    degraded: { index: 'ok', callers: 'deferred', notes: ['调用关系仅来自当前文件的语法树扫描'] },
    ...overrides,
  };
}

function makeRef(): SymbolRef {
  return {
    relPath: 'src/app.cpp',
    languageId: 'cpp',
    line: 1,
    character: 7,
    word: 'Application::init',
    documentVersion: 1,
  };
}

function makeSyntax(): SyntaxHandle {
  return { parse: () => null, dispose: () => {} };
}

const noopLogger: Logger = { debug() {}, info() {}, warn() {}, error() {} };

const COMPLETION_L1: CompletionResult = {
  text: '{"what":"初始化应用","why":"让后续调用有状态可用","terms":[]}',
  usage: { promptTokens: 10, completionTokens: 5, cachedTokens: 0, reasoningTokens: 0 },
  responseModel: 'test-model',
  latencyMs: 1,
  finishReason: 'stop',
  upstreamMs: null,
};

const COMPLETION_L0: CompletionResult = {
  text: '{"text":"初始化应用状态","terms":[]}',
  usage: { promptTokens: 10, completionTokens: 5, cachedTokens: 0, reasoningTokens: 0 },
  responseModel: 'test-model',
  latencyMs: 1,
  finishReason: 'stop',
  upstreamMs: null,
};

function makeDeps(ctx: SymbolContext, probe?: DefinitionProbe, completion: CompletionResult = COMPLETION_L1): ExplainDeps {
  return {
    syntax: makeSyntax(),
    client: { complete: async () => completion } as unknown as LlmClient,
    config: DEFAULT_CONFIG,
    logger: noopLogger,
    glossary: [],
    versions: { glossary: 1, projectCtx: 1 },
    extractSymbol: () => ctx,
    ...(probe !== undefined ? { definitionProbe: probe } : {}),
  };
}

/** 跑一次 L1 解释并返回结果（不关心日志）。 */
async function runL1(ctx: SymbolContext, probe?: DefinitionProbe) {
  return explain(makeRef(), 'void Application::init() { Start(); }', makeDeps(ctx, probe), {
    layer: 'L1',
    detail: 'full',
    dryRun: false,
    noCache: true,
  });
}

const LOCATION = { path: 'src/app.cpp', line: 1, snippet: 'void Application::init() {' };

/* ------------------------------------------------------------------ */
/* 1. 三态回填                                                          */
/* ------------------------------------------------------------------ */

test("probe = ok：degraded.clangd 写 'ok'，且【材料】多出「定义位置」与一行源码", async () => {
  const ctx = makeCtx();
  const result = await runL1(ctx, { definition: LOCATION, clangd: 'ok' });

  assert.deepEqual(result.ctx.degraded?.clangd, 'ok');
  assert.match(result.prompt.user, /定义位置：src\/app\.cpp:1/);
  assert.ok(result.prompt.user.includes('void Application::init() {'), '应附上目标行源码');
});

test("probe = timeout：degraded.clangd 写 'timeout'，prompt 不出现「定义位置」", async () => {
  const ctx = makeCtx();
  const result = await runL1(ctx, { definition: null, clangd: 'timeout' });

  assert.deepEqual(result.ctx.degraded?.clangd, 'timeout');
  assert.doesNotMatch(result.prompt.user, /定义位置/);
});

test("probe = unavailable：degraded.clangd 写 'unavailable'，prompt 不出现「定义位置」", async () => {
  const ctx = makeCtx();
  const result = await runL1(ctx, { definition: null, clangd: 'unavailable' });

  assert.deepEqual(result.ctx.degraded?.clangd, 'unavailable');
  assert.doesNotMatch(result.prompt.user, /定义位置/);
});

test('clangd 状态只写进已有 degraded 记录，不改 notes（数据完整性段不受影响）', async () => {
  const baseline = await runL1(makeCtx());
  const withProbe = await runL1(makeCtx(), { definition: LOCATION, clangd: 'ok' });

  assert.deepEqual(withProbe.ctx.degraded?.notes, baseline.ctx.degraded?.notes);
  const noteSection = (user: string): string => user.slice(user.indexOf('【数据完整性'));
  assert.equal(noteSection(withProbe.prompt.user), noteSection(baseline.prompt.user));
});

/* ------------------------------------------------------------------ */
/* 2. 可选即逐字节不变                                                  */
/* ------------------------------------------------------------------ */

test('不传 definitionProbe：prompt 与改造前逐字节相同，degraded 不含 clangd 键', async () => {
  const plain = await runL1(makeCtx());
  const alsoPlain = await runL1(makeCtx(), undefined);

  assert.equal(alsoPlain.prompt.user, plain.prompt.user);
  assert.equal(alsoPlain.prompt.system, plain.prompt.system);
  assert.equal('clangd' in (plain.ctx.degraded ?? {}), false, '没探测就不能有 clangd 键');
});

test('degraded 为 null（ArkTS / 测试）时不伪造记录：clangd 状态直接丢弃', async () => {
  const ctx = makeCtx({ degraded: null });
  const result = await runL1(ctx, { definition: LOCATION, clangd: 'ok' });

  assert.equal(result.ctx.degraded, null, '空 notes 的假降级比没有更糟');
  // prompt 仍会带上定义位置（那是材料，不依赖 degraded），但不该凭空出现数据完整性段。
  assert.doesNotMatch(result.prompt.user, /【数据完整性/);
});

test('L0 不插入「定义位置」（一句话简介没有这段预算），但状态仍会回填', async () => {
  const ctx = makeCtx();
  const result = await explain(makeRef(), 'void Application::init() { Start(); }', makeDeps(ctx, {
    definition: LOCATION,
    clangd: 'ok',
  }, COMPLETION_L0), { layer: 'L0', detail: 'brief', dryRun: false, noCache: true });

  assert.doesNotMatch(result.prompt.user, /定义位置/);
  assert.deepEqual(result.ctx.degraded?.clangd, 'ok');
});

/* ------------------------------------------------------------------ */
/* 3. 措辞不过度承诺                                                    */
/* ------------------------------------------------------------------ */

function diagnoseInput(env: Partial<DiagnoseInput['env']>): DiagnoseInput {
  return {
    token: { has: true, source: 'secretStorage' },
    gateway: 'reachable',
    config: {
      baseUrl: 'http://gateway.example.invalid',
      model: 'deepseek-v4.1-flash',
      authMode: 'secretStorage',
      enabled: true,
      enabledLanguages: ['cpp', 'c'],
    },
    env: {
      nodeVersion: 'v22.23.2',
      isRemote: false,
      clangdConfigured: true,
      compileCommandsFound: true,
      codeindexTagsFound: true,
      ...env,
    },
    notices: [],
    currentLanguage: 'cpp',
  };
}

test('诊断：clangd 缺失时不得声称「不依赖 clangd」，并给出装扩展的补救', () => {
  const report = buildDiagnoseReport(diagnoseInput({ clangdConfigured: false }));
  for (const line of report.lines) {
    assert.doesNotMatch(line.detail, /不依赖 clangd/, `「${line.label}」仍在否认 clangd 的作用`);
  }
  assert.match(report.headline, /调用关系可能不完整/);
  // 缺的是扩展：结论句只能让人装扩展，不能让人去配一个本来就有的编译库。
  assert.match(report.headline, /安装 clangd 扩展/);
  assert.doesNotMatch(report.headline, /compile_commands\.json/);
  const clangdLine = report.lines.find((line) => line.label === 'clangd 环境');
  assert.ok(clangdLine !== undefined);
  assert.match(clangdLine.action ?? '', /clangd 扩展/);
});

test('诊断：只有编译库缺失时，行动项只教怎么生成它，不说「装扩展」', () => {
  const report = buildDiagnoseReport(diagnoseInput({ compileCommandsFound: false }));
  const clangdLine = report.lines.find((line) => line.label === 'clangd 环境');
  assert.ok(clangdLine !== undefined);
  assert.equal(clangdLine.ok, 'warn');
  assert.match(clangdLine.action ?? '', /CMAKE_EXPORT_COMPILE_COMMANDS=ON/);
  assert.doesNotMatch(clangdLine.action ?? '', /安装 clangd 扩展/);
  // 仍然点名受影响的能力，而不是笼统说「环境不完整」。
  assert.match(clangdLine.detail, /调用关系/);
  assert.match(clangdLine.detail, /定义位置/);
});

test('诊断：环境齐全时 ok 行只说事实，不说「不受影响」这类绝对话', () => {
  const report = buildDiagnoseReport(diagnoseInput({}));
  const clangdLine = report.lines.find((line) => line.label === 'clangd 环境');
  assert.ok(clangdLine !== undefined);
  assert.equal(clangdLine.ok, 'ok');
  assert.equal(clangdLine.action, undefined);
  assert.match(clangdLine.detail, /调用关系/);
  assert.match(clangdLine.detail, /定义位置/);
  // 签名/正文来自本地文本切片，这句话与实现一致，保留；但不能再有「卡片不依赖 clangd」。
  assert.doesNotMatch(clangdLine.detail, /hover-ai 卡片不依赖 clangd/);
});
