/**
 * `eval/run.ts` 的单元测试：零网络、零真实网关、零真实时钟。
 *
 * 契约：`docs/notes/m2-contracts.md` §2.4 / §2.7 / §5.3 / §5.4 / §7.2 / §8.1，
 * 裁定 35（`--rules-only` 回放 `modelOutput`）。下面简称「契约 §x.y」「裁定 35」。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 一、为什么用真实的 `checkRules` / `judgeSample`，只假掉 `LlmClient`
 * ─────────────────────────────────────────────────────────────────────────
 * `judgeSample` 的返回值形状（`status` / `failureKind` / `httpCalls` / usage）正是
 * 编排层赖以决策的东西。mock 掉它等于把「被测逻辑」和「被测逻辑依赖的契约」一起
 * mock 掉：`judgeSample` 哪天改了 `httpCalls` 的口径，这里的测试仍会全绿。
 * 所以 `judgeClient.complete` 返回**一段真实的裁判 JSON 文本**，让 `judgeSample`
 * 走完整的解析路径；`client.complete` 返回**一段真实的 L1 字段 JSON**，让
 * `parseLayerOutput` / `checkRules` 走真实路径。
 *
 * 同理不 mock `checkRules`：标识符存在性、禁用词、mustMention 的判定全靠它，
 * `--rules-only` 的 DoD（「规则通过率」）就是在验它。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 二、零等待：`sleep` 注入成空实现 + `intervalMs: 0`
 * ─────────────────────────────────────────────────────────────────────────
 * 生产间隔是 1100ms（契约 §2.7），50 条样本要白等 55 秒。`RunEvalDeps.sleep` 是
 * 契约 §2.4 明文给出的单测注入缝；这里注入一个只记录调用的空函数，既能零等待，
 * 又能断言「限速器确实在每次请求前被调用过」（见「限速」一节）。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 三、时间用可控时钟
 * ─────────────────────────────────────────────────────────────────────────
 * `deps.now` 注入成手动推进的计数器：墙钟上限（`wallClockCapMs`）的用例必须能
 * 「不真的等 15 分钟」就触发；报告里的 `generatedAt` 也因此可复现。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  EvalDatasetError,
  loadDataset,
  readFixtureSource,
  runEval,
} from '../../../eval/run.ts';
import type { RunEvalDeps, RunEvalOptions } from '../../../eval/run.ts';
import { CHECK_NAMES } from '../../../eval/rules.ts';
import { GatewayError } from '../../../src/core/llm/errors.ts';
import { makeConfig } from '../../../src/core/config.ts';
import type { CompleteOptions, CompletionResult, LlmClient } from '../../../src/core/llm/client.ts';
import type { Logger } from '../../../src/core/log.ts';
import type { GlossaryEntry } from '../../../src/core/prompt/glossary.ts';
import type { SyntaxHandle } from '../../../src/core/parse/treesitter.ts';
import type { EvalSample } from '../../../eval/types.ts';

// ---------------------------------------------------------------------------
// 夹具：一份可被 tree-sitter 真正解析的最小 C++ 源码
// ---------------------------------------------------------------------------

/**
 * 行号约定（1-based，与 `EvalSample.line` 同口径）：
 *   1 `// 样例`（不是符号）
 *   2 `int Add(int a, int b)`   ← `findSymbolAt(root, src, 2)` 命中 `Add`（2-6）
 *   6 `}`
 * 第 1 行定位不到任何符号，用来测 `symbol-not-found`。
 */
const SAMPLE_SOURCE = [
  '// 样例：把两个整数相加',
  'int Add(int a, int b)',
  '{',
  '    int sum = a + b;',
  '    return sum;',
  '}',
  '',
  'int Sub(int a, int b)',
  '{',
  '    int diff = a - b;',
  '    return diff;',
  '}',
].join('\n');

const SAMPLE_FILE = 'eval/fixtures/samples/t5__sample.cpp';

/**
 * 一份**能过全部六项规则检查**的 L1 录制输出。
 *
 * 逐条对照规则（`eval/rules.ts` 的 `checkRules`）：
 *   - schema：恰好 `what` / `why` 两个字段，各 ≤60 字；
 *   - 专名：正文里不出现大驼峰/全大写标识符（`Add` 是符号名，本身豁免）；
 *   - 标识符存在性：同上，没有提到代码里的标识符就不会判幻觉；
 *   - 禁用词：不含 `FORBIDDEN_PHRASES` 任一条；
 *   - mustNotClaim：样本里给空数组 → 跳过；
 *   - mustMention：命中「相加」。
 */
const GOOD_L1_OUTPUT = JSON.stringify({
  what: '把两个整数相加，返回它们的结果。',
  why: '调用方需要求和时直接调用它，不必自己写加法逻辑。',
  terms: [],
});

/** 一份**必然过不了 mustMention** 的录制输出（正文里不出现「相加」）。 */
const MISSING_MENTION_OUTPUT = JSON.stringify({
  what: '做一个二元运算。',
  why: '给上层代码复用。',
  terms: [],
});

// ---------------------------------------------------------------------------
// 夹具：假客户端、假句柄、假日志
// ---------------------------------------------------------------------------

/** 记录每次调用的假 `LlmClient`。 */
interface FakeClient extends LlmClient {
  readonly options: CompleteOptions[];
  calls: number;
}

/**
 * 造一个假 `LlmClient`。
 *
 * `reply(options, index)` 返回 `CompletionResult` 或抛错；测试通过它决定「这次
 * 调用成功 / 网关失败 / 返回畸形 JSON」。`latencyMs` 恒 0：耗时断言只关心
 * `timings` 的构造逻辑，不关心真实往返。
 */
function makeClient(
  reply: (options: CompleteOptions, index: number) => CompletionResult | Promise<CompletionResult>,
): FakeClient {
  const options: CompleteOptions[] = [];
  const client = {
    options,
    calls: 0,
    async complete(opts: CompleteOptions): Promise<CompletionResult> {
      options.push(opts);
      const index = client.calls;
      client.calls += 1;
      return reply(opts, index);
    },
  };
  return client as unknown as FakeClient;
}

