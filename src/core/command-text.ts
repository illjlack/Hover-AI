/**
 * 命令层唯一的纯逻辑（`src/vscode/commands.ts` 的 M3 五条命令共用）。
 *
 * 放在 `src/core/**` 而不是 `src/vscode/**` 的原因只有一个：**能被 `node --test` 覆盖**。
 * 这里只有两条规则，但两条都是「写错了不会报错、只会悄悄变差」的那种：
 *
 * 1. 空令牌判定。`hoverAi.setToken` 若把 `''` 写进 SecretStorage，`probeGateway` 会把它
 *    当成「有令牌」去发一次必然 401 的请求，状态栏于是显示「鉴权失败」而不是「未配置令牌」，
 *    用户看到的是一个与事实相反的提示。所以「空白即取消」必须是显式、可测的规则。
 * 2. 锚点展示串。状态栏 tooltip 与日志里要能一眼看出「解释的是哪个符号」，
 *    格式与 `core/hover-state.ts` 的 `symbolSubtitle`（`函数 · path:line`）同构，
 *    避免同一个符号在两处显示成两种写法。
 *
 * 本文件**不得 import vscode**（`test/unit/architecture.test.ts` 会扫 `src/core/**`），
 * 因此只能收纯函数；任何需要 `TextEditor` 的取值都留在 `src/vscode/commands.ts`。
 */

/**
 * 输入框里的令牌是否算「没填」。
 *
 * 判定只有一条：`undefined`（用户按 Esc 取消）或 `trim()` 后为空串（只敲了空格）。
 * 两种情况都必须当作取消——空串一旦落进 SecretStorage 就是上面说的「假有令牌」。
 */
export function isBlankToken(input: string | undefined): boolean {
  return input === undefined || input.trim() === '';
}

/**
 * 符号锚点的展示串：`word · relPath:line`；`word` 缺失（`null` 或空串）时只写位置。
 *
 * `line1Based` 是 core 与状态栏统一使用的 1-based 行号；调用方负责把 vscode 的
 * 0-based `Position.line` 加一（`src/vscode/adapters.ts` 的 `toSymbolRef` 同一口径）。
 */
export function describeAnchor(relPath: string, line1Based: number, word: string | null): string {
  const position = `${relPath}:${line1Based}`;
  return word === null || word === '' ? position : `${word} · ${position}`;
}
