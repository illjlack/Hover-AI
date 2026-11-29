/**
 * `eval/judge.ts` 的单元测试（契约：`docs/notes/m2-contracts.md` §2.2 / §4）。
 *
 * **零网络**：所有 `judgeSample` 用例都打到本地 `node:http` 服务器，手法与
 * `test/integration/client.fixture.test.ts` 相同——走真实的 `fetch` 路径、真实的
 * `LlmClient` 解析与错误分类，只是响应由本文件给出。不引入 mock 库，也不改源码。
 *
 * 覆盖策略：契约 §4.4 的五种解析失败**每种都有独立用例**（不是「一组坏输入」），
 * 因为它们的 `failureKind` 在报告里要分开统计，混在一起测就分不清是哪一步漏了。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer as httpCreateServer } from 'node:http';
import type { Server } from 'node:http';

import {
  JUDGE_PROMPT_VERSION,
  JUDGE_SYSTEM_PROMPT,
  JUDGE_SYSTEM_PROMPT_L0L1,
  JUDGE_USER_TEMPLATE,
  JUDGE_USER_TEMPLATE_L0L1,
  buildJudgePrompt,
  judgeLayerPrompt,
  judgePromptSha256,
  judgeSample,
  layerHasRiskDimension,
  parseJudgeOutput,
} from '../../../eval/judge.ts';
import type { JudgeInput } from '../../../eval/judge.ts';
import { LlmClient } from '../../../src/core/llm/client.ts';
import { makeConfig } from '../../../src/core/config.ts';
import type { EvalSample } from '../../../eval/types.ts';

// ---------------------------------------------------------------------------
// 本地回放服务器
// ---------------------------------------------------------------------------

/** 发出去的请求体里我们关心的字段（与 client.ts 的构造保持一致）。 */
interface RecordedBody {
  model?: string;
  messages?: { role?: string; content?: string }[];
  max_tokens?: number;
  temperature?: number;
  thinking?: { type?: string };
  stream?: boolean;
  response_format?: { type?: string };
}

interface RecordedRequest {
  path: string | undefined;
  body: RecordedBody | null;
}

interface ReplayServer {
  baseUrl: string;
  requests: RecordedRequest[];
  close: () => Promise<void>;
}

/** 一次要回放的响应：状态码 + 响应体对象。 */
interface Reply {
  status: number;
  body: unknown;
}

/** 一次成功响应：`content` 是模型输出的原文。 */
function okReply(content: string): Reply {
  return {
    status: 200,
    body: {
      model: 'qwen3.8-flash',
      choices: [{ message: { content }, finish_reason: 'stop' }],
      usage: {
        prompt_tokens: 1200,
        completion_tokens: 40,
        prompt_tokens_details: { cached_tokens: 0 },
        completion_tokens_details: { reasoning_tokens: 0 },
      },
    },
  };
}

/** 500 网关错误：`errors.ts` 会归成 `kind: 'server'`（可重试，但测试里 maxRetries=0）。 */
const SERVER_ERROR_REPLY: Reply = {
  status: 500,
  body: { error: { code: 'internal_error', message: 'Database error, please contact the administrator' } },
};

/**
 * 按顺序回放 `replies`；用完后重复最后一条（避免测试因多出一次请求而拿到空响应）。
 * 记录每次请求，供断言请求体。
 */
async function withServer(
  replies: readonly Reply[],
  fn: (srv: ReplayServer) => Promise<void>,
): Promise<void> {
  const requests: RecordedRequest[] = [];
  let index = 0;

  const server: Server = httpCreateServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      let body: RecordedBody | null = null;
      try {
        body = JSON.parse(text) as RecordedBody;
      } catch {
        body = null;
      }
      requests.push({ path: req.url, body });

      const reply = replies[Math.min(index, replies.length - 1)];
      index += 1;
      res.writeHead(reply?.status ?? 500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(reply?.body ?? {}));
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      resolve();
    });
  });

  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('回放服务器没有拿到 TCP 端口');
  }

  try {
    await fn({
      baseUrl: `http://127.0.0.1:${address.port}`,
      requests,
      close: async () => {
        server.closeIdleConnections();
        await new Promise<void>((resolve, reject) => {
          server.close((err) => {
            if (err) reject(err);
            else resolve();
          });
          server.closeAllConnections();
        });
      },
    });
  } finally {
    // 无论用例怎么结束都要关掉，否则 keep-alive 连接会让测试进程挂住。
    await new Promise<void>((resolve) => {
      if (!server.listening) {
        resolve();
        return;
      }
      server.closeIdleConnections();
      server.close(() => {
        resolve();
      });
      server.closeAllConnections();
    });
  }
}

