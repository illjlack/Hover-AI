/**
 * `truncateBody` 的四档截断与省略标记（04 §4.3 / §4.3.1 / §4.7）。
 *
 * 这一组测试盯的是「出错会静默给错答案」的点：
 * - 分档边界错一行，模型就会看到不该出现的标记（或该有的标记消失）；
 * - 切点回退错，`code_body` 里会出现半截语句与不配对的花括号；
 * - A 族标记里的 `N` 用了名义值而不是实际值，模型会以为省略的行数比实际少。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { truncateBody } from '../../../src/core/parse/extract.ts';

// ---------------------------------------------------------------------------
// 构造器：M 行 body（第 0 行是 `{` 行的剩余部分，最后一行是 `}` 行的前半部分）
// ---------------------------------------------------------------------------

/**
 * 造一个正好 `m` 行的函数体。
 *
 * - 第 0 行与最后一行是空行（对应 `{` 所在行与 `}` 所在行上的孤零内容），
 *   这样名义切点附近天然存在合法切点；
 * - `blankEvery > 0` 时每 `blankEvery` 行插一个空行（模拟真实代码的空行分布）。
 */
function makeBody(m: number, blankEvery = 0): string {
  const lines: string[] = [];
  for (let i = 0; i < m; i++) {
    if (i === 0 || i === m - 1) {
      lines.push('');
      continue;
    }
    if (blankEvery > 0 && i % blankEvery === 0) {
      lines.push('');
      continue;
    }
    lines.push(`    step${i}();`);
  }
  return lines.join('\n');
}

/** 只统计真正的测试用例条目（`scripts/run-tests.mjs` 的闸 3 也按这个口径）。 */
const MARKER_RE = /^\s*\/\/ \[已截断\] /;

function markerLines(codeBody: string): string[] {
  return codeBody.split('\n').filter((line) => MARKER_RE.test(line));
}

/** 从 A 族标记里取出 (N, M, K)，用来和 `truncation` 对比。 */
function parseMarker(line: string): { omitted: number; total: number; returns: number } {
  const m = /已省略 (\d+) 行，共 (\d+) 行；省略区间含 (\d+) 处 return\/throw$/.exec(line);
  assert.notEqual(m, null, `A 族标记不符合逐字格式：${line}`);
  return {
    omitted: Number(m?.[1]),
    total: Number(m?.[2]),
    returns: Number(m?.[3]),
  };
}

// ---------------------------------------------------------------------------
// 1. 分档边界（79 / 80 / 81、200 / 201、500 / 501、2000 / 2001）
// ---------------------------------------------------------------------------

test('truncateBody: 79 行与 80 行全给且不加任何标记', () => {
  for (const m of [79, 80]) {
    const body = makeBody(m);
    const result = truncateBody(body, 'full');
    assert.deepEqual(result.truncation, null, `M=${m} 不该产生 truncation`);
    assert.equal(markerLines(result.codeBody).length, 0, `M=${m} 不该出现截断标记`);
    assert.equal(result.codeBody.split('\n').length, m, `M=${m} 应整段给出`);
  }
});

test('truncateBody: 81 行进入「前 40 + 标记 + 后 20」档', () => {
  const m = 81;
  const result = truncateBody(makeBody(m), 'full');
  assert.notEqual(result.truncation, null, '81 行必须截断');
  assert.equal(result.truncation?.total, m);
  const markers = markerLines(result.codeBody);
  assert.equal(markers.length, 1, '81–200 档只有 1 处截断标记');
  const parsed = parseMarker(markers[0] ?? '');
  assert.equal(parsed.total, m);
  // 标记位置：前 40 行之后（回退后可能更早，但不可能是第一行之后立即出现后段）
  const lines = result.codeBody.split('\n');
  const markerIndex = lines.findIndex((line) => MARKER_RE.test(line));
  assert.ok(markerIndex > 0 && markerIndex <= 40, `标记应落在前 40 行内，实际在第 ${markerIndex} 行`);
  // 后 20 行仍在（M=81，前 40 + 后 20 只覆盖 60 行，中间必有省略）
  assert.ok(parsed.omitted > 0, 'M=81 一定有省略');
});

test('truncateBody: 200 / 201 行的档位切换（81–200 无结构摘要，201–500 有）', () => {
  const at200 = truncateBody(makeBody(200), 'full');
  assert.equal(at200.truncation?.total, 200);
  assert.ok(
    !at200.codeBody.includes('结构摘要'),
    '200 行属于 81–200 档，不该出现结构摘要块',
  );

  const at201 = truncateBody(makeBody(201), 'full');
  assert.equal(at201.truncation?.total, 201);
  assert.ok(at201.codeBody.includes('[结构摘要]'), '201 行起必须有结构摘要块');
  assert.ok(at201.codeBody.includes('[结构摘要结束]'), '结构摘要块必须有结束行');
  // 201–500 档有两个标记位置：截断标记 + 摘要块
  assert.equal(markerLines(at201.codeBody).length, 1);
});

