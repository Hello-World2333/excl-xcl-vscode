import fs from 'node:fs';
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
  SemanticTokensBuilder,
} from 'vscode-languageserver/node';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { compileExcl } from './vendor/excl/compiler.ts';
import { lex, type Token } from './vendor/excl/lexer.ts';
import type { Dictionary, WordEntry } from './vendor/xcl/dictionary.ts';
import { loadDictionary } from './vendor/xcl/loadDictionary.ts';
import { evalNode, parseDslResult, modifiersFor } from './vendor/xcl/dsl.ts';
import { checkXclRenderable, makeSourceLineReader, mapXclPosToExclSource } from './renderCheck.ts';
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

/** 读取文件时优先返回已打开（含未保存）的文本，保证 include/require 与编辑器同步。 */
function readFileOverlay(filePath: string): string | undefined {
  const resolved = path.resolve(filePath);
  for (const open of documents.all()) {
    const openPath = uriToFilePath(open.uri);
    if (openPath && path.resolve(openPath) === resolved) return open.getText();
  }
  try {
    return fs.readFileSync(resolved, 'utf8');
  } catch {
    return undefined;
  }
}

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
  typeof: { signature: 'typeof(x)', summary: '返回类型名字符串；细粒度对象类型与泛型内返回展开的静态类型，同时保留基础类别比较。' },
  cast: { signature: 'cast<Type>(value)', summary: '无视类型兼容检查的强制运行时转换；数组递归转换，联合类型按成员尝试，细粒度对象只重标记类型。' },
  isAssignable: { signature: 'isAssignable<To From>()', summary: '判断 From 类型能否赋值给 To 类型，返回 bool；接收 2 个类型参数、0 个值参数。' },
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
  null: '空值类型与字面量 null。',
  void: '无返回值。',
  any: '任意类型，与任意类型互相可赋值。',
  function: '函数类型。',
  object: '动态键值对象，字面量 { a="b" }，支持 $o.a / $o["a"]；也支持细粒度对象类型 {a:number b:string}（字段冒号紧贴）。',
  modifier: 'XCL 修饰符枚举类型：`modifier` 接受全部内建修饰符，`modifier<eq first>` 只接受列出的修饰符词；可配合 type<...> 定义别名。',
  Array: '数组泛型：Array<T> 等价于 T[]。',
  Record: '键值对象泛型：Record<K V>，K 为键类型（string、数字/字符串字面量或其联合），V 为值类型，例如 Record<string number>、Record<"a"|"b" number>。',
};

const EXCL_KEYWORD_INFO: Record<string, string> = {
  fn: '函数字面量：`fn(a:number b:number=2 { ... })`；泛型函数写成 `fn<T U>(...)`。作为类型时表示函数签名：`fn(number string)->bool`，可变参数写成 `fn(number ...string)->word`。',
  return: '从函数或文件模块返回；文件顶层 return 是模块返回值。',
  type: '类型别名声明：`type<Body>("Name")`；参数化别名写成 `type<T U>(Body)("Name")`，之后可用 `Name<number string>`。别名可递归引用自身。',
  true: '布尔字面量 true。',
  false: '布尔字面量 false。',
  null: '空值字面量 null。',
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
  /** 推断或显式声明的类型文本（变量/参数）。 */
  type?: string;
  /** 函数字面量的签名文本（如 fn(a:number b:string)）。 */
  signature?: string;
}

function rawTokenText(token: Token): string {
  return token.raw ?? token.value;
}

function tokenAdjacentTokens(a: Token | undefined, b: Token | undefined): boolean {
  return Boolean(a && b && a.line === b.line && a.col + rawTokenText(a).length === b.col);
}

function isPunctTokenValue(token: Token | undefined, value: string): boolean {
  return Boolean(token && token.type === 'punct' && token.value === value);
}

function sliceTokenRange(text: string, tokens: Token[], from: number, to: number): string {
  if (from >= to || !tokens[from] || !tokens[to - 1]) return '';
  const start = tokens[from].col - 1;
  const last = tokens[to - 1];
  const end = last.col - 1 + rawTokenText(last).length;
  return text.slice(start, end);
}

function normalizeTypeDisplay(text: string): string {
  return text.trim().replace(/\s+/g, ' ');
}

function stripOuterParens(typeText: string): string {
  let text = typeText.trim();
  while (text.startsWith('(') && text.endsWith(')')) {
    let depth = 0;
    let wrapsAll = true;
    for (let i = 0; i < text.length; i += 1) {
      if (text[i] === '(') depth += 1;
      else if (text[i] === ')') {
        depth -= 1;
        if (depth === 0 && i < text.length - 1) {
          wrapsAll = false;
          break;
        }
      }
    }
    if (!wrapsAll) break;
    text = text.slice(1, -1).trim();
  }
  return text;
}

function arrayTypeOfElem(elemType: string): string {
  const elem = elemType.trim();
  if (!elem) return 'any[]';
  const needsParens = elem.includes('|') && !(elem.startsWith('(') && elem.endsWith(')'));
  return `${needsParens ? `(${elem})` : elem}[]`;
}

function arrayElemTypeOf(typeText: string | undefined): string | undefined {
  if (!typeText) return undefined;
  const text = stripOuterParens(typeText);
  if (text.endsWith('[]')) return stripOuterParens(text.slice(0, -2));
  const generic = /^Array<(.+)>$/.exec(text);
  if (generic) return generic[1].trim();
  const fixed = /^(.*)\[\d+\]$/.exec(text);
  if (fixed) return stripOuterParens(fixed[1]);
  return undefined;
}

function objectFieldTypeOf(typeText: string | undefined, key: string): string | undefined {
  if (!typeText) return undefined;
  const text = stripOuterParens(typeText);
  if (!text.startsWith('{') || !text.endsWith('}')) return undefined;
  const tokens = lex(text).tokens.filter((token) => token.type !== 'eof');
  let i = 1;
  while (i < tokens.length - 1) {
    const keyToken = tokens[i];
    if (keyToken.type !== 'ident' && keyToken.type !== 'string') {
      i += 1;
      continue;
    }
    const colon = tokens[i + 1];
    if (!colon || colon.type !== 'punct' || colon.value !== ':') {
      i += 1;
      continue;
    }
    const typeEnd = scanExclTypeExpr(tokens, i + 2);
    if (typeEnd < 0) break;
    if (keyToken.value === key) return normalizeTypeDisplay(sliceTokenRange(text, tokens, i + 2, typeEnd));
    i = typeEnd;
  }
  return undefined;
}

function splitTopLevelExprs(text: string): string[] {
  const tokens = lex(text).tokens.filter((token) => token.type !== 'eof');
  if (tokens.length === 0) return [];
  const parts: string[] = [];
  const lineStarts = lineStartsOf(text);
  const offsetOf = (token: Token): number => (lineStarts[token.line - 1] ?? 0) + (token.col - 1);
  let start = tokens[0];
  let prev = tokens[0];
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  const flush = () => {
    const s = offsetOf(start);
    const e = offsetOf(prev) + rawTokenText(prev).length;
    const part = text.slice(s, e).trim();
    if (part) parts.push(part);
  };
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (i > 0) {
      const separated = token.line !== prev.line || token.col > prev.col + rawTokenText(prev).length;
      if (separated && paren === 0 && bracket === 0 && brace === 0) {
        flush();
        start = token;
      }
    }
    if (token.type === 'punct') {
      if (token.value === '(') paren += 1;
      else if (token.value === ')') paren = Math.max(0, paren - 1);
      else if (token.value === '[') bracket += 1;
      else if (token.value === ']') bracket = Math.max(0, bracket - 1);
      else if (token.value === '{') brace += 1;
      else if (token.value === '}') brace = Math.max(0, brace - 1);
    }
    prev = token;
  }
  flush();
  return parts;
}

interface ParsedFnInfo {
  signature: string;
  params: { name: string; typeText: string }[];
}

function parseFnLiteralInfo(text: string): ParsedFnInfo | null {
  const tokens = lex(text).tokens.filter((token) => token.type !== 'eof');
  if (tokens.length === 0 || tokens[0].type !== 'ident' || tokens[0].value !== 'fn') return null;
  let i = 1;
  let genericText = '';
  if (isPunctTokenValue(tokens[i], '<') && tokenAdjacentTokens(tokens[0], tokens[i])) {
    let depth = 0;
    let close = -1;
    for (let j = i; j < tokens.length; j += 1) {
      if (isPunctTokenValue(tokens[j], '<')) depth += 1;
      else if (isPunctTokenValue(tokens[j], '>')) {
        depth -= 1;
        if (depth === 0) {
          close = j;
          break;
        }
      }
    }
    if (close < 0) return null;
    genericText = normalizeTypeDisplay(sliceTokenRange(text, tokens, i + 1, close));
    i = close + 1;
  }
  if (!isPunctTokenValue(tokens[i], '(')) return null;
  const open = i;
  let depth = 0;
  let braceIndex = -1;
  for (let j = open; j < tokens.length; j += 1) {
    if (isPunctTokenValue(tokens[j], '(')) depth += 1;
    else if (isPunctTokenValue(tokens[j], ')')) {
      depth -= 1;
      if (depth === 0) break;
    } else if (depth === 1 && isPunctTokenValue(tokens[j], '{')) {
      braceIndex = j;
      break;
    }
  }
  const paramsEnd = braceIndex >= 0 ? braceIndex : tokens.length;
  const paramsText = normalizeTypeDisplay(
    sliceTokenRange(text, tokens, open + 1, paramsEnd),
  );
  const params: { name: string; typeText: string }[] = [];
  let j = open + 1;
  while (j < paramsEnd) {
    const nameTok = tokens[j];
    const colon = tokens[j + 1];
    if (
      nameTok.type === 'ident' &&
      colon &&
      colon.type === 'punct' &&
      colon.value === ':' &&
      tokenAdjacentTokens(nameTok, colon)
    ) {
      const typeEnd = scanExclTypeExpr(tokens, j + 2);
      if (typeEnd > j + 2) {
        params.push({
          name: nameTok.value,
          typeText: normalizeTypeDisplay(sliceTokenRange(text, tokens, j + 2, typeEnd)),
        });
        j = typeEnd;
        // 跳过可选的默认值 =expr（直到下一个参数名）
        if (isPunctTokenValue(tokens[j], '=')) {
          j += 1;
          let d = 0;
          while (j < paramsEnd) {
            const t = tokens[j];
            const next = tokens[j + 1];
            if (
              d === 0 &&
              t.type === 'ident' &&
              next &&
              next.type === 'punct' &&
              next.value === ':' &&
              tokenAdjacentTokens(t, next)
            ) {
              break;
            }
            if (t.type === 'punct') {
              if (t.value === '(' || t.value === '[' || t.value === '{') d += 1;
              else if (t.value === ')' || t.value === ']' || t.value === '}') d = Math.max(0, d - 1);
            }
            j += 1;
          }
        }
        continue;
      }
    }
    j += 1;
  }
  const signature = `fn${genericText ? `<${genericText}>` : ''}(${paramsText})`;
  return { signature, params };
}

const EXCL_BOOL_RETURN_BUILTINS = new Set([
  'lt', 'gt', 'le', 'ge', 'eq', 'ne', 'not', 'and', 'or', 'nand', 'nor', 'xor', 'xnor',
  'toBool', 'contains', 'has', 'del', 'isAssignable',
]);
const EXCL_STRING_RETURN_BUILTINS = new Set(['toString', 'typeof', 'replace', 'upper', 'lower', 'trim']);
const EXCL_WORD_RETURN_BUILTINS = new Set([
  'toWord', 'exp', 'word', 'line', ...EXCL_BIN_OPS, ...EXCL_UN_OPS,
]);

function sliceTokenRangeFull(text: string, tokens: Token[], from: number, to: number): string {
  if (from >= to || !tokens[from] || !tokens[to - 1]) return '';
  const starts = lineStartsOf(text);
  const first = tokens[from];
  const last = tokens[to - 1];
  const start = (starts[first.line - 1] ?? 0) + first.col - 1;
  const end = (starts[last.line - 1] ?? 0) + last.col - 1 + rawTokenText(last).length;
  return text.slice(start, end);
}

/** 提取 EXCL 模块顶层 return(...) 的参数表达式文本；没有顶层 return 时返回 null。 */
function extractTopLevelReturnExpr(text: string): string | null {
  let lexed;
  try {
    lexed = lex(text);
  } catch {
    return null;
  }
  const tokens = lexed.tokens.filter((token) => token.type !== 'eof');
  let braceDepth = 0;
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (isPunctTokenValue(token, '{')) {
      braceDepth += 1;
      continue;
    }
    if (isPunctTokenValue(token, '}')) {
      braceDepth = Math.max(0, braceDepth - 1);
      continue;
    }
    if (braceDepth !== 0 || token.type !== 'ident' || token.value !== 'return') continue;
    const open = tokens[i + 1];
    if (!open || !isPunctTokenValue(open, '(')) continue;
    let depth = 0;
    let close = -1;
    for (let j = i + 1; j < tokens.length; j += 1) {
      if (isPunctTokenValue(tokens[j], '(')) depth += 1;
      else if (isPunctTokenValue(tokens[j], ')')) {
        depth -= 1;
        if (depth === 0) {
          close = j;
          break;
        }
      }
    }
    if (close < 0) return null;
    return close === i + 1 ? '' : sliceTokenRangeFull(text, tokens, i + 2, close);
  }
  return null;
}

function inferRequiredModuleType(resolvedPath: string, depth: number): string {
  if (depth > 6) return 'any';
  const moduleText = readExclFileText(resolvedPath);
  if (moduleText === undefined) return 'any';
  const returnExpr = extractTopLevelReturnExpr(moduleText);
  if (returnExpr === null) return 'null';
  if (!returnExpr.trim()) return 'null';
  const moduleSymbols = collectExclSymbols(moduleText, resolvedPath, depth + 1);
  const known = new Map<string, ExclSymbol>();
  for (const symbol of moduleSymbols) {
    if (!known.has(symbol.name)) known.set(symbol.name, symbol);
  }
  const inferred = inferExclExprType(returnExpr, known, depth + 1, resolvedPath);
  const aliases = symbolTypeAliases(moduleSymbols.map((symbol) => ({ symbol })));
  return expandTypeAliasesText(inferred, aliases);
}

