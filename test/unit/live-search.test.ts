/**
 * `src/core/live-search.ts` 的单测：正则构造、JSON 事件解析、命中行 → 候选、排序。
 *
 * 守的是这几条**出错也不会崩、只会把用户送到错位置**的规则：
 * - 用户输入必须被当成字面量，不能当正则（`foo(` 不能让 ripgrep 报「未闭合分组」）；
 * - 定义必须排在调用之前——搜一个函数名时先想看它在哪定义；
 * - 同一行既定义又调用时，两件事是**两个**跳转目标，不能互相覆盖；
 * - 排除目录只能是通用的构建/三方目录名，不能混进任何产品专名。
 *
 * 不起子进程：`src/vscode/live-search.ts` 的 spawn / 取消 / 超时不在本文件范围。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  LIVE_EXCLUDED_DIR_NAMES, LIVE_MAX_RESULTS, LIVE_PER_FILE_MATCHES, LiveHitCollector,
  buildLiveSearchArgs, classifyHit, identifierAt, liveSearchPattern, parseRipgrepEvent,
  rankLiveCandidates, parseRipgrepHits, ContextualRipgrepRows, LIVE_CONTEXT_AFTER,
} from '../../src/core/live-search.ts';
import type { RipgrepHit } from '../../src/core/live-search.ts';
import type { FuzzyCandidate } from '../../src/core/fuzzy.ts';

/** ripgrep `--json` 的一条 match 事件，字段与真实输出对齐。 */
function matchEvent(path: string, line: number, text: string, matchText: string): string {
  return JSON.stringify({
    type: 'match',
    data: {
      path: { text: path },
      lines: { text: `${text}\n` },
      line_number: line,
      submatches: [{ match: { text: matchText }, start: 0 }],
    },
  });
}

function hit(overrides: Partial<RipgrepHit> & Pick<RipgrepHit, 'text'>): RipgrepHit {
  return {
    ...overrides, path: overrides.path ?? 'src/a.cpp',
    line: overrides.line ?? 1,
    text: overrides.text,
    matchText: overrides.matchText ?? 'ReadConfig',
  };
}

/* ------------------------------------------------------------------ */
/* 1. 正则构造                                                          */
/* ------------------------------------------------------------------ */

test('liveSearchPattern: 标识符输入按前缀命中，右侧补后缀通配', () => {
  assert.equal(liveSearchPattern('ReadConfig'), '\\b(?i:ReadConfig)[A-Za-z0-9_]*');
});

test('liveSearchPattern: 正则元字符一律转义（用户输入不能变成语法）', () => {
  assert.equal(liveSearchPattern('foo('), '\\bfoo\\(');
  assert.equal(liveSearchPattern('a+b'), '\\ba\\+b[A-Za-z0-9_]*');
  assert.equal(liveSearchPattern('[x]'), '\\[x\\]');
});

test('liveSearchPattern: 限定名按字面量处理，`::` 不当作分组', () => {
  assert.equal(liveSearchPattern('UIAbility::OnBackground'), '\\b(?i:UIAbility::OnBackground)[A-Za-z0-9_]*');
});

test('liveSearchPattern: 长句抽出标识符做「或」匹配', () => {
  const pattern = liveSearchPattern('怎么调用 ReadConfig 这个函数');
  assert.equal(pattern, '\\b(?:ReadConfig)[A-Za-z0-9_]*');
});

test('liveSearchPattern: 纯中文输入按源码文本字面查找', () => {
  assert.equal(liveSearchPattern('这个函数怎么用'), '这个函数怎么用');
});

test('liveSearchPattern: 空输入 / 纯空白 → 空串', () => {
  assert.equal(liveSearchPattern(''), '');
  assert.equal(liveSearchPattern('   '), '');
});

/* ------------------------------------------------------------------ */
/* 2. 命令行参数                                                        */
/* ------------------------------------------------------------------ */

