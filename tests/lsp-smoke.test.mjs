import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const serverPath = path.join(root, 'dist', 'server.js');

class LspClient {
  constructor() {
    this.proc = spawn(process.execPath, [serverPath, '--stdio'], { stdio: ['pipe', 'pipe', 'pipe'] });
    this.buffer = Buffer.alloc(0);
    this.nextId = 1;
    this.pending = new Map();
    this.diagnosticWaiters = [];
    this.diagnostics = new Map();
    this.stderr = '';
    this.proc.stderr.on('data', (chunk) => { this.stderr += chunk.toString(); });
    this.proc.stdout.on('data', (chunk) => this.onData(chunk));
  }
  onData(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    for (;;) {
      const headerEnd = this.buffer.indexOf('\r\n\r\n');
      if (headerEnd < 0) return;
      const header = this.buffer.slice(0, headerEnd).toString();
      const match = /Content-Length: (\d+)/i.exec(header);
      if (!match) throw new Error(`bad header: ${header}`);
      const length = Number(match[1]);
      const start = headerEnd + 4;
      if (this.buffer.length < start + length) return;
      const body = this.buffer.slice(start, start + length).toString();
      this.buffer = this.buffer.slice(start + length);
      const message = JSON.parse(body);
      this.onMessage(message);
    }
  }
  onMessage(message) {
    if (message.id !== undefined && message.method !== undefined) {
      // server -> client request
      this.send({ jsonrpc: '2.0', id: message.id, result: null });
      return;
    }
    if (message.id !== undefined) {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      if (message.error) pending.reject(new Error(JSON.stringify(message.error)));
      else pending.resolve(message.result);
      return;
    }
    if (message.method === 'textDocument/publishDiagnostics') {
      const { uri, diagnostics } = message.params;
      this.diagnostics.set(uri, diagnostics);
      const waiters = this.diagnosticWaiters.filter((w) => w.uri === uri);
      this.diagnosticWaiters = this.diagnosticWaiters.filter((w) => w.uri !== uri);
      for (const waiter of waiters) waiter.resolve(diagnostics);
    }
  }
  send(message) {
    const body = Buffer.from(JSON.stringify(message));
    this.proc.stdin.write(`Content-Length: ${body.length}\r\n\r\n`);
    this.proc.stdin.write(body);
  }
  request(method, params) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.send({ jsonrpc: '2.0', id, method, params });
    });
  }
  notify(method, params) {
    this.send({ jsonrpc: '2.0', method, params });
  }
  waitDiagnostics(uri) {
    return new Promise((resolve) => {
      this.diagnosticWaiters.push({ uri, resolve });
    });
  }
  async close() {
    try { await this.request('shutdown', null); this.notify('exit', null); } catch {}
    this.proc.kill();
  }
}

async function setup() {
  const client = new LspClient();
  client.proc.on('exit', () => {});
  client.initializeResult = await client.request('initialize', {
    processId: process.pid,
    rootUri: null,
    capabilities: {},
    initializationOptions: { disableWarnings: false, diagnosticsEnabled: true },
  });
  client.notify('initialized', {});
  return client;
}

function decodeSemanticTokens(tokens, tokenTypes) {
  let line = 0;
  let character = 0;
  const result = [];
  for (let i = 0; i + 4 < tokens.data.length; i += 5) {
    const deltaLine = tokens.data[i];
    const deltaStart = tokens.data[i + 1];
    const length = tokens.data[i + 2];
    const type = tokens.data[i + 3];
    line += deltaLine;
    character = deltaLine === 0 ? character + deltaStart : deltaStart;
    result.push({ line, character, length, type: tokenTypes[type] });
  }
  return result;
}

test('EXCL LSP: diagnostics, completion, definition, rename, document symbols', async () => {
  const client = await setup();
  try {
  const uri = pathToFileURL('/tmp/excl-smoke.excl').href;
  const text = 'x=1\nprint($x)\n$y\nxx:Array=[]\nn:number=word\n';
  const wait = client.waitDiagnostics(uri);
  client.notify('textDocument/didOpen', {
    textDocument: { uri, languageId: 'excl', version: 1, text },
  });
  const diagnostics = await wait;
  const undefinedVar = diagnostics.find((d) => d.message.includes('未定义的变量：y'));
  assert.ok(undefinedVar, JSON.stringify(diagnostics));
  assert.deepEqual(undefinedVar.range, { start: { line: 2, character: 0 }, end: { line: 2, character: 2 } });
  const missingGeneric = diagnostics.find((d) => d.message.includes('Array 类型缺少泛型参数'));
  assert.ok(missingGeneric, JSON.stringify(diagnostics));
  assert.deepEqual(missingGeneric.range, { start: { line: 3, character: 3 }, end: { line: 3, character: 8 } });
  const mismatch = diagnostics.find((d) => d.message.includes('不能将类型 word 赋值给 number'));
  assert.ok(mismatch, JSON.stringify(diagnostics));
  assert.deepEqual(mismatch.range, { start: { line: 4, character: 9 }, end: { line: 4, character: 13 } });

  const completion = await client.request('textDocument/completion', {
    textDocument: { uri },
    position: { line: 1, character: 6 },
  });
  const labels = completion.items.map((item) => item.label);
  assert.ok(labels.includes('print'), 'completion includes print');
  assert.ok(labels.includes('x'), 'completion includes local x');

  const definition = await client.request('textDocument/definition', {
    textDocument: { uri },
    position: { line: 1, character: 7 },
  });
  assert.equal(definition.uri, uri);
  assert.equal(definition.range.start.line, 0);
  assert.equal(definition.range.start.character, 0);

  const rename = await client.request('textDocument/rename', {
    textDocument: { uri },
    position: { line: 1, character: 7 },
    newName: 'z',
  });
  const edits = rename.changes[uri];
  assert.equal(edits.length, 2);
  assert.deepEqual(edits.map((e) => e.newText), ['z', 'z']);

  const symbols = await client.request('textDocument/documentSymbol', { textDocument: { uri } });
  assert.ok(symbols.some((s) => s.name === 'x'));
  } finally {
    await client.close();
  }
});

test('XCL LSP: diagnostics, completion, hover', async () => {
  const client = await setup();
  try {
  const uri = pathToFileURL('/tmp/excl-smoke.xcl').href;
  const text = 'lr(me water tight)\nline()\n';
  const wait = client.waitDiagnostics(uri);
  client.notify('textDocument/didOpen', {
    textDocument: { uri, languageId: 'xcl', version: 1, text },
  });
  const diagnostics = await wait;
  assert.deepEqual(diagnostics, []);

  const completion = await client.request('textDocument/completion', {
    textDocument: { uri },
    position: { line: 1, character: 4 },
  });
  const labels = completion.items.map((item) => item.label);
  assert.ok(labels.includes('line'), 'completion includes line');
  assert.ok(labels.includes('over'), 'completion includes structural functions');

  const hover = await client.request('textDocument/hover', {
    textDocument: { uri },
    position: { line: 0, character: 8 },
  });
  assert.ok(hover.contents.value.includes('水'), 'hover shows dictionary zh');
  } finally {
    await client.close();
  }
});

