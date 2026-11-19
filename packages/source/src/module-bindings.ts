import type { SourceUnit } from './source-unit-catalog.js';

export interface ModuleExportTarget {
  readonly entityKey: string;
  readonly classUnitKey: string | null;
  readonly certainty: 'exact' | 'candidate';
}
export interface ModuleBindingUnit {
  readonly moduleName?: string;
  readonly moduleDeclarations?: SourceUnit['moduleDeclarations'];
  readonly exports: readonly { readonly kind?: string; readonly exportedName: string; readonly localName?: string | null;
    readonly localCellIndex?: number | null; readonly importedName?: string | null; readonly moduleRequest?: string | null;
    readonly resolvedModuleName?: string | null }[];
  readonly classes: readonly { readonly displayName: string; readonly classUnitKey: string; readonly constructor: { readonly entityKey: string } }[];
  readonly functions: readonly { readonly displayName: string; readonly entityKey: string }[];
  readonly internalFunctions: readonly { readonly displayName: string; readonly entityKey: string; readonly originalName?: string }[];
}

/** Resolve encoded requests against actual record names, without path suffix or symbol-name guesses. */
export function createModuleRequestResolver(names: Iterable<string>) {
  const modules = new Set(names);
  return (owner: string, request: string): string | null => {
    if (modules.has(request)) return request;
    let candidate: string | undefined;
    if (request.startsWith('@bundle:')) candidate = `L${request.slice('@bundle:'.length)};`;
    else if (request.startsWith('@normalized:N&&&')) candidate = `L&${request.slice('@normalized:N&&&'.length)};`;
    else if (request.startsWith('./') || request.startsWith('../')) {
      const body = owner.startsWith('L') && owner.endsWith(';') ? owner.slice(1, -1) : owner;
      const base = body.slice(0, body.lastIndexOf('/') + 1), parts: string[] = [];
      for (const part of `${base}${request}`.split('/')) {
        if (part === '..') parts.pop(); else if (part && part !== '.') parts.push(part);
      }
      candidate = `L${parts.join('/')};`;
    }
    return candidate !== undefined && modules.has(candidate) ? candidate : null;
  };
}

/** Follow formal export records, including aliases and cyclic re-exports.
 * Declaration slots provide identity; legacy name-only evidence stays candidate. */
export function createModuleExportResolver(units: readonly ModuleBindingUnit[]) {
  const modules = new Map<string, ModuleBindingUnit[]>();
  for (const unit of units) if (unit.moduleName) modules.set(unit.moduleName, [...modules.get(unit.moduleName) ?? [], unit]);
  const resolveRequest = createModuleRequestResolver(modules.keys());
  const cache = new Map<string, readonly ModuleExportTarget[]>();
  return (moduleName: string, name: string): readonly ModuleExportTarget[] => {
    const key = JSON.stringify([moduleName, name]), cached = cache.get(key);
    if (cached) return cached;
    const queue = [{ moduleName, name }], seen = new Set<string>(), targets = new Map<string, ModuleExportTarget>();
    for (let i = 0; i < queue.length; i++) {
      const current = queue[i]!, id = JSON.stringify([current.moduleName, current.name]);
      if (seen.has(id)) continue; seen.add(id);
      for (const unit of modules.get(current.moduleName) ?? []) {
        const named = unit.exports.filter(item => item.kind !== 'star' && item.exportedName === current.name);
        for (const item of named.length ? named : current.name === 'default' ? [] : unit.exports.filter(item => item.kind === 'star')) {
          if (item.kind === 'indirect' || item.kind === 'star') {
            const moduleName = item.resolvedModuleName ?? (item.moduleRequest && resolveRequest(current.moduleName, item.moduleRequest));
            if (moduleName) queue.push({ moduleName,
              name: item.kind === 'star' ? current.name : item.importedName ?? current.name });
            continue;
          }
          const declaration = unit.moduleDeclarations?.find(value => value.slot === item.localCellIndex);
          const matches = declaration ? [declaration.rawFunctionEntityKey] : [
            ...unit.classes.filter(cls => cls.displayName === item.localName).map(cls => cls.constructor.entityKey),
            ...[...unit.functions, ...unit.internalFunctions.filter(fn => fn.originalName?.startsWith('#*#') ||
              fn.originalName === `#&#${item.localName}`)]
              .filter(fn => fn.displayName === item.localName).map(fn => fn.entityKey),
          ];
          for (const entityKey of matches) {
            const cls = unit.classes.find(cls => cls.constructor.entityKey === entityKey);
            if (!cls && ![...unit.functions, ...unit.internalFunctions].some(fn => fn.entityKey === entityKey)) continue;
            const target: ModuleExportTarget = { entityKey, classUnitKey: cls?.classUnitKey ?? null,
              certainty: declaration ? 'exact' : 'candidate' };
            if (targets.get(entityKey)?.certainty !== 'exact') targets.set(entityKey, target);
          }
        }
      }
    }
    const result = [...targets.values()]; cache.set(key, result); return result;
  };
}

export function linkCatalogBaseClasses(units: readonly SourceUnit[]): readonly SourceUnit[] {
  const resolveRequest = createModuleRequestResolver(units.map(unit => unit.moduleName));
  units = units.map(unit => {
    const imports = unit.imports.map(item => {
      const resolvedModuleName = item.resolvedModuleName ?? resolveRequest(unit.moduleName, item.moduleRequest);
      return resolvedModuleName === item.resolvedModuleName ? item : { ...item, resolvedModuleName };
    });
    const exports = unit.exports.map(item => {
      const resolvedModuleName = item.resolvedModuleName ?? (item.moduleRequest ? resolveRequest(unit.moduleName, item.moduleRequest) : null);
      return resolvedModuleName === item.resolvedModuleName ? item : { ...item, resolvedModuleName };
    });
    return { ...unit, imports: imports.every((item, i) => item === unit.imports[i]) ? unit.imports : imports,
      exports: exports.every((item, i) => item === unit.exports[i]) ? unit.exports : exports };
  });
  const resolve = createModuleExportResolver(units);
  return units.map(unit => ({ ...unit, classes: unit.classes.map(cls => {
    const base = cls.baseClass;
    if (!base || base.targetConstructorKey || !base.displayName || base.kind !== 'named') return cls;
    const imports = unit.imports.filter(item => item.kind !== 'namespace' && item.resolvedModuleName &&
      (base.importSlot === undefined ? item.localName === base.displayName : item.recordIndex === base.importSlot));
    if (imports.length !== 1) return cls;
    const targets = resolve(imports[0]!.resolvedModuleName!, imports[0]!.importedName).filter(target => target.classUnitKey);
    if (targets.length !== 1 || targets[0]!.entityKey === cls.constructor.entityKey) return cls;
    return { ...cls, baseClass: { ...base, targetConstructorKey: targets[0]!.entityKey,
      certainty: 'exact' as const,
      targetClassUnitKey: targets[0]!.classUnitKey as NonNullable<typeof base.targetClassUnitKey> } };
  }) }));
}
