import * as vscode from 'vscode';
import * as path from 'node:path';
import * as fs from 'node:fs';
import { randomBytes } from 'node:crypto';
import {
  LanguageClient,
  LanguageClientOptions,
  ServerOptions,
  TransportKind,
} from 'vscode-languageclient/node';
import { loadDictionary } from './vendor/xcl/loadDictionary.ts';
import type { Dictionary } from './vendor/xcl/dictionary.ts';
import { collectXclTokens, renderXclSvg } from './renderPreview.ts';
import { checkXclRenderable, makeSourceLineReader, mapXclPosToExclSource } from './renderCheck.ts';
import { compileExcl } from './vendor/excl/compiler.ts';
import { formatCode, type FormatLanguage, type FormatOptions } from './vendor/excl/format.ts';

const DEFAULT_XWIKI_API = 'https://ipv4.linyun.host:62343/proxy/linyun/xwiki/';

let client: LanguageClient | undefined;
let extensionUri: vscode.Uri;
let dictionaryCache: Dictionary | undefined;
let converterPanel: vscode.WebviewPanel | undefined;
let searchPanel: vscode.WebviewPanel | undefined;
let converterTargetUri: string | undefined;
let searchTargetUri: string | undefined;
let previewPanel: vscode.WebviewPanel | undefined;
let previewTargetUri: string | undefined;
let previewPinned = false;
let previewTimer: ReturnType<typeof setTimeout> | undefined;
let previewUpdateVersion = 0;
let previewInputText = '';
let previewInputFileName = '';
const glyphNoteCache = new Map<string, string | null>();
let glyphNotesCacheBase = '';
const GLYPH_NOTE_BATCH_SIZE = 200;

function getDictionary(): Dictionary {
  if (!dictionaryCache) {
    dictionaryCache = loadDictionary(path.join(extensionUri.fsPath, 'dist', 'data', 'words.json'));
  }
  return dictionaryCache;
}

function htmlForWebview(
  webview: vscode.Webview,
  mode: 'converter' | 'search' | 'preview',
  initial: Record<string, unknown>,
): string {
  const nonce = randomBytes(16).toString('base64');
  const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'media', 'webview.js')).toString();
  const styleUri = webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'media', 'webview.css')).toString();
  const initialJson = JSON.stringify(initial).replace(/</g, '\\u003c');
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}'; img-src ${webview.cspSource} data:;">
  <link rel="stylesheet" href="${styleUri}">
  <title>${mode === 'converter' ? 'EXCL/XCL 换算器' : mode === 'preview' ? 'EXCL/XCL 实时预览' : 'XWiki 自造字搜索'}</title>
</head>
<body data-mode="${mode}">
  <div id="app"></div>
  <script nonce="${nonce}">window.__INITIAL__ = ${initialJson};</script>
  <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
}

async function insertIntoEditor(targetUri: string | undefined, text: string, replaceSelection: boolean): Promise<void> {
  if (targetUri) {
    const editor =
      vscode.window.visibleTextEditors.find((item) => item.document.uri.toString() === targetUri) ??
      (vscode.window.activeTextEditor?.document.uri.toString() === targetUri
        ? vscode.window.activeTextEditor
        : undefined);
    if (editor) {
      const applied = await editor.edit((builder) => {
        if (replaceSelection && !editor.selection.isEmpty) builder.replace(editor.selection, text);
        else builder.insert(editor.selection.active, text);
      });
      if (applied) {
        void vscode.window.showTextDocument(editor.document, { viewColumn: editor.viewColumn, preserveFocus: false });
        return;
      }
    }
  }
  await vscode.env.clipboard.writeText(text);
  void vscode.window.showInformationMessage('未找到原编辑器，已将内容复制到剪贴板。');
}

function normalizeApiBase(raw: string | undefined): string {
  const base = (raw || DEFAULT_XWIKI_API).trim();
  return base.endsWith('/') ? base : `${base}/`;
}

