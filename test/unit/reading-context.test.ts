import assert from 'node:assert/strict';
import test from 'node:test';
import { register } from 'node:module';
import path from 'node:path';
import os from 'node:os';
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink } from 'node:fs/promises';
import type * as vscode from 'vscode';
import { askCodeAnalysis, explainCodeAnalysis, type CodeAnalysisInput } from '../../src/core/code-analysis.ts';
import type { CompleteOptions, CompletionResult } from '../../src/core/llm/client.ts';

const shim = 'data:text/javascript,' + encodeURIComponent(`
const ctx = () => globalThis.__hoverReading;
export const workspace = { get isTrusted() { return ctx().trusted }, getWorkspaceFolder: u => ctx().folder(u),
 fs: { readFile: u => ctx().read(u) }, openTextDocument: u => ctx().open(u) };
export const commands = { executeCommand: (c, ...args) => ctx().command(c, args) };
export function Range(start,end) { this.start=start; this.end=end; }
Range.prototype.isEqual = function (r) { return this.start.line === r.start.line && this.start.character === r.start.character
 && this.end.line === r.end.line && this.end.character === r.end.character; };
export const TextEditorRevealType = { InCenterIfOutsideViewport: 2 };
export const window = { showTextDocument: (d, o) => ctx().show(d, o) };
export function Position(line,character) { this.line=line; this.character=character; }
export const SymbolKind = { Function: 11, Method: 5, Constructor: 8 };
export const Uri = { joinPath: (u, p) => ctx().uri(u.fsPath + '/' + p) };
`);
register('data:text/javascript,' + encodeURIComponent(`export async function resolve(s,c,next){return s==='vscode'?{url:${JSON.stringify(shim)},shortCircuit:true}:next(s,c)}`));
const api = import('../../src/vscode/reading-tools.ts');
const pos = (line: number, character = 0) => ({ line, character });
const uri = (p: string): vscode.Uri => ({ fsPath:p, path:p, scheme:'file', authority:'', toString:()=> 'file://' + p,
  with: ({ path: change }: {path:string})=>uri(change) } as vscode.Uri);
