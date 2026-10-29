import { createHash } from "node:crypto";
import { access, readFile } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import type {
  EntityKind,
  EntityQueryResult,
  AnalysisRunQueryResult,
  DiagnosticQueryResult,
  FunctionAnalysisQueryResult,
  FunctionSourceQueryResult,
  IndexService,
  ReferenceCertainty,
  ReferenceQueryResult,
  SearchOptions,
  SearchResult,
} from "@arkreverse/index";
import { ProjectAnalysisPipeline, type ProjectAnalysisManifest } from "./project-analysis-pipeline.js";
import { ProjectService } from "./project-service.js";

export interface ProjectQueryPage<T> {
  readonly items: readonly T[];
  readonly nextCursor: string | null;
  readonly snapshotRevision: string;
  readonly enumerationComplete: boolean;
}

export interface ProjectQueryScope {
  readonly pipelineId: string | null;
  readonly artifactIds: readonly string[] | null;
}

export interface ProjectSearchQuery {
  readonly text: string;
  readonly pipelineId?: string;
  readonly kind?: string;
  readonly mode?: SearchOptions["mode"];
  readonly cursor?: string;
  readonly limit?: number;
}

export interface ProjectSearchPage extends ProjectQueryPage<SearchResult> {
  readonly schemaVersion: 1;
  readonly kind: "project-search-page";
  readonly query: string;
  readonly searchMode: NonNullable<SearchOptions["mode"]>;
  readonly entityKind: string | null;
  readonly scope: ProjectQueryScope;
}

export interface ProjectFunctionQuery {
  readonly identifier: string;
  readonly pipelineId?: string;
  readonly runKey?: string;
}

export interface ProjectFunctionAnalysis extends FunctionAnalysisQueryResult {
  readonly sources: readonly ProjectFunctionSource[];
}

export interface ProjectFunctionSource extends FunctionSourceQueryResult {
  /** Project-relative path. Null means the run is indexed but its source directory is not attached to this pipeline. */
  readonly projectPath: string | null;
  readonly available: boolean;
}

export interface ProjectFunctionDetail {
  readonly entity: EntityQueryResult;
  readonly analyses: readonly ProjectFunctionAnalysis[];
  readonly references: { readonly incoming: number; readonly outgoing: number };
}

export interface ProjectFunctionResult {
  readonly schemaVersion: 1;
  readonly kind: "project-function";
  readonly identifier: string;
  readonly scope: ProjectQueryScope;
  readonly snapshotRevision: string;
  readonly resolution: "found" | "ambiguous" | "not-found";
  readonly candidates: readonly EntityQueryResult[];
  readonly candidatesTruncated: boolean;
  readonly function: ProjectFunctionDetail | null;
}

export interface ProjectXrefQuery {
  readonly identifier: string;
  readonly pipelineId?: string;
  readonly direction?: "incoming" | "outgoing" | "both";
  readonly relation?: string;
  readonly certainty?: ReferenceCertainty;
  readonly cursor?: string;
  readonly limit?: number;
}

export interface ProjectXrefItem extends ReferenceQueryResult {
  readonly directions: readonly ("incoming" | "outgoing")[];
}

export interface ProjectXrefResult extends ProjectQueryPage<ProjectXrefItem> {
  readonly schemaVersion: 1;
  readonly kind: "project-xref-page";
  readonly identifier: string;
  readonly scope: ProjectQueryScope;
  readonly resolution: "found" | "ambiguous" | "not-found";
  readonly entity: EntityQueryResult | null;
  readonly candidates: readonly EntityQueryResult[];
  readonly candidatesTruncated: boolean;
  readonly direction: "incoming" | "outgoing" | "both";
  readonly relation: string | null;
  readonly certainty: ReferenceCertainty | null;
  readonly total: number;
}

export interface ProjectCallGraphQuery {
  readonly identifier: string;
  readonly pipelineId?: string;
  readonly direction?: "incoming" | "outgoing" | "both";
  readonly certainty?: ReferenceCertainty;
  readonly depth?: number;
  readonly maxNodes?: number;
}

