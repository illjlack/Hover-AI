/**
 * 「诊断环境与网关」（`hoverAi.diagnose`）的纯逻辑：把一组环境事实翻译成一份
 * 人能读懂、能直接贴进问题单的诊断报告。
 *
 * 为什么单拆一个 core 文件：这是用户唯一能自己查「插件为什么不工作」的出口
 * （`05 §2.2` 第 7 条）。结论错了比没有结论更糟——用户会照着错的「怎么办」去改
 * 一个本来没错的设置。凡是能用纯数据表达的部分都不该留在 `src/vscode/**`：
 * 那里没法在 `node --test` 下覆盖（`03 §1.4` 的同一原则）。所以本文件
 * **不 import vscode、不 import node:fs、不发任何网络请求**：
 *
 * - 令牌只收 `has` 布尔与来源标签，**从不接触令牌内容**（实现里没有能装下密钥的字段）；
 * - Node 版本、Remote、clangd / compile_commands / .codeindex 是否存在等环境事实
 *   由调用方采集后传进来，本文件只负责判断与措辞。
 *
 * 这样即使宿主侧采集出错，报告的优先级与每一句「怎么办」仍能被单测逐条钉死。
 *
 * ## 结论优先级（`headline` 只写第一条命中的）
 *
 *   插件被禁用 > 没有启用任何语言 > 未配置令牌 > 探测报告没有令牌
 *   > 鉴权失败 > 网关不可达 > 当前语言不在启用列表 > 符号索引缺失
 *   > clangd 未配置 > 一切正常
 *
 * 前两条排在令牌之前，是因为它们让**所有**悬停直接消失，令牌配置得再好也没用；
 * 此时令牌 / 网关仍会各自成行，只是不再担任结论。
 *
 * ## 与派单接口的唯一差异（接线时请补上）
 *
 * `DiagnoseInput` 多一个**可选**字段 `currentLanguage`。「当前文件的语言不在启用
 * 列表里」（默认只启用 cpp/c，用户打开 .ts 会以为插件坏了）必须知道当前文件的语言，
 * 而派单给的字段表里没有它。选**可选**而不是必填：没传时仍给出通用提示，而不是
 * 伪造一个「当前语言」；接线时把 `window.activeTextEditor?.document.languageId`
 * 传进来即可（未打开编辑器就不传）。
 *
 * ## 行的 severity 约定（单测据此断言）
 *
 * - `ok`：这一项没问题，**不带** `action`（没有「怎么办」可写）；
 * - `info`：只是事实（生效配置、运行环境），带一句「想改去哪改」的 `action`；
 * - `warn` / `fail`：一定带非空 `action`——只说「网关不可达」对用户没用
 *   （派单第 2 条）。
 *
 * `clipboardText` 是报告的纯文本形态，包含每一行的 label / detail / action，
 * 但**不含令牌、不含 prompt、不含源码**：实现只拼接上述字符串，不做输入对象的
 * 整体序列化（单测用哨兵字段钉住这一点）。
 */

import type { ProjectProfile } from './prompt/project-profile.ts';

