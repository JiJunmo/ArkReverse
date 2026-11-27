import {
  analyzeEnvironments,
  analyzeFunction,
  mergeEnvironmentStacks,
  type EnvironmentFacts,
  type EnvironmentStack,
  type SirFunction,
  type SirOperation,
  type SirOriginSet,
  type SirReferenceGraph,
} from '@arkreverse/sir';
import {
  analyzeAsyncProtocol,
  createCreationTargetResolver,
  valueSourceResolver,
  type RecoveryContextV1,
} from '@arkreverse/recover';
import { createModuleExportResolver, createModuleRequestResolver } from '@arkreverse/source';
import type { ReferenceCertainty, ReferenceRelation } from '@arkreverse/index';
import type { BaselineCatalogFunction, BaselineCatalogInput, BaselineCatalogUnit } from './baseline-indexer.js';

export interface SemanticReference {
  readonly targetKey: string | null;
  readonly targetText: string;
  readonly relation: ReferenceRelation;
  readonly certainty: ReferenceCertainty;
  readonly pc: number;
}

export interface SemanticUnitFunctionInput {
  readonly functionKey: string;
  readonly graph: SirReferenceGraph;
}

export interface SemanticAnalyzerOptions {
  readonly recoveryContext?: RecoveryContextV1;
  /** Maximum catalog candidates for emitting `certainty: 'unresolved'` member-name fallback edges (0 disables). */
  readonly maxUnresolvedMemberCandidates?: number;
}

export interface SemanticReferenceAnalyzer {
  (program: SirReferenceGraph, unit: BaselineCatalogUnit): Promise<readonly SemanticReference[]>;
  readonly analyzeUnit: (
    inputs: readonly SemanticUnitFunctionInput[],
    unit: BaselineCatalogUnit,
  ) => Promise<{
    readonly referencesByFunction: ReadonlyMap<string, readonly SemanticReference[]>;
    readonly closureParents: ReadonlyMap<string, string>;
  }>;
}

type ValueKind = 'function' | 'class' | 'instance' | 'prototype' | 'namespace' | 'module' | 'object-literal';
type Value = { kind: ValueKind; key: string; exact: boolean };
type State = { values: readonly Value[]; complete: boolean };

const unknown: State = { values: [], complete: false };
const GENERIC_MEMBER_NAMES = new Set([
  'constructor', 'toString', 'valueOf', 'toLocaleString', 'hasOwnProperty',
  'then', 'catch', 'finally', 'next', 'return', 'throw',
  'get', 'set', 'has', 'add', 'delete', 'clear', 'keys', 'values', 'entries', 'forEach',
  'push', 'pop', 'shift', 'unshift', 'slice', 'splice', 'map', 'filter', 'reduce', 'find', 'some', 'every', 'includes', 'indexOf', 'join',
  'split', 'replace', 'trim', 'match', 'test', 'exec', 'startsWith', 'endsWith',
  'call', 'apply', 'bind', 'log', 'info', 'warn', 'error', 'debug',
  'init', 'run', 'start', 'stop', 'open', 'close', 'build', 'render', 'update', 'reset', 'dispose', 'destroy',
  'aboutToAppear', 'aboutToDisappear', 'onPageShow', 'onPageHide', 'onBackPress', 'onCreate', 'onDestroy',
]);

const operand = (op: SirOperation, role: string) => op.operandValueIds[op.operandRoles.indexOf(role)];
const payloadKey = (op: SirOperation) => op.payload.values.find(value => value.kind === 'function')?.rawEntityKey;
const literalKey = (op: SirOperation) => op.payload.values.find(value => value.kind === 'literal-array')?.rawEntityKey;
const nameOf = (op: SirOperation) => op.payload.values.find(value => value.kind === 'string')?.displayText;
const slot = (op: SirOperation) => Number(op.immediates.find(value => value.index === 0)?.value ?? -1);
const isCreationOp = (op: SirOperation) =>
  op.kind === 'Definition.Function' ||
  op.kind === 'Definition.Method' ||
  op.kind === 'Definition.Class' ||
  op.kind === 'Definition.ObjectFromBuffer';

const merge = (states: readonly State[]): State => {
  const values = new Map<string, Value>();
  for (const state of states) {
    for (const value of state.values) {
      const id = `${value.kind}\0${value.key}`;
      const previous = values.get(id);
      values.set(id, previous ? { ...value, exact: value.exact && previous.exact } : value);
    }
  }
  return { complete: states.length > 0 && states.every(state => state.complete), values: [...values.values()] };
};