function inferExclExprType(
  expr: string,
  known: Map<string, ExclSymbol>,
  depth = 0,
  docPath: string | null = null,
): string {
  if (depth > 6) return 'any';
  const trimmed = expr.trim();
  if (!trimmed) return 'any';
  const tokens = lex(trimmed).tokens.filter((token) => token.type !== 'eof');
  if (tokens.length === 0) return 'any';

  // fn 字面量
  if (tokens[0].type === 'ident' && tokens[0].value === 'fn') {
    return parseFnLiteralInfo(trimmed)?.signature ?? 'function';
  }

  // 顶层圆括号包裹
  if (isPunctTokenValue(tokens[0], '(')) {
    let depthP = 0;
    let close = -1;
    for (let i = 0; i < tokens.length; i += 1) {
      if (isPunctTokenValue(tokens[i], '(')) depthP += 1;
      else if (isPunctTokenValue(tokens[i], ')')) {
        depthP -= 1;
        if (depthP === 0) {
          close = i;
          break;
        }
      }
    }
    if (close === tokens.length - 1) {
      return inferExclExprType(sliceTokenRangeFull(trimmed, tokens, 1, close), known, depth + 1, docPath);
    }
  }

  // 字面量
  if (tokens.length === 1) {
    const t = tokens[0];
    if (t.type === 'number') return 'number';
    if (t.type === 'string') return 'string';
    if (t.type === 'ident') {
      if (t.value === 'true' || t.value === 'false') return 'bool';
      if (t.value === 'null') return 'null';
      if (t.value === 'newline') return 'word';
      const symbol = known.get(t.value);
      if (symbol) {
        if (symbol.kind === 'variable' || symbol.kind === 'parameter') return symbol.type ?? 'any';
        if (symbol.kind === 'function') return 'function';
      }
      return 'word';
    }
  }

  // 数组字面量
  if (isPunctTokenValue(tokens[0], '[') && isPunctTokenValue(tokens[tokens.length - 1], ']')) {
    const inner = sliceTokenRangeFull(trimmed, tokens, 1, tokens.length - 1);
    const parts = splitTopLevelExprs(inner);
    if (parts.length === 0) return 'any[]';
    const elemTypes = parts.map((part) => inferExclExprType(part, known, depth + 1, docPath));
    const first = elemTypes[0];
    return arrayTypeOfElem(elemTypes.every((type) => type === first) ? first : 'any');
  }

  // 对象字面量
  if (isPunctTokenValue(tokens[0], '{') && isPunctTokenValue(tokens[tokens.length - 1], '}')) {
    const inner = sliceTokenRangeFull(trimmed, tokens, 1, tokens.length - 1);
    const fields = splitTopLevelExprs(inner)
      .map((part) => {
        const eq = part.indexOf('=');
        if (eq <= 0) return null;
        let key = part.slice(0, eq).trim();
        if (key.startsWith('"') && key.endsWith('"')) {
          try {
            key = JSON.parse(key) as string;
          } catch {
            key = key.slice(1, -1);
          }
        }
        const valueText = part.slice(eq + 1).trim();
        return { key, typeText: inferExclExprType(valueText, known, depth + 1, docPath) };
      })
      .filter((entry): entry is { key: string; typeText: string } => entry !== null);
    if (fields.length === 0) return 'object';
    return `{${fields.map((field) => `${formatExclObjectTypeFieldKey(field.key)}:${field.typeText}`).join(' ')}}`;
  }

  // $变量、$@、$?、成员访问和下标
  if (isPunctTokenValue(tokens[0], '$')) {
    if (isPunctTokenValue(tokens[1], '@') || isPunctTokenValue(tokens[1], '?')) {
      return 'any[]';
    }
    if (tokens[1]?.type === 'ident') {
      let typeText: string | undefined;
      const symbol = known.get(tokens[1].value);
      if (symbol) {
        if (symbol.kind === 'variable' || symbol.kind === 'parameter') typeText = symbol.type;
        else if (symbol.kind === 'function') typeText = 'function';
      }
      let i = 2;
      while (i < tokens.length && typeText) {
        if (isPunctTokenValue(tokens[i], '.') && tokens[i + 1]?.type === 'ident') {
          typeText = objectFieldTypeOf(typeText, tokens[i + 1].value) ?? 'any';
          i += 2;
          continue;
        }
        if (isPunctTokenValue(tokens[i], '[')) {
          let d = 1;
          let end = i + 1;
          while (end < tokens.length && d > 0) {
            if (isPunctTokenValue(tokens[end], '[')) d += 1;
            else if (isPunctTokenValue(tokens[end], ']')) d -= 1;
            end += 1;
          }
          if (end <= tokens.length) {
            const indexText = sliceTokenRangeFull(trimmed, tokens, i + 1, end - 1).trim();
            if (indexText.startsWith('"')) {
              typeText = objectFieldTypeOf(typeText, indexText.slice(1, -1)) ?? 'any';
            } else {
              typeText = arrayElemTypeOf(typeText) ?? 'any';
            }
            i = end;
            continue;
          }
        }
        break;
      }
      if (typeText) return typeText;
    }
    return 'any';
  }

  // 函数调用 / 泛型调用
  if (tokens[0].type === 'ident') {
    const name = tokens[0].value;
    let i = 1;
    let typeArgText: string | undefined;
    if (isPunctTokenValue(tokens[i], '<') && tokenAdjacentTokens(tokens[0], tokens[i])) {
      let d = 0;
      let close = -1;
      for (let j = i; j < tokens.length; j += 1) {
        if (isPunctTokenValue(tokens[j], '<')) d += 1;
        else if (isPunctTokenValue(tokens[j], '>')) {
          d -= 1;
          if (d === 0) {
            close = j;
            break;
          }
        }
      }
      if (close > 0) {
        typeArgText = normalizeTypeDisplay(sliceTokenRangeFull(trimmed, tokens, i + 1, close));
        i = close + 1;
      }
    }
    if (isPunctTokenValue(tokens[i], '(')) {
      // 找匹配的右括号
      let d = 0;
      let close = -1;
      for (let j = i; j < tokens.length; j += 1) {
        if (isPunctTokenValue(tokens[j], '(')) d += 1;
        else if (isPunctTokenValue(tokens[j], ')')) {
          d -= 1;
          if (d === 0) {
            close = j;
            break;
          }
        }
      }
      const inner = close > i ? sliceTokenRangeFull(trimmed, tokens, i + 1, close) : '';
      const args = splitTopLevelExprs(inner);
      if (name === 'cast') return typeArgText ?? 'any';
      if (name === 'add') {
        const a = args[0] ? inferExclExprType(args[0], known, depth + 1, docPath) : 'any';
        const b = args[1] ? inferExclExprType(args[1], known, depth + 1, docPath) : 'any';
        if (a === 'string' && b === 'string') return 'string';
        if (a === 'number' && b === 'number') return 'number';
        return 'number|string';
      }
      if (name === 'pack' || name === 'join') {
        if (name === 'pack' && args.length === 0) return 'any[]';
        const types = args.flatMap((arg) => {
          const t = inferExclExprType(arg, known, depth + 1, docPath);
          if (name === 'join') {
            const elem = arrayElemTypeOf(t);
            if (elem) return [elem];
          }
          return [t];
        });
        const first = types[0] ?? 'any';
        return arrayTypeOfElem(types.every((type) => type === first) ? first : 'any');
      }
      if (name === 'slice' || name === 'push' || name === 'set') {
        return args[0] ? inferExclExprType(args[0], known, depth + 1, docPath) : 'any';
      }
      if (name === 'get') {
        const target = args[0] ? inferExclExprType(args[0], known, depth + 1, docPath) : 'any';
        const elem = arrayElemTypeOf(target);
        if (elem) return elem;
        const keyArg = args[1]?.trim() ?? '';
        if (keyArg.startsWith('"') && keyArg.endsWith('"')) {
          const field = objectFieldTypeOf(target, keyArg.slice(1, -1));
          if (field) return field;
        }
        if (target === 'string') return 'string';
        return 'any';
      }
      if (name === 'keys' || name === 'getKeys') {
        const target = args[0] ? inferExclExprType(args[0], known, depth + 1, docPath) : 'any';
        return arrayElemTypeOf(target) ? 'number[]' : target === 'object' || target.startsWith('{') ? 'string[]' : 'string[]|number[]';
      }
      if (name === 'values') {
        const target = args[0] ? inferExclExprType(args[0], known, depth + 1, docPath) : 'any';
        return arrayElemTypeOf(target) ? target : 'any[]';
      }
      if (name === 'range') return 'number[]';
      if (name === 'split') return 'string[]';
      if (name === 'merge') return 'object';
      if (name === 'sub' || name === 'mul' || name === 'div' || name === 'mod' ||
          name === 'abs' || name === 'floor' || name === 'ceil' || name === 'round' ||
          name === 'getLength' || name === 'indexOf') return 'number';
      if (EXCL_STRING_RETURN_BUILTINS.has(name)) return 'string';
      if (EXCL_WORD_RETURN_BUILTINS.has(name)) return 'word';
      if (EXCL_BOOL_RETURN_BUILTINS.has(name)) return 'bool';
      if (name === 'require') {
        const specExpr = args[0]?.trim() ?? '';
        if (specExpr.startsWith('"') && specExpr.endsWith('"')) {
          let spec: string;
          try {
            spec = JSON.parse(specExpr) as string;
          } catch {
            spec = specExpr.slice(1, -1);
          }
          const baseDir = docPath ? path.dirname(docPath) : process.cwd();
          const resolved = path.isAbsolute(spec) ? path.resolve(spec) : path.resolve(baseDir, spec);
          return inferRequiredModuleType(resolved, depth);
        }
        return 'any';
      }
      if (name === 'return') {
        return args[0] ? inferExclExprType(args[0], known, depth + 1, docPath) : 'null';
      }
      if (name === 'print' || name === 'error') return 'any';
      return 'any';
    }
    // 裸标识符（可能引用已声明变量，否则为 XCL 词）
    const symbol = known.get(name);
    if (symbol) {
      if (symbol.kind === 'variable' || symbol.kind === 'parameter') return symbol.type ?? 'any';
      if (symbol.kind === 'function') return 'function';
    }
    return 'word';
  }

  return 'any';
}

function lineStartsOf(text: string): number[] {
  const starts: number[] = [0];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\n') starts.push(i + 1);
  }
  return starts;
}

/** 从表达式起点扫描到顶层平衡结束（对象/数组/调用字面量可跨行）。 */
function scanExclExprEnd(text: string, start: number): number {
  let i = start;
  let depth = 0;
  let inString = false;
  while (i < text.length) {
    const ch = text[i];
    if (inString) {
      if (ch === '\\') i += 1;
      else if (ch === '"') inString = false;
      i += 1;
      continue;
    }
    if (ch === '"') {
      inString = true;
      i += 1;
      continue;
    }
    if (ch === '(' || ch === '[' || ch === '{') {
      depth += 1;
      i += 1;
      continue;
    }
    if (ch === ')' || ch === ']' || ch === '}') {
      if (depth === 0) break;
      depth -= 1;
      i += 1;
      if (depth === 0) break;
      continue;
    }
    if (depth === 0 && ch === '\n') break;
    i += 1;
  }
  return i;
}

/** 解析直接的 `{字段:类型 ...}` 文本，返回保持顺序的字段列表；不是对象类型返回 null。 */
function parseRawObjectFields(typeText: string | undefined): ObjectFieldInfo[] | null {
  if (!typeText) return null;
  const text = stripOuterParens(typeText);
  if (!text.startsWith('{') || !text.endsWith('}')) return null;
  let tokens: Token[];
  try {
    tokens = lex(text).tokens.filter((token) => token.type !== 'eof');
  } catch {
    return null;
  }
  const fields: ObjectFieldInfo[] = [];
  let i = 1;
  while (i < tokens.length - 1) {
    const keyToken = tokens[i];
    if (keyToken.type !== 'ident' && keyToken.type !== 'string') {
      i += 1;
      continue;
    }
    const colon = tokens[i + 1];
    if (!colon || colon.type !== 'punct' || colon.value !== ':') {
      i += 1;
      continue;
    }
    const typeEnd = scanExclTypeExpr(tokens, i + 2);
    if (typeEnd < 0) return null;
    fields.push({
      name: keyToken.value,
      type: normalizeTypeDisplay(sliceTokenRange(text, tokens, i + 2, typeEnd)),
    });
    i = typeEnd;
  }
  return fields;
}

function formatExclObjectTypeFieldKey(name: string): string {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ? name : JSON.stringify(name);
}

function serializeObjectFields(fields: ObjectFieldInfo[]): string {
  return `{${fields.map((field) => `${formatExclObjectTypeFieldKey(field.name)}:${field.type}`).join(' ')}}`;
}

function isBroadObjectTypeText(typeText: string | undefined): boolean {
  const text = typeText?.trim() ?? '';
  return text === '' || text === 'any' || text === 'object' || text === '{}';
}

function mergeObjectFieldPath(typeText: string, path: string[], fieldType: string): string {
  if (path.length === 0) return typeText;
  let fields = parseRawObjectFields(typeText) ?? [];
  const [head, ...rest] = path;
  const index = fields.findIndex((field) => field.name === head);
  if (index < 0) {
    const sub = rest.length > 0 ? mergeObjectFieldPath('{}', rest, fieldType) : fieldType;
    fields.push({ name: head, type: sub });
  } else {
    const current = fields[index].type;
    if (rest.length > 0) {
      const child = current.startsWith('{') || isBroadObjectTypeText(current) ? current : '{}';
      fields[index].type = mergeObjectFieldPath(child === 'object' || child === 'any' || child === '' ? '{}' : child, rest, fieldType);
    } else if (!(fieldType === 'any' && !isBroadObjectTypeText(current))) {
      fields[index].type = fieldType;
    }
  }
  return serializeObjectFields(fields);
}

/**
 * 收集 `$obj.field = ...` / `$obj.a.b = ...` / `$obj["field"] = ...` 形式的后续赋值，
 * 回填到变量/参数的对象类型中，供 `$obj.` 补全使用。
 */
function applyExclFieldAssignments(text: string, symbols: ExclSymbol[], docPath: string | null, inferDepth: number): void {
  const findTarget = (name: string, offset: number): ExclSymbol | undefined => {
    let found: ExclSymbol | undefined;
    for (const symbol of symbols) {
      if (symbol.name !== name) continue;
      if (symbol.kind !== 'variable' && symbol.kind !== 'parameter') continue;
      if (symbol.offset <= offset) found = symbol;
    }
    return found;
  };
  applyExclFieldAssignmentsCore(text, symbols, findTarget, docPath, inferDepth);
}

