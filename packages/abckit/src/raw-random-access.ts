import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { resolve } from "node:path";
import { createEntityKey } from "./entity-key.js";
import { readAbcHeader } from "./abc-header.js";
import { sha256File } from "./file-digest.js";
import { createRawMethodEnricher } from "./raw.js";
import type { RawAbcCode, RawAbcDiagnostic, RawAbcInstruction, RawAbcLiteralArray, RawAbcMethod,
  RawAbcString } from "./raw-model.js";
import { loadBytecodeSemanticsCatalog, loadBytecodeSemanticsCatalogForVersion } from "./semantics.js";
import {
  nativeExecutableName,
  nativeSubprocessEnv,
  resolveNativeInvocation,
  resolveRuntimeRoot,
} from "./runtime-root.js";
import { StrictLfLineReader } from "./strict-lf-lines.js";

const workspace = resolveRuntimeRoot(import.meta.url);
const defaultRawWorker = resolve(workspace, nativeExecutableName("build/dev/native/arkr-raw-inspect"));

export interface RawFunctionLocator {
  readonly entityKey: string;
  readonly entityId: string;
  readonly recordEntityId: string;
}

export interface RawFunctionPageOptions {
  readonly instructionOffset?: number;
  readonly instructionLimit?: number;
  readonly includeCodeBytes?: boolean;
}

export interface RawInstructionPage {
  readonly offset: number;
  readonly limit: number;
  readonly returned: number;
  readonly total: number;
  readonly hasMore: boolean;
}

export interface RawFunctionPageCode extends Omit<RawAbcCode, "bytesBase64" | "decode"> {
  readonly bytesBase64?: string;
  readonly decode: RawAbcCode["decode"] & { readonly page: RawInstructionPage };
}

export interface RawFunctionPageMethod extends Omit<RawAbcMethod, "code"> {
  readonly code: RawFunctionPageCode | null;
}

export interface RawFunctionPageResult {
  readonly schemaVersion: 1;
  readonly kind: "raw-function-page";
  readonly function: RawFunctionPageMethod;
  readonly referencedStrings: readonly RawAbcString[];
  readonly referencedLiteralArrays: readonly { readonly entityId: string; readonly entityKey: string }[];
  readonly diagnostics: readonly RawAbcDiagnostic[];
}

export interface RawCatalogFunction {
  readonly entityId: string;
  readonly entityKey: string;
  readonly recordEntityId: string;
  readonly name: string;
  readonly external: boolean;
  readonly hasBody: boolean;
  readonly instructionCount: number;
  readonly instructionCountComplete: boolean;
  readonly totalCodeBytes: string;
  readonly debug: { readonly sourceFile: string | null; readonly lineStart: number | null };
}

export interface RawCatalogRecord {
  readonly entityId: string;
  readonly name: string;
  readonly external: boolean;
  readonly module: boolean;
  readonly methods: readonly RawCatalogFunction[];
  readonly moduleBindings?: {
    readonly moduleRequests?: readonly string[];
    readonly moduleRecordEntityId: string;
    readonly imports: readonly Record<string, unknown>[];
    readonly exports: readonly Record<string, unknown>[];
  } | null;
}

export interface RawRecordCatalogPage {
  readonly schemaVersion: 1;
  readonly kind: "raw-record-catalog-page";
  readonly offset: number;
  readonly limit: number;
  readonly returned: number;
  readonly total: number;
  readonly hasMore: boolean;
  readonly records: readonly RawCatalogRecord[];
}

export interface RawFunctionReadOptions {
  readonly instructionPageSize?: number;
  readonly includeCodeBytes?: boolean;
  readonly signal?: AbortSignal;
}

export interface RawFunctionResult {
  readonly schemaVersion: 1;
  readonly kind: "raw-function";
  readonly function: RawAbcMethod;
  readonly referencedStrings: readonly RawAbcString[];
  readonly referencedLiteralArrays: readonly { readonly entityId: string; readonly entityKey: string }[];
  readonly diagnostics: readonly RawAbcDiagnostic[];
}

export interface RawLiteralArrayResult {
  readonly schemaVersion: 1;
  readonly kind: "raw-literal-array";
  readonly literalArray: RawAbcLiteralArray;
  readonly referencedStrings: readonly RawAbcString[];
  readonly referencedLiteralArrays: readonly { readonly entityId: string; readonly entityKey: string }[];
  readonly diagnostics: readonly RawAbcDiagnostic[];
}

