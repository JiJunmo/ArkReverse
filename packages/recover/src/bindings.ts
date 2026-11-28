import { analyzeEnvironments, analyzeInitialization, canonicalHash, mergeEnvironmentStacks, createNonHolePredicate, analyzeFunction,
  type EnvironmentFacts, type EnvironmentSite, type EnvironmentStack, type InitializationFacts,
  type SirFunction, type SirOperation, type SirProgramV1 } from "@arkreverse/sir";
import type { RecoveryContextV1 } from "./context.js";
import type { RecoveredExpressionV1 } from "./model.js";
import { recoverOperationExpressionV1 } from "./expression.js";
import { analyzeAsyncProtocol, type AsyncProtocolAnalysis } from "./control-flow-plan.js";
import { recoverImportBindings, type ImportBindingFacts } from './import-bindings.js';
import { createCreationTargetResolver } from './operation-utils.js';

export const BINDING_ENGINE = "semantic-bindings-v1";
export interface SemanticCell {
  readonly cellId: string;
  readonly bindingId: string;
  readonly siteId: string;
  readonly slot: number;
  readonly name: string;
  readonly ownerFunctionId: string;
  readonly module: boolean;
}
export interface FunctionBindingFacts {
  readonly runtimeEnvironmentRequired?: boolean;
  readonly elidedEnvironmentOperationIds?: ReadonlySet<string>;
  readonly protocol: AsyncProtocolAnalysis;
  readonly functionId: string;
  readonly graphRevision: number;
  readonly environment: EnvironmentFacts;
  readonly initialization: InitializationFacts;
  readonly reads: ReadonlyMap<string, RecoveredExpressionV1>;
  readonly writes: ReadonlyMap<string, SemanticCell>;
  readonly declarations: ReadonlyMap<string, readonly SemanticCell[]>;
  readonly removedPops: ReadonlySet<string>;
  readonly initializedGuards: ReadonlySet<string>;
  /** Frames retain one physical storage; recovered slots expose native variables through accessors. */
  readonly bridges: ReadonlyMap<string, readonly SemanticCell[]>;
  readonly elidedChecks: ReadonlyMap<string, readonly string[]>;
  readonly elidedLexicalStores?: ReadonlySet<string>;
}
export interface BindingFacts {
  readonly imports: ImportBindingFacts;
  readonly engine: typeof BINDING_ENGINE;
  readonly functions: ReadonlyMap<string, FunctionBindingFacts>;
  readonly cells: readonly SemanticCell[];
  readonly aliasedCells?: ReadonlyMap<string, string>;
  readonly diagnostics: readonly { functionId: string; operationId: string | null; code: string }[];
}

const cellKey = (site: string, slot: number) => `${site}:slot:${slot}`;