export interface DiagnoseInput {
  /** 令牌是否存在（不传令牌本身，只传布尔 + 来源标签）。 */
  token: { has: boolean; source: 'secretStorage' | 'configFile' | 'env' | 'none' };
  /** 网关探测结果，沿用 extension.ts 已有的四种结论。 */
  gateway: 'reachable' | 'no-token' | 'auth-error' | 'unreachable';
  provider?: 'openai';
  projectProfile?: ProjectProfile;
  connectionDetail?: string;
  /** 当前生效的配置快照里真正影响行为的项。 */
  config: {
    baseUrl: string;
    model: string;
    authMode: string;
    enabled: boolean;
    enabledLanguages: readonly string[];
  };
  /** 环境事实。 */
  env: {
    nodeVersion: string;
    isRemote: boolean;
    clangdConfigured: boolean;
    compileCommandsFound: boolean;
    /** tags 索引是否**真的加载成功**（不是「文件存在」）。取加载器 `describe()` 的结论。 */
    codeindexTagsFound: boolean;
    /**
     * 索引加载的细节（可选）。有它时「符号索引」行会报告命中的层、向上跳了几层、
     * 以及「文件在但打不开」这类失败——只报 `codeindexTagsFound` 会把「有文件、
     * 加载为 null」说成「有索引」，这正是 §74.43 难被发现的原因。
     *
     * 不传时退回通用措辞（向后兼容：其它调用点与单测不必都补这个字段）。
     */
    codeindexDetail?: CodeindexDetail;
  };
  /**
   * **其它**通道里有没有令牌——只在「当前 `authMode` 读到 null」时用于给出
   * 「你的令牌其实在别处」这种精确指引。缺省（不传）= 没探测，报告里不出现这条提示。
   *
   * 为什么需要它：默认 `authMode` 是 `secretStorage`，但很多环境（包括本机）令牌放在
   * `~/.config/hover-ai/config.json`。此时用户看到「未配置令牌」会去重新设置一遍，
   * 而真正该做的是把 `hoverAi.authMode` 改成 `configFile`——这一步没有任何症状能提示。
   * 只传布尔，**不传令牌内容**（`DiagnoseInput` 里没有能装密钥的字段）。
   */
  otherTokenSources?: readonly { source: 'secretStorage' | 'configFile' | 'env'; present: boolean }[];
  /** 已收集到的告警（来自 settings 的 ClampNotice 之类）。 */
  notices: readonly { key: string; reason: string }[];
  /**
   * 当前活动编辑器文件的语言 ID（可选）。仅用于「当前文件的语言不在启用列表里」
   * 这条提示；没打开编辑器时不用传。见文件头的「与派单接口的唯一差异」。
   */
  currentLanguage?: string;
}

/**
 * 索引加载的细节，来自 `core/index/tags-source.ts` 的 `describe()`。
 *
 * 为什么不让 diagnose 自己看文件：`existsSync('.codeindex')` 与「悬停真的用上了索引」
 * 是两件事——文件存在但打不开（权限/坏文件）、或者文件在父级而加载器没找到，都会
 * 让存在性检查与实际加载结论相反。诊断必须报告**加载器自己的结论**。
 */
export interface CodeindexDetail {
  /** 构造时传入的工作区根；`null` 表示没打开文件夹。 */
  workspaceRoot: string | null;
  /** 是否已经探测过；false = 还没触发过加载（例如插件未启用）。 */
  attempted: boolean;
  /** 是否真的打开了索引。 */
  opened: boolean;
  /** 命中的 tags 文件绝对路径（`opened` 为 true 时才有）。 */
  tagsPath?: string;
  /** 命中索引的那一层相对工作区根向上跳了几层；0 = 工作区根本层。 */
  upLevels?: number;
  /**
   * 同时打开并参与查询的索引个数（缺省 = 不报告）。
   *
   * 多个索引是互补关系（`.reading-index/graphic` 只覆盖 graphic 子树，`all` 覆盖全仓），
   * 只报第一个 `tagsPath` 会让人误以为只有一个在生效。大于 1 时报告里会写明个数。
   */
  indexCount?: number;
  /** 「文件在但打不开」的候选路径。 */
  openFailures?: readonly string[];
  /** 失败结论的有效期（毫秒）：过期后下一次悬停会重新探测。 */
  failureRetryMs?: number;
}

export interface DiagnoseLine {
  ok: 'ok' | 'warn' | 'fail' | 'info';
  label: string;
  detail: string;
  /** 非空时，表示用户能做什么。 */
  action?: string;
}
export interface DiagnoseReport {
  /** 一句话总结：能用 / 部分可用 / 不能用。 */
  headline: string;
  lines: readonly DiagnoseLine[];
  /** 可直接复制给同事或贴进问题单的纯文本。 */
  clipboardText: string;
}

/** 报告里 token 来源的中文标签。`none` 只在「没有令牌」时出现，不进 `ok` 行。 */
const TOKEN_SOURCE_LABEL: Readonly<Record<DiagnoseInput['token']['source'], string>> = {
  secretStorage: 'SecretStorage（「设置网关令牌」命令写入）',
  configFile: '配置文件 ~/.config/hover-ai/config.json',
  env: '环境变量 ANTHROPIC_AUTH_TOKEN',
  none: '无',
};