export interface ProjectCallGraphNode {
  readonly nodeId: string;
  readonly entityKey: string | null;
  readonly displayName: string;
  readonly sourcePath: string | null;
  readonly status: EntityQueryResult["status"] | "external" | "unresolved";
  readonly distance: number;
  readonly root: boolean;
}

export interface ProjectCallGraphEdge {
  readonly edgeId: string;
  readonly sourceNodeId: string;
  readonly targetNodeId: string;
  readonly relation: string;
  readonly certainty: ReferenceCertainty;
  readonly callsites: number;
  readonly pcs: readonly string[];
}

export interface ProjectCallGraphResult {
  readonly schemaVersion: 1;
  readonly kind: "project-call-graph";
  readonly identifier: string;
  readonly scope: ProjectQueryScope;
  readonly snapshotRevision: string;
  readonly resolution: "found" | "ambiguous" | "not-found";
  readonly root: EntityQueryResult | null;
  readonly candidates: readonly EntityQueryResult[];
  readonly candidatesTruncated: boolean;
  readonly direction: "incoming" | "outgoing" | "both";
  readonly certainty: ReferenceCertainty | null;
  readonly depth: number;
  readonly maxNodes: number;
  readonly nodes: readonly ProjectCallGraphNode[];
  readonly edges: readonly ProjectCallGraphEdge[];
  readonly truncated: boolean;
  readonly omittedCallsites: number;
}

export interface ProjectDiagnosticQuery {
  readonly pipelineId?: string;
  readonly functionKey?: string;
  readonly runKey?: string;
  readonly stage?: string;
  readonly severity?: string;
  readonly code?: string;
  readonly text?: string;
  readonly includeHistory?: boolean;
  readonly cursor?: string;
  readonly limit?: number;
}

export interface ProjectDiagnosticItem extends DiagnosticQueryResult {
  readonly title: string;
  readonly message: string;
  readonly recoveryAction: string | null;
  readonly pc: string | null;
}

export interface ProjectPipelineDiagnostic {
  readonly pipelineId: string;
  readonly inputName: string;
  readonly pipelineState: ProjectAnalysisManifest["state"];
  readonly stage: string;
  readonly severity: "error" | "warning";
  readonly code: string;
  readonly message: string;
  readonly createdAt: string;
}

export interface ProjectDiagnosticPage extends ProjectQueryPage<ProjectDiagnosticItem> {
  readonly schemaVersion: 1;
  readonly kind: "project-diagnostic-page";
  readonly scope: ProjectQueryScope;
  readonly currentOnly: boolean;
  readonly total: number;
  readonly pipelineDiagnostics: readonly ProjectPipelineDiagnostic[];
}

export interface ProjectHistoryPipeline {
  readonly pipelineId: string;
  readonly inputName: string;
  readonly inputKind: string;
  readonly state: ProjectAnalysisManifest["state"];
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly abcFiles: number;
  readonly completedStages: number;
  readonly totalStages: number;
  readonly currentStage: string | null;
  readonly failure: { readonly stage: string; readonly code: string; readonly message: string } | null;
  readonly selected: boolean;
}

export interface ProjectHistoryRun {
  readonly runId: string;
  readonly kind: string;
  readonly status: string;
  readonly artifactIds: readonly string[];
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly completedAt: string | null;
  readonly failure: { readonly code: string; readonly message: string } | null;
}

export interface ProjectHistoryResult {
  readonly schemaVersion: 1;
  readonly kind: "project-history";
  readonly projectId: string;
  readonly selectedPipelineId: string | null;
  readonly pipelines: readonly ProjectHistoryPipeline[];
  readonly projectRuns: readonly ProjectHistoryRun[];
  readonly analysisRuns: readonly AnalysisRunQueryResult[];
}

export class ProjectQueryError extends Error {
  constructor(readonly code: "INVALID_CURSOR" | "STALE_CURSOR", message: string) {
    super(`${code}: ${message}`);
  }
}