function applyExclFieldAssignmentsCore(
  text: string,
  knownSymbols: ExclSymbol[],
  findTarget: (name: string, offset: number) => ExclSymbol | undefined,
  docPath: string | null,
  inferDepth: number,
): void {
  let tokens: Token[];
  try {
    tokens = lex(text).tokens.filter((token) => token.type !== 'eof');
  } catch {
    return;
  }
  if (tokens.length === 0) return;
  const starts = lineStartsOf(text);
  const offsets = tokens.map((token) => (starts[token.line - 1] ?? 0) + token.col - 1);
  const known = new Map<string, ExclSymbol>();
  for (const symbol of knownSymbols) {
    if (!known.has(symbol.name)) known.set(symbol.name, symbol);
  }
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token.type !== 'ident') continue;
    let j = i + 1;
    const path: string[] = [];
    while (j < tokens.length) {
      if (isPunctToken(tokens[j], '.') && tokens[j + 1]?.type === 'ident') {
        path.push(tokens[j + 1].value);
        j += 2;
        continue;
      }
      if (
        isPunctToken(tokens[j], '[') &&
        tokens[j + 1]?.type === 'string' &&
        isPunctToken(tokens[j + 2], ']')
      ) {
        let key = tokens[j + 1].value;
        try {
          key = JSON.parse(`"${key}"`) as string;
        } catch {
          // 保留原始字符串
        }
        path.push(key);
        j += 3;
        continue;
      }
      break;
    }
    if (path.length === 0) continue;
    const target = findTarget(token.value, offsets[i]);
    if (!target) continue;
    if (target.type && !isBroadObjectTypeText(target.type) && !target.type.startsWith('{')) continue;

    let k = j;
    let explicitFieldType = '';
    if (isPunctToken(tokens[k], ':')) {
      const typeEnd = scanExclTypeExpr(tokens, k + 1);
      if (typeEnd <= k + 1) continue;
      explicitFieldType = normalizeTypeDisplay(sliceTokenRangeFull(text, tokens, k + 1, typeEnd));
      k = typeEnd;
    }
    if (!isPunctToken(tokens[k], '=') && !isPunctToken(tokens[k], ':=')) continue;
    let fieldType = explicitFieldType;
    if (!fieldType) {
      const rhsStart = offsets[k] + tokenRawLength(tokens[k]);
      let s = rhsStart;
      while (s < text.length && (text[s] === ' ' || text[s] === '\t')) s += 1;
      const rhsEnd = scanExclExprEnd(text, s);
      const rhsText = text.slice(s, rhsEnd).trim();
      if (rhsText) {
        fieldType = inferExclExprType(rhsText, known, Math.min(inferDepth + 1, 6), docPath);
      }
    }
    if (!fieldType) continue;
    if (fieldType === 'any' && !isBroadObjectTypeText(target.type)) continue;
    const baseType = isBroadObjectTypeText(target.type) || !target.type ? '{}' : target.type;
    target.type = mergeObjectFieldPath(baseType, path, fieldType);
    target.detail = `${target.kind === 'parameter' ? '参数' : '变量'}: ${target.type}`;
    known.set(target.name, target);
  }
}

/** 展开类型文本里的类型别名，用于跨 require 模块保留细粒度对象类型。 */
function expandTypeAliasesText(
  typeText: string,
  aliases: Map<string, string>,
  seen = new Set<string>(),
): string {
  const text = stripOuterParens(typeText);
  if (!text) return text;
  if (aliases.has(text) && !seen.has(text)) {
    const next = new Set(seen);
    next.add(text);
    return expandTypeAliasesText(aliases.get(text)!, aliases, next);
  }
  let tokens: Token[];
  try {
    tokens = lex(text).tokens.filter((token) => token.type !== 'eof');
  } catch {
    return text;
  }
  const starts = lineStartsOf(text);
  let out = '';
  let last = 0;
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token.type !== 'ident' || !aliases.has(token.value) || seen.has(token.value)) continue;
    if (isPunctToken(tokens[i + 1], ':')) continue;
    if (isPunctToken(tokens[i + 1], '<')) continue;
    const start = (starts[token.line - 1] ?? 0) + token.col - 1;
    const end = start + tokenRawLength(token);
    const nextSeen = new Set(seen);
    nextSeen.add(token.value);
    const replacement = expandTypeAliasesText(aliases.get(token.value)!, aliases, nextSeen);
    out += text.slice(last, start) + replacement;
    last = end;
  }
  out += text.slice(last);
  return out.trim();
}

interface TypeAliasDeclOnLine {
  name: string;
  nameIndex: number;
  body: string;
  endIndex: number;
}

/** 在单行内扫描 type<Body>("Name") 与 type<T U>(Body)("Name") 别名声明。 */
function scanTypeAliasDeclsOnLine(line: string): TypeAliasDeclOnLine[] {
  const result: TypeAliasDeclOnLine[] = [];
  const findClose = (start: number, open: string, close: string): number => {
    let depth = 0;
    for (let i = start; i < line.length; i += 1) {
      const ch = line[i];
      if (ch === '"' || ch === "'") {
        const quote = ch;
        i += 1;
        while (i < line.length && line[i] !== quote) {
          if (line[i] === '\\') i += 1;
          i += 1;
        }
        continue;
      }
      if (ch === open) depth += 1;
      else if (ch === close) {
        depth -= 1;
        if (depth === 0) return i;
      }
    }
    return -1;
  };
  let pos = 0;
  while (pos < line.length) {
    const start = line.indexOf('type<', pos);
    if (start < 0) break;
    if (start > 0 && /[A-Za-z0-9_]/.test(line[start - 1])) {
      pos = start + 5;
      continue;
    }
    // 尖括号内可能嵌套 Record<K V> 等泛型，需要按深度配对。
    const angleClose = findClose(start + 4, '<', '>');
    if (angleClose < 0) {
      pos = start + 5;
      continue;
    }
    let j = angleClose + 1;
    while (j < line.length && (line[j] === ' ' || line[j] === '\t')) j += 1;
    if (line[j] !== '(') {
      pos = angleClose + 1;
      continue;
    }
    const firstClose = findClose(j, '(', ')');
    if (firstClose < 0) {
      pos = j + 1;
      continue;
    }
    const insideAngle = line.slice(start + 5, angleClose);
    const insideFirst = line.slice(j + 1, firstClose);
    let k = firstClose + 1;
    while (k < line.length && (line[k] === ' ' || line[k] === '\t')) k += 1;
    if (line[k] === '(') {
      // 参数化别名：type<T U>(Body)("Name")
      const secondClose = findClose(k, '(', ')');
      if (secondClose < 0) {
        pos = k + 1;
        continue;
      }
      const nameMatch = /"([^"]+)"/.exec(line.slice(k + 1, secondClose));
      if (!nameMatch) {
        pos = secondClose + 1;
        continue;
      }
      const name = nameMatch[1];
      const nameIndex = k + 1 + nameMatch.index + 1;
      result.push({ name, nameIndex, body: insideFirst, endIndex: secondClose + 1 });
      pos = secondClose + 1;
    } else {
      // 旧语法：type<Body>("Name")
      const nameMatch = /"([^"]+)"/.exec(insideFirst);
      if (!nameMatch) {
        pos = firstClose + 1;
        continue;
      }
      const name = nameMatch[1];
      const nameIndex = j + 1 + nameMatch.index + 1;
      result.push({ name, nameIndex, body: insideAngle, endIndex: firstClose + 1 });
      pos = firstClose + 1;
    }
  }
  return result;
}

function collectExclSymbols(text: string, docPath: string | null = null, inferDepth = 0): ExclSymbol[] {
  const symbols: ExclSymbol[] = [];
  const known = new Map<string, ExclSymbol>();
  const lines = text.split('\n');
  let lineStart = 0;
  const add = (
    name: string,
    kind: ExclSymbol['kind'],
    index: number,
    line: number,
    detail = '',
    extra: Pick<ExclSymbol, 'type' | 'signature'> = {},
  ) => {
    const offset = lineStart + index;
    const symbol: ExclSymbol = {
      name,
      kind,
      offset,
      endOffset: offset + name.length,
      line,
      detail,
      ...extra,
    };
    symbols.push(symbol);
    if (!known.has(name)) known.set(name, symbol);
    return symbol;
  };
  const consumedLiteralLines = new Set<number>();
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
    const line = lines[lineIndex];
    const lineNo = lineIndex + 1;

    const macro = /^(\s*#define\s+)(\S+)/.exec(line);
    if (macro) {
      add(macro[2], 'macro', macro[1].length, lineNo, '宏');
    }

    for (const aliasDecl of scanTypeAliasDeclsOnLine(line)) {
      add(aliasDecl.name, 'type', aliasDecl.nameIndex, lineNo, `type<${aliasDecl.body.trim()}>`);
    }

    // 行首的变量/函数声明：name=..., name:=..., name:Type=..., name:Type:=..., name:Type
    if (!consumedLiteralLines.has(lineIndex)) {
      const assign =
        /^(\s*)([A-Za-z_][A-Za-z0-9_]*)(?::([^=\n]+?))?(:=|=|$)/.exec(line);
      if (assign && (assign[3] !== undefined || (assign[4] ?? '') !== '')) {
        const name = assign[2];
        const nameIndex = line.indexOf(name, assign[1].length);
        const op = assign[4] ?? '';
        const explicitType = assign[3] ? normalizeTypeDisplay(assign[3]) : '';
        let rhs = '';
        if (op === '=' || op === ':=') {
          const rhsStartAbs = lineStart + assign[0].length;
          let exprStart = rhsStartAbs;
          while (exprStart < text.length && (text[exprStart] === ' ' || text[exprStart] === '\t')) exprStart += 1;
          const exprEnd = scanExclExprEnd(text, exprStart);
          rhs = text.slice(exprStart, exprEnd);
          const trimmedForLiteral = rhs.trimStart();
          if ((trimmedForLiteral.startsWith('{') || trimmedForLiteral.startsWith('[')) && rhs.includes('\n')) {
            const lastLine = text.slice(0, Math.max(exprStart, exprEnd - 1)).split('\n').length - 1;
            for (let consumed = lineIndex + 1; consumed <= lastLine; consumed += 1) {
              consumedLiteralLines.add(consumed);
            }
          }
        }
        const trimmedRhs = rhs.trimStart();
        const fnInfo = trimmedRhs.startsWith('fn') ? parseFnLiteralInfo(rhs) : null;
        if (fnInfo) {
          add(
            name,
            'function',
            nameIndex,
            lineNo,
            `函数: ${fnInfo.signature}`,
            { type: 'function', signature: fnInfo.signature },
          );
        } else {
          const inferred = trimmedRhs ? inferExclExprType(rhs, known, inferDepth, docPath) : '';
          let typeText = explicitType || inferred || '';
          // `object` / `any` / `{}` 过于宽泛时，用初始化字面量推导出的细粒度对象类型。
          if (explicitType && isBroadObjectTypeText(explicitType) && inferred && !isBroadObjectTypeText(inferred)) {
            typeText = inferred;
          }
          add(
            name,
            'variable',
            nameIndex,
            lineNo,
            typeText ? `变量: ${typeText}` : '变量',
            { type: typeText || undefined },
          );
        }
      }
    }

    // 函数参数：fn(a:Type b:Type=default { ... })
    const lineTokens = lex(line).tokens.filter((token) => token.type !== 'eof');
    for (let ti = 0; ti < lineTokens.length; ti += 1) {
      const tok = lineTokens[ti];
      if (tok.type !== 'ident' || tok.value !== 'fn') continue;
      let openIndex = ti + 1;
      if (isPunctTokenValue(lineTokens[openIndex], '<') && tokenAdjacentTokens(tok, lineTokens[openIndex])) {
        const after = skipGenericArgs(lineTokens, openIndex);
        if (after < 0) continue;
        openIndex = after;
      }
      const openTok = lineTokens[openIndex];
      if (!isPunctTokenValue(openTok, '(') || !tokenAdjacentTokens(lineTokens[openIndex - 1], openTok)) continue;
      let j = openIndex + 1;
      let depth = 1;
      while (j < lineTokens.length && depth > 0) {
        const cur = lineTokens[j];
        if (cur.type === 'punct' && cur.value === '{' && depth === 1) break;
        if (cur.type === 'punct' && cur.value === '(') {
          depth += 1;
          j += 1;
          continue;
        }
        if (cur.type === 'punct' && cur.value === ')') {
          depth -= 1;
          j += 1;
          continue;
        }
        if (cur.type === 'ident' && depth === 1) {
          const colon = lineTokens[j + 1];
          if (colon && colon.type === 'punct' && colon.value === ':' && tokenAdjacentTokens(cur, colon)) {
            const typeEnd = scanExclTypeExpr(lineTokens, j + 2);
            if (typeEnd > j + 2) {
              const typeText = normalizeTypeDisplay(sliceTokenRange(line, lineTokens, j + 2, typeEnd));
              add(cur.value, 'parameter', cur.col - 1, lineNo, `参数: ${typeText}`, { type: typeText });
              j = typeEnd;
              if (isPunctTokenValue(lineTokens[j], '=')) {
                j += 1;
                let d = 0;
                while (j < lineTokens.length) {
                  const t = lineTokens[j];
                  const next = lineTokens[j + 1];
                  if (
                    d === 0 &&
                    depth === 1 &&
                    t.type === 'ident' &&
                    next &&
                    next.type === 'punct' &&
                    next.value === ':' &&
                    tokenAdjacentTokens(t, next)
                  ) {
                    break;
                  }
                  if (t.type === 'punct') {
                    if (t.value === '(' || t.value === '[' || t.value === '{') d += 1;
                    else if (t.value === ')' || t.value === ']' || t.value === '}') d = Math.max(0, d - 1);
                    if (d === 0 && t.value === ')') break;
                  }
                  j += 1;
                }
              }
              continue;
            }
          }
        }
        j += 1;
      }
    }

    lineStart += line.length + 1;
  }
  applyExclFieldAssignments(text, symbols, docPath, inferDepth);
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
  lengthHint = 0,
): Range {
  const line = Math.max(0, Math.min(line1 - 1, doc.lineCount - 1));
  const lineText = doc.getText().split('\n')[line] ?? '';
  const character = Math.max(0, Math.min(col1 - 1, lineText.length));
  const rest = lineText.slice(character);
  const token = /^[A-Za-z0-9_$|]+/.exec(rest)?.[0];
  const length = lengthHint > 0 ? lengthHint : Math.max(1, token ? token.length : 1);
  return Range.create(line, character, line, Math.min(lineText.length, character + length));
}

