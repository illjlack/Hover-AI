/**
 * CLI 入口（T11）：`hover-ai explain <file>:<line>[:col]` / `--symbol <name> --file <path>`。
 *
 * 设计依据：
 * - `docs/notes/m1-contracts.md` §7（命令与退出码）、§6（`explain` 的签名）、§0（全局约束）；
 * - `docs/design/05-engineering.md` §1 的 M1 交付物与 DoD（断网 / token 错 / 模型名错三种
 *   情况都有中文报错且不抛栈；纯 shell 下可用，不依赖 VS Code）。
 *
 * 分工：本文件只做**参数解析 + 编排 + 输出**，不实现任何解析/提示词/缓存逻辑；
 * 缺少的模块按契约签名 import，不在此造替代实现。
 *
 * 两条实现约定：
 * 1. `parseArgs` 是纯函数（不读文件、不读 env、不 process.exit），便于单测；
 * 2. `main` 返回退出码而不直接 `process.exit`：直接 exit 会截断管道 stdout，
 *    改为设置 `process.exitCode`，行为等价于契约 §7 的退出码约定。
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

import { makeConfig } from './core/config.ts';
import { CredentialError, resolveCredentials } from './core/credentials.ts';
import { explain, SymbolNotFoundError } from './core/explain.ts';
import type { ExplainResult } from './core/explain.ts';
import { buildIndex, openIndexDatabase, probeIndexEnvironment } from './core/index/build.ts';
import { GatewayError } from './core/llm/errors.ts';
import { LlmClient, listModels } from './core/llm/client.ts';
import { FIELD_CHAR_LIMITS } from './core/llm/schema.ts';
import { createLogger } from './core/log.ts';
import type { Logger } from './core/log.ts';
import { langFromPath } from './core/cache/key.ts';
import { findSymbolByName } from './core/parse/cpp.ts';
import { initSyntax } from './core/parse/treesitter.ts';
import type { SyntaxHandle } from './core/parse/treesitter.ts';
import { loadGlossary } from './core/prompt/glossary.ts';
import { glossaryVersion, PROJECT_CTX_VERSION } from './core/prompt/version.ts';
import type { SymbolRef } from './core/types.ts';
// eval 的编排与报告。CLI 只调用它们，不在本文件里实现任何规则/裁判/报告逻辑
// （契约 §2.5 开篇）。renderScoreTable 是 stdout 那张分数表的唯一生产者。
import { renderScoreTable } from '../eval/report.ts';
import { EvalDatasetError, runEval } from '../eval/run.ts';
import type { RunEvalDeps, RunEvalOptions } from '../eval/run.ts';

/** 本 CLI 在 M1 支持的层（05 §1：M1 只做 L0/L1）。 */
export type CliLayer = 'L0' | 'L1';

/**
 * `hover-ai eval` 的参数（契约 §2.5 逐字给出，字段名不得改）。
 *
 * 与 `ParsedArgs` 分开的理由：`eval` 的 `--set/--out/--gate/--limit/--judge`
 * 在 `explain` 里没有对应物，若塞进 `ParsedArgs` 会让 explain 多出一堆永远为
 * null 的字段，读代码时无法判断「这个字段对 explain 有没有意义」。
 *
 * 未给的路径类参数保持 `null`，默认值由 `resolveEvalDefaults` 填（契约 §5.2：
 * 默认分流取决于有没有 `--gate`），不在解析阶段拍板——解析是纯函数，而
 * `<YYYYMMDD-HHMMSS>` 依赖当前时间。
 */
export interface EvalArgs {
  setPath: string | null;      // --set，未给时为 null（由默认规则填，见 §5.2）
  outDir: string | null;       // --out
  baselinePath: string | null; // --gate
  limit: number | null;        // --limit
  layer: 'L0' | 'L1';          // --layer，默认 L1
  judgeMode: 'single' | 'double'; // --judge，默认 'single'（§4.6 / §5.1）
  rulesOnly: boolean;          // --rules-only
  dryRun: boolean;             // --dry-run
  model: string | undefined;   // --model（解释模型）
  judgeModel: string;          // --judge-model，默认 'qwen3.8-flash'
  workspace: string;           // --workspace，默认 cwd
}

/** `hover-ai eval` 的裁判模型默认值（契约 §5.1 / §4.6：M2 只用 qwen3.8-flash 做裁判）。 */
export const DEFAULT_JUDGE_MODEL = 'qwen3.8-flash';

/**
 * `hover-ai index` 的参数（`docs/design/05-engineering.md` §M4 的命令行契约）。
 *
 * 与 `EvalArgs` 同样单独成一层：`--roots` / `--batch` 对 explain 与 eval 都没有
 * 对应物，塞进 `ParsedArgs` 顶层只会让另两条命令多出一堆永远为 null 的字段。
 *
 * `out` 未给时保持 `null`，由调用方报错（**不设默认路径**：把索引写到用户没指定的
 * 地方，比让他补一个 `--out` 更糟）。
 */
export interface IndexArgs {
  /** 子命令；M4 只有 `build`。 */
  subcommand: 'build';
  /** `--roots`，可多次给或一次给多个值；**未给时为空数组**（由调用方报错）。 */
  roots: string[];
  /** `--out <db>`；未给时为 null（由调用方报错）。 */
  out: string | null;
  /** `--batch`，默认 `DEFAULT_INDEX_BATCH_SIZE`（200，02 §1.0 的批次口径）。 */
  batch: number;
}

/** `--set` 未给时的默认数据集：有 --gate 走 holdout，否则走 dev（契约 §5.2）。 */
export const DEFAULT_SET_WITH_GATE = 'eval/sets/v1.holdout.jsonl';
export const DEFAULT_SET_NO_GATE = 'eval/sets/v1.dev.jsonl';

/**
 * `index build` 的默认批大小（`docs/design/02-cache-and-data.md` §1.0）。
 *
 * 02 的 500 行上限针对的是**扩展宿主内**的写入；CLI 路径不受它约束（§1.0 的表格）。
 * 这里取 200 是"中断时最多丢 200 个文件的工作量"与"提交次数不过多"的折中，
 * 正确性上与批大小无关——每个文件的 `index_state` 独立，续做按文件粒度。
 */
export const DEFAULT_INDEX_BATCH_SIZE = 200;

/** explain 的目标：位置形式或符号名形式（两者互斥）。 */
export type CliTarget =
  | { kind: 'position'; file: string; line: number; column: number }
  | { kind: 'symbol'; name: string; file: string };

/** `parseArgs` 的结果。`errors` 非空时调用方不应继续执行。 */
export interface ParsedArgs {
  command: 'explain' | 'models' | 'eval' | 'index' | 'help' | 'unknown';
  /** explain 的目标；没有给出时为 null */
  target: CliTarget | null;
  layer: CliLayer;
  json: boolean;
  stats: boolean;
  dryRun: boolean;
  noCache: boolean;
  model: string | undefined;
  maxTokens: number | undefined;
  /** 工作区根，默认 `process.cwd()` */
  workspace: string;
  /** 解析错误（中文），非空时不该继续 */
  errors: string[];
  /**
   * `eval` 子命令的参数；**只有 command === 'eval' 时存在**（其余命令为 undefined）。
   *
   * 为什么不并进 `ParsedArgs` 的顶层字段：契约 §2.5 要求两者分开，避免 explain 多出
   * 一堆永远为 null 的 eval 字段。做成可选字段是为了让 explain / models / help 的
   * 三个 return 字面量保持原样——加字段会让「explain 解析路径不变」变成一句需要
   * 逐个字段核对的话。
   */
  eval?: EvalArgs;
  /**
   * `hover-ai eval --help` 时置为 `'eval'`：帮助文本取 eval 那份，而不是总帮助。
   * 其余情况为 undefined（explain 的 `--help` 行为不变）。
   */
  helpTopic?: 'eval' | 'index';
  /**
   * `index` 子命令的参数；**只有 command === 'index' 时存在**（理由同 `eval`：
   * 三条命令的参数集合互不相交，混进顶层会让"这个字段对 explain 有没有意义"
   * 变成需要逐个核对的事）。
   */
  index?: IndexArgs;
}

