/**
 * `src/core/config.ts` 新增部分（扩展侧设置解析 + 悬停行数公式）的单元测试。
 *
 * 依据：
 * - 默认值与键名：`docs/design/03-extension-arch.md` §7.3；
 * - 数值范围：`docs/design/05-engineering.md` §2.2 的 `package.json` 片段；
 * - `computeHoverMaxLines` 的公式与 14px/18px 的代入值：`03` §7.2（**逐字对齐**）；
 * - 「越界不抛错、clamp 并记录一次 notice」：`03` §7.3 的硬要求。
 *
 * 断言口径：notice 必须带 key / given / used 三元组，否则状态栏 tooltip 无法
 * 说明「配置项 X 超出范围，已按 Y 使用」。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_HOVER_SETTINGS,
  HOVER_NUMBER_KEYS,
  computeHoverMaxLines,
  normalizeHoverSettings,
} from '../../src/core/config.ts';
import type { ClampNotice, HoverSettings } from '../../src/core/config.ts';

/** 取某个 key 的 notice；没有则返回 undefined。 */
function noticeFor(notices: readonly ClampNotice[], key: string): ClampNotice | undefined {
  return notices.find((n) => n.key === key);
}

/** 断言只有一条 notice，且是给定 key；返回它以便继续断言 given/used。 */
function singleNotice(notices: readonly ClampNotice[], key: string): ClampNotice {
  assert.equal(notices.length, 1, `期望恰好 1 条 notice，实际 ${JSON.stringify(notices)}`);
  const notice = noticeFor(notices, key);
  assert.ok(notice !== undefined, `期望 notice.key === ${key}，实际 ${JSON.stringify(notices)}`);
  return notice;
}

// ---------------------------------------------------------------- 默认值

test('DEFAULT_HOVER_SETTINGS: 默认值与配置清单对齐', () => {
  // 前 18 项必须与 03 §7.3 的清单表逐字一致；改任何一项都要先改文档。
  // 第 19、20 项是 03 §7.3 旧表外新增的开关（`followupTools` / `hoverCompact`），
  // 规格的唯一来源是 `core/config.ts` 的接口注释与 `package.json` 的清单。
  assert.equal(DEFAULT_HOVER_SETTINGS.enabled, true);
  assert.equal(DEFAULT_HOVER_SETTINGS.followupTools, true);
  assert.equal(DEFAULT_HOVER_SETTINGS.selectionContextTools, false);
  assert.deepEqual(DEFAULT_HOVER_SETTINGS.enabledLanguages, ['cpp', 'c']);
  assert.equal(DEFAULT_HOVER_SETTINGS.baseUrl, 'http://gateway.example.invalid');
  assert.equal(DEFAULT_HOVER_SETTINGS.model, 'deepseek-v4.1-flash');
  assert.equal(DEFAULT_HOVER_SETTINGS.authMode, 'secretStorage');
  assert.equal(DEFAULT_HOVER_SETTINGS.maxOutputTokens, 800);
  assert.equal(DEFAULT_HOVER_SETTINGS.temperature, 0.2);
  assert.equal(DEFAULT_HOVER_SETTINGS.hoverDelayMs, 0);
  assert.equal(DEFAULT_HOVER_SETTINGS.hardTimeoutMs, 2500);
  assert.equal(DEFAULT_HOVER_SETTINGS.hoverMaxLines, 0);
  assert.equal(DEFAULT_HOVER_SETTINGS.hoverCompact, true);
  assert.equal(DEFAULT_HOVER_SETTINGS.prefetchDelayMs, 500);
  assert.equal(DEFAULT_HOVER_SETTINGS.dailyCallLimit, 1500);
  assert.equal(DEFAULT_HOVER_SETTINGS.monthlyCallLimit, 20_000);
  assert.equal(DEFAULT_HOVER_SETTINGS.warmupConcurrency, 4);
  assert.equal(DEFAULT_HOVER_SETTINGS.warmupIntervalMs, 1100);
  assert.equal(DEFAULT_HOVER_SETTINGS.logLevel, 'info');
  assert.equal(DEFAULT_HOVER_SETTINGS.cacheTtlDays, 30);
  assert.equal(DEFAULT_HOVER_SETTINGS.cacheMaxMb, 1024);
});

