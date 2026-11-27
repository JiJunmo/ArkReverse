import { analyzeFunction, type SirOperation } from "@arkreverse/sir";
import type { SirFunction, SirProgramV1 } from "@arkreverse/sir";
import type { BindingFacts } from "./bindings.js";
import type { RecoveryContextV1 } from "./context.js";
import { roleValue, unsignedImmediate } from "./operation-utils.js";
import { recoverMemberDefinitions } from "./member-evidence.js";
import { valueOriginResolver } from './value-origin.js';

export interface UnitCreationEvent {
  readonly ownerKey: string;
  readonly targetKey: string;
  readonly operationId: string;
  readonly order: number;
  readonly kind: "class" | "function" | "method";
  readonly derived?: boolean;
  readonly mode: "inline" | "reference" | "class-expression" | "retain";
}
export interface UnitCreationPlan {
  readonly strategy: "creation-plan" | "legacy";
  readonly reasons: readonly string[];
  readonly initializers: readonly string[];
  readonly events: readonly UnitCreationEvent[];
  readonly declarations: readonly { readonly targetKey: string; readonly kind: "class" | "function" }[];
  readonly nested: readonly { readonly targetKey: string; readonly ownerKey: string; readonly operationId: string }[];
  readonly localClassBases: ReadonlyMap<string, string>;
  readonly moduleDeclarationSlots: ReadonlyMap<number, string>;
  readonly initializedDeclarationSlots?: ReadonlySet<number>;
  readonly moduleValueSlots?: ReadonlyMap<number, { readonly preferredName: string; readonly writeCount: number; readonly initializerOnly: boolean }>;
  readonly memberOperationIds: ReadonlySet<string>;
  readonly structuredStaticInitializerKeys?: ReadonlySet<string>;
  readonly elidedModuleInitByTargetKey?: ReadonlyMap<string, readonly string[]>;
  readonly memberArities?: ReadonlyMap<string, number>;
}

/** Creation ownership is independent of control-flow structuring and capture
 * eligibility. Unsupported creations retain runtime identity locally, while
 * ordinary siblings still consume the typed plan. */