test('truncateBody: 500 / 501 行的档位切换（>500 不给后段）', () => {
  const at500 = truncateBody(makeBody(500), 'full');
  assert.equal(at500.truncation?.total, 500);
  const linesAt500 = at500.codeBody.split('\n');
  const summaryEnd500 = linesAt500.findIndex((line) => line.includes('结构摘要结束'));
  assert.ok(summaryEnd500 >= 0);
  assert.ok(
    linesAt500.length > summaryEnd500 + 1,
    '201–500 档在摘要块之后还要给后 10 行',
  );

  const at501 = truncateBody(makeBody(501), 'full');
  assert.equal(at501.truncation?.total, 501);
  const linesAt501 = at501.codeBody.split('\n');
  const summaryEnd501 = linesAt501.findIndex((line) => line.includes('结构摘要结束'));
  assert.equal(
    summaryEnd501,
    linesAt501.length - 1,
    '>500 档的 code_body 以「结构摘要结束」收尾——不给后段',
  );
});

test('truncateBody: 2000 / 2001 行的档位切换（>2000 一行 body 都不给、N = M）', () => {
  const at2000 = truncateBody(makeBody(2000), 'full');
  assert.equal(at2000.truncation?.total, 2000);
  assert.notEqual(at2000.truncation?.omitted, 2000, '2000 行仍属于 >500 档，要保留前 15 行');
  assert.ok(
    at2000.truncation !== null && at2000.truncation.omitted < 2000,
    '2000 行不该走 N = M 的子档',
  );

  const at2001 = truncateBody(makeBody(2001), 'full');
  assert.equal(at2001.truncation?.total, 2001);
  assert.equal(at2001.truncation?.omitted, 2001, '>2000 档 N = M');
  const lines = at2001.codeBody.split('\n');
  assert.ok(
    MARKER_RE.test(lines[0] ?? ''),
    '>2000 档 code_body 的第一行就是截断标记（一行 body 都不给）',
  );
  assert.ok(lines[1]?.includes('[结构摘要]'), '标记之后紧接着结构摘要块');
  assert.equal(lines[lines.length - 1], '// [结构摘要结束]');
});

// ---------------------------------------------------------------------------
// 2. A 族标记的逐字格式
// ---------------------------------------------------------------------------

test('truncateBody: A 族标记逐字匹配 04 §4.3.1 的模板', () => {
  const result = truncateBody(makeBody(120), 'full');
  const marker = markerLines(result.codeBody)[0] ?? '';
  const t = result.truncation;
  assert.notEqual(t, null);
  assert.equal(
    marker,
    `// [已截断] 已省略 ${t?.omitted} 行，共 ${t?.total} 行；省略区间含 ${t?.returns} 处 return/throw`,
  );
  // 四条否定要求：不写 `...`、不写行号区间、不用块注释、不用第三种标记
  assert.ok(!marker.includes('...'), '标记里不得出现省略号');
  assert.ok(!/第\s*\d+\s*行/.test(marker), '标记里不得出现行号区间');
  assert.ok(!marker.includes('/*'), '标记必须是单行 // 注释');
  assert.ok(marker.startsWith('// [已截断] '), '标记必须带 tag');
});

test('truncateBody: K 为 0 时仍照写「含 0 处 return/throw」', () => {
  // makeBody 造的全是 `stepN();`，没有 return / throw
  const result = truncateBody(makeBody(150), 'full');
  const marker = markerLines(result.codeBody)[0] ?? '';
  assert.ok(marker.includes('省略区间含 0 处 return/throw'), `实际标记：${marker}`);
});

test('truncateBody: K 统计省略区间内的 return 与 throw', () => {
  const lines: string[] = [''];
  for (let i = 1; i < 100; i++) {
    if (i === 45) lines.push('    return 1;');
    else if (i === 46) lines.push('    throw 2;');
    else if (i === 47) lines.push('    // return 在注释里不算');
    else if (i === 48) lines.push('    log("return 在字符串里也不算");');
    else lines.push(`    step${i}();`);
  }
  lines.push('');
  const result = truncateBody(lines.join('\n'), 'full');
  assert.equal(result.truncation?.returns, 2, '注释与字符串里的 return 不计数');
});

