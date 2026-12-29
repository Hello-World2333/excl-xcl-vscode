import fs from 'node:fs';
import path from 'node:path';
import { lex, type MacroDef, type Token } from './lexer.ts';
import { expandIncludesDetailed, type IncludeDiagnostic, type IncludeLineOrigin } from './include.ts';

/* ================================================================== *
 * 公共类型
 * ================================================================== */

export type DiagnosticPhase = 'static' | 'runtime';

export interface Diagnostic {
  line: number;
  col: number;
  /** 诊断高亮长度（字符数），至少为 1。 */
  length?: number;
  severity: 'error' | 'warning';
  /** static = 源码/静态检查问题；runtime = 本次求值（例如 error() 或输入触发的分支）产生的问题。 */
  phase: DiagnosticPhase;
  message: string;
  /** 诊断实际所属的源文件（跨 require 模块或函数定义文件时与入口文件不同）。 */
  file?: string;
}

export interface CompileOptions {
  maxCallDepth?: number;
  maxLoopIterations?: number;
  maxMacroExpansions?: number;
  onPrint?: (text: string) => void;
  /** 当前源文件路径，用于解析 #include 和 require 的相对路径。 */
  sourcePath?: string;
  /** 禁用所有 warning 诊断；error 仍照常报告并导致编译失败。 */
  disableWarnings?: boolean;
  /** 可选的文件读取回调，用于读取未保存的编辑器内容或测试夹具。 */
  readFile?: (filePath: string) => string | undefined;
  /** 提供给 EXCL input() 的输入流文本，按行消费；未提供视为空输入。 */
  input?: string;
  /** 是否报告 runtime 阶段诊断；CLI/预览默认 true，IDE 静态检查可设为 false。 */
  reportRuntimeErrors?: boolean;
}

export interface OutputItem {
  kind: 'word' | 'line' | 'blank';
  text?: string;
  /** 该输出项对应的源码位置（已映射回原始文件与行列）。 */
  line?: number;
  col?: number;
  length?: number;
  file?: string;
}

export interface OutputLineSource {
  line: number;
  col: number;
  length?: number;
  file?: string;
}

export interface OutputWordSource {
  /** 该词在输出的 XCL 中的 1 基行号、列号与长度。 */
  xclLine: number;
  xclCol: number;
  xclLength: number;
  /** 对应 EXCL 源码的 1 基行号、列号与长度。 */
  line: number;
  col: number;
  length?: number;
  file?: string;
}

export interface CompileResult {
  xcl: string;
  diagnostics: Diagnostic[];
  prints: string[];
  output: OutputItem[];
  /** XCL 每一行对应的 EXCL 源码位置（按输出行顺序，1 基行列）。 */
  xclLineSources?: OutputLineSource[];
  /** XCL 中每个输出词对应的 EXCL 源码位置，用于把词级渲染错误精确映射回源码。 */
  xclWordSources?: OutputWordSource[];
}

export class CompileError extends Error {
  line?: number;
  col?: number;
  length?: number;
  file?: string;
  phase: DiagnosticPhase;
  constructor(
    message: string,
    line?: number,
    col?: number,
    length?: number,
    file?: string,
    phase: DiagnosticPhase = 'static',
  ) {
    super(message);
    this.name = 'CompileError';
    this.line = line;
    this.col = col;
    this.length = length;
    this.file = file;
    this.phase = phase;
  }
}

/* ================================================================== *
 * 类型
 * ================================================================== */

export type PrimitiveName =
  | 'number'
  | 'string'
  | 'word'
  | 'any'
  | 'null'
  | 'bool'
  | 'void'
  | 'function'
  | 'object';

export interface SourceLoc {
  line?: number;
  col?: number;
  length?: number;
}

export interface ObjectTypeField {
  name: string;
  type: TypeNode;
  loc?: SourceLoc;
}

export interface TypeFnParam {
  type: TypeNode;
  variadic?: boolean;
}

export type TypeNode =
  | { kind: 'prim'; name: PrimitiveName; loc?: SourceLoc }
  | { kind: 'modifier'; values?: string[]; loc?: SourceLoc }
  | { kind: 'literal'; valueType: 'number' | 'string' | 'bool'; value: number | string | boolean; raw?: string; loc?: SourceLoc }
  | { kind: 'array'; elem: TypeNode; length?: number; loc?: SourceLoc }
  | { kind: 'union'; members: TypeNode[]; loc?: SourceLoc }
  | { kind: 'object'; fields: ObjectTypeField[]; loc?: SourceLoc }
  | { kind: 'fn'; params: TypeFnParam[]; ret: TypeNode; loc?: SourceLoc }
  | { kind: 'record'; key: TypeNode; value: TypeNode; loc?: SourceLoc }
  | { kind: 'alias'; name: string; args?: TypeNode[]; loc?: SourceLoc };

export interface TypeAliasDef {
  params: string[];
  body: TypeNode;
}

/** XCL 内建修饰符词（也是裸 modifier 类型的成员集合）。 */
const MODIFIER_WORDS = ['eq', 'first', 'second', 'spaced', 'tight', 'tighter', 'more', 'less', 'tiny'];

const PRIMITIVES = new Set<string>([
  'number',
  'string',
  'word',
  'any',
  'null',
  'bool',
  'void',
  'function',
  'object',
]);

/* ================================================================== *
 * 值
 * ================================================================== */

export interface FnValue {
  kind: 'fn';
  params: Param[];
  typeParams?: string[];
  body: Stmt[];
  closure: Scope;
  debugName?: string;
  sourcePath?: string;
  typeBindings?: Map<string, TypeNode>;
  exprNode?: Extract<Expr, { kind: 'fn' }>;
  /** 同名同作用域的多个函数定义组成重载集合；列表中的候选自身不再嵌套 overloads。 */
  overloads?: FnValue[];
}

export type Value =
  | { kind: 'word'; name: string; modifierType?: TypeNode }
  | { kind: 'num'; value: number; raw: string; literal: boolean }
  | { kind: 'str'; value: string; typeCategory?: string }
  | { kind: 'bool'; value: boolean }
  | { kind: 'null' }
  | { kind: 'array'; items: Value[]; elemType: TypeNode; fixedLen?: number }
  | FnValue
  | { kind: 'builtin'; name: string }
  | { kind: 'object'; entries: Map<string, Value>; type?: TypeNode }
  | { kind: 'multi'; items: Value[] };

const NULL_VALUE: Value = { kind: 'null' };

/* ================================================================== *
 * AST
 * ================================================================== */

export interface Param {
  name: string;
  type: TypeNode;
  variadic?: boolean;
  unnamed?: boolean;
  defaultExpr?: Expr;
  line: number; length?: number;
  col: number;
}

export type Expr =
  | { kind: 'num'; raw: string; value: number; line: number; length?: number; col: number }
  | { kind: 'str'; value: string; line: number; length?: number; col: number }
  | { kind: 'bool'; value: boolean; line: number; length?: number; col: number }
  | { kind: 'null'; line: number; length?: number; col: number }
  | { kind: 'ident'; name: string; line: number; length?: number; col: number }
  | { kind: 'word'; name: string; line: number; length?: number; col: number }
  | { kind: 'var'; name: string; line: number; length?: number; col: number }
  | { kind: 'array'; elements: Expr[]; line: number; length?: number; col: number }
  | {
      kind: 'object';
      entries: { key: string; value: Expr; line: number; length?: number; col: number }[];
      line: number; length?: number;
      col: number;
    }
  | { kind: 'call'; callee: Expr; args: Expr[]; typeArgs?: TypeNode[]; line: number; length?: number; col: number }
  | { kind: 'index'; target: Expr; index: Expr; line: number; length?: number; col: number }
  | { kind: 'fn'; params: Param[]; typeParams?: string[]; body: Stmt[]; line: number; length?: number; col: number }
  | { kind: 'typedecl'; typeExpr: TypeNode; name: string; typeParams?: string[]; line: number; length?: number; col: number };

export type Stmt =
  | {
      kind: 'assign';
      name: string;
      op: '=' | ':=' | 'decl';
      typeAnn?: TypeNode;
      expr?: Expr;
      line: number; length?: number;
      col: number;
    }
  | {
      kind: 'assignTarget';
      target: Expr;
      expr: Expr;
      line: number; length?: number;
      col: number;
    }
  | { kind: 'expr'; expr: Expr; line: number; length?: number; col: number }
  | { kind: 'topExpr'; expr: Expr; explicit: boolean; line: number; length?: number; col: number }
  | { kind: 'word'; name: string; line: number; length?: number; col: number }
  | { kind: 'blank'; line: number; length?: number; col: number }
  | { kind: 'block'; body: Stmt[]; line: number; length?: number; col: number };

/* ================================================================== *
 * 语法分析
 * ================================================================== */

class Parser {
  tokens: Token[];
  macros: Map<string, MacroDef>;
  i = 0;
  diagnostics: Diagnostic[];
  maxMacroExpansions: number;
  macroExpansions = 0;
  arrayDepth = 0;
  file: string | null;

  constructor(
    tokens: Token[],
    macros: Map<string, MacroDef>,
    diagnostics: Diagnostic[],
    maxMacroExpansions: number,
    file: string | null = null,
  ) {
    this.tokens = tokens;
    this.macros = macros;
    this.diagnostics = diagnostics;
    this.maxMacroExpansions = maxMacroExpansions;
    this.file = file;
  }

  peek(off = 0): Token {
    return this.tokens[Math.min(this.i + off, this.tokens.length - 1)];
  }

  next(): Token {
    const t = this.peek();
    if (t.type !== 'eof') this.i++;
    return t;
  }

  isPunct(v: string, off = 0): boolean {
    const t = this.peek(off);
    return t.type === 'punct' && t.value === v;
  }

  isIdent(v?: string, off = 0): boolean {
    const t = this.peek(off);
    return t.type === 'ident' && (v === undefined || t.value === v);
  }

  isEof(): boolean {
    return this.peek().type === 'eof';
  }

  /** 两个记号是否在源码中紧贴（同一行且后一个列号正好等于前一个结束列号）。 */
  areTokensAdjacent(a: Token, b: Token): boolean {
    if (a.line !== b.line) return false;
    const aText = a.raw ?? a.value;
    return b.col === a.col + aText.length;
  }

  /** 当前记号是否紧贴下一个记号（无空白）。 */
  areNextAdjacent(off = 0): boolean {
    return this.areTokensAdjacent(this.peek(off), this.peek(off + 1));
  }

  /** 当前记号是否紧跟上一个记号（无空白）；用于区分 `$arr[0]` 与 `f($arr [0])` 两个参数。 */
  isAdjacentToPrevious(): boolean {
    const prev = this.tokens[this.i - 1];
    const cur = this.peek();
    return prev ? this.areTokensAdjacent(prev, cur) : false;
  }

  tokenLength(tok: Token): number {
    if (tok.type === 'eof') return 1;
    return Math.max(1, (tok.raw ?? tok.value).length);
  }

  nodeSpan(
    start: { line: number; col: number; length?: number },
    endTok: Token = this.tokens[Math.max(0, this.i - 1)] ?? this.peek(),
  ): { line: number; col: number; length: number } {
    if (endTok.line === start.line && start.line > 0) {
      return {
        line: start.line,
        col: start.col,
        length: Math.max(1, endTok.col + this.tokenLength(endTok) - start.col),
      };
    }
    return { line: start.line, col: start.col, length: Math.max(1, start.length ?? 1) };
  }

  error(message: string, tok: Token = this.peek()): CompileError {
    return new CompileError(message, tok.line, tok.col, this.tokenLength(tok), this.file ?? undefined);
  }

  expectPunct(v: string): Token {
    if (!this.isPunct(v)) {
      const t = this.peek();
      throw this.error(`需要 ${JSON.stringify(v)}，得到 ${t.type === 'eof' ? '输入结束' : JSON.stringify(t.value)}`, t);
    }
    return this.next();
  }

  /** 期待闭合分隔符；若已到输入结束或跑到后续行，把错误定位回未闭合的开符号。 */
  expectClose(openTok: Token, v: string): Token {
    if (this.isPunct(v)) return this.next();
    const t = this.peek();
    if (t.type === 'eof' || t.line > openTok.line) {
      throw new CompileError(
        `缺少与第 ${openTok.line} 行第 ${openTok.col} 列 ${JSON.stringify(openTok.value)} 配对的 ${JSON.stringify(v)}`,
        openTok.line,
        openTok.col,
        this.tokenLength(openTok),
        this.file ?? undefined,
      );
    }
    throw this.error(`需要 ${JSON.stringify(v)}，得到 ${JSON.stringify(t.value)}`, t);
  }

  recordParseError(e: unknown, fallbackTok: Token = this.peek()): { line: number; col: number; length: number; message: string } {
    const err = e instanceof CompileError ? e : new CompileError(String(e));
    const line = err.line ?? fallbackTok.line;
    const col = err.col ?? fallbackTok.col;
    const length = Math.max(1, err.length ?? this.tokenLength(fallbackTok));
    const diag: Diagnostic = { line, col, length, severity: 'error', phase: err.phase, message: err.message };
    const file = err.file ?? this.file;
    if (file) diag.file = file;
    this.diagnostics.push(diag);
    return { line, col, length, message: err.message };
  }

  expectIdent(): Token {
    const t = this.peek();
    if (t.type !== 'ident') throw this.error(`需要标识符，得到 ${JSON.stringify(t.value)}`, t);
    return this.next();
  }

  tokenSig(t: Token): string {
    return `${t.type}:${t.raw ?? t.value}`;
  }

  matchMacroAt(def: MacroDef): boolean {
    if (def.keyTokens.length === 0) return false;
    for (let k = 0; k < def.keyTokens.length; k++) {
      const t = this.peek(k);
      if (t.type === 'eof' || this.tokenSig(t) !== this.tokenSig(def.keyTokens[k])) return false;
      if (k > 0 && !this.areTokensAdjacent(this.peek(k - 1), t)) return false;
    }
    return true;
  }

  findMacroAtCurrent(): MacroDef | undefined {
    const tok = this.peek();
    // 多个宏名可能互为前缀（例如 :、::、:::），取最长匹配。
    let matched: MacroDef | undefined;
    for (const def of this.macros.values()) {
      if (this.matchMacroAt(def) && (!matched || def.keyTokens.length > matched.keyTokens.length)) {
        matched = def;
      }
    }
    if (!matched) return undefined;
    // 赋值/声明位置不展开单记号标识符宏，例如宏名恰好是变量名时仍可 `name=...`。
    if (
      matched.keyTokens.length === 1 &&
      tok.type === 'ident' &&
      this.areNextAdjacent(0) &&
      (this.isPunct('=', 1) || this.isPunct(':=', 1) || this.isPunct(':', 1))
    ) {
      return undefined;
    }
    return matched;
  }

  expandMatchedMacro(matched: MacroDef): boolean {
    const tok = this.peek();
    this.macroExpansions++;
    if (this.macroExpansions > this.maxMacroExpansions) {
      const keyLength = matched.keyTokens.reduce((sum, t) => sum + this.tokenLength(t), 0);
      throw new CompileError(
        `宏展开次数超过上限 ${this.maxMacroExpansions}，可能存在递归宏`,
        tok.line,
        tok.col,
        Math.max(1, keyLength),
      );
    }
    let macroCol = tok.col;
    const replacement = matched.replacement.map((t) => {
      const expanded = { ...t, line: tok.line, col: macroCol };
      macroCol += (t.raw ?? t.value).length;
      return expanded;
    });
    this.tokens.splice(this.i, matched.keyTokens.length, ...replacement);
    return true;
  }

  tryExpandTopMacro(): boolean {
    const matched = this.findMacroAtCurrent();
    if (!matched) return false;
    return this.expandMatchedMacro(matched);
  }

  /**
   * 表达式/数组字面量主位置也支持宏展开；`null` 是内建关键字字面量，不参与宏展开。
   */
  tryExpandExpressionMacro(): boolean {
    const matched = this.findMacroAtCurrent();
    if (!matched) return false;
    const tok = this.peek();
    if (matched.keyTokens.length === 1) {
      if (tok.type === 'punct' && (tok.value === '$' || tok.value === '(' || tok.value === '[' || tok.value === '{')) {
        return false;
      }
      if (tok.type === 'ident' && (tok.value === 'true' || tok.value === 'false' || tok.value === 'null')) {
        return false;
      }
      if (
        tok.type === 'ident' &&
        ((tok.value === 'fn' && this.areNextAdjacent(0) && (this.isPunct('(', 1) || this.isPunct('<', 1))) ||
          (tok.value === 'type' && this.areNextAdjacent(0) && this.isPunct('<', 1)))
      ) {
        return false;
      }
    }
    return this.expandMatchedMacro(matched);
  }

  parseProgram(): Stmt[] {
    const stmts: Stmt[] = [];
    while (!this.isEof()) {
      const before = this.i;
      try {
        while (this.tryExpandTopMacro()) {
          /* keep expanding */
        }
        if (this.isEof()) break;
        if (this.isPunct(';')) {
          this.next();
          continue;
        }
        stmts.push(this.parseTopStmt());
      } catch (e) {
        const info = this.recordParseError(e);
        // 语法错误恢复：跳过出错行剩余记号，避免把同一句话后续的 =、[] 等
        // 误报成一连串无关错误。下一条语句从后续行继续解析。
        while (!this.isEof() && this.peek().line <= info.line) this.next();
        if (this.i === before) this.next();
      }
    }
    return stmts;
  }

  parseTopStmt(): Stmt {
    const tok = this.peek();

    if (tok.type === 'ident') {
      const n1 = this.peek(1);
      const tightLeft = this.areNextAdjacent(0);
      if (tightLeft && n1.type === 'punct' && (n1.value === '=' || n1.value === ':=')) {
        return this.parseSimpleAssign(tok, n1.value === ':=' ? ':=' : '=');
      }
      if (tightLeft && n1.type === 'punct' && n1.value === ':') {
        return this.parseTypedDecl(tok);
      }
      if (tightLeft && n1.type === 'punct' && (n1.value === '(' || n1.value === '[' || n1.value === '<')) {
        return this.parseTopExprStmt(false);
      }
      if (tok.value === 'type' && tightLeft && n1.type === 'punct' && n1.value === '<') {
        const expr = this.parseExpr();
        return { kind: 'expr', expr, line: tok.line, col: tok.col };
      }
      if (tok.value === 'null') {
        return this.parseTopExprStmt(true);
      }
      // 顶层裸词：XCL 文字或模板字面量
      this.next();
      return { kind: 'word', name: tok.value, line: tok.line, col: tok.col, length: this.tokenLength(tok) };
    }

    if (tok.type === 'punct' && tok.value === '|') {
      this.next();
      return { kind: 'blank', line: tok.line, col: tok.col, length: 1 };
    }

    if (tok.type === 'punct' && tok.value === '$') {
      return this.parseTopExprStmt(true);
    }

    if (tok.type === 'punct' && tok.value === '{') {
      const open = this.next();
      const body = this.parseBlockStmts();
      const close = this.expectClose(open, '}');
      return { kind: 'block', body, ...this.nodeSpan(tok, close) };
    }

    // 顶层其它表达式（字符串/数字/数组/括号/裸 lambda 调用等）
    return this.parseTopExprStmt(true);
  }

  parseTopExprStmt(explicit: boolean): Stmt {
    const start = this.peek();
    const expr = this.parseExpr();
    if (this.isPunct('=') && this.isAdjacentToPrevious()) {
      const eq = this.next();
      if (!this.isAdjacentToPrevious()) {
        throw this.error('赋值号 = 两侧必须紧贴', eq);
      }
      if (expr.kind !== 'ident' && expr.kind !== 'index') {
        throw this.error('赋值左侧必须是变量或下标', eq);
      }
      const value = this.parseExpr();
      const span = this.nodeSpan({ line: expr.line, col: expr.col, length: expr.length });
      return { kind: 'assignTarget', target: expr, expr: value, ...span };
    }
    return { kind: 'topExpr', expr, explicit, ...this.nodeSpan(start) };
  }

  assertBindingName(tok: Token, what = '变量名'): void {
    if (tok.value === 'true' || tok.value === 'false') {
      throw this.error(`true/false 是布尔关键字，不能用作${what}`, tok);
    }
    if (tok.value === 'null') {
      throw this.error(`null 是空值关键字，不能用作${what}`, tok);
    }
  }

  parseSimpleAssign(nameTok: Token, op: '=' | ':='): Stmt {
    this.assertBindingName(nameTok);
    this.next(); // name
    const opTok = this.next(); // = or :=
    if (!this.isAdjacentToPrevious()) {
      throw this.error(`赋值号 ${op} 两侧必须紧贴`, opTok);
    }
    const expr = this.parseExpr();
    return {
      kind: 'assign',
      name: nameTok.value,
      op,
      expr,
      ...this.nodeSpan(nameTok),
    };
  }

  parseTypedDecl(nameTok: Token): Stmt {
    this.assertBindingName(nameTok);
    this.next(); // name
    const colonTok = this.expectPunct(':');
    const typeTok = this.peek();
    if (!this.areTokensAdjacent(colonTok, typeTok)) {
      throw this.error('类型标注的 : 两侧必须紧贴（应为 name:Type）', colonTok);
    }
    const typeAnn = this.parseType();
    let expr: Expr | undefined;
    if (this.isPunct(':=')) {
      if (!this.isAdjacentToPrevious()) {
        throw this.error('遮蔽赋值与类型声明的 := 两侧必须紧贴', this.peek());
      }
      const opTok = this.next();
      if (!this.isAdjacentToPrevious()) {
        throw this.error('遮蔽赋值与类型声明的 := 两侧必须紧贴', opTok);
      }
      expr = this.parseExpr();
      return {
        kind: 'assign',
        name: nameTok.value,
        op: ':=',
        typeAnn,
        expr,
        ...this.nodeSpan(nameTok),
      };
    }
    if (this.isPunct('=')) {
      if (!this.isAdjacentToPrevious()) {
        throw this.error('类型声明中的 = 两侧必须紧贴', this.peek());
      }
      const eq = this.next();
      if (!this.isAdjacentToPrevious()) {
        throw this.error('类型声明中的 = 两侧必须紧贴', eq);
      }
      expr = this.parseExpr();
    }
    return {
      kind: 'assign',
      name: nameTok.value,
      op: 'decl',
      typeAnn,
      expr,
      ...this.nodeSpan(nameTok),
    };
  }

  parseBlockStmts(): Stmt[] {
    const stmts: Stmt[] = [];
    while (!this.isEof() && !this.isPunct('}')) {
      if (this.isPunct(';')) {
        this.next();
        continue;
      }
      const before = this.i;
      try {
        stmts.push(this.parseStmt());
      } catch (e) {
        this.recordParseError(e);
        // 在块内就地恢复：跳过当前出错位置所在行剩余记号，保持在块内继续解析，
        // 避免一个语法错误冒泡到顶层后把后续函数体全部当成顶层语句级联报错。
        const current = this.peek();
        if (current.type !== 'eof' && current.line > 0) {
          while (!this.isEof() && this.peek().line === current.line && !this.isPunct('}')) this.next();
        }
        if (this.i === before) this.next();
      }
    }
    return stmts;
  }

  parseStmt(): Stmt {
    const tok = this.peek();
    if (tok.type === 'punct' && tok.value === '{') {
      const open = this.next();
      const body = this.parseBlockStmts();
      const close = this.expectClose(open, '}');
      return { kind: 'block', body, ...this.nodeSpan(tok, close) };
    }

    if (tok.type === 'ident') {
      const n1 = this.peek(1);
      const tightLeft = this.areNextAdjacent(0);
      if (tightLeft && n1.type === 'punct' && (n1.value === '=' || n1.value === ':=')) {
        return this.parseSimpleAssign(tok, n1.value === ':=' ? ':=' : '=');
      }
      if (tightLeft && n1.type === 'punct' && n1.value === ':') {
        return this.parseTypedDecl(tok);
      }
    }

    const expr = this.parseExpr();
    if (this.isPunct('=') && this.isAdjacentToPrevious()) {
      const eq = this.next();
      if (!this.isAdjacentToPrevious()) {
        throw this.error('赋值号 = 两侧必须紧贴', eq);
      }
      if (expr.kind !== 'ident' && expr.kind !== 'index') {
        throw this.error('赋值左侧必须是变量或下标', eq);
      }
      const value = this.parseExpr();
      const span = this.nodeSpan({ line: expr.line, col: expr.col, length: expr.length });
      return {
        kind: 'assignTarget',
        target: expr,
        expr: value,
        ...span,
      };
    }
    return { kind: 'expr', expr, ...this.nodeSpan(tok) };
  }

  parseType(): TypeNode {
    const first = this.parseTypeAtom();
    const members: TypeNode[] = [first];
    while (this.isPunct('|')) {
      this.next();
      members.push(this.parseTypeAtom());
    }
    if (members.length === 1) return first;
    return { kind: 'union', members };
  }

  parseTypeAtom(): TypeNode {
    let t: TypeNode;
    const startTok = this.peek();
    if (this.isPunct('(')) {
      const open = this.next();
      t = this.parseType();
      this.expectClose(open, ')');
    } else if (this.isPunct('{')) {
      const open = this.next();
      const fields: ObjectTypeField[] = [];
      const seen = new Set<string>();
      while (!this.isEof() && !this.isPunct('}')) {
        if (this.isPunct(',')) {
          throw this.error('对象类型字段之间用空白分隔，EXCL 不使用逗号', this.peek());
        }
        const keyTok = this.peek();
        if (keyTok.type !== 'ident' && keyTok.type !== 'string') {
          throw this.error('对象类型字段名必须是标识符或字符串', keyTok);
        }
        this.next();
        if (seen.has(keyTok.value)) {
          throw this.error(`对象类型字段重复：${keyTok.value}`, keyTok);
        }
        seen.add(keyTok.value);
        const colonTok = this.peek();
        if (!(colonTok.type === 'punct' && colonTok.value === ':')) {
          throw this.error('对象类型字段必须写成 name:Type', colonTok);
        }
        if (!this.areTokensAdjacent(keyTok, colonTok)) {
          throw this.error('对象类型字段的 : 必须紧贴字段名', colonTok);
        }
        this.next();
        const typeStart = this.peek();
        if (!this.areTokensAdjacent(colonTok, typeStart)) {
          throw this.error('对象类型字段的 : 必须紧贴字段类型', colonTok);
        }
        const fieldType = this.parseType();
        fields.push({ name: keyTok.value, type: fieldType });
      }
      const close = this.expectClose(open, '}');
      t = {
        kind: 'object',
        fields,
        loc: {
          line: open.line,
          col: open.col,
          length:
            close.line === open.line
              ? Math.max(1, close.col + this.tokenLength(close) - open.col)
              : this.tokenLength(open),
        },
      };
    } else if (startTok.type === 'number') {
      const tok = this.next();
      t = {
        kind: 'literal',
        valueType: 'number',
        value: tok.num ?? Number(tok.value),
        raw: tok.value,
        loc: { line: tok.line, col: tok.col, length: this.tokenLength(tok) },
      };
    } else if (startTok.type === 'string') {
      const tok = this.next();
      t = {
        kind: 'literal',
        valueType: 'string',
        value: tok.value,
        loc: { line: tok.line, col: tok.col, length: this.tokenLength(tok) },
      };
    } else {
      const tok = this.expectIdent();
      const atomLoc = { line: tok.line, col: tok.col, length: this.tokenLength(tok) };
      if (tok.value === 'true' || tok.value === 'false') {
        t = {
          kind: 'literal',
          valueType: 'bool',
          value: tok.value === 'true',
          loc: atomLoc,
        };
      } else if (tok.value === 'modifier') {
        if (this.isPunct('<')) {
          const lt = this.peek();
          if (!this.areTokensAdjacent(tok, lt)) {
            throw this.error('modifier<...> 的 < 必须紧贴 modifier', lt);
          }
          const ltOpen = this.next();
          const values: string[] = [];
          const seen = new Set<string>();
          while (!this.isEof() && !this.isPunct('>')) {
            if (this.peek().line > ltOpen.line) break;
            if (this.isPunct(',')) {
              throw this.error('modifier<...> 的成员之间用空白分隔，EXCL 不使用逗号', this.peek());
            }
            const valueTok = this.peek();
            if (valueTok.type !== 'ident') {
              throw this.error('modifier<...> 的成员必须是修饰符词', valueTok);
            }
            this.next();
            if (seen.has(valueTok.value)) {
              throw this.error(`modifier<...> 的成员重复：${valueTok.value}`, valueTok);
            }
            seen.add(valueTok.value);
            values.push(valueTok.value);
          }
          if (values.length === 0) {
            throw this.error('modifier<...> 至少需要一个修饰符词，例如 modifier<eq first>', ltOpen);
          }
          if (!this.isPunct('>')) {
            this.expectClose(ltOpen, '>');
          }
          if (!this.isAdjacentToPrevious()) {
            throw this.error('modifier<...> 的 > 必须紧贴最后一个修饰符词', this.peek());
          }
          const close = this.next();
          t = {
            kind: 'modifier',
            values,
            loc: { line: tok.line, col: tok.col, length: Math.max(1, close.col + 1 - tok.col) },
          };
        } else {
          t = { kind: 'modifier', loc: atomLoc };
        }
      } else if (tok.value === 'Array') {
        if (!this.isPunct('<')) throw this.error('Array 类型缺少泛型参数，应写成 Array<T>（例如 Array<number>）', tok);
        const lt = this.peek();
        if (!this.areTokensAdjacent(tok, lt)) {
          throw this.error('Array<T> 的 < 必须紧贴 Array', lt);
        }
        const ltOpen = this.next();
        if (!this.isAdjacentToPrevious()) {
          throw this.error('Array<T> 的泛型参数必须紧贴 <', this.peek());
        }
        const elem = this.parseType();
        if (!this.isPunct('>')) {
          if (this.isEof() || this.peek().line > ltOpen.line) {
            this.expectClose(ltOpen, '>');
          }
          throw this.error('Array<T> 缺少紧贴类型参数的 >', this.peek());
        }
        if (!this.isAdjacentToPrevious()) {
          throw this.error('Array<T> 的 > 必须紧贴类型参数', this.peek());
        }
        const close = this.next();
        t = { kind: 'array', elem, loc: { line: tok.line, col: tok.col, length: Math.max(1, close.col + 1 - tok.col) } };
      } else if (tok.value === 'Record') {
        if (!this.isPunct('<')) {
          throw this.error('Record 类型缺少泛型参数，应写成 Record<K V>（例如 Record<string number>）', tok);
        }
        const lt = this.peek();
        if (!this.areTokensAdjacent(tok, lt)) {
          throw this.error('Record<K V> 的 < 必须紧贴 Record', lt);
        }
        const ltOpen = this.next();
        if (!this.isAdjacentToPrevious()) {
          throw this.error('Record<K V> 的泛型参数必须紧贴 <', this.peek());
        }
        const args: TypeNode[] = [];
        while (!this.isEof() && !this.isPunct('>')) {
          if (this.isPunct(',')) {
            throw this.error('Record<K V> 的类型参数之间用空白分隔，EXCL 不使用逗号', this.peek());
          }
          if (this.peek().line > ltOpen.line) break;
          args.push(this.parseType());
          if (args.length > 2) {
            throw this.error('Record<K V> 需要恰好两个类型参数（键类型和值类型）', this.peek());
          }
        }
        if (args.length !== 2) {
          throw this.error('Record<K V> 需要恰好两个类型参数（键类型和值类型）', ltOpen);
        }
        if (!this.isPunct('>')) {
          if (this.isEof() || this.peek().line > ltOpen.line) this.expectClose(ltOpen, '>');
          throw this.error('Record<K V> 缺少紧贴类型参数的 >', this.peek());
        }
        if (!this.isAdjacentToPrevious()) {
          throw this.error('Record<K V> 的 > 必须紧贴最后一个类型参数', this.peek());
        }
        const close = this.next();
        t = {
          kind: 'record',
          key: args[0],
          value: args[1],
          loc: { line: tok.line, col: tok.col, length: Math.max(1, close.col + 1 - tok.col) },
        };
      } else if (tok.value === 'fn' && this.isPunct('(')) {
        const openTok = this.peek();
        if (!this.areTokensAdjacent(tok, openTok)) {
          throw this.error('函数类型的 ( 必须紧贴 fn，例如 fn(number)->bool', openTok);
        }
        this.next();
        const params: TypeFnParam[] = [];
        let sawVariadic = false;
        while (!this.isEof() && !this.isPunct(')')) {
          if (this.isPunct(',')) {
            throw this.error('函数类型的参数之间用空白分隔，EXCL 不使用逗号', this.peek());
          }
          if (sawVariadic) {
            throw this.error('函数类型的可变参数必须位于参数列表末尾', this.peek());
          }
          if (this.isPunct('...')) {
            const dots = this.next();
            const typeTok = this.peek();
            if (!this.areTokensAdjacent(dots, typeTok)) {
              throw this.error('函数类型可变参数 ... 后必须紧贴参数类型', typeTok);
            }
            const pt = this.parseType();
            params.push({ type: pt, variadic: true });
            sawVariadic = true;
            continue;
          }
          const pt = this.parseType();
          params.push({ type: pt });
        }
        if (!this.isPunct(')')) this.expectClose(openTok, ')');
        if (params.length > 0 && !this.isAdjacentToPrevious()) {
          throw this.error('函数类型的 ) 必须紧贴最后一个参数类型', this.peek());
        }
        this.next(); // )
        const dash = this.peek();
        if (!(dash.type === 'punct' && dash.value === '-') || !this.isAdjacentToPrevious()) {
          throw this.error('函数类型缺少紧贴的 ->，例如 fn(number)->bool', dash);
        }
        this.next();
        const gt = this.peek();
        if (!(gt.type === 'punct' && gt.value === '>') || !this.areTokensAdjacent(dash, gt)) {
          throw this.error('函数类型的 -> 中 > 必须紧贴 -', gt);
        }
        this.next();
        const retStart = this.peek();
        if (this.isEof() || !this.areTokensAdjacent(gt, retStart)) {
          throw this.error('函数类型的 -> 后必须紧贴返回类型', retStart);
        }
        const ret = this.parseType();
        const retEnd = this.tokens[Math.max(0, this.i - 1)] ?? gt;
        t = {
          kind: 'fn',
          params,
          ret,
          loc: {
            line: tok.line,
            col: tok.col,
            length:
              retEnd.line === tok.line
                ? Math.max(1, retEnd.col + this.tokenLength(retEnd) - tok.col)
                : this.tokenLength(tok),
          },
        };
      } else if (this.isPunct('<')) {
        if (PRIMITIVES.has(tok.value) || tok.value === 'object') {
          throw this.error(`未知泛型类型：${tok.value}`, tok);
        }
        const lt = this.peek();
        if (!this.areTokensAdjacent(tok, lt)) {
          throw this.error(`${tok.value}<...> 的 < 必须紧贴类型名`, lt);
        }
        const ltOpen = this.next();
        if (!this.isAdjacentToPrevious()) {
          throw this.error(`${tok.value}<...> 的类型实参必须紧贴 <`, this.peek());
        }
        const args: TypeNode[] = [];
        while (!this.isEof() && !this.isPunct('>')) {
          if (this.isPunct(',')) {
            throw this.error('泛型类型实参之间用空白分隔，EXCL 不使用逗号', this.peek());
          }
          if (this.peek().line > ltOpen.line) break;
          args.push(this.parseType());
        }
        if (args.length === 0) {
          throw this.error(`${tok.value}<...> 至少需要一个类型实参`, ltOpen);
        }
        if (!this.isPunct('>')) {
          if (this.isEof() || this.peek().line > ltOpen.line) this.expectClose(ltOpen, '>');
          throw this.error(`${tok.value}<...> 缺少紧贴类型实参的 >`, this.peek());
        }
        if (!this.isAdjacentToPrevious()) {
          throw this.error(`${tok.value}<...> 的 > 必须紧贴最后一个类型实参`, this.peek());
        }
        const close = this.next();
        t = {
          kind: 'alias',
          name: tok.value,
          args,
          loc: { line: tok.line, col: tok.col, length: Math.max(1, close.col + 1 - tok.col) },
        };
      } else if (PRIMITIVES.has(tok.value)) {
        t = { kind: 'prim', name: tok.value as PrimitiveName, loc: atomLoc };
      } else {
        t = { kind: 'alias', name: tok.value, loc: atomLoc };
      }
    }
    while (this.isPunct('[')) {
      if (!this.isAdjacentToPrevious()) {
        throw this.error('类型后缀 [] 或 [N] 必须紧贴类型名', this.peek());
      }
      const openSuffix = this.next();
      if (this.isPunct(']')) {
        if (!this.isAdjacentToPrevious()) {
          throw this.error('类型后缀 [] 的 ] 必须紧贴 [', this.peek());
        }
        const closeSuffix = this.next();
        t = {
          kind: 'array',
          elem: t,
          loc: {
            line: startTok.line,
            col: startTok.col,
            length:
              closeSuffix.line === startTok.line
                ? Math.max(1, closeSuffix.col + 1 - startTok.col)
                : Math.max(1, this.tokenLength(startTok)),
          },
        };
      } else {
        if (this.isEof()) this.expectClose(openSuffix, ']');
        const ntok = this.peek();
        if (!this.isAdjacentToPrevious()) {
          throw this.error('固定数组长度必须紧贴 [', ntok);
        }
        this.next();
        if (ntok.type !== 'number' || !Number.isInteger(ntok.num) || (ntok.num as number) < 0) {
          throw this.error(`固定数组长度需要非负整数，得到 ${JSON.stringify(ntok.value)}`, ntok);
        }
        if (!this.isPunct(']')) {
          if (!this.isEof() && this.peek().line === openSuffix.line) {
            throw this.error('类型后缀 [N] 的 ] 必须紧贴长度数字', this.peek());
          }
          this.expectClose(openSuffix, ']');
        }
        if (!this.isAdjacentToPrevious()) {
          throw this.error('类型后缀 [N] 的 ] 必须紧贴长度数字', this.peek());
        }
        const closeLen = this.next();
        t = {
          kind: 'array',
          elem: t,
          length: ntok.num as number,
          loc: {
            line: startTok.line,
            col: startTok.col,
            length:
              closeLen.line === startTok.line
                ? Math.max(1, closeLen.col + 1 - startTok.col)
                : Math.max(1, this.tokenLength(startTok)),
          },
        };
      }
    }
    return t;
  }