/** 裁判客户端：`maxRetries: 0` 让 500 用例只发一次请求（重试本身在 client.ts 的单测范围）。 */
function makeJudgeClient(baseUrl: string, temperature = 0): LlmClient {
  return new LlmClient(
    makeConfig({ baseUrl, model: 'qwen3.8-flash', temperature, maxRetries: 0, timeoutMs: 5000 }),
    'judge-fixture-token',
  );
}

// ---------------------------------------------------------------------------
// 测试数据
// ---------------------------------------------------------------------------

const SAMPLE: EvalSample = {
  id: 'cpp-core-001',
  lang: 'cpp',
  file: 'eval/fixtures/samples/render_service.cpp',
  line: 12,
  column: 0,
  rangeHint: 'ConsumeFrozenSurfaceBuffers',
  tags: ['render_service', 'buffer'],
  difficulty: 'medium',
  expect: {
    mustMention: ['冻结表面'],
    mustNotClaim: [],
    riskHints: ['缓冲区在冻结期间不可复用'],
  },
  notes: null,
};

const SOURCE_EXCERPT = [
  '12→ void ConsumeFrozenSurfaceBuffers() {',
  '13→     RSB->ConsumeFrozenBuffers();',
  '14→ }',
].join('\n');

const INPUT: JudgeInput = {
  sample: SAMPLE,
  layer: 'L2',
  fields: { text: '它把冻结表面的缓冲区领走' },
  rawText: '{"text":"它把冻结表面的缓冲区领走"}',
  sourceExcerpt: SOURCE_EXCERPT,
};

/** L1 用的输入（两维，没 risk）。除 layer 外与 INPUT 相同。 */
const INPUT_L1: JudgeInput = { ...INPUT, layer: 'L1' };

/** 合法的裁判输出（三维版：L2/L3/L4）。 */
const GOOD_JSON = '{"accuracy":4,"friendly":5,"risk":3,"reason":"准确指出了快照与实时值不一致。"}';

/** 合法的裁判输出（两维版：L0/L1）。 */
const GOOD_JSON_2D = '{"accuracy":4,"friendly":5,"reason":"准确指出了快照与实时值不一致。"}';

/**
 * 解析辅助：`p3` = 按三维层（L2）解析，`p2` = 按两维层（L1）解析。
 * 让每条解析用例只表达「这一条输入 + 这一层」，不重复写层名字面量。
 */
function p3(raw: string) {
  return parseJudgeOutput(raw, 'L2');
}
function p2(raw: string) {
  return parseJudgeOutput(raw, 'L1');
}

// ---------------------------------------------------------------------------
// 一、prompt：固定、版本化、指纹
// ---------------------------------------------------------------------------

test('judge: prompt 版本常量是 judge-v2（按层分维度是一次尺子变更）', () => {
  assert.equal(JUDGE_PROMPT_VERSION, 'judge-v2');
});

test('judge: 三维 system prompt（L2/L3/L4）含契约 §4.3 要求的要点', () => {
  // 逐条按契约列出的要点断言——不是断言全文（全文改了也该允许，但要点不能少）。
  assert.match(JUDGE_SYSTEM_PROMPT, /accuracy/);
  assert.match(JUDGE_SYSTEM_PROMPT, /friendly/);
  assert.match(JUDGE_SYSTEM_PROMPT, /risk/);
  assert.match(JUDGE_SYSTEM_PROMPT, /逐条对照/, '必须要求与源码片段逐条对照');
  assert.match(JUDGE_SYSTEM_PROMPT, /零项目基础/, '角色是「零项目基础」的评审员');
  assert.match(JUDGE_SYSTEM_PROMPT, /不评判解释深度/, '不判解释深度（01 §7.3 ③）');
  assert.match(JUDGE_SYSTEM_PROMPT, /不是标准答案/, 'riskHints 只是参考');
  assert.match(JUDGE_SYSTEM_PROMPT, /每个键只出现一次/);
  assert.match(JUDGE_SYSTEM_PROMPT, /accuracyReason/, '必须显式禁止分维度理由键');
  assert.match(JUDGE_SYSTEM_PROMPT, /三个/, '三维版要求三个维度分');
});

