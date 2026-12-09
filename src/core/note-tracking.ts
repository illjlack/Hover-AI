/** Lines are one based; optional columns use VS Code's zero based UTF-16, end-exclusive range. */
export interface TrackedAnchor {
  uri: string;
  startLine: number;
  endLine: number;
  code: string;
  startCharacter?: number;
  endCharacter?: number;
}

export interface TrackedAnchorResult {
  anchor: TrackedAnchor;
  status: 'attached' | 'detached';
  message?: string;
}

interface Source {
  raw: string;
  text: string;
  lines: string[];
  starts: number[];
  rawStarts: number[];
  tokens: string[];
  tokenStarts: number[];
}
interface Span { start: number; end: number }
interface Change { start: number; end: number; nextStart: number; nextEnd: number }
interface Comparison { before: string; after: string; previous: Source; next: Source; changes: Change[] | undefined }

// Stores only one pair. A document synchronization can track many notes without repeating Myers.
let recentComparison: Comparison | undefined;

// A bounded Myers trace keeps unrelated/newly generated files from blocking the extension host.
const MAX_TEXT_LENGTH = 8_000_000;
const MAX_LINES = 120_000;
const MAX_TRACE_CELLS = 100_000;
const MAX_DIFF_WORK = 2_000_000;

function sourceOf(raw: string): Source {
  const text = raw.replace(/\r\n/g, '\n');
  const lines = text.split('\n');
  const starts = [0];
  const rawStarts = [0];
  for (let index = 0; index < text.length; index++) if (text[index] === '\n') starts.push(index + 1);
  for (let index = 0; index < raw.length; index++) if (raw[index] === '\n') rawStarts.push(index + 1);
  // Include delimiters so adding/removing the final newline is an actual edit as well.
  const tokens = text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const tokenStarts = [0];
  for (const token of tokens) tokenStarts.push(tokenStarts[tokenStarts.length - 1]! + token.length);
  return { raw, text, lines, starts, rawStarts, tokens, tokenStarts };
}

function normalized(code: string): string { return code.replace(/\r\n/g, '\n'); }

function valid(anchor: TrackedAnchor): boolean {
  return typeof anchor.uri === 'string' && anchor.uri !== '' && typeof anchor.code === 'string' && anchor.code.trim() !== ''
    && Number.isSafeInteger(anchor.startLine) && anchor.startLine > 0
    && Number.isSafeInteger(anchor.endLine) && anchor.endLine >= anchor.startLine
    && [anchor.startCharacter, anchor.endCharacter].every((column) => column === undefined || (Number.isSafeInteger(column) && column >= 0));
}

function positionedRange(anchor: TrackedAnchor, source: Source): Span | undefined {
  const startLine = anchor.startLine - 1;
  const endLine = anchor.endLine - 1;
  const startText = source.lines[startLine];
  const endText = source.lines[endLine];
  if (startText === undefined || endText === undefined) return undefined;
  const startColumn = anchor.startCharacter ?? 0;
  const endColumn = anchor.endCharacter ?? endText.length;
  if (startColumn > startText.length || endColumn > endText.length) return undefined;
  const span = { start: source.starts[startLine]! + startColumn, end: source.starts[endLine]! + endColumn };
  if (span.end > span.start && source.text.slice(span.start, span.end) === normalized(anchor.code)) return span;
  if (anchor.startCharacter === undefined && anchor.endCharacter === undefined) {
    const candidates = occurrences(anchor, source, span);
    if (candidates.length === 1) return candidates[0];
  }
  return undefined;
}

/** v1 recorded partial selections without columns; infer them only from unambiguous, token-bounded text. */
function occurrences(anchor: TrackedAnchor, source: Source, within?: Span): Span[] {
  const code = normalized(anchor.code);
  const legacy = anchor.startCharacter === undefined && anchor.endCharacter === undefined;
  const found: Span[] = [];
  let from = within?.start ?? 0;
  const limit = within?.end ?? source.text.length;
  const identifier = /[\p{L}\p{N}\p{M}_$]/u;
  const beginsIdentifier = (text: string) => identifier.test(Array.from(text.slice(0, 2))[0] ?? '');
  const endsIdentifier = (text: string) => identifier.test(Array.from(text.slice(-2)).at(-1) ?? '');
  while (from <= limit) {
    const start = source.text.indexOf(code, from);
    if (start < 0) break;
    const end = start + code.length;
    if (end > limit) break;
    const identifierPrefix = beginsIdentifier(code) && endsIdentifier(source.text.slice(Math.max(0, start - 2), start));
    const identifierSuffix = endsIdentifier(code) && beginsIdentifier(source.text.slice(end, end + 2));
    if (!legacy || (!identifierPrefix && !identifierSuffix)) {
      found.push({ start, end });
      if (found.length === 2) break;
    }
    from = start + 1;
  }
  return found;
}

function lineOf(source: Source, offset: number): number {
  let low = 0;
  let high = source.starts.length;
  while (low + 1 < high) {
    const middle = (low + high) >>> 1;
    if (source.starts[middle]! <= offset) low = middle;
    else high = middle;
  }
  return low;
}

