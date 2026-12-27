import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  CompletionItem,
  CompletionItemKind,
  CompletionList,
  createConnection,
  Diagnostic,
  DiagnosticSeverity,
  DocumentSymbol,
  Hover,
  InitializeParams,
  InitializeResult,
  InsertTextFormat,
  Location,
  MarkupKind,
  Position,
  ProposedFeatures,
  Range,
  RenameParams,
  SymbolKind,
  TextDocumentPositionParams,
  TextDocuments,
  TextDocumentSyncKind,
  WorkspaceEdit,
  PrepareRenameParams,
  DidChangeConfigurationNotification,
} from 'vscode-languageserver/node';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { compileExcl } from './vendor/excl/compiler.ts';
import { lex } from './vendor/excl/lexer.ts';
import type { Dictionary, WordEntry } from './vendor/xcl/dictionary.ts';
import { loadDictionary } from './vendor/xcl/loadDictionary.ts';
import { evalNode, parseDslResult, modifiersFor } from './vendor/xcl/dsl.ts';
import {
  DSL_FUNCTIONS,
  dslCompletionContext,
  functionSignature,
} from './server/dslCompletion.ts';

const connection = createConnection(ProposedFeatures.all);
const documents = new TextDocuments(TextDocument);

interface ServerSettings {
  disableWarnings: boolean;
  diagnosticsEnabled: boolean;
}

let settings: ServerSettings = { disableWarnings: false, diagnosticsEnabled: true };
let xclDictionary: Dictionary | null = null;

function dictionary(): Dictionary {
  if (!xclDictionary) {
    xclDictionary = loadDictionary(path.join(__dirname, 'data', 'words.json'));
  }
  return xclDictionary;
}

function applySettings(raw: unknown): void {
  const value = (raw as { exclXcl?: Record<string, unknown> } | undefined)?.exclXcl ?? raw;
  if (!value || typeof value !== 'object') return;
  const record = value as Record<string, unknown>;
  const diagnostics = (record.diagnostics as Record<string, unknown> | undefined) ?? {};
  const disableWarnings =
    diagnostics.disableWarnings ?? record['diagnostics.disableWarnings'] ?? record.disableWarnings;
  const diagnosticsEnabled =
    diagnostics.enable ?? record['diagnostics.enable'] ?? record.diagnosticsEnabled;
  if (typeof disableWarnings === 'boolean') settings.disableWarnings = disableWarnings;
  if (typeof diagnosticsEnabled === 'boolean') settings.diagnosticsEnabled = diagnosticsEnabled;
}

/* ================================================================== *
 * EXCL 内建函数文档与补全
 * ================================================================== */

interface BuiltinDoc {
  signature: string;
  summary: string;
}

const EXCL_BIN_OPS = [
  'lr',
  'ud',
  'oi',
  'ou',
  'od',
  'ol',
  'or',
  'our',
  'oul',
  'odr',
  'odl',
  'over',
];
const EXCL_UN_OPS = ['d', 'vd', 't', 'q', 'shrink', 'flr', 'fud', 'fb'];
const MODIFIERS = ['eq', 'first', 'second', 'spaced', 'tight', 'tighter', 'more', 'less', 'tiny'];

