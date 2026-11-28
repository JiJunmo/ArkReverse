import { loadBytecodeSemanticsCatalogForProfile,
  type BytecodeSemantics, type BytecodeSemanticsCatalog } from "@arkreverse/abckit";
import { canonicalHash } from "./canonical.js";
import type { AbstractLocation, EffectSummary, SirFunction, SirOperation, SirProgramV1 } from "./model.js";
import { computeSirCoverage, validateSirProgram } from "./validate.js";

interface RuleResult {
  readonly ruleId: string;
  readonly kind: string;
  readonly effects: EffectSummary;
  readonly reason: string;
}

export interface OpcodeLoweringCapability {
  readonly opcode: number;
  readonly opcodeName: string;
  readonly status: "lowered" | "opaque";
  readonly ruleId: string;
  readonly kind: string;
  readonly effects: EffectSummary;
}

const NONE: readonly AbstractLocation[] = [];
const UNKNOWN: readonly AbstractLocation[] = ["unknown"];
const HEAP: readonly AbstractLocation[] = ["heap"];
const ENVIRONMENT: readonly AbstractLocation[] = ["environment"];
const MODULE: readonly AbstractLocation[] = ["module"];
const GLOBAL: readonly AbstractLocation[] = ["global"];

export async function lowerSirWithDefaultCatalog(program: SirProgramV1): Promise<SirProgramV1> {
  const catalog = await loadBytecodeSemanticsCatalogForProfile(program.profileId);
  if (catalog === undefined) throw new Error(`No bytecode semantics catalog is registered for ${program.profileId}`);
  return lowerSir(program, catalog);
}

export function lowerSir(program: SirProgramV1, catalog: BytecodeSemanticsCatalog): SirProgramV1 {
  const inputErrors = validateSirProgram(program);
  if (inputErrors.length > 0) throw new Error(`Cannot lower invalid SIR: ${inputErrors.join("; ")}`);
  if (program.semantics !== "unlowered") return program;
  if (catalog.profileId !== program.profileId) {
    throw new Error(`SIR profile ${program.profileId} does not match semantics catalog ${catalog.profileId}`);
  }
  const functions = lowerSirFunctions(program.functions, catalog, program.sourceKind);
  const semantics = functions.every((item) => item.semantics === "complete") ? "complete" as const : "partial" as const;
  const coverage = computeSirCoverage(functions, program.originSets);
  const { sirId: _oldId, ...oldUnsigned } = program;
  const unsigned = { ...oldUnsigned, semantics, functions, coverage };
  const result: SirProgramV1 = { ...unsigned, sirId: canonicalHash(unsigned) };
  const errors = validateSirProgram(result);
  if (errors.length > 0) throw new Error(`Lowered SIR invariant failure: ${errors.join("; ")}`);
  return result;
}

export function lowerSirFunctions(functions: readonly SirFunction[], catalog: BytecodeSemanticsCatalog,
                                  sourceKind: SirProgramV1["sourceKind"]): SirFunction[] {
  const entries = indexGraphSemantics(catalog);
  return functions.map((fn) => {
    const operations = fn.operations.map(operation => lowerOperation(operation, entries.get(operation.opcode.name), sourceKind));
    const semantics = fn.importStatus === "complete" && operations.every(item => item.semanticStatus === "lowered")
      ? "complete" as const : "partial" as const;
    return { ...fn, graphRevision: fn.graphRevision + 1, semantics, operations };
  });
}

export function listOpcodeLoweringCapabilities(catalog: BytecodeSemanticsCatalog): readonly OpcodeLoweringCapability[] {
  return catalog.instructions.map((entry) => {
    const matched = entry.opcodeName.startsWith("DEPRECATED_GETMODULENAMESPACE_") ? null : classify(graphOpcodeName(entry.mnemonic));
    return matched === null
      ? { opcode: entry.opcode, opcodeName: entry.opcodeName, status: "opaque" as const,
          ruleId: "opaque.fallback", kind: "OpaqueOp", effects: effect(UNKNOWN, UNKNOWN, true, true, true, true, true) }
      : { opcode: entry.opcode, opcodeName: entry.opcodeName, status: "lowered" as const,
          ruleId: matched.ruleId, kind: matched.kind, effects: matched.effects };
  });
}

