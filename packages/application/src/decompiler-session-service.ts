import {
  AbcRandomAccessSession,
  buildBytecodeCfg,
  createEntityKey,
  decodeModifiedUtf8Base64,
  loadBytecodeSemanticsCatalogForVersion,
  readAbcHeader,
  toRawSnapshotFunction,
  validateBytecodeCfg,
  type RawAbcLiteralArray,
  type RawAbcString,
} from "@arkreverse/abckit";
import { printJavaScriptApplication, type JavaScriptApplicationUnit, type JavaScriptApplicationFunctionResult, type SourcePoint,
  type SourceSpan } from "@arkreverse/printer";
import {
  buildRecoveryContextV1,
  recoverClassBaseEvidenceV1,
  resolveClassBaseEvidenceV1,
  recoverMemberDefinitions,
  valueOriginResolver,
  validateRecoveryContextV1,
  type FunctionDefinitionSiteInputV1,
  type FunctionEnvironmentEventInputV1,
  type LiteralArrayInputV1,
  type RecoveryContextV1,
  type RecoveryFunctionInputV1,
  type RecoveryModuleInputV1,
} from "@arkreverse/recover";
import type { ReadableSourceMetadata } from "@arkreverse/source";
import { generateReadableUnit } from "./readable-unit-generation.js";
import {
  buildRawCfgReferenceGraph,
  buildSir,
  canonicalHash,
  compareText,
  importRawCfgFunction,
  lowerSir,
  planLoweredSir,
  type SirFunction,
  type SirProgramV1,
  type SirReferenceGraph,
} from "@arkreverse/sir";
import type { SourceUnit, SourceUnitCatalogV1, SourceUnitFunction } from "@arkreverse/source";

const DEFAULT_PAGE_SIZE = 1000;
const MAX_FUNCTION_DECOMPILE_INSTRUCTIONS = 20_000;

export type DecompilerSessionStage = "open" | "raw" | "cfg" | "sir" | "ast" | "summary" | "print" | "release";

export interface DecompilerSessionProgress {
  readonly sourceUnitKey: string;
  readonly stage: DecompilerSessionStage;
  readonly completedFunctions: number;
  readonly totalFunctions: number;
  readonly functionEntityKey: string | null;
}

export interface DecompileSourceUnitInput {
  readonly outputMode?: "readable-js" | "low-level-js";
  readonly bindingEngine?: "legacy" | "semantic";
  readonly abcPath: string;
  readonly catalog: SourceUnitCatalogV1;
  readonly sourceUnitKey: string;
  /** Compact, non-SIR cross-function facts produced by the recovery-summary stage. */
  /** Optional compatible compact summary. If absent, it is rebuilt from this source-unit workset. */
  readonly recoveryContext?: RecoveryContextV1;
  /** Optional compact global dictionaries for batch workers that receive only one catalog unit. */
  readonly functionNamesByEntityId?: ReadonlyMap<string, string>;
  readonly classNamesByEntityId?: ReadonlyMap<string, string>;
  readonly workerPath?: string;
  /** Optional caller-owned ABC session for bounded batch/export work. The caller must close it. */
  readonly randomAccessSession?: AbcRandomAccessSession;
  readonly instructionPageSize?: number;
  readonly signal?: AbortSignal;
  /** Exact user-provided names. Keys must belong to this source unit; class keys map to their constructors. */
  readonly nameOverlays?: Readonly<Record<string, string>>;
}

export interface DecompilerFunctionFailure {
  readonly rawFunctionEntityKey: string;
  readonly displayName: string;
  readonly stage: "raw" | "cfg" | "sir" | "ast";
  readonly message: string;
}

export interface DecompiledSourceUnitV1 {
  readonly readableSource?: ReadableSourceMetadata;
  readonly generation?: { readonly engine: string; readonly mode?: "semantic" | "explicit-legacy" | "auto-fallback";
    readonly fallbackReason: string | null; readonly localRetentions?: number;
    readonly resolvedReads: number; readonly resolvedGuards: number };
  readonly origins?: readonly { readonly originSetId: string; readonly functionEntityKey: string;
    readonly precision: "instruction_exact" | "region"; readonly pcRanges: readonly { readonly startPc: string; readonly endPcExclusive: string }[] }[];
  readonly schemaVersion: 1;
  readonly kind: "decompiled-source-unit";
  readonly sourceUnitKey: string;
  readonly logicalPath: string;
  readonly moduleName: string;
  readonly artifactId: string;
  readonly rawSnapshotId: string;
  readonly moduleBindings?: RecoveryModuleInputV1;
  readonly recoveryContextId: string;
  readonly sourceId: string;
  readonly status: "complete" | "partial" | "none";
  readonly syntax: { readonly status: "valid" | "invalid"; readonly diagnostics: readonly string[] };
  readonly text: string;
  readonly functions: readonly JavaScriptApplicationFunctionResult[];
  readonly failures: readonly DecompilerFunctionFailure[];
  readonly coverage: {
    readonly functions: number;
    readonly emittedFunctions: number;
    readonly unsupportedFunctions: number;
    readonly failedFunctions: number;
    readonly operations: number;
    readonly representedOperations: number;
  };
  readonly metrics: {
    readonly durationMs: number;
    readonly rawInstructions: number;
    readonly peakWorksetFunctions: number;
  };
}

/**
 * Executes the expensive decompiler pipeline inside one source-unit lifetime.
 * Raw/CFG/SIR/AST values are never persisted and become unreachable before the
 * returned final-source value crosses the application boundary.
 */
export class DecompilerSessionService {
  readonly #sharedContexts = new WeakMap<SourceUnitCatalogV1, Map<string, DecompilerSharedContext>>();

