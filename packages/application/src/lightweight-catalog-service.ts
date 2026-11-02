import { AbcRandomAccessSession, type RawCatalogFunction, type RawCatalogRecord } from "@arkreverse/abckit";
import { buildRecoveryContextV1, type FunctionDefinitionSiteInputV1,
  type RecoveryContextV1, type RecoveryFunctionInputV1, type RecoveryModuleInputV1 } from "@arkreverse/recover";
import { canonicalHash } from "@arkreverse/sir";
import { buildSourceUnitCatalog, type SourceUnitCatalogV1 } from "@arkreverse/source";

export interface LightweightCatalogOptions {
  readonly workerPath?: string;
  readonly recordPageSize?: number;
  readonly signal?: AbortSignal;
}

export interface LightweightCatalogProgress {
  readonly completedRecords: number;
  readonly totalRecords: number;
  readonly functions: number;
}

export interface LightweightCatalogResult {
  readonly catalog: SourceUnitCatalogV1;
  readonly recoveryContext: RecoveryContextV1;
  readonly records: number;
  readonly functions: number;
}

/**
 * Builds the source directory and stable function locators from compact native metadata.
 * It does not materialize instruction JSON, Raw snapshots, CFG, SIR, AST, or generated source.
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
      const recoveryContext = buildNameEvidenceContext(session.artifactId, records);
      const rawSnapshotId = canonicalHash({ kind: "transient-raw-catalog", version: 1,
        artifactId: session.artifactId, records: records.length,
        functions: functionCount, recoveryContextId: recoveryContext.contextId });
      const catalog = buildSourceUnitCatalog({ artifactId: session.artifactId, rawSnapshotId,
        recoveryContextId: recoveryContext.contextId,
        classes: records.map(record => ({ entityId: record.entityId, name: record.name, module: record.module })),
        functions: records.flatMap(record => record.methods.map(method => rawFunction(method))),
        context: recoveryContext });
      if (!catalog.enumerationComplete || catalog.counts.functions !== functionCount) {
        throw new Error(`Lightweight catalog omitted functions: ${catalog.counts.assignedFunctions}/${functionCount}`);
      }
      return { catalog, recoveryContext, records: records.length, functions: functionCount };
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
  const modules: RecoveryModuleInputV1[] = records.filter(record => record.module).map(record => ({
    moduleName: record.name, moduleRecordEntityId: record.entityId, imports: [], exports: [],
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