// ---------------------------------------------------------------------------
// 3. 切点回退（04 §4.7 第 1 条）
// ---------------------------------------------------------------------------

test('truncateBody: 名义切点落在语句中间时，前段回退到完整语句之后', () => {
  // 第 40 行（0-based 39）是一条被拆成两行的调用：名义切点正好落在它中间。
  const lines: string[] = [''];
  for (let i = 1; i < 120; i++) {
    if (i === 39) {
      lines.push('    DoSomething(into, a, b,'); // 未结束
      continue;
    }
    if (i === 40) {
      lines.push('        c, d);'); // 上一行的收尾
      continue;
    }
    lines.push(`    step${i}();`);
  }
  lines.push('');
  const body = lines.join('\n');

  const result = truncateBody(body, 'full');
  const out = result.codeBody.split('\n');
  const markerIndex = out.findIndex((line) => MARKER_RE.test(line));
  assert.ok(markerIndex > 0, '必须出现标记');

  const lastHeadLine = out[markerIndex - 1] ?? '';
  // 前段的最后一行必须是一个完整的语句/块收尾，不能是半截表达式。
  assert.ok(
    /[;}]$/.test(lastHeadLine.trimEnd()),
    `前段最后一行必须是完整收尾，实际是：${JSON.stringify(lastHeadLine)}`,
  );
  // 且它必须是第 39 行（未结束的调用）之前——不能把 `DoSomething(into, a, b,` 留在前段末尾。
  assert.ok(
    !lastHeadLine.includes('DoSomething(into, a, b,'),
    '前段末尾不得是未结束的调用',
  );
  // N 必须是回退后的实际值，而不是名义的 40 + 20 = 60
  assert.ok(result.truncation !== null);
  const parsed = parseMarker(out[markerIndex] ?? '');
  assert.equal(parsed.omitted, result.truncation?.omitted, '标记里的 N 必须是实际值');
});

test('truncateBody: 切点回退后 N 随实际切点变化（不等于名义省略数）', () => {
  // 前 40 行里没有空行、也没有完整语句收尾 —— 切点只能继续往前退。
  const lines: string[] = [''];
  for (let i = 1; i < 41; i++) lines.push('    a + b,');
  for (let i = 41; i < 120; i++) lines.push(`    step${i}();`);
  lines.push('');
  const body = lines.join('\n');

  const total = body.split('\n').length;
  const result = truncateBody(body, 'full');
  assert.notEqual(result.truncation, null);
  // 名义省略数 = M − 40 − 20；回退后前段被压缩，实际值一定偏离它。
  const nominal = total - 40 - 20;
  assert.notEqual(
    result.truncation?.omitted,
    nominal,
    `回退发生时 N 必须偏离名义值 ${nominal}（否则说明用的是名义值）`,
  );
  const markers = markerLines(result.codeBody);
  const parsed = parseMarker(markers[0] ?? '');
  assert.equal(parsed.omitted, result.truncation?.omitted, 'A 族必须渲染实际值');
});

test('truncateBody: 后段起点也回退到合法切点', () => {
  const total = 120;
  const lines: string[] = [''];
  for (let i = 1; i < total - 1; i++) lines.push(`    step${i}();`);
  // 名义后段起点是 total - 20 = 100（1-based 第 101 行，0-based 100）
  lines[100] = '    Result value = Compute('; // 未结束
  lines[101] = '        argument);'; // 收尾
  lines.push('');
  const result = truncateBody(lines.join('\n'), 'full');
  const out = result.codeBody.split('\n');
  const markerIndex = out.findIndex((line) => MARKER_RE.test(line));
  const firstTail = out[markerIndex + 1] ?? '';
  assert.ok(
    !firstTail.includes('        argument);'),
    `后段不得从「上一行的续行」开始，实际首行：${JSON.stringify(firstTail)}`,
  );
});

// ---------------------------------------------------------------------------
// 4. brief 档（04 §8.1）
// ---------------------------------------------------------------------------

test('truncateBody: brief 在 M ≤ 10 时不产生截断、不写标记', () => {
  for (const m of [1, 5, 10]) {
    const result = truncateBody(makeBody(m), 'brief');
    assert.deepEqual(result.truncation, null, `brief M=${m} 不该截断`);
    assert.equal(markerLines(result.codeBody).length, 0, `brief M=${m} 不该有标记`);
    assert.equal(result.codeBody.split('\n').length, m);
  }
});

