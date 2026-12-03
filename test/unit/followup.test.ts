/**
 * `src/core/followup.ts`（追问执行器）的单元测试。
 *
 * 测试原则与 `explain-deep.test.ts` 同源：**不发真实网络请求、不启动 tree-sitter**。
 * - 网关通过 `deps.complete` 函数注入（`FollowupComplete`），假桩记录入参、按用例
 *   决定返回还是抛错——本文件**没有**任何 `as unknown as` 强转；
 * - `deps.config` 复用真实的 `DEFAULT_CONFIG`（纯数据）；
 * - `deps.logger` 是记录调用的内存 logger。
 *
 * 覆盖点（每条都对应一个会静默出错的失败模式）：
 * 1. 正常回答 → `ok`，答案进结果，且请求参数是 L4 / JSON 模式 / 带 signal；
 * 2. 超长回答 → 截断，**断言整段文本（含提示）字符数 ≤ 上限**；
 * 3. 网关抛错 → `failed` 且消息为中文、不含原始错误文本；
 * 4. 已 abort → 走失败路径且**一次网关都不调**；
 * 5. 跑题提问 → `off-topic`，不调网关；
 * 6. 历史轮次真的进了 prompt（断言假桩收到的 user 消息含上一轮问题）；
 * 7. 回答里的 `command:` 链接 / HTML 标签按 `sanitizeModelText` 口径清洗。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  FOLLOWUP_ANSWER_CHAR_LIMIT,
  FOLLOWUP_PROMPT_VERSION,
  FOLLOWUP_TRUNCATION_NOTE,
  runFollowup,
} from '../../src/core/followup.ts';
import type {
  FollowupDeps,
  FollowupInput,
  FollowupSymbolInput,
} from '../../src/core/followup.ts';
import { DEFAULT_CONFIG } from '../../src/core/config.ts';
import { GatewayError } from '../../src/core/llm/errors.ts';
import type { CompleteOptions, CompletionResult } from '../../src/core/llm/client.ts';
import type { Logger, LogLevel } from '../../src/core/log.ts';
import { buildExplainSystem } from '../../src/core/prompt/project-profile.ts';
import { buildFollowupPrompt } from '../../src/core/prompt/followup.ts';

// ── 测试替身 ─────────────────────────────────────────────────────────────

/** 一份字段齐全的符号输入。 */
function makeSymbol(overrides: Partial<FollowupSymbolInput> = {}): FollowupSymbolInput {
  return {
    name: 'ConsumeFrozenSurfaceBuffers',
    kind: 'method',
    relPath: 'rosen/modules/render_service/core/pipeline/main_thread/rs_main_thread.cpp',
    line: 268,
    languageId: 'cpp',
    signature: 'bool RSMainThread::ConsumeFrozenSurfaceBuffers()',
    codeBody: '{ return SetAvailableBufferCount(0); }',
    l0: '它把冻结期间新到的帧原地丢掉。',
    l1Titles: ['负责什么', '为什么这样'],
    ...overrides,
  };
}

/** 一次追问的输入；`question` 默认为一句与符号相关的中文（不会判跑题）。 */
function makeInput(overrides: Partial<FollowupInput> = {}): FollowupInput {
  return {
    symbol: makeSymbol(),
    question: '这个函数为什么先把可用帧数清零再返回？',
    history: [],
    ...overrides,
  };
}

/** 记录所有调用的内存 logger（与 `explain-deep.test.ts` 同口径）。 */
interface RecordingLogger extends Logger {
  calls: { level: LogLevel; event: string; fields?: Record<string, unknown> }[];
}

function makeLogger(): RecordingLogger {
  const calls: RecordingLogger['calls'] = [];
  const record =
    (level: LogLevel) =>
    (event: string, fields?: Record<string, unknown>) => {
      calls.push({ level, event, ...(fields !== undefined ? { fields } : {}) });
    };
  return { calls, debug: record('debug'), info: record('info'), warn: record('warn'), error: record('error') };
}

/** 一个合法的 `CompletionResult`。 */
function makeResult(text: string, overrides: Partial<CompletionResult> = {}): CompletionResult {
  return {
    text,
    usage: { promptTokens: 100, completionTokens: 20, cachedTokens: 40, reasoningTokens: 0 },
    responseModel: 'deepseek-v4-1-flash-261017',
    latencyMs: 42,
    finishReason: 'stop',
    upstreamMs: null,
    ...overrides,
  };
}

/** L4 的合法输出（只含 `answer` 一个字段）。 */
function answerJson(answer: string): string {
  return JSON.stringify({ answer, terms: [] });
}

/** 记录入参的假网关。`reply` 由用例决定返回什么或抛什么。 */
interface SpyGateway {
  calls: CompleteOptions[];
  complete: (options: CompleteOptions) => Promise<CompletionResult>;
}