const range = (line: number, size=4) => ({ start:pos(line), end:pos(line,size), contains:()=>true } as unknown as vscode.Range);
const input: CodeAnalysisInput = { kind:'selection', subtitle:'main.cpp:21', material:'f();', range:{start:21,end:21} };
const reply = (value: unknown): CompletionResult => ({ text:JSON.stringify(value), usage:{promptTokens:20, completionTokens:12} } as CompletionResult);
const reading = { summary:'f 返回 42', steps:[], variables:[] };
const action = {action:'selection_definition',args:{symbol:'f'}};
function makeDoc(p: string, text: string) {
  const lines = text.split('\n');
  return { uri:uri(p), version:1, isClosed:false, lineCount:lines.length, validateRange:(r:vscode.Range)=>r,
    lineAt:(n:number)=>({text:lines[n]}), getText: (r?: vscode.Range)=> r ? lines[r.start.line] : text,
    offsetAt:(q:{line:number; character:number}) => lines.slice(0,q.line).join('\n').length+(q.line ? 1 : 0)+q.character,
    positionAt:(n:number) => {const prefix=text.slice(0,n).split('\n');return pos(prefix.length-1,prefix.at(-1)!.length);} };
}
async function setup(t: {after:(cb:()=>Promise<void>)=>void}) {
  const tmp=await mkdtemp(path.join(os.tmpdir(),'hover-reading-')); t.after(()=>rm(tmp,{recursive:true,force:true}));
  const root=path.join(tmp,'repo'), anchor=path.join(root,'main.cpp'), target=path.join(root,'def.cpp');
  await mkdir(root); const initial = Array.from({length:49},(_,i)=>i===20?'f();':`// surrounding row ${i+1}`).join('\n');
  const def='int f() {\n  return 42;\n}';
  await Promise.all([writeFile(anchor,initial),writeFile(target,def),writeFile(path.join(root,'CMakeLists.txt'),'project(demo)')]);
  const doc=makeDoc(anchor,initial), opened:string[]=[];
  const files=new Map([[anchor,doc],[target,makeDoc(target,def)]]);
  const state={trusted:true,root,uri, dest:target,
    folder:(u:vscode.Uri)=>u.fsPath.startsWith(root+'/')?{uri:uri(root)}:undefined,
    read:(u:vscode.Uri)=>readFile(u.fsPath),
    open:async(u:vscode.Uri)=>{opened.push(u.fsPath);return files.get(u.fsPath) ?? makeDoc(u.fsPath,await readFile(u.fsPath,'utf8'));},
    command:async(c:string,_args:unknown[]):Promise<unknown> => c==='vscode.executeDefinitionProvider' ? [{uri:uri(state.dest),range:{start:pos(0,4)}}] : [],
  };
  Object.assign(globalThis,{__hoverReading:state});
  const {createReadingTools}=await api;
  const create=()=>createReadingTools({ document: doc as unknown as vscode.TextDocument, version:1, range:range(20) });
  const tools=create()!;
  return {tmp,root,target,doc,files,opened,state,tools,create};
}
test('first explanation and follow-up execute grounded tools, preserving structured output and file:line evidence',async t=>{
  const {tools}=await setup(t); const signal=new AbortController().signal;
  const run=async (first:boolean) => {
    const requests:CompleteOptions[]=[];
    const complete=async(o:CompleteOptions)=>{
      requests.push(o); const system=o.messages[0]!.content;
      if (requests.length === 1) { assert.match(system,/selection_definition/); assert.match(system,/选区内只出现一次的标识符/); }
      if(requests.length===1) return reply(action);
      const text=o.messages.map(m=>m.content).join('\n');assert.match(text,/def.cpp:1-3/);assert.match(text,/return 42/);
      return reply(first?reading:{action:'answer',answer:'def.cpp:2 返回 42。'});
    };
    if(first) assert.deepEqual((await explainCodeAnalysis(input,complete,signal,tools)).reading,reading);
    else assert.match(await askCodeAnalysis(input,{reading},'实现返回什么？',[],complete,signal,tools),/42/);
    assert.equal(requests.length,2);
  };
  await run(true); await run(false);
  const wider=await tools.execute('selection_context',{},signal);
  assert.equal(wider.ok,true); assert.match(wider.text,/surrounding row 20\b/);assert.doesNotMatch(wider.text,/surrounding row 1\b/);
  assert.ok(wider.text.length<=2600);
});
test('unsupported model paths, hidden files, nested projects, symlink redirects, and sensitive code never become tool evidence',async t=>{
  const {root,tmp,state,tools,opened}=await setup(t); const signal=new AbortController().signal;
  const ask=()=>tools.execute('selection_definition',{symbol:'f'},signal);
  assert.equal((await tools.execute('selection_definition',{symbol:'f',path:'x'},signal)).ok,false);
  assert.equal((await tools.execute('selection_definition',{symbol:'other'},signal)).ok,false);
  const outside=path.join(tmp,'other.cpp'); await writeFile(outside,'int f();');
  const link=path.join(root,'alias.cpp'); await symlink(outside,link);
  const nested=path.join(root,'nested'); await mkdir(nested); await writeFile(path.join(nested,'CMakeLists.txt'),'project(other)');
  const protectedFiles=['.private.cpp','token.cpp','keys.pem','nested/other.cpp'];
  for(const f of protectedFiles) await writeFile(path.join(root,f),'int f();');
  for(const dest of [outside,link,...protectedFiles.map(f=>path.join(root,f))]){
    state.dest=dest; assert.equal((await ask()).ok,false,dest);
  }
  assert.deepEqual(opened,[]);
  state.dest=path.join(root,'normal.cpp'); await writeFile(state.dest,'int f() {\n const char* api_key = "not-for-the-model";\n}');
  const result=await ask(); assert.equal(result.ok,false); assert.doesNotMatch(result.text,/not-for-the-model/);
});
test('changed target invalidates pending final response and future turns; history, disabled, and cancellation do not execute tools',async t=>{
  const {tools,files,target,create,state}=await setup(t);const signal=new AbortController().signal;
  let calls=0;
  await assert.rejects(explainCodeAnalysis(input,async()=>{
    if(++calls===1)return reply(action);
    files.get(target)!.version++; return reply(reading);
  },signal,tools),/源码或工作区已变更/);
  assert.equal(calls,2);
  await assert.rejects(askCodeAnalysis(input,{},'追问',[],async()=>{throw Error('unexpected');},signal,tools),/源码或工作区已变更/);
  const {sections}=await explainCodeAnalysis({...input,kind:'history'},async o=>{
    assert.doesNotMatch(o.messages[0]!.content,/selection_definition/);
    return reply({what:'A',behavior:'B',impact:'C'});
  },signal,tools);assert.equal(sections?.what,'A');
  await explainCodeAnalysis(input,async o=>{assert.doesNotMatch(o.messages[0]!.content,/selection_definition/);return reply(reading);},signal);
  state.trusted=false;assert.equal(create(),undefined);
  const controller=new AbortController();controller.abort();
  await assert.rejects(tools.execute('selection_context',{},controller.signal),{name:'AbortError'});
});
test('lookup times out without leaking late provider results or opening late target',async t=>{
  const {state,tools,target,opened}=await setup(t);let resolve!:(v:unknown)=>void;
  state.command=async()=>new Promise(r=>{resolve=r;});
  const alive=setTimeout(()=>{},3200);
  try {
    const result=await tools.execute('selection_definition',{symbol:'f'},new AbortController().signal);
    assert.equal(result.ok,false);
    resolve([{uri:uri(target), range:{start:pos(0,4)}}]);await new Promise(r=>setImmediate(r));assert.deepEqual(opened,[]);
  } finally {clearTimeout(alive);}
});

