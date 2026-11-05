const initializer = (fn) => /^(?:func_main_\d+|模块初始化)$/.test(fn?.symbolName ?? '');

export function scopedChildren(file, fn) {
  if (initializer(fn)) return [];
  return file.internalFunctions.filter(child => child.id !== fn.id &&
    file.functionScopes?.[child.id]?.parentEntityKey === fn.id &&
    file.functionScopes[child.id].creationSites.length === 1);
}

export function independentFunctions(file) {
  const all = [...file.functions, ...file.internalFunctions, ...file.classes.flatMap(cls => [cls.constructor, ...cls.methods])];
  const owners = new Map(all.map(fn => [fn.id, fn]));
  return file.internalFunctions.filter(fn => {
    const scope = file.functionScopes?.[fn.id], parent = owners.get(scope?.parentEntityKey);
    return !parent || scope.creationSites.length !== 1 || initializer(parent);
  });
}

export function classPublicNames(file, cls) {
  return file.classNames?.find(fact => fact.constructorEntityKey === cls.constructor.id)?.publicNames ?? [];
}

/** Keep an ancestor expanded when selecting a nested callback, with corrupt-data cycle protection. */
export function ownsFunction(file, owner, selected) {
  const seen = new Set();
  while (selected && !seen.has(selected)) {
    if (selected === owner) return true;
    seen.add(selected);
    selected = file.functionScopes?.[selected]?.parentEntityKey;
  }
  return false;
}
