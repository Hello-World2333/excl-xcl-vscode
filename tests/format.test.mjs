import test from 'node:test';
import assert from 'node:assert/strict';
import { formatCode } from '../src/vendor/excl/format.ts';

test('vendored formatter formats EXCL and XCL with configurable options', () => {
  const excl = 'f = fn(a:number {\nprint("hi" $a)\n})\n';
  assert.equal(
    formatCode(excl, 'excl').text,
    'f=fn(a:number {\n    print("hi" $a)\n})\n',
  );
  assert.equal(
    formatCode(excl, 'excl', { indentSize: 2, spaceInsideBraces: false, finalNewline: false }).text,
    'f=fn(a:number {\n  print("hi" $a)\n})',
  );
  const xcl = 'lr( me   you ) line() me air';
  assert.equal(formatCode(xcl, 'xcl').text, 'lr(me you) line()\nme air\n');
  assert.equal(formatCode(xcl, 'xcl', { printWidth: 0, finalNewline: false }).text, 'lr(me you) line()\nme air');
});