/** Stable, index-only project queries shared by the CLI and the future desktop IPC layer. */
export class ProjectQueryService {
  constructor(private readonly project: ProjectService, private readonly index: IndexService) {}

  async search(query: ProjectSearchQuery): Promise<ProjectSearchPage> {
    const scope = await this.scope(query.pipelineId);
    const limit = queryLimit(query.limit); const mode = query.mode ?? "substring";
    const revision = this.index.snapshotRevision(scopeOptions(scope));
    const signature = querySignature("search", { text: query.text, mode, kind: query.kind ?? null, scope });
    const key = decodeCursor(query.cursor, signature, revision);
    const options = { mode, limit, cursor: key, ...scopeOptions(scope),
      ...(query.kind === undefined ? {} : { kind: query.kind }) } satisfies SearchOptions;
    const items = this.index.search(query.text, options);
    const hasMore = await this.hasMore(items, limit, (cursor) =>
      this.index.search(query.text, { ...options, cursor, limit: 1 }));
    return {
      schemaVersion: 1, kind: "project-search-page", query: query.text, searchMode: mode,
      entityKind: query.kind ?? null, scope, items, snapshotRevision: revision,
      nextCursor: hasMore ? encodeCursor(signature, revision, items.at(-1)!.documentKey) : null,
      enumerationComplete: !hasMore,
    };
  }

  async function(query: ProjectFunctionQuery): Promise<ProjectFunctionResult> {
    const scope = await this.scope(query.pipelineId); const revision = this.index.snapshotRevision(scopeOptions(scope));
    const resolved = this.resolveEntity(query.identifier, scope, "function");
    if (resolved.resolution !== "found") return {
      schemaVersion: 1, kind: "project-function", identifier: query.identifier, scope,
      snapshotRevision: revision, resolution: resolved.resolution, candidates: resolved.candidates,
      candidatesTruncated: resolved.candidatesTruncated, function: null,
    };
    const entity = resolved.entity;
    const analyses = this.index.functionAnalyses(entity.entityKey, { ...scopeOptions(scope),
      ...(query.runKey === undefined ? {} : { runKey: query.runKey }), limit: 20 });
    const pipelines = await ProjectAnalysisPipeline.list(this.project);
    const enriched: ProjectFunctionAnalysis[] = [];
    for (const analysis of analyses) {
      const sources = this.index.functionSources(analysis.runKey, entity.entityKey, 1_000);
      enriched.push({ ...analysis, sources: await Promise.all(sources.map((source) =>
        this.sourceLocation(source, analysis.artifactId, scope.pipelineId, pipelines))) });
    }
    return {
      schemaVersion: 1, kind: "project-function", identifier: query.identifier, scope,
      snapshotRevision: revision, resolution: "found", candidates: [entity], candidatesTruncated: false,
      function: { entity, analyses: enriched, references: {
        incoming: this.index.referenceCount(entity.entityKey, { direction: "incoming", ...scopeOptions(scope) }),
        outgoing: this.index.referenceCount(entity.entityKey, { direction: "outgoing", ...scopeOptions(scope) }),
      } },
    };
  }

