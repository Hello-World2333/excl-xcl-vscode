import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));

test('manifest registers editor title buttons and shortcuts for all three tools', () => {
  const commands = pkg.contributes.commands.map((item) => item.command);
  assert.deepEqual(
    [...commands].sort(),
    ['exclXcl.openConverter', 'exclXcl.openPreview', 'exclXcl.searchXwikiGlyphs'].sort(),
  );
  for (const command of commands) {
    assert.ok(pkg.contributes.menus['editor/title'].some((item) => item.command === command), `editor/title has ${command}`);
    assert.ok(pkg.contributes.keybindings.some((item) => item.command === command), `keybindings has ${command}`);
    assert.ok(pkg.activationEvents.includes(`onCommand:${command}`), `activationEvents has ${command}`);
  }
  assert.equal(pkg.contributes.configurationDefaults['[excl]']['editor.semanticHighlighting.enabled'], true);
  assert.equal(pkg.contributes.configurationDefaults['[xcl]']['editor.semanticHighlighting.enabled'], true);
  assert.ok(pkg.contributes.semanticTokenScopes.some((item) => item.language === 'excl' && item.scopes.dictionaryWord));
  assert.ok(pkg.contributes.semanticTokenScopes.some((item) => item.language === 'xcl' && item.scopes.dictionaryWord));
  assert.equal(pkg.contributes.configuration.properties['exclXcl.preview.lockedFile'], undefined);
  assert.equal(pkg.version, '0.1.33');
  assert.equal(pkg.contributes.configuration.properties['exclXcl.preview.showNotes'].type, 'boolean');
  const webviewSource = fs.readFileSync(path.join(root, 'src/webview/webview.ts'), 'utf8');
  assert.match(webviewSource, /<button[^>]*id="preview-notes"/);
  assert.ok(!webviewSource.includes('id="preview-notes" />'));
  assert.match(webviewSource, /id="preview-refresh"[^>]*>刷新<\/button>[\s\S]*?id="preview-refresh-notes"[^>]*>刷新备注<\/button>/);
  assert.match(webviewSource, /type: 'preview\.refreshNotes'/);
  const extensionSource = fs.readFileSync(path.join(root, 'src/extension.ts'), 'utf8');
  assert.equal(pkg.contributes.configurationDefaults['[excl]']['editor.defaultFormatter'], 'linyun-host.excl-xcl-vscode');
  assert.equal(pkg.contributes.configurationDefaults['[xcl]']['editor.defaultFormatter'], 'linyun-host.excl-xcl-vscode');
  const formatProps = pkg.contributes.configuration.properties;
  assert.equal(formatProps['exclXcl.format.enable'].default, true);
  assert.equal(formatProps['exclXcl.format.onSave'].default, false);
  assert.equal(formatProps['exclXcl.format.indentSize'].default, 4);
  assert.equal(formatProps['exclXcl.format.useTabs'].default, false);
  assert.equal(formatProps['exclXcl.format.printWidth'].default, 100);
  assert.equal(formatProps['exclXcl.format.spaceInsideBraces'].default, true);
  assert.equal(formatProps['exclXcl.format.finalNewline'].default, true);
  assert.equal(formatProps['exclXcl.format.trimTrailingWhitespace'].default, true);
  assert.equal(formatProps['exclXcl.format.maxBlankLines'].default, 1);
  assert.match(extensionSource, /registerDocumentFormattingEditProvider/);
  assert.match(extensionSource, /onWillSaveTextDocument/);
  assert.match(extensionSource, /formatConfig\.get<boolean>\('format\.onSave', false\)/);
  assert.match(extensionSource, /format\.indentSize/);
  assert.match(extensionSource, /message\.type === 'preview\.refreshNotes'/);
  assert.match(extensionSource, /preview\.refreshNotes'[\s\S]{0,120}glyphNoteCache\.clear\(\)/);
  assert.match(webviewSource, /<textarea[^>]*id="preview-input"/);
  assert.match(webviewSource, /<button[^>]*id="preview-input-file"/);
  assert.match(webviewSource, /preview\.pickInputFile/);
  assert.match(webviewSource, /preview\.inputValue/);
});

test('EXCL grammar excludes comments and strings from bracket matching and colorization', async () => {
  const exclGrammar = pkg.contributes.grammars.find((grammar) => grammar.language === 'excl');
  assert.ok(exclGrammar, 'excl grammar contribution exists');
  assert.ok(Array.isArray(exclGrammar.unbalancedBracketScopes), 'unbalancedBracketScopes configured');
  assert.ok(exclGrammar.unbalancedBracketScopes.includes('comment'), 'comment scopes excluded');
  assert.ok(exclGrammar.unbalancedBracketScopes.includes('string'), 'string scopes excluded');
  assert.ok(exclGrammar.unbalancedBracketScopes.includes('comment.block.excl'), 'block comments excluded');
  assert.ok(exclGrammar.unbalancedBracketScopes.includes('comment.line.double-slash.excl'), 'line comments excluded');
});