test('DEFAULT_HOVER_SETTINGS: 顶层与数组都被冻结', () => {
  assert.equal(Object.isFrozen(DEFAULT_HOVER_SETTINGS), true);
  assert.equal(Object.isFrozen(DEFAULT_HOVER_SETTINGS.enabledLanguages), true);
  assert.throws(() => {
    (DEFAULT_HOVER_SETTINGS as unknown as { model: string }).model = '被篡改';
  }, TypeError);
  assert.equal(DEFAULT_HOVER_SETTINGS.model, 'deepseek-v4.1-flash');
});

test('HOVER_NUMBER_KEYS: 恰好 12 个数值项，与 HoverSettings 的 number 字段一致', () => {
  assert.equal(HOVER_NUMBER_KEYS.length, 12);
  for (const key of HOVER_NUMBER_KEYS) {
    assert.equal(typeof DEFAULT_HOVER_SETTINGS[key], 'number', `${key} 的默认值应是 number`);
  }
  // 21 项 = 12 数值 + 4 boolean + 1 string[]
  // + 2 string + 2 enum。
  assert.equal(Object.keys(DEFAULT_HOVER_SETTINGS).length, 21);
});

// ---------------------------------------------------------------- 空输入

test('normalizeHoverSettings: 空对象等价于全部默认值，且零 notice（没设置不是错误）', () => {
  const { settings, notices } = normalizeHoverSettings({});
  assert.deepEqual(settings, { ...DEFAULT_HOVER_SETTINGS, enabledLanguages: [...DEFAULT_HOVER_SETTINGS.enabledLanguages] });
  assert.deepEqual(notices, []);
});

test('normalizeHoverSettings: 显式 undefined 也走默认值且不产生 notice', () => {
  const { settings, notices } = normalizeHoverSettings({ temperature: undefined, model: undefined });
  assert.equal(settings.temperature, 0.2);
  assert.equal(settings.model, 'deepseek-v4.1-flash');
  assert.deepEqual(notices, []);
});

test('normalizeHoverSettings: 返回的是独立对象，改它不污染默认值与入参', () => {
  const { settings } = normalizeHoverSettings({});
  settings.enabledLanguages.push('arkts');
  settings.model = 'x';
  assert.deepEqual(DEFAULT_HOVER_SETTINGS.enabledLanguages, ['cpp', 'c']);
  assert.equal(DEFAULT_HOVER_SETTINGS.model, 'deepseek-v4.1-flash');

  const langs = ['ts'];
  const second = normalizeHoverSettings({ enabledLanguages: langs });
  second.settings.enabledLanguages.push('cpp');
  assert.deepEqual(langs, ['ts'], '不应就地修改调用方传入的数组');
});

// ---------------------------------------------------------------- 合法值原样保留

test('normalizeHoverSettings: 合法值原样保留，不产生 notice', () => {
  const raw: Partial<Record<keyof HoverSettings, unknown>> = {
    enabled: false,
    followupTools: false,
    selectionContextTools: true,
    enabledLanguages: ['cpp'],
    baseUrl: 'http://example.internal',
    model: 'other-model',
    authMode: 'env',
    maxOutputTokens: 1500,
    temperature: 0.7,
    hoverDelayMs: 300,
    hardTimeoutMs: 5000,
    hoverMaxLines: 12,
    hoverCompact: false,
    prefetchDelayMs: 0,
    dailyCallLimit: 100,
    monthlyCallLimit: 1000,
    warmupConcurrency: 1,
    warmupIntervalMs: 2000,
    logLevel: 'debug',
    cacheTtlDays: 7,
    cacheMaxMb: 512,
  };
  const { settings, notices } = normalizeHoverSettings(raw);
  assert.deepEqual(notices, []);
  assert.deepEqual(settings, raw as HoverSettings);
});

