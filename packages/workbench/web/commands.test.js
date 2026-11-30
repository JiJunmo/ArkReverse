import assert from 'node:assert/strict';
import test from 'node:test';
import { sourceCommand, shortcutLabel } from './commands.js';

test('JADX source actions require code focus and leave form input, modifiers and IME untouched', () => {
  for (const [key, command] of [['d', 'definition'], ['x', 'references'], ['n', 'rename'], [';', 'comment'], ['Tab', 'toggle-code']]) {
    assert.equal(sourceCommand({ key }, { sourceFocused: true }), command);
    assert.equal(sourceCommand({ key }), null);
    for (const modifiers of [{ ctrlKey: true }, { metaKey: true }, { altKey: true }, { shiftKey: true },
      { isComposing: true }, { keyCode: 229 }, { defaultPrevented: true }, { repeat: true }]) {
      // Ctrl/Cmd+N is the separate global file search action.
      const expected = key === 'n' && (modifiers.ctrlKey || modifiers.metaKey) ? 'files' : null;
      assert.equal(sourceCommand({ key, ...modifiers }, { sourceFocused: true }), expected);
    }
  }
  const formTarget = { closest: () => ({}) };
  for (const key of ['d', 'x', 'n', ';', 'Escape', 'Tab'])
    assert.equal(sourceCommand({ key, target: formTarget }), null);
  assert.equal(sourceCommand({ key: 'Escape' }), 'back');
  assert.equal(sourceCommand({ key: 'ArrowRight', altKey: true }), 'forward');
  assert.equal(sourceCommand({ key: 'ArrowLeft', altKey: true }), 'back');
});

test('search, tab closing and displayed modifiers agree across platforms without swallowing shifted commands', () => {
  for (const modifier of ['ctrlKey', 'metaKey']) {
    assert.equal(sourceCommand({ key: 'n', [modifier]: true }), 'files');
    assert.equal(sourceCommand({ key: 'f', [modifier]: true }), 'find');
    assert.equal(sourceCommand({ key: 'F', [modifier]: true, shiftKey: true }), 'search');
    assert.equal(sourceCommand({ key: 'w', [modifier]: true }), 'close-tab');
    assert.equal(sourceCommand({ key: 'W', [modifier]: true, shiftKey: true }), null);
    assert.equal(sourceCommand({ key: 'N', [modifier]: true, shiftKey: true }), null);
  }
  assert.equal(shortcutLabel('Mod+Shift+F', 'MacIntel'), 'Cmd+Shift+F');
  assert.equal(shortcutLabel('Mod+N', 'Win32'), 'Ctrl+N');
  assert.equal(shortcutLabel('Alt+Right', 'Linux x86_64'), 'Alt+→');
});

test('Windows Chinese IME Process/keyCode=229 and full-width punctuation still dispatch inside read-only code editor but never in forms', () => {
  const formTarget = { closest: () => ({}) };
  for (const [event, expected] of [
    [{ key: 'Process', code: 'KeyD', keyCode: 229 }, 'definition'],
    [{ key: 'Process', code: 'KeyX', keyCode: 229, isComposing: true }, 'references'],
    [{ key: 'Process', code: 'KeyN', keyCode: 229 }, 'rename'],
    [{ key: '；', code: 'Semicolon' }, 'comment'],
    [{ key: 'Process', code: 'Semicolon', keyCode: 229 }, 'comment'],
    [{ key: 'Process', code: 'Tab', keyCode: 229 }, 'toggle-code'],
    [{ key: 'Process', code: 'Escape', keyCode: 229 }, 'back'],
    [{ key: 'Process', code: 'KeyF', keyCode: 229, ctrlKey: true }, 'find'],
    [{ key: 'Process', code: 'KeyF', keyCode: 229, ctrlKey: true, shiftKey: true }, 'search'],
    [{ key: 'Process', code: 'ArrowLeft', keyCode: 229, altKey: true }, 'back'],
    [{ key: 'Process', code: 'ArrowRight', keyCode: 229, altKey: true }, 'forward'],
  ]) {
    assert.equal(sourceCommand(event, { sourceFocused: true }), expected);
    assert.equal(sourceCommand({ ...event, target: formTarget }, { sourceFocused: false }), null);
  }
});
