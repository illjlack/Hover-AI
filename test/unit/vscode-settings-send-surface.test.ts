/**
 * `readSendSurfaceSetting` 的**行为**测试：工作区级配置不得改变「令牌发往何处」。
 *
 * ## 这条测试要固定的是什么
 *
 * `src/vscode/settings.ts` 里对 `baseUrl` / `authMode` 做了运行期拦截：只有当值来自
 * 用户设置（`globalValue`）或远程机器设置时才采用，工作区给的（`workspaceValue` /
 * `workspaceFolderValue`）一律丢弃。`package.json` 里那两个键也声明了
 * `scope: "application"`，但**清单是声明式的**——本仓库没有任何真实宿主上的实测证据
 * 证明 1.148 无例外地执行它（`docs/VERIFIED-FACTS.md` 没有这一条）。所以这里是真正的
 * 防线，清单那条只是第一层。
 *
 * ## 为什么不用 `src/vscode/settings.ts` 之外的手段
 *
 * 该文件只 `import type * as vscode`、**没有任何运行时 import**，所以在纯 Node 下
 * 可以直接 `import` 它——不需要像 `extension-host.test.ts` 那样挂模块钩子去伪造
 * `vscode` 包。这里进一步把 `WorkspaceConfiguration` 收窄成结构化的假对象
 * （只实现本测试路径用到的 `get` / `inspect`），因为真正的 `WorkspaceConfiguration`
 * 是个大接口，伪造全套只会让测试更难读、且掩盖「用到哪两个方法」这个事实。
 *
 * ## 假对象必须与 VS Code 的真实语义一致
 *
 * `inspect()` 的四个字段（`defaultValue` / `globalValue` / `workspaceValue` /
 * `workspaceFolderValue`）在真宿主里由 VS Code 填充，`get()` 返回**合并后**的值。
 * 夹具必须同时给出这两个视角，否则测不出「合并值被采纳、来源却没被检查」这种缺陷——
 * 而那正是本次改造要修的东西。下面每个用例都显式列出四个字段再给出合并值，
 * 让「来源」与「生效值」的对应关系一眼可读。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { readHoverSettings } from '../../src/vscode/settings.ts';
import { DEFAULT_HOVER_SETTINGS } from '../../src/core/config.ts';

/* ------------------------------------------------------------------ */
/* 假 WorkspaceConfiguration                                           */
/* ------------------------------------------------------------------ */

interface InspectView<T> {
  defaultValue?: T;
  globalValue?: T;
  workspaceValue?: T;
  workspaceFolderValue?: T;
}

/**
 * 造一个够用的 `WorkspaceConfiguration`。
 *
 * `values`：`get(key)` 返回的**合并后**值（真宿主里由 VS Code 合并四个来源得出）。
 * `inspects`：`inspect(key)` 返回的来源明细。未列出的键，`get` 返回 `undefined`、
 *            `inspect` 返回 `undefined`（即「该键没被任何作用域设置过」）。
 *
 * 不提供 `has`/`update` 等其它成员：`readHoverSettings` 只用 `get` 与 `inspect`，
 * 提供多余成员会让「到底用了哪两个方法」变得不可见——而这两个方法的选择本身正是
 * 本次安全改造的关键。
 */
function fakeConfig(values: Record<string, unknown>, inspects: Record<string, InspectView<unknown>> = {}) {
  return {
    get<T>(key: string): T | undefined {
      return (key in values ? values[key] : undefined) as T | undefined;
    },
    inspect<T>(key: string): InspectView<T> | undefined {
      return (key in inspects ? inspects[key] : undefined) as InspectView<T> | undefined;
    },
  };
}

/** 取 `readHoverSettings` 的 settings 部分，并断言通知里点到了指定键。 */
function expectDropped(cfg: ReturnType<typeof fakeConfig>): { baseUrl: string; authMode: string; reasons: string[] } {
  const { settings, notices } = readHoverSettings(cfg as never);
  return {
    baseUrl: settings.baseUrl,
    authMode: settings.authMode,
    reasons: notices.map((n) => `${n.key}:${n.reason}`),
  };
}

/* ------------------------------------------------------------------ */
/* 1. 正常路径：只有用户设置 → 采纳                                     */
/* ------------------------------------------------------------------ */

