/**
 * OpenAI 兼容网关客户端。
 *
 * 只支持本环境需要的最小能力：单个 user 消息、JSON 输出、关闭思维链。
 *
 * 不做 stream：网关其实是真流式（2026-11-29 实测首 delta 705ms、末 delta 1038ms，
 * 见 `docs/VERIFIED-FACTS.md`），但**本文件不做它不是网关的原因，是宿主的原因**：
 * `HoverProvider.provideHover` 返回即定稿，没有更新钩子，所以流式对悬停框没有意义。
 * 面板（webview）可以流式，但那是后续工作，且 L0 输出太短（`{text}` 要 25–35 tok 才
 * 闭合），流式的收益在噪声内（824ms vs 非流式 855ms）。
 */

import type { RuntimeConfig } from '../config.ts';
import {
  GatewayError,
  classifyHttpError,
  classifyOpenAiHttpError,
  classifyNetworkError,
} from './errors.ts';
import { estimateTokens, resolveMaxTokens } from './tokens.ts';
import type { LayerName } from './schema.ts';
import type { Logger } from '../log.ts';

/**
 * 输入侧护栏触发时抛出的错误：这次请求**没有发出去**，因为 prompt 估算 token 超过
 * `RuntimeConfig.maxPromptTokens`。
 *
 * 为什么不复用 `GatewayError`：
 * - `GatewayError` 的每个 `kind` 都描述「网关那边发生了什么」（鉴权、限流、截断、
 *   JSON 不合法……）。`toUserMessage()` 会按 kind 给「请检查 baseUrl / 调大
 *   maxOutputTokens」这类建议——对「输入太大」全是错的建议；
 * - `GatewayError` 带 `retryable`，而这个错误重试**必然得到同样结果**（同一段代码
 *   每次估算都一样）。把它混进重试链只会白白多发两次请求、多记两次账。
 *
 * 所以它是一个独立的、带类型的错误。上层（`explain-deep.ts` / `followup.ts` /
 * `hover-state.ts`）用 `instanceof` 或 `isPromptTooLargeError` 单独识别，渲染成
 * 「这段代码太大，无法解释（估算 N tokens，超过上限 M）」，而不是「网关失败」。
 */
export class PromptTooLargeError extends Error {
  /** 估算出的输入 token 数（来自 `promptTokenEstimate`）。 */
  readonly estimatedTokens: number;
  /** 触发时的上限（来自 `RuntimeConfig.maxPromptTokens`）。 */
  readonly limit: number;
  /** 输入字符数，排障时区分「确实超限」与「估算离谱」。 */
  readonly promptChars: number;

  constructor(estimatedTokens: number, limit: number, promptChars: number) {
    // `message` 本身就是**面向用户**的那句话，而不是给开发者看的内部描述。
    // 理由：这个错误的渲染点分散在多个不属于同一份改动范围的文件里
    // （`deep-format.ts` 的 `deepFailureToLayerState`、CLI 的 `reportFatalError`、
    // 悬停的离线兜底），它们对「非 GatewayError」的默认处理都是「把 err.message
    // 拼进一句提示」。把用户话术放进 message，能让所有兜底路径直接可读，
    // 不依赖某一处先认领这个类型；认领了的地方用 `toUserMessage()` 还能再加一句建议。
    super(`这段代码太大，无法解释（估算 ${estimatedTokens} tokens，超过上限 ${limit}）`);
    this.name = 'PromptTooLargeError';
    this.estimatedTokens = estimatedTokens;
    this.limit = limit;
    this.promptChars = promptChars;
  }

  /** 面向用户的中文说明，不含堆栈。与 `GatewayError.toUserMessage()` 同一用途。 */
  toUserMessage(): string {
    return `${this.message}。请缩到较小的符号，或调大 hoverAi.maxPromptTokens。`;
  }
}

