import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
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