const asCandidate = (state: State): State =>
  state.values.every(v => !v.exact)
    ? state
    : { complete: state.complete, values: state.values.map(v => ({ ...v, exact: false })) };

/**
 * Value-to-entity references over SourceUnit SSA + cross-function lexical environments + async suspension/resume.
 * Function creation is not direct invocation, while passing function values into call/construct arguments
 * records candidate callback edges so closure call chains remain connected end-to-end.
 */
export function createSemanticReferenceAnalyzer(
  catalog: BaselineCatalogInput,
  load: (key: string) => Promise<SirReferenceGraph>,
  options: SemanticAnalyzerOptions = {},
): SemanticReferenceAnalyzer {
  const entries = catalog.units.flatMap(unit =>
    [...unit.functions, ...unit.internalFunctions, ...unit.classes.flatMap(cls => [cls.constructor, ...cls.methods])].map(fn => ({
      fn,
      unit,
    })),
  );
  const units = new Map(entries.map(({ fn, unit }) => [fn.entityKey, unit]));
  const functions = new Map(entries.map(({ fn }) => [fn.entityKey, fn]));
  const classes = new Map(catalog.units.flatMap(unit => unit.classes.map(cls => [cls.constructor.entityKey, cls] as const)));
  const classKeys = new Map([...classes].map(([key, cls]) => [cls.classUnitKey, key]));
  const owners = new Map([...classes].flatMap(([key, cls]) => [cls.constructor, ...cls.methods].map(fn => [fn.entityKey, key] as const)));
  const exports = createModuleExportResolver(catalog.units);
  const requests = createModuleRequestResolver(catalog.units.flatMap(unit => (unit.moduleName ? [unit.moduleName] : [])));
  const namespaceMembers = new Map<string, Promise<ReadonlyMap<string, State>>>();
  const recoveryLiterals = new Map((options.recoveryContext?.literalArrays ?? []).map(item => [item.rawEntityKey, item]));
  const contextCreationTargets = options.recoveryContext ? createCreationTargetResolver(options.recoveryContext) : undefined;
  const maxUnresolvedCandidates = options.maxUnresolvedMemberCandidates ?? 0;

  const methodsByName = new Map<string, BaselineCatalogFunction[]>();
  if (maxUnresolvedCandidates > 0) {
    for (const unit of catalog.units) {
      for (const cls of unit.classes) {
        for (const fn of cls.methods) {
          if (fn.memberKind === 'getter' || fn.memberKind === 'setter' || GENERIC_MEMBER_NAMES.has(fn.displayName)) continue;
          const bucket = methodsByName.get(fn.displayName);
          if (bucket) bucket.push(fn);
          else methodsByName.set(fn.displayName, [fn]);
        }
      }
    }
  }

  const creationTargets = (op: SirOperation): readonly string[] => {
    const keys: string[] = [];
    if (contextCreationTargets) keys.push(...contextCreationTargets(op));
    for (const val of op.payload.values) {
      if (val.kind === 'function' && val.rawEntityKey) keys.push(val.rawEntityKey);
    }
    if (op.kind === 'Definition.Class') {
      const ctorKey = payloadKey(op);
      const cls = ctorKey ? classes.get(ctorKey) : undefined;
      if (cls) {
        keys.push(cls.constructor.entityKey);
        for (const m of cls.methods) keys.push(m.entityKey);
      }
    } else if (op.kind === 'Definition.ObjectFromBuffer') {
      const litKey = literalKey(op);
      const lit = litKey ? recoveryLiterals.get(litKey) : undefined;
      if (lit?.status === 'decoded') {
        for (const prop of lit.objectProperties ?? []) {
          if (prop.kind === 'method' || prop.kind === 'getter' || prop.kind === 'setter') {
            keys.push(prop.rawFunctionEntityKey);
          }
        }
      }
    }
    return keys.length <= 1 ? keys : [...new Set(keys)];
  };

  const valueFor = (key: string, exact: boolean): Value => ({
    key,
    exact,
    kind: classes.has(key) ? 'class' : functions.get(key)?.originalName?.startsWith('#&#') ? 'namespace' : 'function',
  });

  const exportValue = (module: string, name: string): State => {
    const targets = exports(module, name);
    return {
      values: targets.map(target => valueFor(target.entityKey, target.certainty === 'exact')),
      complete: targets.length > 0,
    };
  };

  const method = (value: Value, name: string): State => {
    let key: string | undefined = value.key;
    const seen = new Set<string>();
    while (key && !seen.has(key)) {
      seen.add(key);
      const cls = classes.get(key);
      if (!cls) break;
      const matches = cls.methods.filter(
        fn =>
          fn.displayName === name &&
          (value.kind === 'class' ? fn.staticMember || fn.memberKind === 'static-method' : !fn.staticMember && fn.memberKind !== 'static-method') &&
          fn.memberKind !== 'getter' &&
          fn.memberKind !== 'setter',
      );
      if (matches.length) return { values: matches.map(fn => ({ kind: 'function', key: fn.entityKey, exact: false })), complete: true };
      key = cls.baseClass?.targetClassUnitKey ? classKeys.get(cls.baseClass.targetClassUnitKey) : undefined;
    }
    return unknown;
  };

  const objectBufferProperty = (litKey: string, name: string): State => {
    const lit = recoveryLiterals.get(litKey);
    if (!lit || lit.status !== 'decoded') return unknown;
    const values = (lit.objectProperties ?? []).flatMap(prop =>
      (prop.kind === 'method' || prop.kind === 'getter') && prop.name === name
        ? [{ kind: 'function' as const, key: prop.rawFunctionEntityKey, exact: false }]
        : [],
    );
    return values.length ? { values, complete: true } : unknown;
  };

  const objectBufferCallbackTargets = (litKey: string): readonly string[] => {
    const lit = recoveryLiterals.get(litKey);
    if (!lit || lit.status !== 'decoded') return [];
    return (lit.objectProperties ?? []).flatMap(prop =>
      prop.kind === 'method' || prop.kind === 'getter' || prop.kind === 'setter'
        ? [prop.rawFunctionEntityKey]
        : [],
    );
  };

  interface UnitAnalysisContext {
    readonly unit: BaselineCatalogUnit;
    readonly functionsByKey: ReadonlyMap<string, SirFunction>;
    readonly environments: ReadonlyMap<string, EnvironmentFacts>;
    readonly cellStores: ReadonlyMap<string, readonly { readonly fn: SirFunction; readonly op: SirOperation }[]>;
    readonly closureParents: ReadonlyMap<string, string>;
    readonly resolverFor: (fn: SirFunction, summary?: boolean) => FunctionResolver;
    readonly classField: (value: Value, name: string) => Promise<State>;
  }

  interface FunctionResolver {
    readonly value: (id: string | undefined) => Promise<State>;
    readonly keyOf: (op: SirOperation) => Promise<string | undefined>;
    readonly definitionOf: (id: string | undefined) => SirOperation | undefined;
  }

  const members = (key: string): Promise<ReadonlyMap<string, State>> => {
    let pending = namespaceMembers.get(key);
    if (!pending) {
      pending = (async () => {
        const program = await load(key);
        const fn = program.functions[0];
        const unit = units.get(key);
        if (!fn || !unit) return new Map<string, State>();
        const unitCtx = buildUnitContext([{ fn, origins: new Map() }], unit);
        const resolver = unitCtx.resolverFor(fn, true);
        const result = new Map<string, State>();
        for (const op of fn.operations) {
          if (!['Dyn.Stobjbyname', 'Dyn.Stownbyname', 'Dyn.DefinePropertyByName'].includes(op.kind)) continue;
          const name = nameOf(op);
          if (!name) continue;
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

  function buildUnitContext(
    items: readonly { readonly fn: SirFunction; readonly origins: ReadonlyMap<string, SirOriginSet> }[],
    unit: BaselineCatalogUnit,
  ): UnitAnalysisContext {
    const unitFns = items.map(item => item.fn);
    const functionsByKey = new Map<string, SirFunction>();
    const functionsById = new Map<string, SirFunction>();
    for (const fn of unitFns) {
      functionsById.set(fn.functionId, fn);
      if (fn.rawFunctionEntityKey) functionsByKey.set(fn.rawFunctionEntityKey, fn);
    }

    // Track creation edges inside this SourceUnit for environment stack propagation & closure ownership.
    const createdTargets = new Set<string>();
    const closureParents = new Map<string, string>();
    const internalKeys = new Set(unit.internalFunctions.map(f => f.entityKey));
    for (const fn of unitFns) {
      const ownerKey = fn.rawFunctionEntityKey;
      for (const op of fn.operations) {
        if (!isCreationOp(op)) continue;
        for (const targetKey of creationTargets(op)) {
          if (functionsByKey.has(targetKey)) createdTargets.add(targetKey);
          if (ownerKey && internalKeys.has(targetKey) && !closureParents.has(targetKey)) {
            closureParents.set(targetKey, ownerKey);
          }
        }
      }
    }

    // Resume maps preserve lexical environment stacks across async `await` (`Generator.Suspend` -> `Generator.Resume`).
    const resumesByFnId = new Map<string, ReadonlyMap<string, string>>();
    for (const fn of unitFns) {
      const protocol = analyzeAsyncProtocol(fn, true);
      const map = new Map(protocol.suspendOperationIdByResumeOperationId);
      if (fn.operations.some(op => op.kind === 'Generator.Resume' && !map.has(op.operationId))) {
        const opsById = new Map(fn.operations.map(op => [op.operationId, op]));
        for (const block of fn.blocks) {
          let lastSuspend: string | undefined;
          const preds = fn.edges.filter(e => e.toBlockId === block.blockId && e.kind !== 'exception');
          if (preds.length === 1) {
            const predBlock = fn.blocks.find(b => b.blockId === preds[0]!.fromBlockId);
            for (const opId of predBlock?.operationIds ?? []) {
              if (opsById.get(opId)?.kind === 'Generator.Suspend') lastSuspend = opId;
            }
          }
          for (const opId of block.operationIds) {
            const kind = opsById.get(opId)?.kind;
            if (kind === 'Generator.Suspend') lastSuspend = opId;
            else if (kind === 'Generator.Resume' && !map.has(opId) && lastSuspend) map.set(opId, lastSuspend);
          }
        }
      }
      resumesByFnId.set(fn.functionId, map);
    }

    const isModuleInitializer = (fn: SirFunction): boolean => {
      const key = fn.rawFunctionEntityKey;
      const meta = key ? functions.get(key) : undefined;
      const name = meta?.originalName ?? meta?.displayName ?? '';
      return name === '#*#' || name === 'func_main_0' || name.startsWith('func_main_');
    };

    const entryStacks = new Map<string, readonly EnvironmentStack[]>();
    for (const fn of unitFns) {
      if (isModuleInitializer(fn)) {
        entryStacks.set(fn.functionId, [[]]);
      } else if (!fn.rawFunctionEntityKey || !createdTargets.has(fn.rawFunctionEntityKey)) {
        entryStacks.set(fn.functionId, [null]);
      }
    }

    const environments = new Map<string, EnvironmentFacts>();
    const revisions = new Map<string, string>();
    let changed = true;
    let rounds = 0;
    const maxRounds = unitFns.length + 8;
    while (changed && rounds++ <= maxRounds) {
      changed = false;
      for (const fn of unitFns) {
        const entry = entryStacks.get(fn.functionId);
        if (!entry) continue;
        const serialized = JSON.stringify(entry);
        if (revisions.get(fn.functionId) === serialized) continue;
        revisions.set(fn.functionId, serialized);
        const facts = analyzeEnvironments(fn, entry, resumesByFnId.get(fn.functionId));
        environments.set(fn.functionId, facts);
        for (const op of fn.operations) {
          if (!isCreationOp(op)) continue;
          const captured = facts.atOperation.get(op.operationId);
          if (!captured) continue;
          for (const targetKey of creationTargets(op)) {
            const targetFn = functionsByKey.get(targetKey);
            if (!targetFn || targetFn.functionId === fn.functionId) continue;
            const before = entryStacks.get(targetFn.functionId) ?? [];
            const after = mergeEnvironmentStacks([...before, ...captured]);
            if (JSON.stringify(before) !== JSON.stringify(after)) {
              entryStacks.set(targetFn.functionId, after);
              changed = true;
            }
          }
        }
      }
    }
    for (const fn of unitFns) {
      if (!environments.has(fn.functionId)) {
        environments.set(fn.functionId, analyzeEnvironments(fn, [null], resumesByFnId.get(fn.functionId)));
      }
    }

    // Collect unit-wide lexical cell stores (`${siteId}:${slot}`).
    const cellStores = new Map<string, { readonly fn: SirFunction; readonly op: SirOperation }[]>();
    for (const fn of unitFns) {
      const env = environments.get(fn.functionId)!;
      if (!env.accesses.length) continue;
      const opsById = new Map(fn.operations.map(op => [op.operationId, op]));
      for (const access of env.accesses) {
        if (access.siteId && access.kind === 'store') {
          const op = opsById.get(access.operationId);
          if (!op) continue;
          const cellId = `${access.siteId}:${access.slot}`;
          const list = cellStores.get(cellId);
          if (list) list.push({ fn, op });
          else cellStores.set(cellId, [{ fn, op }]);
        }
      }
    }

    const resolvers = new Map<string, FunctionResolver>();
    const summaryResolvers = new Map<string, FunctionResolver>();
    const activeCells = new Set<string>();
    const domCache = new Map<string, ReadonlyMap<string, ReadonlySet<string>>>();
    const getDom = (fn: SirFunction) => {
      let dom = domCache.get(fn.functionId);
      if (!dom) {
        dom = new Map(analyzeFunction(fn).blocks.map(block => [block.blockId, new Set(block.dominatorBlockIds)]));
        domCache.set(fn.functionId, dom);
      }
      return dom;
    };

    // Lazy unit-local class field value summary (`this.field = ...` and `ClassName.field = ...`).
    let unitFieldWritesPromise: Promise<ReadonlyMap<string, State>> | undefined;
    const activeFieldLookups = new Set<string>();
    const getUnitFieldWrites = (): Promise<ReadonlyMap<string, State>> => {
      if (!unitFieldWritesPromise) {
        unitFieldWritesPromise = (async () => {
          const writes = new Map<string, State[]>();
          if (unit.classes.length === 0) return new Map<string, State>();
          for (const fn of unitFns) {
            const resolver = resolverFor(fn, true);
            for (const op of fn.operations) {
              if (!['Dyn.Stobjbyname', 'Dyn.Stownbyname', 'Dyn.DefinePropertyByName', 'Dyn.Stobjbyvalue'].includes(op.kind)) continue;
              const propName = await resolver.keyOf(op);
              if (!propName) continue;
              const recv = await resolver.value(operand(op, 'receiver'));
              const classReceivers = recv.values.filter(v => (v.kind === 'instance' || v.kind === 'class') && classes.has(v.key));
              if (!classReceivers.length) continue;
              const valState = asCandidate(await resolver.value(operand(op, 'value')));
              if (!valState.values.length) continue;
              for (const rv of classReceivers) {
                const fieldId = `${rv.kind}\0${rv.key}\0${propName}`;
                const list = writes.get(fieldId);
                if (list) list.push(valState);
                else writes.set(fieldId, [valState]);
              }
            }
          }
          return new Map([...writes].map(([k, states]) => [k, asCandidate(merge(states))]));
        })();
      }
      return unitFieldWritesPromise;
    };

    const classField = async (value: Value, name: string): Promise<State> => {
      if (value.kind !== 'instance' && value.kind !== 'class') return unknown;
      const lookupKey = `${value.kind}\0${value.key}\0${name}`;
      if (activeFieldLookups.has(lookupKey)) return unknown;
      activeFieldLookups.add(lookupKey);
      try {
        const fieldMap = await getUnitFieldWrites();
        let key: string | undefined = value.key;
        const seen = new Set<string>();
        while (key && !seen.has(key)) {
          seen.add(key);
          const hit = fieldMap.get(`${value.kind}\0${key}\0${name}`);
          if (hit && hit.values.length) return hit;
          const cls = classes.get(key);
          key = cls?.baseClass?.targetClassUnitKey ? classKeys.get(cls.baseClass.targetClassUnitKey) : undefined;
        }
        return unknown;
      } finally {
        activeFieldLookups.delete(lookupKey);
      }
    };

    function resolverFor(fn: SirFunction, summary = false): FunctionResolver {
      const store = summary ? summaryResolvers : resolvers;
      const existing = store.get(fn.functionId);
      if (existing) return existing;

      const definitions = new Map(fn.operations.flatMap(op => op.resultValueIds.map(id => [id, op] as const)));
      const roots = valueSourceResolver(fn, new Set(fn.operations.map(op => op.kind)));
      const cache = new Map<string, State>();
      const active = new Set<string>();
      const env = environments.get(fn.functionId)!;
      const accessByOp = new Map(env.accesses.map(a => [a.operationId, a]));

      const keyOf = async (op: SirOperation): Promise<string | undefined> => {
        if (op.kind.endsWith('byname') || op.kind === 'Dyn.DefinePropertyByName') return nameOf(op);
        const key = operand(op, 'key');
        const root = key === undefined ? undefined : definitions.get(key);
        return root?.kind === 'Literal.String' ? nameOf(root) : undefined;
      };

      const property = async (receiver: State, name: string): Promise<State> => {
        const states: State[] = [];
        for (const val of receiver.values) {
          if (val.kind === 'module') {
            states.push(exportValue(val.key, name));
          } else if (val.kind === 'class' && name === 'prototype') {
            states.push({ values: [{ ...val, kind: 'prototype' as const }], complete: receiver.complete });
          } else if (val.kind === 'class' || val.kind === 'instance' || val.kind === 'prototype') {
            const m = method(val, name);
            if (m.values.length > 0) states.push(m);
            else if (!summary && (val.kind === 'class' || val.kind === 'instance')) {
              states.push(await classField(val, name));
            } else {
              states.push(unknown);
            }
          } else if (val.kind === 'object-literal') {
            states.push(objectBufferProperty(val.key, name));
          } else if (val.kind === 'namespace' && !summary) {
            const nsState = (await members(val.key)).get(name) ?? unknown;
            states.push(asCandidate(nsState));
          } else {
            states.push(unknown);
          }
        }
        const result = merge(states);
        return { ...result, complete: receiver.complete && result.complete };
      };

      const evaluateLexicalLoad = async (op: SirOperation): Promise<State> => {
        const access = accessByOp.get(op.operationId);
        if (!access?.siteId) return unknown;
        const cellId = `${access.siteId}:${access.slot}`;
        if (activeCells.has(cellId)) return unknown;
        const writes = cellStores.get(cellId);
        if (!writes || writes.length === 0) return unknown;

        activeCells.add(cellId);
        try {
          if (writes.length === 1 && writes[0]!.fn.functionId === fn.functionId) {
            const writeOp = writes[0]!.op;
            const dominated =
              writeOp.blockId === op.blockId
                ? writeOp.order < op.order
                : getDom(fn).get(op.blockId)?.has(writeOp.blockId) === true;
            const written = await value(operand(writeOp, 'value'));
            return dominated ? written : asCandidate(written);
          }
          if (writes.length === 1) {
            const { fn: writerFn, op: writeOp } = writes[0]!;
            const written = await resolverFor(writerFn, summary).value(operand(writeOp, 'value'));
            // Single immutable write in module initializer (e.g. top-level `class BridgeJsInvoker`) preserves exactness;
            // mutable or runtime-captured outer bindings become candidate if reassigned, otherwise keep value certainty.
            return isModuleInitializer(writerFn) ? written : asCandidate(written);
          }
          const states: State[] = [];
          for (const { fn: writerFn, op: writeOp } of writes) {
            states.push(await resolverFor(writerFn, summary).value(operand(writeOp, 'value')));
          }
          const merged = merge(states);
          return merged.values.length > 0 ? { values: merged.values.map(v => ({ ...v, exact: false })), complete: merged.complete } : unknown;
        } finally {
          activeCells.delete(cellId);
        }
      };

      const evaluate = async (op: SirOperation): Promise<State> => {
        const cached = cache.get(op.operationId);
        if (cached) return cached;
        if (active.has(op.operationId)) return unknown;
        active.add(op.operationId);
        let state: State = unknown;
        const key = payloadKey(op);
        if (['Definition.Function', 'Definition.Method', 'Definition.Class'].includes(op.kind) && key) {
          state = { values: [valueFor(key, true)], complete: true };
        } else if (op.kind === 'Definition.ObjectFromBuffer') {
          const litKey = literalKey(op);
          if (litKey && recoveryLiterals.get(litKey)?.status === 'decoded') {
            state = { values: [{ kind: 'object-literal', key: litKey, exact: true }], complete: true };
          }
        } else if (op.kind === 'Core.Parameter') {
          const index = fn.parameterValueIds.indexOf(op.resultValueIds[0]!);
          const ownKey = fn.rawFunctionEntityKey!;
          const owner = owners.get(ownKey);
          if (index === 0) state = { values: [{ kind: 'function', key: ownKey, exact: true }], complete: true };
          else if (index === 2 && owner) {
            state = {
              values: [
                {
                  key: owner,
                  exact: false,
                  kind: functions.get(ownKey)?.staticMember || functions.get(ownKey)?.memberKind === 'static-method' ? 'class' : 'instance',
                },
              ],
              complete: true,
            };
          } else if (index === 3 && functions.get(ownKey)?.originalName?.startsWith('#&#')) {
            state = { values: [{ kind: 'namespace', key: ownKey, exact: false }], complete: true };
          }
        } else if (['Binding.ExternalModuleLoad', 'Binding.LazyModuleLoad'].includes(op.kind)) {
          const binding = unit.imports.find(item => item.kind !== 'namespace' && item.recordIndex === slot(op));
          const module = binding && (binding.resolvedModuleName ?? requests(unit.moduleName ?? '', binding.moduleRequest));
          if (binding && module) state = exportValue(module, binding.importedName);
        } else if (op.kind === 'Binding.LocalModuleLoad') {
          const localSlot = slot(op);
          const exportedStates = unit.exports
            .filter(item => item.kind === 'local' && item.localCellIndex === localSlot)
            .map(item => exportValue(unit.moduleName ?? '', item.exportedName));
          const decl = unit.moduleDeclarations?.find(item => item.slot === localSlot);
          if (decl && (functions.has(decl.rawFunctionEntityKey) || classes.has(decl.rawFunctionEntityKey))) {
            exportedStates.push({ values: [valueFor(decl.rawFunctionEntityKey, true)], complete: true });
          }
          state = merge(exportedStates);
        } else if (op.kind === 'Binding.ModuleNamespace') {
          const request = unit.moduleRequests?.[slot(op)];
          const module = request && requests(unit.moduleName ?? '', request);
          if (module) state = { values: [{ kind: 'module', key: module, exact: true }], complete: true };
        } else if (op.kind === 'Guard.DefinedLexical') {
          state = await value(operand(op, 'value'));
        } else if (op.kind === 'Binding.LexicalLoad') {
          state = await evaluateLexicalLoad(op);
        } else if (['Dyn.Ldobjbyname', 'Dyn.Ldobjbyvalue'].includes(op.kind)) {
          const name = await keyOf(op);
          if (name !== undefined) state = await property(await value(operand(op, 'receiver')), name);
        } else if (['Dyn.Newobjrange', 'Dyn.Newobjapply'].includes(op.kind)) {
          const constructor = await value(operand(op, 'constructor'));
          state = {
            values: constructor.values.filter(val => val.kind === 'class').map(val => ({ ...val, kind: 'instance' as const })),
            complete: constructor.complete,
          };
        } else if (['Dyn.Ldsuperbyname', 'Dyn.Ldsuperbyvalue'].includes(op.kind)) {
          const owner = owners.get(fn.rawFunctionEntityKey!);
          const cls = owner && classes.get(owner);
          const parent = cls && cls.baseClass?.targetClassUnitKey && classKeys.get(cls.baseClass.targetClassUnitKey);
          const name = await keyOf(op);
          if (parent && name) {
            state = method(
              { key: parent, kind: functions.get(fn.rawFunctionEntityKey!)?.staticMember ? 'class' : 'instance', exact: false },
              name,
            );
          }
        }
        active.delete(op.operationId);
        cache.set(op.operationId, state);
        return state;
      };

      const value = async (id: string | undefined): Promise<State> => {
        if (!id) return unknown;
        const origin = roots(id);
        const states: State[] = [];
        for (const op of origin.reads) states.push(await evaluate(op));
        const result = merge(states);
        return { ...result, complete: origin.complete && result.complete };
      };

      const resolver: FunctionResolver = {
        value,
        keyOf,
        definitionOf: id => (id === undefined ? undefined : definitions.get(id)),
      };
      store.set(fn.functionId, resolver);
      return resolver;
    }

    return {
      unit,
      functionsByKey,
      environments,
      cellStores,
      closureParents,
      resolverFor,
      classField,
    };
  }

  async function extractFunctionReferences(
    fn: SirFunction,
    origins: ReadonlyMap<string, SirOriginSet>,
    unitCtx: UnitAnalysisContext,
  ): Promise<readonly SemanticReference[]> {
    const references: SemanticReference[] = [];
    const resolver = unitCtx.resolverFor(fn, false);
    for (const op of fn.operations) {
      const range = op.originSetIds.flatMap(id => origins.get(id)?.pcRanges ?? [])[0];
      if (!range) continue;
      const pc = Number(range.startPc);
      if (!Number.isSafeInteger(pc) || pc < 0) throw new Error('Invalid semantic reference PC');

      if (op.kind === 'Definition.ObjectFromBuffer') {
        const litKey = literalKey(op);
        if (litKey) {
          for (const methodKey of objectBufferCallbackTargets(litKey)) {
            references.push({ targetKey: methodKey, targetText: '', relation: 'function', certainty: 'exact', pc });
          }
        }
        continue;
      }

      const construct = ['Dyn.Newobjrange', 'Dyn.Newobjapply'].includes(op.kind);
      const call = /^Dyn\.(Call(?:arg|args|this|range)|Apply)/.test(op.kind);
      const read = [
        'Binding.ExternalModuleLoad',
        'Binding.LazyModuleLoad',
        'Binding.LocalModuleLoad',
        'Dyn.Ldobjbyname',
        'Dyn.Ldobjbyvalue',
      ].includes(op.kind);
      if (!construct && !call && !read) continue;

      const targetOperandId = construct ? operand(op, 'constructor') : call ? operand(op, 'callee') : op.resultValueIds[0];
      const state = await resolver.value(targetOperandId);
      const targets = state.values.filter(
        val => (read ? val.kind !== 'module' && val.kind !== 'object-literal' : ['function', 'class', 'namespace'].includes(val.kind)),
      );
      const directCallTargets = new Set<string>();
      for (const target of targets) {
        directCallTargets.add(target.key);
        references.push({
          targetKey: target.key,
          targetText: '',
          relation: construct ? 'construct' : call ? 'call' : 'read',
          pc,
          certainty: target.exact && state.complete && targets.length === 1 ? 'exact' : 'candidate',
        });
      }

      // Callback registration: passing a function (or object-literal with methods) into call/constructor arguments
      // establishes a candidate invocation edge so closure call graphs connect outer registrars to inner handlers.
      if (construct || call) {
        const callbackKeys = new Set<string>();
        for (let i = 0; i < op.operandRoles.length; i += 1) {
          const role = op.operandRoles[i]!;
          if (!/^argument\d+$/.test(role)) continue;
          const argState = await resolver.value(op.operandValueIds[i]);
          for (const val of argState.values) {
            if (val.kind === 'function' && val.key !== fn.rawFunctionEntityKey && !directCallTargets.has(val.key)) {
              callbackKeys.add(val.key);
            } else if (val.kind === 'object-literal') {
              for (const mKey of objectBufferCallbackTargets(val.key)) {
                if (!directCallTargets.has(mKey)) callbackKeys.add(mKey);
              }
            }
          }
        }
        for (const cbKey of callbackKeys) {
          references.push({ targetKey: cbKey, targetText: 'callback', relation: 'call', certainty: 'candidate', pc });
        }
      }

      if ((construct || call) && (!state.complete || !targets.length)) {
        let memberName: string | undefined;
        if (call && targetOperandId !== undefined) {
          const calleeDef = resolver.definitionOf(targetOperandId);
          if (calleeDef && (calleeDef.kind === 'Dyn.Ldobjbyname' || calleeDef.kind === 'Dyn.Ldobjbyvalue')) {
            memberName = await resolver.keyOf(calleeDef);
          }
        }
        const unresolvedText = memberName ? `unresolved:${op.kind}:${memberName}` : `unresolved:${op.kind}`;
        references.push({
          targetKey: null,
          targetText: unresolvedText,
          relation: construct ? 'construct' : 'call',
          certainty: 'unresolved',
          pc,
        });
        if (call && !targets.length && memberName && maxUnresolvedCandidates > 0) {
          const fallbackMatches = methodsByName.get(memberName);
          if (fallbackMatches && fallbackMatches.length > 0 && fallbackMatches.length <= maxUnresolvedCandidates) {
            for (const candidateFn of fallbackMatches) {
              references.push({
                targetKey: candidateFn.entityKey,
                targetText: `member:${memberName}`,
                relation: 'call',
                certainty: 'unresolved',
                pc,
              });
            }
          }
        }
      }
    }
    return references;
  }

  const analyzeSingle = async (program: SirReferenceGraph, unit: BaselineCatalogUnit): Promise<readonly SemanticReference[]> => {
    const origins = new Map(program.originSets.map(origin => [origin.originSetId, origin]));
    const items = program.functions.map(fn => ({ fn, origins }));
    const unitCtx = buildUnitContext(items, unit);
    const references: SemanticReference[] = [];
    for (const item of items) {
      references.push(...(await extractFunctionReferences(item.fn, item.origins, unitCtx)));
    }
    return references;
  };

  const analyzeUnit: SemanticReferenceAnalyzer['analyzeUnit'] = async (inputs, unit) => {
    const items: { readonly key: string; readonly fn: SirFunction; readonly origins: ReadonlyMap<string, SirOriginSet> }[] = [];
    for (const input of inputs) {
      const origins = new Map(input.graph.originSets.map(origin => [origin.originSetId, origin]));
      for (const fn of input.graph.functions) {
        items.push({ key: input.functionKey, fn, origins });
      }
    }
    const unitCtx = buildUnitContext(items, unit);
    const referencesByFunction = new Map<string, readonly SemanticReference[]>();
    for (const item of items) {
      const extracted = await extractFunctionReferences(item.fn, item.origins, unitCtx);
      const prev = referencesByFunction.get(item.key);
      referencesByFunction.set(item.key, prev ? [...prev, ...extracted] : extracted);
    }
    return { referencesByFunction, closureParents: unitCtx.closureParents };
  };

  return Object.assign(analyzeSingle, { analyzeUnit });
}