  async decompileSourceUnit(
    input: DecompileSourceUnitInput,
    onProgress?: (progress: DecompilerSessionProgress) => void,
  ): Promise<DecompiledSourceUnitV1> {
    const startedAt = performance.now();
    const pageSize = input.instructionPageSize ?? DEFAULT_PAGE_SIZE;
    if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 1000) {
      throw new Error("instructionPageSize must be an integer between 1 and 1000");
    }
    validateInputs(input);
    const sourceUnit = input.catalog.units.find((item) => item.sourceUnitKey === input.sourceUnitKey);
    if (sourceUnit === undefined) throw new Error(`Unknown source unit: ${input.sourceUnitKey}`);
    const functions = sourceUnitFunctions(sourceUnit);
    const nameOverlays = normalizeSourceUnitNameOverlays(sourceUnit, input.nameOverlays);
    const locators = functions.map((fn) => ({ entityKey: fn.entityKey, entityId: fn.originalEntityId,
      recordEntityId: functionRecordEntityId(fn, sourceUnit) }));
    const header = await readAbcHeader(input.abcPath);
    const semantics = await loadBytecodeSemanticsCatalogForVersion(header.versionText);
    if (semantics === undefined) throw new Error(`No semantics catalog for ABC ${header.versionText}`);
    throwIfAborted(input.signal);
    onProgress?.(progress(input.sourceUnitKey, "open", 0, functions.length, null));

    const workset = new DecompilerSessionWorkset(this.sharedContext(input.catalog, input.recoveryContext,
      input.functionNamesByEntityId, input.classNamesByEntityId));
    let session: AbcRandomAccessSession | undefined;
    const ownsSession = input.randomAccessSession === undefined;
    const failures: DecompilerFunctionFailure[] = [];
    try {
      session = input.randomAccessSession ?? await AbcRandomAccessSession.open(input.abcPath, {
        ...(input.workerPath === undefined ? {} : { workerPath: input.workerPath }),
        locators, requestTimeoutMs: 120_000 });
      if (!ownsSession) session.registerLocators(locators);
      if (session.artifactId !== input.catalog.artifactId) {
        throw new Error("Source-unit catalog belongs to another ABC artifact");
      }
      const abort = () => { if (ownsSession) void session?.close(); };
      input.signal?.addEventListener("abort", abort, { once: true });
      try {
        for (let index = 0; index < functions.length; index += 1) {
          const fn = functions[index]!;
          throwIfAborted(input.signal);
          let stage: DecompilerFunctionFailure["stage"] = "raw";
          if (fn.instructionCount !== null && fn.instructionCount > MAX_FUNCTION_DECOMPILE_INSTRUCTIONS) {
            failures.push({
              rawFunctionEntityKey: fn.entityKey,
              displayName: fn.displayName,
              stage: "raw",
              message: `函数指令数（${fn.instructionCount}）超过单函数反编译预算（${MAX_FUNCTION_DECOMPILE_INSTRUCTIONS}），已跳过以避免阻塞；可通过字节码视图分页查看`,
            });
            onProgress?.(progress(input.sourceUnitKey, stage, index + 1, functions.length, fn.entityKey));
            continue;
          }
          try {
            onProgress?.(progress(input.sourceUnitKey, stage, index, functions.length, fn.entityKey));
            const loaded = await session.readFunction(fn.entityKey,
              { instructionPageSize: pageSize,
                ...(input.signal === undefined ? {} : { signal: input.signal }) });
            for (const item of loaded.referencedLiteralArrays) workset.referencedLiteralArrayIds.add(item.entityId);
            workset.rawInstructions += loaded.function.code?.decode.instructions.length ?? 0;
            const parentEntityKey = createEntityKey({ artifactId: input.catalog.artifactId,
              formatNamespace: session.formatNamespace, entityKind: "class",
              rawEntityId: functionRecordEntityId(fn, sourceUnit) });
            const rawFunction = toRawSnapshotFunction(loaded.function, parentEntityKey);
            stage = "cfg";
            onProgress?.(progress(input.sourceUnitKey, stage, index, functions.length, fn.entityKey));
            const cfg = buildBytecodeCfg(rawFunction);
            const cfgErrors = validateBytecodeCfg(cfg);
            if (cfgErrors.length > 0) throw new Error(cfgErrors.join("; "));
            stage = "sir";
            onProgress?.(progress(input.sourceUnitKey, stage, index, functions.length, fn.entityKey));
            const summary = workset.summaries.get(fn.entityKey);
            const imported = importRawCfgFunction(rawFunction, cfg, semantics, {
              artifactId: input.catalog.artifactId,
              rawSnapshotId: input.catalog.rawSnapshotId,
              bytecodeCfgSnapshotId: canonicalHash({ kind: "transient-source-unit-cfg", version: 1,
                rawSnapshotId: input.catalog.rawSnapshotId, functionEntityKey: fn.entityKey }),
              profileId: semantics.profileId,
              moduleName: summary?.moduleName ?? sourceUnit.moduleName,
              role: summary?.role ?? roleFor(fn),
              stringsByEntityId: new Map(loaded.referencedStrings.map((item) => [item.entityId, item] as const)),
              functionNamesByEntityId: workset.functionNames,
              classNamesByEntityId: workset.classNames,
            });
            const program = lowerSir(buildSir(imported), semantics);
            stage = "ast";
            onProgress?.(progress(input.sourceUnitKey, stage, index, functions.length, fn.entityKey));
            workset.units.push({ program, ast: planLoweredSir(program) });
            workset.peakFunctions = Math.max(workset.peakFunctions, workset.units.length);
          } catch (error) {
            if (input.signal?.aborted === true) throw input.signal.reason ?? new Error("Decompiler session cancelled");
            failures.push({ rawFunctionEntityKey: fn.entityKey, displayName: fn.displayName, stage,
              message: error instanceof Error ? error.message : String(error) });
          }
          onProgress?.(progress(input.sourceUnitKey, stage, index + 1, functions.length, fn.entityKey));
        }
      } finally {
        input.signal?.removeEventListener("abort", abort);
      }
      throwIfAborted(input.signal);
      onProgress?.(progress(input.sourceUnitKey, "summary", functions.length, functions.length, null));
      const recoveryContext = await buildSourceUnitRecoveryContext(
        session, input.catalog, sourceUnit, functions, workset.units.map((item) => item.program),
        workset.referencedLiteralArrayIds, input.signal, input.recoveryContext);
      onProgress?.(progress(input.sourceUnitKey, "print", functions.length, functions.length, null));
      const readable = input.outputMode === "readable-js" ? generateReadableUnit(workset.units, recoveryContext,
        sourceUnit, nameOverlays, input.bindingEngine) : undefined;
      const printed = readable ?? printJavaScriptApplication(workset.units, recoveryContext,
        { moduleNames: [sourceUnit.moduleName], nameOverlays });
      const failedText = failures.length === 0 ? "" : failures.map((item) =>
        `// ArkReverse 未能还原 ${safeComment(item.displayName)} (${item.stage}): ${safeComment(item.message)}`).join("\n");
      const headerText = readable ? "" : `// ArkReverse 按需反编译\n// 原始路径：${safeComment(sourceUnit.logicalPath)}\n`;
      const text = `${headerText}${printed.text}${printed.text.length > 0 && failedText.length > 0 ? "\n" : ""}${failedText}${
        failedText.length > 0 ? "\n" : ""}`;
      const finalFunctions = shiftFunctionResults(printed.functions, headerText);
      const usedOrigins = new Set(finalFunctions.flatMap(fn => fn.operationSpans.flatMap(span => span.originSetIds)));
      const origins = workset.units.flatMap(item => item.program.originSets.filter(origin => usedOrigins.has(origin.originSetId) &&
        origin.functionEntityKey !== null && ["instruction_exact", "region"].includes(origin.precision) && origin.pcRanges.length > 0)
        .map(origin => ({ originSetId: origin.originSetId, functionEntityKey: origin.functionEntityKey!,
          precision: origin.precision as "instruction_exact" | "region", pcRanges: origin.pcRanges })));
      const emittedFunctions = printed.functions.filter((item) => item.status === "emitted").length;
      const unsupportedFunctions = printed.functions.length - emittedFunctions;
      const status = emittedFunctions === functions.length ? "complete" as const : emittedFunctions === 0
        ? "none" as const : "partial" as const;
      return {
        schemaVersion: 1,
        kind: "decompiled-source-unit",
        ...(readable ? { readableSource: readable.readableSource, generation: readable.generation } : {}),
        ...(recoveryContext.modules.find(module => module.moduleName === sourceUnit.moduleName) === undefined ? {} :
          { moduleBindings: recoveryContext.modules.find(module => module.moduleName === sourceUnit.moduleName)! }),
        sourceUnitKey: sourceUnit.sourceUnitKey,
        logicalPath: sourceUnit.logicalPath,
        moduleName: sourceUnit.moduleName,
        artifactId: input.catalog.artifactId,
        rawSnapshotId: input.catalog.rawSnapshotId,
        recoveryContextId: recoveryContext.contextId,
        sourceId: canonicalHash({ kind: "decompiled-source-unit-text", version: 1, text }),
        status,
        syntax: printed.syntax,
        text,
        functions: finalFunctions,
        origins,
        failures,
        coverage: { functions: functions.length, emittedFunctions, unsupportedFunctions,
          failedFunctions: failures.length, operations: printed.coverage.operations,
          representedOperations: printed.coverage.representedOperations },
        metrics: { durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
          rawInstructions: workset.rawInstructions, peakWorksetFunctions: workset.peakFunctions },
      };
    } catch (error) {
      if (input.signal?.aborted === true) throw input.signal.reason ?? new Error("Decompiler session cancelled");
      throw error;
    } finally {
      workset.release();
      if (ownsSession) await session?.close();
      onProgress?.(progress(input.sourceUnitKey, "release", functions.length, functions.length, null));
    }
  }

  private sharedContext(catalog: SourceUnitCatalogV1,
                        recoveryContext: RecoveryContextV1 | undefined,
                        functionNamesByEntityId?: ReadonlyMap<string, string>,
                        classNamesByEntityId?: ReadonlyMap<string, string>): DecompilerSharedContext {
    if (functionNamesByEntityId !== undefined || classNamesByEntityId !== undefined) {
      return createSharedContext(catalog, recoveryContext, functionNamesByEntityId, classNamesByEntityId);
    }
    let byRecovery = this.#sharedContexts.get(catalog);
    if (byRecovery === undefined) { byRecovery = new Map(); this.#sharedContexts.set(catalog, byRecovery); }
    const key = recoveryContext?.contextId ?? "<source-unit-rebuild>";
    let value = byRecovery.get(key);
    if (value === undefined) {
      value = createSharedContext(catalog, recoveryContext);
      byRecovery.set(key, value);
    }
    return value;
  }
}

