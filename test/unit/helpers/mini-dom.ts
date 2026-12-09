/**
 * 手写的最小 DOM 实现 + HTML 解析器，供 `media/panel.js` 的**真实执行**测试使用。
 *
 * 为什么手写而不是 jsdom：本仓库的 `devDependencies` 里没有任何 DOM 实现，而本任务
 * 明确不允许改 `package.json`（`node_modules/parse5` 是 `@vscode/vsce` 的传递依赖，
 * 不是本仓库声明过的依赖，不能当测试基石）。所以这里只实现 `media/panel.js` 真正
 * 用到的那个子集，其余一律不假装支持。
 *
 * 保真度边界（测试报告里必须如实转述）：
 * - **解析器**只认「显式闭合、属性用引号、无实体引用」的 HTML——也就是 `panel.ts`
 *   生成的那份模板与 `panel.js` 的 `buildSkeleton()` 写死的那段字符串。它**不**实现
 *   HTML5 的隐含标签补全（`<meta>`/`<link>`/`<input>` 这类 void 元素、表格 foster
 *   parenting 等）。给别的 HTML 用会得到与浏览器不同的树。
 * - **没有 CSS 布局**：`hidden`、`is-collapsed`、`<details open>` 只按属性/类判断，
 *   `.panel-section.is-collapsed .panel-layer-body { display:none }` 这条规则要靠
 *   断言 class 是否存在来等价验证，而不是「元素真的没渲染」。
 * - 没有样式计算、没有布局、没有 `getBoundingClientRect`、没有焦点管理语义
 *   （`focus()` 只记一个标记），没有 `matchMedia` 的真实测量（由测试注入固定宽度）。
 * - 事件没有捕获/冒泡阶段：`addEventListener('click')` 只在目标节点上触发。
 *   面板脚本只用直接绑定，不依赖冒泡，所以这个差异不影响被测行为。
 * - `innerHTML` 的 getter 不做序列化（`panel.js` 也不读它），setter 走同一个解析器。
 *
 * 这些边界都不影响本测试要证明的事：「`panel.js` 能在 `panel.ts` 真实生成的 HTML 结构
 * 上执行完毕，并按四种层状态产出正确的 DOM 变化与出站消息」。
 */

import * as VM from 'node:vm';

/* ------------------------------------------------------------------ */
/* 一、节点模型                                                        */
/* ------------------------------------------------------------------ */

/** 事件监听器。测试里只用鼠标点击、键盘、消息三类，签名统一成宽松形态。 */
export type Listener = (event: MiniEvent) => void;

/** 最小事件对象：字段由投递方给，`MiniNode` 只负责透传。 */
export interface MiniEvent {
  type: string;
  target?: MiniNode;
  currentTarget?: MiniNode;
  preventDefault?: () => void;
  [key: string]: unknown;
}

/**
 * 三种节点：文档、元素、文本。`nodeName` 与浏览器同口径（元素大写）。
 *
 * 用 class 而不是更精简的工厂函数：`panel.js` 里有 `instanceof` 之外的类型判断，
 * 但主要是 `node.tagName` / `node.open` / `node.hidden` 这些字段读起来要自然。
 */
export class MiniNode {
  readonly nodeName: string;
  readonly tagName: string;
  readonly attrs = new Map<string, string>();
  childNodes: MiniNode[] = [];
  parentNode: MiniNode | null = null;
  private readonly listeners = new Map<string, Listener[]>();

  /* 常用属性。真实 DOM 里其中一部分是「反射到属性」，这里只保留观测得到的那一半。 */
  value = '';
  disabled = false;
  checked = false;
  open = false;
  title = '';
  type = '';
  scrollTop = 0;
  /** `document.readyState`（`panel.js` 用它决定立即启动还是等 DOMContentLoaded）。 */
  readyState = '';
  /** `document.createElement`：挂在文档节点上，`panel.js` 把 `document` 当对象用。 */
  createElement?: (tag: string) => MiniNode;
  /** `document.getElementById`。 */
  getElementById?: (id: string) => MiniNode | null;