/** Node 版本要求，来源是 `package.json` 的 `engines.node: ">=22"`。 */
const REQUIRED_NODE_MAJOR = 22;

/**
 * Remote 环境下的补充提示。
 *
 * 为什么单独抽：`baseUrl` 与 `authMode` 在 `package.json` 里是 application 作用域，
 * 而 Remote 窗口里的「本机设置」与「远程设置」是两个作用域，用户改错的正是前者。
 * 网关失败的两条 action 都要带它，否则 Remote 用户会一直改本地设置（无效）。
 */
function remoteHint(isRemote: boolean): string {
  return isRemote
    ? '；当前是 Remote 环境，请到远程机器（或远程设置）里确认这一项，本机设置不生效'
    : '';
}

/** 可见的语言列表；空数组显式写成「（空）」而不是空串，否则详情读起来像漏字。 */
function listLanguages(languages: readonly string[]): string {
  return languages.length === 0 ? '（空）' : languages.join('、');
}

/** 从 `v22.23.2` / `22.23.2` 这类字符串取主版本号；取不到返回 null（不猜）。 */
function nodeMajor(version: string): number | null {
  const match = /^v?(\d+)/.exec(version.trim());
  if (match === null) return null;
  const major = Number(match[1]);
  return Number.isFinite(major) ? major : null;
}

/* ------------------------------------------------------------------ */
/* 结论（headline）                                                     */
/* ------------------------------------------------------------------ */

/**
 * 按目录注释里的优先级算出唯一的结论句。
 *
 * 严格「只报第一条」而不是把所有问题拼起来：这句话要能出现在状态栏、
 * 通知与剪贴板的第一行，拼长了就没人读完。其余问题在下方的 `lines` 里逐条给。
 */
function headlineOf(input: DiagnoseInput): string {
  const { token, gateway, config, env } = input;
  const languages = config.enabledLanguages;

  // 1. 插件被禁用：provider 根本没注册，后面所有项都不用看了。
  if (!config.enabled) {
    return '不能用：插件已禁用（hoverAi.enabled=false），所有悬停都不会工作';
  }

  // 2. 一个语言都没启用：provider 注册了但选择器匹配不到任何文件。
  //    这是「enabled=true 却完全没反应」的另一种形态，与第 1 条同等致命。
  if (languages.length === 0) {
    return '不能用：没有启用任何语言（hoverAi.enabledLanguages 为空），所有悬停都不会工作';
  }

  // 3. 没有令牌：03 §6.4 的硬闸，请求不会发出。
  if (!token.has) return input.provider === 'openai' ? '不能用：未配置 OpenAI API Key' : '不能用：未配置令牌';
  if (input.provider === 'openai' && input.connectionDetail !== undefined) {
    return `不能用：${input.connectionDetail}`;
  }

  // 4. 令牌读到了，探测却说没有：authMode 指错了通道。单列一条，
  //    否则「令牌行说已配置、结论说未配置」会自相矛盾。
  if (gateway === 'no-token') {
    return '不能用：网关探测没有拿到令牌（hoverAi.authMode 与实际来源可能不一致）';
  }

  // 5. 鉴权失败：网络是通的，令牌被网关拒了。
  if (gateway === 'auth-error') return '不能用：网关鉴权失败，令牌可能已过期';

  // 6. 网关不可达：网络 / 地址 / DNS 的问题。
  if (gateway === 'unreachable') return `不能用：网关不可达（${config.baseUrl}）`;

  // 7. 当前文件的语言没启用：网关与令牌都正常，但这个文件上的悬停不会出现内容。
  //    排在索引之前——对用户正在看的这个文件而言，索引的好坏先于「有没有反应」。
  if (input.currentLanguage !== undefined && !languages.includes(input.currentLanguage)) {
    return `可用但受限：网关可达，但当前文件的语言 ${input.currentLanguage} 不在启用列表里`;
  }

  // 8. 符号索引不可用：悬停仍能工作（tree-sitter + 网关），但本地符号信息弱。
  //    措辞区分「没找到」与「找到了打不开」：两者的处理方向不同，一句笼统的
  //    「符号索引未找到」会把后者误导成「去重新生成索引」。
  if (!env.codeindexTagsFound && input.projectProfile !== 'general') {
    const detail = env.codeindexDetail;
    if (detail !== undefined && detail.openFailures !== undefined && detail.openFailures.length > 0) {
      return '可用但受限：网关可达，但符号索引文件打不开';
    }
    return '可用但受限：网关可达，但符号索引未找到';
  }

  // 9. clangd / compile_commands 不完整：调用关系（L3）与 L1 的「定义位置」都来自
  //    语言服务，缺它时这两处会不完整；卡片其余部分（签名、正文）是本地文本切片，
  //    仍然可用。结论句给的补救项必须真的缺：编译库在而扩展不在时让人「配
  //    compile_commands.json」是错的引导（正是这类「照错的怎么办去改」要避免的事）。
  if (!env.clangdConfigured || !env.compileCommandsFound) {
    const fix = !env.compileCommandsFound ? '建议配置 compile_commands.json' : '建议安装 clangd 扩展';
    return `可用但受限：网关可达，但调用关系可能不完整，${fix}`;
  }

  // 10. 只剩设置被 clamp 的提醒：功能可用，但用户的配置没有按原值生效。
  if (input.notices.length > 0) {
    return `可以用：网关可达，令牌已配置；另有 ${input.notices.length} 条设置提醒`;
  }

  return '可以用：网关可达，令牌已配置';
}

