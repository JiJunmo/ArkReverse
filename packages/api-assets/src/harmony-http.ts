import { createHash } from "node:crypto";
import type { RawLiteralArrayResult } from "@arkreverse/abckit";
import type { SirOperation, SirReferenceGraph } from "@arkreverse/sir";
import type { SourceUnit, SourceUnitFunction } from "@arkreverse/source";
import type { FieldEvidence, RequestSite } from "./contracts.js";

const METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "TRACE", "CONNECT"]);
const scope = (request: string | undefined) => {
  if (request === "@ohos.net.http" || request === "@ohos:net.http") return "http";
  if (request === "@kit.NetworkKit" || request === "@kit:NetworkKit") return "network-kit";
  return undefined;
};
export function includesHttpImport(unit: SourceUnit): boolean {
  return unit.imports.some(item => scope(item.moduleRequest) !== undefined) ||
    unit.moduleRequests?.some(request => scope(request) !== undefined) === true;
}

type Fact =
  | { readonly kind: "api"; readonly path: string }
  | { readonly kind: "client"; readonly module: string; readonly id: string }
  | { readonly kind: "request"; readonly clientId: string }
  | { readonly kind: "text"; readonly value: string; readonly complete: boolean; readonly pcs: readonly number[] }
  | { readonly kind: "object"; readonly operation: SirOperation };

const valueAt = (op: SirOperation, role: string) => op.operandValueIds[op.operandRoles.indexOf(role)];
const literalString = (op: SirOperation) => op.payload.values.find(value => value.kind === "string")?.displayText;
const opaque = (reason: string): FieldEvidence => ({ state: "unknown", value: null, pcs: [], reason });