function completion(text: string): CompletionResult {
  return {
    text,
    usage: { promptTokens: 100, completionTokens: 20, cachedTokens: 0, reasoningTokens: 0 },
    responseModel: 'fake-model',
    latencyMs: 0,
    finishReason: 'stop',
    upstreamMs: null,
  };
}

/**
 * 合法裁判输出（两维版：L0/L1）。
 *
 * `runEval` 只支持 L0/L1（`RunEvalOptions.layer`），而裁定 48 后这两层的裁判只打
 * `accuracy` + `friendly`，输出**不含** `risk` 键（多给 risk 会被判 bad-json）。
 */
const GOOD_JUDGE_JSON = '{"accuracy":4,"friendly":5,"reason":"解释与代码一致。"}';

function makeLogger(): Logger & { entries: Array<{ level: string; event: string }> } {
  const entries: Array<{ level: string; event: string }> = [];
  return {
    entries,
    debug: (event) => entries.push({ level: 'debug', event }),
    info: (event) => entries.push({ level: 'info', event }),
    warn: (event) => entries.push({ level: 'warn', event }),
    error: (event) => entries.push({ level: 'error', event }),
  };
}

const EMPTY_GLOSSARY: GlossaryEntry[] = [];

/**
 * 术语表夹具：只含一条 `verified: 'human'` 的条目。
 *
 * 为什么必须有它：`buildGlossaryBlock` 的 `material` 参数只影响「哪些术语被选中」，
 * 术语表为空时**任何** material 都产出同一个 `（本次无）`。于是「material 拼错了」
 * 这类缺陷在空术语表下完全不可见——我最初把 `material` 换成 `ctx.relPath` 做突变，
 * 44 条测试全绿。这条夹具让 `material` 的构造至少有一处可观测。
 *
 * 术语取 `Add`（= 夹具源码里的符号名）：它会出现在 `ctx.signature` 里，从而
 * 进入 material。若把 material 换成不含签名的东西（如仅 relPath），就选不中。
 */
const ADD_GLOSSARY: GlossaryEntry[] = [
  {
    id: 'add-op',
    term: 'Add',
    aliases: [],
    kind: 'concept',
    first_layer: 0,
    one_line: '把两个数相加的操作',
    analogy: '像计算器上的加号',
    detail: '',
    forbidden_in_one_line: [],
    related: [],
    verified: 'human',
  } as unknown as GlossaryEntry,
];

/** 真实 tree-sitter 句柄：`before` 里初始化一次（进程级单例，见 treesitter.ts）。 */
let syntax: SyntaxHandle;

test.before(async () => {
  const { initSyntax } = await import('../../../src/core/parse/treesitter.ts');
  syntax = await initSyntax(process.cwd());
});

test.after(() => {
  syntax.dispose();
});

// ---------------------------------------------------------------------------
// 工作区与数据集
// ---------------------------------------------------------------------------

/** 临时工作区根；`after` 里清理。 */
let workspace: string;
/** 每个用例一个独立的 outDir，避免 report.json 互相覆盖。 */
let outSeq = 0;

function freshOutDir(): string {
  outSeq += 1;
  const dir = join(workspace, `out-${outSeq}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

test.before(() => {
  workspace = mkdtempSync(join(tmpdir(), 'hover-ai-t5-'));
  mkdirSync(join(workspace, 'eval', 'fixtures', 'samples'), { recursive: true });
  writeFileSync(join(workspace, SAMPLE_FILE), SAMPLE_SOURCE, 'utf8');
});

test.after(() => {
  rmSync(workspace, { recursive: true, force: true });
});

/** 一条数据集 JSONL 行（默认值让每个用例只表达「这一个变量」）。 */
function sampleLine(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 't5-1',
    lang: 'cpp',
    file: SAMPLE_FILE,
    line: 2,
    column: 0,
    rangeHint: 'Add',
    tags: ['cpp-core'],
    difficulty: 'easy',
    expect: { mustMention: ['相加'], mustNotClaim: [], riskHints: [] },
    notes: null,
    ...overrides,
  };
}

/**
 * 把若干行写成 JSONL 落盘，返回路径。
 *
 * 文件名默认带自增序号：早期版本固定写 `set.jsonl`，而 `baseOptions()` 在对象
 * 字面量里先构造一个默认数据集（即使随后被 `...overrides` 覆盖，那次
 * `writeDataset` 也**已经执行**），于是调用方刚写好的数据集被默认的 1 条覆盖，
 * 一堆用例莫名其妙地「只跑了 1 条」。每个数据集一个独立文件名，杜绝这种自伤。
 */
let datasetSeq = 0;
function writeDataset(rows: ReadonlyArray<Record<string, unknown>>, name?: string): string {
  datasetSeq += 1;
  const path = join(workspace, 'eval', name ?? `set-${datasetSeq}.jsonl`);
  writeFileSync(path, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`, 'utf8');
  return path;
}

function baseOptions(overrides: Partial<RunEvalOptions> = {}): RunEvalOptions {
  return {
    // 只有调用方没给 setPath 时才落一份默认数据集：避免每次构造 options 都
    // 白写一个文件（见 `writeDataset` 的注释）。
    setPath: overrides.setPath ?? writeDataset([sampleLine({ modelOutput: GOOD_L1_OUTPUT })]),
    outDir: freshOutDir(),
    layer: 'L1',
    judgeMode: 'single',
    rulesOnly: false,
    dryRun: false,
    intervalMs: 0,
    callCap: 500,
    wallClockCapMs: 900_000,
    workspaceRoot: workspace,
    ...overrides,
  };
}

/** 可控时钟：每次调用 `tick` 前进 `stepMs`（默认 0，即「瞬间完成」）。 */
interface Clock {
  now: () => number;
  tick: (ms: number) => void;
  sleep: (ms: number) => Promise<void>;
  readonly sleeps: number[];
}

function makeClock(stepMs = 0): Clock {
  let current = 1_000_000;
  const sleeps: number[] = [];
  return {
    now: () => current,
    tick: (ms) => {
      current += ms;
    },
    sleeps,
    async sleep(ms) {
      sleeps.push(ms);
      current += stepMs;
    },
  };
}