const EXCL_BUILTINS: Record<string, BuiltinDoc> = {
  add: { signature: 'add(a b)', summary: '两个 number 相加，或两个 string 拼接。' },
  sub: { signature: 'sub(a b)', summary: '两个 number 相减。' },
  mul: { signature: 'mul(a b)', summary: '两个 number 相乘。' },
  div: { signature: 'div(a b)', summary: '两个 number 相除；除数为 0 报错。' },
  mod: { signature: 'mod(a b)', summary: '两个 number 取余；除数为 0 报错。' },
  abs: { signature: 'abs(x)', summary: 'number 绝对值。' },
  floor: { signature: 'floor(x)', summary: '向下取整。' },
  ceil: { signature: 'ceil(x)', summary: '向上取整。' },
  round: { signature: 'round(x)', summary: '四舍五入到最近整数。' },
  lt: { signature: 'lt(a b)', summary: 'a < b，返回 bool。' },
  gt: { signature: 'gt(a b)', summary: 'a > b，返回 bool。' },
  le: { signature: 'le(a b)', summary: 'a <= b，返回 bool。' },
  ge: { signature: 'ge(a b)', summary: 'a >= b，返回 bool。' },
  eq: { signature: 'eq(a b)', summary: '深比较两个值，返回 bool。' },
  ne: { signature: 'ne(a b)', summary: '深比较不等，返回 bool。' },
  not: { signature: 'not(x)', summary: '按真值取反，返回 bool。' },
  and: { signature: 'and(a b ...)', summary: '逻辑与，短路求值，至少 1 个参数。' },
  or: { signature: 'or(a b ...)', summary: '逻辑或，短路求值，至少 1 个参数。' },
  nand: { signature: 'nand(a b ...)', summary: '逻辑与非，至少 1 个参数。' },
  nor: { signature: 'nor(a b ...)', summary: '逻辑或非，至少 1 个参数。' },
  xor: { signature: 'xor(a b ...)', summary: '逻辑异或（奇数个真为真）。' },
  xnor: { signature: 'xnor(a b ...)', summary: '逻辑同或（偶数个真为真）。' },
  toBool: { signature: 'toBool(x)', summary: '按真值规则转换为 bool。' },
  toWord: { signature: 'toWord(x)', summary: '显式转换为 XCL word（联合类型消歧用）。' },
  join: { signature: 'join(a b ...)', summary: '显式打包为数组；数组参数展开一层，至少 1 个参数。' },
  pack: { signature: 'pack(a b ...)', summary: '显式打包为数组；可无参数，pack() 返回 []，可打包多返回值。' },
  slice: { signature: 'slice(x start [end])', summary: '数组/字符串切片，支持负索引。' },
  indexOf: { signature: 'indexOf(container needle)', summary: '数组查找元素 / 字符串查找子串，返回下标或 -1。' },
  contains: { signature: 'contains(container needle)', summary: '数组包含 / 字符串包含 / 对象包含键，返回 bool。' },
  push: { signature: 'push(arr ...values)', summary: '追加元素并返回同一数组。' },
  range: { signature: 'range([start] end [step])', summary: '生成整数数组；步长不能为 0。' },
  has: { signature: 'has(target key)', summary: '对象是否有键 / 数组是否有下标，返回 bool。' },
  get: { signature: 'get(target key [default])', summary: '安全读取对象/数组/字符串；缺失返回 default 或 null。' },
  set: { signature: 'set(target key value)', summary: '写对象字段或数组下标，返回 target。' },
  del: { signature: 'del(target key)', summary: '删除对象键或数组元素（数组会前移），返回 bool。' },
  keys: { signature: 'keys(x)', summary: '对象返回字符串键数组，数组返回下标数组。' },
  getKeys: { signature: 'getKeys(x)', summary: '同 keys(x)：对象键数组 / 数组下标数组。' },
  values: { signature: 'values(x)', summary: '对象返回值数组（按插入顺序），数组返回浅拷贝。' },
  merge: { signature: 'merge(a b ...)', summary: '浅合并多个对象为新对象，后者覆盖前者。' },
  split: { signature: 'split(s sep)', summary: '字符串按分隔符拆分；sep 为空串时按码点拆分。' },
  replace: { signature: 'replace(s from to)', summary: '替换字符串中第一次出现的 from。' },
  upper: { signature: 'upper(s)', summary: '字符串转大写。' },
  lower: { signature: 'lower(s)', summary: '字符串转小写。' },
  trim: { signature: 'trim(s)', summary: '去掉字符串首尾空白。' },
  toString: { signature: 'toString(x)', summary: '任意值转字符串。' },
  unpack: { signature: 'unpack(arr)', summary: '数组转为多返回值。' },
  getLength: { signature: 'getLength(x)', summary: '数组/字符串/对象长度（对象为键数）。' },
  typeof: { signature: 'typeof(x)', summary: '返回类型名字符串。' },
  require: { signature: 'require(path)', summary: '加载另一个 EXCL 文件并返回其顶层 return 值；无顶层 return 返回 null。' },
  print: { signature: 'print(...)', summary: '编译期打印（stderr 前缀 [print]），返回 null。' },
  error: { signature: 'error(msg)', summary: '抛出可被 try 捕获的编译期错误。' },
  return: { signature: 'return(...)', summary: '函数/模块返回（可展开多返回值）。' },
  if: { signature: 'if(cond thenFn [elseFn])', summary: '按真值惰性调用 thunk。' },
  while: { signature: 'while(condFn bodyFn)', summary: '编译期循环，两个参数都是 thunk。' },
  try: { signature: 'try(bodyFn handlerFn)', summary: '捕获编译期错误并以错误字符串调用 handlerFn。' },
  line: { signature: 'line()', summary: '返回特殊 word `newline`，可经自定义函数传递，在顶层输出为换行。' },
  exp: { signature: 'exp(word number)', summary: 'XCL 结构函数：指数（第二个参数为数字）。' },
  ...Object.fromEntries(
    EXCL_BIN_OPS.map((op) => [
      op,
      {
        signature: `${op}(word word${modifiersFor(op).length ? ` [modifier: ${modifiersFor(op).join(' / ')}]` : ''})`,
        summary: `XCL 二元结构函数 ${op}；返回普通 word。`,
      },
    ]),
  ),
  ...Object.fromEntries(
    EXCL_UN_OPS.map((op) => [op, { signature: `${op}(word)`, summary: `XCL 一元结构函数 ${op}；返回普通 word。` }]),
  ),
};

const EXCL_TYPES: Record<string, string> = {
  word: 'XCL 文字词（包括空槽 |、newline 与 XCL 结构函数返回的复合词）。',
  number: '数值类型。',
  string: '字符串类型（双引号字符串）。',
  bool: '布尔类型（true / false）。',
  null: '空值类型（表达式中的 -）。',
  void: '无返回值。',
  any: '任意类型，与任意类型互相可赋值。',
  function: '函数类型。',
  object: '动态键值对象，字面量 { a="b" }，支持 $o.a / $o["a"]。',
  Array: '数组泛型：Array<T> 等价于 T[]。',
};