/* ------------------------------------------------------------------ */
/* 各诊断行                                                             */
/* ------------------------------------------------------------------ */

/** `ok` 行：这一项没问题。**不带** action（没有可做的事）。 */
function okLine(label: string, detail: string): DiagnoseLine {
  return { ok: 'ok', label, detail };
}

/**
 * `info` 行：只是事实。仍带一句 action——派单第 2 条要求每条诊断行都能回答
 * 「怎么办」，这里的答案是「想改去哪改」，而不是「出错了怎么办」。
 */
function infoLine(label: string, detail: string, action: string): DiagnoseLine {
  return { ok: 'info', label, detail, action };
}

/** `warn` / `fail` 行：action 必填且非空，由函数签名强制（不靠评审记得）。 */
function problemLine(
  severity: 'warn' | 'fail',
  label: string,
  detail: string,
  action: string,
): DiagnoseLine {
  return { ok: severity, label, detail, action };
}

/** 插件开关行。禁用时必须独立成行：它决定了后面所有行「有没有意义」。 */
function enabledLine(input: DiagnoseInput): DiagnoseLine {
  const { enabled } = input.config;
  if (enabled) {
    return okLine('插件开关', 'hoverAi.enabled 为 true：悬停 provider 与讲解面板已注册');
  }
  return problemLine(
    'fail',
    '插件开关',
    'hoverAi.enabled 为 false：悬停 provider 未注册，任何文件上的悬停都不会出现 Hover AI 内容',
    '在设置里搜索 hoverAi.enabled 并勾选；保存后会立即补一次注册，不需要重载窗口',
  );
}

/**
 * 令牌行。**只看 `has` 与来源标签**：本函数拿不到令牌内容，也就不可能把它写进
 * 报告或日志（派单第 4 条）。
 */