test('truncateBody: brief 从第 11 行开始产生标记（切点合法时 N = M − 10）', () => {
  for (const m of [11, 19, 81, 300, 5000]) {
    const result = truncateBody(makeBody(m), 'brief');
    const t = result.truncation;
    assert.notEqual(t, null, `brief M=${m} 必须截断`);
    assert.equal(t?.total, m, 'brief 的 M 是函数体总行数');
    assert.equal(t?.omitted, m - 10, '切点合法时 brief 的 N = M − 10');
    const out = result.codeBody.split('\n');
    assert.equal(markerLines(result.codeBody).length, 1, 'brief 只写 1 处标记');
    assert.equal(out.length, 11, 'brief 给前 10 行 + 1 行标记');
    assert.ok(MARKER_RE.test(out[10] ?? ''), '标记在第 10 行之后');
  }
});

test('truncateBody: brief 档第 10 行是半截表达式时必须回退（04 §4.7 第 1 条不排除 brief）', () => {
  // body 首行是空串（Allman 写法的 `{` 行剩余部分），截断前会被剥掉；剥完之后
  // 第 10 行（0-based 索引 9）是一条被拆成两行的调用：名义切点正好落在它中间。
  const lines: string[] = [''];
  for (let i = 1; i < 41; i++) {
    if (i === 10) lines.push('    DoSomething(into, a, b,'); // 未结束
    else if (i === 11) lines.push('        c, d);'); // 上一行的收尾
    else lines.push(`    step${i}();`);
  }
  lines.push('');
  const body = lines.join('\n');

  const total = body.split('\n').length;
  const result = truncateBody(body, 'brief');
  const t = result.truncation;
  assert.notEqual(t, null, 'brief 必须截断');
  assert.equal(t?.total, total, 'brief 的 M 是函数体总行数');

  const out = result.codeBody.split('\n');
  const markerIndex = out.findIndex((line) => MARKER_RE.test(line));
  assert.ok(markerIndex > 0, '必须出现标记');

  // 正文最后一行必须是完整语句收尾，不能是半截表达式。
  const lastHeadLine = out[markerIndex - 1] ?? '';
  assert.ok(
    /[;}]$/.test(lastHeadLine.trimEnd()),
    `brief 前段最后一行必须是完整收尾，实际是：${JSON.stringify(lastHeadLine)}`,
  );
  assert.ok(
    !lastHeadLine.trimEnd().endsWith(','),
    `brief 前段不得以续行符收尾，实际是：${JSON.stringify(lastHeadLine)}`,
  );
  assert.ok(
    !lastHeadLine.includes('DoSomething(into, a, b,'),
    'brief 前段末尾不得是未结束的调用',
  );

  // 回退后 N 是实际省略数，不再恒等于名义的 M − 10。
  assert.notEqual(
    t?.omitted,
    total - 10,
    `回退发生时 brief 的 N 必须偏离名义值 ${total - 10}（否则说明用的是名义值）`,
  );
  assert.equal(t?.omitted, total - markerIndex, 'N 必须等于实际省略行数');
  const parsed = parseMarker(out[markerIndex] ?? '');
  assert.equal(parsed.omitted, t?.omitted, 'A 族必须渲染实际值');
  assert.equal(parsed.total, total);

  // 回退后的正文少于 10 行是正确的：宁可少给，也不给半截。
  assert.ok(markerIndex < 10, `前段应少于 10 行，实际 ${markerIndex} 行`);
});

test('truncateBody: brief 档回退到空行切点（不把未闭合的块留在前段）', () => {
  // body 首行是空串，截断前剥掉；剥完之后第 10 行（索引 9）是 `if (...) {`：
  // 切在它之后会留下没有闭合的块，§4.7 不允许；第 9 行（索引 8）是空行。
  const lines: string[] = [''];
  for (let i = 1; i < 61; i++) {
    if (i === 9) lines.push(''); // 合法切点（空行）
    else if (i === 10) lines.push('    if (ready) {'); // 名义切点落在这里：不合法
    else lines.push(`    step${i}();`);
  }
  lines.push('    }'); // 收尾 `if` 块（缩进 `}` 不是 §4.7 主判据）
  lines.push('');
  const body = lines.join('\n');

  const total = body.split('\n').length;
  const result = truncateBody(body, 'brief');
  const out = result.codeBody.split('\n');
  const markerIndex = out.findIndex((line) => MARKER_RE.test(line));
  const head = out.slice(0, markerIndex);
  const opens = head.filter((line) => line.trimEnd().endsWith('{')).length;
  const closes = head.filter((line) => line.trimStart().startsWith('}')).length;
  assert.equal(opens, closes, `前段的花括号必须配对，实际前段：${JSON.stringify(head)}`);
  assert.equal(markerIndex, 9, '应回退到第 9 行之后的空行切点');
  assert.equal(result.truncation?.omitted, total - 9, 'N 是回退后的实际省略数');
});

