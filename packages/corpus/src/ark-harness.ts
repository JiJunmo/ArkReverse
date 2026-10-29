import type { CaseTrace, CorpusCase, CorpusStep, EncodedInput } from "./model.js";

export const ARK_TRACE_PREFIX = "__ARKREVERSE_TRACE__";

export function buildArkHarness(source: string, exportExpression: string, cases: readonly CorpusCase[]): string {
  return `${source}\n
const __arkreverseApi = ${exportExpression};
function __arkreverseNumberText(value) {
  if (Object.is(value, -0)) return "-0";
  if (Number.isNaN(value)) return "NaN";
  if (value === Infinity) return "Infinity";
  if (value === -Infinity) return "-Infinity";
  return String(value);
}
function __arkreverseEncoder() {
  const ids = new Map(); let nextId = 1;
  function encode(value, active) {
    if (value === undefined) return { kind: "undefined" };
    if (value === null) return { kind: "null" };
    if (typeof value === "boolean") return { kind: "boolean", value: value };
    if (typeof value === "string") return { kind: "string", value: value };
    if (typeof value === "bigint") return { kind: "bigint", value: value.toString(10) };
    if (typeof value === "number") return { kind: "number", value: __arkreverseNumberText(value) };
    if (typeof value !== "object" && typeof value !== "function") throw new Error("Unsupported trace value");
    let id = ids.get(value); if (id === undefined) { id = "o" + nextId++; ids.set(value, id); }
    if (active.has(value)) return { kind: "reference", id: id };
    const nested = new Set(active); nested.add(value);
    const descriptors = Object.getOwnPropertyDescriptors(value);
    const properties = Object.keys(descriptors).sort().map(function (key) {
      const descriptor = descriptors[key];
      if (!("value" in descriptor)) throw new Error("Trace cannot invoke accessor property " + key + ".");
      return { key: key, value: encode(descriptor.value, nested) };
    });
    const tag = Array.isArray(value) ? "Array" : (value.constructor ? value.constructor.name : "Object");
    return { kind: "object", id: id, tag: tag, properties: properties };
  }
  return { encode: function (value) { return encode(value, new Set()); } };
}
const __arkreverseTraces = [];
${cases.map(caseSource).join("\n")}
print(${JSON.stringify(ARK_TRACE_PREFIX)} + JSON.stringify(__arkreverseTraces));
`;
}

export function parseArkTrace(output: string): readonly CaseTrace[] {
  const lines = output.split(/\r?\n/).filter((line) => line.startsWith(ARK_TRACE_PREFIX));
  if (lines.length !== 1) throw new Error(`Ark runtime emitted ${lines.length} trace records; expected one.`);
  const value = JSON.parse(lines[0]!.slice(ARK_TRACE_PREFIX.length)) as unknown;
  if (!Array.isArray(value)) throw new Error("Ark runtime trace payload is not an array.");
  return value as readonly CaseTrace[];
}

function caseSource(testCase: CorpusCase): string {
  return `{
  const __bindings = Object.create(null); const __events = []; const __encoder = __arkreverseEncoder();
  let __stepId = "";
  try {
${testCase.steps.map(stepSource).join("\n")}
  } catch (error) {
    __events.push({ stepId: __stepId, kind: "throw", value: __encoder.encode({
      name: error instanceof Error ? error.name : "ThrownValue",
      message: error instanceof Error ? error.message : String(error)
    }) });
  }
  __arkreverseTraces.push({ caseId: ${JSON.stringify(testCase.caseId)}, events: __events });
}`;
}

function stepSource(step: CorpusStep): string {
  const prefix = `    __stepId = ${JSON.stringify(step.stepId)};`;
  if (step.kind === "observe") return `${prefix}
    __events.push({ stepId: __stepId, kind: "observe", value: __encoder.encode(__bindings[${JSON.stringify(step.binding)}]) });`;
  if (step.kind === "same-identity") return `${prefix}
    __events.push({ stepId: __stepId, kind: "same-identity", value: __encoder.encode(
      __bindings[${JSON.stringify(step.left)}] === __bindings[${JSON.stringify(step.right)}]) });`;
  const args = `[${step.args.map(inputSource).join(", ")}]`;
  const invocation = step.kind === "construct"
    ? `Reflect.construct(__arkreverseApi[${JSON.stringify(step.exportName)}], ${args})`
    : `Reflect.apply(__arkreverseApi[${JSON.stringify(step.exportName)}], ${step.receiver === undefined ? "undefined" :
      `__bindings[${JSON.stringify(step.receiver)}]`}, ${args})`;
  const save = step.saveAs === undefined ? "" : `\n    __bindings[${JSON.stringify(step.saveAs)}] = __result;`;
  return `${prefix}
    { const __result = ${invocation};${save}
      __events.push({ stepId: __stepId, kind: "return", value: __encoder.encode(__result) }); }`;
}

function inputSource(value: EncodedInput): string {
  if (Array.isArray(value)) return `[${value.map((item) => inputSource(item)).join(", ")}]`;
  if (value !== null && typeof value === "object") {
    if ("kind" in value && value.kind === "number") return value.value;
    if ("kind" in value && value.kind === "bigint") return `BigInt(${JSON.stringify(value.value)})`;
    if ("kind" in value && value.kind === "object") return `{${Object.entries(value.properties).map(([key, item]) =>
      `${JSON.stringify(key)}:${inputSource(item)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}