function tokenLine(input: DiagnoseInput): DiagnoseLine {
  const { token, config } = input;
  if (input.provider === 'openai') {
    return token.has
      ? okLine('OpenAI API Key', '已保存在编辑器的加密存储')
      : problemLine('fail', 'OpenAI API Key', '未配置', '运行「Hover AI: 配置 AI 连接」填写 API Key');
  }
  if (token.has) {
    return okLine('网关令牌', `已配置，来源：${TOKEN_SOURCE_LABEL[token.source]}`);
  }
  // 精确指引：如果**别的**通道里确实有令牌，那就是「authMode 指错了地方」，
  // 这是一步就能修的问题，比「去配一个令牌」轻得多，必须先说。
  //
  // 为什么把它排在通用提示前面：通用提示会让用户去重新配置一份已经存在的令牌，
  // 改完仍然不生效（因为 authMode 没变），接着就会认为插件坏了。这是「诊断给错
  // 建议比没有诊断更糟」的典型场景。
  const found = (input.otherTokenSources ?? []).filter(
    (s) => s.present && s.source !== config.authMode,
  );
  if (found.length > 0) {
    const names = found.map((s) => TOKEN_SOURCE_LABEL[s.source]).join('、');
    const modes = found.map((s) => (s.source === 'configFile' ? 'configFile' : s.source)).join(' / ');
    return problemLine(
      'fail',
      '网关令牌',
      `当前 hoverAi.authMode=${config.authMode} 读不到令牌，但${names}里有令牌——` +
        '这是「来源指错了地方」，不是「没配令牌」',
      `把 hoverAi.authMode 改成 ${modes} 即可（令牌本身不用重新填）` +
        remoteHint(input.env.isRemote),
    );
  }
  return problemLine(
    'fail',
    '网关令牌',
    `未配置令牌（hoverAi.authMode=${config.authMode}）：不会向网关发起解释请求，悬停只能显示本地缓存或离线提示`,
    '运行「Hover AI: 设置网关令牌」填入令牌；若改用配置文件或环境变量，请把 hoverAi.authMode 设成 configFile / env，并确认对应来源确实有值' +
      remoteHint(input.env.isRemote),
  );
}

/** 网关行：四种探测结论各有各的下一步，不能合并成一句「离线」。 */
function gatewayLine(input: DiagnoseInput): DiagnoseLine {
  const { gateway, config } = input;
  const baseUrl = config.baseUrl;
  if (input.provider === 'openai') {
    return gateway === 'reachable'
      ? okLine('OpenAI 连接', `可达（模型 ${config.model}）`)
      : problemLine(
        'fail',
        'OpenAI 连接',
        input.connectionDetail ?? (input.token.has ? '连接尚未就绪' : '等待配置 API Key'),
        '运行「Hover AI: 配置 AI 连接」测试连接',
      );
  }

  switch (gateway) {
    case 'reachable':
      return okLine('网关', `可达：${baseUrl}（模型 ${config.model}）`);
    case 'no-token':
      return problemLine(
        'fail',
        '网关',
        `未探测：没有令牌，探测请求没有发出（${baseUrl}）`,
        '先按上一条配置令牌，再运行「Hover AI: 诊断环境与网关」重新探测' + remoteHint(input.env.isRemote),
      );
    case 'auth-error':
      return problemLine(
        'fail',
        '网关',
        `已连上 ${baseUrl}，但鉴权失败：令牌被网关拒绝`,
        '令牌可能已过期或被吊销：运行「Hover AI: 设置网关令牌」重新填写' + remoteHint(input.env.isRemote),
      );
    case 'unreachable':
      return problemLine(
        'fail',
        '网关',
        `连不上：${baseUrl}`,
        `检查本机能否访问 ${baseUrl}（用浏览器或 curl 试一次）；确认 hoverAi.baseUrl 没有拼错、也没有带 /v1 后缀` +
          remoteHint(input.env.isRemote),
      );
  }
}

/** 生效配置行。写清楚三个决定「请求发去哪、用什么模型、令牌从哪来」的项。 */
function configLine(input: DiagnoseInput): DiagnoseLine {
  const { baseUrl, model, authMode, enabledLanguages } = input.config;
  if (input.provider === 'openai') {
    return infoLine(
      '生效配置',
      `OpenAI 官方（${baseUrl}），模型 ${model}，语言 ${listLanguages(enabledLanguages)}`,
      '如需更改模型，打开设置搜索 hoverAi.openAiModel',
    );
  }
  return infoLine(
    '生效配置',
    `baseUrl=${baseUrl}；model=${model}；authMode=${authMode}；enabledLanguages=${listLanguages(enabledLanguages)}`,
    '要修改请打开设置搜索 hoverAi.baseUrl / hoverAi.model；baseUrl 与 authMode 限定 application 作用域，仓库里的 .vscode/settings.json 改不动它们',
  );
}

/**
 * 启用语言行。
 *
 * 这条是「插件看起来坏了」的高频误判来源：默认只启用 `cpp` / `c`，用户打开
 * `.ts` 文件悬停没反应就会以为插件坏了（派单测试要求 5）。知道当前语言时直接点名，
 * 不知道时给通用提示（不伪造一个「当前语言」）。
 */
