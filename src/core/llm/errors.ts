/**
 * 网关错误分类。
 *
 * 实测（05 §0.2）：不能只看 HTTP 状态码。模型名写错时返回的是
 * 503 + body 里的 model_not_found，不是 404。并发过高返回的是
 * 500 + "Database error"，属于可重试的瞬时故障，没有 Retry-After。
 */

export type ErrorKind =
  | 'auth'        // 401 Invalid token —— 令牌错误，重试无用
  | 'model'       // model_not_found —— 模型名错误，重试无用
  | 'rate-limit'  // 429 或网关侧限流
  | 'quota'
  | 'server'      // 5xx 瞬时故障，可重试
  | 'timeout'     // 客户端超时，可重试
  | 'cancelled'   // 用户主动 abort，不可重试（重试用户已经不要的请求没有意义）
  | 'network'     // 连不上，可重试
  | 'truncated'   // finish_reason=length，JSON 被切断，可重试（加大 max_tokens）
  | 'bad-json'    // 模型返回的不是合法 JSON，不可重试（换 prompt）
  | 'unknown';

export class GatewayError extends Error {
  readonly kind: ErrorKind;
  readonly retryable: boolean;
  readonly status?: number;
  readonly userMessage?: string;
  /** 网关返回的 request id，排障时给管理员看 */
  readonly requestId?: string;

  constructor(
    kind: ErrorKind,
    message: string,
    options: { retryable: boolean; status?: number; requestId?: string; cause?: unknown; userMessage?: string },
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'GatewayError';
    this.kind = kind;
    this.retryable = options.retryable;
    if (options.status !== undefined) this.status = options.status;
    if (options.userMessage !== undefined) this.userMessage = options.userMessage;
    if (options.requestId !== undefined) this.requestId = options.requestId;
  }

  /** 面向用户的中文说明，不包含堆栈。 */
  toUserMessage(): string {
    if (this.userMessage !== undefined) return this.userMessage;
    switch (this.kind) {
      case 'auth':
        return '网关令牌无效或已过期。请检查 ANTHROPIC_AUTH_TOKEN，或在 VS Code 里运行「Hover AI: 设置网关令牌」。';
      case 'model':
        return `模型不可用：${this.message}。请检查 hoverAi.model 设置，或联系网关管理员确认模型名。`;
      case 'rate-limit':
        return '网关限流，请稍后重试。';
      case 'quota':
        return 'API 额度不足，请检查 API 项目的余额和用量限制。';
      case 'server':
        return `网关内部错误（可重试）：${this.message}`;
      case 'timeout':
        return `请求超时（${this.message}）。网关可能繁忙。`;
      case 'cancelled':
        return '请求已取消（用户主动中止）。';
      case 'network':
        return `无法连接网关：${this.message}。请检查网络，或 hoverAi.baseUrl 设置。`;
      case 'truncated':
        return '回答被截断，JSON 不完整。请调大 hoverAi.maxOutputTokens。';
      case 'bad-json':
        return `模型返回的内容不是合法 JSON：${this.message}`;
      default:
        return `未知错误：${this.message}`;
    }
  }
}

interface GatewayErrorBody {
  error?: {
    code?: string;
    message?: string;
    type?: string;
  };
}

/** 从网关的 response body 里提取错误码与提示。 */
function parseErrorBody(text: string): { code: string; message: string } {
  try {
    const parsed = JSON.parse(text) as GatewayErrorBody;
    return {
      code: parsed.error?.code ?? '',
      message: parsed.error?.message ?? text.slice(0, 200),
    };
  } catch {
    return { code: '', message: text.slice(0, 200) };
  }
}

/** 从错误消息里抠出 request id，网关的格式是 "(request id: xxx)"。 */
function extractRequestId(message: string): string | undefined {
  const match = /request id:\s*([A-Za-z0-9-]+)/.exec(message);
  return match?.[1];
}

/**
 * 把一次 HTTP 失败归类。
 *
 * 判定顺序有讲究：先看 body 里的 code，再看状态码。因为实测模型名错误
 * 返回 503，按状态码会误判成"可重试的服务端错误"，白白重试两次。
 */
export function classifyHttpError(status: number, bodyText: string): GatewayError {
  const { code, message } = parseErrorBody(bodyText);
  const requestId = extractRequestId(message);

  if (status === 401 || code === 'invalid_token') {
    return new GatewayError('auth', message, { retryable: false, status, ...(requestId && { requestId }) });
  }

  // 模型名错误：实测是 503 + model_not_found，必须优先于 5xx 判定
  if (code === 'model_not_found' || /model.*not.*found/i.test(message)) {
    return new GatewayError('model', message, { retryable: false, status, ...(requestId && { requestId }) });
  }

  if (status === 429) {
    return new GatewayError('rate-limit', message, { retryable: true, status, ...(requestId && { requestId }) });
  }

  if (status >= 500) {
    return new GatewayError('server', message, { retryable: true, status, ...(requestId && { requestId }) });
  }

  return new GatewayError('unknown', message, { retryable: false, status, ...(requestId && { requestId }) });
}

/** OpenAI 的错误正文可能包含凭据片段，只向调用方提供固定的说明。 */
export function classifyOpenAiHttpError(status: number, bodyText: string): GatewayError {
  const { code } = parseErrorBody(bodyText);
  const classified = classifyHttpError(status, bodyText);
  let { kind, retryable } = classified;
  let message = `OpenAI 请求失败（HTTP ${status}）。`;
  if (kind === 'auth') {
    message = 'OpenAI API Key 无效或已过期，请重新填写。';
  } else if (kind === 'model' || status === 403 || status === 404) {
    kind = 'model';
    retryable = false;
    message = '当前 API Key 无权调用所选 OpenAI 模型，或该模型不可用。请检查 API 项目权限和 Hover AI 的 OpenAI 模型设置。';
  } else if (kind === 'rate-limit' && code === 'insufficient_quota') {
    kind = 'quota';
    retryable = false;
    message = 'OpenAI API 额度不足，请检查 API 项目的余额和用量限制。';
  } else if (kind === 'rate-limit') {
    message = 'OpenAI API 请求过于频繁，请稍后重试。';
  }
  return new GatewayError(kind, message, { retryable, status, userMessage: message });
}

/**
 * 把 fetch 抛出的网络异常归类。
 *
 * AbortError 与 TimeoutError 必须分开（node v22.23.2 实测）：
 * - `AbortSignal.timeout()` 触发 → `TimeoutError`（DOMException code 23），可重试；
 * - 用户 `controller.abort()` 触发 → `AbortError`（DOMException code 20），
 *   不可重试——用户已经不要这次请求了，重试只会在界面上白等。
 * 若 `abort(reason)` 传了自定义 reason，抛出的就是那个对象本身而不是
 * `AbortError`，那种情况由调用方（client.ts）根据 signal.aborted 判定。
 */
export function classifyNetworkError(err: unknown, timeoutMs: number): GatewayError {
  const e = err as Error & { name?: string; code?: string };

  if (e.name === 'AbortError') {
    return new GatewayError('cancelled', '请求已被调用方取消', {
      retryable: false,
      cause: err,
    });
  }

  if (e.name === 'TimeoutError') {
    return new GatewayError('timeout', `${timeoutMs}ms 内无响应`, { retryable: true, cause: err });
  }

  return new GatewayError('network', e.message, { retryable: true, cause: err });
}