function attached(original: TrackedAnchor, source: Source, range: Span): TrackedAnchorResult {
  const first = lineOf(source, range.start);
  const last = lineOf(source, range.end);
  const startCharacter = range.start - source.starts[first]!;
  const endCharacter = range.end - source.starts[last]!;
  const code = source.raw.slice(source.rawStarts[first]! + startCharacter, source.rawStarts[last]! + endCharacter);
  const anchor: TrackedAnchor = { ...original, startLine: first + 1, endLine: last + 1, code };
  // Preserve exact boundaries when an edit makes an originally whole-line range partial.
  if (original.startCharacter !== undefined || original.endCharacter !== undefined
    || startCharacter !== 0 || endCharacter !== source.lines[last]!.length) {
    anchor.startCharacter = startCharacter;
    anchor.endCharacter = endCharacter;
  }
  return { anchor, status: 'attached' };
}

function detached(anchor: TrackedAnchor, message: string): TrackedAnchorResult {
  return { anchor: { ...anchor }, status: 'detached', message };
}

/** Matched line pairs from a bounded shortest edit script. No quadratic LCS matrix. */
function matchingLines(before: Source, after: Source): [number, number][] | undefined {
  const left = before.tokens;
  const right = after.tokens;
  if (before.text.length + after.text.length > MAX_TEXT_LENGTH || left.length + right.length > MAX_LINES) return undefined;
  let prefix = 0;
  while (prefix < left.length && prefix < right.length && left[prefix] === right[prefix]) prefix++;
  let suffix = 0;
  while (suffix < left.length - prefix && suffix < right.length - prefix
    && left[left.length - suffix - 1] === right[right.length - suffix - 1]) suffix++;
  const n = left.length - prefix - suffix;
  const m = right.length - prefix - suffix;
  const matches: [number, number][] = [];
  for (let index = 0; index < prefix; index++) matches.push([index, index]);
  if (n && m) {
    const trace: Map<number, number>[] = [];
    const v = new Map<number, number>([[1, 0]]);
    let work = 0;
    let cells = 0;
    let distance: number | undefined;
    search: for (let d = 0; d <= n + m; d++) {
      cells += v.size;
      if (cells > MAX_TRACE_CELLS) return undefined;
      trace.push(new Map(v));
      for (let k = -d; k <= d; k += 2) {
        if (++work > MAX_DIFF_WORK) return undefined;
        let x = k === -d || (k !== d && (v.get(k - 1) ?? -Infinity) < (v.get(k + 1) ?? -Infinity))
          ? v.get(k + 1) ?? 0 : (v.get(k - 1) ?? 0) + 1;
        let y = x - k;
        while (x < n && y < m && left[prefix + x] === right[prefix + y]) {
          if (++work > MAX_DIFF_WORK) return undefined;
          x++; y++;
        }
        v.set(k, x);
        if (x >= n && y >= m) { distance = d; break search; }
      }
    }
    if (distance === undefined) return undefined;
    let x = n;
    let y = m;
    const reverse: [number, number][] = [];
    for (let d = distance; d > 0; d--) {
      const previous = trace[d]!;
      const k = x - y;
      const previousK = k === -d || (k !== d && (previous.get(k - 1) ?? -Infinity) < (previous.get(k + 1) ?? -Infinity))
        ? k + 1 : k - 1;
      const previousX = previous.get(previousK) ?? 0;
      const previousY = previousX - previousK;
      while (x > previousX && y > previousY) { reverse.push([prefix + --x, prefix + --y]); }
      x = previousX;
      y = previousY;
    }
    while (x > 0 && y > 0) reverse.push([prefix + --x, prefix + --y]);
    matches.push(...reverse.reverse());
  }
  for (let index = 0; index < suffix; index++) matches.push([left.length - suffix + index, right.length - suffix + index]);
  return matches;
}

/** Refine each changed line hunk to its smallest character replacement. */
function changesOf(before: Source, after: Source, matches: [number, number][]): Change[] {
  const changes: Change[] = [];
  let oldLine = 0;
  let newLine = 0;
  for (const [oldMatch, newMatch] of [...matches, [before.tokens.length, after.tokens.length] as [number, number]]) {
    let start = before.tokenStarts[oldLine]!;
    let end = before.tokenStarts[oldMatch]!;
    let nextStart = after.tokenStarts[newLine]!;
    let nextEnd = after.tokenStarts[newMatch]!;
    while (start < end && nextStart < nextEnd && before.text[start] === after.text[nextStart]) { start++; nextStart++; }
    while (end > start && nextEnd > nextStart && before.text[end - 1] === after.text[nextEnd - 1]) { end--; nextEnd--; }
    if (start !== end || nextStart !== nextEnd) changes.push({ start, end, nextStart, nextEnd });
    oldLine = oldMatch + 1;
    newLine = newMatch + 1;
  }
  return changes;
}

