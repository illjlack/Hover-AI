/**
 * 「用户怎么说的」→「代码里可能怎么写」：查询词的概念单元。
 *
 * ─────────────────────────────────────────────────────────────────────────
 * 为什么需要这一层
 * ─────────────────────────────────────────────────────────────────────────
 * 符号候选（`symbols.ts`）要解决的问题是「用户说『渲染节点』，代码里写的是
 * `RSRenderNode`」。中文与标识符之间没有任何字面重叠，纯字面匹配永远命中不了：
 * 实测 L2 的 `graphic_2d` 子树（6591 个源文件）上，按 2-gram 打分的前 12 名是
 * `OpListHandle` / `DrawingConfig` / 一堆 samples 里的小类，真正的入口类
 * `RSRenderNode` 一条都进不来。
 *
 * 这一步补的正是那座桥：**中文术语 → 英文词干**。它不是翻译模型，只是一张人工
 * 维护的小词表（与 `core/prompt/glossary.ts` 的定位一致：慢变资产，不由模型自举）。
 * 词表只用于**加分**，不做硬过滤——没命中任何词的符号仍可能因为「文件名 = 类名」
 * 入选。
 *
 * 为什么放在 `core/project/` 而不是塞进 `symbols.ts`：它是纯词法层，可独立单测，
 * 将来项目检索（`search.ts`）也能复用同一套口径，避免两处各写一份中文分词。
 */

/**
 * 中文术语 → 英文词干。
 *
 * 收录原则：
 * - 只收**会在标识符里出现的名词性词干**（render / node / pipeline），不收虚词；
 * - 一个中文词可以映射到多个英文词干（`绘制` → draw / drawing），因为仓库里两种
 *   写法都有；
 * - 词干一律小写，匹配时与 `splitWords` 的输出同口径。
 *
 * 刻意**不**做大而全：这份表是「让最常见的模块名能被找到」，不是词典。漏掉的词
 * 由字面匹配与文件名对齐兜底，代价是少几个候选，而不是给出错候选。
 */
export const TERM_STEMS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  // ---- 图形 / 渲染 ----
  渲染: ['render', 'rendering'],
  节点: ['node'],
  管线: ['pipeline'],
  流水线: ['pipeline'],
  绘制: ['draw', 'drawing'],
  绘制命令: ['draw', 'cmd', 'command'],
  图层: ['layer', 'rslayer'],
  表面: ['surface'],
  画布: ['canvas'],
  纹理: ['texture'],
  图元: ['geometry', 'primitive'],
  几何: ['geometry'],
  着色: ['shader', 'color'],
  着色器: ['shader'],
  光栅: ['raster', 'rasterizer'],
  合成: ['composite', 'composition'],
  混合: ['blend'],
  动画: ['animation', 'animator'],
  字体: ['font'],
  字形: ['glyph'],
  文字: ['text'],
  图像: ['image'],
  图片: ['image', 'picture'],
  像素: ['pixel'],
  屏幕: ['screen', 'display'],
  显示: ['display'],
  性能: ['performance', 'perf'],
  帧: ['frame'],
  刷新: ['refresh'],
  同步: ['sync'],
  异步: ['async'],
  缓存: ['cache'],
  内存: ['memory'],
  资源: ['resource'],
  句柄: ['handle'],
  代理: ['proxy'],
  适配: ['adapter'],
  // ---- 系统 / 框架 ----
  线程: ['thread'],
  进程: ['process'],
  任务: ['task'],
  调度: ['scheduler', 'schedule'],
  队列: ['queue'],
  事件: ['event'],
  消息: ['message', 'msg'],
  回调: ['callback'],
  服务: ['service'],
  客户端: ['client'],
  窗口: ['window'],
  管理器: ['manager'],
  组件: ['component'],
  模块: ['module'],
  系统: ['system'],
  框架: ['framework'],
  引擎: ['engine'],
  控制器: ['controller'],
  会话: ['session'],
  配置: ['config', 'configuration'],
  参数: ['param', 'parameter'],
  属性: ['property', 'attr', 'attribute'],
  状态: ['state'],
  生命周期: ['lifecycle'],
  初始化: ['init', 'initialize'],
  启动: ['startup', 'start', 'boot'],
  退出: ['exit', 'shutdown'],
  销毁: ['destroy', 'dispose'],
  创建: ['create', 'creator'],
  注册: ['register'],
  监听: ['listener', 'listen'],
  观察: ['observer', 'observe'],
  订阅: ['subscribe', 'subscriber'],
  发布: ['publish', 'publisher'],
  请求: ['request', 'req'],
  响应: ['response', 'resp'],
  网络: ['network', 'net'],
  连接: ['connection', 'connect'],
  协议: ['protocol'],
  序列化: ['serialize', 'serialization'],
  解析: ['parse', 'parser'],
  编码: ['encode', 'encoder', 'codec'],
  解码: ['decode', 'decoder', 'codec'],
  压缩: ['compress'],
  加密: ['encrypt', 'cipher'],
  权限: ['permission', 'privilege'],
  安全: ['security', 'secure'],
  认证: ['auth', 'authentication'],
  授权: ['authorize', 'authorization'],
  日志: ['log', 'logger'],
  监控: ['monitor'],
  统计: ['stat', 'statistics'],
  测试: ['test'],
  工具: ['util', 'utils', 'tool'],
  接口: ['interface', 'api'],
  数据库: ['database', 'db'],
  存储: ['storage', 'store'],
  文件: ['file'],
  目录: ['dir', 'directory'],
  音频: ['audio'],
  视频: ['video'],
  相机: ['camera'],
  摄像头: ['camera'],
  麦克风: ['microphone', 'mic'],
  输入: ['input'],
  输出: ['output'],
  触摸: ['touch'],
  手势: ['gesture'],
  键盘: ['keyboard', 'key'],
  鼠标: ['mouse'],
  光标: ['cursor'],
  布局: ['layout'],
  测量: ['measure'],
  坐标: ['coordinate', 'coord'],
  变换: ['transform'],
  矩阵: ['matrix'],
  颜色: ['color'],
  圆角: ['radius', 'corner'],
  阴影: ['shadow'],
  模糊: ['blur'],
  特效: ['effect'],
  过渡: ['transition'],
});