function validateExcl(doc: TextDocument, text: string): { main: Diagnostic[]; extra: Map<string, Diagnostic[]> } {
  let sourcePath: string | undefined;
  try {
    if (doc.uri.startsWith('file://')) sourcePath = fileURLToPath(doc.uri);
  } catch {
    sourcePath = undefined;
  }
  let result;
  try {
    result = compileExcl(text, {
      sourcePath,
      disableWarnings: settings.disableWarnings,
      readFile: readFileOverlay,
      reportRuntimeErrors: false,
    });
  } catch (error) {
    return {
      main: [
        {
          severity: DiagnosticSeverity.Error,
          source: 'excl',
          message: error instanceof Error ? error.message : String(error),
          range: Range.create(0, 0, 0, 1),
        },
      ],
      extra: new Map(),
    };
  }
  const main: Diagnostic[] = [];
  const extra = new Map<string, Diagnostic[]>();
  const mainPath = sourcePath ? path.resolve(sourcePath) : undefined;
  let hasCompileErrors = false;
  for (const item of result.diagnostics) {
    if (item.phase === 'runtime') continue;
    if (item.severity === 'error') hasCompileErrors = true;
    let targetDoc = doc;
    let targetUri = doc.uri;
    if (item.file) {
      const targetPath = path.resolve(item.file);
      if (mainPath && targetPath !== mainPath) {
        targetUri = pathToFileURL(targetPath).href;
        const open = documents.get(targetUri);
        if (open) {
          targetDoc = open;
        } else {
          const overlayText = readFileOverlay(targetPath);
          if (overlayText !== undefined) {
            targetDoc = TextDocument.create(targetUri, 'excl', 0, overlayText);
          } else {
            targetDoc = doc;
            targetUri = doc.uri;
          }
        }
      }
    }
    const diagnostic: Diagnostic = {
      severity: item.severity === 'error' ? DiagnosticSeverity.Error : DiagnosticSeverity.Warning,
      source: 'excl',
      code: item.severity === 'warning' ? 'missing-dollar' : undefined,
      message: item.message,
      range: diagnosticRangeForLineCol(targetDoc, item.line, item.col, item.length ?? 0),
    };
    if (targetUri === doc.uri) {
      main.push(diagnostic);
    } else {
      const list = extra.get(targetUri) ?? [];
      list.push(diagnostic);
      extra.set(targetUri, list);
    }
  }
  if (!hasCompileErrors && result.xcl.trim()) {
    const issue = checkXclRenderable(result.xcl, dictionary());
    if (issue) {
      const readLine = makeSourceLineReader(text, mainPath, readFileOverlay);
      const loc = mapXclPosToExclSource(result.xcl, issue.pos, result.xclLineSources, readLine, result.xclWordSources);
      let targetDoc = doc;
      let targetUri = doc.uri;
      if (loc.file) {
        const targetPath = path.resolve(loc.file);
        if (mainPath && targetPath !== mainPath) {
          targetUri = pathToFileURL(targetPath).href;
          const open = documents.get(targetUri);
          if (open) {
            targetDoc = open;
          } else {
            const overlayText = readFileOverlay(targetPath);
            if (overlayText !== undefined) {
              targetDoc = TextDocument.create(targetUri, 'excl', 0, overlayText);
            } else {
              targetDoc = doc;
              targetUri = doc.uri;
            }
          }
        }
      }
      const diagnostic: Diagnostic = {
        severity: DiagnosticSeverity.Error,
        source: 'excl',
        message: `XCL 渲染错误：${issue.message}`,
        range: diagnosticRangeForLineCol(targetDoc, loc.line, loc.col, loc.length ?? 0),
      };
      if (targetUri === doc.uri) main.push(diagnostic);
      else {
        const list = extra.get(targetUri) ?? [];
        list.push(diagnostic);
        extra.set(targetUri, list);
      }
    }
  }
  return { main, extra };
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

const ownerExtraUris = new Map<string, Set<string>>();
const extraUriOwners = new Map<string, Set<string>>();

function clearOwnerExtraDiagnostics(ownerUri: string): void {
  const previous = ownerExtraUris.get(ownerUri);
  if (!previous) return;
  ownerExtraUris.delete(ownerUri);
  for (const targetUri of previous) {
    const owners = extraUriOwners.get(targetUri);
    if (!owners) continue;
    owners.delete(ownerUri);
    if (owners.size === 0) {
      extraUriOwners.delete(targetUri);
      connection.sendDiagnostics({ uri: targetUri, diagnostics: [] });
    }
  }
}

function publishOwnerDiagnostics(
  ownerUri: string,
  main: Diagnostic[],
  extra: Map<string, Diagnostic[]>,
): void {
  clearOwnerExtraDiagnostics(ownerUri);
  const ownerSet = new Set<string>();
  ownerExtraUris.set(ownerUri, ownerSet);
  for (const [targetUri, diagnostics] of extra) {
    ownerSet.add(targetUri);
    const owners = extraUriOwners.get(targetUri) ?? new Set<string>();
    owners.add(ownerUri);
    extraUriOwners.set(targetUri, owners);
    connection.sendDiagnostics({ uri: targetUri, diagnostics });
  }
  connection.sendDiagnostics({ uri: ownerUri, diagnostics: main });
}

function validate(doc: TextDocument): void {
  if (!settings.diagnosticsEnabled) {
    clearOwnerExtraDiagnostics(doc.uri);
    connection.sendDiagnostics({ uri: doc.uri, diagnostics: [] });
    return;
  }
  const text = doc.getText();
  let main: Diagnostic[] = [];
  const extra = new Map<string, Diagnostic[]>();
  try {
    if (doc.languageId === 'excl') {
      const checked = validateExcl(doc, text);
      main = checked.main;
      for (const [uri, diagnostics] of checked.extra) extra.set(uri, diagnostics);
    } else if (doc.languageId === 'xcl') {
      main = validateXcl(doc, text);
    }
  } catch (error) {
    main = [
      {
        severity: DiagnosticSeverity.Error,
        source: doc.languageId,
        message: error instanceof Error ? error.message : String(error),
        range: Range.create(0, 0, 0, 1),
      },
    ];
  }
  publishOwnerDiagnostics(doc.uri, main, extra);
}

/* ================================================================== *
 * EXCL 补全 / 悬停 / 定义 / 重命名 / 文档符号
 * ================================================================== */

interface ImportPathCompletion {
  items: CompletionItem[];
  contentStart: number;
}

function listExclPathCandidates(baseDir: string): { path: string; isDir: boolean }[] {
  const results: { path: string; isDir: boolean }[] = [];
  let fileCount = 0;
  const visit = (dir: string, prefix: string, depth: number) => {
    if (depth > 5 || fileCount >= 300) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        results.push({ path: `${relative}/`, isDir: true });
        visit(path.join(dir, entry.name), relative, depth + 1);
      } else if (entry.isFile() && entry.name.endsWith('.excl')) {
        results.push({ path: relative, isDir: false });
        fileCount += 1;
      }
      if (fileCount >= 300) break;
    }
  };
  visit(baseDir, '', 0);
  return results;
}

function completeImportPath(doc: TextDocument, offset: number): ImportPathCompletion | null {
  const text = doc.getText();
  const lineStart = text.lastIndexOf('\n', offset - 1) + 1;
  const before = text.slice(lineStart, offset);
  let content: string | null = null;
  const includeMatch = /^\s*#include\s+"([^"]*)$/.exec(before);
  if (includeMatch) {
    content = includeMatch[1];
  } else {
    const requireMatch = /(?:^|[^A-Za-z0-9_])require\s*\(\s*"([^"]*)$/.exec(before);
    if (requireMatch) content = requireMatch[1];
  }
  if (content === null) return null;
  const contentStart = offset - content.length;
  const typed = content.replace(/\\/g, '/').replace(/^\.\//, '');
  const baseDir = uriToFilePath(doc.uri) ? path.dirname(uriToFilePath(doc.uri)!) : process.cwd();
  const candidates = listExclPathCandidates(baseDir)
    .filter((candidate) => candidate.path.startsWith(typed))
    .slice(0, 200);
  const range = Range.create(doc.positionAt(contentStart), doc.positionAt(offset));
  const items: CompletionItem[] = candidates.map((candidate) => ({
    label: candidate.path,
    kind: candidate.isDir ? CompletionItemKind.Folder : CompletionItemKind.File,
    detail: candidate.isDir ? '目录' : 'EXCL 文件',
    insertText: candidate.path,
    textEdit: { range, newText: candidate.path },
    filterText: candidate.path,
    sortText: `0_${candidate.isDir ? '0' : '1'}_${candidate.path}`,
  }));
  return { items, contentStart };
}

/** 仅收集文件顶层声明（过滤函数体内的局部变量与参数），用于 #include 符号合并。 */
function collectTopLevelExclSymbols(text: string, docPath: string | null): ExclSymbol[] {
  const symbols = collectExclSymbols(text, docPath);
  let tokens: Token[];
  try {
    tokens = lex(text).tokens.filter((token) => token.type !== 'eof');
  } catch {
    return symbols.filter((symbol) => symbol.kind !== 'parameter');
  }
  const starts = lineStartsOf(text);
  const tokenOffsets = tokens.map((token) => (starts[token.line - 1] ?? 0) + token.col - 1);
  const depthAt = (offset: number): number => {
    let depth = 0;
    for (let i = 0; i < tokens.length; i += 1) {
      if (tokenOffsets[i] >= offset) break;
      if (tokens[i].type === 'punct' && tokens[i].value === '{') depth += 1;
      else if (tokens[i].type === 'punct' && tokens[i].value === '}') depth = Math.max(0, depth - 1);
    }
    return depth;
  };
  return symbols.filter((symbol) => symbol.kind !== 'parameter' && depthAt(symbol.offset) === 0);
}

interface ExclSlotContext {
  callName: string;
  allowed: string[];
  from: number;
  to: number;
  prefix: string;
}

function splitModifierValues(typeText: string): string[] | null {
  const text = stripOuterParens(typeText);
  const generic = /^modifier<(.+)>$/.exec(text);
  if (generic) {
    const parts = generic[1].trim().split(/\s+/).filter(Boolean);
    return parts.length > 0 ? [...new Set(parts)] : null;
  }
  if (text === 'modifier') return [...MODIFIERS];
  return null;
}

function modifierValuesForTypeText(
  typeText: string | undefined,
  aliases: Map<string, string>,
  seen = new Set<string>(),
): string[] | null {
  if (!typeText) return null;
  const text = stripOuterParens(typeText);
  const direct = splitModifierValues(text);
  if (direct) return direct;
  if (text.includes('|')) {
    // 顶层的联合类型：只有所有成员都是 modifier 枚举时才作为枚举补全。
    let depth = 0;
    const parts: string[] = [];
    let start = 0;
    for (let i = 0; i < text.length; i += 1) {
      const ch = text[i];
      if (ch === '(' || ch === '<' || ch === '{' || ch === '[') depth += 1;
      else if (ch === ')' || ch === '>' || ch === '}' || ch === ']') depth -= 1;
      else if (ch === '|' && depth === 0) {
        parts.push(text.slice(start, i));
        start = i + 1;
      }
    }
    parts.push(text.slice(start));
    if (parts.length > 1) {
      const merged: string[] = [];
      for (const part of parts) {
        const values = modifierValuesForTypeText(part, aliases, seen);
        if (!values) return null;
        merged.push(...values);
      }
      return [...new Set(merged)];
    }
  }
  const alias = aliases.get(text);
  if (alias !== undefined && !seen.has(text)) {
    seen.add(text);
    return modifierValuesForTypeText(alias, aliases, seen);
  }
  return null;
}

/**
 * 判断光标是否位于 XCL 结构函数的修饰符槽位，或用户函数形参类型为 modifier<...> 的实参槽位。
 * 只扫描光标之前的完整 token，并把光标所在标识符视为正在输入的前缀。
 */