  parseExpr(): Expr {
    let expr = this.parsePrimary();
    for (;;) {
      if (
        this.isPunct('[') &&
        this.isAdjacentToPrevious() &&
        expr.kind !== 'array' &&
        expr.kind !== 'str' &&
        expr.kind !== 'num' &&
        expr.kind !== 'null' &&
        expr.kind !== 'fn' &&
        expr.kind !== 'typedecl'
      ) {
        const openIndex = this.next();
        const index = this.parseExpr();
        const close = this.expectClose(openIndex, ']');
        expr = {
          kind: 'index',
          target: expr,
          index,
          ...this.nodeSpan({ line: expr.line, col: expr.col, length: expr.length }, close),
        };
        continue;
      }
      if (this.isPunct('.')) {
        if (!this.isAdjacentToPrevious()) break;
        const dot = this.next();
        const keyTok = this.peek();
        if (keyTok.type !== 'ident' || !this.areTokensAdjacent(dot, keyTok)) {
          throw this.error('成员访问的 . 两侧必须紧贴（应为 obj.key）', dot);
        }
        this.next();
        expr = {
          kind: 'index',
          target: expr,
          index: {
            kind: 'str',
            value: keyTok.value,
            line: keyTok.line,
            col: keyTok.col,
            length: this.tokenLength(keyTok),
          },
          ...this.nodeSpan({ line: expr.line, col: expr.col, length: expr.length }, keyTok),
        };
        continue;
      }
      if (this.isPunct('<') && this.isAdjacentToPrevious()) {
        const lt = this.next(); // <
        if (!this.isAdjacentToPrevious()) {
          throw this.error('泛型实参必须紧贴 <', this.peek());
        }
        if (this.isPunct('>')) {
          throw this.error('泛型实参列表不能为空', this.peek());
        }
        const typeArgs: TypeNode[] = [];
        while (!this.isPunct('>')) {
          if (this.isEof()) {
            this.expectClose(lt, '>');
          }
          if (this.isPunct(',')) {
            throw this.error('泛型实参之间用空白分隔，EXCL 不使用逗号', this.peek());
          }
          typeArgs.push(this.parseType());
        }
        if (typeArgs.length === 0) {
          throw this.error('泛型实参列表不能为空', this.peek());
        }
        if (!this.isAdjacentToPrevious()) {
          throw this.error('泛型实参的 > 必须紧贴最后一个类型', this.peek());
        }
        const gt = this.expectClose(lt, '>');
        if (!this.isPunct('(') || !this.isAdjacentToPrevious()) {
          throw this.error('泛型调用必须在 > 后紧贴参数列表 (...)', this.peek());
        }
        const openCall = this.next(); // (
        const args: Expr[] = [];
        while (!this.isEof() && !this.isPunct(')') && !this.isPunct('}') && !this.isPunct(']')) {
          if (this.isPunct(',')) {
            throw this.error('实参之间用空白分隔，EXCL 不使用逗号', this.peek());
          }
          args.push(this.parseExpr());
        }
        const close = this.expectClose(openCall, ')');
        expr = {
          kind: 'call',
          callee: expr,
          args,
          typeArgs,
          ...this.nodeSpan({ line: expr.line, col: expr.col, length: expr.length }, close),
        };
        continue;
      }
      if (this.isPunct('(') && this.isAdjacentToPrevious()) {
        const openCall = this.next();
        const args: Expr[] = [];
        while (!this.isEof() && !this.isPunct(')') && !this.isPunct('}') && !this.isPunct(']')) {
          if (this.isPunct(',')) {
            throw this.error('实参之间用空白分隔，EXCL 不使用逗号', this.peek());
          }
          args.push(this.parseExpr());
        }
        const close = this.expectClose(openCall, ')');
        expr = {
          kind: 'call',
          callee: expr,
          args,
          ...this.nodeSpan({ line: expr.line, col: expr.col, length: expr.length }, close),
        };
        continue;
      }
      break;
    }
    return expr;
  }

  parsePrimary(): Expr {
    while (this.tryExpandExpressionMacro()) {
      /* keep expanding */
    }
    const tok = this.peek();
    if (tok.type === 'number') {
      this.next();
      return {
        kind: 'num',
        raw: tok.raw ?? tok.value,
        value: tok.num ?? Number(tok.value),
        line: tok.line,
        col: tok.col,
        length: this.tokenLength(tok),
      };
    }
    if (tok.type === 'string') {
      this.next();
      return { kind: 'str', value: tok.value, line: tok.line, col: tok.col, length: this.tokenLength(tok) };
    }
    if (tok.type === 'ident') {
      if (tok.value === 'true' || tok.value === 'false') {
        this.next();
        return {
          kind: 'bool',
          value: tok.value === 'true',
          line: tok.line,
          col: tok.col,
          length: this.tokenLength(tok),
        };
      }
      if (tok.value === 'null') {
        this.next();
        return { kind: 'null', line: tok.line, col: tok.col, length: this.tokenLength(tok) };
      }
      if (
        tok.value === 'fn' &&
        (this.isPunct('(', 1) || this.isPunct('<', 1)) &&
        this.areNextAdjacent(0)
      ) {
        // `fn(` / `fn<` 可能是函数字面量，也可能是对名为 fn 的变量/参数的调用/泛型调用。
        // 只有前瞻确认像函数字面量（参数区出现 :/{/= 或泛型<...>）时才按字面量解析；
        // 一旦认定为函数字面量，内部语法错误必须直接上报，绝不能回滚成普通调用吞掉错误位置。
        if (this.looksLikeFnLiteral(this.i)) return this.parseFnExpr();
      }
      if (tok.value === 'type' && this.isPunct('<', 1) && this.areNextAdjacent(0)) return this.parseTypeDeclExpr();
      this.next();
      return { kind: 'ident', name: tok.value, line: tok.line, col: tok.col, length: this.tokenLength(tok) };
    }
    if (tok.type === 'punct') {
      if (tok.value === '$') {
        this.next();
        const nameTok = this.peek();
        if (
          (nameTok.type === 'ident' || (nameTok.type === 'punct' && (nameTok.value === '@' || nameTok.value === '?'))) &&
          !this.areTokensAdjacent(tok, nameTok)
        ) {
          throw this.error('$ 后面必须紧贴变量名、@ 或 ?', tok);
        }
        if (nameTok.type === 'ident') {
          if (nameTok.value === 'true' || nameTok.value === 'false') {
            throw this.error(`true/false 是布尔关键字，不能作为变量名`, nameTok);
          }
          if (nameTok.value === 'null') {
            throw this.error(`null 是空值关键字，不能作为变量名`, nameTok);
          }
          this.next();
          return {
            kind: 'var',
            name: nameTok.value,
            line: tok.line,
            col: tok.col,
            length: Math.max(1, nameTok.col + this.tokenLength(nameTok) - tok.col),
          };
        }
        if (nameTok.type === 'punct' && (nameTok.value === '@' || nameTok.value === '?')) {
          this.next();
          return {
            kind: 'var',
            name: nameTok.value,
            line: tok.line,
            col: tok.col,
            length: Math.max(1, nameTok.col + this.tokenLength(nameTok) - tok.col),
          };
        }
        throw this.error('$ 后面需要紧贴变量名、@ 或 ?', tok);
      }
      if (tok.value === '[') {
        const openArray = this.next();
        this.arrayDepth += 1;
        try {
          const elements: Expr[] = [];
          while (!this.isEof() && !this.isPunct(']') && !this.isPunct(')') && !this.isPunct('}')) {
            if (this.isPunct(',')) {
              throw this.error('数组元素之间用空白分隔，EXCL 不使用逗号', this.peek());
            }
            elements.push(this.parseExpr());
          }
          const close = this.expectClose(openArray, ']');
          return { kind: 'array', elements, ...this.nodeSpan(tok, close) };
        } finally {
          this.arrayDepth -= 1;
        }
      }
      if (tok.value === '{') {
        const openObject = this.next();
        const entries: { key: string; value: Expr; line: number; length?: number; col: number }[] = [];
        while (!this.isEof() && !this.isPunct('}') && !this.isPunct(')') && !this.isPunct(']')) {
          if (this.isPunct(',')) {
            throw this.error('对象字段之间用空白分隔，EXCL 不使用逗号', this.peek());
          }
          if (this.isPunct(';')) {
            this.next();
            continue;
          }
          const keyTok = this.peek();
          let key: string;
          if (keyTok.type === 'ident' || keyTok.type === 'string') {
            this.next();
            key = keyTok.value;
          } else {
            throw this.error('对象键必须是标识符或字符串', keyTok);
          }
          const eqTok = this.peek();
          if (!(eqTok.type === 'punct' && eqTok.value === '=')) {
            if (eqTok.type === 'punct' && eqTok.value === ':') {
              throw this.error('对象字段必须使用 =，不能使用 :（应写成 key=value）', eqTok);
            }
            throw this.error('对象字段缺少 =，应写成 key=value', eqTok);
          }
          if (!this.areTokensAdjacent(keyTok, eqTok)) {
            throw this.error('对象字段的 = 两侧必须紧贴（应写成 key=value）', eqTok);
          }
          const eq = this.next();
          if (!this.isAdjacentToPrevious()) {
            throw this.error('对象字段的 = 两侧必须紧贴（应写成 key=value）', eq);
          }
          const value = this.parseExpr();
          entries.push({
            key,
            value,
            line: keyTok.line,
            col: keyTok.col,
            length: this.tokenLength(keyTok),
          });
        }
        const close = this.expectClose(openObject, '}');
        return { kind: 'object', entries, ...this.nodeSpan(tok, close) };
      }
      if (tok.value === '(') {
        const openGroup = this.next();
        const inner = this.parseExpr();
        this.expectClose(openGroup, ')');
        return inner;
      }
      if (tok.value === '|') {
        this.next();
        return { kind: 'word', name: '|', line: tok.line, col: tok.col, length: 1 };
      }
    }
    throw this.error(
      `未预期的记号：${tok.type === 'eof' ? '输入结束' : JSON.stringify(tok.value)}`,
      tok,
    );
  }

  looksLikeFnLiteral(index: number): boolean {
    const fnTok = this.tokens[index];
    if (!fnTok) return false;
    let openIndex = index + 1;
    const afterFn = this.tokens[openIndex];
    if (afterFn && afterFn.type === 'punct' && afterFn.value === '<' && this.areTokensAdjacent(fnTok, afterFn)) {
      // 泛型函数字面量；即使泛型参数列表本身写错也按字面量处理，让 parseFnExpr 报告精确错误。
      let j = openIndex + 1;
      while (j < this.tokens.length) {
        const t = this.tokens[j];
        if (t.type === 'punct' && t.value === '>') break;
        if (t.type === 'eof' || t.line > fnTok.line) return true;
        j += 1;
      }
      if (j >= this.tokens.length) return true;
      openIndex = j + 1;
    }
    const open = this.tokens[openIndex];
    if (!open || open.type !== 'punct' || open.value !== '(') return false;
    const prev = this.tokens[openIndex - 1];
    if (!prev || !this.areTokensAdjacent(prev, open)) return false;
    let depth = 0;
    for (let j = openIndex; j < this.tokens.length; j += 1) {
      const t = this.tokens[j];
      if (t.type === 'eof') return false;
      if (t.type === 'punct' && t.value === '(') depth += 1;
      else if (t.type === 'punct' && t.value === ')') {
        depth -= 1;
        if (depth === 0) return false;
      } else if (depth === 1 && t.type === 'punct' && (t.value === '{' || t.value === ':' || t.value === '=')) {
        return true;
      }
    }
    return false;
  }

  parseTypeParamList(): string[] {
    const open = this.expectPunct('<');
    if (!this.isAdjacentToPrevious()) {
      throw this.error('类型参数必须紧贴 <', this.peek());
    }
    if (this.isPunct('>')) {
      throw this.error('类型参数列表不能为空', this.peek());
    }
    const names: string[] = [];
    const seen = new Set<string>();
    while (!this.isPunct('>')) {
      if (this.isEof()) {
        this.expectClose(open, '>');
      }
      if (this.isPunct(',')) {
        throw this.error('类型参数之间用空白分隔，EXCL 不使用逗号', this.peek());
      }
      const tok = this.peek();
      if (tok.type !== 'ident') {
        throw this.error('类型参数必须是标识符', tok);
      }
      if (PRIMITIVES.has(tok.value) || tok.value === 'Array' || tok.value === 'true' || tok.value === 'false' || tok.value === 'null') {
        throw this.error(`类型参数名不能使用保留字：${tok.value}`, tok);
      }
      if (seen.has(tok.value)) {
        throw this.error(`重复的类型参数：${tok.value}`, tok);
      }
      this.next();
      seen.add(tok.value);
      names.push(tok.value);
    }
    if (names.length === 0) {
      throw this.error('类型参数列表不能为空', this.peek());
    }
    if (!this.isPunct('>')) {
      if (this.isEof() || this.peek().line > open.line) this.expectClose(open, '>');
      throw this.error('类型参数列表缺少闭合的 >', this.peek());
    }
    if (!this.isAdjacentToPrevious()) {
      throw this.error('类型参数列表的 > 必须紧贴最后一个类型参数', this.peek());
    }
    this.expectClose(open, '>');
    return names;
  }

  parseFnExpr(): Expr {
    const start = this.next(); // fn
    let typeParams: string[] | undefined;
    if (this.isPunct('<')) {
      if (!this.isAdjacentToPrevious()) {
        throw this.error('泛型函数声明的 < 必须紧贴 fn', this.peek());
      }
      typeParams = this.parseTypeParamList();
      if (!this.isPunct('(') || !this.isAdjacentToPrevious()) {
        throw this.error('泛型函数声明的 ( 必须紧贴 >', this.peek());
      }
    }
    const openParen = this.expectPunct('(');
    const params: Param[] = [];
    while (!this.isEof() && !this.isPunct('{')) {
      if (this.isPunct(',')) {
        throw this.error('参数之间用空白分隔，EXCL 不使用逗号', this.peek());
      }
      if (this.isPunct('...')) {
        const dots = this.next();
        params.push({
          name: '...',
          type: { kind: 'prim', name: 'any' },
          variadic: true,
          unnamed: true,
          line: dots.line,
          col: dots.col,
          length: this.tokenLength(dots),
        });
        continue;
      }
      // 无名可变参数：type ...
      if (this.peek().type === 'ident' && !this.isPunct(':', 1)) {
        const save = this.i;
        const typeTok = this.peek();
        const type = this.parseType();
        if (this.isPunct('...')) {
          this.next();
          params.push({
            name: '...',
            type,
            variadic: true,
            unnamed: true,
            line: typeTok.line,
            col: typeTok.col,
            length: this.tokenLength(typeTok),
          });
          continue;
        }
        this.i = save;
      }
      const nameTok = this.expectIdent();
      this.assertBindingName(nameTok, '参数名');
      const colonTok = this.expectPunct(':');
      if (!this.areTokensAdjacent(nameTok, colonTok) || !this.areTokensAdjacent(colonTok, this.peek())) {
        throw this.error('参数类型标注的 : 两侧必须紧贴（应为 name:Type）', colonTok);
      }
      const type = this.parseType();
      let variadic = false;
      if (this.isPunct('...')) {
        this.next();
        variadic = true;
      }
      let defaultExpr: Expr | undefined;
      if (this.isPunct('=')) {
        if (!this.isAdjacentToPrevious()) {
          throw this.error('参数默认值的 = 两侧必须紧贴', this.peek());
        }
        const eq = this.next();
        if (!this.isAdjacentToPrevious()) {
          throw this.error('参数默认值的 = 两侧必须紧贴', eq);
        }
        defaultExpr = this.parseExpr();
      }
      params.push({
        name: nameTok.value,
        type,
        variadic,
        defaultExpr,
        line: nameTok.line,
        col: nameTok.col,
        length: this.tokenLength(nameTok),
      });
    }
    const openBrace = this.expectPunct('{');
    const body = this.parseBlockStmts();
    this.expectClose(openBrace, '}');
    const close = this.expectClose(openParen, ')');
    return { kind: 'fn', params, typeParams, body, ...this.nodeSpan(start, close) };
  }

  /** 查找与 `ltIndex` 处 `<` 配对的 `>`，忽略函数类型箭头 `->` 中的 `>`。 */
  findMatchingTypeAngle(ltIndex: number): number {
    let depth = 0;
    for (let j = ltIndex; j < this.tokens.length; j++) {
      const tok = this.tokens[j];
      if (tok.type === 'eof') return -1;
      if (tok.type === 'punct' && tok.value === '<') {
        depth++;
      } else if (tok.type === 'punct' && tok.value === '>') {
        const prev = this.tokens[j - 1];
        if (prev && prev.type === 'punct' && prev.value === '-' && this.areTokensAdjacent(prev, tok)) {
          continue;
        }
        depth--;
        if (depth === 0) return j;
      }
    }
    return -1;
  }

  /** 区分 `type<Type>("Name")` 与 `type<T U>(Type)("Name")`。 */
  looksLikeGenericTypeDecl(ltIndex: number): boolean {
    const closeAngle = this.findMatchingTypeAngle(ltIndex);
    if (closeAngle < 0) return false;
    const openParen = this.tokens[closeAngle + 1];
    if (!openParen || openParen.type !== 'punct' || openParen.value !== '(') return false;
    if (!this.areTokensAdjacent(this.tokens[closeAngle], openParen)) return false;
    let depth = 0;
    let closeParen = -1;
    for (let j = closeAngle + 1; j < this.tokens.length; j++) {
      const tok = this.tokens[j];
      if (tok.type === 'eof') break;
      if (tok.type === 'punct' && tok.value === '(') depth++;
      else if (tok.type === 'punct' && tok.value === ')') {
        depth--;
        if (depth === 0) {
          closeParen = j;
          break;
        }
      }
    }
    if (closeParen < 0) return false;
    const maybeNameOpen = this.tokens[closeParen + 1];
    return Boolean(
      maybeNameOpen &&
      maybeNameOpen.type === 'punct' &&
      maybeNameOpen.value === '(' &&
      this.areTokensAdjacent(this.tokens[closeParen], maybeNameOpen),
    );
  }

  parseTypeDeclExpr(): Expr {
    const start = this.next(); // type
    if (!this.isPunct('<') || !this.isAdjacentToPrevious()) {
      throw this.error('type<...> 的 < 必须紧贴 type', this.peek());
    }
    const ltIndex = this.i;
    const generic = this.looksLikeGenericTypeDecl(ltIndex);
    let typeParams: string[] | undefined;
    let typeExpr: TypeNode;
    let typeName = '';
    let endTok: Token;
    if (generic) {
      typeParams = this.parseTypeParamList();
      if (!this.isPunct('(') || !this.isAdjacentToPrevious()) {
        throw this.error('泛型 type 声明的 ( 必须紧贴 >', this.peek());
      }
      const openType = this.next();
      const typeStart = this.peek();
      if (!this.areTokensAdjacent(openType, typeStart)) {
        throw this.error('泛型 type 声明的类型表达式必须紧贴 (', typeStart);
      }
      typeExpr = this.parseType();
      if (!this.isPunct(')')) {
        this.expectClose(openType, ')');
      }
      if (!this.isAdjacentToPrevious()) {
        throw this.error('泛型 type 声明的 ) 必须紧贴类型表达式', this.peek());
      }
      const closeType = this.next();
      if (!this.isPunct('(') || !this.isAdjacentToPrevious()) {
        throw this.error('泛型 type 声明的类型名必须紧跟 (..."Name" 且 ( 紧贴 )', this.peek());
      }
      const openName = this.next();
      const nameTok = this.peek();
      if (nameTok.type !== 'string') throw this.error('type 声明需要字符串类型名', nameTok);
      if (!this.isAdjacentToPrevious()) {
        throw this.error('type 声明的类型名必须紧贴 (', nameTok);
      }
      this.next();
      typeName = nameTok.value;
      if (!this.isPunct(')')) {
        this.expectClose(openName, ')');
      }
      if (!this.isAdjacentToPrevious()) {
        throw this.error('type 声明的 ) 必须紧贴类型名', this.peek());
      }
      endTok = this.expectClose(openName, ')');
      void closeType;
    } else {
      this.next(); // <
      if (!this.isAdjacentToPrevious()) {
        throw this.error('类型表达式必须紧贴 <', this.peek());
      }
      typeExpr = this.parseType();
      const openType = this.tokens[ltIndex];
      if (!this.isPunct('>')) {
        if (this.isEof() || this.peek().line > openType.line) this.expectClose(openType, '>');
        throw this.error('type<...> 的 > 必须紧贴类型表达式', this.peek());
      }
      if (!this.isAdjacentToPrevious()) {
        throw this.error('type<...> 的 > 必须紧贴类型表达式', this.peek());
      }
      this.expectClose(openType, '>');
      if (!this.isPunct('(') || !this.isAdjacentToPrevious()) {
        throw this.error('type 声明的 ( 必须紧贴 >', this.peek());
      }
      const openName = this.next();
      const nameTok = this.peek();
      if (nameTok.type !== 'string') throw this.error('type 声明需要字符串类型名', nameTok);
      if (!this.isAdjacentToPrevious()) {
        throw this.error('type 声明的类型名必须紧贴 (', nameTok);
      }
      this.next();
      typeName = nameTok.value;
      if (!this.isPunct(')')) {
        this.expectClose(openName, ')');
      }
      if (!this.isAdjacentToPrevious()) {
        throw this.error('type 声明的 ) 必须紧贴类型名', this.peek());
      }
      endTok = this.expectClose(openName, ')');
    }
    return { kind: 'typedecl', typeExpr, name: typeName, typeParams, ...this.nodeSpan(start, endTok) };
  }

}

/* ================================================================== *
 * 作用域
 * ================================================================== */

interface Binding {
  value: Value;
  type: TypeNode;
  /** true 表示类型由首次无类型赋值自动推导而来；类型仍固定，改绑其他类型需用 := 遮蔽。 */
  inferred: boolean;
  /** 控制流收窄后的临时类型（如 if(typeof($x)=="number") 分支内）；离开分支恢复。 */
  narrowed?: TypeNode;
}

class Scope {
  vars = new Map<string, Binding>();
  parent: Scope | null;
  constructor(parent: Scope | null = null) {
    this.parent = parent;
  }
  lookup(name: string): Binding | undefined {
    let s: Scope | null = this;
    while (s) {
      const b = s.vars.get(name);
      if (b) return b;
      s = s.parent;
    }
    return undefined;
  }
  declare(name: string, value: Value, type: TypeNode, inferred = false): void {
    this.vars.set(name, { value, type, inferred });
  }
  assign(name: string, value: Value, type: TypeNode): void {
    let s: Scope | null = this;
    while (s) {
      const binding = s.vars.get(name);
      if (binding) {
        // '=' 只更新值，不改绑定类型；要改类型必须在当前作用域用 := 遮蔽。
        binding.value = value;
        return;
      }
      s = s.parent;
    }
    this.declare(name, value, type, false);
  }
}

class ReturnSignal {
  values: Value[];
  constructor(values: Value[]) {
    this.values = values;
  }
}

/** 错误已经作为诊断加入列表，顶层捕获时不再重复在调用点冒泡一条。 */
class ReportedCompileError extends CompileError {}

/* ================================================================== *
 * XCL 内置结构
 * ================================================================== */

const BIN_OPS = new Set([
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
]);
const UN_OPS = new Set(['d', 'vd', 't', 'q', 'shrink', 'flr', 'fud', 'fb']);

const SPLIT_MODIFIERS = ['eq', 'first', 'second', 'spaced', 'tight', 'tighter'];
const INNER_MODIFIERS = ['more', 'less', 'tiny'];

function modifiersForXcl(fn: string): string[] {
  if (fn === 'lr' || fn === 'ud') return SPLIT_MODIFIERS;
  if (BIN_OPS.has(fn)) return fn === 'over' ? [] : INNER_MODIFIERS;
  return [];
}


interface StaticFnMeta {
  params: Param[];
  typeParams?: string[];
  body: Stmt[];
  /** 同名重载集合；候选自身不再嵌套 overloads。 */
  overloads?: StaticFnMeta[];
}

function fnOverloadList(fn: FnValue): FnValue[] {
  return fn.overloads && fn.overloads.length > 0 ? fn.overloads : [fn];
}

function staticOverloadList(meta: StaticFnMeta): StaticFnMeta[] {
  return meta.overloads && meta.overloads.length > 0 ? meta.overloads : [meta];
}

interface StaticBinding {
  type: TypeNode;
  fn?: StaticFnMeta;
  builtin?: string;
}

interface StaticEnv {
  vars: Map<string, StaticBinding>;
  placeholders: Set<string>;
  parent: StaticEnv | null;
  closure: Scope | null;
}

interface StaticValue {
  type: TypeNode;
  fn?: StaticFnMeta;
  builtin?: string;
  literalWord?: string;
  literalStr?: string;
  literalNumRaw?: string;
  literalBool?: boolean;
}

/** 这些内建函数没有对应的常用 XCL 词，裸写时仍默认作为可调用函数值（如 r=return、p=print）。 */
const FUNCTION_FIRST_BUILTINS = new Set([
  'return',
  'print',
  'error',
  'if',
  'while',
  'try',
  'typeof',
  'cast',
  'isAssignable',
  'require',
  'input',
  'hasInput',
]);

const BUILTINS = new Set([
  'add',
  'sub',
  'mul',
  'div',
  'mod',
  'abs',
  'floor',
  'ceil',
  'round',
  'lt',
  'gt',
  'le',
  'ge',
  'eq',
  'ne',
  'not',
  'and',
  'or',
  'xor',
  'nand',
  'nor',
  'xnor',
  'toBool',
  'toWord',
  'join',
  'pack',
  'slice',
  'indexOf',
  'contains',
  'push',
  'range',
  'has',
  'get',
  'set',
  'del',
  'keys',
  'values',
  'merge',
  'split',
  'replace',
  'upper',
  'lower',
  'trim',
  'toString',
  'unpack',
  'getLength',
  'getKeys',
  'typeof',
  'cast',
  'isAssignable',
  'require',
  'print',
  'input',
  'hasInput',
  'error',
  'return',
  'if',
  'while',
  'try',
  'line',
  'exp',
  ...BIN_OPS,
  ...UN_OPS,
]);

/* ================================================================== *
 * 编译器/解释器
 * ================================================================== */

interface InputState {
  lines: string[];
  index: number;
}

function createInputState(text: string | undefined): InputState {
  if (!text) return { lines: [], index: 0 };
  const lines = text.split(/\r?\n/);
  // 末尾换行不产生额外的空行；输入 "\n" 仍表示一行空字符串。
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return { lines, index: 0 };
}

export class Compiler {
  diagnostics: Diagnostic[] = [];
  aliases = new Map<string, TypeAliasDef>();
  prints: string[] = [];
  output: OutputItem[] = [];
  outputGroups: OutputItem[][] = [[]];
  currentGroupLine: number | null = null;
  options: Required<Pick<CompileOptions, 'maxCallDepth' | 'maxLoopIterations' | 'maxMacroExpansions' | 'onPrint'>>;
  callDepth = 0;
  currentFile: string | null = null;
  moduleReturnValue: Value = NULL_VALUE;
  moduleCache: Map<string, Value>;
  loadingModules: Set<string>;
  disableWarnings: boolean;
  private readFile?: (filePath: string) => string | undefined;
  private inputState: InputState;
  /** 泛型函数调用期间的类型参数绑定栈；内层覆盖外层。 */
  typeParamStack: Map<string, TypeNode>[] = [];
  /** 编译期静态检查：记录所有出现过的函数字面量，用于对未调用函数也报告内部错误。 */
  private functionRecords: { expr: Extract<Expr, { kind: 'fn' }>; closure: Scope; sourcePath: string | null; typeBindings?: Map<string, TypeNode>; expectedFnType?: TypeNode }[] = [];
  private staticCheckedFns = new WeakSet<object>();
  private staticCheckedFnSignatures = new WeakMap<object, Set<string>>();
  /** 重载候选试匹配期间临时屏蔽静态诊断；选定候选/最终报错时再正常输出。 */
  private staticTrialDepth = 0;
  private staticExpectedReturnStack: TypeNode[] = [];
  private missingDollarIdents = new WeakSet<object>();
  /** #include 展开后的行号 → 原始文件/行号映射。 */
  private includeLineOrigins: IncludeLineOrigin[] = [];
  private includeDiagnosticCount = 0;
  private reportRuntimeErrors = true;
  private lastOutputLineSources: OutputLineSource[] = [];
  private lastOutputWordSources: OutputWordSource[] = [];

  constructor(
    options: CompileOptions = {},
    moduleState?: { cache: Map<string, Value>; loading: Set<string>; inputState?: InputState },
  ) {
    this.options = {
      maxCallDepth: options.maxCallDepth ?? 200,
      maxLoopIterations: options.maxLoopIterations ?? 1_000_000,
      maxMacroExpansions: options.maxMacroExpansions ?? 2000,
      onPrint: options.onPrint ?? (() => {}),
    };
    this.currentFile = options.sourcePath ? path.resolve(options.sourcePath) : null;
    this.moduleCache = moduleState?.cache ?? new Map();
    this.loadingModules = moduleState?.loading ?? new Set();
    this.disableWarnings = options.disableWarnings === true;
    this.reportRuntimeErrors = options.reportRuntimeErrors !== false;
    this.readFile = options.readFile;
    this.inputState = moduleState?.inputState ?? createInputState(options.input);
  }

  compile(source: string): CompileResult {
    this.moduleReturnValue = NULL_VALUE;
    const includeDiagnostics: IncludeDiagnostic[] = [];
    const expandedResult = expandIncludesDetailed(source, this.currentFile, includeDiagnostics, [], this.readFile);
    const expanded = expandedResult.text;
    this.includeLineOrigins = expandedResult.lineOrigins;
    for (const d of includeDiagnostics) {
      const diag: Diagnostic = {
        line: d.line,
        col: d.col,
        length: d.length ?? 1,
        severity: 'error',
        phase: 'static',
        message: d.message,
      };
      if (d.file) diag.file = d.file;
      else if (this.currentFile) diag.file = this.currentFile;
      this.diagnostics.push(diag);
    }
    this.includeDiagnosticCount = includeDiagnostics.length;
    const lexed = lex(expanded);
    for (const d of lexed.diagnostics) {
      const diag: Diagnostic = {
        line: d.line,
        col: d.col,
        length: d.length ?? 1,
        severity: 'error',
        phase: 'static',
        message: d.message,
      };
      if (this.currentFile) diag.file = this.currentFile;
      this.diagnostics.push(diag);
    }
    const parser = new Parser(
      lexed.tokens,
      lexed.macros,
      this.diagnostics,
      this.options.maxMacroExpansions,
      this.currentFile,
    );
    const program = parser.parseProgram();
    const globalScope = new Scope(null);
    this.callDepth = 0;
    this.outputGroups = [[]];
    this.currentGroupLine = null;
    for (const stmt of program) {
      const groupBefore = this.outputGroups[this.outputGroups.length - 1].length;
      try {
        this.executeTopStmt(stmt, globalScope);
      } catch (e) {
        if (e instanceof ReturnSignal) {
          this.moduleReturnValue = this.collapseValues(e.values);
          break;
        }
        if (e instanceof ReportedCompileError) {
          break;
        }
        const err = this.toCompileError(e, stmt.line, stmt.col, stmt.length ?? 1);
        if (err.phase === 'runtime' && !this.reportRuntimeErrors) continue;
        this.addDiagnostic(
          err.message,
          err.line ?? stmt.line,
          err.col ?? stmt.col,
          'error',
          err.length ?? stmt.length ?? 1,
          err.file ?? undefined,
          err.phase,
        );
      }
      const currentGroup = this.outputGroups[this.outputGroups.length - 1];
      if (currentGroup.length > groupBefore) {
        if (this.currentGroupLine !== null && stmt.line !== this.currentGroupLine) {
          const added = currentGroup.splice(groupBefore);
          this.outputGroups.push(added);
        }
        this.currentGroupLine = stmt.line;
      }
    }
    if (!this.diagnostics.some((d) => d.severity === 'error')) {
      this.checkUncalledFunctions();
    }
    const diagnostics = this.diagnostics
      .map((d, index) => (index < this.includeDiagnosticCount ? d : this.mapDiagnosticThroughIncludes(d)))
      .sort((a, b) => a.line - b.line || a.col - b.col);
    const failed = diagnostics.some((d) => d.severity === 'error');
    const xcl = failed ? '' : this.formatOutput();
    const output = failed ? [] : this.output.map((item) => this.mapOutputItemThroughIncludes(item));
    const xclLineSources = failed
      ? []
      : this.lastOutputLineSources.map((source) => {
          const origin = this.includeLineOrigins[source.line - 1];
          if (!origin) return source;
          return {
            ...source,
            line: origin.line,
            file: origin.file ?? source.file,
          };
        });
    const xclWordSources = failed
      ? []
      : this.lastOutputWordSources.map((source) => {
          const origin = this.includeLineOrigins[source.line - 1];
          if (!origin) return source;
          return {
            ...source,
            line: origin.line,
            file: origin.file ?? source.file,
          };
        });
    return {
      // 原子化失败：只要存在 error 级诊断，整个编译失败，不返回部分 XCL 或部分输出；warning 不阻断。
      xcl,
      diagnostics,
      prints: this.prints.slice(),
      output,
      xclLineSources,
      xclWordSources,
    };
  }

