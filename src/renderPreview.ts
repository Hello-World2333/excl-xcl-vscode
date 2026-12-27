import type { Dictionary } from './vendor/xcl/dictionary.ts';
import { parseDslResult, type Node } from './vendor/xcl/dsl.ts';
import type { Shape } from './vendor/xcl/geometry.ts';
import { sentenceToSvg } from './vendor/xcl/render.ts';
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
}

export interface RenderPreviewResult {
  svg: string;
  error?: string;
  warnings: string[];
}

function nodesToRows(nodes: Node[], dict: Dictionary): Shape[][] {
  const rows: Shape[][] = [[]];
  for (const node of nodes) {
    if (node.kind === 'line') rows.push([]);
    else if (node.kind === 'blank') rows[rows.length - 1].push([]);
    else rows[rows.length - 1].push(visualShape(node, dict, { sentence: true }));
  }
  return rows;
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
    const svg = sentenceToSvg(nodesToRows(nodes, dict), {
      cell: options.cell ?? 96,
      padding: options.padding ?? 8,
      stroke: options.stroke ?? 'currentColor',
      background: options.background ?? 'transparent',
      strokeWidth: options.strokeWidth ?? 0.068,
      lineSpacing: options.lineSpacing,
      letterSpacing: options.letterSpacing,
    });
    return { svg, warnings };
  } catch (error) {
    return { svg: '', error: error instanceof Error ? error.message : String(error), warnings };
  }
}