test('truncateBody: brief 与函数多长无关——14 行的函数也被裁到 10 行', () => {
  const result = truncateBody(makeBody(14), 'brief');
  assert.equal(result.truncation?.omitted, 4);
  assert.equal(result.truncation?.total, 14);
  assert.ok(
    result.codeBody.includes('已省略 4 行，共 14 行'),
    'brief 对有省略的短函数同样标注',
  );
});

test('truncateBody: brief 不给后段', () => {
  const result = truncateBody(makeBody(200), 'brief');
  const out = result.codeBody.split('\n');
  const last = out[out.length - 1] ?? '';
  assert.ok(MARKER_RE.test(last), 'brief 的最后一行是标记，不是后段代码');
});

test('truncateBody: brief 的 B 族 note 与 A 族由同一份 Truncation 渲染（回退后也是）', () => {
  const lines: string[] = [''];
  for (let i = 1; i < 41; i++) {
    if (i === 9) lines.push('    DoSomething(into, a, b,');
    else if (i === 10) lines.push('        c, d);');
    else lines.push(`    step${i}();`);
  }
  lines.push('');
  const body = lines.join('\n');

  const brief = truncateBody(body, 'brief');
  const t = brief.truncation;
  assert.ok(t !== null);
  const briefMarker = parseMarker(markerLines(brief.codeBody)[0] ?? '');
  assert.equal(briefMarker.omitted, t.omitted, 'A/B 的 N 必须逐字相同');
  assert.equal(briefMarker.total, t.total, 'A/B 的 M 必须逐字相同');
  // B 族模板：`函数体已截断（省略 N 行，共 M 行）`（§3.4 / §4.3.1）
  assert.equal(
    `函数体已截断（省略 ${t.omitted} 行，共 ${t.total} 行）`,
    `函数体已截断（省略 ${briefMarker.omitted} 行，共 ${briefMarker.total} 行）`,
  );
});

test('truncateBody: brief 与 full 用同一套切点回退（同一份 body 的回退结果一致）', () => {
  // 两档的名义前段不同（10 vs 40），但回退规则必须是同一个函数：取同一段 body，
  // 让 full 的名义切点与 brief 的落在同一条半截行上，回退后的前段末行都应完整收尾。
  const lines: string[] = [''];
  for (let i = 1; i < 121; i++) {
    if (i === 9 || i === 39) lines.push('    DoSomething(into, a, b,');
    else if (i === 10 || i === 40) lines.push('        c, d);');
    else lines.push(`    step${i}();`);
  }
  lines.push('');
  const body = lines.join('\n');

  for (const detail of ['brief', 'full'] as const) {
    const result = truncateBody(body, detail);
    const out = result.codeBody.split('\n');
    const at = out.findIndex((line) => MARKER_RE.test(line));
    assert.ok(at > 0, `${detail} 必须产生标记`);
    const lastHead = out[at - 1] ?? '';
    assert.ok(
      /[;}]$/.test(lastHead.trimEnd()),
      `${detail} 前段末行必须是完整收尾，实际：${JSON.stringify(lastHead)}`,
    );
  }
});

/** 标记行在 `code_body` 里的索引（= 实际给出的正文行数）。 */
function markerIndexIn(codeBody: string): number {
  return codeBody.split('\n').findIndex((line) => MARKER_RE.test(line));
}

test('truncateBody: brief 的 A 族三个数全部来自回退后的实际切点', () => {
  const lines: string[] = [''];
  for (let i = 1; i < 41; i++) {
    if (i === 9) lines.push('    DoSomething(into, a, b,');
    else if (i === 10) lines.push('        c, d);');
    else if (i === 20) lines.push('    throw 1;');
    else lines.push(`    step${i}();`);
  }
  lines.push('');
  const body = lines.join('\n');
  const total = body.split('\n').length;

  const result = truncateBody(body, 'brief');
  const t = result.truncation;
  assert.ok(t !== null);
  const marker = markerLines(result.codeBody)[0] ?? '';
  const parsed = parseMarker(marker);
  const headCount = markerIndexIn(result.codeBody);

  assert.equal(parsed.omitted, headCount === 0 ? total : total - headCount, 'N = 实际省略行数');
  assert.equal(parsed.total, total, 'M = 函数体总行数，不随回退变化');
  // throw 在省略区间里，K 必须照实写（回退把第 10 行之后的 throw 归入省略段）。
  assert.equal(parsed.returns, t.returns, 'K 必须来自实际省略区间');
  // 完整模板逐字核对（A 族唯一格式）
  assert.equal(
    marker,
    `// [已截断] 已省略 ${t.omitted} 行，共 ${t.total} 行；省略区间含 ${t.returns} 处 return/throw`,
  );
});

