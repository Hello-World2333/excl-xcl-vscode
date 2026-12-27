import fs from 'node:fs';
import path from 'node:path';

export interface IncludeDiagnostic {
  line: number;
  col: number;
  length?: number;
  message: string;
  /** 诊断实际所属的源文件（包含出错指令内的文件）。 */
  file?: string;
}

export interface IncludeLineOrigin {
  file: string | null;
  line: number;
}

function unescapeIncludePath(raw: string): string {
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch !== '\\') {
      out += ch;
      continue;
    }
    const esc = raw[++i] ?? '';
    if (esc === 'n') out += '\n';
    else if (esc === 't') out += '\t';
    else if (esc === 'r') out += '\r';
    else if (esc === '"') out += '"';
    else if (esc === '\\') out += '\\';
    else if (esc === '0') out += '\0';
    else if (esc === 'u' && /^[0-9a-fA-F]{4}$/.test(raw.slice(i + 1, i + 5))) {
      out += String.fromCharCode(parseInt(raw.slice(i + 1, i + 5), 16));
      i += 4;
    } else {
      out += esc;
    }
  }
  return out;
}

/**
 * 把 #include "文件" 在词法分析前直接文本展开到指令所在位置。
 * 扫描时跳过字符串、行注释、块注释；相对路径按当前文件所在目录解析。
 */
export function expandIncludesDetailed(
  source: string,
  filePath: string | null,
  diagnostics: IncludeDiagnostic[],
  stack: string[] = [],
  readFile?: (filePath: string) => string | undefined,
): { text: string; lineOrigins: IncludeLineOrigin[] } {
  const currentPath = filePath ? path.resolve(filePath) : null;
  const chain = currentPath ? [...stack, currentPath] : stack;
  const baseDir = currentPath ? path.dirname(currentPath) : process.cwd();
  const out: string[] = [];
  const lineOrigins: IncludeLineOrigin[] = [];
  let currentOrigin: IncludeLineOrigin | null = null;
  let atLineStart = true;
  /** 追加文本；每个字符的来源行由 origin 决定，遇到换行时记录当前行来源。 */
  const pushText = (text: string, origin: IncludeLineOrigin) => {
    for (let k = 0; k < text.length; k++) {
      const ch = text[k];
      if (atLineStart) {
        currentOrigin = origin;
        atLineStart = false;
      }
      out.push(ch);
      if (ch === '\n') {
        lineOrigins.push(currentOrigin ?? origin);
        currentOrigin = null;
        atLineStart = true;
      }
    }
  };
  const pushExpanded = (
    expanded: { text: string; lineOrigins: IncludeLineOrigin[] },
    fallback: IncludeLineOrigin,
  ) => {
    const parts = expanded.text.split('\n');
    for (let li = 0; li < parts.length; li++) {
      const origin = expanded.lineOrigins[li] ?? fallback;
      if (li > 0) pushText('\n', origin);
      if (parts[li].length > 0) pushText(parts[li], origin);
    }
  };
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
  const copy = (n: number) => {
    for (let k = 0; k < n; k++) {
      pushText(source[i] ?? '', { file: currentPath, line });
      advance();
    }
  };

  while (i < source.length) {
    const ch = source[i];

    if (ch === '"') {
      // 原样复制字符串，避免把字符串里的 #include 当指令。
      copy(1);
      while (i < source.length) {
        const c = source[i];
        if (c === '\\') {
          copy(Math.min(2, source.length - i));
          continue;
        }
        if (c === '"') {
          copy(1);
          break;
        }
        if (c === '\n') break;
        copy(1);
      }
      continue;
    }

    if (source.startsWith('//', i)) {
      while (i < source.length && source[i] !== '\n') copy(1);
      continue;
    }

    if (source.startsWith('/*', i)) {
      copy(2);
      while (i < source.length && !source.startsWith('*/', i)) copy(1);
      if (source.startsWith('*/', i)) copy(2);
      continue;
    }

    if (ch === '#' && /^#include\b/.test(source.slice(i))) {
      const startLine = line;
      const startCol = col;
      let end = source.indexOf('\n', i);
      if (end < 0) end = source.length;
      const directive = source.slice(i, end);
      const rest = directive.slice('#include'.length);
      const match = /^\s*"((?:\\.|[^"\\])*)"\s*(?:\/\/.*)?$/.exec(rest.replace(/\r$/, ''));
      if (!match) {
        diagnostics.push({
          line: startLine,
          col: startCol,
          length: Math.max(1, end - i),
          message: '#include 语法应为 #include "文件"',
          file: currentPath ?? undefined,
        });
        advance(end - i);
        continue;
      }
      const includeName = unescapeIncludePath(match[1]);
      const target = path.isAbsolute(includeName)
        ? path.resolve(includeName)
        : path.resolve(baseDir, includeName);
      if (chain.includes(target)) {
        diagnostics.push({
          line: startLine,
          col: startCol,
          length: Math.max(1, end - i),
          message: `#include 循环包含：${includeName}`,
          file: currentPath ?? undefined,
        });
        advance(end - i);
        continue;
      }
      let includedSource: string | null = null;
      if (readFile) {
        const content = readFile(target);
        includedSource = typeof content === 'string' ? content : null;
      } else {
        try {
          if (fs.statSync(target).isFile()) includedSource = fs.readFileSync(target, 'utf8');
        } catch {
          includedSource = null;
        }
      }
      if (includedSource === null) {
        diagnostics.push({
          line: startLine,
          col: startCol,
          length: Math.max(1, end - i),
          message: `#include 文件不存在：${includeName}`,
          file: currentPath ?? undefined,
        });
        advance(end - i);
        continue;
      }
      const expanded = expandIncludesDetailed(includedSource, target, diagnostics, chain, readFile);
      pushExpanded(expanded, { file: currentPath, line: startLine });
      advance(end - i);
      continue;
    }

    copy(1);
  }

  if (atLineStart) {
    if (lineOrigins.length > 0) {
      lineOrigins.push(currentOrigin ?? lineOrigins[lineOrigins.length - 1]);
    }
  } else {
    lineOrigins.push(currentOrigin ?? { file: currentPath, line });
  }
  return { text: out.join(''), lineOrigins };
}

/** 兼容旧调用方式：只返回展开后的文本。 */
export function expandIncludes(
  source: string,
  filePath: string | null,
  diagnostics: IncludeDiagnostic[],
  stack: string[] = [],
  readFile?: (filePath: string) => string | undefined,
): string {
  return expandIncludesDetailed(source, filePath, diagnostics, stack, readFile).text;
}