/** 帮助文本。导出供单测断言示例可用性（示例里的符号名必须是能找到的写法）。 */
export const USAGE = `hover-ai —— C/C++ 源码讲解

用法：
  hover-ai explain <file>:<line>[:col]
  hover-ai explain --symbol <name> --file <path>
      （--symbol 按未限定名精确匹配：写 Init 能命中，写 RSMainThread::Init 找不到）
  hover-ai models
      （列出网关上的模型，默认每行一个、按字典序；只是一个 GET，不消耗解释配额）
  hover-ai index build --roots <dir...> --out <db>
      （离线建符号索引库；纯本地 tree-sitter 解析，**不访问网关**）

选项：
  --layer <L0|L1>     解释的层，默认 L1（M1 只支持 L0 / L1）
  --json              输出结构化 JSON（含 usage / latency / key）
  --stats             额外打印耗时、令牌用量与缓存键
  --dry-run           只打印将要发送的 system / user prompt，不发请求
  --model <m>         临时覆盖模型别名
  --max-tokens <n>    覆盖本层输出上限（cap）
  --no-cache          不用缓存（M1 无缓存实现，仅透传）
  --workspace <dir>   工作区根目录，默认当前目录
  -h, --help          显示本帮助

models 专属选项：
  --json              输出单行 JSON：{"models":["...", ...]}（默认每行一个，字典序）
  models 只发一次 GET /v1/models，不消耗解释配额；不接受位置参数。

示例：
  hover-ai explain src/main.cpp:120
  hover-ai explain src/main.cpp:120:8 --layer L0 --stats
  hover-ai explain --symbol Init --file rs_main_thread.cpp --json
  hover-ai explain rs_main_thread.cpp:270 --dry-run
  hover-ai models
  hover-ai models --json
  hover-ai index build --roots foundation/graphic/graphic_2d --out .hover-ai/index.db
  hover-ai index build --help

环境变量与凭据：
  ANTHROPIC_BASE_URL / ANTHROPIC_AUTH_TOKEN，或 ~/.config/hover-ai/config.json（权限 600）
  HOVER_AI_PROJECT_PROFILE=openharmony 可选，启用 OpenHarmony 图形栈背景。
  （index build 不需要任何凭据：它不访问网关）

退出码：
  0 成功   1 用户错误（参数 / 文件 / 符号 / 凭据）   2 网关错误
  index build 另用 130 表示被 Ctrl+C 中断（已提交的批次保留，重跑从断点续做）
`;

/**
 * `hover-ai eval --help` 的独立帮助文本（契约 §2.5 第 2 条：eval 的帮助不与 explain 混）。
 *
 * 内容逐条对应契约 §5.1 的参数表，并把 §5.2 的默认分流与 §5.3 的退出码写进来：
 * eval 的退出码多了 `3`，混在 explain 的帮助里会让人以为 explain 也能返回 3。
 */
export const EVAL_USAGE = `hover-ai eval —— 批量评估「悬停解释」的质量（M2）

用法：
  hover-ai eval [--set <file>] [--out <dir>] [--gate <baseline.json>] [选项]
  hover-ai eval --dry-run
      （只打印条数、数据集 sha256 与 prompt 版本，不调网关、不写报告）

数据集与输出的默认值（按有没有 --gate 分流）：
  --set 未给且给了 --gate   → ${DEFAULT_SET_WITH_GATE}（门禁是里程碑动作，跑 holdout）
  --set 未给且没给 --gate   → ${DEFAULT_SET_NO_GATE}（日常迭代跑 dev）
  --out 未给                → eval/runs/<YYYYMMDD-HHMMSS>（本地时间）
  因此 npm run eval 等价于 --set ${DEFAULT_SET_NO_GATE}。
  npm run eval:gate 等价于 --gate eval/baselines/v1.json，默认走 holdout。

选项：
  --set <file>              数据集 JSONL，相对仓库根或绝对路径
  --out <dir>               报告输出目录（写 report.json / report.md）
  --gate <baseline.json>    与基线比对；给了就启用门禁，可触发退出码 3
  --limit <n>               只跑前 n 条（正整数，调试用）；带 limit 的报告不得写基线
  --layer <L0|L1>           评估层，默认 L1（M2 只支持 L0 / L1）
  --judge <single|double>   裁判次数，默认 single（§4.6）
  --rules-only              只跑规则检查，零网关调用
                            数据集必须带 modelOutput 字段（录制的模型原始输出），
                            否则拒绝执行（exit 1），不会把「没检查」当成「检查全过」；
                            该模式仍需配置凭据并做网络可达性检查，但不发任何请求
  --dry-run                 只打印条数与指纹，不调网关、不写报告
  --model <m>               解释模型别名
  --judge-model <m>         裁判模型别名，默认 ${DEFAULT_JUDGE_MODEL}
  --workspace <dir>         仓库根（读副本源码用），默认当前目录
  -h, --help                显示本帮助

不提供的选项（给了会报错）：
  --json                    eval 的机器可读产物是 <out>/report.json，请直接读文件
  --concurrency             M2 固定 1 个在途请求
  --interval                发号间隔固定 1100ms

示例：
  hover-ai eval
  hover-ai eval --set ${DEFAULT_SET_NO_GATE} --out eval/runs/20261127-1830
  hover-ai eval --rules-only
  hover-ai eval --gate eval/baselines/v1.json
  hover-ai eval --limit 10 --dry-run

环境变量与凭据：
  ANTHROPIC_BASE_URL / ANTHROPIC_AUTH_TOKEN，或 ~/.config/hover-ai/config.json（权限 600）

退出码：
  0 正常完成（或没开门禁 / 门禁通过）
  1 用户错误（参数 / 数据集 / 副本文件 / 凭据）
  2 网关错误或本轮中止（auth/model 不可恢复、命中 500 次上限、15 分钟墙钟、Ctrl+C）
  3 门禁不通过（跑完了但结果不合格；只有 eval 会返回 3，explain 不会）
`;

/**
 * `hover-ai index --help` 的独立帮助文本（`05-engineering.md` §M4 的交付物与
 * `02-cache-and-data.md` §1.0 的建库口径）。
 *
 * 与 eval 的帮助分开的理由同 `EVAL_USAGE`：`index` 的退出码多了 `130`，混进总帮助
 * 会让人以为 explain 被 Ctrl+C 也会返回 130。
 */
export const INDEX_USAGE = `hover-ai index build —— 离线建立符号索引库（M4）

用法：
  hover-ai index build --roots <dir...> --out <db> [--batch 200] [--json]

  --roots <dir...>   要索引的目录或文件，可重复给（相对当前目录或绝对路径）。
                     本版索引 roots 下的全部 C/C++/TS 文件；完整口径
                     「TU + #include 可达头文件」是后续补齐项。
  --out <db>         输出库路径；父目录必须已存在。
  --batch <n>        每批提交的文件数，默认 ${DEFAULT_INDEX_BATCH_SIZE}
                     （只影响中断时最多丢多少，不影响正确性）。
  --json             在 stdout 输出一行 JSON 汇总；进度仍写 stderr。
  -h, --help         显示本帮助

行为：
  - 纯本地解析（tree-sitter），**不访问网关、不读取任何凭据**；
  - 分批事务 + 每个文件的 files.index_state 标记，Ctrl+C 中断后重跑从断点续做，
    已提交的批次不丢；
  - 不需要 ctags；.codeindex 缺失只给提示，不中断。

示例：
  hover-ai index build --roots foundation/graphic/graphic_2d --out .hover-ai/index.db
  hover-ai index build --roots src --out /tmp/index.db --batch 50 --json

退出码：
  0 成功
  1 参数错误（缺 --roots / --out、--batch 非法）
  2 构建出错（打不开库、写入失败）
  130 被 Ctrl+C 中断
`;

/**
 * 把 `EvalArgs` 里为 null 的路径填成契约 §5.2 的默认值。
 *
 * 单独成一个函数而不是在 `parseArgs` 里填：默认 `--out` 需要当前时间，
 * 而 `parseArgs` 必须是纯函数（单测断言同一输入两次结果一致）。这里允许读时钟，
 * 时间戳格式固定为 `YYYYMMDD-HHMMSS`（本地时间，不是 UTC——报告目录名要能和
 * 人看到的日志时间对上）。
 */
export function resolveEvalDefaults(
  args: EvalArgs,
  now: Date = new Date(),
): { setPath: string; outDir: string; baselinePath: string | null } {
  return {
    // 默认分流取决于有没有 --gate（契约 §5.2 的整段理由）。
    setPath: args.setPath ?? (args.baselinePath !== null ? DEFAULT_SET_WITH_GATE : DEFAULT_SET_NO_GATE),
    outDir: args.outDir ?? path.posix.join('eval', 'runs', formatTimestamp(now)),
    baselinePath: args.baselinePath,
  };
}