// ---------------------------------------------------------------------------
// 4b. 剥前导空白行（04 §2.4：`body` 首行是 `{` 所在行的剩余部分，Allman 写法下是空串）
// ---------------------------------------------------------------------------

/** 造一个 `m` 行的 body，开头有 `lead` 行空串（模拟 Allman 写法 + 换行后的空行）。 */
function makeBodyWithLeading(m: number, lead: number): string {
  const lines: string[] = [];
  for (let i = 0; i < lead; i++) lines.push('');
  while (lines.length < m) lines.push(`    step${lines.length}();`);
  return lines.slice(0, m).join('\n');
}

test('truncateBody: brief 档 body 首行是空串时，给出的第一行必须是真实代码', () => {
  const body = makeBodyWithLeading(60, 1);
  assert.equal(body.split('\n')[0], '', '构造前提：原始 body 首行是空串');
  const result = truncateBody(body, 'brief');
  const out = result.codeBody.split('\n');
  assert.ok(out.length > 1, 'brief 必须给出正文行');
  assert.ok(
    (out[0] ?? '').trim() !== '',
    `brief 给出的第一行不得是空行，实际 codeBody 开头：${JSON.stringify(out.slice(0, 3))}`,
  );
  assert.ok(MARKER_RE.test(out[out.length - 1] ?? ''), '最后一行是标记');
  assert.ok(result.truncation !== null);
  assert.equal(result.truncation.total, 60, 'M 仍是原始 body 的行数');
  assert.equal(
    result.truncation.omitted,
    60 - markerIndexIn(result.codeBody),
    'N + 实际给出正文行数 = M',
  );
});

test('truncateBody: brief 档剥掉前 3 行空串后仍取 10 行，N 仍 = M − 实际正文行数', () => {
  const body = makeBodyWithLeading(200, 3);
  const result = truncateBody(body, 'brief');
  const out = result.codeBody.split('\n');
  const at = markerIndexIn(result.codeBody);
  assert.equal(at, 10, '剥掉 3 行空串后仍应给 10 行正文');
  assert.ok(!MARKER_RE.test(out[0] ?? ''), '第一行是代码，不是标记');
  assert.ok((out[0] ?? '').trim() !== '', '第一行必须是真实代码');
  const t = result.truncation;
  assert.ok(t !== null);
  assert.equal(t.total, 200, 'M 不变');
  assert.equal(t.omitted, 200 - 10, 'N = M − 实际正文行数');
  // 剥掉的行必须计入省略：A 族里的 N 就是 M − 10，而不是 M − 13。
  assert.equal(parseMarker(out[10] ?? '').omitted, 190);
});

test('truncateBody: 全空白 body 不崩、不产出 0 正文行且 N 与 M 一致', () => {
  for (const detail of ['brief', 'full'] as const) {
    const body = '\n\n\n\n\n'; // 6 行全空
    const result = truncateBody(body, detail);
    const out = result.codeBody.split('\n');
    assert.equal(result.truncation, null, `${detail}: 6 行不触发截断`);
    assert.equal(out.length, 6, `${detail}: 全空白 body 原样给出 6 行`);
    // 不崩、不产生标记
    assert.equal(markerLines(result.codeBody).length, 0);
  }
});

test('truncateBody: full 档 81–200 档首行是空串时，前段不含开头的空行', () => {
  // 120 行、开头 2 行空串：名义前段 40 行；剥掉 2 行后前段应从代码开始。
  const lines: string[] = ['', ''];
  for (let i = 2; i < 118; i++) {
    if (i % 10 === 9) lines.push('');
    else lines.push(`    step${i}();`);
  }
  lines.push('');
  const body = lines.join('\n');
  const total = body.split('\n').length;

  const result = truncateBody(body, 'full');
  const out = result.codeBody.split('\n');
  const at = markerIndexIn(result.codeBody);
  assert.ok(at > 0);
  assert.ok((out[0] ?? '').trim() !== '', `full 前段首行必须是真实代码，实际：${JSON.stringify(out[0])}`);
  const t = result.truncation;
  assert.ok(t !== null);
  assert.equal(t.total, total, 'M 仍是原始 body 行数');
  const tail = out.length - at - 1;
  assert.equal(t.omitted, total - at - tail, 'N + 前段 + 后段 = M');
});