  async xrefs(query: ProjectXrefQuery): Promise<ProjectXrefResult> {
    const scope = await this.scope(query.pipelineId); const direction = query.direction ?? "both";
    const revision = this.index.snapshotRevision(scopeOptions(scope));
    const resolved = this.resolveEntity(query.identifier, scope);
    const empty = { schemaVersion: 1 as const, kind: "project-xref-page" as const,
      identifier: query.identifier, scope, resolution: resolved.resolution, entity: null,
      candidates: resolved.candidates, candidatesTruncated: resolved.candidatesTruncated,
      direction, relation: query.relation ?? null, certainty: query.certainty ?? null, total: 0,
      items: [], nextCursor: null, snapshotRevision: revision, enumerationComplete: true };
    if (resolved.resolution !== "found") return empty;
    const entity = resolved.entity; const limit = queryLimit(query.limit);
    const signature = querySignature("xref", { entityKey: entity.entityKey, direction,
      relation: query.relation ?? null, certainty: query.certainty ?? null, scope });
    const key = decodeCursor(query.cursor, signature, revision);
    const options = { direction, cursor: key, limit, ...scopeOptions(scope),
      ...(query.relation === undefined ? {} : { relation: query.relation }),
      ...(query.certainty === undefined ? {} : { certainty: query.certainty }) };
    const references = this.index.references(entity.entityKey, options);
    const hasMore = await this.hasMore(references, limit, (cursor) =>
      this.index.references(entity.entityKey, { ...options, cursor, limit: 1 }));
    const items = references.map((reference): ProjectXrefItem => ({ ...reference,
      directions: [
        ...(reference.targetKey === entity.entityKey ? ["incoming" as const] : []),
        ...(reference.sourceKey === entity.entityKey ? ["outgoing" as const] : []),
      ] }));
    return { ...empty, resolution: "found", entity, candidates: [entity], total:
      this.index.referenceCount(entity.entityKey, options), items,
      nextCursor: hasMore ? encodeCursor(signature, revision, references.at(-1)!.referenceId) : null,
      enumerationComplete: !hasMore };
  }

  async callGraph(query: ProjectCallGraphQuery): Promise<ProjectCallGraphResult> {
    const scope = await this.scope(query.pipelineId); const revision = this.index.snapshotRevision(scopeOptions(scope));
    const direction = query.direction ?? "both"; const depth = boundedGraphValue(query.depth, 1, 3, 2);
    const maxNodes = boundedGraphValue(query.maxNodes, 2, 200, 60);
    const resolved = this.resolveEntity(query.identifier, scope, "function");
    const empty = { schemaVersion: 1 as const, kind: "project-call-graph" as const,
      identifier: query.identifier, scope, snapshotRevision: revision, resolution: resolved.resolution,
      root: null, candidates: resolved.candidates, candidatesTruncated: resolved.candidatesTruncated,
      direction, certainty: query.certainty ?? null, depth, maxNodes,
      nodes: [] as ProjectCallGraphNode[], edges: [] as ProjectCallGraphEdge[], truncated: false,
      omittedCallsites: 0 };
    if (resolved.resolution !== "found") return empty;

    const nodes = new Map<string, ProjectCallGraphNode>();
    const queue: { readonly entityKey: string; readonly distance: number }[] = [];
    const expanded = new Set<string>(); const seenReferences = new Set<string>();
    const edges = new Map<string, { edgeId: string; sourceNodeId: string; targetNodeId: string;
      relation: string; certainty: ReferenceCertainty; callsites: number; pcs: string[] }>();
    let truncated = false; let omittedCallsites = 0;

    const addEntity = (entityKey: string, distance: number, fallbackName?: string | null): boolean => {
      const previous = nodes.get(entityKey);
      if (previous !== undefined) {
        if (distance < previous.distance) nodes.set(entityKey, { ...previous, distance });
        return true;
      }
      if (nodes.size >= maxNodes) { truncated = true; return false; }
      const entity = this.index.entity(entityKey, scopeOptions(scope));
      nodes.set(entityKey, entity === null ? { nodeId: entityKey, entityKey,
        displayName: fallbackName ?? entityKey, sourcePath: null, status: "external", distance, root: false } :
        { nodeId: entityKey, entityKey, displayName: entity.displayName ?? entity.originalEntityId,
          sourcePath: entity.sourcePath, status: entity.status, distance, root: entityKey === resolved.entity.entityKey });
      if (entity?.kind === "function" && distance < depth) queue.push({ entityKey, distance });
      return true;
    };
    addEntity(resolved.entity.entityKey, 0, resolved.entity.displayName);

    for (let cursor = 0; cursor < queue.length; cursor += 1) {
      const current = queue[cursor]!;
      if (expanded.has(current.entityKey) || current.distance >= depth) continue;
      expanded.add(current.entityKey);
      const options = { direction, relation: "call", limit: 1_000, ...scopeOptions(scope),
        ...(query.certainty === undefined ? {} : { certainty: query.certainty }) } as const;
      const total = this.index.referenceCount(current.entityKey, options);
      const references = this.index.references(current.entityKey, options);
      if (references.length < total) { truncated = true; omittedCallsites += total - references.length; }
      for (const reference of references) {
        if (seenReferences.has(reference.referenceId)) continue;
        seenReferences.add(reference.referenceId);
        if (reference.targetKey === null) {
          if (reference.sourceKey !== current.entityKey) continue;
          const nodeId = `unresolved:${reference.sourceKey}`;
          if (!nodes.has(nodeId)) {
            if (nodes.size >= maxNodes) { truncated = true; omittedCallsites += 1; continue; }
            nodes.set(nodeId, { nodeId, entityKey: null, displayName: "未解析调用", sourcePath: null,
              status: "unresolved", distance: current.distance + 1, root: false });
          }
          aggregateCallGraphEdge(edges, reference.sourceKey, nodeId, reference);
          continue;
        }
        const neighbourKey = reference.sourceKey === current.entityKey ? reference.targetKey : reference.sourceKey;
        const fallbackName = reference.sourceKey === neighbourKey ? reference.sourceName : reference.targetName;
        if (!addEntity(neighbourKey, current.distance + 1, fallbackName)) { omittedCallsites += 1; continue; }
        aggregateCallGraphEdge(edges, reference.sourceKey, reference.targetKey, reference);
      }
    }
    return { ...empty, resolution: "found", root: resolved.entity, candidates: [resolved.entity],
      nodes: [...nodes.values()].sort((a, b) => a.distance - b.distance || a.nodeId.localeCompare(b.nodeId)),
      edges: [...edges.values()].sort((a, b) => a.edgeId.localeCompare(b.edgeId)), truncated, omittedCallsites };
  }

