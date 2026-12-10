/** Regression for scope while editing OpenHarmony graphics animation tests; uses real ripgrep. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { register } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type * as vscode from 'vscode';
import type { ProposalItem } from '../../src/core/panel-model.ts';
import { createWebviewEnv, executePanel } from './helpers/mini-dom.ts';
import { renderPanelHtml } from './helpers/panel-html.ts';

const perProcessKey='__hoverWorkspaceSearchTestFolders';
const stubUrl='data:text/javascript,'+encodeURIComponent(`
const make=(fsPath)=>({fsPath,path:fsPath,scheme:'file',authority:'',toString:()=> 'file://'+fsPath});
export const env={};
export const workspace={get workspaceFolders(){return globalThis[${JSON.stringify(perProcessKey)}];},getWorkspaceFolder:u=>(globalThis[${JSON.stringify(perProcessKey)}]||[]).filter(f=>u.scheme===f.uri.scheme&&u.authority===f.uri.authority&&(u.fsPath===f.uri.fsPath||u.fsPath.startsWith(f.uri.fsPath+'/'))).sort((a,b)=>b.uri.fsPath.length-a.uri.fsPath.length)[0]};
export const commands={executeCommand:async()=>undefined};
export const Uri={file:make,joinPath:(base,...parts)=>make([base.fsPath,...parts].join('/'))};
`);
register('data:text/javascript,'+encodeURIComponent(`
export async function resolve(name,context,next) {
  return name==='vscode'?{url:${JSON.stringify(stubUrl)},shortCircuit:true,format:'module'}:next(name,context);
}`));
const hasRg=spawnSync('rg',['--version']).status===0;
const oh=process.env.HOVER_AI_OH_RS_ROOT;
const packageHost=import('../../src/vscode/proposals.ts');

function uri(fsPath:string,scheme='file',authority='') {
  return {fsPath,path:fsPath,scheme,authority,toString:()=>scheme+'://'+authority+fsPath} as vscode.Uri;
}
type Coverage={totalRoots:number;scannedRoots:number;partial:boolean;limited:boolean};
type Batch={query:string;status:string;items:readonly ProposalItem[];final?:true;coverage?:Coverage};
async function fixture(t:import('node:test').TestContext, useUpstream=false, nearCount=15, sibling=false) {
  const dir=await mkdtemp(path.join(os.tmpdir(),'hover-workspace-scope-'));
  t.after(async()=>{ Reflect.deleteProperty(globalThis,perProcessKey);await rm(dir,{recursive:true,force:true});});
  const root=path.join(dir,'graphics'), near=path.join(root,'rosen','test','render_service_client','unittest','animation');
  const work=path.join(root,'rosen','modules','render_service_base','pipeline');
  const client=path.join(root,'rosen','modules','render_service_client','ui');
  await Promise.all([near,work,client].map(folder=>mkdir(folder,{recursive:true})));
  const enabled=path.join(near,'rs_node_animation_test.cpp');
  await writeFile(enabled,[
    'class RSNodeAnimationTest { };',
    ...Array.from({length:nearCount-1},(_,n)=>`class RSLocalAnimationTest${n} { };`),
    'class RSForwardDeclaredOnly;',
    'void Unrelated() { RSMissingImplementation(); }',
    '// RSOnlyComment',
  ].join('\n'));
  await writeFile(path.join(work,'priority.cpp'),'class RS { };\nclass RSRootPipeline { };\n');
  if(useUpstream) {
    await copyFile(path.join(oh!,'rs_render_node.h'),path.join(work,'rs_render_node.h'));
    await copyFile(path.join(oh!,'rs_node.h'),path.join(client,'rs_node.h'));
  } else {
    await writeFile(path.join(work,'rs_render_node.h'),'class RSB_EXPORT RSRenderNode { };\n');
    await writeFile(path.join(client,'rs_node.h'),'class RSC_EXPORT RSNode { };\n');
  }
  const local=uri(root), foreign=uri(path.join(dir,'support')), incompatible=uri(path.join(dir,'unsupported'),'vscode-remote','different-host');
  if(sibling) {
    await mkdir(foreign.fsPath);await mkdir(incompatible.fsPath);
    await writeFile(path.join(foreign.fsPath,'rs-support.cpp'),'class RS { };\n');
    await writeFile(path.join(incompatible.fsPath,'leak.cpp'),'class RS { };\n');
  }
  Reflect.set(globalThis,perProcessKey,(sibling?[local,foreign,incompatible]:[local]).map((u,index)=>({uri:u,index,name:path.basename(u.fsPath)})));
  const {proposalScopeOf,searchProposals,ProposalTargets}=await packageHost;
  const scope=proposalScopeOf({uri:uri(enabled)} as vscode.TextDocument);
  assert.equal(scope?.rootUri.fsPath,root,'active nested editor resolves larger workspace root');
  if(sibling) assert.deepEqual(scope?.otherRoots?.map(u=>u.fsPath),[foreign.fsPath],'same host roots only');
  async function call(query:string) {
    const seen:Batch[]=[];
    await searchProposals(query,{scope,targets:new ProposalTargets(),logger:{warn(){}},emit:m=>seen.push(m)}).done;
    const final=seen.filter(m=>m.status==='ready'&&m.final);
    assert.equal(final.length,1,'exactly one completed result');
    return {end:final[0]!,seen};
  }
  return {call};
}

function definitionsOnly(batches:readonly Batch[]) {
  assert.ok(batches.flatMap(batch=>batch.items).every(row=>!row.usage&&row.kind!=='declaration'&&row.kind!=='text'),
    'unlocked source search must return only definitions and implementations');
}

test('workspace scope: two-character rs from a dense nested editor reaches other OH folders',
  {skip:!hasRg},async t=>{
    const f=await fixture(t);
    const result=await f.call('rs');
    definitionsOnly(result.seen);
    assert.equal(result.end.items[0]?.name,'RS','root-only exact definition must outrank nearby classes: '+JSON.stringify(result.end.items.map(x=>x.name)));
    assert.ok(result.end.items.some(row=>row.name==='RSRenderNode' && row.path.endsWith('rs_render_node.h')),
      'global definition must remain visible even if nearby already has 15 hits');
    assert.ok(result.end.items.some(row=>row.name==='RSNodeAnimationTest'),'nearby definitions remain available');
  });

test('workspace scope: native rg finds upstream nodes from nested OH test and renders same global candidates',
  {skip:!hasRg||!oh},async t=>{
    const f=await fixture(t,true);
    const result=await f.call('rsnode');
    definitionsOnly(result.seen);
    const exact=result.end.items.find(row=>row.name==='RSNode'&&row.path.endsWith('rs_node.h'));
    const relaxed=result.end.items.find(row=>row.name==='RSRenderNode'&&row.path.endsWith('rs_render_node.h'));
    assert.equal(result.end.items[0]?.name,'RSNode');
    assert.equal(exact?.line,112);
    assert.equal(relaxed?.line,99);
    assert.equal(relaxed?.column,18);
    assert.ok(result.end.items.some(row=>row.name==='RSNodeAnimationTest'));

    const env=createWebviewEnv(await renderPanelHtml());
    const panel=executePanel(readFileSync(path.resolve('media/panel.js'),'utf8'),env);
    const input=env.document.getElementById!('propose-input')!;
    input.value='rsnode';
    input.dispatchEvent({type:'input'});
    await new Promise(resolve=>setTimeout(resolve,350));
    for(const batch of result.seen) await panel.post({type:'find-proposals',...batch});
    const names=env.document.querySelectorAll('.panel-proposal-name').map(node=>node.textContent);
    assert.equal(names[0],'RSNode');
    assert.ok(names.includes('RSRenderNode'));
  });

test('workspace scope: exact roots survive the cap of nearby definitions and isolate other hosts',
  {skip:!hasRg},async t=>{
    const f=await fixture(t,false,430,true);
    const result=await f.call('rs');
    definitionsOnly(result.seen);
    assert.equal(result.end.items[0]?.name,'RS');
    const roots=result.end.items.filter(row=>row.name==='RS');
    assert.equal(roots.length,2,'both compatible workspace roots contribute despite dense nearby results');
    assert.equal(new Set(roots.map(row=>row.scopeId)).size,2);
    assert.ok(roots.some(row=>row.path.endsWith('priority.cpp')));
    assert.ok(roots.some(row=>row.path.endsWith('rs-support.cpp')));
    assert.ok(result.end.items.every(row=>!row.path.includes('leak.cpp')));
    assert.equal(result.end.coverage?.totalRoots,2);
    assert.equal(result.end.coverage?.scannedRoots,2);
    assert.ok(result.end.items.length <= 400,'workspace list remains bounded');
    assert.equal(result.end.coverage?.limited,true,'over-cap fixture reports clipped list');
  });

const fullOh=process.env.HOVER_AI_OH_RS_FULL_ROOT;
test('whole official OpenHarmony module: rs and rsnode leave animation tests; engine classes visible',
  {skip:!hasRg||!fullOh},async t=>{
    const root=path.resolve(fullOh!);
    const module='source/foundation/graphic/graphic_2d/rosen';
    const active=path.join(root,module,'test/render_service/render_service_client/unittest/animation/rs_node_animation_test.cpp');
    const rootUri=uri(root);
    Reflect.set(globalThis,perProcessKey,[{uri:rootUri,index:0,name:'OpenHarmony'}]);
    t.after(()=>{Reflect.deleteProperty(globalThis,perProcessKey);});
    const {proposalScopeOf,searchProposals,ProposalTargets}=await packageHost;
    const scope=proposalScopeOf({uri:uri(active)} as vscode.TextDocument);
    assert.equal(scope?.rootUri.fsPath,root);
    assert.ok(scope?.currentPath?.endsWith('/animation/rs_node_animation_test.cpp'),'open the originally reported nested editor');
    const out=new Map<string,readonly ProposalItem[]>();
    for(const query of ['rs','rsnode','RSNode']) {
      const seen:Batch[]=[];
      await searchProposals(query,{scope,targets:new ProposalTargets(),logger:{warn(){}},emit:m=>seen.push(m)}).done;
      definitionsOnly(seen);
      const final=seen.filter(batch=>batch.status==='ready'&&batch.final);
      assert.equal(final.length,1);
      out.set(query,final[0]!.items);
    }
    assert.ok(out.get('rs')!.some(row=>row.path.includes('/rosen/modules/')),'short query must reach source outside tests');
    for(const query of ['rsnode','RSNode']) {
      const items=out.get(query)!;
      for(const [name,leaf,line] of [
        ['RSNode','rs_node.h',112],['RSRenderNode','rs_render_node.h',99],
      ] as const) {
        assert.ok(items.some(row=>row.name===name && row.kind==='class' && row.path.endsWith(leaf) && row.line===line),
          query+': expected '+name+' from engine source; got '+JSON.stringify(items.map(x=>[x.name,x.path])));
      }
    }
  });

test('whole-workspace status never mistakes pending or incomplete coverage for zero matches',async ()=>{
  const env=createWebviewEnv(await renderPanelHtml());
  const panel=executePanel(readFileSync(path.resolve('media/panel.js'),'utf8'),env);
  const input=env.document.getElementById!('propose-input')!;
  const label=env.document.getElementById!('propose-status')!;
  input.value='rs';
  input.dispatchEvent({type:'input'});
  await new Promise(resolve=>setTimeout(resolve,350));
  const post=async(final:boolean,scannedRoots:number,partial:boolean,limited:boolean)=>{
    await panel.post({type:'find-proposals',query:'rs',status:'ready',items:[],final,
      coverage:{totalRoots:2,scannedRoots,partial,limited}});
    return label.textContent;
  };
  const pending=await post(false,0,false,false);
  assert.match(pending,/正在搜索整个工作区/);
  assert.doesNotMatch(pending,/没有匹配/);
  const incomplete=await post(true,1,true,false);
  assert.match(incomplete,/全工作区搜索未完成/);
  assert.doesNotMatch(incomplete,/没有匹配/);
  const finished=await post(true,2,false,false);
  assert.match(finished,/没有匹配/,'true exhaustion can state no match');
  await panel.post({type:'find-proposals',query:'rs',status:'ready',final:true,
    items:[{targetId:'known',name:'RS',line:1,path:'node.h',kind:'class',usage:false,signature:'class RS'}],
    coverage:{totalRoots:2,scannedRoots:2,partial:false,limited:true}});
  assert.match(label.textContent,/已搜索全部/);
  assert.match(label.textContent,/结果已达显示上限/);

});

test('host ranking retains workspace coverage and final flags during and after automatic AI ranking',async ()=>{
  const {PanelController}=await import('../../src/vscode/panel.ts');
  const rows:ProposalItem[]=[{targetId:'def',name:'RSNode',path:'node.h',line:1,kind:'class',usage:false,signature:'class RSNode'}];
  const coverage:Coverage={totalRoots:2,scannedRoots:1,partial:true,limited:true};
  const sent:Array<{type:string;filter?:string;coverage?:Coverage;final?:true}>=[];
  let seen:(m:unknown)=>void=()=>{};
  const disposable=()=>({dispose(){}});
  const fake={
    visible:true,
    webview:{
      options:{},html:'',cspSource:'vscode-resource:',
      asWebviewUri:(u:unknown)=>u,
      postMessage:async(m:typeof sent[number])=>{sent.push(m);return true;},
      onDidReceiveMessage:(f:(m:unknown)=>void)=>{seen=f;return disposable();},
    },
    onDidDispose:disposable,onDidChangeVisibility:disposable,show(){},
  };
  const controller=new PanelController({
    extensionUri:uri('/ext'),
    requestLayer:async()=>({kind:'failed',message:'Not used'}),
    requestFollowup:async()=>'',locate:async()=>{},copy:async()=>{},log(){},
    autoRecommendProposals:()=>true,
    filterProposals:async()=>({status:'filtered',items:[...rows],reasons:{def:'mock'}}),
  });
  try {
    controller.resolveWebviewView(fake as never,{} as never,{} as never);
    seen({type:'ready'});
    controller.postProposals({query:'rsnode',status:'ready',items:rows,final:true,coverage});
    await new Promise<void>(resolve=>setImmediate(resolve));
    for(const filter of ['running','applied']) {
      const message=sent.find(row=>row.type==='find-proposals'&&row.filter===filter);
      assert.ok(message, 'AI sorting emits '+filter+' result');
      assert.deepEqual(message.coverage,coverage);
      assert.equal(message.final,true);
    }
  } finally {controller.dispose();}
});

test('workspace scope does not promote a loose file directory to a workspace',async t=>{
  const base=await mkdtemp(path.join(os.tmpdir(),'hover-loose-file-'));
  t.after(async()=>{Reflect.deleteProperty(globalThis,perProcessKey);await rm(base,{recursive:true,force:true});});
  const inside=path.join(base,'opened'),outside=path.join(base,'loose');
  await Promise.all([mkdir(inside),mkdir(outside)]);
  const loose=path.join(outside,'a.cpp');
  await writeFile(loose,'class RS { };');
  const {proposalScopeOf}=await packageHost;
  const document={uri:uri(loose)} as vscode.TextDocument;
  Reflect.set(globalThis,perProcessKey,[]);
  assert.equal(proposalScopeOf(document),null,'without any opened folders no workspace search is available');
  Reflect.set(globalThis,perProcessKey,[{uri:uri(inside),index:0,name:'opened'}]);
  const scope=proposalScopeOf(document);
  assert.equal(scope?.rootUri.fsPath,inside,'a loose active document must not change the opened workspace root');
});