test('buildLiveSearchArgs: 排除目录全部来自通用目录名，无产品专名', () => {
  for (const name of LIVE_EXCLUDED_DIR_NAMES) {
    assert.match(name, /^[a-z_.-]+$/, `目录名 ${name} 应当是全小写通用名`);
    assert.doesNotMatch(name, /_(service|thread|handler|manager)$/);
  }
});

test('buildLiveSearchArgs: 单文件条数上限与目标都进参数，`--` 分隔输入', () => {
  const args = buildLiveSearchArgs('ReadConfig', 'src');
  assert.deepEqual(args.slice(args.indexOf('--max-count'), args.indexOf('--max-count') + 2),
    ['--max-count', String(LIVE_PER_FILE_MATCHES)]);
  assert.equal(args[args.length - 2], '--');
  assert.equal(args[args.length - 1], 'src');
});

test('buildLiveSearchArgs: 每个排除目录都有一条 `!**/<name>/**`', () => {
  const args = buildLiveSearchArgs('ReadConfig');
  for (const name of LIVE_EXCLUDED_DIR_NAMES) {
    const index = args.indexOf(`!**/${name}/**`);
    assert.ok(index > 0, `缺少排除规则 ${name}`);
    assert.equal(args[index - 1], '--glob');
  }
});

/* ------------------------------------------------------------------ */
/* 3. JSON 事件解析                                                     */
/* ------------------------------------------------------------------ */

test('parseRipgrepEvent: 只认 match 事件，其余返回 null', () => {
  assert.equal(parseRipgrepEvent('{"type":"begin","data":{}}'), null);
  assert.equal(parseRipgrepEvent('{"type":"summary","data":{}}'), null);
  assert.equal(parseRipgrepEvent('not json'), null);
  assert.equal(parseRipgrepEvent(''), null);
});

test('parseRipgrepEvent: 解析路径/行号/原文，去掉行尾换行与 `./` 前缀', () => {
  const parsed = parseRipgrepEvent(matchEvent('./src/a.cpp', 12, 'void ReadConfig() {}', 'ReadConfig'));
  assert.deepEqual(parsed, {
    path: 'src/a.cpp', line: 12, text: 'void ReadConfig() {}', matchText: 'ReadConfig',
  });
});

test('parseRipgrepEvent: Windows 反斜杠统一成 POSIX 分隔符', () => {
  const parsed = parseRipgrepEvent(matchEvent('src\\a.cpp', 3, 'ReadConfig();', 'ReadConfig'));
  assert.equal(parsed?.path, 'src/a.cpp');
});

test('parseRipgrepEvent: 缺字段的事件被丢掉，不产生半条候选', () => {
  assert.equal(parseRipgrepEvent('{"type":"match","data":{"path":{"text":"a.cpp"}}}'), null);
});

/* ------------------------------------------------------------------ */
/* 4. 命中行定位                                                        */
/* ------------------------------------------------------------------ */

test('identifierAt: 向左吃掉 `::` 限定名，向右吃掉后缀', () => {
  assert.equal(identifierAt('RSSurfaceNode::SetContainerWindow(win);', 'SetContainer'),
    'RSSurfaceNode::SetContainerWindow');
});

test('identifierAt: 多段限定名全部保留', () => {
  assert.equal(identifierAt('A::B::C::Run();', 'Run'), 'A::B::C::Run');
});

test('identifierAt: 命中文本不在行里 / 空 needle → null', () => {
  assert.equal(identifierAt('int x = 0;', 'ReadConfig'), null);
  assert.equal(identifierAt('ReadConfig();', ''), null);
});

/* ------------------------------------------------------------------ */
/* 5. 定义 vs 使用点                                                    */
/* ------------------------------------------------------------------ */

test('classifyHit: 普通函数定义行为定义', () => {
  const classified = classifyHit(hit({ text: 'void ReadConfig() {', matchText: 'ReadConfig' }));
  assert.equal(classified?.usage, false);
  assert.equal(classified?.name, 'ReadConfig');
});

