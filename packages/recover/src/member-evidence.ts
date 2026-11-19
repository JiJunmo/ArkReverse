import type { SirFunction, SirOperation } from "@arkreverse/sir";
import type { ClassMemberEvidenceV1 } from "./context.js";
import { valueOriginResolver } from './value-origin.js';

export interface RecoveredMemberDefinition {
  readonly targetKey: string;
  readonly ownerKey: string;
  readonly operationId: string;
  readonly member: ClassMemberEvidenceV1;
}

/** Resolve actual values, never encoded-name similarity, to class or prototype. */
export function recoverMemberDefinitions(fn: Pick<SirFunction, "operations" | "rawFunctionEntityKey">): {
  readonly definitions: readonly RecoveredMemberDefinition[];
  readonly retainedOperationIds: readonly string[];
  readonly retainedConstructorKeys: readonly string[];
} {
  const role = (op: SirOperation, name: string) => op.operandValueIds[op.operandRoles.indexOf(name)];
  const root = valueOriginResolver(fn);
  const functionKey = (op: SirOperation | undefined) => op?.payload.values.find(value => value.kind === "function")?.rawEntityKey;
  const text = (op: SirOperation | undefined) => op?.payload.values.find(value => value.kind === "string")?.displayText;
  const owner = (id: string | undefined): { key: string; static: boolean } | undefined => {
    const op = root(id);
    if (op?.kind === "Definition.Class") {
      const key = functionKey(op); return key ? { key, static: true } : undefined;
    }
    if (op?.kind === "Dyn.Ldobjbyname" && text(op) === "prototype") {
      const cls = root(role(op, "receiver")), key = cls?.kind === "Definition.Class" ? functionKey(cls) : undefined;
      return key ? { key, static: false } : undefined;
    }
    return;
  };
  const result: RecoveredMemberDefinition[] = [], retained = new Set<string>();
  const retainedOwners = new Map<string, string>();
  const writes = new Map<string, string[]>();
  const record = (op: SirOperation, key: string, name: string) => {
    const signature = `${key}:${name}`; writes.set(signature, [...writes.get(signature) ?? [], op.operationId]);
  };
  for (const op of fn.operations) {
    if (!['Dyn.DefineGetterSetterByValue', 'Dyn.Stownbyname', 'Dyn.DefinePropertyByName'].includes(op.kind)) continue;
    const receiver = owner(role(op, "receiver"));
    if (!receiver) continue;
    retainedOwners.set(op.operationId, receiver.key);
    if (op.kind === "Dyn.DefineGetterSetterByValue") {
      const name = text(root(role(op, "key")));
      if (name === undefined) { retained.add(op.operationId); continue; }
      record(op, receiver.key + (receiver.static ? ":static" : ":prototype"), name);
      for (const kind of ["getter", "setter"] as const) {
        const value = root(role(op, kind));
        if (value?.kind === "Literal.Undefined") continue;
        const target = value?.kind === "Definition.Method" || value?.kind === "Definition.Function" ? functionKey(value) : undefined;
        if (!target || !fn.rawFunctionEntityKey) { retained.add(op.operationId); continue; }
        result.push({ targetKey: target, ownerKey: fn.rawFunctionEntityKey, operationId: op.operationId,
          member: { constructorKey: receiver.key, name, kind, static: receiver.static, definitionOperationId: op.operationId } });
      }
    } else if (["Dyn.Stownbyname", "Dyn.DefinePropertyByName"].includes(op.kind)) {
      const name = text(op); if (name === undefined) { retained.add(op.operationId); continue; }
      record(op, receiver.key + (receiver.static ? ":static" : ":prototype"), name);
      const value = root(role(op, "value"));
      const target = value?.kind === "Definition.Method" ? functionKey(value) : undefined;
      if (!target || !fn.rawFunctionEntityKey) { retained.add(op.operationId); continue; }
      result.push({ targetKey: target, ownerKey: fn.rawFunctionEntityKey, operationId: op.operationId,
        member: { constructorKey: receiver.key, name, kind: "method", static: receiver.static, definitionOperationId: op.operationId } });
    }
  }
  // Moving definitions into class syntax must not erase observed redefinitions.
  // The source plan retains such a class setup until sequencing is supported.
  for (const ids of writes.values()) if (new Set(ids).size > 1) {
    const members = result.filter(d => ids.includes(d.operationId));
    const complementary = members.length === 2 && new Set(members.map(m => m.member.kind)).size === 2 &&
      members.every(m => m.member.kind === "getter" || m.member.kind === "setter");
    if (!complementary) ids.forEach(id => retained.add(id));
  }
  return { definitions: result.filter(d => !retained.has(d.operationId)), retainedOperationIds: [...retained].sort(),
    retainedConstructorKeys: [...new Set([...retained].flatMap(id => retainedOwners.get(id) ?? []))] };
}