/** 虚词与无信息量的查询片段；不参与任何匹配（否则「这块」会匹配到 `Block`）。 */
const STOP_WORDS: ReadonlySet<string> = new Set([
  '这块', '这个', '那个', '这些', '那些', '我们', '你们', '他们', '一下', '看看',
  '从哪', '开始', '为什么', '怎么', '什么', '如何', '请问', '这里', '那里', '哪里',
  '相关', '具体', '实现', '定义', '文件', '代码', '源码', '部分', '内容', '东西',
  '继续', '然后', '还是', '再看', '再看', '看看', '讲讲', '说说',
]);

/** 单字（CJK）不产生单元：`的`、`是` 这类会让所有候选都命中。 */
const MIN_HAN_UNIT = 2;

/** 词表键长（汉字数），用于最长匹配。 */
const MAX_TERM_LEN = Math.max(...Object.keys(TERM_STEMS).map((term) => [...term].length));

/** 是否 CJK 汉字（含扩展 A 与兼容区；与 `symbols.ts` 的取词范围一致）。 */
function isHan(char: string): boolean {
  return /[㐀-鿿豈-﫿]/u.test(char);
}

/**
 * 标识符拆词（`RSRenderNode` → rs / render / node）。
 *
 * 与 `symbols.ts` 的同名函数同实现——放在这里是因为「查询怎么切词」与「符号名
 * 怎么拆词」必须用同一套规则，否则 `RSRenderNode` 与 `render node` 会被当成两个
 * 不相干的东西。
 */
export function splitWords(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/gu, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/gu, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/u)
    .filter((word) => word !== '');
}

/**
 * 一段连续汉字的切分：优先按词表最长匹配，词表外的部分退化为 2-gram。
 *
 * 为什么词表外还要留 2-gram：用户可能说的是词表没收录的中文（`膝盖`）。2-gram
 * 在符号名里几乎不会命中（标识符里没有中文），所以它只可能命中文件路径或摘要——
 * 有收益、无噪声。真正有害的是把 2-gram 当作**主要**评分依据（原实现就是这样，
 * 于是「染节」「点这」把 `OpListHandle` 顶到了第一）。
 */
function segmentHan(run: string): string[] {
  const chars = [...run];
  const out: string[] = [];
  let at = 0;
  while (at < chars.length) {
    let matched = '';
    const limit = Math.min(MAX_TERM_LEN, chars.length - at);
    for (let len = limit; len >= MIN_HAN_UNIT; len -= 1) {
      const candidate = chars.slice(at, at + len).join('');
      if (STOP_WORDS.has(candidate)) { matched = candidate; break; }
      if (TERM_STEMS[candidate] !== undefined) { matched = candidate; break; }
    }
    if (matched === '') {
      // 词表外：推进一个汉字，两两成对（末尾单字丢弃）。
      if (chars[at] !== undefined && chars[at + 1] !== undefined) out.push(`${chars[at]}${chars[at + 1]}`);
      at += 1;
      continue;
    }
    const stems = TERM_STEMS[matched];
    if (stems !== undefined) out.push(...stems);
    at += [...matched].length;
  }
  return out;
}

/**
 * 查询词的概念单元（小写、去重、排序）。
 *
 * 三类来源：
 * 1. 英文/标识符整词（`render_node` → render / node）；
 * 2. 汉字段落经词表映射出的英文词干（`渲染节点` → render / node）；
 * 3. 词表外汉字的 2-gram（兜底，不做主力）。
 *
 * 排序保证确定性：同一查询两次得到完全相同的数组（裁剪与快照都依赖这一点）。
 */
