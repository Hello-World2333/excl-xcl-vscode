import type { Dictionary } from './vendor/xcl/dictionary.ts';
import { nodeToDsl, parseDslResult, type Node } from './vendor/xcl/dsl.ts';
import type { Shape } from './vendor/xcl/geometry.ts';
import { sentenceMetrics, sentenceToSvg } from './vendor/xcl/render.ts';
import { visualShape } from './vendor/xcl/visualShape.ts';
import { checkXclRenderable, xclLineColAt } from './renderCheck.ts';

export interface RenderPreviewOptions {
  cell?: number;
  padding?: number;
  stroke?: string;
  background?: string;
  strokeWidth?: number;
  lineSpacing?: number;
  letterSpacing?: number;
  /** 字形 XCL 记号 → 中文备注；启用时在字形下方绘制备注格。 */
  notes?: Record<string, string> | Map<string, string>;
}

export interface RenderPreviewResult {
  svg: string;
  error?: string;
  warnings: string[];
}

interface PreviewCell {
  shape: Shape;
  token?: string;
}

function nodesToRows(nodes: Node[], dict: Dictionary): PreviewCell[][] {
  const rows: PreviewCell[][] = [[]];
  for (const node of nodes) {
    if (node.kind === 'line') rows.push([]);
    else if (node.kind === 'blank') rows[rows.length - 1].push({ shape: [] });
    else rows[rows.length - 1].push({
      shape: visualShape(node, dict, { sentence: true }),
      token: nodeToDsl(node),
    });
  }
  return rows;
}

/** 收集渲染结果中每个非空字形的 XCL 记号，用于向 XWiki 批量查询备注。 */
export function collectXclTokens(source: string, dict: Dictionary): string[] {
  const nodes = parseDslResult(source, dict).nodes;
  const tokens: string[] = [];
  for (const node of nodes) {
    if (node.kind === 'blank' || node.kind === 'line') continue;
    tokens.push(nodeToDsl(node));
  }
  return tokens;
}

function noteFontScale(text: string): number {
  const units = [...text.trim()].reduce(
    (sum, ch) => sum + (/[\u2E80-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF]/u.test(ch) ? 1 : 0.55),
    0,
  );
  if (units <= 0) return 1;
  const fits = (scale: number) => {
    const perLine = 0.9 / (0.3 * scale);
    const lines = Math.max(1, Math.ceil(units / perLine - 1e-9));
    return lines * 0.3 * scale * 1.15 <= 0.5 + 1e-9;
  };
  if (fits(1)) return 1;
  let low = 0.05;
  let high = 1;
  for (let i = 0; i < 24; i++) {
    const mid = (low + high) / 2;
    if (fits(mid)) low = mid;
    else high = mid;
  }
  return Math.round(low * 1000) / 1000;
}

function wrapNoteText(text: string, scale: number): string[] {
  const chars = [...text.trim()];
  if (chars.length === 0) return [];
  const capacity = 3 / scale;
  const lines: string[] = [];
  let current = '';
  let units = 0;
  for (const ch of chars) {
    const width = /[\u2E80-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF]/u.test(ch) ? 1 : 0.55;
    if (current && units + width > capacity + 1e-9) {
      lines.push(current);
      current = '';
      units = 0;
    }
    current += ch;
    units += width;
  }
  if (current) lines.push(current);
  return lines;
}

function escapeXml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function lookupNote(notes: RenderPreviewOptions['notes'], token: string): string | undefined {
  if (!notes) return undefined;
  if (notes instanceof Map) return notes.get(token) ?? undefined;
  return Object.prototype.hasOwnProperty.call(notes, token) ? notes[token] : undefined;
}

/** 与 xcl CLI 相同的校验与渲染流程，供 VS Code 插件和 webview 预览使用。 */
export function renderXclSvg(
  source: string,
  dict: Dictionary,
  options: RenderPreviewOptions = {},
): RenderPreviewResult {
  const warnings: string[] = [];
  if (!source.trim()) return { svg: '', error: '请输入 XCL', warnings };
  const issue = checkXclRenderable(source, dict);
  if (issue) {
    const pos = xclLineColAt(source, issue.pos);
    const where = issue.pos > 0 ? `（第 ${pos.line} 行第 ${pos.col} 列）` : '';
    return { svg: '', error: `${issue.message}${where}`, warnings };
  }
  const parsed = parseDslResult(source, dict);
  const nodes = parsed.nodes;
  for (const node of nodes) {
    if (node.kind === 'exp' && Math.abs(node.power) > 64) warnings.push('指数绝对值不能超过 64');
  }
  try {
    const cell = options.cell ?? 96;
    const padding = options.padding ?? 8;
    const lineSpacing = options.lineSpacing ?? 1.5;
    const letterSpacing = options.letterSpacing ?? 0;
    const cells = nodesToRows(nodes, dict);
    let svg = sentenceToSvg(cells.map((row) => row.map((item) => item.shape)), {
      cell,
      padding,
      stroke: options.stroke ?? 'currentColor',
      background: options.background ?? 'transparent',
      strokeWidth: options.strokeWidth ?? 0.068,
      lineSpacing,
      letterSpacing,
    });
    if (options.notes) {
      const { inset, cellStep, columnStep, rowStep } = sentenceMetrics(cell, lineSpacing, letterSpacing);
      let hasNotes = false;
      const textParts: string[] = [];
      cells.forEach((row, rowIndex) => {
        row.forEach((item, columnIndex) => {
          if (!item.token) return;
          const note = lookupNote(options.notes, item.token);
          if (!note) return;
          const scale = noteFontScale(note);
          const fontSize = cellStep * 0.3 * scale;
          const lineHeight = fontSize * 1.15;
          const lines = wrapNoteText(note, scale);
          if (lines.length === 0) return;
          hasNotes = true;
          const x = padding + columnIndex * columnStep + inset + cell / 2;
          const glyphCenterY = padding + rowIndex * rowStep + inset + cell / 2;
          const noteCenterY = glyphCenterY + cellStep * 0.75;
          const firstLineCenter = noteCenterY - (lines.length * lineHeight) / 2 + lineHeight / 2;
          const tspans = lines
            .map((line, index) => `<tspan x="${round(x)}" y="${round(firstLineCenter + index * lineHeight)}">${escapeXml(line)}</tspan>`)
            .join('');
          textParts.push(
            `<text fill="currentColor" fill-opacity="0.68" font-family="sans-serif" font-size="${round(fontSize)}" text-anchor="middle" dominant-baseline="central">${tspans}</text>`,
          );
        });
      });
      if (hasNotes) {
        const nextHeight = round(padding * 2 + Math.max(1, cells.length) * rowStep);
        svg = svg.replace(
          /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" width="([^"]+)" height="[^"]+" viewBox="0 0 ([^ ]+) [^"]+">/,
          `<svg xmlns="http://www.w3.org/2000/svg" width="$1" height="${nextHeight}" viewBox="0 0 $2 ${nextHeight}">`,
        );
        svg = svg.replace('</svg>', `${textParts.join('')}</svg>`);
      }
    }
    return { svg, warnings };
  } catch (error) {
    return { svg: '', error: error instanceof Error ? error.message : String(error), warnings };
  }
}
function round(value: number): number {
  const rounded = Math.round(value * 10000) / 10000;
  return Object.is(rounded, -0) ? 0 : rounded;
}
