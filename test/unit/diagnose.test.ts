/**
 * `src/core/diagnose.ts`（`hoverAi.diagnose` 的纯逻辑）单测。
 *
 * 覆盖范围：
 * 1. 结论优先级：禁用 > 无语言 > 无令牌 > 探测无令牌 > 鉴权失败 > 不可达 >
 *    当前语言未启用 > 索引缺失 > clangd 不完整 > 有提醒 > 全绿。
 * 2. 「每条 warn / fail 都必须带非空 action」（派单第 2 条）。
 * 3. `enabled: false` 必须独立成行。
 * 4. 当前文件语言不在启用列表（`.ts` 默认没启用的高频误判）。
 * 5. `clipboardText` 不含令牌内容（用哨兵字符串钉住）、包含每一行的 label / detail / action。
 * 6. notices 非空时要进报告。
 * 7. 自检：同一份 input 改一个字段，结论必须变（证明断言不空转）。
 *
 * 全部是纯数据：不 import vscode、不读写文件、不打网络。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildDiagnoseReport,
  type DiagnoseInput,
  type DiagnoseLine,
} from '../../src/core/diagnose.ts';

/** 一份「一切正常」的输入；每条用例只覆盖自己关心的字段。 */
function input(overrides: Partial<DiagnoseInput> = {}): DiagnoseInput {
  return {
    token: { has: true, source: 'secretStorage' },
    gateway: 'reachable',
    config: {
      baseUrl: 'http://gateway.example.invalid',
      model: 'deepseek-v4.1-flash',
      authMode: 'secretStorage',
      enabled: true,
      enabledLanguages: ['cpp', 'c'],
    },
    env: {
      nodeVersion: 'v22.23.2',
      isRemote: false,
      clangdConfigured: true,
      compileCommandsFound: true,
      codeindexTagsFound: true,
    },
    notices: [],
    currentLanguage: 'cpp',
    ...overrides,
  };
}

/** 按 label 取一行；找不到直接让用例失败（比 `find(...)!` 给出更清楚的错误）。 */
function lineOf(lines: readonly DiagnoseLine[], label: string): DiagnoseLine {
  const found = lines.find((line) => line.label === label);
  assert.ok(found !== undefined, `报告里没有 label=${label} 的行；实际有：${lines.map((l) => l.label).join(', ')}`);
  return found;
}

/** 所有 `warn` / `fail` 行。 */
function problemLines(lines: readonly DiagnoseLine[]): DiagnoseLine[] {
  return lines.filter((line) => line.ok === 'warn' || line.ok === 'fail');
}

/* ------------------------------------------------------------------ */
/* 1. 结论优先级                                                        */
/* ------------------------------------------------------------------ */

test('一切正常：结论是「可以用」，ok 项不带 action', () => {
  const report = buildDiagnoseReport(input());
  assert.equal(report.headline, '可以用：网关可达，令牌已配置');

  const okLines = report.lines.filter((line) => line.ok === 'ok');
  assert.ok(okLines.length > 0, '一切正常时应当有 ok 行');
  for (const line of okLines) {
    assert.equal(line.action, undefined, `ok 行「${line.label}」不应带 action`);
  }
  // 正常输入下不应出现任何问题行。
  assert.deepEqual(problemLines(report.lines), []);
});

test('令牌缺失：结论是「不能用」，token 那条是 fail 且带 action', () => {
  const report = buildDiagnoseReport(input({ token: { has: false, source: 'none' } }));
  assert.equal(report.headline, '不能用：未配置令牌');

  const tokenLine = lineOf(report.lines, '网关令牌');
  assert.equal(tokenLine.ok, 'fail');
  assert.ok(tokenLine.action !== undefined && tokenLine.action.length > 0, 'fail 行必须有非空 action');
  // action 要指向「设置网关令牌」这条命令，而不是泛泛的「检查配置」。
  assert.match(tokenLine.action, /设置网关令牌/);
});