function comparisonOf(before: string, after: string): Comparison {
  if (recentComparison?.before === before && recentComparison.after === after) return recentComparison;
  const previous = sourceOf(before);
  const next = sourceOf(after);
  const matches = previous.text === next.text ? [] : matchingLines(previous, next);
  const changes = previous.text === next.text ? [] : matches === undefined ? undefined : changesOf(previous, next, matches);
  recentComparison = { before, after, previous, next, changes };
  return recentComparison;
}

function mapBoundary(offset: number, changes: Change[], edge: 'start' | 'end'): number {
  let shift = 0;
  for (const change of changes) {
    if (offset < change.start) break;
    if (change.start === change.end && offset === change.start) {
      return edge === 'start' ? change.nextEnd : change.nextStart;
    }
    if (offset >= change.end) {
      shift = change.nextEnd - change.end;
      continue;
    }
    if (offset === change.start) return change.nextStart;
    return edge === 'start' ? change.nextStart : change.nextEnd;
  }
  return offset + shift;
}

function touches(start: number, end: number, changes: Change[]): boolean {
  return changes.some((change) => change.start === change.end
    ? change.start > start && change.start < end : change.start < end && change.end > start);
}

// A shared brace/newline/declaration keyword alone is not evidence that a replaced block is still the same code.
const COMMON_WORDS = new Set('const let var int long short float double void bool char auto class struct return if else for while do switch case break continue public private protected static function async await import export namespace using new delete true false null nullptr'.split(' '));

function hasStableToken(text: string, range: Span, changes: Change[]): boolean {
  const fragment = text.slice(range.start, range.end);
  for (const match of fragment.matchAll(/[\p{L}_][\p{L}\p{N}_]*|\p{N}+/gu)) {
    if (COMMON_WORDS.has(match[0])) continue;
    const start = range.start + match.index;
    if (!touches(start, start + match[0].length, changes)) return true;
  }
  return false;
}

function stableContext(anchor: TrackedAnchor, before: Source, range: Span, changes: Change[]): boolean {
  if (hasStableToken(before.text, range, changes)) return true;
  const first = lineOf(before, range.start);
  const last = lineOf(before, range.end);
  if (anchor.startCharacter === undefined && anchor.endCharacter === undefined
    && range.start === before.starts[first] && range.end === before.starts[last]! + before.lines[last]!.length) return false;
  return hasStableToken(before.text, { start: before.starts[first]!, end: range.start }, changes)
    || hasStableToken(before.text, { start: range.end, end: before.starts[last]! + before.lines[last]!.length }, changes);
}

/**
 * Track textual identity through local edits or a newer commit. Uncertain/deleted anchors keep their
 * original data with detached status; callers must not display them as notes for an unrelated range.
 */
export function trackAnchor(anchor: TrackedAnchor, before: string | undefined, after: string): TrackedAnchorResult {
  if (!valid(anchor)) return detached(anchor, '笔记位置无效，已保留原记录。');
  const comparison = before === undefined ? undefined : comparisonOf(before, after);
  const next = comparison?.next ?? sourceOf(after);
  if (before === undefined) {
    const original = positionedRange(anchor, next);
    if (original) return attached(anchor, next, original);
    const candidates = occurrences(anchor, next);
    return candidates.length === 1 ? attached(anchor, next, candidates[0]!)
      : detached(anchor, candidates.length ? '相同代码存在多处，无法确认笔记位置。' : '原代码已不存在，笔记暂未关联。');
  }
  const previous = comparison!.previous;
  const oldCandidates = occurrences(anchor, previous);
  const oldRange = positionedRange(anchor, previous) ?? (oldCandidates.length === 1 ? oldCandidates[0] : undefined);
  const newCandidates = occurrences(anchor, next);
  if (oldRange === undefined) {
    // A previously detached anchor can recover on undo only when its exact text is unambiguous.
    return newCandidates.length === 1 ? attached(anchor, next, newCandidates[0]!)
      : detached(anchor, '保存的源码快照与笔记位置不一致，无法确认新的位置。');
  }
  if (previous.text === next.text) return attached(anchor, next, oldRange);
  const changes = comparison!.changes;
  if (changes === undefined) {
    return oldCandidates.length === 1 && newCandidates.length === 1 ? attached(anchor, next, newCandidates[0]!)
      : detached(anchor, '源码变化过大，无法安全跟踪笔记；原记录已保留。');
  }
  const moved: Span = { start: mapBoundary(oldRange.start, changes, 'start'), end: mapBoundary(oldRange.end, changes, 'end') };
  const code = next.text.slice(moved.start, moved.end);
  // Prefer the diff position for duplicates. Unique exact code relocation is reserved for unique originals.
  if (moved.end > moved.start && code === normalized(anchor.code)) return attached(anchor, next, moved);
  if (oldCandidates.length === 1 && newCandidates.length === 1) return attached(anchor, next, newCandidates[0]!);
  if (moved.end <= moved.start || code.trim() === '') return detached(anchor, '原代码已删除，笔记暂未关联。');
  if (!stableContext(anchor, previous, oldRange, changes)) return detached(anchor, '原代码已被替换，无法确认笔记仍适用于此处。');
  return attached(anchor, next, moved);
}