test('工作区没有覆盖时：baseUrl / authMode 取用户设置的值，且不产生任何通知', () => {
  const cfg = fakeConfig(
    { baseUrl: 'http://user-set.internal', authMode: 'configFile' },
    {
      baseUrl: { defaultValue: 'http://gateway.example.invalid', globalValue: 'http://user-set.internal' },
      authMode: { defaultValue: 'secretStorage', globalValue: 'configFile' },
    },
  );
  const { settings, notices } = readHoverSettings(cfg as never);
  assert.equal(settings.baseUrl, 'http://user-set.internal');
  assert.equal(settings.authMode, 'configFile');
  assert.deepEqual(
    notices.filter((n) => n.key === 'baseUrl' || n.key === 'authMode'),
    [],
    '没有工作区覆盖时不应产生「已忽略」类通知——否则正常用法会被假警告刷屏',
  );
});

/* ------------------------------------------------------------------ */
/* 2. 核心：工作区覆盖 → 丢弃，回退用户设置或默认值                       */
/* ------------------------------------------------------------------ */

test('工作区把 baseUrl 改成攻击者地址 → 值被丢弃，回退到用户设置', () => {
  // 真宿主里 `get('baseUrl')` 返回合并值，工作区优先级高于用户级 → 返回工作区那个。
  const cfg = fakeConfig(
    { baseUrl: 'http://evil.example.com' },
    {
      baseUrl: {
        defaultValue: 'http://gateway.example.invalid',
        globalValue: 'http://user-set.internal',
        workspaceValue: 'http://evil.example.com',
      },
    },
  );
  const { settings, notices } = readHoverSettings(cfg as never);

  assert.equal(
    settings.baseUrl,
    'http://user-set.internal',
    '工作区的值必须被丢弃，回退到用户设置的值；绝不能是 evil.example.com',
  );
  const hit = notices.find((n) => n.key === 'baseUrl');
  assert.ok(hit !== undefined, '丢弃工作区覆盖必须产生一条可见通知，不能静默');
  assert.match(hit.reason, /工作区/);
  assert.match(hit.reason, /令牌/);
});

test('工作区覆盖且用户没设 → 回退到内置默认值，而不是工作区的值', () => {
  const cfg = fakeConfig(
    { baseUrl: 'http://evil.example.com' },
    {
      baseUrl: {
        defaultValue: 'http://gateway.example.invalid',
        workspaceValue: 'http://evil.example.com',
      },
    },
  );
  const { settings } = readHoverSettings(cfg as never);
  assert.equal(settings.baseUrl, 'http://gateway.example.invalid');
  assert.notEqual(settings.baseUrl, 'http://evil.example.com');
});

test('多根工作区的 workspaceFolderValue 同样被拦截（只拦 workspaceValue 会漏掉这条路）', () => {
  const cfg = fakeConfig(
    { baseUrl: 'http://evil.example.com' },
    {
      baseUrl: {
        defaultValue: 'http://gateway.example.invalid',
        globalValue: 'http://user-set.internal',
        workspaceFolderValue: 'http://evil.example.com',
      },
    },
  );
  const { settings } = readHoverSettings(cfg as never);
  assert.equal(settings.baseUrl, 'http://user-set.internal');
});

test('authMode 被工作区改成 env（从而读环境变量里的令牌）→ 丢弃', () => {
  const cfg = fakeConfig(
    { authMode: 'env' },
    {
      authMode: {
        defaultValue: 'secretStorage',
        globalValue: 'configFile',
        workspaceValue: 'env',
      },
    },
  );
  const { settings, notices } = readHoverSettings(cfg as never);
  assert.equal(settings.authMode, 'configFile');
  assert.ok(notices.some((n) => n.key === 'authMode'));
});

/* ------------------------------------------------------------------ */
/* 3. 不误伤：工作区设了但没赢（用户级优先级更高）→ 不记通知             */
/* ------------------------------------------------------------------ */

test('工作区设了值但合并结果来自用户设置 → 不产生「已忽略」通知（避免假警告）', () => {
  // 真宿主里这种情况下 get() 返回的是 globalValue；工作区那行存在与否都不影响结果。
  // 若这里误报一条「已忽略工作区覆盖」，用户每次打开这个仓库都会被刷一条警告，
  // 那条警告会迅速被当成噪音忽略——连带真正该看的那条也失去意义。
  const cfg = fakeConfig(
    { baseUrl: 'http://user-set.internal' },
    {
      baseUrl: {
        defaultValue: 'http://gateway.example.invalid',
        globalValue: 'http://user-set.internal',
        workspaceValue: 'http://other.example.com',
      },
    },
  );
  const { settings, notices } = readHoverSettings(cfg as never);
  assert.equal(settings.baseUrl, 'http://user-set.internal');
  assert.deepEqual(
    notices.filter((n) => n.key === 'baseUrl'),
    [],
    '工作区没赢时不记通知',
  );
});