  constructor(nodeName: string, text = '') {
    this.nodeName = nodeName;
    this.tagName = nodeName;
    if (nodeName === '#text') this.value = text;
  }

  /* ---------- 属性 ---------- */

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, String(value));
  }

  removeAttribute(name: string): void {
    this.attrs.delete(name);
  }

  hasAttribute(name: string): boolean {
    return this.attrs.has(name);
  }

  get id(): string {
    return this.attrs.get('id') ?? '';
  }

  set id(value: string) {
    this.attrs.set('id', value);
  }

  get className(): string {
    return this.attrs.get('class') ?? '';
  }

  set className(value: string) {
    // 与浏览器一致：className 是 class 属性的字符串反射，空串也写进去（不影响 contains）。
    this.attrs.set('class', String(value));
  }

  get classList(): MiniClassList {
    return new MiniClassList(this);
  }

  get hidden(): boolean {
    return this.attrs.has('hidden');
  }

  set hidden(value: boolean) {
    if (value) this.attrs.set('hidden', '');
    else this.attrs.delete('hidden');
  }

  /* ---------- 树操作 ---------- */

  get children(): MiniNode[] {
    return this.childNodes.filter((node) => node.nodeName !== '#text');
  }

  appendChild<T extends MiniNode>(child: T): T {
    if (child.parentNode !== null) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }

  removeChild<T extends MiniNode>(child: T): T {
    const index = this.childNodes.indexOf(child);
    if (index !== -1) this.childNodes.splice(index, 1);
    child.parentNode = null;
    return child;
  }

  /** 取文本（含后代）。与浏览器的 `textContent` 同语义：拼接所有文本节点。 */
  get textContent(): string {
    if (this.nodeName === '#text') return this.value;
    let out = '';
    for (const child of this.childNodes) out += child.textContent;
    return out;
  }

  set textContent(value: string | null) {
    if (this.nodeName === '#text') {
      this.value = value === null ? '' : String(value);
      return;
    }
    for (const child of this.childNodes) child.parentNode = null;
    this.childNodes = [];
    if (value !== null && String(value) !== '') {
      this.appendChild(new MiniNode('#text', String(value)));
    }
  }

  set innerHTML(html: string) {
    for (const child of this.childNodes) child.parentNode = null;
    this.childNodes = [];
    // 先复制成数组再 append：`appendChild` 会把节点从原来的父节点上摘下来，
    // 直接迭代 `parseFragment` 返回的数组（就是那个父节点的 `childNodes`）会在遍历中
    // 被 splice，跳过一半元素。
    for (const child of [...parseFragment(html)]) this.appendChild(child);
  }

  get innerHTML(): string {
    // 面板脚本从不读它；给出一个能看懂的占位好过悄悄返回空串。
    return `[mini-dom 不支持序列化: <${this.tagName.toLowerCase()}> ${this.childNodes.length} 个子节点]`;
  }

  /* ---------- 选择器 ---------- */

  querySelector(selector: string): MiniNode | null {
    return querySelectorFrom(this, selector, true);
  }

  /**
   * 取**全部**匹配的后代（含自身）。
   *
   * 与浏览器同语义：按文档顺序返回，选择器只支持 `querySelectorFrom` 那一套
   * （`#id` / `.class` / `tag` / `[attr="v"]` / 后代组合）。面板脚本与测试只用到
   * 「数一数某类的节点有几个」这种用法，够了。
   */
  querySelectorAll(selector: string): MiniNode[] {
    return queryAllFrom(this, selector);
  }

  matches(selector: string): boolean {
    const first = parseSelector(selector)[0]?.[0];
    return first !== undefined && compoundMatches(this, first);
  }

  /* ---------- 事件 ---------- */

  addEventListener(type: string, listener: Listener): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  removeEventListener(type: string, listener: Listener): void {
    const list = this.listeners.get(type);
    if (list === undefined) return;
    const index = list.indexOf(listener);
    if (index !== -1) list.splice(index, 1);
  }

  dispatchEvent(event: MiniEvent): boolean {
    event.target = event.target ?? this;
    event.currentTarget = this;
    for (const listener of [...(this.listeners.get(event.type) ?? [])]) listener(event);
    return true;
  }

  /** 便利方法：模拟一次鼠标点击。 */
  click(): void {
    this.dispatchEvent({ type: 'click' });
  }

  /** `focus()` 的观测点（真实 DOM 的焦点语义不在本实现的射程内）。 */
  focused = false;

  focus(): void {
    this.focused = true;
  }

  matchMedia?(query: string): { matches: boolean; addEventListener(): void; addListener(): void };
}