/** Unit-local analysis. Context joins retain every observed creation environment. */
export function recoverBindingFacts(programs: readonly SirProgramV1[], context: RecoveryContextV1,
                                    reservedNames: ReadonlySet<string> = new Set(),
                                    retainedSites: ReadonlySet<string> = new Set(),
                                    options: { readonly readable?: boolean } = {}): BindingFacts {
  const functions = programs.flatMap(program => program.functions);
  const functionsById = new Map(functions.map(fn => [fn.functionId, fn]));
  const byKey = new Map(functions.flatMap(fn => fn.rawFunctionEntityKey ? [[fn.rawFunctionEntityKey, fn] as const] : []));
  const summaries = new Map(context.functions.map(fn => [fn.rawEntityKey, fn]));
  const moduleFunctions = new Set(functions.filter(fn => {
    const summary = fn.rawFunctionEntityKey && summaries.get(fn.rawFunctionEntityKey);
    return summary && summary.definitionSites.length === 0 &&
      ["func_main_0", "#*#"].includes(summary.name);
  }).map(fn => fn.functionId));
  const classBuffers = new Map(context.classBuffers.map(buffer => [buffer.rawEntityKey, buffer]));
  const targets = createCreationTargetResolver(context);
  const creation = (op: SirOperation) => ["Definition.Function", "Definition.Method", "Definition.Class",
    "Definition.ObjectFromBuffer"].includes(op.kind);
  const entries = new Map<string, readonly EnvironmentStack[]>();
  for (const fn of functions) {
    const summary = fn.rawFunctionEntityKey && summaries.get(fn.rawFunctionEntityKey);
    if (moduleFunctions.has(fn.functionId)) entries.set(fn.functionId, [[]]);
    else if (!summary || summary.definitionSites.length === 0) entries.set(fn.functionId, [null]);
  }
  const environments = new Map<string, EnvironmentFacts>();
  const protocols = new Map(functions.map(fn => [fn.functionId, analyzeAsyncProtocol(fn, true)] as const));
  const resumes = new Map(functions.map(fn => { const protocol = protocols.get(fn.functionId)!;
    return [fn.functionId, protocol.reasons.length ? new Map<string, string>() : protocol.suspendOperationIdByResumeOperationId] as const; }));
  const revisions = new Map<string, string>();
  let changed = true;
  let rounds = 0;
  while (changed && rounds++ <= functions.length + 8) {
    changed = false;
    for (const fn of functions) {
      const entry = entries.get(fn.functionId);
      if (!entry || revisions.get(fn.functionId) === JSON.stringify(entry)) continue;
      revisions.set(fn.functionId, JSON.stringify(entry));
      const facts = analyzeEnvironments(fn, entry, resumes.get(fn.functionId)); environments.set(fn.functionId, facts);
      for (const op of fn.operations.filter(creation)) {
        const captured = facts.atOperation.get(op.operationId);
        if (!captured) continue;
        for (const key of targets(op)) {
          const target = byKey.get(key);
          if (!target) continue;
          const before = entries.get(target.functionId) ?? [];
          const after = mergeEnvironmentStacks([...before, ...captured]);
          if (JSON.stringify(before) !== JSON.stringify(after)) { entries.set(target.functionId, after); changed = true; }
        }
      }
    }
  }
  for (const fn of functions)
    if (!environments.has(fn.functionId) || changed) environments.set(fn.functionId, analyzeEnvironments(fn, [null], resumes.get(fn.functionId)));
  const sites = new Map<string, EnvironmentSite>([...environments.values()].flatMap(facts =>
    facts.sites.map(site => [site.siteId, site] as const)));
  const unsafe = new Set<string>(retainedSites);
  const diagnostics: { functionId: string; operationId: string | null; code: string }[] = [];
  for (const id of retainedSites) {
    const site = sites.get(id);
    if (site) diagnostics.push({ functionId: site.functionId, operationId: site.operationId, code: "CAPTURE_FRAME_RETAINED" });
  }
  const unsafeCells = new Set<string>();
  const possibleFrames = new Map(functions.map(fn => [fn.functionId, new Set(environments.get(fn.functionId)!.sites.map(s => s.siteId))]));
  for (let round = 0; round < functions.length; round++) {
    let grew = false;
    for (const fn of functions) for (const op of fn.operations.filter(creation)) for (const key of targets(op)) {
      const target = byKey.get(key); if (!target) continue;
      for (const site of possibleFrames.get(fn.functionId)!) if (!possibleFrames.get(target.functionId)!.has(site)) {
        possibleFrames.get(target.functionId)!.add(site); grew = true;
      }
    }
    if (!grew) break;
  }
  const uses = new Map<string, { fn: SirFunction; op: SirOperation; kind: "load" | "store" }[]>();
  for (const fn of functions) {
    const facts = environments.get(fn.functionId)!;
    if ((entries.get(fn.functionId)?.length ?? 0) > 1 && facts.accesses.some(access => access.siteId === null))
      diagnostics.push({ functionId: fn.functionId, operationId: null, code: "CAPTURE_CONTEXT_AMBIGUOUS" });
    const operations = new Map(fn.operations.map(op => [op.operationId, op]));
    for (const access of facts.accesses) {
      const site = access.siteId && sites.get(access.siteId);
      if (!site || access.slot < 0 || access.slot >= site.slotCount) {
        // Unknown access affects only frames this function can receive or allocate.
        // A foreign function's unknown outer environment is not every local frame.
        const stacks = facts.atOperation.get(access.operationId) ?? [];
        const possible = new Set(stacks.flatMap(stack => stack ?? []));
        if (stacks.some(stack => stack === null)) {
          for (const stack of entries.get(fn.functionId) ?? []) for (const id of stack ?? []) possible.add(id);
          for (const site of facts.sites) possible.add(site.siteId);
          for (const id of possibleFrames.get(fn.functionId)!) possible.add(id);
        }
        if (access.kind === "store") for (const id of possible) {
          const site = sites.get(id); if (!site) continue;
          for (let slot = 0; slot < site.slotCount; slot++) if (access.slot < 0 || access.slot === slot) unsafeCells.add(cellKey(id, slot));
        }
        continue;
      }
      const key = cellKey(site.siteId, access.slot);
      uses.set(key, [...uses.get(key) ?? [], { fn, op: operations.get(access.operationId)!, kind: access.kind }]);
    }
    for (const op of fn.operations) {
      const literal = op.payload.values.find(value => value.kind === "literal-array");
      const missingBuffer = op.kind === "Definition.Class" && (!literal?.rawEntityKey ||
        classBuffers.get(literal.rawEntityKey)?.status !== "decoded") ||
        op.kind === "Definition.ObjectFromBuffer" && (!literal?.rawEntityKey ||
          context.literalArrays.find(array => array.rawEntityKey === literal.rawEntityKey)?.status !== "decoded");
      const missingTarget = creation(op) && (missingBuffer ||
        ["Definition.Function", "Definition.Method"].includes(op.kind) && targets(op).length === 0 ||
        targets(op).some(key => !byKey.has(key)));
      const escapes = op.kind === "Environment.Push" && op.resultValueIds.some(id =>
        fn.values.find(value => value.valueId === id)?.userOperationIds.length);
      if (missingTarget || escapes || op.semanticStatus !== "lowered") {
        diagnostics.push({ functionId: fn.functionId, operationId: op.operationId,
          code: "CREATION_OR_PROTOCOL_UNSUPPORTED" });
        for (const stack of facts.atOperation.get(op.operationId) ?? [])
          for (const site of stack ?? []) unsafe.add(site);
        if (op.kind === "Environment.Push")
          for (const site of facts.sites.filter(site => site.operationId === op.operationId)) unsafe.add(site.siteId);
      }
    }
  }
  const constants = new Map<string, RecoveredExpressionV1>();
  const cells: SemanticCell[] = [];
  const usedNames = new Set(reservedNames);
  const imports = recoverImportBindings(programs, context, usedNames, options);
  for (const binding of imports.bindings) usedNames.add(binding.name);
  for (const fn of functions) for (const op of fn.operations)
    if (['Dyn.Tryldglobalbyname','Dyn.Ldglobalbyname','Dyn.Ldglobalvar'].includes(op.kind))
      for (const value of op.payload.values) if (value.kind === 'string') usedNames.add(value.displayText);
  const names = new Map<string, Set<string>>();
  for (const fn of functions) {
    const defs = new Map(fn.operations.flatMap(op => op.resultValueIds.map(id => [id, op] as const)));
    const root = (id: string, seen = new Set<string>()): SirOperation | undefined => {
      if (seen.has(id)) return; seen.add(id); const op = defs.get(id);
      return op?.kind === "Core.Move" ? root(op.operandValueIds[0]!, seen) : op;
    };
    for (const guard of fn.operations.filter(op => op.kind === "Guard.DefinedLexical")) {
      const load = root(guard.operandValueIds[guard.operandRoles.indexOf("value")]!);
      const access = environments.get(fn.functionId)!.accesses.find(a => a.operationId === load?.operationId);
      const name = guard.payload.values.find(v => v.kind === "string")?.displayText;
      if (!access?.siteId || !name || !/^[$_\p{ID_Start}][$\u200c\u200d_\p{ID_Continue}]*$/u.test(name) ||
          /^(?:__ark_|arg\d+$|tmp\d+$|phi\d+$)/.test(name) ||
          new Set(['this','super','let','const','var','class','function','return','default','import','export','await','yield','eval','arguments','null','true','false','new','delete','typeof','void','if','else','try','catch','finally','throw','while','for','do','switch','case','break','continue','in','instanceof','with','debugger','enum','implements','interface','package','private','protected','public','static']).has(name)) continue;
      const key = cellKey(access.siteId, access.slot), set = names.get(key) ?? new Set<string>(); set.add(name); names.set(key, set);
    }
  }
  const moduleInitSafeBeforeStore = (ownerFn: SirFunction, storeOp: SirOperation): boolean => {
    const entry = ownerFn.blocks.find(block => block.blockId === ownerFn.entryBlockId);
    if (!entry || storeOp.blockId !== ownerFn.entryBlockId) return false;
    const index = entry.operationIds.indexOf(storeOp.operationId);
    if (index < 0) return false;
    const defs = new Map(ownerFn.operations.flatMap(op => op.resultValueIds.map(id => [id, op] as const)));
    const opsById = new Map(ownerFn.operations.map(op => [op.operationId, op]));
    const localSlotTargets = new Map<number, SirOperation>();
    const resolveCreatedEntity = (valueId: string | undefined, seen = new Set<string>()): SirOperation | undefined => {
      if (!valueId || seen.has(valueId)) return undefined;
      seen.add(valueId);
      const def = defs.get(valueId);
      if (!def) return undefined;
      if (def.kind === "Core.Move" || def.kind === "Guard.DefinedLexical") {
        return resolveCreatedEntity(def.operandValueIds[0], seen);
      }
      if (def.kind === "Binding.LocalModuleLoad") {
        const slot = Number(def.immediates[0]?.value);
        return Number.isInteger(slot) ? localSlotTargets.get(slot) : undefined;
      }
      if (def.kind === "Definition.Class" || def.kind === "Definition.Function") return def;
      return undefined;
    };
    const safeSetupKinds = new Set([
      "Environment.Push", "Definition.Function", "Definition.Method", "Definition.Class",
      "Definition.ObjectFromBuffer", "Definition.EmptyObject", "Definition.EmptyArray", "Definition.ArrayFromBuffer",
      "Binding.LocalModuleLoad", "Binding.ModuleStore", "Binding.ModuleNamespace",
      "Binding.ExternalModuleLoad", "Binding.LazyModuleLoad", "Binding.LexicalStore", "Binding.LexicalLoad",
      "Guard.DefinedLexical",
    ]);
    for (let i = 0; i < index; i++) {
      const op = opsById.get(entry.operationIds[i]!);
      if (!op || op.semanticStatus !== "lowered") return false;
      if (op.kind === "Binding.ModuleStore") {
        const slot = Number(op.immediates[0]?.value);
        const target = resolveCreatedEntity(op.operandValueIds[op.operandRoles.indexOf("value")]);
        if (Number.isInteger(slot)) {
          if (target) localSlotTargets.set(slot, target);
          else localSlotTargets.delete(slot);
        }
        continue;
      }
      if (op.kind === "Dyn.Ldobjbyname") {
        const prop = op.payload.values.find(v => v.kind === "string")?.displayText;
        const receiver = resolveCreatedEntity(op.operandValueIds[op.operandRoles.indexOf("receiver")]);
        if (receiver && (prop === "prototype" || prop === "name")) {
          if (receiver.kind === "Definition.Class") {
            const literalKey = receiver.payload.values.find(v => v.kind === "literal-array")?.rawEntityKey;
            const buf = literalKey ? classBuffers.get(literalKey) : undefined;
            if (buf?.methods.some(m => m.static && m.name === prop)) return false;
          }
          continue;
        }
        return false;
      }
      if (!op.effects.mayInvokeUserCode) continue;
      if (safeSetupKinds.has(op.kind)) continue;
      return false;
    }
    return true;
  };
  const safeModuleInitCells = new Map<string, Set<string>>();
  let serial = 0;
  const fresh = () => { let name: string; do { name = `capture${serial++}`; } while (usedNames.has(name)); usedNames.add(name); return name; };
  for (const [key, accesses] of uses) {
    const [first] = accesses;
    const access = environments.get(first!.fn.functionId)!.accesses.find(item => item.operationId === first!.op.operationId)!;
    const site = sites.get(access.siteId!)!;
    if (unsafe.has(site.siteId) || unsafeCells.has(key)) continue;
    const owner = functionsById.get(site.functionId)!;
    const stores = accesses.filter(item => item.kind === "store");
    if (moduleFunctions.has(owner.functionId)) {
      const store = stores.length === 1 ? stores[0] : undefined;
      const entry = owner.blocks.find(block => block.blockId === owner.entryBlockId);
      const index = store && entry ? entry.operationIds.indexOf(store.op.operationId) : -1;
      if (store?.fn === owner && entry && store.op.blockId === owner.entryBlockId) {
        const defs = new Map(owner.operations.flatMap(op => op.resultValueIds.map(id => [id, op] as const)));
        let value = defs.get(store.op.operandValueIds[store.op.operandRoles.indexOf('value')]!);
        const seen = new Set<string>();
        while (value?.kind === 'Core.Move' && !seen.has(value.operationId)) { seen.add(value.operationId); value = defs.get(value.operandValueIds[0]!); }
        const imported = value && imports.reads.get(value.operationId);
        const descriptor = imported?.kind === 'identifier' && imports.bindings.find(b => b.bindingId === imported.bindingId && b.kind === 'namespace');
        const evidence = names.get(key);
        const prefix = new Set(entry.operationIds.slice(0, index));
        const observablePrefix = owner.operations.some(op => prefix.has(op.operationId) && op.effects.mayInvokeUserCode &&
          !['Definition.Function','Binding.ModuleNamespace','Binding.ModuleStore','Environment.Push'].includes(op.kind));
        if (descriptor && evidence?.size === 1 && evidence.has(descriptor.localName) && !observablePrefix) {
          // This is the compiler's backing slot for a namespace import, not an
          // arbitrary local alias. The native import owns its initialization.
          constants.set(key, imported!); continue;
        }
      }
      const safePreStore = store && store.fn === owner && store.op.blockId === owner.entryBlockId && entry &&
        (!owner.operations.some(op => creation(op) && (op.blockId !== owner.entryBlockId || entry.operationIds.indexOf(op.operationId) <= index)) ||
          Boolean(options.readable) && moduleInitSafeBeforeStore(owner, store.op));
      const constant = safePreStore ? constantStoredValue(owner, store.op) : undefined;
      // Reads in the initializer also require the write to dominate their evaluation.
      if (constant && accesses.filter(item => item.kind === "load" && item.fn === owner)
        .every(item => item.op.blockId === owner.entryBlockId && entry!.operationIds.indexOf(item.op.operationId) > index))
        { constants.set(key, constant); continue; }
      if (options.readable && safePreStore && store) {
        const set = safeModuleInitCells.get(owner.functionId) ?? new Set<string>();
        set.add(key);
        safeModuleInitCells.set(owner.functionId, set);
      }
    }
    if (protocols.get(owner.functionId)!.reasons.length && owner.operations.some(op => op.kind.startsWith('Generator.'))) continue;
    const candidates = names.get(key), candidate = candidates?.size === 1 ? [...candidates][0] : undefined;
    const name = candidate && !usedNames.has(candidate) ? candidate : fresh(); usedNames.add(name);
    cells.push({ cellId: key, bindingId: `binding:${canonicalHash({ artifactId: context.artifactId, key })}`,
      siteId: site.siteId, slot: access.slot, name, ownerFunctionId: owner.functionId, module: moduleFunctions.has(owner.functionId) });
  }
  const safeCells = cells.filter(cell => !unsafe.has(cell.siteId));
  const byCell = new Map(safeCells.map(cell => [cell.cellId, cell]));
  const nonHole = new Map(functions.map(fn => [fn.functionId, createNonHolePredicate(fn)]));
  const stableCells = new Set([...uses].filter(([key, accesses]) => !unsafeCells.has(key) && !unsafe.has(accesses.length ?
    environments.get(accesses[0]!.fn.functionId)!.accesses.find(a => a.operationId === accesses[0]!.op.operationId)!.siteId! : '') &&
    accesses.filter(a => a.kind === 'store').every(a => nonHole.get(a.fn.functionId)!(a.op.operandValueIds[a.op.operandRoles.indexOf('value')]!)))
    .map(([key]) => key));
  const safePreEscapeCellsByCreationOp = new Map<string, Set<string>>();
  if (options.readable) {
    for (const owner of functions) {
      const entry = owner.blocks.find(block => block.blockId === owner.entryBlockId);
      if (!entry) continue;
      if (owner.edges.some(edge => edge.toBlockId === entry.blockId ||
        edge.fromBlockId === entry.blockId && edge.kind === "exception")) continue;
      if (protocols.get(owner.functionId)!.reasons.length > 0) continue;
      const env = environments.get(owner.functionId)!;
      const entrySites = env.sites.filter(site => site.blockId === entry.blockId && !unsafe.has(site.siteId));
      if (!entrySites.length) continue;
      const opsById = new Map(owner.operations.map(op => [op.operationId, op]));
      const accessByOpId = new Map(env.accesses.map(access => [access.operationId, access]));
      for (const site of entrySites) {
        const pushIdx = entry.operationIds.indexOf(site.operationId);
        if (pushIdx < 0) continue;
        const containedValues = new Set<string>();
        const containedSlots = new Set<string>();
        const creationOpIds: string[] = [];
        const storedCellsBeforeEscape = new Set<string>();
        for (let i = pushIdx + 1; i < entry.operationIds.length; i++) {
          const op = opsById.get(entry.operationIds[i]!);
          if (!op || op.semanticStatus !== "lowered") break;
          if (op.kind.includes("Eval") || op.kind.startsWith("Generator.") || op.kind.startsWith("Async.") ||
            (["Dyn.Tryldglobalbyname", "Dyn.Ldglobalbyname", "Dyn.Ldglobalvar"].includes(op.kind) &&
              op.payload.values.some(value => value.kind === "string" && value.displayText === "eval"))) break;
          if (op.kind === "Core.Move" || op.kind === "Guard.DefinedLexical") {
            const valIdx = op.operandRoles.indexOf("value");
            const input = valIdx >= 0 ? op.operandValueIds[valIdx] : op.operandValueIds[0];
            if (input !== undefined && containedValues.has(input))
              for (const res of op.resultValueIds) containedValues.add(res);
            continue;
          }
          if (op.kind === "Binding.LexicalStore") {
            const access = accessByOpId.get(op.operationId);
            const valIdx = op.operandRoles.indexOf("value");
            const input = valIdx >= 0 ? op.operandValueIds[valIdx] : op.operandValueIds[0];
            if (input !== undefined && containedValues.has(input)) {
              if (!access || access.siteId !== site.siteId) break;
              containedSlots.add(cellKey(site.siteId, access.slot));
            }
            if (access?.siteId === site.siteId) {
              const key = cellKey(site.siteId, access.slot);
              if (stableCells.has(key)) storedCellsBeforeEscape.add(key);
            }
            continue;
          }
          if (op.kind === "Binding.LexicalLoad") {
            const access = accessByOpId.get(op.operationId);
            if (access?.siteId === site.siteId && containedSlots.has(cellKey(site.siteId, access.slot)))
              for (const res of op.resultValueIds) containedValues.add(res);
            continue;
          }
          if (op.operandValueIds.some(id => containedValues.has(id))) break;
          if (creation(op)) {
            const stacks = env.atOperation.get(op.operationId) ?? [];
            if (stacks.some(stack => stack === null || stack.includes(site.siteId))) {
              for (const res of op.resultValueIds) containedValues.add(res);
              creationOpIds.push(op.operationId);
            }
          }
        }
        if (storedCellsBeforeEscape.size > 0 && creationOpIds.length > 0) {
          for (const opId of creationOpIds) {
            const set = safePreEscapeCellsByCreationOp.get(opId) ?? new Set<string>();
            for (const key of storedCellsBeforeEscape) set.add(key);
            safePreEscapeCellsByCreationOp.set(opId, set);
          }
        }
      }
    }
  }
  const initializations = new Map<string, InitializationFacts>();
  const initializationPoints = new Map(functions.map(fn => [fn.functionId, new Set(fn.operations.filter(creation).map(op => op.operationId))]));
  let inherited = new Map<string, ReadonlyMap<string, import('@arkreverse/sir').InitializationState>>();
  for (let round = 0; round <= functions.length + 1; round++) {
    for (const fn of functions) initializations.set(fn.functionId, analyzeInitialization(fn, environments.get(fn.functionId)!,
      { stableCells, recordOperationIds: initializationPoints.get(fn.functionId)!, ...(inherited.has(fn.functionId) ? { entry: inherited.get(fn.functionId)! } : {}) }));
    const arrivals = new Map<string, ReadonlyMap<string, import('@arkreverse/sir').InitializationState>[]>();
    for (const fn of functions) {
      const moduleCells = safeModuleInitCells.get(fn.functionId);
      for (const op of fn.operations.filter(creation)) {
        const preEscapeCells = safePreEscapeCellsByCreationOp.get(op.operationId);
        for (const key of targets(op)) {
          const target = byKey.get(key); if (!target) continue;
          const baseState = initializations.get(fn.functionId)!.atOperation.get(op.operationId) ?? new Map();
          const extraCells = [
            ...(moduleCells ? [...moduleCells].filter(c => stableCells.has(c)) : []),
            ...(preEscapeCells ? [...preEscapeCells].filter(c => stableCells.has(c)) : []),
          ];
          const arrival = extraCells.length
            ? new Map([...baseState, ...extraCells.map(c => [c, 'initialized' as const] as const)])
            : baseState;
          arrivals.set(target.functionId, [...arrivals.get(target.functionId) ?? [], arrival]);
        }
      }
    }
    const next = new Map([...arrivals].map(([id, paths]) => [id, new Map([...stableCells].flatMap(key =>
      paths.every(p => p.get(key) === 'initialized') ? [[key, 'initialized' as const]] : []))]));
    const signature = (value: typeof inherited) => JSON.stringify([...value].map(([id, state]) => [id, [...state].sort()]).sort());
    if (signature(next) === signature(inherited)) break;
    inherited = next;
    if (round === functions.length + 1) for (const fn of functions)
      initializations.set(fn.functionId, analyzeInitialization(fn, environments.get(fn.functionId)!));
  }
  const plans = new Map<string, FunctionBindingFacts>();
  for (const fn of functions) {
    const environment = environments.get(fn.functionId)!;
    const initialization = initializations.get(fn.functionId)!;
    const reads = new Map<string, RecoveredExpressionV1>(), writes = new Map<string, SemanticCell>();
    const elidedLexicalStores = new Set<string>();
    const declarations = new Map<string, readonly SemanticCell[]>();
    const bridges = new Map<string, readonly SemanticCell[]>();
    const dominance = new Map(analyzeFunction(fn).blocks.map(b => [b.blockId, new Set(b.dominatorBlockIds)]));
    const initializedGuards = new Set<string>(), removedPops = new Set<string>();
    for (const site of environment.sites) {
      const declared = safeCells.filter(cell => cell.siteId === site.siteId);
      if (declared.length) { bridges.set(site.operationId, declared); declarations.set(site.operationId, declared.filter(cell => !cell.module)); }
    }
    for (const access of environment.accesses) {
      if (!access.siteId) continue;
      const key = cellKey(access.siteId, access.slot), constant = constants.get(key), binding = byCell.get(key);
      if (binding && !binding.module && binding.ownerFunctionId === fn.functionId) {
        const site = sites.get(binding.siteId)!, op = fn.operations.find(o => o.operationId === access.operationId)!;
        const block = fn.blocks.find(b => b.blockId === site.blockId)!;
        if (!dominance.get(op.blockId)?.has(site.blockId) || op.blockId === site.blockId &&
            block.operationIds.indexOf(op.operationId) < block.operationIds.indexOf(site.operationId)) continue;
      }
      if (access.kind === "load") {
        if (constant) reads.set(access.operationId, constant);
        else if (binding) reads.set(access.operationId, { kind: "identifier", name: binding.name,
          bindingId: binding.bindingId, cellId: binding.cellId });
      } else if (constant) {
        elidedLexicalStores.add(access.operationId);
      } else if (binding) writes.set(access.operationId, binding);
    }
    const definitions = new Map(fn.operations.flatMap(op => op.resultValueIds.map(id => [id, op] as const)));
    const source = (id: string, seen = new Set<string>()): SirOperation | undefined => {
      if (seen.has(id)) return;
      const op = definitions.get(id);
      return op?.kind === "Core.Move" && op.operandValueIds[0] ?
        source(op.operandValueIds[0], new Set([...seen, id])) : op;
    };
    const elidedChecks = new Map<string, string[]>();
    for (const op of fn.operations) {
      const imported = imports.reads.get(op.operationId);
      if (imported) reads.set(op.operationId, imported);
      if (imports.removedGuards.has(op.operationId)) initializedGuards.add(op.operationId);
      if (op.kind === "Guard.DefinedLexical") {
        const input = op.operandValueIds[op.operandRoles.indexOf("value")];
        const load = input === undefined ? undefined : source(input);
        const replacement = load && reads.get(load.operationId);
        if (replacement && (["string-literal", "numeric-literal", "boolean-literal", "undefined", "null-literal"].includes(replacement.kind) ||
          replacement.kind === 'identifier' && (!replacement.cellId && replacement.bindingId?.startsWith('import:') ||
          initialization.loads.get(load!.operationId) === "initialized"))) initializedGuards.add(op.operationId);
        else if (load?.kind === "Binding.LexicalLoad")
          diagnostics.push({ functionId: fn.functionId, operationId: op.operationId, code: "INITIALIZATION_PROOF_MISSING" });
      }
      if (op.kind === "Binding.LazyModuleLoad" && (!options.readable || imported?.kind !== "identifier"))
        diagnostics.push({ functionId: fn.functionId, operationId: op.operationId, code: "LAZY_MODULE_READ_RETAINED" });
      if (['Binding.ExternalModuleLoad','Binding.LazyModuleLoad','Binding.ModuleNamespace'].includes(op.kind) && !imports.reads.has(op.operationId))
        diagnostics.push({ functionId: fn.functionId, operationId: op.operationId, code: 'IMPORT_BINDING_UNRESOLVED' });
    }
    for (const guard of fn.operations.filter(op => op.kind === 'Guard.DefinedLexical' && initializedGuards.has(op.operationId))) {
      const input = guard.operandValueIds[guard.operandRoles.indexOf('value')];
      const load = input && source(input);
      if (load) elidedChecks.set(load.operationId, [...elidedChecks.get(load.operationId) ?? [], guard.operationId]);
    }
    plans.set(fn.functionId, { protocol: protocols.get(fn.functionId)!, functionId: fn.functionId, graphRevision: fn.graphRevision, environment, initialization,
      reads, writes, declarations, removedPops, initializedGuards, bridges,
      elidedChecks, elidedLexicalStores });
  }
  return { engine: BINDING_ENGINE, functions: plans, cells: safeCells, imports,
    diagnostics: [...diagnostics, ...[...environments.values()].flatMap(facts =>
      facts.diagnostics.map(item => ({ functionId: facts.functionId, ...item })))] };
}

function constantStoredValue(fn: SirFunction, store: SirOperation): RecoveredExpressionV1 | undefined {
  const definitions = new Map(fn.operations.flatMap(op => op.resultValueIds.map(id => [id, op] as const)));
  const visit = (id: string, seen = new Set<string>()): RecoveredExpressionV1 | undefined => {
    if (seen.has(id)) return;
    const op = definitions.get(id);
    if (!op) return;
    if (op.kind === "Core.Move") return visit(op.operandValueIds[0]!, new Set([...seen, id]));
    if (!["Literal.String", "Literal.Integer", "Literal.Float", "Literal.Undefined", "Literal.Null",
      "Literal.Boolean", "Literal.NaN", "Literal.Infinity"].includes(op.kind)) return;
    const expression = recoverOperationExpressionV1(op, () => { throw new Error("Literal unexpectedly depends on a value"); });
    return ["string-literal", "numeric-literal", "boolean-literal", "undefined", "null-literal"].includes(expression.kind) ?
      expression : undefined;
  };
  const value = store.operandValueIds[store.operandRoles.indexOf("value")];
  return value === undefined ? undefined : visit(value);
}