  async diagnostics(query: ProjectDiagnosticQuery = {}): Promise<ProjectDiagnosticPage> {
    const scope = await this.scope(query.pipelineId); const currentOnly = query.includeHistory !== true;
    const limit = queryLimit(query.limit); const revision = this.index.diagnosticRevision(scopeOptions(scope));
    const signature = querySignature("diagnostic", { scope, currentOnly, functionKey: query.functionKey ?? null,
      runKey: query.runKey ?? null, stage: query.stage ?? null, severity: query.severity ?? null,
      code: query.code ?? null, text: query.text ?? null });
    const key = decodeCursor(query.cursor, signature, revision);
    const options = { ...scopeOptions(scope), currentOnly, cursor: key, limit,
      ...(query.functionKey === undefined ? {} : { functionKey: query.functionKey }),
      ...(query.runKey === undefined ? {} : { runKey: query.runKey }),
      ...(query.stage === undefined ? {} : { stage: query.stage }),
      ...(query.severity === undefined ? {} : { severity: query.severity }),
      ...(query.code === undefined ? {} : { code: query.code }),
      ...(query.text === undefined ? {} : { text: query.text }) };
    const raw = this.index.diagnostics(options); const items = raw.map(presentDiagnostic);
    const hasMore = await this.hasMore(raw, limit, (cursor) =>
      this.index.diagnostics({ ...options, cursor, limit: 1 }));
    const pipelines = await ProjectAnalysisPipeline.list(this.project);
    const visiblePipelines = query.pipelineId === undefined ? (currentOnly ? pipelines.slice(0, 1) : pipelines) :
      pipelines.filter((pipeline) => pipeline.pipelineId === query.pipelineId);
    const pipelineItems = query.functionKey !== undefined || query.runKey !== undefined ? [] :
      visiblePipelines.flatMap(pipelineDiagnostics).filter((item) => pipelineDiagnosticMatches(item, query));
    return { schemaVersion: 1, kind: "project-diagnostic-page", scope, currentOnly,
      total: this.index.diagnosticCount(options), items,
      pipelineDiagnostics: query.cursor === undefined ? pipelineItems : [],
      snapshotRevision: revision,
      nextCursor: hasMore ? encodeCursor(signature, revision, raw.at(-1)!.diagnosticId) : null,
      enumerationComplete: !hasMore };
  }