const EXCL_KEYWORD_INFO: Record<string, string> = {
  fn: '函数字面量：`fn(a:number b:number=2 { ... })`。',
  return: '从函数或文件模块返回；文件顶层 return 是模块返回值。',
  type: '类型别名声明：`type<Array<word[3]>>("MyType")`。',
  true: '布尔字面量 true。',
  false: '布尔字面量 false。',
  if: '条件 thunk：`if(cond thenFn [elseFn])`。',
  while: '循环 thunk：`while(condFn bodyFn)`，受 maxLoopIterations 保护。',
  try: '错误捕获：`try(bodyFn handlerFn)`，handler 接收 err:string。',
  newline: '特殊 word 值；顶层输出时转换为排版换行。line() 返回它。',
  '#define': '模板宏：`#define <记号> <替换序列>`，整行读取，只在顶层模板位置展开。',
  '#include': '文本级复制粘贴：`#include "文件"`，在词法分析前原样展开。',
};

const EXCL_RESERVED = new Set([
  ...Object.keys(EXCL_BUILTINS),
  ...Object.keys(EXCL_TYPES),
  'fn',
  'return',
  'type',
  'true',
  'false',
  'newline',
  'if',
  'while',
  'try',
]);

/* ================================================================== *
 * EXCL 符号扫描（用于补全 / 跳转定义 / 重命名 / 文档符号）
 * ================================================================== */

interface ExclSymbol {
  name: string;
  kind: 'variable' | 'function' | 'type' | 'macro' | 'parameter';
  offset: number;
  endOffset: number;
  line: number;
  detail: string;
}

function lineStartsOf(text: string): number[] {
  const starts: number[] = [0];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\n') starts.push(i + 1);
  }
  return starts;
}

function collectExclSymbols(text: string): ExclSymbol[] {
  const symbols: ExclSymbol[] = [];
  const lines = text.split('\n');
  let lineStart = 0;
  const add = (name: string, kind: ExclSymbol['kind'], index: number, line: number, detail = '') => {
    const offset = lineStart + index;
    symbols.push({ name, kind, offset, endOffset: offset + name.length, line, detail });
  };
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
    const line = lines[lineIndex];
    const lineNo = lineIndex + 1;

    const macro = /^(\s*#define\s+)(\S+)/.exec(line);
    if (macro) {
      add(macro[2], 'macro', macro[1].length, lineNo, '宏');
    }

    const typeAlias = /\btype<(.+?)>\s*\(\s*"([^"]+)"\s*\)/g;
    let typeMatch: RegExpExecArray | null;
    while ((typeMatch = typeAlias.exec(line)) !== null) {
      const name = typeMatch[2];
      const nameIndex = line.indexOf(`"${name}"`, typeMatch.index) + 1;
      add(name, 'type', nameIndex, lineNo, `type<${typeMatch[1].trim()}>`);
    }

    // 行首的变量/函数声明：name=..., name:=..., name:Type=..., name:Type
    const assign =
      /^(\s*)([A-Za-z_][A-Za-z0-9_]*)\s*(?:(?::([^=\n]*))?=(?!=)|:=)/.exec(line) ??
      /^(\s*)([A-Za-z_][A-Za-z0-9_]*):([^=\n]*)$/.exec(line);
    if (assign) {
      const name = assign[2];
      const nameIndex = line.indexOf(name, assign[1].length);
      const typeText = (assign[3] ?? '').trim();
      const afterEq = line.slice(line.indexOf('=', assign[0].length - 1) + 1);
      const isFunction = /\bfn\s*\(/.test(afterEq) || /^\s*fn\b/.test(afterEq);
      const detail = isFunction
        ? `函数${typeText ? `: ${typeText}` : ''}`
        : `变量${typeText ? `: ${typeText}` : ''}`;
      add(name, isFunction ? 'function' : 'variable', nameIndex, lineNo, detail);
    }

    // 函数参数：fn(a:Type b:Type=default { ... })
    const fnRegex = /\bfn\s*\(/g;
    let fnMatch: RegExpExecArray | null;
    while ((fnMatch = fnRegex.exec(line)) !== null) {
      const open = fnMatch.index + fnMatch[0].length - 1;
      let depth = 0;
      let close = open;
      for (let i = open; i < line.length; i++) {
        if (line[i] === '(') depth++;
        else if (line[i] === ')') {
          depth--;
          if (depth === 0) {
            close = i;
            break;
          }
        }
      }
      if (close <= open) continue;
      const header = line.slice(open + 1, close);
      const paramRegex = /([A-Za-z_][A-Za-z0-9_]*)\s*:(?!:)/g;
      let paramMatch: RegExpExecArray | null;
      while ((paramMatch = paramRegex.exec(header)) !== null) {
        const name = paramMatch[1];
        add(name, 'parameter', open + 1 + paramMatch.index, lineNo, '参数');
      }
    }

    lineStart += line.length + 1;
  }
  return symbols;
}

function findSymbol(symbols: ExclSymbol[], name: string, cursorOffset: number): ExclSymbol | undefined {
  const candidates = symbols.filter((symbol) => symbol.name === name);
  if (candidates.length === 0) return undefined;
  const before = candidates.filter((symbol) => symbol.offset <= cursorOffset);
  return before.length > 0 ? before[before.length - 1] : candidates[0];
}

function identifierAt(text: string, offset: number, allowDots = false): {
  name: string;
  start: number;
  end: number;
  hasDollar: boolean;
} | null {
  const isPart = (char: string) => (allowDots ? /[A-Za-z0-9_.]/ : /[A-Za-z0-9_]/).test(char);
  let start = Math.max(0, Math.min(offset, text.length));
  let end = start;
  if (text[start] === '$' && isPart(text[start + 1] ?? '')) start++;
  while (start > 0 && isPart(text[start - 1])) start--;
  while (end < text.length && isPart(text[end])) end++;
  if (start >= end) return null;
  const name = text.slice(start, end);
  if (!/^[A-Za-z_]/.test(name)) return null;
  const hasDollar = start > 0 && text[start - 1] === '$';
  return { name, start, end, hasDollar };
}

function quoteRanges(line: string): { start: number; end: number; content: string }[] {
  const ranges: { start: number; end: number; content: string }[] = [];
  const regex = /"(?:\\.|[^"\\])*"/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(line)) !== null) {
    let content = match[0].slice(1, -1);
    try {
      content = JSON.parse(`"${content}"`) as string;
    } catch {
      // 保持原始内容
    }
    ranges.push({ start: match.index, end: match.index + match[0].length, content });
  }
  return ranges;
}