test('truncateBody: full 档 ≤80 不剥行（code_body 与 body 逐字一致，不能悄悄改内容）', () => {
  const body = makeBodyWithLeading(50, 1);
  const result = truncateBody(body, 'full');
  assert.equal(result.truncation, null);
  assert.equal(result.codeBody, body, '≤80 档必须原样给出（4 行差异会让 body_hash 与显示不一致）');
  assert.equal((result.codeBody.split('\n')[0] ?? ''), '', '≤80 档保留原始首行空串');
});

test('truncateBody: 前 10 行内完全没有合法切点时宁可整段给，也不给 0 行或半截', () => {
  // 形状同 rs_main_thread.cpp:3357 RSJankStatsOnVsyncEnd：`{` 之后是 `#ifdef` +
  // `if (...) {` + 一整条跨行初始化列表，前 10 行里空行 / 顶格 `}` / 语句收尾
  // （`;` `}`）一个都没有——唯一能切的位置在名义切点之后，向前怎么回退都找不到。
  const lines = [''];
  lines.push('#ifdef RS_ENABLE_GPU');
  lines.push('    if (isUniRender_ && !needPostAndWait_) {');
  lines.push('        const JankDurationParams rsParams = { .timeStart_ = a,');
  // 8 行初始化列表续行 → 剥掉首行空串后，前 10 行全是「以 , 结尾」的非切点
  for (const name of ['b', 'c', 'd', 'e', 'f', 'g', 'h', 'i']) {
    lines.push(`                                              .${name}_ = x,`);
  }
  lines.push('                                              .implicitAnimationEnd_ = j };');
  lines.push('        Post(rsParams);');
  lines.push('');
  const body = lines.join('\n');
  for (const detail of ['brief', 'full'] as const) {
    const r = truncateBody(body, detail);
    const out = r.codeBody.split('\n');
    assert.equal(r.truncation, null, `${detail}: 前 10 行无合法切点 → 不截断`);
    assert.equal(markerLines(r.codeBody).length, 0, `${detail}: 不截断就没有标记`);
    if (detail === 'brief') {
      // brief 是裁剪视图，剥前导空行不改变"不截断"的结论，但系统提示里不再白占首行。
      assert.ok((out[0] ?? '').trim() !== '', 'brief: 首行不得是空行（前导空白已剥）');
    } else {
      // full 的 ≤80 档不剥：code_body 必须与 body 逐字一致（没有标记，就不能悄悄改内容）。
      assert.equal((out[0] ?? '').trim(), '', 'full ≤80 档保留原始首行空串');
    }
    assert.ok(
      r.codeBody.includes('        Post(rsParams);'),
      `${detail}: 必须整段给出，不能停在半截的初始化列表上`,
    );
    const lastGiven = [...out].reverse().find((line) => line.trim() !== '') ?? '';
    assert.ok(
      /[;}]$/.test(lastGiven.trimEnd()),
      `${detail}: 给出的正文必须停在完整语句上，实际末行：${JSON.stringify(lastGiven)}`,
    );
  }
});

test('truncateBody: brief 档 M > 80 且前 10 行内无合法切点时，只给标记行（N = M）', () => {
  // brief 唯一的「正文 0 行」合法情形：整段给会突破 80 行预算，而切哪个位置都
  // 违反 §4.7 第 1 条。构造：`{` 行 + 100 行「以 , 结尾」的跨行初始化续行。
  const lines = [''];
  lines.push('    const Big d = MakeBig(');
  for (let i = 0; i < 100; i++) lines.push(`        arg${i},`);
  lines.push('        last);');
  lines.push('');
  const body = lines.join('\n');
  const total = body.split('\n').length;
  assert.ok(total > 80, `构造前提：M=${total} 必须 > 80`);

  for (const detail of ['brief', 'full'] as const) {
    const r = truncateBody(body, detail);
    const out = r.codeBody.split('\n');
    assert.notEqual(r.truncation, null, `${detail}: 必须截断`);
    assert.equal(r.truncation?.total, total, `${detail}: M 是原始 body 行数`);
    if (detail === 'brief') {
      // brief 不给后段，所以前段为 0 时就是"一行正文都不给"。
      assert.equal(r.truncation?.omitted, total, 'brief: 一行正文都不给 → N = M');
      assert.equal(out.length, 1, `brief: codeBody 必须只有 1 行（标记行），实际 ${out.length} 行`);
      assert.ok(MARKER_RE.test(out[0] ?? ''), 'brief: 唯一那行必须是截断标记');
      assert.ok(
        !out.some((line) => line.trim() !== '' && !MARKER_RE.test(line)),
        'brief: 不得夹带任何正文行',
      );
    } else {
      // full 的 81–200 档仍有后段（末尾空行是合法切点），前段为 0；这里只锁
      // 「前段没给任何行」与「标记 + 摘要/后段的排列不乱」。
      assert.equal(markerLines(r.codeBody).length, 1, 'full: 只写 1 处截断标记');
      assert.ok(MARKER_RE.test(out[0] ?? ''), 'full: 首行是标记（前段为空）');
      assert.ok(r.truncation !== null && r.truncation.omitted > total - 5, 'full: 几乎全部省略');
    }
    // A 族标记里的 N / M 必须与 truncation 一致
    const parsed = parseMarker(markerLines(r.codeBody)[0] ?? '');
    assert.equal(parsed.omitted, r.truncation?.omitted);
    assert.equal(parsed.total, total);
  }
});

