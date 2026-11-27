import assert from 'node:assert/strict';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { simplifyReadableAst } from '../src/readable-transforms.js';

const helpers = {
  __ark_call: (fn: Function, receiver: unknown, args: unknown[]) => Reflect.apply(fn, receiver, args),
  __ark_defineOwn: (object: object, key: PropertyKey, value: unknown) => Object.defineProperty(object, key,
    { value, writable: true, enumerable: true, configurable: true }),
  __ark_definedLexical: (value: unknown, _name: string) => value,
};
const evaluate = (body: string, extra: object = {}) => runInNewContext(
  '"use strict"; (function(arg0,arg1,arg2) ' + body + ')', { ...helpers, ...extra }, { timeout: 500 });
const restored = (body: string) => simplifyReadableAst(body, ['arg0', 'arg1', 'arg2']);

test('primitive lexical guards disappear without dropping evaluation of other arguments', () => {
  const body = '{__ark_definedLexical("tag","slot");return __ark_definedLexical(7,"slot");}';
  const text = restored(body);
  assert.doesNotMatch(text, /__ark_definedLexical/); assert.equal(evaluate(text)(), 7);
  const effect = '{return __ark_definedLexical(7,arg0());}';
  let calls = 0; assert.equal(evaluate(restored(effect))(() => { calls++; return 'slot'; }), 7); assert.equal(calls, 1);
  const shadow = '{const __ark_definedLexical=()=>9;return __ark_definedLexical(7,"slot");}';
  assert.equal(evaluate(restored(shadow))(), 9);
});

test('call reconstruction preserves getter order and a saved method changed by an argument getter', () => {
  const body = '{const tmp0=arg0;const tmp1=tmp0.method;const tmp2=arg0.argument;return __ark_call(tmp1,tmp0,[tmp2]);}';
  const run = (text: string) => {
    const events: string[] = [];
    const object = { get method() { events.push('method'); return function(this: unknown, value: number) {
      assert.equal(this, object); events.push('old'); return value; }; },
      get argument() { events.push('argument'); Object.defineProperty(object, 'method', { value: () => 99 }); return 7; } };
    return { value: evaluate(text)(object), events };
  };
  const text = restored(body); assert.doesNotMatch(text, /__ark_call|const tmp/);
  assert.deepEqual(run(text), run(body));
});

test('strict comparison orientation keeps producer reads before later comparison operands', () => {
  const body = '{const tmp0=arg0.first;const tmp1=arg0.second;return __ark_call(arg1,void 0,[tmp0===tmp1]);}';
  const run = (text: string) => {
    const events: string[] = [], value = evaluate(text)({ get first() { events.push('first'); return 7; },
      get second() { events.push('second'); return 7; } }, (equal: boolean) => { events.push('call'); return equal; });
    return { value, events };
  };
  assert.deepEqual(run(restored(body)), { value: true, events: ['first', 'second', 'call'] });
  const coercing = '{const tmp0=arg0();return arg1.value==tmp0;}';
  const coercionEvents: string[] = [];
  assert.equal(evaluate(restored(coercing))(() => { coercionEvents.push('produce'); return 7; },
    { get value() { coercionEvents.push('read'); return { valueOf() { coercionEvents.push('convert'); return 7; } }; } }), true);
  assert.deepEqual(coercionEvents, ['produce', 'read', 'convert']);
});

test('forwarding never crosses dependent writes, unknown calls or conditional evaluation', () => {
  assert.equal(evaluate(restored('{const tmp0=arg0;arg0=9;return tmp0;}'))(7), 7);
  for (const body of ['{const tmp0=arg0();arg1();return tmp0;}', '{const tmp0=arg0();return arg1&&tmp0;}']) {
    const events: string[] = [];
    const value = evaluate(restored(body))(() => { events.push('produce'); return 7; },
      body.includes('arg1();') ? () => events.push('barrier') : false);
    assert.deepEqual(events, body.includes('arg1();') ? ['produce', 'barrier'] : ['produce']);
    assert.equal(value, body.includes('arg1();') ? 7 : false);
  }
  const lookup = '{const tmp0=arg0();return arg1.method(tmp0);}';
  const events: string[] = [];
  evaluate(restored(lookup))(() => { events.push('produce'); return 7; },
    { get method() { events.push('lookup'); return () => 8; } });
  assert.deepEqual(events, ['produce', 'lookup']);
});

test('dead stores preserve getter effects, old catch values, finally reads and loop observations', () => {
  const body = '{let tmp0;tmp0=arg0.x;tmp0=arg0.y;return tmp0;}';
  const events: string[] = [];
  assert.equal(evaluate(restored(body))({ get x() { events.push('x'); return 3; }, get y() { events.push('y'); return 4; } }), 4);
  assert.deepEqual(events, ['x', 'y']);
  const caught = '{let tmp0=7;try{tmp0=arg0();}catch(error){return tmp0;}return tmp0;}';
  assert.equal(evaluate(restored(caught))(() => { throw 'marker'; }), 7);
  const final = '{let tmp0=1;try{tmp0=2;return 3;}finally{arg0(tmp0);}}';
  let observed: unknown; assert.equal(evaluate(restored(final))((value: unknown) => observed = value), 3); assert.equal(observed, 2);
  const loop = '{let tmp0=1;while(arg0()){tmp0=2;}return tmp0;}';
  let calls = 0; assert.equal(evaluate(restored(loop))(() => calls++ === 0), 2);
  const conditional = '{let tmp0=1;arg0&&(tmp0=2);return tmp0;}';
  assert.equal(evaluate(restored(conditional))(false), 1);
});