// ---------------------------------------------------------------- 每个数值项的越界 clamp

/**
 * 每个数值项两组越界样本：低于下限、高于上限。期望值取范围边界。
 * 范围来源见 `core/config.ts` 的 `SETTINGS_RANGES`（规格写了就抄，没写按注释里的口径）。
 */
const CLAMP_CASES: readonly { key: keyof HoverSettings; low: number; high: number; min: number; max: number }[] = [
  { key: 'maxOutputTokens', low: 99, high: 2001, min: 100, max: 2000 },
  { key: 'temperature', low: -0.1, high: 1.1, min: 0, max: 1 },
  { key: 'hoverDelayMs', low: -1, high: 3001, min: 0, max: 3000 },
  { key: 'hardTimeoutMs', low: 999, high: 10_001, min: 1000, max: 10_000 },
  { key: 'hoverMaxLines', low: -5, high: 9999, min: 0, max: 30 },
  { key: 'prefetchDelayMs', low: -1, high: 5001, min: 0, max: 5000 },
  { key: 'dailyCallLimit', low: -1, high: 1_000_001, min: 0, max: 1_000_000 },
  { key: 'monthlyCallLimit', low: -1, high: 10_000_001, min: 0, max: 10_000_000 },
  { key: 'warmupConcurrency', low: 0, high: 5, min: 1, max: 4 },
  { key: 'warmupIntervalMs', low: 99, high: 60_001, min: 100, max: 60_000 },
  { key: 'cacheTtlDays', low: 0, high: 3651, min: 1, max: 3650 },
  { key: 'cacheMaxMb', low: 63, high: 2049, min: 64, max: 2048 },
];

test('CLAMP_CASES 覆盖了全部 12 个数值项（不遗漏、不重复）', () => {
  assert.deepEqual(
    CLAMP_CASES.map((c) => c.key).sort(),
    [...HOVER_NUMBER_KEYS].sort(),
  );
});

for (const { key, low, high, min, max } of CLAMP_CASES) {
  test(`${key}: 低于下限 clamp 到 ${min} 并记 notice`, () => {
    const { settings, notices } = normalizeHoverSettings({ [key]: low });
    assert.equal(settings[key], min);
    const notice = singleNotice(notices, key);
    assert.equal(notice.given, low);
    assert.equal(notice.used, min);
    assert.match(notice.reason, /范围/);
  });

  test(`${key}: 高于上限 clamp 到 ${max} 并记 notice`, () => {
    const { settings, notices } = normalizeHoverSettings({ [key]: high });
    assert.equal(settings[key], max);
    const notice = singleNotice(notices, key);
    assert.equal(notice.given, high);
    assert.equal(notice.used, max);
  });
}

test('数值项：整数项收到小数时取整并记 notice', () => {
  const { settings, notices } = normalizeHoverSettings({ hardTimeoutMs: 2500.4 });
  assert.equal(settings.hardTimeoutMs, 2500);
  const notice = singleNotice(notices, 'hardTimeoutMs');
  assert.equal(notice.given, 2500.4);
  assert.equal(notice.used, 2500);
});

test('数值项：temperature 允许小数，不取整、不记 notice', () => {
  const { settings, notices } = normalizeHoverSettings({ temperature: 0.35 });
  assert.equal(settings.temperature, 0.35);
  assert.deepEqual(notices, []);
});

test('数值项：类型不对（字符串）回退默认值并记 notice', () => {
  const { settings, notices } = normalizeHoverSettings({ maxOutputTokens: '800' });
  assert.equal(settings.maxOutputTokens, 800);
  const notice = singleNotice(notices, 'maxOutputTokens');
  assert.equal(notice.given, '800');
  assert.equal(notice.used, 800);
  assert.match(notice.reason, /不是 number/);
});

test('数值项：NaN / Infinity 回退默认值并记 notice', () => {
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY]) {
    const { settings, notices } = normalizeHoverSettings({ cacheMaxMb: bad });
    assert.equal(settings.cacheMaxMb, 1024);
    singleNotice(notices, 'cacheMaxMb');
  }
});

