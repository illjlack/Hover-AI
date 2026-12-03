/**
 * `src/core/project/entry-open.ts` 的单元测试：选中一个地图条目后，到底打开哪个文件。
 *
 * 钉住的是**问题 2** 的原始形态：候选明确显示 `BUILD.gn` 的目标行，点下去却先
 * 打开了同目录的 README。旧 `openEntry` 无条件先找 README，于是 `entry.line`
 * 永远走不到。
 *
 * 这个文件里的用例全部按「决策表」逐行写：每一个 `kind` 各一条，外加「文件不存在
 * 绝不回退到 README」「行号越界夹到末行」两类边界。修复在纯函数里，所以它们能
 * 完整覆盖旧实现一行都测不到的路径。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  MODULE_DOC_NAMES,
  MODULE_MANIFEST_NAME,
  clampEntryLine,
  dirOfEntry,
  planEntryOpen,
} from '../../src/core/project/entry-open.ts';
import type { MapEntry } from '../../src/core/project/types.ts';

/** 用一组「存在的相对路径」造 `exists`。 */
function existing(paths: readonly string[]) {
  const set = new Set(paths);
  return (relPath: string): boolean => set.has(relPath);
}

function entry(kind: MapEntry['kind'], path: string, line?: number): MapEntry {
  return {
    path,
    kind,
    name: path.slice(path.lastIndexOf('/') + 1),
    summary: '',
    moduleId: '',
    ...(line === undefined ? {} : { line }),
  };
}

/* ------------------------------------------------------------------ */
/* 问题 2：非目录条目一律打开自己                                       */
/* ------------------------------------------------------------------ */

test('问题2：选中构建目标时打开 BUILD.gn 并定位到目标行，不打开同目录 README', async () => {
  const dir = 'foundation/graphic/graphic_2d/rosen/modules/render_service_base';
  // 复现条件就是**同目录同时存在 README 与构建文件**。
  const exists = existing([`${dir}/README.md`, `${dir}/BUILD.gn`]);
  const plan = await planEntryOpen(entry('target', `${dir}/BUILD.gn`, 832), exists);
  assert.deepEqual(plan, { kind: 'file', relPath: `${dir}/BUILD.gn`, line: 832 });
});

test('问题2：选中 bundle.json 时打开它自己，不打开同目录 README', async () => {
  const dir = 'foundation/graphic/graphic_2d';
  const exists = existing([`${dir}/README.md`, `${dir}/bundle.json`]);
  const plan = await planEntryOpen(entry('bundle', `${dir}/bundle.json`), exists);
  assert.deepEqual(plan, { kind: 'file', relPath: `${dir}/bundle.json` });
});

test('问题2：选中 README 条目时打开它自己（哪怕目录里还有 README.md）', async () => {
  const dir = 'base/security';
  const exists = existing([`${dir}/README.md`, `${dir}/README_zh.md`]);
  const plan = await planEntryOpen(entry('readme', `${dir}/README_zh.md`), exists);
  assert.deepEqual(plan, { kind: 'file', relPath: `${dir}/README_zh.md` });
});

test('问题2：条目指向的文件不见了 → 聚焦父目录，绝不回退到同目录 README', async () => {
  const dir = 'foundation/graphic/graphic_2d';
  const exists = existing([`${dir}/README.md`]);
  const plan = await planEntryOpen(entry('target', `${dir}/BUILD.gn`, 65), exists);
  assert.deepEqual(plan, { kind: 'reveal', dir, reason: 'missing-file' });
});

test('问题2：符号候选（kind=symbol）打开自身并跳到定义行', async () => {
  const path = 'foundation/graphic/graphic_2d/rosen/modules/rs_render_node.h';
  const exists = existing([path]);
  const plan = await planEntryOpen(entry('symbol', path, 85), exists);
  assert.deepEqual(plan, { kind: 'file', relPath: path, line: 85 });
});

/* ------------------------------------------------------------------ */
/* 目录条目：仍然优先模块文档                                           */
/* ------------------------------------------------------------------ */

test('目录：README_zh.md 优先于 README.md（与地图摘要的中文优先一致）', async () => {
  // 地图摘要取自中文 README（`scan.ts` 的 `CHINESE_README_NAMES` 优先），打开时若
  // 反过来优先英文 README，就会出现「摘要来自中文、点开却是英文」。
  const dir = 'foundation/graphic/graphic_2d';
  const exists = existing([`${dir}/README.md`, `${dir}/README_zh.md`]);
  const plan = await planEntryOpen(entry('dir', dir), exists);
  assert.deepEqual(plan, { kind: 'file', relPath: `${dir}/README_zh.md` });
});

test('目录：没有 README 时退到 bundle.json', async () => {
  const dir = 'base/security/accesscontrol';
  const exists = existing([`${dir}/bundle.json`]);
  const plan = await planEntryOpen(entry('dir', dir), exists);
  assert.deepEqual(plan, { kind: 'file', relPath: `${dir}/bundle.json` });
});