function exclModifierSlotContext(
  text: string,
  offset: number,
  symbols: { symbol: ExclSymbol }[],
): ExclSlotContext | null {
  let tokens: Token[];
  try {
    tokens = lex(text).tokens.filter((token) => token.type !== 'eof');
  } catch {
    return null;
  }
  const starts = lineStartsOf(text);
  const info = tokens.map((token) => {
    const start = (starts[token.line - 1] ?? 0) + token.col - 1;
    const end = start + rawTokenText(token).length;
    return { token, start, end };
  });
  let cursorToken: { token: Token; start: number; end: number } | null = null;
  const included: typeof info = [];
  for (const item of info) {
    if (item.start >= offset) break;
    if (item.token.type === 'ident' && item.start < offset && offset <= item.end) {
      if (!cursorToken) cursorToken = item;
      continue;
    }
    included.push(item);
  }
  if (cursorToken) {
    const before = cursorToken.start > 0 ? text[cursorToken.start - 1] : '';
    const attached = Boolean(before && !/[\s(\[{]/.test(before));
    if (attached) return null;
  } else if (offset > 0 && !/[\s(\[{]/.test(text[offset - 1])) {
    return null;
  }

  interface Frame {
    callee?: string;
    isCall: boolean;
    structural: boolean;
    args: number;
    lastOffset: number | null;
  }
  const stack: Frame[] = [];
  const isOpen = (ch: string): boolean => ch === '(' || ch === '[' || ch === '{';
  const isClose = (ch: string): boolean => ch === ')' || ch === ']' || ch === '}';
  let prev: { token: Token; start: number; end: number } | null = null;

  for (const item of included) {
    const { token, start, end } = item;
    if (token.type === 'punct' && isClose(token.value)) {
      stack.pop();
      const parent = stack.at(-1);
      if (parent) parent.lastOffset = end;
      prev = item;
      continue;
    }
    if (token.type === 'punct' && isOpen(token.value)) {
      const callee =
        token.value === '(' && prev && prev.token.type === 'ident' && prev.end === start
          ? prev.token.value
          : undefined;
      const parent = stack.at(-1);
      if (parent && parent.isCall && !callee) {
        if (parent.lastOffset === null || start > parent.lastOffset) parent.args += 1;
        parent.lastOffset = end;
      }
      stack.push({
        callee,
        isCall: Boolean(callee),
        structural: Boolean(callee && DSL_FUNCTIONS.includes(callee)),
        args: 0,
        lastOffset: null,
      });
      prev = item;
      continue;
    }
    const top = stack.at(-1);
    if (top && top.isCall) {
      if (top.lastOffset === null || start > top.lastOffset) top.args += 1;
      top.lastOffset = end;
    }
    prev = item;
  }

  const top = stack.at(-1);
  if (!top || !top.isCall || !top.callee) return null;
  const prefix = cursorToken ? text.slice(cursorToken.start, offset) : '';
  const from = cursorToken ? cursorToken.start : offset;
  const to = cursorToken ? cursorToken.end : offset;
  const argIndex = top.args;

  const mods = modifiersFor(top.callee);
  if (top.structural && argIndex === 2 && mods.length > 0) {
    const allowed = mods.filter((value) => value.startsWith(prefix));
    if (allowed.length === 0) return null;
    return { callName: top.callee, allowed, from, to, prefix };
  }

  const aliases = new Map<string, string>();
  for (const { symbol } of symbols) {
    if (symbol.kind !== 'type') continue;
    const match = /^type<(.+)>$/.exec(symbol.detail.trim());
    if (match) aliases.set(symbol.name, match[1].trim());
  }
  const fnSymbol = symbols.find(
    ({ symbol }) => symbol.kind === 'function' && symbol.name === top.callee && Boolean(symbol.signature),
  )?.symbol;
  if (!fnSymbol?.signature) return null;
  const fnInfo = parseFnLiteralInfo(fnSymbol.signature);
  if (!fnInfo) return null;
  const param = fnInfo.params[argIndex];
  if (!param) return null;
  const values = modifierValuesForTypeText(param.typeText, aliases);
  if (!values) return null;
  const allowed = values.filter((value) => value.startsWith(prefix));
  if (allowed.length === 0) return null;
  return { callName: top.callee, allowed, from, to, prefix };
}

interface ObjectFieldInfo {
  name: string;
  type: string;
}

function splitTopLevelUnionMembers(text: string): string[] {
  let depth = 0;
  const parts: string[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '(' || ch === '<' || ch === '{' || ch === '[') depth += 1;
    else if (ch === ')' || ch === '>' || ch === '}' || ch === ']') depth -= 1;
    else if (ch === '|' && depth === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

function resolveAliasTypeText(
  typeText: string,
  aliases: Map<string, string>,
  seen = new Set<string>(),
): string {
  let text = stripOuterParens(typeText);
  if (aliases.has(text) && !seen.has(text)) {
    seen.add(text);
    text = resolveAliasTypeText(aliases.get(text)!, aliases, seen);
    return text;
  }
  const generic = /^([A-Za-z_][A-Za-z0-9_]*)<(.*)>$/.exec(text);
  if (generic && aliases.has(generic[1]) && !seen.has(generic[1])) {
    seen.add(generic[1]);
    text = resolveAliasTypeText(aliases.get(generic[1])!, aliases, seen);
  }
  return text;
}

/** 解析 Record<K V> 的键类型为字符串字面量时的固定键集合，用于 `$r.` 补全。 */
function recordLiteralFieldsOfType(text: string): ObjectFieldInfo[] {
  const m = /^Record<([\s\S]*)>$/.exec(text.trim());
  if (!m) return [];
  const inner = m[1].trim();
  let depth = 0;
  let splitAt = -1;
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i += 1;
      while (i < inner.length && inner[i] !== quote) {
        if (inner[i] === '\\') i += 1;
        i += 1;
      }
      continue;
    }
    if (ch === '<' || ch === '(' || ch === '{' || ch === '[') depth += 1;
    else if (ch === '>' || ch === ')' || ch === '}' || ch === ']') depth -= 1;
    else if ((ch === ' ' || ch === '\t') && depth === 0) {
      splitAt = i;
      break;
    }
  }
  if (splitAt < 0) return [];
  const keyText = inner.slice(0, splitAt).trim();
  const valueText = inner.slice(splitAt + 1).trim();
  if (!valueText) return [];
  const keys: string[] = [];
  for (const part of splitTopLevelUnionMembers(keyText)) {
    const lit = /^"([^"]*)"$/.exec(part.trim());
    if (!lit) return [];
    keys.push(lit[1]);
  }
  if (keys.length === 0) return [];
  return keys.map((name) => ({ name, type: normalizeTypeDisplay(valueText) }));
}

function objectFieldsOfType(
  typeText: string | undefined,
  aliases: Map<string, string>,
  seen = new Set<string>(),
): ObjectFieldInfo[] {
  if (!typeText) return [];
  const text = resolveAliasTypeText(typeText, aliases);
  if (!text) return [];
  if (text.includes('|')) {
    const members = splitTopLevelUnionMembers(text);
    if (members.length > 1) {
      const byName = new Map<string, string>();
      for (const member of members) {
        for (const field of objectFieldsOfType(member, aliases, new Set(seen))) {
          if (!byName.has(field.name)) byName.set(field.name, field.type);
        }
      }
      if (byName.size > 0) {
        return [...byName.entries()].map(([name, type]) => ({ name, type }));
      }
    }
  }
  const recordFields = recordLiteralFieldsOfType(text);
  if (recordFields.length > 0) return recordFields;
  if (!text.startsWith('{') || !text.endsWith('}')) return [];
  let tokens: Token[];
  try {
    tokens = lex(text).tokens.filter((token) => token.type !== 'eof');
  } catch {
    return [];
  }
  const fields: ObjectFieldInfo[] = [];
  let i = 1;
  while (i < tokens.length - 1) {
    const keyToken = tokens[i];
    if (keyToken.type !== 'ident' && keyToken.type !== 'string') {
      i += 1;
      continue;
    }
    const colon = tokens[i + 1];
    if (!colon || colon.type !== 'punct' || colon.value !== ':') {
      i += 1;
      continue;
    }
    const typeEnd = scanExclTypeExpr(tokens, i + 2);
    if (typeEnd < 0) break;
    fields.push({
      name: keyToken.value,
      type: normalizeTypeDisplay(sliceTokenRange(text, tokens, i + 2, typeEnd)),
    });
    i = typeEnd;
  }
  return fields;
}

function symbolTypeAliases(symbols: { symbol: ExclSymbol }[]): Map<string, string> {
  const aliases = new Map<string, string>();
  for (const { symbol } of symbols) {
    if (symbol.kind !== 'type') continue;
    const match = /^type<(.+)>$/.exec(symbol.detail.trim());
    if (match) aliases.set(symbol.name, match[1].trim());
  }
  return aliases;
}

/** `$` / `$pre` 位置补全当前作用域变量，label 与插入文本都带 `$`。 */
function exclDollarCompletion(
  doc: TextDocument,
  text: string,
  offset: number,
  symbols: { symbol: ExclSymbol; fromInclude?: string }[],
): CompletionList | null {
  const before = text.slice(0, offset);
  const match = /\$([@?A-Za-z0-9_]*)$/.exec(before);
  if (!match) return null;
  const dollarStart = offset - match[0].length;
  let end = offset;
  while (end < text.length && /[A-Za-z0-9_]/.test(text[end])) end += 1;
  const prefix = text.slice(dollarStart, offset);
  const range = Range.create(doc.positionAt(dollarStart), doc.positionAt(end));
  const items: CompletionItem[] = [];
  const seen = new Set<string>();
  for (const { symbol, fromInclude } of symbols) {
    if (symbol.kind !== 'variable' && symbol.kind !== 'parameter') continue;
    const label = `$${symbol.name}`;
    if (!label.startsWith(prefix) || seen.has(symbol.name)) continue;
    seen.add(symbol.name);
    items.push({
      label,
      kind: CompletionItemKind.Variable,
      detail: symbol.detail || (symbol.kind === 'parameter' ? '参数' : '变量'),
      documentation: {
        kind: MarkupKind.Markdown,
        value: fromInclude
          ? `来自 #include ${fromInclude} 的变量：\`${label}\`${symbol.type ? `\n\n类型：\`${symbol.type}\`` : ''}`
          : `当前文件变量：\`${label}\`${symbol.type ? `\n\n类型：\`${symbol.type}\`` : ''}`,
      },
      insertText: label,
      filterText: label,
      textEdit: { range, newText: label },
      sortText: `${symbol.kind === 'parameter' ? '1' : '0'}_${symbol.name}`,
    });
  }
  for (const special of [
    { label: '$@', detail: '全部实参', sort: '2' },
    { label: '$?', detail: '可变参数数组', sort: '2' },
  ]) {
    if (!special.label.startsWith(prefix) || seen.has(special.label)) continue;
    seen.add(special.label);
    items.push({
      label: special.label,
      kind: CompletionItemKind.Variable,
      detail: special.detail,
      insertText: special.label,
      filterText: special.label,
      textEdit: { range, newText: special.label },
      sortText: `${special.sort}_${special.label}`,
    });
  }
  return { isIncomplete: false, items };
}

/** 解析 `$var` 加上已有成员链后的当前对象字段列表。 */
function exclObjectFieldsForReference(
  varName: string,
  chainText: string,
  offset: number,
  symbols: { symbol: ExclSymbol; fromInclude?: string }[],
): ObjectFieldInfo[] {
  let baseSymbol: ExclSymbol | undefined;
  for (const { symbol, fromInclude } of symbols) {
    if (symbol.kind !== 'variable' && symbol.kind !== 'parameter') continue;
    if (symbol.name !== varName) continue;
    if (fromInclude || symbol.offset <= offset) baseSymbol = symbol;
  }
  if (!baseSymbol?.type) return [];
  const aliases = symbolTypeAliases(symbols);
  let currentType: string | undefined = baseSymbol.type;
  const segmentRegex = /\.([A-Za-z_][A-Za-z0-9_]*)|\[(\d+|"[^"]*"|'[^']*')\]/g;
  let segmentMatch: RegExpExecArray | null;
  while ((segmentMatch = segmentRegex.exec(chainText)) !== null && currentType) {
    if (segmentMatch[1] !== undefined) {
      const fields = objectFieldsOfType(currentType, aliases);
      const field = fields.find((candidate) => candidate.name === segmentMatch![1]);
      currentType = field?.type;
    } else if (/^\d+$/.test(segmentMatch[2])) {
      currentType = arrayElemTypeOf(currentType);
    } else {
      const rawKey = segmentMatch[2].slice(1, -1);
      let key = rawKey;
      try {
        key = JSON.parse(`"${rawKey}"`) as string;
      } catch {
        // 保留原始键名
      }
      const fields = objectFieldsOfType(currentType, aliases);
      currentType = fields.find((candidate) => candidate.name === key)?.type;
    }
  }
  return currentType ? objectFieldsOfType(currentType, aliases) : [];
}

function buildObjectFieldCompletionItems(
  doc: TextDocument,
  fields: ObjectFieldInfo[],
  prefix: string,
  start: number,
  end: number,
  quoted: boolean,
): CompletionItem[] {
  const range = Range.create(doc.positionAt(start), doc.positionAt(end));
  const seen = new Set<string>();
  const items: CompletionItem[] = [];
  for (const field of fields) {
    if (!field.name.startsWith(prefix) || seen.has(field.name)) continue;
    seen.add(field.name);
    const insertText = quoted ? `"${field.name}"` : field.name;
    items.push({
      label: field.name,
      kind: CompletionItemKind.Property,
      detail: field.type,
      documentation: {
        kind: MarkupKind.Markdown,
        value: `对象属性 \`${field.name}\`\n\n类型：\`${field.type}\``,
      },
      insertText,
      filterText: field.name,
      textEdit: { range, newText: insertText },
      sortText: `0_${field.name}`,
    });
  }
  return items;
}

/** `$obj.` / `$obj.pre` / `$obj.a.b.` 位置补全已推断对象的字段。 */
function exclObjectPropertyCompletion(
  doc: TextDocument,
  text: string,
  offset: number,
  symbols: { symbol: ExclSymbol; fromInclude?: string }[],
): CompletionList | null {
  const before = text.slice(0, offset);
  const match = /\$([A-Za-z_][A-Za-z0-9_]*)((?:\.[A-Za-z_][A-Za-z0-9_]*|\[(?:\d+|"[^"]*"|'[^']*')\])*)\.([A-Za-z0-9_]*)$/.exec(before);
  if (!match) return null;
  const varName = match[1];
  const chainText = match[2];
  const prefix = match[3];
  const prefixStart = offset - prefix.length;
  let end = offset;
  while (end < text.length && /[A-Za-z0-9_]/.test(text[end])) end += 1;
  const fields = exclObjectFieldsForReference(varName, chainText, offset, symbols);
  if (fields.length === 0) return null;
  const items = buildObjectFieldCompletionItems(doc, fields, prefix, prefixStart, end, false);
  return { isIncomplete: false, items };
}

/** `$obj[` / `$obj[]` / `$obj["` / `$obj["pre` 位置补全对象键名。 */
function exclObjectBracketCompletion(
  doc: TextDocument,
  text: string,
  offset: number,
  symbols: { symbol: ExclSymbol; fromInclude?: string }[],
): CompletionList | null {
  const before = text.slice(0, offset);
  const chainPattern = String.raw`((?:\.[A-Za-z_][A-Za-z0-9_]*|\[(?:\d+|"[^"]*"|'[^']*')\])*)`;
  const inStringMatch = new RegExp(String.raw`\$([A-Za-z_][A-Za-z0-9_]*)${chainPattern}\["([^"]*)$`).exec(before);
  const plainMatch = inStringMatch
    ? null
    : new RegExp(String.raw`\$([A-Za-z_][A-Za-z0-9_]*)${chainPattern}\[([\p{L}\p{N}_]*)$`, 'u').exec(before);
  const match = inStringMatch ?? plainMatch;
  if (!match) return null;
  const quoted = Boolean(inStringMatch);
  const varName = match[1];
  const chainText = match[2];
  const prefix = match[3];
  const prefixStart = offset - prefix.length;
  let end = offset;
  while (end < text.length && /[\p{L}\p{N}_]/u.test(text[end])) end += 1;
  const fields = exclObjectFieldsForReference(varName, chainText, offset, symbols);
  if (fields.length === 0) return null;
  const items = buildObjectFieldCompletionItems(doc, fields, prefix, prefixStart, end, !quoted);
  return { isIncomplete: false, items };
}

function completeExcl(doc: TextDocument, position: Position): CompletionList {
  const text = doc.getText();
  const offset = doc.offsetAt(position);
  const lineStart = text.lastIndexOf('\n', offset - 1) + 1;
  const before = text.slice(lineStart, offset);
  const items: CompletionItem[] = [];
  const docPath = uriToFilePath(doc.uri);

  const importPath = completeImportPath(doc, offset);
  if (importPath) return { isIncomplete: false, items: importPath.items };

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

  const symbolEntries: { symbol: ExclSymbol; fromInclude?: string }[] = collectExclSymbols(text, docPath).map((symbol) => ({
    symbol,
  }));
  if (docPath) {
    for (const included of collectIncludedFiles(docPath)) {
      for (const symbol of collectTopLevelExclSymbols(included.text, included.path)) {
        symbolEntries.push({ symbol, fromInclude: path.relative(path.dirname(docPath), included.path) });
      }
    }
  }
  // 当前文件里对 #include 变量的后续字段赋值（如 cfg.extra=...）也要补全。
  applyExclFieldAssignmentsCore(
    text,
    symbolEntries.map((entry) => entry.symbol),
    (name, assignOffset) => {
      let local: ExclSymbol | undefined;
      let included: ExclSymbol | undefined;
      for (const entry of symbolEntries) {
        const symbol = entry.symbol;
        if (symbol.name !== name) continue;
        if (symbol.kind !== 'variable' && symbol.kind !== 'parameter') continue;
        if (entry.fromInclude === undefined) {
          if (symbol.offset <= assignOffset) local = symbol;
        } else {
          included = symbol;
        }
      }
      return local ?? included;
    },
    docPath,
    0,
  );
  const dollarCompletion = exclDollarCompletion(doc, text, offset, symbolEntries);
  if (dollarCompletion) return dollarCompletion;
  const propertyCompletion = exclObjectPropertyCompletion(doc, text, offset, symbolEntries);
  if (propertyCompletion) return propertyCompletion;
  const bracketCompletion = exclObjectBracketCompletion(doc, text, offset, symbolEntries);
  if (bracketCompletion) return bracketCompletion;
  const modifierSlot = exclModifierSlotContext(text, offset, symbolEntries);
  if (modifierSlot) {
    const range = Range.create(doc.positionAt(modifierSlot.from), doc.positionAt(modifierSlot.to));
    const values = modifierSlot.allowed;
    const items = values.map((value) => ({
      label: value,
      kind: CompletionItemKind.EnumMember,
      detail: `${modifierSlot.callName} 修饰符枚举`,
      documentation: { kind: MarkupKind.Markdown, value: `修饰符词 \`${value}\`（${modifierSlot.callName}）。` },
      insertText: value,
      textEdit: { range, newText: value },
      sortText: `0_${value}`,
    }));
    return { isIncomplete: false, items };
  }

  const seenLocal = new Set<string>();
  for (const { symbol, fromInclude } of symbolEntries) {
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
      documentation: fromInclude
        ? `#include ${fromInclude}${symbol.kind === 'type' ? ' 类型别名' : symbol.kind === 'macro' ? ' 宏' : symbol.kind === 'function' ? ' 函数' : ' 变量'}：${symbol.name}`
        : `当前文件${symbol.kind === 'type' ? '类型别名' : symbol.kind === 'macro' ? '宏' : symbol.kind === 'parameter' ? '参数' : '标识符'}：${symbol.name}`,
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
    for (const name of ['return', 'true', 'false', 'null', 'newline']) {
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

  if (!hasDollar) {
    const dict = dictionary();
    const lower = prefix.toLowerCase();
    const entries = lower
      ? dict.entries.filter(
          (entry) => entry.word.toLowerCase().startsWith(lower) || entry.zh.includes(prefix),
        )
      : dict.entries.filter((entry) => entry.struct === 's');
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
        filterText: `${entry.word} ${entry.zh}`,
        sortText: `6_${entry.word}`,
      });
    }
  }

  // 前缀过滤严格区分大小写：EXCL 变量/函数/类型/内建名都区分大小写，
  // 不能把 WIDTH 这类不同大小写的候选带进用户输入 wid 的结果里。
  const filtered = prefix
    ? items.filter(
        (item) =>
          item.label.startsWith(prefix) ||
          String(item.filterText ?? '').includes(prefix),
      )
    : items;
  // 有前缀时标记 isIncomplete，让客户端继续按最新前缀向服务端取候选，
  // 避免客户端缓存旧列表后用自身不区分大小写的模糊过滤重新放回错误大小写的变量。
  return { isIncomplete: prefix.length > 0, items: filtered };
}

function hoverExcl(doc: TextDocument, position: Position): Hover | null {
  const text = doc.getText();
  const docPath = uriToFilePath(doc.uri);
  const offset = doc.offsetAt(position);
  const ident = identifierAt(text, offset);
  if (!ident) return null;
  const range = Range.create(doc.positionAt(ident.start), doc.positionAt(ident.end));
  const classified = findClassifiedAt(classifyExclTokens(doc, text, dictionary()), offset);
  const kind = classified?.kind;

  if (kind === 'dictionaryWord') {
    const entry = dictionary().get(ident.name);
    if (entry) {
      const lines = [`**${entry.word}** — ${entry.zh || '（无中文名）'}`];
      if (entry.gloss) lines.push(entry.gloss);
      if (entry.struct) lines.push(`结构：\`${entry.struct}\``);
      return { contents: { kind: MarkupKind.Markdown, value: lines.join('\n\n') }, range };
    }
  }
  if (kind === 'xclModifier') {
    return {
      contents: { kind: MarkupKind.Markdown, value: `**修饰符** \`${ident.name}\`\n\n用于 XCL 结构函数。` },
      range,
    };
  }
  if (kind === 'builtinFunction' || kind === 'function') {
    const builtin = EXCL_BUILTINS[ident.name];
    if (builtin) {
      return {
        contents: {
          kind: MarkupKind.Markdown,
          value: `\`\`\`excl\n${builtin.signature}\n\`\`\`\n\n${builtin.summary}`,
        },
        range,
      };
    }
  }
  if (kind === 'type' || kind === undefined) {
    const typeDoc = EXCL_TYPES[ident.name];
    if (typeDoc) {
      return {
        contents: { kind: MarkupKind.Markdown, value: `**${ident.name}**\n\n${typeDoc}` },
        range,
      };
    }
  }
  if (kind === 'keyword' || kind === undefined) {
    if (EXCL_KEYWORD_INFO[ident.name]) {
      return {
        contents: { kind: MarkupKind.Markdown, value: `**${ident.name}**\n\n${EXCL_KEYWORD_INFO[ident.name]}` },
        range,
      };
    }
  }

  const symbol = findSymbol(collectExclSymbols(text, docPath), ident.name, offset);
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
      range,
    };
  }

  // 未分类时保持原有兜底：内建函数/类型/关键字/变量。
  const builtin = EXCL_BUILTINS[ident.name];
  if (builtin) {
    return {
      contents: {
        kind: MarkupKind.Markdown,
        value: `\`\`\`excl\n${builtin.signature}\n\`\`\`\n\n${builtin.summary}`,
      },
      range,
    };
  }
  const typeDoc = EXCL_TYPES[ident.name];
  if (typeDoc) {
    return { contents: { kind: MarkupKind.Markdown, value: `**${ident.name}**\n\n${typeDoc}` }, range };
  }
  if (EXCL_KEYWORD_INFO[ident.name]) {
    return {
      contents: { kind: MarkupKind.Markdown, value: `**${ident.name}**\n\n${EXCL_KEYWORD_INFO[ident.name]}` },
      range,
    };
  }
  return null;
}

interface ExclImportRef {
  kind: 'include' | 'require';
  targetPath: string;
  start: number;
  end: number;
  varName?: string;
}

function tokenRawLength(token: Token): number {
  return Math.max(1, (token.raw ?? token.value).length);
}

/** 用词法记号解析当前文件的 #include 与 require()，带源码偏移范围。 */
function parseExclImports(text: string, docPath: string | null): ExclImportRef[] {
  const refs: ExclImportRef[] = [];
  let lexed;
  try {
    lexed = lex(text);
  } catch {
    return refs;
  }
  const tokens = lexed.tokens.filter((token) => token.type !== 'eof');
  const starts = lineStartsOf(text);
  const offsets = tokens.map((token) => (starts[token.line - 1] ?? 0) + (token.col - 1));
  const dir = docPath ? path.dirname(docPath) : process.cwd();
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token.type === 'ident' && token.value === '#include') {
      const next = tokens[i + 1];
      if (next?.type === 'string') {
        refs.push({
          kind: 'include',
          targetPath: path.resolve(dir, next.value),
          start: offsets[i],
          end: offsets[i + 1] + tokenRawLength(next),
        });
      }
      continue;
    }
    if (
      token.type === 'ident' &&
      token.value === 'require' &&
      tokens[i + 1]?.type === 'punct' &&
      tokens[i + 1].value === '(' &&
      tokens[i + 2]?.type === 'string'
    ) {
      let end = offsets[i + 2] + tokenRawLength(tokens[i + 2]);
      if (tokens[i + 3]?.type === 'punct' && tokens[i + 3].value === ')') {
        end = offsets[i + 3] + 1;
      }
      const lineStart = text.lastIndexOf('\n', offsets[i] - 1) + 1;
      const prefix = text.slice(lineStart, offsets[i]);
      const assign = /(?:^|[;\s])([A-Za-z_][A-Za-z0-9_]*)\s*(?::[^=]*?)?(?::=|=)\s*$/.exec(prefix);
      refs.push({
        kind: 'require',
        targetPath: path.resolve(dir, tokens[i + 2].value),
        start: offsets[i],
        end,
        varName: assign?.[1],
      });
    }
  }
  return refs;
}