function shiftFunctionResults(functions: readonly JavaScriptApplicationFunctionResult[], prefix: string):
readonly JavaScriptApplicationFunctionResult[] {
  if (prefix.length === 0) return functions;
  return functions.map((fn) => ({ ...fn,
    functionSpan: fn.functionSpan === null ? null : shiftSpan(fn.functionSpan, prefix),
    operationSpans: fn.operationSpans.map((span) => shiftSpan(span, prefix)),
  }));
}

function shiftSpan(span: SourceSpan, prefix: string): SourceSpan {
  return { ...span, start: shiftPoint(span.start, prefix), end: shiftPoint(span.end, prefix) };
}

function shiftPoint(point: SourcePoint, prefix: string): SourcePoint {
  const lines = prefix.split("\n");
  const addedLines = lines.length - 1;
  return { offset: point.offset + prefix.length, line: point.line + addedLines,
    column: addedLines === 0 && point.line === 1 ? lines[0]!.length + point.column : point.column };
}

/** Owns every cross-function transient collection for one source-unit transaction. */
class DecompilerSessionWorkset {
  readonly units: JavaScriptApplicationUnit[] = [];
  readonly referencedLiteralArrayIds = new Set<string>();
  readonly functionNames: ReadonlyMap<string, string>;
  readonly classNames: ReadonlyMap<string, string>;
  readonly summaries: ReadonlyMap<string, RecoveryContextV1["functions"][number]>;
  rawInstructions = 0;
  peakFunctions = 0;
  private released = false;