test('XCL LSP: reports missing closing parenthesis', async () => {
  const client = await setup();
  try {
  const uri = pathToFileURL('/tmp/excl-smoke-bad.xcl').href;
  const wait = client.waitDiagnostics(uri);
  client.notify('textDocument/didOpen', {
    textDocument: { uri, languageId: 'xcl', version: 1, text: 'lr(me)\n' },
  });
  const diagnostics = await wait;
  assert.ok(diagnostics.length > 0);
  assert.ok(diagnostics[0].message.includes('lr'));
  } finally {
    await client.close();
  }
});

test('EXCL LSP: type alias definition and rename', async () => {
  const client = await setup();
  try {
    const uri = pathToFileURL('/tmp/excl-smoke-type.excl').href;
    const text = 'type<Array<word>>("MyType")\nx:MyType=[]\n';
    const wait = client.waitDiagnostics(uri);
    client.notify('textDocument/didOpen', {
      textDocument: { uri, languageId: 'excl', version: 1, text },
    });
    await wait;
    const definition = await client.request('textDocument/definition', {
      textDocument: { uri },
      position: { line: 1, character: 3 },
    });
    assert.equal(definition.range.start.line, 0);
    assert.equal(definition.range.start.character, 19);
    const rename = await client.request('textDocument/rename', {
      textDocument: { uri },
      position: { line: 1, character: 3 },
      newName: 'RenamedType',
    });
    const edits = rename.changes[uri];
    assert.equal(edits.length, 2);
    assert.ok(edits.every((edit) => edit.newText === 'RenamedType'));
  } finally {
    await client.close();
  }
});

test('XCL LSP: modifier completion', async () => {
  const client = await setup();
  try {
    const uri = pathToFileURL('/tmp/excl-smoke-mod.xcl').href;
    const text = 'lr(me water ';
    const wait = client.waitDiagnostics(uri);
    client.notify('textDocument/didOpen', {
      textDocument: { uri, languageId: 'xcl', version: 1, text },
    });
    await wait;
    const completion = await client.request('textDocument/completion', {
      textDocument: { uri },
      position: { line: 0, character: text.length },
    });
    const labels = completion.items.map((item) => item.label);
    assert.deepEqual(labels.sort(), ['eq', 'first', 'second', 'spaced', 'tight', 'tighter'].sort());
  } finally {
    await client.close();
  }
});


test('EXCL LSP: context-aware semantic highlighting, dictionary completion and hover', async () => {
  const client = await setup();
  try {
    const legend = client.initializeResult.capabilities.semanticTokensProvider?.legend;
    assert.ok(legend, 'semantic tokens capability present');
    assert.ok(legend.tokenTypes.includes('dictionaryWord'));
    const uri = pathToFileURL('/tmp/excl-semantic.excl').href;
    const text = [
      'number:word=word',
      'x=number',
      '$o={ number="b" word=number }',
      'lr(me water tight)',
      'type<Array<word>>("MyType")',
      'y:MyType=word',
      'n:number=number',
      'f=fn(a:number { number:word=number })',
      '',
    ].join('\n');
    const wait = client.waitDiagnostics(uri);
    client.notify('textDocument/didOpen', {
      textDocument: { uri, languageId: 'excl', version: 1, text },
    });
    await wait;
    const semantic = await client.request('textDocument/semanticTokens/full', { textDocument: { uri } });
    const tokens = decodeSemanticTokens(semantic, legend.tokenTypes);
    const lineKinds = (line) => tokens.filter((token) => token.line === line).map((token) => `${token.character}:${token.length}:${token.type}`);
    assert.deepEqual(lineKinds(0), ['0:6:variable', '7:4:type', '12:4:dictionaryWord']);
    assert.deepEqual(lineKinds(1), ['0:1:variable', '2:6:dictionaryWord']);
    assert.deepEqual(lineKinds(2), ['1:1:variable', '5:6:property', '16:4:property', '21:6:dictionaryWord']);
    assert.deepEqual(lineKinds(3), ['0:2:builtinFunction', '3:2:dictionaryWord', '6:5:dictionaryWord', '12:5:xclModifier']);
    assert.deepEqual(lineKinds(4), ['0:4:keyword', '5:5:type', '11:4:type']);
    assert.deepEqual(lineKinds(5), ['0:1:variable', '2:6:type', '9:4:dictionaryWord']);
    assert.deepEqual(lineKinds(6), ['0:1:variable', '2:6:type', '9:6:dictionaryWord']);
    // inline 函数体中的 number:word 声明仍应识别为变量/类型，而不是按关键字着色。
    assert.deepEqual(lineKinds(7), [
      '0:1:function',
      '2:2:keyword',
      '5:1:parameter',
      '7:6:type',
      '16:6:variable',
      '23:4:type',
      '28:6:dictionaryWord',
    ]);

    const literalHover = await client.request('textDocument/hover', {
      textDocument: { uri },
      position: { line: 1, character: 3 },
    });
    assert.ok(literalHover.contents.value.includes('数'), 'literal number hover shows dictionary entry');
    assert.ok(!literalHover.contents.value.includes('数值类型'), 'literal number is not treated as a type');
    const typeHover = await client.request('textDocument/hover', {
      textDocument: { uri },
      position: { line: 6, character: 3 },
    });
    assert.ok(typeHover.contents.value.includes('数值类型'), 'type annotation hover shows type doc');
    const literalNumberHover = await client.request('textDocument/hover', {
      textDocument: { uri },
      position: { line: 6, character: 10 },
    });
    assert.ok(literalNumberHover.contents.value.includes('数'), 'literal number hover shows dictionary entry');
    assert.ok(!literalNumberHover.contents.value.includes('数值类型'), 'literal number hover is not type doc');

    // 字典文字补全：英文前缀应出现 water。
    const dictUri = pathToFileURL('/tmp/excl-dict-completion.excl').href;
    const waitDict = client.waitDiagnostics(dictUri);
    client.notify('textDocument/didOpen', {
      textDocument: { uri: dictUri, languageId: 'excl', version: 1, text: 'x=wa' },
    });
    await waitDict;
    const dictCompletion = await client.request('textDocument/completion', {
      textDocument: { uri: dictUri },
      position: { line: 0, character: 4 },
    });
    assert.ok(dictCompletion.items.some((item) => item.label === 'water'), 'EXCL completion suggests dictionary word');
  } finally {
    await client.close();
  }
});

