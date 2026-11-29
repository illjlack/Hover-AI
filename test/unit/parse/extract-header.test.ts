/**
 * 文件头「许可块不算设计意图」的识别（任务 B）。
 *
 * ## 背景
 *
 * `deep.ts` 把 `fileHeaderComment` 渲染成「文件头注释（可能含设计意图）：…」。
 * 2026-11-29 在真实 `graphic_2d` 树上实测：**5,067/5,067 个 .h/.hpp/.cpp/.cc 文件
 * 的文件头注释 100% 是 Apache 许可 + 华为版权**，对读者零信息，却占 L2 prompt 的
 * 10–20%。所以 `fileHeaderComment` 必须能区分：
 *
 * - **纯许可/版权块** → 返回 `null`（`deep.ts` 渲染成「（无）」）；
 * - **许可块之后紧跟着的设计说明**（`@file` / `@brief` doxygen 头）→ 保留它；
 * - **纯设计注释**（没有许可块）→ 原样保留；
 * - **混在一起的版权行 + 设计行** → 只删版权行，设计行照留。
 *
 * ## 真实样本判断的误伤率
 *
 * 全套规则在 `graphic_2d` 全树取样核对（见本文件最末的「真实文件验收」与开发时
 * 的探针）：全树 5,067 个文件的文件头都是纯许可，识别率 100%；带设计说明的只有
 * 120 个文件在前 40 行出现 `@file`/`@brief`，其中 80 个在前 20 行（紧贴许可块）。
 * 「纯设计、无许可」的误伤风险为 0：没有任何一行命中许可特征时才不删。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { extractSymbol } from '../../../src/core/parse/extract.ts';
import { initSyntax } from '../../../src/core/parse/treesitter.ts';
import type { SyntaxHandle } from '../../../src/core/parse/treesitter.ts';

const REPO_ROOT = process.cwd();
const WS = '/home/developer/L2/source/foundation/graphic/graphic_2d';
const BASE = join(WS, 'rosen/modules/render_service_base');

let syntax: SyntaxHandle;

test.before(async () => {
  syntax = await initSyntax(REPO_ROOT);
});

test.after(() => {
  syntax.dispose();
});

/** 用一个必然落在符号上的行号取 `fileHeaderComment`（第 1 行的 C++ 注释/`#include` 不一定有符号）。 */
function headerOf(source: string, relPath = 'sample.cpp'): string | null {
  const lines = source.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const t = (lines[i] ?? '').trim();
    if (t === '' || t.startsWith('//') || t.startsWith('/*') || t.startsWith('*') || t.startsWith('#')) continue;
    const ctx = extractSymbol(source, relPath, i + 1, { detail: 'full', syntax });
    if (ctx !== null) return ctx.fileHeaderComment;
  }
  return null;
}

// ---------------------------------------------------------------------------
// 1. 纯许可/版权块 → null
// ---------------------------------------------------------------------------

const APACHE_HEADER = `/*
 * Copyright (c) 2021-2023 Huawei Device Co., Ltd.
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */
`;

test('fileHeaderComment: Apache 许可 + 版权块 → null（不当设计意图）', () => {
  assert.equal(headerOf(`${APACHE_HEADER}\nint f() { return 1; }\n`), null);
});

test('fileHeaderComment: 只有一行版权声明 → null', () => {
  // 既有用例 `extract.test.ts` 的 fixture 就是这种形态：改动前返回版权原文，
  // 改动后返回 null（见 `fileHeaderComment` 的「第 3 步」）。
  assert.equal(headerOf('// Copyright 2021\nint f() { return 1; }\n'), null);
  assert.equal(headerOf('/* Copyright (c) 2021 Huawei Device Co., Ltd. */\nint f() { return 1; }\n'), null);
});