  constructor(shared: DecompilerSharedContext) {
    this.functionNames = shared.functionNames;
    this.classNames = shared.classNames;
    this.summaries = shared.summaries;
  }

  release(): void {
    if (this.released) return;
    this.released = true;
    this.units.length = 0;
    this.referencedLiteralArrayIds.clear();
  }
}

interface DecompilerSharedContext {
  readonly functionNames: ReadonlyMap<string, string>;
  readonly classNames: ReadonlyMap<string, string>;
  readonly summaries: ReadonlyMap<string, RecoveryContextV1["functions"][number]>;
}

function createSharedContext(catalog: SourceUnitCatalogV1,
                             recoveryContext: RecoveryContextV1 | undefined,
                             functionNamesByEntityId?: ReadonlyMap<string, string>,
                             classNamesByEntityId?: ReadonlyMap<string, string>): DecompilerSharedContext {
  return {
    functionNames: functionNamesByEntityId ?? new Map(catalogFunctions(catalog)
      .map((fn) => [fn.originalEntityId, fn.originalName] as const)),
    classNames: classNamesByEntityId ?? catalogClassNames(catalog),
    summaries: new Map((recoveryContext?.functions ?? [])
      .map((item) => [item.rawEntityKey, item] as const)),
  };
}

function validateInputs(input: DecompileSourceUnitInput): void {
  if (input.catalog.schemaVersion !== 1 || input.catalog.kind !== "source-unit-catalog" ||
      !input.catalog.enumerationComplete) throw new Error("Decompiler session requires a complete source-unit catalog");
  if (input.recoveryContext !== undefined) {
    const contextErrors = validateRecoveryContextV1(input.recoveryContext);
    if (contextErrors.length > 0) throw new Error(`Invalid recovery context: ${contextErrors.join("; ")}`);
    if (input.recoveryContext.artifactId !== input.catalog.artifactId ||
        (input.catalog.recoveryContextId !== null && input.catalog.recoveryContextId !== input.recoveryContext.contextId)) {
      throw new Error("Source-unit catalog and recovery context identities differ");
    }
  }
}