test('XCL LSP: semantic tokens use dictionary and modifier positions', async () => {
  const client = await setup();
  try {
    const legend = client.initializeResult.capabilities.semanticTokensProvider?.legend;
    const uri = pathToFileURL('/tmp/xcl-semantic.xcl').href;
    const text = ['lr(me water tight)', 'me tight', 'line()', 'line', 'exp(water 2)', ''].join('\n');
    const wait = client.waitDiagnostics(uri);
    client.notify('textDocument/didOpen', {
      textDocument: { uri, languageId: 'xcl', version: 1, text },
    });
    await wait;
    const semantic = await client.request('textDocument/semanticTokens/full', { textDocument: { uri } });
    const tokens = decodeSemanticTokens(semantic, legend.tokenTypes);
    const lineKinds = (line) => tokens.filter((token) => token.line === line).map((token) => `${token.character}:${token.length}:${token.type}`);
    assert.deepEqual(lineKinds(0), ['0:2:builtinFunction', '3:2:dictionaryWord', '6:5:dictionaryWord', '12:5:xclModifier']);
    assert.deepEqual(lineKinds(1), ['0:2:dictionaryWord', '3:5:dictionaryWord']);
    assert.deepEqual(lineKinds(2), ['0:4:builtinFunction']);
    assert.deepEqual(lineKinds(3), ['0:4:dictionaryWord']);
    assert.deepEqual(lineKinds(4), ['0:3:builtinFunction', '4:5:dictionaryWord']);

    const wordCompletion = await client.request('textDocument/completion', {
      textDocument: { uri },
      position: { line: 1, character: 0 },
    });
    assert.ok(wordCompletion.items.some((item) => item.label === 'water'), 'XCL completion includes dictionary words');
  } finally {
    await client.close();
  }
});

test('EXCL LSP: variable completion shows inferred and declared types', async () => {
  const client = await setup();
  try {
    const uri = pathToFileURL('/tmp/excl-types-completion.excl').href;
    const lines = [
      'x=1',
      's="hi"',
      'b=true',
      'arr=[1 2]',
      'words:word[]=[me air]',
      'obj={a=1 b="hi"}',
      'v:word[]:=[me]',
      'f=fn(pa:number pb:string { return($pa) })',
      'p=$x',
      'o=$obj.a',
      'item0=$arr[0]',
      '',
    ];
    const text = lines.join('\n');
    const wait = client.waitDiagnostics(uri);
    client.notify('textDocument/didOpen', {
      textDocument: { uri, languageId: 'excl', version: 1, text },
    });
    await wait;
    const completion = await client.request('textDocument/completion', {
      textDocument: { uri },
      position: { line: 11, character: 0 },
    });
    const byLabel = new Map(completion.items.map((item) => [item.label, item]));
    const detailOf = (name) => byLabel.get(name)?.detail;
    assert.equal(detailOf('x'), '变量: number');
    assert.equal(detailOf('s'), '变量: string');
    assert.equal(detailOf('b'), '变量: bool');
    assert.equal(detailOf('arr'), '变量: number[]');
    assert.equal(detailOf('words'), '变量: word[]');
    assert.equal(detailOf('obj'), '变量: {a:number b:string}');
    assert.equal(detailOf('v'), '变量: word[]');
    assert.equal(detailOf('f'), '函数: fn(pa:number pb:string)');
    assert.equal(detailOf('p'), '变量: number');
    assert.equal(detailOf('o'), '变量: number');
    assert.equal(detailOf('item0'), '变量: number');
    assert.equal(detailOf('pa'), '参数: number');
    assert.equal(detailOf('pb'), '参数: string');

    const hover = await client.request('textDocument/hover', {
      textDocument: { uri },
      position: { line: 8, character: 3 },
    });
    assert.ok(hover.contents.value.includes('number'), JSON.stringify(hover));
  } finally {
    await client.close();
  }
});