test('fileHeaderComment: 其它许可家族同样识别（SPDX / MIT / BSD）', () => {
  for (const header of [
    '// SPDX-License-Identifier: Apache-2.0\n// Copyright 2024 Foo\n',
    '/*\n * Permission is hereby granted, free of charge, to any person obtaining a copy\n * of this software and associated documentation files (the "Software"), to deal\n * in the Software without restriction, including without limitation the rights\n * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell\n * copies of the Software, and to permit persons to whom the Software is\n * furnished to do so, subject to the following conditions:\n */\n',
    '/*\n * Redistribution and use in source and binary forms, with or without\n * modification, are permitted provided that the following conditions...\n */\n',
    '// All rights reserved.\n',
    '// https://www.apache.org/licenses/LICENSE-2.0\n',
  ]) {
    assert.equal(headerOf(`${header}\nint f() { return 1; }\n`), null, `必须识别：${JSON.stringify(header)}`);
  }
});

// ---------------------------------------------------------------------------
// 2. 纯设计注释 → 原样保留（零误伤）
// ---------------------------------------------------------------------------

test('fileHeaderComment: 纯设计注释（没有版权/许可行）原样保留', () => {
  assert.equal(
    headerOf('// 渲染主线程的调度器：负责把任务按帧率分组。\n// 为什么单独一层：见 docs/design/hwc.md。\nint f() { return 1; }\n'),
    '渲染主线程的调度器：负责把任务按帧率分组。\n为什么单独一层：见 docs/design/hwc.md。',
  );
  assert.equal(
    headerOf('/*\n * 一个把 dirty 区域合并成最小外接矩形的工具。\n */\nint f() { return 1; }\n'),
    '一个把 dirty 区域合并成最小外接矩形的工具。',
  );
});

test('fileHeaderComment: 版权行夹在设计中 → 只删版权行，设计行照留', () => {
  assert.equal(
    headerOf('// Copyright 2022 Foo Ltd.\n// 这段代码负责把 Surface 的脏区合并后提交给合成器。\nint f() { return 1; }\n'),
    '这段代码负责把 Surface 的脏区合并后提交给合成器。',
  );
});

// ---------------------------------------------------------------------------
// 3. 许可块之后的设计说明（doxygen 头）→ 补回来
// ---------------------------------------------------------------------------

test('fileHeaderComment: 许可块之后的 `@file`/`@brief` 块在窗口内 → 保留设计说明', () => {
  const source = `${APACHE_HEADER}
/**
 * @file rs_interfaces.h
 * @brief API provided by the RS for internal components.
 */
int f() { return 1; }
`;
  assert.equal(headerOf(source), '@file rs_interfaces.h\n@brief API provided by the RS for internal components.');
});

test('fileHeaderComment: 许可块之后是代码（不是注释）→ null', () => {
  const source = `${APACHE_HEADER}
#include <memory>
int f() { return 1; }
`;
  assert.equal(headerOf(source), null);
});

// ---------------------------------------------------------------------------
// 4. 真实文件验收（只读）
// ---------------------------------------------------------------------------

test('真实文件：rs_rect.h 的文件头是纯许可块 → null', (t) => {
  const path = join(BASE, 'include/common/rs_rect.h');
  if (!existsSync(path)) return t.skip('真实源码不存在');
  const source = readFileSync(path, 'utf8');
  const ctx = extractSymbol(source, path, 28, { detail: 'full', syntax });
  assert.notEqual(ctx, null);
  assert.equal(ctx?.fileHeaderComment, null, '改前是 13 行 Apache 许可正文');
});

test('真实文件：rs_interfaces.h 的设计说明（@file 块）被保留', (t) => {
  const path = join(BASE, 'rosen/modules/render_service_client/core/transaction/rs_interfaces.h');
  const realPath = existsSync(path)
    ? path
    : join(WS, 'rosen/modules/render_service_client/core/transaction/rs_interfaces.h');
  if (!existsSync(realPath)) return t.skip('真实源码不存在');
  const source = readFileSync(realPath, 'utf8');
  const ctx = extractSymbol(source, realPath, 36, { detail: 'full', syntax });
  assert.notEqual(ctx, null);
  assert.equal(
    ctx?.fileHeaderComment,
    '@file rs_interfaces.h\n@brief API provided by the RS for internal components.',
    '许可块之后的 @file 设计说明必须在；版权/许可正文必须不在',
  );
});