test('judge: 两维 system prompt（L0/L1）不含 risk 判分锚点', () => {
  // 裁定 48：L0/L1 schema 无 risk 字段，裁判不打这一维。
  assert.match(JUDGE_SYSTEM_PROMPT_L0L1, /accuracy/);
  assert.match(JUDGE_SYSTEM_PROMPT_L0L1, /friendly/);
  assert.equal(/risk/i.test(JUDGE_SYSTEM_PROMPT_L0L1), false, 'L0/L1 system prompt 不得出现 risk 字样');
  assert.equal(JUDGE_SYSTEM_PROMPT_L0L1.includes('风险'), false, 'L0/L1 system prompt 不得出现「风险」锚点');
  assert.match(JUDGE_SYSTEM_PROMPT_L0L1, /逐条对照/);
  assert.match(JUDGE_SYSTEM_PROMPT_L0L1, /不评判解释深度/);
  assert.match(JUDGE_SYSTEM_PROMPT_L0L1, /两个/, '两维版要求两个维度分');
  assert.match(JUDGE_SYSTEM_PROMPT_L0L1, /每个键只出现一次/);
  // 明确豁免「没写使用约束」的扣分，避免裁判把 L0/L1 的结构限制误判成质量缺陷。
  assert.match(JUDGE_SYSTEM_PROMPT_L0L1, /不要因为解释没写这些而扣分/);
});

test('judge: 三维 user 模板含 risk_hints，两维 user 模板不含', () => {
  for (const name of [
    'symbol_name',
    'symbol_kind',
    'file_path',
    'line_range',
    'tags',
    'source_excerpt',
    'model_output',
    'risk_hints',
  ]) {
    assert.ok(JUDGE_USER_TEMPLATE.includes(`{{${name}}}`), `三维模板缺少占位符 {{${name}}}`);
  }
  for (const name of ['symbol_name', 'symbol_kind', 'file_path', 'line_range', 'tags', 'source_excerpt', 'model_output']) {
    assert.ok(JUDGE_USER_TEMPLATE_L0L1.includes(`{{${name}}}`), `两维模板缺少占位符 {{${name}}}`);
  }
  assert.equal(JUDGE_USER_TEMPLATE_L0L1.includes('{{risk_hints}}'), false, '两维模板不得注入风险参考');
  assert.equal(JUDGE_USER_TEMPLATE_L0L1.includes('risk'), false);
});

test('judge: judgeLayerPrompt 按层分派（L0/L1 两维，L2/L3/L4 三维）', () => {
  for (const layer of ['L0', 'L1'] as const) {
    const p = judgeLayerPrompt(layer);
    assert.equal(p.system, JUDGE_SYSTEM_PROMPT_L0L1, `${layer} 应用两维 system`);
    assert.equal(p.userTemplate, JUDGE_USER_TEMPLATE_L0L1, `${layer} 应用两维 user`);
    assert.equal(layerHasRiskDimension(layer), false, `${layer} 不适用 risk`);
  }
  for (const layer of ['L2', 'L3', 'L4'] as const) {
    const p = judgeLayerPrompt(layer);
    assert.equal(p.system, JUDGE_SYSTEM_PROMPT, `${layer} 应用三维 system`);
    assert.equal(p.userTemplate, JUDGE_USER_TEMPLATE, `${layer} 应用三维 user`);
    assert.equal(layerHasRiskDimension(layer), true, `${layer} 适用 risk`);
  }
});

test('judge: judgePromptSha256 是两套模板按固定顺序拼接的 sha256，且缓存一致', async () => {
  const { createHash } = await import('node:crypto');
  const expected = createHash('sha256')
    .update(
      JUDGE_SYSTEM_PROMPT + JUDGE_USER_TEMPLATE + JUDGE_SYSTEM_PROMPT_L0L1 + JUDGE_USER_TEMPLATE_L0L1,
      'utf8',
    )
    .digest('hex');

  const first = judgePromptSha256();
  const second = judgePromptSha256();
  assert.equal(first, expected);
  assert.match(first, /^[0-9a-f]{64}$/);
  assert.equal(second, first, '同一个进程内应缓存，两次调用返回同一个值');
});

test('judge: buildJudgePrompt（L2）用三维 system，填充全部占位符并写入 riskHints', () => {
  const { system, user } = buildJudgePrompt(INPUT);

  assert.equal(system, JUDGE_SYSTEM_PROMPT, 'L2 的 system 段必须是三维常量原文');
  assert.equal(/\{\{[a-z_]+\}\}/.test(user), false, `仍有未填充的占位符：${user}`);
  assert.ok(user.includes('ConsumeFrozenSurfaceBuffers'), '应写入符号名');
  assert.ok(user.includes('eval/fixtures/samples/render_service.cpp'), '应写入文件路径');
  assert.ok(user.includes('render_service、buffer'), 'tags 用顿号连接');
  assert.ok(user.includes('缓冲区在冻结期间不可复用'), '应写入 riskHints');
  assert.ok(user.includes('RSB->ConsumeFrozenBuffers();'), '应带源码片段');
});