test('EXCL LSP: #include semantic highlighting and cross-file diagnostics', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'excl-lsp-inc-'));
  const client = await setup();
  try {
    const libPath = path.join(dir, 'lib.excl');
    const mainPath = path.join(dir, 'main.excl');
    fs.writeFileSync(libPath, 'me\n', 'utf8');
    fs.writeFileSync(mainPath, '#include "lib.excl"\nme you\n', 'utf8');
    const uri = pathToFileURL(mainPath).href;
    const wait = client.waitDiagnostics(uri);
    client.notify('textDocument/didOpen', {
      textDocument: { uri, languageId: 'excl', version: 1, text: fs.readFileSync(mainPath, 'utf8') },
    });
    await wait;
    const legend = client.initializeResult.capabilities.semanticTokensProvider.legend.tokenTypes;
    const tokens = await client.request('textDocument/semanticTokens/full', { textDocument: { uri } });
    const decoded = decodeSemanticTokens(tokens, legend);
    const includeTok = decoded.find((t) => t.line === 0 && t.character === 0);
    assert.ok(includeTok, JSON.stringify(decoded));
    assert.equal(includeTok.length, 8);
    assert.equal(includeTok.type, 'keyword');
    assert.ok(!decoded.some((t) => t.line === 0 && t.character === 1 && t.type !== 'keyword'));

    // 模块函数内部静态错误归属到 lib.excl，而不是冒泡成 main.excl 的行号。
    const libErrPath = path.join(dir, 'badlib.excl');
    const mainErrPath = path.join(dir, 'mainerr.excl');
    const libErrText = 'f=fn(x:number {\n  y:string=1\n})\nreturn({ f=$f })\n';
    fs.writeFileSync(libErrPath, libErrText, 'utf8');
    fs.writeFileSync(mainErrPath, 'lib=require("badlib.excl")\n$lib.f(1)\n', 'utf8');
    const mainUri = pathToFileURL(mainErrPath).href;
    const libUri = pathToFileURL(libErrPath).href;
    const waitMain = client.waitDiagnostics(mainUri);
    const waitLib = client.waitDiagnostics(libUri);
    client.notify('textDocument/didOpen', {
      textDocument: { uri: mainUri, languageId: 'excl', version: 1, text: fs.readFileSync(mainErrPath, 'utf8') },
    });
    const mainDiags = await waitMain;
    const libDiags = await waitLib;
    assert.deepEqual(mainDiags, []);
    const typeError = libDiags.find((d) => d.message.includes('不能将类型 number 赋值给 string'));
    assert.ok(typeError, JSON.stringify(libDiags));
    assert.equal(typeError.range.start.line, 1);
    assert.equal(typeError.range.start.character, 11);
  } finally {
    await client.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('EXCL LSP: workspace/willRenameFiles updates require and #include paths', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'excl-lsp-rename-'));
  const client = await setup();
  try {
    fs.mkdirSync(path.join(dir, 'sub'));
    const mainPath = path.join(dir, 'main.excl');
    const libOld = path.join(dir, 'lib.excl');
    const modOld = path.join(dir, 'sub', 'mod.excl');
    const mainText = '#include "lib.excl"\nneed=require("sub/mod.excl")\n';
    fs.writeFileSync(mainPath, mainText, 'utf8');
    fs.writeFileSync(libOld, 'me\n', 'utf8');
    fs.writeFileSync(modOld, 'you\n', 'utf8');
    const mainUri = pathToFileURL(mainPath).href;
    const wait = client.waitDiagnostics(mainUri);
    client.notify('textDocument/didOpen', {
      textDocument: { uri: mainUri, languageId: 'excl', version: 1, text: mainText },
    });
    await wait;
    const result = await client.request('workspace/willRenameFiles', {
      files: [
        { oldUri: pathToFileURL(libOld).href, newUri: pathToFileURL(path.join(dir, 'lib2.excl')).href },
        { oldUri: pathToFileURL(modOld).href, newUri: pathToFileURL(path.join(dir, 'sub', 'mod2.excl')).href },
      ],
    });
    assert.ok(result && result.changes && result.changes[mainUri], JSON.stringify(result));
    const edits = result.changes[mainUri];
    assert.deepEqual(edits.map((e) => e.newText).sort(), ['lib2.excl', 'sub/mod2.excl']);
  } finally {
    await client.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('EXCL LSP: variable completion distinguishes identifier case', async () => {
  const client = await setup();
  try {
    const uri = pathToFileURL('/tmp/excl-case-completion.excl').href;
    const text = ['WIDTH:number=13', 'width:number=7', 'wi', '$WID', ''].join('\n');
    const wait = client.waitDiagnostics(uri);
    client.notify('textDocument/didOpen', {
      textDocument: { uri, languageId: 'excl', version: 1, text },
    });
    await wait;

    const lowerCompletion = await client.request('textDocument/completion', {
      textDocument: { uri },
      position: { line: 2, character: 2 },
    });
    const lowerLabels = lowerCompletion.items.map((item) => item.label);
    assert.ok(lowerLabels.includes('width'), JSON.stringify(lowerLabels));
    assert.ok(!lowerLabels.includes('WIDTH'), JSON.stringify(lowerLabels));
    assert.equal(lowerCompletion.isIncomplete, true);

    const upperCompletion = await client.request('textDocument/completion', {
      textDocument: { uri },
      position: { line: 3, character: 4 },
    });
    const upperLabels = upperCompletion.items.map((item) => item.label);
    assert.ok(upperLabels.includes('$WIDTH'), JSON.stringify(upperLabels));
    assert.ok(!upperLabels.includes('$width'), JSON.stringify(upperLabels));
    assert.equal(upperCompletion.isIncomplete, false);
  } finally {
    await client.close();
  }
});

test('EXCL LSP: macro-expanded invalid XCL reports render error at macro source position', async () => {
  const client = await setup();
  try {
    const uri = pathToFileURL('/tmp/excl-render-macro.excl').href;
    const text = '#define w badword\nme welcome\nw\n';
    const wait = client.waitDiagnostics(uri);
    client.notify('textDocument/didOpen', {
      textDocument: { uri, languageId: 'excl', version: 1, text },
    });
    const diagnostics = await wait;
    const renderError = diagnostics.find((d) => d.message.includes('XCL 渲染错误：未找到文字：badword'));
    assert.ok(renderError, JSON.stringify(diagnostics));
    assert.equal(renderError.range.start.line, 2);
    assert.equal(renderError.range.start.character, 0);
  } finally {
    await client.close();
  }
});

test('EXCL LSP: render error word offset points to the actual colliding word', async () => {
  const client = await setup();
  try {
    const uri = pathToFileURL('/tmp/excl-render-word-offset.excl').href;
    const line = 'translate by idea and translate by symbol tran';
    const text = `${line}\n`;
    const wait = client.waitDiagnostics(uri);
    client.notify('textDocument/didOpen', {
      textDocument: { uri, languageId: 'excl', version: 1, text },
    });
    const diagnostics = await wait;
    const renderError = diagnostics.find((d) => d.message.includes('XCL 渲染错误：未找到文字：tran'));
    assert.ok(renderError, JSON.stringify(diagnostics));
    assert.equal(renderError.range.start.line, 0);
    assert.equal(renderError.range.start.character, line.lastIndexOf('tran'));
  } finally {
    await client.close();
  }
});

test('EXCL LSP: definition resolves across #include and require()', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'excl-lsp-def-'));
  const client = await setup();
  try {
    const libPath = path.join(dir, 'lib.excl');
    const modPath = path.join(dir, 'mod.excl');
    const mainPath = path.join(dir, 'main.excl');
    const libText = 'helper=fn(x:number { return($x) })\n#define greet me\n';
    const modText = 'helper=fn(x:number { return($x) })\nreturn({ helper=$helper })\n';
    const mainText = '#include "lib.excl"\nmod=require("mod.excl")\nhelper(1)\ngreet\nmod.helper(2)\n';
    fs.writeFileSync(libPath, libText, 'utf8');
    fs.writeFileSync(modPath, modText, 'utf8');
    fs.writeFileSync(mainPath, mainText, 'utf8');
    const uri = pathToFileURL(mainPath).href;
    const libUri = pathToFileURL(libPath).href;
    const modUri = pathToFileURL(modPath).href;
    const wait = client.waitDiagnostics(uri);
    client.notify('textDocument/didOpen', {
      textDocument: { uri, languageId: 'excl', version: 1, text: mainText },
    });
    await wait;

    const includeFuncDef = await client.request('textDocument/definition', {
      textDocument: { uri },
      position: { line: 2, character: 2 },
    });
    assert.equal(includeFuncDef.uri, libUri);
    assert.equal(includeFuncDef.range.start.line, 0);
    assert.equal(includeFuncDef.range.start.character, 0);

    const includeMacroDef = await client.request('textDocument/definition', {
      textDocument: { uri },
      position: { line: 3, character: 1 },
    });
    assert.equal(includeMacroDef.uri, libUri);
    assert.equal(includeMacroDef.range.start.line, 1);
    assert.equal(includeMacroDef.range.start.character, 8);

    const includePathDef = await client.request('textDocument/definition', {
      textDocument: { uri },
      position: { line: 0, character: 12 },
    });
    assert.equal(includePathDef.uri, libUri);

    const requirePathDef = await client.request('textDocument/definition', {
      textDocument: { uri },
      position: { line: 1, character: 15 },
    });
    assert.equal(requirePathDef.uri, modUri);

    const requireMemberDef = await client.request('textDocument/definition', {
      textDocument: { uri },
      position: { line: 4, character: 6 },
    });
    assert.equal(requireMemberDef.uri, modUri);
    assert.equal(requireMemberDef.range.start.line, 0);
    assert.equal(requireMemberDef.range.start.character, 0);
  } finally {
    await client.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('EXCL LSP: diagnostics after #include keep original source line numbers', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'excl-lsp-inc-line-'));
  const client = await setup();
  try {
    const libPath = path.join(dir, 'lib.excl');
    const mainPath = path.join(dir, 'main.excl');
    fs.writeFileSync(libPath, '// 1\n// 2\n// 3\nx=1\n', 'utf8');
    const mainText = '#include "lib.excl"\nbad=fn({\n  n:number="oops"\n})\n';
    fs.writeFileSync(mainPath, mainText, 'utf8');
    const uri = pathToFileURL(mainPath).href;
    const wait = client.waitDiagnostics(uri);
    client.notify('textDocument/didOpen', {
      textDocument: { uri, languageId: 'excl', version: 1, text: mainText },
    });
    const diagnostics = await wait;
    const mismatch = diagnostics.find((d) => d.message.includes('不能将类型 string 赋值给 number'));
    assert.ok(mismatch, JSON.stringify(diagnostics));
    assert.equal(mismatch.range.start.line, 2);
    assert.equal(mismatch.range.start.character, 11);
  } finally {
    await client.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('EXCL LSP: bare variable-like words are silent and forget-$ errors include a hint', async () => {
  const client = await setup();
  try {
    const uri = pathToFileURL('/tmp/excl-forget-dollar.excl').href;
    const text = 'WIDTH:number=13\nprint(WIDTH)\nprint(getLength(WIDTH))\n';
    const wait = client.waitDiagnostics(uri);
    client.notify('textDocument/didOpen', {
      textDocument: { uri, languageId: 'excl', version: 1, text },
    });
    const diagnostics = await wait;
    assert.ok(!diagnostics.some((d) => d.severity === 1 && d.range.start.line === 1), JSON.stringify(diagnostics));
    assert.ok(!diagnostics.some((d) => d.message.includes('裸写')), JSON.stringify(diagnostics));
    const error = diagnostics.find((d) => d.message.startsWith('getLength 需要'));
    assert.ok(error, JSON.stringify(diagnostics));
    assert.equal(error.severity, 1);
    assert.equal(error.range.start.line, 2);
    assert.ok(error.message.includes('是否忘记 "$" ？'), error.message);
  } finally {
    await client.close();
  }
});


test('EXCL LSP: require() module return types are inferred from module top-level return', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'excl-lsp-module-type-'));
  const client = await setup();
  try {
    const modPath = path.join(dir, 'mod.excl');
    const mainPath = path.join(dir, 'main.excl');
    fs.writeFileSync(
      modPath,
      'answer:number=42\ngreet=fn(name:word { return($name) })\nreturn({\n  answer=$answer\n  greet=$greet\n})\n',
      'utf8',
    );
    const mainText = 'mod=require("./mod.excl")\nprint($mod.answer)\n';
    fs.writeFileSync(mainPath, mainText, 'utf8');
    const uri = pathToFileURL(mainPath).href;
    const wait = client.waitDiagnostics(uri);
    client.notify('textDocument/didOpen', {
      textDocument: { uri, languageId: 'excl', version: 1, text: mainText },
    });
    await wait;
    const hover = await client.request('textDocument/hover', {
      textDocument: { uri },
      position: { line: 1, character: 8 },
    });
    assert.ok(hover, 'hover exists');
    assert.ok(hover.contents.value.includes('{answer:number greet:function}'), hover.contents.value);
  } finally {
    await client.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('EXCL LSP: import string path completion and #include file symbol completion', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'excl-lsp-import-complete-'));
  const client = await setup();
  try {
    fs.mkdirSync(path.join(dir, 'sub'));
    fs.writeFileSync(path.join(dir, 'sub', 'utils.excl'), '#define : someWord\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'lib.excl'), '#define : someWord\nFOO:word=hello\nfnIncluded=fn({ return(me) })\n', 'utf8');
    const mainPath = path.join(dir, 'main.excl');
    const mainText = '#include "lib.excl"\n\n';
    fs.writeFileSync(mainPath, mainText, 'utf8');
    const uri = pathToFileURL(mainPath).href;
    const wait = client.waitDiagnostics(uri);
    client.notify('textDocument/didOpen', {
      textDocument: { uri, languageId: 'excl', version: 1, text: mainText },
    });
    await wait;
    const symbolCompletion = await client.request('textDocument/completion', {
      textDocument: { uri },
      position: { line: 1, character: 0 },
    });
    const labels = symbolCompletion.items.map((item) => item.label);
    assert.ok(labels.includes('FOO'), JSON.stringify(labels));
    assert.ok(labels.includes(':'), JSON.stringify(labels));
    assert.ok(labels.includes('fnIncluded'), JSON.stringify(labels));

    const pathDoc = '#include "sub/\n';
    const pathUri = pathToFileURL(path.join(dir, 'pathdoc.excl')).href;
    const pathWait = client.waitDiagnostics(pathUri);
    client.notify('textDocument/didOpen', {
      textDocument: { uri: pathUri, languageId: 'excl', version: 1, text: pathDoc },
    });
    await pathWait;
    const pathCompletion = await client.request('textDocument/completion', {
      textDocument: { uri: pathUri },
      position: { line: 0, character: pathDoc.indexOf('sub/') + 4 },
    });
    const pathLabels = pathCompletion.items.map((item) => item.label);
    assert.ok(pathLabels.includes('sub/utils.excl'), JSON.stringify(pathLabels));

    const reqDoc = 'u=require("./li';
    const reqUri = pathToFileURL(path.join(dir, 'reqdoc.excl')).href;
    const reqWait = client.waitDiagnostics(reqUri);
    client.notify('textDocument/didOpen', {
      textDocument: { uri: reqUri, languageId: 'excl', version: 1, text: reqDoc },
    });
    await reqWait;
    const reqCompletion = await client.request('textDocument/completion', {
      textDocument: { uri: reqUri },
      position: { line: 0, character: reqDoc.length },
    });
    const reqLabels = reqCompletion.items.map((item) => item.label);
    assert.ok(reqLabels.includes('lib.excl'), JSON.stringify(reqLabels));
  } finally {
    await client.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('EXCL LSP: unsaved included file edits revalidate dependent documents', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'excl-lsp-dep-sync-'));
  const client = await setup();
  try {
    const libPath = path.join(dir, 'lib.excl');
    const mainPath = path.join(dir, 'main.excl');
    fs.writeFileSync(libPath, 'FOO:word=me\n', 'utf8');
    const mainText = '#include "lib.excl"\nn:number=$FOO\n';
    fs.writeFileSync(mainPath, mainText, 'utf8');
    const mainUri = pathToFileURL(mainPath).href;
    const libUri = pathToFileURL(libPath).href;
    const mainWait = client.waitDiagnostics(mainUri);
    const libWait = client.waitDiagnostics(libUri);
    client.notify('textDocument/didOpen', {
      textDocument: { uri: mainUri, languageId: 'excl', version: 1, text: mainText },
    });
    client.notify('textDocument/didOpen', {
      textDocument: { uri: libUri, languageId: 'excl', version: 1, text: 'FOO:word=me\n' },
    });
    const [initialMain] = await Promise.all([mainWait, libWait]);
    assert.ok(
      initialMain.some((d) => d.message.includes('不能将类型 word 赋值给 number')),
      JSON.stringify(initialMain),
    );
    client.notify('textDocument/didChange', {
      textDocument: { uri: libUri, version: 2 },
      contentChanges: [{ text: 'FOO:number=7\n' }],
    });
    let updated = [];
    for (let attempt = 0; attempt < 5; attempt += 1) {
      updated = await client.waitDiagnostics(mainUri);
      if (!updated.some((d) => d.severity === 1)) break;
    }
    assert.ok(
      !updated.some((d) => d.severity === 1),
      JSON.stringify(updated),
    );
  } finally {
    await client.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('EXCL LSP: input-dependent error() branch is runtime, not an editor static error', async () => {
  const client = await setup();
  try {
    const uri = pathToFileURL('/tmp/excl-runtime-only-error.excl').href;
    const text = 'name:=input()\nif(eq($name null) fn({\n    error("请输入名称")\n}))\nprint("Hello" $name)\n';
    const wait = client.waitDiagnostics(uri);
    client.notify('textDocument/didOpen', {
      textDocument: { uri, languageId: 'excl', version: 1, text },
    });
    const diagnostics = await wait;
    assert.deepEqual(diagnostics, []);
  } finally {
    await client.close();
  }
});

test('EXCL LSP: structural call modifier slot completion', async () => {
  const client = await setup();
  try {
    const uri = pathToFileURL('/tmp/excl-smoke-modifier-slot.excl').href;
    const text = 'lr(me water ';
    const wait = client.waitDiagnostics(uri);
    client.notify('textDocument/didOpen', {
      textDocument: { uri, languageId: 'excl', version: 1, text },
    });
    await wait;
    const completion = await client.request('textDocument/completion', {
      textDocument: { uri },
      position: { line: 0, character: text.length },
    });
    const labels = completion.items.map((item) => item.label);
    assert.deepEqual(labels, ['eq', 'first', 'second', 'spaced', 'tight', 'tighter']);
    assert.ok(completion.items.every((item) => item.textEdit));
  } finally {
    await client.close();
  }
});

test('EXCL LSP: custom modifier enum parameter completion', async () => {
  const client = await setup();
  try {
    const uri = pathToFileURL('/tmp/excl-smoke-modifier-enum.excl').href;
    const text = [
      'type<modifier<eq first>>("Mode")',
      'f=fn(m:Mode { return($m) })',
      'f(e',
    ].join('\n');
    const wait = client.waitDiagnostics(uri);
    client.notify('textDocument/didOpen', {
      textDocument: { uri, languageId: 'excl', version: 1, text },
    });
    await wait;
    const completion = await client.request('textDocument/completion', {
      textDocument: { uri },
      position: { line: 2, character: 'f(e'.length },
    });
    assert.deepEqual(completion.items.map((item) => item.label), ['eq']);
    const empty = await client.request('textDocument/completion', {
      textDocument: { uri },
      position: { line: 2, character: 'f('.length },
    });
    assert.deepEqual(empty.items.map((item) => item.label).sort(), ['eq', 'first']);
  } finally {
    await client.close();
  }
});

test('EXCL LSP: dollar completion suggests variable names with dollar labels', async () => {
  const client = await setup();
  try {
    const uri = pathToFileURL('/tmp/excl-smoke-dollar.excl').href;
    const text = [
      'total:number=1',
      'label="x"',
      'show=fn(count:number {',
      '  print(',
      '})',
      '',
    ].join('\n');
    const wait = client.waitDiagnostics(uri);
    client.notify('textDocument/didOpen', {
      textDocument: { uri, languageId: 'excl', version: 1, text },
    });
    await wait;
    const line4Char = '  print('.length + 1; // after typing '$' at line 4 (0-based)
    const textWithDollar = text.replace('  print(', '  print($');
    client.notify('textDocument/didChange', {
      textDocument: { uri, version: 2 },
      contentChanges: [{ text: textWithDollar }],
    });
    const completion = await client.request('textDocument/completion', {
      textDocument: { uri },
      position: { line: 3, character: line4Char },
    });
    const labels = completion.items.map((item) => item.label);
    assert.ok(labels.includes('$total'));
    assert.ok(labels.includes('$label'));
    assert.ok(!labels.some((label) => label === 'add' || label === 'number'));
    assert.ok(completion.items.every((item) => item.textEdit));
  } finally {
    await client.close();
  }
});

test('EXCL LSP: object property completion after dot including aliases and nested objects', async () => {
  const client = await setup();
  try {
    const uri = pathToFileURL('/tmp/excl-smoke-props.excl').href;
    const text = [
      'type<{kind:string stats:{hp:number mp:number}}>("Hero")',
      'hero:Hero={kind="knight" stats={hp=10 mp=5}}',
      'print($hero.',
      '',
    ].join('\n');
    const wait = client.waitDiagnostics(uri);
    client.notify('textDocument/didOpen', {
      textDocument: { uri, languageId: 'excl', version: 1, text },
    });
    await wait;
    const props = await client.request('textDocument/completion', {
      textDocument: { uri },
      position: { line: 2, character: 'print($hero.'.length },
    });
    assert.deepEqual(props.items.map((item) => item.label).sort(), ['kind', 'stats']);
    const nestedText = text.replace('print($hero.', 'print($hero.stats.');
    client.notify('textDocument/didChange', {
      textDocument: { uri, version: 2 },
      contentChanges: [{ text: nestedText }],
    });
    const nested = await client.request('textDocument/completion', {
      textDocument: { uri },
      position: { line: 2, character: 'print($hero.stats.'.length },
    });
    assert.deepEqual(nested.items.map((item) => item.label).sort(), ['hp', 'mp']);
  } finally {
    await client.close();
  }
});

test('EXCL LSP: object property completion covers inferred, object keyword, multiline, assignments and array elements', async () => {
  const client = await setup();
  try {
    const cases = [
      {
        name: 'inline inferred',
        text: ['cfg={host="a" port=1}', 'print($cfg.)', ''].join('\n'),
        line: 1,
        char: 'print($cfg.'.length,
        expected: ['host', 'port'],
      },
      {
        name: 'object keyword',
        text: ['cfg:object={host="a" port=1}', 'print($cfg.)', ''].join('\n'),
        line: 1,
        char: 'print($cfg.'.length,
        expected: ['host', 'port'],
      },
      {
        name: 'multiline literal',
        text: ['cfg={', '  host="a"', '  port=1', '}', 'print($cfg.)', ''].join('\n'),
        line: 4,
        char: 'print($cfg.'.length,
        expected: ['host', 'port'],
      },
      {
        name: 'assigned fields',
        text: ['cfg={}', 'cfg.host="a"', 'cfg.port=1', 'cfg.db={name="x"}', 'print($cfg.)', ''].join('\n'),
        line: 4,
        char: 'print($cfg.'.length,
        expected: ['host', 'port', 'db'],
      },
      {
        name: 'assigned nested field',
        text: ['cfg={}', 'cfg.db.name="x"', 'print($cfg.db.)', ''].join('\n'),
        line: 2,
        char: 'print($cfg.db.'.length,
        expected: ['name'],
      },
      {
        name: 'array element object',
        text: ['cfg:{host:string}[]=[{host="a"}]', 'print($cfg[0].)', ''].join('\n'),
        line: 1,
        char: 'print($cfg[0].'.length,
        expected: ['host'],
      },
    ];
    for (const item of cases) {
      const uri = pathToFileURL(`/tmp/excl-smoke-props-${item.name.replace(/\s+/g, '-')}.excl`).href;
      const wait = client.waitDiagnostics(uri);
      client.notify('textDocument/didOpen', {
        textDocument: { uri, languageId: 'excl', version: 1, text: item.text },
      });
      await wait;
      const completion = await client.request('textDocument/completion', {
        textDocument: { uri },
        position: { line: item.line, character: item.char },
      });
      assert.deepEqual(
        completion.items.map((entry) => entry.label).sort(),
        [...item.expected].sort(),
        `${item.name}: ${JSON.stringify(completion.items.map((entry) => entry.label))}`,
      );
    }
  } finally {
    await client.close();
  }
});

test('EXCL LSP: object property completion stays accurate across #include and require modules', async () => {
  const client = await setup();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'excl-lsp-props-cross-'));
  try {
    fs.writeFileSync(
      path.join(dir, 'defs.excl'),
      ['type<{x:number y:number}>("Point")', 'cfg:object={', '  host="localhost"', '  port=8080', '}', ''].join('\n'),
      'utf8',
    );
    fs.writeFileSync(
      path.join(dir, 'assigned.excl'),
      ['cfg={}', 'cfg.host="localhost"', 'cfg.port=8080', ''].join('\n'),
      'utf8',
    );
    fs.writeFileSync(
      path.join(dir, 'typedmod.excl'),
      ['type<{x:number y:number}>("Point")', 'p:Point={x=1 y=2}', 'return(p)', ''].join('\n'),
      'utf8',
    );
    fs.writeFileSync(
      path.join(dir, 'nestedmod.excl'),
      ['type<{x:number y:number}>("Point")', 'p:Point={x=1 y=2}', 'return({point=p title="t"})', ''].join('\n'),
      'utf8',
    );
    const mainPath = path.join(dir, 'main.excl');
    const uri = pathToFileURL(mainPath).href;
    let version = 0;
    const openAndComplete = async (text, line, char) => {
      version += 1;
      if (version === 1) {
        const wait = client.waitDiagnostics(uri);
        fs.writeFileSync(mainPath, text, 'utf8');
        client.notify('textDocument/didOpen', {
          textDocument: { uri, languageId: 'excl', version, text },
        });
        await wait;
      } else {
        client.notify('textDocument/didChange', {
          textDocument: { uri, version },
          contentChanges: [{ text }],
        });
      }
      const completion = await client.request('textDocument/completion', {
        textDocument: { uri },
        position: { line, character: char },
      });
      return completion.items.map((entry) => entry.label).sort();
    };

    const includeText = [
      '#include "defs.excl"',
      '#include "assigned.excl"',
      'cfg.extra=true',
      'print($cfg.)',
      '',
    ].join('\n');
    assert.deepEqual(await openAndComplete(includeText, 3, 'print($cfg.'.length), ['extra', 'host', 'port']);

    const aliasIncludeText = [
      '#include "defs.excl"',
      'p:Point={x=1 y=2}',
      'print($p.)',
      '',
    ].join('\n');
    assert.deepEqual(await openAndComplete(aliasIncludeText, 2, 'print($p.'.length), ['x', 'y']);

    const requireAliasText = [
      'p=require("typedmod.excl")',
      'print($p.)',
      '',
    ].join('\n');
    assert.deepEqual(await openAndComplete(requireAliasText, 1, 'print($p.'.length), ['x', 'y']);

    const requireNestedText = [
      'm=require("nestedmod.excl")',
      'print($m.point.)',
      '',
    ].join('\n');
    assert.deepEqual(await openAndComplete(requireNestedText, 1, 'print($m.point.'.length), ['x', 'y']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    await client.close();
  }
});


test('EXCL LSP: macro colon does not turn following top-level words into types', async () => {
  const client = await setup();
  try {
    const legend = client.initializeResult.capabilities.semanticTokensProvider?.legend;
    assert.ok(legend, 'semantic tokens capability present');
    const uri = pathToFileURL('/tmp/excl-macro-colon.excl').href;
    const text = [
      '#define : word',
      ': water',
      'x:word=word',
      '',
    ].join('\n');
    const wait = client.waitDiagnostics(uri);
    client.notify('textDocument/didOpen', {
      textDocument: { uri, languageId: 'excl', version: 1, text },
    });
    await wait;
    const semantic = await client.request('textDocument/semanticTokens/full', { textDocument: { uri } });
    const tokens = decodeSemanticTokens(semantic, legend.tokenTypes);
    const lineKinds = (line) => tokens.filter((token) => token.line === line).map((token) => ({ char: token.character, len: token.length, type: token.type }));
    const useLine = lineKinds(1);
    const useWord = useLine.find((token) => token.char === 2 && token.len === 5);
    assert.ok(useWord, JSON.stringify(useLine));
    assert.notEqual(useWord.type, 'type', `word after top-level colon macro should not be type: ${JSON.stringify(useLine)}`);
    assert.equal(useWord.type, 'dictionaryWord', JSON.stringify(useLine));
    const declLine = lineKinds(2);
    assert.ok(declLine.some((token) => token.char === 2 && token.len === 4 && token.type === 'type'), JSON.stringify(declLine));
  } finally {
    await client.close();
  }
});

test('EXCL LSP: object bracket key completion and [ trigger', async () => {
  const client = await setup();
  try {
    const triggers = client.initializeResult.capabilities.completionProvider?.triggerCharacters ?? [];
    assert.ok(triggers.includes('['), JSON.stringify(triggers));
    const cases = [
      { name: 'empty brackets', marked: 'cfg={host="a" port=1}\nprint($cfg[|])', expected: ['host', 'port'], quoted: true },
      { name: 'empty string key', marked: 'cfg={host="a" port=1}\nprint($cfg["|"])', expected: ['host', 'port'], quoted: false },
      { name: 'prefixed string key', marked: 'cfg={host="a" port=1}\nprint($cfg["p|"])', expected: ['port'], quoted: false },
      { name: 'nested brackets', marked: 'cfg={db={name="x"}}\nprint($cfg.db[|])', expected: ['name'], quoted: true },
    ];
    for (const item of cases) {
      const marker = item.marked.indexOf('|');
      const text = item.marked.slice(0, marker) + item.marked.slice(marker + 1);
      const prefix = text.slice(0, marker);
      const lines = prefix.split('\n');
      const line = lines.length - 1;
      const character = lines[lines.length - 1].length;
      const uri = pathToFileURL(`/tmp/excl-bracket-${item.name.replace(/\s+/g, '-')}.excl`).href;
      const wait = client.waitDiagnostics(uri);
      client.notify('textDocument/didOpen', {
        textDocument: { uri, languageId: 'excl', version: 1, text },
      });
      await wait;
      const completion = await client.request('textDocument/completion', {
        textDocument: { uri },
        position: { line, character },
      });
      assert.deepEqual(
        completion.items.map((entry) => entry.label).sort(),
        [...item.expected].sort(),
        item.name,
      );
      if (item.expected.length === 1) {
        const expectedNewText = item.quoted ? `"${item.expected[0]}"` : item.expected[0];
        assert.equal(completion.items[0].textEdit.newText, expectedNewText, item.name);
      }
    }
  } finally {
    await client.close();
  }
});

test('EXCL LSP: Chinese object keys complete via dot/bracket and across files', async () => {
  const client = await setup();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'excl-lsp-cn-keys-'));
  try {
    const cases = [
      { name: 'inferred empty string', text: 'cfg={"名字"="张三" "年龄"=18}\nprint($cfg[""])\n', line: 1, char: 'print($cfg["'.length, expected: ['名字', '年龄'] },
      { name: 'inferred prefix string', text: 'cfg={"名字"="张三" "年龄"=18}\nprint($cfg["名"])\n', line: 1, char: 'print($cfg["名'.length, expected: ['名字'] },
      { name: 'inferred plain bracket', text: 'cfg={"名字"="张三" "年龄"=18}\nprint($cfg[])\n', line: 1, char: 'print($cfg['.length, expected: ['名字', '年龄'] },
      { name: 'nested Chinese key', text: 'cfg={"信息"={"标题"="x"}}\nprint($cfg["信息"][""])\n', line: 1, char: 'print($cfg["信息"]["'.length, expected: ['标题'] },
      { name: 'explicit Chinese object type', text: 'cfg:{"名字":string "年龄":number}={"名字"="张三" "年龄"=18}\nprint($cfg[""])\n', line: 1, char: 'print($cfg["'.length, expected: ['名字', '年龄'] },
    ];
    for (const item of cases) {
      const filePath = path.join(dir, `case-${item.name.replace(/\s+/g, '-')}.excl`);
      const uri = pathToFileURL(filePath).href;
      const wait = client.waitDiagnostics(uri);
      fs.writeFileSync(filePath, item.text, 'utf8');
      client.notify('textDocument/didOpen', { textDocument: { uri, languageId: 'excl', version: 1, text: item.text } });
      await wait;
      const completion = await client.request('textDocument/completion', {
        textDocument: { uri },
        position: { line: item.line, character: item.char },
      });
      assert.deepEqual(completion.items.map((entry) => entry.label).sort(), [...item.expected].sort(), item.name);
      if (item.name === 'inferred prefix string') {
        assert.equal(completion.items[0].textEdit.newText, '名字', item.name);
      }
      if (item.name === 'inferred plain bracket') {
        const names = completion.items.map((entry) => entry.textEdit.newText).sort();
        assert.deepEqual(names, ['"名字"', '"年龄"'].sort(), item.name);
      }
    }
    const libPath = path.join(dir, 'lib.excl');
    const mainPath = path.join(dir, 'main.excl');
    fs.writeFileSync(libPath, 'cfg={"名字"="张三"}\n', 'utf8');
    const mainText = '#include "lib.excl"\nprint($cfg[""])\n';
    fs.writeFileSync(mainPath, mainText, 'utf8');
    const mainUri = pathToFileURL(mainPath).href;
    const wait = client.waitDiagnostics(mainUri);
    client.notify('textDocument/didOpen', { textDocument: { uri: mainUri, languageId: 'excl', version: 1, text: mainText } });
    await wait;
    const cross = await client.request('textDocument/completion', {
      textDocument: { uri: mainUri },
      position: { line: 1, character: 'print($cfg["'.length },
    });
    assert.deepEqual(cross.items.map((entry) => entry.label), ['名字']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    await client.close();
  }
});