  /** 把 #include 展开文本里的行列映射回原始文件与行号。 */
  mapDiagnosticThroughIncludes(d: Diagnostic): Diagnostic {
    if (this.includeLineOrigins.length === 0) return d;
    const current = this.currentFile ? path.resolve(this.currentFile) : null;
    const diagFile = d.file ? path.resolve(d.file) : null;
    if (diagFile && current && diagFile !== current) return d;
    const origin = this.includeLineOrigins[d.line - 1];
    if (!origin) return d;
    const mapped: Diagnostic = { ...d, line: origin.line };
    if (origin.file) {
      const originPath = path.resolve(origin.file);
      if (!current || originPath !== current) mapped.file = originPath;
    }
    return mapped;
  }

  mapOutputItemThroughIncludes(item: OutputItem): OutputItem {
    if (item.line === undefined || this.includeLineOrigins.length === 0) return item;
    const origin = this.includeLineOrigins[item.line - 1];
    if (!origin) return item;
    const mapped: OutputItem = { ...item, line: origin.line };
    if (origin.file) {
      const current = this.currentFile ? path.resolve(this.currentFile) : null;
      const originPath = path.resolve(origin.file);
      if (!current || originPath !== current) mapped.file = originPath;
    }
    return mapped;
  }

  addDiagnostic(
    message: string,
    line: number,
    col: number,
    severity: 'error' | 'warning' = 'error',
    length = 1,
    file?: string,
    phase: DiagnosticPhase = 'static',
  ): void {
    const diag: Diagnostic = { line, col, length: Math.max(1, length), severity, phase, message };
    if (file) diag.file = file;
    this.diagnostics.push(diag);
  }

  addWarning(message: string, line: number, col: number, length = 1, file?: string): void {
    if (this.disableWarnings) return;
    this.addDiagnostic(message, line, col, 'warning', length, file ?? this.currentFile ?? undefined, 'static');
  }

  toCompileError(e: unknown, line: number, col: number, length = 1): CompileError {
    if (e instanceof CompileError) {
      if (e.line === undefined) e.line = line;
      if (e.col === undefined) e.col = col;
      if (e.length === undefined) e.length = length;
      if (e.file === undefined) e.file = this.currentFile ?? undefined;
      return e;
    }
    return new CompileError(
      e instanceof Error ? e.message : String(e),
      line,
      col,
      length,
      this.currentFile ?? undefined,
      'runtime',
    );
  }

  /** 递归检查报错节点内是否包含「裸写同名变量（疑似漏写 $）」的标识符。 */
  private containsMissingDollarNode(node: unknown, seen = new Set<object>()): boolean {
    if (!node || typeof node !== 'object') return false;
    if (seen.has(node)) return false;
    seen.add(node);
    if (this.missingDollarIdents.has(node)) return true;
    if (Array.isArray(node)) {
      return node.some((item) => this.containsMissingDollarNode(item, seen));
    }
    for (const value of Object.values(node as Record<string, unknown>)) {
      if (value && typeof value === 'object' && this.containsMissingDollarNode(value, seen)) return true;
    }
    return false;
  }

  /** 当报错涉及类型 word 且报错表达式里确实有同名变量裸写时，附加漏写 $ 的提示。 */
  private missingDollarHint(message: string, node?: unknown): string {
    if (!node || message.includes('是否忘记')) return message;
    if (!/\bword\b/.test(message)) return message;
    if (!this.containsMissingDollarNode(node)) return message;
    return `${message}（是否忘记 "$" ？）`;
  }

  fail(message: string, node?: SourceLoc): never {
    const fullMessage = this.missingDollarHint(message, node);
    throw new CompileError(
      fullMessage,
      node?.line,
      node?.col,
      Math.max(1, node?.length ?? 1),
      this.currentFile ?? undefined,
      'static',
    );
  }

  failRuntime(message: string, node?: SourceLoc): never {
    const fullMessage = this.missingDollarHint(message, node);
    throw new CompileError(
      fullMessage,
      node?.line,
      node?.col,
      Math.max(1, node?.length ?? 1),
      this.currentFile ?? undefined,
      'runtime',
    );
  }

  /* ---------------- 未调用函数的静态检查 ---------------- */

  staticAnyType(): TypeNode {
    return { kind: 'prim', name: 'any' };
  }

  staticPrimType(name: PrimitiveName): TypeNode {
    return { kind: 'prim', name };
  }

  staticMakeEnv(parent: StaticEnv | null, closure: Scope | null): StaticEnv {
    return { vars: new Map(), placeholders: new Set(), parent, closure };
  }

  staticBindingFromRuntime(binding: Binding): StaticBinding {
    const type =
      binding.value.kind === 'object'
        ? this.valueType(binding.value)
        : binding.narrowed ?? binding.type;
    if (binding.value.kind === 'fn') {
      return { type, fn: this.staticMetaFromRuntimeFn(binding.value) };
    }
    if (binding.value.kind === 'builtin') {
      return { type, builtin: binding.value.name };
    }
    return { type };
  }

  staticMetaFromRuntimeFn(fn: FnValue): StaticFnMeta {
    const meta: StaticFnMeta = {
      params: fn.params,
      typeParams: fn.typeParams,
      body: fn.body,
    };
    if (fn.overloads && fn.overloads.length > 0) {
      meta.overloads = fn.overloads.map((item) => this.staticMetaFromRuntimeFn(item));
    }
    return meta;
  }

  staticLookup(env: StaticEnv, name: string): { binding: StaticBinding; env: StaticEnv } | null {
    for (let cur: StaticEnv | null = env; cur; cur = cur.parent) {
      const local = cur.vars.get(name);
      if (local) return { binding: local, env: cur };
      if (cur.closure) {
        const runtimeBinding = cur.closure.lookup(name);
        if (runtimeBinding) return { binding: this.staticBindingFromRuntime(runtimeBinding), env: cur };
      }
    }
    return null;
  }

  staticError(message: string, node: SourceLoc, file: string | null): void {
    if (this.staticTrialDepth > 0) return;
    const line = node.line ?? 1;
    const col = node.col ?? 1;
    const length = Math.max(1, node.length ?? 1);
    const diagFile = file ?? undefined;
    const fullMessage = this.missingDollarHint(message, node);
    if (
      this.diagnostics.some(
        (d) =>
          d.severity === 'error' &&
          d.line === line &&
          d.col === col &&
          (d.file ?? undefined) === diagFile &&
          d.message === fullMessage,
      )
    ) {
      return;
    }
    this.addDiagnostic(fullMessage, line, col, 'error', length, diagFile);
  }

  staticWarn(message: string, node: SourceLoc, file: string | null): void {
    if (this.disableWarnings || this.staticTrialDepth > 0) return;
    const line = node.line ?? 1;
    const col = node.col ?? 1;
    const length = Math.max(1, node.length ?? 1);
    const diagFile = file ?? undefined;
    if (
      this.diagnostics.some(
        (d) =>
          d.line === line &&
          d.col === col &&
          (d.file ?? undefined) === diagFile &&
          d.message === message,
      )
    ) {
      return;
    }
    this.addWarning(message, line, col, length, diagFile);
  }

  staticResolveTypeSafe(t: TypeNode, fallback: SourceLoc, file: string | null): TypeNode | null {
    const prevFile = this.currentFile;
    this.currentFile = file;
    try {
      return this.resolveType(t);
    } catch (e) {
      if (e instanceof CompileError) {
        this.staticError(
          e.message,
          {
            line: e.line ?? fallback.line,
            col: e.col ?? fallback.col,
            length: e.length ?? fallback.length ?? 1,
          },
          e.file ?? file,
        );
        return null;
      }
      throw e;
    } finally {
      this.currentFile = prevFile;
    }
  }

  checkUncalledFunctions(): void {
    if (this.diagnostics.some((d) => d.severity === 'error')) return;
    const records = this.functionRecords.slice();
    for (const rec of records) {
      if (this.staticCheckedFns.has(rec.expr)) continue;
      const prevFile = this.currentFile;
      this.currentFile = rec.sourcePath;
      try {
        const env = this.staticMakeEnv(null, rec.closure);
        this.staticCheckFunction(
          rec.expr,
          env,
          rec.sourcePath,
          rec.typeBindings,
          rec.expr,
          rec.expectedFnType,
        );
      } catch (e) {
        if (e instanceof CompileError) {
          this.staticError(
            e.message,
            {
              line: e.line ?? rec.expr.line,
              col: e.col ?? rec.expr.col,
              length: e.length ?? rec.expr.length ?? 1,
            },
            e.file ?? rec.sourcePath,
          );
        } else {
          throw e;
        }
      } finally {
        this.currentFile = prevFile;
      }
    }
  }

  staticCheckFunction(
    fnExpr: Extract<Expr, { kind: 'fn' }>,
    outerEnv: StaticEnv,
    file: string | null,
    typeBindings: Map<string, TypeNode> | undefined,
    key: object,
    expectedFnType?: TypeNode,
  ): void {
    if (this.staticTrialDepth > 0) return; // 试匹配不检查函数体，也不记录已检查签名
    const sigKey = expectedFnType ? `expected:${this.typeKey(expectedFnType)}` : 'plain';
    const doneSigs = this.staticCheckedFnSignatures.get(key);
    if (doneSigs?.has(sigKey)) return;
    if (!doneSigs) this.staticCheckedFnSignatures.set(key, new Set([sigKey]));
    else doneSigs.add(sigKey);
    this.staticCheckedFns.add(key);
    const prevFile = this.currentFile;
    this.currentFile = file;
    const pushed = new Map<string, TypeNode>();
    if (typeBindings) {
      for (const [name, type] of typeBindings) pushed.set(name, type);
    }
    for (const tp of fnExpr.typeParams ?? []) pushed.set(tp, this.staticAnyType());
    this.typeParamStack.push(pushed);
    let pushedExpectedReturn = false;
    if (expectedFnType) {
      const eff = this.tryResolve(expectedFnType);
      if (eff && eff.kind === 'fn') {
        this.staticExpectedReturnStack.push(eff.ret);
        pushedExpectedReturn = true;
      }
    }
    try {
      const env = this.staticMakeEnv(outerEnv, null);
      let variadicElem: TypeNode | undefined;
      for (const param of fnExpr.params) {
        const pt = this.staticResolveTypeSafe(param.type, param, file);
        const resolvedParamType = pt ?? this.staticAnyType();
        if (param.variadic && !variadicElem) variadicElem = resolvedParamType;
        if (param.defaultExpr) {
          const defaultInfo = this.staticInferExpr(param.defaultExpr, env, pt ?? undefined, file);
          if (pt) {
            this.staticCheckCompatible(defaultInfo, param.defaultExpr, pt, `参数 ${param.name} 默认值`, file);
          }
        }
        if (!param.unnamed && param.name !== '...') {
          if (param.variadic) {
            env.vars.set(param.name, { type: { kind: 'array', elem: resolvedParamType } });
          } else {
            env.vars.set(param.name, { type: resolvedParamType });
          }
        }
      }
      env.vars.set('@', {
        type: { kind: 'array', elem: variadicElem ?? this.staticAnyType() },
      });
      env.vars.set('?', { type: { kind: 'array', elem: this.staticPrimType('bool') } });
      this.staticCheckStmts(fnExpr.body, env, file);
    } catch (e) {
      if (e instanceof CompileError) {
        this.staticError(
          e.message,
          {
            line: e.line ?? fnExpr.line,
            col: e.col ?? fnExpr.col,
            length: e.length ?? fnExpr.length ?? 1,
          },
          e.file ?? file,
        );
      } else {
        throw e;
      }
    } finally {
      if (pushedExpectedReturn) this.staticExpectedReturnStack.pop();
      this.typeParamStack.pop();
      this.currentFile = prevFile;
    }
  }

  staticPredeclareStmts(stmts: Stmt[], env: StaticEnv): void {
    const predeclareName = (
      name: string,
      op: '=' | ':=' | 'decl',
      typeAnn: TypeNode | undefined,
      expr: Expr | undefined,
    ): void => {
      if (op === '=') {
        if (env.vars.has(name) || this.staticLookup(env, name)) return;
      } else {
        if (env.vars.has(name)) {
          env.placeholders.add(name);
          return;
        }
      }
      let type: TypeNode = this.staticAnyType();
      let fn: StaticFnMeta | undefined;
      if (expr && expr.kind === 'fn') {
        fn = { params: expr.params, typeParams: expr.typeParams, body: expr.body };
        type = typeAnn ?? this.staticPrimType('function');
      } else if (typeAnn) {
        type = typeAnn;
      }
      env.vars.set(name, { type, fn });
      env.placeholders.add(name);
    };
    for (const stmt of stmts) {
      if (stmt.kind === 'assign') {
        predeclareName(stmt.name, stmt.op, stmt.typeAnn, stmt.expr);
      } else if (stmt.kind === 'assignTarget' && stmt.target.kind === 'ident') {
        predeclareName(stmt.target.name, '=', undefined, stmt.expr);
      }
    }
  }

  staticCheckStmts(stmts: Stmt[], env: StaticEnv, file: string | null): void {
    this.staticPredeclareStmts(stmts, env);
    for (const stmt of stmts) {
      try {
        this.staticCheckStmt(stmt, env, file);
      } catch (e) {
        if (e instanceof CompileError) {
          this.staticError(
            e.message,
            {
              line: e.line ?? stmt.line,
              col: e.col ?? stmt.col,
              length: e.length ?? stmt.length ?? 1,
            },
            e.file ?? file,
          );
        } else {
          throw e;
        }
      }
    }
  }

  staticCheckStmt(stmt: Stmt, env: StaticEnv, file: string | null): void {
    switch (stmt.kind) {
      case 'assign':
        this.staticCheckAssign(stmt, env, file);
        return;
      case 'assignTarget':
        this.staticCheckAssignTarget(stmt, env, file);
        return;
      case 'expr': {
        if (stmt.expr.kind === 'ident') {
          const name = stmt.expr.name;
          const found = this.staticLookup(env, name);
          let builtinName: string | null = null;
          if (found) {
            if (found.binding.builtin) builtinName = found.binding.builtin;
          } else if (BUILTINS.has(name)) {
            builtinName = name;
          }
          if (builtinName) {
            this.staticError(
              `内置函数 ${builtinName} 不能裸写为语句；调用请写成 ${name}(...)，引用函数值请赋值或传参`,
              stmt.expr,
              file,
            );
          }
        }
        this.staticInferExpr(stmt.expr, env, undefined, file);
        return;
      }
      case 'block': {
        const child = this.staticMakeEnv(env, null);
        this.staticCheckStmts(stmt.body, child, file);
        return;
      }
      case 'topExpr':
        this.staticError('模板输出语句只能出现在顶层', stmt, file);
        this.staticInferExpr(stmt.expr, env, undefined, file);
        return;
      case 'word':
      case 'blank':
        this.staticError('模板输出语句只能出现在顶层', stmt, file);
        return;
    }
  }

  overloadTypeKey(t: TypeNode, typeParams: string[], seen: Set<string> = new Set()): string {
    if (t.kind === 'alias' && typeParams.includes(t.name) && !(t.args && t.args.length > 0)) {
      return `tp${typeParams.indexOf(t.name)}`;
    }
    let cur = t;
    if (cur.kind === 'alias') {
      const resolved = this.tryResolve(cur);
      if (resolved) cur = resolved;
    }
    const rawKey = this.typeKey(cur);
    if (seen.has(rawKey)) return 'rec';
    const nextSeen = new Set(seen);
    nextSeen.add(rawKey);
    switch (cur.kind) {
      case 'array':
        return `arr:${cur.length ?? ''}<${this.overloadTypeKey(cur.elem, typeParams, nextSeen)}>`;
      case 'union':
        return `union<${cur.members.map((m) => this.overloadTypeKey(m, typeParams, nextSeen)).join('|')}>`;
      case 'object':
        return `obj{${cur.fields
          .map((f) => `${JSON.stringify(f.name)}:${this.overloadTypeKey(f.type, typeParams, nextSeen)}`)
          .join(',')}}`;
      case 'record':
        return `rec<${this.overloadTypeKey(cur.key, typeParams, nextSeen)},${this.overloadTypeKey(cur.value, typeParams, nextSeen)}>`;
      case 'fn':
        return `fn<${cur.params
          .map((p) => `${p.variadic ? '...' : ''}${this.overloadTypeKey(p.type, typeParams, nextSeen)}`)
          .join(',')}=>${this.overloadTypeKey(cur.ret, typeParams, nextSeen)}>`;
      default:
        return rawKey;
    }
  }

  overloadSignatureKey(meta: StaticFnMeta): string {
    const typeParams = meta.typeParams ?? [];
    return meta.params
      .map((p) => `${p.variadic ? '...' : ''}${this.overloadTypeKey(p.type, typeParams)}`)
      .join('|');
  }

  fnSignatureLabel(name: string | undefined, meta: StaticFnMeta): string {
    const params = meta.params
      .map((p) => {
        const resolved = this.tryResolve(p.type) ?? p.type;
        return `${p.variadic ? '...' : ''}${this.displayType(resolved)}${p.defaultExpr ? '?' : ''}`;
      })
      .join(' ');
    return `${name ?? 'fn'}(${params})`;
  }

  staticCheckValueAssign(name: string, expr: Expr, env: StaticEnv, file: string | null): void {
    const found = this.staticLookup(env, name);
    if (found) {
      if (found.env.placeholders.has(name)) {
        const info = this.staticInferExpr(expr, env, undefined, file);
        const rt = this.tryResolve(found.binding.type);
        const hasFnSignature =
          !!rt &&
          (rt.kind === 'fn' ||
            (rt.kind === 'union' && rt.members.some((m) => this.tryResolve(m)?.kind === 'fn')));
        found.env.vars.set(name, {
          type: hasFnSignature ? found.binding.type : info.type,
          fn: hasFnSignature ? undefined : (info.fn ?? found.binding.fn),
          builtin: info.builtin ?? found.binding.builtin,
        });
        found.env.placeholders.delete(name);
        return;
      }
      const info = this.staticInferExpr(expr, env, found.binding.type, file);
      this.staticCheckCompatible(info, expr, found.binding.type, `变量 ${name}`, file);
      const rt = this.tryResolve(found.binding.type);
      const genericFnBinding = !!rt && rt.kind === 'prim' && rt.name === 'function';
      if (genericFnBinding && expr.kind === 'fn' && info.fn) {
        if (found.binding.fn && !found.binding.builtin) {
          const existing = staticOverloadList(found.binding.fn);
          const dup = existing.find(
            (candidate) => this.overloadSignatureKey(candidate) === this.overloadSignatureKey(info.fn!),
          );
          if (dup) {
            this.staticError(
              `函数 ${name} 已存在相同签名的重载：${this.fnSignatureLabel(name, info.fn)}`,
              expr,
              file,
            );
          } else {
            const merged: StaticFnMeta = { ...existing[0], overloads: [...existing, info.fn] };
            found.binding.fn = merged;
          }
        } else {
          found.binding.fn = info.fn;
          found.binding.builtin = undefined;
        }
      } else if (genericFnBinding && info.fn) {
        found.binding.fn = info.fn;
        found.binding.builtin = undefined;
      }
      return;
    }
    const info = this.staticInferExpr(expr, env, undefined, file);
    env.vars.set(name, { type: info.type, fn: info.fn, builtin: info.builtin });
    env.placeholders.delete(name);
  }

  staticCheckAssign(
    stmt: Extract<Stmt, { kind: 'assign' }>,
    env: StaticEnv,
    file: string | null,
  ): void {
    if (stmt.op === 'decl') {
      const t = stmt.typeAnn ? this.staticResolveTypeSafe(stmt.typeAnn, stmt, file) : this.staticAnyType();
      if (!t) {
        if (stmt.expr) this.staticInferExpr(stmt.expr, env, undefined, file);
        env.vars.set(stmt.name, { type: this.staticAnyType() });
        env.placeholders.delete(stmt.name);
        return;
      }
      if (stmt.expr) {
        const info = this.staticInferExpr(stmt.expr, env, t, file);
        this.staticCheckCompatible(info, stmt.expr, t, `变量 ${stmt.name}`, file);
        const rt = this.tryResolve(t);
        const hasFnSignature =
          !!rt &&
          (rt.kind === 'fn' ||
            (rt.kind === 'union' && rt.members.some((m) => this.tryResolve(m)?.kind === 'fn')));
        env.vars.set(stmt.name, {
          type: t,
          fn: hasFnSignature ? undefined : info.fn,
          builtin: info.builtin,
        });
      } else {
        if (!(t.kind === 'prim' && (t.name === 'any' || t.name === 'null'))) {
          if (!this.isAssignable(this.staticPrimType('null'), t)) {
            this.staticError(
              `不能将类型 null 赋值给 ${this.displayType(t)}（变量 ${stmt.name}）`,
              stmt,
              file,
            );
          }
        }
        env.vars.set(stmt.name, { type: t });
      }
      env.placeholders.delete(stmt.name);
      return;
    }
    if (stmt.op === ':=') {
      if (stmt.typeAnn) {
        const t = this.staticResolveTypeSafe(stmt.typeAnn, stmt, file);
        if (!t) {
          if (stmt.expr) this.staticInferExpr(stmt.expr, env, undefined, file);
          env.vars.set(stmt.name, { type: this.staticAnyType() });
          env.placeholders.delete(stmt.name);
          return;
        }
        const info = this.staticInferExpr(stmt.expr!, env, t, file);
        this.staticCheckCompatible(info, stmt.expr!, t, `变量 ${stmt.name}`, file);
        const rt = this.tryResolve(t);
        const hasFnSignature =
          !!rt &&
          (rt.kind === 'fn' ||
            (rt.kind === 'union' && rt.members.some((m) => this.tryResolve(m)?.kind === 'fn')));
        env.vars.set(stmt.name, {
          type: t,
          fn: hasFnSignature ? undefined : info.fn,
          builtin: info.builtin,
        });
      } else {
        const info = this.staticInferExpr(stmt.expr!, env, undefined, file);
        env.vars.set(stmt.name, { type: info.type, fn: info.fn, builtin: info.builtin });
      }
      env.placeholders.delete(stmt.name);
      return;
    }
    this.staticCheckValueAssign(stmt.name, stmt.expr!, env, file);
  }

  staticCheckAssignTarget(
    stmt: Extract<Stmt, { kind: 'assignTarget' }>,
    env: StaticEnv,
    file: string | null,
  ): void {
    const target = stmt.target;
    if (target.kind === 'ident') {
      this.staticCheckValueAssign(target.name, stmt.expr, env, file);
      return;
    }
    if (target.kind !== 'index') {
      this.staticError('赋值左侧必须是变量或下标', stmt, file);
      this.staticInferExpr(stmt.expr, env, undefined, file);
      return;
    }
    const targetInfo = this.staticInferExpr(target.target, env, undefined, file);
    const indexInfo = this.staticInferExpr(target.index, env, undefined, file);
    const containerType = this.tryResolve(targetInfo.type);
    let expectedElem: TypeNode | undefined;
    if (containerType) {
      if (containerType.kind === 'array') {
        expectedElem = containerType.elem;
        const it = this.tryResolve(indexInfo.type);
        if (
          it &&
          !(it.kind === 'prim' && (it.name === 'any' || it.name === 'number' || it.name === 'string' || it.name === 'word')) &&
          it.kind !== 'union'
        ) {
          this.staticError(`下标类型错误：需要 number，得到类型 ${this.displayType(it)}`, target.index, file);
        }
      } else if (containerType.kind === 'record') {
        expectedElem = containerType.value;
      } else if (containerType.kind === 'object' || (containerType.kind === 'prim' && containerType.name === 'object')) {
        // 与运行时一致：对象下标赋值不做字段类型检查。
      } else if (!(containerType.kind === 'prim' && containerType.name === 'any') && containerType.kind !== 'union') {
        this.staticError(`不能对类型 ${this.displayType(containerType)} 使用下标赋值`, target, file);
      }
    }
    let fieldKey: string | undefined;
    if (indexInfo.literalWord !== undefined) fieldKey = indexInfo.literalWord;
    else if (indexInfo.literalStr !== undefined) fieldKey = indexInfo.literalStr;
    const canUpdateObjectField =
      fieldKey !== undefined && containerType && containerType.kind === 'object';
    const updateObjectField = (fieldType: TypeNode): void => {
      if (!canUpdateObjectField || fieldKey === undefined) return;
      this.staticUpdateObjectFieldType(target.target, fieldKey, fieldType, env);
    };
    // 函数字段赋值先登记 function 类型，允许函数体内递归调用该字段。
    if (canUpdateObjectField && stmt.expr.kind === 'fn') {
      updateObjectField(this.staticPrimType('function'));
    }
    const rhsInfo = this.staticInferExpr(stmt.expr, env, expectedElem, file);
    if (expectedElem) {
      this.staticCheckCompatible(rhsInfo, stmt.expr, expectedElem, '数组元素', file);
    }
    updateObjectField(rhsInfo.type);
  }

  /** 对象字段赋值后同步静态对象类型，供后续成员访问/函数字段调用推导使用。 */
  staticUpdateObjectFieldType(
    containerExpr: Expr,
    fieldKey: string,
    fieldType: TypeNode,
    env: StaticEnv,
  ): void {
    const keys: string[] = [];
    let cur: Expr = containerExpr;
    while (cur.kind === 'index') {
      let key: string | undefined;
      if (cur.index.kind === 'str') key = cur.index.value;
      else if (cur.index.kind === 'word') key = cur.index.name;
      else if (cur.index.kind === 'ident') key = cur.index.name;
      if (key === undefined) return;
      keys.unshift(key);
      cur = cur.target;
    }
    if (cur.kind !== 'var') return;
    const found = this.staticLookup(env, cur.name);
    if (!found) return;
    const updated = this.staticWithObjectFieldType(found.binding.type, [...keys, fieldKey], fieldType);
    if (updated) found.binding.type = updated;
  }

  staticWithObjectFieldType(type: TypeNode, keys: string[], fieldType: TypeNode): TypeNode | null {
    if (keys.length === 0 || type.kind !== 'object') return null;
    const [head, ...rest] = keys;
    const fields = type.fields.map((field) => ({ ...field, type: field.type }));
    const index = fields.findIndex((field) => field.name === head);
    if (rest.length === 0) {
      if (index >= 0) fields[index] = { ...fields[index], type: fieldType };
      else fields.push({ name: head, type: fieldType });
      return { ...type, fields };
    }
    if (index < 0) return null;
    const child = this.staticWithObjectFieldType(fields[index].type, rest, fieldType);
    if (!child) return null;
    fields[index] = { ...fields[index], type: child };
    return { ...type, fields };
  }

  private staticLiteralNumValue(raw: string): number | null {
    const norm = raw
      .replace(/^\+/, '')
      .replace(/^(\d+)en(\d+)$/i, '$1e-$2');
    const n = Number(norm);
    return Number.isNaN(n) ? null : n;
  }

  private staticFnMetaCompatible(
    meta: StaticFnMeta,
    target: Extract<TypeNode, { kind: 'fn' }>,
  ): boolean {
    if (meta.overloads && meta.overloads.length > 0) {
      return meta.overloads.some((candidate) => this.staticFnMetaCompatible(candidate, target));
    }
    if (meta.typeParams && meta.typeParams.length > 0) return true;
    const actualFixed: TypeNode[] = [];
    let actualVariadic: TypeNode | undefined;
    let requiredCount = 0;
    for (const p of meta.params) {
      let pt: TypeNode | null;
      try {
        pt = this.tryResolve(p.type);
      } catch {
        return false;
      }
      if (!pt) return false;
      if (p.variadic) actualVariadic = pt;
      else {
        actualFixed.push(pt);
        if (!p.defaultExpr) requiredCount++;
      }
    }
    const targetFixed: TypeNode[] = [];
    let targetVariadic: TypeNode | undefined;
    for (const p of target.params) {
      if (p.variadic) targetVariadic = p.type;
      else targetFixed.push(p.type);
    }
    if (requiredCount > targetFixed.length) return false;
    if (targetVariadic) {
      if (!actualVariadic) return false;
    } else if (actualVariadic) {
      if (requiredCount > targetFixed.length) return false;
    } else if (actualFixed.length < targetFixed.length) {
      return false;
    }
    for (let i = 0; i < targetFixed.length; i++) {
      const actualParam = i < actualFixed.length ? actualFixed[i] : actualVariadic;
      if (!actualParam) return false;
      if (!this.isAssignable(targetFixed[i], actualParam)) return false;
    }
    if (targetVariadic) {
      if (!actualVariadic) return false;
      if (!this.isAssignable(targetVariadic, actualVariadic)) return false;
    }
    return true;
  }

  private staticValueMatchesTarget(info: StaticValue, exp: TypeNode): boolean {
    if (exp.kind === 'prim' && (exp.name === 'any' || exp.name === 'void')) return true;
    if (exp.kind === 'union') {
      return exp.members.some((m) => {
        const rm = this.tryResolve(m);
        return rm ? this.staticValueMatchesTarget(info, rm) : false;
      });
    }
    if (exp.kind === 'literal') {
      if (exp.valueType === 'number') {
        if (info.literalNumRaw === undefined) return this.isAssignable(info.type, exp);
        const n = this.staticLiteralNumValue(info.literalNumRaw);
        return n !== null && Object.is(n, exp.value);
      }
      if (exp.valueType === 'string') {
        if (info.literalStr === undefined) return this.isAssignable(info.type, exp);
        return info.literalStr === exp.value;
      }
      if (info.literalBool === undefined) return this.isAssignable(info.type, exp);
      return info.literalBool === exp.value;
    }
    if (exp.kind === 'fn') {
      if (info.fn) return this.staticFnMetaCompatible(info.fn, exp);
      return this.isAssignable(info.type, exp);
    }
    const src = this.tryResolve(info.type);
    if (!src) return false;
    if (src.kind === 'prim' && src.name === 'any') return true;
    return this.isAssignable(src, exp);
  }

  staticCheckCompatible(
    info: StaticValue,
    expr: Expr,
    expected: TypeNode,
    context: string,
    file: string | null,
  ): void {
    const exp = this.tryResolve(expected);
    if (!exp) return;
    if (exp.kind === 'prim' && (exp.name === 'any' || exp.name === 'void')) return;
    const src = this.tryResolve(info.type);
    if (!src) return;
    if (src.kind === 'prim' && src.name === 'any') return;
    if (exp.kind === 'modifier' && info.literalWord !== undefined) {
      const allowed = exp.values ?? MODIFIER_WORDS;
      if (!allowed.includes(info.literalWord)) {
        const suffix = context ? `（${context}；${info.literalWord} 不是允许的修饰符，可用：${allowed.join(' / ')}）` : `（${info.literalWord} 不是允许的修饰符，可用：${allowed.join(' / ')}）`;
        this.staticError(
          `不能将类型 word 赋值给 ${this.displayType(exp)}${suffix}`,
          expr,
          file,
        );
      }
      return;
    }
    if (this.staticValueMatchesTarget(info, exp)) return;
    const suffix = context ? `（${context}）` : '';
    if (exp.kind === 'fn' && info.fn) {
      this.staticError(
        `函数类型不匹配：需要 ${this.displayType(expected)}，函数参数或签名不兼容${suffix}`,
        expr,
        file,
      );
      return;
    }
    this.staticError(
      `不能将类型 ${this.displayType(src)} 赋值给 ${this.displayType(expected)}${suffix}`,
      expr,
      file,
    );
  }