test('judge: buildJudgePrompt（L1）用两维 system，且不注入 riskHints 段', () => {
  const { system, user } = buildJudgePrompt(INPUT_L1);

  assert.equal(system, JUDGE_SYSTEM_PROMPT_L0L1, 'L1 的 system 段必须是两维常量原文');
  assert.equal(/\{\{[a-z_]+\}\}/.test(user), false, `仍有未填充的占位符：${user}`);
  assert.equal(user.includes('缓冲区在冻结期间不可复用'), false, 'L1 不得注入 riskHints');
  assert.equal(user.includes('风险参考'), false, 'L1 不得出现「风险参考」段');
  assert.equal(/risk/i.test(user), false, `L1 user 段不得出现 risk：${user}`);
  // 其余上下文照常渲染。
  assert.ok(user.includes('ConsumeFrozenSurfaceBuffers'));
  assert.ok(user.includes('RSB->ConsumeFrozenBuffers();'));
});

test('judge: fields 非 null 时按字段名：值渲染；为 null 时放 rawText', () => {
  const withFields = buildJudgePrompt({
    ...INPUT,
    fields: { what: '领走缓冲区', why: '因为要复用表面' },
    rawText: 'RAW-TEXT-SHOULD-NOT-APPEAR',
  });
  assert.ok(withFields.user.includes('what：领走缓冲区'));
  assert.ok(withFields.user.includes('why：因为要复用表面'));
  assert.equal(withFields.user.includes('RAW-TEXT-SHOULD-NOT-APPEAR'), false, '有 fields 时不该再放 rawText');

  const withoutFields = buildJudgePrompt({ ...INPUT, fields: null, rawText: 'RAW-TEXT-FALLBACK' });
  assert.ok(withoutFields.user.includes('RAW-TEXT-FALLBACK'));
});

test('judge: buildJudgePrompt 是纯函数，同输入两次结果逐字相同', () => {
  assert.deepEqual(buildJudgePrompt(INPUT), buildJudgePrompt(INPUT));
});

// ---------------------------------------------------------------------------
// 二、可选上下文：symbolKind / lineRange / terms（有值、无值各一条）
// ---------------------------------------------------------------------------

test('judge: symbolKind 有值时渲染进「符号种类」行', () => {
  const { user } = buildJudgePrompt({ ...INPUT, symbolKind: 'method' });
  assert.ok(user.includes('符号种类：method'), `应渲染 method，实际：${user}`);
  // 本用例的样本有 rangeHint、有 tags、有 riskHints，所以「未提供」一个都不该出现。
  assert.equal(user.includes('（样本未提供）'), false, '所有上下文齐全时不该有「未提供」占位');
});

test('judge: symbolKind 无值时渲染「（样本未提供）」，且不出现 undefined/null', () => {
  const { user } = buildJudgePrompt(INPUT);
  assert.ok(user.includes('符号种类：（样本未提供）'));
  assert.equal(user.includes('undefined'), false, '缺省字段不得漏出 undefined');
  assert.equal(/\bnull\b/.test(user), false, '缺省字段不得漏出 null');
});

test('judge: lineRange 有值时渲染 L{start}–L{end}（共 N 行）', () => {
  const { user } = buildJudgePrompt({ ...INPUT, lineRange: { startLine: 12, endLine: 20 } });
  assert.ok(user.includes('行范围：L12–L20（共 9 行）'), `行范围渲染不对：${user}`);
});

test('judge: lineRange 无值时退回「样本第 N 行」，且不出现 undefined/null/NaN', () => {
  const { user } = buildJudgePrompt(INPUT);
  assert.ok(user.includes(`行范围：样本第 ${SAMPLE.line} 行`));
  assert.equal(user.includes('undefined'), false);
  assert.equal(/\bnull\b/.test(user), false);
  assert.equal(user.includes('NaN'), false, '无 lineRange 时不能算出 NaN 行数');
});

test('judge: terms 有值时附在解释正文末尾（逗号分隔）', () => {
  const { user } = buildJudgePrompt({ ...INPUT, terms: ['surface', 'freeze'] });
  assert.ok(user.includes('terms: surface, freeze'), `terms 渲染不对：${user}`);
  // 必须紧跟在字段行之后，而不是挤到别的段落里。
  assert.ok(user.includes('text：它把冻结表面的缓冲区领走\nterms: surface, freeze'));
});

test('judge: terms 无值或为空数组时整行省略，不留 terms: [] 噪音', () => {
  for (const terms of [undefined, []] as (string[] | undefined)[]) {
    const { user } = buildJudgePrompt({ ...INPUT, terms });
    assert.equal(user.includes('terms:'), false, `terms=${JSON.stringify(terms)} 时不该出现 terms 行`);
    assert.equal(user.includes('undefined'), false);
    assert.equal(/\bnull\b/.test(user), false);
  }
  // 纯空白项同样视为没有可用术语。
  const blank = buildJudgePrompt({ ...INPUT, terms: ['  ', ''] });
  assert.equal(blank.user.includes('terms:'), false);
});

