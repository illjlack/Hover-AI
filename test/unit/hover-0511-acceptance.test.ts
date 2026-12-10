/** Independent release guard: real search process plus real panel JS in the test DOM. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { register } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type * as vscode from 'vscode';
import { parseInboundMessage, type ProposalItem } from '../../src/core/panel-model.ts';
import { createWebviewEnv, executePanel, emptyPanelState } from './helpers/mini-dom.ts';
import { renderPanelHtml } from './helpers/panel-html.ts';

const stub = 'data:text/javascript,' + encodeURIComponent(
  `const make = fsPath => ({fsPath,path:fsPath,scheme:'file',authority:'',toString:()=> 'file://'+fsPath});
const fixture = () => globalThis.__hoverInternalAcceptanceFixture;
export const workspace = {openTextDocument: async uri => fixture().open(uri)};
export const env = {};
export const Position = class {constructor(line,character) { Object.assign(this,{line,character}); }};
export const Range = class {constructor(a,b,c,d) { this.start=new Position(a,b); this.end=new Position(c,d); }};
export const commands = {executeCommand:async (...args)=>fixture()?.execute(...args)};
export const Uri = {file:make, joinPath:(base,...parts) => make([base.fsPath,...parts].join('/'))};`,
);
register('data:text/javascript,' + encodeURIComponent(`
export async function resolve(name, context, next) {
  return name === 'vscode' ? {url: ${JSON.stringify(stub)}, shortCircuit:true,format:'module'} : next(name,context);
}`));

const hasRg = spawnSync('rg', ['--version']).status === 0;

test('0.5.11 acceptance: short fuzzy queries surface only actual definitions beyond the raw ripgrep hit cap', {skip: !hasRg}, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'hover-v102-search-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  const calls = Array.from({length: 80}, () => '  KickWatch(1);').join('\n');
  await writeFile(path.join(root, 'impl.cpp'), [
    'int KickWatch(int mode);',
    'void UseWatch() {', calls, '}',
    'int KickWatch(int mode)', '{', '  return mode;', '}',
    'int KickWatchAlternate(int mode) { return mode; }',
  ].join('\n'));
  const { ProposalTargets, searchProposals } = await import('../../src/vscode/proposals.ts');
  const rootUri = {fsPath: root, scheme: 'file', authority:'', toString: () => 'file://' + root} as vscode.Uri;
  async function search(query: string) {
    const batches: Array<readonly ProposalItem[]> = [];
    await searchProposals(query, {
      scope: {rootUri, cwd: root, localTarget:'.'},
      targets: new ProposalTargets(), logger: {warn() {}},
      emit: m => { if (m.status === 'ready') batches.push(m.items); },
    }).done;
    assert.ok(batches.length, 'expected at least one ready batch');
    return batches;
  }
  const fuzzy = await search('Ki');
  assert.ok(fuzzy.flat().every(row => !row.usage && row.kind !== 'declaration' && row.kind !== 'text'));
  assert.ok(fuzzy.at(-1)!.some(row => row.name === 'KickWatch' && row.line === 84),
    'the multiline definition after 80 same-file calls must reach the user');
  const locked = (await search('KickWatch ')).at(-1)!;
  assert.ok(locked.some(row => row.kind === 'declaration'), 'exact query exposes declaration');
  assert.ok(locked.some(row => row.usage && row.kind !== 'text'), 'exact query exposes real references');
  assert.ok(locked.every(row => row.name === 'KickWatch'), 'lock filters the competing prefix');
});

test('0.5.11 acceptance: AI rank has no manual control and late ranking keeps the highlighted target', async () => {
  const env = createWebviewEnv(await renderPanelHtml());
  const panel = executePanel(readFileSync(path.resolve('media/panel.js'), 'utf8'), env);
  const input = env.document.getElementById!('propose-input')!;
  input.value = 'Kick';
  input.dispatchEvent({type: 'input'});
  await new Promise(resolve => setTimeout(resolve, 350));
  assert.deepEqual(env.posted.at(-1), {type:'find-proposals', query:'Kick'});
  const findList = env.document.getElementById!('propose-list')!;
  const a = { targetId:'fuzzy-a',name:'KickWatch', subtitle:'src/one.cpp', path:'src/one.cpp', line:8, usage:false, kind:'function' };
  const b = {...a,targetId:'fuzzy-b', path:'src/two.cpp', line:13};
  await panel.post({type:'find-proposals', query:'Kick', status:'ready', items:[a,b]});
  assert.equal(Boolean(env.document.getElementById!('propose-filter')), false,
    'the former manual AI ranking control must not exist');
  const key = (key:string) => input.dispatchEvent({type:'keydown',key,preventDefault(){}});
  key('ArrowDown'); key('ArrowDown');
  assert.equal(input.getAttribute('aria-activedescendant'), findList.querySelectorAll('.panel-proposal-open')[1]?.id);
  await panel.post({type:'find-proposals', query:'Kick', status:'ready', items:[b,a], filter:'applied',
    filterReasons:{'fuzzy-b':'设备状态监视'}});
  assert.equal(input.getAttribute('aria-activedescendant'), findList.querySelectorAll('.panel-proposal-open')[0]?.id);
  key('Enter');
  assert.deepEqual(env.posted.at(-1), {type:'open-proposal',targetId:'fuzzy-b',activationId:1});
  await panel.post({type:'proposal-opened',targetId:'fuzzy-b',activationId:1,ok:true});
  key('Enter');
  assert.deepEqual(parseInboundMessage(env.posted.at(-1)),
    {type:'find-proposals',query:'KickWatch ',lockedTargetId:'fuzzy-b'});
});

test('0.5.11 acceptance: follow-up answers only link verified host source IDs', async () => {
  const env = createWebviewEnv(await renderPanelHtml());
  const panel = executePanel(readFileSync(path.resolve('media/panel.js'), 'utf8'), env);
  const id = 'verified-target-1';
  const codeAnalysis = {
    id: 22, kind: 'selection', status: 'ready', subtitle: 'src/current.cpp:8–10', sourceLine: 8,
    reading: { summary: '当前函数调用', steps: [], variables: [] },
    chat: { busy: false, turns: [{
      question: '这里调用了谁？',
      answer: '进入 KickWatch [[src:' + id + ']]。未知目标 [[src:forged-target]]。\n```cpp\n// [[src:' + id + ']]\n```',
      at: 1, bodyHash: null, sourceLinks: [{id, label: 'impl.cpp:84'}],
    }] },
  };
  await panel.post({type:'state',payload:{...emptyPanelState(),codeAnalysis}});
  const related = env.document.getElementById!('related');
  assert.ok(!related || related.hidden, 'related jumps is no longer a visible standalone block');
  const turns = env.document.getElementById!('turns')!;
  const links = turns.querySelectorAll('.followup-source-link');
  assert.equal(links.length, 1, 'unverified and code block markers must not become links');
  assert.match(links[0]!.textContent, /impl\.cpp:84/);
  assert.equal(links[0]!.getAttribute('data-source-id'), id);
  links[0]!.click();
  assert.deepEqual(parseInboundMessage(env.posted.at(-1)), {type:'openFollowupLink',id});
  const posted = env.posted.length;
  await panel.post({type:'state',payload:{...emptyPanelState(),codeAnalysis:{...codeAnalysis,id:23,kind:'history'}}});
  assert.equal(turns.querySelectorAll('.followup-source-link').length,0,'history shows no current-source jump link');
  links[0]!.click();
  assert.equal(env.posted.length,posted,'old detached links must not jump in a different analysis');

});

test('0.5.11 acceptance: trusted explicit follow-up is the only default live context reader', async () => {
  const {normalizeHoverSettings, readingContextAllowed} = await import('../../src/core/config.ts');
  const {settings} = normalizeHoverSettings({});
  const trustedCurrent = {trusted: true, live: true, current: true};
  assert.equal(readingContextAllowed(settings,'followup',trustedCurrent), true);
  assert.equal(readingContextAllowed(settings,'selection',trustedCurrent), false);
  assert.equal(readingContextAllowed(settings,'history',trustedCurrent), false);
  for (const unavailable of [
    {...trustedCurrent,trusted:false}, {...trustedCurrent,live:false}, {...trustedCurrent,current:false},
  ]) {
    assert.equal(readingContextAllowed(settings,'followup',unavailable), false);
  }
  const explicitOff = normalizeHoverSettings({followupTools:false}).settings;
  assert.equal(readingContextAllowed(explicitOff,'followup',trustedCurrent), false);
  const manifest = JSON.parse(readFileSync(path.resolve('package.json'), 'utf8'));
  assert.equal(manifest.contributes.configuration.properties['hoverAi.followupTools'].default, true);
  assert.equal(manifest.contributes.configuration.properties['hoverAi.selectionContextTools'].default, false);
});

test('0.5.11 acceptance: chosen overload lock only uses live semantic results for its bound source', async t => {
  const {ProposalTargets, searchProposals} = await import('../../src/vscode/proposals.ts');
  const {liveLineDigest} = await import('../../src/core/live-search.ts');
  const toUri = (p:string) => ({fsPath:p, scheme:'file', authority:'', toString:()=> 'file://'+p}) as vscode.Uri;
  const root = '/fixtures/internal-lock', rootUri = toUri(root);
  const scope = {rootUri, cwd: root, localTarget: '.'};
  const file = toUri(root+'/impl.cpp'), header = toUri(root+'/impl.h'), which = toUri(root+'/uses.cpp');
  const outside = toUri('/other-project/out.cpp');
  const def = 'int KickWatch(int mode) { return mode; }';
  const alt = 'int KickWatch(double mode) { return (int)mode; }';
  const decl = 'int KickWatch(int mode);';
  const use = '  KickWatch(1);';
  const inputFiles = new Map([
    [file.fsPath, [def,alt]], [header.fsPath,[decl]],
    [which.fsPath, ['void Use() {',use,'  KickWatch(2.0);','}']],
  ]);
  const position = (line:number,character:number)=>({line,character});
  const location = (uri:vscode.Uri,line:number,character:number) =>
    ({uri,range:{start:position(line,character),end:position(line,character+'KickWatch'.length)}});
  const calls: Array<{command:string,uri:vscode.Uri,cursor:{line:number;character:number}}> = [];
  Object.assign(globalThis,{__hoverInternalAcceptanceFixture:{
    async open(uri:vscode.Uri) {
      assert.notEqual(uri.fsPath,outside.fsPath,'foreign project never reaches source read');
      const rows = inputFiles.get(uri.fsPath)!;
      assert.ok(rows);
      return {uri,version:1,lineCount:rows.length,lineAt:(line:number) => ({text:rows[line]})};
    },
    async execute(command:string,uri:vscode.Uri,cursor:{line:number;character:number}) {
      calls.push({command,uri,cursor});
      assert.equal(uri.fsPath,file.fsPath);
      assert.deepEqual({line:cursor.line,character:cursor.character},position(0,4));
      if (command === 'vscode.executeDeclarationProvider') return [location(header,0,4)];
      if (command === 'vscode.executeReferenceProvider') return [location(which,1,2),location(outside,0,2)];
      return [];
    },
  }});
  t.after(() => Reflect.deleteProperty(globalThis,'__hoverInternalAcceptanceFixture'));
  const targets = new ProposalTargets();
  const definitions = () => targets.begin(scope).bind([def, alt].map((signature,idx) => ({
    id:'definition-'+idx, name:'KickWatch', path:'impl.cpp', line:idx+1,column:5,kind:'function',
    signature, sourceDigest:liveLineDigest(signature),
  })));
  const match = async (id:string) => {
    let items: readonly ProposalItem[] = [];
    await searchProposals('KickWatch ', {scope,targets, lockedTargetId:id,logger:{warn() {}},
      emit: m => { if (m.status === 'ready') items = m.items; }}).done;
    return items;
  };
  const first = definitions()[0]!;
  assert.deepEqual((await match(first.targetId)).map(row=>[row.path,row.line,row.kind]),
    [['impl.cpp',1,'function'],['impl.h',1,'declaration'],['uses.cpp',2,'usage']]);
  assert.equal(calls.length,2);
  assert.deepEqual(await match(first.targetId),[],'an expired ID must not perform a name-only search');
  assert.equal(calls.length,2,'an expired ID must not call the language provider');
});