function clampString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

/** 读取文件时优先返回 VS Code 中已打开但尚未保存的文档内容。 */
function readFileOverlay(filePath: string): string | undefined {
  const resolved = path.resolve(filePath);
  const open = vscode.workspace.textDocuments.find(
    (doc) => doc.uri.scheme === 'file' && path.resolve(doc.uri.fsPath) === resolved,
  );
  if (open) return open.getText();
  try {
    return fs.readFileSync(resolved, 'utf8');
  } catch {
    return undefined;
  }
}

async function fetchGlyphNotes(tokens: string[], base: string): Promise<Record<string, string>> {
  if (base !== glyphNotesCacheBase) {
    glyphNotesCacheBase = base;
    glyphNoteCache.clear();
  }
  const unique = [...new Set(tokens)];
  for (let i = 0; i < unique.length; i += GLYPH_NOTE_BATCH_SIZE) {
    const batch = unique.slice(i, i + GLYPH_NOTE_BATCH_SIZE).filter((token) => !glyphNoteCache.has(token));
    if (batch.length === 0) continue;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12000);
    try {
      const response = await fetch(`${base}glyph-notes`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ xcl: batch }),
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new Error(`XWiki API 返回 ${response.status} ${response.statusText}`);
      }
      const payload = (await response.json()) as { notes?: unknown };
      const notes = Array.isArray(payload.notes) ? payload.notes : [];
      batch.forEach((token, index) => {
        const value = notes[index];
        glyphNoteCache.set(token, typeof value === 'string' ? value : null);
      });
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') {
        throw new Error('请求 XWiki 备注超时（12 秒）');
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }
  const result: Record<string, string> = {};
  for (const token of unique) {
    const note = glyphNoteCache.get(token);
    if (note) result[token] = note;
  }
  return result;
}

function mapSearchItem(item: unknown): Record<string, unknown> | null {
  if (!item || typeof item !== 'object') return null;
  const record = item as Record<string, any>;
  const glyph = record.glyph && typeof record.glyph === 'object' ? record.glyph : {};
  const definitions = Array.isArray(record.definitions) ? record.definitions : [];
  const xcl = clampString(glyph.xcl);
  const preview = xcl
    ? renderXclSvg(xcl, getDictionary(), {
        cell: 96,
        padding: 8,
        stroke: 'currentColor',
        background: 'transparent',
        strokeWidth: 0.068,
      })
    : { svg: '', error: '该结果没有 XCL 字形' };
  const mappedDefinitions = definitions.slice(0, 3).map((definition: any) => ({
    id: definition?.id,
    name: clampString(definition?.name),
    translation: clampString(definition?.translation),
    body: clampString(definition?.body),
    author: clampString(definition?.author),
    source: clampString(definition?.source),
    tags: Array.isArray(definition?.tags) ? definition.tags.filter((tag: unknown) => typeof tag === 'string') : [],
  }));
  return {
    id: glyph.id ?? record.id ?? null,
    xcl,
    kind: clampString(glyph.kind, 'character'),
    definitionCount: record.definitionCount ?? glyph.definitionCount ?? definitions.length,
    score: typeof record.score === 'number' ? record.score : 0,
    reason: clampString(record.reason),
    community:
      mappedDefinitions.some((definition: any) => definition.source === 'community') ||
      glyph.source === 'community',
    definitions: mappedDefinitions,
    previewSvg: preview.svg,
    previewError: preview.error ?? '',
  };
}

