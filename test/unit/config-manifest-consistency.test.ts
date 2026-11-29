/**
 * `package.json` 与 `core/config.ts` 的数值范围一致性守卫。
 *
 * 为什么需要它：03 §7.3 把「设置 UI 允许、运行时却压」点名成**最难解释的一类问题**。
 * `package.json` 的 `minimum`/`maximum` 只在设置界面生效，用户手改 `settings.json`
 * 可以绕过；而真正的 clamp 发生在 `core/config.ts` 的 `SETTINGS_RANGES`。两侧一旦
 * 漂移，就会出现「UI 让填 8192，运行时按 2048 用」——用户看不到任何提示。
 *
 * 判据来源：
 * - core 侧：`src/core/config.ts` 的 `SETTINGS_RANGES`（**唯一事实来源**，按裁定 3）；
 * - manifest 侧：`package.json` 的 `contributes.configuration.properties['hoverAi.<key>']`。
 *
 * 三档处理，**逐项显式列出，不靠隐式跳过**：
 * 1. `BOTH_SIDES`：两侧都必须有 min 与 max，且逐项相等；
 * 2. `CORE_ONLY`：`package.json` 没写 min/max 的项（05 原文确实没写）——只校验 core 侧
 *    自己合法（min ≤ max），并在测试里断言这一类恰好是这些键，防止将来有人删了
 *    manifest 的边界就悄悄「通过」；
 * 3. 其余数值键（`HOVER_NUMBER_KEYS` 里有、但不属于上面两类的）**直接失败**：
 *    新增数值项时必须在两张表里登记，否则本文件失去覆盖而不自知。
 *
 * 只读 `package.json`（纯 JSON），不 import `src/vscode/**`（那些文件 import 'vscode'，
 * 纯 Node 下一 import 就抛），也不改 `package.json` 本身。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { HOVER_NUMBER_KEYS, SETTINGS_RANGES } from '../../src/core/config.ts';
import type { NumberSettingKey } from '../../src/core/config.ts';

/**
 * 仓库根目录（含 `package.json` 与 `src/core` 的那一层）。
 *
 * 与 `architecture.test.ts` / `extension-manifest.test.ts` 的 `findRepoRoot` 同构：
 * 从 cwd 逐级向上找，不用 `import.meta.url`（主 tsconfig 按 CommonJS 检查）。
 */