/** 跨模块/跨 realm 也能判定（`instanceof` 在打包后有时会因两份副本失效）。 */
export function isPromptTooLargeError(err: unknown): err is PromptTooLargeError {
  return err instanceof PromptTooLargeError || (err instanceof Error && err.name === 'PromptTooLargeError');
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface CompletionUsage {
  promptTokens: number;
  completionTokens: number;
  /** 命中前缀缓存的 token 数。0 表示没命中。 */
  cachedTokens: number;
  reasoningTokens: number;
}

export interface CompletionResult {
  text: string;
  usage: CompletionUsage;
  /** 网关返回的真实模型名，可能和请求的别名不同（实测 v4.1-flash → v4-1-flash-261017） */
  responseModel: string;
  latencyMs: number;
  /** finish_reason，用于区分正常结束和被截断 */
  finishReason: string;
  /**
   * 网关自报的上游耗时（`X-Envoy-Upstream-Service-Time`，毫秒）。
   *
   * 为什么单独带出来：`latencyMs` 是**客户端视角**的总耗时（含 DNS、连接、排队、
   * 网关自己的处理、模型生成、以及我们这端的读 socket）。`upstreamMs` 是**网关视角**
   * 的模型耗时。两者的差值是「慢在网络/排队」还是「慢在模型」的唯一判据——
   * 没有它，看到 latency 3s 只能瞎猜（见 `docs/design/05-engineering.md` §6.2）。
   *
   * `null` 表示响应里没有这个头（网关升级/换实现/走代理时可能消失）。**不做猜测性
   * 填充**：拿不到就是拿不到，宁可日志里缺这一项，也不要写一个看起来合理但错的数。
   */
  upstreamMs: number | null;
}

export interface CompleteOptions {
  /** Host-only consent/freshness guard, invoked before every transport attempt including retries. */
  assertMaySend?: () => void;
  messages: ChatMessage[];
  /**
   * 当前层。给了就按层取 max_tokens（再被 config.maxOutputTokens 封顶）；
   * 不给则直接用 maxOutputTokens。注入端必须知道层，否则没法按层取值。
   */
  layerId?: LayerName;
  /** 显式覆盖 config 里的值，优先级最高（评估与预热时会用到） */
  maxTokens?: number;
  temperature?: number;
  /** 强制 JSON 输出。网关支持，3/3 实测通过 */
  jsonMode?: boolean;
  signal?: AbortSignal;
}

interface RawChoice {
  message?: { content?: string };
  finish_reason?: string;
}

interface RawUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  prompt_tokens_details?: { cached_tokens?: number };
  completion_tokens_details?: { reasoning_tokens?: number };
}

interface RawResponse {
  choices?: RawChoice[];
  usage?: RawUsage;
  model?: string;
}

/** 指数退避：0.5s、1.5s。实测的网关瞬时故障在这两个间隔内都能恢复。 */
const RETRY_DELAYS_MS = [500, 1500];

/**
 * `truncated` 重试时 max_tokens 的放大倍数。
 *
 * 取 1.5 的依据是 05 §4.1 / R7 的原文「重试一次 +50% tokens」，
 * 不是自拟的倍数。放大值还要被 `config.maxOutputTokens` 封顶（01 §2.0）。
 */
const TRUNCATION_GROWTH = 1.5;

/**
 * 等待 `ms` 毫秒，**可被 `signal` 打断**。
 *
 * 为什么必须接 signal：重试退避曾经是纯 `setTimeout`，面板 8s 超时或用户点「停止」
 * （都走 `controller.abort()`）之后，**正在退避的那条链**照样睡满 500ms/1500ms，
 * 醒来再发一次新请求——于是一次超时最多变成 3 次网关请求，全部计入 `budget` 配额，
 * 与 `vscode/panel.ts` 里「超时后 abort 底层控制器，保证链路真的停，而不是只让 UI
 * 不再等（底层仍然占着网关连接与配额）」的承诺直接矛盾。
 *
 * abort 时**立刻**落定（不等满 `ms`），并 `clearTimeout` 清掉定时器避免泄漏。
 * 未传 signal 时保持原来的纯睡眠语义（供不关心取消的调用路径使用）。
 */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal === undefined) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
  // 已经取消：不必再挂定时器，直接落定，由调用方在退避后统一判定。
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    // 定时器到点与 abort 先到都会走这里；先清定时器再解注册，重复触发也无害。
    const finish = (): void => {
      if (timer !== undefined) clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    };
    timer = setTimeout(finish, ms);
    signal.addEventListener('abort', finish, { once: true });
  });
}

/**
 * 计算本次请求实际要发的 max_tokens（与 completeOnce 里的调用同源）。
 * complete() 用它算 truncated 重试的放大基准，保证两边口径一致。
 */
