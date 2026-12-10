/**
 * 按名字全仓搜的宿主层：定位并执行 ripgrep，把命中流交给 `core/live-search.ts` 的纯逻辑。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 为什么用编辑器自带的 ripgrep
 * ─────────────────────────────────────────────────────────────────────────
 * 用户机器上不一定装了 `rg`；本项目也不想让用户先跑一次安装。VS Code 自己的搜索
 * 就是 ripgrep，二进制随应用发布（`<appRoot>/node_modules/@vscode/ripgrep-universal/
 * bin/<平台>-<架构>/rg`），存在就一定可执行。`vscode.env.appRoot` 是公开 API
 * （`@types/vscode@1.96` 有声明），所以不必依赖扩展 API 提案。
 *
 * 找不到自带 ripgrep 时退回 `PATH` 里的 `rg`（`findRipgrep` 因此总有一个候选路径）；
 * 两者都起不来时，`runLiveSearch` 返回 `failed: true`，调用方给出「没有搜索工具」的
 * 提示——绝不假装搜过（`failed` = 没查，`candidates: []` + `failed: false` = 查过没有，
 * 与 `core/index/cross-file-lookup.ts` 同一纪律）。
 */

import { spawn } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import path from 'node:path';
import * as vscode from 'vscode';

import { LiveHitCollector, LIVE_MAX_MATCHES, ContextualRipgrepRows } from '../core/live-search.ts';
import type { FuzzyCandidate } from '../core/fuzzy.ts';
import type { Logger } from '../core/log.ts';

/** ripgrep 可执行文件，和它的来源（用于日志与失败提示）。 */
export interface RipgrepBinary {
  path: string;
  source: 'bundled' | 'path';
}

/** 各平台/架构的二进制目录名（与 `@vscode/ripgrep-universal` 的布局一致）。 */
function platformDir(): string | null {
  const arch = process.arch === 'x64' ? 'x64' : process.arch === 'arm64' ? 'arm64' : null;
  if (arch === null) return null;
  if (process.platform === 'linux') return `linux-${arch}`;
  if (process.platform === 'darwin') return `darwin-${arch}`;
  if (process.platform === 'win32') return `win32-${arch}`;
  return null;
}

