import type { CaseTrace, CorpusCase, CorpusStep, EncodedInput, TraceEvent, TraceValue } from "./model.js";
import { Script, createContext, type Context } from "node:vm";

export function encodeTraceValue(value: unknown): TraceValue {
  return new TraceEncoder().encode(value);
}

class TraceEncoder {
  readonly #ids = new Map<object, string>();
  #nextId = 1;

  encode(value: unknown, active = new Set<object>()): TraceValue {
    if (value === undefined) return { kind: "undefined" };
    if (value === null) return { kind: "null" };
    if (typeof value === "boolean") return { kind: "boolean", value };
    if (typeof value === "string") return { kind: "string", value };
    if (typeof value === "bigint") return { kind: "bigint", value: value.toString(10) };
    if (typeof value === "number") return { kind: "number", value: numberText(value) };
    if ((typeof value !== "object" && typeof value !== "function") || value === null)
      throw new Error(`Trace value type ${typeof value} is not supported.`);
    const object = value as object;
    let id = this.#ids.get(object);
    if (id === undefined) { id = `o${this.#nextId++}`; this.#ids.set(object, id); }
    if (active.has(object)) return { kind: "reference", id };
    const nextActive = new Set(active); nextActive.add(object);
    const descriptors = Object.getOwnPropertyDescriptors(object);
    const properties = Object.keys(descriptors).sort().map((key) => {
      const descriptor = descriptors[key]!;
      if (!("value" in descriptor)) throw new Error(`Trace cannot invoke accessor property ${key}.`);
      return { key, value: this.encode(descriptor.value, nextActive) };
    });
    const tag = Array.isArray(object) ? "Array" : object.constructor?.name ?? "Object";
    return { kind: "object", id, tag, properties };
  }
}

export function runHostCases(source: string, exportExpression: string, cases: readonly CorpusCase[],
                             timeoutMs = 1_000): readonly CaseTrace[] {
  const context = createContext(Object.create(null));
  new Script(`${source}\n;globalThis.__arkreverseApi = ${exportExpression};`, { filename: "corpus-source.js" })
    .runInContext(context, { timeout: timeoutMs });
  return cases.map((testCase) => runCase(context, testCase, timeoutMs));
}

/** Run the same controlled case DSL against an already loaded repository module. */
export function runApiCases(api: Readonly<Record<string, unknown>>, cases: readonly CorpusCase[]): readonly CaseTrace[] {
  return cases.map((testCase) => runApiCase(api, testCase));
}

function runCase(base: Context, testCase: CorpusCase, timeoutMs: number): CaseTrace {
  const context = createContext(Object.create(null));
  context.__arkreverseApi = base.__arkreverseApi;
  context.__bindings = Object.create(null);
  const encoder = new TraceEncoder(); const events: TraceEvent[] = [];
  for (const step of testCase.steps) {
    try { events.push(runStep(context, step, encoder, timeoutMs)); }
    catch (error) {
      events.push({ stepId: step.stepId, kind: "throw", value: encoder.encode(errorTrace(error)) });
      break;
    }
  }
  return { caseId: testCase.caseId, events };
}

function runApiCase(api: Readonly<Record<string, unknown>>, testCase: CorpusCase): CaseTrace {
  const bindings: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  const encoder = new TraceEncoder(); const events: TraceEvent[] = [];
  for (const step of testCase.steps) {
    try {
      if (step.kind === "observe") {
        events.push({ stepId: step.stepId, kind: "observe", value: encoder.encode(bindings[step.binding]) });
        continue;
      }
      if (step.kind === "same-identity") {
        events.push({ stepId: step.stepId, kind: "same-identity",
          value: encoder.encode(bindings[step.left] === bindings[step.right]) });
        continue;
      }
      const target = api[step.exportName];
      if (typeof target !== "function") throw new Error(`Corpus export ${step.exportName} is not callable.`);
      const args = step.args.map(decodeInput);
      const result = step.kind === "construct" ? Reflect.construct(target, args) :
        Reflect.apply(target, step.receiver === undefined ? undefined : bindings[step.receiver], args);
      if (step.saveAs !== undefined) bindings[step.saveAs] = result;
      events.push({ stepId: step.stepId, kind: "return", value: encoder.encode(result) });
    } catch (error) {
      events.push({ stepId: step.stepId, kind: "throw", value: encoder.encode(errorTrace(error)) });
      break;
    }
  }
  return { caseId: testCase.caseId, events };
}

function errorTrace(error: unknown): { readonly name: string; readonly message: string } {
  if (typeof error === "object" && error !== null) {
    const value = error as { readonly name?: unknown; readonly message?: unknown };
    if (typeof value.name === "string" && typeof value.message === "string") {
      return { name: value.name, message: value.message };
    }
  }
  return { name: "ThrownValue", message: String(error) };
}

function runStep(context: Context, step: CorpusStep, encoder: TraceEncoder, timeoutMs: number): TraceEvent {
  if (step.kind === "observe") return { stepId: step.stepId, kind: "observe",
    value: encoder.encode(context.__bindings[step.binding]) };
  if (step.kind === "same-identity") return { stepId: step.stepId, kind: "same-identity",
    value: encoder.encode(context.__bindings[step.left] === context.__bindings[step.right]) };
  context.__args = step.args.map(decodeInput);
  context.__exportName = step.exportName;
  context.__receiver = step.kind === "call" && step.receiver !== undefined ? context.__bindings[step.receiver] : undefined;
  const expression = step.kind === "construct"
    ? "Reflect.construct(globalThis.__arkreverseApi[globalThis.__exportName], globalThis.__args)"
    : "Reflect.apply(globalThis.__arkreverseApi[globalThis.__exportName], globalThis.__receiver, globalThis.__args)";
  context.__stepResult = new Script(expression, { filename: `corpus-step-${step.stepId}.js` })
    .runInContext(context, { timeout: timeoutMs });
  if (step.saveAs !== undefined) context.__bindings[step.saveAs] = context.__stepResult;
  return { stepId: step.stepId, kind: "return", value: encoder.encode(context.__stepResult) };
}

function decodeInput(value: EncodedInput): unknown {
  if (isEncodedArray(value)) return value.map(decodeInput);
  if (value !== null && typeof value === "object") {
    if (value.kind === "number") return value.value === "-0" ? -0 : value.value === "NaN" ? Number.NaN :
      value.value === "Infinity" ? Infinity : -Infinity;
    if (value.kind === "bigint") return BigInt(value.value);
    if (value.kind === "object") return Object.fromEntries(Object.entries(value.properties).map(([key, item]) =>
      [key, decodeInput(item)]));
  }
  return value;
}

function isEncodedArray(value: EncodedInput): value is readonly EncodedInput[] { return Array.isArray(value); }

function numberText(value: number): string {
  if (Object.is(value, -0)) return "-0";
  if (Number.isNaN(value)) return "NaN";
  if (value === Infinity) return "Infinity";
  if (value === -Infinity) return "-Infinity";
  return String(value);
}