  async history(pipelineId?: string): Promise<ProjectHistoryResult> {
    const scope = await this.scope(pipelineId);
    const [pipelines, runs] = await Promise.all([ProjectAnalysisPipeline.list(this.project), this.project.runs()]);
    return { schemaVersion: 1, kind: "project-history", projectId: this.project.manifest.projectId,
      selectedPipelineId: scope.pipelineId,
      pipelines: pipelines.map((pipeline) => ({ pipelineId: pipeline.pipelineId,
        inputName: pipeline.root.sourceName, inputKind: pipeline.root.inputKind, state: pipeline.state,
        createdAt: pipeline.createdAt, updatedAt: pipeline.updatedAt, abcFiles: pipeline.abcArtifacts.length,
        completedStages: pipeline.stages.filter((stage) => stage.state === "completed").length,
        totalStages: pipeline.stages.length,
        currentStage: pipeline.stages.find((stage) => stage.state === "running" || stage.state === "queued")?.name ?? null,
        failure: pipelineFailure(pipeline), selected: pipeline.pipelineId === scope.pipelineId })),
      projectRuns: runs.map((run) => ({ runId: run.runId, kind: run.kind, status: run.status,
        artifactIds: run.artifactIds, createdAt: run.createdAt, updatedAt: run.updatedAt,
        completedAt: run.completedAt ?? null, failure: run.failure ?? null })),
      analysisRuns: this.index.analysisRuns({ ...scopeOptions(scope), limit: 1_000 }) };
  }

  private async scope(pipelineId?: string): Promise<ProjectQueryScope> {
    if (pipelineId === undefined) return { pipelineId: null, artifactIds: null };
    const pipeline = (await ProjectAnalysisPipeline.list(this.project)).find((item) => item.pipelineId === pipelineId);
    if (pipeline === undefined) throw new Error(`Pipeline not found: ${pipelineId}`);
    return { pipelineId, artifactIds: [...new Set(pipeline.abcArtifacts.map((item) => item.artifactId))].sort() };
  }

  private resolveEntity(identifier: string, scope: ProjectQueryScope, kind?: EntityKind): EntityResolution {
    const exact = this.index.entity(identifier, scopeOptions(scope));
    if (exact !== null && (kind === undefined || exact.kind === kind)) return {
      resolution: "found", entity: exact, candidates: [exact], candidatesTruncated: false };
    const overlay = this.index.overlayEntitiesByName(identifier, scope.artifactIds ?? undefined)
      .filter((entity) => kind === undefined || entity.kind === kind);
    const hits = this.index.search(identifier, { mode: "exact", limit: 51, ...scopeOptions(scope),
      ...(kind === undefined ? {} : { kind }) });
    const candidates = [...new Map([...overlay.map((entity) => [entity.entityKey, entity] as const),
      ...[...new Set(hits.flatMap((item) => item.entityKey === null ? [] : [item.entityKey]))]
      .flatMap((entityKey) => {
        const entity = this.index.entity(entityKey, scopeOptions(scope)); return entity === null ? [] : [entity];
      }).map((entity) => [entity.entityKey, entity] as const)]).values()];
    if (candidates.length === 1) return { resolution: "found", entity: candidates[0]!, candidates,
      candidatesTruncated: false };
    return { resolution: candidates.length === 0 ? "not-found" : "ambiguous",
      candidates: candidates.slice(0, 50), candidatesTruncated: candidates.length > 50 };
  }