test('judge: 超过 200 行的源码片段折叠成前 120 + 后 80，并存省略行数', () => {
  const lines = Array.from({ length: 300 }, (_, i) => `${i + 1}→ line${i + 1}`);
  const { user } = buildJudgePrompt({ ...INPUT, sourceExcerpt: lines.join('\n') });

  assert.ok(user.includes('1→ line1'), '前 120 行应保留');
  assert.ok(user.includes('120→ line120'));
  assert.equal(user.includes('121→ line121'), false, '中间部分应被折叠');
  assert.ok(user.includes('…（省略 100 行）…'), '省略行数 = 300 - 120 - 80');
  assert.ok(user.includes('300→ line300'), '后 80 行应保留');
});

test('judge: 恰好 200 行不折叠', () => {
  const lines = Array.from({ length: 200 }, (_, i) => `${i + 1}→ line${i + 1}`);
  const { user } = buildJudgePrompt({ ...INPUT, sourceExcerpt: lines.join('\n') });
  assert.equal(user.includes('省略'), false);
  assert.ok(user.includes('200→ line200'));
});

// ---------------------------------------------------------------------------
// 二、解析：合法与五种失败（每种独立用例）
// ---------------------------------------------------------------------------

test('judge 解析：合法输出 → ok，分数与理由原样返回', () => {
  const result = p3(GOOD_JSON);
  assert.deepEqual(result, {
    ok: true,
    scores: {
      accuracy: 4,
      friendly: 5,
      risk: 3,
      reason: '准确指出了快照与实时值不一致。',
    },
  });
});

test('judge 解析：带 ```json 围栏的合法输出也接受（与 schema.ts 同口径）', () => {
  const result = p3('```json\n' + GOOD_JSON + '\n```');
  assert.equal(result.ok, true);
});

test('judge 解析：bad-json —— 不是合法 JSON', () => {
  const result = p3('{"accuracy":4,"friendly":5,');
  assert.deepEqual(result, { ok: false, failureKind: 'bad-json' });
});

test('judge 解析：bad-json —— 多一个键（探针实测的 accuracyReason）', () => {
  const raw =
    '{"accuracy":5,"friendly":5,"risk":5,"reason":"好。","accuracyReason":"","riskReason":"x"}';
  assert.deepEqual(p3(raw), { ok: false, failureKind: 'bad-json' });
});

test('judge 解析：bad-json —— 少一个键', () => {
  assert.deepEqual(p3('{"accuracy":4,"friendly":5,"risk":3}'), {
    ok: false,
    failureKind: 'bad-json',
  });
});

test('judge 解析：duplicate-key —— 顶层同名键重复（JSON.parse 会静默取后者）', () => {
  // 关键：这段 JSON 对 JSON.parse 完全合法，不自己扫就发现不了。
  const raw = '{"accuracy":5,"accuracy":1,"friendly":5,"risk":5,"reason":"好。"}';
  assert.equal(JSON.parse(raw).accuracy, 1, '前提：JSON.parse 取最后一个值');
  assert.deepEqual(p3(raw), { ok: false, failureKind: 'duplicate-key' });
});

test('judge 解析：duplicate-key —— 探针实测的完整坏输出形态', () => {
  const raw =
    '{"accuracy":5,"friendly":5,"risk":5,"reason":"好。","accuracyReason":"","accuracyReason":"空"}';
  assert.deepEqual(p3(raw), { ok: false, failureKind: 'duplicate-key' });
});

test('judge 解析：duplicate-key 检测不误伤字符串值里的 "x": 字面量', () => {
  const raw =
    '{"accuracy":4,"friendly":4,"risk":4,"reason":"它在 \\"accuracy\\": 键里有重复，但这是字符串。"}';
  assert.equal(p3(raw).ok, true);
});

test('judge 解析：嵌套对象里的同名键不算重复（只查深度 1）', () => {
  const raw = '{"accuracy":4,"friendly":4,"risk":4,"reason":"好。","extra":{"accuracy":1,"accuracy":2}}';
  // 键集合不匹配 → bad-json，但绝不是 duplicate-key。
  assert.deepEqual(p3(raw), { ok: false, failureKind: 'bad-json' });
});

test('judge 解析：out-of-range —— 0 分', () => {
  const raw = '{"accuracy":0,"friendly":5,"risk":3,"reason":"好。"}';
  assert.deepEqual(p3(raw), { ok: false, failureKind: 'out-of-range' });
});

