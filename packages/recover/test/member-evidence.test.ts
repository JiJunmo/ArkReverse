import assert from 'node:assert/strict';
import test from 'node:test';
import type { SirOperation, SirPayload } from '@arkreverse/sir';
import { recoverMemberDefinitions } from '../src/index.js';
import { acyclicValueOriginResolver, acyclicValueRootResolver, reachableValueRootResolver, valueSourceResolver } from '../src/value-origin.js';

const fn = (operations: SirOperation[]) => ({ operations, rawFunctionEntityKey: 'initializer' });
const str = (displayText: string): SirPayload => ({ kind: 'string', displayText, rawEntityKey: null, evidence: 'raw-operand' });
const ref = (rawEntityKey: string): SirPayload => ({ kind: 'function', rawEntityKey, backendRawName: rawEntityKey, evidence: 'raw-operand' });
const op = (id: string, kind: string, inputs: Record<string, string> = {}, payload: SirPayload[] = []): SirOperation => ({
  operationId: id, sourceNodeId: id, kind, blockId: 'entry', order: 0,
  opcode: { isa: 'dynamic', value: 0, name: kind }, conditionCode: null,
  operandRoles: Object.keys(inputs), operandValueIds: Object.values(inputs), resultValueIds: [id], immediates: [],
  payload: { status: 'complete', values: payload, unavailableReason: null }, phiOperands: [], semanticStatus: 'lowered',
  effects: { reads: [], writes: [], mayInvokeUserCode: false, mayThrow: false, maySuspend: false, allocatesIdentity: false, orderBarrier: false },
  lowering: { ruleId: 'fixture', catalogOpcodeName: kind, catalogSemanticsStatus: 'official', reason: 'controlled member graph' }, originSetIds: [],
});
const base = () => [op('class', 'Definition.Class', {}, [ref('constructor')]),
  op('proto', 'Dyn.Ldobjbyname', { receiver: 'class' }, [str('prototype')]),
  op('name', 'Literal.String', {}, [str('amount')]), op('absent', 'Literal.Undefined'),
  op('get', 'Definition.Method', {}, [ref('getter')]), op('set', 'Definition.Method', {}, [ref('setter')])];
const accessor = (id: string, receiver = 'proto', getter = 'get', setter = 'absent', key = 'name') =>
  op(id, 'Dyn.DefineGetterSetterByValue', { receiver, key, getter, setter, setName: 'absent' });

test('member evidence distinguishes class/prototype and combines complementary accessors', () => {
  const result = recoverMemberDefinitions(fn([...base(), accessor('get-op'), accessor('set-op', 'proto', 'absent', 'set'), accessor('static-op', 'class')]));
  assert.deepEqual(result.retainedOperationIds, []);
  assert.deepEqual(result.definitions.map(d => [d.targetKey, d.member.kind, d.member.static]),
    [['getter', 'getter', false], ['setter', 'setter', false], ['getter', 'getter', true]]);
});

test('redefinition and dynamic names retain runtime operations rather than claiming a class member', () => {
  const repeated = recoverMemberDefinitions(fn([...base(), accessor('first'), accessor('later')]));
  assert.deepEqual(repeated.definitions, []); assert.deepEqual(repeated.retainedOperationIds, ['first', 'later']);
  const overwritten = recoverMemberDefinitions(fn([...base(), accessor('get-op'),
    op('write', 'Dyn.Stownbyname', { receiver: 'proto', value: 'absent' }, [str('amount')])]));
  assert.deepEqual(overwritten.definitions, []); assert.deepEqual(overwritten.retainedOperationIds, ['get-op', 'write']);
  const dynamic = recoverMemberDefinitions(fn([...base(), op('key', 'Core.Parameter'), accessor('dynamic', 'proto', 'get', 'absent', 'key')]));
  assert.deepEqual(dynamic.definitions, []); assert.deepEqual(dynamic.retainedOperationIds, ['dynamic']);
});

test('shared and loop Phi graphs resolve producer identity without expanding paths', () => {
  let reads = 0;
  const operations = base();
  let previous = 'proto', other = 'proto';
  for (let i = 0; i < 150; i++) {
    const inputs = { left: previous, right: other }, next = op('phi' + i, 'Core.Phi', inputs);
    const values = next.operandValueIds;
    Object.defineProperty(next, 'operandValueIds', { get() { reads++; return values; } });
    operations.push(next); other = previous; previous = next.operationId;
  }
  operations.push(op('loop', 'Core.Phi', { entry: previous, back: 'back' }),
    op('back', 'Core.Move', { source: 'loop' }), accessor('member', 'loop'));
  assert.equal(recoverMemberDefinitions(fn(operations)).definitions[0]?.member.constructorKey, 'constructor');
  assert.ok(reads < 1000, `shared values must be analyzed as a graph: ${reads}`);
  const ambiguous = [...base(), op('other', 'Definition.Class', {}, [ref('different')]),
    op('mixed', 'Core.Phi', { first: 'class', second: 'other', back: 'mixed' }), accessor('member', 'mixed')];
  assert.deepEqual(recoverMemberDefinitions(fn(ambiguous)).definitions, []);
  assert.deepEqual(recoverMemberDefinitions(fn([op('cycle', 'Core.Phi', { back: 'cycle' }), accessor('member', 'cycle')])).definitions, []);
  assert.deepEqual(recoverMemberDefinitions(fn([...base(), op('cycle', 'Core.Phi', { back: 'cycle' }),
    op('partial', 'Core.Phi', { known: 'class', unknown: 'cycle' }), accessor('member', 'partial')])).definitions, []);
});