function effectiveMaxTokens(config: RuntimeConfig, options: CompleteOptions): number {
  return resolveMaxTokens(
    options.layerId,
    options.maxTokens,
    config.layerMaxTokens,
    config.maxOutputTokens,
  );
}

/**
 * 用户主动取消。
 *
 * `AbortSignal.timeout()` 抛 `TimeoutError`，用户 `abort()` 抛 `AbortError`
 * （均已在 node v22.23.2 实测），但 `abort(reason)` 传入自定义 reason 时
 * 抛的是那个对象本身（可以是普通 `Error`）。所以不能只靠 `e.name` 判别，
 * 还要看调用方传进来的 signal 是否已 abort。
 */
function cancelledError(cause?: unknown): GatewayError {
  return new GatewayError('cancelled', '请求已被调用方取消', {
    retryable: false,
    ...(cause !== undefined ? { cause } : {}),
  });
}

function isUserCancelled(signal: AbortSignal | undefined): boolean {
  return signal !== undefined && signal.aborted;
}


export class LlmClient {
  private readonly config: RuntimeConfig;
  private readonly token: string;
  /**
   * 可选日志出口，只用于输入侧护栏（`llm.prompt-*`）与将来的诊断事件。
   *
   * 为什么用构造参数而不是 `CompleteOptions.logger`：日志是客户端的**实例级**依赖
   * （同一个 client 打同一份日志），逐次请求传会让调用点在热路径上重复拼装；空值
   * 合法是为了已有构造点（CLI、测试桩、假 client）不必一次性改签名。
   */
  private readonly logger: Logger | undefined;
  private readonly onCompleted: (() => void) | undefined;

  constructor(config: RuntimeConfig, token: string, logger?: Logger, onCompleted?: () => void) {
    this.config = config;
    this.token = token;
    this.logger = logger;
    this.onCompleted = onCompleted;
  }

  /** 网关根地址，不带尾斜杠。 */
  private endpoint(): string {
    const base = this.config.baseUrl.replace(/\/+$/, '');
    return `${base}/v1/chat/completions`;
  }

  /**
   * 输入侧护栏：估算 prompt token，超限则抛 `PromptTooLargeError`，请求不发。
   *
   * 为什么**不截断**：截断会切坏语法结构（选中一半的函数、断在字符串/宏中间），
   * 模型对着残缺代码给出的解释看起来对、实际基于错误材料——本项目的一条硬原则是
   * 「错的答案比没有答案危险得多」。所以这里只做「拒绝并给可归因的原因」，不做
   * 「悄悄改小再发」。
   *
   * 为什么上限用 `<= 0` 表示关闭：输入侧标定需要「不设闸」的对照组。
   *
   * `promptTokens=0` 的边界（估算为 0，例如空消息）永远不触发——`0 > limit` 恒假，
   * 无需特判。
   */
  private assertPromptWithinLimit(messages: ChatMessage[]): void {
    const limit = this.config.maxPromptTokens;
    if (!Number.isFinite(limit) || limit <= 0) return;

    const estimated = promptTokenEstimate(messages);
    if (estimated <= limit) return;

    // ⚠️ 接线缺口（「函数级绿、接线级红」的典型）：**生产路径当前不传 logger**，
    // 因此下面这条 `llm.prompt-too-large` warn 在生产里不会落盘。接线点在
    // `src/vscode/adapters.ts` 与 `src/cli.ts` 的 `new LlmClient(...)`（把已有的
    // logger 作为第三个实参传入即可）。这里保留 logger 可选、不强改为必填，是因为
    // 大量构造点（CLI、测试桩、假 client）在别处，改签名会连累它们；但**别误以为
    // 日志已经在跑**。拦截本身不依赖 logger（错误照抛），缺的只是可观测性。
    //
    // 字符数只用于把「确实超限」与「估算离谱」分开：估算偏高时字符数会与 tokens
    // 不成比例（中文密集 vs 纯 ASCII），排障时这是唯一能自证的一对数字。
    // `estimator` 显式标成启发式：本仓库没有真实分词器，这个值**不是** `usage.prompt_tokens`。
    // 若日后用户反馈「明明不大却被拦」，用同时记下的 `promptChars` 与该模型已知的
    // 上下文窗口对照即可判断是「真的超了」还是「估算偏保守」。
    const chars = messages.reduce((sum, m) => sum + m.content.length, 0);
    this.logger?.warn('llm.prompt-too-large', {
      promptTokens: estimated,
      limit,
      promptChars: chars,
      estimator: 'heuristic',
    });
    throw new PromptTooLargeError(estimated, limit, chars);
  }