test('令牌有但鉴权失败：gateway 那条是 fail，action 指向重新设置令牌', () => {
  const report = buildDiagnoseReport(input({ gateway: 'auth-error' }));
  assert.equal(report.headline, '不能用：网关鉴权失败，令牌可能已过期');

  const gatewayLine = lineOf(report.lines, '网关');
  assert.equal(gatewayLine.ok, 'fail');
  assert.ok(gatewayLine.action !== undefined);
  assert.match(gatewayLine.action, /设置网关令牌/);
});

test('网关不可达：结论点名 baseUrl，action 提示核对地址与网络', () => {
  const report = buildDiagnoseReport(input({ gateway: 'unreachable' }));
  assert.equal(report.headline, '不能用：网关不可达（http://gateway.example.invalid）');

  const gatewayLine = lineOf(report.lines, '网关');
  assert.equal(gatewayLine.ok, 'fail');
  assert.ok(gatewayLine.action !== undefined);
  assert.match(gatewayLine.action, /http:\/\/gateway\.example\.invalid/);
});

test('令牌读到了但探测报 no-token：结论是「不能用」，说明 authMode 可能不一致', () => {
  const report = buildDiagnoseReport(input({ gateway: 'no-token' }));
  assert.match(report.headline, /^不能用：/);
  assert.match(report.headline, /authMode/);
  assert.equal(lineOf(report.lines, '网关').ok, 'fail');
});

test('启用语言为空数组：结论是「不能用」，优先于令牌判定', () => {
  const report = buildDiagnoseReport(
    input({ token: { has: false, source: 'none' }, config: { ...input().config, enabledLanguages: [] } }),
  );
  assert.match(report.headline, /^不能用：没有启用任何语言/);
  assert.equal(lineOf(report.lines, '启用语言').ok, 'fail');
});

test('索引缺失：结论是「可用但受限」，index 行是 warn 带 action', () => {
  const report = buildDiagnoseReport(
    input({ env: { ...input().env, codeindexTagsFound: false } }),
  );
  assert.equal(report.headline, '可用但受限：网关可达，但符号索引未找到');

  const indexLine = lineOf(report.lines, '符号索引');
  assert.equal(indexLine.ok, 'warn');
  assert.ok(indexLine.action !== undefined && indexLine.action.length > 0);
});

test('clangd 未配置但索引在：结论说「调用关系可能不完整」，补救项是装扩展', () => {
  const report = buildDiagnoseReport(
    input({ env: { ...input().env, clangdConfigured: false } }),
  );
  assert.equal(report.headline, '可用但受限：网关可达，但调用关系可能不完整，建议安装 clangd 扩展');
  // 标题必须承认依赖 clangd 的那部分可能残缺，而不是说「卡片不受影响」。
  assert.match(report.headline, /调用关系可能不完整/);
  // 缺的是扩展，不是编译库：别把人引到 compile_commands.json 上去。
  assert.doesNotMatch(report.headline, /compile_commands/);
  assert.doesNotMatch(report.headline, /不依赖 clangd/);
  const clangdLine = lineOf(report.lines, 'clangd 环境');
  assert.equal(clangdLine.ok, 'warn');
  assert.ok(clangdLine.action !== undefined);
});

test('两项同时缺失：结论优先提示编译库（clangd 自身也会去找它）', () => {
  const report = buildDiagnoseReport(
    input({ env: { ...input().env, clangdConfigured: false, compileCommandsFound: false } }),
  );
  assert.equal(report.headline, '可用但受限：网关可达，但调用关系可能不完整，建议配置 compile_commands.json');
  const clangdLine = lineOf(report.lines, 'clangd 环境');
  // 两项的补法都要出现在 action 里，用户不必猜第二项。
  assert.match(clangdLine.action ?? '', /clangd 扩展/);
  assert.match(clangdLine.action ?? '', /CMAKE_EXPORT_COMPILE_COMMANDS=ON/);
});

