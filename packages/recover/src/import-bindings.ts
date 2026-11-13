import { canonicalHash, type SirFunction, type SirOperation, type SirProgramV1 } from '@arkreverse/sir';
import type { RecoveryContextV1 } from './context.js';
import type { RecoveredExpressionV1 } from './model.js';

export interface ImportBinding {
  readonly bindingId: string;
  readonly owner: string;
  readonly slot: number;
  readonly localName: string;
  readonly name: string;
  readonly importedName: string;
  readonly request: string;
  readonly kind: 'regular' | 'namespace';
  readonly native: boolean;
  readonly declaration: 'eager' | 'lazy' | 'unobserved';
  readonly descriptorName?: string;
}
export interface ImportReadEvent {
  readonly functionId: string;
  readonly operationId: string;
  readonly bindingId: string;
  readonly lazy: boolean;
  readonly representation: 'native' | 'deferred';
  readonly checkOperationId: string | null;
  readonly checkOperationIds: readonly string[];
  readonly fusedCheck: boolean;
  readonly reason: 'native-binding' | 'lazy-read' | 'guard-order-retained';
}
export interface ImportBindingFacts {
  readonly bindings: readonly ImportBinding[];
  readonly reads: ReadonlyMap<string, RecoveredExpressionV1>;
  readonly removedGuards: ReadonlySet<string>;
  readonly events: readonly ImportReadEvent[];
}
const identifier = (name: string) => /^[$_\p{ID_Start}][$\u200c\u200d_\p{ID_Continue}]*$/u.test(name) &&
  !/^(?:__ark_|arg\d+$|tmp\d+$|phi\d+$)/.test(name) &&
  !new Set(['this','super','let','const','var','class','function','return','default','import','export','await','yield','eval','arguments','null','true','false','new','delete','typeof','void','if','else','try','catch','finally','throw','while','for','do','switch','case','break','continue','in','instanceof','with','debugger','enum','implements','interface','package','private','protected','public','static']).has(name);
const slot = (op: SirOperation) => Number(op.immediates.find(i => i.index === 0)?.value ?? -1);

/** Bind imports before target syntax exists. Every read stays an event; descriptors
 * do not load a module, and deferred reads are never memoized here. */
export function recoverImportBindings(programs: readonly SirProgramV1[], context: RecoveryContextV1,
  reserved: ReadonlySet<string>): ImportBindingFacts {
  const functions = programs.flatMap(p => p.functions);
  const owners = new Set(functions.map(fn => fn.moduleName));
  const reads = new Map<string, RecoveredExpressionV1>(), removedGuards = new Set<string>();
  const bindings: ImportBinding[] = [], events: ImportReadEvent[] = [];
  const used = new Set(reserved);
  const unique = (preferred: string) => { let name = preferred, index = 2; while (used.has(name)) name = preferred + '_' + index++; used.add(name); return name; };
  const guards = new Map<string, { guard: SirOperation; safe: boolean }>();
  const guardsByRead = new Map<string, SirOperation[]>();
  for (const fn of functions) {
    const operations = new Map(fn.operations.map(op => [op.operationId, op]));
    const defs = new Map(fn.operations.flatMap(op => op.resultValueIds.map(id => [id, op] as const)));
    const roots = (id: string, seen = new Set<string>()): { reads: Set<SirOperation>; complete: boolean } => {
      if (seen.has(id)) return { reads: new Set(), complete: false };
      const op = defs.get(id), next = new Set(seen).add(id);
      if (op && ['Core.Move','Core.Phi','Core.CatchPhi'].includes(op.kind)) {
        const inputs = op.operandValueIds.map(value => roots(value, next));
        return { reads: new Set(inputs.flatMap(input => [...input.reads])),
          complete: inputs.length > 0 && inputs.every(input => input.complete) };
      }
      const imported = op && ['Binding.ExternalModuleLoad','Binding.LazyModuleLoad'].includes(op.kind);
      return { reads: new Set(imported ? [op] : []), complete: !!imported };
    };
    for (const guard of fn.operations.filter(op => op.kind === 'Guard.DefinedLexical')) {
      const inputs = roots(guard.operandValueIds[guard.operandRoles.indexOf('value')]!);
      for (const read of inputs.reads) {
        guardsByRead.set(read.operationId, [...guardsByRead.get(read.operationId) ?? [], guard]);
        const safe = inputs.complete && inputs.reads.size === 1 && canAdvanceImportCheck(fn, read, guard, operations);
        if (!guards.has(read.operationId) || safe) guards.set(read.operationId, { guard, safe });
      }
    }
  }
  for (const module of context.modules.filter(module => owners.has(module.moduleName))) for (const item of module.imports) {
    if (!identifier(item.localName) || !item.moduleRequest) continue;
    const sites = functions.filter(fn => fn.moduleName === module.moduleName).flatMap(fn => fn.operations.filter(op =>
      item.kind === 'regular' ? ['Binding.ExternalModuleLoad','Binding.LazyModuleLoad'].includes(op.kind) && slot(op) === item.recordIndex :
        op.kind === 'Binding.ModuleNamespace' && module.moduleRequests?.[slot(op)] === item.moduleRequest).map(op => ({ fn, op })));
    const hasLazy = sites.some(s => s.op.kind === 'Binding.LazyModuleLoad');
    const declaration = item.kind === 'namespace' || sites.length && !hasLazy ? 'eager' : hasLazy ? 'lazy' : 'unobserved';
    const native = declaration === 'eager';
    // A deferred descriptor is deliberately distinct from the imported value.
    const name = unique(native ? item.localName : '__ark_import_' + item.localName);
    const descriptorName = native && sites.some(s => item.kind !== 'namespace' && !guards.get(s.op.operationId)?.safe) ? unique('__ark_import_' + item.localName) : undefined;
    const binding: ImportBinding = { bindingId: 'import:' + canonicalHash({ artifactId: context.artifactId,
      owner: module.moduleName, kind: item.kind, slot: item.recordIndex }), owner: module.moduleName,
      slot: item.recordIndex, localName: item.localName, name, importedName: item.importedName,
      request: item.moduleRequest, kind: item.kind, native, declaration, ...(descriptorName ? { descriptorName } : {}) };
    bindings.push(binding);
    for (const { fn, op } of sites) {
      const checked = guards.get(op.operationId), fused = checked?.safe === true;
      const nativeRead = native && (item.kind === 'namespace' || fused);
      const checkName = checked?.guard.payload.values.find(v => v.kind === 'string')?.displayText ?? null;
      reads.set(op.operationId, nativeRead ? { kind: 'identifier', name, bindingId: binding.bindingId } : {
        kind: 'intrinsic-import-read', intrinsic: 'module-runtime', bindingName: descriptorName ?? name, lazy: op.kind === 'Binding.LazyModuleLoad',
        ...(fused ? { checkName } : {}),
      });
      if (fused) removedGuards.add(checked!.guard.operationId);
      events.push({ functionId: fn.functionId, operationId: op.operationId, bindingId: binding.bindingId,
        lazy: op.kind === 'Binding.LazyModuleLoad', representation: nativeRead ? 'native' : 'deferred',
        checkOperationId: checked?.guard.operationId ?? null, checkOperationIds: [...new Set((guardsByRead.get(op.operationId) ?? []).map(g => g.operationId))], fusedCheck: !nativeRead && fused,
        reason: nativeRead ? 'native-binding' : op.kind === 'Binding.LazyModuleLoad' ? 'lazy-read' : 'guard-order-retained' });
    }
  }
  return { bindings, reads, removedGuards, events };
}