async function collectSourceUnitRecoveryFacts(
  session: AbcRandomAccessSession,
  catalog: SourceUnitCatalogV1,
  sourceUnit: SourceUnit,
  catalogFunctionsInUnit: readonly SourceUnitFunction[],
  programs: readonly (SirProgramV1 | SirReferenceGraph)[],
  initialLiteralArrayIds: ReadonlySet<string>,
  signal?: AbortSignal,
  seed?: RecoveryContextV1,
): Promise<{
  readonly literalInputs: readonly LiteralArrayInputV1[];
  readonly functionInputs: readonly RecoveryFunctionInputV1[];
  readonly moduleInputs: readonly RecoveryModuleInputV1[];
  readonly localModuleCount: number;
}> {
  const literalInputs = await readLiteralInputs(session, initialLiteralArrayIds, programs, signal);
  const functionByKey = new Map(catalogFunctionsInUnit.map((item) => [item.entityKey, item] as const));
  const programFunctions = programs.flatMap((program) => program.functions);
  const programByKey = new Map(programFunctions.flatMap((fn) => fn.rawFunctionEntityKey === null
    ? [] : [[fn.rawFunctionEntityKey, fn] as const]));
  const definitionSites = new Map<string, FunctionDefinitionSiteInputV1[]>();
  const addSite = (target: string | undefined, site: FunctionDefinitionSiteInputV1): void => {
    if (target === undefined || !functionByKey.has(target)) return;
    const current = definitionSites.get(target);
    if (current === undefined) definitionSites.set(target, [site]); else current.push(site);
  };
  const localSeed = seed === undefined ? undefined : sourceUnitRecoverySeed(seed, sourceUnit);
  let moduleInputs: readonly RecoveryModuleInputV1[] = localSeed?.modules ?? recoveryModules(catalog, sourceUnit.moduleName);
  let module = moduleInputs.find((item) => item.moduleName === sourceUnit.moduleName);
  // Legacy catalogs predate request tables. Read just the owning record, never enumerate the whole application.
  if (module?.moduleRequests === undefined && (sourceUnit.imports.length > 0 || sourceUnit.exports.length > 0 ||
    programFunctions.some(fn => fn.operations.some(operation => operation.kind === "Binding.ModuleNamespace")))) {
    for (const recordEntityId of sourceUnit.originalRecordEntityIds) {
      signal?.throwIfAborted();
      const page = await session.readRecordCatalogPage({ recordEntityId });
      const record = page.records[0];
      if (record?.name !== sourceUnit.moduleName || record.moduleBindings?.moduleRequests === undefined) continue;
      const bindings = record.moduleBindings;
      const imports = bindings.imports.map(item => ({ ...item,
        resolvedModuleName: sourceUnit.imports.find(src => src.recordIndex === item.recordIndex &&
          src.localName === item.localName && src.moduleRequest === item.moduleRequest)?.resolvedModuleName ?? null }));
      const exports = bindings.exports.map(item => ({ ...item,
        resolvedModuleName: item.kind === "local" ? sourceUnit.moduleName :
          sourceUnit.exports.find(src => src.exportedName === item.exportedName &&
            src.moduleRequest === item.moduleRequest)?.resolvedModuleName ?? null }));
      if (!imports.every(isRecoveryImport) || !exports.every(isRecoveryExport))
        throw new Error("Raw owning-record module bindings are invalid");
      module = { ...(module ?? { moduleName: sourceUnit.moduleName,
        moduleRecordEntityId: bindings.moduleRecordEntityId,
        imports: imports as unknown as RecoveryModuleInputV1["imports"],
        exports: exports as unknown as RecoveryModuleInputV1["exports"] }),
        moduleRequests: bindings.moduleRequests! };
      moduleInputs = [...moduleInputs.filter(item => item.moduleName !== sourceUnit.moduleName), module];
      break;
    }
  }
  const literalByKey = new Map(literalInputs.map((item) => [item.rawEntityKey, item] as const));
  const entityKeyById = new Map(catalogFunctionsInUnit.map((item) => [item.originalEntityId, item.entityKey] as const));
  for (const fn of programFunctions) {
    if (fn.rawFunctionEntityKey === null) continue;
    for (const definition of recoverMemberDefinitions(fn).definitions)
      addSite(definition.targetKey, { ownerRawEntityKey: definition.ownerKey, operationId: definition.operationId,
        kind: "class-method", member: definition.member });
    for (const operation of fn.operations) {
      if (operation.kind === "Definition.Function" || operation.kind === "Definition.Method") {
        const target = operation.payload.values.find((item) => item.kind === "function")?.rawEntityKey ?? undefined;
        addSite(target ?? undefined, { ownerRawEntityKey: fn.rawFunctionEntityKey,
          operationId: operation.operationId, kind: operation.kind === "Definition.Function" ? "function" : "method" });
        continue;
      }
      if (operation.kind === "Definition.ObjectFromBuffer") {
        const key = operation.payload.values.find(item => item.kind === "literal-array")?.rawEntityKey;
        for (const value of (key == null ? undefined : literalByKey.get(key))?.values ?? []) {
          if (value.referenceKind === "method" && value.referenceEntityId !== undefined)
            addSite(entityKeyById.get(value.referenceEntityId), { ownerRawEntityKey: fn.rawFunctionEntityKey,
              operationId: operation.operationId, kind: "method" });
        }
        continue;
      }
      if (operation.kind !== "Definition.Class") continue;
      const constructor = operation.payload.values.find((item) => item.kind === "function")?.rawEntityKey ?? undefined;
      const bufferKey = operation.payload.values.find((item) => item.kind === "literal-array")?.rawEntityKey ?? undefined;
      addSite(constructor ?? undefined, { ownerRawEntityKey: fn.rawFunctionEntityKey,
        operationId: operation.operationId, kind: "class-constructor",
        baseClass: resolveClassBaseEvidenceV1(recoverClassBaseEvidenceV1(fn, operation), module) });
      const buffer = bufferKey === undefined || bufferKey === null ? undefined : literalByKey.get(bufferKey);
      if (buffer === undefined) continue;
      for (let index = 1; index < buffer.values.length - 1; index += 3) {
        const value = buffer.values[index];
        const target = value?.referenceKind === "method" && value.referenceEntityId !== undefined
          ? entityKeyById.get(value.referenceEntityId) : undefined;
        addSite(target, { ownerRawEntityKey: fn.rawFunctionEntityKey,
          operationId: operation.operationId, kind: "class-method" });
      }
    }
  }
  const functionInputs: RecoveryFunctionInputV1[] = catalogFunctionsInUnit.flatMap((catalogFunction) => {
    const fn = programByKey.get(catalogFunction.entityKey);
    if (fn === undefined) return [];
    return [{ rawEntityKey: catalogFunction.entityKey, entityId: catalogFunction.originalEntityId,
      functionId: fn.functionId, moduleName: fn.moduleName, name: fn.name, role: fn.role, target: fn.target,
      parameterCount: fn.parameterValueIds.length,
      definitionSites: definitionSites.get(catalogFunction.entityKey) ?? [],
      lexicalAccesses: fn.operations.flatMap((operation) => {
        const kind = operation.kind === "Binding.LexicalLoad" ? "load" as const :
          operation.kind === "Binding.LexicalStore" ? "store" as const : null;
        return kind === null ? [] : [{ operationId: operation.operationId, kind,
          environmentLevel: unsignedImmediate(operation, 0, "environment level"),
          slot: unsignedImmediate(operation, 1, "lexical slot") }];
      }),
      environmentEvents: fn.operations.flatMap((operation): readonly FunctionEnvironmentEventInputV1[] =>
        operation.kind === "Environment.Push"
        ? [{ operationId: operation.operationId, blockId: operation.blockId, order: operation.order,
          kind: "push" as const, slotCount: unsignedImmediate(operation, 0, "environment slot count") }]
        : operation.kind === "Environment.Pop"
          ? [{ operationId: operation.operationId, blockId: operation.blockId, order: operation.order,
            kind: "pop" as const, slotCount: null }]
          : []),
    }];
  });
  const known = new Set(functionInputs.map(fn => fn.rawEntityKey));
  for (const fn of localSeed?.functions ?? []) if (functionByKey.has(fn.rawEntityKey) && !known.has(fn.rawEntityKey))
    functionInputs.push({ ...fn, definitionSites: definitionSites.get(fn.rawEntityKey) ?? fn.definitionSites });
  if (module && programFunctions.some(fn => fn.name === '#*#' || fn.name.startsWith('func_main_'))) {
    const slots = new Map<number, (string | undefined)[]>();
    for (const fn of programFunctions) {
      const origin = valueOriginResolver(fn);
      for (const op of fn.operations.filter(op => op.kind === 'Binding.ModuleStore')) {
        const value = origin(op.operandValueIds[op.operandRoles.indexOf('value')]);
        const key = value && ['Definition.Class', 'Definition.Function'].includes(value.kind) ?
          value.payload.values.find(value => value.kind === 'function')?.rawEntityKey : undefined;
        const slot = unsignedImmediate(op, 0, 'module slot');
        slots.set(slot, [...slots.get(slot) ?? [], key ?? undefined]);
      }
    }
    module = { ...module, declarations: [...slots].flatMap(([slot, keys]) => keys[0] && keys.every(key => key === keys[0]) ?
      [{ slot, rawFunctionEntityKey: keys[0] }] : []).sort((a,b) => a.slot-b.slot) };
    moduleInputs = moduleInputs.map(item => item.moduleName === module!.moduleName ? module! : item);
  }
  return { literalInputs, functionInputs, moduleInputs, localModuleCount: localSeed?.modules.length ?? 0 };
}

async function buildSourceUnitRecoveryContext(
  session: AbcRandomAccessSession,
  catalog: SourceUnitCatalogV1,
  sourceUnit: SourceUnit,
  catalogFunctionsInUnit: readonly SourceUnitFunction[],
  programs: readonly (SirProgramV1 | SirReferenceGraph)[],
  initialLiteralArrayIds: ReadonlySet<string>,
  signal?: AbortSignal,
  seed?: RecoveryContextV1,
): Promise<RecoveryContextV1> {
  const facts = await collectSourceUnitRecoveryFacts(
    session, catalog, sourceUnit, catalogFunctionsInUnit, programs, initialLiteralArrayIds, signal, seed);
  return buildRecoveryContextV1(catalog.artifactId, facts.literalInputs, facts.functionInputs, facts.moduleInputs);
}