async function fetchXwikiSearch(request: Record<string, any>): Promise<Record<string, unknown>> {
  const config = vscode.workspace.getConfiguration('exclXcl');
  const base = normalizeApiBase(config.get<string>('xwikiApiBaseUrl', DEFAULT_XWIKI_API));
  const query = clampString(request.query);
  const mode = request.mode === 'literal' ? 'literal' : 'hybrid';
  const communityOnly = request.communityOnly === true;
  const pageSize = communityOnly ? 60 : 36;
  const params = new URLSearchParams({
    q: query,
    mode,
    kind: 'all',
    page: '1',
    pageSize: String(pageSize),
  });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const response = await fetch(`${base}search?${params.toString()}`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new Error(`XWiki API 返回 ${response.status} ${response.statusText}`);
    }
    const payload = (await response.json()) as Record<string, any>;
    const rawResults = Array.isArray(payload.results)
      ? payload.results
      : Array.isArray(payload.items)
        ? payload.items
        : [];
    let items = rawResults.map(mapSearchItem).filter((item): item is Record<string, unknown> => Boolean(item));
    if (communityOnly) items = items.filter((item) => item.community === true);
    return {
      items,
      total: typeof payload.total === 'number' ? payload.total : items.length,
      semantic: payload.semantic ?? null,
      filtered: communityOnly,
      pageSize,
      apiBase: base,
    };
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') {
      throw new Error('请求 XWiki API 超时（15 秒）');
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function wirePanel(panel: vscode.WebviewPanel, mode: 'converter' | 'search' | 'preview', getTargetUri: () => string | undefined): void {
  panel.onDidDispose(() => {
    if (mode === 'converter') converterPanel = undefined;
    else if (mode === 'search') searchPanel = undefined;
    else {
      previewPanel = undefined;
      previewPinned = false;
      previewTargetUri = undefined;
      previewInputText = '';
      previewInputFileName = '';
      if (previewTimer) {
        clearTimeout(previewTimer);
        previewTimer = undefined;
      }
    }
  });
  panel.webview.onDidReceiveMessage(async (message: Record<string, any>) => {
    if (!message || typeof message !== 'object') return;
    try {
      if (message.type === 'insert' && typeof message.text === 'string') {
        await insertIntoEditor(getTargetUri(), message.text, message.replaceSelection === true);
        if ((mode === 'converter' || mode === 'search') && message.closePanel === true) {
          panel.dispose();
        }
      } else if (message.type === 'copy' && typeof message.text === 'string') {
        await vscode.env.clipboard.writeText(message.text);
        void vscode.window.showInformationMessage('已复制到剪贴板。');
      } else if (mode === 'preview' && (message.type === 'preview.ready' || message.type === 'preview.refresh')) {
        void updatePreview();
      } else if (mode === 'preview' && message.type === 'preview.refreshNotes') {
        glyphNoteCache.clear();
        void updatePreview();
      } else if (mode === 'preview' && message.type === 'preview.toggleNotes') {
        await vscode.workspace
          .getConfiguration('exclXcl')
          .update('preview.showNotes', message.enabled === true, vscode.ConfigurationTarget.Global);
        schedulePreview(20);
      } else if (mode === 'preview' && message.type === 'preview.pin') {
        if (message.pinned === true && previewTargetUri) {
          previewPinned = true;
        } else if (message.pinned !== true) {
          previewPinned = false;
          const active = vscode.window.activeTextEditor;
          if (active && isPreviewableDocument(active.document)) {
            previewTargetUri = active.document.uri.toString();
          }
        }
        void updatePreview();
      } else if (mode === 'preview' && message.type === 'preview.input') {
        previewInputText = typeof message.text === 'string' ? message.text : '';
        previewInputFileName = '';
        schedulePreview(60);
      } else if (mode === 'preview' && message.type === 'preview.pickInputFile') {
        const picked = await vscode.window.showOpenDialog({
          canSelectMany: false,
          openLabel: '选择输入文件',
          filters: { '文本文件': ['txt', 'in', 'excl', 'xcl', 'json', 'csv', 'md'], '所有文件': ['*'] },
        });
        if (picked && picked[0]) {
          const content = await fs.promises.readFile(picked[0].fsPath, 'utf8');
          previewInputText = content;
          previewInputFileName = path.basename(picked[0].fsPath);
          await panel.webview.postMessage({
            type: 'preview.inputValue',
            text: previewInputText,
            fileName: previewInputFileName,
          });
          schedulePreview(20);
        }
      } else if (message.type === 'xwiki.search') {
        const requestId = typeof message.requestId === 'number' ? message.requestId : 0;
        try {
          const result = await fetchXwikiSearch(message);
          await panel.webview.postMessage({ type: 'xwiki.results', requestId, ...result });
        } catch (error) {
          await panel.webview.postMessage({
            type: 'xwiki.error',
            requestId,
            message: error instanceof Error ? error.message : String(error),
          });
        }
      }
    } catch (error) {
      void vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error));
    }
  });
}