/** 本地时间 → `YYYYMMDD-HHMMSS`。手写补零而不用 toISOString：后者是 UTC，会错开 8 小时。 */
function formatTimestamp(d: Date): string {
  const p = (n: number, width = 2): string => String(n).padStart(width, '0');
  return (
    `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}` +
    `-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
  );
}

/** 生产路径的固定口径（契约 §0.2 / §5.1）。CLI 不暴露这三个值，故写成常量并导出供单测钉住。 */
export const EVAL_FIXED_OPTIONS = Object.freeze({
  /** 发号间隔 1100ms：S5 拍板的硬约束，`--interval` 明确不提供（§5.1）。 */
  intervalMs: 1100,
  /** 单轮调用上限 500 次（§0.2）。 */
  callCap: 500,
  /** 单轮墙钟上限 15 分钟（§0.2）。 */
  wallClockCapMs: 900_000,
});

/**
 * 把 `EvalArgs` + 默认值组装成 `RunEvalOptions`（契约 §2.4 的字段，不增不减）。
 *
 * 抽成纯函数是为了让单测能**直接断言 CLI 交给 `runEval` 的 options**，特别是：
 * - `baselinePath` 只透传**路径字符串**，绝不在这里读文件或 `JSON.parse`
 *   （裁定 34 第 2 条：基线必须由 `runEval` 走 `loadBaseline`，否则 `GateResult`
 *   拿不到 `baselinePath` / 文件原文 sha256）；
 * - `limit` / `baselinePath` 未给时**整个键不出现**（`exactOptionalPropertyTypes`
 *   下 `undefined` 与缺键语义不同，`run.ts` 用 `!== undefined` 判存在）。
 */
export function buildRunEvalOptions(
  args: EvalArgs,
  resolved: { setPath: string; outDir: string; baselinePath: string | null },
  workspaceRoot: string,
): RunEvalOptions {
  return {
    setPath: resolved.setPath,
    outDir: resolved.outDir,
    layer: args.layer,
    judgeMode: args.judgeMode,
    rulesOnly: args.rulesOnly,
    ...(args.limit !== null ? { limit: args.limit } : {}),
    ...(resolved.baselinePath !== null ? { baselinePath: resolved.baselinePath } : {}),
    dryRun: args.dryRun,
    intervalMs: EVAL_FIXED_OPTIONS.intervalMs,
    callCap: EVAL_FIXED_OPTIONS.callCap,
    wallClockCapMs: EVAL_FIXED_OPTIONS.wallClockCapMs,
    workspaceRoot,
  };
}

/** 某段文本能否作为非负整数解析（不接受空串、带符号、小数、空白）。 */
function parseNonNegativeInt(text: string): number | null {
  if (!/^\d+$/.test(text)) return null;
  const value = Number(text);
  return Number.isSafeInteger(value) ? value : null;
}

/**
 * 把 `<file>:<line>[:col]` 拆成文件与行号。
 *
 * 从右往左切：最后一段若是数字，则它可能是 col 或 line；再看前一段，
 * 若也是数字就说明最后一段是 col。这样 `C:\dir\a.cpp:12` 这类
 * Windows 路径里自带的 `:` 不会被误当分隔符（Linux 路径不含 `:`，
 * 但这条规则不该依赖平台）。
 */
function parsePosition(form: string): { target: CliTarget | null; error: string | null } {
  const segments = form.split(':');
  const badFormat = `无法从「${form}」解析出行号，格式应为 file:line[:col]`;

  if (segments.length < 2) {
    return { target: null, error: badFormat };
  }

  const last = segments[segments.length - 1];
  const lastNum = last === undefined ? null : parseNonNegativeInt(last);
  if (last === undefined || lastNum === null) {
    return { target: null, error: badFormat };
  }

  const prev = segments.length >= 3 ? segments[segments.length - 2] : undefined;
  const prevNum = prev === undefined ? null : parseNonNegativeInt(prev);

  let line: number;
  let column: number;
  let file: string;
  if (prevNum !== null) {
    line = prevNum;
    column = lastNum;
    file = segments.slice(0, -2).join(':');
  } else {
    line = lastNum;
    column = 0;
    file = segments.slice(0, -1).join(':');
  }

  if (file.trim() === '') {
    return { target: null, error: badFormat };
  }
  if (line < 1) {
    return { target: null, error: `行号必须是正整数（收到：${String(line)}），格式应为 file:line[:col]` };
  }

  // column 原样保留：M1 的符号定位只用行号（`findSymbolAt(root, source, line)`），
  // 列号目前不参与解析，仅做记录与将来的 hover 定位。
  return { target: { kind: 'position', file, line, column }, error: null };
}

/**
 * 解析命令行参数。纯函数：不读文件、不读环境变量、不退出进程。
 *
 * 规则（05 §1 / 契约 §7）：
 * - 第一个非 flag 参数是子命令；无参数或 `--help` / `-h` 走帮助；
 * - 位置形式与 `--symbol` 互斥，`--symbol` 必须与 `--file` 同时给出；
 * - `--layer` 只接受 L0/L1；`--max-tokens` 必须是正整数；未知 flag 报错。
 */
export function parseArgs(argv: string[]): ParsedArgs {
  const errors: string[] = [];
  let command: ParsedArgs['command'] | null = null;
  let positionForm: string | null = null;
  let symbol: string | null = null;
  let symbolFile: string | null = null;
  let layer: CliLayer = 'L1';
  let json = false;
  let stats = false;
  let dryRun = false;
  let noCache = false;
  let model: string | undefined;
  let maxTokens: number | undefined;
  let workspace = process.cwd();
  let helpRequested = false;
  /** explain 专属的 flag（models 模式下一律拒绝，避免「--dry-run 真的发了请求」这类静默错配）。 */
  const explainOnlyFlags: string[] = [];
  /**
   * eval 专属的 flag（explain / models 下一律拒绝）。与 `explainOnlyFlags` 对称：
   * 两条命令的参数集合互不相交，任一方的参数出现在另一方都必须报错，
   * 否则 `hover-ai explain a.cpp:1 --set x.jsonl` 会静默忽略用户的心愿。
   */
  const evalOnlyFlags: string[] = [];
  // eval 的取值状态：只有 **eval 独有**的参数需要单列；`--layer` / `--model` /
  // `--workspace` / `--dry-run` / `--help` 与 explain 语义相同，直接复用上面的共享变量，
  // 避免同一份取值逻辑写两遍（写两遍就会有「explain 修了、eval 忘了修」的漂移）。
  let evalSet: string | null = null;
  /** `--out` 的取值：eval 与 index 共用（两条命令的 `--out` 语义完全相同）。 */
  let sharedOut: string | null = null;
  let evalGate: string | null = null;
  let evalLimit: number | null = null;
  let evalJudgeMode: 'single' | 'double' | null = null;
  let evalRulesOnly = false;
  let evalJudgeModel: string | null = null;
  /**
   * eval 明确不提供的参数（契约 §5.1「不提供的参数及理由」）。
   * 先记录下来、确认子命令是 eval 后才报错：若出现在 explain 下，应统一走
   * 「eval 专属选项」那条错误，而不是给出「M2 固定 1 个在途请求」这种对 explain
   * 无意义的解释。
   */
  const evalDisallowed: Array<{ flag: string; message: string }> = [];
  /**
   * index 专属的取值状态。与 eval 同理：`--json` / `--help` 与 explain 共享，
   * 其余（`--roots` / `--out` / `--batch`）单列。
   */
  const indexOnlyFlags: string[] = [];
  let indexSub: 'build' | null = null;
  const indexRoots: string[] = [];
  let indexOut: string | null = null;
  let indexBatch: number | null = null;

  /**
   * 取 flag 的取值；缺值时记录错误并返回 null。
   * 下一个参数本身是 `--xxx` 时按「缺值」处理（否则 `--symbol --json` 会把
   * `--json` 当成符号名，错误信息会指向一个莫名其妙的符号）。
   */
  const takeValue = (flag: string, next: string | undefined): string | null => {
    if (next === undefined || next.startsWith('--')) {
      errors.push(`参数 ${flag} 缺少取值`);
      return null;
    }
    return next;
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) continue;

    switch (arg) {
      case '--help':
      case '-h':
        helpRequested = true;
        break;
      case '--json':
        json = true;
        break;
      case '--stats':
        stats = true;
        explainOnlyFlags.push(arg);
        break;
      case '--dry-run':
        dryRun = true;
        explainOnlyFlags.push(arg);
        break;
      case '--no-cache':
        noCache = true;
        explainOnlyFlags.push(arg);
        break;
      case '--symbol': {
        explainOnlyFlags.push(arg);
        const value = takeValue(arg, argv[i + 1]);
        // 只有真的取到值才跳过下一项：缺值时下一个可能是另一个 flag（如 `--symbol --json`），
        // 不能把它吃掉，否则错误信息会指向一个莫名其妙的「符号名」。
        if (value !== null) {
          symbol = value;
          i += 1;
        }
        break;
      }
      case '--file': {
        explainOnlyFlags.push(arg);
        const value = takeValue(arg, argv[i + 1]);
        if (value !== null) {
          symbolFile = value;
          i += 1;
        }
        break;
      }
      case '--model': {
        const value = takeValue(arg, argv[i + 1]);
        if (value !== null) {
          i += 1;
          if (value.trim() === '') errors.push('--model 不能为空');
          else model = value;
        }
        break;
      }
      case '--max-tokens': {
        explainOnlyFlags.push(arg);
        const value = takeValue(arg, argv[i + 1]);
        if (value !== null) {
          i += 1;
          const n = parseNonNegativeInt(value);
          if (n === null || n < 1) {
            errors.push(`--max-tokens 必须是正整数（收到：${value}）`);
          } else {
            maxTokens = n;
          }
        }
        break;
      }
      case '--layer': {
        explainOnlyFlags.push(arg);
        const value = takeValue(arg, argv[i + 1]);
        if (value !== null) {
          i += 1;
          if (value === 'L0' || value === 'L1') layer = value;
          else errors.push(`M1 只支持 L0 / L1 层（收到：${value}）`);
        }
        break;
      }
      case '--workspace': {
        const value = takeValue(arg, argv[i + 1]);
        if (value !== null) {
          i += 1;
          if (value.trim() === '') errors.push('--workspace 不能为空');
          else workspace = value;
        }
        break;
      }
      // ── eval 专属参数（契约 §5.1 的参数表，逐个对应） ──────────────────────
      // 这些 case 与 explain 的 case 互不重叠，所以「explain 的解析路径一个字符不动」
      // 是成立的事实，而不是需要随时复核的许诺。
      case '--set': {
        evalOnlyFlags.push(arg);
        const value = takeValue(arg, argv[i + 1]);
        if (value !== null) {
          i += 1;
          if (value.trim() === '') errors.push('--set 不能为空');
          else evalSet = value;
        }
        break;
      }
      case '--out': {
        // `--out` 是 eval 与 index 的共享 flag。登记进 `evalOnlyFlags` 是为了保住
        // 原有断言「explain 下出现 --out 要报 eval 专属」（`eval-args.test.ts` 逐项
        // 验证 §5.1 的每个 eval 参数），而 index 分支会把这一项从集合里豁免掉。
        // 两条命令的 `--out` 语义完全相同（输出位置），因此共用同一个取值变量。
        evalOnlyFlags.push(arg);
        const value = takeValue(arg, argv[i + 1]);
        if (value !== null) {
          i += 1;
          if (value.trim() === '') errors.push('--out 不能为空');
          else sharedOut = value;
        }
        break;
      }
      case '--gate': {
        evalOnlyFlags.push(arg);
        const value = takeValue(arg, argv[i + 1]);
        if (value !== null) {
          i += 1;
          if (value.trim() === '') errors.push('--gate 不能为空');
          else evalGate = value;
        }
        break;
      }
      case '--limit': {
        evalOnlyFlags.push(arg);
        const value = takeValue(arg, argv[i + 1]);
        if (value !== null) {
          i += 1;
          const n = parseNonNegativeInt(value);
          // 契约 §5.1：--limit 是「正整数」。0 会让本轮一条都不跑却仍然写报告，
          // 那是最容易被误读成「跑过且通过」的形态，所以按非法值报错。
          if (n === null || n < 1) {
            errors.push(`--limit 必须是正整数（收到：${value}）`);
          } else {
            evalLimit = n;
          }
        }
        break;
      }
      case '--judge': {
        evalOnlyFlags.push(arg);
        const value = takeValue(arg, argv[i + 1]);
        if (value !== null) {
          i += 1;
          if (value === 'single' || value === 'double') evalJudgeMode = value;
          else errors.push(`--judge 只支持 single / double（收到：${value}）`);
        }
        break;
      }
      case '--rules-only': {
        evalOnlyFlags.push(arg);
        evalRulesOnly = true;
        break;
      }
      case '--judge-model': {
        evalOnlyFlags.push(arg);
        const value = takeValue(arg, argv[i + 1]);
        if (value !== null) {
          i += 1;
          if (value.trim() === '') errors.push('--judge-model 不能为空');
          else evalJudgeModel = value;
        }
        break;
      }
      // 契约 §5.1「不提供的参数」：给了要明确报错，不能落到 default 的「未知参数」，
      // 也不能静默忽略——静默忽略会让使用者以为并发/间隔真的被改了。
      // 报错文案推迟到确认子命令是 eval 之后再发：若这两个 flag 出现在 explain 下，
      // 由统一的「eval 专属选项」检查报错，避免同一个 flag 冒出两条互相矛盾的解释。
      case '--concurrency': {
        evalOnlyFlags.push(arg);
        // 吞掉取值（若有），否则 `--concurrency 4` 的 4 会被当成位置参数报「多余」。
        if (argv[i + 1] !== undefined && !argv[i + 1]!.startsWith('--')) i += 1;
        evalDisallowed.push({ flag: arg, message: `${arg} 不提供：M2 固定 1 个在途请求（契约 §5.1「不提供的参数」）` });
        break;
      }
      // ── index 专属参数（05 §M4 的命令行契约） ──────────────────────────────
      // 与 explain / eval 的 case 互不重叠，所以另两条命令的解析路径一个字符不动。
      case '--roots': {
        indexOnlyFlags.push(arg);
        // 允许两种写法：`--roots a b c`（吃到下一个 flag 之前）与多次 `--roots a --roots b`。
        // `takeValue` 只取一个，所以这里手工收揽连续的非 flag 参数。
        let taken = 0;
        for (let j = i + 1; j < argv.length; j += 1) {
          const value = argv[j];
          if (value === undefined || value.startsWith('--')) break;
          if (value.trim() === '') {
            errors.push('--roots 的取值不能为空');
            break;
          }
          indexRoots.push(value);
          taken += 1;
        }
        if (taken === 0) errors.push('参数 --roots 缺少取值');
        else i += taken;
        break;
      }
      case '--batch': {
        indexOnlyFlags.push(arg);
        const value = takeValue(arg, argv[i + 1]);
        if (value !== null) {
          i += 1;
          const n = parseNonNegativeInt(value);
          if (n === null || n < 1) {
            errors.push(`--batch 必须是正整数（收到：${value}）`);
          } else {
            indexBatch = n;
          }
        }
        break;
      }
      case '--interval': {
        evalOnlyFlags.push(arg);
        if (argv[i + 1] !== undefined && !argv[i + 1]!.startsWith('--')) i += 1;
        evalDisallowed.push({ flag: arg, message: `${arg} 不提供：发号间隔固定 1100ms（契约 §5.1「不提供的参数」）` });
        break;
      }
      default:
        if (arg.startsWith('-') && arg !== '-') {
          errors.push(`未知参数：${arg}`);
        } else if (command === null) {
          if (arg === 'explain' || arg === 'models' || arg === 'eval' || arg === 'index' || arg === 'help') {
            command = arg;
          } else {
            command = 'unknown';
            errors.push(`未知命令：${arg}（可用命令：explain / models / eval / index）`);
          }
        } else if (command === 'models') {
          errors.push(`models 不接受位置参数（收到：${arg}），用法：hover-ai models [--json]`);
        } else if (command === 'eval') {
          errors.push(`eval 不接受位置参数（收到：${arg}），数据集请用 --set <file> 指定`);
        } else if (command === 'index') {
          // `index` 的第二个位置参数是子命令，M4 只有 `build`。
          if (indexSub === null) {
            if (arg === 'build') indexSub = arg;
            else errors.push(`未知的 index 子命令：${arg}（M4 只支持 build）`);
          } else {
            errors.push(`index build 不接受位置参数（收到：${arg}），范围请用 --roots 指定`);
          }
        } else if (command === 'explain' && positionForm === null) {
          positionForm = arg;
        } else {
          errors.push(`多余的参数：${arg}`);
        }
        break;
    }
  }

  // 帮助优先：带 --help / -h，或没给任何参数，或子命令就是 help。
  if (helpRequested || argv.length === 0 || command === 'help') {
    return {
      command: 'help',
      target: null,
      layer,
      json,
      stats,
      dryRun,
      noCache,
      model,
      maxTokens,
      workspace,
      errors: [],
      // `hover-ai eval --help` 要打 eval 的帮助，而不是总帮助（契约 §5.1 的参数表里
      // `-h / --help` 属于 eval 的选项）。命令不是 eval 时保持 undefined，explain 不受影响。
      ...(command === 'eval'
        ? { helpTopic: 'eval' as const }
        : command === 'index'
          ? { helpTopic: 'index' as const }
          : {}),
    };
  }

  const resolvedCommand: ParsedArgs['command'] = command ?? 'unknown';

  // models 与 explain 的目标/层/提示词参数无关：只做「别把 explain 的选项静默忽略」检查，
  // 然后直接返回，不跑下面 explain 的目标解析（否则 --symbol 会连带报「缺少 --file」）。
  if (resolvedCommand === 'models') {
    if (explainOnlyFlags.length > 0) {
      errors.push(
        `models 不支持仅用于 explain 的选项：${explainOnlyFlags.join('、')}（用法：hover-ai models [--json]）`,
      );
    }
    // eval 专属参数出现在 models 下同样要报错，不能被静默忽略。
    if (evalOnlyFlags.length > 0) {
      errors.push(`models 不支持 eval 专用的选项：${evalOnlyFlags.join('、')}（用法：hover-ai models [--json]）`);
    }
    // index 专属参数同理：`hover-ai models --roots x` 不能被静默接受成"没给"。
    if (indexOnlyFlags.length > 0) {
      errors.push(`models 不支持 index 专用的选项：${indexOnlyFlags.join('、')}（用法见 hover-ai index --help）`);
    }
    return {
      command: 'models',
      target: null,
      layer,
      json,
      stats,
      dryRun,
      noCache,
      model,
      maxTokens,
      workspace,
      errors,
    };
  }

  // eval 子命令：与 explain 的参数集合只有 `--layer` / `--model` / `--workspace` /
  // `--dry-run` 重叠，其余各自专属。`explainOnlyFlags` 里那两个共享项要放行，
  // 否则 `hover-ai eval --layer L0` 会被误报成「explain 专属选项」。
  if (resolvedCommand === 'eval') {
    const explainOnlyInEval = explainOnlyFlags.filter((flag) => flag !== '--layer' && flag !== '--dry-run');
    if (explainOnlyInEval.length > 0) {
      errors.push(
        `eval 不支持仅用于 explain 的选项：${explainOnlyInEval.join('、')}（用法见 hover-ai eval --help）`,
      );
    }
    // 契约 §5.5：`--json` 在 eval 下不支持（机器可读产物是 <out>/report.json，
    // 再给一个 --json 会与 explain 的「单次结果 JSON」语义混淆）。必须报错，不能静默忽略。
    if (json) {
      errors.push('eval 不支持 --json：机器可读结果请看 <out>/report.json（契约 §5.5）');
    }
    // 契约 §5.1「不提供的参数」：在 eval 下才给出各自的理由。
    for (const item of evalDisallowed) errors.push(item.message);
    // index 专属参数出现在 eval 下同样要报错（`hover-ai eval --roots x` 不能被静默忽略）。
    if (indexOnlyFlags.length > 0) {
      errors.push(`eval 不支持 index 专用的选项：${indexOnlyFlags.join('、')}（用法见 hover-ai index --help）`);
    }

    const evalArgs: EvalArgs = {
      setPath: evalSet,
      outDir: sharedOut,
      baselinePath: evalGate,
      limit: evalLimit,
      // --layer 与 explain 共用同一个变量：默认 L1（契约 §5.1）。
      layer,
      // 契约 §4.6：M2 默认 single；--judge 显式给 double 才双跑。
      judgeMode: evalJudgeMode ?? 'single',
      rulesOnly: evalRulesOnly,
      dryRun,
      model,
      judgeModel: evalJudgeModel ?? DEFAULT_JUDGE_MODEL,
      workspace,
    };

    return {
      command: 'eval',
      target: null,
      layer,
      json,
      stats,
      dryRun,
      noCache,
      model,
      maxTokens,
      workspace,
      errors,
      eval: evalArgs,
    };
  }

  // index 子命令：参数集合与 explain / eval 都不同，只有 `--json` / `--help` 共享。
  // 这里的检查顺序与 eval 分支一致：先剔掉共享项，再逐条报"串味"。
  if (resolvedCommand === 'index') {
    if (explainOnlyFlags.length > 0) {
      errors.push(
        `index 不支持仅用于 explain 的选项：${explainOnlyFlags.join('、')}（用法见 hover-ai index --help）`,
      );
    }
    // `--out` 在两处都登记过（见 `--out` case 的注释），index 合法，必须豁免。
    const evalOnlyInIndex = evalOnlyFlags.filter((flag) => flag !== '--out');
    if (evalOnlyInIndex.length > 0) {
      errors.push(
        `index 不支持 eval 专用的选项：${evalOnlyInIndex.join('、')}（用法见 hover-ai index --help）`,
      );
    }
    for (const item of evalDisallowed) errors.push(item.message);
    if (indexSub === null) {
      errors.push('缺少 index 子命令：请用 hover-ai index build --roots <dir...> --out <db>');
    }
    if (indexRoots.length === 0) {
      errors.push('缺少 --roots：请给至少一个要索引的目录或文件');
    }
    if (sharedOut === null) {
      errors.push('缺少 --out：请给出索引库的输出路径');
    }

    const indexArgs: IndexArgs = {
      subcommand: 'build',
      roots: indexRoots,
      out: sharedOut,
      batch: indexBatch ?? DEFAULT_INDEX_BATCH_SIZE,
    };
    return {
      command: 'index',
      target: null,
      layer,
      json,
      stats,
      dryRun,
      noCache,
      model,
      maxTokens,
      workspace,
      errors,
      index: indexArgs,
    };
  }

  // eval 专属参数出现在 explain 下 → 与「未知参数」同级报错（契约 §2.5 第 2 条）。
  // 放在 explain 的目标解析之前，让参数错误的报错先于「缺少解释目标」出现，
  // 使用者看到的第一个原因才是真正要修的那个。
  //
  // 只在 command 确实是 explain 时报这句：没有子命令（`hover-ai --set x`）或
  // 命令拼错时，说「explain 不支持」会指向一个用户根本没输入的命令。
  if (resolvedCommand === 'explain' && evalOnlyFlags.length > 0) {
    errors.push(`explain 不支持 eval 专用的选项：${evalOnlyFlags.join('、')}（用法见 hover-ai eval --help）`);
  }
  // index 专属参数出现在 explain 下同理。
  if (resolvedCommand === 'explain' && indexOnlyFlags.length > 0) {
    errors.push(`explain 不支持 index 专用的选项：${indexOnlyFlags.join('、')}（用法见 hover-ai index --help）`);
  }

  // 目标解析：位置形式与 --symbol 形式互斥。
  let target: CliTarget | null = null;
  const hasSymbolForm = symbol !== null || symbolFile !== null;

  if (positionForm !== null && hasSymbolForm) {
    errors.push('位置形式（file:line）与 --symbol 互斥，只能给其中一种目标');
  }

  if (symbol !== null && symbolFile === null) {
    errors.push('使用 --symbol 时必须同时给出 --file <path>');
  }
  if (symbolFile !== null && symbol === null) {
    errors.push('--file 只能与 --symbol 一起使用');
  }

  if (symbol !== null && symbolFile !== null) {
    if (symbol.trim() === '') errors.push('--symbol 不能为空');
    else if (symbolFile.trim() === '') errors.push('--file 不能为空');
    else target = { kind: 'symbol', name: symbol, file: symbolFile };
  }

  if (positionForm !== null) {
    const parsed = parsePosition(positionForm);
    if (parsed.error !== null) errors.push(parsed.error);
    if (parsed.target !== null) target = parsed.target;
  }

  if (resolvedCommand === 'explain' && target === null && errors.length === 0) {
    errors.push('缺少解释目标：请给 <file>:<line>[:col] 或 --symbol <name> --file <path>');
  }

  return {
    command: resolvedCommand,
    target,
    layer,
    json,
    stats,
    dryRun,
    noCache,
    model,
    maxTokens,
    workspace,
    errors,
  };
}

/** 统一成 POSIX 风格（`contentKey` 等按 POSIX 路径取段）。 */
function toPosix(p: string): string {
  return p.split(path.sep).join('/');
}

/**
 * tree-sitter 运行时与 wasm 的根目录（含 `media/`）。
 *
 * 正常情况就是工作区根（`--workspace`）；但 `--workspace` 指的是**被解释的源码树**，
 * 它通常没有 `media/`。此时退回 CLI 自己所在的安装根（源码运行是仓库根，
 * 打包后是扩展根，两者都是 `dist/cli.js` / `src/cli.ts` 的上一级）。
 *
 * 不用 `import.meta.url`：本文件按 CommonJS 做类型检查（`tsc -p tsconfig.json`），
 * 用它会报 TS1470；而源码以 ESM 直接跑时 `__dirname` 又不存在。`process.argv[1]`
 * 是两者都可靠的锚点。
 */
function resolveAssetBase(workspace: string): string {
  if (fs.existsSync(path.join(workspace, 'media', 'tree-sitter.wasm'))) {
    return workspace;
  }
  const entry = process.argv[1];
  if (entry !== undefined) {
    // 先解符号链接：npm 的 bin 是 `node_modules/.bin/hover-ai -> ../hover-ai/dist/cli.js`，
    // 只对链接路径取 dirname 会得到 `.bin/`，其上一级不是安装根。
    let real = path.resolve(entry);
    try {
      real = fs.realpathSync(real);
    } catch {
      // 入口已被删除等：用原路径继续探测。
    }
    const parent = path.dirname(path.dirname(real));
    if (fs.existsSync(path.join(parent, 'media', 'tree-sitter.wasm'))) {
      return parent;
    }
  }
  // 两处都没有时仍返回 workspace，让 treesitter.ts 的中文错误里列出尝试过的路径。
  return workspace;
}

/** 文件扩展名 → VS Code 的 languageId（04 §2.2.1：languageId 不参与 lang 判定，仅记录）。 */
function languageIdFor(relPath: string): string {
  switch (langFromPath(relPath)) {
    case 'c':
      return 'c';
    case 'ets':
      return 'arkts';
    case 'ts':
      return 'typescript';
    case 'cpp':
    case null:
    default:
      return 'cpp';
  }
}

/** `--symbol` 形式：用 tree-sitter 找到按名字命中的定义行。 */
function resolveSymbolLine(
  syntax: SyntaxHandle,
  source: string,
  relPath: string,
  name: string,
): number | null {
  const tree = syntax.parse(source, relPath);
  if (tree === null) return null;
  try {
    const raw = findSymbolByName(tree.rootNode, source, name);
    return raw === null ? null : raw.startLine;
  } finally {
    tree.delete();
  }
}

/** 按 `FIELD_CHAR_LIMITS` 的键序逐行打印「字段名：值」（05 §1：字段集合完全取自该层 schema）。 */
function printHuman(result: ExplainResult, layer: CliLayer): void {
  if (result.layer === null) {
    // 契约 §6：dryRun 时为 null；正常路径不该出现，出现即实现 bug。
    console.error('（本次调用没有解析出内容层结果）');
    return;
  }
  for (const name of Object.keys(FIELD_CHAR_LIMITS[layer])) {
    console.log(`${name}：${result.layer.fields[name] ?? ''}`);
  }
}

/** `--stats`：耗时、令牌、缓存键。耗时是 `performance.now()` 的高精度值，取整到毫秒再打印。 */
function printStats(result: ExplainResult): void {
  const { extractMs, promptMs, llmMs, totalMs } = result.timings;
  const ms = (v: number): string => `${Math.round(v)}ms`;
  console.log(
    `耗时：提取 ${ms(extractMs)} / prompt ${ms(promptMs)} / 模型 ${ms(llmMs)} / 总 ${ms(totalMs)}`,
  );
  const usage = result.completion?.usage;
  console.log(
    `令牌：prompt ${usage?.promptTokens ?? 0} / cached ${usage?.cachedTokens ?? 0} / completion ${usage?.completionTokens ?? 0}`,
  );
  console.log(`缓存键：${result.key ?? '（无）'}`);
}

/** `--json`：结构化结果 + usage + latency + key + timings。 */
function buildJsonPayload(result: ExplainResult): Record<string, unknown> {
  return {
    ...(result.layer?.fields ?? {}),
    terms: result.layer?.terms ?? [],
    usage: result.completion?.usage ?? null,
    latencyMs: result.completion?.latencyMs ?? null,
    key: result.key,
    // 高精度耗时取整，避免 JSON 里出现 4.231928999999994 这种噪声。
    timings: {
      extractMs: Math.round(result.timings.extractMs),
      promptMs: Math.round(result.timings.promptMs),
      llmMs: Math.round(result.timings.llmMs),
      totalMs: Math.round(result.timings.totalMs),
    },
  };
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** 凭据错误可能来自本进程内的类，也可能来自打包后的同一模块——按类名兜一层。 */
function isCredentialError(err: unknown): err is Error {
  return err instanceof CredentialError || (err instanceof Error && err.name === 'CredentialError');
}

/**
 * 符号找不到：`src/core/explain.ts` 导出的 `SymbolNotFoundError`。
 * 同时按类名兜一层——打包后同名的 class 可能来自不同模块实例（双份模块时
 * `instanceof` 会失效），类名是契约语义里稳定的标识。
 */
function isSymbolNotFound(err: unknown): err is Error {
  return err instanceof SymbolNotFoundError || (err instanceof Error && err.name === 'SymbolNotFoundError');
}

function logFallback(logger: Logger, syntax: SyntaxHandle): void {
  if (syntax.usedFallback === true) {
    logger.warn('syntax.fallback', { note: 'tree-sitter 资源来自 node_modules（仅测试路径）' });
  }
}

/**
 * 统一的主流程错误处理：网关错误给中文说明 + exit 2，其余按用户错误 / 意外错误区分。
 *
 * `explain` 与 `models` 共用这一段，保证两条命令的错误文案与退出码完全一致
 * （契约 §7 / DoD：断网 / token 错 / 模型名错都有中文报错且不抛栈）。
 */
function reportFatalError(err: unknown): number {
  // 网关错误：给中文说明，绝不打印堆栈（DoD：断网 / token 错 / 模型名错）。
  if (err instanceof GatewayError) {
    console.error(err.toUserMessage());
    return 2;
  }
  if (isSymbolNotFound(err)) {
    console.error(err.message);
    return 1;
  }
  console.error(`意外错误：${errorText(err)}`);
  if (process.env['HOVER_AI_DEBUG'] !== undefined && err instanceof Error && err.stack !== undefined) {
    console.error(err.stack);
  }
  return 1;
}

/**
 * `hover-ai models`：列出网关上的模型。只发一次 GET /v1/models，不消耗解释配额。
 *
 * 输出：
 * - 默认每行一个 id，按字典序（`Array.prototype.sort` 的码元序，跨 locale 稳定）；
 * - `--json` 输出单行 `{"models":[...]}`；
 * - 空列表两种形式都正常 exit 0（默认无输出，`--json` 为 `{"models":[]}`）。
 *
 * 凭据与 `explain` 同源（`resolveCredentials`：环境变量 → 配置文件），
 * 错误也走同一个 `reportFatalError`，网关错误 exit 2、中文、无堆栈。
 */
async function runModels(parsed: ParsedArgs): Promise<number> {
  let creds;
  try {
    creds = resolveCredentials();
  } catch (err) {
    if (isCredentialError(err)) {
      console.error(err.message);
      return 1;
    }
    console.error(`解析凭据失败：${errorText(err)}`);
    return 1;
  }

  const config = makeConfig({
    baseUrl: creds.baseUrl,
    ...(parsed.model !== undefined ? { model: parsed.model } : {}),
  });

  try {
    const ids = await listModels(config, creds.token);
    const sorted = [...ids].sort();
    if (parsed.json) {
      console.log(JSON.stringify({ models: sorted }));
    } else {
      for (const id of sorted) console.log(id);
    }
    return 0;
  } catch (err) {
    return reportFatalError(err);
  }
}

/**
 * `hover-ai eval`：批量评估。本函数**只做组装与输出**——参数解析在 `parseArgs`，
 * 规则/裁判/报告全在 `eval/` 下（契约 §2.5 开篇禁止在 CLI 里实现这些逻辑）。
 *
 * 退出码直接取 `runEval` 的 `exitCode`（0/1/2/3），不在此处二次映射：
 * 契约 §2.4 明确 `RunEvalResult.exitCode` 是「CLI 直接返回它」。3 是 eval 独有语义，
 * 一旦在这里重新算一遍，就有了「CLI 与 run.ts 判定不一致」的第二套真相。
 */
async function runEvalCommand(parsed: ParsedArgs): Promise<number> {
  const evalArgs = parsed.eval;
  // parseArgs 在 command === 'eval' 时必然填上 eval 字段；这里是类型收窄，不是错误分支。
  if (evalArgs === undefined) {
    console.error('内部错误：eval 参数缺失');
    return 1;
  }

  // 1. 凭据。契约 §5.3：凭据缺失（CredentialError）属退出码 1 的用户错误。
  //    规则模式（--rules-only）也要凭据：契约的退出码表没有为它开例外，而两个
  //    LlmClient 是 RunEvalDeps 的必填项（构造本身不发请求，但构造需要 token）。
  //    这一条若将来要放宽，应先在契约里改，不在 CLI 里悄悄放行。
  let creds;
  try {
    creds = resolveCredentials();
  } catch (err) {
    if (isCredentialError(err)) {
      console.error(err.message);
      return 1;
    }
    console.error(`解析凭据失败：${errorText(err)}`);
    return 1;
  }

  // 2. 默认值（§5.2）：--set / --out 的缺省在这里补，因为默认 --out 要读时钟。
  const { setPath, outDir, baselinePath } = resolveEvalDefaults(evalArgs);
  const workspaceRoot = path.resolve(evalArgs.workspace);

  // 3. 两个客户端（契约 §2.5 第 5 条 / §2.6 易错点 1）：
  //    LlmClient 没有 model 参数，模型由 config.model 决定，所以解释与裁判
  //    必须是**两个实例**，各带自己的 config。裁判的 temperature 必须为 0。
  const explainConfig = makeConfig({
    baseUrl: creds.baseUrl,
    ...(evalArgs.model !== undefined ? { model: evalArgs.model } : {}),
  });
  const judgeConfig = makeConfig({
    baseUrl: creds.baseUrl,
    model: evalArgs.judgeModel,
    // 契约 §4.1：裁判温度 0 由 RuntimeConfig 提供（judge.ts 不往 CompleteOptions 里放），
    // 所以这里必须显式覆盖默认的 0.2，不能靠缺省。
    temperature: 0,
  });

  const client = new LlmClient(explainConfig, creds.token);
  // 裁判客户端无条件创建（契约 §2.5 第 5 条），`--rules-only` 时也建：
  //   1. `new LlmClient(...)` 只存 config 与 token，**不发任何网络请求**，
  //      所以「零网关成本」不受影响（零成本指的是零请求，不是零对象）；
  //   2. `RunEvalDeps.judgeClient` 是必填字段，规则模式下没有别的合法值可传；
  //   3. 若为了省这一个对象而复用解释 client，一旦 run.ts 的 rulesOnly 分支将来
  //      出 bug 读了 judgeClient，发出去的会是**解释模型**的裁判请求——用错模型比
  //      多建一个对象危险得多。宁可多建，也不给「悄悄用错模型」留路径。
  const judgeClient = new LlmClient(judgeConfig, creds.token);

  const logger = createLogger({ dir: null });

  try {
    const syntax = await initSyntax(resolveAssetBase(workspaceRoot));
    logFallback(logger, syntax);

    // 术语表与 explain 同源（术语注入与版本派生），评估要按契约记录 glossaryVersion。
    const glossary = loadGlossary(path.join(workspaceRoot, 'data', 'glossary.json'));
    const versions = {
      glossary: glossaryVersion(glossary),
      projectCtx: PROJECT_CTX_VERSION,
    };

    // 4. 组装 deps 与 options。字段名严格照契约 §2.4，不在此新增语义。
    const deps: RunEvalDeps = {
      client,
      judgeClient,
      config: explainConfig,
      judgeConfig,
      syntax,
      glossary,
      versions,
      logger,
    };

    const options: RunEvalOptions = buildRunEvalOptions(
      evalArgs,
      { setPath, outDir, baselinePath },
      workspaceRoot,
    );

    const result = await runEval(deps, options);

    // 5. 输出：stdout 只有汇总分数表（契约 §5.5；holdout 纪律要求不看逐条明细）。
    //    --dry-run 时 runEval 不写报告、不调网关，分数表没有意义，故不打印。
    if (!evalArgs.dryRun) {
      console.log(renderScoreTable(result.report));
      if (result.gate !== null) {
        console.log('');
        console.log(`门禁：${result.gate.passed ? '通过' : '不通过'}`);
        for (const reason of result.gate.reasons) console.log(`  - ${reason}`);
      }
      console.log(`报告：${result.mdPath}`);
    }

    return result.exitCode;
  } catch (err) {
    // 契约 §2.4 抛错约定：EvalDatasetError → 1；GatewayError（auth/model）→ 2。
    // 先按 `instanceof` 判，再按类名兜底：esbuild 打包后同一模块可能被装两份，
    // 两份 `EvalDatasetError` 的 `instanceof` 互不认（与 isCredentialError /
    // isSymbolNotFound 同一套理由），类名是契约语义里稳定的标识，不会跟着模块实例变。
    if (isEvalDatasetError(err)) {
      console.error(formatEvalDatasetError(err.message));
      return 1;
    }
    return reportFatalError(err);
  }
}

/**
 * 数据集/参数错误：`eval/run.ts` 导出的 `EvalDatasetError`，按类名兜一层。
 *
 * 现状（2026-11-27 核对）：`eval/report.ts` 已改为 `import { EvalDatasetError }
 * from './run.ts'` 并抛出真类，所以**全仓只有一份定义**，`instanceof` 在主进程里
 * 总是成立。按类名兜底仍保留，理由与前文的 `isCredentialError` / `isSymbolNotFound`
 * 完全一致：esbuild 打包后同模块可能被装两份，两份同名类的 `instanceof` 互不认。
 *
 * **不按 message 前缀判断**（即不写 `err.message.startsWith('EvalDatasetError：')`）：
 * message 里会拼进数据集路径与行内容，把用户数据当类型判据，一旦某行 JSON 恰好以
 * 该串开头就会把一个**非**数据集错误吞成 exit 1，掩盖真正的 bug。类名是稳定标识，
 * 且不随内容变化，兜底用它就够。
 */
export function isEvalDatasetError(err: unknown): err is Error {
  return err instanceof EvalDatasetError || (err instanceof Error && err.name === 'EvalDatasetError');
}

/**
 * 打印数据集错误文案。
 *
 * 上游（`eval/run.ts` / `eval/report.ts`）**已经不再拼 `EvalDatasetError：` 前缀**：
 * 前缀由本函数统一渲染成「数据集或参数错误：<内容>」，类名只是类型标识。
 *
 * 这里保留幂等剥离，是为了兜**历史调用点与外部构造的 message**——例如旧版本
 * `report.ts` 的 `rejectUncomparable` 曾自己拼过前缀，或调用方手工 `new
 * EvalDatasetError('EvalDatasetError：…')`。对当前上游而言这段剥离是 no-op：
 * 没有前缀就原样输出，不会改变任何现有文案。保留它的代价是一行 startsWith，
 * 收益是无论 message 来自哪一代代码，用户都只看到一句中文、不会出现双前缀。
 */
export function formatEvalDatasetError(message: string): string {
  const legacyPrefix = 'EvalDatasetError：';
  const text = message.startsWith(legacyPrefix) ? message.slice(legacyPrefix.length) : message;
  return `数据集或参数错误：${text}`;
}

/** 进度打印的节流间隔（毫秒）：逐文件打印在几万文件时会刷屏并拖慢 stderr。 */
const INDEX_PROGRESS_INTERVAL_MS = 500;

/**
 * `hover-ai index build`：离线建符号索引库（`05-engineering.md` §M4）。
 *
 * **不调网关**：本函数不 import 任何 llm/credentials 模块、不读凭据、不建 LlmClient。
 * `02` §1.0 与 `05 §M4` 的 DoD 都把建库明确为"独立 CLI 进程里的纯本地动作"。
 *
 * 输出分工：进度与提示一律走 **stderr**；`--json` 时 **stdout 只输出一行 JSON**，
 * 这样 `hover-ai index build … --json | jq` 不会被进度行污染。
 *
 * 退出码（`index --help` 里逐条写明）：0 成功 / 1 参数错误 / 2 构建出错 / 130 中断。
 * Ctrl+C 不靠"杀进程"实现： listener 里 `abort()`，`buildIndex` 在批尾看到后
 * 提交当前批次并返回 `interrupted: true`，主流程打印续做提示后返回 130。
 */
async function runIndexBuild(parsed: ParsedArgs): Promise<number> {
  const indexArgs = parsed.index;
  if (indexArgs === undefined) {
    console.error('内部错误：index 参数缺失');
    return 1;
  }

  const workspaceRoot = path.resolve(parsed.workspace);
  const outPath = path.resolve(workspaceRoot, indexArgs.out ?? '');

  // `.codeindex` 缺失只提示不失败（05 §M4 DoD）。生产抽取走 tree-sitter，不依赖 ctags。
  const environment = probeIndexEnvironment(workspaceRoot);
  for (const note of environment.notes) console.error(`提示：${note}`);

  // 父目录必须存在：sqlite 不会替我们建目录，报错会是一句难以定位的 "unable to open"。
  const parentDir = path.dirname(outPath);
  if (!fs.existsSync(parentDir)) {
    console.error(`错误：输出目录不存在：${parentDir}`);
    return 1;
  }

  const controller = new AbortController();
  let sigintCount = 0;
  const onSigint = (): void => {
    sigintCount += 1;
    if (sigintCount === 1) {
      console.error('\n收到 Ctrl+C：正在完成当前批次并退出（再按一次强制终止）…');
      controller.abort();
      return;
    }
    // 第二次 Ctrl+C：不等待，直接按中断退出。已提交的批次已在 `files.index_state` 里。
    console.error('\n强制终止。');
    process.exitCode = 130;
    process.exit(130);
  };
  process.on('SIGINT', onSigint);

  let db;
  try {
    db = openIndexDatabase(outPath);
  } catch (err) {
    process.off('SIGINT', onSigint);
    console.error(`错误：打不开索引库 \`${outPath}\`：${errorText(err)}`);
    return 2;
  }

  const startedAt = Date.now();
  let lastProgressAt = 0;
  try {
    const syntax = await initSyntax(resolveAssetBase(workspaceRoot));
    logFallback(createLogger({ dir: null }), syntax);
    try {
      const result = await buildIndex(
        {
          workspaceRoot,
          roots: indexArgs.roots,
          out: outPath,
          batchSize: indexArgs.batch,
          signal: controller.signal,
          onProgress: (p) => {
            // 进度只写 stderr；首帧与末帧必打，中间按时间节流。
            const now = Date.now();
            const isBoundary = p.filesDone === 0 || p.filesDone >= p.filesTotal;
            if (!isBoundary && now - lastProgressAt < INDEX_PROGRESS_INTERVAL_MS) return;
            lastProgressAt = now;
            const pct = p.filesTotal === 0 ? 100 : Math.floor((p.filesDone / p.filesTotal) * 100);
            const file = p.currentFile === '' ? '' : ` ${p.currentFile}`;
            console.error(
              `[${pct}%] ${p.filesDone}/${p.filesTotal} 文件，${p.symbolsDone} 符号${file}`,
            );
          },
        },
        db,
        syntax,
      );
      syntax.dispose();

      if (result.interrupted) {
        console.error('');
        console.error(`已中断，已提交 ${result.filesIndexed} 个文件；重跑会从断点续做。`);
        console.error(`库：${outPath}`);
        if (parsed.json) {
          console.log(
            JSON.stringify({
              interrupted: true,
              filesIndexed: result.filesIndexed,
              filesSkipped: result.filesSkipped,
              symbolsWritten: result.symbolsWritten,
              durationMs: result.durationMs,
              out: outPath,
              errors: result.errors,
            }),
          );
        }
        return 130;
      }

      // 成功路径：stderr 给人看，stdout 留给 --json。
      const summary = {
        filesIndexed: result.filesIndexed,
        filesSkipped: result.filesSkipped,
        symbolsWritten: result.symbolsWritten,
        durationMs: result.durationMs,
        out: outPath,
        errors: result.errors,
      };
      if (parsed.json) {
        console.log(JSON.stringify(summary));
      } else {
        console.error('');
        console.error(
          `完成：${result.filesIndexed} 个文件 / ${result.symbolsWritten} 个符号 / ` +
            `${result.durationMs}ms（跳过未变文件 ${result.filesSkipped} 个）`,
        );
        console.error(`库：${outPath}`);
      }
      if (result.errors.length > 0) {
        console.error(`有 ${result.errors.length} 个文件索引失败（index_state=3，重跑会重试）：`);
        for (const item of result.errors.slice(0, 20)) console.error(`  - ${item.file}：${item.message}`);
        if (result.errors.length > 20) console.error(`  … 其余 ${result.errors.length - 20} 条略`);
        // 部分失败按"构建出错"返回 2：建库命令的语义是"库可用"，有失败文件说明不完整。
        return 2;
      }
      return 0;
    } finally {
      // dispose 幂等性未在契约里保证，所以只在上面的正常路径调一次；
      // 这里不重复调用，避免对已释放的 handle 二次释放。
    }
  } catch (err) {
    console.error(`构建失败（${Date.now() - startedAt}ms）：${errorText(err)}`);
    if (process.env['HOVER_AI_DEBUG'] !== undefined && err instanceof Error && err.stack !== undefined) {
      console.error(err.stack);
    }
    return 2;
  } finally {
    process.off('SIGINT', onSigint);
    try {
      db.close();
    } catch {
      // 关闭失败不影响退出码：库文件已经落盘。
    }
  }
}

