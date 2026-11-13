import assert from 'node:assert/strict';
import test from 'node:test';
import type { SirOperation, SirPayload } from '@arkreverse/sir';
import { recoverMemberDefinitions } from '../src/index.js';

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