test('opt-out while provider is pending prevents opening target or sending a second request', async t => {
  const { state, opened, doc, target } = await setup(t);
  let enabled = true, requests = 0;
  const { createReadingTools } = await api;
  const tools = createReadingTools({document:doc as unknown as vscode.TextDocument, range:range(20), version:1,
    enabled:()=>enabled})!;
  state.command = async () => { enabled = false; return [{uri:uri(target), range:{start:pos(0,4)}}]; };
  await assert.rejects(explainCodeAnalysis(input, async () => { requests++; return reply(action); },
    new AbortController().signal, tools), /已变更/);
  assert.equal(requests, 1); assert.deepEqual(opened, []);
  assert.equal(createReadingTools({document:doc as unknown as vscode.TextDocument,range:range(20),version:1,
    enabled:()=>false}), undefined);
});

test('rejects oversized or independently-owned files before opening and caps UTF-8 evidence', async t => {
  const { root, state, tools, opened, doc } = await setup(t);
  const large = path.join(root, 'large.cpp');
  await writeFile(large,'x'.repeat(1_000_001));
  const nested = path.join(root,'external'); await mkdir(nested);
  await mkdir(path.join(nested,'.git')); const nestedFile=path.join(nested,'def.cpp');
  await writeFile(nestedFile,'int f(){}');
  const signal = new AbortController().signal;
  for (const dest of [large,nestedFile]) {
    state.dest=dest; assert.equal((await tools.execute('selection_definition',{symbol:'f'},signal)).ok,false);
  }
  assert.deepEqual(opened,[]);
  doc.lineAt = () => ({text:'测'.repeat(230)});
  const near = await tools.execute('selection_context',{},signal);
  assert.equal(near.ok,true); assert.ok(Buffer.byteLength(near.text) <= 2600);
});