/* ================================================================== *
 * 诊断
 * ================================================================== */

function diagnosticRangeForLineCol(
  doc: TextDocument,
  line1: number,
  col1: number,
  lengthHint = 1,
): Range {
  const line = Math.max(0, Math.min(line1 - 1, doc.lineCount - 1));
  const lineText = doc.getText().split('\n')[line] ?? '';
  const character = Math.max(0, Math.min(col1 - 1, lineText.length));
  const rest = lineText.slice(character);
  const token = /^[A-Za-z0-9_$|]+/.exec(rest)?.[0];
  const length = Math.max(1, token ? token.length : lengthHint);
  return Range.create(line, character, line, Math.min(lineText.length, character + length));
}

function validateExcl(doc: TextDocument, text: string): Diagnostic[] {
  let sourcePath: string | undefined;
  try {
    if (doc.uri.startsWith('file://')) sourcePath = fileURLToPath(doc.uri);
  } catch {
    sourcePath = undefined;
  }
  let result;
  try {
    result = compileExcl(text, { sourcePath, disableWarnings: settings.disableWarnings });
  } catch (error) {
    return [
      {
        severity: DiagnosticSeverity.Error,
        source: 'excl',
        message: error instanceof Error ? error.message : String(error),
        range: Range.create(0, 0, 0, 1),
      },
    ];
  }
  return result.diagnostics.map((item) => ({
    severity: item.severity === 'error' ? DiagnosticSeverity.Error : DiagnosticSeverity.Warning,
    source: 'excl',
    code: item.severity === 'warning' ? 'missing-dollar' : undefined,
    message: item.message,
    range: diagnosticRangeForLineCol(doc, item.line, item.col),
  }));
}

function validateXcl(doc: TextDocument, text: string): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  if (!text.trim()) {
    return [
      {
        severity: DiagnosticSeverity.Error,
        source: 'xcl',
        message: '请输入 XCL',
        range: Range.create(0, 0, 0, 1),
      },
    ];
  }
  if (text.length > 4096) {
    diagnostics.push({
      severity: DiagnosticSeverity.Error,
      source: 'xcl',
      message: 'XCL 最多 4096 字符',
      range: Range.create(doc.positionAt(4096), doc.positionAt(text.length)),
    });
  }
  const dict = dictionary();
  const result = parseDslResult(text, dict);
  for (const err of result.errors) {
    const start = doc.positionAt(Math.max(0, Math.min(err.pos, text.length)));
    const end = doc.positionAt(Math.max(Math.min(err.end, text.length), Math.min(err.pos + 1, text.length)));
    diagnostics.push({
      severity: DiagnosticSeverity.Error,
      source: 'xcl',
      message: err.message,
      range: Range.create(start, end.line === start.line && end.character <= start.character ? Position.create(end.line, end.character + 1) : end),
    });
  }
  if (result.errors.length > 0) return diagnostics;
  let total = 0;
  for (const node of result.nodes) {
    if (node.kind === 'line') continue;
    try {
      const shape = evalNode(node, dict);
      total += shape.length;
      if (node.kind === 'exp' && Math.abs(node.power) > 64) {
        diagnostics.push({
          severity: DiagnosticSeverity.Error,
          source: 'xcl',
          message: '指数绝对值不能超过 64',
          range: Range.create(0, 0, 0, 1),
        });
      }
      for (const stroke of shape) {
        for (const point of stroke) {
          if (point.some((c) => !Number.isFinite(c))) {
            diagnostics.push({
              severity: DiagnosticSeverity.Error,
              source: 'xcl',
              message: '字形包含无效坐标',
              range: Range.create(0, 0, 0, 1),
            });
            break;
          }
        }
      }
    } catch (error) {
      diagnostics.push({
        severity: DiagnosticSeverity.Error,
        source: 'xcl',
        message: error instanceof Error ? error.message : String(error),
        range: Range.create(0, 0, 0, 1),
      });
    }
  }
  if (total === 0) {
    diagnostics.push({
      severity: DiagnosticSeverity.Error,
      source: 'xcl',
      message: 'XCL 必须包含可见字形',
      range: Range.create(0, 0, 0, 1),
    });
  }
  if (total > 16384) {
    diagnostics.push({
      severity: DiagnosticSeverity.Error,
      source: 'xcl',
      message: 'XCL 展开后总计不能超过 16384 笔画',
      range: Range.create(0, 0, 0, 1),
    });
  }
  return diagnostics;
}