export async function recoverHttpSites(input: {
  readonly artifactId: string;
  readonly unit: SourceUnit;
  readonly fn: SourceUnitFunction;
  readonly graph: SirReferenceGraph;
  readonly readLiteral: (key: string) => Promise<RawLiteralArrayResult | undefined>;
}): Promise<RequestSite[]> {
  const { unit, graph } = input;
  const operations = graph.functions[0]?.operations ?? [];
  const origins = new Map(graph.originSets.map(origin => [origin.originSetId, origin]));
  const pc = (op: SirOperation) => {
    for (const id of op.originSetIds) {
      const origin = origins.get(id);
      if (origin?.precision !== "instruction_exact") continue;
      const start = origin.pcRanges[0]?.startPc;
      if (start !== undefined) return Number(start);
    }
    return undefined;
  };
  const pcs = (op: SirOperation) => {
    const at = pc(op);
    return at === undefined ? [] : [at];
  };
  const definitions = new Map(operations.flatMap(op => op.resultValueIds.map(id => [id, op] as const)));
  const uses = new Map<string, SirOperation[]>();
  for (const op of operations) {
    for (const id of new Set(op.operandValueIds)) {
      const users = uses.get(id) ?? [];
      users.push(op);
      uses.set(id, users);
    }
  }
  const memo = new Map<string, Fact | undefined>();
  const visiting = new Set<string>();
  const resolve = (id: string | undefined): Fact | undefined => {
    if (!id || visiting.has(id)) return;
    if (memo.has(id)) return memo.get(id);
    // Deep chains remain unknown instead of exhausting the JavaScript stack.
    if (visiting.size >= 256) return;
    const op = definitions.get(id);
    if (!op) return;
    visiting.add(id);
    const result = evaluate(op);
    visiting.delete(id);
    memo.set(id, result);
    return result;
  };
  const evaluate = (op: SirOperation): Fact | undefined => {
    const slot = Number(op.immediates.find(item => item.index === 0)?.value);
    if (op.kind === "Core.Move" || op.kind === "Guard.DefinedLexical") return resolve(op.operandValueIds[0]);
    if (op.kind === "Core.Phi") {
      const first = resolve(op.operandValueIds[0]);
      if (!first || first.kind === "object") return;
      const inputs = op.operandValueIds.map(resolve);
      if (first.kind === "text") {
        if (!inputs.every(item => item?.kind === "text" && item.value === first.value && item.complete === first.complete)) return;
        return { ...first, pcs: [...new Set(inputs.flatMap(item => item?.kind === "text" ? item.pcs : []))] };
      }
      if (inputs.every(item => item?.kind === first.kind && JSON.stringify(item) === JSON.stringify(first))) return first;
      return;
    }
    if (op.kind === "Binding.ExternalModuleLoad" || op.kind === "Binding.LazyModuleLoad" || op.kind === "Binding.ModuleNamespace") {
      const binding = op.kind === "Binding.ModuleNamespace"
        ? { moduleRequest: unit.moduleRequests?.[slot], importedName: "*" }
        : unit.imports.find(item => item.kind !== "namespace" && item.recordIndex === slot);
      const root = scope(binding?.moduleRequest);
      if (!root || !binding) return;
      const name = binding.importedName;
      return { kind: "api", path: name === "*" || name === "default" ? root : `${root}.${name}` };
    }
    if (op.kind === "Literal.String") {
      const value = literalString(op);
      if (value !== undefined) return { kind: "text", value, complete: true, pcs: pcs(op) };
    }
    if (op.kind === "Dyn.Add") {
      const left = resolve(valueAt(op, "left")), right = resolve(valueAt(op, "right"));
      if (left?.kind !== "text" && right?.kind !== "text") return;
      const value = (left?.kind === "text" ? left.value : "…") + (right?.kind === "text" ? right.value : "…");
      if (value.length > 8192) return;
      return { kind: "text", value, complete: left?.kind === "text" && left.complete && right?.kind === "text" && right.complete,
        pcs: [...new Set([...pcs(op), ...(left?.kind === "text" ? left.pcs : []), ...(right?.kind === "text" ? right.pcs : [])])] };
    }
    if (op.kind === "Definition.ObjectFromBuffer" || op.kind === "Definition.EmptyObject") return { kind: "object", operation: op };
    if (op.kind === "Dyn.Ldobjbyname" || op.kind === "Dyn.Ldobjbyvalue") {
      const receiver = resolve(valueAt(op, "receiver"));
      const computed = resolve(valueAt(op, "key"));
      const key = op.kind === "Dyn.Ldobjbyname" ? literalString(op) : computed?.kind === "text" && computed.complete ? computed.value : undefined;
      if (receiver?.kind === "client" && key === "request") return { kind: "request", clientId: receiver.id };
      if (receiver?.kind !== "api" || !key) return;
      if (receiver.path.endsWith("http.RequestMethod") && METHODS.has(key))
        return { kind: "text", value: key, complete: true, pcs: pcs(op) };
      return { kind: "api", path: `${receiver.path}.${key}` };
    }
    if (/^Dyn.Call(?:this)?(?:[0-3]|range)$/.test(op.kind)) {
      const callee = resolve(valueAt(op, "callee"));
      if (callee?.kind === "api" && (callee.path === "http.createHttp" || callee.path === "network-kit.http.createHttp"))
        return { kind: "client", id: op.operationId, module: callee.path.startsWith("network-kit") ? "@kit.NetworkKit" : "@ohos.net.http" };
    }
    return undefined;
  };
  const modifiedClients = new Set<string>();
  for (const operation of operations) {
    if (!/(?:DefineProperty|Delobj|Stobj|Stown|SetPrototype)/i.test(operation.kind)) continue;
    const slot = valueAt(operation, "receiver") ?? valueAt(operation, "object");
    const receiver = resolve(slot);
    if (receiver?.kind === "client") modifiedClients.add(receiver.id);
  }
  const sites: RequestSite[] = [];
  for (const op of operations) {
    if (!/^Dyn.Callthis(?:[0-3]|range)$/.test(op.kind)) continue;
    const callee = resolve(valueAt(op, "callee")), receiver = resolve(valueAt(op, "receiver"));
    const at = pc(op);
    if (callee?.kind !== "request" || receiver?.kind !== "client" || callee.clientId !== receiver.id ||
        modifiedClients.has(receiver.id) || at === undefined || !Number.isSafeInteger(at) || at < 0) continue;
    const url = resolve(valueAt(op, "argument0"));
    const address: FieldEvidence = url?.kind !== "text" ? opaque("地址取决于运行时值或未覆盖的表达式") :
      { state: url.complete ? "resolved" : "partial", value: url.value, pcs: url.pcs,
        ...(url.complete ? {} : { reason: "仅恢复静态地址片段" }) };
    let method = opaque("方法未显式给出或无法静态确认");
    let fields = opaque("未取得可验证的本地选项对象");
    const opts = resolve(valueAt(op, "argument1"));
    if (opts?.kind === "object") {
      const properties = await localProperties(opts.operation, op);
      if (properties) {
        const methodField = properties.get("method");
        if (methodField?.text && METHODS.has(methodField.text))
          method = { state: "resolved", value: methodField.text, pcs: methodField.pcs };
        fields = { state: "resolved", value: [...properties.keys()].sort().join(", "), pcs: [...new Set(
          [...pcs(opts.operation), ...[...properties.values()].flatMap(property => property.pcs)])] };
      }
    }
    const id = createHash("sha256").update(JSON.stringify([input.artifactId, input.fn.entityKey, at])).digest("hex");
    sites.push({ id, kind: "request", artifactId: input.artifactId, entityKey: input.fn.entityKey, pc: at,
      module: receiver.module, logicalPath: unit.logicalPath, functionName: input.fn.displayName, address, method, fields });
  }
  return sites;

  async function localProperties(object: SirOperation, call: SirOperation) {
    if (object.blockId !== call.blockId || object.order >= call.order) return;
    const properties = new Map<string, { text?: string; pcs: readonly number[] }>();
    if (object.kind === "Definition.ObjectFromBuffer") {
      const key = object.payload.values.find(value => value.kind === "literal-array")?.rawEntityKey;
      const literal = key ? await input.readLiteral(key) : undefined;
      if (!literal || literal.literalArray.status !== "decoded") return;
      const strings = new Map(literal.referencedStrings.filter(item => item.decodeStatus === "exact").map(item => [item.entityId, item.displayText]));
      const values = literal.literalArray.values;
      if (values.length % 2 !== 0) return;
      for (let i = 0; i < values.length; i += 2) {
        const name = values[i]!, value = values[i + 1]!;
        const field = name.reference?.kind === "string" ? strings.get(name.reference.entityId ?? "") : undefined;
        if (field === undefined || value.tag.name === "METHOD" || properties.has(field)) return;
        const text = value.reference?.kind === "string" ? strings.get(value.reference.entityId ?? "") : undefined;
        properties.set(field, { ...(text === undefined ? {} : { text }), pcs: pcs(object) });
      }
    }
    const writes = new Set<SirOperation>();
    const aliases = [...object.resultValueIds], seen = new Set(aliases);
    for (let position = 0; position < aliases.length; position++) {
      const id = aliases[position]!;
      for (const use of uses.get(id) ?? []) {
        if (use === call || use.order >= call.order && use.blockId === call.blockId) continue;
        if (use.blockId !== call.blockId) return;
        if (use.kind === "Core.Move") {
          for (const alias of use.resultValueIds) if (!seen.has(alias)) { aliases.push(alias); seen.add(alias); }
        } else if (["Dyn.DefinePropertyByName", "Dyn.Stownbyname"].includes(use.kind) && valueAt(use, "receiver") === id) {
          if (valueAt(use, "value") === id) return;
          writes.add(use);
        } else {
          return;
        }
      }
    }
    for (const use of [...writes].sort((a, b) => a.order - b.order)) {
      const name = literalString(use);
      if (name === undefined) return;
      const fact = resolve(valueAt(use, "value"));
      properties.set(name, { ...(fact?.kind === "text" && fact.complete ? { text: fact.value } : {}),
        pcs: [...pcs(use), ...(fact?.kind === "text" ? fact.pcs : [])] });
    }
    return properties;
  }
}