function languageLine(input: DiagnoseInput): DiagnoseLine {
  const languages = input.config.enabledLanguages;
  const current = input.currentLanguage;

  if (languages.length === 0) {
    return problemLine(
      'fail',
      '启用语言',
      'hoverAi.enabledLanguages 为空：任何语言上的悬停都不会工作',
      '在设置里把至少一个语言 ID（例如 cpp、c）加入 hoverAi.enabledLanguages',
    );
  }

  if (current !== undefined && !languages.includes(current)) {
    // `.ts` / `.tsx` 在 VS Code 里的语言 ID 是 typescript / typescriptreact，
    // 直接给出这个映射，省得用户把扩展名填进设置（那里的值是错的）。
    return problemLine(
      'warn',
      '启用语言',
      `当前文件的语言 ${current} 不在启用列表里（启用的语言：${listLanguages(languages)}）：这个文件上的悬停不会有 Hover AI 内容`,
      `在设置里把 ${current} 加入 hoverAi.enabledLanguages（注意填语言 ID，.ts / .tsx 对应 typescript / typescriptreact）`,
    );
  }

  if (current !== undefined) {
    return okLine('启用语言', `当前语言 ${current} 已启用（启用的语言：${listLanguages(languages)}）`);
  }

  return infoLine(
    '启用语言',
    `启用的语言：${listLanguages(languages)}`,
    '若打开的文件语言不在这个列表里（例如 .ts 文件而默认只有 cpp、c），该文件上的悬停不会有内容：把对应语言 ID 加入 hoverAi.enabledLanguages',
  );
}

/**
 * 符号索引行。`.codeindex` 只影响本地符号信息，不影响「悬停有没有反应」。
 *
 * 这一行报的是**加载器的实际结论**，不是「文件存在」。为什么必须如此：`§74.43`
 * 的症状就是「`.codeindex` 在，诊断说有」而实际 `get()` 返回 `null`——文件在父级、
 * 加载器只看工作区根这一层。现在加载器会向上找（最多 `MAX_UP_LEVELS` 层），
 * 诊断报告「在第几层命中」，用户就能自己判断是不是找错了子系统。
 */
/** 「工作区根上 N 层的 X/（path）」这段定位文案；成功路径与 general 剖面共用。 */
function describeLoaded(detail: CodeindexDetail): string {
  // 目录名要按**实际命中的那个**写：`.reading-index/` 是另一套布局（分代存放、
  // 相对路径），把它说成 `.codeindex/` 会让人去改错目录、也看不懂为什么里面
  // 没有 `graphic.tags` 这个文件名。
  const dirName =
    detail.tagsPath !== undefined && detail.tagsPath.includes('/.reading-index/')
      ? '.reading-index/'
      : '.codeindex/';
  const where =
    detail.upLevels === undefined || detail.upLevels === 0
      ? `工作区根的 ${dirName}`
      : `工作区根上 ${detail.upLevels} 层的 ${dirName}`;
  const file = detail.tagsPath === undefined ? '' : `（${detail.tagsPath}）`;
  // 多个索引互补时写清个数；只说第一个 tagsPath 会让人以为只开了它。
  const many =
    detail.indexCount !== undefined && detail.indexCount > 1
      ? `，共 ${detail.indexCount} 个索引互补`
      : '';
  return `已加载${where}${file}${many}`;
}

