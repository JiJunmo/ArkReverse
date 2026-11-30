import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { selectionAnchorOffset } from './editor.js';
import { createSourceWorkflow } from './source-workflow.js';

test('keyboard dispatch switches the innermost function to bytecode, restores the full file caret, and yields to dialogs', async context => {
  const previous = { document: globalThis.document, window: globalThis.window };
  context.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete globalThis[key]; else globalThis[key] = value;
    }
  });
  const handlers = new Map(), elements = new Map();
  const element = id => {
    if (!elements.has(id)) elements.set(id, { hidden: false, open: false, value: '',
      addEventListener() {}, replaceChildren() {}, querySelector() { return element('form'); } });
    return elements.get(id);
  };
  let modal = false, nativeCommand;
  globalThis.document = { getElementById: element, querySelector: () => modal ? {} : null,
    addEventListener: (name, callback) => handlers.set(name, callback) };
  globalThis.window = { addEventListener() {}, arkreverseDesktop: { onSourceCommand: callback => { nativeCommand = callback; } } };
  const view = { sourceId: 'source-1', navigation: { offset: 0, functions: [
    { entityKey: 'outer', bodyRange: { start: 0, end: 100 } },
    { entityKey: 'inner', bodyRange: { start: 30, end: 50 } },
  ] } };
  const state = { project: { id: 'p' }, unit: { id: 'u', availableViews: ['source', 'runtime', 'bytecode'] },
    selectedFile: { id: 'file', path: 'entry.ts' }, selectedFunction: null, view: 'source', viewResult: view };
  let selection = { start: 42, end: 42, scrollTop: 77 }, searches = 0;
  const opens = [], editor = { input: { closest() { return this; } }, selection: () => selection,
    restore: position => { selection = position; } };
  createSourceWorkflow({ state, editor, api: () => { throw Error('Unexpected API call'); },
    search: () => { searches++; },
    async open(target) {
      opens.push(target); state.view = target.view;
      state.selectedFunction = target.fn ? { id: target.fn } : null;
      state.viewResult = target.view === 'bytecode' ? {} : view;
      selection = { start: 0, end: 0, scrollTop: 0 };
    } });
  const key = async (key, target = editor.input, extra = {}) => {
    let prevented = false;
    handlers.get('keydown')({ key, target, preventDefault() { prevented = true; }, ...extra });
    await setImmediate();
    return prevented;
  };
  assert.equal(await key('Tab'), true);
  assert.deepEqual(opens[0], { file: 'file', fn: 'inner', view: 'bytecode' });
  assert.equal(await key('Tab'), true);
  assert.equal(state.selectedFunction, null);
  assert.equal(state.view, 'source');
  assert.equal(selection.start, 42);
  assert.equal(selection.scrollTop, 77);
  const form = { closest: () => ({}) };
  for (const keyName of ['d', 'x', 'n', ';', 'Escape', 'Tab']) assert.equal(await key(keyName, form), false);
  assert.equal(await key('d', editor.input, { isComposing: true }), false);
  modal = true;
  assert.equal(await key('Escape'), false);
  assert.equal(await key('Tab'), false);
  nativeCommand('search'); assert.equal(searches, 0);
  modal = false;
  await key('F', editor.input, { ctrlKey: true, shiftKey: true });
  assert.equal(searches, 1);
  assert.equal(opens.length, 2);
});

test('selectionAnchorOffset trims leading whitespace from Windows double-click selections and workflow forwards pointer offset & IME D/X', async context => {
  assert.equal(selectionAnchorOffset('  foo()', 0, 5), 2);
  assert.equal(selectionAnchorOffset('foo() ', 0, 6), 0);
  assert.equal(selectionAnchorOffset('   ', 0, 3), 0);
  assert.equal(selectionAnchorOffset('foo()', 3, 3), 3);

  const previous = { document: globalThis.document, window: globalThis.window };
  context.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete globalThis[key]; else globalThis[key] = value;
    }
  });
  const handlers = new Map(), elements = new Map();
  const element = id => {
    if (!elements.has(id)) elements.set(id, { hidden: false, open: false, value: '', textContent: '',
      classList: { toggle() {} }, addEventListener() {}, replaceChildren() {},
      querySelector() { return element('form'); } });
    return elements.get(id);
  };
  globalThis.document = { getElementById: element, querySelector: () => null,
    addEventListener: (name, callback) => handlers.set(name, callback) };
  globalThis.window = { addEventListener() {} };

  const requests = [], detailCalls = [];
  const state = {
    project: { id: 'p' },
    unit: { id: 'u', availableViews: ['source'] },
    selectedFile: { id: 'file-1', path: 'entry.ts' },
    selectedFunction: null,
    view: 'source',
    viewResult: {
      sourceId: 'src-1',
      navigation: { sourceUnitKey: 'file-1', sourceId: 'src-1', offset: 10, mode: 'readable-js', functions: [] },
    },
  };
  const editor = {
    input: { closest() { return this; } },
    selection: () => ({ start: 0, end: 5, anchor: 2, scrollTop: 0, scrollLeft: 0 }),
    restore() {},
    reveal() {},
  };
  const workflow = createSourceWorkflow({
    state,
    editor,
    api: async url => {
      requests.push(url);
      if (url.startsWith('/api/navigation/resolve'))
        return { target: { resolution: 'exact', entityKey: 'fn:target' } };
      if (url.startsWith('/api/navigation/locate'))
        return { targets: [{ sourceUnitKey: 'file-1', logicalPath: 'entry.ts', sourceId: 'src-1', range: { start: 20, end: 25 } }] };
      throw new Error(`Unexpected API call: ${url}`);
    },
    details: key => { detailCalls.push(key); },
    open: async () => {},
  });

  workflow.pointer({ offset: 4, command: true });
  await setImmediate();
  await setImmediate();
  assert.ok(requests.some(url => url.includes('/api/navigation/resolve') && url.includes('offset=14')));
  assert.ok(requests.some(url => url.includes('/api/navigation/locate') && url.includes('entity=fn%3Atarget')));

  // Simulated Windows Chinese IME keydown for X (find references) while read-only editor is focused
  let prevented = false;
  handlers.get('keydown')({ key: 'Process', code: 'KeyX', keyCode: 229, target: editor.input, preventDefault() { prevented = true; } });
  await setImmediate();
  await setImmediate();
  assert.equal(prevented, true);
  assert.ok(requests.some(url => url.includes('/api/navigation/resolve') && url.includes('offset=12')));
  assert.deepEqual(detailCalls, ['fn:target']);

  // Negative resolved offset (clicking synthetic banner line of an inlined function) shows a clear error without calling API
  state.viewResult.navigation.offset = -50;
  const countBefore = requests.length;
  workflow.pointer({ offset: 5, command: true });
  await setImmediate();
  assert.equal(requests.length, countBefore);
  assert.match(elements.get('source-command-status').textContent, /源码标识符/);
});