function validate(doc: TextDocument): void {
  if (!settings.diagnosticsEnabled) {
    connection.sendDiagnostics({ uri: doc.uri, diagnostics: [] });
    return;
  }
  const text = doc.getText();
  let diagnostics: Diagnostic[] = [];
  try {
    if (doc.languageId === 'excl') diagnostics = validateExcl(doc, text);
    else if (doc.languageId === 'xcl') diagnostics = validateXcl(doc, text);
  } catch (error) {
    diagnostics = [
      {
        severity: DiagnosticSeverity.Error,
        source: doc.languageId,
        message: error instanceof Error ? error.message : String(error),
        range: Range.create(0, 0, 0, 1),
      },
    ];
  }
  connection.sendDiagnostics({ uri: doc.uri, diagnostics });
}

/* ================================================================== *
 * EXCL 补全 / 悬停 / 定义 / 重命名 / 文档符号
 * ================================================================== */

function completeExcl(doc: TextDocument, position: Position): CompletionList {
  const text = doc.getText();
  const offset = doc.offsetAt(position);
  const lineStart = text.lastIndexOf('\n', offset - 1) + 1;
  const before = text.slice(lineStart, offset);
  const items: CompletionItem[] = [];

  const directive = /^\s*#\w*$/.exec(before);
  if (directive) {
    const hashIndex = lineStart + before.indexOf('#');
    const range = Range.create(doc.positionAt(hashIndex), doc.positionAt(offset));
    items.push(
      {
        label: '#define',
        kind: CompletionItemKind.Snippet,
        detail: '模板宏',
        documentation: { kind: MarkupKind.Markdown, value: EXCL_KEYWORD_INFO['#define'] },
        insertText: '#define ${1:macro} ${0:replacement}',
        insertTextFormat: InsertTextFormat.Snippet,
        textEdit: { range, newText: '#define ${1:macro} ${0:replacement}' },
        sortText: '0_define',
      },
      {
        label: '#include',
        kind: CompletionItemKind.Snippet,
        detail: '文本级包含',
        documentation: { kind: MarkupKind.Markdown, value: EXCL_KEYWORD_INFO['#include'] },
        insertText: '#include "${1:file.excl}"',
        insertTextFormat: InsertTextFormat.Snippet,
        textEdit: { range, newText: '#include "${1:file.excl}"' },
        sortText: '0_include',
      },
    );
    return { isIncomplete: false, items };
  }

  let start = offset;
  while (start > 0 && /[A-Za-z0-9_]/.test(text[start - 1])) start--;
  const range = Range.create(doc.positionAt(start), doc.positionAt(offset));
  const hasDollar = start > 0 && text[start - 1] === '$';
  const prefix = text.slice(start, offset);

  const symbols = collectExclSymbols(text);
  const seenLocal = new Set<string>();
  for (const symbol of symbols) {
    if (seenLocal.has(symbol.name)) continue;
    seenLocal.add(symbol.name);
    items.push({
      label: symbol.name,
      kind:
        symbol.kind === 'function'
          ? CompletionItemKind.Function
          : symbol.kind === 'type'
            ? CompletionItemKind.Interface
            : symbol.kind === 'macro'
              ? CompletionItemKind.Operator
              : CompletionItemKind.Variable,
      detail: symbol.detail || symbol.kind,
      documentation: `当前文件${symbol.kind === 'type' ? '类型别名' : symbol.kind === 'macro' ? '宏' : symbol.kind === 'parameter' ? '参数' : '标识符'}：${symbol.name}`,
      insertText: symbol.name,
      sortText: `1_${symbol.name}`,
      filterText: symbol.name,
    });
  }

  if (!hasDollar) {
    for (const [name, info] of Object.entries(EXCL_BUILTINS)) {
      items.push({
        label: name,
        kind: CompletionItemKind.Function,
        detail: info.signature,
        documentation: { kind: MarkupKind.Markdown, value: `\`${info.signature}\`\n\n${info.summary}` },
        insertText: name,
        sortText: `2_${name}`,
      });
    }
    for (const [name, docText] of Object.entries(EXCL_TYPES)) {
      const insert =
        name === 'Array' ? 'Array<${1:T}>' : name;
      items.push({
        label: name,
        kind: CompletionItemKind.TypeParameter,
        detail: name === 'Array' ? 'Array<T>' : name,
        documentation: { kind: MarkupKind.Markdown, value: docText },
        insertText: insert,
        insertTextFormat: name === 'Array' ? InsertTextFormat.Snippet : InsertTextFormat.PlainText,
        textEdit: {
          range,
          newText: insert,
        },
        sortText: `3_${name}`,
      });
    }
    const snippets: CompletionItem[] = [
      {
        label: 'fn',
        kind: CompletionItemKind.Snippet,
        detail: 'fn(params { ... })',
        documentation: { kind: MarkupKind.Markdown, value: EXCL_KEYWORD_INFO.fn },
        insertText: 'fn(${1:a:number} { ${0} })',
        insertTextFormat: InsertTextFormat.Snippet,
        textEdit: { range, newText: 'fn(${1:a:number} { ${0} })' },
        sortText: '4_fn',
      },
      {
        label: 'type ("Name")',
        kind: CompletionItemKind.Snippet,
        detail: 'type<T>("Name")',
        documentation: { kind: MarkupKind.Markdown, value: EXCL_KEYWORD_INFO.type },
        insertText: 'type<${1:Array<word>}>("${2:MyType}")',
        insertTextFormat: InsertTextFormat.Snippet,
        textEdit: { range, newText: 'type<${1:Array<word>}>("${2:MyType}")' },
        sortText: '4_type',
      },
    ];
    items.push(...snippets);
    for (const name of ['return', 'true', 'false', 'newline']) {
      items.push({
        label: name,
        kind: CompletionItemKind.Keyword,
        detail: 'EXCL 关键字',
        documentation: { kind: MarkupKind.Markdown, value: EXCL_KEYWORD_INFO[name] ?? '' },
        insertText: name,
        sortText: `4_${name}`,
      });
    }
    for (const modifier of MODIFIERS) {
      items.push({
        label: modifier,
        kind: CompletionItemKind.EnumMember,
        detail: 'XCL 结构修饰符',
        insertText: modifier,
        sortText: `5_${modifier}`,
      });
    }
  }

  // 只在有前缀时做轻量过滤，避免部分客户端大小写/模糊过滤差异
  const lowerPrefix = prefix.toLowerCase();
  const filtered = lowerPrefix
    ? items.filter((item) => item.label.toLowerCase().includes(lowerPrefix))
    : items;
  return { isIncomplete: false, items: filtered };
}

