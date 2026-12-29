import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { formatCode } from '../src/vendor/excl/format.ts';
import {
  FORMAT_CONFIG_FILENAME,
  parseFormatConfig,
  resolveFormatOptions,
} from '../src/vendor/excl/formatConfig.ts';

test('vendored formatter formats EXCL and XCL with indentSize/printWidth', () => {
  const excl = 'f = fn(a:number {\nprint("hi" $a)\n})\n';
  assert.equal(
    formatCode(excl, 'excl').text,
    'f=fn(a:number {\n    print("hi" $a)\n})\n',
  );
  assert.equal(
    formatCode(excl, 'excl', { indentSize: 2, printWidth: 100 }).text,
    'f=fn(a:number {\n  print("hi" $a)\n})\n',
  );
  const xcl = 'lr( me   you ) line() me air';
  assert.equal(formatCode(xcl, 'xcl').text, 'lr(me you) line()\nme air\n');
  assert.equal(
    formatCode(xcl, 'xcl', { printWidth: 0 }).text,
    'lr(me you) line()\nme air\n',
  );
});

test('vendored format config uses .exclfmt.json with only indentSize/printWidth', () => {
  assert.deepEqual(parseFormatConfig('{"indentSize":2,"printWidth":60}', 'x'), {
    indentSize: 2,
    printWidth: 60,
  });
  assert.throws(() => parseFormatConfig('{"useTabs":true}', 'x'), /未知配置项 "useTabs"/);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vscode-fmt-cfg-'));
  try {
    const configPath = path.join(dir, FORMAT_CONFIG_FILENAME);
    fs.writeFileSync(configPath, '{"indentSize":2}', 'utf8');
    const nested = path.join(dir, 'a', 'b');
    fs.mkdirSync(nested, { recursive: true });
    const resolved = resolveFormatOptions(nested);
    assert.equal(resolved.configPath, configPath);
    assert.deepEqual(resolved.options, { indentSize: 2 });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
