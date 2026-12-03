/**
 * 扩展侧的配置快照（03 §1.3 第 1 步、§7.3 的边界校验）。
 *
 * 为什么要有「快照」而不是每次现读 `workspace.getConfiguration()`：
 * `provideHover` 在热路径上，逐字段读设置会在每次悬停时走一遍配置服务；
 * 而且同一次渲染里读到的两个值是两次不同的读取，可能前后不一致。
 * 所以 `activate` 里读一次成纯数据对象，之后靠 `onDidChangeConfiguration`
 * 重建，渲染路径只面对这个对象。
 *
 * **分工（不要重复实现 clamp）**：20 个 `hoverAi.*` 标量项（03 §7.3 的 18 项 + 追问工具
 * 开关 `followupTools` + 极简悬停 `hoverCompact`）的类型校验、越界 clamp、
 * 枚举回退都在 `src/core/config.ts` 的 `normalizeHoverSettings`（纯函数，可离线单测），
 * 本文件只通过 `./settings.ts` 把它们接进来；剩下 4 项（`layerMaxTokens` 的 object 型
 * 与 06 §3.4 的三个笔记项）不在那个纯函数里，才在本地做同样的校验。
 * 两处都遵守 03 §7.3 的同一条要求：**越界不抛错、不静默用越界值，压回范围并记一条
 * 提示**，提示由 `extension.ts` 写进状态栏 tooltip（`statusBar.set(status, detail)`）。
 *
 * 本文件属于 `src/vscode/**`，允许 import vscode；`src/core/**` 仍然不许。
 */

import * as vscode from 'vscode';

import { DEFAULT_CONFIG, DEFAULT_OPENAI_MODEL, openAiRuntime } from '../core/config.ts';
import type { ProjectProfile } from '../core/prompt/project-profile.ts';
import type { ClampNotice, HoverSettings, RuntimeConfig } from '../core/config.ts';
import type { LayerName } from '../core/llm/schema.ts';
import { readHoverSettings, toRuntimeConfig } from './settings.ts';

/** SecretStorage 里存放网关令牌的键。`hoverAi.setToken` 与网关探测共用。 */
export const TOKEN_SECRET_KEY = 'hoverAi.token';
export const OPENAI_SECRET_KEY = 'hoverAi.openaiApiKey';
export const CONNECTION_STATE_KEY = 'hoverAi.connectionProvider';
export const OPENAI_MODEL_STATE_KEY = 'hoverAi.openAiModelSelection';
export type ConnectionProvider = 'gateway' | 'openai';

export interface OpenAiModelSelection {
  model: string;
  userSetting: string;
}

export function projectProfileOf(uri?: vscode.Uri): ProjectProfile {
  return vscode.workspace.getConfiguration('hoverAi', uri).get('projectProfile') === 'openharmony'
    ? 'openharmony'
    : 'general';
}

export function explanationScope(runtime: RuntimeConfig, profile: ProjectProfile): string {
  return JSON.stringify([profile, runtime.provider ?? 'gateway', runtime.baseUrl, runtime.model]);
}

function readUserSetting(cfg: vscode.WorkspaceConfiguration, key: 'provider' | 'openAiModel'): unknown {
  return typeof cfg.inspect === 'function' ? cfg.inspect(key)?.globalValue : cfg.get(key);
}

export function readOpenAiModel(cfg: vscode.WorkspaceConfiguration, selection?: OpenAiModelSelection): string {
  const model = readUserSetting(cfg, 'openAiModel');
  const userSetting = typeof model === 'string' && model.trim() ? model.trim() : DEFAULT_OPENAI_MODEL;
  return selection?.userSetting === userSetting ? selection.model : userSetting;
}

/**
 * 一次读到的 `hoverAi.*` 全量快照。
 *
 * 通用设置来自 `HoverSettings` 和下列字段。连接选择与 OpenAI 模型体现在 runtime。
 * 任何一个键改名都要三处一起改（`package.json`、这里、`core/config.ts` 的范围表）。
 *
 * `notices` 与 `runtime` 是读取的副产物，不是配置项本身。
 */
export interface HoverAiConfigSnapshot extends HoverSettings {
  openAiModel: string;
  autoExplainSelection: boolean;
  /** 01 §2.0 的按层输出上限；object 型设置项，默认值见 `05 §2.2`。 */
  layerMaxTokens: Record<LayerName, number>;
  noteAutosaveDebounceMs: number;
  noteMaxChars: number;
  noteExportDir: string;
  /**
   * 本次读取中越界/类型不对被修正的项，形如
   * 「配置项 hoverAi.temperature 超出范围 0–1，已按 0.2 使用」。空数组表示没有问题。
   * 这是**已格式化**的人读文案，状态栏 tooltip 直接用。
   */
  notices: string[];
  /**
   * 同一批修正的**未格式化**原始记录。`notices` 是给人看的，这里是给程序用的
   * （诊断报告要按键名归行，而不是把整句文案当成一行）。两处同源，不会漂移。
   */
  noticeDetails: ClampNotice[];
  /**
   * `HoverSettings` 合并 `DEFAULT_CONFIG` 后的运行时配置（网关客户端直接消费）。
   * `layerMaxTokens` 用用户覆盖值，不是 `DEFAULT_CONFIG` 的那一份。
   */
  runtime: RuntimeConfig;
}

/**
 * 笔记三项的范围（06 §3.4 / 05 §2.2）。
 * 它们不在 `core/config.ts` 的 `SETTINGS_RANGES` 里，所以常量放在本文件。
 */