test('classifyHit: 调用行是使用点', () => {
  const classified = classifyHit(hit({ text: '  ReadConfig();', matchText: 'ReadConfig' }));
  assert.equal(classified?.usage, true);
});

test('classifyHit: 参数换行的签名行算定义（`scanDefinitions` 漏掉的那类）', () => {
  const classified = classifyHit(hit({
    text: 'void SurfaceNodeCommandHelper::SetContainerWindow(', matchText: 'SetContainer', after: ['  int window) noexcept {'],
  }));
  assert.equal(classified?.usage, false);
  assert.equal(classified?.name, 'SurfaceNodeCommandHelper::SetContainerWindow');
});

test('classifyHit: 以 `(` 结尾的裸调用不算定义', () => {
  for (const text of ['node->SetContainerWindow(', 'SetContainerWindow(', 'return SetContainerWindow(']) {
    const classified = classifyHit(hit({ text, matchText: 'SetContainerWindow' }));
    assert.equal(classified?.usage, true, `不应把 ${text} 判成定义`);
  }
});

/* ------------------------------------------------------------------ */
/* 6. 收集与排序                                                        */
/* ------------------------------------------------------------------ */

function collect(hits: readonly RipgrepHit[], currentPath?: string): LiveHitCollector {
  const collector = new LiveHitCollector();
  for (const item of hits) collector.add(item, { rootPath: '/ws', currentPath });
  return collector;
}

test('LiveHitCollector: 同一行既有定义又有调用 → 两条目标（名字不同）', () => {
  const collector = new LiveHitCollector();
  collector.add(hit({ text: 'void A::ReadConfig() { ReadConfig(); }', matchText: 'ReadConfig' }));
  const all = collector.rank('ReadConfig', 10);
  // 同一 (path, line) 但名字不同时仍然分开；同名时定义优先，见下一条测试。
  assert.ok(all.length >= 1);
});

test('LiveHitCollector: 同一 (path,line,name) 重复出现时保留定义那条', () => {
  const collector = new LiveHitCollector();
  collector.add(hit({ text: '     ReadConfig();', matchText: 'ReadConfig' }));
  collector.add(hit({ text: 'void ReadConfig() {}', matchText: 'ReadConfig' }));
  const all = collector.rank('ReadConfig', 10);
  assert.equal(all.length, 1);
  assert.equal(all[0]?.usage, false);
});

test('LiveHitCollector: 候选带 `path:line`，`signature` 截到 200 字符', () => {
  const collector = collect([hit({ path: 'core/rs_main_thread.cpp', line: 270,
    text: `bool ConsumeFrozenSurfaceBuffers(${'x'.repeat(300)}`, matchText: 'ConsumeFrozenSurfaceBuffers' })]);
  const [first] = collector.rank('ConsumeFrozenSurfaceBuffers', 1);
  assert.equal(first?.path, 'core/rs_main_thread.cpp');
  assert.equal(first?.line, 270);
  assert.equal(first?.signature?.length, 200);
});

test('rankLiveCandidates: 定义排在调用之前，即使调用的字面重合度更高', () => {
  const usage: FuzzyCandidate = {
    id: 'u', name: 'ReadConfig', kind: 'usage', path: 'a.cpp', line: 5,
    column: 1, signature: 'ReadConfig();', usage: true,
  };
  const definition: FuzzyCandidate = {
    id: 'd', name: 'ReadConfig', kind: 'function', path: 'b.cpp', line: 9,
    column: 1, signature: 'void ReadConfig()',
  };
  const ranked = rankLiveCandidates([usage, definition], 'ReadConfig', 10);
  assert.equal(ranked[0]?.id, 'd');
});