function indexLine(input: DiagnoseInput): DiagnoseLine {
  const detail = input.env.codeindexDetail;
  const profileHint = 'OpenHarmony 图形栈项目可在工作区设置 hoverAi.projectProfile 为 openharmony。';

  if (input.projectProfile === 'general') {
    // 通用剖面下悬停与面板不读索引，但「跳到相关定义…」**照用** tags 索引
    // （`gotoFuzzy` 的装配不看剖面）。所以不能整行藏掉：索引死没死是排障
    // 必看的事实，只是要说明它在通用剖面里的用途仅限于跳转。
    if (detail === undefined || !detail.attempted) {
      return infoLine(
        '项目背景',
        '通用 C/C++，使用当前源码和本文件中的调用关系。',
        profileHint,
      );
    }
    if (detail.opened) {
      return infoLine(
        '符号索引',
        `${describeLoaded(detail)}；通用剖面下只用于「跳到相关定义…」，悬停与面板不读索引`,
        profileHint,
      );
    }
    return infoLine(
      '符号索引',
      '未找到 tags 索引：只有「跳到相关定义…」少一个候选来源，悬停与面板不受影响',
      profileHint,
    );
  }

  if (input.env.codeindexTagsFound) {
    // 成功：有细节就说清命中哪一层。upLevels=0 是常规情形，不用额外解释。
    if (detail !== undefined && detail.opened) {
      return okLine('符号索引', `${describeLoaded(detail)}：本地符号查询与索引过期对照可用`);
    }
    return okLine('符号索引', '.codeindex 已加载：本地符号查询与索引过期对照可用');
  }

  // 失败但有细节：区分「有文件打不开」与「一路向上都没找到」。前者排障方向完全不同。
  const action =
    '确认工作区开在你要读的子系统目录（relPath 以它为基准），再运行「Hover AI: 重建符号索引」，或先用 CLI 的 hover-ai index 生成 .codeindex';
  if (detail !== undefined) {
    if (detail.openFailures !== undefined && detail.openFailures.length > 0) {
      // 文件确实存在、加载器也找到了，但 open 失败（权限/坏文件/并发删除）。
      const first = detail.openFailures[0];
      return problemLine(
        'warn',
        '符号索引',
        `找到 ${detail.openFailures.length} 个 tags 文件但都打不开（${String(first)} 起）：跨文件调用关系不可用`,
        '检查这些文件的读权限，或重新生成索引（不带 --patch 的常规重建即可）',
      );
    }
    if (detail.attempted) {
      const layers =
        detail.failureRetryMs === undefined
          ? ''
          : `（${Math.round(detail.failureRetryMs / 1000)} 秒后下次悬停会重新探测）`;
      return problemLine(
        'warn',
        '符号索引',
        `已从工作区根向上找过，未找到 .codeindex/graphic.tags 或 all.tags${layers}：跨文件调用关系不可用`,
        action,
      );
    }
    // 尚未探测（插件未启用 / 还没悬停过）：只陈述事实，别把「还没试」说成「没有」。
    return infoLine(
      '符号索引',
      '本次窗口尚未加载索引（还没有触发过悬停或面板请求）',
      '在 .cpp/.c 文件上悬停一次即可触发加载；若仍未生效，再检查 .codeindex 位置',
    );
  }

  // 没有细节（旧调用点 / 单测只传布尔）：沿用通用措辞。
  return problemLine(
    'warn',
    '符号索引',
    '.codeindex 未找到：悬停仍可用（tree-sitter 本地解析 + 网关），但没有符号索引基线',
    '在工作区根目录运行「Hover AI: 重建符号索引」，或先用 CLI 的 hover-ai index 生成 .codeindex',
  );
}

/**
 * clangd / compile_commands 行。
 *
 * 为什么这行必须点明归属：这两项**只**影响依赖语言服务的部分——L3 调用关系，以及
 * L1 的「定义位置」。签名、正文、常量这类本地文本切片不受影响。此前这里写成
 * 「hover-ai 卡片不依赖 clangd」，在补上定义查询之后已经不成立：没有 clangd 时
 * 卡片会少一行「定义位置」。现在的措辞只说「调用关系与定义位置可能不完整」，
 * 并给出补救办法，不声称任何没实际验证过的能力。
 *
 * 缺哪一项、怎么补不一样，因此 detail 按组合写，action 把缺项各自的补法都给出。
 */