test('EXCL LSP: multi-token macros highlight the whole key as macro', async () => {
  const client = await setup();
  try {
    const uri = pathToFileURL('/tmp/excl-macro-token-seq.excl').href;
    const text = '#define 123abc word\nprint(123abc)\n';
    const wait = client.waitDiagnostics(uri);
    client.notify('textDocument/didOpen', {
      textDocument: { uri, languageId: 'excl', version: 1, text },
    });
    await wait;
    const legend = client.initializeResult.capabilities.semanticTokensProvider?.legend;
    assert.ok(legend, 'semantic tokens capability present');
    const semantic = await client.request('textDocument/semanticTokens/full', { textDocument: { uri } });
    const tokens = decodeSemanticTokens(semantic, legend.tokenTypes);
    assert.deepEqual(
      tokens.map((token) => `${token.line}:${token.character}:${token.length}:${token.type}`),
      ['1:0:5:builtinFunction', '1:6:6:macro'],
    );
  } finally {
    await client.close();
  }
});

test('EXCL LSP: generic, recursive, literal, fn and Record types stay highlighted and complete', async () => {
  const client = await setup();
  try {
    const uri = pathToFileURL('/tmp/excl-type-system.excl').href;
    const text = `type<T>(T[])("List")
type<{value:number next:Node|null}>("Node")
k:Record<"a"|"b" number>={a=1 b=2}
f:fn(number number)->number=fn(x:number y:number { return(1) })
print($k.)
`;
    const wait = client.waitDiagnostics(uri);
    client.notify('textDocument/didOpen', {
      textDocument: { uri, languageId: 'excl', version: 1, text },
    });
    await wait;
    const symbols = await client.request('textDocument/documentSymbol', { textDocument: { uri } });
    const names = symbols.map((s) => s.name);
    assert.ok(names.includes('List'), JSON.stringify(names));
    assert.ok(names.includes('Node'), JSON.stringify(names));

    const completion = await client.request('textDocument/completion', {
      textDocument: { uri },
      position: { line: 4, character: 'print($k.'.length },
    });
    const labels = completion.items.map((item) => item.label).sort();
    assert.deepEqual(labels, ['a', 'b']);

    const legend = client.initializeResult.capabilities.semanticTokensProvider?.legend;
    const semantic = await client.request('textDocument/semanticTokens/full', { textDocument: { uri } });
    const tokens = decodeSemanticTokens(semantic, legend.tokenTypes);
    const at = (line, word) => tokens.find((t) => t.line === line && t.character === text.split('\n')[line].indexOf(word) && t.type === 'type');
    assert.ok(at(2, 'Record'), JSON.stringify(tokens.filter((t) => t.line === 2)));
    assert.ok(at(2, '"a"'), JSON.stringify(tokens.filter((t) => t.line === 2)));
    assert.ok(at(3, 'fn'), JSON.stringify(tokens.filter((t) => t.line === 3)));
  } finally {
    await client.close();
  }
});