function readExclFileText(filePath: string): string | undefined {
  return readFileOverlay(filePath);
}

function locationAtOffset(filePath: string, text: string, start: number, end = start + 1): Location {
  const starts = lineStartsOf(text);
  const posAt = (offset: number): Position => {
    const clamped = Math.max(0, Math.min(offset, text.length));
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = Math.floor((lo + hi + 1) / 2);
      if (starts[mid] <= clamped) lo = mid;
      else hi = mid - 1;
    }
    return Position.create(lo, clamped - starts[lo]);
  };
  return Location.create(
    pathToFileURL(path.resolve(filePath)).href,
    Range.create(posAt(start), posAt(Math.max(end, start + 1))),
  );
}

/** 按文本展开顺序收集当前文件直接/间接 #include 的文件。 */
function collectIncludedFiles(
  docPath: string,
  visited = new Set<string>(),
  depth = 0,
): { path: string; text: string }[] {
  const out: { path: string; text: string }[] = [];
  if (depth > 32) return out;
  const text = readExclFileText(docPath);
  if (text === undefined) return out;
  for (const ref of parseExclImports(text, docPath)) {
    if (ref.kind !== 'include') continue;
    const target = path.resolve(ref.targetPath);
    if (visited.has(target)) continue;
    const includedText = readExclFileText(target);
    if (includedText === undefined) continue;
    visited.add(target);
    out.push({ path: target, text: includedText });
    out.push(...collectIncludedFiles(target, visited, depth + 1));
  }
  return out;
}

function findObjectFieldDefinition(text: string, key: string): { start: number; end: number } | null {
  let lexed;
  try {
    lexed = lex(text);
  } catch {
    return null;
  }
  const tokens = lexed.tokens.filter((token) => token.type !== 'eof');
  const starts = lineStartsOf(text);
  const offsets = tokens.map((token) => (starts[token.line - 1] ?? 0) + (token.col - 1));
  for (let i = 0; i < tokens.length - 1; i++) {
    const token = tokens[i];
    const next = tokens[i + 1];
    if (token.type === 'ident' && token.value === key && next.type === 'punct' && next.value === '=') {
      return { start: offsets[i], end: offsets[i] + key.length };
    }
  }
  return null;
}

/** 在目标文件中查找导出符号（顶层声明、对象字段、以及其 #include 的文件）。 */
function findExportedSymbolInFile(filePath: string, name: string, visited = new Set<string>()): Location | null {
  const resolved = path.resolve(filePath);
  if (visited.has(resolved)) return null;
  visited.add(resolved);
  const text = readExclFileText(resolved);
  if (text === undefined) return null;
  const symbol = collectExclSymbols(text, resolved).find((item) => item.name === name);
  if (symbol) return locationAtOffset(resolved, text, symbol.offset, symbol.endOffset);
  const field = findObjectFieldDefinition(text, name);
  if (field) return locationAtOffset(resolved, text, field.start, field.end);
  for (const included of collectIncludedFiles(resolved)) {
    const includedSymbol = collectExclSymbols(included.text, included.path).find((item) => item.name === name);
    if (includedSymbol) {
      return locationAtOffset(included.path, included.text, includedSymbol.offset, includedSymbol.endOffset);
    }
    const includedField = findObjectFieldDefinition(included.text, name);
    if (includedField) {
      return locationAtOffset(included.path, included.text, includedField.start, includedField.end);
    }
  }
  return null;
}

function requireTargetForMemberAccess(text: string, docPath: string, identStart: number): string | null {
  const lineStart = text.lastIndexOf('\n', identStart - 1) + 1;
  const before = text.slice(lineStart, identStart);
  const match = /([A-Za-z_][A-Za-z0-9_]*)\s*\.\s*$/.exec(before);
  if (!match) return null;
  const receiver = match[1];
  for (const ref of parseExclImports(text, docPath)) {
    if (ref.kind === 'require' && ref.varName === receiver) return ref.targetPath;
  }
  return null;
}