test('judge 解析：out-of-range —— 6 分', () => {
  const raw = '{"accuracy":4,"friendly":5,"risk":6,"reason":"好。"}';
  assert.deepEqual(p3(raw), { ok: false, failureKind: 'out-of-range' });
});

test('judge 解析：out-of-range —— 字符串 "4" 不隐式转换', () => {
  const raw = '{"accuracy":"4","friendly":5,"risk":3,"reason":"好。"}';
  assert.deepEqual(p3(raw), { ok: false, failureKind: 'out-of-range' });
});

test('judge 解析：out-of-range —— 小数 4.5 不是整数', () => {
  const raw = '{"accuracy":4.5,"friendly":5,"risk":3,"reason":"好。"}';
  assert.deepEqual(p3(raw), { ok: false, failureKind: 'out-of-range' });
});

test('judge 解析：empty-reason —— 空串', () => {
  const raw = '{"accuracy":4,"friendly":5,"risk":3,"reason":""}';
  assert.deepEqual(p3(raw), { ok: false, failureKind: 'empty-reason' });
});

test('judge 解析：empty-reason —— 纯空白', () => {
  const raw = '{"accuracy":4,"friendly":5,"risk":3,"reason":"   \\n "}';
  assert.deepEqual(p3(raw), { ok: false, failureKind: 'empty-reason' });
});

test('judge 解析：empty-reason —— reason 不是字符串', () => {
  assert.deepEqual(p3('{"accuracy":4,"friendly":5,"risk":3,"reason":null}'), {
    ok: false,
    failureKind: 'empty-reason',
  });
});

test('judge 解析：not-object —— 顶层是数组', () => {
  assert.deepEqual(p3('[4,5,3,"好。"]'), { ok: false, failureKind: 'not-object' });
});

test('judge 解析：not-object —— 顶层是数字', () => {
  assert.deepEqual(p3('4'), { ok: false, failureKind: 'not-object' });
});

test('judge 解析：not-object —— 顶层是字符串', () => {
  assert.deepEqual(p3('"not an object"'), { ok: false, failureKind: 'not-object' });
});

test('judge 解析：任何输入都不抛错', () => {
  for (const raw of ['', '{', 'null', 'undefined', '\u0000', '{"a":}']) {
    assert.doesNotThrow(() => p2(raw), `输入 ${JSON.stringify(raw)} 抛错了（L1）`);
    assert.doesNotThrow(() => p3(raw), `输入 ${JSON.stringify(raw)} 抛错了（L2）`);
  }
});

// ---------------------------------------------------------------------------
// 二·b、按层分维度（裁定 48）：L0/L1 两维、L2/L3/L4 三维
// ---------------------------------------------------------------------------

test('judge 解析（L1）：合法的两维输出 → ok，risk 为 null（不适用）', () => {
  assert.deepEqual(p2(GOOD_JSON_2D), {
    ok: true,
    scores: {
      accuracy: 4,
      friendly: 5,
      risk: null,
      reason: '准确指出了快照与实时值不一致。',
    },
  });
});

test('judge 解析（L0）：与 L1 同一套两维规则', () => {
  const result = parseJudgeOutput(GOOD_JSON_2D, 'L0');
  assert.equal(result.ok, true);
  assert.equal(result.ok && result.scores.risk, null);
});

test('judge 解析（L1）：多给了 risk 键 → bad-json（模型未守本次 schema）', () => {
  // L0/L1 不该打 risk，多出一个 risk 键说明模型没按两维 schema 输出，分数不可信。
  assert.deepEqual(p2(GOOD_JSON), { ok: false, failureKind: 'bad-json' });
});

test('judge 解析（L1）：少给 accuracy → bad-json（缺必需键）', () => {
  assert.deepEqual(p2('{"friendly":5,"reason":"好。"}'), { ok: false, failureKind: 'bad-json' });
});

test('judge 解析（L1）：缺 friendly → bad-json', () => {
  assert.deepEqual(p2('{"accuracy":4,"reason":"好。"}'), { ok: false, failureKind: 'bad-json' });
});

test('judge 解析（L1）：长度凑巧相等也不能混入 risk（少 friendly、多 risk）→ bad-json', () => {
  // 3 个键、长度与两维要求的 3 个相同，但集合是 {accuracy, risk, reason}。
  // 长度检查挡不住，必须靠「两维层出现 risk 键即拒」这一条。
  assert.deepEqual(p2('{"accuracy":4,"risk":3,"reason":"好。"}'), { ok: false, failureKind: 'bad-json' });
});