  staticInferExpr(
    expr: Expr,
    env: StaticEnv,
    expected: TypeNode | undefined,
    file: string | null,
  ): StaticValue {
    switch (expr.kind) {
      case 'num': {
        if (expected) {
          const et = this.tryResolve(expected);
          if (et && et.kind === 'prim' && et.name === 'word') {
            const canon = expr.raw.replace(/^\+/, '').replace(/e-(\d+)$/i, 'en$1');
            if (/^[0-6]$/.test(canon) || /^[0-6]e[n]?[0-9]+$/i.test(canon)) {
              return { type: this.staticPrimType('word'), literalWord: canon };
            }
            this.staticError(`数字字面量 ${expr.raw} 不是有效的 XCL 词`, expr, file);
            return { type: this.staticAnyType() };
          }
        }
        return { type: this.staticPrimType('number'), literalNumRaw: expr.raw };
      }
      case 'str':
        return { type: this.staticPrimType('string'), literalStr: expr.value };
      case 'bool':
        return { type: this.staticPrimType('bool'), literalBool: expr.value };
      case 'null':
        return { type: this.staticPrimType('null') };
      case 'word':
        return { type: this.staticPrimType('word'), literalWord: expr.name };
      case 'ident': {
        const found = this.staticLookup(env, expr.name);
        if (found && !BUILTINS.has(expr.name)) {
          this.missingDollarIdents.add(expr);
        }
        if (BUILTINS.has(expr.name) && !this.bareBuiltinIsWord(expr.name, expected)) {
          return { type: this.staticPrimType('function'), builtin: expr.name };
        }
        return { type: this.staticPrimType('word'), literalWord: expr.name };
      }
      case 'var': {
        const found = this.staticLookup(env, expr.name);
        if (!found) {
          this.staticError(`未定义的变量：${expr.name}`, expr, file);
          return { type: this.staticAnyType() };
        }
        const type = this.tryResolve(found.binding.type) ?? this.staticAnyType();
        return { type, fn: found.binding.fn, builtin: found.binding.builtin };
      }
      case 'array': {
        const exp = expected ? this.tryResolve(expected) : null;
        const expArray = exp && exp.kind === 'array' ? exp : null;
        const expElem = expArray?.elem;
        const infos = expr.elements.map((el) => {
          const info = this.staticInferExpr(el, env, expElem, file);
          if (expElem) this.staticCheckCompatible(info, el, expElem, '数组元素', file);
          return info;
        });
        if (expArray) {
          if (expArray.length !== undefined && expr.elements.length !== expArray.length) {
            this.staticError(`数组长度应为 ${expArray.length}，得到 ${expr.elements.length}`, expr, file);
          }
          return { type: expArray };
        }
        let elem: TypeNode = this.staticAnyType();
        if (infos.length > 0) {
          const first = infos[0].type;
          if (infos.every((it) => this.isAssignable(it.type, first))) elem = first;
        }
        return { type: { kind: 'array', elem } };
      }
      case 'object': {
        const expResolved = expected ? this.tryResolve(expected) : null;
        let expObj: Extract<TypeNode, { kind: 'object' }> | undefined;
        let expRecord: Extract<TypeNode, { kind: 'record' }> | undefined;
        if (expResolved && expResolved.kind === 'object') {
          expObj = expResolved;
        } else if (expResolved && expResolved.kind === 'record') {
          expRecord = expResolved;
        } else if (expResolved && expResolved.kind === 'union') {
          const resolvedMembers = expResolved.members.map((m) => this.tryResolve(m)).filter((m): m is TypeNode => !!m);
          const members = resolvedMembers.filter(
            (m): m is Extract<TypeNode, { kind: 'object' }> => m.kind === 'object',
          );
          if (members.length === 1) expObj = members[0];
          const records = resolvedMembers.filter(
            (m): m is Extract<TypeNode, { kind: 'record' }> => m.kind === 'record',
          );
          if (records.length === 1) expRecord = records[0];
        }
        const fields: { name: string; type: TypeNode }[] = [];
        const seen = new Set<string>();
        for (const entry of expr.entries) {
          seen.add(entry.key);
          const fieldType =
            expObj?.fields.find((f) => f.name === entry.key)?.type ??
            expRecord?.value;
          if (expRecord && !this.objectKeyAllowed(entry.key, expRecord.key)) {
            this.staticError(
              `对象键 ${JSON.stringify(entry.key)} 不符合键类型 ${this.displayType(expRecord.key)}`,
              expr,
              file,
            );
          }
          const info = this.staticInferExpr(entry.value, env, fieldType, file);
          if (fieldType) {
            this.staticCheckCompatible(info, entry.value, fieldType, `对象字段 ${entry.key}`, file);
          }
          fields.push({ name: entry.key, type: fieldType ?? info.type });
        }
        if (expObj) {
          for (const field of expObj.fields) {
            if (!seen.has(field.name)) {
              this.staticError(
                `对象缺少字段 ${field.name}（需要类型 ${this.displayType(expObj)}）`,
                expr,
                file,
              );
            }
          }
          return { type: expObj };
        }
        if (expRecord) return { type: expRecord };
        return { type: { kind: 'object', fields } };
      }
      case 'index': {
        const targetInfo = this.staticInferExpr(expr.target, env, undefined, file);
        const indexInfo = this.staticInferExpr(expr.index, env, undefined, file);
        const tt = this.tryResolve(targetInfo.type);
        if (!tt) return { type: this.staticAnyType() };
        if (tt.kind === 'prim' && tt.name === 'any') return { type: this.staticAnyType() };
        if (tt.kind === 'union') return { type: this.staticAnyType() };
        if (tt.kind === 'array' || (tt.kind === 'prim' && tt.name === 'string')) {
          const it = this.tryResolve(indexInfo.type);
          if (
            it &&
            !(it.kind === 'prim' && (it.name === 'any' || it.name === 'number' || it.name === 'string' || it.name === 'word')) &&
            it.kind !== 'union'
          ) {
            this.staticError(`下标类型错误：需要 number，得到类型 ${this.displayType(it)}`, expr.index, file);
          }
          return tt.kind === 'array' ? { type: tt.elem } : { type: this.staticPrimType('string') };
        }
        if (tt.kind === 'record') {
          return { type: tt.value };
        }
        if (tt.kind === 'object' || (tt.kind === 'prim' && tt.name === 'object')) {
          if (tt.kind === 'object') {
            const key = indexInfo.literalWord ?? indexInfo.literalStr;
            if (key !== undefined) {
              const field = tt.fields.find((f) => f.name === key);
              return { type: field ? field.type : this.staticPrimType('null') };
            }
          }
          return { type: this.staticAnyType() };
        }
        this.staticError(`类型 ${this.displayType(tt)} 不支持下标访问`, expr, file);
        return { type: this.staticAnyType() };
      }
      case 'call':
        return this.staticInferCall(expr, env, file);
      case 'fn': {
        const meta: StaticFnMeta = {
          params: expr.params,
          typeParams: expr.typeParams,
          body: expr.body,
        };
        let expectedFnType: TypeNode | undefined;
        if (expected) {
          const eff = this.tryResolve(expected);
          if (eff && eff.kind === 'fn') expectedFnType = eff;
          else if (eff && eff.kind === 'union') {
            const fns = eff.members
              .map((m) => this.tryResolve(m))
              .filter((m): m is Extract<TypeNode, { kind: 'fn' }> => !!m && m.kind === 'fn');
            if (fns.length === 1) expectedFnType = fns[0];
          }
        }
        this.staticCheckFunction(expr, env, file, undefined, expr, expectedFnType);
        return { type: this.staticPrimType('function'), fn: meta };
      }
      case 'typedecl': {
        this.registerTypeAlias(expr);
        return { type: this.staticAnyType() };
      }
    }
  }

  private singleFnType(t: TypeNode): Extract<TypeNode, { kind: 'fn' }> | null {
    const rt = this.tryResolve(t);
    if (!rt) return null;
    if (rt.kind === 'fn') return rt;
    if (rt.kind === 'union') {
      const fns = rt.members
        .map((m) => this.tryResolve(m))
        .filter((m): m is Extract<TypeNode, { kind: 'fn' }> => !!m && m.kind === 'fn');
      if (fns.length === 1) return fns[0];
    }
    return null;
  }

  staticCheckFnTypeCall(
    fnType: Extract<TypeNode, { kind: 'fn' }>,
    call: Extract<Expr, { kind: 'call' }>,
    env: StaticEnv,
    file: string | null,
  ): StaticValue {
    let variadicIndex = -1;
    for (let i = 0; i < fnType.params.length; i++) {
      if (fnType.params[i].variadic) {
        variadicIndex = i;
        break;
      }
    }
    const fixedCount = variadicIndex >= 0 ? variadicIndex : fnType.params.length;
    const hasCallArg = call.args.some((a) => a.kind === 'call');
    if (!hasCallArg) {
      if (variadicIndex < 0 && call.args.length !== fixedCount) {
        this.staticError(
          `函数调用参数数量不匹配：需要 ${fixedCount} 个，得到 ${call.args.length} 个（签名 ${this.displayType(fnType)}）`,
          call,
          file,
        );
      } else if (variadicIndex >= 0 && call.args.length < fixedCount) {
        this.staticError(
          `函数调用缺少参数：至少需要 ${fixedCount} 个，得到 ${call.args.length} 个（签名 ${this.displayType(fnType)}）`,
          call,
          file,
        );
      }
    }
    const paramTypes = fnType.params.map((p) => this.tryResolve(p.type) ?? p.type);
    for (let i = 0; i < call.args.length; i++) {
      const slot = variadicIndex >= 0 && i >= variadicIndex ? variadicIndex : i;
      const pt = slot < paramTypes.length ? paramTypes[slot] : undefined;
      const arg = call.args[i];
      const info = this.staticInferExpr(arg, env, pt, file);
      if (pt) {
        this.staticCheckCompatible(info, arg, pt, `参数 ${slot + 1}`, file);
      }
    }
    const ret = this.tryResolve(fnType.ret) ?? fnType.ret ?? this.staticAnyType();
    return { type: ret };
  }

  staticInferCall(
    call: Extract<Expr, { kind: 'call' }>,
    env: StaticEnv,
    file: string | null,
  ): StaticValue {
    let fnMeta: StaticFnMeta | undefined;
    let builtinName: string | undefined;
    if (call.callee.kind === 'ident') {
      const name = call.callee.name;
      const found = this.staticLookup(env, name);
      if (found) {
        const binding = found.binding;
        if (binding.fn) {
          fnMeta = binding.fn;
        } else if (binding.builtin) {
          builtinName = binding.builtin;
        } else {
          const t = this.tryResolve(binding.type) ?? this.staticAnyType();
          const fnType = this.singleFnType(t);
          const callable =
            !!fnType ||
            t.kind === 'union' ||
            (t.kind === 'prim' && (t.name === 'any' || t.name === 'function'));
          if (!callable) {
            this.staticError(`类型 ${this.displayType(t)} 不可调用`, call.callee, file);
            for (const arg of call.args) this.staticInferExpr(arg, env, undefined, file);
            return { type: this.staticAnyType() };
          }
          if (fnType) return this.staticCheckFnTypeCall(fnType, call, env, file);
        }
      } else if (BUILTINS.has(name)) {
        builtinName = name;
      } else {
        this.staticError(`未定义的函数：${name}`, call.callee, file);
        for (const arg of call.args) this.staticInferExpr(arg, env, undefined, file);
        return { type: this.staticAnyType() };
      }
    } else {
      const calleeInfo = this.staticInferExpr(call.callee, env, undefined, file);
      if (calleeInfo.fn) {
        fnMeta = calleeInfo.fn;
      } else if (calleeInfo.builtin) {
        builtinName = calleeInfo.builtin;
      } else {
        const t = this.tryResolve(calleeInfo.type) ?? this.staticAnyType();
        const fnType = this.singleFnType(t);
        const callable =
          !!fnType ||
          t.kind === 'union' ||
          (t.kind === 'prim' && (t.name === 'any' || t.name === 'function'));
        if (!callable) {
          this.staticError(`类型 ${this.displayType(t)} 不可调用`, call.callee, file);
          for (const arg of call.args) this.staticInferExpr(arg, env, undefined, file);
          return { type: this.staticAnyType() };
        }
        if (fnType) return this.staticCheckFnTypeCall(fnType, call, env, file);
      }
    }
    if (fnMeta) return this.staticCheckUserCall(fnMeta, call, env, file);
    if (builtinName) return this.staticCheckBuiltinCall(builtinName, call, env, file);
    for (const arg of call.args) this.staticInferExpr(arg, env, undefined, file);
    return { type: this.staticAnyType() };
  }

  staticValueMatchesParam(info: StaticValue, expected: TypeNode): boolean {
    const exp = this.tryResolve(expected) ?? expected;
    if (exp.kind === 'union') {
      return exp.members.some((member) => this.staticValueMatchesParam(info, member));
    }
    if (exp.kind === 'modifier' && info.literalWord !== undefined) {
      return (exp.values ?? MODIFIER_WORDS).includes(info.literalWord);
    }
    if (exp.kind === 'prim' && exp.name === 'word' && info.literalNumRaw !== undefined) {
      const canon = info.literalNumRaw.replace(/^\+/, '').replace(/e-(\d+)$/i, 'en$1');
      if (/^[0-6]$/.test(canon) || /^[0-6]e[n]?[0-9]+$/i.test(canon)) return true;
    }
    return this.staticValueMatchesTarget(info, exp);
  }

  staticTypeStructureScore(t: TypeNode, depth = 0): number {
    if (depth > 16) return 0;
    const cur = this.tryResolve(t) ?? t;
    switch (cur.kind) {
      case 'prim':
        if (cur.name === 'any' || cur.name === 'void') return 0;
        if (cur.name === 'object' || cur.name === 'function') return 10;
        if (cur.name === 'word') return 12;
        return 16;
      case 'modifier':
        return 20;
      case 'literal':
        return 30;
      case 'union':
        return Math.max(0, ...cur.members.map((m) => this.staticTypeStructureScore(m, depth + 1))) - 2;
      case 'array':
        return 12 + (cur.length !== undefined ? 8 : 0) + this.staticTypeStructureScore(cur.elem, depth + 1);
      case 'object':
        return 18 + cur.fields.length * 5 +
          (cur.fields.length > 0
            ? cur.fields.reduce((sum, f) => sum + this.staticTypeStructureScore(f.type, depth + 1), 0) / cur.fields.length
            : 0);
      case 'record':
        return 16 + this.staticTypeStructureScore(cur.key, depth + 1) + this.staticTypeStructureScore(cur.value, depth + 1);
      case 'fn':
        return 20 + cur.params.length * 3;
      default:
        return 0;
    }
  }

  staticOverloadParamScore(
    info: StaticValue,
    argExpr: Expr,
    paramType: TypeNode,
    depth = 0,
  ): number {
    if (depth > 16) return 0;
    const cur = this.tryResolve(paramType) ?? paramType;
    switch (cur.kind) {
      case 'prim':
        if (cur.name === 'any' || cur.name === 'void') return 0;
        if (cur.name === 'word') {
          if (argExpr.kind === 'num') return 15;
          const rt = this.tryResolve(info.type);
          if (rt && rt.kind === 'prim' && rt.name === 'word') return 30;
          if (info.literalWord !== undefined) return 28;
          return 12;
        }
        if (cur.name === 'number' || cur.name === 'string' || cur.name === 'bool' || cur.name === 'null') {
          return 30;
        }
        if (cur.name === 'function') return info.fn || info.builtin ? 32 : 10;
        return 10;
      case 'literal':
        return this.staticValueMatchesTarget(info, cur) ? 100 : 0;
      case 'modifier':
        if (info.literalWord !== undefined && (cur.values ?? MODIFIER_WORDS).includes(info.literalWord)) return 65;
        return 18;
      case 'union': {
        let best = 0;
        for (const member of cur.members) {
          if (this.staticValueMatchesParam(info, member)) {
            best = Math.max(best, this.staticOverloadParamScore(info, argExpr, member, depth + 1));
          }
        }
        return Math.max(0, best - 3);
      }
      case 'array':
        return 22 + (cur.length !== undefined ? 10 : 0) + this.staticTypeStructureScore(cur.elem, depth + 1) * 0.25;
      case 'object':
        return 24 + cur.fields.length * 6 +
          (cur.fields.length > 0
            ? cur.fields.reduce((sum, f) => sum + this.staticTypeStructureScore(f.type, depth + 1), 0) / cur.fields.length * 0.25
            : 0);
      case 'record':
        return 22 + this.staticTypeStructureScore(cur.value, depth + 1) * 0.25;
      case 'fn':
        return 28 + cur.params.length * 4;
      default:
        return 0;
    }
  }

  staticTryOverloadCandidate(
    meta: StaticFnMeta,
    call: Extract<Expr, { kind: 'call' }>,
    env: StaticEnv,
    file: string | null,
  ): { meta: StaticFnMeta; subst: Map<string, TypeNode>; paramTypes: TypeNode[]; argInfos: StaticValue[]; score: number } | null {
    const typeParamNames = meta.typeParams ?? [];
    if (call.typeArgs) {
      if (typeParamNames.length === 0 || call.typeArgs.length !== typeParamNames.length) return null;
    }
    const params = meta.params;
    let variadicIndex = -1;
    for (let i = 0; i < params.length; i++) {
      if (params[i].variadic) {
        variadicIndex = i;
        break;
      }
    }
    const hasCallArg = call.args.some((a) => a.kind === 'call');
    if (!hasCallArg) {
      let maxRequired = 0;
      for (let i = 0; i < params.length; i++) {
        if (!params[i].variadic && !params[i].defaultExpr) maxRequired = i + 1;
      }
      if (call.args.length < maxRequired) return null;
      if (variadicIndex < 0 && call.args.length > params.length) return null;
    }
    const subst = new Map<string, TypeNode>();
    if (call.typeArgs) {
      for (let i = 0; i < typeParamNames.length; i++) {
        const argType = call.typeArgs[i];
        if (argType) {
          const resolved = this.staticResolveTypeSafe(argType, call, file);
          subst.set(typeParamNames[i], resolved ?? this.staticAnyType());
        }
      }
    }
    for (const tp of typeParamNames) {
      if (!subst.has(tp)) subst.set(tp, this.staticAnyType());
    }
    this.typeParamStack.push(subst);
    try {
      const paramTypes: TypeNode[] = [];
      for (const p of params) {
        paramTypes.push(this.staticResolveTypeSafe(p.type, p, file) ?? this.staticAnyType());
      }
      let score = 0;
      const argInfos: StaticValue[] = [];
      for (let i = 0; i < call.args.length; i++) {
        const slot = variadicIndex >= 0 && i >= variadicIndex ? variadicIndex : i;
        const pt = slot < paramTypes.length ? paramTypes[slot] : undefined;
        const arg = call.args[i];
        this.staticTrialDepth++;
        let info: StaticValue;
        try {
          info = this.staticInferExpr(arg, env, pt, file);
        } finally {
          this.staticTrialDepth--;
        }
        if (pt && !this.staticValueMatchesParam(info, pt)) return null;
        argInfos.push(info);
        if (pt) score += this.staticOverloadParamScore(info, arg, pt);
      }
      score -= typeParamNames.length > 0 ? 4 : 0;
      score -= variadicIndex >= 0 ? 8 : 0;
      score -= params.filter((p) => p.defaultExpr).length * 2;
      return { meta, subst, paramTypes, argInfos, score };
    } catch {
      return null;
    } finally {
      this.typeParamStack.pop();
    }
  }

  staticCheckOverloadCall(
    candidates: StaticFnMeta[],
    call: Extract<Expr, { kind: 'call' }>,
    env: StaticEnv,
    file: string | null,
  ): StaticValue {
    const fnName = call.callee.kind === 'ident' || call.callee.kind === 'var'
      ? call.callee.name
      : undefined;
    const labels = candidates.map((candidate) => this.fnSignatureLabel(fnName, candidate));
    if (call.typeArgs && candidates.every((candidate) => !(candidate.typeParams && candidate.typeParams.length > 0))) {
      this.staticError('该函数不是泛型函数，不能提供类型参数', call.callee, file);
      for (const arg of call.args) this.staticInferExpr(arg, env, undefined, file);
      return { type: this.staticAnyType() };
    }
    const trials: { meta: StaticFnMeta; subst: Map<string, TypeNode>; paramTypes: TypeNode[]; argInfos: StaticValue[]; score: number }[] = [];
    for (const candidate of candidates) {
      const trial = this.staticTryOverloadCandidate(candidate, call, env, file);
      if (trial) trials.push(trial);
    }
    if (trials.length === 0) {
      const argInfos = call.args.map((arg) => this.staticInferExpr(arg, env, undefined, file));
      const argText = argInfos
        .map((info) => this.displayType(this.tryResolve(info.type) ?? info.type))
        .join(' ');
      const fnText = fnName ? `函数 ${fnName}` : '函数值';
      this.staticError(
        `${fnText} 没有匹配的重载：参数 (${argText})（候选：${labels.join('、')}）`,
        call,
        file,
      );
      return { type: this.staticAnyType() };
    }
    const maxScore = Math.max(...trials.map((t) => t.score));
    const top = trials.filter((t) => t.score === maxScore);
    if (top.length > 1) {
      const uncertain = call.args.some((a) => a.kind === 'call') ||
        top.every((t) => t.argInfos.some((info) => {
          const rt = this.tryResolve(info.type);
          return !!rt && rt.kind === 'prim' && rt.name === 'any';
        }));
      if (uncertain) {
        for (const arg of call.args) this.staticInferExpr(arg, env, undefined, file);
        return { type: this.staticAnyType() };
      }
      const tiedLabels = top.map((t) => this.fnSignatureLabel(fnName, t.meta));
      const argText = top[0].argInfos
        .map((info) => this.displayType(this.tryResolve(info.type) ?? info.type))
        .join(' ');
      this.staticError(
        `函数 ${fnName ?? '值'} 的重载调用有歧义：参数 (${argText}) 同时匹配 ${tiedLabels.join('、')}`,
        call,
        file,
      );
      return { type: this.staticAnyType() };
    }
    return this.staticCheckUserCall(top[0].meta, call, env, file);
  }

  staticCheckUserCall(
    meta: StaticFnMeta,
    call: Extract<Expr, { kind: 'call' }>,
    env: StaticEnv,
    file: string | null,
  ): StaticValue {
    const overloads = staticOverloadList(meta);
    if (overloads.length > 1) return this.staticCheckOverloadCall(overloads, call, env, file);
    const typeParamNames = meta.typeParams ?? [];
    if (call.typeArgs) {
      if (typeParamNames.length === 0) {
        this.staticError('该函数不是泛型函数，不能提供类型参数', call.callee, file);
      } else if (call.typeArgs.length !== typeParamNames.length) {
        this.staticError(
          `泛型函数需要 ${typeParamNames.length} 个类型参数，得到 ${call.typeArgs.length} 个`,
          call,
          file,
        );
      }
    }
    const subst = new Map<string, TypeNode>();
    if (call.typeArgs) {
      for (let i = 0; i < typeParamNames.length; i++) {
        const argType = call.typeArgs[i];
        if (argType) {
          const resolved = this.staticResolveTypeSafe(argType, call, file);
          subst.set(typeParamNames[i], resolved ?? this.staticAnyType());
        }
      }
    }
    for (const tp of typeParamNames) {
      if (!subst.has(tp)) subst.set(tp, this.staticAnyType());
    }
    this.typeParamStack.push(subst);
    try {
      const params = meta.params;
      let variadicIndex = -1;
      for (let i = 0; i < params.length; i++) {
        if (params[i].variadic) {
          variadicIndex = i;
          break;
        }
      }
      const fixedCount = variadicIndex >= 0 ? variadicIndex : params.length;
      const hasCallArg = call.args.some((a) => a.kind === 'call');
      if (!hasCallArg) {
        if (call.args.length < fixedCount) {
          for (let i = call.args.length; i < fixedCount; i++) {
            if (!params[i].defaultExpr) {
              this.staticError(
                `函数调用缺少第 ${i + 1} 个参数 ${params[i].name}（需要 ${fixedCount} 个，得到 ${call.args.length} 个）`,
                call,
                file,
              );
              break;
            }
          }
        }
        if (variadicIndex < 0 && call.args.length > params.length) {
          this.staticError(
            `函数调用参数过多：需要 ${params.length} 个，得到 ${call.args.length} 个`,
            call,
            file,
          );
        }
      }
      const paramTypes = params.map((p) => this.staticResolveTypeSafe(p.type, p, file) ?? undefined);
      for (let i = 0; i < call.args.length; i++) {
        const slot = variadicIndex >= 0 && i >= variadicIndex ? variadicIndex : i;
        const pt = slot < params.length ? paramTypes[slot] : undefined;
        const arg = call.args[i];
        const info = this.staticInferExpr(arg, env, pt, file);
        if (pt && arg.kind !== 'call') {
          this.staticCheckCompatible(info, arg, pt, `参数 ${params[slot]?.name ?? slot + 1}`, file);
        }
      }
      return { type: this.staticAnyType() };
    } finally {
      this.typeParamStack.pop();
    }
  }

  private staticConditionVarName(expr: Expr, env: StaticEnv): string | null {
    if (expr.kind === 'var') return expr.name;
    if (expr.kind === 'ident' && this.staticLookup(env, expr.name)) return expr.name;
    return null;
  }

  private staticTypeofVarName(expr: Expr, env: StaticEnv): string | null {
    if (
      expr.kind === 'call' &&
      expr.callee.kind === 'ident' &&
      expr.callee.name === 'typeof' &&
      expr.args.length === 1
    ) {
      return this.staticConditionVarName(expr.args[0], env);
    }
    return null;
  }

  private staticAnalyzeNarrowing(
    expr: Expr,
    env: StaticEnv,
  ): { then: Map<string, TypeNode>; else: Map<string, TypeNode> } {
    const empty = () => ({ then: new Map<string, TypeNode>(), else: new Map<string, TypeNode>() });
    if (expr.kind !== 'call' || expr.callee.kind !== 'ident') return empty();
    const name = expr.callee.name;
    const args = expr.args;
    try {
      if (name === 'not' && args.length === 1) {
        const inner = this.staticAnalyzeNarrowing(args[0], env);
        return { then: inner.else, else: inner.then };
      }
      if (name === 'and' && args.length >= 1) {
        let narrowed = new Map<string, TypeNode>();
        for (const arg of args) {
          const r = this.staticAnalyzeNarrowing(arg, env);
          narrowed = this.mergeNarrowMaps(narrowed, r.then);
        }
        return { then: narrowed, else: new Map() };
      }
      if (name === 'or' && args.length >= 1) {
        let narrowed = new Map<string, TypeNode>();
        for (const arg of args) {
          const r = this.staticAnalyzeNarrowing(arg, env);
          narrowed = this.mergeNarrowMaps(narrowed, r.else);
        }
        return { then: new Map(), else: narrowed };
      }
      if ((name === 'eq' || name === 'ne') && args.length === 2) {
        const a = args[0];
        const b = args[1];
        const makeMaps = (varName: string, thenType: TypeNode | null, elseType: TypeNode | null) => {
          const thenMap = new Map<string, TypeNode>();
          const elseMap = new Map<string, TypeNode>();
          if (thenType) thenMap.set(varName, thenType);
          if (elseType) elseMap.set(varName, elseType);
          return name === 'ne' ? { then: elseMap, else: thenMap } : { then: thenMap, else: elseMap };
        };
        let typeofVar = this.staticTypeofVarName(a, env);
        let other = b;
        if (!typeofVar) {
          typeofVar = this.staticTypeofVarName(b, env);
          other = a;
        }
        if (typeofVar && other.kind === 'str') {
          const category = other.value;
          if (category !== 'multi') {
            const found = this.staticLookup(env, typeofVar);
            if (!found) return empty();
            const current = found.binding.type;
            const thenType = this.narrowByCategory(current, category, true);
            const elseType = this.narrowByCategory(current, category, false);
            return makeMaps(typeofVar, thenType, elseType);
          }
        }
        let varName = this.staticConditionVarName(a, env);
        other = b;
        if (!varName) {
          varName = this.staticConditionVarName(b, env);
          other = a;
        }
        if (varName && other.kind === 'null') {
          const found = this.staticLookup(env, varName);
          if (!found) return empty();
          const current = found.binding.type;
          const thenType = this.narrowByNull(current, true);
          const elseType = this.narrowByNull(current, false);
          return makeMaps(varName, thenType, elseType);
        }
      }
    } catch {
      return empty();
    }
    return empty();
  }

  private staticNarrowEnv(env: StaticEnv, narrow: Map<string, TypeNode>): StaticEnv {
    if (narrow.size === 0) return env;
    const child = this.staticMakeEnv(env, null);
    for (const [name, type] of narrow) {
      const found = this.staticLookup(env, name);
      if (!found) continue;
      child.vars.set(name, {
        type,
        fn: found.binding.fn,
        builtin: found.binding.builtin,
      });
    }
    return child;
  }

  staticCheckIfCall(
    call: Extract<Expr, { kind: 'call' }>,
    env: StaticEnv,
    file: string | null,
  ): StaticValue {
    if (call.typeArgs) {
      this.staticError('内置函数 if 不接受类型参数', call.callee, file);
    }
    const args = call.args;
    const hasCallArg = args.some((a) => a.kind === 'call');
    if (!hasCallArg && (args.length < 2 || args.length > 3)) {
      this.staticError(`if 需要 2~3 个参数，得到 ${args.length} 个`, call, file);
    }
    if (args[0]) this.staticInferExpr(args[0], env, undefined, file);
    const narrowing = this.staticAnalyzeNarrowing(args[0], env);
    for (const i of [1, 2]) {
      if (i >= args.length) continue;
      const branchEnv = this.staticNarrowEnv(env, i === 1 ? narrowing.then : narrowing.else);
      const info = this.staticInferExpr(args[i], branchEnv, undefined, file);
      const t = this.tryResolve(info.type);
      if (t && !(info.fn || (t.kind === 'prim' && t.name === 'function'))) {
        this.staticError(`需要函数值，得到类型 ${this.displayType(t)}`, args[i], file);
      }
    }
    return { type: this.staticAnyType() };
  }

  staticCheckBuiltinCall(
    name: string,
    call: Extract<Expr, { kind: 'call' }>,
    env: StaticEnv,
    file: string | null,
  ): StaticValue {
    if (name === 'if') return this.staticCheckIfCall(call, env, file);
    const args = call.args;
    const expectedReturn = name === 'return'
      ? this.staticExpectedReturnStack[this.staticExpectedReturnStack.length - 1]
      : undefined;
    const argInfos = name === 'return' && expectedReturn
      ? []
      : args.map((a) => this.staticInferExpr(a, env, undefined, file));
    const structuralOr = name === 'or' && this.isStaticXclOrCall(call, argInfos);
    const deferred = new Set([
      'if',
      'while',
      'try',
      'return',
      'pack',
      'join',
      'and',
      'or',
      'xor',
      'xnor',
      'nand',
      'nor',
    ]);
    const hasCallArg = args.some((a) => a.kind === 'call');
    const checkArgc = (min: number, max = min): void => {
      if (!deferred.has(name) && hasCallArg) return;
      const n = args.length;
      if (n < min || n > max) {
        const want = min === max ? String(min) : `${min}~${max}`;
        this.staticError(`${name} 需要 ${want} 个参数，得到 ${n} 个`, call, file);
      }
    };
    const knownType = (i: number): TypeNode | null => {
      const info = argInfos[i];
      if (!info) return null;
      const t = this.tryResolve(info.type);
      if (!t) return null;
      if (t.kind === 'prim' && t.name === 'any') return null;
      if (t.kind === 'union') return null;
      return t;
    };
    const matches = (t: TypeNode, cat: string): boolean => {
      if (cat === 'array') return t.kind === 'array';
      if (cat === 'object') return t.kind === 'object' || (t.kind === 'prim' && t.name === 'object');
      if (cat === 'function') return t.kind === 'prim' && t.name === 'function';
      return t.kind === 'prim' && t.name === cat;
    };
    const requireNum = (i: number, what: string): void => {
      const t = knownType(i);
      if (!t) return;
      if (t.kind === 'prim' && t.name === 'number') return;
      this.staticError(
        `${name} 需要 number（${what}），得到类型 ${this.displayType(t)}`,
        args[i] ?? call,
        file,
      );
    };
    const requireStr = (i: number, what: string): void => {
      const t = knownType(i);
      if (!t) return;
      if (t.kind === 'prim' && t.name === 'string') return;
      this.staticError(
        `${name} 需要 string（${what}），得到类型 ${this.displayType(t)}`,
        args[i] ?? call,
        file,
      );
    };
    const requireOneOf = (i: number, allowed: string[], label: string): TypeNode | null => {
      const t = knownType(i);
      if (!t) return null;
      if (allowed.some((c) => matches(t, c))) return t;
      this.staticError(
        `${name} 需要 ${label}，得到类型 ${this.displayType(t)}`,
        args[i] ?? call,
        file,
      );
      return null;
    };

    if (name === 'cast') {
      checkArgc(1, 1);
      const typeArgs = call.typeArgs;
      if (!typeArgs || typeArgs.length !== 1) {
        this.staticError('cast 需要 1 个类型参数，应写成 cast<T>(value)', call, file);
        return { type: this.staticAnyType() };
      }
      const target = this.staticResolveTypeSafe(typeArgs[0], call, file);
      return { type: target ?? this.staticAnyType() };
    }
    if (name === 'isAssignable') {
      if (args.length !== 0) {
        this.staticError(`isAssignable 不接受值参数，得到 ${args.length} 个`, call, file);
      }
      const typeArgs = call.typeArgs;
      if (!typeArgs || typeArgs.length !== 2) {
        this.staticError('isAssignable 需要 2 个类型参数，应写成 isAssignable<To From>()', call, file);
        return { type: this.staticPrimType('bool') };
      }
      this.staticResolveTypeSafe(typeArgs[0], call, file);
      this.staticResolveTypeSafe(typeArgs[1], call, file);
      return { type: this.staticPrimType('bool') };
    }
    if (call.typeArgs) {
      this.staticError(`内置函数 ${name} 不接受类型参数`, call.callee, file);
    }

    const boolType = this.staticPrimType('bool');
    const numType = this.staticPrimType('number');
    const strType = this.staticPrimType('string');
    const wordType = this.staticPrimType('word');
    const nullType = this.staticPrimType('null');
    const anyType = this.staticAnyType();
    const strArrayType: TypeNode = { kind: 'array', elem: strType };
    const numArrayType: TypeNode = { kind: 'array', elem: numType };
    const anyArrayType: TypeNode = { kind: 'array', elem: anyType };

    if (name === 'return') {
      checkArgc(0, 9999);
      if (expectedReturn) {
        if (args.length === 1) {
          const info = this.staticInferExpr(args[0], env, expectedReturn, file);
          this.staticCheckCompatible(info, args[0], expectedReturn, '返回值', file);
        } else if (args.length > 1) {
          for (const arg of args) this.staticInferExpr(arg, env, undefined, file);
        }
      }
      return { type: anyType };
    }
    if (name === 'error') {
      checkArgc(1, 1);
      return { type: anyType };
    }
    if (name === 'print') {
      return { type: nullType };
    }
    if (name === 'input') {
      checkArgc(0, 0);
      return { type: { kind: 'union', members: [strType, nullType] } };
    }
    if (name === 'hasInput') {
      checkArgc(0, 0);
      return { type: boolType };
    }
    if (name === 'add') {
      checkArgc(2, 2);
      const t0 = knownType(0);
      const t1 = knownType(1);
      if (t0 && t1) {
        if (t0.kind === 'prim' && t0.name === 'number' && t1.kind === 'prim' && t1.name === 'number') {
          return { type: numType };
        }
        if (t0.kind === 'prim' && t0.name === 'string' && t1.kind === 'prim' && t1.name === 'string') {
          return { type: strType };
        }
        this.staticError(
          `add 需要两个 number 或两个 string，得到 ${this.displayType(t0)} 和 ${this.displayType(t1)}`,
          call,
          file,
        );
        return { type: anyType };
      }
      return { type: anyType };
    }
    if (name === 'sub' || name === 'mul' || name === 'div' || name === 'mod') {
      checkArgc(2, 2);
      requireNum(0, '第 1 个参数');
      requireNum(1, '第 2 个参数');
      if (name === 'div' || name === 'mod') {
        const denom = args[1];
        if (denom && denom.kind === 'num' && denom.value === 0) {
          this.staticError(`${name} 的除数不能为 0`, call, file);
        }
      }
      return { type: numType };
    }
    if (name === 'abs' || name === 'floor' || name === 'ceil' || name === 'round') {
      checkArgc(1, 1);
      requireNum(0, '参数');
      return { type: numType };
    }
    if (name === 'gt' || name === 'le' || name === 'ge' || name === 'lt') {
      checkArgc(2, 2);
      requireNum(0, '第 1 个参数');
      requireNum(1, '第 2 个参数');
      return { type: boolType };
    }
    if (name === 'ne' || name === 'eq') {
      checkArgc(2, 2);
      return { type: boolType };
    }
    if (name === 'not') {
      checkArgc(1, 1);
      return { type: boolType };
    }
    if (name === 'or' && structuralOr) {
      checkArgc(2, 3);
      return { type: wordType };
    }
    if (['and', 'or', 'xor', 'xnor', 'nand', 'nor'].includes(name)) {
      checkArgc(1, 9999);
      return { type: boolType };
    }
    if (name === 'toBool') {
      checkArgc(1, 1);
      return { type: boolType };
    }
    if (name === 'toWord') {
      checkArgc(1, 1);
      const t = knownType(0);
      if (t) {
        if (t.kind === 'prim' && t.name === 'word') return { type: wordType };
        if (t.kind === 'prim' && t.name === 'string') {
          const info = argInfos[0];
          if (info.literalStr !== undefined && (info.literalStr.length === 0 || /\s/.test(info.literalStr))) {
            this.staticError('word 不能把空字符串或包含空白的字符串转换为 XCL 词', args[0] ?? call, file);
          }
          return { type: wordType };
        }
        if (t.kind === 'prim' && t.name === 'number') {
          const raw = argInfos[0].literalNumRaw;
          if (raw !== undefined) {
            const canon = raw.replace(/^\+/, '').replace(/e-(\d+)$/i, 'en$1');
            if (/^[0-6]$/.test(canon) || /^[0-6]e[n]?[0-9]+$/i.test(canon)) {
              return { type: wordType };
            }
            this.staticError(`数字字面量 ${raw} 不是有效的 XCL 词`, args[0] ?? call, file);
            return { type: anyType };
          }
          return { type: wordType };
        }
        this.staticError(
          `word 需要 word、number 或 string，得到类型 ${this.displayType(t)}`,
          args[0] ?? call,
          file,
        );
      }
      return { type: wordType };
    }
    if (name === 'pack' || name === 'join') {
      checkArgc(name === 'pack' ? 0 : 1, 9999);
      return { type: anyArrayType };
    }
    if (name === 'slice') {
      checkArgc(2, 3);
      const target = requireOneOf(0, ['array', 'string'], '数组或字符串');
      requireNum(1, '起点');
      if (args.length >= 3) requireNum(2, '终点');
      if (target) return { type: target };
      return { type: anyType };
    }
    if (name === 'indexOf') {
      checkArgc(2, 2);
      const target = requireOneOf(0, ['array', 'string'], '数组或字符串');
      if (target && target.kind === 'prim' && target.name === 'string') requireStr(1, '查找内容');
      return { type: numType };
    }
    if (name === 'contains') {
      checkArgc(2, 2);
      const target = requireOneOf(0, ['array', 'string', 'object'], '数组、字符串或对象');
      if (target && target.kind === 'prim' && target.name === 'string') requireStr(1, '查找内容');
      return { type: boolType };
    }
    if (name === 'push') {
      checkArgc(1, 9999);
      const target = requireOneOf(0, ['array'], '数组');
      if (target && target.kind === 'array') {
        for (let i = 1; i < args.length; i++) {
          if (args[i].kind !== 'call') {
            this.staticCheckCompatible(argInfos[i], args[i], target.elem, '数组元素', file);
          }
        }
        return { type: target };
      }
      return { type: anyType };
    }
    if (name === 'range') {
      checkArgc(1, 3);
      for (let i = 0; i < args.length; i++) {
        const what = i === 0 ? '起点' : i === 1 ? '终点' : '步长';
        requireNum(i, what);
        const node = args[i];
        if (node && node.kind === 'num' && !Number.isInteger(node.value)) {
          this.staticError(`${name} 需要整数（${what}），得到 ${node.value}`, node, file);
        }
      }
      return { type: numArrayType };
    }
    if (name === 'has') {
      checkArgc(2, 2);
      requireOneOf(0, ['array', 'object'], '对象或数组');
      return { type: boolType };
    }
    if (name === 'get') {
      checkArgc(2, 3);
      requireOneOf(0, ['array', 'string', 'object'], '对象、数组或字符串');
      return { type: anyType };
    }
    if (name === 'set') {
      checkArgc(3, 3);
      const target = requireOneOf(0, ['array', 'object'], '对象或数组');
      if (target && target.kind === 'array' && args[2].kind !== 'call') {
        this.staticCheckCompatible(argInfos[2], args[2], target.elem, '数组元素', file);
      }
      return { type: target ?? anyType };
    }
    if (name === 'del') {
      checkArgc(2, 2);
      requireOneOf(0, ['array', 'object'], '对象或数组');
      return { type: boolType };
    }
    if (name === 'keys' || name === 'getKeys') {
      checkArgc(1, 1);
      const target = requireOneOf(0, ['array', 'object'], '对象或数组');
      if (target && target.kind === 'array') return { type: numArrayType };
      if (target && (target.kind === 'object' || (target.kind === 'prim' && target.name === 'object'))) {
        return { type: strArrayType };
      }
      return { type: anyArrayType };
    }
    if (name === 'values') {
      checkArgc(1, 1);
      const target = requireOneOf(0, ['array', 'object'], '对象或数组');
      if (target && target.kind === 'array') return { type: target };
      return { type: anyArrayType };
    }
    if (name === 'merge') {
      checkArgc(2, 9999);
      for (let i = 0; i < args.length; i++) requireOneOf(i, ['object'], '对象');
      return { type: anyType };
    }
    if (name === 'split') {
      checkArgc(2, 2);
      requireStr(0, '第 1 个参数');
      requireStr(1, '分隔符');
      return { type: strArrayType };
    }
    if (name === 'replace') {
      checkArgc(3, 3);
      requireStr(0, '第 1 个参数');
      requireStr(1, '被替换内容');
      requireStr(2, '替换内容');
      return { type: strType };
    }
    if (name === 'upper' || name === 'lower' || name === 'trim') {
      checkArgc(1, 1);
      requireStr(0, '参数');
      return { type: strType };
    }
    if (name === 'toString') {
      checkArgc(1, 1);
      return { type: strType };
    }
    if (name === 'unpack') {
      checkArgc(1, 1);
      requireOneOf(0, ['array'], '数组');
      return { type: anyType };
    }
    if (name === 'getLength') {
      checkArgc(1, 1);
      requireOneOf(0, ['array', 'string', 'object'], '数组、字符串或对象');
      return { type: numType };
    }
    if (name === 'typeof') {
      checkArgc(1, 1);
      return { type: strType };
    }
    if (name === 'require') {
      checkArgc(1, 1);
      requireStr(0, '路径');
      return { type: anyType };
    }
    if (name === 'if') {
      checkArgc(2, 3);
      for (const i of [1, 2]) {
        if (i >= args.length) continue;
        const t = knownType(i);
        if (t && !matches(t, 'function')) {
          this.staticError(`需要函数值，得到类型 ${this.displayType(t)}`, args[i], file);
        }
      }
      return { type: anyType };
    }
    if (name === 'while') {
      checkArgc(2, 2);
      for (const i of [0, 1]) {
        const t = knownType(i);
        if (t && !matches(t, 'function')) {
          this.staticError(`while 的第 ${i + 1} 个参数需要函数`, call, file);
        }
      }
      return { type: nullType };
    }
    if (name === 'try') {
      checkArgc(2, 2);
      return { type: anyType };
    }
    if (name === 'line') {
      checkArgc(0, 0);
      return { type: wordType };
    }
    if (name === 'exp') {
      checkArgc(2, 2);
      requireNum(1, '第 2 个参数');
      return { type: wordType };
    }
    if (BIN_OPS.has(name)) {
      checkArgc(2, 3);
      return { type: wordType };
    }
    if (UN_OPS.has(name)) {
      checkArgc(1, 1);
      return { type: wordType };
    }
    this.staticError(`未实现的内置函数：${name}`, call, file);
    return { type: anyType };
  }