test('归一化绝不抛错：全部字段同时喂垃圾值', () => {
  const garbage: Partial<Record<keyof HoverSettings, unknown>> = {
    enabled: 'yes',
    followupTools: 'yes',
    enabledLanguages: 'cpp',
    baseUrl: 42,
    model: '',
    authMode: 'vault',
    maxOutputTokens: null,
    temperature: {},
    hoverDelayMs: [],
    hardTimeoutMs: Number.NaN,
    hoverMaxLines: -1,
    hoverCompact: 'yes',
    prefetchDelayMs: Infinity,
    dailyCallLimit: -Infinity,
    monthlyCallLimit: true,
    warmupConcurrency: 1.2,
    warmupIntervalMs: -2,
    logLevel: 'verbose',
    cacheTtlDays: 0,
    cacheMaxMb: 0,
  };
  const { settings, notices } = normalizeHoverSettings(garbage);
  // 每个字段都被修正：20 项全部有 notice。
  assert.equal(notices.length, 20, `20 项都应记录 notice，实际：${JSON.stringify(notices.map((n) => n.key))}`);
  // 全部修正值必须落在合法域内。
  assert.equal(settings.enabled, true);
  assert.deepEqual(settings.enabledLanguages, ['cpp', 'c']);
  assert.equal(settings.baseUrl, 'http://gateway.example.invalid');
  assert.equal(settings.model, 'deepseek-v4.1-flash');
  assert.equal(settings.authMode, 'secretStorage');
  assert.equal(settings.logLevel, 'info');
  assert.equal(settings.hoverCompact, true);
});

// ---------------------------------------------------------------- 非数值项

test('enabled: 非布尔值回退默认值并记 notice', () => {
  const { settings, notices } = normalizeHoverSettings({ enabled: 1 });
  assert.equal(settings.enabled, true);
  const notice = singleNotice(notices, 'enabled');
  assert.equal(notice.given, 1);
  assert.equal(notice.used, true);
});

test('enabledLanguages: 数组中的非字符串项被丢弃并记 notice', () => {
  const { settings, notices } = normalizeHoverSettings({ enabledLanguages: ['cpp', 42, 'c'] });
  assert.deepEqual(settings.enabledLanguages, ['cpp', 'c']);
  const notice = singleNotice(notices, 'enabledLanguages');
  assert.deepEqual(notice.given, ['cpp', 42, 'c']);
  assert.deepEqual(notice.used, ['cpp', 'c']);
});

test('enabledLanguages: 非数组回退默认值并记 notice', () => {
  const { settings, notices } = normalizeHoverSettings({ enabledLanguages: 'cpp,c' });
  assert.deepEqual(settings.enabledLanguages, ['cpp', 'c']);
  singleNotice(notices, 'enabledLanguages');
});

test('enabledLanguages: 空数组是合法值（用户主动关掉全部语言），保留并零 notice', () => {
  const { settings, notices } = normalizeHoverSettings({ enabledLanguages: [] });
  assert.deepEqual(settings.enabledLanguages, []);
  assert.deepEqual(notices, []);
});

test('baseUrl / model: 空字符串与非字符串回退默认值并记 notice', () => {
  const emptyUrl = normalizeHoverSettings({ baseUrl: '' });
  assert.equal(emptyUrl.settings.baseUrl, 'http://gateway.example.invalid');
  singleNotice(emptyUrl.notices, 'baseUrl');

  const badModel = normalizeHoverSettings({ model: 123 });
  assert.equal(badModel.settings.model, 'deepseek-v4.1-flash');
  const notice = singleNotice(badModel.notices, 'model');
  assert.equal(notice.given, 123);
});

test('authMode: 不在枚举内回退默认值并记 notice', () => {
  const { settings, notices } = normalizeHoverSettings({ authMode: 'keychain' });
  assert.equal(settings.authMode, 'secretStorage');
  const notice = singleNotice(notices, 'authMode');
  assert.equal(notice.given, 'keychain');
  assert.equal(notice.used, 'secretStorage');
  assert.match(notice.reason, /secretStorage \/ configFile \/ env/);
});