test('judge 解析（L1）：两维层的 out-of-range / empty-reason 仍各自成立', () => {
  assert.deepEqual(p2('{"accuracy":0,"friendly":5,"reason":"好。"}'), { ok: false, failureKind: 'out-of-range' });
  assert.deepEqual(p2('{"accuracy":"4","friendly":5,"reason":"好。"}'), { ok: false, failureKind: 'out-of-range' });
  assert.deepEqual(p2('{"accuracy":4,"friendly":5,"reason":""}'), { ok: false, failureKind: 'empty-reason' });
});

test('judge 解析（L1）：duplicate-key 在解析前就被拦下', () => {
  assert.deepEqual(p2('{"accuracy":4,"accuracy":5,"friendly":5,"reason":"好。"}'), {
    ok: false,
    failureKind: 'duplicate-key',
  });
});

test('judge 解析（L2）：两维输出（缺 risk）→ bad-json（三维层必须给 risk）', () => {
  assert.deepEqual(p3(GOOD_JSON_2D), { ok: false, failureKind: 'bad-json' });
});

// ---------------------------------------------------------------------------
// 三、judgeSample：请求参数与失败包装
// ---------------------------------------------------------------------------

test('judgeSample（L2）：请求体合规——max_tokens 默认 300、jsonMode、无 layerId、不传 temperature、三维 system', async () => {
  await withServer([okReply(GOOD_JSON)], async (srv) => {
    const result = await judgeSample(makeJudgeClient(srv.baseUrl, 0), INPUT);

    assert.equal(result.status, 'ok');
    assert.equal(result.failureKind, null);
    assert.deepEqual(result.scores, {
      accuracy: 4,
      friendly: 5,
      risk: 3,
      reason: '准确指出了快照与实时值不一致。',
    });
    assert.equal(result.httpCalls, 1);

    assert.equal(srv.requests.length, 1);
    const body = srv.requests[0]?.body;
    assert.ok(body, '请求体应是合法 JSON');
    assert.equal(body.max_tokens, 300, '裁判显式传 300，不走层表');
    assert.equal(body.model, 'qwen3.8-flash');
    assert.deepEqual(body.response_format, { type: 'json_object' }, '裁判必须开 jsonMode');
    assert.deepEqual(body.thinking, { type: 'disabled' }, '由 LlmClient 强制注入');
    assert.equal(body.stream, false);
    assert.equal(body.temperature, 0, 'temperature 来自裁判 client 的 config（0）');
    assert.equal(body.messages?.length, 2);
    assert.equal(body.messages?.[0]?.role, 'system');
    assert.equal(body.messages?.[0]?.content, JUDGE_SYSTEM_PROMPT);
    assert.equal(body.messages?.[1]?.role, 'user');
    // L2 注入风险参考。
    assert.ok(body.messages?.[1]?.content?.includes('缓冲区在冻结期间不可复用'), 'L2 user 段应含 riskHints');
  });
});

test('judgeSample（L1）：用两维 system，请求体仍 max_tokens 300 且无 layerId；risk 解析为 null', async () => {
  await withServer([okReply(GOOD_JSON_2D)], async (srv) => {
    const result = await judgeSample(makeJudgeClient(srv.baseUrl, 0), INPUT_L1);

    assert.equal(result.status, 'ok');
    assert.equal(result.scores?.risk, null, 'L1 不打 risk，解析结果是 null');
    assert.equal(result.scores?.accuracy, 4);

    const body = srv.requests[0]?.body;
    assert.ok(body);
    assert.equal(body.max_tokens, 300, 'L1 也不按层表封顶，仍显式 300');
    assert.equal(body.messages?.[0]?.content, JUDGE_SYSTEM_PROMPT_L0L1, 'L1 的 system 段是两维版');
    // judge.ts 从不传 layerId（否则会按层的 maxTokens 封顶）。
    assert.equal((body as { layerId?: unknown }).layerId, undefined, '请求体不得出现 layerId');
    // L1 user 段不含风险参考。
    assert.equal(body.messages?.[1]?.content?.includes('风险参考'), false);
  });
});

test('judgeSample：judge.ts 自己不改 temperature（跟随 client config）', async () => {
  await withServer([okReply(GOOD_JSON)], async (srv) => {
    // 故意用默认 0.2 的 client：请求体里出现 0.2 说明 judge.ts 没有硬塞自己的温度。
    await judgeSample(makeJudgeClient(srv.baseUrl, 0.2), INPUT);
    assert.equal(srv.requests[0]?.body?.temperature, 0.2);
  });
});

test('judgeSample：opts.maxTokens 覆盖默认 300', async () => {
  await withServer([okReply(GOOD_JSON)], async (srv) => {
    await judgeSample(makeJudgeClient(srv.baseUrl), INPUT, { maxTokens: 512 });
    assert.equal(srv.requests[0]?.body?.max_tokens, 512);
  });
});