  /* ---------------- 类型工具 ---------------- */

  registerTypeAlias(expr: Extract<Expr, { kind: 'typedecl' }>): void {
    this.aliases.set(expr.name, { params: expr.typeParams ?? [], body: expr.typeExpr });
  }

  /** 用于递归类型配对/展开去重的稳定结构键（不展开别名）。 */
  typeKey(t: TypeNode, seen: Set<TypeNode> = new Set()): string {
    if (seen.has(t)) return 'rec';
    seen.add(t);
    try {
      switch (t.kind) {
        case 'prim':
          return `prim:${t.name}`;
        case 'modifier':
          return `mod:${t.values ? t.values.join(',') : '*'}`;
        case 'literal':
          return `lit:${t.valueType}:${JSON.stringify(t.value)}`;
        case 'array':
          return `arr:${t.length ?? ''}<${this.typeKey(t.elem, new Set(seen))}>`;
        case 'union':
          return `union<${t.members.map((m) => this.typeKey(m, new Set(seen))).join('|')}>`;
        case 'object':
          return `obj{${t.fields
            .map((f) => `${JSON.stringify(f.name)}:${this.typeKey(f.type, new Set(seen))}`)
            .join(',')}}`;
        case 'fn':
          return `fn<${t.params
            .map((p) => `${p.variadic ? '...' : ''}${this.typeKey(p.type, new Set(seen))}`)
            .join(',')}=>${this.typeKey(t.ret, new Set(seen))}>`;
        case 'record':
          return `rec<${this.typeKey(t.key, new Set(seen))},${this.typeKey(t.value, new Set(seen))}>`;
        case 'alias':
          return `alias:${t.name}<${(t.args ?? []).map((a) => this.typeKey(a, new Set(seen))).join(',')}>`;
      }
    } finally {
      seen.delete(t);
    }
  }

  private typeParamBinding(name: string): TypeNode | undefined {
    for (let i = this.typeParamStack.length - 1; i >= 0; i--) {
      const bound = this.typeParamStack[i].get(name);
      if (bound) return bound;
    }
    return undefined;
  }

  /** 展开一层类型别名（或取类型参数绑定），不递归展开结果。 */
  expandAliasOnce(t: Extract<TypeNode, { kind: 'alias' }>): TypeNode {
    const bound = this.typeParamBinding(t.name);
    if (bound) {
      if (t.args && t.args.length > 0) {
        this.fail(`类型参数 ${t.name} 不能带类型实参`, t.loc);
      }
      return bound;
    }
    const def = this.aliases.get(t.name);
    if (!def) this.fail(`未定义的类型：${t.name}`, t.loc);
    const args = t.args ?? [];
    if (def.params.length === 0) {
      if (args.length > 0) {
        this.fail(`类型别名 ${t.name} 不是泛型类型，不能提供类型参数`, t.loc);
      }
      return def.body;
    }
    if (args.length !== def.params.length) {
      this.fail(
        `类型别名 ${t.name} 需要 ${def.params.length} 个类型参数，得到 ${args.length} 个`,
        t.loc,
      );
    }
    if (args.length === 0) return def.body;
    const subst = new Map<string, TypeNode>();
    def.params.forEach((param, index) => subst.set(param, args[index]));
    return this.substituteTypeNode(def.body, subst);
  }

  resolveType(t: TypeNode): TypeNode {
    return this.resolveTypeInner(t, { active: new Map(), budget: { count: 0 } });
  }

  private markActiveConstructors(ctx: { active: Map<string, { sawConstructor: boolean }> }): () => void {
    const saved: { entry: { sawConstructor: boolean }; previous: boolean }[] = [];
    for (const entry of ctx.active.values()) {
      saved.push({ entry, previous: entry.sawConstructor });
      entry.sawConstructor = true;
    }
    return () => {
      for (const item of saved) item.entry.sawConstructor = item.previous;
    };
  }

  private resolveTypeInner(
    t: TypeNode,
    ctx: { active: Map<string, { sawConstructor: boolean }>; budget: { count: number } },
  ): TypeNode {
    if (t.kind === 'alias') {
      const bound = this.typeParamBinding(t.name);
      if (bound) {
        const key = `$typeparam:${t.name}`;
        if (ctx.active.has(key)) this.fail(`类型参数成环：${t.name}`, t.loc);
        ctx.active.set(key, { sawConstructor: false });
        try {
          return this.resolveTypeInner(bound, ctx);
        } finally {
          ctx.active.delete(key);
        }
      }
      const def = this.aliases.get(t.name);
      if (!def) this.fail(`未定义的类型：${t.name}`, t.loc);
      const args = t.args ?? [];
      if (def.params.length === 0) {
        if (args.length > 0) {
          this.fail(`类型别名 ${t.name} 不是泛型类型，不能提供类型参数`, t.loc);
        }
      } else if (args.length !== def.params.length) {
        this.fail(
          `类型别名 ${t.name} 需要 ${def.params.length} 个类型参数，得到 ${args.length} 个`,
          t.loc,
        );
      }
      const key = def.params.length === 0
        ? t.name
        : `${t.name}<${args.map((a) => this.typeKey(a)).join(',')}>`;
      const existing = ctx.active.get(key);
      if (existing) {
        if (!existing.sawConstructor) {
          this.fail(`类型别名成环：${t.name}`, t.loc);
        }
        return { kind: 'alias', name: t.name, args: args.length > 0 ? args : undefined, loc: t.loc };
      }
      ctx.budget.count++;
      if (ctx.budget.count > 512) {
        this.fail(`类型别名递归展开过深：${t.name}（泛型递归请保持类型实参不再增长）`, t.loc);
      }
      let expanded: TypeNode;
      if (def.params.length === 0) {
        expanded = def.body;
      } else {
        const subst = new Map<string, TypeNode>();
        def.params.forEach((param, index) => subst.set(param, args[index]));
        expanded = this.substituteTypeNode(def.body, subst);
      }
      ctx.active.set(key, { sawConstructor: false });
      try {
        return this.resolveTypeInner(expanded, ctx);
      } finally {
        ctx.active.delete(key);
      }
    }
    if (t.kind === 'array') {
      const restore = this.markActiveConstructors(ctx);
      try {
        return { ...t, elem: this.resolveTypeInner(t.elem, ctx) };
      } finally {
        restore();
      }
    }
    if (t.kind === 'union') {
      return { ...t, members: t.members.map((m) => this.resolveTypeInner(m, ctx)) };
    }
    if (t.kind === 'object') {
      return {
        ...t,
        fields: t.fields.map((f) => {
          const restore = this.markActiveConstructors(ctx);
          try {
            return { ...f, type: this.resolveTypeInner(f.type, ctx) };
          } finally {
            restore();
          }
        }),
      };
    }
    if (t.kind === 'fn') {
      return {
        ...t,
        params: t.params.map((p) => {
          const restore = this.markActiveConstructors(ctx);
          try {
            return { ...p, type: this.resolveTypeInner(p.type, ctx) };
          } finally {
            restore();
          }
        }),
        ret: (() => {
          const restore = this.markActiveConstructors(ctx);
          try {
            return this.resolveTypeInner(t.ret, ctx);
          } finally {
            restore();
          }
        })(),
      };
    }
    if (t.kind === 'record') {
      const restore = this.markActiveConstructors(ctx);
      try {
        return {
          ...t,
          key: this.resolveTypeInner(t.key, ctx),
          value: this.resolveTypeInner(t.value, ctx),
        };
      } finally {
        restore();
      }
    }
    return t;
  }

  captureTypeBindings(): Map<string, TypeNode> | undefined {
    const merged = new Map<string, TypeNode>();
    for (const map of this.typeParamStack) {
      for (const [name, type] of map) merged.set(name, type);
    }
    return merged.size > 0 ? merged : undefined;
  }

  substituteTypeNode(
    t: TypeNode,
    subst: Map<string, TypeNode>,
    seen: Set<string> = new Set(),
  ): TypeNode {
    if (t.kind === 'alias') {
      if (subst.has(t.name)) {
        if (seen.has(t.name)) return t;
        const nextSeen = new Set(seen);
        nextSeen.add(t.name);
        return this.substituteTypeNode(subst.get(t.name)!, subst, nextSeen);
      }
      if (t.args && t.args.length > 0) {
        return {
          ...t,
          args: t.args.map((a) => this.substituteTypeNode(a, subst, new Set(seen))),
        };
      }
      return t;
    }
    if (t.kind === 'array') {
      return { ...t, elem: this.substituteTypeNode(t.elem, subst, new Set(seen)) };
    }
    if (t.kind === 'union') {
      return {
        ...t,
        members: t.members.map((m) => this.substituteTypeNode(m, subst, new Set(seen))),
      };
    }
    if (t.kind === 'object') {
      return {
        ...t,
        fields: t.fields.map((f) => ({
          ...f,
          type: this.substituteTypeNode(f.type, subst, new Set(seen)),
        })),
      };
    }
    if (t.kind === 'fn') {
      return {
        ...t,
        params: t.params.map((p) => ({
          ...p,
          type: this.substituteTypeNode(p.type, subst, new Set(seen)),
        })),
        ret: this.substituteTypeNode(t.ret, subst, new Set(seen)),
      };
    }
    if (t.kind === 'record') {
      return {
        ...t,
        key: this.substituteTypeNode(t.key, subst, new Set(seen)),
        value: this.substituteTypeNode(t.value, subst, new Set(seen)),
      };
    }
    return t;
  }

  typeContainsTypeParam(t: TypeNode, typeParams: Set<string>, seen = new Set<string>()): boolean {
    if (t.kind === 'alias') {
      if (typeParams.has(t.name)) return true;
      if (t.args && t.args.some((a) => this.typeContainsTypeParam(a, typeParams, new Set(seen)))) {
        return true;
      }
      if (seen.has(t.name)) return false;
      const def = this.aliases.get(t.name);
      if (!def) return false;
      const nextSeen = new Set(seen);
      nextSeen.add(t.name);
      let expanded = def.body;
      if (def.params.length > 0) {
        if (!t.args || t.args.length !== def.params.length) return false;
        const subst = new Map<string, TypeNode>();
        def.params.forEach((p, i) => subst.set(p, t.args![i]));
        expanded = this.substituteTypeNode(def.body, subst);
      }
      return this.typeContainsTypeParam(expanded, typeParams, nextSeen);
    }
    if (t.kind === 'array') return this.typeContainsTypeParam(t.elem, typeParams, seen);
    if (t.kind === 'union') {
      return t.members.some((m) => this.typeContainsTypeParam(m, typeParams, new Set(seen)));
    }
    if (t.kind === 'object') {
      return t.fields.some((f) => this.typeContainsTypeParam(f.type, typeParams, new Set(seen)));
    }
    if (t.kind === 'fn') {
      return (
        t.params.some((p) => this.typeContainsTypeParam(p.type, typeParams, new Set(seen))) ||
        this.typeContainsTypeParam(t.ret, typeParams, new Set(seen))
      );
    }
    if (t.kind === 'record') {
      return (
        this.typeContainsTypeParam(t.key, typeParams, new Set(seen)) ||
        this.typeContainsTypeParam(t.value, typeParams, new Set(seen))
      );
    }
    return false;
  }

  inferPatternMatches(pattern: TypeNode, actual: TypeNode, typeParams: Set<string>): boolean {
    if (pattern.kind === 'alias') {
      if (typeParams.has(pattern.name)) return true;
      if (pattern.args && pattern.args.some((a) => this.typeContainsTypeParam(a, typeParams))) {
        // 泛型别名模式先按结构展开，再与实参比较
        try {
          const expanded = this.expandAliasOnce(pattern);
          return this.inferPatternMatches(expanded, actual, typeParams);
        } catch {
          return false;
        }
      }
      const resolved = this.tryResolve(pattern);
      return resolved ? this.inferPatternMatches(resolved, actual, typeParams) : false;
    }
    if (pattern.kind === 'array') {
      let a = actual;
      try {
        a = this.resolveType(actual);
      } catch {
        // keep actual
      }
      return a.kind === 'array' && this.inferPatternMatches(pattern.elem, a.elem, typeParams);
    }
    if (pattern.kind === 'union') {
      return pattern.members.some((m) => this.inferPatternMatches(m, actual, typeParams));
    }
    return this.isAssignable(actual, pattern);
  }

  inferTypeParams(
    pattern: TypeNode,
    actual: TypeNode,
    typeParams: Set<string>,
    subst: Map<string, TypeNode>,
  ): void {
    let p = pattern;
    if (p.kind === 'alias') {
      if (typeParams.has(p.name)) {
        if (!subst.has(p.name)) {
          let resolvedActual = actual;
          try {
            resolvedActual = this.resolveType(actual);
          } catch {
            // keep actual
          }
          subst.set(p.name, resolvedActual);
        }
        return;
      }
      let expanded: TypeNode;
      try {
        expanded = this.expandAliasOnce(p);
      } catch {
        return;
      }
      p = expanded;
    }
    let a = actual;
    try {
      a = this.resolveType(actual);
    } catch {
      // keep actual
    }
    if (p.kind === 'array') {
      if (a.kind === 'array') this.inferTypeParams(p.elem, a.elem, typeParams, subst);
      return;
    }
    if (p.kind === 'union') {
      const hasParam = (m: TypeNode) => this.typeContainsTypeParam(m, typeParams);
      let target: TypeNode | undefined;
      for (const m of p.members) {
        if (hasParam(m) && this.inferPatternMatches(m, a, typeParams)) {
          target = m;
          break;
        }
      }
      if (!target) {
        const onlyParamMember = p.members.find(hasParam);
        const alreadyMatchesFixed = p.members.some((m) => !hasParam(m) && this.isAssignable(a, m));
        if (onlyParamMember && !alreadyMatchesFixed) target = onlyParamMember;
      }
      if (target) this.inferTypeParams(target, a, typeParams, subst);
      return;
    }
    if (p.kind === 'object' && a.kind === 'object') {
      for (const field of p.fields) {
        const af = a.fields.find((f) => f.name === field.name);
        if (af) this.inferTypeParams(field.type, af.type, typeParams, subst);
      }
      return;
    }
    if (p.kind === 'record' && (a.kind === 'record' || a.kind === 'object')) {
      if (a.kind === 'record') {
        this.inferTypeParams(p.key, a.key, typeParams, subst);
        this.inferTypeParams(p.value, a.value, typeParams, subst);
      } else {
        for (const field of a.fields) this.inferTypeParams(p.value, field.type, typeParams, subst);
      }
      return;
    }
    if (p.kind === 'fn' && a.kind === 'fn') {
      const n = Math.min(p.params.length, a.params.length);
      for (let i = 0; i < n; i++) {
        this.inferTypeParams(p.params[i].type, a.params[i].type, typeParams, subst);
      }
      this.inferTypeParams(p.ret, a.ret, typeParams, subst);
    }
  }

  displayType(t: TypeNode, seen: Set<string> = new Set()): string {
    if (t.kind === 'alias') {
      const bound = this.typeParamBinding(t.name);
      if (bound) return this.displayType(bound, seen);
      const def = this.aliases.get(t.name);
      if (!def) return t.name;
      const args = t.args ?? [];
      const key = def.params.length === 0
        ? t.name
        : `${t.name}<${args.map((a) => this.typeKey(a)).join(',')}>`;
      if (seen.has(key)) {
        if (args.length === 0) return t.name;
        return `${t.name}<${args.map((a) => this.displayType(a, new Set(seen))).join(' ')}>`;
      }
      let expanded: TypeNode;
      try {
        expanded = this.expandAliasOnce(t);
      } catch {
        return t.name;
      }
      const nextSeen = new Set(seen);
      nextSeen.add(key);
      return this.displayType(expanded, nextSeen);
    }
    if (t.kind === 'prim') return t.name;
    if (t.kind === 'modifier') {
      return t.values ? `modifier<${t.values.join(' ')}>` : 'modifier';
    }
    if (t.kind === 'literal') {
      if (t.valueType === 'string') return JSON.stringify(t.value);
      if (t.valueType === 'bool') return t.value ? 'true' : 'false';
      return t.raw ?? String(t.value);
    }
    if (t.kind === 'union') {
      return t.members.map((m) => this.displayType(m, new Set(seen))).join('|');
    }
    if (t.kind === 'object') {
      if (t.fields.length === 0) return '{}';
      return `{${t.fields.map((f) => `${f.name}:${this.displayType(f.type, new Set(seen))}`).join(' ')}}`;
    }
    if (t.kind === 'fn') {
      const params = t.params
        .map((p) => {
          const inner = this.displayType(p.type, new Set(seen));
          const wrapped = this.isUnionType(p.type) ? `(${inner})` : inner;
          return `${p.variadic ? '...' : ''}${wrapped}`;
        })
        .join(' ');
      const retInner = this.displayType(t.ret, new Set(seen));
      const retWrapped = this.isUnionType(t.ret) ? `(${retInner})` : retInner;
      return `fn(${params})->${retWrapped}`;
    }
    if (t.kind === 'record') {
      return `Record<${this.displayType(t.key, new Set(seen))} ${this.displayType(t.value, new Set(seen))}>`;
    }
    const inner = this.displayType(t.elem, seen);
    const wrapped = this.isUnionType(t.elem) ? `(${inner})` : inner;
    return t.length === undefined ? `${wrapped}[]` : `${wrapped}[${t.length}]`;
  }

  isUnionType(t: TypeNode, seen: Set<string> = new Set()): boolean {
    if (t.kind === 'union') return true;
    if (t.kind === 'alias') {
      const bound = this.typeParamBinding(t.name);
      if (bound) return this.isUnionType(bound, seen);
      const def = this.aliases.get(t.name);
      if (!def) return false;
      const args = t.args ?? [];
      const key = def.params.length === 0
        ? t.name
        : `${t.name}<${args.map((a) => this.typeKey(a)).join(',')}>`;
      if (seen.has(key)) return false;
      let expanded: TypeNode;
      try {
        expanded = this.expandAliasOnce(t);
      } catch {
        return false;
      }
      const next = new Set(seen);
      next.add(key);
      return this.isUnionType(expanded, next);
    }
    return false;
  }

  isAssignable(from: TypeNode, to: TypeNode): boolean {
    return this.isAssignableInner(from, to, new Set<string>());
  }

  private expandTypeHead(t: TypeNode): TypeNode {
    let cur = t;
    let steps = 0;
    while (cur.kind === 'alias') {
      cur = this.expandAliasOnce(cur);
      steps++;
      if (steps > 128) this.fail('类型别名递归展开过深', t.loc);
    }
    return cur;
  }

  private isAssignableInner(from: TypeNode, to: TypeNode, seenPairs: Set<string>): boolean {
    const pairKey = `${this.typeKey(from)}<:${this.typeKey(to)}`;
    if (seenPairs.has(pairKey)) return true;
    seenPairs.add(pairKey);
    let result = false;
    try {
      result = this.isAssignableExpanded(from, to, seenPairs);
      return result;
    } finally {
      if (!result) seenPairs.delete(pairKey);
    }
  }

  private isAssignableExpanded(from: TypeNode, to: TypeNode, seenPairs: Set<string>): boolean {
    let f: TypeNode;
    let t: TypeNode;
    try {
      f = this.expandTypeHead(from);
      t = this.expandTypeHead(to);
    } catch {
      return false;
    }
    if (t.kind === 'prim' && t.name === 'any') return true;
    if (f.kind === 'prim' && f.name === 'any') return true;
    if (t.kind === 'prim' && t.name === 'void') return true;
    if (f.kind === 'union') {
      return f.members.every((m) => this.isAssignableInner(m, t, seenPairs));
    }
    if (t.kind === 'union') {
      return t.members.some((m) => this.isAssignableInner(f, m, seenPairs));
    }
    if (t.kind === 'literal') {
      return (
        f.kind === 'literal' &&
        f.valueType === t.valueType &&
        Object.is(f.value, t.value)
      );
    }
    if (f.kind === 'literal') {
      if (t.kind === 'prim') return t.name === f.valueType;
      return false;
    }
    if (f.kind === 'modifier' || t.kind === 'modifier') {
      if (f.kind === 'modifier' && t.kind === 'prim' && t.name === 'word') return true;
      if (f.kind === 'modifier' && t.kind === 'modifier') {
        const fromValues = f.values ?? MODIFIER_WORDS;
        const toValues = t.values ?? MODIFIER_WORDS;
        return fromValues.every((value) => toValues.includes(value));
      }
      return false;
    }
    if (f.kind === 'prim' && t.kind === 'prim') return f.name === t.name;
    if (f.kind === 'array' && t.kind === 'array') {
      if (t.length !== undefined) {
        if (f.length === undefined || f.length !== t.length) return false;
      }
      return this.isAssignableInner(f.elem, t.elem, seenPairs);
    }
    if (f.kind === 'fn') {
      if (t.kind === 'prim' && t.name === 'function') return true;
      if (t.kind === 'fn') return this.isFnTypeAssignable(f, t, seenPairs);
      return false;
    }
    if (f.kind === 'record') {
      if (t.kind === 'prim' && t.name === 'object') return true;
      if (t.kind === 'record') {
        return (
          this.isAssignableInner(t.key, f.key, seenPairs) &&
          this.isAssignableInner(f.value, t.value, seenPairs)
        );
      }
      if (t.kind === 'object') {
        const keys = this.extractLiteralObjectKeys(f.key);
        if (!keys) return false;
        for (const targetField of t.fields) {
          if (!keys.includes(targetField.name)) return false;
          if (!this.isAssignableInner(f.value, targetField.type, seenPairs)) return false;
        }
        return true;
      }
      return false;
    }
    if (f.kind === 'object' && t.kind === 'prim' && t.name === 'object') return true;
    if (f.kind === 'object' && t.kind === 'record') {
      for (const field of f.fields) {
        if (!this.objectKeyAllowed(field.name, t.key)) return false;
        if (!this.isAssignableInner(field.type, t.value, seenPairs)) return false;
      }
      return true;
    }
    if (f.kind === 'object' && t.kind === 'object') {
      const sourceFields = new Map(f.fields.map((field) => [field.name, field.type]));
      for (const targetField of t.fields) {
        const sourceType = sourceFields.get(targetField.name);
        if (!sourceType) return false;
        if (!this.isAssignableInner(sourceType, targetField.type, seenPairs)) return false;
      }
      return true;
    }
    return false;
  }

  private isFnTypeAssignable(
    actual: Extract<TypeNode, { kind: 'fn' }>,
    target: Extract<TypeNode, { kind: 'fn' }>,
    seenPairs: Set<string>,
  ): boolean {
    const split = (params: TypeFnParam[]) => {
      const fixed: TypeNode[] = [];
      let variadic: TypeNode | undefined;
      for (const p of params) {
        if (p.variadic) variadic = p.type;
        else fixed.push(p.type);
      }
      return { fixed, variadic };
    };
    const a = split(actual.params);
    const b = split(target.params);
    // target 能接受的调用参数个数范围必须被 actual 覆盖
    if (a.fixed.length > b.fixed.length) return false;
    if (b.variadic && !a.variadic) return false;
    if (!b.variadic && a.variadic) {
      // actual 可变参数可覆盖固定参数数量，只要 required 不超过 b
    } else if (!b.variadic && !a.variadic) {
      if (a.fixed.length !== b.fixed.length) return false;
    }
    for (let i = 0; i < b.fixed.length; i++) {
      const actualParam =
        i < a.fixed.length ? a.fixed[i] : a.variadic;
      if (!actualParam) return false;
      // 参数逆变：目标调用者传入的类型必须能赋给实际函数参数类型
      if (!this.isAssignableInner(b.fixed[i], actualParam, new Set(seenPairs))) return false;
    }
    if (b.variadic) {
      if (!a.variadic) return false;
      if (!this.isAssignableInner(b.variadic, a.variadic, new Set(seenPairs))) return false;
    }
    return this.isAssignableInner(actual.ret, target.ret, new Set(seenPairs));
  }

  private objectKeyAllowed(key: string, keyType: TypeNode, depth = 0): boolean {
    if (depth > 64) return false;
    let t: TypeNode;
    try {
      t = this.expandTypeHead(keyType);
    } catch {
      return false;
    }
    if (t.kind === 'union') return t.members.some((m) => this.objectKeyAllowed(key, m, depth + 1));
    if (t.kind === 'prim') {
      if (t.name === 'any' || t.name === 'string' || t.name === 'word') return true;
      if (t.name === 'number') return /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/.test(key);
      return false;
    }
    if (t.kind === 'literal') {
      if (t.valueType === 'string') return key === t.value;
      if (t.valueType === 'number') return key === String(t.value);
      return false;
    }
    return false;
  }

  private extractLiteralObjectKeys(keyType: TypeNode, depth = 0): string[] | null {
    if (depth > 64) return null;
    let t: TypeNode;
    try {
      t = this.expandTypeHead(keyType);
    } catch {
      return null;
    }
    if (t.kind === 'union') {
      const out: string[] = [];
      for (const m of t.members) {
        const part = this.extractLiteralObjectKeys(m, depth + 1);
        if (!part) return null;
        out.push(...part);
      }
      return [...new Set(out)];
    }
    if (t.kind === 'literal') {
      if (t.valueType === 'string') return [String(t.value)];
      if (t.valueType === 'number') return [String(t.value)];
      return null;
    }
    return null;
  }

  valueType(v: Value): TypeNode {
    switch (v.kind) {
      case 'word':
        return v.modifierType ?? { kind: 'prim', name: 'word' };
      case 'num':
        return { kind: 'prim', name: 'number' };
      case 'str':
        return { kind: 'prim', name: 'string' };
      case 'bool':
        return { kind: 'prim', name: 'bool' };
      case 'null':
        return { kind: 'prim', name: 'null' };
      case 'fn':
      case 'builtin':
        return { kind: 'prim', name: 'function' };
      case 'object':
        return v.type ?? { kind: 'prim', name: 'object' };
      case 'multi':
        return { kind: 'prim', name: 'any' };
      case 'array':
        return { kind: 'array', elem: v.elemType, length: v.fixedLen };
    }
  }

  /** 运行时修改对象字段时同步对象类型节点，供引用它的变量绑定与静态闭包检查使用。 */
  syncRuntimeObjectFieldType(target: Extract<Value, { kind: 'object' }>, key: string, value: Value): void {
    const t = target.type;
    if (!t || t.kind !== 'object') return;
    const fieldType = this.valueType(value);
    const existing = t.fields.find((field) => field.name === key);
    if (existing) existing.type = fieldType;
    else t.fields.push({ name: key, type: fieldType });
  }

  removeRuntimeObjectFieldType(target: Extract<Value, { kind: 'object' }>, key: string): void {
    const t = target.type;
    if (!t || t.kind !== 'object') return;
    const index = t.fields.findIndex((field) => field.name === key);
    if (index >= 0) t.fields.splice(index, 1);
  }

  private valueMatchesLiteral(v: Value, lit: Extract<TypeNode, { kind: 'literal' }>): boolean {
    if (lit.valueType === 'number') return v.kind === 'num' && Object.is(v.value, lit.value);
    if (lit.valueType === 'string') return v.kind === 'str' && v.value === lit.value;
    return v.kind === 'bool' && v.value === lit.value;
  }

  private runtimeFnParamsMatch(
    fn: Extract<Value, { kind: 'fn' }>,
    target: Extract<TypeNode, { kind: 'fn' }>,
    depth = 0,
  ): boolean {
    if (depth > 64) return false;
    if (fn.overloads && fn.overloads.length > 0) {
      return fn.overloads.some((candidate) => this.runtimeFnParamsMatch(candidate, target, depth + 1));
    }
    const targetFixed: TypeNode[] = [];
    let targetVariadic: TypeNode | undefined;
    for (const p of target.params) {
      if (p.variadic) targetVariadic = p.type;
      else targetFixed.push(p.type);
    }
    const actualFixed: TypeNode[] = [];
    let actualVariadic: TypeNode | undefined;
    let requiredCount = 0;
    let pushed = 0;
    if (fn.typeBindings && fn.typeBindings.size > 0) {
      this.typeParamStack.push(fn.typeBindings);
      pushed++;
    }
    try {
      for (const p of fn.params) {
        let pt: TypeNode;
        try {
          pt = this.resolveType(p.type);
        } catch {
          return false;
        }
        if (p.variadic) {
          actualVariadic = pt;
        } else {
          actualFixed.push(pt);
          if (!p.defaultExpr) requiredCount++;
        }
      }
    } finally {
      for (let i = 0; i < pushed; i++) this.typeParamStack.pop();
    }
    if (requiredCount > targetFixed.length) return false;
    if (targetVariadic && !actualVariadic) return false;
    if (!targetVariadic) {
      const maxTarget = targetFixed.length;
      if (actualVariadic) {
        if (requiredCount > maxTarget) return false;
      } else if (actualFixed.length !== maxTarget) {
        return false;
      }
    }
    for (let i = 0; i < targetFixed.length; i++) {
      const actualParam = i < actualFixed.length ? actualFixed[i] : actualVariadic;
      if (!actualParam) return false;
      if (!this.isAssignableInner(targetFixed[i], actualParam, new Set<string>())) return false;
    }
    if (targetVariadic) {
      if (!actualVariadic) return false;
      if (!this.isAssignableInner(targetVariadic, actualVariadic, new Set<string>())) return false;
    }
    return true;
  }

  /** 运行期按类型做递归值域检查（字面量、Record、函数签名、联合）。 */
  valueMatchesType(v: Value, expected: TypeNode, depth = 0): boolean {
    if (depth > 64) return false;
    let t: TypeNode;
    try {
      t = this.expandTypeHead(expected);
    } catch {
      return false;
    }
    if (t.kind === 'prim' && (t.name === 'any' || t.name === 'void')) return true;
    if (t.kind === 'union') {
      return t.members.some((m) => this.valueMatchesType(v, m, depth + 1));
    }
    if (t.kind === 'literal') return this.valueMatchesLiteral(v, t);
    if (t.kind === 'record') {
      if (v.kind !== 'object') return false;
      for (const [key, val] of v.entries) {
        if (!this.objectKeyAllowed(key, t.key)) return false;
        if (!this.valueMatchesType(val, t.value, depth + 1)) return false;
      }
      return true;
    }
    if (t.kind === 'fn') {
      if (v.kind === 'fn') return this.runtimeFnParamsMatch(v, t, depth + 1);
      return false;
    }
    return this.isAssignable(this.valueType(v), t);
  }