/**
 * CLI 主流程。返回退出码：0 成功 / 1 用户错误 / 2 网关错误（契约 §7）。
 */
export async function main(argv: string[]): Promise<number> {
  const parsed = parseArgs(argv);

  if (parsed.errors.length > 0) {
    for (const message of parsed.errors) console.error(`错误：${message}`);
    console.error('');
    // 参数错误时展示哪份帮助：eval 的参数错给 eval 帮助，否则给总帮助。
    // 只在「明确是 eval / index 子命令」时才换，explain / models 的报错形态一个字符不变。
    console.error(
      parsed.helpTopic === 'eval' || parsed.command === 'eval'
        ? EVAL_USAGE
        : parsed.helpTopic === 'index' || parsed.command === 'index'
          ? INDEX_USAGE
          : USAGE,
    );
    return 1;
  }

  if (parsed.command === 'help') {
    console.log(
      parsed.helpTopic === 'eval' ? EVAL_USAGE : parsed.helpTopic === 'index' ? INDEX_USAGE : USAGE,
    );
    return 0;
  }

  // `models` 与 `explain` 共用凭据 / 配置 / 网关错误处理，但不读文件、不建
  // tree-sitter、不发解释请求，因此单独走一条路径。
  if (parsed.command === 'models') {
    return runModels(parsed);
  }

  // eval 走自己的编排（runEval），退出码由它决定（含 eval 独有的 3）。
  if (parsed.command === 'eval') {
    return runEvalCommand(parsed);
  }

  // index build：纯本地建库，**不读凭据、不发任何网关请求**（05 §M4 的 DoD）。
  if (parsed.command === 'index') {
    return runIndexBuild(parsed);
  }

  if (parsed.target === null) {
    console.log(USAGE);
    return 0;
  }

  const target = parsed.target;
  const workspace = path.resolve(parsed.workspace);

  // 1. 读文件（相对路径按工作区根解析）。
  const absFile = path.resolve(workspace, target.file);
  let source: string;
  try {
    source = fs.readFileSync(absFile, 'utf8');
  } catch (err) {
    console.error(`读不到文件 \`${absFile}\`：${errorText(err)}`);
    return 1;
  }

  // 2. 凭据（环境变量 → 配置文件 → 中文报错）。
  let creds;
  try {
    creds = resolveCredentials();
  } catch (err) {
    if (isCredentialError(err)) {
      console.error(err.message);
      return 1;
    }
    console.error(`解析凭据失败：${errorText(err)}`);
    return 1;
  }

  // 3. 运行时配置。
  // 注意 cap 语义（01 §2.0）：`maxOutputTokens` 是**全局封顶**，实际注入 =
  // min(该层上限, cap)。`--max-tokens` 同时传两处——`makeConfig` 里的 cap 让
  // 用户调小时真的压住本层，`ExplainOptions.maxTokensOverride` 则按契约 §6
  // 以更高优先级指定**本次**的 `max_tokens`（两者取本次值，语义一致）。
  const config = makeConfig({
    // 凭据里的 baseUrl 必须生效，否则 ANTHROPIC_BASE_URL / 配置文件的网关地址会被忽略。
    baseUrl: creds.baseUrl,
    ...(parsed.model !== undefined ? { model: parsed.model } : {}),
    ...(parsed.maxTokens !== undefined ? { maxOutputTokens: parsed.maxTokens } : {}),
  });

  // 4. 日志：只写 stderr（契约 §5 的 dir: null）；--json 时 stdout 只有 JSON。
  const logger = createLogger({ dir: null });
  const relPath = toPosix(path.relative(workspace, absFile)) || path.basename(absFile);

  try {
    const syntax = await initSyntax(resolveAssetBase(workspace));
    logFallback(logger, syntax);

    // 5. 术语表：M1 允许空表（契约 §4.2），缺失时 loadGlossary 返回 []。
    //    术语块由编排层（T10 的 explain）按 `buildGlossaryBlock` 选中并注入；
    //    这里只负责加载数据源与两个版本号（content_key 的第 9/10 段）。
    const projectProfile = process.env['HOVER_AI_PROJECT_PROFILE'] === 'openharmony' ? 'openharmony' : 'general';
    const glossary = projectProfile === 'openharmony' ? loadGlossary(path.join(workspace, 'data', 'glossary.json')) : [];
    const versions = {
      glossary: glossaryVersion(glossary),
      projectCtx: PROJECT_CTX_VERSION,
    };

    // 6. 目标 → SymbolRef。
    let line: number;
    if (target.kind === 'position') {
      line = target.line;
    } else {
      const found = resolveSymbolLine(syntax, source, relPath, target.name);
      if (found === null) {
        console.error(`在 \`${absFile}\` 里找不到名为「${target.name}」的符号`);
        return 1;
      }
      line = found;
    }

    const ref: SymbolRef = {
      relPath,
      languageId: languageIdFor(relPath),
      line,
      character: target.kind === 'position' ? target.column : 0,
      word: target.kind === 'symbol' ? target.name : null,
      documentVersion: 0,
    };

    const client = new LlmClient(config, creds.token);
    logger.info('cli.explain', {
      layer: parsed.layer,
      relPath,
      line,
      dryRun: parsed.dryRun,
      glossaryEntries: glossary.length,
    });

    const result = await explain(
      ref,
      source,
      { syntax, client, config, logger, glossary, versions, projectProfile, explanationIdentity: projectProfile },
      {
        layer: parsed.layer,
        // 01 §2.6：L0 用 brief 档，L1 用 full 档。
        detail: parsed.layer === 'L0' ? 'brief' : 'full',
        dryRun: parsed.dryRun,
        noCache: parsed.noCache,
        // 两个覆盖都传：model 已在 config 里生效（LlmClient 用 config.model），这里再传一次
        // 是契约 §6 的字段，语义与 config 一致；maxTokensOverride 按契约优先级最高。
        ...(parsed.model !== undefined ? { model: parsed.model } : {}),
        ...(parsed.maxTokens !== undefined ? { maxTokensOverride: parsed.maxTokens } : {}),
      },
    );

    // 7. 输出。
    if (parsed.dryRun) {
      if (parsed.json) {
        console.log(
          JSON.stringify(
            {
              dryRun: true,
              system: result.prompt.system,
              user: result.prompt.user,
              key: result.key,
              timings: result.timings,
            },
            null,
            2,
          ),
        );
      } else {
        console.log('===== system =====');
        console.log(result.prompt.system);
        console.log('===== user =====');
        console.log(result.prompt.user);
      }
      return 0;
    }

    if (parsed.json) {
      console.log(JSON.stringify(buildJsonPayload(result), null, 2));
      return 0;
    }

    printHuman(result, parsed.layer);
    if (parsed.stats) {
      printStats(result);
    }
    return 0;
  } catch (err) {
    return reportFatalError(err);
  }
}

