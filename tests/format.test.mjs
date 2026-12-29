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

test('vendored formatter formats EXCL and XCL with config options', () => {
  const excl = 'f = fn(a:number {\nprint("hi" $a)\n})\n';
  assert.equal(
    formatCode(excl, 'excl').text,
    'f=fn(a:number {\n    print("hi" $a)\n})\n',
  );
  assert.equal(
    formatCode(excl, 'excl', { indentSize: 2, printWidth: 100 }).text,
    'f=fn(a:number {\n  print("hi" $a)\n})\n',
  );
  assert.equal(
    formatCode(excl, 'excl', { useTabs: true, spaceInsideBraces: false }).text,
    'f=fn(a:number {\n\tprint("hi" $a)\n})\n',
  );
  const xcl = 'lr( me   you ) line() me air';
  assert.equal(formatCode(xcl, 'xcl').text, 'lr(me you) line()\nme air\n');
  assert.equal(
    formatCode(xcl, 'xcl', { printWidth: 0 }).text,
    'lr(me you) line()\nme air\n',
  );
});

test('vendored format config uses .exclfmt.json with all format options', () => {
  assert.deepEqual(
    parseFormatConfig(
      '{"indentSize":2,"useTabs":true,"printWidth":60,"spaceInsideBraces":false,"finalNewline":false,"trimTrailingWhitespace":false,"maxBlankLines":2,"linePipeIndent":false,"breakAfterNewline":false,"continuationIndentSize":2,"lineEnding":"crlf","wrapMode":"onePerLine","spaceInsideBrackets":true,"closingBracketOnOwnLine":false,"objectWrap":"always","blankLinesAfterDirectives":1,"blankLinesBetweenDeclarations":2,"alignTrailingComments":true,"spaceBeforeLineComment":3}',
      'x',
    ),
    {
      indentSize: 2,
      useTabs: true,
      printWidth: 60,
      spaceInsideBraces: false,
      finalNewline: false,
      trimTrailingWhitespace: false,
      maxBlankLines: 2,
      linePipeIndent: false,
      breakAfterNewline: false,
      continuationIndentSize: 2,
      lineEnding: 'crlf',
      wrapMode: 'onePerLine',
      spaceInsideBrackets: true,
      closingBracketOnOwnLine: false,
      objectWrap: 'always',
      blankLinesAfterDirectives: 1,
      blankLinesBetweenDeclarations: 2,
      alignTrailingComments: true,
      spaceBeforeLineComment: 3,
    },
  );
  assert.throws(() => parseFormatConfig('{"indent":2}', 'x'), /未知配置项 "indent"/);
  assert.throws(() => parseFormatConfig('{"useTabs":"yes"}', 'x'), /useTabs 必须是 true 或 false/);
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

test('vendored formatter supports semantic newline pipe indentation and XCL newline word', () => {
  assert.equal(formatCode('word line() | word\n', 'excl').text, 'word line()\n    | word\n');
  assert.equal(formatCode('#define - line()\n#define . |\nword - . word\n', 'excl').text, '#define - line()\n#define . |\nword -\n    . word\n');
  assert.equal(formatCode('word newline | word\n', 'xcl').text, 'word newline\n    | word\n');
  assert.throws(() => parseFormatConfig('{"wrapMode":"bad"}', 'x'), /"fill" \/ "onePerLine"/);
});

test('vendored formatter respects macro keys from included files', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vscode-macro-cfg-'));
  try {
    const macrosPath = path.join(dir, 'macros.excl');
    const mainPath = path.join(dir, 'main.excl');
    fs.writeFileSync(macrosPath, '#define a|b "ok"\n', 'utf8');
    const main = '#include "macros.excl"\nprint(a|b)\n';
    const result = formatCode(main, 'excl', {}, { filePath: mainPath });
    assert.match(result.text, /print\(a\|b\)/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