/** Move only the initialization check to its read. Every normal path must reach
 * that same check without an observable operation, changed protection or cycle.
 * Values still materialize at their original read; this never reloads a snapshot. */
function canAdvanceImportCheck(fn: SirFunction, read: SirOperation, guard: SirOperation,
  operations: ReadonlyMap<string, SirOperation>): boolean {
  const blocks = new Map(fn.blocks.map(block => [block.blockId, block]));
  const outgoing = new Map(fn.blocks.map(block => [block.blockId, [] as SirFunction['edges'][number][]]));
  const predecessors = new Map(fn.blocks.map(block => [block.blockId, new Set<string>()]));
  for (const edge of fn.edges) {
    outgoing.get(edge.fromBlockId)?.push(edge);
    if (edge.kind !== 'exception') predecessors.get(edge.toBlockId)?.add(edge.fromBlockId);
  }
  const protection = (blockId: string) => fn.exceptionRegions?.length ?
    fn.exceptionRegions.filter(region => region.protectedBlockIds.includes(blockId)).map(region => region.handlerBlockId).join('\0') :
    (outgoing.get(blockId) ?? []).filter(edge => edge.kind === 'exception').map(edge => edge.toBlockId).join('\0');
  if (protection(read.blockId) !== protection(guard.blockId)) return false;
  const pure = (op: SirOperation): boolean => op.semanticStatus === 'lowered' &&
    !op.effects.mayThrow && !op.effects.mayInvokeUserCode && !op.effects.maySuspend &&
    !op.effects.allocatesIdentity && !op.effects.reads.length && !op.effects.writes.length &&
    (!op.effects.orderBarrier || ['Control.Jump','Control.If'].includes(op.kind));
  const scan = (id: string, start = 0): 'guard' | 'pure' | 'barrier' => {
    const block = blocks.get(id); if (!block) return 'barrier';
    for (const operationId of block.operationIds.slice(start)) {
      if (operationId === guard.operationId) return 'guard';
      const op = operations.get(operationId);
      if (!op || !pure(op) || ['Control.Return','Control.ReturnUndefined','Control.Throw'].includes(op.kind)) return 'barrier';
    }
    return 'pure';
  };
  const states = new Map(fn.blocks.map(block => [block.blockId, scan(block.blockId)]));
  const reaches = new Set([...states].filter(([, state]) => state === 'guard').map(([id]) => id));
  const queue = [...reaches];
  const continuesToCheck = (id: string): boolean => {
    const edges = (outgoing.get(id) ?? []).filter(edge => edge.kind !== 'exception');
    return edges.length > 0 && edges.every(edge => edge.kind !== 'resume' && reaches.has(edge.toBlockId));
  };
  // A backward must-reach fixed point excludes cycles and paths returning before
  // the guard. No recursive path walk or source-shape template is needed.
  for (let index = 0; index < queue.length; index++) for (const id of predecessors.get(queue[index]!) ?? []) {
    if (!reaches.has(id) && states.get(id) === 'pure' && continuesToCheck(id)) { reaches.add(id); queue.push(id); }
  }
  const block = blocks.get(read.blockId), at = block?.operationIds.indexOf(read.operationId) ?? -1;
  if (at < 0) return false;
  const tail = scan(read.blockId, at + 1);
  return tail === 'guard' || tail === 'pure' && continuesToCheck(read.blockId);
}
