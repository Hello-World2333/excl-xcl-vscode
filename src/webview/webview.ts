import wordsData from '../../data/words.json';
import { dictionaryFromEntries, type WordEntry } from '../vendor/xcl/dictionary.ts';
import { renderXclSvg } from '../renderPreview.ts';
import { QUANTITIES } from './xing/units.ts';
import { selectionConversions, type SelectionConversion } from './xing/unitSelection.ts';

declare function acquireVsCodeApi(): {
  postMessage(message: unknown): void;
  getState(): unknown;
  setState(state: unknown): void;
};

const vscode = acquireVsCodeApi();
const dictionary = dictionaryFromEntries(wordsData as unknown as WordEntry[]);
const initial = ((window as unknown as { __INITIAL__?: { prefill?: string } }).__INITIAL__ ?? {}) as {
  prefill?: string;
};

const app = document.getElementById('app') as HTMLElement;
const modeAttr = document.body.dataset.mode;
const pageMode: 'converter' | 'search' | 'preview' = modeAttr === 'search' ? 'search' : modeAttr === 'preview' ? 'preview' : 'converter';

function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function toast(message: string): void {
  const box = document.createElement('div');
  box.className = 'toast';
  box.textContent = message;
  document.body.appendChild(box);
  const show = () => box.classList.add('show');
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(show);
  else setTimeout(show, 0);
  setTimeout(() => {
    box.classList.remove('show');
    setTimeout(() => box.remove(), 220);
  }, 1600);
}

/* ================================================================== *
 * 换算器
 * ================================================================== */

function directionLabel(conversion: SelectionConversion): string {
  return conversion.direction === 'human-to-xing' ? '人类 → 兴人' : '兴人 → 人类';
}

function unitLabel(unit: { symbol: string; name: string; id: string } | undefined): string {
  if (!unit) return '';
  const token = unit.symbol || unit.id;
  return unit.name && unit.name !== token ? `${token}（${unit.name}）` : token;
}

function conversionCard(conversion: SelectionConversion): string {
  const quantityText = conversion.quantity ? ` · ${escapeHtml(conversion.quantity.label)}` : '';
  const unitsText =
    conversion.fromUnit && conversion.toUnit
      ? `${escapeHtml(unitLabel(conversion.fromUnit))} → ${escapeHtml(unitLabel(conversion.toUnit))}`
      : conversion.input.base === 10
        ? '十进制'
        : '七进制';
  const xcl = conversion.xcl ?? '';
  const preview = xcl
    ? renderXclSvg(xcl, dictionary, {
        cell: 112,
        padding: 12,
        stroke: 'currentColor',
        background: 'transparent',
        strokeWidth: 0.068,
      })
    : null;
  const approximate = conversion.dsl?.kind === 'approximate';
  const note = conversion.dsl?.note ? `<div class="muted small">${escapeHtml(conversion.dsl.note)}</div>` : '';
  return `<article class="result-card">
    <div class="result-card-head">
      <span class="badge ${conversion.direction === 'human-to-xing' ? 'community' : 'game'}">${directionLabel(conversion)}</span>
      <span class="muted">${escapeHtml(unitsText)}${quantityText}</span>
    </div>
    <div class="result-rows">
      <div class="result-row"><span class="row-label">输入</span><code>${escapeHtml(conversion.input.number)}</code><span class="muted">${conversion.input.base === 10 ? 'base 10' : 'base 7'}</span></div>
      <div class="result-row"><span class="row-label">结果</span><span class="result-value">${escapeHtml(conversion.result.text)}</span><span class="muted">base ${conversion.direction === 'human-to-xing' ? 7 : 10}</span></div>
    </div>
    ${
      xcl
        ? `<div class="xcl-output">
            <div class="xcl-output-head">
              <span class="row-label">XCL</span>
              <code class="xcl-source">${escapeHtml(xcl)}</code>
              ${approximate ? '<span class="badge warn-badge">近似 / 精度丢失</span>' : ''}
            </div>
            <div class="glyph-preview">${preview?.svg || `<span class="muted">${escapeHtml(preview?.error ?? '无法预览')}</span>`}</div>
            ${note}
            <div class="actions">
              <button class="primary" data-action="insert" data-text="${escapeHtml(xcl)}">插入到编辑器</button>
              <button data-action="copy" data-text="${escapeHtml(xcl)}">复制 XCL</button>
            </div>
          </div>`
        : ''
    }
  </article>`;
}