export interface AbcRandomAccessOptions {
  readonly workerPath?: string;
  readonly locators?: readonly RawFunctionLocator[];
  readonly requestTimeoutMs?: number;
  readonly maxResponseBytes?: number;
}

interface PendingRequest {
  readonly resolve: (value: Record<string, unknown>) => void;
  readonly reject: (error: Error) => void;
  readonly timer: NodeJS.Timeout;
}

/** Persistent, bounded random access to raw functions in one ABC file. */
export class AbcRandomAccessSession {
  readonly inputPath: string;
  readonly artifactId: string;
  readonly formatNamespace: string;
  /** Null means the native reader deliberately skipped whole-file enumeration at startup. */
  readonly functionCount: number | null;

  private readonly child: ChildProcessWithoutNullStreams;
  private readonly lines: StrictLfLineReader;
  private readonly locators = new Map<string, { readonly entityId: string; readonly recordEntityId: string }>();
  private readonly availableLiteralArrayIds = new Set<string>();
  private readonly pending = new Map<string, PendingRequest>();
  private readonly enrichMethod: (method: RawAbcMethod) => RawAbcMethod;
  private readonly requestTimeoutMs: number;
  private readonly maxResponseBytes: number;
  private nextRequestId = 1;
  private closed = false;
  private stderr = "";

  private constructor(inputPath: string, artifactId: string, formatNamespace: string,
                      functionCount: number | null, child: ChildProcessWithoutNullStreams,
                      lines: StrictLfLineReader, enrichMethod: (method: RawAbcMethod) => RawAbcMethod,
                      options: AbcRandomAccessOptions) {
    this.inputPath = inputPath;
    this.artifactId = artifactId;
    this.formatNamespace = formatNamespace;
    this.functionCount = functionCount;
    this.child = child;
    this.lines = lines;
    this.enrichMethod = enrichMethod;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 30_000;
    this.maxResponseBytes = options.maxResponseBytes ?? 32 * 1024 * 1024;
    this.registerLocators(options.locators ?? []);
  }

  static async open(path: string, options: AbcRandomAccessOptions = {}): Promise<AbcRandomAccessSession> {
    const inputPath = resolve(path);
    const [header, artifactId] = await Promise.all([readAbcHeader(inputPath), sha256File(inputPath)]);
    const catalog = await loadBytecodeSemanticsCatalogForVersion(header.versionText) ??
      await loadBytecodeSemanticsCatalog();
    if (catalog.isaVersion !== header.versionText) {
      throw new Error(`No matching bytecode semantics profile for ABC ${header.versionText}`);
    }
    const worker = options.workerPath ?? process.env.ARKREVERSE_RAW_INSPECTOR ?? defaultRawWorker;
    const invocation = resolveNativeInvocation(worker, ["--serve", inputPath]);
    const child = spawn(invocation.file, invocation.args, {
      stdio: ["pipe", "pipe", "pipe"],
      env: nativeSubprocessEnv(),
    });
    const lines = new StrictLfLineReader(child.stdout, options.maxResponseBytes ?? 32 * 1024 * 1024);
    const ready = await waitForReady(child, lines, options.requestTimeoutMs ?? 30_000);
    const formatNamespace = `panda-abc:dynamic:${header.versionText}`;
    const session = new AbcRandomAccessSession(inputPath, artifactId, formatNamespace,
      ready.functionCount, child, lines, createRawMethodEnricher(catalog, artifactId), options);
    session.bind();
    return session;
  }

  registerLocators(locators: readonly RawFunctionLocator[]): void {
    for (const locator of locators) {
      const expected = createEntityKey({ artifactId: this.artifactId, formatNamespace: this.formatNamespace,
        entityKind: "function", rawEntityId: locator.entityId });
      if (expected !== locator.entityKey) throw new Error(`Function locator does not belong to this ABC: ${locator.entityKey}`);
      const previous = this.locators.get(locator.entityKey);
      if (previous !== undefined && (previous.entityId !== locator.entityId ||
          previous.recordEntityId !== locator.recordEntityId)) {
        throw new Error(`Function locator is ambiguous: ${locator.entityKey}`);
      }
      if (!/^(0|[1-9][0-9]*)$/.test(locator.recordEntityId)) {
        throw new Error(`Function locator has invalid recordEntityId: ${locator.entityKey}`);
      }
      this.locators.set(locator.entityKey, { entityId: locator.entityId, recordEntityId: locator.recordEntityId });
    }
  }

