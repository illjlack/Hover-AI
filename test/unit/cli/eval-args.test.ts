/**
 * M2-T6：`src/cli.ts` 的 `eval` 参数解析单测。
 *
 * 只测纯函数 `parseArgs` 与 `resolveEvalDefaults`：零网络、零文件 IO
 * （`resolveEvalDefaults` 接收注入的 `Date`，因此也不读时钟）。
 *
 * 设计依据：`docs/notes/m2-contracts.md`
 * - §2.5（`EvalArgs` 结构 + 5 条改动要求）
 * - §5.1（完整参数表 + 「不提供的参数」）
 * - §5.2（默认分流：有 `--gate` → holdout，无 → dev）
 * - §5.3（退出码表；3 是 eval 独有）
 * - §5.5（`--json` 在 eval 下不支持）
 *
 * 与 `args.test.ts` 的关系：那份文件钉 explain 的既有行为，**本文件不改它**。
 * 这里另起一份，覆盖「explain 未被 eval 改动影响」的那几条断言（参数互不串味），
 * 两份文件各自独立，任一份失败都能定位到是哪一方的回归。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_JUDGE_MODEL,
  DEFAULT_SET_NO_GATE,
  DEFAULT_SET_WITH_GATE,
  EVAL_FIXED_OPTIONS,
  EVAL_USAGE,
  USAGE,
  buildRunEvalOptions,
  formatEvalDatasetError,
  isEvalDatasetError,
  parseArgs,
  resolveEvalDefaults,
} from '../../../src/cli.ts';
import type { EvalArgs } from '../../../src/cli.ts';
import { EvalDatasetError } from '../../../eval/run.ts';

/** 断言 errors 里至少一条包含 `needle`。 */
function assertHasError(argv: string[], needle: string): void {
  const parsed = parseArgs(argv);
  assert.ok(
    parsed.errors.some((e) => e.includes(needle)),
    `errors 应包含「${needle}」，实际：${JSON.stringify(parsed.errors)}`,
  );
}

/** 取 eval 参数；缺失时直接失败，避免后面用 `!` 断言掩盖「eval 字段没填」。 */
function evalArgsOf(argv: string[]): EvalArgs {
  const parsed = parseArgs(argv);
  assert.deepEqual(parsed.errors, [], `不该有解析错误：${JSON.stringify(parsed.errors)}`);
  assert.equal(parsed.command, 'eval');
  assert.ok(parsed.eval !== undefined, 'command 为 eval 时必须填上 eval 字段');
  return parsed.eval;
}