function filePathDefinition(doc: TextDocument, text: string, offset: number): Location | null {
  try {
    if (!doc.uri.startsWith('file://')) return null;
    const docPath = path.resolve(fileURLToPath(doc.uri));
    for (const ref of parseExclImports(text, docPath)) {
      if (offset >= ref.start && offset <= ref.end) {
        return Location.create(pathToFileURL(ref.targetPath).href, Range.create(0, 0, 0, 0));
      }
    }
    const dir = path.dirname(docPath);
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
  const docPath = uriToFilePath(doc.uri);

  // require 模块对象成员访问：mod.foo → 目标文件里的 foo 定义
  if (docPath) {
    const requireTarget = requireTargetForMemberAccess(text, docPath, ident.start);
    if (requireTarget) {
      const targetLocation = findExportedSymbolInFile(requireTarget, ident.name);
      if (targetLocation) return targetLocation;
    }
  }

  // 当前文件内的声明（真正变量/函数/类型/宏/参数）
  const symbol = findSymbol(collectExclSymbols(text, docPath), ident.name, offset);
  if (symbol) {
    return Location.create(
      doc.uri,
      Range.create(doc.positionAt(symbol.offset), doc.positionAt(symbol.endOffset)),
    );
  }

  // #include 是文本复制粘贴：在当前文件找不到时，到被包含文件（含递归包含）里找定义
  if (docPath) {
    for (const included of collectIncludedFiles(docPath)) {
      const includedSymbol = collectExclSymbols(included.text, included.path).find((item) => item.name === ident.name);
      if (includedSymbol) {
        return locationAtOffset(included.path, included.text, includedSymbol.offset, includedSymbol.endOffset);
      }
      const includedField = findObjectFieldDefinition(included.text, ident.name);
      if (includedField) {
        return locationAtOffset(included.path, included.text, includedField.start, includedField.end);
      }
    }
  }
  return null;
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
  const symbols = collectExclSymbols(text, uriToFilePath(doc.uri));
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
  const symbols = collectExclSymbols(text, uriToFilePath(doc.uri));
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
  const symbols = collectExclSymbols(text, uriToFilePath(doc.uri));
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
 * 语义高亮（上下文感知）
 * ================================================================== */

const SEMANTIC_TOKEN_TYPES = [
  'dictionaryWord',
  'builtinFunction',
  'xclModifier',
  'variable',
  'parameter',
  'function',
  'type',
  'keyword',
  'property',
  'macro',
  'wordLiteral',
] as const;
type SemanticTokenKind = (typeof SEMANTIC_TOKEN_TYPES)[number];
const SEMANTIC_TOKEN_TYPE_INDEX = Object.fromEntries(
  SEMANTIC_TOKEN_TYPES.map((type, index) => [type, index]),
) as Record<SemanticTokenKind, number>;
const SEMANTIC_TOKEN_MODIFIERS = ['defaultLibrary', 'declaration'];
const DEFAULT_LIBRARY_MOD = 1;

interface ClassifiedToken {
  line: number;
  character: number;
  length: number;
  kind: SemanticTokenKind;
  start: number;
  end: number;
  word: string;
}

function tokenText(token: Token): string {
  return token.raw ?? token.value;
}

function tokensAdjacent(a: Token, b: Token): boolean {
  return a.line === b.line && a.col + tokenText(a).length === b.col;
}

function isPunctToken(token: Token | undefined, value: string): boolean {
  return Boolean(token && token.type === 'punct' && token.value === value);
}

function isPunctValue(token: Token | undefined, values: readonly string[]): boolean {
  return Boolean(token && token.type === 'punct' && values.includes(token.value));
}

function exclTokenSig(token: Token): string {
  return `${token.type}:${token.raw ?? token.value}`;
}

function matchExclMacroSequence(tokens: Token[], start: number, keyTokens: Token[]): boolean {
  if (keyTokens.length < 2 || start + keyTokens.length > tokens.length) return false;
  for (let k = 0; k < keyTokens.length; k += 1) {
    const current = tokens[start + k];
    if (!current || exclTokenSig(current) !== exclTokenSig(keyTokens[k])) return false;
    if (k > 0 && !tokensAdjacent(tokens[start + k - 1], current)) return false;
  }
  return true;
}

function findExclMultiTokenMacro(
  tokens: Token[],
  start: number,
  defs: readonly { key: string; keyTokens: Token[] }[],
): { key: string; keyTokens: Token[] } | undefined {
  let matched: { key: string; keyTokens: Token[] } | undefined;
  for (const def of defs) {
    if (!matchExclMacroSequence(tokens, start, def.keyTokens)) continue;
    if (!matched || def.keyTokens.length > matched.keyTokens.length) matched = def;
  }
  return matched;
}

function scanExclTypeAtom(tokens: Token[], start: number): number {
  let i = start;
  const tok = tokens[i];
  if (!tok) return -1;
  if (isPunctToken(tok, '(')) {
    const inner = scanExclTypeExpr(tokens, i + 1);
    if (inner < 0) return -1;
    i = inner;
    if (isPunctToken(tokens[i], ')')) i += 1;
    else return -1;
  } else if (isPunctToken(tok, '{')) {
    i += 1;
    while (i < tokens.length && !isPunctToken(tokens[i], '}')) {
      const key = tokens[i];
      if (!key || (key.type !== 'ident' && key.type !== 'string')) return -1;
      i += 1;
      if (!isPunctToken(tokens[i], ':')) return -1;
      i += 1;
      const fieldType = scanExclTypeExpr(tokens, i);
      if (fieldType < 0) return -1;
      i = fieldType;
    }
    if (!isPunctToken(tokens[i], '}')) return -1;
    i += 1;
  } else if (tok.type === 'number' || tok.type === 'string') {
    i += 1;
  } else if (isPunctToken(tok, '-') && tokens[i + 1]?.type === 'number' && tokensAdjacent(tok, tokens[i + 1])) {
    i += 2;
  } else if (tok.type === 'ident') {
    if (
      tok.value === 'fn' &&
      isPunctToken(tokens[i + 1], '(') &&
      tokensAdjacent(tok, tokens[i + 1])
    ) {
      // 函数签名类型：fn(number string)->bool、fn(number ...string)->word
      i += 2;
      while (i < tokens.length && !isPunctToken(tokens[i], ')')) {
        if (isPunctToken(tokens[i], '...')) i += 1;
        const param = scanExclTypeExpr(tokens, i);
        if (param <= i) return -1;
        i = param;
      }
      if (!isPunctToken(tokens[i], ')')) return -1;
      i += 1;
      if (!(isPunctToken(tokens[i], '-') && isPunctToken(tokens[i + 1], '>'))) return -1;
      i += 2;
      const ret = scanExclTypeExpr(tokens, i);
      if (ret <= i) return -1;
      i = ret;
    } else {
      i += 1;
      if (isPunctToken(tokens[i], '<')) {
        i += 1;
        // 支持单参数与多参数泛型：Array<T>、Record<K V>、List<number string>
        while (i < tokens.length && !isPunctToken(tokens[i], '>')) {
          const inner = scanExclTypeExpr(tokens, i);
          if (inner <= i) return -1;
          i = inner;
        }
        if (isPunctToken(tokens[i], '>')) i += 1;
        else return -1;
      }
    }
  } else {
    return -1;
  }
  while (isPunctToken(tokens[i], '[')) {
    i += 1;
    if (isPunctToken(tokens[i], ']')) {
      i += 1;
    } else {
      if (tokens[i]?.type !== 'number') return -1;
      i += 1;
      if (isPunctToken(tokens[i], ']')) i += 1;
      else return -1;
    }
  }
  return i;
}

function scanExclTypeExpr(tokens: Token[], start: number): number {
  let i = scanExclTypeAtom(tokens, start);
  if (i < 0) return -1;
  while (isPunctToken(tokens[i], '|')) {
    const next = scanExclTypeAtom(tokens, i + 1);
    if (next < 0) break;
    i = next;
  }
  return i;
}

function skipGenericArgs(tokens: Token[], start: number): number {
  const lt = tokens[start];
  if (!lt || !isPunctToken(lt, '<')) return -1;
  let depth = 0;
  for (let j = start; j < tokens.length; j += 1) {
    if (isPunctToken(tokens[j], '<')) depth += 1;
    else if (isPunctToken(tokens[j], '>')) {
      if (isPunctToken(tokens[j - 1], '-')) continue; // 函数类型的 -> 不是泛型右尖括号
      depth -= 1;
      if (depth === 0) return j + 1;
    } else if (isPunctToken(tokens[j], ';')) {
      return -1;
    }
  }
  return -1;
}

function markExclTypeTokens(tokens: Token[], start: number, end: number, target: Set<number>): void {
  for (let k = start; k < end; k += 1) {
    const t = tokens[k];
    if (t.type === 'ident' || t.type === 'number' || t.type === 'string') target.add(k);
  }
}

function isGenericCallHead(tokens: Token[], index: number): boolean {
  const tok = tokens[index];
  const lt = tokens[index + 1];
  if (!tok || tok.type !== 'ident') return false;
  if (!lt || !isPunctToken(lt, '<') || !tokensAdjacent(tok, lt)) return false;
  const afterGeneric = skipGenericArgs(tokens, index + 1);
  if (afterGeneric < 0) return false;
  const open = tokens[afterGeneric];
  return Boolean(open && isPunctToken(open, '(') && tokensAdjacent(tokens[afterGeneric - 1], open));
}

function isFnLiteralStart(tokens: Token[], index: number): boolean {
  const fnTok = tokens[index];
  if (!fnTok || fnTok.type !== 'ident' || fnTok.value !== 'fn') return false;
  let openIndex = index + 1;
  if (isPunctToken(tokens[openIndex], '<') && tokensAdjacent(fnTok, tokens[openIndex])) {
    const afterGeneric = skipGenericArgs(tokens, openIndex);
    if (afterGeneric < 0) return false;
    openIndex = afterGeneric;
  }
  const open = tokens[openIndex];
  if (!open || !isPunctToken(open, '(') || !tokensAdjacent(tokens[openIndex - 1], open)) return false;
  let depth = 0;
  for (let j = openIndex; j < tokens.length; j += 1) {
    if (isPunctToken(tokens[j], '(')) depth += 1;
    else if (isPunctToken(tokens[j], ')')) {
      depth -= 1;
      if (depth === 0) return false;
    } else if (depth === 1 && isPunctToken(tokens[j], '{')) {
      // EXCL 函数字面量语法：fn(params { body })
      return true;
    }
  }
  return false;
}

function classifyExclTokens(doc: TextDocument, text: string, dict: Dictionary): ClassifiedToken[] {
  const lexed = lex(text);
  const tokens = lexed.tokens.filter((token) => token.type !== 'eof');
  if (tokens.length === 0) return [];
  const macroDefs = [...lexed.macros.values()];
  const lineStarts = lineStartsOf(text);
  const tokenOffset = (token: Token): number => (lineStarts[token.line - 1] ?? 0) + (token.col - 1);
  const lineStart = (line: number): number => lineStarts[line - 1] ?? 0;

  // 1. 标记类型标注上下文：`name:Type`、`type<Type>("Name")`、函数参数等。
  const typeIndices = new Set<number>();
  const keywordTypeIndices = new Set<number>();
  const macroDefLines = new Set<number>();
  for (const token of tokens) {
    if (token.type === 'ident' && token.value === '#define') macroDefLines.add(token.line);
  }
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (isPunctToken(tok, ':')) {
      // EXCL 要求类型标注紧贴声明名（`name:Type`）。顶层的 `:` 可能是 XCL 文字或
      // 自定义宏（例如 `#define : word` 后的 `: something`），不能把后续词当类型。
      const prev = tokens[i - 1];
      const tightDeclarationColon = Boolean(
        prev &&
          prev.type === 'ident' &&
          prev.line === tok.line &&
          tokensAdjacent(prev, tok) &&
          !macroDefLines.has(tok.line),
      );
      if (!tightDeclarationColon) continue;
      const end = scanExclTypeExpr(tokens, i + 1);
      if (end > i + 1) {
        markExclTypeTokens(tokens, i + 1, end, typeIndices);
        i = end - 1;
      }
    } else if (
      tok.type === 'ident' &&
      tok.value === 'type' &&
      isPunctToken(tokens[i + 1], '<') &&
      tokensAdjacent(tok, tokens[i + 1])
    ) {
      keywordTypeIndices.add(i);
      const angleEnd = skipGenericArgs(tokens, i + 1);
      if (angleEnd > 0) {
        const openParen = angleEnd;
        let closeParen = -1;
        if (isPunctToken(tokens[openParen], '(')) {
          // 找到与第一个 ( 配对的 )
          let depth = 0;
          for (let k = openParen; k < tokens.length; k += 1) {
            if (isPunctToken(tokens[k], '(')) depth += 1;
            else if (isPunctToken(tokens[k], ')')) {
              depth -= 1;
              if (depth === 0) {
                closeParen = k;
                break;
              }
            }
          }
        }
        const afterFirst = closeParen + 1;
        if (closeParen > openParen && isPunctToken(tokens[afterFirst], '(') && tokensAdjacent(tokens[closeParen], tokens[afterFirst])) {
          // 参数化别名：type<T U>(Body)("Name")
          markExclTypeTokens(tokens, i + 2, angleEnd - 1, typeIndices);
          const bodyStart = openParen + 1;
          const bodyEnd = scanExclTypeExpr(tokens, bodyStart);
          if (bodyEnd > bodyStart) {
            markExclTypeTokens(tokens, bodyStart, bodyEnd, typeIndices);
          }
          let depth = 0;
          let secondClose = -1;
          for (let k = afterFirst; k < tokens.length; k += 1) {
            if (isPunctToken(tokens[k], '(')) depth += 1;
            else if (isPunctToken(tokens[k], ')')) {
              depth -= 1;
              if (depth === 0) {
                secondClose = k;
                break;
              }
            }
          }
          i = Math.max(i, secondClose > 0 ? secondClose : closeParen);
        } else {
          // 旧语法：type<Body>("Name")
          const end = scanExclTypeExpr(tokens, i + 2);
          if (end > i + 2) {
            markExclTypeTokens(tokens, i + 2, end, typeIndices);
            i = Math.max(i, closeParen > 0 ? closeParen : end - 1);
          }
        }
      }
    } else if (
      tok.type === 'ident' &&
      (tok.value === 'fn' || isGenericCallHead(tokens, i)) &&
      isPunctToken(tokens[i + 1], '<') &&
      tokensAdjacent(tok, tokens[i + 1])
    ) {
      const end = skipGenericArgs(tokens, i + 1);
      if (end > 0) {
        markExclTypeTokens(tokens, i + 2, end - 1, typeIndices);
      }
    }
  }

  // 2. 括号配对与函数参数名、修饰符位置。
  const parenMatch = new Map<number, number>();
  const parenStack: number[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    if (isPunctToken(tokens[i], '(')) parenStack.push(i);
    else if (isPunctToken(tokens[i], ')')) {
      const open = parenStack.pop();
      if (open !== undefined) parenMatch.set(i, open);
    }
  }
  const closingCallName = new Map<number, string>();
  for (const [close, open] of parenMatch) {
    const before = tokens[open - 1];
    if (before && before.type === 'ident' && tokensAdjacent(before, tokens[open])) {
      closingCallName.set(close, before.value);
    }
  }
  const paramIndices = new Set<number>();
  for (let i = 0; i < tokens.length; i += 1) {
    if (isFnLiteralStart(tokens, i)) {
      let depth = 0;
      for (let j = i + 1; j < tokens.length; j += 1) {
        if (isPunctToken(tokens[j], '(')) depth += 1;
        else if (isPunctToken(tokens[j], ')')) {
          depth -= 1;
          if (depth === 0) break;
        } else if (depth === 1 && isPunctToken(tokens[j], '{')) {
          break; // 参数列表结束，后面是函数体
        } else if (depth === 1 && tokens[j].type === 'ident') {
          const next = tokens[j + 1];
          if (next && isPunctToken(next, ':') && tokensAdjacent(tokens[j], next)) {
            paramIndices.add(j);
          }
        }
      }
    }
  }

  // 3. 声明符号（变量/函数/参数/宏）与宏名。
  const symbols = collectExclSymbols(text, uriToFilePath(doc.uri));
  const declaredKinds = new Map<string, ExclSymbol['kind']>();
  for (const symbol of symbols) {
    const col = symbol.offset - lineStart(symbol.line) + 1;
    declaredKinds.set(`${symbol.line}:${col}`, symbol.kind);
  }
  const macroNames = new Set(symbols.filter((symbol) => symbol.kind === 'macro').map((symbol) => symbol.name));

  const braceKinds: boolean[] = []; // true 表示对象字面量，false 表示语句块
  const insideObject = (): boolean => braceKinds[braceKinds.length - 1] === true;
  const braceIsObject = (index: number): boolean => {
    const prev = tokens[index - 1];
    if (!prev) return false;
    if (isPunctToken(prev, ')')) {
      const open = parenMatch.get(index - 1);
      const beforeOpen = open === undefined ? undefined : tokens[open - 1];
      if (beforeOpen && beforeOpen.type === 'ident' && beforeOpen.value === 'fn') return false;
    }
    if (prev.line < tokens[index].line) {
      return isPunctValue(prev, ['=', '(', '[', ',', '|']);
    }
    return isPunctValue(prev, ['=', '(', '[', ',', '|']);
  };
  const modifierAllowedAt = (index: number, value: string): boolean => {
    if (!MODIFIERS.includes(value)) return false;
    const next = tokens[index + 1];
    if (!next || !isPunctToken(next, ')')) return false;
    const callName = closingCallName.get(index + 1);
    if (!callName) return false;
    return (modifiersFor(callName) as string[]).includes(value);
  };

  const result: ClassifiedToken[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (isPunctToken(tok, '{')) {
      braceKinds.push(braceIsObject(i));
      continue;
    }
    if (isPunctToken(tok, '}')) {
      braceKinds.pop();
      continue;
    }
    // 宏名可以是紧贴的多记号序列（如 `#define 123abc word` 的 123+abc）；
    // 命中时把整段按一个 macro 语义 token 输出，避免首段数字被当成数字高亮。
    const multiMacro = findExclMultiTokenMacro(tokens, i, macroDefs);
    if (multiMacro) {
      const macroLength = multiMacro.keyTokens.reduce((sum, part) => sum + tokenText(part).length, 0);
      const start = tokenOffset(tok);
      result.push({
        line: tok.line - 1,
        character: tok.col - 1,
        length: macroLength,
        kind: 'macro',
        start,
        end: start + macroLength,
        word: multiMacro.key,
      });
      i += multiMacro.keyTokens.length - 1;
      continue;
    }
    if ((tok.type === 'number' || tok.type === 'string') && typeIndices.has(i)) {
      const start = tokenOffset(tok);
      const raw = tok.type === 'string' ? `"${tok.value}"` : tokenText(tok);
      result.push({ line: tok.line - 1, character: tok.col - 1, length: tokenText(tok).length, kind: 'type', start, end: start + tokenText(tok).length, word: raw });
      continue;
    }
    if (tok.type !== 'ident') continue;
    const prev = tokens[i - 1];
    const next = tokens[i + 1];
    const prevTight = Boolean(prev && tokensAdjacent(prev, tok));
    const nextTight = Boolean(next && tokensAdjacent(tok, next));
    const posKey = `${tok.line}:${tok.col}`;
    const declaredKind = declaredKinds.get(posKey);
    let kind: SemanticTokenKind | undefined;

    if (typeIndices.has(i)) kind = 'type';
    else if (keywordTypeIndices.has(i)) kind = 'keyword';
    else if (tok.value === '#include') kind = 'keyword';
    else if (tok.value === 'true' || tok.value === 'false' || tok.value === 'null' || tok.value === 'newline' || tok.value === 'return') {
      kind = 'keyword';
    } else if (tok.value === 'fn' && isFnLiteralStart(tokens, i)) {
      kind = 'keyword';
    } else if (prev && prevTight && isPunctToken(prev, '$')) {
      kind = 'variable';
    } else if (prev && prevTight && isPunctToken(prev, '.')) {
      kind = 'property';
    } else if (insideObject() && next && nextTight && isPunctToken(next, '=')) {
      kind = 'property';
    } else if (paramIndices.has(i) || declaredKind === 'parameter') {
      kind = 'parameter';
    } else if (declaredKind === 'function') {
      kind = 'function';
    } else if (declaredKind === 'variable') {
      kind = 'variable';
    } else if (macroNames.has(tok.value)) {
      kind = 'macro';
    } else if (modifierAllowedAt(i, tok.value)) {
      kind = 'xclModifier';
    } else if (next && nextTight && isPunctValue(next, [':', '=', ':='])) {
      kind = 'variable';
    } else if (next && nextTight && isPunctToken(next, '(')) {
      kind = EXCL_BUILTINS[tok.value] ? 'builtinFunction' : 'function';
    } else if (next && nextTight && isPunctToken(next, '<') && isGenericCallHead(tokens, i)) {
      kind = EXCL_BUILTINS[tok.value] ? 'builtinFunction' : 'function';
    } else if (dict.get(tok.value)) {
      kind = 'dictionaryWord';
    } else {
      kind = 'wordLiteral';
    }

    const start = tokenOffset(tok);
    const end = start + tokenText(tok).length;
    result.push({ line: tok.line - 1, character: tok.col - 1, length: tokenText(tok).length, kind, start, end, word: tok.value });
  }
  return result;
}

interface XclFrame {
  name: string;
  argCount: number;
  mods: string[];
  modSeen: boolean;
}

function classifyXclTokens(doc: TextDocument, text: string, dict: Dictionary): ClassifiedToken[] {
  const result: ClassifiedToken[] = [];
  const stack: XclFrame[] = [];
  const completeParent = (): void => {
    const frame = stack[stack.length - 1];
    if (frame) frame.argCount += 1;
  };
  const tokenRe = /[A-Za-z0-9_.]+|[+-]?\d+(?:\.\d+)?|[()|]/y;
  const pushToken = (start: number, raw: string, kind: SemanticTokenKind): void => {
    const pos = doc.positionAt(start);
    result.push({
      line: pos.line,
      character: pos.character,
      length: raw.length,
      kind,
      start,
      end: start + raw.length,
      word: raw,
    });
  };
  let pos = 0;
  let pendingCall: string | null = null;
  while (pos < text.length) {
    if (/\s/.test(text[pos])) {
      pos += 1;
      continue;
    }
    tokenRe.lastIndex = pos;
    const match = tokenRe.exec(text);
    if (!match) {
      pos += 1;
      continue;
    }
    const raw = match[0];
    const start = pos;
    const end = pos + raw.length;
    pos = end;

    if (raw === '(') {
      const name = pendingCall ?? '';
      pendingCall = null;
      stack.push({ name, argCount: 0, mods: modifiersFor(name), modSeen: false });
      continue;
    }
    if (raw === ')') {
      const frame = stack.pop();
      if (frame) completeParent();
      continue;
    }
    if (raw === '|') {
      completeParent();
      continue;
    }

    const isCall = text[end] === '(';
    if (isCall) {
      pendingCall = raw;
      if (DSL_FUNCTIONS.includes(raw)) pushToken(start, raw, 'builtinFunction');
      continue;
    }

    const frame = stack[stack.length - 1];
    if (frame && frame.mods.length > 0 && frame.argCount === 2 && !frame.modSeen && frame.mods.includes(raw)) {
      frame.modSeen = true;
      pushToken(start, raw, 'xclModifier');
      continue;
    }

    const pureNumber = /^[+-]?\d+(?:\.\d+)?$/.test(raw);
    if (frame && frame.name === 'exp' && frame.argCount === 1) {
      // exp 的第二个参数是数字，不计入词典文字高亮。
      completeParent();
      continue;
    }
    if (pureNumber) {
      if (dict.get(raw)) pushToken(start, raw, 'dictionaryWord');
      completeParent();
      continue;
    }
    if (dict.get(raw)) pushToken(start, raw, 'dictionaryWord');
    completeParent();
  }
  return result;
}

function findClassifiedAt(classified: ClassifiedToken[], offset: number): ClassifiedToken | undefined {
  for (const token of classified) {
    if (offset >= token.start && offset < token.end) return token;
  }
  return undefined;
}

function semanticTokensFor(doc: TextDocument) {
  try {
    const dict = dictionary();
    const text = doc.getText();
    const classified =
      doc.languageId === 'excl'
        ? classifyExclTokens(doc, text, dict)
        : doc.languageId === 'xcl'
          ? classifyXclTokens(doc, text, dict)
          : [];
    const builder = new SemanticTokensBuilder();
    for (const token of classified) {
      const modifiers =
        token.kind === 'dictionaryWord' || token.kind === 'builtinFunction' || token.kind === 'xclModifier'
          ? DEFAULT_LIBRARY_MOD
          : 0;
      builder.push(token.line, token.character, token.length, SEMANTIC_TOKEN_TYPE_INDEX[token.kind], modifiers);
    }
    return builder.build();
  } catch {
    return { data: [] as number[] };
  }
}

/* ================================================================== *
 * 文件移动/重命名时自动更新 require / #include 路径
 * ================================================================== */

function decodeExclStringLiteral(raw: string): string {
  try {
    return JSON.parse(`"${raw}"`) as string;
  } catch {
    return raw;
  }
}

function encodeExclStringLiteral(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function isSkippedWorkspaceDir(name: string): boolean {
  return (
    name === 'node_modules' ||
    name === '.git' ||
    name === '.hg' ||
    name === '.svn' ||
    name === 'dist' ||
    name === 'out' ||
    name === 'build' ||
    name === '.vscode' ||
    name === '.next'
  );
}

function collectExclFilesForRename(roots: string[], maxFiles = 5000): string[] {
  const collected = new Set<string>();
  const queue = roots.map((root) => path.resolve(root));
  for (const dir of roots) {
    const docs = documents.all();
    for (const doc of docs) {
      if (doc.languageId !== 'excl' || !doc.uri.startsWith('file://')) continue;
      try {
        const filePath = path.resolve(fileURLToPath(doc.uri));
        if (path.dirname(filePath) === path.resolve(dir)) collected.add(filePath);
      } catch {
        // ignore
      }
    }
  }
  while (queue.length > 0 && collected.size < maxFiles) {
    const dir = queue.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (collected.size >= maxFiles) break;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!isSkippedWorkspaceDir(entry.name)) queue.push(fullPath);
      } else if (entry.isFile() && entry.name.endsWith('.excl')) {
        collected.add(path.resolve(fullPath));
      }
    }
  }
  return [...collected];
}

