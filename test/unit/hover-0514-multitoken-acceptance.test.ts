/** Strong/relaxed local ranking acceptance: native ripgrep, no AI client or provider. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { register } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type * as vscode from 'vscode';
import type { ProposalItem } from '../../src/core/panel-model.ts';
import { createWebviewEnv, executePanel } from './helpers/mini-dom.ts';
import { renderPanelHtml } from './helpers/panel-html.ts';

const stubUrl='data:text/javascript,'+encodeURIComponent(`
const make=fsPath=>({fsPath,path:fsPath,scheme:'file',authority:'',toString:()=> 'file://'+fsPath});
export const env={};
export const workspace={};
export const commands={executeCommand:async()=>undefined};
export const Uri={file:make,joinPath:(base,...parts)=>make([base.fsPath,...parts].join('/'))};
`);
register('data:text/javascript,'+encodeURIComponent(`
export async function resolve(name,context,next) {
  return name==='vscode'?{url:${JSON.stringify(stubUrl)},shortCircuit:true,format:'module'}:next(name,context);
}`));
const hasRg=spawnSync('rg',['--version']).status===0;
const proposals=import('../../src/vscode/proposals.ts');
const ou=process.env.HOVER_AI_OH_RS_ROOT;

async function search(root: string, query: string) {
  const {searchProposals,ProposalTargets}=await proposals;
  const ru={fsPath:root,path:root,scheme:'file',authority:'',toString:()=> 'file://'+root} as vscode.Uri;
  const ready:Array<readonly ProposalItem[]> = [];
  await searchProposals(query,{scope:{rootUri:ru,cwd:root,localTarget:'.'},
    targets:new ProposalTargets(), logger:{warn(){}},emit:m=>{if(m.status==='ready')ready.push(m.items);}}).done;
  assert.ok(ready.length,'rg search produces ready rows');
  return {all:ready.flatMap(x=>x),end:ready.at(-1)!};
}

test('0.5.14 local symbols: omitted middle words are suggested below exact result; no AI, no usages or prototypes',
  {skip:!hasRg},async t=>{
    const root=await mkdtemp(path.join(os.tmpdir(),'hover-rs-node-'));
    t.after(()=>rm(root,{recursive:true,force:true}));
    const longGap='RS'+'Z'.repeat(45)+'Node';
    await writeFile(path.join(root,'render.h'),[
      'class RSC_EXPORT RSNode { };',
      'class RSB_EXPORT RSRenderNode : public Node { };',
      'class RSB_EXPORT RSRenderServiceNode : public Node { };',
      `class ${longGap} { };`,
      'class RSNodeFactory { };',
      'void RSNode::ResetExtendModifierDirty() { }',
      'bool RSNode::CanResetOpacity() { return true; }',
      'class RandomSurfaceNotes { };',
      'class RandomSurfaceUnrelatedNeverOscillateDebugElse { };',
      'class RSNodePrototype;',
      '// RSNode plain text only',
      'void use() { auto x = RSNode(); }',
    ].join('\n'));
    const {all,end}=await search(root,'rsnode');
    const names=end.map(x=>x.name);
    const exact=names.indexOf('RSNode'), render=names.indexOf('RSRenderNode'), service=names.indexOf('RSRenderServiceNode');
    assert.equal(exact,0,'literal exact must rank first; got '+JSON.stringify(names));
    assert.ok(render>exact && service>render,'real missing-middle alternatives expected in gap order: '+JSON.stringify(names));
    assert.ok(names.indexOf(longGap)>service,'remembered pieces can span more than the old 24-character gap');
    for (const weak of ['RandomSurfaceNotes','RandomSurfaceUnrelatedNeverOscillateDebugElse']) {
      assert.ok(!names.includes(weak)||names.indexOf(weak)>service,
        'an unrelated subsequence or weak near-acronym must follow remembered complete chunks: '+JSON.stringify(names));
    }
    for(const method of names.filter(name=>name.startsWith('RSNode::'))) {
      assert.ok(names.indexOf(method)>render, 'unrelated member leaf must not outrank RSRenderNode: '+method);
    }
    assert.ok(all.every(item=>!item.usage&&item.kind!=='declaration'&&item.kind!=='text'));
  });

test('0.5.14 local symbols: separate missing-middle recall survives the broad subsequence cap',
  {skip:!hasRg}, async t=>{
    const root=await mkdtemp(path.join(os.tmpdir(),'hover-rs-coverage-'));
    t.after(()=>rm(root,{recursive:true,force:true}));
    const decoys=Array.from({length:420},(_,i)=>
      `class randomsurfaceunrelatedneveroscillatedebugelse${i} { };`);
    await writeFile(path.join(root,'many-definitions.h'), [...decoys,
      'class RSC_EXPORT RSNode { };',
      'class RSB_EXPORT RSRenderNode { };',
      'class RSB_EXPORT RSRenderServiceNode { };',
    ].join('\n'));
    const {end}=await search(root,'rsnode');
    const names=end.map(row=>row.name);
    assert.equal(names[0],'RSNode');
    assert.ok(names.indexOf('RSRenderNode')>0,'gap-matched definition absent after 420 weak matches: '+JSON.stringify(names));
    assert.ok(names.indexOf('RSRenderServiceNode')>names.indexOf('RSRenderNode'),
      'second gap-matched definition missing or incorrectly sorted');
    const weaker=names.findIndex(name=>name.startsWith('randomsurface'));
    assert.ok(weaker<0||weaker>names.indexOf('RSRenderServiceNode'));

    // Render the actual local results before any AI sorting is applied.
    const env=createWebviewEnv(await renderPanelHtml());
    const panel=executePanel(readFileSync(path.resolve('media/panel.js'),'utf8'),env);
    const input=env.document.getElementById!('propose-input')!;
    input.value='rsnode';
    input.dispatchEvent({type:'input'});
    await new Promise(resolve=>setTimeout(resolve,350));
    assert.deepEqual(env.posted.at(-1),{type:'find-proposals',query:'rsnode'});
    await panel.post({type:'find-proposals',query:'rsnode',status:'ready',items:end,final:true});
    const list=env.document.getElementById!('propose-list')!;
    assert.equal(list.hidden,false);
    const visible=list.querySelectorAll('.panel-proposal-name').map(node=>node.textContent);
    assert.deepEqual(visible.slice(0,3),['RSNode','RSRenderNode','RSRenderServiceNode']);

  });

test('0.5.14 local symbols: exact trailing space does not widen to omitted middle words',
  {skip:!hasRg},async t=>{
    const root=await mkdtemp(path.join(os.tmpdir(),'hover-rs-exact-'));
    t.after(()=>rm(root,{recursive:true,force:true}));
    await writeFile(path.join(root,'a.cpp'),[
      'class RSNode { };',
      'class RSRenderNode { };',
      'class RSRenderServiceNode { };',
      'void Use() { RSNode local; }',
    ].join('\n'));
    const {end}=await search(root,'RSNode ');
    assert.ok(end.length);
    assert.ok(end.every(row=>row.name==='RSNode'),'exact-mode only permits full matching symbol name');
  });

test('0.5.14 upstream OpenHarmony headers: exact RSNode and RSB_EXPORT RSRenderNode remain discoverable from rsnode',
  {skip:!hasRg||!ou},async ()=>{
    const {end}=await search(ou!,'rsnode');
    const target=end.find(row=>row.name==='RSRenderNode'&&row.path.endsWith('rs_render_node.h'));
    assert.equal(end[0]?.name,'RSNode');
    assert.ok(end.some(row=>row.name==='RSNode'&&row.path.endsWith('rs_node.h') && row.line===112 && row.kind==='class'));
    assert.ok(target,'real RSRenderNode class must not be discarded as an export macro or usage: '+end.map(x=>x.name).join(','));
    assert.equal(target.line,99);
    assert.equal(target.column,18);
    assert.equal(target.kind,'class');
    assert.equal(target.usage,false);
    const ownerMethod=end.findIndex(row=>row.name==='RSNode::ResetExtendModifierDirty');
    assert.ok(ownerMethod<0 || ownerMethod>end.indexOf(target),'owning class alone must not outrank related definitions');
  });

test('0.5.14 host ranking: case-folded exact definition stays first even when AI prefers alternatives', async ()=>{
  const {PanelController}=await import('../../src/vscode/panel.ts');
  const row=(name:string):ProposalItem=>({targetId:name,name,path:'rs.cpp',line:1,kind:'class',usage:false,signature:'class '+name});
  const exact=row('RSNode'), nearby=row('RSRenderNode'), weak=row('RandomSurfaceUnrelatedNeverOscillateDebugElse');
  const sent:Array<{type:string;filter?:string;items?:ProposalItem[]}>=[];
  let seen:(message:unknown)=>void=()=>{};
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
  let calls=0;
  const controller=new PanelController({
    extensionUri:{fsPath:'/ext',path:'/ext',scheme:'file',toString:()=> 'file:///ext'} as never,
    requestLayer:async()=>({kind:'failed',message:'Not used'}),
    requestFollowup:async()=>'',locate:async()=>{},copy:async()=>{},log(){},
    autoRecommendProposals:()=>true,
    filterProposals:async()=>{
      calls++;
      return {status:'filtered',items:[weak,nearby,exact],reasons:{[weak.targetId]:'mock preference'}};
    },
  });
  try {
    controller.resolveWebviewView(fake as never,{} as never,{} as never);
    seen({type:'ready'});
    controller.postProposals({query:'rsnode',status:'ready',items:[exact,nearby,weak],final:true});
    await new Promise<void>(resolve=>setImmediate(resolve));
    assert.equal(calls,1,'actual automatic host rank hook executed');
    const ranked=sent.find(x=>x.type==='find-proposals'&&x.filter==='applied');
    assert.equal(ranked?.items?.[0]?.name,exact.name,'AI cannot move a case-only exact symbol down');
  } finally { controller.dispose(); }
});