function unitReferenceHtml(): string {
  const rows = QUANTITIES.map((quantity) => {
    const human = quantity.human
      .map((unit) => `<span class="unit-chip" title="${escapeHtml(unit.name)}">${escapeHtml(unit.symbol || unit.id)}</span>`)
      .join('');
    const xing = quantity.xing
      .map((unit) => {
        const token = unit.xcl || unit.symbol || unit.id;
        return `<span class="unit-chip xing" title="${escapeHtml(unit.name)}">${escapeHtml(token)}</span>`;
      })
      .join('');
    return `<div class="unit-row"><span class="unit-quantity">${escapeHtml(quantity.label)}</span><span class="unit-units">${human}${xing ? `<span class="unit-divider">↔</span>${xing}` : ''}</span></div>`;
  }).join('');
  return `<details class="unit-reference">
    <summary>可换算的单位写法（数值 + 单位）</summary>
    <div class="unit-grid">${rows}</div>
  </details>`;
}

function renderConverter(prefill: string): void {
  app.innerHTML = `<div class="page">
    <header class="page-header">
      <div>
        <h1>EXCL / XCL 换算器</h1>
        <p class="subtitle">与 linyun-xing-wiki 一致的精确七进制 / 十进制与兴人单位换算；输入后预览 XCL 字形。按 <kbd>Enter</kbd> 插入并自动关闭面板，或点击按钮插入并保留面板。</p>
      </div>
    </header>
    <section class="panel converter-panel">
      <label class="field-label" for="converter-input">人类数值或 XCL 数值（可带单位）</label>
      <input id="converter-input" class="text-input" type="text" autocomplete="off" spellcheck="false"
        placeholder="例如：10、0.(3)、2 m、1e2 kg、2e1 m" value="${escapeHtml(prefill)}">
      <div class="hint-row">
        <span>纯数字会同时给出十进制与七进制换算；带单位时按量纲换算。</span>
        <button class="ghost" id="converter-clear" type="button">清空</button>
      </div>
    </section>
    <section id="converter-results" class="results"></section>
    ${unitReferenceHtml()}
  </div>`;

  const input = document.getElementById('converter-input') as HTMLInputElement;
  const results = document.getElementById('converter-results') as HTMLElement;
  const clear = document.getElementById('converter-clear') as HTMLButtonElement;

  const firstInsertable = (conversions: SelectionConversion[]): SelectionConversion | undefined =>
    conversions.find((entry) => entry.direction === 'human-to-xing' && entry.xcl);

  let currentConversions: SelectionConversion[] = [];
  const update = () => {
    const text = input.value.trim();
    if (!text) {
      currentConversions = [];
      results.innerHTML = `<div class="empty-state">
        <div class="empty-title">等待输入</div>
        <p>试试 <code>10</code>、<code>0.(3)</code>、<code>100 m</code> 或 <code>1e2 kg</code>。</p>
      </div>`;
      return;
    }
    try {
      currentConversions = selectionConversions(text, 200);
    } catch (error) {
      currentConversions = [];
      results.innerHTML = `<div class="error-box">${escapeHtml(error instanceof Error ? error.message : String(error))}</div>`;
      return;
    }
    if (currentConversions.length === 0) {
      results.innerHTML = `<div class="error-box">未识别此输入。可以尝试纯数字（如 <code>10</code>）或数值 + 单位（如 <code>2 m</code>）。</div>`;
      return;
    }
    results.innerHTML = `<div class="result-summary">共 ${currentConversions.length} 个换算结果</div>${currentConversions.map(conversionCard).join('')}`;
  };

  input.addEventListener('input', update);
  input.addEventListener('keydown', (event) => {
    if (
      event.key === 'Enter' &&
      !event.shiftKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey &&
      !event.isComposing
    ) {
      const choice = firstInsertable(currentConversions);
      if (choice?.xcl) {
        event.preventDefault();
        vscode.postMessage({ type: 'insert', text: choice.xcl, replaceSelection: true, closePanel: true });
      }
    }
  });
  clear.addEventListener('click', () => {
    input.value = '';
    update();
    input.focus();
  });
  results.addEventListener('click', (event) => {
    const target = (event.target as HTMLElement).closest('[data-action]') as HTMLElement | null;
    if (!target) return;
    const text = target.dataset.text ?? '';
    const action = target.dataset.action;
    if (action === 'insert') {
      vscode.postMessage({ type: 'insert', text, replaceSelection: true });
      toast(`已发送插入：${text}`);
    } else if (action === 'copy') {
      vscode.postMessage({ type: 'copy', text });
      toast('已复制到剪贴板');
    }
  });

  update();
  input.focus();
  input.select();

  window.addEventListener('message', (event) => {
    const message = event.data as { type?: string; text?: string };
    if (message.type === 'converter.prefill' && typeof message.text === 'string') {
      input.value = message.text;
      update();
      input.focus();
    }
  });
}