function lowerOperation(operation: SirOperation, catalogEntry: BytecodeSemantics | undefined,
                        sourceKind: SirProgramV1["sourceKind"]): SirOperation {
  if (operation.opcode.isa !== "dynamic") return opaque(operation, catalogEntry, "The operation uses an unsupported ISA.");
  if (operation.opcode.name === "COPYRESTARGS" && sourceKind !== "raw-bytecode-cfg")
    return opaque(operation, catalogEntry, "Rest-argument frame dependencies are currently reviewed only for raw CFG import.");
  if (operation.opcode.name === "GETMODULENAMESPACE" && operation.immediates.length !== 1)
    return opaque(operation, catalogEntry, "Legacy string-key namespace lookup has not been reviewed as an indexed module request.");
  const rule = classify(operation.opcode.name);
  if (rule === null) return opaque(operation, catalogEntry,
    "No reviewed ArkReverse semantic rule exists for this opcode variant.");
  if (!validArity(operation.opcode.name, operation.operandValueIds.length)) return opaque(operation, catalogEntry,
    `The reviewed rule rejects operand arity ${operation.operandValueIds.length}.`);
  return { ...operation, kind: rule.kind,
    operandRoles: rolesFor(operation.opcode.name, operation.operandValueIds.length, sourceKind),
    semanticStatus: "lowered", effects: rule.effects,
    lowering: { ruleId: rule.ruleId, catalogOpcodeName: operation.opcode.name,
      catalogSemanticsStatus: catalogEntry?.semanticsStatus ?? "unavailable", reason: rule.reason } };
}