test('目录：文档与清单都没有 → 聚焦目录（no-doc）', async () => {
  const dir = 'third_party/empty';
  const plan = await planEntryOpen(entry('dir', dir), existing([]));
  assert.deepEqual(plan, { kind: 'reveal', dir, reason: 'no-doc' });
});

test('目录：MODULE_DOC_NAMES 的顺序即决策顺序，manifest 在其后', async () => {
  // 全部存在时选第一个；这条钉住「顺序」本身，防止有人调换数组元素。
  const dir = 'm';
  const all = [...MODULE_DOC_NAMES.map((name) => `${dir}/${name}`), `${dir}/${MODULE_MANIFEST_NAME}`];
  const plan = await planEntryOpen(entry('dir', dir), existing(all));
  assert.deepEqual(plan, { kind: 'file', relPath: `${dir}/${MODULE_DOC_NAMES[0]}` });
});

test('目录：工作区根（path 为空）的 README 也必须打开，不能跳过', async () => {
  // 旧实现有一句 `if (relPath === 'README.md' && dir === '') continue;`，于是根目录
  // 的 README 永远打不开，最后落到 `reveal('')`——用户点「（工作区根）」什么也没发生。
  const plan = await planEntryOpen(entry('dir', ''), existing(['README.md']));
  assert.deepEqual(plan, { kind: 'file', relPath: 'README.md' });
});

test('目录：MODULE_DOC_NAMES 覆盖扫描器认的全部 README 变体', async () => {
  // 扫描器的摘要来源名单与打开名单曾经各写一份并悄悄分叉：实测 `source/` 下 63 个
  // 目录的摘要来自一个「打开时认不出」的文件名。这里逐项比对，防止再次分叉。
  const scannerNames = [
    'README.md', 'README', 'README.txt', 'readme.md',
    'README_zh.md', 'README_ZH.md', 'README_zh.txt', 'readme_zh.md',
    'README-cn.md', 'README_CN.md',
  ];
  const missing = scannerNames.filter((name) => !MODULE_DOC_NAMES.includes(name));
  assert.deepEqual(missing, [], `打开名单缺少扫描器认的名字：${missing.join(', ')}`);
  // 反方向也要比：打开名单里多出来的名字会让每次「进入目录」都白试一个 `stat`，
  // 更糟的是新增名字若永远不存在，实际顺序就悄悄偏离了文档写明的优先级。
  const extra = MODULE_DOC_NAMES.filter((name) => !scannerNames.includes(name));
  assert.deepEqual(extra, [], `打开名单多了扫描器不收录的名字：${extra.join(', ')}`);
  // 中文名必须排在英文名之前，否则会出现「摘要来自中文、点开是英文」。
  const firstEnglish = MODULE_DOC_NAMES.findIndex((name) => name === 'README.md' || name === 'readme.md');
  const lastChinese = Math.max(
    MODULE_DOC_NAMES.indexOf('README_zh.md'),
    MODULE_DOC_NAMES.indexOf('README_CN.md'),
    MODULE_DOC_NAMES.indexOf('README-cn.md'),
  );
  assert.ok(lastChinese < firstEnglish, `中文 README 必须排在英文之前（中文最后一位 ${lastChinese}，英文第一位 ${firstEnglish}）`);
});

/* ------------------------------------------------------------------ */
/* 行号夹取与工具函数                                                  */
/* ------------------------------------------------------------------ */

test('clampEntryLine：缺失 / 非正数 / 非有限值 → undefined（不跳行）', () => {
  assert.equal(clampEntryLine(undefined, 100), undefined);
  assert.equal(clampEntryLine(0, 100), undefined);
  assert.equal(clampEntryLine(-3, 100), undefined);
  assert.equal(clampEntryLine(Number.NaN, 100), undefined);
});

test('clampEntryLine：超过行数时夹到末行', () => {
  assert.equal(clampEntryLine(999, 40), 40);
  assert.equal(clampEntryLine(41, 40), 40);
  assert.equal(clampEntryLine(7, 40), 7);
});

test('clampEntryLine：行数未知时原样返回（由执行层夹）', () => {
  assert.equal(clampEntryLine(120, undefined), 120);
  assert.equal(clampEntryLine(120.7, 0), 120);
});

test('planEntryOpen：行号越界时夹到 lineCount 并在计划里标 clamped', async () => {
  const path = 'a/BUILD.gn';
  const plan = await planEntryOpen(entry('target', path, 999), existing([path]), 40);
  assert.deepEqual(plan, { kind: 'file', relPath: path, line: 40, clamped: true });
});

test('dirOfEntry：目录条目取自身，文件条目取父目录', () => {
  assert.equal(dirOfEntry(entry('dir', 'a/b')), 'a/b');
  assert.equal(dirOfEntry(entry('target', 'a/b/BUILD.gn')), 'a/b');
  assert.equal(dirOfEntry(entry('target', 'BUILD.gn')), '');
});

test('非目录条目路径为空 → 聚焦工作区根（missing-file），不抛异常', async () => {
  const plan = await planEntryOpen(entry('target', ''), existing([]));
  assert.deepEqual(plan, { kind: 'reveal', dir: '', reason: 'missing-file' });
});