  checkValue(
    v: Value,
    expected: TypeNode | undefined,
    node?: SourceLoc,
    context = '',
    hint = '',
  ): Value {
    if (!expected || v.kind === 'multi') {
      if (!expected) return v;
      // multi 作为整体检查时按数组处理
    }
    const parts = [context, hint].filter(Boolean);
    const suffix = parts.length > 0 ? `（${parts.join('；')}）` : '';
    let resolved: TypeNode | null = null;
    try {
      resolved = this.expandTypeHead(expected);
    } catch {
      resolved = null;
    }
    if (resolved) {
      if (resolved.kind === 'literal') {
        if (this.valueMatchesLiteral(v, resolved)) return v;
        this.fail(
          `不能将类型 ${this.displayType(this.valueType(v))} 赋值给 ${this.displayType(expected)}${suffix}`,
          node,
        );
      }
      if (resolved.kind === 'union') {
        if (this.valueMatchesType(v, resolved)) return v;
        this.fail(
          `不能将类型 ${this.displayType(this.valueType(v))} 赋值给 ${this.displayType(expected)}${suffix}`,
          node,
        );
      }
      if (resolved.kind === 'record' && v.kind === 'object') {
        for (const [key, val] of v.entries) {
          if (!this.objectKeyAllowed(key, resolved.key)) {
            this.fail(
              `对象键 ${JSON.stringify(key)} 不符合键类型 ${this.displayType(resolved.key)}${suffix}`,
              node,
            );
          }
          this.checkValue(val, resolved.value, node, context ? `${context}；对象字段 ${key}` : `对象字段 ${key}`);
        }
        return v;
      }
      if (resolved.kind === 'fn' && v.kind === 'fn') {
        if (this.runtimeFnParamsMatch(v, resolved)) return v;
        this.fail(
          `函数签名不匹配：需要 ${this.displayType(expected)}，得到 ${this.displayType(this.valueType(v))}${suffix}`,
          node,
        );
      }
    }
    const tv = this.valueType(v);
    if (!this.valueMatchesType(v, expected)) {
      this.fail(
        `不能将类型 ${this.displayType(tv)} 赋值给 ${this.displayType(expected)}${suffix}`,
        node,
      );
    }
    return v;
  }

  /** 数字字面量在需要 word 的上下文里按其 XCL 词形转换为词。 */
  numLiteralToWord(raw: string, node?: { line?: number; col?: number }): Value {
    const canon = raw.replace(/^\+/, '').replace(/e-(\d+)$/i, 'en$1');
    if (/^[0-6]$/.test(canon) || /^[0-6]e[n]?[0-9]+$/i.test(canon)) {
      return { kind: 'word', name: canon };
    }
    this.fail(`数字字面量 ${raw} 不是有效的 XCL 词`, node);
  }

  coerceLiteral(v: Value, expected: TypeNode | undefined, node?: { line?: number; col?: number }): Value {
    if (!expected) return v;
    let t: TypeNode;
    try {
      t = this.resolveType(expected);
    } catch {
      return v;
    }
    if (t.kind === 'prim' && t.name === 'word' && v.kind === 'num' && v.literal) {
      return this.numLiteralToWord(v.raw, node);
    }
    if (t.kind === 'modifier' && v.kind === 'word' && node && 'kind' in node && (node.kind === 'ident' || node.kind === 'word')) {
      const allowed = t.values ?? MODIFIER_WORDS;
      if (!allowed.includes(v.name)) {
        this.fail(
          `不能将类型 word 赋值给 ${this.displayType(t)}（${v.name} 不是允许的修饰符，可用：${allowed.join(' / ')}）`,
          node,
        );
      }
      return { ...v, modifierType: t };
    }
    return v;
  }

  /* ---------------- 执行 ---------------- */

  executeTopStmt(stmt: Stmt, scope: Scope): void {
    switch (stmt.kind) {
      case 'word':
        this.pushOutput({
          kind: 'word',
          text: stmt.name,
          line: stmt.line,
          col: stmt.col,
          length: stmt.length ?? stmt.name.length,
        });
        return;
      case 'blank':
        this.pushOutput({ kind: 'blank', text: '|', line: stmt.line, col: stmt.col, length: stmt.length ?? 1 });
        return;
      case 'topExpr': {
        // 顶层不管表达式是否显式（$fn()、(unpack($v)) 等），直接调用都保留全部多返回值，
        // 只有真正的单值上下文才取首值。
        if (stmt.expr.kind === 'call') {
          const values = this.evalCallRaw(stmt.expr, scope, undefined);
          for (const v of values) {
            if (v.kind === 'null') continue;
            if (v.kind === 'multi') {
              for (const item of v.items) this.emitValue(item, stmt);
            } else {
              this.emitValue(v, stmt);
            }
          }
        } else if (stmt.expr.kind === 'typedecl') {
          this.evalExpr(stmt.expr, scope, undefined);
        } else {
          const v = this.evalExpr(stmt.expr, scope, undefined);
          for (const item of this.expandValueForEmit(v)) this.emitValue(item, stmt);
        }
        return;
      }
      case 'expr':
        this.evalExpr(stmt.expr, scope, undefined);
        return;
      case 'assign':
        this.executeAssign(stmt, scope);
        return;
      case 'assignTarget':
        this.executeAssignTarget(stmt, scope);
        return;
      case 'block': {
        const child = new Scope(scope);
        this.executeStmts(stmt.body, child);
        return;
      }
    }
  }

  executeStmts(stmts: Stmt[], scope: Scope): void {
    for (const stmt of stmts) {
      switch (stmt.kind) {
        case 'assign':
          this.executeAssign(stmt, scope);
          break;
        case 'assignTarget':
          this.executeAssignTarget(stmt, scope);
          break;
        case 'expr': {
          if (stmt.expr.kind === 'ident') {
            const name = stmt.expr.name;
            const binding = scope.lookup(name);
            const builtinName = binding
              ? (binding.value.kind === 'builtin' ? binding.value.name : null)
              : (BUILTINS.has(name) ? name : null);
            if (builtinName) {
              this.fail(
                `内置函数 ${builtinName} 不能裸写为语句；调用请写成 ${name}(...)，引用函数值请赋值或传参`,
                stmt.expr,
              );
            }
          }
          this.evalExpr(stmt.expr, scope, undefined);
          break;
        }
        case 'block': {
          const child = new Scope(scope);
          this.executeStmts(stmt.body, child);
          break;
        }
        case 'word':
        case 'blank':
        case 'topExpr':
          this.fail('模板输出语句只能出现在顶层', stmt);
      }
    }
  }

  assignExisting(name: string, expr: Expr, existing: Binding, scope: Scope): void {
    const inferredHint = existing.inferred
      ? `变量 ${name} 的类型已由首次赋值推导为 ${this.displayType(existing.type)}；如需改绑为其他类型，请使用遮蔽赋值 ${name}:=...`
      : '';
    const existingResolved = this.resolveType(existing.type);
    // 同一作用域内对通用 function 绑定重复赋 fn 字面量时累积为重载集合；固定函数签名类型不做重载。
    if (
      expr.kind === 'fn' &&
      existing.value.kind === 'fn' &&
      existingResolved.kind === 'prim' &&
      existingResolved.name === 'function'
    ) {
      const incoming = this.evalExpr(expr, scope, existing.type) as FnValue;
      const base = fnOverloadList(existing.value);
      const incomingMeta = this.staticMetaFromRuntimeFn(incoming);
      const incomingKey = this.overloadSignatureKey(incomingMeta);
      const duplicate = base.some(
        (item) => this.overloadSignatureKey(this.staticMetaFromRuntimeFn(item)) === incomingKey,
      );
      if (duplicate) {
        this.fail(
          `函数 ${name} 已存在相同签名的重载：${this.fnSignatureLabel(name, incomingMeta)}`,
          expr,
        );
      }
      const merged: FnValue = { ...existing.value, overloads: [...base, incoming] };
      scope.assign(name, merged, existing.type);
      return;
    }
    const simple =
      expr.kind === 'var' ||
      expr.kind === 'ident' ||
      expr.kind === 'num' ||
      expr.kind === 'str' ||
      expr.kind === 'bool' ||
      expr.kind === 'null' ||
      expr.kind === 'word' ||
      (expr.kind === 'array' && existingResolved.kind !== 'array');
    let value = this.evalExpr(expr, scope, simple ? undefined : existing.type);
    value = this.coerceLiteral(value, existing.type, expr);
    this.checkValue(value, existing.type, expr, `变量 ${name}`, inferredHint);
    scope.assign(name, value, existing.type);
  }

  executeAssign(stmt: Extract<Stmt, { kind: 'assign' }>, scope: Scope): void {
    if (stmt.op === 'decl') {
      const typeAnn = stmt.typeAnn!;
      // 提前验证类型别名存在
      const resolved = this.resolveType(typeAnn);
      let value: Value = NULL_VALUE;
      const valueNode = stmt.expr ?? stmt;
      if (stmt.expr) {
        value = this.evalExpr(stmt.expr, scope, typeAnn);
        value = this.coerceLiteral(value, typeAnn, stmt.expr);
        this.checkValue(value, typeAnn, valueNode, `变量 ${stmt.name}`);
      } else if (!(resolved.kind === 'prim' && (resolved.name === 'any' || resolved.name === 'null'))) {
        this.checkValue(value, typeAnn, valueNode, `变量 ${stmt.name}`);
      }
      scope.declare(stmt.name, value, typeAnn, false);
      return;
    }
    if (stmt.op === ':=') {
      if (stmt.typeAnn) {
        // name:Type:=expr：在当前作用域声明带类型的遮蔽绑定，严格按 Type 检查/转换字面量。
        const typeAnn = stmt.typeAnn;
        this.resolveType(typeAnn);
        let value = this.evalExpr(stmt.expr!, scope, typeAnn);
        value = this.coerceLiteral(value, typeAnn, stmt.expr);
        this.checkValue(value, typeAnn, stmt.expr, `变量 ${stmt.name}`);
        scope.declare(stmt.name, value, typeAnn, false);
        return;
      }
      // := 在当前作用域声明新绑定（可遮蔽外层同名变量），并从右侧值重新推导类型。
      const value = this.evalExpr(stmt.expr!, scope, undefined);
      scope.declare(stmt.name, value, this.valueType(value), true);
      return;
    }
    // '=' 更新最近作用域里的同名变量；不存在则在当前作用域声明。
    // 已有绑定的类型保持不变（包括无类型首次赋值推导出的类型）；改类型请用 := 遮蔽。
    const existing = scope.lookup(stmt.name);
    if (existing) {
      this.assignExisting(stmt.name, stmt.expr!, existing, scope);
    } else {
      const value = this.evalExpr(stmt.expr!, scope, undefined);
      scope.declare(stmt.name, value, this.valueType(value), true);
    }
  }

  executeAssignTarget(stmt: Extract<Stmt, { kind: 'assignTarget' }>, scope: Scope): void {
    const target = stmt.target;
    if (target.kind === 'ident') {
      // 这里的 ident 等价于对变量的赋值
      const existing = scope.lookup(target.name);
      if (existing) {
        this.assignExisting(target.name, stmt.expr, existing, scope);
      } else {
        const value = this.evalExpr(stmt.expr, scope, undefined);
        scope.declare(target.name, value, this.valueType(value), true);
      }
      return;
    }
    if (target.kind !== 'index') {
      this.fail('赋值左侧必须是变量或下标', stmt);
    }
    const container = this.evalExpr(target.target, scope, undefined);
    if (container.kind === 'object') {
      const keyVal = this.evalExpr(target.index, scope, undefined);
      const key = this.toObjectKey(keyVal, target.index);
      const value = this.evalExpr(stmt.expr, scope, undefined);
      container.entries.set(key, value);
      this.syncRuntimeObjectFieldType(container, key, value);
      return;
    }
    if (container.kind !== 'array') {
      this.fail(`不能对类型 ${this.displayType(this.valueType(container))} 使用下标赋值`, target);
    }
    const idxVal = this.evalExpr(target.index, scope, undefined);
    const idx = this.toIndex(idxVal, target.index);
    if (typeof idx === 'string') {
      this.fail('数组下标必须是数字', target.index);
    }
    let value = this.evalExpr(stmt.expr, scope, container.elemType);
    value = this.coerceLiteral(value, container.elemType, stmt.expr);
    this.checkValue(value, container.elemType, stmt.expr, '数组元素');
    if (idx < 0) this.fail('数组下标不能为负数', target.index);
    if (idx > container.items.length) {
      this.fail(`数组下标越界：${idx} > 长度 ${container.items.length}`, target.index);
    }
    if (idx === container.items.length) container.items.push(value);
    else container.items[idx] = value;
  }

  /* ---------------- 表达式求值 ---------------- */

  evalExpr(expr: Expr, scope: Scope, expected: TypeNode | undefined): Value {
    let value: Value;
    let variableRef: { binding: Binding; name: string; node: SourceLoc } | undefined;
    switch (expr.kind) {
      case 'num': {
        // 需要 word 时按 XCL 词形保留（如 6 / 1e1）
        if (expected) {
          let t: TypeNode | null = null;
          try {
            t = this.resolveType(expected);
          } catch {
            t = null;
          }
          if (t && t.kind === 'prim' && t.name === 'word') {
            value = this.numLiteralToWord(expr.raw, expr);
            break;
          }
        }
        value = { kind: 'num', value: expr.value, raw: expr.raw, literal: true };
        break;
      }
      case 'str':
        value = { kind: 'str', value: expr.value };
        break;
      case 'bool':
        value = { kind: 'bool', value: expr.value };
        break;
      case 'null':
        value = NULL_VALUE;
        break;
      case 'word':
        value = { kind: 'word', name: expr.name };
        break;
      case 'ident': {
        // 裸标识符在值位置始终是 XCL 词字面量（内建函数名除外）；读取变量必须写 $name。
        // 正常输出时不打扰；若后续因此触发类型报错，会在错误消息里提示可能漏写 $。
        const binding = scope.lookup(expr.name);
        if (binding && !BUILTINS.has(expr.name)) {
          this.missingDollarIdents.add(expr);
        }
        if (BUILTINS.has(expr.name) && !this.bareBuiltinIsWord(expr.name, expected)) {
          // 内建函数是一等函数值：既可以 return(...) 直接调用，也可以 r=return / r(x)。
          // 其余内建名（尤其与 XCL 词冲突的 eq 等）在值位置默认作为词字面量；
          // 需要函数值时可用 function 类型期望（参数/声明）或直接调用语法。
          value = { kind: 'builtin', name: expr.name };
        } else {
          value = { kind: 'word', name: expr.name };
        }
        break;
      }
      case 'var': {
        const binding = scope.lookup(expr.name);
        if (!binding) this.fail(`未定义的变量：${expr.name}`, expr);
        value = binding.value;
        variableRef = { binding, name: expr.name, node: expr };
        break;
      }
      case 'array': {
        const expArray = expected ? this.tryResolve(expected) : null;
        if (expArray && expArray.kind === 'array') {
          const elemType = expArray.elem;
          const items: Value[] = [];
          for (const el of expr.elements) {
            const rawValues = this.evalArgRawValues(el, scope, elemType);
            for (const raw of rawValues) {
              let v = this.coerceLiteral(raw, elemType, el);
              this.checkValue(v, elemType, el, '数组元素');
              items.push(v);
            }
          }
          if (expArray.length !== undefined && items.length !== expArray.length) {
            this.fail(`数组长度应为 ${expArray.length}，得到 ${items.length}`, expr);
          }
          value = {
            kind: 'array',
            items,
            elemType,
            fixedLen: expArray.length,
          };
        } else {
          const items: Value[] = [];
          for (const el of expr.elements) {
            items.push(...this.evalArgRawValues(el, scope, undefined));
          }
          let elemType: TypeNode = { kind: 'prim', name: 'any' };
          if (items.length > 0) {
            const firstType = this.valueType(items[0]);
            if (items.every((it) => this.isAssignable(this.valueType(it), firstType))) {
              elemType = firstType;
            }
          }
          value = { kind: 'array', items, elemType };
        }
        break;
      }
      case 'object': {
        const expResolved = expected ? this.tryResolve(expected) : null;
        let expectedObj: Extract<TypeNode, { kind: 'object' }> | undefined;
        let expectedRecord: Extract<TypeNode, { kind: 'record' }> | undefined;
        if (expResolved && expResolved.kind === 'object') {
          expectedObj = expResolved;
        } else if (expResolved && expResolved.kind === 'record') {
          expectedRecord = expResolved;
        } else if (expResolved && expResolved.kind === 'union') {
          const resolvedMembers = expResolved.members.map((m) => this.tryResolve(m)).filter((m): m is TypeNode => !!m);
          const objectMembers = resolvedMembers.filter(
            (m): m is Extract<TypeNode, { kind: 'object' }> => m.kind === 'object',
          );
          if (objectMembers.length === 1) expectedObj = objectMembers[0];
          const recordMembers = resolvedMembers.filter(
            (m): m is Extract<TypeNode, { kind: 'record' }> => m.kind === 'record',
          );
          if (recordMembers.length === 1) expectedRecord = recordMembers[0];
        }
        const expectedFields = expectedObj
          ? new Map(expectedObj.fields.map((field) => [field.name, field.type]))
          : undefined;
        const entries = new Map<string, Value>();
        for (const entry of expr.entries) {
          if (expectedRecord && !this.objectKeyAllowed(entry.key, expectedRecord.key)) {
            this.fail(
              `对象键 ${JSON.stringify(entry.key)} 不符合键类型 ${this.displayType(expectedRecord.key)}`,
              expr,
            );
          }
          const fieldType = expectedFields?.get(entry.key) ?? expectedRecord?.value;
          let fieldValue: Value;
          try {
            fieldValue = this.evalExpr(entry.value, scope, fieldType);
            if (fieldType) {
              fieldValue = this.coerceLiteral(fieldValue, fieldType, entry.value);
              this.checkValue(fieldValue, fieldType, entry.value, `对象字段 ${entry.key}`);
            }
          } catch (e) {
            if (
              e instanceof CompileError &&
              e.message.startsWith('不能将类型') &&
              !e.message.includes(`对象字段 ${entry.key}`)
            ) {
              throw new CompileError(
                `${e.message}（对象字段 ${entry.key}）`,
                e.line,
                e.col,
                e.length,
                e.file,
              );
            }
            throw e;
          }
          entries.set(entry.key, fieldValue);
        }
        if (expectedObj) {
          for (const field of expectedObj.fields) {
            if (!entries.has(field.name)) {
              this.fail(`对象缺少字段 ${field.name}（需要类型 ${this.displayType(expectedObj)}）`, expr);
            }
          }
        }
        value = {
          kind: 'object',
          entries,
          type: expectedRecord ?? expectedObj ?? this.inferObjectType(entries),
        };
        break;
      }
      case 'index': {
        const target = this.evalExpr(expr.target, scope, undefined);
        const index = this.evalExpr(expr.index, scope, undefined);
        if (target.kind === 'array') {
          if (index.kind === 'array') {
            // 实验性标准：暂不把数组当作多键下标，返回 null（避免意外扩散成多值语义）
            value = NULL_VALUE;
          } else {
            const idx = this.toIndex(index, expr.index);
            value = this.getAtIndex(target, idx);
          }
        } else if (target.kind === 'str') {
          if (index.kind === 'array') {
            value = NULL_VALUE;
          } else {
            const idx = this.toIndex(index, expr.index);
            value = this.getStringAtIndex(target, idx);
          }
        } else if (target.kind === 'object') {
          if (index.kind === 'array') {
            value = NULL_VALUE;
          } else {
            const key = this.toObjectKey(index, expr.index);
            value = target.entries.has(key) ? target.entries.get(key)! : NULL_VALUE;
          }
        } else {
          this.fail(`类型 ${this.displayType(this.valueType(target))} 不支持下标访问`, expr);
        }
        break;
      }
      case 'call': {
        const raw = this.evalCallRaw(expr, scope, expected);
        value = this.singleResultValue(raw);
        break;
      }
      case 'fn': {
        let expectedFnType: TypeNode | undefined;
        if (expected) {
          const eff = this.tryResolve(expected);
          if (eff && eff.kind === 'fn') expectedFnType = eff;
          else if (eff && eff.kind === 'union') {
            const fns = eff.members
              .map((m) => this.tryResolve(m))
              .filter((m): m is Extract<TypeNode, { kind: 'fn' }> => !!m && m.kind === 'fn');
            if (fns.length === 1) expectedFnType = fns[0];
          }
        }
        value = {
          kind: 'fn',
          params: expr.params,
          typeParams: expr.typeParams,
          body: expr.body,
          closure: scope,
          sourcePath: this.currentFile ?? undefined,
          typeBindings: this.captureTypeBindings(),
          exprNode: expr,
        };
        if (!this.staticCheckedFns.has(expr)) {
          this.functionRecords.push({
            expr,
            closure: scope,
            sourcePath: this.currentFile ?? null,
            typeBindings: this.captureTypeBindings(),
            expectedFnType,
          });
        }
        break;
      }
      case 'typedecl':
        this.registerTypeAlias(expr);
        value = NULL_VALUE;
        break;
    }

    if (expr.kind === 'call' || expr.kind === 'index' || expr.kind === 'ident' || expr.kind === 'var') {
      value = this.coerceLiteral(value, expected, expr);
    }
    if (variableRef && expected) {
      this.checkStaticBindingType(variableRef.binding, variableRef.name, expected, variableRef.node);
    }
    if (expected && value.kind !== 'multi') {
      this.checkValue(value, expected, expr);
    }
    return value;
  }

  checkStaticBindingType(binding: Binding, name: string, expected: TypeNode, node: SourceLoc): void {
    const effective = binding.narrowed ?? binding.type;
    let effResolved: TypeNode;
    let expResolved: TypeNode;
    try {
      effResolved = this.resolveType(effective);
      expResolved = this.resolveType(expected);
    } catch {
      return;
    }
    if (binding.value.kind === 'fn') {
      let singleFn: Extract<TypeNode, { kind: 'fn' }> | null = null;
      if (expResolved.kind === 'fn') singleFn = expResolved;
      else if (expResolved.kind === 'union') {
        const fns = expResolved.members
          .map((m) => this.tryResolve(m))
          .filter((m): m is Extract<TypeNode, { kind: 'fn' }> => !!m && m.kind === 'fn');
        if (fns.length === 1) singleFn = fns[0];
      }
      const matchedFn = singleFn
        ? fnOverloadList(binding.value).find((item) => this.runtimeFnParamsMatch(item, singleFn))
        : null;
      if (singleFn && matchedFn) {
        if (matchedFn.exprNode) {
          const prevFile = this.currentFile;
          const beforeErrors = this.diagnostics.filter((d) => d.severity === 'error').length;
          this.currentFile = matchedFn.sourcePath ?? this.currentFile;
          try {
            const staticEnv = this.staticMakeEnv(null, matchedFn.closure);
            this.staticCheckFunction(
              matchedFn.exprNode,
              staticEnv,
              matchedFn.sourcePath ?? null,
              matchedFn.typeBindings,
              matchedFn.exprNode,
              singleFn,
            );
          } finally {
            this.currentFile = prevFile;
          }
          if (this.diagnostics.filter((d) => d.severity === 'error').length > beforeErrors) {
            throw new ReportedCompileError(
              '函数签名返回值不匹配',
              node.line ?? 1,
              node.col ?? 1,
              node.length ?? 1,
              this.currentFile ?? undefined,
              'static',
            );
          }
        }
        return;
      }
    }
    if (!this.isAssignable(effResolved, expResolved)) {
      const hint = this.isUnionType(effResolved) ? '；可先用 typeof(...) 配合 if 收窄类型' : '';
      this.fail(
        `不能将类型 ${this.displayType(effResolved)} 赋值给 ${this.displayType(expected)}（变量 ${name}${hint}）`,
        node,
      );
    }
  }

  /* ---------------- 自动类型收窄 ---------------- */

  mergeNarrowMaps(a: Map<string, TypeNode>, b: Map<string, TypeNode>): Map<string, TypeNode> {
    const out = new Map(a);
    for (const [name, typeB] of b) {
      if (out.has(name)) {
        out.set(name, this.intersectNarrowTypes(out.get(name)!, typeB));
      } else {
        out.set(name, typeB);
      }
    }
    return out;
  }

  intersectNarrowTypes(a: TypeNode, b: TypeNode): TypeNode {
    if (this.isAssignable(a, b)) return a;
    if (this.isAssignable(b, a)) return b;
    const membersOf = (t: TypeNode): TypeNode[] => {
      const r = this.tryResolve(t);
      if (!r) return [t];
      return r.kind === 'union' ? r.members.flatMap(membersOf) : [r];
    };
    const kept = membersOf(a).filter((m) => this.isAssignable(m, b));
    if (kept.length === 0) return b;
    return kept.length === 1 ? kept[0] : { kind: 'union', members: kept };
  }

  combineNarrowTypes(types: TypeNode[]): TypeNode {
    if (types.length === 1) return types[0];
    return { kind: 'union', members: types };
  }

  categoryMatchesType(t: TypeNode, category: string): boolean {
    const r = this.tryResolve(t);
    if (!r) return false;
    if (r.kind === 'union') return r.members.some((m) => this.categoryMatchesType(m, category));
    if (r.kind === 'array') return category === 'array';
    if (r.kind === 'object') return category === 'object';
    if (r.kind === 'record') return category === 'object';
    if (r.kind === 'fn') return category === 'function';
    if (r.kind === 'literal') return category === r.valueType;
    if (r.kind === 'prim') {
      if (r.name === 'any') return true;
      return r.name === category;
    }
    return false;
  }

  categoryType(category: string): TypeNode | null {
    if (category === 'array') return { kind: 'array', elem: { kind: 'prim', name: 'any' } };
    if (PRIMITIVES.has(category) && category !== 'any' && category !== 'void') {
      return { kind: 'prim', name: category as PrimitiveName };
    }
    return null;
  }

  narrowByCategory(current: TypeNode, category: string, wantMatch: boolean): TypeNode | null {
    const r = this.tryResolve(current);
    if (!r) return null;
    if (r.kind === 'union') {
      const kept = r.members.filter((m) => this.categoryMatchesType(m, category) === wantMatch);
      if (kept.length === 0) return null;
      return this.combineNarrowTypes(kept);
    }
    if (r.kind === 'prim' && r.name === 'any') {
      if (!wantMatch) return { kind: 'prim', name: 'any' };
      return this.categoryType(category);
    }
    const matches = this.categoryMatchesType(r, category);
    return matches === wantMatch ? r : null;
  }

  narrowByNull(current: TypeNode, wantNull: boolean): TypeNode | null {
    const r = this.tryResolve(current);
    if (!r) return null;
    if (r.kind === 'union') {
      const kept = r.members.filter((m) => {
        const mr = this.tryResolve(m);
        const isNull = !!mr && mr.kind === 'prim' && mr.name === 'null';
        return isNull === wantNull;
      });
      if (kept.length === 0) return null;
      return this.combineNarrowTypes(kept);
    }
    if (r.kind === 'prim' && r.name === 'any') {
      return wantNull ? { kind: 'prim', name: 'null' } : { kind: 'prim', name: 'any' };
    }
    const isNull = r.kind === 'prim' && r.name === 'null';
    return isNull === wantNull ? r : null;
  }

  conditionVarName(expr: Expr, scope: Scope): string | null {
    if (expr.kind === 'var') return expr.name;
    if (expr.kind === 'ident' && scope.lookup(expr.name)) return expr.name;
    return null;
  }

  typeofVarName(expr: Expr, scope: Scope): string | null {
    if (
      expr.kind === 'call' &&
      expr.callee.kind === 'ident' &&
      expr.callee.name === 'typeof' &&
      expr.args.length === 1
    ) {
      return this.conditionVarName(expr.args[0], scope);
    }
    return null;
  }

  analyzeEqualityNarrowing(a: Expr, b: Expr, scope: Scope): { then: Map<string, TypeNode>; else: Map<string, TypeNode> } | null {
    const makeMaps = (name: string, thenType: TypeNode | null, elseType: TypeNode | null) => {
      const thenMap = new Map<string, TypeNode>();
      const elseMap = new Map<string, TypeNode>();
      if (thenType) thenMap.set(name, thenType);
      if (elseType) elseMap.set(name, elseType);
      return { then: thenMap, else: elseMap };
    };

    let typeofVar = this.typeofVarName(a, scope);
    let other = b;
    if (!typeofVar) {
      typeofVar = this.typeofVarName(b, scope);
      other = a;
    }
    if (typeofVar && other.kind === 'str') {
      const category = other.value;
      if (category !== 'multi') {
        const binding = scope.lookup(typeofVar);
        if (!binding) return null;
        const current = binding.narrowed ?? binding.type;
        const thenType = this.narrowByCategory(current, category, true);
        const elseType = this.narrowByCategory(current, category, false);
        // 条件分支若实际不可能成立，运行期不会走该分支；保留 null 即可不额外收窄。
        return makeMaps(typeofVar, thenType, elseType);
      }
    }

    let varName = this.conditionVarName(a, scope);
    other = b;
    if (!varName) {
      varName = this.conditionVarName(b, scope);
      other = a;
    }
    if (varName && other.kind === 'null') {
      const binding = scope.lookup(varName);
      if (!binding) return null;
      const current = binding.narrowed ?? binding.type;
      const thenType = this.narrowByNull(current, true);
      const elseType = this.narrowByNull(current, false);
      return makeMaps(varName, thenType, elseType);
    }
    return null;
  }

  analyzeNarrowing(expr: Expr, scope: Scope): { then: Map<string, TypeNode>; else: Map<string, TypeNode> } {
    const empty = () => ({ then: new Map<string, TypeNode>(), else: new Map<string, TypeNode>() });
    if (expr.kind !== 'call' || expr.callee.kind !== 'ident') return empty();
    const name = expr.callee.name;
    const args = expr.args;
    try {
      if (name === 'not' && args.length === 1) {
        const inner = this.analyzeNarrowing(args[0], scope);
        return { then: inner.else, else: inner.then };
      }
      if (name === 'and' && args.length >= 1) {
        let narrowed = new Map<string, TypeNode>();
        for (const arg of args) {
          const r = this.analyzeNarrowing(arg, scope);
          narrowed = this.mergeNarrowMaps(narrowed, r.then);
        }
        return { then: narrowed, else: new Map() };
      }
      if (name === 'or' && args.length >= 1) {
        let narrowed = new Map<string, TypeNode>();
        for (const arg of args) {
          const r = this.analyzeNarrowing(arg, scope);
          narrowed = this.mergeNarrowMaps(narrowed, r.else);
        }
        return { then: new Map(), else: narrowed };
      }
      if ((name === 'eq' || name === 'ne') && args.length === 2) {
        const res = this.analyzeEqualityNarrowing(args[0], args[1], scope);
        if (!res) return empty();
        return name === 'ne' ? { then: res.else, else: res.then } : res;
      }
    } catch {
      return empty();
    }
    return empty();
  }

  withNarrowing<T>(scope: Scope, narrow: Map<string, TypeNode>, callback: () => T): T {
    const saved: { binding: Binding; previous: TypeNode | undefined }[] = [];
    for (const [name, type] of narrow) {
      const binding = scope.lookup(name);
      if (!binding) continue;
      saved.push({ binding, previous: binding.narrowed });
      binding.narrowed = type;
    }
    try {
      return callback();
    } finally {
      for (const entry of saved) entry.binding.narrowed = entry.previous;
    }
  }

  tryResolve(t: TypeNode): TypeNode | null {
    try {
      return this.resolveType(t);
    } catch {
      return null;
    }
  }

  inferObjectType(entries: Map<string, Value>): TypeNode {
    return {
      kind: 'object',
      fields: [...entries.entries()].map(([name, value]) => ({
        name,
        type: this.valueType(value),
      })),
    };
  }

  flattenMultiValues(values: Value[]): Value[] {
    const out: Value[] = [];
    for (const value of values) {
      if (value.kind === 'multi') out.push(...value.items);
      else out.push(value);
    }
    return out;
  }

  /** 单值上下文：多返回值不自动打包成数组，只取第一个值；无返回值等价 null。 */
  singleResultValue(values: Value[]): Value {
    for (const value of values) {
      if (value.kind === 'multi') {
        if (value.items.length > 0) return value.items[0];
        continue;
      }
      return value;
    }
    return NULL_VALUE;
  }

  /** 求值一个函数实参，保留直接调用函数的全部多返回值（用于调用实参展开）。 */
  evalArgRawValues(expr: Expr, scope: Scope, expected?: TypeNode): Value[] {
    if (expr.kind === 'call') {
      return this.flattenMultiValues(this.evalCallRaw(expr, scope, expected));
    }
    const value = this.evalExpr(expr, scope, expected);
    if (value.kind === 'multi') return value.items.slice();
    return [value];
  }
  /**
   * 求值 XCL 结构函数（lr/ud/.../exp 等）的操作数或修饰符。
   * XCL 是 EXCL 的超集：在 XCL 结构函数参数里，裸写的词如 eq/over/line 等
   * 即使与 EXCL 内建函数重名，也必须按 XCL 词字面量处理，否则原本合法的
   * XCL 结构（例如 lr(ud(person remain eq) solidness)）会被误当成函数值。
   */
  private expectedPrefersWord(expected: TypeNode | undefined): boolean {
    if (!expected) return false;
    const t = this.tryResolve(expected);
    if (!t) return false;
    if (t.kind === 'modifier') return true;
    if (t.kind === 'prim') return t.name === 'word';
    if (t.kind === 'union') return t.members.some((m) => {
      const r = this.tryResolve(m);
      return !!r && (r.kind === 'modifier' || (r.kind === 'prim' && r.name === 'word'));
    });
    return false;
  }

  private expectedIsFunction(expected: TypeNode | undefined): boolean {
    if (!expected) return false;
    const t = this.tryResolve(expected);
    if (!t) return false;
    if (t.kind === 'fn') return true;
    if (t.kind === 'prim') return t.name === 'function';
    if (t.kind === 'union') {
      const members = t.members.map((m) => this.tryResolve(m)).filter((m): m is TypeNode => !!m);
      return members.some((m) => m.kind === 'fn' || (m.kind === 'prim' && m.name === 'function')) &&
        !members.some((m) => m.kind === 'prim' && m.name === 'word');
    }
    return false;
  }

  private bareBuiltinIsWord(name: string, expected: TypeNode | undefined): boolean {
    if (this.expectedPrefersWord(expected)) return true;
    if (this.expectedIsFunction(expected)) return false;
    return !FUNCTION_FIRST_BUILTINS.has(name);
  }

  private isStaticXclWordish(info: StaticValue, expr: Expr): boolean {
    if (expr.kind === 'num' || expr.kind === 'word' || info.literalWord !== undefined) return true;
    const t = this.tryResolve(info.type);
    if (!t) return false;
    if (t.kind === 'modifier') return true;
    if (t.kind === 'prim') return t.name === 'word';
    return false;
  }

  private isStaticXclOrCall(call: Extract<Expr, { kind: 'call' }>, argInfos: StaticValue[]): boolean {
    if (call.args.length < 2 || call.args.length > 3) return false;
    if (!this.isStaticXclWordish(argInfos[0], call.args[0])) return false;
    if (!this.isStaticXclWordish(argInfos[1], call.args[1])) return false;
    if (call.args.length === 3 && !this.isStaticXclWordish(argInfos[2], call.args[2])) return false;
    return true;
  }

