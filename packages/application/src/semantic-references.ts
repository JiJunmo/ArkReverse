import { analyzeEnvironments, analyzeFunction, type SirFunction, type SirOperation, type SirReferenceGraph } from '@arkreverse/sir';
import { valueSourceResolver } from '@arkreverse/recover';
import { createModuleExportResolver, createModuleRequestResolver } from '@arkreverse/source';
import type { ReferenceCertainty, ReferenceRelation } from '@arkreverse/index';
import type { BaselineCatalogInput, BaselineCatalogUnit } from './baseline-indexer.js';

export interface SemanticReference {
  readonly targetKey: string | null;
  readonly targetText: string;
  readonly relation: ReferenceRelation;
  readonly certainty: ReferenceCertainty;
  readonly pc: number;
}
type Value = { kind: 'function' | 'class' | 'instance' | 'prototype' | 'namespace' | 'module'; key: string; exact: boolean };
type State = { values: readonly Value[]; complete: boolean };
const unknown: State = { values: [], complete: false };
const operand = (op: SirOperation, role: string) => op.operandValueIds[op.operandRoles.indexOf(role)];
const payloadKey = (op: SirOperation) => op.payload.values.find(value => value.kind === 'function')?.rawEntityKey;
const nameOf = (op: SirOperation) => op.payload.values.find(value => value.kind === 'string')?.displayText;
const slot = (op: SirOperation) => Number(op.immediates.find(value => value.index === 0)?.value ?? -1);
const merge = (states: readonly State[]): State => {
  const values = new Map<string, Value>();
  for (const state of states) for (const value of state.values) {
    const id = JSON.stringify([value.kind, value.key]), previous = values.get(id);
    values.set(id, previous ? { ...value, exact: value.exact && previous.exact } : value);
  }
  return { complete: states.length > 0 && states.every(state => state.complete), values: [...values.values()] };
};

/** Value-to-entity references over transient SSA, independent of rendered JavaScript.
 * Function creation is not invocation. Unknown calls are retained as text-only sites.
 * Only compact namespace member summaries survive an individual function's analysis. */