function baseDeps(overrides: Partial<RunEvalDeps> = {}): RunEvalDeps {
  const clock = makeClock();
  return {
    client: makeClient(() => completion(GOOD_L1_OUTPUT)),
    judgeClient: makeClient(() => completion(GOOD_JUDGE_JSON)),
    config: makeConfig({ model: 'deepseek-v4.1-flash' }),
    judgeConfig: makeConfig({ model: 'qwen3.8-flash', temperature: 0 }),
    syntax,
    glossary: EMPTY_GLOSSARY,
    versions: { glossary: 0, projectCtx: 1 },
    logger: makeLogger(),
    now: clock.now,
    sleep: clock.sleep,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// 一、loadDataset 的逐行校验（契约 §2.4 / §6.2）
// ---------------------------------------------------------------------------

test('loadDataset：合法数据集原样返回', () => {
  const path = writeDataset([sampleLine({ id: 'a' }), sampleLine({ id: 'b' })]);
  const samples = loadDataset(path);
  assert.equal(samples.length, 2);
  assert.equal(samples[0]?.id, 'a');
  assert.equal(samples[1]?.id, 'b');
});

test('loadDataset：缺 id → EvalDatasetError 且带行号', () => {
  const row = sampleLine();
  delete row['id'];
  const path = writeDataset([row]);
  assert.throws(
    () => loadDataset(path),
    (err: unknown) => {
      assert.ok(err instanceof EvalDatasetError, '必须是 EvalDatasetError，不能是普通 Error');
      assert.equal(err.name, 'EvalDatasetError');
      assert.match(err.detail, /第 1 行/);
      assert.match(err.detail, /id/);
      return true;
    },
  );
});

test('loadDataset：缺 lang → EvalDatasetError', () => {
  const row = sampleLine();
  delete row['lang'];
  assert.throws(() => loadDataset(writeDataset([row])), (err: unknown) => {
    assert.ok(err instanceof EvalDatasetError);
    assert.match(err.detail, /lang/);
    return true;
  });
});

test('loadDataset：file 不在 eval/fixtures/samples/ 下 → EvalDatasetError', () => {
  const path = writeDataset([sampleLine({ file: 'src/core/explain.ts' })]);
  assert.throws(() => loadDataset(path), (err: unknown) => {
    assert.ok(err instanceof EvalDatasetError);
    assert.match(err.detail, /eval\/fixtures\/samples\//);
    return true;
  });
});

test('loadDataset：mustMention 为空数组 → EvalDatasetError（契约 §1.2 至少 1 条）', () => {
  const path = writeDataset([
    sampleLine({ expect: { mustMention: [], mustNotClaim: [], riskHints: [] } }),
  ]);
  assert.throws(() => loadDataset(path), (err: unknown) => {
    assert.ok(err instanceof EvalDatasetError);
    assert.match(err.detail, /mustMention/);
    return true;
  });
});

test('loadDataset：JSONL 某行不是合法 JSON → EvalDatasetError 且带行号', () => {
  const path = join(workspace, 'eval', 'broken.jsonl');
  writeFileSync(path, `${JSON.stringify(sampleLine())}\n{不是 JSON\n`, 'utf8');
  assert.throws(() => loadDataset(path), (err: unknown) => {
    assert.ok(err instanceof EvalDatasetError);
    assert.match(err.detail, /第 2 行/);
    return true;
  });
});

test('loadDataset：空文件 → EvalDatasetError', () => {
  const path = join(workspace, 'eval', 'empty.jsonl');
  writeFileSync(path, '\n\n', 'utf8');
  assert.throws(() => loadDataset(path), (err: unknown) => {
    assert.ok(err instanceof EvalDatasetError);
    assert.match(err.detail, /数据集为空/);
    return true;
  });
});

test('loadDataset：文件不存在 → EvalDatasetError（不是裸 ENOENT）', () => {
  assert.throws(() => loadDataset(join(workspace, 'nope.jsonl')), (err: unknown) => {
    assert.ok(err instanceof EvalDatasetError);
    assert.match(err.detail, /读不到/);
    return true;
  });
});

test('loadDataset：difficulty 不在取值域 → EvalDatasetError', () => {
  assert.throws(() => loadDataset(writeDataset([sampleLine({ difficulty: 'insane' })])), (err: unknown) => {
    assert.ok(err instanceof EvalDatasetError);
    assert.match(err.detail, /difficulty/);
    return true;
  });
});

test('loadDataset：modelOutput 不是字符串 → EvalDatasetError', () => {
  assert.throws(() => loadDataset(writeDataset([sampleLine({ modelOutput: 42 })])), (err: unknown) => {
    assert.ok(err instanceof EvalDatasetError);
    assert.match(err.detail, /modelOutput/);
    return true;
  });
});

// ---------------------------------------------------------------------------
// 二、readFixtureSource（契约 §2.4：> 1MB 抛错）
// ---------------------------------------------------------------------------

test('readFixtureSource：读得到副本全文', () => {
  assert.equal(readFixtureSource(workspace, SAMPLE_FILE), SAMPLE_SOURCE);
});

test('readFixtureSource：文件不存在 → EvalDatasetError', () => {
  assert.throws(
    () => readFixtureSource(workspace, 'eval/fixtures/samples/missing.cpp'),
    (err: unknown) => {
      assert.ok(err instanceof EvalDatasetError);
      assert.match(err.detail, /读不到/);
      return true;
    },
  );
});

test('readFixtureSource：超过 1MB → EvalDatasetError，message 带字节数', () => {
  const rel = 'eval/fixtures/samples/big.cpp';
  // 1MB + 1 字节：恰好越过护栏。
  writeFileSync(join(workspace, rel), 'x'.repeat(1024 * 1024 + 1), 'utf8');
  assert.throws(() => readFixtureSource(workspace, rel), (err: unknown) => {
    assert.ok(err instanceof EvalDatasetError);
    assert.match(err.detail, /超过 1MB/);
    assert.match(err.detail, /1048577/);
    return true;
  });
  rmSync(join(workspace, rel), { force: true });
});

test('readFixtureSource：路径越出工作区根 → EvalDatasetError', () => {
  assert.throws(() => readFixtureSource(workspace, '../outside.cpp'), (err: unknown) => {
    assert.ok(err instanceof EvalDatasetError);
    assert.match(err.detail, /越出工作区根/);
    return true;
  });
});

// ---------------------------------------------------------------------------
// 三、正常路径：一条样本跑完（解释 + 规则 + 裁判）
// ---------------------------------------------------------------------------

test('runEval：单条样本 happy path → status=ok、exitCode=0、报告落盘', async () => {
  const deps = baseDeps();
  const result = await runEval(deps, baseOptions());

  assert.equal(result.exitCode, 0);
  assert.equal(result.report.calls, 2, '1 次解释 + 1 次裁判');
  const sample = result.report.samples[0];
  assert.ok(sample !== undefined);
  assert.equal(sample.status, 'ok');
  assert.equal(sample.symbol?.name, 'Add');
  assert.equal(sample.symbol?.startLine, 2);
  assert.equal(sample.symbol?.endLine, 6);
  assert.ok(sample.ruleCheck !== null && sample.ruleCheck.pass);
  assert.deepEqual(sample.finalScores, {
    accuracy: 4,
    friendly: 5,
    // L1 不打 risk（裁定 48）：聚合结果是 null（不适用），不是 0 分。
    risk: null,
    reason: '解释与代码一致。',
  });
  assert.equal(sample.judgeCalls.length, 1);
  assert.equal(result.jsonPath, join(result.jsonPath));
  assert.equal(result.mdPath.endsWith('report.md'), true);
});

test('runEval：解释请求不带 temperature、带 layerId 与 jsonMode（契约 §7.2）', async () => {
  const deps = baseDeps();
  await runEval(deps, baseOptions());
  const opts = (deps.client as unknown as FakeClient).options[0];
  assert.ok(opts !== undefined);
  assert.equal(opts.layerId, 'L1');
  assert.equal(opts.jsonMode, true);
  assert.equal('temperature' in opts, false, '温度只能来自 RuntimeConfig，不能在调用处传');
  assert.equal(opts.messages.length, 2);
  assert.equal(opts.messages[0]?.role, 'system');
});

test('runEval：material = 签名 + 函数体 + 路径 + 外层上下文（决定术语选择）', async () => {
  /**
   * 这条用例是突变 D 的产物：我把 `buildGlossaryBlock(deps.glossary, layer, material, …)`
   * 的第三实参换成 `ctx.relPath`，44 条测试**全绿**——因为术语表是空的。
   * 空术语表下，`material` 怎么拼都产出同一个 `（本次无）`，契约 §7.2 要的
   * 「材料不同 → 选出的术语不同」完全无法观测。
   *
   * 夹具术语是 `Add`，它只出现在 `ctx.signature`（`int Add(int a, int b)`）里，
   * 不出现在路径里。于是：
   *   - material 正确 → 术语块里有 `add-op: 把两个数相加的操作`；
   *   - material 少了签名（突变 D）→ 选不中，术语块是 `（本次无）`。
   */
  const deps = baseDeps({ glossary: ADD_GLOSSARY });
  await runEval(deps, baseOptions());

  const opts = (deps.client as unknown as FakeClient).options[0];
  assert.ok(opts !== undefined);
  // 术语块在 **user** 消息里（`renderUser` 的 `【术语参考】` 段），不在 system。
  const user = opts.messages.find((m) => m.role === 'user')?.content ?? '';
  assert.match(user, /add-op: 把两个数相加的操作/, '签名必须进入 material，否则术语选不中');
  assert.equal(user.includes('（本次无）'), false);
});

test('runEval：symbol-not-found 不中断整轮，继续下一条', async () => {
  const path = writeDataset([
    sampleLine({ id: 'bad', line: 1 }), // 第 1 行是注释，定位不到符号
    sampleLine({ id: 'good', line: 2 }),
  ]);
  const deps = baseDeps();
  const result = await runEval(deps, baseOptions({ setPath: path }));

  assert.equal(result.exitCode, 0, '单条定位失败不算整轮错误（契约 §5.3）');
  assert.equal(result.report.samples.length, 2);
  assert.equal(result.report.samples[0]?.status, 'symbol-not-found');
  assert.equal(result.report.samples[1]?.status, 'ok');
  assert.equal(result.report.aggregates.statusCounts['symbol-not-found'], 1);
  assert.equal((deps.client as unknown as FakeClient).calls, 1, '定位失败的样本不发解释请求');
});

test('runEval：非 auth/model 的网关错误只记在该条样本上（契约 §2.4）', async () => {
  const deps = baseDeps({
    client: makeClient((_opts, index) => {
      if (index === 0) {
        throw new GatewayError('server', '502 Bad Gateway', { retryable: true, status: 502 });
      }
      return completion(GOOD_L1_OUTPUT);
    }),
  });
  const path = writeDataset([sampleLine({ id: 'a' }), sampleLine({ id: 'b' })]);
  const result = await runEval(deps, baseOptions({ setPath: path }));

  assert.equal(result.exitCode, 0);
  assert.equal(result.report.samples[0]?.status, 'gateway-error');
  assert.equal(result.report.samples[1]?.status, 'ok');
  assert.equal(result.report.failures.length, 1);
});

test('runEval：auth 网关错误整轮中止并抛出（契约 §2.4 / 退出码 2）', async () => {
  const deps = baseDeps({
    client: makeClient(() => {
      throw new GatewayError('auth', '401 Invalid token', { retryable: false, status: 401 });
    }),
  });
  const path = writeDataset([sampleLine({ id: 'a' }), sampleLine({ id: 'b' })]);
  await assert.rejects(() => runEval(deps, baseOptions({ setPath: path })), (err: unknown) => {
    assert.ok(err instanceof GatewayError);
    assert.equal(err.kind, 'auth');
    return true;
  });
});

test('runEval：model 网关错误整轮中止并抛出', async () => {
  const deps = baseDeps({
    client: makeClient(() => {
      throw new GatewayError('model', 'model_not_found', { retryable: false, status: 400 });
    }),
  });
  await assert.rejects(() => runEval(deps, baseOptions()), (err: unknown) => {
    assert.ok(err instanceof GatewayError);
    assert.equal(err.kind, 'model');
    return true;
  });
});

test('runEval：模型输出不是合法 JSON → 该条 gateway-error，不中断', async () => {
  const deps = baseDeps({ client: makeClient(() => completion('这不是 JSON')) });
  const result = await runEval(deps, baseOptions());
  assert.equal(result.exitCode, 0);
  assert.equal(result.report.samples[0]?.status, 'gateway-error');
  assert.equal(result.report.samples[0]?.parsed, null);
  assert.equal(result.report.samples[0]?.modelOutputRaw, '这不是 JSON', '原文要留下来供人复核');
});

test('runEval：裁定 30 的三个字段真的进了裁判 prompt（symbolKind / lineRange / terms）', async () => {
  // 录制输出带一个术语，才能验证 terms 被渲染；字段内容本身不影响断言。
  const withTerms = JSON.stringify({
    what: '把两个整数相加，返回它们的结果。',
    why: '调用方需要求和时直接调用它，不必自己写加法逻辑。',
    terms: ['Add'],
  });
  const deps = baseDeps({ client: makeClient(() => completion(withTerms)) });
  await runEval(deps, baseOptions());

  const judgeOp = (deps.judgeClient as unknown as FakeClient).options[0];
  assert.ok(judgeOp !== undefined);
  const user = judgeOp.messages.find((message) => message.role === 'user')?.content ?? '';
  // ① symbolKind：来自 findSymbolAt 的 kindTag，渲染在「符号种类」处。
  assert.match(user, /function/, 'kindTag 必须出现在裁判 prompt 里，不能退化成「样本未提供」');
  assert.equal(user.includes('（样本未提供）'), false);
  // ② lineRange：来自 findSymbolAt 的 startLine/endLine（本例 2–6，共 5 行）。
  assert.match(user, /L2–L6（共 5 行）/);
  // ③ terms：来自 parseLayerOutput 的 terms，以 `terms: ` 行追加。
  assert.match(user, /terms: Add/);
});

test('runEval：可注入 extractSymbol；返回 null 时记 symbol-not-found', async () => {
  let invoked = 0;
  const deps = baseDeps({
    extractSymbol: (() => {
      invoked += 1;
      return null;
    }) as unknown as RunEvalDeps['extractSymbol'],
  });
  const result = await runEval(deps, baseOptions());

  assert.equal(invoked, 1, '注入的 extractSymbol 必须被调用（否则它就只是个摆设参数）');
  assert.equal(result.report.samples[0]?.status, 'symbol-not-found');
  // 实现里 `symbol` 也为 null：两条失败路径（定位不到 / 抽取返回 null）共用同一个
  // `notFoundResult()`，状态枚举里也没有更贴切的档。这条断言把这个「已知的粗粒度
  // 合并」固定下来——将来若给 `symbol-not-found` 加子原因，会先在这里失败。
  assert.equal(result.report.samples[0]?.symbol, null);
  assert.equal((deps.client as unknown as FakeClient).calls, 0);
});

test('runEval：checkRules 收到未截断原文（parseLayerOutput 会截断，不能拿它喂规则）', async () => {
  /**
   * 突变 F 的产物：我把 `rawFields` 换成 `parsed.fields`（截断后的），45 条测试全绿。
   * 原因是我所有用例的输出都远短于字段上限，`parseLayerOutput` 的截断从未发生。
   *
   * 这条用例让截断**必然发生**：L1 的 `what` 上限 60 字（`FIELD_CHAR_LIMITS`），
   * 给 80 个汉字。于是：
   *   - `parseLayerOutput` 截成 59 字 + `…`（共 60），`truncatedFields = ['what']`；
   *   - 正确实现用未截断的 80 字喂 `checkRules` → schema 检查报「超长 80 > 60」→ 不过；
   *   - 突变 F 用截断后的 60 字 → schema 检查看到 60 ≤ 60 → 通过，`ruleCheck.pass`
   *     就变 true 了。
   * 所以断言 `ruleCheck.pass === false` + `parsed.fields.what` 以 `…` 结尾，两条一起
   * 才能区分「规则用的是原文」和「规则用的是截断结果」。
   */
  const longOutput = JSON.stringify({ what: '甲'.repeat(80), why: '它把两数相加并返回结果。' });
  const deps = baseDeps({ client: makeClient(() => completion(longOutput)) });
  const result = await runEval(deps, baseOptions());

  const sample = result.report.samples[0];
  assert.ok(sample !== undefined);
  assert.ok(sample.parsed !== null);
  // 交裁判的那份是截断后的（60 字，含省略号）。
  const what = sample.parsed.fields['what'] ?? '';
  assert.equal(what.length, 60);
  assert.equal(what.endsWith('…'), true);
  // 规则检查看到的是未截断的 → schema 判「超长」，整体不过。
  assert.ok(sample.ruleCheck !== null);
  assert.equal(sample.ruleCheck.pass, false, '截断后的字段会让 schema 检查漏判超长');
  const schemaCheck = sample.ruleCheck.checks.find((check) => check.name === CHECK_NAMES.schema);
  assert.ok(schemaCheck !== undefined);
  assert.match(schemaCheck.detail, /超长：80 > 60/);
});

test('runEval：规则未通过 → status=rule-failed，但仍会跑裁判', async () => {
  const deps = baseDeps({ client: makeClient(() => completion(MISSING_MENTION_OUTPUT)) });
  const result = await runEval(deps, baseOptions());

  assert.equal(result.exitCode, 0);
  const sample = result.report.samples[0];
  assert.ok(sample !== undefined);
  assert.equal(sample.status, 'rule-failed');
  assert.equal(sample.finalScores !== null, true, '规则失败不影响裁判给分（报告要同时看到两边）');
});

test('runEval：judgeMode=double 时每次样本两次裁判，取各维度最小值', async () => {
  const replies = [
    '{"accuracy":5,"friendly":5,"reason":"宽松"}',
    '{"accuracy":2,"friendly":3,"reason":"严格"}',
  ];
  const deps = baseDeps({
    judgeClient: makeClient((_opts, index) => completion(replies[index] ?? replies[0] ?? '')),
  });
  const result = await runEval(deps, baseOptions({ judgeMode: 'double' }));

  const sample = result.report.samples[0];
  assert.ok(sample !== undefined);
  assert.equal(sample.judgeCalls.length, 2);
  assert.deepEqual(
    { accuracy: sample.finalScores?.accuracy, friendly: sample.finalScores?.friendly, risk: sample.finalScores?.risk },
    { accuracy: 2, friendly: 3, risk: null },
  );
  assert.equal(sample.judgeReason, '严格', '理由取总分最低那次');
  assert.equal(result.report.calls, 3, '1 解释 + 2 裁判');
});

// ---------------------------------------------------------------------------
// 四、--rules-only：零网关调用（裁定 35 / DoD「调用 0 次」）
// ---------------------------------------------------------------------------

test('--rules-only：checkRules 真跑了，status 按真实结果记，calls === 0', async () => {
  const path = writeDataset([
    sampleLine({ id: 'pass', modelOutput: GOOD_L1_OUTPUT }),
    sampleLine({ id: 'fail', modelOutput: MISSING_MENTION_OUTPUT }),
  ]);
  const deps = baseDeps();
  const result = await runEval(deps, baseOptions({ setPath: path, rulesOnly: true }));

  assert.equal(result.exitCode, 0);
  assert.equal(result.report.calls, 0, 'DoD：调用 0 次');
  assert.equal((deps.client as unknown as FakeClient).calls, 0, '解释客户端一次都不能被调用');
  assert.equal((deps.judgeClient as unknown as FakeClient).calls, 0, '裁判客户端一次都不能被调用');

  const [first, second] = result.report.samples;
  assert.ok(first !== undefined && second !== undefined);
  assert.equal(first.status, 'ok');
  assert.ok(first.ruleCheck !== null);
  assert.equal(first.ruleCheck.pass, true);
  assert.equal(second.status, 'rule-failed', '缺 mustMention 必须报失败，不许说 ok');
  assert.ok(second.ruleCheck !== null);
  assert.equal(second.ruleCheck.pass, false);
  assert.equal(second.judgeCalls.length, 0);

  assert.equal(result.report.aggregates.rulePassRate, 0.5, '规则通过率不是 null——规则真的跑了');
  const breakdown = result.report.aggregates.ruleBreakdown;
  assert.equal(breakdown[CHECK_NAMES.schema], 2, '两项 schema 均通过');
  assert.equal(breakdown[CHECK_NAMES.mustMention], 1, '只有一条命中 mustMention');
});

test('--rules-only：数据集缺 modelOutput → 读数据集阶段就抛，message 带样本 id', async () => {
  const path = writeDataset([
    sampleLine({ id: 'has-output', modelOutput: GOOD_L1_OUTPUT }),
    sampleLine({ id: 'no-output' }),
  ]);
  const deps = baseDeps();
  await assert.rejects(
    () => runEval(deps, baseOptions({ setPath: path, rulesOnly: true })),
    (err: unknown) => {
      assert.ok(err instanceof EvalDatasetError);
      assert.match(err.detail, /--rules-only 无法执行/);
      assert.match(err.detail, /no-output/, '必须点名是哪条样本缺字段');
      return true;
    },
  );
  assert.equal((deps.client as unknown as FakeClient).calls, 0, '拒绝执行时一次请求都不许发');
});

test('--rules-only：loadDataset 的 requireModelOutput 与 runEval 同口径', () => {
  const path = writeDataset([sampleLine({ id: 'no-output' })]);
  assert.equal(loadDataset(path).length, 1, '不带选项时 modelOutput 可缺省');
  assert.throws(() => loadDataset(path, { requireModelOutput: true }), (err: unknown) => {
    assert.ok(err instanceof EvalDatasetError);
    assert.match(err.detail, /no-output/);
    return true;
  });
});

test('--rules-only：modelOutput 不可解析 → rule-failed 而不是 ok', async () => {
  const path = writeDataset([sampleLine({ modelOutput: '{"what":"只有一半"' })]);
  const result = await runEval(baseDeps(), baseOptions({ setPath: path, rulesOnly: true }));

  const sample = result.report.samples[0];
  assert.ok(sample !== undefined);
  assert.equal(sample.status, 'rule-failed', '把「输出畸形」记成 ok 就是裁定 35 的缺陷 2');
  assert.equal(sample.ruleCheck, null);
  assert.equal(sample.modelOutputRaw, '{"what":"只有一半"');
  assert.equal(result.report.calls, 0);
});

// ---------------------------------------------------------------------------
// 五、三条中止路径（契约 §5.3：退出码 2）
// ---------------------------------------------------------------------------

test('中止：callCap 命中 → aborted=call-budget-exceeded、写报告、exitCode=2', async () => {
  const path = writeDataset([
    sampleLine({ id: 'a' }),
    sampleLine({ id: 'b' }),
    sampleLine({ id: 'c' }),
  ]);
  // callCap=2：第一条样本就吃掉 2 次调用（1 解释 + 1 裁判），第二条之前就停。
  const result = await runEval(baseDeps(), baseOptions({ setPath: path, callCap: 2 }));

  assert.equal(result.exitCode, 2);
  assert.equal(result.report.calls, 2);
  assert.equal(result.report.aborted?.reason, 'call-budget-exceeded');
  assert.equal(result.report.aborted?.atSampleId, 'a');
  assert.equal(result.report.samples.length, 1, '第二条不再跑');
  assert.equal(result.mdPath.length > 0, true, '中止也要写报告');
});

test('中止：墙钟超限（样本末尾的检查）→ aborted.atSampleId=当前样本、exitCode=2', async () => {
  /**
   * 时钟为什么必须靠 `intervalMs` 推进（指挥官 2026-11-27 定位的根因）：
   * 假时钟的 `sleep()` **只在** `RateLimiter.acquire()` 里被调用，而 `acquire()`
   * 仅在 `intervalMs > 0` 时才 sleep。`intervalMs: 0` 时假时钟一动不动，
   * `now() - startedAt` 恒为 0，墙钟检查永真为假——这正是本条用例最初的写法跑绿
   * （其实是跑成 exitCode 0）的原因。所以这里必须给 `intervalMs` 一个非零值。
   *
   * 本例走的是**样本跑完后**那道检查（run.ts 循环末尾），`atSampleId` 是刚跑完的 `a`。
   */
  // 每次 sleep 推进 2000ms，上限 1500ms → 第一条样本内（解释后 acquire 裁判前）
  // 就过一次 2000ms，跑完 a 之后立刻超限。
  const clock = makeClock(2000);
  const deps = baseDeps({ now: clock.now, sleep: clock.sleep });
  const path = writeDataset([sampleLine({ id: 'a' }), sampleLine({ id: 'b' })]);
  const result = await runEval(
    deps,
    baseOptions({ setPath: path, wallClockCapMs: 1500, intervalMs: 1100 }),
  );

  assert.equal(result.exitCode, 2);
  assert.equal(result.report.aborted?.reason, 'wall-clock-timeout');
  assert.equal(result.report.aborted?.atSampleId, 'a');
  assert.equal(result.report.samples.length, 1, '第二条不再跑');
  assert.equal(result.mdPath.length > 0, true, '中止也要写报告');
});

test('中止：墙钟超限（循环顶部的检查）→ aborted.atSampleId=null、exitCode=2', async () => {
  /**
   * 想命中**循环顶部**那道墙钟检查（`run.ts` 里 `markAborted('wall-clock-timeout', null)`），
   * 必须让「样本跑完」到「下一条进循环」之间时钟继续走——而正常情况下走不了：
   * 末尾那道检查用的是同一个 `now()`，末尾没超，下一轮顶部也不会超。
   *
   * 唯一的缺口是 `continue`：`gateway-error` 分支推完结果直接 `continue`，
   * **跳过了末尾的 callCap / 墙钟复查**。所以这里让第一条样本的解释调用在抛错前
   * 把时钟推过上限，就能落到下一轮顶部的那道检查上（`atSampleId === null`）。
   */
  const clock = makeClock(0);
  const deps = baseDeps({
    now: clock.now,
    sleep: clock.sleep,
    client: makeClient(() => {
      clock.tick(5000); // 模拟一次很慢的网关往返
      throw new GatewayError('server', '502', { retryable: true, status: 502 });
    }),
  });
  const path = writeDataset([sampleLine({ id: 'a' }), sampleLine({ id: 'b' })]);
  const result = await runEval(deps, baseOptions({ setPath: path, wallClockCapMs: 1500 }));

  assert.equal(result.exitCode, 2);
  assert.equal(result.report.aborted?.reason, 'wall-clock-timeout');
  assert.equal(result.report.aborted?.atSampleId, null, '顶部检查不归属任何样本');
  assert.equal(result.report.samples.length, 1, 'a 的结果已记（gateway-error），b 不再跑');
  assert.equal(result.report.samples[0]?.status, 'gateway-error');
});

test('中止：signal 已取消 → aborted=user-abort、写报告、exitCode=2', async () => {
  const controller = new AbortController();
  controller.abort();
  const deps = baseDeps();
  const result = await runEval(
    deps,
    baseOptions({ signal: controller.signal, setPath: writeDataset([sampleLine()]) }),
  );

  assert.equal(result.exitCode, 2);
  assert.equal(result.report.aborted?.reason, 'user-abort');
  assert.equal(result.report.samples.length, 0, '一开始就取消 → 一条都不跑');
  assert.equal((deps.client as unknown as FakeClient).calls, 0);
  assert.equal(result.mdPath.length > 0, true, '中止也要写报告');
});

// ---------------------------------------------------------------------------
// 六、httpCalls 求和与 usage 累加（契约 §4.7）
// ---------------------------------------------------------------------------

test('runEval：Report.calls 是各次 httpCalls 之和（含 malformed 重试）', async () => {
  // 第一次裁判返回畸形（缺 reason），judgeSample 会重试一次 → httpCalls=2。
  const replies = ['{"accuracy":4,"friendly":5,"risk":3}', GOOD_JUDGE_JSON];
  const deps = baseDeps({
    judgeClient: makeClient((_opts, index) => completion(replies[index] ?? GOOD_JUDGE_JSON)),
  });
  const path = writeDataset([sampleLine({ id: 'a' }), sampleLine({ id: 'b' })]);
  const result = await runEval(deps, baseOptions({ setPath: path }));

  // a: 1 解释 + 2 裁判 = 3；b: 1 + 1 = 2；合计 5。
  assert.equal(result.report.calls, 5);
  assert.equal(result.report.samples[0]?.judgeCalls[0]?.httpCalls, 2);
  assert.equal(result.report.samples[1]?.judgeCalls[0]?.httpCalls, 1);
});

test('runEval：SampleResult.usage 按每次响应实际值累加（malformed 两次都算成本）', async () => {
  const replies = ['{"accuracy":4,"friendly":5,"risk":3}', GOOD_JUDGE_JSON];
  const deps = baseDeps({
    judgeClient: makeClient((_opts, index) => completion(replies[index] ?? GOOD_JUDGE_JSON)),
  });
  const result = await runEval(deps, baseOptions());

  const sample = result.report.samples[0];
  assert.ok(sample !== undefined);
  // 解释 1 次 + 裁判 2 次，每次 promptTokens=100 → 300。
  assert.equal(sample.usage.promptTokens, 300);
  assert.equal(sample.usage.completionTokens, 60);
});

// ---------------------------------------------------------------------------
// 七、限速（契约 §2.7 / §5.6）
// ---------------------------------------------------------------------------

test('runEval：每次请求前都过限速器（intervalMs>0 时 sleep 被调用）', async () => {
  const clock = makeClock(0);
  const deps = baseDeps({ now: clock.now, sleep: clock.sleep });
  const path = writeDataset([sampleLine({ id: 'a' }), sampleLine({ id: 'b' })]);
  await runEval(deps, baseOptions({ setPath: path, intervalMs: 1100 }));

  // 4 次请求（2 解释 + 2 裁判）。首次 acquire 不等待，其余 3 次都要补间隔——
  // 但可控时钟不动，所以每次 sleep 的时长都是完整的 1100ms。
  assert.equal(clock.sleeps.length, 3);
  assert.deepEqual(clock.sleeps, [1100, 1100, 1100]);
});

test('runEval：intervalMs=0 时完全不睡眠（单测不等待）', async () => {
  const clock = makeClock(0);
  const deps = baseDeps({ now: clock.now, sleep: clock.sleep });
  await runEval(deps, baseOptions({ intervalMs: 0 }));
  assert.equal(clock.sleeps.length, 0);
});

// ---------------------------------------------------------------------------
// 八、limit 与 gate（契约 §5.3 / §5.4）
// ---------------------------------------------------------------------------

test('runEval：limit 记录进 ReportConfig，且只跑前 N 条', async () => {
  const path = writeDataset([
    sampleLine({ id: 'a' }),
    sampleLine({ id: 'b' }),
    sampleLine({ id: 'c' }),
  ]);
  const result = await runEval(baseDeps(), baseOptions({ setPath: path, limit: 2 }));

  assert.equal(result.report.samples.length, 2);
  assert.equal(result.report.config.limit, 2);
  assert.equal(result.report.dataset.count, 3, '数据集条数记全量（sha256 覆盖整个文件）');
});

test('runEval：limit + gate 同时给 → gate.reasons 追加「仅供参考」', async () => {
  // 先跑一次拿基线，再带 limit 跑第二次。
  const path = writeDataset([sampleLine({ id: 'a' }), sampleLine({ id: 'b' })]);
  const first = await runEval(baseDeps(), baseOptions({ setPath: path }));
  const { buildBaseline } = await import('../../../eval/report.ts');
  const baselinePath = join(workspace, 'eval', 'baseline.json');
  writeFileSync(baselinePath, JSON.stringify(buildBaseline(first.report), null, 2), 'utf8');

  const second = await runEval(
    baseDeps(),
    baseOptions({ setPath: path, baselinePath, limit: 1 }),
  );

  assert.ok(second.gate !== null);
  assert.equal(
    second.gate.reasons.some((reason) => reason.includes('--limit')),
    true,
    '必须注明门禁结论仅供参考（契约 §5.3）',
  );
  assert.equal(second.gate.baselinePath, baselinePath, 'loadBaseline 登记的路径要带上');
});

test('runEval：门禁不通过 → exitCode=3（新增失败样本即可触发）', async () => {
  const path = writeDataset([sampleLine({ id: 'a' }), sampleLine({ id: 'b' })]);
  const first = await runEval(baseDeps(), baseOptions({ setPath: path }));
  const { buildBaseline } = await import('../../../eval/report.ts');
  const baselinePath = join(workspace, 'eval', 'baseline2.json');
  writeFileSync(baselinePath, JSON.stringify(buildBaseline(first.report), null, 2), 'utf8');

  // 第二轮让 b 的解释请求 500：b 从 ok 变 gateway-error → newFailures → passed=false。
  const deps = baseDeps({
    client: makeClient((_opts, index) => {
      if (index === 1) {
        throw new GatewayError('server', '500', { retryable: true, status: 500 });
      }
      return completion(GOOD_L1_OUTPUT);
    }),
  });
  const second = await runEval(deps, baseOptions({ setPath: path, baselinePath }));

  assert.ok(second.gate !== null);
  assert.equal(second.gate.passed, false);
  assert.equal(second.exitCode, 3);
});

test('runEval：基线文件不可用 → EvalDatasetError（不许静默跳过门禁）', async () => {
  await assert.rejects(
    () => runEval(baseDeps(), baseOptions({ baselinePath: join(workspace, 'nope-baseline.json') })),
    (err: unknown) => {
      assert.ok(err instanceof EvalDatasetError);
      assert.match(err.detail, /基线不可用/);
      return true;
    },
  );
});

// ---------------------------------------------------------------------------
// 九、dry-run（契约 §5.1：不碰网关、不写报告）
// ---------------------------------------------------------------------------

test('runEval：dryRun 零调用、零报告文件、exitCode=0', async () => {
  const deps = baseDeps();
  const outDir = freshOutDir();
  const result = await runEval(
    deps,
    baseOptions({ outDir, dryRun: true, setPath: writeDataset([sampleLine(), sampleLine({ id: 'b' })]) }),
  );

  assert.equal(result.exitCode, 0);
  assert.equal(result.jsonPath, '', 'dry-run 不写报告');
  assert.equal(result.mdPath, '');
  assert.equal((deps.client as unknown as FakeClient).calls, 0);
  assert.equal((deps.judgeClient as unknown as FakeClient).calls, 0);
  assert.equal(result.report.dataset.count, 2);

  // 目录里不应出现 report.json / report.md。
  const { existsSync } = await import('node:fs');
  assert.equal(existsSync(join(outDir, 'report.json')), false);
  assert.equal(existsSync(join(outDir, 'report.md')), false);
});

// ---------------------------------------------------------------------------
// 十、副本缺失是整轮错误（裁定 33 的连带：run.ts 不能假设副本永远正确）
// ---------------------------------------------------------------------------

test('runEval：副本文件缺失 → EvalDatasetError（不是裸 fs 错误）', async () => {
  const path = writeDataset([
    sampleLine({ id: 'a', file: 'eval/fixtures/samples/t5__missing.cpp' }),
  ]);
  await assert.rejects(() => runEval(baseDeps(), baseOptions({ setPath: path })), (err: unknown) => {
    assert.ok(err instanceof EvalDatasetError);
    assert.match(err.detail, /读不到/);
    return true;
  });
});

// ---------------------------------------------------------------------------
// 十一、EvalSample 的类型契约（编译期检查的运行时锚点）
// ---------------------------------------------------------------------------

test('EvalSample.modelOutput 是可选字段（裁定 35）', () => {
  const withOutput: EvalSample = {
    id: 'x',
    lang: 'cpp',
    file: SAMPLE_FILE,
    line: 2,
    column: 0,
    rangeHint: 'Add',
    tags: [],
    difficulty: 'easy',
    modelOutput: GOOD_L1_OUTPUT,
    expect: { mustMention: ['相加'], mustNotClaim: [], riskHints: [] },
    notes: null,
  };
  const withoutOutput: EvalSample = { ...withOutput };
  delete (withoutOutput as { modelOutput?: string }).modelOutput;
  assert.equal(withOutput.modelOutput, GOOD_L1_OUTPUT);
  assert.equal(withoutOutput.modelOutput, undefined);
});
