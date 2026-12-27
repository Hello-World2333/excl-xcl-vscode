import type { Dictionary } from './vendor/xcl/dictionary.ts';
import { evalNode, parseDslResult, type Node } from './vendor/xcl/dsl.ts';
import type { Shape } from './vendor/xcl/geometry.ts';
import { sentenceToSvg } from './vendor/xcl/render.ts';
import { visualShape } from './vendor/xcl/visualShape.ts';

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
  const parsed = parseDslResult(source, dict);
  if (parsed.errors.length > 0) {
    const first = parsed.errors[0];
    return { svg: '', error: `${first.message}（位置 ${first.pos}）`, warnings };
  }
  let total = 0;
  for (const node of parsed.nodes) {
    if (node.kind === 'line') continue;
    try {
      const shape = evalNode(node, dict);
      total += shape.length;
      if (node.kind === 'exp' && Math.abs(node.power) > 64) warnings.push('指数绝对值不能超过 64');
    } catch (error) {
      return { svg: '', error: error instanceof Error ? error.message : String(error), warnings };
    }
  }
  if (total === 0) return { svg: '', error: 'XCL 必须包含可见字形', warnings };
  if (total > 16384) return { svg: '', error: 'XCL 展开后总计不能超过 16384 笔画', warnings };
  try {
    const svg = sentenceToSvg(nodesToRows(parsed.nodes, dict), {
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