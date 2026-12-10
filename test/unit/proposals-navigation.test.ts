// Real ripgrep subprocess + mock editor: verify the file and selection reached after a click.
import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type * as vscode from 'vscode';
import type { FuzzyCandidate } from '../../src/core/fuzzy.ts';
import type { ProposalItem } from '../../src/core/panel-model.ts';
import { liveLineDigest } from '../../src/core/live-search.ts';

const stub = 'data:text/javascript,' + encodeURIComponent(String.raw`
const state = () => globalThis.__proposalState;
export const Uri = { joinPath: (base, ...parts) => state().joinPath(base, ...parts) };
export const window = { showTextDocument: async (doc, opts) => {
  if (opts.preserveFocus !== true) throw new Error('search input must retain keyboard focus');
  state().opened.push({uri: doc.uri, range: opts.selection}); return { revealRange() {} };
} };
export const TextEditorRevealType = { InCenter: 1 };
export const Range = class { constructor(a,b,c,d) { this.start = {line:a,character:b}; this.end = {line:c,character:d}; } };
export const workspace = {
  get workspaceFolders() { return state().folders; },
  getWorkspaceFolder: uri => state().folders.find(f => uri.fsPath.startsWith(f.uri.fsPath + '/')),
  openTextDocument: async uri => {
    const lines = (await state().read(uri.fsPath)).split('\n');
    return { uri, lineCount: lines.length, lineAt: n => ({ text: lines[n] }) };
  }
};
export const env = {};
`);
register('data:text/javascript,' + encodeURIComponent(`
export async function resolve(name, context, next) {
  return name === 'vscode' ? {url: ${JSON.stringify(stub)}, shortCircuit:true,format:'module'} : next(name,context);
}`));
const library = import('../../src/vscode/proposals.ts');
const hasRg = spawnSync('rg', ['--version']).status === 0;
function uri(fsPath: string, scheme = 'file') {
  return { fsPath, scheme, toString: () => scheme + '://' + fsPath } as vscode.Uri;
}
function stateFor(roots: vscode.Uri[], data: (s: string) => Promise<string>) {
  const state = { folders: roots.map(u => ({uri: u})), opened: [] as {uri: vscode.Uri; range: vscode.Range}[],
    joinPath: (base: vscode.Uri, ...parts: string[]) => uri(path.join(base.fsPath, ...parts), base.scheme), read: data };
  Object.assign(globalThis, {__proposalState: state});
  return state;
}
const candidate = (file: string, text: string, line = 1): FuzzyCandidate => ({
  name:'ReadConfig', path:file, id:'c', line, column:text.indexOf('ReadConfig') + 1,
  kind:'function', signature:text, sourceDigest:liveLineDigest(text),
});