test('authMode: 三个合法值都原样保留', () => {
  for (const mode of ['secretStorage', 'configFile', 'env'] as const) {
    const { settings, notices } = normalizeHoverSettings({ authMode: mode });
    assert.equal(settings.authMode, mode);
    assert.deepEqual(notices, []);
  }
});

test('logLevel: 不在枚举内回退默认值并记 notice', () => {
  const { settings, notices } = normalizeHoverSettings({ logLevel: 'trace' });
  assert.equal(settings.logLevel, 'info');
  const notice = singleNotice(notices, 'logLevel');
  assert.equal(notice.used, 'info');
});

test('logLevel: 五个合法值都原样保留（含 off）', () => {
  for (const level of ['off', 'error', 'warn', 'info', 'debug'] as const) {
    const { settings, notices } = normalizeHoverSettings({ logLevel: level });
    assert.equal(settings.logLevel, level);
    assert.deepEqual(notices, []);
  }
});

test('多条 notice 的 key 与用户实际填错的字段一一对应（顺序稳定）', () => {
  const { notices } = normalizeHoverSettings({ temperature: 2, warmupConcurrency: 9, logLevel: 'x' });
  assert.deepEqual(notices.map((n) => n.key), ['logLevel', 'temperature', 'warmupConcurrency']);
});

// ---------------------------------------------------------------- computeHoverMaxLines

test('computeHoverMaxLines: 14px → 10 行（03 §7.2 表值，floor(220/21)）', () => {
  // lineHeight = ceil(14 * 1.5) = 21；floor(220 / 21) = 10。
  assert.equal(computeHoverMaxLines(0, 14), 10);
});

test('computeHoverMaxLines: 18px → 8 行（03 §7.2 表值，floor(220/27)）', () => {
  // lineHeight = ceil(18 * 1.5) = 27；floor(220 / 27) = 8。
  assert.equal(computeHoverMaxLines(0, 18), 8);
});

test('computeHoverMaxLines: 20px → 7 行（ceil(30) → floor(220/30)）', () => {
  assert.equal(computeHoverMaxLines(0, 20), 7);
});

test('computeHoverMaxLines: 24px → 6 行（ceil(36) → floor(220/36)=6，恰好落在下限）', () => {
  assert.equal(computeHoverMaxLines(0, 24), 6);
});

test('computeHoverMaxLines: 小字号受下限 6..14 的 14 约束', () => {
  // 8px → lineHeight 12 → floor(220/12) = 18 → clamp 到 14。
  assert.equal(computeHoverMaxLines(0, 8), 14);
  // 10px → lineHeight 15 → floor(220/15) = 14 → 正好 14。
  assert.equal(computeHoverMaxLines(0, 10), 14);
});

test('computeHoverMaxLines: 大字号受下限 6 约束', () => {
  // 40px → lineHeight 60 → floor(220/60) = 3 → clamp 到 6。
  assert.equal(computeHoverMaxLines(0, 40), 6);
  // 30px → lineHeight 45 → floor(220/45) = 4 → clamp 到 6。
  assert.equal(computeHoverMaxLines(0, 30), 6);
});

test('computeHoverMaxLines: 17px 的 ceil 语义（25.5 → 26，floor(220/26)=8）', () => {
  // 若误用 round 或 floor 代替 ceil，这里会得到不同行数，用来钉住 Math.ceil。
  assert.equal(Math.ceil(17 * 1.5), 26);
  assert.equal(computeHoverMaxLines(0, 17), 8);
});

test('computeHoverMaxLines: cfgMaxLines 为正数时覆盖自动值', () => {
  assert.equal(computeHoverMaxLines(12, 14), 12);
  assert.equal(computeHoverMaxLines(1, 18), 1);
  assert.equal(computeHoverMaxLines(30, 14), 30);
  // 覆盖值与字号无关：换字号不改变用户显式填的行数。
  assert.equal(computeHoverMaxLines(12, 40), 12);
});

