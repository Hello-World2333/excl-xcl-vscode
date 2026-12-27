export type TokenType = 'ident' | 'number' | 'string' | 'punct' | 'eof';

export interface Token {
  type: TokenType;
  /** 标识符/标点文本；字符串为解码后的内容；数字为原始文本。 */
  value: string;
  raw?: string;
  num?: number;
  line: number;
  col: number;
}

export interface LexDiagnostic {
  line: number;
  col: number;
  length?: number;
  message: string;
}

export interface MacroDef {
  /** 宏名文本（键记号紧贴拼接）。 */
  key: string;
  /** 组成宏名的单个/多个紧贴记号。 */
  keyTokens: Token[];
  /** 宏替换序列。 */
  replacement: Token[];
}

export interface LexResult {
  tokens: Token[];
  macros: Map<string, MacroDef>;
  diagnostics: LexDiagnostic[];
}

const PUNCT3 = ['...'];
const PUNCT2 = [':='];
const PUNCT1 = new Set('()[]{}<>=:$,.|-@?+*/%'.split(''));

function cloneToken(t: Token): Token {
  return { ...t };
}

/** 词法分析器。支持 // 与 /* *\/ 注释，以及 #define 模板宏。 */
export function lex(source: string): LexResult {
  const tokens: Token[] = [];
  const macros = new Map<string, MacroDef>();
  const diagnostics: LexDiagnostic[] = [];
  let i = 0;
  let line = 1;
  let col = 1;

  const advance = (n = 1) => {
    for (let k = 0; k < n; k++) {
      if (source[i] === '\n') {
        line++;
        col = 1;
      } else {
        col++;
      }
      i++;
    }
  };
  const peek = (off = 0) => source[i + off] ?? '';
  const startsWith = (s: string) => source.startsWith(s, i);

  const readString = (): { value: string; raw: string } | null => {
    const startLine = line;
    const startCol = col;
    const start = i;
    advance(); // opening quote
    let out = '';
    while (i < source.length) {
      const ch = source[i];
      if (ch === '"') {
        advance();
        return { value: out, raw: source.slice(start, i) };
      }
      if (ch === '\n') {
        diagnostics.push({ line: startLine, col: startCol, length: Math.max(1, col - startCol), message: '字符串没有闭合' });
        return { value: out, raw: source.slice(start, i) };
      }
      if (ch === '\\') {
        advance();
        const esc = source[i];
        if (esc === 'n') out += '\n';
        else if (esc === 't') out += '\t';
        else if (esc === 'r') out += '\r';
        else if (esc === '"') out += '"';
        else if (esc === '\\') out += '\\';
        else if (esc === '0') out += '\0';
        else if (esc === 'u' && /^[0-9a-fA-F]{4}$/.test(source.slice(i + 1, i + 5))) {
          out += String.fromCharCode(parseInt(source.slice(i + 1, i + 5), 16));
          advance(4);
        } else {
          out += esc ?? '';
        }
        if (i < source.length) advance();
        continue;
      }
      out += ch;
      advance();
    }
    diagnostics.push({ line: startLine, col: startCol, length: Math.max(1, col - startCol), message: '字符串没有闭合' });
    return { value: out, raw: source.slice(start, i) };
  };

  const lexLineTokens = (text: string, baseLine: number, baseCol: number): Token[] => {
    // 用于 #define 右侧表达式：复用 lex，但关闭指令支持并调整行列。
    const sub = lex(text);
    for (const d of sub.diagnostics) diagnostics.push(d);
    return sub.tokens.map((t) => {
      if (t.type === 'eof') return t;
      const tok = cloneToken(t);
      tok.line = baseLine;
      tok.col = baseCol + (t.col - 1);
      return tok;
    });
  };

  while (i < source.length) {
    const ch = source[i];

    // 空白
    if (/\s/.test(ch)) {
      advance();
      continue;
    }

    // 行注释
    if (startsWith('//')) {
      while (i < source.length && source[i] !== '\n') advance();
      continue;
    }

    // 块注释
    if (startsWith('/*')) {
      const startLine = line;
      const startCol = col;
      advance(2);
      let closed = false;
      while (i < source.length) {
        if (startsWith('*/')) {
          advance(2);
          closed = true;
          break;
        }
        advance();
      }
      if (!closed) diagnostics.push({ line: startLine, col: startCol, length: Math.max(1, col - startCol), message: '块注释没有闭合' });
      continue;
    }

    // 预处理指令 #define（只能从任意空白处开始，读完本行）
    if (ch === '#' && /^#define\b/.test(source.slice(i))) {
      const startLine = line;
      const startCol = col;
      let end = source.indexOf('\n', i);
      if (end < 0) end = source.length;
      const directiveText = source.slice(i, end);
      advance(end - i);
      const body = directiveText.slice('#define'.length).trim();
      if (!body) {
        diagnostics.push({ line: startLine, col: startCol, length: 7, message: '#define 缺少宏名' });
        continue;
      }
      const sub = lex(body);
      for (const d of sub.diagnostics) diagnostics.push({ ...d, line: startLine, col: startCol });
      const parts = sub.tokens.filter((t) => t.type !== 'eof');
      if (parts.length === 0) {
        diagnostics.push({ line: startLine, col: startCol, length: 7, message: '#define 缺少宏名' });
        continue;
      }
      // 宏名是 #define 后、第一段空白前的连续记号序列（可含多个紧贴标点，如 ::、:::、->）。
      const keyTokens = [parts[0]];
      let prev = parts[0];
      for (let p = 1; p < parts.length; p++) {
        const cur = parts[p];
        const prevText = prev.raw ?? prev.value;
        if (prev.line !== cur.line || cur.col !== prev.col + prevText.length) break;
        keyTokens.push(cur);
        prev = cur;
      }
      const replacement = parts.slice(keyTokens.length).map(cloneToken);
      const key = keyTokens.map((t) => t.raw ?? t.value).join('');
      if (replacement.length === 0) {
        diagnostics.push({ line: startLine, col: startCol, length: Math.max(1, directiveText.length), message: `#define ${key} 缺少替换内容` });
        continue;
      }
      const tokenSig = (t: Token) => `${t.type}:${t.raw ?? t.value}`;
      const containsKey = (() => {
        for (let start = 0; start + keyTokens.length <= replacement.length; start++) {
          let match = true;
          for (let k = 0; k < keyTokens.length; k++) {
            const cur = replacement[start + k];
            if (tokenSig(cur) !== tokenSig(keyTokens[k])) {
              match = false;
              break;
            }
            if (k > 0) {
              const before = replacement[start + k - 1];
              if (before.line !== cur.line || cur.col !== before.col + (before.raw ?? before.value).length) {
                match = false;
                break;
              }
            }
          }
          if (match) return true;
        }
        return false;
      })();
      if (containsKey) {
        diagnostics.push({
          line: startLine,
          col: startCol,
          length: Math.max(1, directiveText.length),
          message: `#define ${key} 的替换内容包含宏名自身，会导致无限递归展开`,
        });
        continue;
      }
      macros.set(key, {
        key,
        keyTokens: keyTokens.map(cloneToken),
        replacement: replacement.map((t) => ({ ...t, line: startLine, col: startCol })),
      });
      continue;
    }

    // #include 指令：编译器在词法前展开；这里保留一个记号用于 LSP/语法高亮识别。
    if (ch === '#' && /^#include\b/.test(source.slice(i))) {
      const startLine = line;
      const startCol = col;
      const raw = '#include';
      tokens.push({ type: 'ident', value: raw, raw, line: startLine, col: startCol });
      advance(raw.length);
      continue;
    }

    if (ch === '"') {
      const startLine = line;
      const startCol = col;
      const str = readString()!;
      tokens.push({ type: 'string', value: str.value, raw: str.raw, line: startLine, col: startCol });
      continue;
    }

    // 数字：支持 1e1 / 1en1（XCL 指数词形）以及普通小数。
    const isNegNumber = ch === '-' && /[0-9]/.test(peek(1));
    if (/[0-9]/.test(ch) || isNegNumber) {
      const startLine = line;
      const startCol = col;
      const rest = source.slice(i);
      const m = /^[+-]?[0-9]+(?:\.[0-9]+)?(?:en[0-9]+|e[+-]?[0-9]+)?/.exec(rest);
      if (m) {
        let raw = m[0];
        let numText = raw;
        if (/en[0-9]+$/i.test(numText)) {
          numText = numText.replace(/en([0-9]+)$/i, 'e-$1');
        }
        const num = Number(numText);
        if (!Number.isFinite(num)) {
          diagnostics.push({ line: startLine, col: startCol, length: Math.max(1, raw.length), message: `无效数字：${raw}` });
        }
        // 数字后面紧跟标识符/数字说明词法边界不合法，但交给后续诊断。
        tokens.push({ type: 'number', value: raw, raw, num, line: startLine, col: startCol });
        advance(raw.length);
        continue;
      }
    }

    // 标识符
    if (/[A-Za-z_]/.test(ch)) {
      const startLine = line;
      const startCol = col;
      const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(source.slice(i));
      const text = m ? m[0] : ch;
      tokens.push({ type: 'ident', value: text, line: startLine, col: startCol });
      advance(text.length);
      continue;
    }

    // 三字符/双字符标点
    let matched = '';
    for (const p of PUNCT3) if (startsWith(p)) matched = p;
    if (!matched) for (const p of PUNCT2) if (startsWith(p)) matched = p;
    if (matched) {
      tokens.push({ type: 'punct', value: matched, line, col });
      advance(matched.length);
      continue;
    }

    if (PUNCT1.has(ch)) {
      tokens.push({ type: 'punct', value: ch, line, col });
      advance();
      continue;
    }

    diagnostics.push({ line, col, length: 1, message: `未预期的符号：${JSON.stringify(ch)}` });
    advance();
  }

  tokens.push({ type: 'eof', value: '', line, col });
  return { tokens, macros, diagnostics };
}