  /**
   * 发一次请求，含重试。
   *
   * 重试策略：
   * - 只有 `retryable` 的错误才重试，最多 `config.maxRetries` 次；
   * - 退避**可被 `options.signal` 打断**：abort 后立刻停，不再发下一次请求（否则
   *   一次超时会被退避中的链拖成多次网关请求，详见 `sleep` 的注释）；
   * - `truncated` 按 05 §4.1 / R7 的「重试一次 +50% tokens」：整个调用内**最多
   *   一次**（不是每轮都翻倍），放大 `TRUNCATION_GROWTH` 倍且不超过
   *   `config.maxOutputTokens`。已经顶到 cap 还是截断，说明放大无效，不再重试。
   *   仍截断时抛出 `truncated`，「降级为纯文本」的行为规格不足（05 §4.1 未定义
   *   具体字段映射），留给上层裁定，不在客户端编造。
   */
  async complete(options: CompleteOptions): Promise<CompletionResult> {
    // 输入侧护栏必须在**第一次尝试之前**判定一次，且判定的是「本次实际会发的消息」。
    // 位置选在 `complete` 而不是 `completeOnce` 的理由：`complete` 是重试循环的入口，
    // 放这里能让「超限」完全绕过重试与截断放大逻辑——同一段代码的估算每次一样，
    // 重试必得同样结果（见 `PromptTooLargeError` 的注释）。
    this.assertPromptWithinLimit(options.messages);

    let lastError: GatewayError | undefined;
    let attemptOptions: CompleteOptions = options;
    let maxTokens = effectiveMaxTokens(this.config, options);
    /** truncated 的放大只允许发生一次（05 §4.1「重试一次」）。 */
    let truncationRetried = false;

    for (let attempt = 0; attempt <= this.config.maxRetries; attempt += 1) {
      options.assertMaySend?.();
      try {
        const result = await this.completeOnce(attemptOptions);
        if (!options.signal?.aborted) this.onCompleted?.();
        return result;
      } catch (err) {
        // 用户已取消时，底层 fetch 有时抛的是自定义 reason / 裸 DOMException，未必是
        // 带 kind 的 GatewayError；先按 signal 状态统一成 cancelled，避免落进下面的
        // 「未知错误 → unknown」分支，把取消误报成未知错误。
        const gatewayError = isUserCancelled(options.signal)
          ? cancelledError(err)
          : err instanceof GatewayError
            ? err
            : new GatewayError('unknown', (err as Error).message, {
                retryable: false,
                cause: err,
              });

        lastError = gatewayError;
        if (!gatewayError.retryable || attempt === this.config.maxRetries) {
          throw gatewayError;
        }

        if (gatewayError.kind === 'truncated') {
          if (truncationRetried) {
            // 已经放大过一次仍截断：再翻倍没有依据，也不该继续白等。
            throw gatewayError;
          }
          const grown = Math.min(
            Math.ceil(maxTokens * TRUNCATION_GROWTH),
            this.config.maxOutputTokens,
          );
          // 已经到 cap：放大无效，重试只会拿到同样的截断。直接抛出。
          if (grown <= maxTokens) {
            throw gatewayError;
          }
          truncationRetried = true;
          maxTokens = grown;
          attemptOptions = { ...attemptOptions, maxTokens };
        }

        const delay = RETRY_DELAYS_MS[Math.min(attempt, RETRY_DELAYS_MS.length - 1)] ?? 1500;
        // 退避可被打断：abort 时立刻落定，绝不为一个调用方已经不要的请求睡满退避。
        await sleep(delay, options.signal);
        // 「退避被中断那一刻」和「退避刚睡完」是两个不同时刻：
        // 后者 signal 可能刚 abort。发下一次请求前必须再判一次，否则会漏掉这一跳。
        if (isUserCancelled(options.signal)) {
          throw cancelledError(options.signal?.reason);
        }
      }
    }

    // 循环要么返回要么抛出，走到这里说明逻辑有洞
    throw lastError ?? new GatewayError('unknown', '重试逻辑异常结束', { retryable: false });
  }

