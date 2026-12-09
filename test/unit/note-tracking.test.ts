import assert from 'node:assert/strict';
import test from 'node:test';
import { trackAnchor, type TrackedAnchor } from '../../src/core/note-tracking.ts';

function anchor(code: string, startLine: number, endLine = startLine, columns?: [number, number]): TrackedAnchor {
  return { uri: 'file:///source/test.cpp', code, startLine, endLine,
    ...(columns ? { startCharacter: columns[0], endCharacter: columns[1] } : {}) };
}

test('multiple independent hunks: follows insertions/deletions before and inside a selected block', () => {
  const before = ['old header', 'keep A', 'remove me', 'keep B', 'void Work() {', '  prepare();', '  consume();', '}', 'keep C'].join('\n');
  const original = anchor('void Work() {\n  prepare();\n  consume();\n}', 5, 8);
  const after = ['new header', 'added comment', 'keep A', 'keep B', 'void Work() {', '  prepare();', '  validate();', '  consume();', '}', 'keep C', 'footer'].join('\n');
  const result = trackAnchor(original, before, after);
  assert.equal(result.status, 'attached');
  assert.equal(result.anchor.startLine, 5);
  assert.equal(result.anchor.endLine, 9);
  assert.equal(result.anchor.code, 'void Work() {\n  prepare();\n  validate();\n  consume();\n}');
  assert.equal(original.endLine, 8, 'tracking must not mutate its input');
});

test('deleting and adding lines ahead updates both ends, independent of edits after the range', () => {
  const before = 'obsolete\nremove\nkeep\ntarget();\nlast\n';
  const original = anchor('target();', 4);
  const result = trackAnchor(original, before, 'keep\nadded\ntarget();\nlast\nextra\n');
  assert.equal(result.status, 'attached');
  assert.equal(result.anchor.startLine, 3);
  assert.equal(result.anchor.endLine, 3);
  assert.equal(result.anchor.code, original.code);
});

test('repeated code keeps the diff position instead of selecting its first occurrence', () => {
  const before = 'A\nfoo();\nB\nfoo();\nC';
  const result = trackAnchor(anchor('foo();', 4), before, 'X\nA\nfoo();\nB\nfoo();\nC\nY');
  assert.equal(result.status, 'attached');
  assert.equal(result.anchor.startLine, 5);
});

test('deleting one duplicate never reattaches its note to the remaining unique copy', () => {
  const before = 'A\nfoo();\nB\nfoo();\nC';
  const original = anchor('foo();', 4);
  const result = trackAnchor(original, before, 'A\nfoo();\nB\nC');
  assert.equal(result.status, 'detached');
  assert.deepEqual(result.anchor, original);
});

test('editing one duplicate follows its position rather than jumping to the now unique old text', () => {
  const before = 'A\nfoo(1);\nB\nfoo(1);\nC';
  const result = trackAnchor(anchor('foo(1);', 4), before, 'A\nfoo(1);\nB\nfoo(2);\nC');
  assert.equal(result.status, 'attached');
  assert.equal(result.anchor.startLine, 4);
  assert.equal(result.anchor.code, 'foo(2);');
});

test('unique code relocated as a whole follows its exact text to the new position', () => {
  const before = 'A\nvoid Unique() {\n  run();\n}\nB\nC';
  const code = 'void Unique() {\n  run();\n}';
  const after = 'A\nB\nC\nvoid Unique() {\n  run();\n}';
  const result = trackAnchor(anchor(code, 2, 4), before, after);
  assert.equal(result.status, 'attached');
  assert.equal(result.anchor.startLine, 4);
  assert.equal(result.anchor.endLine, 6);
  assert.equal(result.anchor.code, code);
});

