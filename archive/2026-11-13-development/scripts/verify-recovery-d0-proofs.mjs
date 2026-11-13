import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';

// Own minimal models only. Never execute a decompiled application function.
export function verifyD0Proofs() {
  const outcomes = [];
  for (const absent of [null, undefined, {}, { id: 3 }]) {
    const original = p => { let v; if (p !== null) { if (p !== undefined) v = p.id; else v = undefined; } else v = undefined; return v; };
    assert.equal(original(absent), absent?.id);
  }
  const guarded = () => { let reads = 0; const p = { get id() { reads++; return 2; } }; assert.equal(p?.id, 2); assert.equal(reads, 1); };
  guarded(); outcomes.push({ id: 'guarded-property-to-optional', passed: true });

  // A method snapshot can be represented by normal JS call evaluation: receiver
  // and property are fixed before argument getters execute.
  function methodModel(inline) {
    const events = []; const old = function (s) { events.push(this === receiver ? 'old:this' : 'bad-this'); return s; };
    const receiver = { get emit() { events.push('method'); return old; } };
    const p = { get id() { events.push('argument'); return 3; } };
    const result = inline ? receiver.emit('id:' + p?.id) : (() => { const recv = receiver; const fn = recv.emit; const arg = 'id:' + p?.id; return Reflect.apply(fn, recv, [arg]); })();
    return { events, result };
  }
  assert.deepEqual(methodModel(false), methodModel(true));
  outcomes.push({ id: 'method-call-preserves-receiver-and-argument-order', passed: true });

  // One independent snapshot is genuinely needed across a user callback.
  function listModel(repeated) {
    const state = { list: [1] }; const log = () => { state.list = []; };
    if (repeated) { log(state.list.length); return state.list.length; }
    const saved = state.list; log(saved.length); return saved.length;
  }
  assert.equal(listModel(false), 1); assert.equal(listModel(true), 0);
  outcomes.push({ id: 'property-snapshot-across-callback', passed: true, saved: 1, repeated: 0 });

  for (const throws of [false, true]) {
    function comparisonModel(inline) {
      const events = []; const p = { get action() { events.push('action'); return 1; } };
      const load = () => { events.push('load'); if (throws) throw new Error('load'); return { get FLAG() { events.push('flag'); return 1; } }; };
      try {
        const value = inline ? p.action === load().FLAG : (() => { const saved = p.action; const module = load(); return module.FLAG === saved; })();
        return { value, events };
      } catch (e) { return { error: e.message, events }; }
    }
    assert.deepEqual(comparisonModel(false), comparisonModel(true));
  }
  outcomes.push({ id: 'strict-comparison-orientation-keeps-read-before-load', passed: true });
  function receiverModel(inline) {
    const events = []; const factory = () => { events.push('factory'); return { set want(v) { events.push(v); } }; };
    if (inline) factory().want = 3; else { const value = factory(); value.want = 3; }
    return events;
  }
  assert.deepEqual(receiverModel(false), receiverModel(true));
  outcomes.push({ id: 'adjacent-single-use-assignment-receiver', passed: true });
  for (const a of [false, true]) for (const b of [false, true]) for (const c of [false, true]) {
    const lowered = () => { let x; if (a) x = a; else x = b; let y; if (x) y = x; else y = c; return y; };
    assert.equal(lowered(), a || b || c);
  }
  outcomes.push({ id: 'boolean-short-circuit-forwarding', passed: true });
  return outcomes;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  console.log(JSON.stringify(verifyD0Proofs(), null, 2));