const recoverySeedIndexes = new WeakMap<RecoveryContextV1, {
  functions: ReadonlyMap<string, RecoveryContextV1["functions"][number]>;
  modules: ReadonlyMap<string, RecoveryContextV1["modules"][number]>;
}>();

/** Reuse immutable global lookup tables; a per-unit context must never copy the global module table. */
export function sourceUnitRecoverySeed(seed: RecoveryContextV1, unit: SourceUnit):
  Pick<RecoveryContextV1, "functions" | "modules"> {
  let index = recoverySeedIndexes.get(seed);
  if (index === undefined) {
    index = { functions: new Map(seed.functions.map(fn => [fn.rawEntityKey, fn])),
      modules: new Map(seed.modules.map(module => [module.moduleName, module])) };
    recoverySeedIndexes.set(seed, index);
  }
  const module = index.modules.get(unit.moduleName);
  return { functions: sourceUnitFunctions(unit).flatMap(fn => {
    const summary = index!.functions.get(fn.entityKey); return summary === undefined ? [] : [summary];
  }), modules: module === undefined ? [] : [module] };
}

export interface CatalogRecoveryProgress {
  readonly completedSourceUnits: number;
  readonly totalSourceUnits: number;
  readonly localModules: number;
  readonly retainedModules: number;
}

export interface CatalogRecoveryDiagnostic {
  readonly sourceUnitKey: string;
  readonly functionEntityKey: string | null;
  readonly logicalPath: string;
  readonly code: "INITIALIZER_RECOVERY_DEFERRED" | "INITIALIZER_RECOVERY_FAILED" | "UNIT_RECOVERY_FAILED";
  readonly message: string;
}

/** Read only module initializers to recover class buffers, inheritance and lexical facts before indexing.
 * Function bodies outside initializers remain on demand; no whole-application SIR is retained. */
export async function recoverCatalogContext(session: AbcRandomAccessSession, catalog: SourceUnitCatalogV1,
  seed: RecoveryContextV1, signal?: AbortSignal,
  onProgress?: (value: CatalogRecoveryProgress) => void,
  onDiagnostic?: (value: CatalogRecoveryDiagnostic) => void): Promise<RecoveryContextV1> {
  const semantics = await loadBytecodeSemanticsCatalogForVersion((await readAbcHeader(session.inputPath)).versionText);
  if (semantics === undefined) throw new Error("Missing semantics for recovery summary");
  const functions = new Map<string, RecoveryFunctionInputV1>(seed.functions.map(fn => [fn.rawEntityKey, fn]));
  const literalInputs = new Map<string, LiteralArrayInputV1>();
  const modules = new Map<string, RecoveryModuleInputV1>(seed.modules.map(module => [module.moduleName, module]));
  const IPC_READ_CONCURRENCY = 16;
  const UNIT_PREFETCH_BATCH = 32;
  let completedSourceUnits = 0;
  for (let batchStart = 0; batchStart < catalog.units.length; batchStart += UNIT_PREFETCH_BATCH) {
    throwIfAborted(signal);
    const batchUnits = catalog.units.slice(batchStart, batchStart + UNIT_PREFETCH_BATCH);
    const batchPlan = batchUnits.map((unit) => {
      const unitFunctions = sourceUnitFunctions(unit);
      const initializers = unitFunctions.filter(fn => fn.originalName === "#*#" || fn.originalName.startsWith("func_main_"));
      const eligible: SourceUnitFunction[] = [];
      for (const fn of initializers) {
        if (fn.instructionCount > 20_000) {
          onDiagnostic?.({ sourceUnitKey: unit.sourceUnitKey, logicalPath: unit.logicalPath, functionEntityKey: fn.entityKey,
            code: "INITIALIZER_RECOVERY_DEFERRED", message: `Initializer has ${fn.instructionCount} instructions; eager recovery budget is 20000. Body remains available on demand.` });
        } else {
          eligible.push(fn);
        }
      }
      return { unit, unitFunctions, eligible };
    });
    const keysToRead = batchPlan.flatMap(item => item.eligible.map(fn => fn.entityKey));
    const loadedByKey = new Map<string, { readonly result?: Awaited<ReturnType<AbcRandomAccessSession["readFunction"]>>; readonly error?: unknown }>();
    if (keysToRead.length > 0) {
      let cursor = 0;
      const workerCount = Math.min(IPC_READ_CONCURRENCY, keysToRead.length);
      await Promise.all(Array.from({ length: workerCount }, async () => {
        while (cursor < keysToRead.length) {
          throwIfAborted(signal);
          const key = keysToRead[cursor++]!;
          try {
            const loaded = await session.readFunction(key, { ...(signal === undefined ? {} : { signal }) });
            loadedByKey.set(key, { result: loaded });
          } catch (error) {
            throwIfAborted(signal);
            loadedByKey.set(key, { error });
          }
        }
      }));
    }
    for (const { unit, unitFunctions, eligible } of batchPlan) {
      throwIfAborted(signal);
      const programs: SirReferenceGraph[] = [];
      const literalIds = new Set<string>();
      const fnNames = new Map(unitFunctions.map(value => [value.originalEntityId, value.originalName]));
      for (const fn of eligible) {
        try {
          const entry = loadedByKey.get(fn.entityKey);
          if (entry?.error !== undefined) throw entry.error;
          const loaded = entry?.result;
          if (loaded === undefined) continue;
          const parent = createEntityKey({ artifactId: catalog.artifactId, formatNamespace: session.formatNamespace,
            entityKind: "class", rawEntityId: fn.originalRecordEntityId });
          const raw = toRawSnapshotFunction(loaded.function, parent);
          const program = buildRawCfgReferenceGraph(raw, semantics, {
            artifactId: catalog.artifactId,
            profileId: semantics.profileId,
            moduleName: unit.moduleName,
            role: "top-level",
            stringsByEntityId: new Map(loaded.referencedStrings.map(value => [value.entityId, value])),
            functionNamesByEntityId: fnNames,
          }, { validate: false });
          const buffers = new Set(program.functions.flatMap(value => value.operations
            .filter(operation => operation.kind === "Definition.Class")
            .flatMap(operation => operation.payload.values.filter(value => value.kind === "literal-array").map(value => value.rawEntityKey))));
          for (const literal of loaded.referencedLiteralArrays) if (buffers.has(literal.entityKey)) literalIds.add(literal.entityId);
          programs.push(program);
        } catch (error) {
          throwIfAborted(signal);
          onDiagnostic?.({ sourceUnitKey: unit.sourceUnitKey, logicalPath: unit.logicalPath, functionEntityKey: fn.entityKey,
            code: "INITIALIZER_RECOVERY_FAILED", message: error instanceof Error ? error.message : String(error) });
        }
      }
      let localModuleCount = 0;
      try {
        const facts = await collectSourceUnitRecoveryFacts(session, catalog, unit, unitFunctions, programs, literalIds, signal, seed);
        localModuleCount = facts.localModuleCount;
        for (const literal of facts.literalInputs) {
          const prev = literalInputs.get(literal.rawEntityKey);
          literalInputs.set(literal.rawEntityKey, prev === undefined ? literal : {
            ...literal,
            ...(prev.classBuffer === true || literal.classBuffer === true ? { classBuffer: true } : {}),
          });
        }
        for (const module of facts.moduleInputs) modules.set(module.moduleName, module);
        for (const fn of facts.functionInputs) {
          // Seed fallbacks must not replace richer facts from another unit.
          if (fn.definitionSites.some(site => !site.operationId.startsWith("catalog-name:")) || fn.environmentEvents.length > 0 ||
              fn.lexicalAccesses.length > 0) functions.set(fn.rawEntityKey, fn);
        }
      } catch (error) {
        throwIfAborted(signal);
        onDiagnostic?.({ sourceUnitKey: unit.sourceUnitKey, logicalPath: unit.logicalPath, functionEntityKey: null,
          code: "UNIT_RECOVERY_FAILED", message: error instanceof Error ? error.message : String(error) });
      }
      onProgress?.({ completedSourceUnits: ++completedSourceUnits, totalSourceUnits: catalog.units.length,
        localModules: localModuleCount, retainedModules: seed.modules.length });
    }
  }
  return buildRecoveryContextV1(catalog.artifactId, [...literalInputs.values()], [...functions.values()], [...modules.values()]);
}