test('compile_commands 缺失但 clangd 在：也归入 clangd 行，detail 只点名缺的那项', () => {
  const report = buildDiagnoseReport(
    input({ env: { ...input().env, compileCommandsFound: false } }),
  );
  const clangdLine = lineOf(report.lines, 'clangd 环境');
  assert.equal(clangdLine.ok, 'warn');
  assert.match(clangdLine.detail, /compile_commands\.json/);
  assert.doesNotMatch(clangdLine.detail, /未检测到 clangd 配置/);
  // 归因：缺编译库影响调用关系与「定义位置」，这一点必须明说；
  // 同时不能反向宣称「完全不依赖 clangd」（补上定义查询后这句话已不成立）。
  assert.match(clangdLine.detail, /调用关系/);
  assert.match(clangdLine.detail, /定义位置/);
  assert.doesNotMatch(clangdLine.detail, /不依赖 clangd/);
});

test('clangd 与 compile_commands 齐全：ok 行说明只有部分能力来自语言服务', () => {
  const clangdLine = lineOf(buildDiagnoseReport(input()).lines, 'clangd 环境');
  assert.equal(clangdLine.ok, 'ok');
  assert.equal(clangdLine.action, undefined);
  assert.match(clangdLine.detail, /调用关系/);
  assert.match(clangdLine.detail, /定义位置/);
  // 签名与正文来自本地文本切片，不随 clangd 有无而变——这句话仍然成立。
  assert.match(clangdLine.detail, /签名与正文不依赖 clangd/);
  assert.doesNotMatch(clangdLine.detail, /hover-ai 卡片不依赖 clangd/);
});

test('Node 版本低于 22：运行环境行是 warn，其余正常时结论仍是「可以用」', () => {
  const report = buildDiagnoseReport(input({ env: { ...input().env, nodeVersion: 'v20.11.1' } }));
  const runtimeLine = lineOf(report.lines, '运行环境');
  assert.equal(runtimeLine.ok, 'warn');
  assert.match(runtimeLine.detail, /低于要求/);
  assert.ok(runtimeLine.action !== undefined);
  // 环境版本不改变「功能能不能用」的结论，只提示。
  assert.equal(report.headline, '可以用：网关可达，令牌已配置');
});

/* ------------------------------------------------------------------ */
/* 2. enabled=false 与语言白名单                                        */
/* ------------------------------------------------------------------ */

test('enabled=false：必须独立成一条，结论是「不能用：插件已禁用」', () => {
  const report = buildDiagnoseReport(input({ config: { ...input().config, enabled: false } }));
  assert.match(report.headline, /^不能用：插件已禁用/);

  // 独立成行，且 action 要能指导用户重新打开。
  const switchLine = lineOf(report.lines, '插件开关');
  assert.equal(switchLine.ok, 'fail');
  assert.match(switchLine.detail, /所有|任何/);
  assert.ok(switchLine.action !== undefined);
  assert.match(switchLine.action, /hoverAi\.enabled/);
});

test('当前语言不在启用列表：单独提示，并指出这是「这个文件」的问题', () => {
  // 默认只启用 cpp/c，用户打开 .ts 文件，languageId 是 typescript。
  const report = buildDiagnoseReport(input({ currentLanguage: 'typescript' }));
  assert.equal(
    report.headline,
    '可用但受限：网关可达，但当前文件的语言 typescript 不在启用列表里',
  );

  const languageLine = lineOf(report.lines, '启用语言');
  assert.equal(languageLine.ok, 'warn');
  assert.match(languageLine.detail, /typescript/);
  assert.match(languageLine.detail, /不在启用列表/);
  assert.ok(languageLine.action !== undefined);
  // 要给出「语言 ID 不是扩展名」的提醒，.ts 对应 typescript。
  assert.match(languageLine.action, /typescript/);
});