  private async completeOnce(options: CompleteOptions): Promise<CompletionResult> {
    const openAi = this.config.provider === 'openai';
    const maxTokens = effectiveMaxTokens(this.config, options);
    const body = {
      model: this.config.model,
      messages: options.messages,
      ...(openAi ? { max_completion_tokens: maxTokens } : {
        max_tokens: maxTokens,
        temperature: options.temperature ?? this.config.temperature,
        // 内网的 DeepSeek 默认开启思考，需显式关闭（VERIFIED-FACTS §2）。
        thinking: { type: 'disabled' },
      }),
      stream: false,
      ...(options.jsonMode ? { response_format: { type: 'json_object' } } : {}),
    };

    const started = Date.now();

    // AbortSignal.timeout 与外部 signal 合并：任一触发都取消
    const timeoutSignal = AbortSignal.timeout(this.config.timeoutMs);
    const signal = options.signal
      ? AbortSignal.any([timeoutSignal, options.signal])
      : timeoutSignal;

    let response: Response;
    try {
      response = await fetch(this.endpoint(), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.token}`,
        },
        body: JSON.stringify(body),
        signal,
      });
    } catch (err) {
      // 用户主动 abort / 自定义 reason 都会被 fetch 以「被取消」的形式抛出，
      // 必须与客户端自己的 timeout 区分：前者不可重试，且不该报"超时"。
      if (isUserCancelled(options.signal)) {
        throw cancelledError(err);
      }
      throw classifyNetworkError(err, this.config.timeoutMs);
    }

    const latencyMs = Date.now() - started;

    let text: string;
    try {
      text = await response.text();
    } catch (err) {
      // 读 body 期间超时/取消/连接中断都发生在这里。此时 fetch 已成功返回，
      // 不包裹的话裸 DOMException / TypeError 会漏到上层。
      if (isUserCancelled(options.signal)) {
        throw cancelledError(err);
      }
      const e = err as Error & { name?: string };
      if (e.name === 'AbortError' || e.name === 'TimeoutError') {
        throw classifyNetworkError(err, this.config.timeoutMs);
      }
      throw new GatewayError('unknown', e.message, { retryable: false, cause: err });
    }

    if (!response.ok) {
      const classifyError = openAi ? classifyOpenAiHttpError : classifyHttpError;
      throw classifyError(response.status, text);
    }

    let parsed: RawResponse;
    try {
      parsed = JSON.parse(text) as RawResponse;
    } catch (err) {
      throw new GatewayError('bad-json', `响应不是合法 JSON：${text.slice(0, 200)}`, {
        retryable: false,
        cause: err,
      });
    }

    const choice = parsed.choices?.[0];
    const content = choice?.message?.content;
    if (typeof content !== 'string') {
      throw new GatewayError('bad-json', '响应缺少 choices[0].message.content', {
        retryable: false,
      });
    }

    const finishReason = choice?.finish_reason ?? 'unknown';

    // 截断必须单独标出来，否则上层会把"JSON 不完整"误判成"模型胡说"
    if (finishReason === 'length') {
      throw new GatewayError('truncated', `输出达到 max_tokens 上限被截断`, {
        retryable: true,
      });
    }

    return {
      text: content,
      usage: {
        promptTokens: parsed.usage?.prompt_tokens ?? 0,
        completionTokens: parsed.usage?.completion_tokens ?? 0,
        cachedTokens: parsed.usage?.prompt_tokens_details?.cached_tokens ?? 0,
        reasoningTokens: parsed.usage?.completion_tokens_details?.reasoning_tokens ?? 0,
      },
      responseModel: parsed.model ?? '',
      latencyMs,
      finishReason,
      upstreamMs: readUpstreamMs(response.headers),
    };
  }
}

/**
 * 只为诊断用：列出网关上的模型。不发 token 会得到 401，能证明链路通。
 *
 * 所有失败都统一成 `GatewayError`：`toUserMessage()` 只接受它，CLI 的
 * `err instanceof GatewayError` 分支也只在它是真时才走"中文报错不抛栈"。
 * 裸 `DOMException(TimeoutError)` / `TypeError` / `SyntaxError` 漏出去会
 * 退化成「未知错误」路径。
 *
 * 分类复用既有的两条：网络/超时走 `classifyNetworkError`，HTTP 失败走
 * `classifyHttpError`；JSON 解析失败归 `bad-json`（与 complete() 一致）。
 */
export async function listModels(config: RuntimeConfig, token: string): Promise<string[]> {
  const base = config.baseUrl.replace(/\/+$/, '');

  let response: Response;
  try {
    response = await fetch(`${base}/v1/models`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(config.timeoutMs),
    });
  } catch (err) {
    throw classifyNetworkError(err, config.timeoutMs);
  }

  if (!response.ok) {
    let bodyText = '';
    try {
      bodyText = await response.text();
    } catch (err) {
      const e = err as Error & { name?: string };
      if (e.name === 'AbortError' || e.name === 'TimeoutError') {
        throw classifyNetworkError(err, config.timeoutMs);
      }
      throw new GatewayError('unknown', e.message, { retryable: false, cause: err });
    }
    const classifyError = config.provider === 'openai' ? classifyOpenAiHttpError : classifyHttpError;
    throw classifyError(response.status, bodyText);
  }

  let payload: { data?: { id?: string }[] };
  try {
    payload = (await response.json()) as { data?: { id?: string }[] };
  } catch (err) {
    const e = err as Error & { name?: string };
    // 读 body 时超时/中断（连接被提前掐断）不是 JSON 语法问题，按网络错误归类。
    if (e.name === 'AbortError' || e.name === 'TimeoutError') {
      throw classifyNetworkError(err, config.timeoutMs);
    }
    throw new GatewayError('bad-json', `响应不是合法 JSON：${e.message}`, {
      retryable: false,
      cause: err,
    });
  }

  return (payload.data ?? []).map((m) => m.id ?? '').filter(Boolean);
}

/** 验证所选模型能生成 JSON。用固定提示，不读取工作区。 */
export async function verifyOpenAiConnection(config: RuntimeConfig, key: string): Promise<void> {
  const client = new LlmClient({ ...config, timeoutMs: 10_000, maxRetries: 0 }, key);
  try {
    const result = await client.complete({
      messages: [{ role: 'user', content: 'Return only this JSON object: {"ok":true}' }],
      jsonMode: true,
      maxTokens: 128,
    });
    let response: unknown;
    try {
      response = JSON.parse(result.text);
    } catch {
      // 固定提示验证的是实际讲解需要的 JSON 输出。
    }
    if (typeof response !== 'object' || response === null || !('ok' in response) || response.ok !== true) {
      const message = 'OpenAI 模型没有返回预期结果，请重试或更换模型。';
      throw new GatewayError('bad-json', message, { retryable: false, userMessage: message });
    }
  } catch (error) {
    if (error instanceof GatewayError && (error.kind === 'network' || error.kind === 'timeout')) {
      const message = '无法连接 OpenAI，请检查网络后重试。';
      throw new GatewayError(error.kind, message, { retryable: false, userMessage: message });
    }
    throw error;
  }
}

/** 供日志使用：prompt 的 token 量级。 */
export function promptTokenEstimate(messages: ChatMessage[]): number {
  return messages.reduce((sum, m) => sum + estimateTokens(m.content), 0);
}

/**
 * 从响应头读网关自报的上游耗时（`X-Envoy-Upstream-Service-Time`）。
 *
 * 为什么用 `Headers` 而不是 `any`：调用方传入的是 `fetch` 的 `response.headers`，
 * 它有 `get()`。收窄成只声明 `get` 的结构，是为了单测能直接喂一个假对象，
 * 不必伪造整个 `Headers`（与 `vscode/settings.ts` 只声明 `get`/`inspect` 同一思路）。
 *
 * 返回 `null` 的三种情况都**不报错**：头缺失、值不是有限数、值非正。
 * 这个字段是诊断用的旁路信息，缺失不该影响任何主流程——所以既不抛，也不猜。
 * 显式排除 `<= 0`：Envoy 在请求没到达上游时可能写 0，把它当成"上游耗时 0ms"
 * 会让人误判成"模型瞬间返回、全是网络慢"，比缺失更有害。
 */
function readUpstreamMs(headers: { get(name: string): string | null }): number | null {
  let raw: string | null;
  try {
    raw = headers.get('X-Envoy-Upstream-Service-Time');
  } catch {
    return null;
  }
  if (raw === null || raw.trim() === '') return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.round(n);
}