test('whole-range deletion and unrelated whole-file replacement detach instead of binding nearby code', () => {
  const original = anchor('void Unique() {\n  run();\n}', 2, 4);
  assert.equal(trackAnchor(original, 'A\nvoid Unique() {\n  run();\n}\nB', 'A\nB').status, 'detached');
  assert.equal(trackAnchor(anchor('oldCall();', 1), 'oldCall();', 'unrelated();').status, 'detached');
  assert.equal(trackAnchor(anchor('void Alpha() {\n  first();\n}', 1, 3),
    'void Alpha() {\n  first();\n}', 'void Beta() {\n  second();\n}').status, 'detached');
});

test('undo restores a previously tracked range and can recover uniquely reintroduced deleted code', () => {
  const before = 'head\nwork(1);\ntail';
  const original = anchor('work(1);', 2);
  const changed = 'new\nhead\nwork(2);\ntail';
  const first = trackAnchor(original, before, changed);
  assert.equal(first.status, 'attached');
  const restored = trackAnchor(first.anchor, changed, before);
  assert.equal(restored.status, 'attached');
  assert.equal(restored.anchor.startLine, 2);
  assert.equal(restored.anchor.code, original.code);
  const deleted = trackAnchor(original, before, 'head\ntail');
  assert.equal(deleted.status, 'detached');
  assert.equal(trackAnchor(deleted.anchor, 'head\ntail', before).status, 'attached');
});

test('CRLF normalization does not shift columns and returned code preserves the actual line endings', () => {
  const original = anchor('void Work() {\r\n  run();\r\n}', 2, 4);
  const before = 'head\r\nvoid Work() {\r\n  run();\r\n}\r\ntail';
  const after = 'new\r\nhead\r\nvoid Work() {\r\n  run();\r\n}\r\ntail';
  const tracked = trackAnchor(original, before, after);
  assert.equal(tracked.status, 'attached');
  assert.equal(tracked.anchor.startLine, 3);
  assert.equal(tracked.anchor.code, original.code);
  const lf = after.replace(/\r\n/g, '\n');
  assert.equal(trackAnchor(tracked.anchor, after, lf).anchor.code, original.code.replace(/\r\n/g, '\n'));
});

test('partial-line selection follows UTF-16 columns and insertion before its range', () => {
  const before = 'head\n😀 value = foo(1); tail();\nend';
  const original = anchor('foo(1)', 2, 2, [11, 17]);
  const after = 'head\n😀 new value = foo(1); tail();\nend';
  const result = trackAnchor(original, before, after);
  assert.equal(result.status, 'attached');
  assert.equal(result.anchor.startCharacter, 15);
  assert.equal(result.anchor.endCharacter, 21);
  assert.equal(result.anchor.code, 'foo(1)');
});

test('partial token replacement uses stable surrounding code; insertions at boundaries stay outside', () => {
  const original = anchor('1', 1, 1, [12, 13]);
  const before = 'int value = 1;';
  const changed = trackAnchor(original, before, 'int value = 25;');
  assert.equal(changed.status, 'attached');
  assert.equal(changed.anchor.code, '25');
  assert.equal(changed.anchor.startCharacter, 12);
  assert.equal(changed.anchor.endCharacter, 14);
  const target = anchor('foo()', 1, 1, [0, 5]);
  const prefixed = trackAnchor(target, 'foo();', 'prefix(); foo();');
  assert.equal(prefixed.status, 'attached');
  assert.equal(prefixed.anchor.code, 'foo()');
  assert.equal(prefixed.anchor.startCharacter, 10);
});

test('end column zero preserves the trailing newline and excludes the next line body', () => {
  const before = 'head\nfirst();\nsecond();\nexcluded();';
  const original = anchor('first();\nsecond();\n', 2, 4, [0, 0]);
  const after = 'new\nhead\nfirst();\nsecond();\nexcluded();';
  const result = trackAnchor(original, before, after);
  assert.equal(result.status, 'attached');
  assert.equal(result.anchor.startLine, 3);
  assert.equal(result.anchor.endLine, 5);
  assert.equal(result.anchor.endCharacter, 0);
  assert.equal(result.anchor.code, original.code);
});