test('知道当前语言且已启用：启用语言行是 ok', () => {
  const report = buildDiagnoseReport(input({ currentLanguage: 'cpp' }));
  const languageLine = lineOf(report.lines, '启用语言');
  assert.equal(languageLine.ok, 'ok');
  assert.equal(languageLine.action, undefined);
});

test('不知道当前语言（未打开编辑器）：启用语言行是 info，仍带通用提示', () => {
  const report = buildDiagnoseReport(input({ currentLanguage: undefined }));
  const languageLine = lineOf(report.lines, '启用语言');
  assert.equal(languageLine.ok, 'info');
  assert.ok(languageLine.action !== undefined);
  assert.match(languageLine.action, /enabledLanguages/);
});

/* ------------------------------------------------------------------ */
/* 3. clipboardText 与 notices                                         */
/* ------------------------------------------------------------------ */

test('clipboardText：不含令牌内容（哨兵字符串验证），但包含每行的 label/detail/action', () => {
  // 哨兵：任何「顺手把整个 input 序列化进去」的实现都会把它带进报告。
  const sentinel = 'SENTINEL-TOKEN-DO-NOT-LEAK-9f3a';
  // 用类型允许的写法塞入哨兵：token 只声明了 has/source，这里故意加一个额外字段，
  // 模拟「调用方不小心把令牌本身也塞进 token 对象」。若实现整体序列化，它就会泄漏。
  const leakyInput = input({
    token: { has: true, source: 'secretStorage', token: sentinel } as DiagnoseInput['token'],
  });
  const report = buildDiagnoseReport(leakyInput);

  assert.equal(report.clipboardText.includes(sentinel), false, 'clipboardText 绝不能含令牌（或其任何片段）');

  for (const line of report.lines) {
    assert.ok(report.clipboardText.includes(line.label), `clipboardText 缺 label：${line.label}`);
    assert.ok(report.clipboardText.includes(line.detail), `clipboardText 缺 detail：${line.label}`);
    if (line.action !== undefined) {
      assert.ok(report.clipboardText.includes(line.action), `clipboardText 缺 action：${line.label}`);
    }
  }
  assert.ok(report.clipboardText.includes(report.headline), 'clipboardText 必须包含结论');
});

test('notices 非空：每条 notice 都进报告，结论从「可以用」变成带提醒', () => {
  const report = buildDiagnoseReport(
    input({
      notices: [
        { key: 'temperature', reason: '取值必须是 0 到 1，已用默认值' },
        { key: 'hoverMaxLines', reason: '超出 0 到 30，已按 30 使用' },
      ],
    }),
  );
  assert.match(report.headline, /^可以用：.*2 条设置提醒/);

  const noticeLines = report.lines.filter((line) => line.label.startsWith('设置提醒：'));
  assert.equal(noticeLines.length, 2);
  for (const line of noticeLines) {
    assert.equal(line.ok, 'warn');
    assert.ok(line.action !== undefined && line.action.length > 0);
  }
  assert.ok(report.clipboardText.includes('temperature'));
  assert.ok(report.clipboardText.includes('hoverMaxLines'));
});

/* ------------------------------------------------------------------ */
/* 4. 全局不变量：warn/fail 必须带 action                               */
/* ------------------------------------------------------------------ */

test('不变量：任何输入下，所有 warn/fail 行都有非空 action', () => {
  // 把每一个「会出问题」的开关都打开，一次性验证所有问题行。
  const worst = input({
    token: { has: false, source: 'none' },
    gateway: 'unreachable',
    config: { ...input().config, enabledLanguages: ['cpp'] },
    env: {
      nodeVersion: 'v18.0.0',
      isRemote: true,
      clangdConfigured: false,
      compileCommandsFound: false,
      codeindexTagsFound: false,
    },
    notices: [{ key: 'model', reason: '类型不是 string，已用默认值' }],
    currentLanguage: 'typescript',
  });
  const report = buildDiagnoseReport(worst);
  const problems = problemLines(report.lines);
  assert.ok(problems.length >= 5, `这个输入应当有多条问题行，实际 ${problems.length} 条`);
  for (const line of problems) {
    assert.ok(
      line.action !== undefined && line.action.trim().length > 0,
      `问题行「${line.label}」缺少非空 action`,
    );
  }
});