/**
 * 是否被直接执行（而不是被测试 import）。
 *
 * 为什么不用 `import.meta.url === file://${process.argv[1]}`：本文件按 CommonJS
 * 类型检查（无 `"type": "module"`），`tsc` 对 `import.meta` 报 TS1470；esbuild 打成
 * CJS 后 `import.meta.url` 也是空对象（实测），判断恒为假。
 * 也不用 `__dirname`：源码以原生 ESM 直接跑（`node --experimental-strip-types
 * src/cli.ts`）时它不存在。
 *
 * 因此按**入口文件的真实路径**判断：
 * - 先 `realpathSync` 解掉符号链接。`package.json` 的 `bin` 安装后是
 *   `node_modules/.bin/hover-ai -> ../hover-ai/dist/cli.js`，直接执行时
 *   `process.argv[1]` 是那个**符号链接本身**（实测 Node 22 不自动解析），
 *   只看 basename 会得到 `hover-ai`，判断失败 → CLI 静默什么都不做。
 * - 再要求 basename 是 `cli.<ext>`，单测 import 时入口是测试框架自己的文件，自然为假。
 *
 * M1 阶段这个判断不需要更精确；若将来出现「把一个也叫 cli.js 的入口 import 本文件」
 * 的场景，需要改回与 `__filename` / 模块真实路径的比较。
 */
function isDirectExecution(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;

  let real = path.resolve(entry);
  try {
    real = fs.realpathSync(real);
  } catch {
    // 路径不存在（例如被删掉的临时入口）时退回原路径判断。
  }
  return /^cli\.(ts|js|mjs|cjs)$/.test(path.basename(real));
}

if (isDirectExecution()) {
  main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err: unknown) => {
      // main 内部已捕获绝大多数错误；这里兜住 main 自身抛出的意外。
      console.error(`意外错误：${errorText(err)}`);
      if (process.env['HOVER_AI_DEBUG'] !== undefined && err instanceof Error && err.stack !== undefined) {
        console.error(err.stack);
      }
      process.exitCode = 1;
    });
}