function classify(name: string): RuleResult | null {
  if (name === "STARRAYSPREAD") return rule("array.spread", "Dyn.ArraySpread",
    effect(UNKNOWN, UNKNOWN, true, true, false, false, true), "Spreads into an array; JS recovery is restricted to a proven fresh rest-array copy.");
  if (name === "COPYRESTARGS") return rule("frame.rest-arguments", "Dyn.CopyRestArgs",
    effect(NONE, NONE, false, true, false, true, false), "Copies actual user arguments starting at the encoded index into a fresh array.");
  if (name === "SUPERCALLSPREAD") return rule("call.super-spread", "Dyn.SuperCallSpread",
    effect(UNKNOWN, UNKNOWN, true, true, false, true, true), "Reads the supplied function prototype, iterates the argument array and constructs with current newTarget.");
  if (name === "DYNAMICIMPORT") return rule("binding.dynamic-import", "Binding.DynamicImport",
    effect(UNKNOWN, UNKNOWN, true, true, false, true, true), "Enqueues asynchronous module loading in the current function's module context.");
  if (name === "GETMODULENAMESPACE") return rule("binding.module-namespace", "Binding.ModuleNamespace",
    effect(MODULE, UNKNOWN, true, true, false, true, true), "Resolves the requested-module index to its runtime namespace, preserving module identity.");
  if (name === "DEFINEFIELDBYNAME") return rule("property.define-field-name", "Dyn.DefineFieldByName",
    effect(HEAP, ["heap", "unknown"], true, true, false, false, true), "Creates an own writable/enumerable/configurable data field, then yields undefined.");
  if (name === "PARAMETER") return rule("core.parameter", "Core.Parameter", pure(), "SSA parameter; no runtime effect.");
  if (name === "CONSTANT") return rule("core.constant", "Core.ConstantBits", pure(), "Exact constant bits are carried by payload.");
  if (name === "LDA" || name === "STA" || name === "MOV") {
    return rule("core.move", "Core.Move", pure(), "Raw register/accumulator transfer preserved as an SSA definition.");
  }
  if (name === "LDAI" || name === "FLDAI") {
    return rule("literal.immediate", name === "LDAI" ? "Literal.Integer" : "Literal.Float",
      pure(), "Immediate literal bits are preserved on the operation.");
  }
  if (name === "PHI") return rule("core.phi", "Core.Phi", pure(), "SSA merge with operands bound to CFG EdgeIds.");
  if (name === "CATCHPHI") return rule("core.catch-phi", "Core.CatchPhi", pure(), "Exception SSA merge bound to throwable operations.");
  const literalKinds: Record<string, string> = {
    LOADSTRING: "Literal.String", LDNULL: "Literal.Null", LDTRUE: "Literal.Boolean",
    LDFALSE: "Literal.Boolean", LDUNDEFINED: "Literal.Undefined", LDHOLE: "Literal.Hole",
    LDNAN: "Literal.NaN", LDINFINITY: "Literal.Infinity", LDSYMBOL: "Literal.Symbol",
    LDBIGINT: "Literal.BigInt",
  };
  if (literalKinds[name] !== undefined) return rule("literal.load", literalKinds[name]!, pure(), "Loads an immutable primitive literal.");
  if (name === "LDTHIS" || name === "LDNEWTARGET" || name === "LDFUNCTION") {
    return rule("frame.load", `Core.${camel(name)}`, pure(), "Loads an existing function-frame value without coercion.");
  }
  if (name === "IF") return rule("control.if", "Control.If", barrier(), "Conditional CFG terminator; ToBoolean does not invoke user code.");
  if (name === "JMP") return rule("control.jump", "Control.Jump", barrier(), "Unconditional CFG terminator.");
  if (name === "RETURN") return rule("control.return", "Control.Return", barrier(), "Function return terminator.");
  if (name === "RETURNUNDEFINED") return rule("control.return-undefined", "Control.ReturnUndefined", barrier(), "Undefined return terminator.");
  if (name === "THROW") return rule("control.throw", "Control.Throw", effect(NONE, NONE, false, true, false, false, true), "Explicit throw terminator.");
  if (name === "NOP") return rule("core.nop", "Core.Nop", pure(), "No operation and no runtime effect.");
  if (name === "STRICTEQ" || name === "STRICTNOTEQ") {
    return rule("compare.strict", name === "STRICTEQ" ? "Dyn.StrictEqual" : "Dyn.StrictNotEqual", pure(), "Strict equality performs no coercion.");
  }
  if (name === "TYPEOF") return rule("dynamic.typeof", "Dyn.TypeOf", pure(), "Typeof does not coerce its operand.");
  if (name === "ISTRUE" || name === "ISFALSE") return rule("dynamic.truth-test",
    name === "ISTRUE" ? "Dyn.IsTrue" : "Dyn.IsFalse", pure(), "Boolean testing does not invoke user code.");
  if (name === "CALLRUNTIMEISTRUE" || name === "CALLRUNTIMEISFALSE") return rule("dynamic.truth-test-runtime",
    name === "CALLRUNTIMEISTRUE" ? "Dyn.IsTrue" : "Dyn.IsFalse", pure(),
    "Runtime spelling of the boolean test; the locked ISA marks it non-throwing.");
  if (name === "ISIN" || name === "INSTANCEOF") return rule("dynamic.relational-runtime",
    name === "ISIN" ? "Dyn.In" : "Dyn.InstanceOf", userCodeBarrier(),
    "The operation may invoke Proxy or Symbol.hasInstance user code and throw.");
  const coerciveBinary: Record<string, string> = {
    ADD2: "Dyn.Add", SUB2: "Dyn.Subtract", MUL2: "Dyn.Multiply", DIV2: "Dyn.Divide", MOD2: "Dyn.Remainder",
    EXP: "Dyn.Exponentiate", LESS: "Dyn.LessThan", LESSEQ: "Dyn.LessThanOrEqual",
    GREATER: "Dyn.GreaterThan", GREATEREQ: "Dyn.GreaterThanOrEqual", EQ: "Dyn.Equal", NOTEQ: "Dyn.NotEqual",
    AND2: "Dyn.BitAnd", OR2: "Dyn.BitOr", XOR2: "Dyn.BitXor", SHL2: "Dyn.ShiftLeft",
    SHR2: "Dyn.ShiftRight", ASHR2: "Dyn.ShiftRightSigned",
  };
  if (coerciveBinary[name] !== undefined) return rule("dynamic.binary-coercive", coerciveBinary[name]!, userCodeBarrier(),
    "Dynamic binary operation may run ToPrimitive/ToNumeric and user code.");
  const coerciveUnary: Record<string, string> = { NEG: "Dyn.Negate", INC: "Dyn.Increment", DEC: "Dyn.Decrement",
    TONUMBER: "Dyn.ToNumber", TONUMERIC: "Dyn.ToNumeric", NOT: "Dyn.BitwiseNot" };
  if (coerciveUnary[name] !== undefined) return rule("dynamic.unary-coercive", coerciveUnary[name]!, userCodeBarrier(),
    "Dynamic unary conversion may invoke user code and throw.");
  if (/^(LDOBJ|LDTHIS|LDSUPER)BY(NAME|VALUE|INDEX)$/.test(name)) {
    return rule("property.read", `Dyn.${camel(name)}`, effect(HEAP, UNKNOWN, true, true, false, true, true),
      "Property read may invoke a getter/proxy and mutate arbitrary state.");
  }
  if (/^(STOBJ|STOWN|STTHIS|STSUPER)BY(NAME|VALUE|INDEX)$/.test(name)) {
    return rule("property.write", `Dyn.${camel(name)}`, effect(HEAP, ["heap", "unknown"], true, true, false, true, true),
      "Property write may invoke a setter/proxy and mutate arbitrary state.");
  }
  if (name === "DELOBJPROP") return rule("property.delete", "Dyn.DeleteProperty",
    effect(HEAP, ["heap", "unknown"], true, true, false, true, true),
    "Property deletion may invoke a proxy trap and mutate arbitrary state.");
  if (/^(CALLARG|CALLARGS|CALLTHIS|CALLRANGE|APPLY)/.test(name)) {
    return rule("call.dynamic", `Dyn.${camel(name)}`, effect(UNKNOWN, UNKNOWN, true, true, false, true, true),
      "Dynamic call can read and mutate arbitrary state, invoke user code, and throw.");
  }
  if (/^NEWOBJ/.test(name)) {
    return rule("call.construct", `Dyn.${camel(name)}`, effect(UNKNOWN, UNKNOWN, true, true, false, true, true),
      "Construction invokes code, allocates identity, and may mutate arbitrary state.");
  }
  if (name === "SUPERCALLTHISRANGE" || name === "SUPERCALLARROWRANGE") {
    return rule("call.super", `Dyn.${camel(name)}`, effect(UNKNOWN, UNKNOWN, true, true, false, true, true),
      "Invokes the resolved super constructor with consecutive register arguments and may mutate arbitrary state.");
  }
  if (name === "CALLRUNTIMESUPERCALLFORWARDALLARGS") return rule("call.super-forward-all",
    "Dyn.SuperCallForwardAllArgs", effect(UNKNOWN, UNKNOWN, true, true, false, true, true),
    "Constructs the prototype of the supplied function with the current newTarget and all actual user arguments.");
  if (name === "GETITERATOR") return rule("iteration.get", "Dyn.GetIterator",
    effect(UNKNOWN, UNKNOWN, true, true, false, true, true),
    "Iterator lookup may invoke user code, throw, and return a fresh identity.");
  if (name === "ASYNCFUNCTIONENTER") return rule("async.enter", "Async.Enter",
    effect(UNKNOWN, UNKNOWN, false, true, false, true, true),
    "Creates the runtime state used by an async function.");
  if (name === "ASYNCFUNCTIONAWAITUNCAUGHT") return rule("async.await", "Async.AwaitUncaught",
    effect(UNKNOWN, UNKNOWN, true, true, true, true, true),
    "Awaits a value through async-function state and may suspend, invoke code, or throw.");
  if (name === "ASYNCFUNCTIONRESOLVE" || name === "ASYNCFUNCTIONREJECT") {
    return rule("async.settle", name === "ASYNCFUNCTIONRESOLVE" ? "Async.Resolve" : "Async.Reject",
      effect(UNKNOWN, UNKNOWN, true, true, false, false, true),
      "Settles async-function state and may run promise resolution behavior.");
  }
  if (name === "SUSPENDGENERATOR") return rule("generator.suspend", "Generator.Suspend",
    effect(UNKNOWN, UNKNOWN, false, false, true, false, true),
    "Stores generator state and suspends execution with the accumulator value.");
  if (name === "RESUMEGENERATOR") return rule("generator.resume", "Generator.Resume",
    effect(UNKNOWN, UNKNOWN, true, true, true, false, true),
    "Resumes generator state and may execute until the next suspension or completion.");
  if (name === "GETRESUMEMODE") return rule("generator.resume-mode", "Generator.GetResumeMode",
    effect(UNKNOWN, NONE, false, false, false, false, true),
    "Reads the completion mode stored in generator state.");
  if (name === "LDLEXVAR") return rule("binding.lexical-read", "Binding.LexicalLoad",
    effect(ENVIRONMENT, NONE, false, false, false, false, false),
    "Reads a lexical environment slot selected by the encoded level and slot indices.");
  if (name === "STLEXVAR") return rule("binding.lexical-write", "Binding.LexicalStore",
    effect(ENVIRONMENT, ENVIRONMENT, false, false, false, false, false),
    "Writes the accumulator value to a lexical environment slot.");
  if (name === "LDLOCALMODULEVAR" || name === "LDEXTERNALMODULEVAR") {
    return rule("binding.module-read", name === "LDLOCALMODULEVAR" ? "Binding.LocalModuleLoad" : "Binding.ExternalModuleLoad",
      effect(MODULE, NONE, false, false, false, false, false),
      "Reads a module binding selected by its encoded slot index.");
  }
  if (name === "CALLRUNTIMELDLAZYMODULEVAR") return rule("binding.module-read-lazy", "Binding.LazyModuleLoad",
    effect(["module", "unknown"], UNKNOWN, true, true, false, false, true),
    "Lazy module resolution may initialize code and observe or mutate arbitrary state.");
  if (name === "STMODULEVAR") return rule("binding.module-write", "Binding.ModuleStore",
    effect(MODULE, MODULE, false, false, false, false, false),
    "Writes the accumulator value to a module binding slot.");
  if (name === "NEWLEXENV" || name === "NEWLEXENVWITHNAME") return rule("environment.push", "Environment.Push",
    effect(ENVIRONMENT, ENVIRONMENT, false, false, false, true, true),
    "Creates and installs a lexical environment linked to the current environment.");
  if (name === "POPLEXENV") return rule("environment.pop", "Environment.Pop",
    effect(ENVIRONMENT, ENVIRONMENT, false, false, false, false, true),
    "Restores the enclosing lexical environment.");
  if (name === "DEFINEFUNC") return rule("definition.function", "Definition.Function",
    effect(ENVIRONMENT, NONE, false, false, false, true, false),
    "Creates a function identity from the bound method payload and captures the current environment.");
  if (name === "DEFINEMETHOD") return rule("definition.method", "Definition.Method",
    effect(ENVIRONMENT, NONE, false, false, false, true, false),
    "Creates a method identity from the bound method payload and associates its home object.");
  if (name === "DEFINECLASSWITHBUFFER") return rule("definition.class", "Definition.Class",
    effect(["environment", "heap", "unknown"], UNKNOWN, true, true, false, true, true),
    "Creates a class from method and literal-buffer payloads; base-class processing remains conservatively observable.");
  const aggregateDefinitions: Record<string, string> = {
    CREATEEMPTYARRAY: "Definition.EmptyArray", CREATEARRAYWITHBUFFER: "Definition.ArrayFromBuffer",
    CREATEEMPTYOBJECT: "Definition.EmptyObject", CREATEOBJECTWITHBUFFER: "Definition.ObjectFromBuffer",
  };
  if (aggregateDefinitions[name] !== undefined) return rule("definition.aggregate", aggregateDefinitions[name]!,
    effect(NONE, NONE, false, false, false, true, false),
    "Creates a fresh aggregate identity; any literal-buffer payload remains attached to the SIR operation.");
  if (name === "DEFINEPROPERTYBYNAME") return rule("property.define-name", "Dyn.DefinePropertyByName",
    effect(HEAP, ["heap", "unknown"], true, true, false, false, true),
    "Defines an own named property; proxy and exceptional behavior remain conservatively observable.");
  if (name === "DEFINEGETTERSETTERBYVALUE") return rule("property.define-accessor", "Dyn.DefineGetterSetterByValue",
    effect(HEAP, ["heap", "unknown"], true, true, false, false, true),
    "Defines getter/setter functions for a computed key; proxy and exceptional behavior remain conservatively observable.");
  const guardKinds: Record<string, string> = {
    THROWIFSUPERNOTCORRECTCALL: "Guard.SuperCorrectCall",
    THROWUNDEFINEDIFHOLEWITHNAME: "Guard.DefinedLexical",
    THROWIFNOTOBJECT: "Guard.Object",
  };
  if (guardKinds[name] !== undefined) return rule("guard.conditional-throw", guardKinds[name]!,
    effect(NONE, NONE, false, true, false, false, true),
    "Checks a runtime invariant and conditionally throws without otherwise changing program state.");
  if (/^(LD|TRYLD).*GLOBAL/.test(name)) return rule("binding.global-read", `Dyn.${camel(name)}`,
    effect(GLOBAL, NONE, false, true, false, false, true), "Reads a global binding and may fail resolution.");
  if (/^(ST|TRYST).*GLOBAL/.test(name)) return rule("binding.global-write", `Dyn.${camel(name)}`,
    effect(GLOBAL, GLOBAL, false, true, false, false, true), "Writes a global binding and may fail resolution.");
  return null;
}