test('computeHoverMaxLines: cfgMaxLines 填 9999 被 clamp 到 30，并记 notice', () => {
  const notices: ClampNotice[] = [];
  const lines = computeHoverMaxLines(9999, 14, notices);
  assert.equal(lines, 30);
  const notice = singleNotice(notices, 'hoverMaxLines');
  assert.equal(notice.given, 9999);
  assert.equal(notice.used, 30);
});

test('computeHoverMaxLines: cfgMaxLines 为 0 / 负数时走自动值', () => {
  assert.equal(computeHoverMaxLines(0, 14), 10);
  assert.equal(computeHoverMaxLines(-3, 14), 10, '≤0 视为自动（规格的 0 = 按字号算）');
});

test('computeHoverMaxLines: fontSize 非法（0 / 负数 / NaN / Infinity）按 14 处理并记 notice', () => {
  for (const bad of [0, -14, Number.NaN, Number.POSITIVE_INFINITY]) {
    const notices: ClampNotice[] = [];
    assert.equal(computeHoverMaxLines(0, bad, notices), 10, `fontSize=${bad} 应回退到 14px 的 10 行`);
    const notice = singleNotice(notices, 'editor.fontSize');
    assert.equal(notice.given, bad);
    assert.equal(notice.used, 14);
  }
});

test('computeHoverMaxLines: 不传 notices 时静默回退（纯函数可单独调用）', () => {
  assert.equal(computeHoverMaxLines(0, Number.NaN), 10);
  assert.equal(computeHoverMaxLines(9999, 14), 30);
});

test('computeHoverMaxLines: 覆盖值与非法字号同时出现时两条 notice 都记', () => {
  const notices: ClampNotice[] = [];
  assert.equal(computeHoverMaxLines(9999, Number.NaN, notices), 30);
  assert.deepEqual(notices.map((n) => n.key), ['editor.fontSize', 'hoverMaxLines']);
});

test('computeHoverMaxLines: 自动值永远是 6..14 的整数', () => {
  for (let fontSize = 1; fontSize <= 100; fontSize++) {
    const lines = computeHoverMaxLines(0, fontSize);
    assert.ok(Number.isInteger(lines), `fontSize=${fontSize} 的结果必须是整数`);
    assert.ok(lines >= 6 && lines <= 14, `fontSize=${fontSize} 的结果 ${lines} 越出 6..14`);
  }
});

// ---------------------------------------------------------------- toRuntimeConfig（src/vscode/settings.ts）

test('toRuntimeConfig: baseUrl / model / maxOutputTokens / temperature 真的传下去', async () => {
  // vscode/settings.ts 只 import type vscode，可脱离宿主在纯 Node 下加载。
  const { toRuntimeConfig } = await import('../../src/vscode/settings.ts');
  const { settings } = normalizeHoverSettings({
    baseUrl: 'http://gw.internal:8000',
    model: 'deepseek-v4.1-pro',
    maxOutputTokens: 1200,
    temperature: 0.55,
  });

  const config = toRuntimeConfig(settings);
  assert.equal(config.baseUrl, 'http://gw.internal:8000');
  assert.equal(config.model, 'deepseek-v4.1-pro');
  assert.equal(config.maxOutputTokens, 1200, 'maxOutputTokens 是 cap，原样传下去');
  assert.equal(config.temperature, 0.55);
});

test('toRuntimeConfig: 未在 HoverSettings 里的 RuntimeConfig 字段保持默认', async () => {
  const { toRuntimeConfig } = await import('../../src/vscode/settings.ts');
  const { DEFAULT_CONFIG } = await import('../../src/core/config.ts');
  const config = toRuntimeConfig(DEFAULT_HOVER_SETTINGS);

  assert.equal(config.timeoutMs, DEFAULT_CONFIG.timeoutMs, '传输层超时不等于 hardTimeoutMs');
  assert.equal(config.maxRetries, DEFAULT_CONFIG.maxRetries);
  assert.deepEqual(config.layerMaxTokens, DEFAULT_CONFIG.layerMaxTokens, '层表不能在这里被改动');
});