test('不变量：每条 action 都非空（若存在）；info 行也必须有 action', () => {
  const report = buildDiagnoseReport(input());
  for (const line of report.lines) {
    if (line.ok === 'info') {
      assert.ok(line.action !== undefined && line.action.trim().length > 0, `info 行「${line.label}」必须有 action`);
    }
    if (line.action !== undefined) {
      assert.ok(line.action.trim().length > 0, `action 不能是空白串：${line.label}`);
    }
  }
});

/* ------------------------------------------------------------------ */
/* 5. 自检：断言不是空转                                                 */
/* ------------------------------------------------------------------ */

test('自检：同一份输入只改一个字段，结论必须随之改变', () => {
  const base = input();
  const baseHeadline = buildDiagnoseReport(base).headline;

  // 逐个改动「最致命」的那一类字段，结论句都必须变。
  const mutations: Array<[string, DiagnoseInput]> = [
    ['禁用', input({ config: { ...base.config, enabled: false } })],
    ['空语言列表', input({ config: { ...base.config, enabledLanguages: [] } })],
    ['无令牌', input({ token: { has: false, source: 'none' } })],
    ['鉴权失败', input({ gateway: 'auth-error' })],
    ['不可达', input({ gateway: 'unreachable' })],
    ['探测无令牌', input({ gateway: 'no-token' })],
    ['当前语言未启用', input({ currentLanguage: 'python' })],
    ['索引缺失', input({ env: { ...base.env, codeindexTagsFound: false } })],
    ['clangd 未配置', input({ env: { ...base.env, clangdConfigured: false } })],
    ['有提醒', input({ notices: [{ key: 'temperature', reason: '越界' }] })],
  ];

  const seen = new Set<string>([baseHeadline]);
  for (const [name, mutated] of mutations) {
    const mutatedHeadline = buildDiagnoseReport(mutated).headline;
    assert.notEqual(mutatedHeadline, baseHeadline, `改动「${name}」后结论不应与全绿时相同`);
    seen.add(mutatedHeadline);
  }
  // 十种改动应当得到十条互不相同的结论（证明每个分支都真的独立生效，
  // 而不是多个输入殊途同归到同一句）。
  assert.equal(seen.size, mutations.length + 1);
});

test('自检（反证）：把「令牌缺失」的判定拿掉后，令牌缺失的输入会落到别的结论上', () => {
  // 这条用行为锁住优先级表本身：令牌缺失时，结论必须由「未配置令牌」这一支给出，
  // 而不是被后面的网关 / 索引分支抢走。实现若删掉令牌判定，这里的相等断言就会红。
  const missingToken = buildDiagnoseReport(input({ token: { has: false, source: 'none' } }));
  const reachableNoToken = buildDiagnoseReport(
    input({ token: { has: false, source: 'none' }, gateway: 'unreachable' }),
  );
  // 无论网关怎么报，结论都必须是「未配置令牌」——它排在最前。
  assert.equal(missingToken.headline, '不能用：未配置令牌');
  assert.equal(reachableNoToken.headline, '不能用：未配置令牌');
});

/* ------------------------------------------------------------------ */
/* 「来源指错了地方」——本机的真实场景（§69 / §68 的接线补充）            */
/* ------------------------------------------------------------------ */