test('legacy anchors attach at their recorded range or an unambiguous token-bounded text match', () => {
  const original = anchor('work();', 2);
  assert.equal(trackAnchor(original, undefined, 'head\nwork();\nwork();').anchor.startLine, 2);
  assert.equal(trackAnchor(original, undefined, 'new\nhead\nwork();').anchor.startLine, 3);
  assert.equal(trackAnchor(original, undefined, 'work();\nhead\nwork();').status, 'detached');
  assert.equal(trackAnchor(original, undefined, 'head\nprefix_work();').status, 'detached');
});

test('v1 partial selections infer exact columns at the recorded line or after a unique move', () => {
  const original = anchor('value', 1);
  const exact = trackAnchor(original, undefined, 'auto out = value;\n');
  assert.equal(exact.status, 'attached');
  assert.equal(exact.anchor.startLine, 1);
  assert.equal(exact.anchor.startCharacter, 11);
  assert.equal(exact.anchor.endCharacter, 16);
  const moved = trackAnchor(original, undefined, '// inserted\nauto out = value;\n');
  assert.equal(moved.status, 'attached');
  assert.equal(moved.anchor.startLine, 2);
  assert.equal(moved.anchor.startCharacter, 11);
  assert.equal(moved.anchor.code, 'value');
  assert.equal(trackAnchor(original, undefined, 'auto out = value + value;\n').status, 'detached');
  assert.equal(trackAnchor(original, undefined, '// inserted\nvalue + value;\n').status, 'detached');
});

test('v1 column inference respects identifier boundaries, including Unicode and underscore', () => {
  const original = anchor('foo', 1);
  for (const code of ['auto out = prefix_foo;', 'auto out = foo_suffix;', 'auto out = 中foo;', 'auto out = 𠮷foo;']) {
    assert.equal(trackAnchor(original, undefined, code).status, 'detached', code);
  }
  const member = trackAnchor(original, undefined, 'auto out = object.foo;');
  assert.equal(member.status, 'attached');
  assert.equal(member.anchor.startCharacter, 18);
});

test('inferred v1 columns can then follow a local token replacement without consuming surrounding code', () => {
  const original = anchor('value', 1);
  const before = 'auto out = value;\n';
  const result = trackAnchor(original, before, 'auto out = replacement;\n');
  assert.equal(result.status, 'attached');
  assert.equal(result.anchor.startLine, 1);
  assert.equal(result.anchor.startCharacter, 11);
  assert.equal(result.anchor.endCharacter, 22);
  assert.equal(result.anchor.code, 'replacement');
});

test('a mismatched saved snapshot cannot attach stale coordinates to unrelated or ambiguous code', () => {
  const original = anchor('work();', 2);
  const result = trackAnchor(original, 'head\nunrelated();', 'work();\nwork();');
  assert.equal(result.status, 'detached');
  assert.deepEqual(result.anchor, original);
});

test('budget fallback preserves unique exact code and detaches ambiguous repeated code', () => {
  const beforeLines = Array.from({ length: 900 }, (_, i) => `before_${i}();`);
  const afterLines = Array.from({ length: 900 }, (_, i) => `after_${i}();`);
  beforeLines[3] = 'uniqueTarget();'; afterLines[700] = 'uniqueTarget();';
  const unique = trackAnchor(anchor('uniqueTarget();', 4), beforeLines.join('\n'), afterLines.join('\n'));
  assert.equal(unique.status, 'attached');
  assert.equal(unique.anchor.startLine, 701);
  beforeLines[3] = 'repeat();'; beforeLines[8] = 'repeat();';
  afterLines[3] = 'repeat();'; afterLines[8] = 'repeat();';
  assert.equal(trackAnchor(anchor('repeat();', 9), beforeLines.join('\n'), afterLines.join('\n')).status, 'detached');
});

test('adding and removing a final newline keeps an unchanged partial range attached', () => {
  const original = anchor('target()', 1, 1, [0, 8]);
  assert.equal(trackAnchor(original, 'target()', 'target()\n').anchor.code, 'target()');
  assert.equal(trackAnchor(original, 'target()\n', 'target()').anchor.code, 'target()');
});