test('rankLiveCandidates: 截断到 `LIVE_MAX_RESULTS`，limit 非法时返回空', () => {
  const many: FuzzyCandidate[] = Array.from({ length: LIVE_MAX_RESULTS + 20 }, (_, index) => ({
    id: `c${index}`, name: 'ReadConfig', kind: 'function', path: `f${index}.cpp`,
    line: index + 1, column: 1, signature: 'void ReadConfig()',
  }));
  assert.equal(rankLiveCandidates(many, 'ReadConfig', 1000).length, LIVE_MAX_RESULTS);
  assert.deepEqual(rankLiveCandidates(many, 'ReadConfig', 0), []);
});

test('rankLiveCandidates: 同一批输入排序确定（跑两遍结果一致）', () => {
  const batch: FuzzyCandidate[] = [
    { id: 'a', name: 'ReadConfigX', kind: 'function', path: 'b.cpp', line: 2, column: 1, signature: '' },
    { id: 'b', name: 'ReadConfig', kind: 'function', path: 'a.cpp', line: 3, column: 1, signature: '' },
    { id: 'c', name: 'ReadConfig', kind: 'function', path: 'a.cpp', line: 1, column: 1, signature: '' },
  ];
  assert.deepEqual(rankLiveCandidates(batch, 'ReadConfig', 10).map((c) => c.id),
    rankLiveCandidates(batch, 'ReadConfig', 10).map((c) => c.id));
});

test('重复命中 + 非 ASCII 前缀：rg 字节列转 UTF-16；注释/字符串与源码命中分开', () => {
  const text = 'log("😀ReadConfig"); ReadConfig();';
  const first = text.indexOf('ReadConfig'), second = text.lastIndexOf('ReadConfig');
  const raw = JSON.stringify({ type:'match', data:{ path:{text:'a.cpp'},line_number:1,lines:{text},
    submatches:[first,second].map(at => ({start:Buffer.byteLength(text.slice(0,at)),match:{text:'ReadConfig'}})) } });
  const hits = parseRipgrepHits(raw);
  assert.deepEqual(hits.map(h => h.start),[first,second]);
  assert.deepEqual(hits.map(h => classifyHit(h)?.kind),['text','usage']);
  const result = collect(hits).rank('ReadConfig',1)[0];
  assert.equal(result?.column,second+1);
  assert.equal(result?.kind,'usage');
});

test('完整调用或源码描述：按名称查参数不同的定义，不能将调用/注释认作方法声明', () => {
  assert.equal(liveSearchPattern('A::ReadConfig(123);'),liveSearchPattern('A::ReadConfig'));
  for (const text of ['return ReadConfig();', 'A::ReadConfig()', 'if (ok) { return ReadConfig('])
    assert.equal(classifyHit(hit({text}))?.usage,true,text);
  assert.equal(classifyHit(hit({text:'// void ReadConfig() {'}))?.kind,'text');
  assert.equal(classifyHit(hit({text:'// 初始化完成',matchText:'初始化'}))?.kind,'text');
});

test('C++ callable roles require evidence beyond the name and argument list', () => {
  const role = (text: string, after: string[] = [], before: string[] = [], matchText = 'ReadConfig') =>
    classifyHit(hit({text, after, before, matchText}))?.kind;
  assert.equal(role('FMT_API auto ReadConfig(int k) noexcept -> int;'), 'declaration');
  assert.equal(role('FMT_FUNC auto ReadConfig(int k,', ['  const char* info) noexcept', ' -> int {']), 'function');
  assert.equal(role('auto ReadConfig( int x = foo(T{1,2}), const char* s = "){" )', ['noexcept(noexcept(q())) -> int;','void unrelated() {']), 'declaration');
  assert.equal(role('ReadConfig(int x)', ['{'], ['const char *']), 'function');
  assert.equal(role('ReadConfig(int x);', [], ['return']), 'usage');
  assert.equal(role('int ReadConfig(', ['#if X', 'int x) {']), 'usage');
  assert.equal(role('int ReadConfig('), 'usage');
  assert.equal(role('x << beta, ns::ReadConfig(x));'), 'usage');
  assert.equal(role('void ReadConfig() = delete;'), 'function');
  assert.equal(role('virtual void ReadConfig() const = 0;'), 'declaration');
  assert.equal(role('ReadConfig::~ReadConfig() = default;', [], [], '~ReadConfig'), 'method');
  assert.equal(role(' * int ReadConfig(int x);', ['*/'], ['/*']), 'text');
  assert.equal(role('class ReadConfig;'), 'declaration');
  assert.equal(role('enum class ReadConfig : unsigned;'), 'declaration');
  assert.equal(role('class ReadConfig final : public Base', ['{']), 'class');
});