// ---------------------------------------------------------------------------
// 5. A 族与 B 族的 N / M 必须逐字相同
// ---------------------------------------------------------------------------
test('truncateBody: 同一份数据两种渲染——A 族标记与 truncation 的三个数一致', () => {
  for (const m of [81, 120, 201, 400, 501, 1500, 2001]) {
    const result = truncateBody(makeBody(m), 'full');
    const t = result.truncation;
    assert.notEqual(t, null, `M=${m} 应截断`);
    const parsed = parseMarker(markerLines(result.codeBody)[0] ?? '');
    assert.equal(parsed.omitted, t?.omitted, `M=${m}：A 族的 N 必须等于 truncation.omitted`);
    assert.equal(parsed.total, t?.total, `M=${m}：A 族的 M 必须等于 truncation.total`);
    assert.equal(parsed.returns, t?.returns, `M=${m}：A 族的 K 必须等于 truncation.returns`);
    // B 族只由 (N, M) 组成，字面上必须能在 A 族标记里找到同样两个数。
    assert.ok(
      markerLines(result.codeBody)[0]?.includes(`已省略 ${t?.omitted} 行，共 ${t?.total} 行`),
    );
  }
});

// ---------------------------------------------------------------------------
// 6. 不变式：行数与切点合法性
// ---------------------------------------------------------------------------

test('truncateBody: 标记行不计入 40/20/10/15 的行数预算', () => {
  // 120 行、每 7 行一个空行：前段应给到 40 行（回退上限 5 行内最近的空行在第 36 行之后）
  const lines: string[] = [''];
  for (let i = 1; i < 119; i++) {
    if (i % 7 === 0) lines.push('');
    else if (i % 7 === 3) lines.push(`    if (cond${i}) {`);
    else if (i % 7 === 6) lines.push('    }');
    else lines.push(`    step${i}();`);
  }
  lines.push('');
  const result = truncateBody(lines.join('\n'), 'full');
  const out = result.codeBody.split('\n');
  const markerIndex = out.findIndex((line) => MARKER_RE.test(line));
  // 名义前段 40 行；§4.7 允许最多回退 5 行找空行，因此前段行数落在 35–40。
  assert.ok(markerIndex >= 35 && markerIndex <= 40, `前段应有 35–40 行，实际 ${markerIndex} 行`);
  assert.ok(out.length - markerIndex - 1 >= 20, '后段至少给 20 行');
  // 标记是元数据，不计入前段行数：前段 40 行 + 标记 1 行，标记索引必须是 40 或回退值。
  assert.ok(
    markerIndex === result.codeBody.split('\n').indexOf(out[markerIndex] ?? ''),
    '标记在 code_body 里只出现一次',
  );
});

/** 数出 code_body 里真正来自 body 的行（排除截断标记行与整个结构摘要块）。 */
function countBodyLines(codeBody: string): number {
  const out = codeBody.split('\n');
  let count = 0;
  let inSummary = false;
  for (const line of out) {
    if (line.startsWith('// [结构摘要]')) {
      inSummary = true;
      continue;
    }
    if (line === '// [结构摘要结束]') {
      inSummary = false;
      continue;
    }
    if (inSummary) continue;
    if (MARKER_RE.test(line)) continue;
    count++;
  }
  return count;
}

test('truncateBody: 四档都不把 body 拉长（标记与摘要之外的 body 行只能减少）', () => {
  for (const m of [80, 81, 200, 201, 500, 501, 2001]) {
    const body = makeBody(m);
    const result = truncateBody(body, 'full');
    const bodyLines = countBodyLines(result.codeBody);
    assert.ok(bodyLines <= m, `M=${m} 给出的 body 行数（${bodyLines}）不得多于原始行数`);
    if (result.truncation !== null) {
      assert.ok(bodyLines < m, `M=${m} 截断时必须真的少给行`);
      assert.equal(
        result.truncation.omitted,
        m - bodyLines,
        'N 必须等于「总行数 − 实际给出的 body 行数」',
      );
    }
  }
});