function clangdLine(input: DiagnoseInput): DiagnoseLine {
  const { clangdConfigured, compileCommandsFound } = input.env;

  if (clangdConfigured && compileCommandsFound) {
    return okLine(
      'clangd 环境',
      'clangd 已配置，compile_commands.json 已找到：调用关系与「定义位置」来自语言服务，索引完成后可给出精确定义；签名与正文不依赖 clangd',
    );
  }

  const missing: string[] = [];
  const fixes: string[] = [];
  if (!clangdConfigured) {
    missing.push('未检测到 clangd 配置');
    fixes.push(
      '安装 clangd 扩展（llvm-vs-code-extensions.vscode-clangd），并确认它在 cpp 文件上能给出悬停与跳转',
    );
  }
  if (!compileCommandsFound) {
    missing.push('未找到 compile_commands.json');
    fixes.push(
      '生成 compile_commands.json（CMake 用 CMAKE_EXPORT_COMPILE_COMMANDS=ON，或用 Bear 等工具），并在 .clangd 的 CompilationDatabase 里指向它',
    );
  }

  return problemLine(
    'warn',
    'clangd 环境',
    `${missing.join('；')}：调用关系与部分符号的「定义位置」可能不完整；签名、正文与常量仍来自本地文本切片，不受影响`,
    fixes.join('；'),
  );
}

/** 运行环境行：Node 主版本 + 本机/Remote。Node 低于要求算 warn。 */
function runtimeLine(input: DiagnoseInput): DiagnoseLine {
  const { nodeVersion, isRemote } = input.env;
  const major = nodeMajor(nodeVersion);
  const place = isRemote ? 'Remote 远程环境' : '本机环境';

  if (major === null) {
    return infoLine(
      '运行环境',
      `Node 版本无法识别（原始值：${nodeVersion}）；${place}`,
      '手动运行 node --version 核对是否满足 Node 22 及以上',
    );
  }

  if (major < REQUIRED_NODE_MAJOR) {
    return problemLine(
      'warn',
      '运行环境',
      `Node ${nodeVersion} 低于要求的 ${REQUIRED_NODE_MAJOR}（engines.node）；${place}`,
      `升级 Node 到 ${REQUIRED_NODE_MAJOR} 及以上；如果这是 VS Code 扩展宿主自带的 Node，请升级 VS Code`,
    );
  }

  return okLine('运行环境', `Node ${nodeVersion}（要求 ≥${REQUIRED_NODE_MAJOR}）；${place}`);
}

/** 设置被 clamp / 回退的提醒。每条 notice 独立成行，key 进 label 方便检索。 */
function noticeLines(input: DiagnoseInput): DiagnoseLine[] {
  return input.notices.map((notice) =>
    problemLine(
      'warn',
      `设置提醒：${notice.key}`,
      `hoverAi.${notice.key} 的取值未被采用：${notice.reason}`,
      `在设置里修正 hoverAi.${notice.key}（搜索设置项 ${notice.key}），改对后这条提醒会消失`,
    ),
  );
}

/* ------------------------------------------------------------------ */
/* 组装                                                                 */
/* ------------------------------------------------------------------ */

/**
 * 把输入翻译成报告。
 *
 * 纯函数：同一份输入永远得到同一份输出（没有时间戳、没有随机数）。时间戳刻意不放进
 * `clipboardText`：报告要能在单测里逐字断言，而「什么时候贴的」对同事没有信息量。
 */
export function buildDiagnoseReport(input: DiagnoseInput): DiagnoseReport {
  const headline = headlineOf(input);

  // 行顺序 = 阅读顺序：先「能不能用」（开关 / 令牌 / 网关），再「怎么配的」，
  // 最后逐项环境事实与提醒。结论的优先级顺序与行顺序不同，这是有意的：
  // 用户先看结论句，再按行核对。
  const lines: DiagnoseLine[] = [
    enabledLine(input),
    tokenLine(input),
    gatewayLine(input),
    configLine(input),
    languageLine(input),
    indexLine(input),
    clangdLine(input),
    runtimeLine(input),
    ...noticeLines(input),
  ];

  const clipboardText = [
    'Hover AI 诊断报告（hoverAi.diagnose）',
    `结论：${headline}`,
    '',
    ...lines.map((line) =>
      line.action === undefined
        ? `[${line.ok}] ${line.label}：${line.detail}`
        : `[${line.ok}] ${line.label}：${line.detail}\n  怎么办：${line.action}`,
    ),
    '',
    '本报告只含环境结论，不含令牌、源码与提示词内容。',
  ].join('\n');

  return { headline, lines, clipboardText };
}