export function planUnitCreations(programs: readonly SirProgramV1[], context: RecoveryContextV1, facts: BindingFacts,
  availableClasses?: ReadonlySet<string>): UnitCreationPlan {
  const functions = programs.flatMap(p => p.functions);
  const byKey = new Map(functions.map(f => [f.rawFunctionEntityKey, f]));
  const summaries = new Map(context.functions.map(f => [f.rawEntityKey, f]));
  const definitions = new Map(functions.map(fn => [fn, new Map(fn.operations.flatMap(op => op.resultValueIds.map(id => [id, op] as const)))]));
  const originsByFunction = new Map<SirFunction, ReturnType<typeof valueOriginResolver>>();
  const origins = (fn: SirFunction) => {
    let resolve = originsByFunction.get(fn);
    if (!resolve) { resolve = valueOriginResolver(fn); originsByFunction.set(fn, resolve); }
    return resolve;
  };
  const initializers = context.functions.filter(f => ["func_main_0", "#*#"].includes(f.name))
    .map(f => f.rawEntityKey).filter(key => byKey.has(key));
  const roots = new Set(initializers), reasons = new Set<string>();
  const events: UnitCreationEvent[] = [];
  const memberFacts = new Map(functions.map(fn => [fn, recoverMemberDefinitions(fn)]));
  const members = [...memberFacts.values()].flatMap(fact => fact.definitions);
  const canPlaceMembers = (fn: SirFunction, targetKey: string, creation: SirOperation): boolean => {
    if (memberFacts.get(fn)!.retainedConstructorKeys.includes(targetKey)) return false;
    const definitions = members.filter(member => member.member.constructorKey === targetKey);
    const origin = origins(fn);
    const memberIds = new Set(definitions.map(member => member.operationId));
    const targets = new Set(definitions.map(member => member.targetKey));
    for (const member of definitions) {
      const at = fn.operations.find(op => op.operationId === member.operationId);
      if (member.ownerKey !== fn.rawFunctionEntityKey || !at || at.blockId !== creation.blockId) return false;
      for (const op of fn.operations.filter(op => op.order > creation.order && op.order < at.order)) {
        if (memberIds.has(op.operationId) || op.kind === 'Core.Move' || op.kind.startsWith('Literal.')) continue;
        if (op.kind === 'Definition.Method' && targets.has(op.payload.values.find(value => value.kind === 'function')?.rawEntityKey ?? '')) continue;
        if (op.kind === 'Dyn.Ldobjbyname' && op.payload.values.some(value => value.kind === 'string' && value.displayText === 'prototype') &&
            origin(op.operandValueIds[op.operandRoles.indexOf('receiver')]) === creation) continue;
        return false;
      }
    }
    return true;
  };
  const keyFor = (fn: SirFunction, valueId: string | undefined): string | undefined => {
    return origins(fn)(valueId)?.payload.values.find(value => value.kind === 'function')?.rawEntityKey ?? undefined;
  };
  const staticInitializerByMethodKey = new Map<string, { classKey: string; methodOpId: string; callOpId: string }>();
  const staticInitializerOpIds = new Set<string>();
  const staticInitializerCallTargets = new Map<string, string[]>();
  for (const fn of functions) {
    const origin = origins(fn);
    for (const op of fn.operations) {
      if (!["Dyn.Callthis0", "Dyn.Callthis0withname"].includes(op.kind)) continue;
      const calleeOp = origin(roleValue(op, "callee"));
      const receiverOp = origin(roleValue(op, "receiver"));
      if (calleeOp?.kind !== "Definition.Method" || receiverOp?.kind !== "Definition.Class") continue;
      const homeOp = origin(roleValue(calleeOp, "homeObject"));
      if (homeOp !== receiverOp) continue;
      const methodPayload = calleeOp.payload.values.find(v => v.kind === "function");
      const methodKey = methodPayload?.rawEntityKey;
      const classKey = receiverOp.payload.values.find(v => v.kind === "function")?.rawEntityKey;
      if (!methodKey || !classKey) continue;
      const summary = summaries.get(methodKey);
      const isStaticInitializer = summary?.name === "static_initializer" ||
        methodPayload?.backendRawName?.endsWith(">#static_initializer") || byKey.get(methodKey)?.name === "static_initializer";
      if (!isStaticInitializer) continue;
      staticInitializerCallTargets.set(methodKey, [...staticInitializerCallTargets.get(methodKey) ?? [], classKey]);
      if (staticInitializerCallTargets.get(methodKey)!.length === 1) {
        staticInitializerByMethodKey.set(methodKey, { classKey, methodOpId: calleeOp.operationId, callOpId: op.operationId });
      }
    }
  }
  for (const [methodKey, classes] of [...staticInitializerCallTargets]) {
    if (classes.length !== 1) staticInitializerByMethodKey.delete(methodKey);
  }
  for (const info of staticInitializerByMethodKey.values()) {
    staticInitializerOpIds.add(info.methodOpId);
    staticInitializerOpIds.add(info.callOpId);
  }
  const deadPrototypeOpsByClass = new Map<string, string[]>();
  for (const fn of functions) {
    const origin = origins(fn);
    const values = new Map(fn.values.map(v => [v.valueId, v]));
    const opById = new Map(fn.operations.map(o => [o.operationId, o]));
    const collectDeadMoves = (valueId: string, collected: string[], seen = new Set<string>()): boolean => {
      if (seen.has(valueId)) return true;
      seen.add(valueId);
      const info = values.get(valueId);
      if (!info) return true;
      for (const userId of info.userOperationIds) {
        const user = opById.get(userId);
        if (!user || user.kind !== 'Core.Move') return false;
        if (!user.resultValueIds.every(id => collectDeadMoves(id, collected, seen))) return false;
        collected.push(user.operationId);
      }
      return true;
    };
    for (const op of fn.operations) {
      if (op.kind !== 'Dyn.Ldobjbyname' || !op.payload.values.some(v => v.kind === 'string' && v.displayText === 'prototype')) continue;
      const clsOp = origin(roleValue(op, 'receiver'));
      if (clsOp?.kind !== 'Definition.Class') continue;
      const classKey = clsOp.payload.values.find(v => v.kind === 'function')?.rawEntityKey;
      if (!classKey) continue;
      const deadMoves: string[] = [];
      if (!op.resultValueIds.every(id => collectDeadMoves(id, deadMoves))) continue;
      deadPrototypeOpsByClass.set(classKey, [...deadPrototypeOpsByClass.get(classKey) ?? [], op.operationId, ...deadMoves]);
    }
  }
  const setupKinds = new Set(["Core.Parameter", "Core.Move", "Core.Phi", "Environment.Push", "Environment.Pop", "Binding.LexicalStore",
    "Binding.ModuleStore", "Definition.Class", "Definition.Function", "Definition.Method", "Dyn.Ldobjbyname",
    "Dyn.Tryldglobalbyname", "Dyn.Ldglobalvar", "Dyn.Ldglobalbyname",
    "Dyn.DefineGetterSetterByValue", "Dyn.Stownbyname", "Dyn.DefinePropertyByName", "Control.Jump", "Control.ReturnUndefined"]);
  const baseExpressionIdsByFunction = new Map<SirFunction, Set<string>>();
  const collectBaseExprs = (fn: SirFunction): Set<string> => {
    let set = baseExpressionIdsByFunction.get(fn);
    if (set) return set;
    set = new Set<string>();
    const defs = definitions.get(fn)!;
    const queue = fn.operations.filter(op => op.kind === 'Definition.Class')
      .map(op => roleValue(op, 'baseClass')).filter((id): id is string => id !== undefined);
    for (let i = 0; i < queue.length; i++) {
      const op = defs.get(queue[i]!);
      if (!op || set.has(op.operationId)) continue;
      if (['Core.Move', 'Core.Phi', 'Guard.DefinedLexical', 'Dyn.Ldobjbyname'].includes(op.kind)) {
        set.add(op.operationId);
        queue.push(...op.operandValueIds);
      } else if (['Binding.LocalModuleLoad', 'Binding.ExternalModuleLoad', 'Binding.LazyModuleLoad',
          'Binding.ModuleNamespace', 'Dyn.Tryldglobalbyname', 'Dyn.Ldglobalvar', 'Dyn.Ldglobalbyname',
          'Binding.LexicalLoad'].includes(op.kind)) {
        set.add(op.operationId);
      }
    }
    baseExpressionIdsByFunction.set(fn, set);
    return set;
  };
  const setupOperation = (fn: SirFunction, op: SirOperation, plannedEvents: readonly UnitCreationEvent[] = events): boolean => {
    if (staticInitializerOpIds.has(op.operationId)) return true;
    if (op.kind === 'Definition.Class') return plannedEvents.some(event => event.operationId === op.operationId && event.mode === 'reference');
    if (op.kind === 'Dyn.Ldobjbyname') {
      if (op.payload.values.some(value => value.kind === 'string' && value.displayText === 'prototype') &&
          origins(fn)(op.operandValueIds[op.operandRoles.indexOf('receiver')])?.kind === 'Definition.Class') return true;
      return collectBaseExprs(fn).has(op.operationId);
    }
    if (['Dyn.DefineGetterSetterByValue', 'Dyn.Stownbyname', 'Dyn.DefinePropertyByName'].includes(op.kind)) return false;
    if (op.kind === 'Binding.LexicalLoad') return facts.functions.get(fn.functionId)?.reads.has(op.operationId) === true;
    if (op.kind === 'Guard.DefinedLexical') return facts.imports.removedGuards.has(op.operationId) ||
      facts.functions.get(fn.functionId)?.initializedGuards.has(op.operationId) === true;
    return setupKinds.has(op.kind) || op.kind.startsWith('Literal.') ||
      facts.imports.events.some(event => event.operationId === op.operationId && event.representation === 'native') ||
      facts.imports.removedGuards.has(op.operationId);
  };
  for (const fn of functions) for (const op of fn.operations) {
    const kind = op.kind === "Definition.Class" ? "class" : op.kind === "Definition.Function" ? "function" : op.kind === "Definition.Method" ? "method" : null;
    if (!kind || !fn.rawFunctionEntityKey) continue;
    const targetKey = op.payload.values.find(v => v.kind === "function")?.rawEntityKey;
    if (!targetKey || !byKey.has(targetKey)) { reasons.add("CREATION_TARGET_UNAVAILABLE"); continue; }
    let mode: UnitCreationEvent['mode'] = kind === 'function' ? roots.has(fn.rawFunctionEntityKey) ? 'reference' : 'inline' : 'retain';
    if (kind === 'class') {
      const base = op.operandValueIds[op.operandRoles.indexOf('baseClass')];
      const baseDefinition = definitions.get(fn)?.get(base!);
      const summary = summaries.get(targetKey);
      const placeable = !availableClasses || availableClasses.has(targetKey);
      if (placeable && roots.has(fn.rawFunctionEntityKey) && canPlaceMembers(fn, targetKey, op) &&
          fn.operations.slice(0, fn.operations.indexOf(op)).every(prefix => setupOperation(fn, prefix)) &&
          (baseDefinition?.kind === 'Literal.Hole' || baseDefinition?.kind === 'Core.Move') &&
          summary?.definitionSites.some(site => site.baseClass?.kind === 'none')) mode = 'reference';
      // A class expression at the original creation site keeps base evaluation,
      // TDZ and identity even in an initializer with observable statements.
      else if (placeable && roots.has(fn.rawFunctionEntityKey) && canPlaceMembers(fn, targetKey, op))
        mode = 'class-expression';
    }
    events.push({ ownerKey: fn.rawFunctionEntityKey, targetKey, operationId: op.operationId, order: op.order, kind, mode,
      ...(kind === 'class' ? { derived: origins(fn)(op.operandValueIds[op.operandRoles.indexOf('baseClass')])?.kind !== 'Literal.Hole' } : {}) });
  }
  const reflected = new Set<string>();
  for (const fn of functions) for (const op of fn.operations) {
    if (['Dyn.Ldobjbyname', 'Dyn.Ldobjbyvalue'].includes(op.kind) && (op.kind === 'Dyn.Ldobjbyvalue' ||
        op.payload.values.some(v => v.kind === 'string' && ['name','length','prototype','caller','arguments'].includes(v.displayText)))) {
      const key = keyFor(fn, op.operandValueIds[op.operandRoles.indexOf('receiver')]);
      if (key && events.some(e => e.targetKey === key && e.kind === 'function')) reflected.add(key);
    }
  }
  const count = new Map<string, number>();
  for (const event of events) count.set(event.targetKey, (count.get(event.targetKey) ?? 0) + 1);
  const unsupported = new Set(functions.filter(target => {
    return target.importStatus !== 'complete' || target.operations.some(op => op.semanticStatus !== 'lowered') ||
      target.operations.some(op => op.kind.startsWith('Generator.')) && !!facts.functions.get(target.functionId)?.protocol.reasons.length ||
      facts.diagnostics.some(d => d.functionId === target.functionId && d.code === 'CREATION_OR_PROTOCOL_UNSUPPORTED');
  }).map(fn => fn.rawFunctionEntityKey));
  const planned = events.map(event => {
    let mode = event.mode;
    const unsupportedBody = unsupported.has(event.targetKey);
    if (unsupportedBody) { mode = 'retain'; reasons.add('CREATION_BODY_RUNTIME_RETAINED'); }
    if (count.get(event.targetKey) !== 1 || reflected.has(event.targetKey)) {
      mode = 'retain'; reasons.add('CREATION_IDENTITY_RUNTIME_RETAINED');
    }
    return { ...event, mode };
  });
  for (const cls of planned.filter(e => e.kind === 'class' && e.mode !== 'retain')) {
    const operation = byKey.get(cls.ownerKey)!.operations.find(op => op.operationId === cls.operationId)!;
    const bufferKey = operation.payload.values.find(v => v.kind === 'literal-array')?.rawEntityKey;
    const buffer = context.classBuffers.find(b => b.rawEntityKey === bufferKey);
    const children = [...buffer?.methods.map(m => m.rawFunctionEntityKey) ?? [], ...members.filter(m => m.member.constructorKey === cls.targetKey).map(m => m.targetKey)];
    if (buffer?.status !== 'decoded' || children.some(key => !byKey.has(key) || unsupported.has(key))) {
      cls.mode = 'retain'; reasons.add('CLASS_MEMBER_BODY_RUNTIME_RETAINED');
    }
  }
  const structuredStaticInitializerKeys = new Set<string>();
  const extraMemberOperationIds = new Set<string>();
  for (const method of planned.filter(e => e.kind === 'method')) {
    const definitions = members.filter(m => m.targetKey === method.targetKey);
    const cls = definitions.length === 1 ? planned.find(e => e.kind === 'class' && e.targetKey === definitions[0]!.member.constructorKey) : undefined;
    if (cls && cls.mode !== 'retain' && !unsupported.has(method.targetKey) && count.get(method.targetKey) === 1)
      method.mode = 'reference';
    else {
      const staticInit = staticInitializerByMethodKey.get(method.targetKey);
      const ownerCls = staticInit && planned.find(e => e.kind === 'class' && e.targetKey === staticInit.classKey);
      if (staticInit && ownerCls && ownerCls.mode !== 'retain' && !unsupported.has(method.targetKey) && count.get(method.targetKey) === 1) {
        method.mode = 'reference';
        structuredStaticInitializerKeys.add(method.targetKey);
        extraMemberOperationIds.add(staticInit.methodOpId);
        extraMemberOperationIds.add(staticInit.callOpId);
      } else { method.mode = 'retain'; reasons.add('METHOD_HOME_OBJECT_RUNTIME_RETAINED'); }
    }
  }
  for (const event of planned.filter(e => e.mode === 'inline')) {
    const seen = new Set<string>([event.targetKey]); let owner: string | undefined = event.ownerKey;
    while (owner) {
      if (seen.has(owner)) { event.mode = 'retain'; reasons.add('CYCLIC_CREATION_OWNERSHIP'); break; }
      seen.add(owner); owner = planned.find(e => e.targetKey === owner && e.mode === 'inline')?.ownerKey;
    }
  }
  for (const event of planned) if (event.kind === 'class' && event.mode === 'retain') reasons.add('CLASS_CREATION_RUNTIME_RETAINED');
  // Join module stores to producer identities before printing. The readable
  // consumer must not rediscover these identities from emitted helper calls.
  const storeRecords = new Map<number, { fn: SirFunction; op: SirOperation; targetKey: string | undefined }[]>();
  for (const fn of functions) for (const op of fn.operations) if (op.kind === 'Binding.ModuleStore') {
    const slot = unsignedImmediate(op, 0, 'local module slot');
    storeRecords.set(slot, [...storeRecords.get(slot) ?? [], { fn, op, targetKey: keyFor(fn, roleValue(op, 'value')) }]);
  }
  const moduleDeclarationSlots = new Map([...storeRecords].flatMap(([slot, entries]) =>
    entries[0]?.targetKey && entries.every(entry => entry.targetKey === entries[0]!.targetKey) ? [[slot, entries[0]!.targetKey] as const] : []));
  const moduleValueSlots = new Map<number, { readonly preferredName: string; readonly writeCount: number; readonly initializerOnly: boolean }>();
  for (const [slot, entries] of storeRecords) {
    if (moduleDeclarationSlots.has(slot) || entries.length === 0) continue;
    const ownerModule = context.modules.find(m => m.moduleName === entries[0]!.fn.moduleName);
    const exp = ownerModule?.exports.find(e => (e.kind === 'local' || e.moduleRequest === null) && e.localCellIndex === slot);
    const validId = (value: string | null | undefined) => !!value && /^[$_\p{ID_Start}][$\u200c\u200d_\p{ID_Continue}]*$/u.test(value) &&
      !['default', 'this', 'super', 'class', 'function', 'import', 'export', 'let', 'const', 'var'].includes(value);
    const preferredName = validId(exp?.localName) ? exp!.localName! :
      validId(exp?.exportedName) ? exp!.exportedName! : exp?.exportedName === 'default' ? '_default' : `_export_${slot}`;
    moduleValueSlots.set(slot, { preferredName, writeCount: entries.length,
      initializerOnly: entries.every(e => roots.has(e.fn.rawFunctionEntityKey!)) });
  }
  const localClassBases = new Map<string, string>();
  const moduleStores = functions.flatMap(fn => fn.operations.filter(op => op.kind === 'Binding.ModuleStore').map(op => ({ fn, op })));
  const canPlaceStaticBase = (fn: SirFunction, id: string | undefined, at: SirOperation, seen = new Set<string>()): boolean => {
    if (!id || seen.has(id)) return false;
    const op = definitions.get(fn)?.get(id);
    if (!op) return false;
    const next = new Set(seen).add(id);
    if (op.kind === 'Literal.Hole' || op.kind === 'Literal.Null') return true;
    if (op.kind === 'Core.Move' || op.kind === 'Guard.DefinedLexical') return canPlaceStaticBase(fn, op.operandValueIds[0], at, next);
    if (op.kind === 'Core.Phi') return origins(fn)(id) !== undefined && op.operandValueIds.length > 0 && canPlaceStaticBase(fn, op.operandValueIds[0], at, next);
    if (['Binding.ExternalModuleLoad', 'Binding.LazyModuleLoad', 'Binding.ModuleNamespace'].includes(op.kind))
      return facts.imports.reads.get(op.operationId)?.kind === 'identifier';
    if (['Dyn.Tryldglobalbyname', 'Dyn.Ldglobalvar', 'Dyn.Ldglobalbyname'].includes(op.kind)) return true;
    if (op.kind === 'Dyn.Ldobjbyname') return canPlaceStaticBase(fn, op.operandValueIds[op.operandRoles.indexOf('receiver')], at, next);
    if (op.kind === 'Binding.LexicalLoad') {
      const read = facts.functions.get(fn.functionId)?.reads.get(op.operationId);
      return read?.kind === 'identifier' && !!read.bindingId?.startsWith('import:');
    }
    return false;
  };
  for (const fn of functions.filter(fn => roots.has(fn.rawFunctionEntityKey!))) {
    const cfg = analyzeFunction(fn);
    const before = (left: SirOperation, right: SirOperation) => left.blockId === right.blockId ? left.order < right.order :
      cfg.blocks.find(block => block.blockId === right.blockId)?.dominatorBlockIds.includes(left.blockId) === true;
    const classAt = (id: string | undefined, at: SirOperation, seen = new Set<string>()): string | undefined => {
      if (!id || seen.has(id)) return;
      const op = definitions.get(fn)?.get(id), next = new Set(seen).add(id);
      if (!op || !before(op, at)) return;
      if (op.kind === 'Core.Move' || op.kind === 'Guard.DefinedLexical') return classAt(op.operandValueIds[0], op, next);
      if (op.kind === 'Definition.Class') {
        const key = op.payload.values.find(v => v.kind === 'function')?.rawEntityKey;
        return key && count.get(key) === 1 ? key : undefined;
      }
      if (op.kind === 'Binding.LocalModuleLoad') {
        const slot = unsignedImmediate(op, 0, 'local module slot');
        const writes = moduleStores.filter(store => unsignedImmediate(store.op, 0, 'local module slot') === slot);
        const store = writes.length === 1 ? writes[0] : undefined;
        if (store?.fn === fn && before(store.op, op)) return classAt(roleValue(store.op, 'value'), store.op, next);
      }
      return;
    };
    const classOps = fn.operations.filter(op => op.kind === 'Definition.Class');
    for (const op of classOps) {
      const key = op.payload.values.find(v => v.kind === 'function')?.rawEntityKey;
      const base = classAt(op.operandValueIds[op.operandRoles.indexOf('baseClass')], op);
      if (key && base && key !== base && count.get(key) === 1) localClassBases.set(key, base);
    }
    let promoted = true;
    while (promoted) {
      promoted = false;
      for (const op of classOps) {
        const event = planned.find(event => event.operationId === op.operationId);
        if (event?.mode !== 'class-expression') continue;
        const baseId = op.operandValueIds[op.operandRoles.indexOf('baseClass')];
        const key = op.payload.values.find(v => v.kind === 'function')?.rawEntityKey;
        const localBase = key ? localClassBases.get(key) : undefined;
        const parent = localBase ? planned.find(e => e.targetKey === localBase && e.kind === 'class') : undefined;
        const baseOk = localBase ? parent?.mode === 'reference' : canPlaceStaticBase(fn, baseId, op);
        if (!baseOk) continue;
        const prefixOk = fn.operations.slice(0, fn.operations.indexOf(op)).every(prefix => {
          if (prefix.kind === 'Definition.Class') return planned.some(e => e.operationId === prefix.operationId && e.mode === 'reference');
          if (['Binding.LocalModuleLoad', 'Guard.DefinedLexical'].includes(prefix.kind))
            return setupOperation(fn, prefix, planned) || !!classAt(prefix.resultValueIds[0] ?? prefix.operandValueIds[0], op);
          return setupOperation(fn, prefix, planned);
        });
        if (prefixOk) { event.mode = 'reference'; promoted = true; }
      }
    }
  }
  const referenceClasses = new Set(planned.filter(e => e.kind === 'class' && e.mode !== 'retain').map(e => e.targetKey));
  for (const clsKey of referenceClasses) {
    for (const opId of deadPrototypeOpsByClass.get(clsKey) ?? []) extraMemberOperationIds.add(opId);
  }
  const memberOperationIds = new Set([...members.filter(m => referenceClasses.has(m.member.constructorKey) &&
    planned.some(e => e.targetKey === m.targetKey && e.mode === 'reference')).map(m => m.operationId), ...extraMemberOperationIds]);
  // Collect member arities directly from SIR/classBuffers so omitted reference creations never lose parameter length facts.
  const memberArities = new Map<string, number>();
  for (const fn of functions) {
    for (const op of fn.operations) {
      if (op.kind === 'Definition.Class') {
        const ctorKey = op.payload.values.find(v => v.kind === 'function')?.rawEntityKey;
        const bufKey = op.payload.values.find(v => v.kind === 'literal-array')?.rawEntityKey;
        if (ctorKey && op.immediates.length > 0) {
          memberArities.set(ctorKey, unsignedImmediate(op, op.immediates.length - 1, 'constructor length'));
        }
        const buf = bufKey ? context.classBuffers.find(b => b.rawEntityKey === bufKey) : undefined;
        if (buf?.status === 'decoded') {
          for (const method of buf.methods) memberArities.set(method.rawFunctionEntityKey, method.length);
        }
      } else if (op.kind === 'Definition.Method') {
        const methodKey = op.payload.values.find(v => v.kind === 'function')?.rawEntityKey;
        if (methodKey && op.immediates.length > 0) {
          memberArities.set(methodKey, unsignedImmediate(op, op.immediates.length - 1, 'method length'));
        }
      }
    }
  }
  // A request that cannot be resolved in the available context could lead back
  // to this module. Preserve the store when cyclic visibility is unknown.
  const modulesByName = new Map(context.modules.map(module => [module.moduleName, module]));
  const moduleInitCannotReenter = (owner: string): boolean => {
    const pending = [owner];
    const visited = new Set<string>(pending);
    for (let index = 0; index < pending.length; index++) {
      const module = modulesByName.get(pending[index]!);
      if (!module) return false;
      const requests = new Map<string, string | null>();
      for (const entry of [...module.imports, ...module.exports]) {
        if (entry.moduleRequest === null) continue;
        const previous = requests.get(entry.moduleRequest);
        requests.set(entry.moduleRequest, previous === undefined || previous === entry.resolvedModuleName
          ? entry.resolvedModuleName : null);
      }
      for (const request of new Set([...(module.moduleRequests ?? []), ...requests.keys()])) {
        const target = requests.get(request);
        if (!target || target === owner) return false;
        if (!visited.has(target)) {
          visited.add(target);
          pending.push(target);
        }
      }
    }
    return true;
  };
  const safeModules = new Map([...new Set(functions.map(fn => fn.moduleName))]
    .map(name => [name, moduleInitCannotReenter(name)]));
  // Stage 4: Proof-driven module initialization cleanup.
  // Only elide a Binding.ModuleStore when all accesses to the slot are taken over by
  // an equivalent top-level native binding, with a single unconditional store in the
  // initializer entry block, no re-entrant user code or earlier read of the slot,
  // and a pure move chain directly from the reference declaration. Never elide extends
  // evaluation or any potentially throwing read.
  const safeInitPrefixKinds = new Set([
    'Environment.Push', 'Definition.Function', 'Definition.Method', 'Definition.Class',
    'Binding.LocalModuleLoad', 'Binding.ModuleStore', 'Binding.ModuleNamespace',
    'Binding.ExternalModuleLoad', 'Binding.LazyModuleLoad', 'Binding.LexicalStore',
    'Binding.LexicalLoad', 'Guard.DefinedLexical',
  ]);
  const elidedModuleInitByTargetKey = new Map<string, string[]>();
  const elidedModuleStoreOpIds = new Set<string>();
  const initializedDeclarationSlots = new Set<number>();
  const resolvePureMoveSource = (fn: SirFunction, valueId: string | undefined, seen = new Set<string>()): SirOperation | undefined => {
    if (!valueId || seen.has(valueId)) return undefined;
    seen.add(valueId);
    const def = definitions.get(fn)?.get(valueId);
    if (!def) return undefined;
    if (def.kind === 'Core.Move') return resolvePureMoveSource(fn, def.operandValueIds[0], seen);
    return def;
  };
  for (const [slot, entries] of storeRecords) {
    if (entries.length !== 1 || moduleValueSlots.has(slot)) continue;
    const entry = entries[0]!;
    if (!entry.targetKey || moduleDeclarationSlots.get(slot) !== entry.targetKey) continue;
    const { fn, op: storeOp, targetKey } = entry;
    if (!fn.rawFunctionEntityKey || !roots.has(fn.rawFunctionEntityKey)) continue;
    if (storeOp.blockId !== fn.entryBlockId || !safeModules.get(fn.moduleName)) continue;
    const declEvent = planned.find(e => e.targetKey === targetKey && e.ownerKey === fn.rawFunctionEntityKey &&
      e.mode === 'reference' && (e.kind === 'function' || e.kind === 'class'));
    if (!declEvent) continue;
    const storedProducer = resolvePureMoveSource(fn, roleValue(storeOp, 'value'));
    if (!storedProducer || storedProducer.operationId !== declEvent.operationId) continue;
    const entryBlock = fn.blocks.find(b => b.blockId === fn.entryBlockId);
    if (!entryBlock) continue;
    const storeIdx = entryBlock.operationIds.indexOf(storeOp.operationId);
    if (storeIdx < 0) continue;
    const opById = new Map(fn.operations.map(o => [o.operationId, o]));
    const base = declEvent.kind === 'class' ? origins(fn)(roleValue(storedProducer, 'baseClass')) : undefined;
    if (declEvent.kind === 'class' && base?.kind !== 'Literal.Hole') continue;
    let prefixSafe = true;
    for (let i = 0; i < storeIdx; i++) {
      const prefix = opById.get(entryBlock.operationIds[i]!);
      if (!prefix || prefix.semanticStatus !== 'lowered') { prefixSafe = false; break; }
      if (prefix.effects.maySuspend || prefix.kind === 'Definition.Class' &&
          origins(fn)(roleValue(prefix, 'baseClass'))?.kind !== 'Literal.Hole') { prefixSafe = false; break; }
      if (prefix.kind === 'Binding.LocalModuleLoad' && Number(prefix.immediates[0]?.value) === slot) {
        prefixSafe = false; break;
      }
      if (!setupOperation(fn, prefix, planned)) { prefixSafe = false; break; }
      const isOwnClassPrototypeRead = prefix.kind === 'Dyn.Ldobjbyname' &&
        prefix.payload.values.some(v => v.kind === 'string' && v.displayText === 'prototype') &&
        origins(fn)(roleValue(prefix, 'receiver'))?.kind === 'Definition.Class';
      if (prefix.effects.mayInvokeUserCode && (!safeInitPrefixKinds.has(prefix.kind) ||
          ['Binding.ExternalModuleLoad', 'Binding.LazyModuleLoad', 'Binding.ModuleNamespace'].includes(prefix.kind)) && !isOwnClassPrototypeRead) {
        prefixSafe = false; break;
      }
    }
    if (!prefixSafe) continue;
    initializedDeclarationSlots.add(slot);
    elidedModuleStoreOpIds.add(storeOp.operationId);
    elidedModuleInitByTargetKey.set(targetKey, [...elidedModuleInitByTargetKey.get(targetKey) ?? [], storeOp.operationId]);
  }
  for (const event of planned) {
    if (event.mode !== 'reference' || (event.kind !== 'function' && event.kind !== 'class')) continue;
    if (!roots.has(event.ownerKey) || !elidedModuleInitByTargetKey.has(event.targetKey)) continue;
    const fn = byKey.get(event.ownerKey);
    if (!fn) continue;
    const creationOp = fn.operations.find(o => o.operationId === event.operationId);
    if (!creationOp || creationOp.blockId !== fn.entryBlockId) continue;
    const valuesById = new Map(fn.values.map(v => [v.valueId, v]));
    const opById = new Map(fn.operations.map(o => [o.operationId, o]));
    const deadAliases = new Set<string>();
    const onlyElidedUsers = (valueId: string, seen = new Set<string>()): boolean => {
      if (seen.has(valueId)) return true;
      seen.add(valueId);
      const info = valuesById.get(valueId);
      if (!info) return true;
      for (const userId of info.userOperationIds) {
        if (elidedModuleStoreOpIds.has(userId) || memberOperationIds.has(userId)) continue;
        const user = opById.get(userId);
        if (user?.kind === 'Core.Move' && user.resultValueIds.every(id => onlyElidedUsers(id, seen))) {
          deadAliases.add(userId);
          continue;
        }
        return false;
      }
      return true;
    };
    if (creationOp.resultValueIds.every(id => onlyElidedUsers(id))) {
      elidedModuleInitByTargetKey.set(event.targetKey, [
        ...elidedModuleInitByTargetKey.get(event.targetKey) ?? [],
        creationOp.operationId,
        ...deadAliases,
      ]);
    }
  }
  return { strategy: 'creation-plan', moduleDeclarationSlots, initializedDeclarationSlots, moduleValueSlots, localClassBases, reasons: [...reasons].sort(), initializers, events: planned,
    declarations: planned.filter(e => roots.has(e.ownerKey) && e.mode === 'reference' && e.kind !== 'method')
      .map(e => ({ targetKey: e.targetKey, kind: e.kind as 'class' | 'function' })),
    nested: planned.filter(e => e.mode === 'inline').map(e => ({ targetKey: e.targetKey, ownerKey: e.ownerKey, operationId: e.operationId })),
    memberOperationIds, structuredStaticInitializerKeys, elidedModuleInitByTargetKey, memberArities };
}