/** `className` 之外最常用的一小块：contains / add / remove（面板脚本用到这三种）。 */
class MiniClassList {
  private readonly node: MiniNode;

  constructor(node: MiniNode) {
    this.node = node;
  }

  private tokens(): string[] {
    return this.node.className.split(/\s+/).filter((token) => token !== '');
  }

  contains(token: string): boolean {
    return this.tokens().includes(token);
  }

  add(...tokens: string[]): void {
    const current = this.tokens();
    for (const token of tokens) if (!current.includes(token)) current.push(token);
    this.node.className = current.join(' ');
  }

  remove(...tokens: string[]): void {
    this.node.className = this.tokens()
      .filter((token) => !tokens.includes(token))
      .join(' ');
  }
}

/* ------------------------------------------------------------------ */
/* 二、选择器（只支持面板脚本用到的那些形态）                            */
/* ------------------------------------------------------------------ */

/** 一个复合选择器：可选的标签、`#id`、`.class`、`[attr]` / `[attr="value"]`。 */
interface Compound {
  tag: string | null;
  id: string | null;
  classes: string[];
  attrs: { name: string; value: string | null }[];
}

/** 把选择器切成「复合选择器序列」（空格分隔的后代选择器）。 */
function parseSelector(selector: string): Compound[][] {
  return selector
    .trim()
    .split(/\s+/)
    .filter((part) => part !== '')
    .map((part) => [parseCompound(part)]);
}

/** 解析单个复合选择器。面板脚本只会写 `#x`、`meta[name="…"]`、`.a.b` 这类形态。 */
function parseCompound(text: string): Compound {
  const compound: Compound = { tag: null, id: null, classes: [], attrs: [] };
  const re = /(^[a-zA-Z][a-zA-Z0-9-]*)|#([A-Za-z0-9_-]+)|\.([A-Za-z0-9_-]+)|\[([^\]=]+)(?:="([^"]*)")?\]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    if (m[1] !== undefined) compound.tag = m[1].toUpperCase();
    else if (m[2] !== undefined) compound.id = m[2];
    else if (m[3] !== undefined) compound.classes.push(m[3]);
    else if (m[4] !== undefined) compound.attrs.push({ name: m[4], value: m[5] ?? null });
  }
  return compound;
}

function compoundMatches(node: MiniNode, compound: Compound): boolean {
  if (node.nodeName === '#text') return false;
  if (compound.tag !== null && node.tagName !== compound.tag) return false;
  if (compound.id !== null && node.id !== compound.id) return false;
  for (const cls of compound.classes) if (!node.classList.contains(cls)) return false;
  for (const attr of compound.attrs) {
    const actual = node.getAttribute(attr.name);
    if (actual === null) return false;
    if (attr.value !== null && actual !== attr.value) return false;
  }
  return true;
}

/** 选择性查询。`includeSelf` 用于 `document.querySelector`（文档本身不参与匹配）。 */
function querySelectorFrom(root: MiniNode, selector: string, includeSelf: boolean): MiniNode | null {
  const compounds = parseSelector(selector);
  const last = compounds[compounds.length - 1]?.[0];
  if (last === undefined) return null;

  const candidates: MiniNode[] = [];
  const visit = (node: MiniNode): void => {
    candidates.push(node);
    for (const child of node.children) visit(child);
  };
  if (includeSelf) visit(root);
  else for (const child of root.children) visit(child);

  for (const candidate of candidates) {
    if (!compoundMatches(candidate, last)) continue;
    // 后代选择器：从右往左，看祖先链上能否依次满足前面的复合选择器。
    let ancestor = candidate.parentNode;
    let matched = true;
    for (let i = compounds.length - 2; i >= 0; i -= 1) {
      const wanted = compounds[i]?.[0];
      let found = false;
      while (ancestor !== null) {
        if (wanted !== undefined && compoundMatches(ancestor, wanted)) {
          found = true;
          ancestor = ancestor.parentNode;
          break;
        }
        ancestor = ancestor.parentNode;
      }
      if (!found) {
        matched = false;
        break;
      }
    }
    if (matched) return candidate;
  }
  return null;
}