test('source events keep distinct imports across shared Phi joins and reject unknown inputs', () => {
 const first=op('first','Binding.LazyModuleLoad'),second=op('second','Binding.ExternalModuleLoad');
 const operations=[first,second,op('initial','Core.Phi',{left:'first',right:'second'})];
 let previous='initial';
 for(let i=0;i<120;i++){const id='source'+i;operations.push(op(id,'Core.Phi',{left:previous,right:'initial'}));previous=id;}
 operations.push(op('loop','Core.Phi',{entry:previous,back:'loop'}),op('unknown','Core.Phi',{left:'loop',right:'missing'}),
  op('unrooted','Core.Phi',{back:'unrooted'}),op('partial','Core.Phi',{known:'first',unknown:'unrooted'}));
 const source=valueSourceResolver(fn(operations),new Set(['Binding.LazyModuleLoad','Binding.ExternalModuleLoad']));
 assert.deepEqual([...source('loop').reads],[first,second]);assert.equal(source('loop').complete,true);
 assert.equal(source('unknown').complete,false);assert.equal(source('missing').complete,false);
 assert.equal(source('partial').complete,false);
});

test('async branch proofs resolve shared Phi inputs and reject cyclic or conflicting origins', () => {
  const mode = op('mode', 'Generator.GetResumeMode');
  const operations = [mode, op('literal', 'Literal.Integer')];
  let left = mode.operationId;
  let right = mode.operationId;
  for (let i = 0; i < 100; i++) {
    const phi = op('join' + i, 'Core.Phi', { left, right });
    operations.push(phi);
    right = left;
    left = phi.operationId;
  }
  operations.push(
    op('cycle', 'Core.Phi', { entry: left, back: 'back' }),
    op('back', 'Core.Move', { source: 'cycle' }),
    op('conflict', 'Core.Phi', { left, right: 'literal' }),
    op('unknown', 'Core.Phi', { left, right: 'missing' }),
    op('empty', 'Core.Phi'),
  );
  const root = acyclicValueOriginResolver(new Map(operations.map(operation => [operation.operationId, operation])));
  assert.equal(root(left), mode);
  for (const value of ['cycle', 'back', 'conflict', 'unknown', 'empty']) {
    assert.equal(root(value), undefined, value);
  }
});

test('async rejection roots follow shared joins and count only distinct reachable terminal values', () => {
  const enter = op('enter', 'Async.Enter');
  const operations: SirOperation[] = [{ ...enter, resultValueIds: ['enter', 'other-value'] }];
  let left = 'enter';
  let right = 'enter';
  for (let i = 0; i < 100; i++) {
    const phi = op('join' + i, 'Core.Phi', { left, right });
    operations.push(phi);
    right = left;
    left = phi.operationId;
  }
  const aliases = [
    op('loop', 'Core.Phi', { entry: left, back: 'back' }),
    op('back', 'Core.Move', { source: 'loop' }),
    op('rootless', 'Core.Phi', { back: 'rootless' }),
    op('same', 'Core.Phi', { left: 'loop', right: 'rootless' }),
    op('conflict', 'Core.Phi', { left: 'same', right: 'other-value' }),
    op('unknown', 'Core.Phi', { left: 'same', right: 'missing' }),
  ];
  const definitions = new Map([...operations, ...aliases].flatMap(operation =>
    operation.resultValueIds.map(id => [id, operation] as const)));
  const root = reachableValueRootResolver(definitions);
  assert.equal(root('same'), 'enter');
  assert.equal(root('missing'), 'missing');
  for (const id of ['rootless', 'conflict', 'unknown']) assert.equal(root(id), undefined, id);
  const strictRoot = acyclicValueRootResolver(definitions);
  assert.equal(strictRoot(left), 'enter');
  assert.equal(strictRoot('missing'), 'missing');
  for (const id of ['loop', 'same', 'rootless', 'conflict', 'unknown']) assert.equal(strictRoot(id), undefined, id);
});