  private isRuntimeXclWordish(expr: Expr, scope: Scope): boolean {
    if (expr.kind === 'num' || expr.kind === 'word' || expr.kind === 'ident') return true;
    if (expr.kind === 'var') {
      const binding = scope.lookup(expr.name);
      if (!binding) return false;
      const t = this.tryResolve(binding.narrowed ?? binding.type);
      if (!t) return false;
      if (t.kind === 'modifier') return true;
      return t.kind === 'prim' && t.name === 'word';
    }
    if (expr.kind === 'call' && expr.callee.kind === 'ident') {
      const n = expr.callee.name;
      return n === 'line' || n === 'exp' || n === 'toWord' || (BIN_OPS.has(n) && n !== 'or') || UN_OPS.has(n);
    }
    return false;
  }

  private isRuntimeXclOrCall(call: Extract<Expr, { kind: 'call' }>, scope: Scope): boolean {
    if (call.args.length < 2 || call.args.length > 3) return false;
    if (!this.isRuntimeXclWordish(call.args[0], scope)) return false;
    if (!this.isRuntimeXclWordish(call.args[1], scope)) return false;
    if (call.args.length === 3 && !this.isRuntimeXclWordish(call.args[2], scope)) return false;
    return true;
  }

  evalXclStructuralArg(expr: Expr, scope: Scope): Value[] {
    if (expr.kind === 'ident' && BUILTINS.has(expr.name)) {
      return [{ kind: 'word', name: expr.name }];
    }
    return this.evalArgRawValues(expr, scope, undefined);
  }


  collapseValues(values: Value[]): Value {
    if (values.length === 0) return NULL_VALUE;
    if (values.length === 1) return values[0];
    let elemType: TypeNode = { kind: 'prim', name: 'any' };
    if (values.every((v) => this.isAssignable(this.valueType(v), this.valueType(values[0])))) {
      elemType = this.valueType(values[0]);
    }
    return { kind: 'array', items: values, elemType };
  }

  toIndex(v: Value, node?: { line?: number; col?: number }): number | string {
    if (v.kind === 'num') {
      if (!Number.isInteger(v.value)) this.fail(`下标必须是整数，得到 ${v.value}`, node);
      return v.value;
    }
    if (v.kind === 'str') {
      const n = Number(v.value);
      if (Number.isInteger(n)) return n;
    }
    if (v.kind === 'word') {
      const n = Number(v.name);
      if (Number.isInteger(n)) return n;
    }
    this.fail(`下标类型错误：需要 number，得到 ${this.displayType(this.valueType(v))}`, node);
  }

  toObjectKey(v: Value, node?: { line?: number; col?: number }): string {
    if (v.kind === 'str') return v.value;
    if (v.kind === 'word') return v.name;
    if (v.kind === 'num') {
      if (Number.isInteger(v.value)) return String(v.value);
      this.fail(`对象键需要 string、word 或整数，得到 ${v.value}`, node);
    }
    this.fail(`对象键需要 string、word 或整数，得到类型 ${this.displayType(this.valueType(v))}`, node);
  }

  getAtIndex(arr: Extract<Value, { kind: 'array' }>, idx: number | string): Value {
    if (typeof idx !== 'number') return NULL_VALUE;
    if (idx < 0 || idx >= arr.items.length) return NULL_VALUE;
    return arr.items[idx];
  }

  getStringAtIndex(s: Extract<Value, { kind: 'str' }>, idx: number | string): Value {
    if (typeof idx !== 'number') return NULL_VALUE;
    const chars = [...s.value];
    if (idx < 0 || idx >= chars.length) return NULL_VALUE;
    return { kind: 'str', value: chars[idx] };
  }

  /* ---------------- 函数调用 ---------------- */

  evalCallRaw(call: Extract<Expr, { kind: 'call' }>, scope: Scope, expected: TypeNode | undefined): Value[] {
    // 确定被调用者
    if (call.callee.kind === 'ident') {
      const name = call.callee.name;
      const binding = scope.lookup(name);
      if (binding) {
        if (binding.value.kind === 'fn') {
          return this.callUserFunctionWithHints(binding.value, call, scope);
        }
        if (binding.value.kind === 'builtin') {
          if (call.typeArgs && binding.value.name !== 'cast' && binding.value.name !== 'isAssignable') {
            this.fail(`内置函数 ${binding.value.name} 不接受类型参数`, call.callee);
          }
          return this.evalBuiltinRaw(binding.value.name, call, scope, expected);
        }
        this.fail(`类型 ${this.displayType(this.valueType(binding.value))} 不可调用`, call.callee);
      }
      if (BUILTINS.has(name)) {
        if (call.typeArgs && name !== 'cast' && name !== 'isAssignable') {
          this.fail(`内置函数 ${name} 不接受类型参数`, call.callee);
        }
        return this.evalBuiltinRaw(name, call, scope, expected);
      }
      // 特殊：fn(...) 已由 parser 作为 callee 节点处理，不会走到这里
      this.fail(`未定义的函数：${name}`, call.callee);
    }
    const calleeValue = this.evalExpr(call.callee, scope, undefined);
    if (calleeValue.kind === 'fn') {
      return this.callUserFunctionWithHints(calleeValue, call, scope);
    }
    if (calleeValue.kind === 'builtin') {
      if (call.typeArgs && calleeValue.name !== 'cast' && calleeValue.name !== 'isAssignable') {
        this.fail(`内置函数 ${calleeValue.name} 不接受类型参数`, call.callee);
      }
      return this.evalBuiltinRaw(calleeValue.name, call, scope, expected);
    }
    this.fail(`类型 ${this.displayType(this.valueType(calleeValue))} 不可调用`, call.callee);
  }

  staticExprType(expr: Expr, scope: Scope, value: Value): TypeNode {
    if (expr.kind === 'var') {
      const binding = scope.lookup(expr.name);
      if (binding) {
        const resolved = this.tryResolve(binding.narrowed ?? binding.type);
        if (resolved) return resolved;
      }
    }
    return this.valueType(value);
  }

  paramTypeAtSlot(params: Param[], variadicIndex: number, slot: number): TypeNode | undefined {
    if (variadicIndex >= 0 && slot >= variadicIndex) return params[variadicIndex].type;
    if (slot >= 0 && slot < params.length) return params[slot].type;
    return undefined;
  }

  runtimeNumberLiteralWord(v: Value): string | null {
    if (v.kind !== 'num' || !v.literal) return null;
    const canon = v.raw.replace(/^\+/, '').replace(/e-(\d+)$/i, 'en$1');
    if (/^[0-6]$/.test(canon) || /^[0-6]e[n]?[0-9]+$/i.test(canon)) return canon;
    return null;
  }

  /** 按候选参数类型做上下文转换；不兼容返回 null，不产生诊断。 */
  tryCoerceParamValue(v: Value, expected: TypeNode, node?: Expr, depth = 0): Value | null {
    if (depth > 64) return null;
    let cur: TypeNode;
    try {
      cur = this.expandTypeHead(expected);
    } catch {
      return null;
    }
    if (cur.kind === 'prim' && (cur.name === 'any' || cur.name === 'void')) return v;
    if (cur.kind === 'union') {
      for (const member of cur.members) {
        const coerced = this.tryCoerceParamValue(v, member, node, depth + 1);
        if (coerced) return coerced;
      }
      return null;
    }
    if (cur.kind === 'literal') return this.valueMatchesLiteral(v, cur) ? v : null;
    if (cur.kind === 'modifier') {
      if (v.kind !== 'word') return null;
      const allowed = cur.values ?? MODIFIER_WORDS;
      const fromLiteralNode = !node || node.kind === 'ident' || node.kind === 'word';
      if (fromLiteralNode && allowed.includes(v.name)) return { ...v, modifierType: cur };
      if (v.modifierType) {
        const existing = this.tryResolve(v.modifierType);
        if (
          existing &&
          existing.kind === 'modifier' &&
          (existing.values ?? MODIFIER_WORDS).every((word) => allowed.includes(word))
        ) {
          return { ...v, modifierType: cur };
        }
      }
      return null;
    }
    if (cur.kind === 'prim' && cur.name === 'word') {
      if (v.kind === 'word') return v;
      const canon = this.runtimeNumberLiteralWord(v);
      return canon !== null ? { kind: 'word', name: canon } : null;
    }
    if (cur.kind === 'prim' && cur.name === 'function') {
      if (v.kind === 'fn' || v.kind === 'builtin') return v;
      if (
        v.kind === 'word' &&
        (!node || node.kind === 'ident' || node.kind === 'word') &&
        BUILTINS.has(v.name)
      ) {
        return { kind: 'builtin', name: v.name };
      }
      return null;
    }
    if (cur.kind === 'prim' && cur.name === 'object') return v.kind === 'object' ? v : null;
    if (cur.kind === 'array') {
      if (v.kind !== 'array') return null;
      if (cur.length !== undefined && v.items.length !== cur.length) return null;
      const items: Value[] = [];
      for (const item of v.items) {
        const coerced = this.tryCoerceParamValue(item, cur.elem, undefined, depth + 1);
        if (!coerced) return null;
        items.push(coerced);
      }
      return {
        kind: 'array',
        items,
        elemType: cur.elem,
        fixedLen: cur.length ?? v.fixedLen,
      };
    }
    if (cur.kind === 'record') {
      if (v.kind !== 'object') return null;
      const entries = new Map<string, Value>();
      for (const [key, val] of v.entries) {
        if (!this.objectKeyAllowed(key, cur.key)) return null;
        const coerced = this.tryCoerceParamValue(val, cur.value, undefined, depth + 1);
        if (!coerced) return null;
        entries.set(key, coerced);
      }
      return { kind: 'object', entries, type: cur };
    }
    if (cur.kind === 'object') {
      if (v.kind !== 'object') return null;
      const entries = new Map<string, Value>(v.entries);
      for (const field of cur.fields) {
        if (!entries.has(field.name)) return null;
        const coerced = this.tryCoerceParamValue(entries.get(field.name)!, field.type, undefined, depth + 1);
        if (!coerced) return null;
        entries.set(field.name, coerced);
      }
      return { kind: 'object', entries, type: cur };
    }
    if (cur.kind === 'fn') {
      if (v.kind === 'fn' && this.runtimeFnParamsMatch(v, cur, depth + 1)) return v;
      return null;
    }
    return this.valueMatchesType(v, cur) ? v : null;
  }

  runtimeOverloadParamScore(v: Value, paramType: TypeNode, depth = 0): number {
    if (depth > 16) return 0;
    let cur: TypeNode;
    try {
      cur = this.expandTypeHead(paramType);
    } catch {
      return 0;
    }
    switch (cur.kind) {
      case 'prim':
        if (cur.name === 'any' || cur.name === 'void') return 0;
        if (cur.name === 'word') {
          if (v.kind === 'num' && v.literal) return 15;
          return v.kind === 'word' ? 30 : 12;
        }
        if (cur.name === 'number') return v.kind === 'num' ? 30 : 0;
        if (cur.name === 'string') return v.kind === 'str' ? 30 : 0;
        if (cur.name === 'bool') return v.kind === 'bool' ? 30 : 0;
        if (cur.name === 'null') return v.kind === 'null' ? 30 : 0;
        if (cur.name === 'function') return v.kind === 'fn' || v.kind === 'builtin' ? 32 : 10;
        return 10;
      case 'literal':
        return this.valueMatchesLiteral(v, cur) ? 100 : 0;
      case 'modifier':
        return v.kind === 'word' && (cur.values ?? MODIFIER_WORDS).includes(v.name) ? 65 : 18;
      case 'union': {
        let best = 0;
        for (const member of cur.members) {
          if (this.tryCoerceParamValue(v, member, undefined, 0)) {
            best = Math.max(best, this.runtimeOverloadParamScore(v, member, depth + 1));
          }
        }
        return Math.max(0, best - 3);
      }
      case 'array':
        if (v.kind === 'array') {
          const elemScore = v.items.length > 0
            ? v.items.reduce((sum, item) => sum + this.runtimeOverloadParamScore(item, cur.elem, depth + 1), 0) / v.items.length
            : 0;
          return 22 + (cur.length !== undefined ? 10 : 0) + elemScore * 0.25;
        }
        return 0;
      case 'object': {
        let fieldScore = 0;
        if (v.kind === 'object') {
          const scores = cur.fields.map((field) =>
            v.entries.has(field.name)
              ? this.runtimeOverloadParamScore(v.entries.get(field.name)!, field.type, depth + 1)
              : 0,
          );
          if (scores.length > 0) fieldScore = scores.reduce((a, b) => a + b, 0) / scores.length;
        }
        return 24 + cur.fields.length * 6 + fieldScore * 0.25;
      }
      case 'record':
        if (v.kind === 'object') {
          const vals = [...v.entries.values()];
          const avg = vals.length > 0
            ? vals.reduce((sum, val) => sum + this.runtimeOverloadParamScore(val, cur.value, depth + 1), 0) / vals.length
            : 0;
          return 22 + avg * 0.25;
        }
        return 0;
      case 'fn':
        return 28 + cur.params.length * 4;
      default:
        return 0;
    }
  }

  evalOverloadedArgs(
    call: Extract<Expr, { kind: 'call' }>,
    scope: Scope,
  ): { value: Value; node: Expr }[] {
    const out: { value: Value; node: Expr }[] = [];
    for (const argNode of call.args) {
      let values: Value[];
      if (argNode.kind === 'call') {
        values = this.flattenMultiValues(this.evalCallRaw(argNode, scope, undefined));
      } else {
        const v = this.evalExpr(argNode, scope, undefined);
        values = v.kind === 'multi' ? v.items.slice() : [v];
      }
      for (const value of values) out.push({ value, node: argNode });
    }
    return out;
  }

  matchRuntimeOverloadCandidate(
    fn: FnValue,
    call: Extract<Expr, { kind: 'call' }>,
    evaluated: { value: Value; node: Expr }[],
    explicitTypeArgs?: TypeNode[],
  ): { fn: FnValue; subst?: Map<string, TypeNode>; values: Value[]; score: number } | null {
    const typeParams = fn.typeParams ?? [];
    if (call.typeArgs) {
      if (typeParams.length === 0 || !explicitTypeArgs || explicitTypeArgs.length !== typeParams.length) return null;
    }
    const subst = new Map<string, TypeNode>();
    if (explicitTypeArgs) {
      for (let i = 0; i < typeParams.length; i++) subst.set(typeParams[i], explicitTypeArgs[i]);
    } else if (typeParams.length > 0) {
      const typeSet = new Set(typeParams);
      const inferred = new Map<string, TypeNode>();
      let ai = 0;
      for (const p of fn.params) {
        if (p.variadic) {
          for (; ai < evaluated.length; ai++) {
            this.inferTypeParams(p.type, this.valueType(evaluated[ai].value), typeSet, inferred);
          }
        } else if (ai < evaluated.length) {
          this.inferTypeParams(p.type, this.valueType(evaluated[ai].value), typeSet, inferred);
          ai++;
        }
      }
      const missing = typeParams.filter((name) => !inferred.has(name));
      if (missing.length > 0) return null;
      for (const [name, type] of inferred) subst.set(name, type);
    }
    const params = fn.params;
    let variadicIndex = -1;
    for (let i = 0; i < params.length; i++) {
      if (params[i].variadic) {
        variadicIndex = i;
        break;
      }
    }
    let maxRequired = 0;
    for (let i = 0; i < params.length; i++) {
      if (!params[i].variadic && !params[i].defaultExpr) maxRequired = i + 1;
    }
    if (evaluated.length < maxRequired) return null;
    if (variadicIndex < 0 && evaluated.length > params.length) return null;

    this.typeParamStack.push(subst);
    try {
      const values: Value[] = [];
      let score = 0;
      for (let i = 0; i < evaluated.length; i++) {
        const slot = variadicIndex >= 0 && i >= variadicIndex ? variadicIndex : i;
        if (slot >= params.length) return null;
        let pType = this.resolveType(params[slot].type);
        if (subst.size > 0) pType = this.substituteTypeNode(pType, subst);
        const coerced = this.tryCoerceParamValue(evaluated[i].value, pType, evaluated[i].node);
        if (!coerced) return null;
        values.push(coerced);
        score += this.runtimeOverloadParamScore(evaluated[i].value, pType);
      }
      score -= typeParams.length > 0 ? 4 : 0;
      score -= variadicIndex >= 0 ? 8 : 0;
      score -= params.filter((p) => p.defaultExpr).length * 2;
      return { fn, subst: typeParams.length > 0 ? subst : undefined, values, score };
    } catch {
      return null;
    } finally {
      this.typeParamStack.pop();
    }
  }

  callOverloadedFunction(
    group: FnValue,
    call: Extract<Expr, { kind: 'call' }>,
    scope: Scope,
  ): Value[] {
    const candidates = fnOverloadList(group);
    const fnName = call.callee.kind === 'ident' || call.callee.kind === 'var'
      ? call.callee.name
      : undefined;
    const labels = candidates.map((candidate) =>
      this.fnSignatureLabel(fnName, this.staticMetaFromRuntimeFn(candidate)),
    );
    if (call.typeArgs && candidates.every((candidate) => !(candidate.typeParams && candidate.typeParams.length > 0))) {
      this.fail('该函数不是泛型函数，不能提供类型参数', call.callee);
    }
    let explicit: TypeNode[] | undefined;
    if (call.typeArgs) {
      explicit = call.typeArgs.map((arg) => this.resolveType(arg));
      const counts = [...new Set(
        candidates
          .filter((candidate) => candidate.typeParams && candidate.typeParams.length > 0)
          .map((candidate) => candidate.typeParams!.length),
      )];
      if (!counts.includes(explicit.length)) {
        this.fail(
          `泛型函数需要 ${counts[0] ?? 0} 个类型参数，得到 ${explicit.length} 个`,
          call,
        );
      }
    }
    const evaluated = this.evalOverloadedArgs(call, scope);
    const matches: { fn: FnValue; subst?: Map<string, TypeNode>; values: Value[]; score: number }[] = [];
    for (const candidate of candidates) {
      const matched = this.matchRuntimeOverloadCandidate(candidate, call, evaluated, explicit);
      if (matched) matches.push(matched);
    }
    if (matches.length === 0) {
      const argText = evaluated
        .map((item) => this.displayType(this.valueType(item.value)))
        .join(' ');
      const fnText = fnName ? `函数 ${fnName}` : '函数值';
      this.fail(
        `${fnText} 没有匹配的重载：参数 (${argText})（候选：${labels.join('、')}）`,
        call,
      );
    }
    const maxScore = Math.max(...matches.map((item) => item.score));
    const top = matches.filter((item) => item.score === maxScore);
    if (top.length > 1) {
      const tiedLabels = top.map((item) =>
        this.fnSignatureLabel(fnName, this.staticMetaFromRuntimeFn(item.fn)),
      );
      const argText = evaluated
        .map((item) => this.displayType(this.valueType(item.value)))
        .join(' ');
      this.fail(
        `函数 ${fnName ?? '值'} 的重载调用有歧义：参数 (${argText}) 同时匹配 ${tiedLabels.join('、')}`,
        call,
      );
    }
    const chosen = top[0];
    return this.callFunction(chosen.fn, chosen.values, call, chosen.subst);
  }

  callUserFunctionWithHints(fn: Extract<Value, { kind: 'fn' }>, call: Extract<Expr, { kind: 'call' }>, scope: Scope): Value[] {
    if (fn.overloads && fn.overloads.length > 0) {
      return this.callOverloadedFunction(fn, call, scope);
    }
    const params = fn.params;
    const typeParams = fn.typeParams ?? [];
    let explicitSubst: Map<string, TypeNode> | undefined;
    if (call.typeArgs) {
      if (typeParams.length === 0) {
        this.fail('该函数不是泛型函数，不能提供类型参数', call.callee);
      }
      if (call.typeArgs.length !== typeParams.length) {
        this.fail(
          `泛型函数需要 ${typeParams.length} 个类型参数，得到 ${call.typeArgs.length} 个`,
          call,
        );
      }
      explicitSubst = new Map();
      for (let i = 0; i < typeParams.length; i++) {
        explicitSubst.set(typeParams[i], this.resolveType(call.typeArgs[i]));
      }
    }
    let variadicIndex = -1;
    for (let i = 0; i < params.length; i++) {
      if (params[i].variadic) {
        variadicIndex = i;
        break;
      }
    }
    const fixedCount = variadicIndex >= 0 ? variadicIndex : params.length;
    const values: Value[] = [];
    const argTypes: TypeNode[] = [];
    const genericSet = new Set(typeParams);
    const evalSubst = new Map<string, TypeNode>();
    if (fn.typeBindings) {
      for (const [name, type] of fn.typeBindings) {
        if (!genericSet.has(name)) evalSubst.set(name, type);
      }
    }
    if (explicitSubst) {
      for (const [name, type] of explicitSubst) evalSubst.set(name, type);
    }

    // 先求值并展开每个实参：多返回值函数调用 / unpack(...) 会展开为多个实参传给 $@ / $?。
    for (let i = 0; i < call.args.length; i++) {
      const argNode = call.args[i];
      const firstSlotType = this.paramTypeAtSlot(params, variadicIndex, values.length);
      let firstParamType = firstSlotType;
      if (firstParamType && evalSubst.size > 0) {
        firstParamType = this.substituteTypeNode(firstParamType, evalSubst);
      }
      const firstNeedsInference =
        !!firstParamType &&
        !explicitSubst &&
        genericSet.size > 0 &&
        this.typeContainsTypeParam(firstParamType, genericSet);
      const rawValues =
        argNode.kind === 'call'
          ? this.flattenMultiValues(
              this.evalCallRaw(argNode, scope, firstNeedsInference ? undefined : firstParamType),
            )
          : (() => {
              const v = this.evalExpr(argNode, scope, firstNeedsInference ? undefined : firstParamType);
              return v.kind === 'multi' ? v.items.slice() : [v];
            })();

      for (const rawValue of rawValues) {
        let v = rawValue;
        const slotType = this.paramTypeAtSlot(params, variadicIndex, values.length);
        let paramType = slotType;
        if (paramType && evalSubst.size > 0) {
          paramType = this.substituteTypeNode(paramType, evalSubst);
        }
        const slotNeedsInference =
          !!paramType &&
          !explicitSubst &&
          genericSet.size > 0 &&
          this.typeContainsTypeParam(paramType, genericSet);
        if (!slotNeedsInference) v = this.coerceLiteral(v, paramType, argNode);
        values.push(v);
        argTypes.push(
          slotNeedsInference ? this.valueType(v) : this.staticExprType(argNode, scope, v),
        );
      }
    }

    const actualCount = values.length;
    if (actualCount < fixedCount) {
      // 允许缺少有默认值的参数
      for (let i = actualCount; i < fixedCount; i++) {
        if (!params[i].defaultExpr) {
          this.fail(
            `函数调用缺少第 ${i + 1} 个参数 ${params[i].name}（需要 ${fixedCount} 个，得到 ${actualCount} 个）`,
            call,
          );
        }
      }
    }
    if (variadicIndex < 0 && actualCount > params.length) {
      this.fail(`函数调用参数过多：需要 ${params.length} 个，得到 ${actualCount} 个`, call);
    }

    if (!explicitSubst && typeParams.length > 0) {
      const inferred = new Map<string, TypeNode>();
      const typeSet = new Set(typeParams);
      let argIndex = 0;
      for (const p of params) {
        if (p.variadic) {
          for (; argIndex < argTypes.length; argIndex++) {
            this.inferTypeParams(p.type, argTypes[argIndex], typeSet, inferred);
          }
        } else if (argIndex < argTypes.length) {
          this.inferTypeParams(p.type, argTypes[argIndex], typeSet, inferred);
          argIndex++;
        }
      }
      const missing = typeParams.filter((name) => !inferred.has(name));
      if (missing.length > 0) {
        this.fail(
          `无法推导类型参数 ${missing.join(' ')}；请显式指定，例如 f<${typeParams.join(' ')}>(...)`,
          call,
        );
      }
      explicitSubst = inferred;
    }
    return this.callFunction(fn, values, call, explicitSubst);
  }

  callFunction(
    fn: Extract<Value, { kind: 'fn' }>,
    argValues: Value[],
    callSite?: SourceLoc,
    providedTypeSubst?: Map<string, TypeNode>,
  ): Value[] {
    this.callDepth++;
    if (this.callDepth > this.options.maxCallDepth) {
      this.callDepth--;
      this.failRuntime(`递归调用深度超过上限 ${this.options.maxCallDepth}，可能存在无限递归`, callSite);
    }
    const prevFile = this.currentFile;
    if (fn.sourcePath !== undefined) this.currentFile = fn.sourcePath;
    let pushedCount = 0;
    try {
      const typeParams = fn.typeParams ?? [];
      let ownSubst: Map<string, TypeNode> | undefined;
      if (typeParams.length > 0) {
        if (providedTypeSubst) {
          ownSubst = new Map(providedTypeSubst);
        } else {
          ownSubst = new Map();
          const typeSet = new Set(typeParams);
          let inferIndex = 0;
          for (const p of fn.params) {
            if (p.variadic) {
              for (; inferIndex < argValues.length; inferIndex++) {
                this.inferTypeParams(p.type, this.valueType(argValues[inferIndex]), typeSet, ownSubst);
              }
            } else if (inferIndex < argValues.length) {
              this.inferTypeParams(p.type, this.valueType(argValues[inferIndex]), typeSet, ownSubst);
              inferIndex++;
            }
          }
          const missing = typeParams.filter((name) => !ownSubst!.has(name));
          if (missing.length > 0) {
            this.fail(
              `无法推导类型参数 ${missing.join(' ')}；请显式指定，例如 f<${typeParams.join(' ')}>(...)`,
              callSite,
            );
          }
        }
      }
      if (fn.typeBindings && fn.typeBindings.size > 0) {
        this.typeParamStack.push(fn.typeBindings);
        pushedCount++;
      }
      if (ownSubst && ownSubst.size > 0) {
        this.typeParamStack.push(ownSubst);
        pushedCount++;
      }

      const frame = new Scope(fn.closure);
      let variadicParam: Param | undefined;
      const fixedParams: Param[] = [];
      for (const p of fn.params) {
        if (p.variadic) variadicParam = p;
        else fixedParams.push(p);
      }

      let argIndex = 0;
      for (const p of fixedParams) {
        const pType = this.resolveType(p.type);
        let val: Value;
        if (argIndex < argValues.length) {
          val = argValues[argIndex++];
          val = this.coerceLiteral(val, pType, p);
          this.checkValue(val, pType, p, `参数 ${p.name}`);
        } else if (p.defaultExpr) {
          val = this.evalExpr(p.defaultExpr, frame, pType);
          val = this.coerceLiteral(val, pType, p);
          this.checkValue(val, pType, p, `参数 ${p.name}`);
        } else {
          this.fail(`函数调用缺少参数 ${p.name}`, callSite);
        }
        frame.declare(p.name, val, pType, false);
      }

      const restValues: Value[] = [];
      if (variadicParam) {
        const variadicType = this.resolveType(variadicParam.type);
        for (; argIndex < argValues.length; argIndex++) {
          let val = argValues[argIndex];
          val = this.coerceLiteral(val, variadicType, variadicParam);
          this.checkValue(val, variadicType, variadicParam, '可变参数');
          restValues.push(val);
        }
        const restArray: Value = {
          kind: 'array',
          items: restValues,
          elemType: variadicType,
        };
        if (!variadicParam.unnamed && variadicParam.name !== '...') {
          frame.declare(
            variadicParam.name,
            restArray,
            {
              kind: 'array',
              elem: variadicType,
            },
            false,
          );
        }
        frame.declare('?', restArray, { kind: 'array', elem: variadicType }, false);
      } else {
        frame.declare(
          '?',
          { kind: 'array', items: [], elemType: { kind: 'prim', name: 'any' } },
          {
            kind: 'array',
            elem: { kind: 'prim', name: 'any' },
          },
          false,
        );
      }

      const allArgs: Value = {
        kind: 'array',
        items: argValues.slice(),
        elemType: { kind: 'prim', name: 'any' },
      };
      frame.declare('@', allArgs, { kind: 'array', elem: { kind: 'prim', name: 'any' } }, false);

      try {
        const body = fn.body;
        const last = body.length > 0 ? body[body.length - 1] : undefined;
        if (last && last.kind === 'expr' && last.expr.kind === 'call') {
          if (body.length > 1) this.executeStmts(body.slice(0, -1), frame);
          return this.flattenMultiValues(this.evalCallRaw(last.expr, frame, undefined));
        }
        this.executeStmts(body, frame);
      } catch (e) {
        if (e instanceof ReturnSignal) return e.values;
        throw e;
      }
      return [];
    } finally {
      for (let i = 0; i < pushedCount; i++) this.typeParamStack.pop();
      this.callDepth--;
      this.currentFile = prevFile;
    }
  }

  callThunk(fn: Value, args: Value[], callSite?: SourceLoc): Value[] {
    if (fn.kind !== 'fn') {
      this.fail(`需要函数值，得到类型 ${this.displayType(this.valueType(fn))}`, callSite);
    }
    return this.callFunction(fn, args, callSite);
  }