function opaque(operation: SirOperation, entry: BytecodeSemantics | undefined, reason: string): SirOperation {
  return { ...operation, kind: "OpaqueOp", semanticStatus: "opaque",
    effects: effect(UNKNOWN, UNKNOWN, true, true, true, true, true),
    lowering: { ruleId: "opaque.fallback", catalogOpcodeName: operation.opcode.name,
      catalogSemanticsStatus: entry?.semanticsStatus ?? "unavailable", reason } };
}

function pure(): EffectSummary { return effect(NONE, NONE, false, false, false, false, false); }
function barrier(): EffectSummary { return effect(NONE, NONE, false, false, false, false, true); }
function userCodeBarrier(): EffectSummary { return effect(UNKNOWN, UNKNOWN, true, true, false, true, true); }
function effect(reads: readonly AbstractLocation[], writes: readonly AbstractLocation[], mayInvokeUserCode: boolean,
                mayThrow: boolean, maySuspend: boolean, allocatesIdentity: boolean, orderBarrier: boolean): EffectSummary {
  return { reads, writes, mayInvokeUserCode, mayThrow, maySuspend, allocatesIdentity, orderBarrier };
}
function rule(ruleId: string, kind: string, effects: EffectSummary, reason: string): RuleResult {
  return { ruleId, kind, effects, reason };
}
function camel(name: string): string {
  return name.toLowerCase().split("_").map((part) => part[0]?.toUpperCase() + part.slice(1)).join("");
}