async function readLiteralInputs(
  session: AbcRandomAccessSession,
  initialIds: ReadonlySet<string>,
  programs: readonly (SirProgramV1 | SirReferenceGraph)[],
  signal?: AbortSignal,
): Promise<LiteralArrayInputV1[]> {
  const classBufferKeys = new Set(programs.flatMap((program) => program.functions.flatMap((fn) =>
    fn.operations.filter((operation) => operation.kind === "Definition.Class").flatMap((operation) =>
      operation.payload.values.flatMap((value) => value.kind === "literal-array" && value.rawEntityKey !== null
        ? [value.rawEntityKey] : [])))));
  const seen = new Set<string>();
  let frontier = [...initialIds].filter((id) => { if (seen.has(id)) return false; seen.add(id); return true; });
  const decoded: Array<{ readonly literal: RawAbcLiteralArray; readonly strings: ReadonlyMap<string, RawAbcString> }> = [];
  while (frontier.length > 0) {
    throwIfAborted(signal);
    const wave = frontier;
    frontier = [];
    const results = new Array<Awaited<ReturnType<AbcRandomAccessSession["readLiteralArray"]>>>(wave.length);
    let cursor = 0;
    const workerCount = Math.min(16, wave.length);
    await Promise.all(Array.from({ length: workerCount }, async () => {
      while (cursor < wave.length) {
        throwIfAborted(signal);
        const idx = cursor++;
        results[idx] = await session.readLiteralArray(wave[idx]!);
      }
    }));
    for (const result of results) {
      for (const nested of result.referencedLiteralArrays) {
        if (!seen.has(nested.entityId)) { seen.add(nested.entityId); frontier.push(nested.entityId); }
      }
      decoded.push({ literal: result.literalArray,
        strings: new Map(result.referencedStrings.map((item) => [item.entityId, item] as const)) });
    }
  }
  return decoded.map(({ literal, strings }): LiteralArrayInputV1 => ({ rawEntityKey: literal.entityKey!,
    status: literal.status, classBuffer: classBufferKeys.has(literal.entityKey!), values: literal.values.map((value) => {
      const string = value.reference?.kind === "string" && value.reference.entityId !== null
        ? strings.get(value.reference.entityId) : undefined;
      const stringValue = string === undefined ? undefined : decodeModifiedUtf8Base64(
        string.mutf8BytesBase64, string.utf16Length);
      return { tag: value.tag.name, unsignedValue: value.unsignedValue,
        ...(value.signedValue === undefined ? {} : { signedValue: value.signedValue }),
        ...(value.numberText === undefined ? {} : { numberText: value.numberText }),
        ...(stringValue === undefined ? {} : { stringValue }),
        ...(value.reference?.kind === undefined ? {} : { referenceKind: value.reference.kind }),
        ...(value.reference?.entityId === undefined || value.reference.entityId === null
          ? {} : { referenceEntityId: value.reference.entityId }) };
    }) }));
}