function openConverter(): void {
  const editor = vscode.window.activeTextEditor;
  const prefill = editor ? editor.document.getText(editor.selection).trim() : '';
  converterTargetUri = editor?.document.uri.toString();
  if (converterPanel) {
    converterPanel.reveal(vscode.ViewColumn.Beside);
    void converterPanel.webview.postMessage({ type: 'converter.prefill', text: prefill });
    return;
  }
  const panel = vscode.window.createWebviewPanel(
    'exclXcl.converter',
    'EXCL/XCL 换算器',
    vscode.ViewColumn.Beside,
    {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [vscode.Uri.joinPath(extensionUri, 'media')],
    },
  );
  converterPanel = panel;
  panel.webview.html = htmlForWebview(panel.webview, 'converter', { prefill });
  wirePanel(panel, 'converter', () => converterTargetUri);
}

function openSearch(): void {
  const editor = vscode.window.activeTextEditor;
  const prefill = editor ? editor.document.getText(editor.selection).trim() : '';
  searchTargetUri = editor?.document.uri.toString();
  if (searchPanel) {
    searchPanel.reveal(vscode.ViewColumn.Beside);
    void searchPanel.webview.postMessage({ type: 'search.prefill', text: prefill });
    return;
  }
  const panel = vscode.window.createWebviewPanel(
    'exclXcl.searchXwikiGlyphs',
    'XWiki 自造字搜索',
    vscode.ViewColumn.Beside,
    {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [vscode.Uri.joinPath(extensionUri, 'media')],
    },
  );
  searchPanel = panel;
  panel.webview.html = htmlForWebview(panel.webview, 'search', { prefill });
  wirePanel(panel, 'search', () => searchTargetUri);
}

function isPreviewableDocument(document: vscode.TextDocument): boolean {
  return document.languageId === 'excl' || document.languageId === 'xcl';
}

function isFormattableLanguage(languageId: string): languageId is FormatLanguage {
  return languageId === 'excl' || languageId === 'xcl';
}

function getFormatOptions(): FormatOptions {
  const config = vscode.workspace.getConfiguration('exclXcl');
  return {
    indentSize: config.get<number>('format.indentSize', 4),
    useTabs: config.get<boolean>('format.useTabs', false),
    printWidth: config.get<number>('format.printWidth', 100),
    spaceInsideBraces: config.get<boolean>('format.spaceInsideBraces', true),
    finalNewline: config.get<boolean>('format.finalNewline', true),
    trimTrailingWhitespace: config.get<boolean>('format.trimTrailingWhitespace', true),
    maxBlankLines: config.get<number>('format.maxBlankLines', 1),
  };
}

function formatDocumentEdits(document: vscode.TextDocument): vscode.TextEdit[] {
  if (!isFormattableLanguage(document.languageId)) return [];
  const config = vscode.workspace.getConfiguration('exclXcl');
  if (!config.get<boolean>('format.enable', true)) return [];
  const source = document.getText();
  const result = formatCode(source, document.languageId, getFormatOptions());
  if (!result.changed) return [];
  const fullRange = new vscode.Range(document.positionAt(0), document.positionAt(source.length));
  return [vscode.TextEdit.replace(fullRange, result.text)];
}