function hoverExcl(doc: TextDocument, position: Position): Hover | null {
  const text = doc.getText();
  const offset = doc.offsetAt(position);
  const ident = identifierAt(text, offset);
  if (ident) {
    const builtin = EXCL_BUILTINS[ident.name];
    if (builtin) {
      return {
        contents: {
          kind: MarkupKind.Markdown,
          value: `\`\`\`excl\n${builtin.signature}\n\`\`\`\n\n${builtin.summary}`,
        },
        range: Range.create(doc.positionAt(ident.start), doc.positionAt(ident.end)),
      };
    }
    const typeDoc = EXCL_TYPES[ident.name];
    if (typeDoc) {
      return {
        contents: { kind: MarkupKind.Markdown, value: `**${ident.name}**\n\n${typeDoc}` },
        range: Range.create(doc.positionAt(ident.start), doc.positionAt(ident.end)),
      };
    }
    if (EXCL_KEYWORD_INFO[ident.name]) {
      return {
        contents: { kind: MarkupKind.Markdown, value: `**${ident.name}**\n\n${EXCL_KEYWORD_INFO[ident.name]}` },
        range: Range.create(doc.positionAt(ident.start), doc.positionAt(ident.end)),
      };
    }
    const symbol = findSymbol(collectExclSymbols(text), ident.name, offset);
    if (symbol) {
      const kindLabel =
        symbol.kind === 'function'
          ? '函数'
          : symbol.kind === 'type'
            ? '类型别名'
            : symbol.kind === 'macro'
              ? '宏'
              : symbol.kind === 'parameter'
                ? '参数'
                : '变量';
      return {
        contents: {
          kind: MarkupKind.Markdown,
          value: `**${kindLabel}** \`${symbol.name}\`\n\n${symbol.detail || ''}`,
        },
        range: Range.create(doc.positionAt(ident.start), doc.positionAt(ident.end)),
      };
    }
  }
  return null;
}