test('输入 → 真实 rg 两阶段 → 点定义：十几个邻近调用不遮住实现，打开搜索根而非首根', {skip: !hasRg}, async t => {
  const base = await mkdtemp(path.join(os.tmpdir(), 'hover-proposal-'));
  t.after(async () => { await rm(base, {recursive:true,force:true}); });
  const a = path.join(base,'first'), b = path.join(base,'second');
  await Promise.all([mkdir(path.join(a,'impl'),{recursive:true}),mkdir(path.join(b,'impl'),{recursive:true}),
    mkdir(path.join(b,'calls'),{recursive:true})]);
  const rel = 'impl/定义 #1.cpp', sig = 'int Engine::ReadConfig(int x) { return x; }';
  await writeFile(path.join(a,rel), '// Wrong root\n');
  await writeFile(path.join(b,rel), '// fixture\n'+sig+'\n');
  for (const f of ['one.cpp','two.cpp','three.cpp']) {
    await writeFile(path.join(b,'calls',f), Array(7).fill('  Engine::ReadConfig(123);').join('\n'));
  }
  const state = stateFor([uri(a),uri(b,'vscode-remote')], file => readFile(file, 'utf8'));
  const {searchProposals,ProposalTargets,proposalScopeOf} = await library;
  const scope = proposalScopeOf({uri:uri(path.join(b,'calls','one.cpp'),'vscode-remote')} as vscode.TextDocument);
  const targets = new ProposalTargets(), batches: (readonly ProposalItem[])[] = [];
  const job = searchProposals('Engine::ReadConfig(0)', {scope,targets,logger:{warn(){}},
    emit: msg => { if (msg.status === 'ready') batches.push(msg.items); }});
  await job.done;
  assert.ok(batches.length > 0 && batches.every(batch => batch.length > 0 &&
    batch.every(row => !row.usage && row.kind !== 'declaration' && row.kind !== 'text')),
  '等待扩大搜索时不提前显示空结果，且初始模糊搜索不显示调用');
  const top = batches.at(-1)![0]!;
  assert.equal(top.path, rel);
  assert.equal(top.usage, false);
  assert.equal(top.line, 2);
  await targets.open(top.targetId);
  assert.equal(state.opened[0]?.uri.fsPath,path.join(b,rel));
  assert.equal(state.opened[0]?.uri.scheme,'vscode-remote');
  assert.deepEqual(state.opened[0]?.range.start,{line:1,character:4});
  // Dirty buffers / removed definitions must never be replaced with a call at the saved line.
  state.read = async () => '// changed\nEngine::ReadConfig(123);\n';
  await assert.rejects(targets.open(top.targetId),/源码已变化/);
  job.abort();
  await assert.rejects(targets.open(top.targetId),/候选已更新/);
  assert.equal(state.opened.length,1);
});

test('候选绑定：文件被移动、相同签名不唯一、旧会话/越界时不跳；唯一未改动定义可纠偏', async () => {
  const {ProposalTargets} = await library;
  const sig = 'int ReadConfig() { return 1; }', target = candidate('a.cpp',sig,2);
  let lines = ['// new','// old',sig];
  const state = stateFor([],async () => lines.join('\n')), targets = new ProposalTargets();
  const scope = {rootUri:uri('/ws'),cwd:'/ws',localTarget:'.'};
  const first = targets.begin(scope);
  const valid = first.bind([target, {...target,id:'outside',path:'../wrong.cpp'}]);
  assert.equal(valid.length,1);
  await targets.open(valid[0]!.targetId);
  assert.deepEqual(state.opened[0]!.range.start,{line:2,character:4});
  lines.push(sig);
  await assert.rejects(targets.open(valid[0]!.targetId),/源码已变化/);
  const second = targets.begin(scope);
  const replacement = second.bind([target])[0]!;
  first.clear();
  await assert.rejects(targets.open(valid[0]!.targetId),/候选已更新/);
  lines = ['// comment',sig];
  await targets.open(replacement.targetId);
  second.clear();
  await assert.rejects(targets.open(replacement.targetId),/候选已更新/);
  assert.equal(state.opened.length,2);
});

