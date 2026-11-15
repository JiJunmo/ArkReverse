import assert from 'node:assert/strict';
import type { RawSnapshotFunction, RawAbcString } from '@arkreverse/abckit';

export interface RawExecutionStep {
  pc: number;
  mnemonic: string;
  accumulator: unknown;
  registers: readonly (readonly [number, unknown])[];
  handlerPc?: number;
}

// Test-only register interpreter for the D4 controlled functions. It deliberately
// consumes neither CFG, SSA, recovery plans nor generated JS. This is a bounded
// semantic cross-check, not a substitute for an official Ark VM execution.
// Reference: arkcompiler_ets_runtime/ecmascript/interpreter/interpreter-inl.cpp
// (MOV/LDA/STA, JEQZ/JNEZ, CALL*, EXCEPTION), and method.cpp:FindCatchBlock.
const supported = new Set(['nop', 'ldundefined', 'ldnull', 'ldtrue', 'ldfalse', 'ldhole',
  'ldai', 'lda.str', 'lda', 'sta', 'mov', 'createemptyarray', 'getiterator', 'ldobjbyname',
  'callruntime.istrue', 'callruntime.isfalse', 'throw.ifnotobject', 'stricteq', 'strictnoteq',
  'eq', 'noteq', 'add2', 'less', 'tonumeric', 'inc', 'neg', 'callarg0', 'callarg1', 'callargs2', 'callthis0', 'callthis1',
  'jeqz', 'jnez', 'jmp', 'throw', 'return', 'returnundefined']);
const hole = Symbol('raw-execution-hole');
const isObject = (value: unknown) => value !== null && ['object', 'function'].includes(typeof value);

export function executeControlledRaw(raw: RawSnapshotFunction, strings: readonly RawAbcString[],
  args: readonly unknown[], trace: RawExecutionStep[] = []): unknown {
  assert.ok(raw.code && raw.code.decode.status === 'complete');
  const code = raw.code;
  // Unsupported instructions and typed catches are harness failures. Validate
  // before executing so a bytecode catch cannot swallow a missing interpreter op.
  for (const i of code.decode.instructions) assert.ok(supported.has(i.mnemonic), 'Unsupported raw test instruction: ' + i.mnemonic);
  for (const region of raw.exceptions) for (const handler of region.catches) assert.equal(handler.catchTypeEntityId, null);
  assert.equal(code.numArgs, args.length + 3, 'Only controlled static functions with the standard three implicit arguments');
  const registers: any[] = Array(code.numVregs + code.numArgs).fill(undefined);
  registers.splice(code.numVregs + 3, args.length, ...args);
  const instructions = new Map(code.decode.instructions.map(i => [Number(i.pc), i]));
  const values = new Map(strings.map(s => [s.entityId, s.displayText]));
  for (const i of code.decode.instructions) {
    for (const operand of i.operands.filter(o => o.kind === 'vreg'))
      assert.ok(Number(operand.value) < registers.length, 'Register outside controlled frame');
    for (const target of i.targets ?? []) assert.ok(instructions.has(Number(target)), 'Invalid controlled jump target');
    if (i.mnemonic === 'lda.str' || i.mnemonic === 'ldobjbyname')
      assert.ok(values.has(i.operands.find(o => o.kind === 'id')!.reference!.entityId!));
  }
  let accumulator: any, pc = 0;
  for (let count = 0; count < 10_000; count++) {
    const i = instructions.get(pc);
    assert.ok(i, 'Unknown raw instruction PC: ' + pc);
    const r = i.operands.filter(o => o.kind === 'vreg').map(o => Number(o.value));
    const immediate = i.operands.find(o => o.kind === 'immediate');
    const stringId = i.operands.find(o => o.kind === 'id')?.reference?.entityId;
    const string = () => values.get(stringId!)!;
    const step: RawExecutionStep = { pc, mnemonic: i.mnemonic, accumulator,
      registers: r.map(id => [id, registers[id]] as const) };
    trace.push(step);
    let next = pc + i.size;
    try {
      switch (i.mnemonic) {
        case 'nop': break;
        case 'ldundefined': accumulator = undefined; break;
        case 'ldnull': accumulator = null; break;
        case 'ldtrue': accumulator = true; break;
        case 'ldfalse': accumulator = false; break;
        case 'ldhole': accumulator = hole; break;
        case 'ldai': accumulator = Number(immediate!.signedValue ?? immediate!.value); break;
        case 'lda.str': accumulator = string(); break;
        case 'lda': accumulator = registers[r[0]!]; break;
        case 'sta': registers[r[0]!] = accumulator; break;
        case 'mov': registers[r[0]!] = registers[r[1]!]; break;
        case 'createemptyarray': accumulator = []; break;
        case 'getiterator': accumulator = Reflect.apply(accumulator[Symbol.iterator], accumulator, []); break;
        case 'ldobjbyname': accumulator = accumulator[string()]; break;
        case 'callruntime.istrue': accumulator = !!accumulator; break;
        case 'callruntime.isfalse': accumulator = !accumulator; break;
        case 'throw.ifnotobject': if (!isObject(registers[r[0]!])) throw new TypeError('Not an object'); break;
        case 'stricteq': accumulator = registers[r[0]!] === accumulator; break;
        case 'strictnoteq': accumulator = registers[r[0]!] !== accumulator; break;
        case 'eq': accumulator = registers[r[0]!] == accumulator; break;
        case 'noteq': accumulator = registers[r[0]!] != accumulator; break;
        case 'add2': accumulator = registers[r[0]!] + accumulator; break;
        case 'less': accumulator = registers[r[0]!] < accumulator; break;
        case 'tonumeric': accumulator = typeof accumulator === 'bigint' ? accumulator : +accumulator; break;
        case 'inc': accumulator++; break;
        case 'neg': accumulator = -accumulator; break;
        case 'callarg0': accumulator = Reflect.apply(accumulator, undefined, []); break;
        case 'callarg1': accumulator = Reflect.apply(accumulator, undefined, [registers[r[0]!]]); break;
        case 'callargs2': accumulator = Reflect.apply(accumulator, undefined, [registers[r[0]!], registers[r[1]!]]); break;
        case 'callthis0': accumulator = Reflect.apply(accumulator, registers[r[0]!], []); break;
        case 'callthis1': accumulator = Reflect.apply(accumulator, registers[r[0]!], [registers[r[1]!]]); break;
        // These opcodes test tagged boolean/number values, NOT JS truthiness.
        case 'jeqz': if (accumulator === false || typeof accumulator === 'number' && accumulator === 0) next = Number(i.targets![0]); break;
        case 'jnez': if (accumulator === true || typeof accumulator === 'number' && accumulator !== 0) next = Number(i.targets![0]); break;
        case 'jmp': next = Number(i.targets![0]); break;
        case 'throw': throw accumulator;
        case 'return': return accumulator;
        case 'returnundefined': return undefined;
      }
    } catch (error) {
      // Official FindCatchBlock scans the encoded table in order and stops at
      // the first covering entry. Handler execution retains register contents.
      const handler = raw.exceptions.find(region => Number(region.protected.startPc) <= pc &&
        pc < Number(region.protected.endPc) && region.catches.length)?.catches[0];
      if (!handler) throw error;
      next = Number(handler.handler.startPc);
      step.handlerPc = next;
      accumulator = error;
    }
    pc = next;
  }
  throw new Error('Controlled raw execution exceeded its instruction budget');
}