function makeGateway(
  reply: (options: CompleteOptions) => Promise<CompletionResult> = async () => makeResult(answerJson('先清零是因为冻结期新帧必须就地丢掉。')),
): SpyGateway {
  const calls: CompleteOptions[] = [];
  return {
    calls,
    complete: (options) => {
      calls.push(options);
      return reply(options);
    },
  };
}

/** 组装 deps。默认用一个永远成功的假网关；需要检查调用次数的用例自己传。 */
function makeDeps(gateway: SpyGateway = makeGateway(), logger: RecordingLogger = makeLogger()): FollowupDeps {
  return { complete: gateway.complete, logger, config: DEFAULT_CONFIG };
}

// ── 用例 ────────────────────────────────────────────────────────────────

test('1. 正常回答 → ok，答案进结果，请求按 L4 / JSON 发出', async () => {
  const gateway = makeGateway();
  const result = await runFollowup(makeInput(), makeDeps(gateway));

  assert.equal(result.kind, 'ok');
  assert.equal(result.kind === 'ok' ? result.answer : '', '先清零是因为冻结期新帧必须就地丢掉。');
  assert.equal(gateway.calls.length, 1, '成功路径必须恰好调用一次网关');

  const call = gateway.calls[0];
  assert.ok(call !== undefined);
  assert.equal(call.layerId, 'L4', '追问按 L4 注入 max_tokens（01 §2.0）');
  assert.equal(call.jsonMode, true, 'L4 模板要求只输出 JSON');
  assert.deepEqual(
    call.messages.map((m) => m.role),
    ['system', 'user'],
    'system 与 user 各一条，符号与历史只能在 user 里',
  );
});

test('2. 默认追问复用通用解释的 system 前缀', async () => {
  const gateway = makeGateway();
  await runFollowup(makeInput(), makeDeps(gateway));

  const system = gateway.calls[0]?.messages[0]?.content ?? '';
  assert.equal(system, buildExplainSystem());
  // 符号上下文绝不能进 system（03 §4.4：符号变一次，前缀缓存就全不命中）。
  assert.ok(!system.includes('ConsumeFrozenSurfaceBuffers'), 'system 不得含符号名');
  assert.ok(!system.includes('rs_main_thread.cpp'), 'system 不得含文件路径');
});

test('3. 超长回答 → 截断，整段字符数 ≤ 上限，且带中文省略提示', async () => {
  const longAnswer = '汉'.repeat(FOLLOWUP_ANSWER_CHAR_LIMIT + 200);
  const gateway = makeGateway(async () => makeResult(answerJson(longAnswer)));

  const result = await runFollowup(makeInput(), makeDeps(gateway));

  assert.equal(result.kind, 'ok');
  const answer = result.kind === 'ok' ? result.answer : '';
  // 按码点数，而不是字符串 .length：回答里可能有代理对字符。
  assert.ok(
    Array.from(answer).length <= FOLLOWUP_ANSWER_CHAR_LIMIT,
    `截断后字符数必须 ≤ ${FOLLOWUP_ANSWER_CHAR_LIMIT}，实际 ${Array.from(answer).length}`,
  );
  assert.ok(answer.endsWith(FOLLOWUP_TRUNCATION_NOTE), '截断后必须带中文省略提示');
  assert.ok(answer.length > 0, '截断不能把回答变成一个空串');
});

test('4. 网关抛错 → failed，消息是中文且不含原始错误文本', async () => {
  const gateway = makeGateway(async () => {
    throw new Error('ECONNRESET at /home/user/src/core/llm/client.ts:220');
  });

  const result = await runFollowup(makeInput(), makeDeps(gateway));

  assert.equal(result.kind, 'failed');
  const message = result.kind === 'failed' ? result.message : '';
  assert.match(message, /[一-鿿]/, '失败消息必须是中文');
  assert.ok(!message.includes('ECONNRESET'), '不得透出原始英文错误');
  assert.ok(!message.includes('client.ts'), '不得透出文件路径 / 堆栈');
});

test('5. 网关抛 GatewayError → 用 toUserMessage 的中文', async () => {
  const gateway = makeGateway(async () => {
    throw new GatewayError('auth', 'Invalid token', { retryable: false, status: 401 });
  });

  const result = await runFollowup(makeInput(), makeDeps(gateway));

  assert.equal(result.kind, 'failed');
  assert.match(result.kind === 'failed' ? result.message : '', /令牌/);
});

test('6. 已 abort → failed（取消文案），且一次网关都不调用', async () => {
  const gateway = makeGateway();
  const controller = new AbortController();
  controller.abort();

  const result = await runFollowup(makeInput({ signal: controller.signal }), makeDeps(gateway));

  assert.equal(result.kind, 'failed');
  assert.match(result.kind === 'failed' ? result.message : '', /取消/);
  assert.equal(gateway.calls.length, 0, 'abort 必须在发请求之前拦住，假桩调用次数必须为 0');
});