function findRepoRoot(startDir: string = process.cwd()): string {
  let dir = startDir;
  for (;;) {
    if (existsSync(join(dir, 'src', 'core'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) {
      throw new Error(`找不到含 src/core 的仓库根（从 ${startDir} 向上查找到文件系统根）`);
    }
    dir = parent;
  }
}

const PACKAGE_JSON = join(findRepoRoot(), 'package.json');

/** 只取本测试要用的字段；不用 `any`。 */
interface ConfigurationProperty {
  minimum?: number;
  maximum?: number;
}

interface Manifest {
  contributes?: {
    configuration?: {
      properties?: Record<string, ConfigurationProperty>;
    };
  };
}

function readManifest(): Manifest {
  return JSON.parse(readFileSync(PACKAGE_JSON, 'utf8')) as Manifest;
}

/** 一层范围比较结果；`mismatch` 为 null 表示两侧相等或有豁免。 */
interface RangeComparison {
  key: NumberSettingKey;
  manifestMin: number | undefined;
  manifestMax: number | undefined;
  coreMin: number;
  coreMax: number;
  /** 不一致时的可读描述；一致时为 null。 */
  mismatch: string | null;
}

/**
 * 纯函数：比对 core 范围表与 manifest 属性表。
 *
 * 抽成纯函数是为了能被自检用例直接调用——**只跑仓库当前状态证明不了比对逻辑有效**
 * （同 `architecture.test.ts` 的自检理由）：若将来有人把比较写反、或把 `!==` 写成 `===`，
 * 当前恰好干净时仍然全绿。
 */
function compareRanges(
  keys: readonly NumberSettingKey[],
  ranges: Readonly<Record<NumberSettingKey, { min: number; max: number }>>,
  properties: Readonly<Record<string, ConfigurationProperty>>,
): RangeComparison[] {
  return keys.map((key) => {
    const prop = properties[`hoverAi.${key}`];
    const core = ranges[key];
    const manifestMin = prop?.minimum;
    const manifestMax = prop?.maximum;

    const problems: string[] = [];
    if (manifestMin !== core.min) {
      problems.push(`minimum: manifest=${String(manifestMin)} core=${core.min}`);
    }
    if (manifestMax !== core.max) {
      problems.push(`maximum: manifest=${String(manifestMax)} core=${core.max}`);
    }
    return {
      key,
      manifestMin,
      manifestMax,
      coreMin: core.min,
      coreMax: core.max,
      mismatch: problems.length === 0 ? null : problems.join('；'),
    };
  });
}

const MANIFEST = readManifest();
const PROPERTIES = MANIFEST.contributes?.configuration?.properties ?? {};

/** `package.json` 里的完整键名。 */
function manifestKey(key: NumberSettingKey): string {
  return `hoverAi.${key}`;
}

/** 两侧都写了边界的项：逐项断言相等。 */
const BOTH_SIDES: readonly NumberSettingKey[] = Object.freeze([
  'maxOutputTokens',
  'temperature',
  'hoverDelayMs',
  'hardTimeoutMs',
  'hoverMaxLines',
  'prefetchDelayMs',
  'dailyCallLimit',
  'monthlyCallLimit',
  'warmupConcurrency',
  'warmupIntervalMs',
  'cacheTtlDays',
  'cacheMaxMb',
]);

/**
 * `package.json` 确实没写 min/max 的项——目前为空数组。
 *
 * 05 §2.2 的原文里 `dailyCallLimit` / `monthlyCallLimit` / `warmupIntervalMs` /
 * `cacheTtlDays` 都没有 `minimum`/`maximum`，但 manifest 现行版本已经补齐（并按裁定 3
 * 与 core 对齐）。留这个空数组是为了让「哪些项属于豁免」这件事**显式**：将来若真有
 * 项只能由 core 定范围，加到这里，而不是在循环里写 `if (!min && !max) continue`。
 */
const CORE_ONLY: readonly NumberSettingKey[] = Object.freeze([]);

test('闸 0：package.json 能被解析且含 contributes.configuration.properties', () => {
  assert.ok(
    Object.keys(PROPERTIES).length > 0,
    `读不到 ${PACKAGE_JSON} 的 contributes.configuration.properties；本测试等于没跑，按失败处理`,
  );
});

test('闸 1：每个数值项都必须登记在 BOTH_SIDES 或 CORE_ONLY 之一（不静默漏项）', () => {
  const classified = new Set<string>([...BOTH_SIDES, ...CORE_ONLY]);
  const unclassified = HOVER_NUMBER_KEYS.filter((key) => !classified.has(key));
  assert.deepEqual(
    unclassified,
    [],
    `以下数值项既不在 BOTH_SIDES 也不在 CORE_ONLY：${unclassified.join(', ')}。` +
      '新增数值设置项时必须在这里登记它属于哪一类，否则本守卫会悄悄失去覆盖。',
  );

  // 反向：两张表都不能含 HOVER_NUMBER_KEYS 之外的键，否则拼写错误会被当成「已覆盖」。
  const known = new Set<string>(HOVER_NUMBER_KEYS);
  for (const key of classified) {
    assert.ok(known.has(key), `BOTH_SIDES/CORE_ONLY 里的 ${key} 不是 HOVER_NUMBER_KEYS 的成员`);
  }
  for (const key of [...BOTH_SIDES, ...CORE_ONLY]) {
    // 同一项不能同时出现在两类里（否则校验口径不确定）。
    assert.ok(
      BOTH_SIDES.includes(key) === !CORE_ONLY.includes(key),
      `${key} 不能同时属于 BOTH_SIDES 与 CORE_ONLY`,
    );
  }
});

test('闸 2：CORE_ONLY 里的项在 package.json 里确实没有 minimum/maximum', () => {
  for (const key of CORE_ONLY) {
    const prop = PROPERTIES[manifestKey(key)];
    assert.ok(prop !== undefined, `${manifestKey(key)} 在 package.json 里不存在，CORE_ONLY 分类不成立`);
    assert.equal(prop.minimum, undefined, `${manifestKey(key)} 已有 minimum，应移出 CORE_ONLY`);
    assert.equal(prop.maximum, undefined, `${manifestKey(key)} 已有 maximum，应移出 CORE_ONLY`);
  }
});

for (const key of BOTH_SIDES) {
  test(`${key}: package.json 的 minimum/maximum 必须与 SETTINGS_RANGES 相等`, () => {
    const prop = PROPERTIES[manifestKey(key)];
    assert.ok(prop !== undefined, `package.json 缺少 ${manifestKey(key)}；两侧对不上的项无法比较`);

    const core = SETTINGS_RANGES[key];
    assert.equal(
      prop.minimum,
      core.min,
      `${manifestKey(key)}.minimum = ${String(prop.minimum)}，SETTINGS_RANGES.${key}.min = ${core.min}。` +
        '03 §7.3：UI 允许、运行时却压是最难解释的一类问题——不相等时设置界面会放行被 core 静默压掉的值。',
    );
    assert.equal(
      prop.maximum,
      core.max,
      `${manifestKey(key)}.maximum = ${String(prop.maximum)}，SETTINGS_RANGES.${key}.max = ${core.max}。` +
        '03 §7.3：UI 允许、运行时却压是最难解释的一类问题——不相等时设置界面会放行被 core 静默压掉的值。',
    );
  });
}

test('CORE_ONLY 的每项：SETTINGS_RANGES 自身合法（min ≤ max，且是整数）', () => {
  for (const key of CORE_ONLY) {
    const range = SETTINGS_RANGES[key];
    assert.ok(Number.isInteger(range.min), `${key}.min 必须是整数`);
    assert.ok(Number.isInteger(range.max), `${key}.max 必须是整数`);
    assert.ok(range.min <= range.max, `${key} 的 min=${range.min} 大于 max=${range.max}`);
  }
});

test('SETTINGS_RANGES 自身：12 项齐全、min ≤ max、integer 是布尔', () => {
  assert.deepEqual(Object.keys(SETTINGS_RANGES).sort(), [...HOVER_NUMBER_KEYS].sort());
  for (const key of HOVER_NUMBER_KEYS) {
    const range = SETTINGS_RANGES[key];
    assert.ok(range.min <= range.max, `${key} 的 min=${range.min} 大于 max=${range.max}`);
    assert.equal(typeof range.integer, 'boolean', `${key}.integer 必须是布尔`);
  }
});

test('SETTINGS_RANGES 是冻结的（运行时不能被下游就地改值）', () => {
  assert.equal(Object.isFrozen(SETTINGS_RANGES), true);
  for (const key of HOVER_NUMBER_KEYS) {
    assert.equal(Object.isFrozen(SETTINGS_RANGES[key]), true, `SETTINGS_RANGES.${key} 也必须是冻结的`);
  }
  assert.throws(() => {
    (SETTINGS_RANGES as unknown as Record<string, { min: number }>).temperature!.min = -1;
  }, TypeError);
  assert.equal(SETTINGS_RANGES.temperature.min, 0);
});

/* ------------------------------------------------------------------ */
/* 自检：证明比对逻辑真的能抓到漂移                                      */
/* ------------------------------------------------------------------ */

test('自检：4 项历史上的不一致值都能被 compareRanges 报出来', () => {
  // 这 4 组是本次任务要修的缺陷的历史取值（manifest 侧错、core 侧对）。
  // 只断言取 `mismatch !== null` 不够——还要断言它指出了**哪个边界**改成了什么。
  const historical: Record<string, ConfigurationProperty> = {
    'hoverAi.hoverMaxLines': { minimum: 0, maximum: 40 },
    'hoverAi.monthlyCallLimit': { minimum: 0, maximum: 1_000_000 },
    'hoverAi.warmupIntervalMs': { minimum: 0, maximum: 60_000 },
    'hoverAi.cacheMaxMb': { minimum: 64, maximum: 8192 },
  };
  const keys: readonly NumberSettingKey[] = [
    'hoverMaxLines',
    'monthlyCallLimit',
    'warmupIntervalMs',
    'cacheMaxMb',
  ];

  const results = compareRanges(keys, SETTINGS_RANGES, historical);
  assert.equal(results.length, 4);
  for (const result of results) {
    assert.notEqual(result.mismatch, null, `${result.key} 的历史错值没有被报出来，比对逻辑失效`);
  }
  // 逐项钉住「报的是哪一个边界」，防止 compareRanges 只比较了 min 或只比较了 max。
  assert.match(results[0]?.mismatch ?? '', /maximum: manifest=40 core=30/);
  assert.match(results[1]?.mismatch ?? '', /maximum: manifest=1000000 core=10000000/);
  assert.match(results[2]?.mismatch ?? '', /minimum: manifest=0 core=100/);
  assert.match(results[3]?.mismatch ?? '', /maximum: manifest=8192 core=2048/);
});

test('自检：两侧一致时 compareRanges 返回 null（不会误报）', () => {
  const consistent: Record<string, ConfigurationProperty> = {
    'hoverAi.temperature': { minimum: 0, maximum: 1 },
  };
  const [result] = compareRanges(['temperature'], SETTINGS_RANGES, consistent);
  assert.equal(result?.mismatch, null);
  assert.equal(result?.manifestMin, 0);
  assert.equal(result?.coreMax, 1);
});

test('自检：manifest 缺 minimum/maximum 时与 core 一律不等（BOTH_SIDES 项不允许缺失）', () => {
  const [result] = compareRanges(['cacheTtlDays'], SETTINGS_RANGES, {});
  assert.notEqual(result?.mismatch, null, '缺失的边界必须被当成不一致，不能被当作「豁免」');
  assert.match(result?.mismatch ?? '', /minimum: manifest=undefined core=1/);
  assert.match(result?.mismatch ?? '', /maximum: manifest=undefined core=3650/);
});