test('optional calls and computed optional keys never swallow an unconditional producer', () => {
  for (const body of ['{const tmp0=arg0();return arg1?.(tmp0);}',
    '{const tmp0=arg0();return arg1?.method(tmp0);}', '{const tmp0=arg0();return arg1?.[tmp0];}']) {
    let calls = 0;
    assert.equal(evaluate(restored(body))(() => { calls++; return 7; }, null), undefined);
    assert.equal(calls, 1, restored(body));
  }
});

test('constant assignment errors and captured writes remain observable', () => {
  assert.throws(() => evaluate(restored('{const tmp0=1;tmp0=2;return 3;}'))(), { name: 'TypeError' });
  let calls = 0;
  const constantBarrier = '{const tmp1=arg0();const tmp0=1;tmp0=2;return tmp1;}';
  assert.throws(() => evaluate(restored(constantBarrier))(() => { calls++; return 7; }), { name: 'TypeError' });
  assert.equal(calls, 1);
  const capturedTdz = '{const tmp0=arg0(()=>tmp1);let tmp1=7;return tmp0;}';
  assert.throws(() => evaluate(restored(capturedTdz))((read: Function) => read()), { name: 'ReferenceError' });
  const capture = '{let tmp0=5;return ()=>{tmp0+=1;return tmp0;};}';
  const fn = evaluate(restored(capture))(); assert.equal(fn(), 6); assert.equal(fn(), 7);
  const staticField = '{let tmp0=1;tmp0=2;class C{static value=tmp0;}return C.value;}';
  assert.equal(evaluate(restored(staticField))(), 2);
  const instanceField = '{let tmp0=1;class C{value=tmp0;}tmp0=2;return new C().value;}';
  assert.equal(evaluate(restored(instanceField))(), 2);
  const tdz = '{const tmp0=tmp0;return 7;}';
  assert.throws(() => evaluate(restored(tdz))(), { name: 'ReferenceError' });
});

test('redundant rethrow shells retain lexical scope and the same exception identity', () => {
  const body = '{let tmp0=1;try{let tmp0=2;arg0(tmp0);}catch(error){throw error;}return tmp0;}';
  const text = restored(body); assert.doesNotMatch(text, /catch/);
  const seen: unknown[] = []; assert.equal(evaluate(text)((value: unknown) => seen.push(value)), 1);
  assert.deepEqual(seen, [2]);
  const marker = {}; assert.throws(() => evaluate(text)(() => { throw marker; }), error => error === marker);
  const effect = '{try{arg0();}catch(error){arg1();throw error;}}';
  let calls = 0; assert.throws(() => evaluate(restored(effect))(() => { throw marker; }, () => calls++), error => error === marker);
  assert.equal(calls, 1);
});

test('fresh literal assembly preserves field values, getter order, descriptors and array holes', () => {
  const body = '{const tmp0={left:null,right:null};__ark_defineOwn(tmp0,"left",arg0.left);__ark_defineOwn(tmp0,"right",arg0.right);return tmp0;}';
  const text = restored(body); assert.doesNotMatch(text, /__ark_defineOwn/);
  const events: string[] = [], result = evaluate(text)({ get left() { events.push('left'); return 3; },
    get right() { events.push('right'); return 4; } });
  assert.equal(JSON.stringify(result), '{"left":3,"right":4}'); assert.deepEqual(events, ['left', 'right']);
  assert.deepEqual(Object.getOwnPropertyDescriptor(result, 'left'), { value: 3, writable: true, enumerable: true, configurable: true });
  const array = '{const tmp0=[];__ark_defineOwn(tmp0,1,arg0());__ark_defineOwn(tmp0,3,arg1());return tmp0;}';
  const values = evaluate(restored(array))(() => 3, () => 4);
  assert.equal(values.length, 4); assert.equal(0 in values, false); assert.equal(2 in values, false);
  assert.equal(values[1], 3); assert.equal(values[3], 4);
  const proto = '{const tmp0={};__ark_defineOwn(tmp0,"__proto__",arg0);return tmp0;}';
  const prototype = {}; const object = evaluate(restored(proto))(prototype);
  assert.equal(Object.hasOwn(object, '__proto__'), true); assert.equal(object.__proto__, prototype);
  assert.notEqual(Object.getPrototypeOf(object), prototype);
});

test('literals keep partial initialization, duplicate stores, escaping identity and readable method properties', () => {
  const partial = '{let tmp0;try{tmp0={};__ark_defineOwn(tmp0,"x",1);__ark_defineOwn(tmp0,"y",arg0());}catch(error){arg1(tmp0);}return tmp0;}';
  let observed: unknown;
  const object = evaluate(restored(partial))(() => { throw 'marker'; }, (value: unknown) => observed = value);
  assert.equal(object, observed); assert.equal(JSON.stringify(object), '{"x":1}');
  const duplicate = '{const tmp0={};__ark_defineOwn(tmp0,"x",arg0());__ark_defineOwn(tmp0,"x",arg0());return tmp0;}';
  let calls = 0; assert.equal(evaluate(restored(duplicate))(() => ++calls).x, 2); assert.equal(calls, 2);
  const escaped = '{const tmp0={};arg0(tmp0);__ark_defineOwn(tmp0,"x",7);return tmp0;}';
  let first: unknown; const same = evaluate(restored(escaped))((value: unknown) => first = value); assert.equal(same, first);
  const named = '{const tmp0={};__ark_defineOwn(tmp0,"method",function customName(){});return tmp0.method.name;}';
  assert.equal(evaluate(restored(named))(), 'customName');
  const anonymous = '{const tmp0={};__ark_defineOwn(tmp0,"method",function(){});return tmp0;}';
  assert.match(restored(anonymous), /\{\s*"?method"?:\s*function\s*\(\)\s*\{\s*\}\s*\}/);
  assert.equal(typeof (evaluate(restored(anonymous))() as { method: unknown }).method, 'function');
});
