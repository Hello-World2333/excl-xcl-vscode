import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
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
  await client.request('initialize', {
    processId: process.pid,
    rootUri: null,
    capabilities: {},
    initializationOptions: { disableWarnings: false, diagnosticsEnabled: true },
  });
  client.notify('initialized', {});
  return client;
}

test('EXCL LSP: diagnostics, completion, definition, rename, document symbols', async () => {
  const client = await setup();
  try {
  const uri = pathToFileURL('/tmp/excl-smoke.excl').href;
  const text = 'x=1\nprint($x)\n$y\nxx:Array=[]\n';
  const wait = client.waitDiagnostics(uri);
  client.notify('textDocument/didOpen', {
    textDocument: { uri, languageId: 'excl', version: 1, text },
  });
  const diagnostics = await wait;
  assert.ok(diagnostics.some((d) => d.message.includes('未定义的变量：y')), JSON.stringify(diagnostics));
  assert.ok(diagnostics.some((d) => d.message.includes('Array 类型缺少泛型参数')), JSON.stringify(diagnostics));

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
