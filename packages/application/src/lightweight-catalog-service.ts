import { AbcRandomAccessSession, type RawCatalogFunction, type RawCatalogRecord } from "@arkreverse/abckit";
import { buildRecoveryContextV1, type FunctionDefinitionSiteInputV1,
  type RecoveryContextV1, type RecoveryFunctionInputV1, type RecoveryModuleInputV1 } from "@arkreverse/recover";
import { canonicalHash } from "@arkreverse/sir";
import { buildSourceUnitCatalog, type SourceUnitCatalogV1 } from "@arkreverse/source";
import { recoverCatalogContext } from "./decompiler-session-service.js";

export interface LightweightCatalogOptions {
  readonly workerPath?: string;
  readonly recordPageSize?: number;
  readonly signal?: AbortSignal;
}

export interface LightweightCatalogProgress {
  readonly recovery?: import("./decompiler-session-service.js").CatalogRecoveryProgress;
  readonly completedRecords: number;
  readonly totalRecords: number;
  readonly functions: number;
}

export interface LightweightCatalogResult {
  readonly recoveryEvidence: RecoveryEvidenceSummary;
  readonly catalog: SourceUnitCatalogV1;
  readonly recoveryContext: RecoveryContextV1;
  readonly records: number;
  readonly functions: number;
}

export interface RecoveryEvidenceSummary {
  readonly schemaVersion: 1;
  readonly buildId: "recovery-summary@0.2-m1-2";
  readonly scope: "module-initializers";
  readonly modules: number;
  readonly decodedModuleTables: number;
  readonly unavailableModuleTables: readonly string[];
  readonly functions: number;
  readonly initializerFunctions: number;
  readonly deferredFunctionBodies: number;
  readonly decodedClassBuffers: number;
  readonly unsupportedClassBuffers: number;
  readonly unresolvedBaseClasses: number;
  readonly environmentEvents: number;
  readonly deferredOrFailedRecoveries: number;
  readonly recoveryDiagnostics: readonly import("./decompiler-session-service.js").CatalogRecoveryDiagnostic[];
  readonly recoveryDiagnosticsTruncated: boolean;
  readonly notes: readonly string[];
}

/**
 * Builds the source directory and stable function locators from compact native metadata.
 * Only module initializers are transiently decoded for recovery facts; no analysis layers are persisted.
 */
export class LightweightCatalogService {
  async build(abcPath: string, options: LightweightCatalogOptions = {},
              onProgress?: (progress: LightweightCatalogProgress) => void): Promise<LightweightCatalogResult> {
    const pageSize = options.recordPageSize ?? 20;
    if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 100) {
      throw new Error("recordPageSize must be an integer between 1 and 100");
    }
    const session = await AbcRandomAccessSession.open(abcPath, {
      ...(options.workerPath === undefined ? {} : { workerPath: options.workerPath }),
      requestTimeoutMs: 120_000,
    });
    try {
      const records: RawCatalogRecord[] = [];
      let functionCount = 0;
      let offset = 0;
      let total = 0;
      do {
        throwIfAborted(options.signal);
        const page = await session.readRecordCatalogPage({ recordOffset: offset, recordLimit: pageSize });
        total = page.total; records.push(...page.records);
        functionCount += page.records.reduce((count, record) => count + record.methods.length, 0);
        offset += page.returned;
        onProgress?.({ completedRecords: offset, totalRecords: total, functions: functionCount });
        if (!page.hasMore) break;
        if (page.returned === 0) throw new Error("Record catalog pagination made no progress");
      } while (true);
      if (offset !== total) throw new Error(`Record catalog denominator differs: ${offset}/${total}`);
      const nameContext = buildNameEvidenceContext(session.artifactId, records);
      const rawSnapshotId = canonicalHash({ kind: "transient-raw-catalog", version: 1,
        artifactId: session.artifactId, records: records.length,
        functions: functionCount, recoveryContextId: nameContext.contextId });
      const buildCatalog = (context: RecoveryContextV1) => buildSourceUnitCatalog({ artifactId: session.artifactId, rawSnapshotId,
        recoveryContextId: context.contextId,
        classes: records.map(record => ({ entityId: record.entityId, name: record.name, module: record.module })),
        functions: records.flatMap(record => record.methods.map(method => rawFunction(method))),
        context });
      const recoveryDiagnostics: import("./decompiler-session-service.js").CatalogRecoveryDiagnostic[] = [];
      let deferredOrFailedRecoveries = 0;
      const recoveryContext = await recoverCatalogContext(session, buildCatalog(nameContext), nameContext, options.signal,
        recovery => onProgress?.({ completedRecords: offset, totalRecords: total, functions: functionCount, recovery }),
        diagnostic => { deferredOrFailedRecoveries++; if (recoveryDiagnostics.length < 100) recoveryDiagnostics.push(diagnostic); });
      const catalog = buildCatalog(recoveryContext);
      if (!catalog.enumerationComplete || catalog.counts.functions !== functionCount) {
        throw new Error(`Lightweight catalog omitted functions: ${catalog.counts.assignedFunctions}/${functionCount}`);
      }
      const initializerFunctions = recoveryContext.functions.filter(fn => fn.name === "#*#" || fn.name.startsWith("func_main_")).length;
      const recoveryEvidence: RecoveryEvidenceSummary = { schemaVersion: 1, buildId: "recovery-summary@0.2-m1-2",
        scope: "module-initializers", modules: records.filter(record => record.module || record.moduleBindings != null).length,
        decodedModuleTables: records.filter(record => record.moduleBindings != null).length,
        unavailableModuleTables: records.filter(record => record.module && record.moduleBindings == null).map(record => record.name),
        functions: functionCount, initializerFunctions, deferredFunctionBodies: functionCount - initializerFunctions,
        decodedClassBuffers: recoveryContext.classBuffers.filter(value => value.status === "decoded").length,
        unsupportedClassBuffers: recoveryContext.classBuffers.filter(value => value.status === "unsupported").length,
        unresolvedBaseClasses: catalog.units.flatMap(unit => unit.classes).filter(value => value.baseClass?.certainty === "unresolved").length,
        environmentEvents: recoveryContext.functions.reduce((sum, fn) => sum + fn.environmentEvents.length, 0),
        deferredOrFailedRecoveries, recoveryDiagnostics,
        recoveryDiagnosticsTruncated: recoveryDiagnostics.length < deferredOrFailedRecoveries,
        notes: ["模块表直接来自原始 ABC；初始化函数内的类表、继承与环境证据按需解码后只保存紧凑事实。",
          "普通函数及内部闭包的环境与定义证据在请求对应源码单元时补齐，未读取不代表不存在。",
          "未解析的外部模块和继承保留为空目标或候选，不猜名称和关系。",
          "目录阶段每个初始化函数最多预恢复 20000 条指令；超限或局部恢复失败保留诊断，普通函数和原始字节码继续可用。"] };
      return { catalog, recoveryContext, recoveryEvidence, records: records.length, functions: functionCount };
    } finally {
      await session.close();
    }
  }
}