/**
 * 这一组守的是一个**误导性诊断**：默认 `authMode` 是 `secretStorage`，但令牌放在
 * `~/.config/hover-ai/config.json` 的环境里，用户会看到「未配置令牌」，然后去重新
 * 设置一遍——改完还是不生效，因为 authMode 没变。
 *
 * 修法不是「多提示一句」，而是**改变结论与 action**：这不是「没配令牌」，是
 * 「来源指错」，一步就能改对。测试必须钉住这个区别，否则退回通用提示也不会被发现。
 */
test('来源指错：secretStorage 空但 configFile 有令牌 → 结论说「指错了地方」，action 指向改 authMode', () => {
  const report = buildDiagnoseReport({
    ...input(),
    token: { has: false, source: 'none' },
    config: { ...input().config, authMode: 'secretStorage' },
    gateway: 'no-token',
    otherTokenSources: [
      { source: 'secretStorage', present: false },
      { source: 'configFile', present: true },
      { source: 'env', present: false },
    ],
  });
  const line = report.lines.find((l) => l.label === '网关令牌');
  assert.ok(line !== undefined);
  assert.equal(line.ok, 'fail');
  assert.match(line.detail, /有\*\*?\*?令牌|有令牌/, '必须说明令牌确实存在');
  assert.match(line.detail, /指错了地方/, '必须点出是来源问题而不是缺失问题');
  assert.match(String(line.action), /hoverAi\.authMode/, 'action 必须指向改 authMode');
  assert.match(String(line.action), /configFile/, 'action 必须说清改成什么值');
  // 关键：**不能**让用户去重新设置令牌（那是白费功夫）。
  assert.doesNotMatch(
    String(line.action),
    /设置网关令牌/,
    '有现成令牌时不该让用户重新填一份——那是误导',
  );
});

test('来源指错：当前 authMode 本身就有令牌 → 不出现「指错了地方」的提示（不混淆）', () => {
  const report = buildDiagnoseReport({
    ...input(),
    token: { has: true, source: 'configFile' },
    config: { ...input().config, authMode: 'configFile' },
    gateway: 'reachable',
    otherTokenSources: [
      { source: 'secretStorage', present: false },
      { source: 'configFile', present: true },
      { source: 'env', present: true },
    ],
  });
  const line = report.lines.find((l) => l.label === '网关令牌');
  assert.ok(line !== undefined);
  assert.equal(line.ok, 'ok');
  assert.equal(line.action, undefined, 'ok 行不该有 action');
  assert.doesNotMatch(line.detail, /指错了地方/);
});

test('来源指错：不传 otherTokenSources → 保持原来的通用指引（向后兼容）', () => {
  const report = buildDiagnoseReport({
    ...input(),
    token: { has: false, source: 'none' },
    gateway: 'no-token',
  });
  const line = report.lines.find((l) => l.label === '网关令牌');
  assert.ok(line !== undefined);
  assert.match(String(line.action), /设置网关令牌/);
});

/* ------------------------------------------------------------------ */
/* 8. 符号索引行：报告**实际加载结果**，不是「文件存在」                */
/* ------------------------------------------------------------------ */

test('索引细节：在第 N 层父目录命中 → ok 行写清层数，不写成「工作区根」', () => {
  const report = buildDiagnoseReport(
    input({
      env: {
        ...input().env,
        codeindexDetail: {
          workspaceRoot: '/ws/graphic_2d',
          attempted: true,
          opened: true,
          tagsPath: '/ws/.codeindex/graphic.tags',
          upLevels: 2,
          openFailures: [],
        },
      },
    }),
  );
  const line = lineOf(report.lines, '符号索引');
  assert.equal(line.ok, 'ok');
  assert.match(line.detail, /上 2 层/);
  assert.match(line.detail, /graphic\.tags/);
  assert.doesNotMatch(line.detail, /工作区根的/);
});