/** 一份「什么都没给」的 EvalArgs，用于 resolveEvalDefaults 的分支测试。 */
function bareEvalArgs(overrides: Partial<EvalArgs> = {}): EvalArgs {
  return {
    setPath: null,
    outDir: null,
    baselinePath: null,
    limit: null,
    layer: 'L1',
    judgeMode: 'single',
    rulesOnly: false,
    dryRun: false,
    model: undefined,
    judgeModel: DEFAULT_JUDGE_MODEL,
    workspace: process.cwd(),
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// 1. 子命令识别与 11 个参数各自的解析（契约 §5.1 的参数表逐行）
// ---------------------------------------------------------------------------

test('eval 子命令被识别，且默认值符合 §5.1（layer L1 / judge single / 裁判 qwen3.8-flash）', () => {
  const args = evalArgsOf(['eval']);
  assert.equal(args.setPath, null, '--set 未给应保持 null，默认值由 resolveEvalDefaults 填');
  assert.equal(args.outDir, null, '--out 未给应保持 null');
  assert.equal(args.baselinePath, null, '--gate 未给应为 null');
  assert.equal(args.limit, null);
  assert.equal(args.layer, 'L1');
  assert.equal(args.judgeMode, 'single');
  assert.equal(args.rulesOnly, false);
  assert.equal(args.dryRun, false);
  assert.equal(args.model, undefined);
  assert.equal(args.judgeModel, DEFAULT_JUDGE_MODEL);
  assert.equal(args.workspace, process.cwd());
});

test('--set / --out / --gate 各自取到值', () => {
  const args = evalArgsOf(['eval', '--set', 'a.jsonl', '--out', 'runs/x', '--gate', 'b.json']);
  assert.equal(args.setPath, 'a.jsonl');
  assert.equal(args.outDir, 'runs/x');
  assert.equal(args.baselinePath, 'b.json');
});

test('--limit 取正整数', () => {
  assert.equal(evalArgsOf(['eval', '--limit', '10']).limit, 10);
  // 大数仍是安全整数。
  assert.equal(evalArgsOf(['eval', '--limit', '1000']).limit, 1000);
});

test('--layer L0 生效；--layer L2 报「M1 只支持」（与 explain 同一口径）', () => {
  assert.equal(evalArgsOf(['eval', '--layer', 'L0']).layer, 'L0');
  assertHasError(['eval', '--layer', 'L2'], 'M1 只支持');
});

test('--judge double / single 生效；其他值报错', () => {
  assert.equal(evalArgsOf(['eval', '--judge', 'double']).judgeMode, 'double');
  assert.equal(evalArgsOf(['eval', '--judge', 'single']).judgeMode, 'single');
  assertHasError(['eval', '--judge', 'triple'], '--judge 只支持 single / double');
});

test('--rules-only / --dry-run 开关置 true', () => {
  const args = evalArgsOf(['eval', '--rules-only', '--dry-run']);
  assert.equal(args.rulesOnly, true);
  assert.equal(args.dryRun, true);
});

test('--model 与 --judge-model 分别落到解释模型与裁判模型', () => {
  const args = evalArgsOf(['eval', '--model', 'deepseek-v4.1-flash', '--judge-model', 'kimi-k2.7-code']);
  assert.equal(args.model, 'deepseek-v4.1-flash');
  assert.equal(args.judgeModel, 'kimi-k2.7-code', '--judge-model 必须覆盖默认的 qwen3.8-flash');
});

test('--workspace 取到值', () => {
  assert.equal(evalArgsOf(['eval', '--workspace', '/tmp/ws']).workspace, '/tmp/ws');
});

test('-h / --help 在 eval 下打 eval 自己的帮助（helpTopic=eval）', () => {
  const parsed = parseArgs(['eval', '--help']);
  assert.equal(parsed.command, 'help');
  assert.equal(parsed.helpTopic, 'eval', 'eval --help 应标成 eval 帮助，而不是总帮助');
  assert.deepEqual(parsed.errors, []);
  // 反过来：explain --help 不能被污染。
  assert.equal(parseArgs(['explain', '--help']).helpTopic, undefined);
});

// ---------------------------------------------------------------------------
// 2. 默认分流（契约 §5.2，最容易写反的一条）
// ---------------------------------------------------------------------------

test('无 --gate → 默认 --set 是 dev 集', () => {
  const resolved = resolveEvalDefaults(bareEvalArgs());
  assert.equal(resolved.setPath, DEFAULT_SET_NO_GATE);
  assert.equal(resolved.setPath, 'eval/sets/v1.dev.jsonl');
  assert.equal(resolved.baselinePath, null);
});

test('有 --gate → 默认 --set 是 holdout 集（门禁是里程碑动作）', () => {
  const resolved = resolveEvalDefaults(bareEvalArgs({ baselinePath: 'eval/baselines/v1.json' }));
  assert.equal(resolved.setPath, DEFAULT_SET_WITH_GATE);
  assert.equal(resolved.setPath, 'eval/sets/v1.holdout.jsonl');
  assert.equal(resolved.baselinePath, 'eval/baselines/v1.json');
});

test('显式 --set 优先于默认分流（有无 --gate 都不改用户给的值）', () => {
  assert.equal(
    resolveEvalDefaults(bareEvalArgs({ setPath: 'custom.jsonl' })).setPath,
    'custom.jsonl',
  );
  assert.equal(
    resolveEvalDefaults(bareEvalArgs({ setPath: 'custom.jsonl', baselinePath: 'b.json' })).setPath,
    'custom.jsonl',
  );
});

test('--out 缺省为 eval/runs/<YYYYMMDD-HHMMSS>，按本地时间、补零', () => {
  // 用固定 Date 注入，避免读真实时钟让断言随运行时刻漂移。
  // 2026-11-27 18:30:12（本地时间）→ 20261127-183012。
  const fixed = new Date(2026, 10, 27, 18, 30, 12);
  const resolved = resolveEvalDefaults(bareEvalArgs(), fixed);
  assert.equal(resolved.outDir, 'eval/runs/20261127-183012');
});

test('--out 缺省时分秒补零（1 月 2 日 3:04:05）', () => {
  const fixed = new Date(2026, 0, 2, 3, 4, 5);
  assert.equal(resolveEvalDefaults(bareEvalArgs(), fixed).outDir, 'eval/runs/20260102-030405');
});

test('显式 --out 不被默认值覆盖', () => {
  assert.equal(
    resolveEvalDefaults(bareEvalArgs({ outDir: 'eval/runs/manual' }), new Date(2026, 0, 1)).outDir,
    'eval/runs/manual',
  );
});

// ---------------------------------------------------------------------------
// 3. 不提供的参数与不支持的开关（§5.1 末段 / §5.5）
// ---------------------------------------------------------------------------

test('--json 在 eval 下必须报错，不能静默忽略（§5.5）', () => {
  assertHasError(['eval', '--json'], 'eval 不支持 --json');
});

test('--concurrency 在 eval 下报「不提供」并说明固定 1 个在途', () => {
  assertHasError(['eval', '--concurrency', '4'], '--concurrency 不提供');
});

test('--interval 在 eval 下报「不提供」并说明固定 1100ms', () => {
  assertHasError(['eval', '--interval', '200'], '--interval 不提供');
});

test('--limit 非法值一律报「必须是正整数」：0 / 负数 / 小数 / 非数字', () => {
  for (const bad of ['0', '-1', '1.5', 'abc', '']) {
    assertHasError(['eval', '--limit', bad], '--limit 必须是正整数');
  }
});

test('--set / --out / --gate 的取值不能被静默丢弃（缺值要报错）', () => {
  assertHasError(['eval', '--set', '--gate', 'b.json'], '参数 --set 缺少取值');
});

// ---------------------------------------------------------------------------
// 4. 参数不串味：eval 专属参数出现在 explain / models 下要报错
// ---------------------------------------------------------------------------

test('eval 专属参数出现在 explain 下 → 报「explain 不支持 eval 专用的选项」', () => {
  // 逐个验证 §5.1 的每个 eval 专属参数，防止只测一个而漏掉别的。
  for (const flag of ['--set', '--out', '--gate', '--limit', '--judge', '--judge-model', '--rules-only']) {
    assertHasError(['explain', 'a.cpp:1', flag, 'x'], 'explain 不支持 eval 专用的选项');
  }
});

test('eval 专属参数出现在 models 下 → 报「models 不支持 eval 专用的选项」', () => {
  assertHasError(['models', '--set', 'a.jsonl'], 'models 不支持 eval 专用的选项');
});

test('explain 专属参数出现在 eval 下 → 报「eval 不支持仅用于 explain 的选项」', () => {
  // --symbol / --file / --max-tokens / --stats / --no-cache 都是 explain 专属。
  for (const flag of ['--symbol', '--file', '--max-tokens', '--stats', '--no-cache']) {
    assertHasError(['eval', flag, 'x'], 'eval 不支持仅用于 explain 的选项');
  }
});

test('共享参数（--layer / --dry-run / --model / --workspace）在 eval 下不报「仅用于 explain」', () => {
  // 这四个 explain 也登记过，但 eval 明确支持契约 §5.1 里的同名参数，必须放行。
  const args = evalArgsOf(['eval', '--layer', 'L0', '--dry-run', '--model', 'm', '--workspace', '/w']);
  assert.equal(args.layer, 'L0');
  assert.equal(args.dryRun, true);
  assert.equal(args.model, 'm');
  assert.equal(args.workspace, '/w');
});

test('eval 不接受位置参数（数据集只能用 --set）', () => {
  assertHasError(['eval', 'v1.dev.jsonl'], 'eval 不接受位置参数');
});

test('未知命令的提示里列出了 eval', () => {
  assertHasError(['bogus'], 'explain / models / eval');
});

// ---------------------------------------------------------------------------
// 5. explain 的既有行为不变（独立复写 args.test.ts 的关键断言，不改原文件）
// ---------------------------------------------------------------------------

test('explain 位置形式仍解析为 position 目标', () => {
  const parsed = parseArgs(['explain', 'a.cpp:12']);
  assert.deepEqual(parsed.errors, []);
  assert.equal(parsed.command, 'explain');
  assert.deepEqual(parsed.target, { kind: 'position', file: 'a.cpp', line: 12, column: 0 });
  assert.equal(parsed.eval, undefined, 'explain 不该带 eval 字段');
});

test('explain --symbol --file 仍解析为 symbol 目标；只给 --symbol 仍报缺 --file', () => {
  assert.deepEqual(parseArgs(['explain', '--symbol', 'Foo', '--file', 'a.cpp']).target, {
    kind: 'symbol',
    name: 'Foo',
    file: 'a.cpp',
  });
  assertHasError(['explain', '--symbol', 'Foo'], '--file');
});

test('explain 未知 flag 仍报「未知参数」；--layer L2 仍报「M1 只支持」', () => {
  assertHasError(['explain', 'a.cpp:1', '--bogus'], '未知参数');
  assertHasError(['explain', 'a.cpp:1', '--layer', 'L2'], 'M1 只支持');
});

test('explain 的 --json / --stats / --dry-run / --no-cache 仍为 true，且 command 不变', () => {
  const parsed = parseArgs(['explain', 'a.cpp:1', '--json', '--stats', '--dry-run', '--no-cache']);
  assert.deepEqual(parsed.errors, []);
  assert.equal(parsed.command, 'explain');
  assert.equal(parsed.json, true);
  assert.equal(parsed.stats, true);
  assert.equal(parsed.dryRun, true);
  assert.equal(parsed.noCache, true);
});

test('无参数仍走 help，且不是 eval 帮助', () => {
  const parsed = parseArgs([]);
  assert.equal(parsed.command, 'help');
  assert.equal(parsed.helpTopic, undefined);
  assert.deepEqual(parsed.errors, []);
});

// ---------------------------------------------------------------------------
// 6. 帮助文本
// ---------------------------------------------------------------------------

test('EVAL_USAGE 覆盖 §5.1 的 11 个参数与三项「不提供」', () => {
  for (const flag of [
    '--set', '--out', '--gate', '--limit', '--layer', '--judge',
    '--rules-only', '--dry-run', '--model', '--judge-model', '--workspace',
  ]) {
    assert.ok(EVAL_USAGE.includes(flag), `eval 帮助应列出 ${flag}`);
  }
  assert.ok(EVAL_USAGE.includes('--json'), '应说明 --json 不提供');
  assert.ok(EVAL_USAGE.includes('--concurrency'), '应说明 --concurrency 不提供');
  assert.ok(EVAL_USAGE.includes('--interval'), '应说明 --interval 不提供');
});

test('EVAL_USAGE 写清默认分流（有 --gate → holdout，无 → dev）与退出码 3', () => {
  assert.ok(EVAL_USAGE.includes(DEFAULT_SET_WITH_GATE), '应写出 holdout 默认路径');
  assert.ok(EVAL_USAGE.includes(DEFAULT_SET_NO_GATE), '应写出 dev 默认路径');
  assert.ok(EVAL_USAGE.includes('3 门禁不通过'), '应说明退出码 3');
  assert.ok(EVAL_USAGE.includes('只有 eval 会返回 3'), '应说明 3 是 eval 独有');
});

test('eval 帮助与 explain 帮助是两份文本，互不混入对方的专属参数', () => {
  // explain 帮助里不该出现 eval 的 --set / --gate（否则用户会以为 explain 也支持）。
  assert.ok(!USAGE.includes('--set'), 'explain 帮助不该出现 --set');
  assert.ok(!USAGE.includes('--gate'), 'explain 帮助不该出现 --gate');
  // eval 帮助里不该把 explain 的 --symbol 写成自己的选项。
  assert.ok(!EVAL_USAGE.includes('--symbol'), 'eval 帮助不该出现 --symbol');
});

// ---------------------------------------------------------------------------
// 7. CLI 交给 runEval 的 options（§2.4 字段 + 裁定 34 的「基线只透传路径」）
//
// 退出码 0/1/2/3 是 `run.ts` 算的，CLI 只 `return result.exitCode`（不重映射）；
// 这一节钉住的是 CLI **输入侧**不变量：它不许把基线读成对象、不许暴露并发/间隔旋钮。
// ---------------------------------------------------------------------------

test('buildRunEvalOptions: --gate 只透传路径字符串，不读基线文件（裁定 34 第 2 条）', () => {
  const args = bareEvalArgs({ baselinePath: 'eval/baselines/v1.json' });
  const resolved = resolveEvalDefaults(args);
  const options = buildRunEvalOptions(args, resolved, '/repo');
  // 必须是字符串原样传递；若哪天有人在这里 JSON.parse，这条断言会因类型不符而失败。
  assert.equal(typeof options.baselinePath, 'string');
  assert.equal(options.baselinePath, 'eval/baselines/v1.json');
});

test('buildRunEvalOptions: 未给 --gate / --limit 时这两个键整个不出现', () => {
  const args = bareEvalArgs();
  const options = buildRunEvalOptions(args, resolveEvalDefaults(args), '/repo');
  assert.ok(!('baselinePath' in options), '未给 --gate 时不该出现 baselinePath 键');
  assert.ok(!('limit' in options), '未给 --limit 时不该出现 limit 键');
});

test('buildRunEvalOptions: --limit 与 --gate 同时给都保留（§5.3 允许，run.ts 追加提示）', () => {
  const args = bareEvalArgs({ limit: 10, baselinePath: 'b.json' });
  const options = buildRunEvalOptions(args, resolveEvalDefaults(args), '/repo');
  assert.equal(options.limit, 10);
  assert.equal(options.baselinePath, 'b.json');
});

test('buildRunEvalOptions: 固定口径 1100ms / 500 次 / 900000ms，不随参数变化', () => {
  assert.equal(EVAL_FIXED_OPTIONS.intervalMs, 1100);
  assert.equal(EVAL_FIXED_OPTIONS.callCap, 500);
  assert.equal(EVAL_FIXED_OPTIONS.wallClockCapMs, 900_000);
  const options = buildRunEvalOptions(bareEvalArgs(), resolveEvalDefaults(bareEvalArgs()), '/repo');
  assert.equal(options.intervalMs, 1100);
  assert.equal(options.callCap, 500);
  assert.equal(options.wallClockCapMs, 900_000);
});

test('buildRunEvalOptions: rulesOnly / dryRun / judgeMode / layer 原样透传', () => {
  const args = bareEvalArgs({ rulesOnly: true, dryRun: true, judgeMode: 'double', layer: 'L0' });
  const options = buildRunEvalOptions(args, resolveEvalDefaults(args), '/repo');
  assert.equal(options.rulesOnly, true);
  assert.equal(options.dryRun, true);
  assert.equal(options.judgeMode, 'double');
  assert.equal(options.layer, 'L0');
});

test('buildRunEvalOptions: workspaceRoot 取 --workspace 的解析结果', () => {
  const args = bareEvalArgs({ workspace: '/some/ws' });
  assert.equal(buildRunEvalOptions(args, resolveEvalDefaults(args), '/some/ws').workspaceRoot, '/some/ws');
});

// ---------------------------------------------------------------------------
// 8. 退出码 1 的 CLI 侧映射（2 / 3 由 run.ts 算，CLI 只透传 exitCode）
//
// 契约 §5.3：1 = 用户错误（参数 / 数据集 / 副本 / 凭据）；2 = 网关或中止；
// 3 = 门禁不通过。CLI 能自己决定码值的只有 1：它在 `catch` 里把
// `EvalDatasetError` 翻成 1。2 与 3 来自 `RunEvalResult.exitCode`，CLI 直接
// `return result.exitCode`（第 7 节已钉住 options 透传，这里钉住 1 的判定）。
// ---------------------------------------------------------------------------

test('isEvalDatasetError: 真类（instanceof）被识别 → 映射 exit 1', () => {
  assert.equal(isEvalDatasetError(new EvalDatasetError('第 3 行不是合法 JSON')), true);
});

test('isEvalDatasetError: 跨 bundle 的同名类（仅 name 相同）也被识别 → 兜底为 exit 1', () => {
  // 模拟 esbuild 打两份模块：`instanceof` 失效，但 name 相同。
  const foreign = new Error('数据集为空');
  foreign.name = 'EvalDatasetError';
  assert.equal(isEvalDatasetError(foreign), true);
});

test('isEvalDatasetError: 普通 Error 不被误判（保持走 reportFatalError → exit 1 但文案不同）', () => {
  assert.equal(isEvalDatasetError(new Error('boom')), false);
  assert.equal(isEvalDatasetError('字符串错误'), false);
  assert.equal(isEvalDatasetError(undefined), false);
});

test('formatEvalDatasetError: 剥掉上游遗留的「EvalDatasetError：」前缀，避免双前缀', () => {
  // 上游已不拼前缀；这条覆盖「历史调用点 / 外部构造的 message」那种情况。
  assert.equal(
    formatEvalDatasetError('EvalDatasetError：本轮有 judge-failed，不可建基线'),
    '数据集或参数错误：本轮有 judge-failed，不可建基线',
  );
});

test('formatEvalDatasetError: 没有前缀时原样拼一次', () => {
  assert.equal(
    formatEvalDatasetError('数据集文件读不到：x.jsonl（ENOENT）'),
    '数据集或参数错误：数据集文件读不到：x.jsonl（ENOENT）',
  );
});

// ---------------------------------------------------------------------------
// 9. `--rules-only` 缺 modelOutput → exit 1（裁定 35）
//
// 这是**端到端**用例（唯一一条走 `main()` 的），因为它要证明的正是「CLI 的
// catch 把 run.ts 抛的 EvalDatasetError 翻成 1」这条真实接线，而不是孤立地测
// 一个纯函数。为了不依赖开发机凭据与网络，测试临时设置环境变量指向一个必然
// 连不上的地址——本用例在**任何请求发出之前**就因数据集不合格退出，所以不联网。
//
// 使用一条结构完整的合成样本，省略 modelOutput，单独覆盖缺少这个字段的路径。
// ---------------------------------------------------------------------------

test('--rules-only + 数据集缺 modelOutput → exit 1，且是「数据集或参数错误」而非崩溃', async () => {
  const { main } = await import('../../../src/cli.ts');
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');

  const sample = {
    id: 'missing-model-output',
    lang: 'cpp',
    file: 'eval/fixtures/samples/example.cpp',
    line: 1,
    column: 0,
    rangeHint: 'Add',
    tags: [],
    difficulty: 'easy',
    expect: { mustMention: ['相加'], mustNotClaim: [], riskHints: [] },
    notes: null,
  };

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hover-ai-eval-args-'));
  const setPath = path.join(tmpDir, 'missing-model-output.jsonl');
  fs.writeFileSync(setPath, `${JSON.stringify(sample)}\n`, 'utf8');

  const savedBase = process.env['ANTHROPIC_BASE_URL'];
  const savedToken = process.env['ANTHROPIC_AUTH_TOKEN'];
  const errLines: string[] = [];
  const realError = console.error;
  const realLog = console.log;
  console.error = (...args: unknown[]) => {
    errLines.push(args.map(String).join(' '));
  };
  console.log = () => {};

  try {
    // 只用来让 resolveCredentials 通过；此地址不会被访问（见上方说明）。
    process.env['ANTHROPIC_BASE_URL'] = 'http://127.0.0.1:9';
    process.env['ANTHROPIC_AUTH_TOKEN'] = 'test-token-not-real';

    const code = await main([
      'eval',
      '--rules-only',
      '--set',
      setPath,
      '--out',
      path.join(tmpDir, 'out'),
    ]);

    assert.equal(code, 1, `缺 modelOutput 时必须是 exit 1，实际 ${code}；stderr=${errLines.join('|')}`);
    const stderr = errLines.join('\n');
    assert.ok(stderr.includes('数据集或参数错误'), `应走 EvalDatasetError 分支：${stderr}`);
    assert.ok(stderr.includes('modelOutput'), `错误应点明缺的字段：${stderr}`);
    assert.ok(stderr.includes('--rules-only'), `错误应点明是哪个模式：${stderr}`);
    // 不能出现「意外错误」——那说明掉进了 reportFatalError 的兜底分支。
    assert.ok(!stderr.includes('意外错误'), `不该退化成意外错误：${stderr}`);
    // 也不能带双前缀（上游已不拼前缀，CLI 的剥离对干净 message 是 no-op）。
    assert.ok(!stderr.includes('EvalDatasetError：'), `不该出现类名前缀：${stderr}`);
  } finally {
    console.error = realError;
    console.log = realLog;
    if (savedBase === undefined) delete process.env['ANTHROPIC_BASE_URL'];
    else process.env['ANTHROPIC_BASE_URL'] = savedBase;
    if (savedToken === undefined) delete process.env['ANTHROPIC_AUTH_TOKEN'];
    else process.env['ANTHROPIC_AUTH_TOKEN'] = savedToken;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