/** 收集全部匹配的后代（含自身），按文档顺序；匹配规则与 `querySelectorFrom` 同一份。 */
function queryAllFrom(root: MiniNode, selector: string): MiniNode[] {
  const compounds = parseSelector(selector);
  const last = compounds[compounds.length - 1]?.[0];
  if (last === undefined) return [];

  const out: MiniNode[] = [];
  const visit = (node: MiniNode): void => {
    if (compoundMatches(node, last) && ancestorChainMatches(node, compounds)) out.push(node);
    for (const child of node.children) visit(child);
  };
  visit(root);
  return out;
}

/** 从右往左校验后代组合里剩下的祖先段是否沿祖先链依次满足。 */
function ancestorChainMatches(candidate: MiniNode, compounds: Compound[][]): boolean {
  let ancestor = candidate.parentNode;
  for (let i = compounds.length - 2; i >= 0; i -= 1) {
    const wanted = compounds[i]?.[0];
    let found = false;
    while (ancestor !== null) {
      if (wanted !== undefined && compoundMatches(ancestor, wanted)) {
        found = true;
        ancestor = ancestor.parentNode;
        break;
      }
      ancestor = ancestor.parentNode;
    }
    if (!found) return false;
  }
  return true;
}

/* ------------------------------------------------------------------ */
/* 三、HTML 解析（只针对「显式闭合、属性带引号、无实体」的模板）          */
/* ------------------------------------------------------------------ */

/** void 元素：不等待闭合标签。 */
const VOID_TAGS = new Set(['meta', 'link', 'br', 'img', 'input', 'hr', 'area', 'base', 'col', 'embed', 'source', 'track', 'wbr']);

const ATTR_RE = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;

/**
 * 把一段 HTML 解析成节点数组。
 *
 * 限制（与文件头一致）：不处理实体引用（`&amp;` 会原样保留），不实现隐含标签补全。
 * 被测的两份 HTML 都不含实体、标签全部显式闭合或属 void，所以这里足够。
 */