export function createSemanticReferenceAnalyzer(catalog: BaselineCatalogInput,
  load: (key: string) => Promise<SirReferenceGraph>) {
  const entries = catalog.units.flatMap(unit => [...unit.functions, ...unit.internalFunctions,
    ...unit.classes.flatMap(cls => [cls.constructor, ...cls.methods])].map(fn => ({ fn, unit })));
  const units = new Map(entries.map(({ fn, unit }) => [fn.entityKey, unit]));
  const functions = new Map(entries.map(({ fn }) => [fn.entityKey, fn]));
  const classes = new Map(catalog.units.flatMap(unit => unit.classes.map(cls => [cls.constructor.entityKey, cls] as const)));
  const classKeys = new Map([...classes].map(([key, cls]) => [cls.classUnitKey, key]));
  const owners = new Map([...classes].flatMap(([key, cls]) => [cls.constructor, ...cls.methods].map(fn => [fn.entityKey, key] as const)));
  const exports = createModuleExportResolver(catalog.units);
  const requests = createModuleRequestResolver(catalog.units.flatMap(unit => unit.moduleName ? [unit.moduleName] : []));
  const namespaceMembers = new Map<string, Promise<ReadonlyMap<string, State>>>();
  const valueFor = (key: string, exact: boolean): Value => ({ key, exact,
    kind: classes.has(key) ? 'class' : functions.get(key)?.originalName?.startsWith('#&#') ? 'namespace' : 'function' });
  const exportValue = (module: string, name: string): State => {
    const targets = exports(module, name);
    return { values: targets.map(target => valueFor(target.entityKey, target.certainty === 'exact')),
      complete: targets.length > 0 };
  };
  const method = (value: Value, name: string): State => {
    let key: string | undefined = value.key;
    const seen = new Set<string>();
    while (key && !seen.has(key)) {
      seen.add(key); const cls = classes.get(key); if (!cls) break;
      const matches = cls.methods.filter(fn => fn.displayName === name &&
        (value.kind === 'class' ? fn.staticMember || fn.memberKind === 'static-method' : !fn.staticMember && fn.memberKind !== 'static-method') &&
        fn.memberKind !== 'getter' && fn.memberKind !== 'setter');
      if (matches.length) return { values: matches.map(fn => ({ kind: 'function', key: fn.entityKey, exact: false })), complete: true };
      key = cls.baseClass?.targetClassUnitKey ? classKeys.get(cls.baseClass.targetClassUnitKey) : undefined;
    }
    return unknown;
  };
  const members = (key: string): Promise<ReadonlyMap<string, State>> => {
    let pending = namespaceMembers.get(key);
    if (!pending) {
      pending = (async () => {
        const program = await load(key), fn = program.functions[0];
        const unit = units.get(key); if (!fn || !unit) return new Map<string, State>();
        const resolver = createResolver(fn, unit, true), result = new Map<string, State>();
        for (const op of fn.operations) {
          if (!['Dyn.Stobjbyname', 'Dyn.Stownbyname', 'Dyn.DefinePropertyByName'].includes(op.kind)) continue;
          const name = nameOf(op); if (!name) continue;
          const receiver = await resolver.value(operand(op, 'receiver'));
          if (!receiver.values.some(value => value.kind === 'namespace' && value.key === key)) continue;
          const state = await resolver.value(operand(op, 'value'));
          result.set(name, result.has(name) ? merge([result.get(name)!, state]) : state);
        }
        return result;
      })();
      namespaceMembers.set(key, pending);
    }
    return pending;
  };
  function createResolver(fn: SirFunction, unit: BaselineCatalogUnit, summary = false) {
    const definitions = new Map(fn.operations.flatMap(op => op.resultValueIds.map(id => [id, op] as const)));
    const roots = valueSourceResolver(fn, new Set(fn.operations.map(op => op.kind)));
    const cache = new Map<string, State>(), active = new Set<string>();
    let lexical: Map<string, SirOperation> | undefined;
    const localStores = () => {
      if (lexical) return lexical;
      lexical = new Map();
      const env = analyzeEnvironments(fn), operations = new Map(fn.operations.map(op => [op.operationId, op]));
      const stores = new Map<string, SirOperation[]>();
      for (const access of env.accesses) if (access.siteId && access.kind === 'store') {
        const id = `${access.siteId}:${access.slot}`;
        stores.set(id, [...stores.get(id) ?? [], operations.get(access.operationId)!]);
      }
      const dom = new Map(analyzeFunction(fn).blocks.map(block => [block.blockId, new Set(block.dominatorBlockIds)]));
      for (const access of env.accesses) if (access.siteId && access.kind === 'load') {
        const entries = stores.get(`${access.siteId}:${access.slot}`), read = operations.get(access.operationId)!;
        const write = entries?.length === 1 ? entries[0] : undefined;
        if (write && (write.blockId === read.blockId ? write.order < read.order : dom.get(read.blockId)?.has(write.blockId)))
          lexical.set(read.operationId, write);
      }
      return lexical;
    };
    const keyOf = async (op: SirOperation): Promise<string | undefined> => {
      if (op.kind.endsWith('byname') || op.kind === 'Dyn.DefinePropertyByName') return nameOf(op);
      const key = operand(op, 'key'), root = key === undefined ? undefined : definitions.get(key);
      return root?.kind === 'Literal.String' ? nameOf(root) : undefined;
    };
    const property = async (receiver: State, name: string): Promise<State> => {
      const states: State[] = [];
      for (const value of receiver.values) states.push(await (async (): Promise<State> => {
      if (value.kind === 'module') return exportValue(value.key, name);
      if (value.kind === 'class' && name === 'prototype') return { values: [{ ...value, kind: 'prototype' as const }], complete: receiver.complete };
      if (['class', 'instance', 'prototype'].includes(value.kind)) return method(value, name);
      if (value.kind === 'namespace' && !summary) {
        const state = (await members(value.key)).get(name) ?? unknown;
        return { ...state, values: state.values.map(value => ({ ...value, exact: false })) };
      }
      return unknown;
      })());
      const result = merge(states);
      return { ...result, complete: receiver.complete && result.complete };
    };
    const evaluate = async (op: SirOperation): Promise<State> => {
      const cached = cache.get(op.operationId); if (cached) return cached;
      if (active.has(op.operationId)) return unknown;
      active.add(op.operationId);
      let state: State = unknown;
      const key = payloadKey(op);
      if (['Definition.Function', 'Definition.Method', 'Definition.Class'].includes(op.kind) && key)
        state = { values: [valueFor(key, true)], complete: true };
      else if (op.kind === 'Core.Parameter') {
        const index = fn.parameterValueIds.indexOf(op.resultValueIds[0]!);
        const ownKey = fn.rawFunctionEntityKey!, owner = owners.get(ownKey);
        if (index === 0) state = { values: [{ kind: 'function', key: ownKey, exact: true }], complete: true };
        else if (index === 2 && owner) state = { values: [{ key: owner, exact: false,
          kind: functions.get(ownKey)?.staticMember || functions.get(ownKey)?.memberKind === 'static-method' ? 'class' : 'instance' }], complete: true };
        else if (index === 3 && functions.get(ownKey)?.originalName?.startsWith('#&#'))
          state = { values: [{ kind: 'namespace', key: ownKey, exact: false }], complete: true };
      } else if (['Binding.ExternalModuleLoad', 'Binding.LazyModuleLoad'].includes(op.kind)) {
        const binding = unit.imports.find(item => item.kind !== 'namespace' && item.recordIndex === slot(op));
        const module = binding && (binding.resolvedModuleName ?? requests(unit.moduleName ?? '', binding.moduleRequest));
        if (binding && module) state = exportValue(module, binding.importedName);
      } else if (op.kind === 'Binding.LocalModuleLoad') {
        state = merge(unit.exports.filter(item => item.kind === 'local' && item.localCellIndex === slot(op))
          .map(item => exportValue(unit.moduleName ?? '', item.exportedName)));
      } else if (op.kind === 'Binding.ModuleNamespace') {
        const request = unit.moduleRequests?.[slot(op)], module = request && requests(unit.moduleName ?? '', request);
        if (module) state = { values: [{ kind: 'module', key: module, exact: true }], complete: true };
      } else if (op.kind === 'Guard.DefinedLexical') state = await value(operand(op, 'value'));
      else if (op.kind === 'Binding.LexicalLoad') {
        const write = localStores().get(op.operationId); if (write) state = await value(operand(write, 'value'));
      } else if (['Dyn.Ldobjbyname', 'Dyn.Ldobjbyvalue'].includes(op.kind)) {
        const name = await keyOf(op);
        if (name !== undefined) state = await property(await value(operand(op, 'receiver')), name);
      } else if (['Dyn.Newobjrange', 'Dyn.Newobjapply'].includes(op.kind)) {
        const constructor = await value(operand(op, 'constructor'));
        state = { values: constructor.values.filter(value => value.kind === 'class').map(value => ({ ...value, kind: 'instance' as const })), complete: constructor.complete };
      } else if (['Dyn.Ldsuperbyname', 'Dyn.Ldsuperbyvalue'].includes(op.kind)) {
        const owner = owners.get(fn.rawFunctionEntityKey!), cls = owner && classes.get(owner);
        const parent = cls && cls.baseClass?.targetClassUnitKey && classKeys.get(cls.baseClass.targetClassUnitKey);
        const name = await keyOf(op);
        if (parent && name) state = method({ key: parent, kind: functions.get(fn.rawFunctionEntityKey!)?.staticMember ? 'class' : 'instance', exact: false }, name);
      }
      active.delete(op.operationId); cache.set(op.operationId, state); return state;
    };
    const value = async (id: string | undefined): Promise<State> => {
      if (!id) return unknown;
      const origin = roots(id), states: State[] = [];
      for (const op of origin.reads) states.push(await evaluate(op));
      const result = merge(states);
      return { ...result, complete: origin.complete && result.complete };
    };
    return { value, keyOf };
  }
  return async (program: SirReferenceGraph, unit: BaselineCatalogUnit): Promise<readonly SemanticReference[]> => {
    const references: SemanticReference[] = [], origins = new Map(program.originSets.map(origin => [origin.originSetId, origin]));
    for (const fn of program.functions) {
      const resolver = createResolver(fn, unit);
      for (const op of fn.operations) {
        const range = op.originSetIds.flatMap(id => origins.get(id)?.pcRanges ?? [])[0];
        if (!range) continue;
        const pc = Number(range.startPc); if (!Number.isSafeInteger(pc) || pc < 0) throw new Error('Invalid semantic reference PC');
        const construct = ['Dyn.Newobjrange', 'Dyn.Newobjapply'].includes(op.kind);
        const call = /^Dyn\.(Call(?:arg|args|this|range)|Apply)/.test(op.kind);
        const read = ['Binding.ExternalModuleLoad', 'Binding.LazyModuleLoad', 'Binding.LocalModuleLoad', 'Dyn.Ldobjbyname', 'Dyn.Ldobjbyvalue'].includes(op.kind);
        if (!construct && !call && !read) continue;
        const state = await resolver.value(construct ? operand(op, 'constructor') : call ? operand(op, 'callee') : op.resultValueIds[0]);
        const targets = state.values.filter(value => read || ['function', 'class', 'namespace'].includes(value.kind));
        for (const target of targets) if (target.kind !== 'module') references.push({ targetKey: target.key, targetText: '',
          relation: construct ? 'construct' : call ? 'call' : 'read', pc,
          certainty: target.exact && state.complete && targets.length === 1 ? 'exact' : 'candidate' });
        if ((construct || call) && (!state.complete || !targets.length)) references.push({ targetKey: null,
          targetText: `unresolved:${op.kind}`, relation: construct ? 'construct' : 'call', certainty: 'unresolved', pc });
      }
    }
    return references;
  };
}