  /** Enumerates lightweight records and function locators without decoding or retaining instruction JSON. */
  async readRecordCatalogPage(options: { readonly recordOffset?: number; readonly recordLimit?: number; readonly recordEntityId?: string } = {}):
  Promise<RawRecordCatalogPage> {
    const recordEntityId = options.recordEntityId;
    if (recordEntityId !== undefined && !canonicalEntityId(recordEntityId)) throw new Error("Invalid recordEntityId");
    const recordOffset = recordEntityId === undefined ? nonNegativeInteger(options.recordOffset ?? 0, "recordOffset") : 0;
    const recordLimit = recordEntityId === undefined ? positiveInteger(options.recordLimit ?? 20, "recordLimit", 100) : 1;
    const response = await this.request({ operation: "enumerate-records-page", recordOffset, recordLimit,
      ...(recordEntityId === undefined ? {} : { recordEntityId }) });
    if (response.kind === "raw-random-access-error") {
      throw new Error(`${String(response.code)}: ${String(response.message)}`);
    }
    if (response.kind !== "raw-record-catalog-page" || !Array.isArray(response.records) ||
        !Number.isSafeInteger(response.offset) || !Number.isSafeInteger(response.limit) ||
        !Number.isSafeInteger(response.returned) || !Number.isSafeInteger(response.total) ||
        typeof response.hasMore !== "boolean") {
      throw new Error("Raw random-access worker returned an invalid record catalog page");
    }
    const records = (response.records as unknown[]).map((value): RawCatalogRecord => {
      if (!isRecord(value) || !canonicalEntityId(value.entityId) || typeof value.name !== "string" ||
          typeof value.external !== "boolean" || typeof value.module !== "boolean" || !Array.isArray(value.methods)) {
        throw new Error("Raw random-access worker returned an invalid catalog record");
      }
      const recordEntityId = value.entityId;
      const methods = value.methods.map((item): RawCatalogFunction => {
        if (!isRecord(item) || !canonicalEntityId(item.entityId) || item.classEntityId !== recordEntityId ||
            typeof item.name !== "string" || typeof item.external !== "boolean" ||
            typeof item.hasBody !== "boolean" || !Number.isSafeInteger(item.instructionCount) ||
            (item.instructionCount as number) < 0 || typeof item.instructionCountComplete !== "boolean" ||
            !canonicalEntityId(item.totalCodeBytes) || !isRecord(item.debug) ||
            !(item.debug.sourceFile === null || typeof item.debug.sourceFile === "string") ||
            !(item.debug.lineStart === null || Number.isSafeInteger(item.debug.lineStart))) {
          throw new Error("Raw random-access worker returned an invalid catalog function");
        }
        const entityId = item.entityId;
        const entityKey = createEntityKey({ artifactId: this.artifactId, formatNamespace: this.formatNamespace,
          entityKind: "function", rawEntityId: entityId });
        return { entityId, entityKey, recordEntityId, name: item.name, external: item.external,
          hasBody: item.hasBody, instructionCount: item.instructionCount as number,
          instructionCountComplete: item.instructionCountComplete, totalCodeBytes: item.totalCodeBytes,
          debug: { sourceFile: item.debug.sourceFile as string | null,
            lineStart: item.debug.lineStart as number | null } };
      });
      this.registerLocators(methods.map(item => ({ entityKey: item.entityKey, entityId: item.entityId,
        recordEntityId: item.recordEntityId })));
      const bindings = value.moduleBindings;
      if (bindings !== undefined && bindings !== null && (!isRecord(bindings) ||
          !canonicalEntityId(bindings.moduleRecordEntityId) || !Array.isArray(bindings.imports) || !Array.isArray(bindings.exports) ||
          (bindings.moduleRequests !== undefined && (!Array.isArray(bindings.moduleRequests) ||
            bindings.moduleRequests.some(request => typeof request !== "string" || request.length === 0)))))
        throw new Error("Invalid module binding metadata");
      return { entityId: recordEntityId, name: value.name, external: value.external,
        module: value.module, methods,
        moduleBindings: bindings as RawCatalogRecord["moduleBindings"] ?? null };
    });
    const offset = response.offset as number; const limit = response.limit as number;
    const returned = response.returned as number; const total = response.total as number;
    if ((recordEntityId !== undefined && (records.length !== 1 || records[0]?.entityId !== recordEntityId || total !== 1)) ||
        records.length !== returned || offset !== recordOffset || limit !== recordLimit ||
        returned < 0 || total < returned || response.hasMore !== (offset + returned < total)) {
      throw new Error("Raw random-access worker returned inconsistent record catalog pagination");
    }
    return { schemaVersion: 1, kind: "raw-record-catalog-page", offset,
      limit, returned, total,
      hasMore: response.hasMore, records };
  }