test('fmt-style: 仅精确名称显示声明；分行定义坐标正确；修改后拒绝旧跳转', {skip: !hasRg}, async t => {
  const base = await mkdtemp(path.join(os.tmpdir(), 'hover-proposal-multiline-'));
  t.after(async () => { await rm(base, {recursive:true,force:true}); });
  await mkdir(path.join(base,'near'));
  const query = 'report_system_error', firstLine = 'FMT_IMPL void report_system_error(int error,';
  await writeFile(path.join(base,'near','interface.h'),'FMT_API void report_system_error(int error, const char* why) noexcept;\n');
  // Even 12+ prototypes must not stop the second phase.
  for (const file of ['more.h','other.h']) {
    await writeFile(path.join(base,'near',file),Array.from({length:6},(_,i) =>
      'void report_system_error(Error'+i+' e);').join('\n'));
  }
  const impl = path.join(base,'impl.h');
  await writeFile(impl,'// header\n'+firstLine+'\n    const char* why) noexcept {\n}\n');
  const state = stateFor([uri(base)],file => readFile(file,'utf8'));
  const {searchProposals,ProposalTargets,proposalScopeOf} = await library;
  const scope = proposalScopeOf({uri:uri(path.join(base,'near','interface.h'))} as vscode.TextDocument);
  const targets = new ProposalTargets();
  let final: readonly ProposalItem[] = [];
  const job = searchProposals(query,{scope,targets,logger:{warn(){}},emit:msg => {if (msg.status==='ready') final=msg.items;}});
  await job.done;
  assert.equal(final[0]?.kind,'function');
  assert.equal(final[0]?.path,'impl.h');
  assert.ok(final.every(c => c.kind === 'function'));
  await searchProposals(query + ' ',{scope,targets,logger:{warn(){}},emit:msg => {if (msg.status==='ready') final=msg.items;}}).done;
  assert.ok(final.filter(c => c.kind === 'declaration').length >= 12);
  const body = final[0]!, declaration = final.find(c => c.path === 'near/interface.h')!;
  await targets.open(body.targetId);
  assert.deepEqual(state.opened[0]?.range.start,{line:1,character:firstLine.indexOf(query)});
  await targets.open(declaration.targetId);
  await writeFile(impl,'// header\n'+firstLine+'\n double why) noexcept {\n}\n');
  await assert.rejects(targets.open(body.targetId),/源码已变化/);
  await writeFile(impl,'// same name/first line\n'+firstLine+'\n const char* why) noexcept;\n');
  await assert.rejects(targets.open(body.targetId),/源码已变化/);
  assert.equal(state.opened.length,2);
});


test('相同相对路径的两个根：从候选绑定到实际根，而不是选区当前根', {skip:!hasRg}, async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(),'hover-multi-root-'));
  t.after(async () => {await rm(dir,{recursive:true,force:true});});
  const roots = ['left','right'].map(n=>uri(path.join(dir,n)));
  for (const root of roots) {
    await mkdir(root.fsPath);
    await writeFile(path.join(root.fsPath,'same.cpp'),'void ReadConfig() {}\n');
  }
  const state = stateFor(roots,file=>readFile(file,'utf8'));
  const {searchProposals,ProposalTargets,proposalScopeOf} = await library;
  const targets = new ProposalTargets();
  let result: readonly ProposalItem[] = [];
  await searchProposals('ReadConfig',{scope:proposalScopeOf(undefined),targets,logger:{warn(){}},
    emit:m=>{if(m.status==='ready')result=m.items;}}).done;
  assert.equal(result.length,2);
  assert.equal(new Set(result.map(r=>r.scopeId)).size,2);
  for(const item of result) await targets.open(item.targetId);
  assert.deepEqual(state.opened.map(r=>r.uri.fsPath).sort(), roots.map(r=>path.join(r.fsPath,'same.cpp')).sort());
});

const fmtRoot = process.env.HOVER_AI_FMT_11_2_ROOT;
test('fmt 11.2.0 checkout: 真实 rg 排序与目标 URI/UTF-16 选区', {skip:!fmtRoot || !hasRg}, async () => {
  const root = uri(path.resolve(fmtRoot!)), state = stateFor([root], file => readFile(file,'utf8'));
  const {searchProposals,ProposalTargets,proposalScopeOf} = await library;
  const targets = new ProposalTargets(); let result: readonly ProposalItem[] = [];
  const subject = 'report_system_error';
  await searchProposals(subject + ' ', {scope:proposalScopeOf({uri:uri(path.join(root.fsPath,'src/os.cc'))} as vscode.TextDocument),
    targets,logger:{warn(){}},emit:m=>{if(m.status==='ready') result=m.items;}}).done;
  const coordinates: [string,number,number,string][] = [
    ['include/fmt/format-inl.h',1437,15,'function'], ['include/fmt/format.h',4141,14,'declaration'],
    ['src/os.cc',169,5,'usage'], ['src/os.cc',230,5,'usage'],
  ];
  let prevTier = -1;
  for (const [file,line,col,kind] of coordinates) {
    const index = result.findIndex(c => c.path===file && c.line===line && c.column===col && c.kind===kind);
    assert.notEqual(index,-1,file+':'+line);
    if (kind!=='usage') { assert.ok(index>prevTier); prevTier=index; } else assert.ok(index>prevTier);
    await targets.open(result[index]!.targetId);
    const selection = state.opened.at(-1)!;
    assert.equal(selection.uri.fsPath,path.join(root.fsPath,file));
    assert.deepEqual(selection.range.start,{line:line-1,character:col-1});
    assert.deepEqual(selection.range.end,{line:line-1,character:col-1+subject.length});
  }
});

