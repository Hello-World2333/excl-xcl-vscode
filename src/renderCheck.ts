import type { CompileResult, OutputLineSource, OutputWordSource } from './vendor/excl/compiler.ts';
import type { Dictionary } from './vendor/xcl/dictionary.ts';
import { evalNode, parseDslResult } from './vendor/xcl/dsl.ts';

export interface XclRenderIssue {
  message: string;
  pos: number;
  end: number;
}

export interface XclLineCol {
  line: number;
  col: number;
}

/** 把 XCL 文本里的字符偏移换算成 1 基行列。 */
export function xclLineColAt(source: string, pos: number): XclLineCol {
  const clamped = Math.max(0, Math.min(pos, source.length));
  let line = 1;
  let lineStart = 0;
  for (let i = 0; i < clamped; i++) {
    if (source[i] === '\n') {
      line += 1;
      lineStart = i + 1;
    }
  }
  return { line, col: clamped - lineStart + 1 };
}

/** 与实时预览/CLI 相同的可渲染性检查；返回第一个错误（带 XCL 字符偏移）。 */
export function checkXclRenderable(source: string, dict: Dictionary): XclRenderIssue | null {
  if (!source.trim()) return { message: '请输入 XCL', pos: 0, end: 0 };
  const parsed = parseDslResult(source, dict);
  if (parsed.errors.length > 0) {
    const first = parsed.errors[0];
    return { message: first.message, pos: first.pos, end: first.end };
  }
  let total = 0;
  for (const node of parsed.nodes) {
    if (node.kind === 'line') continue;
    try {
      const shape = evalNode(node, dict);
      total += shape.length;
      for (const stroke of shape) {
        for (const point of stroke) {
          if (point.some((c) => !Number.isFinite(c))) {
            return { message: '字形包含无效坐标', pos: 0, end: 0 };
          }
        }
      }
    } catch (error) {
      return { message: error instanceof Error ? error.message : String(error), pos: 0, end: 0 };
    }
  }
  if (total === 0) return { message: 'XCL 必须包含可见字形', pos: 0, end: 0 };
  if (total > 16384) return { message: 'XCL 展开后总计不能超过 16384 笔画', pos: 0, end: 0 };
  return null;
}

export interface ExclSourceLocation {
  line: number;
  col: number;
  length?: number;
  file?: string;
}

function isXclWordChar(ch: string | undefined): boolean {
  return !!ch && /[A-Za-z0-9_.-]/.test(ch);
}

function xclTokenAround(source: string, pos: number): string {
  const clamped = Math.max(0, Math.min(pos, source.length));
  let start = clamped;
  let end = clamped;
  while (start > 0 && isXclWordChar(source[start - 1])) start -= 1;
  while (end < source.length && isXclWordChar(source[end])) end += 1;
  return source.slice(start, end);
}

function findWholeToken(lineText: string, token: string, fromIndex: number, maxEnd?: number): number {
  let at = lineText.indexOf(token, fromIndex);
  while (at >= 0) {
    const end = at + token.length;
    if (maxEnd !== undefined && end > maxEnd) return -1;
    const beforeOk = at === 0 || !isXclWordChar(lineText[at - 1]);
    const afterOk = end >= lineText.length || !isXclWordChar(lineText[end]);
    if (beforeOk && afterOk) return at;
    at = lineText.indexOf(token, at + 1);
  }
  return -1;
}

/**
 * 把 XCL 输出中的字符偏移映射回 EXCL 源码位置。
 * 优先用编译结果里的 xclWordSources 按输出词精确定位；旧结果没有词级映射时退回 xclLineSources，
 * 并在源码行里按完整词边界查找（避免把 tran 误匹配到前面 translate 的前缀）。
 */
export function mapXclPosToExclSource(
  xcl: string,
  pos: number,
  lineSources: OutputLineSource[] | undefined,
  readLine: (file: string | undefined, line: number) => string | undefined,
  wordSources?: OutputWordSource[],
): ExclSourceLocation {
  const clampedPos = Math.max(0, Math.min(pos, xcl.length));
  const xclPos = xclLineColAt(xcl, clampedPos);
  const wordSource = wordSources?.find(
    (ws) =>
      ws.xclLine === xclPos.line &&
      xclPos.col >= ws.xclCol &&
      xclPos.col < ws.xclCol + Math.max(1, ws.xclLength),
  );
  const lineSource = lineSources?.[xclPos.line - 1];
  const base = wordSource ?? lineSource;
  if (!base) return { line: 1, col: 1 };
  let col = base.col;
  let length = base.length;
  const lineText = readLine(base.file, base.line);
  if (lineText) {
    const token = xclTokenAround(xcl, clampedPos);
    if (token) {
      const startIndex = Math.max(0, col - 1);
      const maxEnd = base.length !== undefined ? startIndex + base.length : undefined;
      const foundAt = findWholeToken(lineText, token, startIndex, maxEnd);
      if (foundAt >= 0) {
        col = foundAt + 1;
        length = token.length;
      } else if (wordSource && wordSource.length === undefined) {
        length = token.length;
      }
    }
  }
  return { line: base.line, col, length, file: base.file };
}

/** 读取映射所需源码行的通用助手；file 为空时读主文件。 */
export function makeSourceLineReader(
  mainText: string,
  mainPath: string | undefined,
  readExternal: (filePath: string) => string | undefined,
): (file: string | undefined, line: number) => string | undefined {
  const mainLines = mainText.split('\n');
  const cache = new Map<string, string[]>();
  return (file, line) => {
    if (!file || !mainPath || file === mainPath) return mainLines[line - 1];
    let lines = cache.get(file);
    if (!lines) {
      const content = readExternal(file);
      if (content === undefined) return undefined;
      lines = content.split('\n');
      cache.set(file, lines);
    }
    return lines[line - 1];
  };
}

export function lineSourcesOfResult(result: CompileResult): OutputLineSource[] | undefined {
  return result.xclLineSources;
}

export function wordSourcesOfResult(result: CompileResult): OutputWordSource[] | undefined {
  return result.xclWordSources;
}
