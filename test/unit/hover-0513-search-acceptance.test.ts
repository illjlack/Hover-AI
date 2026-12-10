/** Search regression acceptance with actual ripgrep and explicit mock language-service providers. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { register } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type * as vscode from 'vscode';
import { parseInboundMessage, type ProposalItem } from '../../src/core/panel-model.ts';
import { createWebviewEnv, executePanel } from './helpers/mini-dom.ts';
import { renderPanelHtml } from './helpers/panel-html.ts';

const moduleUrl = 'data:text/javascript,' + encodeURIComponent(`
const fixture=()=>globalThis.__hover0513Fixture;
const make=fsPath=>({fsPath,path:fsPath,scheme:'file',authority:'',toString:()=> 'file://'+fsPath});
export const env={};
export const workspace={openTextDocument: async uri=>fixture().open(uri)};
export const Uri={ file:make, joinPath:(base,...parts)=>make([base.fsPath,...parts].join('/'))};
export const Position=class { constructor(line,character) { this.line=line; this.character=character; }};
export const Range=class { constructor(a,b,c,d) { this.start=new Position(a,b); this.end=new Position(c,d); }};
export const commands={executeCommand:async (...args)=>fixture()?.execute(...args)};
`);
register('data:text/javascript,'+encodeURIComponent(`
export async function resolve(name, context, next) {
  return name === 'vscode' ? {url:${JSON.stringify(moduleUrl)}, shortCircuit:true,format:'module'} : next(name,context);
}`));

function uri(fsPath:string) {
  return {fsPath,path:fsPath,authority:'',scheme:'file',toString:()=> 'file://'+fsPath} as vscode.Uri;
}
const hasRg=spawnSync('rg',['--version']).status===0;
const symbol='NovaPulse';
const files: Record<string,string> = {
  'src.cpp': [
    'int NovaPulse(int value) { return value; }',
    'int NovaPulse(double value) { return (int)value; }',
    'int NovaPulseExtra(int value) { return value; }',
    'int LowerSimilar() { return 4; }',
  ].join('\n'),
  'api.h': 'int NovaPulse(int value);\nint NovaPulse(double value);\n',
  'calls.cpp': 'void Use() {\n  NovaPulse(1);\n  NovaPulse(2.0);\n  NovaPulseExtra(1);\n  // NovaPulse(99) is text only\n}\n',
};
const VscodeFixtureGlobal='__hover0513Fixture';

async function workspace(t:import('node:test').TestContext, multiRoot=false) {
  const base=await mkdtemp(path.join(os.tmpdir(),'hover-0513-acceptance-'));
  t.after(() => rm(base,{recursive:true,force:true}));
  const root=path.join(base,'selected');
  await mkdir(root);
  const foreign=path.join(base,'sibling');
  if(multiRoot) {
    await mkdir(foreign);
    await writeFile(path.join(foreign,'outside.cpp'),'void ForeignUse() { NovaPulse(999); }');
  }
  for(const [file,text] of Object.entries(files)) await writeFile(path.join(root,file),text);
  const {searchProposals,ProposalTargets}=await import('../../src/vscode/proposals.ts');
  const rootUri=uri(root);
  const scope={rootUri,cwd:root,localTarget:'.',otherRoots:multiRoot?[uri(foreign)]:undefined};
  const targets = new ProposalTargets();
  type Emission = {query:string;status:string;items:readonly ProposalItem[];final?:true};
  async function search(query:string,lockedTargetId?:string) {
    const emitted:Emission[]=[];
    await searchProposals(query,{scope,targets,lockedTargetId,logger:{warn(){}},emit:m=>emitted.push(m)}).done;
    const ready=emitted.filter(m=>m.status==='ready');
    assert.ok(ready.length,'at least one ready batch');
    return {items:ready.at(-1)!.items,all:ready.flatMap(m=>m.items)};
  }
  let mode: 'absent' | 'empty' | 'enable' | 'declOnly' | 'refsOnly' = 'absent';
  const providerCalls:string[]=[];
  const outside=uri(path.join(root,'..','other-project','other.cpp'));
  const loc=(target:vscode.Uri,line:number,character:number)=>({uri:target,range:{
    start:{line,character},end:{line,character:character+symbol.length},
  }});
  Object.assign(globalThis,{[VscodeFixtureGlobal]:{
    async open(docUri:vscode.Uri) {
      assert.notEqual(docUri.fsPath,outside.fsPath,'foreign project must never open');
      const data=files[path.basename(docUri.fsPath)];
      assert.ok(data,'unexpected document '+docUri.fsPath);
      const lines=data.split('\n');
      return {uri:docUri,lineCount:lines.length,version:1,lineAt:(n:number)=>({text:lines[n]})};
    },
    async execute(cmd:string,_uri:vscode.Uri,_pos:unknown) {
      providerCalls.push(cmd);
      if(mode==='absent') return undefined;
      if(mode==='empty') return [];
      if(cmd==='vscode.executeDeclarationProvider') return mode==='refsOnly'?[]:[loc(uri(path.join(root,'api.h')),0,4)];
      if(cmd==='vscode.executeReferenceProvider') return mode==='declOnly'?[]:[loc(uri(path.join(root,'calls.cpp')),1,2),loc(outside,0,2)];
      return undefined;
    },
  }});
  t.after(() => { Reflect.deleteProperty(globalThis,VscodeFixtureGlobal); });
  return { search,providerCalls,providerOn:(state: typeof mode ='enable')=>{mode=state;} };
}

test('0.5.13 acceptance: mixed case and single substitution, missing or extra letter reach definitions with real rg',
  {skip:!hasRg}, async t=>{
    const h=await workspace(t);
    const variants=['nO','nOvApULse','NovaPxlse','NovaPuse','NovaPuulse','XovaPulse'];
    const results: Record<string,string[]> = {};
    for(const query of variants) {
      const {items,all} = await h.search(query);
      assert.ok(all.every(row=>!row.usage && row.kind!=='declaration' && row.kind!=='text'),
        'initial search remains definitions-only');
      results[query]=items.map(row=>row.name);
    }
    const missing=variants.filter(query=>!results[query]!.includes(symbol));
    assert.deepEqual(missing,[],'queries missing target: '+JSON.stringify(results));
    assert.deepEqual((await h.search('NOVAPULSE ')).items, [], 'manually exact case remains exact');
    assert.deepEqual((await h.search('NovaPxlse ')).items, [], 'trailing-space exact query must not expand typos');
  });

test('0.5.13 acceptance: locked symbol keeps selected definition and reveals exact-name references if no provider',
  {skip:!hasRg}, async t=>{
    const h=await workspace(t,true);
    const initial=(await h.search(symbol)).items;
    const chosen=initial.find(row=>row.name===symbol && row.line===1)!;
    assert.ok(chosen);
    const locked=(await h.search(symbol+' ',chosen.targetId)).items;
    assert.ok(locked.some(row=>row.path.endsWith('src.cpp') && row.line===1 && row.kind==='function'),'selected definition retained');
    assert.ok(locked.some(row=>row.path.endsWith('api.h') && row.kind==='declaration'),'fallback supplies declaration');
    assert.ok(locked.some(row=>row.path.endsWith('calls.cpp') && row.usage===true),'fallback supplies references');
    assert.ok(locked.every(row=>row.name===symbol),'exact lock cannot include competing prefixed name');
    assert.ok(locked.every(row=>row.kind!=='text'&&!row.path.includes('outside.cpp')),
      'fallback must exclude comments and sibling workspace root');
    assert.ok(locked.filter(row=>row.usage || row.kind==='declaration').every(row=>row.sameNameMatch===true),
      'unverified refs/declarations must be labeled same-name matches');
    assert.ok(h.providerCalls.includes('vscode.executeReferenceProvider'));
  });

test('0.5.13 acceptance: working provider keeps overload-specific references, excludes other project and expired IDs',
  {skip:!hasRg}, async t=>{
    const h=await workspace(t);
    h.providerOn();
    const choice=(await h.search(symbol)).items.find(row=>row.name===symbol&&row.line===1)!;
    assert.ok(choice);
    const got=(await h.search(symbol+' ',choice.targetId)).items;
    assert.deepEqual(got.map(row=>[row.path,row.line,row.kind]),
      [['src.cpp',1,'function'],['api.h',1,'declaration'],['calls.cpp',2,'usage']]);
    assert.ok(got.every(row=>!row.sameNameMatch),'successful semantic results need no fallback labels');
    const count=h.providerCalls.length;
    assert.deepEqual((await h.search(symbol+' ',choice.targetId)).items,[]);
    assert.equal(h.providerCalls.length,count,'stale target must neither call provider nor do same-name fallback');
  });

test('0.5.13 acceptance: partial provider does not mix overloads into its working reference results',
  {skip:!hasRg}, async t=>{
    const h=await workspace(t);
    h.providerOn('refsOnly');
    const chosen=(await h.search(symbol)).items.find(row=>row.name===symbol&&row.line===1)!;
    assert.ok(chosen);
    const locked=(await h.search(symbol+' ',chosen.targetId)).items;
    const refs=locked.filter(row=>row.usage);
    assert.deepEqual(refs.map(row=>[row.path,row.line,row.sameNameMatch]),
      [['calls.cpp',2,undefined]],'preserve semantic overload-specific refs, even when declaration provider is empty');
    assert.ok(locked.some(row=>row.kind==='declaration' && row.sameNameMatch));
    assert.ok(locked.filter(row=>row.sameNameMatch).every(row=>row.kind==='declaration'),
      'only the missing declaration category may receive tentative rows');
  });

test('0.5.13 acceptance: partial declaration provider preserves its verified result and adds only possible references',
  {skip:!hasRg}, async t=>{
    const h=await workspace(t);
    h.providerOn('declOnly');
    const chosen=(await h.search(symbol)).items.find(row=>row.name===symbol&&row.line===1)!;
    assert.ok(chosen);
    const locked=(await h.search(symbol+' ',chosen.targetId)).items;
    const declarations=locked.filter(row=>row.kind==='declaration');
    assert.deepEqual(declarations.map(row=>[row.path,row.line,row.sameNameMatch]),
      [['api.h',1,undefined]]);
    assert.ok(locked.some(row=>row.usage&&row.sameNameMatch),'locally matched refs must supplement missing provider refs');
  });

for (const mode of ['mouse','keyboard'] as const) {
  test(`0.5.13 acceptance: ${mode} reactivation locks the real candidate and shows possible references`,
    {skip:!hasRg}, async t=>{
      const h=await workspace(t);
      h.providerOn('empty');
      const env=createWebviewEnv(await renderPanelHtml());
      const panel=executePanel(readFileSync(path.resolve('media/panel.js'),'utf8'),env);
      const input=env.document.getElementById!('propose-input')!;
      const list=env.document.getElementById!('propose-list')!;
      const query=symbol;
      input.value=query;
      input.dispatchEvent({type:'input'});
      await new Promise(resolve=>setTimeout(resolve,350));
      assert.deepEqual(parseInboundMessage(env.posted.at(-1)),{type:'find-proposals',query});
      const {items}=await h.search(query);
      const chosen=items[0]!;
      assert.equal(chosen.name,symbol);
      await panel.post({type:'find-proposals',query,status:'ready',items,final:true});
      const activate=()=>mode==='mouse'
        ? list.querySelector('.panel-proposal-open')!.click()
        : input.dispatchEvent({type:'keydown',key:'Enter',preventDefault(){}});
      if(mode==='keyboard') input.dispatchEvent({type:'keydown',key:'ArrowDown',preventDefault(){}});
      activate();
      assert.deepEqual(env.posted.at(-1),{type:'open-proposal',targetId:chosen.targetId,activationId:1});
      await panel.post({type:'proposal-opened',targetId:chosen.targetId,activationId:1,ok:true});
      activate();
      const message=parseInboundMessage(env.posted.at(-1));
      assert.deepEqual(message,{type:'find-proposals',query:symbol+' ',lockedTargetId:chosen.targetId});
      const exact=symbol+' ';
      const sameName=await h.search(exact,chosen.targetId);
      await panel.post({type:'find-proposals',query:exact,status:'ready',items:sameName.items,final:true});
      assert.ok(list.querySelectorAll('.panel-proposal-tag').some(node=>node.textContent==='可能引用'));
      assert.match(env.document.getElementById!('propose-status')!.textContent,/同名/);
      assert.equal(env.document.querySelectorAll('.panel-find-input').length,1);
    });
}