test('selection capture does not fetch neighboring source even before the host decides history/opt-out',async t=>{
  const {doc}=await setup(t);
  const {captureSelectionAnalysis}=await import('../../src/vscode/code-analysis.ts');
  let neighbors=0;
  const document={...doc,languageId:'cpp',lineAt:()=>{neighbors++; throw Error('unexpected neighborhood read');}};
  const selection={...range(20),isEmpty:false};
  for(const scheme of ['file','git']) {
    const captured=captureSelectionAnalysis({document:{...document,uri:{...document.uri,scheme}},selection} as unknown as vscode.TextEditor);
    assert.ok('input' in captured);assert.equal(captured.input.context,undefined);
  }
  assert.equal(neighbors,0);
});

test('caller tool uses the captured function, excludes other projects, and returns its verified call site',async t=>{
  const {doc,root,tmp,state,tools,opened}=await setup(t);
  const caller=path.join(root,'caller.cpp'), outside=path.join(tmp,'outside.cpp');
  await writeFile(caller,'int invoke() { return f(); }');await writeFile(outside,'void x(){f();}');
  const invoked:string[]=[];
  state.command=async(name,args)=>{
    invoked.push(name);
    if(name==='vscode.executeDocumentSymbolProvider') return [{name:'f',kind:11,children:[],range:range(20),selectionRange:range(20)}];
    if(name==='vscode.prepareCallHierarchy') {
      assert.equal(args[0],doc.uri); return [{name:'f',uri:doc.uri,selectionRange:range(20)}];
    }
    if(name==='vscode.provideIncomingCalls') return [outside,caller].map(p=>({from:{uri:uri(p)},fromRanges:[range(0)]}));
    throw Error('unexpected provider');
  };
  const result=await tools.execute('selection_callers',{},new AbortController().signal);
  assert.equal(result.ok,true);assert.match(result.text,/caller.cpp:1-1/);
  assert.match(result.text,/return f\(\)/);assert.deepEqual(opened,[caller]);
  assert.deepEqual(invoked,['vscode.executeDocumentSymbolProvider','vscode.prepareCallHierarchy','vscode.provideIncomingCalls']);
});


test('follow-up cites a verified exact position; cross-turn, forged, stale and disabled links do not open', async t => {
  const {doc,state,target,files}=await setup(t);
  const {createFollowupReadingTools}=await api;
  const signal=new AbortController().signal;
  let enabled=true;
  const anchor={document:doc as unknown as vscode.TextDocument,version:1,range:range(20),enabled:()=>enabled};
  const toolkit=createFollowupReadingTools(anchor)!;
  const shown: {path:string; line:number; col:number}[]=[];
  Object.assign(state,{show:(d:vscode.TextDocument, o:vscode.TextDocumentShowOptions)=>{
    const selection=o.selection!;
    shown.push({path:d.uri.fsPath,line:selection.start.line,col:selection.start.character});
    return {revealRange() {}};
  }});
  const forged='0'.repeat(20);
  let calls=0;
  const answer=await askCodeAnalysis(input,{reading},'实现在哪里？',[],async o=>{
    if (++calls===1) return reply(action);
    const marker=o.messages.map(m=>m.content).join('\n').match(/\[\[src:[a-f0-9]{20}\]\]/)?.[0];
    assert.ok(marker);
    return reply({action:'answer',answer:'实现见 '+marker+'。杜撰 [[src:'+forged+']]'});
  },signal,toolkit.agent,true);
  const links=toolkit.linksFor(answer);
  assert.equal(links.length,1);
  assert.equal(links[0]!.label,'def.cpp:1');
  await assert.rejects(toolkit.openLink(forged),/没有这个源码/);
  await assert.rejects(createFollowupReadingTools(anchor)!.openLink(links[0]!.id),/没有这个源码/);
  assert.deepEqual(shown,[]);
  await toolkit.openLink(links[0]!.id);
  assert.deepEqual(shown,[{path:target,line:0,col:4}]);
  enabled=false;
  await assert.rejects(toolkit.openLink(links[0]!.id),/已变更/);
  enabled=true;
  files.get(target)!.version++;
  await assert.rejects(toolkit.openLink(links[0]!.id),/已变更/);
  assert.equal(shown.length,1);
});