test('7. 跑题提问 → off-topic，给中文引导话术且不调网关', async () => {
  const gateway = makeGateway();
  // 「今天天气」：无拉丁字符、不含符号名的任何词、4 个汉字 —— looksOffTopic 的三条同时满足。
  const result = await runFollowup(makeInput({ question: '今天天气' }), makeDeps(gateway));

  assert.equal(result.kind, 'off-topic');
  const answer = result.kind === 'off-topic' ? result.answer : '';
  assert.match(answer, /ConsumeFrozenSurfaceBuffers/, '话术必须点名当前符号，用户才能看出是不是误伤');
  assert.match(answer, /[一-鿿]/);
  assert.equal(gateway.calls.length, 0, '跑题不花网关调用');
});

test('8. 历史轮次确实进了 prompt（user 消息含上一轮问题）', async () => {
  const gateway = makeGateway();
  const previousQuestion = '它和 SetAvailableBufferCount 是什么关系？';
  await runFollowup(
    makeInput({
      question: '那第二个参数呢？',
      history: [{ question: previousQuestion, answer: '前者调用后者把数目写回零。' }],
    }),
    makeDeps(gateway),
  );

  const user = gateway.calls[0]?.messages[1]?.content ?? '';
  assert.ok(user.includes(previousQuestion), 'user 消息必须携带上一轮问题');
  assert.ok(user.includes('前者调用后者把数目写回零。'), 'user 消息必须携带上一轮回答');
  assert.ok(user.includes('那第二个参数呢？'), 'user 消息必须携带本轮问题');
});

test('9. 回答里的 command 链接与 HTML 标签按 sanitizeModelText 清洗', async () => {
  const gateway = makeGateway(async () =>
    makeResult(answerJson('详见[点我](command:workbench.action.terminal.sendSequence)与<b>粗体</b>。')),
  );

  const result = await runFollowup(makeInput(), makeDeps(gateway));

  assert.equal(result.kind, 'ok');
  const answer = result.kind === 'ok' ? result.answer : '';
  assert.ok(!answer.includes('command:'), 'command 链接必须退化成纯文字');
  assert.ok(answer.includes('点我'), '链接文字保留');
  assert.ok(!answer.includes('<b>'), 'HTML 标签必须被转义');
  assert.ok(answer.includes('&lt;b&gt;'), 'HTML 标签按 &lt; &gt; 转义');
});

test('10. signal 原样透传给网关（断连，而不是只让面板不等）', async () => {
  const gateway = makeGateway();
  const controller = new AbortController();
  await runFollowup(makeInput({ signal: controller.signal }), makeDeps(gateway));

  assert.equal(gateway.calls[0]?.signal, controller.signal, '同一个 signal 对象必须传到 complete');
});

test('11. 成功路径记一条 ok:true 的 llm.call，且不记回答全文', async () => {
  const logger = makeLogger();
  const gateway = makeGateway();
  await runFollowup(makeInput(), makeDeps(gateway, logger));

  const success = logger.calls.find((c) => c.level === 'info' && c.event === 'llm.call');
  assert.ok(success !== undefined, '成功必须记 info 级 llm.call');
  const fields = success?.fields ?? {};
  assert.equal(fields['ok'], true);
  assert.equal(fields['promptVersionLayer'], 'L4');
  assert.equal(fields['promptVersionValue'], FOLLOWUP_PROMPT_VERSION);
  assert.equal(fields['cacheKey'], null, 'L4 不落缓存，cacheKey 如实为 null');
  assert.equal('answer' in fields, false, '日志不得记录回答全文');
  assert.equal('user' in fields, false, '日志不得记录 prompt 全文');
});

test('12. 空问题 → failed（明确原因），不调网关', async () => {
  const gateway = makeGateway();
  const result = await runFollowup(makeInput({ question: '   ' }), makeDeps(gateway));

  assert.equal(result.kind, 'failed');
  assert.match(result.kind === 'failed' ? result.message : '', /问题为空/);
  assert.equal(gateway.calls.length, 0);
});

test('13. logger 自己抛错时，成功的追问仍返回 ok（日志是旁路）', async () => {
  const throwingLogger: Logger = {
    debug: () => { throw new Error('log boom'); },
    info: () => { throw new Error('log boom'); },
    warn: () => { throw new Error('log boom'); },
    error: () => { throw new Error('log boom'); },
  };
  const gateway = makeGateway();
  const result = await runFollowup(makeInput(), {
    complete: gateway.complete,
    logger: throwingLogger,
    config: DEFAULT_CONFIG,
  });

  assert.equal(result.kind, 'ok');
});

