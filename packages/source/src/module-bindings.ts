import type { SourceUnit } from './source-unit-catalog.js';

export interface ModulePackageHint {
  readonly moduleName: string;
  readonly bundleName?: string | null;
  readonly packageModuleName?: string | null;
}

export interface ModuleExportTarget {
  readonly entityKey: string;
  readonly classUnitKey: string | null;
  readonly certainty: 'exact' | 'candidate';
}
export interface ModuleBindingUnit {
  readonly sourceUnitKey?: string;
  readonly moduleName?: string;
  readonly moduleDeclarations?: SourceUnit['moduleDeclarations'];
  readonly exports: readonly { readonly kind?: string; readonly exportedName: string; readonly localName?: string | null;
    readonly localCellIndex?: number | null; readonly importedName?: string | null; readonly moduleRequest?: string | null;
    readonly resolvedModuleName?: string | null }[];
  readonly classes: readonly { readonly displayName: string; readonly classUnitKey: string; readonly constructor: { readonly entityKey: string } }[];
  readonly functions: readonly { readonly displayName: string; readonly entityKey: string }[];
  readonly internalFunctions: readonly { readonly displayName: string; readonly entityKey: string; readonly originalName?: string }[];
}

export type UnresolvedModuleRequestKind = 'external-sdk' | 'external-package' | 'unresolved';

export function classifyUnresolvedModuleRequest(request: string): {
  readonly kind: UnresolvedModuleRequestKind;
  readonly targetBundleName: string | null;
  readonly targetModuleName: string | null;
} {
  if (/^@(?:ohos|hms|system|arkts|app):/i.test(request) || request.startsWith('@system.')) {
    return { kind: 'external-sdk', targetBundleName: null, targetModuleName: null };
  }
  if (request.startsWith('@normalized:N&')) {
    const parts = request.slice('@normalized:N&'.length).split('&');
    const targetModuleName = parts[0]?.trim() || null;
    const targetBundleName = parts[1]?.trim() || null;
    if (targetModuleName !== null) {
      return { kind: 'external-package', targetBundleName, targetModuleName };
    }
  }
  if (request.startsWith('@bundle:')) {
    const parts = request.slice('@bundle:'.length).split('/').filter(Boolean);
    if (parts.length >= 2) {
      return { kind: 'external-package', targetBundleName: parts[0]!, targetModuleName: parts[1]! };
    }
  }
  return { kind: 'unresolved', targetBundleName: null, targetModuleName: null };
}

function normalizedBodyPath(moduleName: string): string | null {
  const body = moduleName.startsWith('L') && moduleName.endsWith(';') ? moduleName.slice(1, -1) : moduleName;
  if (!body.startsWith('&')) return null;
  const lastAmp = body.lastIndexOf('&');
  if (lastAmp <= 0) return null;
  return body.slice(1, lastAmp);
}