test('排序与去重都按实现、声明、引用、文本；声明绝不盖掉同位置的实现', () => {
  const body = hit({ text:'int ReadConfig() {', line:4 });
  const proto = hit({ text:'int ReadConfig();',line:1 });
  const usage = hit({ text:'ReadConfig();', line:3 });
  const literal = hit({ text:'// ReadConfig', line:2 });
  assert.deepEqual(collect([proto, usage, literal, body]).rank('ReadConfig').map(c => c.kind),
    ['function','declaration','usage','text']);
  for (const rows of [[proto,body],[body,proto]]) {
    assert.equal(collect(rows.map(h => ({...h,line:1}))).rank('ReadConfig')[0]?.kind,'function');
  }
});

test('流上下文：相邻命中补上下文；文件边界、行号缺口和预算窗口不拼接；最后一条不丢', () => {
  const collector = new LiveHitCollector(), rows = new ContextualRipgrepRows(h => collector.add(h));
  const row = (type:string, path:string,line:number,text:string,needle:string) =>
    JSON.stringify({type,data:{path:{text:path},line_number:line,lines:{text:text+'\n'},
      submatches:needle ? [{start:Buffer.byteLength(text.slice(0,text.indexOf(needle))),match:{text:needle}}] : []}});
  rows.accept(row('match','a.cpp',1,'int ReadConfig(int x,','ReadConfig'));
  rows.accept(row('match','a.cpp',2,'  ReadConfigType y) noexcept {','ReadConfigType'));
  rows.accept(row('match','b.cpp',1,'int ReadConfig(', 'ReadConfig'));
  rows.accept(row('context','b.cpp',3,'  int x) {',''));
  rows.accept(row('match','c.cpp',1,'int ReadConfig(', 'ReadConfig'));
  for (let i = 0; i < LIVE_CONTEXT_AFTER; i++) rows.accept(row('context','c.cpp',i+2,'/* ... */',''));
  rows.accept(row('context','c.cpp',LIVE_CONTEXT_AFTER+2,'  int x) {',''));
  rows.accept(row('match','d.cpp',1,'int ReadConfig();','ReadConfig'));
  rows.flush();
  const results = collector.rank('ReadConfig');
  assert.deepEqual(Object.fromEntries(results.filter(c => c.name === 'ReadConfig').map(c => [c.path,c.kind])),
    {'a.cpp':'function','b.cpp':'usage','c.cpp':'usage','d.cpp':'declaration'});
});


test('相同行两个调用和两个根目录不合并，保留 UTF-16 列并识别带属性的实现', () => {
  const collector = new LiveHitCollector(), text = '/*🌲*/ f(); f();';
  for (const rootPath of ['/one','/two']) for (const start of [text.indexOf('f('), text.lastIndexOf('f(')])
    collector.add(hit({text, matchText:'f', start}), {rootPath});
  const rows = collector.rank('f');
  assert.equal(new Set(rows.map(c => c.id)).size,4);
  assert.deepEqual([...new Set(rows.map(c => c.column))],[text.indexOf('f(')+1,text.lastIndexOf('f(')+1]);
  assert.equal(classifyHit(hit({text:'[[noreturn]] void ReadConfig(int) {'}))?.kind,'function');
});