function isExecutable(candidate: string): boolean {
  try {
    accessSync(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * 找到可用的 ripgrep。先看编辑器自带的那份，再退回 `PATH` 里的 `rg`。
 *
 * 自带那份的路径依赖 `env.appRoot` 的形状：桌面版是应用根，Remote 形态下是
 * 服务器根，两者下面的 `node_modules/@vscode/ripgrep-universal` 布局相同。
 */
export function findRipgrep(): RipgrepBinary {
  const dir = platformDir();
  if (dir !== null) {
    const appRoot = vscode.env?.appRoot;
    if (typeof appRoot === 'string' && appRoot !== '') {
      const exe = process.platform === 'win32' ? 'rg.exe' : 'rg';
      const roots = ['node_modules', 'node_modules.asar.unpacked'];
      for (const root of roots) {
        for (const parts of [
          ['@vscode', 'ripgrep-universal', 'bin', dir, exe],
          [`@vscode/ripgrep-${dir}`, 'bin', exe],
          ['@vscode', 'ripgrep', 'bin', exe],
          ['vscode-ripgrep', 'bin', exe],
        ]) {
          const bundled = path.join(appRoot, root, ...parts);
          if (isExecutable(bundled)) return { path: bundled, source: 'bundled' };
        }
      }
    }
  }
  // PATH 里的 rg 不检查可执行位：spawn 失败时有明确的错误路径，不必在这里猜。
  return { path: process.platform === 'win32' ? 'rg.exe' : 'rg', source: 'path' };
}

/** 一次搜索的目标与预算。 */
export interface LiveSearchRequest {
  /** 用户输入。 */
  query: string;
  /** 搜索根目录（绝对路径）。 */
  cwd: string;
  /** 相对 `cwd` 的搜索目标，`.` 表示整个工作区。 */
  target: string;
  /** 时间预算（毫秒）。到点就停，返回已收集的部分。 */
  budgetMs: number;
  /** 当前文件相对 `cwd` 的路径，用于「同文件」加成。 */
  currentPath?: string;
  /** 取消信号。 */
  signal: AbortSignal;
  /** Keep only definitions before collector result limits are charged. */
  definitionsOnly?: boolean;
  /** Selected-symbol fallback retains declaration/reference-shaped rows only. */
  relatedOnly?: boolean;
  /** For the focused component scan, retain the best rows instead of the first. */
  retainBest?: boolean;
  workspaceResults?: boolean;
  focusedDeclarations?: boolean;
}

/** 一次搜索的结果。 */
export interface LiveSearchResult {
  candidates: FuzzyCandidate[];
  /** 是否因为时间预算或数量上限提前停。 */
  truncated: boolean;
  /** 子进程是否失败（找不到二进制、非零退出）。失败时 `candidates` 可能为空。 */
  failed: boolean;
  /** A resource/display cap dropped otherwise matching definitions. */
  limited?: boolean;
}

/** 累积 stdout 的缓冲上限：超了就直接砍断，避免异常输出把内存吃满。 */
const STDOUT_BUFFER_LIMIT = 8 * 1024 * 1024;
const RETAIN_BEST_MAX_ROWS = 80_000;
// A workspace query can emit up to ten context rows per text match. Give it a
// larger row budget than the compact locked fallback, still under the same timer.
const WORKSPACE_MAX_ROWS = 320_000;

/**
 * 跑一次 ripgrep，把命中喂给 `LiveHitCollector`。
 *
 * 三条停止条件：
 * 1. 达到 `LIVE_MAX_MATCHES`（collector 内部也会挡）；
 * 2. 时间预算到点（`budgetMs`）；
 * 3. 外部 `signal` 取消。
 *
 * 无论哪条都会 `SIGTERM` 子进程，500ms 未退再 `SIGKILL`，不留孤儿——这是硬要求：
 * 先前调试 clangd 时留下的孤儿进程把机器内存吃到爆，同样的错误不能在这里重演。
 *
 * 注意 `finish()` 之后的路径必须**自己清掉定时器与监听**：提前返回时 `resolve` 已经
 * 完成，但 `abort` 监听器若留在 `signal` 上，调用方每次中止都会重复触发一条已完成的
 * 搜索。
 */
export async function runLiveSearch(
  binary: RipgrepBinary,
  args: readonly string[],
  request: LiveSearchRequest,
  logger?: Pick<Logger, 'warn'>,
): Promise<LiveSearchResult> {
  const collector = new LiveHitCollector(request.retainBest ? request.query : undefined, request.workspaceResults);
  // 已经取消过就不必起进程了：调用方紧接着会检查 `signal.aborted` 并丢弃结果。
  if (request.signal.aborted) return { candidates: [], truncated: true, failed: false };
  return await new Promise<LiveSearchResult>((resolve) => {
    let settled = false;
    let truncated = false;
    let failed = false;
    let buffer = '';
    let stderr = '';
    let inputRows = 0;
    const child = spawn(binary.path, [...args], {
      cwd: request.cwd,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const rows = new ContextualRipgrepRows(hit => {
      if (request.focusedDeclarations) {
        const name = /[A-Za-z_]\w*$/u.exec(hit.matchText);
        if (!name) return;
        const start = hit.start ?? hit.text.indexOf(hit.matchText);
        if (start < 0) return;
        hit = { ...hit, start: start + name.index, matchText: name[0] };
      }
      collector.add(hit, { rootPath: request.cwd, currentPath: request.currentPath, definitionsOnly: request.definitionsOnly, relatedOnly: request.relatedOnly });
    });
    const finish = (): void => {
      if (settled) return;
      settled = true;
      rows.flush();
      clearTimeout(timer);
      request.signal.removeEventListener('abort', onAbort);
      // 已经结束就不必再发信号；还在跑就先礼后兵。
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGTERM');
        setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        }, 500).unref?.();
      }
      const candidates = collector.rank(request.query);
      resolve({ candidates, truncated, failed, limited: collector.limited || collector.size > candidates.length });
    };

    const timer = setTimeout(() => {
      truncated = true;
      finish();
    }, Math.max(1, request.budgetMs));

    const onAbort = (): void => {
      truncated = true;
      finish();
    };
    request.signal.addEventListener('abort', onAbort, { once: true });

    const consume = (chunk: string): void => {
      buffer += chunk;
      // 半行留在 buffer 里等下一块；只有完整行才解析。
      let newline = buffer.indexOf('\n');
      while (newline >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf('\n');
        if (line === '') continue;
        rows.accept(line);
        if (request.retainBest ? ++inputRows >= (request.workspaceResults ? WORKSPACE_MAX_ROWS : RETAIN_BEST_MAX_ROWS) : collector.size >= LIVE_MAX_MATCHES) {
          truncated = true;
          finish();
          return;
        }
      }
      if (buffer.length > STDOUT_BUFFER_LIMIT) {
        truncated = true;
        buffer = '';
        finish();
      }
    };

    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      if (settled) return;
      consume(chunk);
    });
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      if (stderr.length < 2000) stderr += chunk;
    });

    child.on('error', (err: NodeJS.ErrnoException) => {
      failed = true;
      logger?.warn('liveSearch.spawn-failed', {
        binary: binary.path,
        source: binary.source,
        error: err.message,
      });
      finish();
    });

    child.on('close', (code) => {
      if (settled) return;
      // ripgrep 的 1 = 没有命中，不算失败；2 才是错误。
      if (code !== null && code > 1) {
        failed = true;
        logger?.warn('liveSearch.exit', { code, stderr: stderr.trim().slice(0, 300) });
      }
      // 收尾时把 buffer 里最后一行也算上（ripgrep 正常会带换行，这里只是兜底）。
      if (buffer !== '') consume(`${buffer}\n`);
      finish();
    });
  });
}