  evalBuiltinRaw(
    name: string,
    call: Extract<Expr, { kind: 'call' }>,
    scope: Scope,
    expected: TypeNode | undefined,
  ): Value[] {
    const args = call.args;
    const line = call.line;
    const col = call.col;
    // `or` 同时是布尔内建函数与 XCL 二元结构函数：操作数都是 word/数字字面量时按 XCL 组装，否则按布尔或。
    const structuralOr = name === 'or' && this.isRuntimeXclOrCall(call, scope);
    // 惰性 thunk / 需要收集全部多返回值的函数保留原 AST 参数，其余内建函数统一展开多返回值实参。
    const deferArgs =
      name === 'if' || name === 'while' || name === 'try' || name === 'return' ||
      name === 'pack' || name === 'join' ||
      name === 'and' || (name === 'or' && !structuralOr) || name === 'xor' || name === 'xnor' ||
      name === 'nand' || name === 'nor';
    let evalArgs: Value[] | null = null;
    if (!deferArgs) {
      evalArgs = [];
      for (let ai = 0; ai < args.length; ai++) {
        const a = args[ai];
        const xclWordArg =
          BIN_OPS.has(name) ||
          UN_OPS.has(name) ||
          (name === 'exp' && ai === 0);
        if (xclWordArg) {
          evalArgs.push(...this.evalXclStructuralArg(a, scope));
        } else {
          evalArgs.push(...this.evalArgRawValues(a, scope, undefined));
        }
      }
    }
    const argCount = evalArgs ? evalArgs.length : args.length;
    const argcError = (min: number, max = min) => {
      if (argCount < min || argCount > max) {
        const want = min === max ? String(min) : `${min}~${max}`;
        this.fail(`${name} 需要 ${want} 个参数，得到 ${argCount} 个`, call);
      }
    };
    const ev = (i: number, exp?: TypeNode): Value =>
      evalArgs ? evalArgs[i] : this.evalExpr(args[i], scope, exp);
    const evAll = (exp?: TypeNode): Value[] =>
      evalArgs ? evalArgs.slice() : args.map((a) => this.evalExpr(a, scope, exp));
    const numValue = (n: number): Value => ({ kind: 'num', value: n, raw: String(n), literal: false });
    const needNum = (v: Value, what: string, node?: { line?: number; col?: number }): number => {
      if (v.kind !== 'num') {
        this.fail(`${name} 需要 number（${what}），得到类型 ${this.displayType(this.valueType(v))}`, node);
      }
      return v.value;
    };
    const needInt = (v: Value, what: string, node?: { line?: number; col?: number }): number => {
      const n = needNum(v, what, node);
      if (!Number.isInteger(n)) this.fail(`${name} 需要整数（${what}），得到 ${n}`, node);
      return n;
    };
    const needStr = (v: Value, what: string, node?: { line?: number; col?: number }): string => {
      if (v.kind !== 'str') {
        this.fail(`${name} 需要 string（${what}），得到类型 ${this.displayType(this.valueType(v))}`, node);
      }
      return v.value;
    };

    if (name === 'return') {
      const values: Value[] = [];
      for (const a of args) {
        values.push(...this.evalArgRawValues(a, scope, undefined));
      }
      throw new ReturnSignal(values);
    }

    if (name === 'error') {
      argcError(1, 1);
      const v = ev(0);
      throw new CompileError(
        this.formatValue(v),
        line,
        col,
        call.length,
        this.currentFile ?? undefined,
        'runtime',
      );
    }

    if (name === 'print') {
      const values = evAll(undefined);
      const text = values.map((v) => this.formatValue(v)).join(' ');
      this.prints.push(text);
      this.options.onPrint(text);
      return [NULL_VALUE];
    }

    if (name === 'input') {
      argcError(0, 0);
      if (this.inputState.index >= this.inputState.lines.length) return [NULL_VALUE];
      const line = this.inputState.lines[this.inputState.index++];
      return [{ kind: 'str', value: line }];
    }

    if (name === 'hasInput') {
      argcError(0, 0);
      return [{ kind: 'bool', value: this.inputState.index < this.inputState.lines.length }];
    }

    if (name === 'sub' || name === 'mul' || name === 'div' || name === 'mod') {
      argcError(2, 2);
      const a = needNum(ev(0), '第 1 个参数', args[0]);
      const b = needNum(ev(1), '第 2 个参数', args[1]);
      if ((name === 'div' || name === 'mod') && b === 0) {
        this.failRuntime(`${name} 的除数不能为 0`, call);
      }
      const result =
        name === 'sub' ? a - b : name === 'mul' ? a * b : name === 'div' ? a / b : a % b;
      return [numValue(result)];
    }

    if (name === 'abs' || name === 'floor' || name === 'ceil' || name === 'round') {
      argcError(1, 1);
      const a = needNum(ev(0), '参数', args[0]);
      const result =
        name === 'abs' ? Math.abs(a) : name === 'floor' ? Math.floor(a) : name === 'ceil' ? Math.ceil(a) : Math.round(a);
      return [numValue(result)];
    }

    if (name === 'gt' || name === 'le' || name === 'ge') {
      argcError(2, 2);
      const a = needNum(ev(0), '第 1 个参数', args[0]);
      const b = needNum(ev(1), '第 2 个参数', args[1]);
      return [{ kind: 'bool', value: name === 'gt' ? a > b : name === 'le' ? a <= b : a >= b }];
    }

    if (name === 'ne') {
      argcError(2, 2);
      return [{ kind: 'bool', value: !this.deepEqual(ev(0), ev(1)) }];
    }

    if (name === 'not') {
      argcError(1, 1);
      return [{ kind: 'bool', value: !this.truthy(ev(0)) }];
    }

    if (name === 'and') {
      argcError(1, 9999);
      for (const a of args) {
        if (!this.truthy(this.evalExpr(a, scope, undefined))) return [{ kind: 'bool', value: false }];
      }
      return [{ kind: 'bool', value: true }];
    }

    if (name === 'or' && !structuralOr) {
      argcError(1, 9999);
      for (const a of args) {
        if (this.truthy(this.evalExpr(a, scope, undefined))) return [{ kind: 'bool', value: true }];
      }
      return [{ kind: 'bool', value: false }];
    }

    if (name === 'xor' || name === 'xnor') {
      argcError(1, 9999);
      let parity = false;
      for (const a of args) {
        if (this.truthy(this.evalExpr(a, scope, undefined))) parity = !parity;
      }
      return [{ kind: 'bool', value: name === 'xor' ? parity : !parity }];
    }

    if (name === 'nand') {
      argcError(1, 9999);
      for (const a of args) {
        if (!this.truthy(this.evalExpr(a, scope, undefined))) return [{ kind: 'bool', value: true }];
      }
      return [{ kind: 'bool', value: false }];
    }

    if (name === 'nor') {
      argcError(1, 9999);
      for (const a of args) {
        if (this.truthy(this.evalExpr(a, scope, undefined))) return [{ kind: 'bool', value: false }];
      }
      return [{ kind: 'bool', value: true }];
    }

    if (name === 'toBool') {
      argcError(1, 1);
      return [{ kind: 'bool', value: this.truthy(ev(0)) }];
    }

    if (name === 'toWord') {
      argcError(1, 1);
      const v = ev(0);
      if (v.kind === 'word') return [v];
      if (v.kind === 'num') {
        return [this.numLiteralToWord(v.literal ? v.raw : String(v.value), args[0])];
      }
      if (v.kind === 'str') {
        if (v.value.length === 0 || /\s/.test(v.value)) {
          this.fail('word 不能把空字符串或包含空白的字符串转换为 XCL 词', args[0]);
        }
        return [{ kind: 'word', name: v.value }];
      }
      this.fail(
        `word 需要 word、number 或 string，得到类型 ${this.displayType(this.valueType(v))}`,
        args[0],
      );
    }

    if (name === 'pack' || name === 'join') {
      argcError(name === 'pack' ? 0 : 1, 9999);
      const expArray = expected ? this.tryResolve(expected) : null;
      const expElem =
        expArray && expArray.kind === 'array' ? expArray.elem : undefined;
      const items: Value[] = [];
      let elemType: TypeNode = expElem ?? { kind: 'prim', name: 'any' };
      const inferredTypes: TypeNode[] = [];
      for (const a of args) {
        const rawValues = this.evalArgRawValues(a, scope, undefined);
        for (const rawValue of rawValues) {
          let v = rawValue;
          if (v.kind === 'array') {
            for (const item of v.items) {
              let iv = item;
              if (expElem) {
                iv = this.coerceLiteral(iv, expElem, a);
                this.checkValue(iv, expElem, a, `${name} 元素`);
              }
              items.push(iv);
              inferredTypes.push(this.valueType(iv));
            }
          } else {
            if (expElem) {
              v = this.coerceLiteral(v, expElem, a);
              this.checkValue(v, expElem, a, `${name} 元素`);
            }
            items.push(v);
            inferredTypes.push(this.valueType(v));
          }
        }
      }
      if (!expElem && inferredTypes.length > 0) {
        const first = inferredTypes[0];
        if (inferredTypes.every((t) => this.isAssignable(t, first) && this.isAssignable(first, t))) {
          elemType = first;
        }
      }
      return [{ kind: 'array', items, elemType }];
    }

    if (name === 'slice') {
      argcError(2, 3);
      const target = ev(0);
      const start = needInt(ev(1), '起点', args[1]);
      const end = argCount >= 3 ? needInt(ev(2), '终点', args[2]) : undefined;
      if (target.kind === 'array') {
        const len = target.items.length;
        const norm = (i: number) => (i < 0 ? Math.max(len + i, 0) : Math.min(i, len));
        const s = norm(start);
        const e = end === undefined ? len : norm(end);
        const items = s < e ? target.items.slice(s, e) : [];
        return [{ kind: 'array', items, elemType: target.elemType }];
      }
      if (target.kind === 'str') {
        const chars = [...target.value];
        const len = chars.length;
        const norm = (i: number) => (i < 0 ? Math.max(len + i, 0) : Math.min(i, len));
        const s = norm(start);
        const e = end === undefined ? len : norm(end);
        return [{ kind: 'str', value: s < e ? chars.slice(s, e).join('') : '' }];
      }
      this.fail(`slice 需要数组或字符串，得到类型 ${this.displayType(this.valueType(target))}`, call);
    }

    if (name === 'indexOf') {
      argcError(2, 2);
      const target = ev(0);
      const needle = ev(1);
      if (target.kind === 'array') {
        const index = target.items.findIndex((it) => this.deepEqual(it, needle));
        return [numValue(index)];
      }
      if (target.kind === 'str') {
        const sub = needStr(needle, '查找内容', args[1]);
        const chars = [...target.value];
        const subChars = [...sub];
        if (subChars.length === 0) return [numValue(0)];
        let found = -1;
        for (let i = 0; i + subChars.length <= chars.length; i++) {
          let ok = true;
          for (let j = 0; j < subChars.length; j++) {
            if (chars[i + j] !== subChars[j]) {
              ok = false;
              break;
            }
          }
          if (ok) {
            found = i;
            break;
          }
        }
        return [numValue(found)];
      }
      this.fail(`indexOf 需要数组或字符串，得到类型 ${this.displayType(this.valueType(target))}`, call);
    }

    if (name === 'contains') {
      argcError(2, 2);
      const target = ev(0);
      const needle = ev(1);
      if (target.kind === 'array') {
        return [{ kind: 'bool', value: target.items.some((it) => this.deepEqual(it, needle)) }];
      }
      if (target.kind === 'str') {
        const sub = needStr(needle, '查找内容', args[1]);
        return [{ kind: 'bool', value: target.value.includes(sub) }];
      }
      if (target.kind === 'object') {
        const key = this.toObjectKey(needle, args[1]);
        return [{ kind: 'bool', value: target.entries.has(key) }];
      }
      this.fail(`contains 需要数组、字符串或对象，得到类型 ${this.displayType(this.valueType(target))}`, call);
    }

    if (name === 'push') {
      argcError(1, 9999);
      const target = ev(0);
      if (target.kind !== 'array') {
        this.fail(`push 需要数组，得到类型 ${this.displayType(this.valueType(target))}`, args[0]);
      }
      for (let i = 1; i < argCount; i++) {
        let v = ev(i);
        v = this.coerceLiteral(v, target.elemType, args[i]);
        this.checkValue(v, target.elemType, args[i], '数组元素');
        target.items.push(v);
      }
      return [target];
    }

    if (name === 'range') {
      argcError(1, 3);
      const start = needInt(ev(0), '起点', args[0]);
      const begin = argCount >= 2 ? start : 0;
      const stop = argCount >= 2 ? needInt(ev(1), '终点', args[1]) : start;
      const step = argCount >= 3 ? needInt(ev(2), '步长', args[2]) : 1;
      if (step === 0) this.fail('range 的步长不能为 0', args[2] ?? call);
      const items: Value[] = [];
      const limit = this.options.maxLoopIterations;
      for (let cur = begin; step > 0 ? cur < stop : cur > stop; cur += step) {
        if (items.length >= limit) this.fail(`range 结果数量超过上限 ${limit}`, call);
        items.push(numValue(cur));
      }
      return [{ kind: 'array', items, elemType: { kind: 'prim', name: 'number' } }];
    }

    if (name === 'has') {
      argcError(2, 2);
      const target = ev(0);
      const keyVal = ev(1);
      if (target.kind === 'object') {
        const key = this.toObjectKey(keyVal, args[1]);
        return [{ kind: 'bool', value: target.entries.has(key) }];
      }
      if (target.kind === 'array') {
        if (keyVal.kind === 'array') return [{ kind: 'bool', value: false }];
        const idx = this.toIndex(keyVal, args[1]);
        return [{ kind: 'bool', value: typeof idx === 'number' && idx >= 0 && idx < target.items.length }];
      }
      this.fail(`has 需要对象或数组，得到类型 ${this.displayType(this.valueType(target))}`, args[0]);
    }

    if (name === 'get') {
      argcError(2, 3);
      const target = ev(0);
      const keyVal = ev(1);
      const fallback = argCount >= 3 ? ev(2) : NULL_VALUE;
      if (target.kind === 'object') {
        const key = this.toObjectKey(keyVal, args[1]);
        return [target.entries.has(key) ? target.entries.get(key)! : fallback];
      }
      if (target.kind === 'array') {
        if (keyVal.kind === 'array') return [fallback];
        const idx = this.toIndex(keyVal, args[1]);
        if (typeof idx !== 'number' || idx < 0 || idx >= target.items.length) return [fallback];
        return [target.items[idx]];
      }
      if (target.kind === 'str') {
        if (keyVal.kind === 'array') return [fallback];
        const idx = this.toIndex(keyVal, args[1]);
        if (typeof idx !== 'number' || idx < 0 || idx >= [...target.value].length) return [fallback];
        return [{ kind: 'str', value: [...target.value][idx] }];
      }
      this.fail(`get 需要对象、数组或字符串，得到类型 ${this.displayType(this.valueType(target))}`, args[0]);
    }

    if (name === 'set') {
      argcError(3, 3);
      const target = ev(0);
      const keyVal = ev(1);
      if (target.kind === 'object') {
        const key = this.toObjectKey(keyVal, args[1]);
        const value = ev(2);
        target.entries.set(key, value);
        this.syncRuntimeObjectFieldType(target, key, value);
        return [target];
      }
      if (target.kind === 'array') {
        if (keyVal.kind === 'array') this.fail('数组下标必须是数字', args[1]);
        const idx = this.toIndex(keyVal, args[1]);
        if (typeof idx !== 'number') this.fail('数组下标必须是数字', args[1]);
        let value = ev(2);
        value = this.coerceLiteral(value, target.elemType, args[2]);
        this.checkValue(value, target.elemType, args[2], '数组元素');
        if (idx < 0) this.fail('数组下标不能为负数', args[1]);
        if (idx > target.items.length) {
          this.fail(`数组下标越界：${idx} > 长度 ${target.items.length}`, args[1]);
        }
        if (idx === target.items.length) target.items.push(value);
        else target.items[idx] = value;
        return [target];
      }
      this.fail(`set 需要对象或数组，得到类型 ${this.displayType(this.valueType(target))}`, args[0]);
    }

    if (name === 'del') {
      argcError(2, 2);
      const target = ev(0);
      const keyVal = ev(1);
      if (target.kind === 'object') {
        const key = this.toObjectKey(keyVal, args[1]);
        const removed = target.entries.delete(key);
        if (removed) this.removeRuntimeObjectFieldType(target, key);
        return [{ kind: 'bool', value: removed }];
      }
      if (target.kind === 'array') {
        if (keyVal.kind === 'array') return [{ kind: 'bool', value: false }];
        const idx = this.toIndex(keyVal, args[1]);
        if (typeof idx !== 'number' || idx < 0 || idx >= target.items.length) {
          return [{ kind: 'bool', value: false }];
        }
        target.items.splice(idx, 1);
        return [{ kind: 'bool', value: true }];
      }
      this.fail(`del 需要对象或数组，得到类型 ${this.displayType(this.valueType(target))}`, args[0]);
    }

    if (name === 'keys') {
      argcError(1, 1);
      const target = ev(0);
      if (target.kind === 'object') {
        return [{
          kind: 'array',
          items: [...target.entries.keys()].map((k) => ({ kind: 'str', value: k })),
          elemType: { kind: 'prim', name: 'string' },
        }];
      }
      if (target.kind === 'array') {
        return [{
          kind: 'array',
          items: target.items.map((_, i) => numValue(i)),
          elemType: { kind: 'prim', name: 'number' },
        }];
      }
      this.fail(`keys 需要对象或数组，得到类型 ${this.displayType(this.valueType(target))}`, args[0]);
    }

    if (name === 'values') {
      argcError(1, 1);
      const target = ev(0);
      if (target.kind === 'object') {
        return [{ kind: 'array', items: [...target.entries.values()], elemType: { kind: 'prim', name: 'any' } }];
      }
      if (target.kind === 'array') {
        return [{ kind: 'array', items: target.items.slice(), elemType: target.elemType }];
      }
      this.fail(`values 需要对象或数组，得到类型 ${this.displayType(this.valueType(target))}`, args[0]);
    }

    if (name === 'merge') {
      argcError(2, 9999);
      const entries = new Map<string, Value>();
      for (let i = 0; i < argCount; i++) {
        const v = ev(i);
        if (v.kind !== 'object') {
          this.fail(`merge 需要对象，得到类型 ${this.displayType(this.valueType(v))}`, args[i]);
        }
        for (const [k, val] of v.entries) entries.set(k, val);
      }
      return [{ kind: 'object', entries, type: this.inferObjectType(entries) }];
    }

    if (name === 'split') {
      argcError(2, 2);
      const text = needStr(ev(0), '第 1 个参数', args[0]);
      const sep = needStr(ev(1), '分隔符', args[1]);
      const parts = sep === '' ? [...text] : text.split(sep);
      return [{
        kind: 'array',
        items: parts.map((part) => ({ kind: 'str', value: part })),
        elemType: { kind: 'prim', name: 'string' },
      }];
    }

    if (name === 'replace') {
      argcError(3, 3);
      const text = needStr(ev(0), '第 1 个参数', args[0]);
      const from = needStr(ev(1), '被替换内容', args[1]);
      const to = needStr(ev(2), '替换内容', args[2]);
      const index = text.indexOf(from);
      const result = index < 0 ? text : text.slice(0, index) + to + text.slice(index + from.length);
      return [{ kind: 'str', value: result }];
    }

    if (name === 'upper' || name === 'lower' || name === 'trim') {
      argcError(1, 1);
      const text = needStr(ev(0), '参数', args[0]);
      return [{
        kind: 'str',
        value: name === 'upper' ? text.toUpperCase() : name === 'lower' ? text.toLowerCase() : text.trim(),
      }];
    }

    if (name === 'toString') {
      argcError(1, 1);
      return [{ kind: 'str', value: this.formatValue(ev(0)) }];
    }

    if (name === 'unpack') {
      argcError(1, 1);
      const v = ev(0);
      if (v.kind === 'array') return v.items.slice();
      if (v.kind === 'multi') return v.items.slice();
      this.fail(`unpack 需要数组，得到类型 ${this.displayType(this.valueType(v))}`, call);
    }

    if (name === 'add') {
      argcError(2, 2);
      const a = ev(0);
      const b = ev(1);
      if (a.kind === 'num' && b.kind === 'num') {
        return [{ kind: 'num', value: a.value + b.value, raw: String(a.value + b.value), literal: false }];
      }
      if (a.kind === 'str' && b.kind === 'str') {
        return [{ kind: 'str', value: a.value + b.value }];
      }
      this.fail(
        `add 需要两个 number 或两个 string，得到 ${this.displayType(this.valueType(a))} 和 ${this.displayType(this.valueType(b))}`,
        call,
      );
    }

    if (name === 'lt') {
      argcError(2, 2);
      const a = ev(0);
      const b = ev(1);
      if (a.kind !== 'num' || b.kind !== 'num') {
        this.fail(
          `lt 需要两个 number，得到 ${this.displayType(this.valueType(a))} 和 ${this.displayType(this.valueType(b))}`,
          call,
        );
      }
      return [{ kind: 'bool', value: a.value < b.value }];
    }

    if (name === 'eq') {
      argcError(2, 2);
      const a = ev(0);
      const b = ev(1);
      return [{ kind: 'bool', value: this.deepEqual(a, b) }];
    }

    if (name === 'getLength') {
      argcError(1, 1);
      const v = ev(0);
      if (v.kind === 'array') return [{ kind: 'num', value: v.items.length, raw: String(v.items.length), literal: false }];
      if (v.kind === 'str') {
        const n = [...v.value].length;
        return [{ kind: 'num', value: n, raw: String(n), literal: false }];
      }
      if (v.kind === 'object') {
        const n = v.entries.size;
        return [{ kind: 'num', value: n, raw: String(n), literal: false }];
      }
      this.fail(`getLength 需要数组、字符串或对象，得到 ${this.displayType(this.valueType(v))}`, call);
    }

    if (name === 'getKeys') {
      argcError(1, 1);
      const v = ev(0);
      if (v.kind === 'array') {
        return [
          {
            kind: 'array',
            items: v.items.map((_, i) => ({ kind: 'num', value: i, raw: String(i), literal: false })),
            elemType: { kind: 'prim', name: 'number' },
          },
        ];
      }
      if (v.kind === 'object') {
        return [
          {
            kind: 'array',
            items: [...v.entries.keys()].map((k) => ({ kind: 'str', value: k })),
            elemType: { kind: 'prim', name: 'string' },
          },
        ];
      }
      this.fail(`getKeys 需要数组或对象，得到 ${this.displayType(this.valueType(v))}`, call);
    }

    if (name === 'typeof') {
      argcError(1, 1);
      const v = ev(0);
      const runtimeCategory = this.typeofValue(v);
      const detailed = this.detailedTypeof(args[0], scope, v);
      return [{ kind: 'str', value: detailed ?? runtimeCategory, typeCategory: runtimeCategory }];
    }

    if (name === 'isAssignable') {
      if (argCount !== 0) {
        this.fail(`isAssignable 不接受值参数，得到 ${argCount} 个`, call);
      }
      if (!call.typeArgs || call.typeArgs.length !== 2) {
        this.fail('isAssignable 需要 2 个类型参数，应写成 isAssignable<To From>()', call);
      }
      const target = this.resolveType(call.typeArgs[0]);
      const source = this.resolveType(call.typeArgs[1]);
      return [{ kind: 'bool', value: this.isAssignable(source, target) }];
    }

    if (name === 'cast') {
      if (argCount !== 1) {
        this.fail(`cast 需要 1 个值参数，得到 ${argCount} 个`, call);
      }
      if (!call.typeArgs || call.typeArgs.length !== 1) {
        this.fail('cast 需要 1 个类型参数，应写成 cast<T>(value)', call);
      }
      const target = this.resolveType(call.typeArgs[0]);
      const v = ev(0);
      return [this.castValue(v, target, args[0])];
    }

    if (name === 'require') {
      argcError(1, 1);
      const pathVal = ev(0);
      if (pathVal.kind !== 'str') {
        this.fail(`require 需要 string 路径，得到类型 ${this.displayType(this.valueType(pathVal))}`, args[0]);
      }
      const spec = pathVal.value;
      const baseDir = this.currentFile ? path.dirname(this.currentFile) : process.cwd();
      const resolved = path.isAbsolute(spec) ? path.resolve(spec) : path.resolve(baseDir, spec);
      if (this.loadingModules.has(resolved)) {
        this.fail(`require 循环依赖：${spec}`, call);
      }
      if (this.moduleCache.has(resolved)) {
        return [this.moduleCache.get(resolved)!];
      }
      let moduleSource: string | null = null;
      if (this.readFile) {
        const content = this.readFile(resolved);
        if (typeof content === 'string') moduleSource = content;
      } else {
        try {
          if (fs.statSync(resolved).isFile()) moduleSource = fs.readFileSync(resolved, 'utf8');
        } catch {
          moduleSource = null;
        }
      }
      if (moduleSource === null) {
        this.fail(`require 文件不存在：${spec}`, call);
      }
      this.loadingModules.add(resolved);
      try {
        const sub = new Compiler(
          {
            maxCallDepth: this.options.maxCallDepth,
            maxLoopIterations: this.options.maxLoopIterations,
            maxMacroExpansions: this.options.maxMacroExpansions,
            sourcePath: resolved,
            disableWarnings: this.disableWarnings,
            readFile: this.readFile,
            reportRuntimeErrors: this.reportRuntimeErrors,
          },
          { cache: this.moduleCache, loading: this.loadingModules, inputState: this.inputState },
        );
        const result = sub.compile(moduleSource);
        const subErrors = result.diagnostics.filter((d) => d.severity === 'error');
        if (subErrors.length > 0) {
          // 保留模块内诊断的真实文件、行列与源码范围，不再把它们压成调用点的一条错误。
          for (const d of result.diagnostics) {
            const diag: Diagnostic = {
              line: d.line,
              col: d.col,
              length: d.length ?? 1,
              severity: d.severity,
              phase: d.phase,
              message:
                d.severity === 'error'
                  ? `require 加载模块失败（${spec}）：${d.message}`
                  : `模块 ${spec}：${d.message}`,
              file: d.file ?? resolved,
            };
            this.diagnostics.push(diag);
          }
          throw new ReportedCompileError(
            `require 加载模块失败：${spec}（第 ${subErrors[0].line} 行：${subErrors[0].message}）`,
            call.line,
            call.col,
            call.length,
            this.currentFile ?? undefined,
            subErrors[0].phase,
          );
        }
        for (const d of result.diagnostics) {
          if (d.severity === 'warning') {
            this.addWarning(
              `模块 ${spec} 第 ${d.line} 行：${d.message}`,
              call.line,
              call.col,
              call.length,
              d.file ?? resolved,
            );
          }
        }
        for (const text of sub.prints) {
          this.prints.push(text);
          this.options.onPrint(text);
        }
        const value = sub.moduleReturnValue;
        this.moduleCache.set(resolved, value);
        return [value];
      } finally {
        this.loadingModules.delete(resolved);
      }
    }

    if (name === 'if') {
      argcError(2, 3);
      const narrowing = this.analyzeNarrowing(args[0], scope);
      const cond = ev(0);
      const condTrue = this.truthy(cond);
      if (condTrue) {
        return this.withNarrowing(scope, narrowing.then, () => {
          const fnVal = ev(1);
          return this.callThunk(fnVal, [], call);
        });
      }
      if (argCount >= 3) {
        return this.withNarrowing(scope, narrowing.else, () => {
          const fnVal = ev(2);
          return this.callThunk(fnVal, [], call);
        });
      }
      return [NULL_VALUE];
    }

    if (name === 'while') {
      argcError(2, 2);
      const condFn = ev(0);
      const bodyFn = ev(1);
      if (condFn.kind !== 'fn') this.fail('while 的第 1 个参数需要函数', call);
      if (bodyFn.kind !== 'fn') this.fail('while 的第 2 个参数需要函数', call);
      let iterations = 0;
      while (true) {
        const condRaw = this.callThunk(condFn, [], call);
        const condVal = this.singleResultValue(condRaw);
        if (!this.truthy(condVal)) break;
        iterations++;
        if (iterations > this.options.maxLoopIterations) {
          this.failRuntime(`while 循环次数超过上限 ${this.options.maxLoopIterations}`, call);
        }
        this.callThunk(bodyFn, [], call);
      }
      return [NULL_VALUE];
    }

    if (name === 'try') {
      argcError(2, 2);
      const bodyFn = ev(0);
      const handlerFn = ev(1);
      try {
        return this.callThunk(bodyFn, [], call);
      } catch (e) {
        if (e instanceof CompileError) {
          const msg = e.message;
          return this.callThunk(handlerFn, [{ kind: 'str', value: msg }], call);
        }
        throw e;
      }
    }

    if (name === 'line') {
      argcError(0, 0);
      return [{ kind: 'word', name: 'newline' }];
    }

    if (name === 'exp') {
      argcError(2, 2);
      const base = ev(0);
      const powerVal = ev(1);
      const atom = this.operandToXcl(base, call);
      if (powerVal.kind !== 'num') {
        this.fail(`exp 的第 2 个参数需要数字，得到 ${this.displayType(this.valueType(powerVal))}`, call);
      }
      const power = Math.trunc(powerVal.value);
      const sign = power >= 0 ? '+' : '';
      return [{ kind: 'word', name: `exp(${atom} ${sign}${power})` }];
    }

    if (BIN_OPS.has(name)) {
      argcError(2, 3);
      const a = this.operandToXcl(ev(0), call);
      const b = this.operandToXcl(ev(1), call);
      let mod = '';
      if (argCount === 3) {
        const m = ev(2);
        if (m.kind !== 'word') this.fail('XCL 修饰符需要 word', args[2]);
        const allowed = modifiersForXcl(name);
        if (!allowed.includes(m.name)) {
          this.fail(`未知修饰符：${m.name}；可用：${allowed.join(' / ') || '无'}`, args[2]);
        }
        mod = ` ${m.name}`;
      }
      return [{ kind: 'word', name: `${name}(${a} ${b}${mod})` }];
    }

    if (UN_OPS.has(name)) {
      argcError(1, 1);
      const a = this.operandToXcl(ev(0), call);
      return [{ kind: 'word', name: `${name}(${a})` }];
    }

    this.fail(`未实现的内置函数：${name}`, call);
  }

  detailedTypeof(expr: Expr, scope: Scope, v: Value): string | null {
    let binding: Binding | undefined;
    if (expr.kind === 'var') binding = scope.lookup(expr.name);
    if (binding) {
      const effective = binding.narrowed ?? binding.type;
      const resolved = this.tryResolve(effective);
      if (resolved) {
        if (
          resolved.kind === 'object' ||
          resolved.kind === 'modifier' ||
          resolved.kind === 'fn' ||
          resolved.kind === 'record' ||
          resolved.kind === 'literal'
        ) {
          return this.displayType(effective);
        }
        if (
          this.typeParamStack.length > 0 &&
          !(resolved.kind === 'prim' && (resolved.name === 'any' || resolved.name === 'void'))
        ) {
          return this.displayType(resolved);
        }
      }
    }
    if (this.typeParamStack.length > 0 && v.kind === 'object' && v.type) {
      return this.displayType(v.type);
    }
    if (v.kind === 'word' && v.modifierType) return this.displayType(v.modifierType);
    return null;
  }

  castValue(v: Value, target: TypeNode, node?: { line?: number; col?: number }): Value {
    const t = this.resolveType(target);
    const fromType = this.displayType(this.valueType(v));
    const failCast = (to: string): never => this.fail(`cast 无法将 ${fromType} 强制转换为 ${to}`, node);

    if (t.kind === 'modifier') {
      if (v.kind === 'word') {
        const allowed = t.values ?? MODIFIER_WORDS;
        if (allowed.includes(v.name)) return { ...v, modifierType: t };
      }
      return failCast(this.displayType(t));
    }
    if (t.kind === 'prim') {
      switch (t.name) {
        case 'any':
          return v;
        case 'void':
        case 'null':
          return NULL_VALUE;
        case 'word':
          if (v.kind === 'word') return v;
          if (v.kind === 'num') return this.numLiteralToWord(v.literal ? v.raw : String(v.value), node);
          if (v.kind === 'str') {
            if (v.value.length === 0 || /\s/.test(v.value)) failCast('word');
            return { kind: 'word', name: v.value };
          }
          if (v.kind === 'bool') return { kind: 'word', name: v.value ? 'true' : 'false' };
          return failCast('word');
        case 'string':
          if (v.kind === 'str') return v;
          return { kind: 'str', value: this.formatValue(v) };
        case 'number':
          if (v.kind === 'num') return v;
          if (v.kind === 'bool') return { kind: 'num', value: v.value ? 1 : 0, raw: v.value ? '1' : '0', literal: false };
          if (v.kind === 'null') return { kind: 'num', value: 0, raw: '0', literal: false };
          if (v.kind === 'word' || v.kind === 'str') {
            const text = v.kind === 'word' ? v.name : v.value;
            const n = Number(text);
            if (!Number.isFinite(n)) failCast('number');
            return { kind: 'num', value: n, raw: String(n), literal: false };
          }
          return failCast('number');
        case 'bool':
          return { kind: 'bool', value: this.truthy(v) };
        case 'object':
          return v.kind === 'object' ? v : failCast('object');
        case 'function':
          return v.kind === 'fn' || v.kind === 'builtin' ? v : failCast('function');
      }
    }
    if (t.kind === 'literal') {
      const prim: TypeNode = { kind: 'prim', name: t.valueType };
      const converted = this.castValue(v, prim, node);
      if (this.valueMatchesLiteral(converted, t)) return converted;
      return failCast(this.displayType(t));
    }
    if (t.kind === 'fn') {
      if (v.kind === 'fn' && this.runtimeFnParamsMatch(v, t)) return v;
      return failCast(this.displayType(t));
    }
    if (t.kind === 'record') {
      if (v.kind !== 'object') return failCast(this.displayType(t));
      const entries = new Map<string, Value>();
      for (const [key, val] of v.entries) {
        if (!this.objectKeyAllowed(key, t.key)) return failCast(this.displayType(t));
        entries.set(key, this.castValue(val, t.value, node));
      }
      return { kind: 'object', entries, type: t };
    }
    if (t.kind === 'object') {
      if (v.kind !== 'object') return failCast(this.displayType(t));
      return { ...v, type: t };
    }
    if (t.kind === 'array') {
      if (v.kind !== 'array') return failCast(this.displayType(t));
      const items = v.items.map((item) => this.castValue(item, t.elem, node));
      return { kind: 'array', items, elemType: this.resolveType(t.elem), fixedLen: t.length };
    }
    if (t.kind === 'union') {
      if (this.valueMatchesType(v, t)) return v;
      for (const member of t.members) {
        try {
          return this.castValue(v, member, node);
        } catch {
          // 尝试下一个联合成员
        }
      }
      return failCast(this.displayType(t));
    }
    return failCast(this.displayType(t));
  }

  operandToXcl(v: Value, node?: { line?: number; col?: number }): string {
    if (v.kind === 'word') {
      if (v.name === 'newline') this.fail('newline 只能出现在顶层词流中，不能作为字形参数', node);
      return v.name;
    }
    if (v.kind === 'num' && v.literal) {
      const w = this.numLiteralToWord(v.raw, node);
      return w.kind === 'word' ? w.name : v.raw;
    }
    this.fail(
      `XCL 结构函数需要 word 参数，得到类型 ${this.displayType(this.valueType(v))}`,
      node,
    );
  }

  truthy(v: Value): boolean {
    if (v.kind === 'bool') return v.value;
    if (v.kind === 'null') return false;
    if (v.kind === 'num') return v.value !== 0;
    if (v.kind === 'str') return v.value.length > 0;
    if (v.kind === 'array') return v.items.length > 0;
    if (v.kind === 'object') return v.entries.size > 0;
    return true;
  }

  deepEqual(a: Value, b: Value): boolean {
    if (a.kind !== b.kind) {
      if (a.kind === 'num' && b.kind === 'num') return a.value === b.value;
      return false;
    }
    switch (a.kind) {
      case 'word':
        return a.name === (b as typeof a).name;
      case 'num':
        return a.value === (b as typeof a).value;
      case 'str': {
        const bb = b as typeof a;
        if (a.value === bb.value) return true;
        if (a.typeCategory && bb.value === a.typeCategory) return true;
        if (bb.typeCategory && a.value === bb.typeCategory) return true;
        return false;
      }
      case 'bool':
        return a.value === (b as typeof a).value;
      case 'null':
        return true;
      case 'array': {
        const bb = b as typeof a;
        if (a.items.length !== bb.items.length) return false;
        return a.items.every((it, i) => this.deepEqual(it, bb.items[i]));
      }
      case 'object': {
        const bb = b as typeof a;
        if (a.entries.size !== bb.entries.size) return false;
        for (const [key, val] of a.entries) {
          if (!bb.entries.has(key)) return false;
          if (!this.deepEqual(val, bb.entries.get(key)!)) return false;
        }
        return true;
      }
      case 'fn':
        return a === (b as typeof a);
      case 'builtin':
        return a.name === (b as typeof a).name;
      case 'multi': {
        const bb = b as typeof a;
        if (a.items.length !== bb.items.length) return false;
        return a.items.every((it, i) => this.deepEqual(it, bb.items[i]));
      }
    }
  }

  typeofValue(v: Value): string {
    switch (v.kind) {
      case 'word':
        return v.modifierType ? 'modifier' : 'word';
      case 'num':
        return 'number';
      case 'str':
        return 'string';
      case 'bool':
        return 'bool';
      case 'null':
        return 'null';
      case 'array':
        return 'array';
      case 'fn':
      case 'builtin':
        return 'function';
      case 'object':
        return 'object';
      case 'multi':
        return 'multi';
    }
  }

  formatValue(v: Value): string {
    switch (v.kind) {
      case 'word':
        return v.name;
      case 'num':
        return String(v.value);
      case 'str':
        return v.value;
      case 'bool':
        return v.value ? 'true' : 'false';
      case 'null':
        return 'null';
      case 'array':
        return `[${v.items.map((it) => this.formatValue(it)).join(' ')}]`;
      case 'fn':
        return '<fn>';
      case 'builtin':
        return `<fn:${v.name}>`;
      case 'object':
        return `{ ${[...v.entries.entries()]
          .map(([k, val]) => `${JSON.stringify(k)}: ${this.formatNestedValue(val)}`)
          .join(', ')} }`;
      case 'multi':
        return v.items.map((it) => this.formatValue(it)).join(' ');
    }
  }

  formatNestedValue(v: Value): string {
    if (v.kind === 'str') return JSON.stringify(v.value);
    if (v.kind === 'array') return `[${v.items.map((it) => this.formatNestedValue(it)).join(' ')}]`;
    if (v.kind === 'object') {
      return `{ ${[...v.entries.entries()]
        .map(([k, val]) => `${JSON.stringify(k)}: ${this.formatNestedValue(val)}`)
        .join(', ')} }`;
    }
    return this.formatValue(v);
  }

  /* ---------------- 输出 ---------------- */

  expandValueForEmit(v: Value): Value[] {
    if (v.kind === 'multi') return v.items;
    return [v];
  }

  emitValue(v: Value, node?: { line?: number; col?: number; length?: number }): void {
    if (v.kind === 'multi') {
      for (const item of v.items) this.emitValue(item, node);
      return;
    }
    const loc =
      node?.line !== undefined
        ? { line: node.line, col: node.col ?? 1, length: node.length }
        : {};
    if (v.kind === 'word') {
      if (v.name === 'newline') this.pushOutput({ kind: 'line', text: 'line()', ...loc });
      else this.pushOutput({ kind: 'word', text: v.name, ...loc });
      return;
    }
    if (v.kind === 'num' && v.literal) {
      // 顶层词流只接受 word；有效的 XCL 数字词（0-6、1e1 等）按词形直接输出，不必手写 toWord。
      const word = this.numLiteralToWord(v.raw, node);
      this.pushOutput({ kind: 'word', text: word.kind === 'word' ? word.name : String(v.value), ...loc });
      return;
    }
    if (v.kind === 'array') {
      let elemType: TypeNode | null = null;
      try {
        elemType = this.resolveType(v.elemType);
      } catch {
        elemType = null;
      }
      if (elemType && elemType.kind === 'prim' && elemType.name === 'word') {
        for (const item of v.items) this.emitValue(item, node);
        return;
      }
    }
    this.fail(`类型 ${this.displayType(this.valueType(v))} 不能插入到顶层`, node);
  }

  pushOutput(item: OutputItem): void {
    this.output.push(item);
    this.outputGroups[this.outputGroups.length - 1].push(item);
  }

  formatOutput(): string {
    this.lastOutputLineSources = [];
    this.lastOutputWordSources = [];
    if (this.output.length === 0) return '';
    const lines: string[] = [];
    const flush = (cur: OutputItem[]) => {
      if (cur.length === 0) return;
      const rendered = cur.map((item) => (item.kind === 'line' ? 'line()' : (item.text ?? '')));
      const xclLine = lines.length + 1;
      let xclCol = 1;
      for (let i = 0; i < cur.length; i++) {
        const item = cur[i];
        const text = rendered[i];
        if (item.line !== undefined) {
          this.lastOutputWordSources.push({
            xclLine,
            xclCol,
            xclLength: text.length,
            line: item.line,
            col: item.col ?? 1,
            length: item.length,
            file: item.file,
          });
        }
        xclCol += text.length + 1;
      }
      lines.push(rendered.join(' '));
      const source = cur.find((item) => item.line !== undefined);
      if (source && source.line !== undefined) {
        this.lastOutputLineSources.push({
          line: source.line,
          col: source.col ?? 1,
          length: source.length,
          file: source.file,
        });
      } else {
        this.lastOutputLineSources.push({ line: 1, col: 1 });
      }
    };
    for (const group of this.outputGroups) {
      let cur: OutputItem[] = [];
      for (const item of group) {
        if (item.kind === 'line') {
          cur.push(item);
          flush(cur);
          cur = [];
        } else {
          cur.push(item);
        }
      }
      flush(cur);
    }
    return lines.length > 0 ? lines.join('\n') + '\n' : '';
  }
}

export function compileExcl(source: string, options: CompileOptions = {}): CompileResult {
  return new Compiler(options).compile(source);
}