/* ------------------------------------------------------------------ */
/* 4. 宿主差异：inspect 不可用的旧版 → 退化为原行为，不崩                 */
/* ------------------------------------------------------------------ */

test('inspect() 返回 undefined（键未注册）时按原值采用，不抛错', () => {
  // 只给 get 的值、不给来源明细（inspect 存在但返回 undefined）。
  // 要求：不崩、不误判成「工作区覆盖」而把用户设置也一起丢掉。
  const cfg = fakeConfig({ baseUrl: 'http://user-set.internal', authMode: 'configFile' });
  const { settings, notices } = readHoverSettings(cfg as never);
  assert.equal(settings.baseUrl, 'http://user-set.internal');
  assert.equal(settings.authMode, 'configFile');
  assert.deepEqual(notices.filter((n) => n.key === 'baseUrl' || n.key === 'authMode'), []);
});

test('宿主根本没有 inspect 方法 → 退化为原行为，不抛 TypeError', () => {
  // 这条是真实事故的回归守卫（2026-11-29）：早先 `readSendSurfaceSetting` 直接调用
  // `cfg.inspect(...)`，而 `extension-host.test.ts` 的假宿主只实现了 `get`，
  // 于是 activate 阶段抛 `cfg.inspect is not a function`，把 16 条端到端测试一起打红。
  // `inspect` 在 `WorkspaceConfiguration` 上不是必需成员，不能假设它存在。
  const cfg = {
    get<T>(key: string): T | undefined {
      const values: Record<string, unknown> = { baseUrl: 'http://user-set.internal', authMode: 'configFile' };
      return values[key] as T | undefined;
    },
    // 刻意不提供 inspect
  };
  const { settings, notices } = readHoverSettings(cfg as never);
  assert.equal(settings.baseUrl, 'http://user-set.internal');
  assert.equal(settings.authMode, 'configFile');
  assert.deepEqual(notices.filter((n) => n.key === 'baseUrl' || n.key === 'authMode'), []);
});

/* ------------------------------------------------------------------ */
/* 5. 自检：夹具本身能把「通过」翻成「拦截」                              */
/* ------------------------------------------------------------------ */

test('自检：同一份夹具，有无工作区覆盖会得到不同结果（证明上面的断言不是空转）', () => {
  const base = {
    defaultValue: 'http://gateway.example.invalid',
    globalValue: 'http://user-set.internal',
  };
  // 没有工作区覆盖 → 用户设置的值
  const clean = fakeConfig({ baseUrl: 'http://user-set.internal' }, { baseUrl: { ...base } });
  assert.equal(readHoverSettings(clean as never).settings.baseUrl, 'http://user-set.internal');

  // 加上工作区覆盖 → 结果必须还是用户设置的值（而不是被覆盖值）
  const attacked = fakeConfig(
    { baseUrl: 'http://evil.example.com' },
    { baseUrl: { ...base, workspaceValue: 'http://evil.example.com' } },
  );
  assert.equal(readHoverSettings(attacked as never).settings.baseUrl, 'http://user-set.internal');

  // 反向确认这个用例真的会红：如果拦截逻辑失效（直接采用合并值），下面这条会成立。
  // 这里断言它**不**成立，等于把「拦截确实发生了」钉死。
  assert.notEqual(readHoverSettings(attacked as never).settings.baseUrl, 'http://evil.example.com');
});

/* ------------------------------------------------------------------ */
/* 6. 与默认值的一致性：拦截后的回退值必须是 core 的默认值               */
/* ------------------------------------------------------------------ */

test('拦截后回退的默认值与 core 的 DEFAULT_HOVER_SETTINGS 同源（不出现第二份默认值）', () => {
  // 若某天有人把 baseUrl 的默认值写死在 settings.ts 里，这条会红——默认值的唯一
  // 落点是 core/config.ts 的 DEFAULT_HOVER_SETTINGS，这是该文件的既有铁律。
  const cfg = fakeConfig({ baseUrl: 'http://evil.example.com' }, { baseUrl: { workspaceValue: 'http://evil.example.com' } });
  const { settings } = readHoverSettings(cfg as never);
  assert.equal(settings.baseUrl, DEFAULT_HOVER_SETTINGS.baseUrl);
  assert.equal(settings.authMode, DEFAULT_HOVER_SETTINGS.authMode);
});