  private async sourceLocation(source: FunctionSourceQueryResult, artifactId: string, selectedPipelineId: string | null,
                               pipelines: readonly ProjectAnalysisManifest[]): Promise<ProjectFunctionSource> {
    const candidates = pipelines.filter((pipeline) => (selectedPipelineId === null || pipeline.pipelineId === selectedPipelineId) &&
      pipeline.abcArtifacts.some((abc) => abc.artifactId === artifactId));
    for (const pipeline of candidates) for (const abc of pipeline.abcArtifacts) {
      if (abc.artifactId !== artifactId) continue;
      const root = join(this.project.root, "analyses", pipeline.pipelineId, "abc", abc.occurrenceId, "source-project");
      try {
        const manifest = JSON.parse(await readFile(join(root, "manifest.json"), "utf8")) as
          { analysis?: { runKey?: unknown } };
        if (manifest.analysis?.runKey !== source.runKey) continue;
        const absolute = containedPath(root, source.sourcePath); await access(absolute);
        return { ...source, projectPath: portablePath(this.project.root, absolute), available: true };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    return { ...source, projectPath: null, available: false };
  }

  private async hasMore<T>(items: readonly T[], limit: number,
                           probe: (cursor: string) => readonly T[]): Promise<boolean> {
    if (items.length < limit || items.length === 0) return false;
    const item = items.at(-1) as T & { documentKey?: string; referenceId?: string; diagnosticId?: string };
    const cursor = item.documentKey ?? item.referenceId ?? item.diagnosticId;
    return cursor !== undefined && probe(cursor).length > 0;
  }
}

type EntityResolution = { readonly resolution: "found"; readonly entity: EntityQueryResult;
  readonly candidates: readonly EntityQueryResult[]; readonly candidatesTruncated: false } | {
  readonly resolution: "ambiguous" | "not-found"; readonly candidates: readonly EntityQueryResult[];
  readonly candidatesTruncated: boolean };

interface CursorPayload { readonly version: 1; readonly signature: string; readonly revision: string; readonly key: string }

function scopeOptions(scope: ProjectQueryScope): { readonly artifactIds?: readonly string[] } {
  return scope.artifactIds === null ? {} : { artifactIds: scope.artifactIds };
}

function queryLimit(value = 200): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > 1_000)
    throw new Error("Query limit must be between 1 and 1000");
  return value;
}

function boundedGraphValue(value: number | undefined, minimum: number, maximum: number, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum)
    throw new Error(`Call graph value must be between ${minimum} and ${maximum}`);
  return value;
}

function aggregateCallGraphEdge(
  edges: Map<string, { edgeId: string; sourceNodeId: string; targetNodeId: string; relation: string;
    certainty: ReferenceCertainty; callsites: number; pcs: string[] }>,
  sourceNodeId: string,
  targetNodeId: string,
  reference: ReferenceQueryResult,
): void {
  const key = [sourceNodeId, targetNodeId, reference.relation, reference.certainty].join("\0");
  const previous = edges.get(key);
  if (previous === undefined) {
    edges.set(key, { edgeId: createHash("sha256").update(key).digest("base64url"), sourceNodeId, targetNodeId,
      relation: reference.relation, certainty: reference.certainty, callsites: 1,
      pcs: reference.pc === null ? [] : [reference.pc] });
    return;
  }
  previous.callsites += 1;
  if (reference.pc !== null && previous.pcs.length < 8 && !previous.pcs.includes(reference.pc))
    previous.pcs.push(reference.pc);
}

function querySignature(kind: string, value: unknown): string {
  return createHash("sha256").update(kind).update("\0").update(JSON.stringify(value)).digest("base64url");
}

function encodeCursor(signature: string, revision: string, key: string): string {
  const payload: CursorPayload = { version: 1, signature, revision, key };
  return Buffer.from(JSON.stringify(payload)).toString("base64url");
}