interface ImportTextEdit {
  start: number;
  end: number;
  newText: string;
}

function computeImportEdits(
  text: string,
  oldImporterPath: string,
  newImporterPath: string,
  renames: Map<string, string>,
): ImportTextEdit[] {
  const edits: ImportTextEdit[] = [];
  const patterns = [
    /#include[ \t]+"((?:\\.|[^"\\])*)"/g,
    /\brequire[ \t]*\([ \t]*"((?:\\.|[^"\\])*)"/g,
  ];
  const seen = new Set<string>();
  for (const pattern of patterns) {
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(text)) !== null) {
      const rawSpec = match[1];
      const specOffset = match.index + match[0].lastIndexOf(`"${rawSpec}"`) + 1;
      const spec = decodeExclStringLiteral(rawSpec);
      const targetOld = path.isAbsolute(spec)
        ? path.resolve(spec)
        : path.resolve(path.dirname(oldImporterPath), spec);
      const targetNew = renames.get(targetOld);
      if (!targetNew || targetNew === targetOld) continue;
      let nextSpec: string;
      if (path.isAbsolute(spec)) {
        nextSpec = targetNew;
      } else {
        let rel = path.relative(path.dirname(newImporterPath), targetNew).split(path.sep).join('/');
        if (spec.startsWith('./') && !rel.startsWith('.')) rel = `./${rel}`;
        nextSpec = rel;
      }
      if (nextSpec === spec) continue;
      const key = `${specOffset}:${specOffset + rawSpec.length}`;
      if (seen.has(key)) continue;
      seen.add(key);
      edits.push({
        start: specOffset,
        end: specOffset + rawSpec.length,
        newText: encodeExclStringLiteral(nextSpec),
      });
    }
  }
  return edits;
}

function uriToFilePath(uri: string): string | null {
  try {
    return uri.startsWith('file://') ? path.resolve(fileURLToPath(uri)) : null;
  } catch {
    return null;
  }
}

async function willRenameFiles(params: { files: { oldUri: string; newUri: string }[] }): Promise<WorkspaceEdit | null> {
  const renames = new Map<string, string>();
  for (const file of params.files) {
    const oldPath = uriToFilePath(file.oldUri);
    const newPath = uriToFilePath(file.newUri);
    if (oldPath && newPath && oldPath !== newPath) renames.set(oldPath, newPath);
  }
  if (renames.size === 0) return null;
  const roots = new Set<string>();
  try {
    const folders = await connection.workspace.getWorkspaceFolders();
    if (folders) for (const folder of folders) {
      const folderPath = uriToFilePath(folder.uri);
      if (folderPath) roots.add(folderPath);
    }
  } catch {
    // fallback to open documents / renamed file directories below
  }
  for (const oldPath of renames.keys()) {
    roots.add(path.dirname(oldPath));
  }
  for (const doc of documents.all()) {
    if (doc.languageId !== 'excl') continue;
    const filePath = uriToFilePath(doc.uri);
    if (filePath) roots.add(path.dirname(filePath));
  }
  const candidates = collectExclFilesForRename([...roots]);
  const changes: Record<string, { range: Range; newText: string }[]> = {};
  for (const oldFilePath of candidates) {
    const oldUri = pathToFileURL(oldFilePath).href;
    const openDoc = documents.get(oldUri);
    let text: string;
    if (openDoc) {
      text = openDoc.getText();
    } else {
      try {
        text = fs.readFileSync(oldFilePath, 'utf8');
      } catch {
        continue;
      }
    }
    const newFilePath = renames.get(oldFilePath) ?? oldFilePath;
    const edits = computeImportEdits(text, oldFilePath, newFilePath, renames);
    if (edits.length === 0) continue;
    const editDoc =
      openDoc ??
      TextDocument.create(oldUri, 'excl', 0, text);
    changes[oldUri] = edits.map((edit) => ({
      range: Range.create(editDoc.positionAt(edit.start), editDoc.positionAt(edit.end)),
      newText: edit.newText,
    }));
  }
  if (Object.keys(changes).length === 0) return null;
  return { changes };
}

/* ================================================================== *
 * LSP 生命周期
 * ================================================================== */

connection.workspace.onWillRenameFiles((params) => willRenameFiles(params));

connection.onInitialize((params: InitializeParams): InitializeResult => {
  applySettings(params.initializationOptions);
  connection.console.info('EXCL / XCL language server initialized');
  return {
    capabilities: {
      textDocumentSync: TextDocumentSyncKind.Incremental,
      completionProvider: {
        resolveProvider: false,
        triggerCharacters: [' ', '(', '.', '[', '$', '#', '"', '/'],
      },
      hoverProvider: true,
      definitionProvider: true,
      renameProvider: { prepareProvider: true },
      documentSymbolProvider: true,
      workspace: {
        workspaceFolders: { supported: true },
        fileOperations: {
          willRename: {
            filters: [{ pattern: { glob: '**/*.{excl,xcl}' } }],
          },
        },
      },
      semanticTokensProvider: {
        legend: {
          tokenTypes: [...SEMANTIC_TOKEN_TYPES],
          tokenModifiers: [...SEMANTIC_TOKEN_MODIFIERS],
        },
        full: true,
      },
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

connection.onRequest('textDocument/semanticTokens/full', (params: { textDocument: { uri: string } }) => {
  const doc = documents.get(params.textDocument.uri);
  if (!doc) return { data: [] as number[] };
  if (doc.languageId !== 'excl' && doc.languageId !== 'xcl') return { data: [] as number[] };
  return semanticTokensFor(doc);
});

/** 收集文件通过 #include / require 直接或间接依赖的所有 .excl 文件路径。 */
function documentDependsOn(doc: TextDocument, changedPath: string): boolean {
  const docPath = uriToFilePath(doc.uri);
  if (!docPath) return false;
  const target = path.resolve(changedPath);
  if (path.resolve(docPath) === target) return false;
  const visited = new Set<string>([path.resolve(docPath)]);
  const visit = (text: string, currentPath: string, depth: number): boolean => {
    if (depth > 32) return false;
    for (const ref of parseExclImports(text, currentPath)) {
      const next = path.resolve(ref.targetPath);
      if (next === target) return true;
      if (visited.has(next)) continue;
      visited.add(next);
      const nextText = readExclFileText(next);
      if (nextText !== undefined && visit(nextText, next, depth + 1)) return true;
    }
    return false;
  };
  return visit(doc.getText(), path.resolve(docPath), 0);
}

function revalidateDependents(changedDoc: TextDocument): void {
  const changedPath = uriToFilePath(changedDoc.uri);
  if (!changedPath) return;
  for (const other of documents.all()) {
    if (other === changedDoc || other.languageId !== 'excl') continue;
    if (documentDependsOn(other, changedPath)) validate(other);
  }
}

documents.onDidOpen((event) => validate(event.document));
documents.onDidChangeContent((event) => {
  validate(event.document);
  if (event.document.languageId === 'excl') revalidateDependents(event.document);
});
documents.onDidClose((event) => {
  clearOwnerExtraDiagnostics(event.document.uri);
  connection.sendDiagnostics({ uri: event.document.uri, diagnostics: [] });
});
connection.onDidChangeWatchedFiles(() => {
  for (const doc of documents.all()) {
    if (doc.languageId === 'excl' || doc.languageId === 'xcl') validate(doc);
  }
});

documents.listen(connection);
connection.listen();