/** Resolve encoded requests against actual record names, supporting same-package and cross-HSP normalized/bundle requests without fuzzy guessing. */
export function createModuleRequestResolver(names: Iterable<string>, hints: readonly ModulePackageHint[] = []) {
  const modules = new Set(names);
  const hintByModule = new Map<string, ModulePackageHint>();
  const byNormalizedPath = new Map<string, { readonly moduleName: string; readonly bundleName: string | null; readonly packageModuleName: string | null }[]>();
  const addPath = (path: string, entry: { readonly moduleName: string; readonly bundleName: string | null; readonly packageModuleName: string | null }) => {
    const bucket = byNormalizedPath.get(path);
    if (bucket) {
      if (!bucket.some(item => item.moduleName === entry.moduleName)) bucket.push(entry);
    } else {
      byNormalizedPath.set(path, [entry]);
    }
  };
  for (const hint of hints) {
    modules.add(hint.moduleName);
    hintByModule.set(hint.moduleName, hint);
  }
  for (const moduleName of modules) {
    const hint = hintByModule.get(moduleName);
    const entry = {
      moduleName,
      bundleName: hint?.bundleName ?? null,
      packageModuleName: hint?.packageModuleName ?? null,
    };
    const path = normalizedBodyPath(moduleName);
    if (path) {
      addPath(path, entry);
      if (path.endsWith('/Index')) addPath(path.slice(0, -'/Index'.length), entry);
      if (path.endsWith('/src/main/ets/Index')) {
        const modPrefix = path.slice(0, -'/src/main/ets/Index'.length);
        addPath(modPrefix, entry);
        addPath(`${modPrefix}/Index`, entry);
      }
    }
  }

  const pickByPackage = (
    candidates: readonly { readonly moduleName: string; readonly bundleName: string | null; readonly packageModuleName: string | null }[] | undefined,
    ownerBundle: string | null,
    targetBundle: string | null,
    targetModule: string | null,
  ): string | null => {
    if (!candidates || candidates.length === 0) return null;
    let filtered = candidates;
    if (targetBundle) {
      const exactBundle = filtered.filter(item => item.bundleName === targetBundle);
      if (exactBundle.length === 1) return exactBundle[0]!.moduleName;
      if (exactBundle.length > 1) filtered = exactBundle;
      else return null;
    } else if (ownerBundle) {
      const sameBundle = filtered.filter(item => item.bundleName === ownerBundle);
      if (sameBundle.length === 1) return sameBundle[0]!.moduleName;
      if (sameBundle.length > 1) filtered = sameBundle;
    }
    if (targetModule) {
      const exactMod = filtered.filter(item => item.packageModuleName === targetModule);
      if (exactMod.length === 1) return exactMod[0]!.moduleName;
      if (exactMod.length > 1) filtered = exactMod;
    }
    return filtered.length === 1 ? filtered[0]!.moduleName : null;
  };

  return (owner: string, request: string): string | null => {
    if (modules.has(request)) return request;
    const ownerBundle = hintByModule.get(owner)?.bundleName ?? null;
    let candidate: string | undefined;
    if (request.startsWith('@bundle:')) {
      const stripped = request.slice('@bundle:'.length);
      candidate = `L${stripped};`;
      if (modules.has(candidate)) return candidate;
      const parts = stripped.split('/').filter(Boolean);
      if (parts.length >= 3) {
        const targetBundle = parts[0]!;
        const targetModule = parts[1]!;
        const tail = parts.slice(2).join('/');
        const directMatch = pickByPackage(byNormalizedPath.get(`${targetModule}/${tail}`), ownerBundle, targetBundle, targetModule)
          ?? pickByPackage(byNormalizedPath.get(`${targetModule}/src/main/${tail}`), ownerBundle, targetBundle, targetModule);
        if (directMatch) return directMatch;
      }
      return null;
    }
    if (request.startsWith('@normalized:N&')) {
      const rest = request.slice('@normalized:N&'.length);
      if (rest.startsWith('&&')) {
        candidate = `L&${rest.slice(2)};`;
        if (modules.has(candidate)) return candidate;
        const inner = rest.slice(2);
        const lastAmp = inner.lastIndexOf('&');
        const pathOnly = lastAmp > 0 ? inner.slice(0, lastAmp) : inner;
        return pickByPackage(byNormalizedPath.get(pathOnly), ownerBundle, null, null);
      }
      const parts = rest.split('&');
      if (parts.length >= 4) {
        const targetModule = parts[0] || null;
        const targetBundle = parts[1] || null;
        const pathOnly = parts[2] || '';
        candidate = `L&${parts.slice(2).join('&')};`;
        if (modules.has(candidate)) {
          // If bundleName disambiguation is available and multiple packages share the exact record name, honor bundleName.
          const hint = hintByModule.get(candidate);
          if (!targetBundle || !hint?.bundleName || hint.bundleName === targetBundle) return candidate;
        }
        if (pathOnly) {
          return pickByPackage(byNormalizedPath.get(pathOnly), ownerBundle, targetBundle, targetModule);
        }
      }
      return null;
    }
    if (request.startsWith('./') || request.startsWith('../')) {
      const body = owner.startsWith('L') && owner.endsWith(';') ? owner.slice(1, -1) : owner;
      const normalizedSuffix = body.startsWith('&') && body.lastIndexOf('&') > 0 ? body.slice(body.lastIndexOf('&')) : '';
      const pathBody = normalizedSuffix ? body.slice(0, body.length - normalizedSuffix.length) : body;
      const base = pathBody.slice(0, pathBody.lastIndexOf('/') + 1), parts: string[] = [];
      for (const part of `${base}${request}`.split('/')) {
        if (part === '..') parts.pop(); else if (part && part !== '.') parts.push(part);
      }
      candidate = `L${parts.join('/')}${normalizedSuffix};`;
      return modules.has(candidate) ? candidate : null;
    }
    // Bare HSP package name import (e.g. `import { Foo } from 'common'`) when uniquely registered as an HSP entry module.
    if (/^[A-Za-z0-9_@.-]+$/.test(request)) {
      return pickByPackage(byNormalizedPath.get(request), ownerBundle, null, request);
    }
    return null;
  };
}