/* ================================================================== *
 * XWiki 自造字搜索
 * ================================================================== */

interface SearchDefinition {
  id?: number | null;
  name?: string;
  translation?: string;
  body?: string;
  author?: string;
  source?: string;
  tags?: string[];
}

interface SearchItem {
  id?: number | null;
  xcl?: string;
  kind?: string;
  definitionCount?: number;
  score?: number;
  reason?: string;
  community?: boolean;
  definitions?: SearchDefinition[];
  previewSvg?: string;
  previewError?: string;
}

function searchCard(item: SearchItem, index = 0): string {
  const definitions = item.definitions ?? [];
  const definitionHtml = definitions
    .map((definition) => {
      const title = definition.name ? `<strong>${escapeHtml(definition.name)}</strong>` : '';
      const translation = definition.translation
        ? `<div class="definition-translation">${escapeHtml(definition.translation)}</div>`
        : '';
      const body = definition.body
        ? `<pre class="definition-body">${escapeHtml(definition.body)}</pre>`
        : '';
      const meta = [
        definition.author ? `作者：${escapeHtml(definition.author)}` : '',
        definition.source ? `来源：${escapeHtml(definition.source)}` : '',
        ...(definition.tags ?? []).map((tag) => `#${escapeHtml(tag)}`),
      ]
        .filter(Boolean)
        .join(' · ');
      return `<div class="definition">
        ${title}${translation}${body}
        ${meta ? `<div class="definition-meta">${meta}</div>` : ''}
      </div>`;
    })
    .join('');
  const badge = item.community
    ? '<span class="badge community">自造字 / 社区释义</span>'
    : '<span class="badge game">内置 / 其他释义</span>';
  const preview = item.previewSvg
    ? `<div class="glyph-preview search-preview">${item.previewSvg}</div>`
    : `<div class="glyph-preview search-preview"><span class="muted">${escapeHtml(item.previewError || '无预览')}</span></div>`;
  return `<article class="glyph-card" tabindex="0" role="article" data-index="${index}" data-xcl="${escapeHtml(item.xcl ?? '')}" aria-label="结果 ${index + 1}：${escapeHtml(item.xcl ?? '无 XCL')}">
    ${preview}
    <div class="glyph-card-body">
      <div class="glyph-card-head">
        ${badge}
        <code class="xcl-source">${escapeHtml(item.xcl ?? '')}</code>
      </div>
      <div class="glyph-meta muted small">
        ${item.id != null ? `#${escapeHtml(item.id)} · ` : ''}${escapeHtml(item.kind ?? 'character')}
        · ${escapeHtml(item.definitionCount ?? definitions.length)} 份释义
        ${item.reason ? ` · ${escapeHtml(item.reason)}` : ''}
      </div>
      ${definitionHtml || '<div class="muted">没有释义预览</div>'}
      <div class="actions">
        <button class="primary" data-action="insert" data-text="${escapeHtml(item.xcl ?? '')}" ${item.xcl ? '' : 'disabled'}>插入 XCL</button>
        <button data-action="copy" data-text="${escapeHtml(item.xcl ?? '')}" ${item.xcl ? '' : 'disabled'}>复制 XCL</button>
      </div>
    </div>
  </article>`;
}

function renderSearch(prefill: string): void {
  app.innerHTML = `<div class="page">
    <header class="page-header">
      <div>
        <h1>XWiki 自造字搜索</h1>
        <p class="subtitle">调用 linyun-xing-wiki 公开 API 检索字形、中文名与 XCL 构件；结果可直接插入当前编辑器。</p>
      </div>
    </header>
    <form id="search-form" class="search-panel">
      <input id="search-input" class="text-input" type="search" autocomplete="off" spellcheck="false"
        aria-label="搜索 XWiki 字形" placeholder="输入中文、XCL 或构件，例如：水、lr(me you)、head" value="${escapeHtml(prefill)}">
      <div class="search-options">
        <label class="select-label">模式
          <select id="search-mode">
            <option value="hybrid">hybrid 混合检索</option>
            <option value="literal">literal 文字检索</option>
          </select>
        </label>
        <label class="checkbox-label"><input id="community-only" type="checkbox"> 仅看自造字 / 社区释义</label>
        <button class="primary" type="submit">搜索</button>
      </div>
      <div class="search-keyboard-hint muted small">
        <kbd>Enter</kbd> 搜索 · <kbd>↓</kbd>/<kbd>↑</kbd> 选择结果 · <kbd>Enter</kbd> 插入 XCL · <kbd>Esc</kbd> 返回搜索框 · <kbd>Ctrl</kbd>/<kbd>⌘</kbd>+<kbd>K</kbd> 聚焦搜索
      </div>
    </form>
    <div id="search-status" class="search-status muted" aria-live="polite"></div>
    <div id="search-results" class="search-results"></div>
  </div>`;

  const form = document.getElementById('search-form') as HTMLFormElement;
  const input = document.getElementById('search-input') as HTMLInputElement;
  const mode = document.getElementById('search-mode') as HTMLSelectElement;
  const communityOnly = document.getElementById('community-only') as HTMLInputElement;
  const status = document.getElementById('search-status') as HTMLElement;
  const results = document.getElementById('search-results') as HTMLElement;
  let requestId = 0;
  let pendingId = 0;
  let searched = false;
  let cards: HTMLElement[] = [];
  let selectedIndex = -1;

  const insertXcl = (text: string): void => {
    if (!text) {
      toast('该结果没有可插入的 XCL');
      return;
    }
    vscode.postMessage({ type: 'insert', text, replaceSelection: false, closePanel: true });
    toast(`已发送插入：${text}`);
  };

  const updateSelection = (index: number, focusCard: boolean): void => {
    if (cards.length === 0) {
      selectedIndex = -1;
      return;
    }
    if (index < 0) index = cards.length - 1;
    if (index >= cards.length) index = 0;
    selectedIndex = index;
    cards.forEach((card, cardIndex) => {
      const selected = cardIndex === selectedIndex;
      card.classList.toggle('keyboard-selected', selected);
      card.setAttribute('aria-selected', selected ? 'true' : 'false');
    });
    const card = cards[selectedIndex];
    if (!card) return;
    if (focusCard) card.focus({ preventScroll: true });
    if (typeof card.scrollIntoView === 'function') {
      card.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
  };

  const runSearch = () => {
    const query = input.value.trim();
    searched = true;
    const id = ++requestId;
    pendingId = id;
    selectedIndex = -1;
    cards = [];
    status.textContent = query ? `正在搜索「${query}」…` : '正在加载字形列表…';
    results.innerHTML = '<div class="empty-state"><div class="empty-title">搜索中…</div></div>';
    vscode.postMessage({
      type: 'xwiki.search',
      requestId: id,
      query,
      mode: mode.value === 'literal' ? 'literal' : 'hybrid',
      communityOnly: communityOnly.checked,
    });
  };

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    runSearch();
  });

  input.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowDown' && cards.length > 0) {
      event.preventDefault();
      updateSelection(0, true);
    } else if (event.key === 'ArrowUp' && cards.length > 0) {
      event.preventDefault();
      updateSelection(cards.length - 1, true);
    } else if (event.key === 'Escape' && input.value) {
      event.preventDefault();
      input.value = '';
      input.focus();
    }
  });

  results.addEventListener('keydown', (event) => {
    const target = event.target as HTMLElement;
    if (target.closest('button, a, input, select, textarea')) return;
    const card = target.closest<HTMLElement>('.glyph-card');
    if (!card) return;
    const index = Number(card.dataset.index);
    if (event.key === 'ArrowDown' || event.key === 'ArrowRight') {
      event.preventDefault();
      updateSelection((Number.isFinite(index) ? index : selectedIndex) + 1, true);
    } else if (event.key === 'ArrowUp' || event.key === 'ArrowLeft') {
      event.preventDefault();
      updateSelection((Number.isFinite(index) ? index : selectedIndex) - 1, true);
    } else if (event.key === 'Home') {
      event.preventDefault();
      updateSelection(0, true);
    } else if (event.key === 'End') {
      event.preventDefault();
      updateSelection(cards.length - 1, true);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      insertXcl(card.dataset.xcl ?? '');
    } else if (event.key === 'Escape') {
      event.preventDefault();
      input.focus();
      input.select();
    }
  });

  results.addEventListener('focusin', (event) => {
    const target = event.target as HTMLElement;
    if (target.closest('button, a, input, select, textarea')) return;
    const card = target.closest<HTMLElement>('.glyph-card');
    if (!card) return;
    const index = Number(card.dataset.index);
    if (Number.isFinite(index)) {
      selectedIndex = index;
      cards.forEach((item, cardIndex) => {
        const selected = cardIndex === selectedIndex;
        item.classList.toggle('keyboard-selected', selected);
        item.setAttribute('aria-selected', selected ? 'true' : 'false');
      });
    }
  });

  results.addEventListener('click', (event) => {
    const target = (event.target as HTMLElement).closest('[data-action]') as HTMLButtonElement | null;
    if (!target || target.disabled) return;
    const text = target.dataset.text ?? '';
    if (!text) return;
    const action = target.dataset.action;
    if (action === 'insert') {
      insertXcl(text);
    } else if (action === 'copy') {
      vscode.postMessage({ type: 'copy', text });
      toast('已复制到剪贴板');
    }
  });

  mode.addEventListener('change', () => {
    if (searched) runSearch();
  });
  communityOnly.addEventListener('change', () => {
    if (searched) runSearch();
  });

  document.addEventListener('keydown', (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
      event.preventDefault();
      input.focus();
      input.select();
      return;
    }
    const target = event.target as HTMLElement | null;
    const tag = target?.tagName ?? '';
    if (event.key === '/' && tag !== 'INPUT' && tag !== 'SELECT' && tag !== 'TEXTAREA' && !target?.isContentEditable) {
      event.preventDefault();
      input.focus();
      input.select();
      return;
    }
    if (event.key === 'Escape' && target && target !== input) {
      event.preventDefault();
      input.focus();
      input.select();
    }
  });

  window.addEventListener('message', (event) => {
    const message = event.data as Record<string, any>;
    if (message.type === 'search.prefill' && typeof message.text === 'string') {
      input.value = message.text;
      if (message.text.trim()) {
        runSearch();
      } else {
        requestId += 1;
        pendingId = requestId;
        cards = [];
        selectedIndex = -1;
        status.textContent = '';
        results.innerHTML = `<div class="empty-state"><div class="empty-title">搜索 XWiki 字典</div><p>输入关键词后按 Enter 搜索；结果中用 ↑/↓ 选择，按 Enter 直接插入 XCL，Esc 回到搜索框。</p></div>`;
        input.focus();
        input.select();
      }
      return;
    }
    if (message.type === 'xwiki.results') {
      if (message.requestId !== pendingId) return;
      const items = Array.isArray(message.items) ? (message.items as SearchItem[]) : [];
      const semantic = message.semantic as { available?: boolean; reason?: string } | null;
      const notes: string[] = [];
      notes.push(`共 ${message.total ?? items.length} 条`);
      if (message.filtered) notes.push('已筛选返回结果中的自造字 / 社区释义');
      if (message.apiBase) notes.push(`API：${message.apiBase}`);
      if (semantic && semantic.available === false && semantic.reason && mode.value !== 'literal') {
        notes.push(`语义检索不可用：${semantic.reason}`);
      }
      status.textContent = notes.join(' · ');
      if (items.length === 0) {
        cards = [];
        selectedIndex = -1;
        results.innerHTML = `<div class="empty-state"><div class="empty-title">没有匹配的字形</div><p>可以换一个中文关键词、XCL 结构或关闭「仅看自造字」再试。</p></div>`;
      } else {
        results.innerHTML = items.map((item, index) => searchCard(item, index)).join('');
        cards = Array.from(results.querySelectorAll<HTMLElement>('.glyph-card'));
        selectedIndex = -1;
      }
    } else if (message.type === 'xwiki.error') {
      if (message.requestId !== pendingId) return;
      cards = [];
      selectedIndex = -1;
      status.textContent = '搜索失败';
      results.innerHTML = `<div class="error-box">${escapeHtml(message.message ?? '未知错误')}<br><span class="muted small">可在设置中修改 exclXcl.xwikiApiBaseUrl。</span></div>`;
    }
  });

  if (prefill.trim()) {
    runSearch();
  } else {
    input.focus();
    results.innerHTML = `<div class="empty-state"><div class="empty-title">搜索 XWiki 字典</div><p>输入关键词后按 Enter 搜索；结果中用 ↑/↓ 选择，按 Enter 直接插入 XCL，Esc 回到搜索框。</p></div>`;
  }
}

/* ================================================================== *
 * 实时预览
 * ================================================================== */

interface PreviewDiagnostic {
  severity?: string;
  phase?: string;
  line?: number;
  col?: number;
  file?: string;
  message?: string;
}

interface PreviewPayload {
  fileName?: string;
  fileKey?: string;
  languageId?: string;
  pinned?: boolean;
  notesEnabled?: boolean;
  inputText?: string;
  inputFileName?: string;
  xcl?: string;
  svg?: string;
  renderError?: string;
  diagnostics?: PreviewDiagnostic[];
  prints?: string[];
  warnings?: string[];
}

function renderPreview(): void {
  app.innerHTML = `<div class="page preview-page">
    <header class="page-header preview-header">
      <div>
        <h1>EXCL / XCL 实时预览</h1>
        <p class="subtitle" id="preview-file">等待打开 .excl 或 .xcl 文件…</p>
      </div>
      <div class="preview-tools">
        <button type="button" id="preview-pin" title="固定当前预览文件" aria-pressed="false">固定</button>
        <button type="button" id="preview-notes" title="在预览中显示 XWiki 字形备注（连接 XWiki 获取）" aria-pressed="false">备注</button>
        <button type="button" id="preview-zoom-out" title="缩小">−</button>
        <span class="zoom-label" id="preview-zoom-label">100%</span>
        <button type="button" id="preview-zoom-in" title="放大">＋</button>
        <button type="button" id="preview-refresh" title="强制刷新预览">刷新</button>
        <button type="button" id="preview-refresh-notes" title="清除 XWiki 备注缓存并重新获取备注">刷新备注</button>
      </div>
    </header>
    <section class="preview-input-panel">
      <div class="preview-input-head">
        <label for="preview-input">input() 输入</label>
        <button type="button" id="preview-input-file" title="选择文本文件作为 input() 的输入">选择输入文件</button>
        <span id="preview-input-file-name" class="preview-input-file-name muted"></span>
      </div>
      <textarea id="preview-input" class="text-input preview-input-box" rows="3" spellcheck="false" placeholder="在此输入 input() 的文本，每行对应一次 input()；留空视为空输入"></textarea>
    </section>
    <div id="preview-status" class="search-status muted"></div>
    <section class="preview-stage" id="preview-stage" aria-live="polite">
      <div class="preview-canvas" id="preview-canvas"></div>
      <div class="preview-empty" id="preview-empty">
        <div class="empty-title">等待预览</div>
        <p>在编辑器中打开 .excl 或 .xcl 文件，保存或输入时会自动更新预览。</p>
      </div>
    </section>
    <section id="preview-diagnostics" class="preview-diagnostics"></section>
    <details class="preview-details" id="preview-prints-details" hidden>
      <summary>编译期 print 输出</summary>
      <pre id="preview-prints" class="definition-body"></pre>
    </details>
    <details class="preview-details" id="preview-xcl-details">
      <summary>XCL 源码</summary>
      <pre id="preview-xcl" class="definition-body"></pre>
    </details>
  </div>`;

  const fileEl = document.getElementById('preview-file') as HTMLElement;
  const statusEl = document.getElementById('preview-status') as HTMLElement;
  const stage = document.getElementById('preview-stage') as HTMLElement;
  const canvas = document.getElementById('preview-canvas') as HTMLElement;
  const empty = document.getElementById('preview-empty') as HTMLElement;
  const diagnosticsEl = document.getElementById('preview-diagnostics') as HTMLElement;
  const xclDetails = document.getElementById('preview-xcl-details') as HTMLDetailsElement;
  const xclPre = document.getElementById('preview-xcl') as HTMLElement;
  const printsDetails = document.getElementById('preview-prints-details') as HTMLDetailsElement;
  const printsPre = document.getElementById('preview-prints') as HTMLElement;
  const zoomLabel = document.getElementById('preview-zoom-label') as HTMLElement;
  const pinButton = document.getElementById('preview-pin') as HTMLButtonElement;
  const notesToggle = document.getElementById('preview-notes') as HTMLButtonElement;
  const inputBox = document.getElementById('preview-input') as HTMLTextAreaElement;
  const inputFileButton = document.getElementById('preview-input-file') as HTMLButtonElement;
  const inputFileNameEl = document.getElementById('preview-input-file-name') as HTMLElement;
  let zoom = 1;
  let lastFileKey: string | null = null;

  const applyZoom = () => {
    zoomLabel.textContent = `${Math.round(zoom * 100)}%`;
    canvas.style.setProperty('zoom', String(zoom));
  };

  const setEmpty = (title: string, detail: string) => {
    canvas.innerHTML = '';
    canvas.hidden = true;
    empty.hidden = false;
    empty.innerHTML = `<div class="empty-title">${escapeHtml(title)}</div><p>${escapeHtml(detail)}</p>`;
  };

  const renderPayload = (payload: PreviewPayload) => {
    const fileName = payload.fileName || '';
    const fileKey = payload.fileKey || fileName || '';
    const fileChanged = fileKey !== lastFileKey;
    if (fileChanged) {
      lastFileKey = fileKey;
      canvas.innerHTML = '';
      canvas.hidden = true;
      canvas.classList.remove('preview-stale');
      empty.hidden = false;
    }
    const languageId = payload.languageId || '';
    const langLabel = languageId === 'excl' ? 'EXCL → XCL' : languageId === 'xcl' ? 'XCL' : '';
    const pinLabel = payload.pinned ? ' · 已固定' : '';
    pinButton.setAttribute('aria-pressed', payload.pinned ? 'true' : 'false');
    pinButton.textContent = payload.pinned ? '已固定' : '固定';
    pinButton.title = payload.pinned ? '取消固定，恢复跟随当前编辑器' : '固定当前预览文件，切换编辑器不改变预览目标';
    const notesEnabled = payload.notesEnabled === true;
    notesToggle.setAttribute('aria-pressed', notesEnabled ? 'true' : 'false');
    notesToggle.title = notesEnabled
      ? '关闭 XWiki 字形备注'
      : '在预览中显示 XWiki 字形备注（连接 XWiki 获取）';
    fileEl.textContent = fileName ? `${fileName}${langLabel ? ` · ${langLabel}` : ''}${pinLabel}` : '等待打开 .excl 或 .xcl 文件…';
    const payloadInputText = typeof payload.inputText === 'string' ? payload.inputText : '';
    if (inputBox.value !== payloadInputText && document.activeElement !== inputBox) {
      inputBox.value = payloadInputText;
    }
    inputFileNameEl.textContent = payload.inputFileName ? `已选择：${payload.inputFileName}` : '';

    const diagnostics = Array.isArray(payload.diagnostics) ? payload.diagnostics : [];
    const renderWarnings = Array.isArray(payload.warnings) ? payload.warnings : [];
    const errors = diagnostics.filter((item) => item.severity === 'error').length;
    const warnings = diagnostics.filter((item) => item.severity === 'warning').length + renderWarnings.length;
    const isRealError =
      errors > 0 ||
      Boolean(
        payload.renderError &&
          !payload.renderError.includes('没有可预览') &&
          !payload.renderError.includes('文件为空'),
      );
    const keepStale = !payload.svg && !fileChanged && Boolean(canvas.querySelector('svg')) && isRealError;
    const statusParts: string[] = [];
    if (!fileName) statusParts.push('未选择文件');
    else if (payload.svg) statusParts.push('预览已更新');
    else if (keepStale) statusParts.push('保留上次预览（已变暗）');
    else statusParts.push('暂无可用预览');
    if (errors) statusParts.push(`${errors} 个错误`);
    if (warnings) statusParts.push(`${warnings} 个警告`);
    if (fileName && !errors && !warnings) statusParts.push('无诊断问题');
    statusEl.textContent = statusParts.join(' · ');

    if (payload.svg) {
      canvas.innerHTML = payload.svg;
      canvas.hidden = false;
      canvas.classList.remove('preview-stale');
      empty.hidden = true;
      applyZoom();
    } else if (keepStale) {
      canvas.hidden = false;
      canvas.classList.add('preview-stale');
      empty.hidden = true;
    } else {
      canvas.classList.remove('preview-stale');
      setEmpty(fileName ? '暂无预览' : '等待预览', payload.renderError || '等待编辑器中的 XCL 输出…');
    }

    if (diagnostics.length > 0 || renderWarnings.length > 0) {
      const rows = [
        ...diagnostics.map((item) => {
          const severity = item.severity === 'error' ? 'error' : 'warning';
          const line = item.line ?? 1;
          const col = item.col ?? 1;
          const localLabel = item.file ? `${escapeHtml(item.file)}:${line}:${col}` : `${line}:${col}`;
          const badgeLabel =
            severity === 'warning'
              ? '警告'
              : item.phase === 'runtime'
                ? '运行时'
                : item.phase === 'render'
                  ? '渲染'
                  : '静态错误';
          return `<li class="diag-item ${severity}">
            <span class="badge ${severity === 'error' ? 'error-badge' : 'warn-badge'}">${badgeLabel}</span>
            <span class="diag-loc">${localLabel}</span>
            <span class="diag-message">${escapeHtml(item.message ?? '')}</span>
          </li>`;
        }),
        ...renderWarnings.map((message) => `<li class="diag-item warning">
          <span class="badge warn-badge">渲染</span>
          <span class="diag-message">${escapeHtml(message)}</span>
        </li>`),
      ];
      diagnosticsEl.innerHTML = `<ul class="diag-list">${rows.join('')}</ul>`;
    } else {
      diagnosticsEl.innerHTML = fileName ? '<div class="diag-ok muted">✓ 没有诊断问题</div>' : '';
    }

    const xcl = payload.xcl || '';
    xclPre.textContent = xcl;
    xclDetails.hidden = !xcl;
    const prints = Array.isArray(payload.prints) ? payload.prints : [];
    printsPre.textContent = prints.join('\n');
    printsDetails.hidden = prints.length === 0;
  };

  document.getElementById('preview-zoom-in')?.addEventListener('click', () => {
    zoom = Math.min(3, Math.round((zoom + 0.1) * 10) / 10);
    applyZoom();
  });
  document.getElementById('preview-zoom-out')?.addEventListener('click', () => {
    zoom = Math.max(0.3, Math.round((zoom - 0.1) * 10) / 10);
    applyZoom();
  });
  document.getElementById('preview-refresh')?.addEventListener('click', () => {
    vscode.postMessage({ type: 'preview.refresh' });
  });
  document.getElementById('preview-refresh-notes')?.addEventListener('click', () => {
    vscode.postMessage({ type: 'preview.refreshNotes' });
  });
  pinButton.addEventListener('click', () => {
    const pinned = pinButton.getAttribute('aria-pressed') === 'true';
    vscode.postMessage({ type: 'preview.pin', pinned: !pinned });
  });
  notesToggle.addEventListener('click', () => {
    const enabled = notesToggle.getAttribute('aria-pressed') !== 'true';
    notesToggle.setAttribute('aria-pressed', enabled ? 'true' : 'false');
    vscode.postMessage({ type: 'preview.toggleNotes', enabled });
  });
  inputBox.addEventListener('input', () => {
    inputFileNameEl.textContent = '';
    vscode.postMessage({ type: 'preview.input', text: inputBox.value });
  });
  inputFileButton.addEventListener('click', () => {
    vscode.postMessage({ type: 'preview.pickInputFile' });
  });

  window.addEventListener('message', (event) => {
    const message = event.data as {
      type?: string;
      payload?: PreviewPayload;
      text?: string;
      fileName?: string;
    };
    if (message.type === 'preview.update' && message.payload) {
      renderPayload(message.payload);
    } else if (message.type === 'preview.inputValue') {
      if (typeof message.text === 'string') inputBox.value = message.text;
      inputFileNameEl.textContent =
        typeof message.fileName === 'string' && message.fileName ? `已选择：${message.fileName}` : '';
    }
  });

  vscode.postMessage({ type: 'preview.ready' });
}

if (pageMode === 'search') renderSearch(initial.prefill ?? '');
else if (pageMode === 'preview') renderPreview();
else renderConverter(initial.prefill ?? '');