  async readFunctionPage(entityKey: string, options: RawFunctionPageOptions = {}): Promise<RawFunctionPageResult> {
    const locator = this.locators.get(entityKey);
    if (locator === undefined) throw new Error(`Unknown function EntityKey: ${entityKey}`);
    const { entityId, recordEntityId } = locator;
    const instructionOffset = nonNegativeInteger(options.instructionOffset ?? 0, "instructionOffset");
    const instructionLimit = positiveInteger(options.instructionLimit ?? 200, "instructionLimit", 1000);
    let response: Record<string, unknown>;
    try {
      response = await this.request({ operation: "read-function-page", entityId, recordEntityId,
        instructionOffset, instructionLimit, includeCodeBytes: options.includeCodeBytes ?? false });
    } catch (error) {
      throw new Error(`Failed to read function ${entityId} at instruction offset ${instructionOffset}: ${
        error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
    if (response.kind === "raw-random-access-error") {
      throw new Error(`${String(response.code)}: ${String(response.message)}`);
    }
    if (response.kind !== "raw-function-page" || !isRecord(response.function) ||
        !Array.isArray(response.referencedStrings) || !Array.isArray(response.referencedLiteralArrayEntityIds) ||
        !Array.isArray(response.diagnostics)) throw new Error("Raw random-access worker returned an invalid function page");
    const rawMethod = response.function as unknown as RawAbcMethod;
    if (rawMethod.entityId !== entityId) throw new Error("Raw random-access worker returned the wrong function");
    const method = this.enrichMethod(rawMethod) as RawFunctionPageMethod;
    const strings = (response.referencedStrings as unknown as RawAbcString[]).map((value) => ({ ...value,
      entityKey: createEntityKey({ artifactId: this.artifactId, formatNamespace: this.formatNamespace,
        entityKind: "string", rawEntityId: value.entityId }),
    }));
    const referencedLiteralArrays = (response.referencedLiteralArrayEntityIds as unknown[]).map((value) => {
      if (typeof value !== "string" || !/^(0|[1-9][0-9]*)$/.test(value)) {
        throw new Error("Raw random-access worker returned an invalid literal-array reference");
      }
      return { entityId: value, entityKey: createEntityKey({ artifactId: this.artifactId,
        formatNamespace: this.formatNamespace, entityKind: "literal-array", rawEntityId: value }) };
    });
    for (const value of referencedLiteralArrays) this.availableLiteralArrayIds.add(value.entityId);
    return { schemaVersion: 1, kind: "raw-function-page", function: method,
      referencedStrings: strings, referencedLiteralArrays,
      diagnostics: response.diagnostics as unknown as RawAbcDiagnostic[] };
  }

  /** Reads one complete function through bounded pages without enumerating or retaining the whole ABC. */
  async readFunction(entityKey: string, options: RawFunctionReadOptions = {}): Promise<RawFunctionResult> {
    const pageSize = positiveInteger(options.instructionPageSize ?? 1000, "instructionPageSize", 1000);
    let first: RawFunctionPageMethod | undefined;
    const instructions: RawAbcInstruction[] = [];
    const strings = new Map<string, RawAbcString>();
    const literalArrays = new Map<string, { readonly entityId: string; readonly entityKey: string }>();
    const diagnostics = new Map<string, RawAbcDiagnostic>();
    let offset = 0;
    while (true) {
      if (options.signal?.aborted === true) {
        throw options.signal.reason ?? new Error("Raw function read cancelled");
      }
      const page = await this.readFunctionPage(entityKey, { instructionOffset: offset,
        instructionLimit: pageSize, includeCodeBytes: options.includeCodeBytes === true && offset === 0 });
      first ??= page.function;
      instructions.push(...(page.function.code?.decode.instructions ?? []));
      for (const value of page.referencedStrings) strings.set(value.entityId, value);
      for (const value of page.referencedLiteralArrays) literalArrays.set(value.entityId, value);
      for (const value of page.diagnostics) diagnostics.set(JSON.stringify(value), value);
      const pageInfo = page.function.code?.decode.page;
      if (pageInfo === undefined || !pageInfo.hasMore) break;
      if (pageInfo.returned === 0) throw new Error(`Instruction pagination made no progress for ${entityKey}`);
      offset += pageInfo.returned;
    }
    if (first === undefined) throw new Error(`Raw reader returned no function for ${entityKey}`);
    let method: RawAbcMethod;
    if (first.code === null) method = first as RawAbcMethod;
    else {
      const { page: _page, ...decode } = first.code.decode;
      method = { ...first, code: { ...first.code, bytesBase64: first.code.bytesBase64 ?? "",
        decode: { ...decode, instructions } } };
    }
    return { schemaVersion: 1, kind: "raw-function", function: method,
      referencedStrings: [...strings.values()], referencedLiteralArrays: [...literalArrays.values()],
      diagnostics: [...diagnostics.values()] };
  }

  /** Reads a literal array only after a trusted function page has exposed its entity ID. */
  async readLiteralArray(entityId: string): Promise<RawLiteralArrayResult> {
    if (!this.availableLiteralArrayIds.has(entityId)) {
      throw new Error(`Unknown or unreferenced literal-array entity ID: ${entityId}`);
    }
    const response = await this.request({ operation: "read-literal-array", entityId });
    if (response.kind === "raw-random-access-error") {
      throw new Error(`${String(response.code)}: ${String(response.message)}`);
    }
    if (response.kind !== "raw-literal-array" || !isRecord(response.literalArray) ||
        !Array.isArray(response.referencedStrings) || !Array.isArray(response.referencedLiteralArrayEntityIds) ||
        !Array.isArray(response.diagnostics)) throw new Error("Raw random-access worker returned an invalid literal array");
    const raw = response.literalArray as unknown as RawAbcLiteralArray;
    if (raw.entityId !== entityId || !Array.isArray(raw.values)) {
      throw new Error("Raw random-access worker returned the wrong literal array");
    }
    const entityKey = (kind: "function" | "string" | "literal-array", rawEntityId: string): string =>
      createEntityKey({ artifactId: this.artifactId, formatNamespace: this.formatNamespace,
        entityKind: kind, rawEntityId });
    const literalArray: RawAbcLiteralArray = { ...raw, entityKey: entityKey("literal-array", entityId),
      values: raw.values.map((value) => value.reference?.entityId === null || value.reference === undefined
        ? value : { ...value, reference: { ...value.reference,
          entityKey: entityKey(value.reference.kind === "method" ? "function" : value.reference.kind,
            value.reference.entityId) } }) };
    const referencedStrings = (response.referencedStrings as unknown as RawAbcString[]).map((value) => ({ ...value,
      entityKey: entityKey("string", value.entityId) }));
    const referencedLiteralArrays = (response.referencedLiteralArrayEntityIds as unknown[]).map((value) => {
      if (typeof value !== "string" || !/^(0|[1-9][0-9]*)$/.test(value)) {
        throw new Error("Raw random-access worker returned an invalid nested literal-array reference");
      }
      this.availableLiteralArrayIds.add(value);
      return { entityId: value, entityKey: entityKey("literal-array", value) };
    });
    return { schemaVersion: 1, kind: "raw-literal-array", literalArray, referencedStrings,
      referencedLiteralArrays, diagnostics: response.diagnostics as unknown as RawAbcDiagnostic[] };
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.lines.close();
    this.child.stdin.end();
    await new Promise<void>((resolveClose) => {
      if (this.child.exitCode !== null) resolveClose();
      else this.child.once("close", () => resolveClose());
    });
    this.rejectPending(new Error("Raw random-access session closed"));
  }

  private bind(): void {
    this.child.stderr.on("data", (chunk: Buffer) => {
      if (this.stderr.length < 64 * 1024) this.stderr += chunk.toString("utf8").slice(0, 64 * 1024 - this.stderr.length);
    });
    this.lines.on("line", (line) => this.receive(line));
    this.lines.on("lineError", (error: Error) => {
      this.rejectPending(error); this.child.kill("SIGKILL");
    });
    this.child.stdin.on("error", (error) => this.rejectPending(error));
    this.child.once("error", (error) => this.rejectPending(error));
    this.child.once("close", (code, signal) => {
      this.closed = true;
      this.rejectPending(new Error(`Raw random-access worker stopped (${signal ?? code ?? "unknown"})${
        this.stderr.length === 0 ? "" : `: ${this.stderr.trim()}`}`));
    });
  }

  private async request(value: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (this.closed || !this.child.stdin.writable) throw new Error("Raw random-access session is closed");
    const requestId = String(this.nextRequestId++);
    const result = new Promise<Record<string, unknown>>((resolveRequest, rejectRequest) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        rejectRequest(new Error(`Raw random-access request timed out after ${this.requestTimeoutMs} ms`));
      }, this.requestTimeoutMs);
      this.pending.set(requestId, { resolve: resolveRequest, reject: rejectRequest, timer });
    });
    try {
      await new Promise<void>((resolveWrite, rejectWrite) => this.child.stdin.write(
        `${JSON.stringify({ requestId, ...value })}\n`, (error) => error ? rejectWrite(error) : resolveWrite()));
    } catch (error) {
      const pending = this.pending.get(requestId);
      if (pending !== undefined) { clearTimeout(pending.timer); this.pending.delete(requestId); pending.reject(
        error instanceof Error ? error : new Error(String(error))); }
    }
    return result;
  }

  private receive(line: string): void {
    if (Buffer.byteLength(line) > this.maxResponseBytes) {
      this.rejectPending(new Error(`Raw random-access response exceeds ${this.maxResponseBytes} bytes`));
      this.child.kill("SIGKILL"); return;
    }
    let value: unknown;
    try { value = JSON.parse(line); }
    catch (error) {
      this.rejectPending(new Error(`Raw random-access worker returned invalid JSON (${Buffer.byteLength(line)} bytes): ${
        error instanceof Error ? error.message : String(error)}`));
      this.child.kill("SIGKILL"); return;
    }
    if (!isRecord(value) || typeof value.requestId !== "string") return;
    const pending = this.pending.get(value.requestId);
    if (pending === undefined) return;
    clearTimeout(pending.timer); this.pending.delete(value.requestId); pending.resolve(value);
  }

  private rejectPending(error: Error): void {
    for (const request of this.pending.values()) { clearTimeout(request.timer); request.reject(error); }
    this.pending.clear();
  }
}

async function waitForReady(child: ChildProcessWithoutNullStreams, lines: StrictLfLineReader,
                            timeoutMs: number): Promise<{ readonly functionCount: number | null }> {
  return await new Promise((resolveReady, rejectReady) => {
    const timer = setTimeout(() => finish(new Error(`Raw random-access worker did not become ready in ${timeoutMs} ms`)), timeoutMs);
    const onLine = (line: string) => {
      let value: unknown;
      try { value = JSON.parse(line); } catch { finish(new Error("Raw random-access worker returned invalid readiness JSON")); return; }
      if (!isRecord(value) || value.kind !== "raw-random-access-ready" || value.schemaVersion !== 1 ||
          value.protocolVersion !== 2 || value.enumeration !== "lazy" || value.functionCount !== null) {
        finish(new Error("Raw random-access worker returned an invalid readiness response")); return;
      }
      finish(null, { functionCount: null });
    };
    const onError = (error: Error) => finish(error);
    const onLineError = (error: Error) => finish(error);
    const onClose = (code: number | null, signal: NodeJS.Signals | null) =>
      finish(new Error(`Raw random-access worker stopped before readiness (${signal ?? code ?? "unknown"})`));
    const finish = (error: Error | null, value?: { readonly functionCount: number | null }) => {
      clearTimeout(timer); lines.off("line", onLine); lines.off("lineError", onLineError);
      child.off("error", onError); child.off("close", onClose);
      if (error === null) resolveReady(value!); else { child.kill("SIGKILL"); rejectReady(error); }
    };
    lines.once("line", onLine); lines.once("lineError", onLineError);
    child.once("error", onError); child.once("close", onClose);
  });
}

function nonNegativeInteger(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`${label} must be a non-negative integer`);
  return value;
}

function positiveInteger(value: number, label: string, maximum: number): number {
  if (!Number.isSafeInteger(value) || value <= 0 || value > maximum) {
    throw new Error(`${label} must be an integer between 1 and ${maximum}`);
  }
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function canonicalEntityId(value: unknown): value is string {
  return typeof value === "string" && /^(0|[1-9][0-9]*)$/.test(value);
}