/** Follow formal export records to the owning module(s) when a non-function/non-class value is exported. */
export function createModuleExportOwnerResolver(units: readonly ModuleBindingUnit[], hints: readonly ModulePackageHint[] = []) {
  const modules = new Map<string, ModuleBindingUnit[]>();
  for (const unit of units) if (unit.moduleName) modules.set(unit.moduleName, [...modules.get(unit.moduleName) ?? [], unit]);
  const resolveRequest = createModuleRequestResolver(modules.keys(), hints);
  const cache = new Map<string, readonly string[]>();
  return (moduleName: string, name: string): readonly string[] => {
    const key = JSON.stringify([moduleName, name]), cached = cache.get(key);
    if (cached) return cached;
    if (name === '*') {
      const owners = [...new Set((modules.get(moduleName) ?? []).flatMap(unit => unit.sourceUnitKey ? [unit.sourceUnitKey] : []))];
      cache.set(key, owners);
      return owners;
    }
    const queue = [{ moduleName, name }], seen = new Set<string>(), owners = new Set<string>();
    for (let i = 0; i < queue.length; i++) {
      const current = queue[i]!, id = JSON.stringify([current.moduleName, current.name]);
      if (seen.has(id)) continue; seen.add(id);
      for (const unit of modules.get(current.moduleName) ?? []) {
        const named = unit.exports.filter(item => item.kind !== 'star' && item.exportedName === current.name);
        for (const item of named.length ? named : current.name === 'default' ? [] : unit.exports.filter(item => item.kind === 'star')) {
          if (item.kind === 'indirect' || item.kind === 'star') {
            const targetModule = item.resolvedModuleName ?? (item.moduleRequest && resolveRequest(current.moduleName, item.moduleRequest));
            if (targetModule) queue.push({ moduleName: targetModule,
              name: item.kind === 'star' ? current.name : item.importedName ?? current.name });
            continue;
          }
          if (unit.sourceUnitKey) owners.add(unit.sourceUnitKey);
        }
      }
    }
    const result = [...owners]; cache.set(key, result); return result;
  };
}

/** Follow formal export records, including aliases and cyclic re-exports.
 * Declaration slots provide identity; legacy name-only evidence stays candidate. */
export function createModuleExportResolver(units: readonly ModuleBindingUnit[], hints: readonly ModulePackageHint[] = []) {
  const modules = new Map<string, ModuleBindingUnit[]>();
  for (const unit of units) if (unit.moduleName) modules.set(unit.moduleName, [...modules.get(unit.moduleName) ?? [], unit]);
  const resolveRequest = createModuleRequestResolver(modules.keys(), hints);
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

export function linkCatalogBaseClasses(units: readonly SourceUnit[], hints: readonly ModulePackageHint[] = []): readonly SourceUnit[] {
  const resolveRequest = createModuleRequestResolver(units.map(unit => unit.moduleName), hints);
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
  const resolve = createModuleExportResolver(units, hints);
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