export function parseFragment(html: string): MiniNode[] {
  const root = new MiniNode('#fragment');
  const stack: MiniNode[] = [root];
  const token = /<!--[\s\S]*?-->|<\/([a-zA-Z][a-zA-Z0-9-]*)\s*>|<([a-zA-Z][a-zA-Z0-9-]*)((?:"[^"]*"|'[^']*'|[^>"'])*?)(\/?)>/g;

  let lastIndex = 0;
  let m: RegExpExecArray | null;
  const pushText = (text: string): void => {
    if (text === '') return;
    const top = stack[stack.length - 1];
    if (top !== undefined) top.appendChild(new MiniNode('#text', text));
  };

  while ((m = token.exec(html)) !== null) {
    pushText(html.slice(lastIndex, m.index));
    lastIndex = m.index + m[0].length;

    const [whole, closeTag, openTag, rawAttrs, selfClosing] = m;
    if (whole.startsWith('<!--')) continue;

    if (closeTag !== undefined) {
      // 找到同名元素并弹栈；找不到就忽略（模板里不会出现错配）。
      for (let i = stack.length - 1; i > 0; i -= 1) {
        const node = stack[i];
        if (node !== undefined && node.tagName === closeTag.toUpperCase()) {
          stack.length = i;
          break;
        }
      }
      continue;
    }

    if (openTag === undefined) continue;
    const element = new MiniNode(openTag.toUpperCase());
    ATTR_RE.lastIndex = 0;
    let attr: RegExpExecArray | null;
    while ((attr = ATTR_RE.exec(rawAttrs ?? '')) !== null) {
      const name = attr[1];
      if (name === undefined) continue;
      const value = attr[2] ?? attr[3] ?? attr[4] ?? '';
      element.setAttribute(name, value);
    }
    const top = stack[stack.length - 1];
    if (top !== undefined) top.appendChild(element);
    if (VOID_TAGS.has(openTag.toLowerCase()) || selfClosing === '/') continue;
    stack.push(element);
  }
  pushText(html.slice(lastIndex));
  return root.childNodes;
}

/** 解析整份文档，返回 `#document` 节点（含 `documentElement` / `head` / `body`）。 */
export function parseDocument(html: string): MiniNode {
  const doc = new MiniNode('#document');
  // 与 `innerHTML` 的 setter 同一理由：先复制再 append，避免遍历中被 splice。
  for (const child of [...parseFragment(html)]) doc.appendChild(child);
  return doc;
}

/* ------------------------------------------------------------------ */
/* 四、webview 运行环境                                                */
/* ------------------------------------------------------------------ */

/** 出站消息（webview → 扩展侧）。字段与 `PanelInboundMessage` 对应。 */
export interface OutboundMessage {
  type: string;
  [key: string]: unknown;
}

/** 模拟出来的 `document` / `window` / `acquireVsCodeApi` 三件套。 */
export interface WebviewEnv {
  /** 解析自 `panel.ts` 真实生成的 HTML。 */
  document: MiniNode;
  /** 事件总线 + `matchMedia`（`panel.js` 对 `window` 的全部用法）。 */
  window: MiniNode;
  /** webview 发出的全部消息（按顺序、深拷贝）。 */
  posted: OutboundMessage[];
  /** 注入进 `vm` 沙箱的全局表（含 `document` / `window` / `acquireVsCodeApi`）。 */
  globals: Record<string, unknown>;
  /** 改面板宽度，影响 `matchMedia('(max-width: Npx)')` 的结果。 */
  setWidth(px: number): void;
  /** 当前宽度。 */
  width(): number;
}

/**
 * 构造一个 webview 环境。
 *
 * `document` 由 `panel.ts` 真实生成的 HTML 解析而来（`renderHtml` 的产物，测试里由
 * 一个假 `Webview` 生成）；`window` 只是事件总线 + `matchMedia`。
 */
export function createWebviewEnv(html: string): WebviewEnv {
  const document = parseDocument(html);
  document.readyState = 'complete';
  // 面板脚本用到 `document.createElement` 与 `document.getElementById`；真实 DOM 里
  // 它们是 Document 的方法，这里挂在文档节点上即可（脚本只把 `document` 当对象用）。
  document.createElement = (tag: string): MiniNode => new MiniNode(tag.toUpperCase());
  document.getElementById = (id: string): MiniNode | null => document.querySelector(`#${id}`);

  let width = 400;
  const window = new MiniNode('#window');

  const posted: OutboundMessage[] = [];
  let acquired = 0;
  const vscodeApi = {
    postMessage(message: OutboundMessage): void {
      // 深拷贝：扩展侧拿到的本来就是结构化克隆，这里也让测试后续改 state 不影响已收到的消息。
      posted.push(JSON.parse(JSON.stringify(message)) as OutboundMessage);
    },
  };

  window.matchMedia = (query: string): { matches: boolean; addEventListener(): void; addListener(): void } => {
    const max = /max-width:\s*(\d+)px/.exec(query);
    const min = /min-width:\s*(\d+)px/.exec(query);
    const maxOk = max === null ? true : width <= Number(max[1]);
    const minOk = min === null ? true : width >= Number(min[1]);
    return { matches: maxOk && minOk, addEventListener() {}, addListener() {} };
  };

  const globals: Record<string, unknown> = {
    document,
    window,
    // 真实 webview 有 `setTimeout` / `clearTimeout`，面板的防抖（`PROPOSE_DEBOUNCE_MS`）
    // 依赖它们。这里给 Node 的真实现，而不是假的时钟：防抖窗口只有 200ms，测试直接
    // 等窗口过去比维护一套假时钟更贴近真实行为，也不会掩盖「定时器没清掉」这类泄漏。
    setTimeout,
    clearTimeout,
    // 真实宿主里 `acquireVsCodeApi` 是 window 上的全局函数，且只允许调用一次。
    acquireVsCodeApi: () => {
      acquired += 1;
      if (acquired > 1) throw new Error('acquireVsCodeApi 只能调用一次');
      return vscodeApi;
    },
  };

  return {
    document,
    window,
    posted,
    globals,
    setWidth(px: number) {
      width = px;
    },
    width: () => width,
  };
}

/* ------------------------------------------------------------------ */
/* 五、在沙箱里执行 `media/panel.js`                                   */
/* ------------------------------------------------------------------ */

/**
 * 一份**与 `PanelState` 同形**的默认状态：四层全骨架、无符号。
 *
 * 与 `src/core/panel-model.ts` 的 `initialState()` 字段逐一对应，但**不 import 它**：
 * webview 侧本来就不 import TS（`panel.js` 文件头写明「webview 不能 import TS」），
 * 执行测试要喂的正是 webview 实际会收到的 JSON 形状，手抄在这里反而更贴近线上一跳。
 * 形状漂移由 `panel-execution.test.ts` 的「默认状态与 initialState 一致」用例兜住。
 */
export function emptyPanelState(): Record<string, unknown> {
  return {
    pinned: false,
    symbol: null,
    layers: {
      L0: { kind: 'skeleton' },
      L1: { kind: 'skeleton' },
      L2: { kind: 'skeleton' },
      L3: { kind: 'skeleton' },
    },
    turns: [],
    archived: [],
    presets: [],
    busy: false,
    busyElapsedMs: 0,
    // 与 `initialState()` 的默认值同口径：侧栏 + L1（形状漂移由 panel-execution
    // 的「默认状态与 initialState 一致」用例兜住）。
    mode: 'sidebar',
    activeLevel: 'L1',
  };
}

/** 执行结果：出站消息、脚本内未捕获异常的文本（有则测试必须失败）。 */
export interface ExecutedPanel {
  env: WebviewEnv;
  /** 投递一条扩展侧 → webview 的消息（异步分发，需 await 一次微任务）。 */
  post(message: unknown): Promise<void>;
  /** 已收到的全部出站消息。 */
  posted: OutboundMessage[];
  /** 深拷贝一份当前 DOM 的文本，便于整页断言。 */
  pageText(): string;
}

/**
 * 在 `node:vm` 沙箱里执行面板脚本。
 *
 * 沙箱只给 `document` / `window` / `acquireVsCodeApi` / `setTimeout` / `clearTimeout`
 * （外加 `console` 便于排错），这与 webview 的区别在于：真实 webview 还给了完整的
 * 浏览器 API，而本测试刻意让脚本在**只拥有它实际用到的 API** 的沙箱里跑——一旦脚本
 * 开始依赖沙箱没有的东西，测试会立刻炸出来（这也是保真度边界的一部分：它抓「脚本
 * 用了不存在的东西」比抓
 * 「浏览器行为细节」更准）。
 */
export function executePanel(script: string, env: WebviewEnv): ExecutedPanel {
  const sandbox = { ...env.globals, console };
  VM.createContext(sandbox);
  // 直接 `runInContext` 而不起独立文件名：脚本是自执行 IIFE，执行完即完成初始化。
  VM.runInContext(script, sandbox, { filename: 'media/panel.js' });

  const tick = async (): Promise<void> => {
    await new Promise<void>((resolve) => setImmediate(resolve));
  };

  return {
    env,
    async post(message: unknown): Promise<void> {
      // 真实 webview 的 `message` 事件由宿主异步投递；这里同口径，一次 setImmediate。
      env.window.dispatchEvent({ type: 'message', data: message } as unknown as MiniEvent);
      await tick();
    },
    posted: env.posted,
    pageText(): string {
      return env.document.textContent;
    },
  };
}
