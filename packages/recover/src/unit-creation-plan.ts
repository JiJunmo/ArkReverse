import { analyzeFunction, type SirOperation } from "@arkreverse/sir";
import type { SirFunction, SirProgramV1 } from "@arkreverse/sir";
import type { BindingFacts } from "./bindings.js";
import type { RecoveryContextV1 } from "./context.js";
import { roleValue, unsignedImmediate } from "./operation-utils.js";
import { recoverMemberDefinitions } from "./member-evidence.js";

export interface UnitCreationEvent {
  readonly ownerKey: string;
  readonly targetKey: string;
  readonly operationId: string;
  readonly order: number;
  readonly kind: "class" | "function" | "method";
  readonly mode: "inline" | "reference" | "retain";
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
  readonly memberOperationIds: ReadonlySet<string>;
}

/** Creation ownership is independent of control-flow structuring and capture
 * eligibility. Unsupported creations retain runtime identity locally, while
 * ordinary siblings still consume the typed plan. */
export function planUnitCreations(programs: readonly SirProgramV1[], context: RecoveryContextV1, facts: BindingFacts): UnitCreationPlan {
  const functions = programs.flatMap(p => p.functions);
  const byKey = new Map(functions.map(f => [f.rawFunctionEntityKey, f]));
  const summaries = new Map(context.functions.map(f => [f.rawEntityKey, f]));
  const definitions = new Map(functions.map(fn => [fn, new Map(fn.operations.flatMap(op => op.resultValueIds.map(id => [id, op] as const)))]));
  const initializers = context.functions.filter(f => ["func_main_0", "#*#"].includes(f.name))
    .map(f => f.rawEntityKey).filter(key => byKey.has(key));
  const roots = new Set(initializers), reasons = new Set<string>();
  const events: UnitCreationEvent[] = [];
  const members = functions.flatMap(fn => recoverMemberDefinitions(fn).definitions);
  const keyFor = (fn: SirFunction, valueId: string | undefined): string | undefined => {
    const seen = new Set<string>(); let id = valueId;
    while (id && !seen.has(id)) {
      seen.add(id); const op = definitions.get(fn)?.get(id);
      if (op?.kind === "Core.Move") { id = op.operandValueIds[0]; continue; }
      return op?.payload.values.find(v => v.kind === "function")?.rawEntityKey ?? undefined;
    }
    return;
  };
  const setupKinds = new Set(["Core.Parameter", "Core.Move", "Environment.Push", "Environment.Pop", "Binding.LexicalStore",
    "Binding.ModuleStore", "Definition.Class", "Definition.Function", "Definition.Method", "Dyn.Ldobjbyname",
    "Dyn.DefineGetterSetterByValue", "Dyn.Stownbyname", "Dyn.DefinePropertyByName", "Control.ReturnUndefined"]);
  const setupOnly = new Set(functions.filter(fn => roots.has(fn.rawFunctionEntityKey!) && !fn.edges.length &&
    !recoverMemberDefinitions(fn).retainedOperationIds.length && fn.operations.every(op =>
      setupKinds.has(op.kind) || op.kind.startsWith("Literal."))).map(fn => fn.rawFunctionEntityKey));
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
      if (setupOnly.has(fn.rawFunctionEntityKey) && (baseDefinition?.kind === 'Literal.Hole' || baseDefinition?.kind === 'Core.Move') &&
          summary?.definitionSites.some(site => site.baseClass?.kind === 'none')) mode = 'reference';
      else reasons.add('CLASS_CREATION_RUNTIME_RETAINED');
    }
    events.push({ ownerKey: fn.rawFunctionEntityKey, targetKey, operationId: op.operationId, order: op.order, kind, mode });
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
  for (const cls of planned.filter(e => e.kind === 'class' && e.mode === 'reference')) {
    const operation = byKey.get(cls.ownerKey)!.operations.find(op => op.operationId === cls.operationId)!;
    const bufferKey = operation.payload.values.find(v => v.kind === 'literal-array')?.rawEntityKey;
    const buffer = context.classBuffers.find(b => b.rawEntityKey === bufferKey);
    const children = [...buffer?.methods.map(m => m.rawFunctionEntityKey) ?? [], ...members.filter(m => m.member.constructorKey === cls.targetKey).map(m => m.targetKey)];
    if (buffer?.status !== 'decoded' || children.some(key => !byKey.has(key) || unsupported.has(key))) {
      cls.mode = 'retain'; reasons.add('CLASS_MEMBER_BODY_RUNTIME_RETAINED');
    }
  }
  for (const method of planned.filter(e => e.kind === 'method')) {
    const definitions = members.filter(m => m.targetKey === method.targetKey);
    const cls = definitions.length === 1 ? planned.find(e => e.kind === 'class' && e.targetKey === definitions[0]!.member.constructorKey) : undefined;
    if (cls?.mode === 'reference' && !unsupported.has(method.targetKey) && count.get(method.targetKey) === 1)
      method.mode = 'reference';
    else { method.mode = 'retain'; reasons.add('METHOD_HOME_OBJECT_RUNTIME_RETAINED'); }
  }
  for (const event of planned.filter(e => e.mode === 'inline')) {
    const seen = new Set<string>([event.targetKey]); let owner: string | undefined = event.ownerKey;
    while (owner) {
      if (seen.has(owner)) { event.mode = 'retain'; reasons.add('CYCLIC_CREATION_OWNERSHIP'); break; }
      seen.add(owner); owner = planned.find(e => e.targetKey === owner && e.mode === 'inline')?.ownerKey;
    }
  }
  const referenceClasses = new Set(planned.filter(e => e.kind === 'class' && e.mode === 'reference').map(e => e.targetKey));
  // Join module stores to producer identities before printing. The readable
  // consumer must not rediscover these identities from emitted helper calls.
  const stores = new Map<number, (string | undefined)[]>();
  for (const fn of functions) for (const op of fn.operations) if (op.kind === 'Binding.ModuleStore') {
    const slot = unsignedImmediate(op, 0, 'local module slot');
    stores.set(slot, [...stores.get(slot) ?? [], keyFor(fn, roleValue(op, 'value'))]);
  }
  const moduleDeclarationSlots = new Map([...stores].flatMap(([slot, targets]) =>
    targets[0] && targets.every(target => target === targets[0]) ? [[slot, targets[0]] as const] : []));
  const localClassBases = new Map<string, string>();
  const moduleStores = functions.flatMap(fn => fn.operations.filter(op => op.kind === 'Binding.ModuleStore').map(op => ({ fn, op })));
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
    for (const op of fn.operations.filter(op => op.kind === 'Definition.Class')) {
      const key = op.payload.values.find(v => v.kind === 'function')?.rawEntityKey;
      const base = classAt(op.operandValueIds[op.operandRoles.indexOf('baseClass')], op);
      if (key && base && key !== base && count.get(key) === 1) localClassBases.set(key, base);
    }
  }
  return { strategy: 'creation-plan', moduleDeclarationSlots, localClassBases, reasons: [...reasons].sort(), initializers, events: planned,
    declarations: planned.filter(e => roots.has(e.ownerKey) && e.mode === 'reference' && e.kind !== 'method')
      .map(e => ({ targetKey: e.targetKey, kind: e.kind as 'class' | 'function' })),
    nested: planned.filter(e => e.mode === 'inline').map(e => ({ targetKey: e.targetKey, ownerKey: e.ownerKey, operationId: e.operationId })),
    memberOperationIds: new Set(members.filter(m => referenceClasses.has(m.member.constructorKey) &&
      planned.some(e => e.targetKey === m.targetKey && e.mode === 'reference')).map(m => m.operationId)) };
}