function decodeCursor(cursor: string | undefined, signature: string, revision: string): string {
  if (cursor === undefined) return "";
  let payload: unknown;
  try { payload = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")); }
  catch { throw new ProjectQueryError("INVALID_CURSOR", "cursor is not valid base64url JSON"); }
  if (payload === null || typeof payload !== "object" || Array.isArray(payload))
    throw new ProjectQueryError("INVALID_CURSOR", "cursor payload must be an object");
  const record = payload as Partial<CursorPayload>;
  if (record.version !== 1 || record.signature !== signature || typeof record.revision !== "string" ||
      typeof record.key !== "string" || record.key.length === 0)
    throw new ProjectQueryError("INVALID_CURSOR", "cursor does not belong to this query");
  if (record.revision !== revision)
    throw new ProjectQueryError("STALE_CURSOR", "the indexed snapshot changed; restart from the first page");
  return record.key;
}

function containedPath(base: string, child: string): string {
  const target = resolve(base, child); const relation = relative(base, target);
  if (relation === "" || relation === ".." || relation.startsWith(`..${sep}`))
    throw new Error(`Source path escapes its project: ${child}`);
  return target;
}

function portablePath(base: string, path: string): string {
  return relative(base, path).split(sep).join("/");
}

const DIAGNOSTIC_TITLES: Readonly<Record<string, string>> = {
  UNDECODED_CODE_TAIL: "函数末尾仍有未解码字节",
  INVALID_INSTRUCTION_STREAM: "指令流无法完整解码",
  INVALID_BRANCH_TARGET: "跳转目标无效",
  INVALID_TRY_RANGE: "异常处理范围无效",
  INVALID_HANDLER_RANGE: "异常处理入口无效",
  FUNCTION_BUILD_FAILED: "函数控制流构建失败",
  RAW_GRAPH_BINDING_AMBIGUOUS: "原始指令与控制流绑定不唯一",
  RAW_GRAPH_BINDING_UNAVAILABLE: "缺少原始指令与控制流绑定",
  PRINT_UNREPRESENTABLE: "部分结构无法表示为可读源码",
  NO_BODY: "函数没有可分析的函数体",
  OPAQUE_OPERATION: "存在尚未支持的操作",
  DEGRADED_REGION: "局部结构已降级输出",
  UNCLASSIFIED_TRANSFER: "存在未分类的控制流转移",
  UNRESOLVED_PHI: "分支合并值未能消除",
};

function presentDiagnostic(item: DiagnosticQueryResult): ProjectDiagnosticItem {
  const message = stringDetail(item.detail, "message") ?? stringDetail(item.detail, "reason") ??
    DIAGNOSTIC_TITLES[item.code] ?? item.code;
  const recoveryAction = stringDetail(item.detail, "recoveryAction") ?? null;
  const pc = stringDetail(item.detail, "originalPc") ?? stringDetail(item.detail, "pc") ??
    stringDetail(item.detail, "fileOffset") ?? null;
  return { ...item, title: DIAGNOSTIC_TITLES[item.code] ?? "分析诊断", message, recoveryAction, pc };
}

function stringDetail(detail: Readonly<Record<string, unknown>>, key: string): string | null {
  const value = detail[key];
  return typeof value === "string" && value.length > 0 ? value : typeof value === "number" ? String(value) : null;
}

function pipelineFailure(pipeline: ProjectAnalysisManifest): ProjectHistoryPipeline["failure"] {
  const stage = pipeline.stages.find((item) => item.error !== undefined);
  return stage?.error === undefined ? null : { stage: stage.name, ...stage.error };
}

function pipelineDiagnostics(pipeline: ProjectAnalysisManifest): readonly ProjectPipelineDiagnostic[] {
  return pipeline.stages.flatMap((stage) => stage.error === undefined ? [] : [{ pipelineId: pipeline.pipelineId,
    inputName: pipeline.root.sourceName, pipelineState: pipeline.state, stage: stage.name,
    severity: stage.state === "cancelled" ? "warning" as const : "error" as const,
    code: stage.error.code, message: stage.error.message, createdAt: stage.completedAt ?? pipeline.updatedAt }]);
}

function pipelineDiagnosticMatches(item: ProjectPipelineDiagnostic, query: ProjectDiagnosticQuery): boolean {
  if (query.stage !== undefined && item.stage !== query.stage) return false;
  if (query.severity !== undefined && item.severity !== query.severity) return false;
  if (query.code !== undefined && item.code !== query.code) return false;
  const text = query.text?.trim().toLocaleLowerCase();
  return text === undefined || text.length === 0 || item.code.toLocaleLowerCase().includes(text) ||
    item.message.toLocaleLowerCase().includes(text) || item.inputName.toLocaleLowerCase().includes(text);
}