test('judgeSample：raw 截断到 2000 字符，usage 原样带回', async () => {
  // 2000 字符以上的合法输出：在 reason 里塞长串（reason 非空即可）。
  const longReason = '啊'.repeat(2500);
  const longJson = `{"accuracy":4,"friendly":4,"risk":4,"reason":"${longReason}"}`;

  await withServer([okReply(longJson)], async (srv) => {
    const result = await judgeSample(makeJudgeClient(srv.baseUrl), INPUT);
    assert.equal(result.status, 'ok');
    assert.equal(result.raw.length, 2000, 'raw 必须截到 2000 字符');
    assert.equal(result.raw, longJson.slice(0, 2000));
    assert.deepEqual(result.usage, {
      promptTokens: 1200,
      completionTokens: 40,
      cachedTokens: 0,
      reasoningTokens: 0,
    });
    assert.ok(result.latencyMs >= 0);
  });
});

test('judgeSample：网关 500 → gateway-error（failureKind 取 GatewayError.kind），不再重试', async () => {
  await withServer([SERVER_ERROR_REPLY], async (srv) => {
    const result = await judgeSample(makeJudgeClient(srv.baseUrl), INPUT);

    assert.equal(result.status, 'gateway-error');
    assert.equal(result.scores, null);
    assert.equal(result.usage, null, '网关失败时 usage 为 null');
    assert.equal(result.failureKind, 'server', 'errors.ts 把 5xx 归为 server');
    assert.equal(result.httpCalls, 1, '网关失败不重试（client 内部已重试）');
    assert.equal(srv.requests.length, 1);
  });
});

test('judgeSample：malformed 重试 1 次，第二次合法 → ok，httpCalls 为 2', async () => {
  await withServer([okReply('not json at all'), okReply(GOOD_JSON)], async (srv) => {
    const result = await judgeSample(makeJudgeClient(srv.baseUrl), INPUT);

    assert.equal(result.status, 'ok');
    assert.equal(result.httpCalls, 2, '首次 + malformed 重试 1 次');
    assert.equal(srv.requests.length, 2);
    // 重试必须用同一个 prompt（同一把尺子）。
    assert.equal(srv.requests[0]?.body?.messages?.[1]?.content, srv.requests[1]?.body?.messages?.[1]?.content);
    // 两次调用的 usage 合并记录。
    assert.equal(result.usage?.promptTokens, 2400);
  });
});

test('judgeSample：两次都 malformed → status=malformed，httpCalls 为 2，保留最后一次 raw', async () => {
  await withServer([okReply('{"accuracy":9,"friendly":1,"risk":1,"reason":"x"}'), okReply('still bad')], async (srv) => {
    const result = await judgeSample(makeJudgeClient(srv.baseUrl), INPUT);

    assert.equal(result.status, 'malformed');
    assert.equal(result.scores, null);
    assert.equal(result.failureKind, 'bad-json', 'failureKind 取最后一次失败原因');
    assert.equal(result.httpCalls, 2);
    assert.equal(result.raw, 'still bad', 'raw 是最后一次的输出');
    assert.notEqual(result.usage, null, 'malformed 也保留了 usage');
    assert.equal(srv.requests.length, 2);
  });
});

test('judgeSample：重复键 → 走 malformed 重试，第二次合法即成功', async () => {
  const dup = '{"accuracy":5,"accuracy":1,"friendly":5,"risk":5,"reason":"好。"}';
  await withServer([okReply(dup), okReply(GOOD_JSON)], async (srv) => {
    const result = await judgeSample(makeJudgeClient(srv.baseUrl), INPUT);
    assert.equal(result.status, 'ok');
    assert.equal(result.httpCalls, 2);
    assert.equal(srv.requests.length, 2);
  });
});

test('judgeSample：client 缺失是编程错误，直接抛 TypeError', async () => {
  await assert.rejects(
    judgeSample(undefined as unknown as LlmClient, INPUT),
    (err: unknown) => {
      assert.ok(err instanceof TypeError);
      assert.match((err as Error).message, /LlmClient/);
      return true;
    },
  );
});

test('judgeSample：signal 已取消时一个请求都不发，返回 gateway-error/cancelled', async () => {
  await withServer([okReply(GOOD_JSON)], async (srv) => {
    const controller = new AbortController();
    controller.abort();
    const result = await judgeSample(makeJudgeClient(srv.baseUrl), INPUT, { signal: controller.signal });

    assert.equal(result.status, 'gateway-error');
    assert.equal(result.failureKind, 'cancelled');
    assert.equal(result.httpCalls, 0);
    assert.equal(srv.requests.length, 0, '已取消就不该发请求');
  });
});