function filePathDefinition(doc: TextDocument, text: string, offset: number): Location | null {
  try {
    if (doc.uri.startsWith('file://')) {
      const dir = path.dirname(fileURLToPath(doc.uri));
      const lineStart = text.lastIndexOf('\n', offset - 1) + 1;
      const lineEndRaw = text.indexOf('\n', offset);
      const lineEnd = lineEndRaw === -1 ? text.length : lineEndRaw;
      const line = text.slice(lineStart, lineEnd);
      const col = offset - lineStart;
      const isInclude = /^\s*#include\b/.test(line);
      const isRequire = /require\s*\(/.test(line);
      if (isInclude || isRequire) {
        for (const quote of quoteRanges(line)) {
          if (col >= quote.start && col <= quote.end) {
            const target = path.resolve(dir, quote.content);
            return Location.create(pathToFileURL(target).href, Range.create(0, 0, 0, 0));
          }
        }
      }
    }
  } catch {
    // 忽略文件路径解析失败
  }
  return null;
}

function definitionExcl(doc: TextDocument, position: Position): Location | null {
  const text = doc.getText();
  const offset = doc.offsetAt(position);
  const pathLocation = filePathDefinition(doc, text, offset);
  if (pathLocation) return pathLocation;
  const ident = identifierAt(text, offset);
  if (!ident) return null;
  const symbol = findSymbol(collectExclSymbols(text), ident.name, offset);
  if (!symbol) return null;
  return Location.create(
    doc.uri,
    Range.create(doc.positionAt(symbol.offset), doc.positionAt(symbol.endOffset)),
  );
}

function symbolKindOf(symbol: ExclSymbol): SymbolKind {
  switch (symbol.kind) {
    case 'function':
      return SymbolKind.Function;
    case 'type':
      return SymbolKind.Interface;
    case 'macro':
      return SymbolKind.Constant;
    case 'parameter':
      return SymbolKind.Variable;
    default:
      return SymbolKind.Variable;
  }
}

function documentSymbolsExcl(doc: TextDocument): DocumentSymbol[] {
  const text = doc.getText();
  const symbols = collectExclSymbols(text);
  const lines = text.split('\n');
  return symbols.map((symbol) => {
    const line = Math.max(0, Math.min(symbol.line - 1, lines.length - 1));
    const lineEnd = lines[line].length;
    return DocumentSymbol.create(
      symbol.name,
      symbol.detail,
      symbolKindOf(symbol),
      Range.create(line, 0, line, lineEnd),
      Range.create(doc.positionAt(symbol.offset), doc.positionAt(symbol.endOffset)),
    );
  });
}

function prepareRenameExcl(doc: TextDocument, position: Position): { range: Range; placeholder: string } | null {
  const text = doc.getText();
  const offset = doc.offsetAt(position);
  const ident = identifierAt(text, offset);
  if (!ident || EXCL_RESERVED.has(ident.name)) return null;
  const symbols = collectExclSymbols(text);
  if (!findSymbol(symbols, ident.name, offset)) return null;
  return {
    range: Range.create(doc.positionAt(ident.start), doc.positionAt(ident.end)),
    placeholder: ident.name,
  };
}

function renameExcl(doc: TextDocument, params: RenameParams): WorkspaceEdit | null {
  const text = doc.getText();
  const offset = doc.offsetAt(params.position);
  const ident = identifierAt(text, offset);
  const newName = params.newName;
  if (!ident || EXCL_RESERVED.has(ident.name)) return null;
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(newName) || EXCL_RESERVED.has(newName)) return null;
  const symbols = collectExclSymbols(text);
  const target = findSymbol(symbols, ident.name, offset);
  if (!target) return null;

  const edits: { range: Range; newText: string }[] = [];
  const addEdit = (start: number, end: number) => {
    if (start >= end || text.slice(start, end) !== ident.name) return;
    if (edits.some((edit) => edit.range.start === doc.positionAt(start) && edit.range.end === doc.positionAt(end))) return;
    edits.push({
      range: Range.create(doc.positionAt(start), doc.positionAt(end)),
      newText: newName,
    });
  };

  try {
    const lexed = lex(text);
    const starts = lineStartsOf(text);
    for (const token of lexed.tokens) {
      const tokenOffset = (starts[token.line - 1] ?? 0) + (token.col - 1);
      if (token.type === 'ident' && token.value === ident.name) {
        addEdit(tokenOffset, tokenOffset + ident.name.length);
      } else if (token.type === 'string' && target.kind === 'type' && token.value === ident.name) {
        const before = text.slice(Math.max(0, tokenOffset - 80), tokenOffset);
        if (/type<.*>\s*\(\s*$/.test(before)) addEdit(tokenOffset + 1, tokenOffset + 1 + ident.name.length);
      }
    }
  } catch {
    // fall through to regex fallback
  }

  if (edits.length === 0) {
    const regex = new RegExp(`(?<![A-Za-z0-9_$])${ident.name}(?![A-Za-z0-9_])`, 'g');
    let match: RegExpExecArray | null;
    while ((match = regex.exec(text)) !== null) {
      addEdit(match.index, match.index + ident.name.length);
    }
  }

  if (edits.length === 0) return null;
  return { changes: { [doc.uri]: edits } };
}

/* ================================================================== *
 * XCL 补全 / 悬停
 * ================================================================== */

function completeXcl(doc: TextDocument, position: Position): CompletionList | null {
  const text = doc.getText();
  const offset = doc.offsetAt(position);
  let start = offset;
  while (start > 0 && /[A-Za-z0-9_.]/.test(text[start - 1])) start--;
  let end = offset;
  while (end < text.length && /[A-Za-z0-9_.]/.test(text[end])) end++;
  const slot = dslCompletionContext(text, offset);
  if (slot.kind === 'none' || slot.kind === 'number') return null;
  const from = Math.min(slot.from, start);
  const to = Math.max(slot.to, end);
  const range = Range.create(doc.positionAt(from), doc.positionAt(to));
  const prefix = text.slice(from, Math.min(offset, to));

  if (slot.kind === 'modifier' && slot.call) {
    return {
      isIncomplete: false,
      items: modifiersFor(slot.call.name).map((label) => ({
        label,
        kind: CompletionItemKind.Keyword,
        detail: `${slot.call?.name} 修饰符`,
        insertText: label,
        range,
        sortText: `0_${label}`,
      })),
    };
  }

  const items: CompletionItem[] = [];
  const dict = dictionary();
  if (!slot.functionName) {
    const lower = prefix.toLowerCase();
    let entries: WordEntry[];
    if (lower.length > 0) {
      entries = dict.entries.filter(
        (entry) => entry.word.toLowerCase().startsWith(lower) || entry.zh.includes(prefix),
      );
    } else {
      entries = dict.entries.filter((entry) => entry.struct === 's');
    }
    for (const entry of entries.slice(0, 400)) {
      items.push({
        label: entry.word,
        kind: CompletionItemKind.Constant,
        detail: `${entry.zh}${entry.struct ? ` · ${entry.struct}` : ''}`,
        documentation: {
          kind: MarkupKind.Markdown,
          value: `**${entry.zh}**\n\n${entry.gloss || entry.note || ''}${entry.struct ? `\n\n结构：\`${entry.struct}\`` : ''}`,
        },
        insertText: entry.word,
        textEdit: { range, newText: entry.word },
        sortText: `2_${entry.word}`,
      });
    }
  }

  for (const fn of DSL_FUNCTIONS) {
    const item: CompletionItem = {
      label: fn,
      kind: CompletionItemKind.Function,
      detail: functionSignature(fn),
      documentation: {
        kind: MarkupKind.Markdown,
        value: `\`${functionSignature(fn)}\`\n\n${xclFunctionDoc(fn)}`,
      },
      insertTextFormat: InsertTextFormat.Snippet,
      textEdit: {
        range,
        newText: slot.functionName ? fn : fn === 'line' ? 'line()$0' : `${fn}($0)`,
      },
      sortText: `0_${fn}`,
    };
    items.push(item);
  }
  return { isIncomplete: false, items };
}

function xclFunctionDoc(fn: string): string {
  if (fn === 'line') return '返回排版换行；只能出现在顶层。';
  if (fn === 'exp') return '指数结构：exp(word number)，指数范围受渲染器限制。';
  if (['d', 'vd', 't', 'q', 'shrink', 'flr', 'fud', 'fb'].includes(fn)) {
    return `XCL 一元结构函数 ${fn}(word)。`;
  }
  const mods = modifiersFor(fn);
  return `XCL 二元结构函数 ${fn}(word word${mods.length ? ` [modifier: ${mods.join(' / ')}]` : ''})。`;
}

function hoverXcl(doc: TextDocument, position: Position): Hover | null {
  const text = doc.getText();
  const offset = doc.offsetAt(position);
  const ident = identifierAt(text, offset, true);
  if (!ident) return null;
  const range = Range.create(doc.positionAt(ident.start), doc.positionAt(ident.end));
  if (DSL_FUNCTIONS.includes(ident.name)) {
    return {
      contents: {
        kind: MarkupKind.Markdown,
        value: `\`\`\`xcl\n${functionSignature(ident.name)}\n\`\`\`\n\n${xclFunctionDoc(ident.name)}`,
      },
      range,
    };
  }
  if (MODIFIERS.includes(ident.name)) {
    return {
      contents: { kind: MarkupKind.Markdown, value: `**修饰符** \`${ident.name}\`\n\n用于 XCL 二元结构函数。` },
      range,
    };
  }
  const entry = dictionary().get(ident.name);
  if (entry) {
    const lines = [`**${entry.word}** — ${entry.zh || '（无中文名）'}`];
    if (entry.gloss) lines.push(entry.gloss);
    if (entry.struct) lines.push(`结构：\`${entry.struct}\``);
    return { contents: { kind: MarkupKind.Markdown, value: lines.join('\n\n') }, range };
  }
  return null;
}

/* ================================================================== *
 * LSP 生命周期
 * ================================================================== */

connection.onInitialize((params: InitializeParams): InitializeResult => {
  applySettings(params.initializationOptions);
  connection.console.info('EXCL / XCL language server initialized');
  return {
    capabilities: {
      textDocumentSync: TextDocumentSyncKind.Incremental,
      completionProvider: {
        resolveProvider: false,
        triggerCharacters: [' ', '(', '.', '$', '#'],
      },
      hoverProvider: true,
      definitionProvider: true,
      renameProvider: { prepareProvider: true },
      documentSymbolProvider: true,
    },
  };
});

connection.onInitialized(() => {
  connection.client.register(DidChangeConfigurationNotification.type, undefined).catch(() => undefined);
  for (const doc of documents.all()) validate(doc);
});

connection.onDidChangeConfiguration((change) => {
  applySettings(change.settings);
  for (const doc of documents.all()) validate(doc);
});

connection.onCompletion((params: TextDocumentPositionParams): CompletionList | null => {
  const doc = documents.get(params.textDocument.uri);
  if (!doc) return null;
  if (doc.languageId === 'excl') return completeExcl(doc, params.position);
  if (doc.languageId === 'xcl') return completeXcl(doc, params.position);
  return null;
});

connection.onHover((params: TextDocumentPositionParams): Hover | null => {
  const doc = documents.get(params.textDocument.uri);
  if (!doc) return null;
  if (doc.languageId === 'excl') return hoverExcl(doc, params.position);
  if (doc.languageId === 'xcl') return hoverXcl(doc, params.position);
  return null;
});

connection.onDefinition((params: TextDocumentPositionParams): Location | null => {
  const doc = documents.get(params.textDocument.uri);
  if (!doc || doc.languageId !== 'excl') return null;
  return definitionExcl(doc, params.position);
});

connection.onPrepareRename((params: PrepareRenameParams) => {
  const doc = documents.get(params.textDocument.uri);
  if (!doc || doc.languageId !== 'excl') return null;
  return prepareRenameExcl(doc, params.position);
});

connection.onRenameRequest((params: RenameParams): WorkspaceEdit | null => {
  const doc = documents.get(params.textDocument.uri);
  if (!doc || doc.languageId !== 'excl') return null;
  return renameExcl(doc, params);
});

connection.onDocumentSymbol((params) => {
  const doc = documents.get(params.textDocument.uri);
  if (!doc) return [];
  if (doc.languageId === 'excl') return documentSymbolsExcl(doc);
  return [];
});

documents.onDidOpen((event) => validate(event.document));
documents.onDidChangeContent((event) => validate(event.document));
documents.onDidClose((event) => {
  connection.sendDiagnostics({ uri: event.document.uri, diagnostics: [] });
});

documents.listen(connection);
connection.listen();