/* ------------------------------------------------------------------ */
/* 问题 4：当前符号与阅读历史必须是两件事                               */
/* ------------------------------------------------------------------ */

/**
 * 问题 4 的原形态：当前符号是 B，`trail` 的末项是 A，prompt 里却写着
 * 「路径的最后一项是当前符号」。修复后有三条可核对的事实：
 *
 * 1. 锚点段单独给出「当前符号 —— 符号名 / 位置」，模型不必从 JSON 串里猜；
 * 2. 历史段明确声明「都不是当前符号」；
 * 3. 若调用方真的把锚点误放进历史（symbolId 相同），该步被丢弃并计入
 *    `meta.droppedTrailStep`，不把矛盾交给模型。
 */
test('问题4：锚点段给出当前符号的名字与位置，历史段声明「都不是当前符号」', async () => {
  const gateway = makeGateway();
  const symbol = makeSymbol({
    symbolId: 'B',
    name: 'RSRenderNode::Update',
    relPath: 'rosen/modules/render_service/core/rs_render_node.cpp',
    line: 85,
    character: 7,
    from: '从关系图点进来',
  });
  await runFollowup(makeInput({
    symbol,
    trail: [
      { name: 'RSNode::SetVisible', relPath: 'rosen/modules/rs_node.cpp', line: 90 },
      { name: 'RSRenderNode::Prepare', relPath: 'rosen/modules/rs_render_node.cpp', line: 51 },
    ],
  }), makeDeps(gateway));

  const user = gateway.calls[0]?.messages.find((m) => m.role === 'user')?.content ?? '';
  assert.ok(user.includes('当前符号 —— 符号名：RSRenderNode::Update；位置：rosen/modules/render_service/core/rs_render_node.cpp:85:7'),
    `锚点段必须可核对（实际 prompt：\n${user}）`);
  assert.ok(user.includes('【阅读历史（都不是当前符号，从早到晚）】'));
  assert.ok(user.includes('RSNode::SetVisible — rosen/modules/rs_node.cpp:90'));
  assert.ok(!user.includes('最后一项'), '不得再断言历史末项是当前符号');
});

test('问题4：调用方把当前符号误放进历史时，该步被丢弃并计入 meta.droppedTrailStep', async () => {
  const gateway = makeGateway();
  const symbol = makeSymbol({ symbolId: 'B', name: 'Current' });
  const result = await runFollowup(makeInput({
    symbol,
    trail: [
      { name: 'Earlier', relPath: 'a/earlier.cpp', line: 10, symbolId: 'A' },
      { name: 'Current', relPath: 'a/current.cpp', line: 20, symbolId: 'B' },
    ],
  }), makeDeps(gateway));

  assert.equal(result.kind, 'ok');
  // `meta` 只在 prompt 组装层可见；执行器不透出它，所以这里直接调一次组装函数，
  // 用同一个输入核对计数（两条路径喂给 `buildFollowupPrompt` 的字段完全一致）。
  const parts = buildFollowupPrompt({
    systemPrefix: 's',
    symbol: {
      symbolId: 'B', name: 'Current', relPath: 'a/current.cpp', line: 20,
      signature: null, codeBody: null, l0: null, l1Titles: [], languageId: 'cpp',
    },
    history: [],
    question: '继续',
    promptVersion: 1,
    trail: [
      { name: 'Earlier', relPath: 'a/earlier.cpp', line: 10, symbolId: 'A' },
      { name: 'Current', relPath: 'a/current.cpp', line: 20, symbolId: 'B' },
    ],
  });
  assert.equal(parts.meta.droppedTrailStep, 1);
  assert.equal(parts.meta.trailSteps, 1);
  const user = gateway.calls[0]?.messages.find((m) => m.role === 'user')?.content ?? '';
  assert.ok(user.includes('Earlier'), '真正的历史步骤必须保留');
  assert.ok(!user.includes('Current — a/current.cpp:20'), '当前符号不能出现在历史段里');
});

test('问题4：trail 末项带 symbolId 且等于当前符号时，prompt 的「这里」仍指向锚点', async () => {
  // 与上一条互补：这里断言的是「模型读到的叙述」，而不是内部过滤。
  const gateway = makeGateway();
  await runFollowup(makeInput({
    symbol: makeSymbol({ symbolId: 'B', name: 'B' }),
    trail: [{ name: 'B', relPath: 'b.cpp', line: 1, symbolId: 'B' }],
  }), makeDeps(gateway));
  const user = gateway.calls[0]?.messages.find((m) => m.role === 'user')?.content ?? '';
  assert.ok(user.includes('【阅读历史（都不是当前符号，从早到晚）】') === false,
    '全部被过滤后不应留下空的阅读历史段');
  assert.ok(user.includes('以上只是背景') === false);
});
