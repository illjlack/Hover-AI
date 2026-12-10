/** Public 0.5.12 acceptance of one search box, using the real Webview template and panel JS. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { parseInboundMessage } from '../../src/core/panel-model.ts';
import { createWebviewEnv, emptyPanelState, executePanel } from './helpers/mini-dom.ts';
import { renderPanelHtml } from './helpers/panel-html.ts';

async function webview() {
  const env = createWebviewEnv(await renderPanelHtml());
  const panel = executePanel(readFileSync(path.resolve('media/panel.js'),'utf8'), env);
  return { env, panel };
}
const debounce = () => new Promise(resolve => setTimeout(resolve, 350));

test('0.5.12 acceptance: one search input in the initial, empty, selection and history sidebar', async () => {
  const {env, panel} = await webview();
  const byId = env.document.getElementById!;
  function exactlyOne(mode:string) {
    const expected = byId('propose-input');
    assert.ok(expected, mode+' has the smart search input');
    const inputs = env.document.querySelectorAll('.panel-find-input');
    assert.equal(inputs.length, 1, mode+' has exactly one search node including hidden ones');
    assert.equal(inputs[0], expected);
    for (let node: typeof expected | null = expected; node; node = node.parentNode) {
      assert.equal(node.hidden,false, mode+' input remains visible');
    }
    assert.equal(byId('find-input'),null,mode+' has no leftover duplicate node');
  }
  exactlyOne('initial template');
  await panel.post({type:'state',payload:emptyPanelState()});
  exactlyOne('empty panel');
  for (const kind of ['selection','history']) {
    for (const status of ['loading','ready','failed']) {
      const codeAnalysis = { id:2,kind,status,subtitle:'src/current.cpp:8–10',sourceLine:8,
        ...(status === 'ready' ? {reading:{summary:'选区说明',steps:[],variables:[]},chat:{busy:false,turns:[]}} : {}) };
      await panel.post({type:'state',payload:{...emptyPanelState(),codeAnalysis}});
      exactlyOne(kind+'/'+status);
    }
  }
});

test('0.5.12 acceptance: same search field handles full/namespaced input, fuzzy and semantic lock', async () => {
  const {env,panel} = await webview();
  const input = env.document.getElementById!('propose-input')!;
  const name = 'UIAbility::OnBackground';
  async function type(value:string) {
    input.value=value;
    input.dispatchEvent({type:'input'});
    await debounce();
  }
  for (const query of ['OnBackground', name, name+' ', 'UAB']) {
    await type(query);
    assert.deepEqual(parseInboundMessage(env.posted.at(-1)),{type:'find-proposals',query});
  }
  await panel.post({type:'find-proposals',query:'UAB',status:'ready',items:[
    {targetId:'chosen-definition',name,path:'src/ui.cpp',line:12,usage:false,kind:'method'},
  ]});
  const press = (key:string) => input.dispatchEvent({type:'keydown',key,preventDefault(){}});
  press('ArrowDown');
  press('Enter');
  assert.deepEqual(env.posted.at(-1),{type:'open-proposal',targetId:'chosen-definition',activationId:1});
  await panel.post({type:'proposal-opened',targetId:'chosen-definition',activationId:1,ok:true});
  press('Enter');
  assert.equal(input.value,name+' ');
  assert.deepEqual(parseInboundMessage(env.posted.at(-1)),
    {type:'find-proposals',query:name+' ',lockedTargetId:'chosen-definition'});
  assert.equal(env.posted.some(m => m.type==='find-definition'),false);
});

test('0.5.12 acceptance: removing one search box keeps the existing command and old host protocol', () => {
  const manifest = JSON.parse(readFileSync(path.resolve('package.json'),'utf8'));
  const id = 'hoverAi.gotoFuzzy';
  assert.deepEqual(manifest.contributes.commands.find((c:{command:string})=>c.command===id),
    {command:id,title:'跳到相关定义…',category:'Hover AI'});
  const inPalette = manifest.contributes.menus?.commandPalette ?? [];
  assert.deepEqual(inPalette.find((c:{command:string;when?:string})=>c.command===id),
    {command:id,when:'false'},'legacy command palette visibility is unchanged from 0.5.11');
  assert.deepEqual(parseInboundMessage({type:'find-definition',query:' UIAbility::OnBackground '}),
    {type:'find-definition',query:'UIAbility::OnBackground'});
});

test('0.5.12 acceptance: qualified-name fallback waits for the final empty search result', async () => {
  const {env,panel} = await webview();
  const input = env.document.getElementById!('propose-input')!;
  const enter = () => input.dispatchEvent({type:'keydown',key:'Enter',preventDefault(){}});
  const fallbacks = () => env.posted.filter(m => m.type==='find-definition');
  async function type(query:string) {
    input.value=query;
    input.dispatchEvent({type:'input'});
    await debounce();
  }
  async function render(query:string, final?:true) {
    await panel.post({type:'find-proposals',query,status:'ready',items:[],final});
  }
  await type('Example');
  await render('Example',true);
  enter();
  assert.equal(fallbacks().length,0,'unqualified query uses only smart search');

  const query = 'UIAbility::InlineMethod';
  await type(query);
  await render(query);
  enter();
  assert.equal(fallbacks().length,0,'a preliminary no-match batch is not definitive');
  await render(query,true);
  enter();
  assert.deepEqual(parseInboundMessage(fallbacks().at(-1)),{type:'find-definition',query});

  const different = 'Different::InlineMethod';
  input.value=different;
  input.dispatchEvent({type:'input'});
  enter();
  assert.equal(fallbacks().length,1,'the old query eligibility does not apply to a new input');
});