function recoveryModules(catalog: SourceUnitCatalogV1, moduleName: string): RecoveryModuleInputV1[] {
  const modules = new Map<string, RecoveryModuleInputV1>();
  for (const unit of catalog.units) {
    if (unit.moduleName !== moduleName) continue;
    if (modules.has(unit.moduleName)) continue;
    const imports = unit.imports as readonly Record<string, unknown>[];
    const exports = unit.exports as readonly Record<string, unknown>[];
    if (!imports.every(isRecoveryImport) || !exports.every(isRecoveryExport)) continue;
    const moduleRecordEntityId = unit.moduleRecordEntityId ?? unit.originalRecordEntityIds[0];
    if (moduleRecordEntityId === undefined || !/^(0|[1-9][0-9]*)$/.test(moduleRecordEntityId)) continue;
    modules.set(unit.moduleName, { moduleName: unit.moduleName,
      moduleRecordEntityId,
      imports: imports as unknown as RecoveryModuleInputV1["imports"],
      exports: exports as unknown as RecoveryModuleInputV1["exports"] });
  }
  return [...modules.values()];
}

function isRecoveryImport(value: Record<string, unknown>): boolean {
  return (value.kind === "regular" || value.kind === "namespace") && Number.isSafeInteger(value.recordIndex) &&
    typeof value.localName === "string" && typeof value.importedName === "string" &&
    typeof value.moduleRequest === "string" && (value.resolvedModuleName === null ||
      typeof value.resolvedModuleName === "string");
}

function isRecoveryExport(value: Record<string, unknown>): boolean {
  return (value.kind === "local" || value.kind === "indirect" || value.kind === "star") &&
    Number.isSafeInteger(value.recordIndex) && Number.isSafeInteger(value.localCellIndex ?? 0) &&
    typeof value.exportedName === "string";
}

function unsignedImmediate(operation: SirFunction["operations"][number], index: number, label: string): number {
  const text = operation.immediates[index]?.value;
  if (text === undefined || !/^[0-9]+$/.test(text)) throw new Error(`${operation.kind} has no ${label}`);
  const value = Number(text);
  if (!Number.isSafeInteger(value)) throw new Error(`${operation.kind} ${label} is too large`);
  return value;
}

function sourceUnitFunctions(unit: SourceUnit): SourceUnitFunction[] {
  const values = [...unit.classes.flatMap((sourceClass) => [sourceClass.constructor, ...sourceClass.methods]),
    ...unit.functions, ...unit.internalFunctions];
  const unique = new Map<string, SourceUnitFunction>();
  for (const value of values) {
    if (unique.has(value.entityKey)) throw new Error(`Source unit assigns function more than once: ${value.entityKey}`);
    unique.set(value.entityKey, value);
  }
  if (unique.size !== unit.functionCount) {
    throw new Error(`Source unit function denominator differs: ${unique.size}/${unit.functionCount}`);
  }
  return [...unique.values()];
}

const RESERVED_USER_NAMES = new Set(["await", "break", "case", "catch", "class", "const", "continue",
  "debugger", "default", "delete", "do", "else", "enum", "export", "extends", "false", "finally", "for",
  "function", "if", "import", "in", "instanceof", "let", "new", "null", "return", "static", "super",
  "switch", "this", "throw", "true", "try", "typeof", "var", "void", "while", "with", "yield"]);

function normalizeSourceUnitNameOverlays(unit: SourceUnit,
                                         input?: Readonly<Record<string, string>>): ReadonlyMap<string, string> {
  if (input === undefined) return new Map();
  const functions = new Set(sourceUnitFunctions(unit).map((item) => item.entityKey));
  const classes = new Map<string, string>(unit.classes.map((item) =>
    [item.classUnitKey, item.constructor.entityKey] as const));
  const result = new Map<string, string>();
  for (const [inputKey, name] of Object.entries(input)) {
    const targetKey = classes.get(inputKey) ?? inputKey;
    if (!functions.has(targetKey)) {
      throw new Error(`Name overlay does not belong to source unit ${unit.sourceUnitKey}: ${inputKey}`);
    }
    if (name !== name.trim() || [...name].length === 0 || [...name].length > 128 ||
        !/^[$_\p{ID_Start}][$\u200c\u200d_\p{ID_Continue}]*$/u.test(name) || RESERVED_USER_NAMES.has(name)) {
      throw new Error(`Name overlay is not an exact JavaScript identifier: ${JSON.stringify(name)}`);
    }
    const existing = result.get(targetKey);
    if (existing !== undefined && existing !== name) {
      throw new Error(`Conflicting name overlays target the same function: ${targetKey}`);
    }
    result.set(targetKey, name);
  }
  return result;
}

function catalogFunctions(catalog: SourceUnitCatalogV1): SourceUnitFunction[] {
  return catalog.units.flatMap((unit) => sourceUnitFunctions(unit));
}

function catalogClassNames(catalog: SourceUnitCatalogV1): Map<string, string> {
  const result = new Map<string, string>();
  for (const unit of catalog.units) {
    for (const recordId of unit.originalRecordEntityIds) result.set(recordId, unit.moduleName);
    for (const sourceClass of unit.classes) {
      result.set(functionRecordEntityId(sourceClass.constructor, unit), sourceClass.displayName);
    }
  }
  return result;
}

function functionRecordEntityId(fn: SourceUnitFunction, unit: SourceUnit): string {
  const value = fn.originalRecordEntityId;
  if (typeof value === "string" && /^(0|[1-9][0-9]*)$/.test(value)) return value;
  if (unit.originalRecordEntityIds.length === 1) return unit.originalRecordEntityIds[0]!;
  throw new Error(`Source function lacks an unambiguous record locator: ${fn.entityKey}`);
}

function roleFor(fn: SourceUnitFunction): "top-level" | "anonymous" | "method" | "nested" {
  if (fn.memberKind === "top-level") return "top-level";
  if (fn.memberKind === "anonymous") return "anonymous";
  if (fn.memberKind === "internal") return "nested";
  return "method";
}

function progress(sourceUnitKey: string, stage: DecompilerSessionStage, completedFunctions: number,
                  totalFunctions: number, functionEntityKey: string | null): DecompilerSessionProgress {
  return { sourceUnitKey, stage, completedFunctions, totalFunctions, functionEntityKey };
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted === true) throw signal.reason ?? new Error("Decompiler session cancelled");
}

function safeComment(value: string): string {
  return value.replace(/[\r\n\u2028\u2029]+/g, " ").replace(/\*\//g, "*\\/");
}