function indexGraphSemantics(catalog: BytecodeSemanticsCatalog): ReadonlyMap<string, BytecodeSemantics> {
  const result = new Map<string, BytecodeSemantics>();
  for (const entry of catalog.instructions) {
    const name = graphOpcodeName(entry.mnemonic);
    const previous = result.get(name);
    if (previous === undefined || (previous.semanticsStatus === "runtime-required" && entry.semanticsStatus === "official")) {
      result.set(name, entry);
    }
  }
  return result;
}

function graphOpcodeName(mnemonic: string): string {
  const normalized = mnemonic.replace(/^(?:wide|deprecated)\./, "").replaceAll(".", "").toUpperCase();
  if (normalized === "JEQZ" || normalized === "JNEZ") return "IF";
  return normalized === "LDASTR" ? "LOADSTRING" : normalized;
}

function validArity(name: string, count: number): boolean {
  if (name === "COPYRESTARGS") return count >= 0;
  if (name === "STARRAYSPREAD") return count === 3;
  if (name === "GETMODULENAMESPACE") return count === 0;
  if (name === "SUPERCALLSPREAD" || name === "DEFINEFIELDBYNAME") return count === 2;
  if (name === "DYNAMICIMPORT") return count === 1;
  if (["PARAMETER", "CONSTANT", "TRY", "RETURNUNDEFINED", "LOADSTRING", "LDNULL", "LDTRUE", "LDFALSE",
       "LDUNDEFINED", "LDHOLE", "LDNAN", "LDINFINITY", "LDSYMBOL", "LDBIGINT",
       "LDAI", "FLDAI", "CREATEEMPTYARRAY", "CREATEARRAYWITHBUFFER", "CREATEEMPTYOBJECT",
       "CREATEOBJECTWITHBUFFER", "DEFINEFUNC", "JMP", "NOP", "NEWLEXENV", "NEWLEXENVWITHNAME", "POPLEXENV",
       "ASYNCFUNCTIONENTER"]
      .includes(name)) return count === 0;
  if (name === "PHI" || name === "CATCHPHI") return count > 0;
  if (["RETURN", "THROW", "NEG", "INC", "DEC", "TONUMBER", "TONUMERIC", "NOT", "TYPEOF", "ISTRUE", "ISFALSE",
       "CALLRUNTIMEISTRUE", "CALLRUNTIMEISFALSE", "THROWIFSUPERNOTCORRECTCALL",
       "THROWUNDEFINEDIFHOLEWITHNAME", "THROWIFNOTOBJECT", "DEFINEMETHOD", "GETITERATOR",
       "RESUMEGENERATOR", "GETRESUMEMODE", "CALLRUNTIMESUPERCALLFORWARDALLARGS"]
      .includes(name)) return count === 1;
  if (name === "LDA" || name === "STA" || name === "MOV") return count === 1;
  if (["LDTHIS", "LDNEWTARGET", "LDFUNCTION"].includes(name)) return count === 0;
  if (name === "ISIN" || name === "INSTANCEOF" || name === "DELOBJPROP") return count === 2;
  if (name === "IF") return count === 1 || count === 2;
  if (["ADD2", "SUB2", "MUL2", "DIV2", "MOD2", "EXP", "LESS", "LESSEQ", "GREATER", "GREATEREQ",
       "EQ", "NOTEQ", "STRICTEQ", "STRICTNOTEQ", "AND2", "OR2", "XOR2", "SHL2", "SHR2", "ASHR2"]
      .includes(name)) return count === 2;
  if (/^(LDOBJ|LDSUPER)BYVALUE$/.test(name)) return count === 2;
  if (name === "LDTHISBYVALUE") return count === 1;
  if (/^(LDOBJ|LDSUPER)BY(NAME|INDEX)$/.test(name)) return count === 1;
  if (name === "LDTHISBYNAME") return count === 0;
  if (/^(STOBJ|STOWN|STSUPER)BYVALUE$/.test(name)) return count === 3;
  if (name === "STTHISBYVALUE") return count === 2;
  if (/^(STOBJ|STOWN|STSUPER)BY(NAME|INDEX)$/.test(name)) return count === 2;
  if (name === "STTHISBYNAME") return count === 1;
  const callArg = name.match(/^CALLARGS?(\d)$/)?.[1];
  if (callArg !== undefined) return count === Number(callArg) + 1;
  const callThis = name.match(/^CALLTHIS(\d)(?:WITHNAME)?$/)?.[1];
  if (callThis !== undefined) return count === Number(callThis) + 2;
  if (/^(CALLRANGE|CALLTHISRANGE(?:WITHNAME)?)$/.test(name)) return count >= (name.startsWith("CALLTHIS") ? 2 : 1);
  if (name === "APPLY") return count === 3;
  if (name === "NEWOBJAPPLY") return count === 2;
  if (name === "NEWOBJRANGE") return count >= 1;
  if (name === "SUPERCALLTHISRANGE") return count >= 0;
  if (name === "SUPERCALLARROWRANGE") return count >= 1;
  if (["ASYNCFUNCTIONAWAITUNCAUGHT", "SUSPENDGENERATOR", "ASYNCFUNCTIONRESOLVE", "ASYNCFUNCTIONREJECT"]
      .includes(name)) return count === 2;
  if (name === "DEFINECLASSWITHBUFFER") return count >= 1;
  if (name === "DEFINEPROPERTYBYNAME") return count === 2;
  if (name === "DEFINEGETTERSETTERBYVALUE") return count === 5;
  if (name === "CALLRUNTIMELDLAZYMODULEVAR") return count === 0;
  if (/^(LD|TRYLD).*(GLOBAL|MODULEVAR|LEXVAR)/.test(name)) return count === 0;
  if (/^(ST|TRYST).*(GLOBAL|MODULEVAR|LEXVAR)/.test(name)) return count === 1;
  return true;
}