test('重绑同一坐标的另一个签名，令等待打开文件中的旧 ID 失效', async () => {
  const { ProposalTargets } = await library;
  const oldSig='int ReadConfig(int a) {}', newSig='int ReadConfig(double a) {}';
  let release!: (text:string)=>void;
  const state=stateFor([],()=>new Promise<string>(resolve=>{release=resolve;}));
  const targets=new ProposalTargets(), batch=targets.begin({rootUri:uri('/ws'),cwd:'/ws',localTarget:'.'});
  const oldId=batch.bind([candidate('a.cpp',oldSig)])[0]!.targetId;
  const opening=targets.open(oldId);
  const newId=batch.bind([candidate('a.cpp',newSig)])[0]!.targetId;
  assert.notEqual(oldId,newId);
  release(oldSig);
  await assert.rejects(opening,/候选已更新/);
  assert.equal(state.opened.length,0);
});

test('真实 ripgrep：缩写匹配、定义优先，末尾空格只留完整符号及其引用', {skip:!hasRg}, async t => {
  const root=await mkdtemp(path.join(os.tmpdir(),'hover-510-'));
  t.after(() => rm(root,{recursive:true,force:true}));
  const file=path.join(root,'sample.cpp');
  await writeFile(file, [
    'void report_system_error(int n) { (void)n; }',
    'void report_system_error_extra(int n) { (void)n; }',
    'void report_system_error(int n);',
    'void callIt() { report_system_error(1); report_system_error_extra(2); }',
    '// report_system_error',
  ].join('\n'));
  const state=stateFor([uri(root)], f=>readFile(f,'utf8'));
  const {ProposalTargets,searchProposals}=await library;
  const targets=new ProposalTargets();
  const scope={rootUri:uri(root),cwd:root,localTarget:'.'};
  async function run(query:string) {
    let items:readonly ProposalItem[]=[];
    let final=0;
    await searchProposals(query,{scope,targets,logger:{warn(){}},emit:p=>{
      if(p.status==='ready') items=p.items;
      if(p.final) final++;
    }}).done;
    assert.equal(final,1);
    return items;
  }
  const fuzzy=await run('rse');
  const def=fuzzy.find(x=>x.name==='report_system_error'&&x.kind==='function');
  assert.ok(def,'缩写要打到完整函数名而不是拼凑假目标');
  assert.equal(fuzzy[0]?.usage,false);
  assert.ok(fuzzy.every(x=>!x.usage && x.kind!=='declaration' && x.kind!=='text'));
  await targets.open(def.targetId);
  assert.deepEqual(state.opened[0]?.range.start,{line:0,character:5});
  const exact=await run('report_system_error ');
  assert.deepEqual(exact.map(x=>[x.name,x.kind,x.line]),[
    ['report_system_error','function',1],['report_system_error','declaration',3],['report_system_error','usage',4],
  ]);
});


test('初始模糊搜索：同文件超过总候选上限的引用也不挤掉末尾定义', {skip:!hasRg}, async t => {
  const root=await mkdtemp(path.join(os.tmpdir(),'hover-def-before-cap-'));
  t.after(() => rm(root,{recursive:true,force:true}));
  const file=path.join(root,'late.cpp');
  await writeFile(file, ['void LoadCfg(int);','void caller() {', ...Array(450).fill('  LoadCfg(0);'), '}',
    'void LoadCfg(int) {}', '// LoadCfg'].join('\n'));
  stateFor([uri(root)], f=>readFile(f,'utf8'));
  const {ProposalTargets,searchProposals}=await library;
  const targets=new ProposalTargets();
  const scope={rootUri:uri(root),cwd:root,localTarget:'.'};
  const batches:(readonly ProposalItem[])[]=[];
  await searchProposals('Lo',{scope,targets,logger:{warn(){}},emit:p=>{if (p.status==='ready') batches.push(p.items);}}).done;
  assert.deepEqual(batches.flat().map(x=>[x.name,x.kind,x.line]), [['LoadCfg','function',454]]);
});