export function intentWords(query: string): string[] {
  const out = new Set<string>();
  // ASCII / 数字段必须**按原始大小写**拆词再转小写：先 `toLowerCase()` 会把
  // `RSRenderNode` 压成 `rsrendernode`，CamelCase 边界就永远找不回来了。
  for (const part of query.split(/[^A-Za-z0-9_]+/u)) {
    if (part === '') continue;
    for (const word of splitWords(part)) {
      if (word.length >= 2) out.add(word);
    }
  }
  const lower = query.toLowerCase();
  // 汉字段：按词表切分，词表外的段落退化为 2-gram。
  for (const run of lower.split(/[^㐀-鿿豈-﫿]+/u)) {
    if (run === '') continue;
    for (const unit of segmentHan(run)) out.add(unit);
  }
  return [...out].sort();
}

/**
 * 「概念核心」词：查询里真正的**主语**，而不是修饰它的形容词。
 *
 * 为什么必须区分：`渲染节点` 与 `RSRenderNode`、`RSSurfaceRenderNode`、
 * `RSCanvasRenderNode` 的词命中完全相同（render + node），于是 12 个候选同分，
 * 谁也没排到前面。但用户的「这块」指的是**节点**这一抽象，`渲染` / `画布` /
 * `表面` 是修饰。实测 L2 上这就是候选缺少区分度的原因。
 *
 * 判据（保守，宁可少标）：
 * - 中文整段以 `节点` / `类` / `基类` / `对象` / `管理器` / `服务` / `模块` 之类的
 *   中心词结尾，且前面还有别的词 → 该中心词是核心；
 * - 英文查询直接给标识符时，取最后一段（`render_node` → node）。
 *
 * 没有识别出核心词时返回空数组，评分退化为原先的「所有词等权」。
 */
const HEAD_NOUNS: readonly string[] = Object.freeze([
  '节点', '基类', '对象', '管理器', '控制器', '服务', '模块', '组件', '系统',
  '引擎', '框架', '接口', '线程', '进程', '任务', '队列', '缓存', '图层', '缓冲区',
]);

export function conceptWords(query: string): string[] {
  const out = new Set<string>();
  for (const run of query.toLowerCase().split(/[^㐀-鿿豈-﫿]+/u)) {
    if (run === '') continue;
    for (const noun of HEAD_NOUNS) {
      // 中心词不需要落在句末：真实问法是「渲染节点这块呢」，中心词后面还挂着
      // 「这块呢」这类虚词。只要中心词前面有实义字（修饰语），它就是核心。
      const at = run.indexOf(noun);
      if (at < MIN_HAN_UNIT) continue;
      const prefix = run.slice(0, at).replace(/[这块个些们们一下看看从哪开始为什么怎么什么如何请问这里那里哪里]/gu, '');
      if ([...prefix].length < MIN_HAN_UNIT) continue;
      const stems = TERM_STEMS[noun];
      if (stems !== undefined) for (const stem of stems) out.add(stem);
    }
  }
  // 纯标识符查询（`render_node` / `RSRenderNode`）：取拆词后的最后一段。
  for (const part of query.split(/[^A-Za-z0-9_]+/u)) {
    if (!/[A-Za-z_]/u.test(part)) continue;
    const words = splitWords(part);
    const last = words[words.length - 1];
    if (words.length >= 2 && last !== undefined) out.add(last);
  }
  return [...out].sort();
}

/**
 * 一个符号名与查询单元的匹配分。
 *
 * - 整词命中 +6（`node` 命中 `RSRenderNode` 的 `node`）；
 * - 前缀命中 +3（`render` 命中 `Renderer` 的 `render`，或反过来）；
 * - 只命中 2 个字符以下的前缀不额外加分，避免 `rs` 命中一切 `RS*`。
 *
 * 抽成函数是为了让 `symbols.ts` 的打分与「文件名预排序」共用同一口径——两处若
 * 各写一份，扫描预算被截断时就会「按 A 的口径挑文件、按 B 的口径打分」。
 */
export function wordMatchScore(
  name: string,
  units: readonly string[],
  concepts: readonly string[] = [],
): number {
  if (units.length === 0) return 0;
  const words = splitWords(name);
  if (words.length === 0) return 0;
  const wordSet = new Set(words);
  const conceptSet = new Set(concepts);
  let score = 0;
  for (const unit of units) {
    const weight = conceptSet.has(unit) ? 2 : 1;
    if (wordSet.has(unit)) {
      score += 6 * weight;
      continue;
    }
    let best = 0;
    for (const word of words) {
      if (unit.length >= 3 && word.startsWith(unit)) best = Math.max(best, 3);
      else if (word.length >= 3 && unit.startsWith(word)) best = Math.max(best, 2);
    }
    score += best * weight;
  }
  return score;
}