test('索引细节：工作区根本层命中 → ok 行说「工作区根的 .codeindex/」', () => {
  const report = buildDiagnoseReport(
    input({
      env: {
        ...input().env,
        codeindexDetail: {
          workspaceRoot: '/ws',
          attempted: true,
          opened: true,
          tagsPath: '/ws/.codeindex/graphic.tags',
          upLevels: 0,
          openFailures: [],
        },
      },
    }),
  );
  const line = lineOf(report.lines, '符号索引');
  assert.equal(line.ok, 'ok');
  assert.match(line.detail, /工作区根的 \.codeindex\//);
});

test('索引细节：文件在但打不开 → 与「未找到」措辞不同，避免误导成重新生成', () => {
  const report = buildDiagnoseReport(
    input({
      env: {
        ...input().env,
        codeindexTagsFound: false,
        codeindexDetail: {
          workspaceRoot: '/ws',
          attempted: true,
          opened: false,
          openFailures: ['/ws/.codeindex/graphic.tags'],
          failureRetryMs: 30_000,
        },
      },
    }),
  );
  assert.equal(report.headline, '可用但受限：网关可达，但符号索引文件打不开');
  const line = lineOf(report.lines, '符号索引');
  assert.equal(line.ok, 'warn');
  assert.match(line.detail, /打不开/);
  assert.ok(line.action !== undefined && line.action.trim().length > 0);
});

test('索引细节：向上找过但没找到 → 说明 TTL 后会重探，并指向工作区根基准', () => {
  const report = buildDiagnoseReport(
    input({
      env: {
        ...input().env,
        codeindexTagsFound: false,
        codeindexDetail: {
          workspaceRoot: '/ws/graphic_2d',
          attempted: true,
          opened: false,
          failureRetryMs: 30_000,
        },
      },
    }),
  );
  assert.equal(report.headline, '可用但受限：网关可达，但符号索引未找到');
  const line = lineOf(report.lines, '符号索引');
  assert.match(line.detail, /向上找过/);
  assert.match(line.detail, /30 秒后/);
  assert.match(String(line.action), /子系统/);
});

test('索引细节：尚未探测 → info 行说明「还没触发过加载」，不要说成「没找到」', () => {
  const report = buildDiagnoseReport(
    input({
      env: {
        ...input().env,
        codeindexTagsFound: false,
        codeindexDetail: {
          workspaceRoot: null,
          attempted: false,
          opened: false,
        },
      },
    }),
  );
  const line = lineOf(report.lines, '符号索引');
  assert.equal(line.ok, 'info');
  assert.match(line.detail, /尚未加载/);
  assert.ok(line.action !== undefined && line.action.trim().length > 0);
});

test('索引细节：opened 但 upLevels 缺省 → 不出现「上 N 层」，也不抛错', () => {
  const report = buildDiagnoseReport(
    input({
      env: {
        ...input().env,
        codeindexDetail: {
          workspaceRoot: '/ws',
          attempted: true,
          opened: true,
          // 故意不传 upLevels / tagsPath：老调用点或裁剪过的描述也要能渲染。
        },
      },
    }),
  );
  const line = lineOf(report.lines, '符号索引');
  assert.equal(line.ok, 'ok');
  assert.doesNotMatch(line.detail, /上 \d+ 层/);
  assert.match(line.detail, /工作区根的 \.codeindex\//);
});

test('索引细节：codeindexDetail 完全缺失 → 退回通用措辞，不抛错', () => {  const report = buildDiagnoseReport(
    input({ env: { ...input().env, codeindexTagsFound: false } }),
  );
  assert.equal(report.headline, '可用但受限：网关可达，但符号索引未找到');
  const line = lineOf(report.lines, '符号索引');
  assert.equal(line.ok, 'warn');
  assert.match(line.detail, /\.codeindex 未找到/);
  assert.ok(line.action !== undefined && line.action.trim().length > 0);

  // 成功且没有细节时同样可用。
  const okReport = buildDiagnoseReport(input());
  const ok = lineOf(okReport.lines, '符号索引');
  assert.equal(ok.ok, 'ok');
  assert.match(ok.detail, /已加载/);
});

test('索引细节：命中的是 .reading-index → 写它的目录名，不写成 .codeindex/', () => {
  const report = buildDiagnoseReport(
    input({
      env: {
        ...input().env,
        codeindexDetail: {
          workspaceRoot: '/ws',
          attempted: true,
          opened: true,
          tagsPath: '/ws/.reading-index/graphic/generations/gen-7/tags',
          upLevels: 0,
          openFailures: [],
        },
      },
    }),
  );
  const line = lineOf(report.lines, '符号索引');
  assert.equal(line.ok, 'ok');
  assert.match(line.detail, /\.reading-index\//);
  // 说成 .codeindex/ 会让人去改错目录：那里面根本没有上表中的文件名。
  assert.doesNotMatch(line.detail, /\.codeindex\//);
});

test('索引细节：多个索引互补 → 写明个数；只有一个时不出现这条', () => {  const many = buildDiagnoseReport(
    input({
      env: {
        ...input().env,
        codeindexDetail: {
          workspaceRoot: '/ws',
          attempted: true,
          opened: true,
          tagsPath: '/ws/.reading-index/graphic/generations/gen-7/tags',
          upLevels: 0,
          indexCount: 2,
          openFailures: [],
        },
      },
    }),
  );
  assert.match(lineOf(many.lines, '符号索引').detail, /共 2 个索引互补/);

  const one = buildDiagnoseReport(
    input({
      env: {
        ...input().env,
        codeindexDetail: {
          workspaceRoot: '/ws',
          attempted: true,
          opened: true,
          tagsPath: '/ws/.codeindex/graphic.tags',
          upLevels: 0,
          indexCount: 1,
          openFailures: [],
        },
      },
    }),
  );
  assert.doesNotMatch(lineOf(one.lines, '符号索引').detail, /索引互补/);
});

test('通用剖面：索引已加载也要报（跳转照用索引），并说明只影响跳转', () => {
  // 回归：general 剖面下 `indexLine` 曾整行换成「项目背景」，于是
  // `gotoFuzzy` 明明用着 tags 索引，诊断却看不到它死活。跳转装配不看剖面，
  // 索引状态是排障必看的事实。
  const report = buildDiagnoseReport(
    input({
      projectProfile: 'general',
      env: {
        ...input().env,
        codeindexDetail: {
          workspaceRoot: '/ws',
          attempted: true,
          opened: true,
          tagsPath: '/ws/.reading-index/all/generations/gen-3/tags',
          upLevels: 0,
          indexCount: 2,
          openFailures: [],
        },
      },
    }),
  );
  const line = lineOf(report.lines, '符号索引');
  assert.match(line.detail, /\.reading-index\//);
  assert.match(line.detail, /共 2 个索引互补/);
  assert.match(line.detail, /跳到相关定义/);
  assert.match(String(line.action), /projectProfile/);
});

test('通用剖面：索引没找到也报一行，但不升成结论（悬停不受影响）', () => {
  const report = buildDiagnoseReport(
    input({
      projectProfile: 'general',
      env: {
        ...input().env,
        codeindexTagsFound: false,
        codeindexDetail: {
          workspaceRoot: '/ws',
          attempted: true,
          opened: false,
          failureRetryMs: 30_000,
        },
      },
    }),
  );
  const line = lineOf(report.lines, '符号索引');
  assert.equal(line.ok, 'info');
  assert.match(line.detail, /未找到 tags 索引/);
  assert.equal(report.headline, '可以用：网关可达，令牌已配置');
});

test('通用剖面：还没探测过 → 保持原「项目背景」一行，不凭空报索引', () => {
  const report = buildDiagnoseReport(input({ projectProfile: 'general' }));
  const line = lineOf(report.lines, '项目背景');
  assert.match(line.detail, /通用 C\/C\+\+/);
  assert.equal(report.lines.some((each) => each.label === '符号索引'), false);
});