test('单一搜索入口：真实 rg 按限定名找到对应实现，不混入其他类的同名方法', {skip: !hasRg}, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'hover-qualified-input-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'ability.cpp');
  const lines = [
    'void AnotherAbility::OnBackground() {}',
    'void UIAbility::OnBackground() {}',
    'void UIAbility::OnBackgrounded() {}',
    'void caller() { UIAbility::OnBackground(); }',
  ];
  await writeFile(file, lines.join('\n'));
  const state = stateFor([uri(root)], f => readFile(f, 'utf8'));
  const { searchProposals, ProposalTargets } = await library;
  const targets = new ProposalTargets();
  const scope = { rootUri: uri(root), cwd: root, localTarget: '.' };
  const query = 'UIAbility::OnBackground';
  const search = async (text: string) => {
    let result: readonly ProposalItem[] = [];
    await searchProposals(text, { scope, targets, logger: { warn() {} },
      emit: msg => { if (msg.status === 'ready') result = msg.items; },
    }).done;
    return result;
  };

  const fuzzy = await search(query);
  assert.equal(fuzzy[0]?.name, query);
  assert.ok(fuzzy.every(item => !item.usage && item.name.startsWith(query)));
  await targets.open(fuzzy[0]!.targetId);
  assert.deepEqual(state.opened[0]?.range.start, { line: 1, character: 5 });

  const lockedByName = await search(query + ' ');
  assert.ok(lockedByName.length > 0);
  assert.ok(lockedByName.every(item => item.name === query));
});


test('模糊查询：真实 rg 获取大小写、错字、漏字和多字的实现；短词不扩展编辑距离', {skip:!hasRg}, async t => {
  const root=await mkdtemp(path.join(os.tmpdir(),'hover-one-edit-'));
  t.after(() => rm(root,{recursive:true,force:true}));
  await writeFile(path.join(root,'example.cpp'), [
    'void ReadConfig();',
    'void ReadConfig() {}',
    'void ReadConfigLater() {}',
    'void RealConfig() {}',
    'void Pay() {}',
    'void caller() { ReadConfig(); }',
  ].join('\n'));
  stateFor([uri(root)], f=>readFile(f,'utf8'));
  const {ProposalTargets,searchProposals}=await library;
  const targets=new ProposalTargets(), scope={rootUri:uri(root),cwd:root,localTarget:'.'};
  const run=async (query:string) => {
    let items:readonly ProposalItem[]=[];
    await searchProposals(query,{scope,targets,logger:{warn(){}},emit:p=>{if (p.final) items=p.items;}}).done;
    return items;
  };
  for (const query of ['readconfig','rE','ReadXonfig','ReadCnfig','ReadCoonfig','rcg']) {
    const items=await run(query);
    assert.ok(items.some(x=>x.name==='ReadConfig' && x.kind==='function' && x.line===2),query);
    assert.ok(items.every(x=>!x.usage && x.kind!=='declaration' && x.kind!=='text'),query);
  }
  const exact=await run('ReadConfig');
  assert.equal(exact[0]?.name,'ReadConfig');
  assert.ok(exact.findIndex(x=>x.name==='ReadConfigLater') < exact.findIndex(x=>x.name==='RealConfig'));
  assert.ok((await run('Pry')).every(x=>x.name!=='Pay'));
  assert.deepEqual(await run('readconfig '),[]);
  const locked=await run('ReadConfig ');
  assert.deepEqual(locked.map(x=>[x.name,x.kind]),[
    ['ReadConfig','function'],['ReadConfig','declaration'],['ReadConfig','usage'],
  ]);
});