const NOTE_RANGES = {
  noteAutosaveDebounceMs: { min: 200, max: 10_000 },
  noteMaxChars: { min: 1000, max: 200_000 },
} as const;

/** `ClampNotice` → 状态栏 tooltip 的一行（03 §7.3 要求的「配置项 X … 已按 Y 使用」句式）。 */
function formatNotice(notice: ClampNotice): string {
  return `配置项 hoverAi.${notice.key} ${notice.reason}`;
}

/**
 * 读一个数值型笔记项：类型不对或越界时退回范围边界/默认值，并记一条提示。
 * 规则与 `core/config.ts` 的 `normalizeNumber` 相同（整数、clamp、不抛错）。
 */
function readNumber(
  cfg: vscode.WorkspaceConfiguration,
  key: keyof typeof NOTE_RANGES,
  fallback: number,
  notices: ClampNotice[],
): number {
  const { min, max } = NOTE_RANGES[key];
  const raw = cfg.get<unknown>(key);
  if (raw === undefined) return fallback;

  let used: number;
  let reason: string;
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    used = fallback;
    reason = '类型不是 number，已用默认值';
  } else {
    used = Math.round(raw);
    if (used < min) used = min;
    else if (used > max) used = max;
    if (used === raw) return used;
    reason = `超出范围 ${min}–${max}（整数），已按 ${used} 使用`;
  }

  notices.push({ key, given: raw, used, reason });
  return used;
}

/**
 * 读 `hoverAi.layerMaxTokens`（object 型）。
 *
 * 只校验「五个键都是正整数」：缺键或类型不对时**整项**退回 01 §2.0 的默认值。
 * 半套覆盖比不覆盖更危险——缺失的层会退回全局 cap（800），L0 拿到 800 token 的
 * 额度只会变慢。用户多写的键直接丢弃，不把它带进请求。
 */
function readLayerMaxTokens(
  cfg: vscode.WorkspaceConfiguration,
  notices: ClampNotice[],
): Record<LayerName, number> {
  const fallback = { ...DEFAULT_CONFIG.layerMaxTokens };
  const raw = cfg.get<unknown>('layerMaxTokens');
  if (raw === undefined) return fallback;

  if (typeof raw !== 'object' || raw === null) {
    notices.push({
      key: 'layerMaxTokens',
      given: raw,
      used: fallback,
      reason: '不是对象，已按 01 §2.0 的默认值使用',
    });
    return fallback;
  }

  const record = raw as Record<string, unknown>;
  const keys = Object.keys(fallback) as LayerName[];
  for (const key of keys) {
    const value = record[key];
    if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
      notices.push({
        key: `layerMaxTokens.${key}`,
        given: value,
        used: fallback,
        reason: '不是正整数，整项已按 01 §2.0 的默认值使用',
      });
      return fallback;
    }
  }
  return Object.fromEntries(keys.map((key) => [key, record[key] as number])) as Record<LayerName, number>;
}

/** 读 `hoverAi.noteExportDir`：空字符串合法（表示每次弹保存对话框）。 */
function readExportDir(cfg: vscode.WorkspaceConfiguration, notices: ClampNotice[]): string {
  const raw = cfg.get<unknown>('noteExportDir');
  if (raw === undefined) return '';
  if (typeof raw === 'string') return raw;
  notices.push({
    key: 'noteExportDir',
    given: raw,
    used: '',
    reason: '不是字符串，已按「每次弹保存对话框」使用',
  });
  return '';
}

/**
 * 从 VS Code 的设置里读一次快照。
 *
 * `readHoverSettings` 只读「用户没设置就交 undefined」，默认值与 notice 语义都在 core；
 * 本函数负责把剩下 4 项补上，并把两份 notice 拼成一个可直接显示的字符串数组。
 */
export function readVscodeConfig(provider?: ConnectionProvider, modelSelection?: OpenAiModelSelection): HoverAiConfigSnapshot {
  const cfg = vscode.workspace.getConfiguration('hoverAi');

  const { settings, notices } = readHoverSettings(cfg);
  const layerMaxTokens = readLayerMaxTokens(cfg, notices);
  const noteAutosaveDebounceMs = readNumber(cfg, 'noteAutosaveDebounceMs', 800, notices);
  const noteMaxChars = readNumber(cfg, 'noteMaxChars', 20_000, notices);
  const noteExportDir = readExportDir(cfg, notices);
  const gatewayRuntime = { ...toRuntimeConfig(settings), layerMaxTokens };
  const openAiModel = readOpenAiModel(cfg, modelSelection);
  const runtime = (provider ?? readUserSetting(cfg, 'provider')) === 'openai'
    ? openAiRuntime(gatewayRuntime, openAiModel)
    : gatewayRuntime;

  return {
    ...settings,
    openAiModel,
    autoExplainSelection: cfg.get<boolean>('autoExplainSelection') !== false,
    baseUrl: runtime.baseUrl,
    model: runtime.model,
    authMode: runtime.provider === 'openai' ? 'secretStorage' : settings.authMode,
    layerMaxTokens,
    noteAutosaveDebounceMs,
    noteMaxChars,
    noteExportDir,
    notices: notices.map(formatNotice),
    noticeDetails: notices,
    // `toRuntimeConfig` 只映射四项；layerMaxTokens 走用户覆盖值，其余字段保持
    // DEFAULT_CONFIG（timeoutMs 是传输层 20s，悬停的 2.5s 上限由 hardTimeoutMs 管）。
    runtime,
  };
}