function schedulePreview(delay = 120): void {
  if (!previewPanel) return;
  if (previewTimer) clearTimeout(previewTimer);
  previewTimer = setTimeout(() => {
    previewTimer = undefined;
    void updatePreview();
  }, delay);
}

async function updatePreview(): Promise<void> {
  if (!previewPanel) return;
  const panel = previewPanel;
  const updateVersion = ++previewUpdateVersion;
  let document: vscode.TextDocument | undefined;
  if (previewTargetUri) {
    document = vscode.workspace.textDocuments.find((item) => item.uri.toString() === previewTargetUri);
  }
  if (!document && !previewPinned && vscode.window.activeTextEditor && isPreviewableDocument(vscode.window.activeTextEditor.document)) {
    document = vscode.window.activeTextEditor.document;
    previewTargetUri = document.uri.toString();
  }
  if (!document || !isPreviewableDocument(document)) {
    void panel.webview.postMessage({
      type: 'preview.update',
      payload: {
        fileName: '',
        fileKey: '',
        languageId: '',
        pinned: previewPinned,
        notesEnabled: vscode.workspace.getConfiguration('exclXcl').get<boolean>('preview.showNotes', false),
        inputText: previewInputText,
        inputFileName: previewInputFileName,
        xcl: '',
        svg: '',
        renderError: previewPinned
          ? '已固定的预览文件已关闭或不可用，请取消固定后重新选择文件。'
          : '请先打开 .excl 或 .xcl 文件；预览会自动跟随当前编辑器。',
        diagnostics: [],
        prints: [],
        warnings: [],
      },
    });
    return;
  }
  previewTargetUri = document.uri.toString();

  const text = document.getText();
  const sourcePath = document.uri.scheme === 'file' ? document.uri.fsPath : undefined;
  const config = vscode.workspace.getConfiguration('exclXcl');
  const notesEnabled = config.get<boolean>('preview.showNotes', false);
  let xcl = '';
  let renderError = '';
  let diagnostics: { severity: string; phase?: string; line: number; col: number; message: string; file?: string }[] = [];
  let prints: string[] = [];
  let warnings: string[] = [];

  if (document.languageId === 'excl') {
    const disableWarnings = config.get<boolean>('diagnostics.disableWarnings', false);
    try {
      const result = compileExcl(text, {
        sourcePath,
        disableWarnings,
        readFile: readFileOverlay,
        input: previewInputText,
      });
      diagnostics = result.diagnostics.map((item) => {
        let file: string | undefined;
        if (item.file && sourcePath && path.resolve(item.file) !== path.resolve(sourcePath)) {
          file = path.basename(item.file);
        }
        return {
          severity: item.severity,
          phase: item.phase,
          line: item.line,
          col: item.col,
          message: item.message,
          ...(file ? { file } : {}),
        };
      });
      prints = result.prints;
      const errorDiagnostics = result.diagnostics.filter((item) => item.severity === 'error');
      const hasStaticError = errorDiagnostics.some((item) => item.phase !== 'runtime');
      const hasRuntimeError = errorDiagnostics.some((item) => item.phase === 'runtime');
      const hasError = errorDiagnostics.length > 0;
      xcl = hasError ? '' : result.xcl;
      if (hasStaticError) renderError = '编译失败：请先修复下方错误，预览已暂停。';
      else if (hasRuntimeError) renderError = '运行失败：当前输入触发了运行错误，预览已暂停。';
      if (!hasError && xcl.trim()) {
        const issue = checkXclRenderable(xcl, getDictionary());
        if (issue) {
          const mainPath = sourcePath ? path.resolve(sourcePath) : undefined;
          const readLine = makeSourceLineReader(text, mainPath, readFileOverlay);
          const loc = mapXclPosToExclSource(xcl, issue.pos, result.xclLineSources, readLine, result.xclWordSources);
          const fileLabel =
            loc.file && mainPath && path.resolve(loc.file) !== mainPath
              ? `${path.basename(loc.file)}:`
              : '';
          renderError = `XCL 渲染错误：${issue.message}（源码位置 ${fileLabel}${loc.line}:${loc.col}）`;
          diagnostics.push({
            severity: 'error',
            phase: 'render',
            line: loc.line,
            col: loc.col,
            message: `XCL 渲染错误：${issue.message}`,
            ...(loc.file && mainPath && path.resolve(loc.file) !== mainPath
              ? { file: path.basename(loc.file) }
              : {}),
          });
        }
      }
    } catch (error) {
      renderError = error instanceof Error ? error.message : String(error);
      diagnostics = [{ severity: 'error', line: 1, col: 1, message: renderError }];
    }
  } else {
    xcl = text;
  }

  let svg = '';
  let notes: Record<string, string> | undefined;
  if (!renderError) {
    if (!xcl.trim()) {
      renderError = document.languageId === 'excl' ? '当前 EXCL 文件没有可预览的 XCL 输出。' : '当前 XCL 文件为空。';
    } else {
      if (notesEnabled) {
        try {
          const tokens = collectXclTokens(xcl, getDictionary());
          const base = normalizeApiBase(config.get<string>('xwikiApiBaseUrl', DEFAULT_XWIKI_API));
          notes = await fetchGlyphNotes(tokens, base);
        } catch (error) {
          warnings = [...warnings, `备注获取失败：${error instanceof Error ? error.message : String(error)}`];
          notes = {};
        }
      }
      if (updateVersion !== previewUpdateVersion) return;
      const rendered = renderXclSvg(xcl, getDictionary(), {
        cell: 72,
        padding: 16,
        stroke: 'currentColor',
        background: 'transparent',
        strokeWidth: 0.068,
        lineSpacing: 1.5,
        ...(notes ? { notes } : {}),
      });
      svg = rendered.svg;
      warnings = [...warnings, ...rendered.warnings];
      if (rendered.error) renderError = rendered.error;
    }
  }

  if (!previewPanel || previewPanel !== panel || updateVersion !== previewUpdateVersion) return;
  void panel.webview.postMessage({
    type: 'preview.update',
    payload: {
      fileName: path.basename(document.fileName || document.uri.path),
      fileKey: document.uri.toString(),
      languageId: document.languageId,
      pinned: previewPinned,
      notesEnabled,
      inputText: previewInputText,
      inputFileName: previewInputFileName,
      xcl,
      svg,
      renderError,
      diagnostics,
      prints,
      warnings,
    },
  });
}