function rolesFor(name: string, count: number, sourceKind: SirProgramV1["sourceKind"]): readonly string[] {
  if (name === "COPYRESTARGS") return Array.from({ length: count }, (_, index) => `declaredRest${index}`);
  if (name === "STARRAYSPREAD") return ["source", "destination", "index"];
  if (name === "SUPERCALLSPREAD") return ["functionObject", "argumentsList"];
  if (name === "DEFINEFIELDBYNAME") return ["value", "receiver"];
  if (name === "DYNAMICIMPORT") return ["specifier"];
  const indexed = (prefix: string, size: number) => Array.from({ length: size }, (_, index) => `${prefix}${index}`);
  if (["ADD2", "SUB2", "MUL2", "DIV2", "MOD2", "EXP", "LESS", "LESSEQ", "GREATER", "GREATEREQ",
       "EQ", "NOTEQ", "STRICTEQ", "STRICTNOTEQ", "AND2", "OR2", "XOR2", "SHL2", "SHR2", "ASHR2"]
      .includes(name) && count === 2) return sourceKind === "raw-bytecode-cfg"
        ? ["left", "right"] : ["right", "left"];
  if (["NEG", "INC", "DEC", "TONUMBER", "TONUMERIC", "NOT"].includes(name)) return count === 1 ? ["input"] : indexed("input", count);
  if (name === "LDA" || name === "STA" || name === "MOV") return count === 1 ? ["source"] : indexed("input", count);
  // Raw imports order explicit register inputs before the accumulator: the register
  // is the receiver, while acc is the property key. AbcKit graph inputs use acc first.
  if (/^(LDOBJ|LDSUPER)BYVALUE$/.test(name)) return count === 2
    ? sourceKind === "raw-bytecode-cfg" ? ["receiver", "key"] : ["key", "receiver"] : indexed("input", count);
  if (name === "LDTHISBYVALUE") return count === 1 ? ["key"] : indexed("input", count);
  if (/^(LDOBJ|LDSUPER)BY(NAME|INDEX)$/.test(name)) return count === 1 ? ["receiver"] : indexed("input", count);
  if (name === "LDTHISBYNAME") return indexed("input", count);
  if (/^(STOBJ|STOWN|STSUPER)BYVALUE$/.test(name)) return count === 3 ? ["value", "receiver", "key"] : indexed("input", count);
  if (name === "STTHISBYVALUE") return count === 2 ? ["value", "key"] : indexed("input", count);
  if (/^(STOBJ|STOWN|STSUPER)BY(NAME|INDEX)$/.test(name)) return count === 2 ? ["value", "receiver"] : indexed("input", count);
  if (name === "STTHISBYNAME") return count === 1 ? ["value"] : indexed("input", count);
  if (/^CALLTHIS/.test(name) && count >= 2) return ["callee", "receiver", ...indexed("argument", count - 2)];
  if (/^(CALLARG|CALLARGS|CALLRANGE|APPLY)/.test(name) && count >= 1) return ["callee", ...indexed("argument", count - 1)];
  if (name === "NEWOBJRANGE" && count >= 1) return ["constructor", ...indexed("argument", count - 1)];
  if (name === "SUPERCALLTHISRANGE") return indexed("argument", count);
  if (name === "SUPERCALLARROWRANGE" && count >= 1) return ["function", ...indexed("argument", count - 1)];
  if (name === "CALLRUNTIMESUPERCALLFORWARDALLARGS") return ["functionObject"];
  if (name === "NEWOBJAPPLY" && count === 2) return ["argumentsList", "constructor"];
  if (name === "RETURN" || name === "THROW") return count === 1 ? ["value"] : indexed("input", count);
  if (name === "TYPEOF" || name === "ISTRUE" || name === "ISFALSE" ||
      name === "CALLRUNTIMEISTRUE" || name === "CALLRUNTIMEISFALSE") {
    return count === 1 ? ["input"] : indexed("input", count);
  }
  if (name === "ISIN" || name === "INSTANCEOF") return count === 2
    ? sourceKind === "raw-bytecode-cfg" ? ["left", "right"] : ["right", "left"] : indexed("input", count);
  if (name === "DELOBJPROP") return count === 2
    ? sourceKind === "raw-bytecode-cfg" ? ["receiver", "key"] : ["key", "receiver"] : indexed("input", count);
  if (name === "IF") return count === 1 ? ["condition"] : indexed("conditionOperand", count);
  if (name === "PHI") return indexed("edgeValue", count);
  if (name === "CATCHPHI") return indexed("throwableValue", count);
  if (name === "DEFINEMETHOD") return count === 1 ? ["homeObject"] : indexed("input", count);
  if (name === "DEFINECLASSWITHBUFFER") return count === 1 ? ["baseClass"] : indexed("input", count);
  if (name === "DEFINEPROPERTYBYNAME") return count === 2 ? ["receiver", "value"] : indexed("input", count);
  if (name === "DEFINEGETTERSETTERBYVALUE") return count === 5
    ? ["receiver", "key", "getter", "setter", "setName"] : indexed("input", count);
  if (name === "THROWIFSUPERNOTCORRECTCALL" || name === "THROWUNDEFINEDIFHOLEWITHNAME" ||
      name === "THROWIFNOTOBJECT") return count === 1 ? ["value"] : indexed("input", count);
  if (name === "GETITERATOR") return count === 1 ? ["iterable"] : indexed("input", count);
  if (name === "ASYNCFUNCTIONAWAITUNCAUGHT" || name === "ASYNCFUNCTIONRESOLVE" ||
      name === "ASYNCFUNCTIONREJECT") return count === 2 ? ["asyncContext", "value"] : indexed("input", count);
  if (name === "SUSPENDGENERATOR") return count === 2 ? ["generator", "value"] : indexed("input", count);
  if (name === "RESUMEGENERATOR" || name === "GETRESUMEMODE") {
    return count === 1 ? ["generator"] : indexed("input", count);
  }
  if (/^(ST|TRYST).*(GLOBAL|MODULEVAR|LEXVAR)/.test(name)) return count === 1 ? ["value"] : indexed("input", count);
  return indexed("input", count);
}