function rawFunction(method: RawCatalogFunction) {
  return { entityId: method.entityId, entityKey: method.entityKey,
    classEntityId: method.recordEntityId, name: method.name, hasBody: method.hasBody,
    instructionCount: method.instructionCount, totalCodeBytes: method.totalCodeBytes,
    debug: method.debug };
}

function buildNameEvidenceContext(artifactId: string,
                                  records: readonly RawCatalogRecord[]): RecoveryContextV1 {
  const inputs: RecoveryFunctionInputV1[] = [];
  for (const record of records) {
    const parsed = record.methods.map(method => ({ method, encoded: parseEncodedName(method.name) }));
    const constructors = new Map<string, RawCatalogFunction>();
    for (const item of parsed) {
      if (item.encoded?.kind !== "constructor" || constructors.has(item.encoded.ownerToken)) continue;
      constructors.set(item.encoded.ownerToken, item.method);
    }
    for (const { method, encoded } of parsed) {
      const constructor = encoded === null ? undefined : constructors.get(encoded.ownerToken);
      const definitionSites: FunctionDefinitionSiteInputV1[] = constructor === undefined ? [] : [{
        ownerRawEntityKey: constructor.entityKey,
        operationId: `catalog-name:${record.entityId}:${encoded!.ownerToken}`,
        kind: method.entityKey === constructor.entityKey ? "class-constructor" : "class-method",
      }];
      inputs.push({ rawEntityKey: method.entityKey, entityId: method.entityId,
        functionId: `catalog-function:${method.entityId}`, moduleName: record.name,
        name: method.name, role: encoded === null ? method.name === "#*#" ? "top-level" : "anonymous" : "method",
        target: "dynamic", parameterCount: 0, definitionSites, lexicalAccesses: [], environmentEvents: [] });
    }
  }
  const moduleNames = new Set(records.map(record => record.name));
  const resolveRequest = (owner: string, request: string): string | null => {
    if (moduleNames.has(request)) return request;
    const normalized = request.startsWith("@normalized:N&&&") ? `L&${request.slice("@normalized:N&&&".length)};` : request;
    if (moduleNames.has(normalized)) return normalized;
    if (request.startsWith("./") || request.startsWith("../")) {
      const body = owner.startsWith("L") && owner.endsWith(";") ? owner.slice(1, -1) : owner;
      const base = body.slice(0, body.lastIndexOf("/") + 1); const parts: string[] = [];
      for (const part of `${base}${request}`.split("/")) {
        if (part === "..") parts.pop(); else if (part !== "" && part !== ".") parts.push(part);
      }
      const candidate = `L${parts.join("/")};`; if (moduleNames.has(candidate)) return candidate;
    }
    return null;
  };
  const modules: RecoveryModuleInputV1[] = records.filter(record => record.moduleBindings != null).map(record => ({
    ...(record.moduleBindings?.moduleRequests === undefined ? {} : { moduleRequests: record.moduleBindings.moduleRequests }),
    moduleName: record.name, moduleRecordEntityId: record.moduleBindings?.moduleRecordEntityId ?? record.entityId,
    imports: (record.moduleBindings?.imports ?? []).map(item => ({ ...item,
      resolvedModuleName: resolveRequest(record.name, String(item.moduleRequest)) })) as unknown as RecoveryModuleInputV1["imports"],
    exports: (record.moduleBindings?.exports ?? []).map(item => ({ ...item,
      resolvedModuleName: item.kind === "local" ? record.name : resolveRequest(record.name, String(item.moduleRequest)) })) as unknown as RecoveryModuleInputV1["exports"],
  }));
  return buildRecoveryContextV1(artifactId, [], inputs, modules);
}

/** Compiler-emitted encoded names are retained as evidence; this does not invent a class or symbol name. */
function parseEncodedName(name: string): { readonly ownerToken: string;
  readonly kind: "constructor" | "instance" | "static" } | null {
  const match = /^#~([^=<>]+)([=<>])#[^*^]+(?:\^[0-9a-z]+)?$/i.exec(name);
  if (match === null || match[1] === undefined || match[2] === undefined) return null;
  return { ownerToken: match[1], kind: match[2] === "=" ? "constructor" : match[2] === "<" ? "static" : "instance" };
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted === true) throw signal.reason ?? new Error("Lightweight catalog build cancelled");
}
