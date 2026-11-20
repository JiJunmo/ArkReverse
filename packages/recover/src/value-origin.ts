import type { SirFunction, SirOperation } from '@arkreverse/sir';

/** Singleton origin of Move/Phi values. The lattice is bottom -> one producer ->
 * conflicting/unknown. Propagating changes visits shared graphs once and also
 * handles loop phis without treating a path-local cycle as a global failure. */
export function valueOriginResolver(fn: Pick<SirFunction, 'operations'>): (id: string | undefined) => SirOperation | undefined {
  const definitions = new Map(fn.operations.flatMap(op => op.resultValueIds.map(id => [id, op] as const)));
  const users = new Map<string, string[]>();
  const origins = new Map<string, SirOperation | null>();
  const queue: string[] = [];
  const merge = (id: string, origin: SirOperation | null): void => {
    const before = origins.get(id);
    const after = before === undefined ? origin : before === origin ? before : null;
    if (before !== after) { origins.set(id, after); queue.push(id); }
  };
  for (const [id, op] of definitions) {
    if (!['Core.Move', 'Core.Phi', 'Core.CatchPhi'].includes(op.kind)) { merge(id, op); continue; }
    const inputs = op.kind === 'Core.Move' ? op.operandValueIds.slice(0, 1) : op.operandValueIds;
    if (!inputs.length) merge(id, null);
    for (const input of new Set(inputs)) {
      const dependents = users.get(input) ?? [];
      dependents.push(id); users.set(input, dependents);
      if (!definitions.has(input)) merge(input, null);
    }
  }
  let cursor = 0;
  const propagate = () => { while (cursor < queue.length) {
    const id = queue[cursor++]!;
    for (const user of users.get(id) ?? []) merge(user, origins.get(id)!);
  } };
  propagate();
  // Unrooted components are unknown, including when they feed a rooted join.
  for (const id of definitions.keys()) if (!origins.has(id)) merge(id, null);
  propagate();
  return id => id === undefined ? undefined : origins.get(id) ?? undefined;
}

/** Selected source events of a value. Unlike the singleton resolver this keeps
 * distinct import-read events through joins, without recursively expanding the
 * same Move/Phi subgraph for every initialization guard. */
export function valueSourceResolver(fn: Pick<SirFunction, 'operations'>, kinds: ReadonlySet<string>) {
  const definitions = new Map(fn.operations.flatMap(op => op.resultValueIds.map(id => [id, op] as const)));
  const states = new Map<string, { reads: Set<SirOperation>; invalid: boolean }>();
  const users = new Map<string, string[]>(), queue: string[] = [];
  const state = (id: string) => {
    let value = states.get(id);
    if (!value) { value = { reads: new Set(), invalid: false }; states.set(id, value); }
    return value;
  };
  for (const [id, op] of definitions) {
    const value = state(id);
    if (!['Core.Move', 'Core.Phi', 'Core.CatchPhi'].includes(op.kind)) {
      if (kinds.has(op.kind)) value.reads.add(op); else value.invalid = true;
      queue.push(id); continue;
    }
    const inputs = op.kind === 'Core.Move' ? op.operandValueIds.slice(0, 1) : op.operandValueIds;
    if (!inputs.length) { value.invalid = true; queue.push(id); }
    for (const input of new Set(inputs)) {
      const dependents = users.get(input) ?? []; dependents.push(id); users.set(input, dependents);
      if (!definitions.has(input)) { state(input).invalid = true; queue.push(input); }
    }
  }
  let cursor = 0;
  const propagate = () => { while (cursor < queue.length) {
    const input = queue[cursor++]!, value = state(input);
    for (const id of users.get(input) ?? []) {
      const target = state(id), size = target.reads.size, invalid = target.invalid;
      for (const read of value.reads) target.reads.add(read);
      target.invalid ||= value.invalid;
      if (target.reads.size !== size || invalid !== target.invalid) queue.push(id);
    }
  } };
  propagate();
  for (const [id, value] of states) if (!value.invalid && !value.reads.size) { value.invalid = true; queue.push(id); }
  propagate();
  return (id: string): { reads: ReadonlySet<SirOperation>; complete: boolean } => {
    const value = states.get(id);
    return { reads: value?.reads ?? new Set(), complete: !!value && !value.invalid && value.reads.size > 0 };
  };
}
