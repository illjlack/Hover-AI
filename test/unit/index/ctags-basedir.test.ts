/**
 * `createTagIndex` 的 `baseDir` 选项：**`file` 字段是相对路径**的索引。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 为什么需要这个选项
 * ─────────────────────────────────────────────────────────────────────────
 * 本仓库自建的 `.codeindex/*.tags` 里 `file` 是绝对路径（ctags 在源码树根运行），
 * 而 `ohos-wsl-reading` 生成的 `.reading-index/<scope>/generations/<gen>/tags` 里
 * `file` 是**相对 `_TAG_PROC_CWD` 的路径**。两种布局在 `findDefinitions` 之后必须
 * 统一成绝对路径：下游（打分、`relativePath`、`correctDrift` 的读文件、`findCallees`
 * 的路径比较）全部按绝对路径写。折一次比在每个调用点判断更不容易漏。
 *
 * 这里钉住三件事：
 * 1. 传 `baseDir` 后 `findDefinitions` / `findCallees` 返回**绝对路径**；
 * 2. 不传 `baseDir`（缺省）时行为与改造前**逐字节一致**——相对路径原样返回；
 * 3. `findCallees` 的**入参**用绝对路径也能命中相对路径的索引行。
 *
 * 全部在 `os.tmpdir()` 下现造文件，不依赖本机的 `L2/.reading-index`。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createTagIndex } from '../../../src/core/index/ctags.ts';

const CLEANUP: string[] = [];

test.after(() => {
  for (const dir of CLEANUP.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** 造一份 `file` 为相对路径的最小 tags，返回文件路径。 */
function writeRelativeTags(): string {
  const dir = mkdtempSync(join(tmpdir(), 'hover-ai-tags-basedir-'));
  CLEANUP.push(dir);
  const file = join(dir, 'tags');
  writeFileSync(
    file,
    [
      '!_TAG_FILE_FORMAT\t2\t/extended format/',
      '!_TAG_FILE_SORTED\t1\t/0=unsorted, 1=sorted, 2=foldcase/',
      // 头部声明了 `_TAG_FILE_SORTED 1`，行必须真的按字节序排：ReadConfig < SetTransactionFlags。
      `ReadConfig\trosen/modules/config.cpp\t12;"\tf\tline:12\tnamespace:OHOS::Rosen`,
      `SetTransactionFlags\trosen/modules/frame_rate_vote.cpp\t51;"\tf\tline:51\tclass:RSFrameRateVote`,
      '',
    ].join('\n'),
  );
  return file;
}

test('baseDir：相对 file 折成绝对路径，且 relativePath 仍按 rootDir 裁剪', () => {
  const tags = writeRelativeTags();
  const baseDir = '/srv/projects/L2';
  const index = createTagIndex(tags, { rootDir: baseDir, baseDir });

  const [entry] = index.findDefinitions('SetTransactionFlags');
  assert.equal(entry?.file, `${baseDir}/rosen/modules/frame_rate_vote.cpp`);
  assert.equal(index.relativePath(entry?.file ?? ''), 'rosen/modules/frame_rate_vote.cpp');
});

test('baseDir：缺省时相对路径原样返回（与改造前逐字节一致）', () => {
  const tags = writeRelativeTags();
  const index = createTagIndex(tags, { rootDir: '/ws' });
  const [entry] = index.findDefinitions('ReadConfig');
  assert.equal(entry?.file, 'rosen/modules/config.cpp', '不传 baseDir 时不能擅自改写 file 字段');
  assert.equal(index.relativePath(entry?.file ?? ''), null, '相对路径不在 rootDir 下，仍返回 null');
});

test('baseDir：findCallees 用绝对路径入参也能命中相对路径的索引行', () => {
  const tags = writeRelativeTags();
  const baseDir = '/srv/projects/L2';
  const index = createTagIndex(tags, { rootDir: baseDir, baseDir });

  const found = index.findCallees(`${baseDir}/rosen/modules/frame_rate_vote.cpp`, 51);
  assert.equal(found.length, 1, '路径比较必须先把索引行折成绝对路径，否则跨文件调用关系全失效');
  assert.equal(found[0]?.name, 'SetTransactionFlags');
  assert.equal(found[0]?.file, `${baseDir}/rosen/modules/frame_rate_vote.cpp`, '返回值同样要有绝对路径');
});

test('baseDir：索引里本来就是绝对路径时不受影响（不重复拼接）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hover-ai-tags-basedir-abs-'));
  CLEANUP.push(dir);
  const tags = join(dir, 'tags');
  writeFileSync(
    tags,
    [
      '!_TAG_FILE_SORTED\t1\t/0=unsorted, 1=sorted, 2=foldcase/',
      `ReadConfig\t/ws/rosen/modules/config.cpp\t12;"\tf\tline:12`,
      '',
    ].join('\n'),
  );
  const index = createTagIndex(tags, { rootDir: '/ws', baseDir: '/elsewhere' });
  assert.equal(index.findDefinitions('ReadConfig')[0]?.file, '/ws/rosen/modules/config.cpp');
});
