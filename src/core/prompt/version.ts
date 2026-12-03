/**
 * prompt / 项目简报 / 术语表的版本号。
 *
 * 三个独立的版本号（`02` §2.7），各自进 `content_key` 的不同段，作用面不同：
 * - `PROMPT_VERSIONS`：**每层一个**。改某层 prompt 文本时必须给该层的值 +1。
 *   分层的理由是迭代成本：doc 01 §7 的流程是"改一层、跑评估集"，全局一个号会让
 *   改 L0 时把已经预热好的 L1 全部作废（L1 是预热成本最高的一层）。
 * - `PROJECT_CTX_VERSION`：项目简报（`01` §2.0）或模块角色映射变更时 +1，影响全部层。
 * - `glossaryVersion()`：术语表内容哈希派生，**不手填**。理由见函数注释。
 *
 * 版本号必须真的出现在 key 里（`02` §2.7 末段）：这样回滚 prompt 版本时旧缓存
 * 仍然命中，而不是"删掉重生成"。
 */

import { createHash } from 'node:crypto';

import type { GlossaryEntry } from './glossary.ts';

/**
 * 各层 prompt 版本。**改 prompt 文本时必须 +1**（`02` §2.7），否则已预热的
 * 缓存会继续用旧 key 命中，用户看到的仍是旧 prompt 生成的内容。
 *
 * 首次落地取 1（不是 0）：0 留给"没有版本概念"的历史数据，便于区分。
 */
export const PROMPT_VERSIONS: Readonly<Record<'L0' | 'L1' | 'L2' | 'L3', number>> = Object.freeze({
  L0: 2,
  // 3：L1 的【材料】在签名之后可以多出「定义位置：path:line」+ 一行源码（宿主查到
  // 定义且校验通过时才有）。模板本身没改，但同一符号在 clangd 就绪前后会渲染出不同的
  // user 段，而 `content_key` 不含「有没有定义位置」。不升版本会让旧 key 继续命中
  // 「没有定义位置」的旧内容，正是本文件开头说的那类静默旧答案。
  L1: 3,
  L2: 1,
  L3: 1,
});

/**
 * 项目简报版本。简报文本（`01` §2.0 的「【项目背景（稳定事实，不必质疑）】」段）
 * 或模块角色映射表变更时 +1（`02` §2.7）。
 *
 * 首次落地取 1，理由同 `PROMPT_VERSIONS`。
 */
export const PROJECT_CTX_VERSION = 1;

/**
 * 叠加了「本文件所属模块的一句话角色」的 `project_ctx_version`。
 *
 * 为什么不能只改 prompt、不动 key：`{{module_role}}` 会进入 L0/L1 的 user 段，而它的
 * 值来自项目地图（扫描完成前为空、扫描完成后有值）。若版本号不变，地图就绪前后生成的
 * 内容会落在同一个 `content_key` 上——先写进缓存的那一份（通常是没有模块角色的）
 * 会一直被命中，用户升级到「有模块角色」的状态后仍看到旧答案，且没有任何报错。
 * 这与 `prompt/version.ts` 文件头说的「模块角色映射变更时 +1」是同一条纪律，只是这里
 * 的映射不再是一张手写表，而是按仓库扫出来的，变化点必须自动进 key。
 *
 * 口径与 {@link glossaryVersion} 一致：对稳定输入取 sha256、取前 4 字节按大端读成整数。
 * 角色为空时原样返回 `base`，于是「没有地图」的工作区 key 与引入本函数之前逐字节相同。
 */
export function projectCtxVersionWith(base: number, moduleRole: string | null | undefined): number {
  if (moduleRole === null || moduleRole === undefined || moduleRole === '') return base;
  const digest = createHash('sha256')
    .update(`${base}\u0000${moduleRole}`, 'utf8')
    .digest();
  return digest.readUInt32BE(0);
}

/**
 * 术语表版本：由内容哈希派生，**不手填**。
 *
 * 为什么派生而不是人工维护一个整数：
 * 1. 手填会忘。术语表由 lint + 人工共同维护（`01` §3.2 / §3.4），改一条
 *    `one_line` 却忘了改版本号，缓存就会给出按旧术语解释的内容，而这种错误
 *    没有任何报错，只能靠用户发现答案里用了已经改掉的措辞。
 * 2. 同内容必然同版本。派生值只取决于条目内容本身，两台机器、两次启动算出的
 *    版本一致，可以直接进 `content_key`（`02` §2.2 第 9 段）。
 *
 * 口径：对**稳定序列化**后的内容取 sha256，取前 4 字节按大端读成整数
 * （0–4294967295，落 SQLite 的 INTEGER 列绰绰有余）。
 *
 * 稳定序列化的做法：按条目的 13 个字段固定顺序拼，字段间用 `\u0000`、条目间用
 * `\u0001` 分隔。不用 `JSON.stringify(entry)`，因为对象键序在类型层面不保证、
 * 且新增字段时序列化结果会静默变化——那样版本号会随代码重构漂移，等于把
 * "内容变了"和"字段顺序变了"混为一谈。
 *
 * 条目顺序参与哈希：顺序变化会让 `{{glossary_block}}` 的拼装输入变化，
 * 是真实的内容变更，应当视为换了版本。
 */
export function glossaryVersion(glossary: GlossaryEntry[]): number {
  const canonical = glossary
    .map((entry) =>
      [
        entry.id,
        entry.term,
        entry.aliases.join('\u0000'),
        entry.kind,
        String(entry.first_layer),
        entry.one_line,
        entry.analogy,
        entry.detail,
        entry.forbidden_in_one_line.join('\u0000'),
        entry.related.join('\u0000'),
        entry.source_refs.join('\u0000'),
        entry.verified,
        String(entry.version),
      ].join('\u0000'),
    )
    .join('\u0001');

  const digest = createHash('sha256').update(canonical, 'utf8').digest();
  // 取前 4 字节（大端）。只用 4 字节是够的：它只用于 key 里区分版本，不承担
  // 防碰撞的安全职责；32 位空间（约 43 亿）对"术语表有几代内容"这个量级绰绰有余。
  return digest.readUInt32BE(0);
}