function openPreview(): void {
  const editor = vscode.window.activeTextEditor;
  if (previewPanel) {
    previewPanel.reveal(vscode.ViewColumn.Beside);
    if (!previewPinned && editor && isPreviewableDocument(editor.document)) {
      previewTargetUri = editor.document.uri.toString();
    }
    void updatePreview();
    return;
  }
  previewPinned = false;
  previewTargetUri = editor && isPreviewableDocument(editor.document) ? editor.document.uri.toString() : undefined;
  const panel = vscode.window.createWebviewPanel(
    'exclXcl.preview',
    'EXCL/XCL 实时预览',
    vscode.ViewColumn.Beside,
    {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [vscode.Uri.joinPath(extensionUri, 'media')],
    },
  );
  previewPanel = panel;
  panel.webview.html = htmlForWebview(panel.webview, 'preview', {});
  wirePanel(panel, 'preview', () => previewTargetUri);
  panel.onDidChangeViewState((event) => {
    if (event.webviewPanel.visible) void updatePreview();
  });
  void updatePreview();
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  extensionUri = context.extensionUri;
  const serverModule = context.asAbsolutePath(path.join('dist', 'server.js'));
  const serverOptions: ServerOptions = {
    run: { module: serverModule, transport: TransportKind.ipc },
    debug: {
      module: serverModule,
      transport: TransportKind.ipc,
      options: { execArgv: ['--nolazy', '--inspect=6009'] },
    },
  };
  const config = vscode.workspace.getConfiguration('exclXcl');
  const fileWatcher = vscode.workspace.createFileSystemWatcher('**/*.{excl,xcl}');
  const formatSelector: vscode.DocumentSelector = [
    { scheme: 'file', language: 'excl' },
    { scheme: 'untitled', language: 'excl' },
    { scheme: 'file', language: 'xcl' },
    { scheme: 'untitled', language: 'xcl' },
  ];
  const clientOptions: LanguageClientOptions = {
    documentSelector: [
      { scheme: 'file', language: 'excl' },
      { scheme: 'untitled', language: 'excl' },
      { scheme: 'file', language: 'xcl' },
      { scheme: 'untitled', language: 'xcl' },
    ],
    synchronize: { configurationSection: 'exclXcl', fileEvents: fileWatcher },
    initializationOptions: {
      disableWarnings: config.get<boolean>('diagnostics.disableWarnings', false),
      diagnosticsEnabled: config.get<boolean>('diagnostics.enable', true),
    },
  };
  client = new LanguageClient('exclXcl', 'EXCL / XCL Language Server', serverOptions, clientOptions);
  void client.start();
  context.subscriptions.push(
    { dispose: () => void client?.stop() },
    vscode.commands.registerCommand('exclXcl.openConverter', openConverter),
    vscode.commands.registerCommand('exclXcl.searchXwikiGlyphs', openSearch),
    vscode.commands.registerCommand('exclXcl.openPreview', openPreview),
    vscode.languages.registerDocumentFormattingEditProvider(formatSelector, {
      provideDocumentFormattingEdits: (document) => formatDocumentEdits(document),
    }),
    vscode.workspace.onWillSaveTextDocument((event) => {
      if (!isFormattableLanguage(event.document.languageId)) return;
      const formatConfig = vscode.workspace.getConfiguration('exclXcl');
      if (!formatConfig.get<boolean>('format.enable', true)) return;
      if (!formatConfig.get<boolean>('format.onSave', false)) return;
      const edits = formatDocumentEdits(event.document);
      if (edits.length > 0) event.waitUntil(Promise.resolve(edits));
    }),
    fileWatcher,
    fileWatcher.onDidChange(() => {
      if (previewPanel) schedulePreview(80);
    }),
    fileWatcher.onDidCreate(() => {
      if (previewPanel) schedulePreview(80);
    }),
    fileWatcher.onDidDelete(() => {
      if (previewPanel) schedulePreview(80);
    }),
    vscode.workspace.onDidChangeTextDocument((event) => {
      if (!previewPanel) return;
      if (isPreviewableDocument(event.document)) schedulePreview(80);
    }),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (!event.affectsConfiguration('exclXcl.preview.showNotes') && !event.affectsConfiguration('exclXcl.xwikiApiBaseUrl')) return;
      if (event.affectsConfiguration('exclXcl.xwikiApiBaseUrl')) glyphNoteCache.clear();
      schedulePreview(20);
    }),
    vscode.window.onDidChangeActiveTextEditor((editor) => {
      if (!previewPanel || previewPinned) return;
      if (!editor || !isPreviewableDocument(editor.document)) return;
      const uri = editor.document.uri.toString();
      if (uri !== previewTargetUri) {
        previewTargetUri = uri;
        schedulePreview(20);
      }
    }),
  );
  // 保证打包资源存在（提前给出清晰错误，而不是 webview 白屏）
  const wordsPath = path.join(extensionUri.fsPath, 'dist', 'data', 'words.json');
  if (!fs.existsSync(wordsPath)) {
    void vscode.window.showWarningMessage('EXCL/XCL：未找到 dist/data/words.json，请先执行 npm run build。');
  }
}

export async function deactivate(): Promise<void> {
  if (previewTimer) clearTimeout(previewTimer);
  await client?.stop();
}