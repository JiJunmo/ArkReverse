import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { IndexService, BaselineEntityIndexRecord, BaselineReferenceResult,
  BaselineSearchResult, EntityQueryResult } from "@arkreverse/index";
import { restoreRecoveryContextOrderV1, type RecoveryContextV1 } from "@arkreverse/recover";
import { refreshCatalogMemberEvidence, type ModulePackageHint, type SourcePackageDependency, type SourcePackageSummary, type SourceUnit, type SourceUnitCatalogV1 } from "@arkreverse/source";
import type { Sha256Hash } from "@arkreverse/storage";
import { DecompilerCodeCacheService,
  type DecompilerCacheIdentity } from "./decompiler-code-cache-service.js";
import { LowLevelViewService, type BytecodeCfgSliceV1, type CfgSliceInput,
  type PandaInstructionPageInput, type PandaInstructionPageV1 } from "./low-level-view-service.js";
import { ProjectService } from "./project-service.js";
import { PackageFileService } from "./package-file-service.js";
import { AppInfoService } from "./app-info-service.js";
import { PackageResourceService } from "./package-resource-service.js";
import { AnnotationService } from "./annotation-service.js";
import { NavigationService } from "./navigation-service.js";
import { ProjectCleanupService } from "./project-cleanup-service.js";
import { SourceSearchService, type SourceSearchResultV1,
  type SourceTextSearchOptions, type SourceSearchProgress } from "./source-search-service.js";
import { SourceViewService, SOURCE_VIEW_BUILD, type FinalSource, type SourceViewInput, type ViewedSource } from "./source-view-service.js";
import { DiagnosticService, type DiagnosticQuery } from "./diagnostic-service.js";
import { canonicalHash } from "@arkreverse/sir";
import type { SourceOutputMode } from "@arkreverse/protocol";
import { queryIdentity, readQueryCursor, writeQueryCursor } from "./query-cursor.js";
import { BASELINE_POLICY_VERSION } from './baseline-indexer.js';
import { StreamingSourceExportService, type StreamingSourceExportInput,
  type StreamingSourceExportProgress, type StreamingSourceExportResult,
  type StreamingExportArtifactInput } from "./streaming-source-export-service.js";

const CONTEXT_PATH = ".arkreverse/headless-context.json";

export interface HeadlessPackageMetaV1 {
  readonly rootArtifactId: Sha256Hash;
  readonly packageName: string;
  readonly packageKind: "hap" | "hsp" | "app" | "abc" | "zip";
  readonly containerPath?: string;
  readonly bundleName: string | null;
  readonly moduleName: string | null;
  readonly moduleType: string | null;
  readonly dependencies: readonly SourcePackageDependency[];
}

export interface HeadlessWorkspaceLinkV1 {
  readonly packageContextHash: string;
  readonly linkRevision: string;
  readonly linkPolicyVersion: number;
  readonly edgeCount: number;
}

export interface HeadlessProjectArtifactV1 {
  readonly baselinePolicyVersion?: number;
  readonly recoveryEvidence?: import("./lightweight-catalog-service.js").RecoveryEvidenceSummary;
  readonly packageMeta?: HeadlessPackageMetaV1;
  readonly abcArtifactId: Sha256Hash;
  readonly catalogArtifactId: Sha256Hash;
  readonly recoveryContextArtifactId?: Sha256Hash;
  readonly cacheIdentity: DecompilerCacheIdentity;
}

export interface HeadlessProjectContextV1 {
  readonly schemaVersion: 1;
  readonly kind: "headless-project-context";
  readonly projectId: string;
  readonly artifacts: readonly HeadlessProjectArtifactV1[];
  readonly workspaceLink?: HeadlessWorkspaceLinkV1;
  readonly createdAt: string;
}

export interface HeadlessProjectOpenOptions {
  readonly readOnly?: boolean;
  readonly workerPath?: string;
}

interface HeadlessSourceInput {
  readonly sourceUnitKey: string;
  readonly mode?: SourceOutputMode;
  readonly overlayRevision?: number;
  readonly signal?: AbortSignal;
  readonly nameOverlays?: Readonly<Record<string, string>>;
}

interface LoadedArtifact extends StreamingExportArtifactInput {
  readonly descriptor: HeadlessProjectArtifactV1;
}

export interface HeadlessSourceUnitSummary {
  readonly sourceUnitKey: string;
  readonly artifactId: string;
  readonly logicalPath: string;
  readonly moduleName: string;
  readonly pathEvidence: SourceUnit["pathEvidence"];
  readonly classCount: number;
  readonly functionCount: number;
  readonly classes: readonly {
    readonly classUnitKey: string;
    readonly displayName: string;
    readonly baseClass: SourceUnit["classes"][number]["baseClass"];
  }[];
}

export interface HeadlessSourceUnitPage {
  readonly schemaVersion: 1;
  readonly kind: "headless-source-unit-page";
  readonly projectId: string;
  readonly items: readonly HeadlessSourceUnitSummary[];
  readonly nextCursor: string | null;
  readonly total: number;
  readonly enumerationComplete: boolean;
}

export interface HeadlessProjectSummary {
  readonly schemaVersion: 1;
  readonly kind: "headless-project-summary";
  readonly projectId: string;
  readonly name: string;
  readonly readOnly: boolean;
  readonly artifacts: number;
  readonly sourceUnits: number;
  readonly classes: number;
  readonly functions: number;
  readonly baselines: readonly string[];
}

export interface HeadlessIndexSearchResult {
  readonly schemaVersion: 1;
  readonly kind: "headless-index-search";
  readonly projectId: string;
  readonly query: string;
  readonly items: readonly (BaselineSearchResult & { readonly baselineKey: string })[];
  readonly truncated: boolean;
}

export interface HeadlessReferenceResult {
  readonly schemaVersion: 1;
  readonly kind: "headless-reference-result";
  readonly projectId: string;
  readonly entityKey: string;
  readonly direction: "incoming" | "outgoing" | "both";
  readonly items: readonly (Omit<BaselineReferenceResult, "sites"> & { readonly baselineKey: string;
    readonly sites: BaselineReferenceResult["sites"]; readonly siteCount: number;
    readonly sitesTruncated: boolean })[];
  readonly truncated: boolean;
}

export interface HeadlessCallGraphResult {
  readonly snapshotRevision: string;
  readonly coverage: { readonly scanComplete: boolean; readonly current: boolean; readonly requiresReindex: boolean;
    readonly indexedFunctions: number; readonly totalFunctions: number;
    readonly dynamicDispatchComplete: false; readonly referenceEngine: 'ssa-value-flow-v1' | 'raw-operands-v1' };
  readonly scopeComplete: boolean;
  readonly dynamicDispatchComplete: false;
  readonly schemaVersion: 1;
  readonly kind: "headless-call-graph";
  readonly projectId: string;
  readonly rootEntityKey: string;
  readonly direction: "incoming" | "outgoing" | "both";
  readonly depth: number;
  readonly nodes: readonly { readonly entityKey: string; readonly displayName: string;
    readonly distance: number; readonly root: boolean }[];
  readonly edges: readonly { readonly sourceKey: string; readonly targetKey: string;
    readonly relation: string; readonly certainty: string; readonly sites: number }[];
  readonly truncated: boolean;
}

export interface HeadlessIndexedEntity {
  readonly baselineKey: string;
  readonly artifactId: string;
  readonly entity: BaselineEntityIndexRecord;
}

/**
 * Persists only stable object identities needed by the on-demand core. It never stores host paths or
 * materialized Raw/CFG/SIR/AST values.
 */
export async function publishHeadlessProjectContext(
  project: ProjectService,
  artifacts: readonly HeadlessProjectArtifactV1[],
  options: { readonly workspaceLink?: HeadlessWorkspaceLinkV1 } = {},
): Promise<HeadlessProjectContextV1> {
  if (project.readOnly) throw new Error("PROJECT_READ_ONLY: Cannot publish headless context");
  if (artifacts.length === 0) throw new Error("Headless project context requires at least one ABC artifact");
  const state = await project.state();
  for (const descriptor of artifacts) {
    for (const artifactId of [descriptor.abcArtifactId, descriptor.catalogArtifactId,
      descriptor.recoveryContextArtifactId].filter((value): value is Sha256Hash => value !== undefined)) {
      if (state.artifacts[artifactId] === undefined) throw new Error(`Context artifact is not registered: ${artifactId}`);
    }
    if (descriptor.cacheIdentity.baselineKey.length === 0) throw new Error("Context baseline key is empty");
  }
  const context: HeadlessProjectContextV1 = {
    schemaVersion: 1,
    kind: "headless-project-context",
    projectId: project.manifest.projectId,
    artifacts,
    ...(options.workspaceLink === undefined ? {} : { workspaceLink: options.workspaceLink }),
    createdAt: new Date().toISOString(),
  };
  await atomicWriteJson(join(project.root, CONTEXT_PATH), context);
  return context;
}

/** Shared no-UI application facade used by the CLI, desktop utility process, and MCP adapter. */
export class HeadlessProjectSession {
  readonly summary: HeadlessProjectSummary;
  readonly #decompiler: DecompilerCodeCacheService;
  readonly #lowLevel = new LowLevelViewService();
  readonly #sourceSearch: SourceSearchService;
  readonly #views: SourceViewService;
  readonly #quality: DiagnosticService;
  readonly #workspaceUnits: readonly SourceUnit[];
  readonly #workspaceModuleHints: readonly ModulePackageHint[];
  readonly #workspaceContextHash: string;
  readonly #activeLinkRevision: string | null;
  readonly files: PackageFileService;
  readonly appInfo: AppInfoService;
  readonly packageResources: PackageResourceService;
  readonly navigation: NavigationService;
  readonly annotations: AnnotationService;
  readonly cleanup: ProjectCleanupService;

  private constructor(readonly project: ProjectService, private readonly index: IndexService,
                      private readonly artifacts: readonly LoadedArtifact[],
                      private readonly ownsResources: boolean,
                      workspaceLink?: HeadlessWorkspaceLinkV1) {
    this.#decompiler = new DecompilerCodeCacheService(project.codeCache);
    this.#views = new SourceViewService(project.codeCache, this.#decompiler);
    this.#quality = new DiagnosticService(project);
    this.#workspaceUnits = artifacts.flatMap(artifact => artifact.catalog.units);
    this.#workspaceModuleHints = artifacts.flatMap(artifact => artifact.catalog.units
      .filter(unit => Boolean(unit.moduleName))
      .map(unit => ({
        moduleName: unit.moduleName,
        bundleName: artifact.descriptor.packageMeta?.bundleName ?? null,
        packageModuleName: artifact.descriptor.packageMeta?.moduleName ?? null,
      })));
    this.#workspaceContextHash = workspaceLink?.packageContextHash ?? canonicalHash({
      kind: "headless-workspace-context",
      version: 1,
      artifacts: artifacts.map(item => ({
        artifactId: item.descriptor.abcArtifactId,
        catalogId: item.catalog.catalogId,
        recoveryContextArtifactId: item.descriptor.recoveryContextArtifactId ?? null,
      })),
    });
    this.#activeLinkRevision = workspaceLink?.linkRevision
      ?? index.workspaceLinkRevision(this.#workspaceContextHash)?.linkRevision
      ?? null;
    this.files = new PackageFileService(project);
    this.appInfo = new AppInfoService(this.files, () => this.sourceDirectory());
    this.packageResources = new PackageResourceService(this.files, this.appInfo);
    this.navigation = new NavigationService({ units: () => this.sourceUnits(),
      source: async (key, mode) => (await this.getFinalSource({ sourceUnitKey: key, mode })).view });
    this.annotations = new AnnotationService(index, key => this.queryEntity(key));
    this.cleanup = new ProjectCleanupService(project, index);
    this.#sourceSearch = new SourceSearchService(project.codeCache, this.#decompiler, view => this.recordView(view));
    this.summary = summarize(project, artifacts);
  }

  static async open(root: string, options: HeadlessProjectOpenOptions = {}): Promise<HeadlessProjectSession> {
    const project = await ProjectService.openForAnalysis(root, { readOnly: options.readOnly ?? false });
    let index: IndexService | undefined;
    try {
      const loaded = await loadArtifacts(project, options.workerPath);
      index = await project.openIndex();
      return new HeadlessProjectSession(project, index, loaded.artifacts, true, loaded.workspaceLink);
    } catch (error) {
      index?.close();
      await project.close();
      throw error;
    }
  }

  /** Shares an already-open project/index owned by a host such as the desktop workbench. */
  static async attach(project: ProjectService, index: IndexService,
                      options: Omit<HeadlessProjectOpenOptions, "readOnly"> = {}): Promise<HeadlessProjectSession> {
    const loaded = await loadArtifacts(project, options.workerPath);
    return new HeadlessProjectSession(project, index, loaded.artifacts, false, loaded.workspaceLink);
  }

  workspaceContextHash(): string { return this.#workspaceContextHash; }

  packages(): readonly SourcePackageSummary[] {
    const groups = new Map<string, {
      id: string;
      name: string;
      kind: SourcePackageSummary["kind"];
      moduleName: string | null;
      bundleName: string | null;
      moduleType: string | null;
      artifactIds: string[];
      fileCount: number;
      functionCount: number;
      dependencies: SourcePackageDependency[];
    }>();
    for (const artifact of this.artifacts) {
      const meta = artifact.descriptor.packageMeta;
      const id = meta?.rootArtifactId ?? artifact.descriptor.abcArtifactId;
      const key = meta?.containerPath ? `${id}:${meta.containerPath}` : id;
      const existing = groups.get(key);
      const unitCount = artifact.catalog.units.length;
      const fnCount = artifact.catalog.counts.functions;
      if (existing) {
        existing.artifactIds.push(artifact.descriptor.abcArtifactId);
        existing.fileCount += unitCount;
        existing.functionCount += fnCount;
      } else {
        groups.set(key, {
          id,
          name: meta?.packageName ?? (meta?.moduleName ? `${meta.moduleName}.${meta.packageKind}` : artifact.descriptor.abcArtifactId.slice(0, 18)),
          kind: meta?.packageKind ?? "abc",
          moduleName: meta?.moduleName ?? null,
          bundleName: meta?.bundleName ?? null,
          moduleType: meta?.moduleType ?? null,
          artifactIds: [artifact.descriptor.abcArtifactId],
          fileCount: unitCount,
          functionCount: fnCount,
          dependencies: [...(meta?.dependencies ?? [])],
        });
      }
    }
    const present = [...groups.values()];
    return present.map(pkg => {
      const missingDependencies = pkg.dependencies
        .filter(dep => {
          const expectedBundle = dep.bundleName ?? pkg.bundleName;
          return !present.some(other =>
            other.moduleName === dep.moduleName
            && (!expectedBundle || !other.bundleName || other.bundleName === expectedBundle),
          );
        })
        .map(dep => ({
          ...(dep.bundleName ? { bundleName: dep.bundleName } : {}),
          moduleName: dep.moduleName,
        }));
      return {
        ...pkg,
        missingDependencies,
      };
    });
  }

  packageForArtifact(artifactId: string): { readonly id: string; readonly name: string } | null {
    const artifact = this.artifacts.find(item => item.descriptor.abcArtifactId === artifactId);
    if (!artifact) return null;
    const meta = artifact.descriptor.packageMeta;
    const id = meta?.rootArtifactId ?? artifact.descriptor.abcArtifactId;
    const name = meta?.packageName ?? (meta?.moduleName ? `${meta.moduleName}.${meta.packageKind}` : artifact.descriptor.abcArtifactId.slice(0, 18));
    return { id, name };
  }

  listSourceUnits(input: { readonly cursor?: string; readonly limit?: number } = {}): HeadlessSourceUnitPage {
    const all = this.artifacts.flatMap(artifact => artifact.catalog.units.map(unit => ({ artifact, unit })))
      .sort((left, right) => left.unit.logicalPath.localeCompare(right.unit.logicalPath) ||
        left.unit.sourceUnitKey.localeCompare(right.unit.sourceUnitKey));
    const offset = decodeOffsetCursor(input.cursor, all.length);
    const limit = bounded(input.limit, 1, 200, 100, "limit");
    const selected = all.slice(offset, offset + limit);
    const nextOffset = offset + selected.length;
    return { schemaVersion: 1, kind: "headless-source-unit-page", projectId: this.project.manifest.projectId,
      items: selected.map(({ artifact, unit }) => ({ sourceUnitKey: unit.sourceUnitKey,
        artifactId: artifact.catalog.artifactId, logicalPath: unit.logicalPath, moduleName: unit.moduleName,
        pathEvidence: unit.pathEvidence, classCount: unit.classes.length, functionCount: unit.functionCount,
        classes: unit.classes.map(sourceClass => ({ classUnitKey: sourceClass.classUnitKey,
          displayName: sourceClass.displayName, baseClass: sourceClass.baseClass })) })),
      nextCursor: nextOffset < all.length ? encodeOffsetCursor(nextOffset) : null,
      total: all.length, enumerationComplete: nextOffset >= all.length };
  }

  /** Stable catalog metadata only; no bytecode body or intermediate representation is loaded. */
  sourceUnits(): readonly SourceUnit[] {
    return this.artifacts.flatMap(artifact => artifact.catalog.units);
  }

  sourceDirectory() { return this.artifacts.flatMap(artifact => artifact.catalog.units.map(unit => ({
    artifactId: artifact.catalog.artifactId, unit }))); }

  sourceFile(sourceUnitKey: string) { return this.sourceUnit(sourceUnitKey).unit; }

  functionInfo(entityKey: string) {
    const entries = this.sourceUnits().flatMap(unit => [
      ...unit.classes.flatMap(cls => [cls.constructor, ...cls.methods]), ...unit.functions, ...unit.internalFunctions,
    ].filter(fn => fn.entityKey === entityKey).map(fn => ({ sourceUnitKey: unit.sourceUnitKey,
      logicalPath: unit.logicalPath, function: fn })));
    if (entries.length !== 1) throw new Error(entries.length ? "AMBIGUOUS_ENTITY: function has multiple owners" :
      `ENTITY_NOT_FOUND: ${entityKey}`);
    return entries[0]!;
  }

  queryEntity(entityKey: string): EntityQueryResult | null {
    const indexed = this.indexedEntity(entityKey); if (indexed === null) return null;
    const raw = indexed.entity;
    const kind = raw.kind === "record" ? "module-record" : raw.kind === "class" ? "class" :
      raw.kind === "function" ? "function" : raw.kind === "field" ? "field" : raw.kind === "string" ? "string" : "module";
    return { snapshotId: indexed.baselineKey, artifactId: indexed.artifactId, entityKey, kind,
      originalEntityId: raw.rawEntityId ?? String(raw.localId), parentKey: null, parentName: null,
      originalDisplayName: raw.displayName, overlayName: null, displayName: raw.displayName,
      sourcePath: raw.sourcePath, codeSize: null, hasBody: raw.kind === "function", status: "decoded",
      indexedAt: this.project.manifest.createdAt };
  }

  setAnnotation(input: { entityKey: string; kind: "rename" | "comment"; value: string; expectedRevision: number }) {
    this.assertAnnotationRevision(input.expectedRevision); return this.annotations.set(input);
  }
  undoAnnotation(entityKey: string, expectedRevision: number, kind?: "rename" | "comment") {
    this.assertAnnotationRevision(expectedRevision); return this.annotations.undo(entityKey, kind);
  }
  private assertAnnotationRevision(expected: number): void {
    if (this.project.readOnly) throw new Error("PROJECT_READ_ONLY: Project is read-only");
    if (this.annotations.snapshot().revision !== expected) throw new Error("CONFLICT: annotation revision changed");
  }

  getSource(input: HeadlessSourceInput): Promise<ViewedSource> {
    return this.readSource(input, request => this.#views.getSource(request));
  }

  getFinalSource(input: HeadlessSourceInput): Promise<FinalSource> {
    return this.readSource(input, request => this.#views.getFinalSource(request));
  }

  private async readSource<T extends FinalSource>(input: HeadlessSourceInput, generate: (request: SourceViewInput) => Promise<T>): Promise<T> {
    const target = this.sourceUnit(input.sourceUnitKey);
    const snapshot = this.sourceAnnotationState();
    input = { ...input, nameOverlays: input.nameOverlays ?? this.unitAnnotationNames(target.unit, snapshot.names),
      overlayRevision: input.overlayRevision ?? snapshot.revision };
    const tracksBase = (input.mode ?? "readable-js") === "readable-js" &&
      (input.nameOverlays === undefined || Object.keys(input.nameOverlays).length === 0);
    const end = tracksBase ? this.#quality.begin(target.unit, this.qualityScope(target.artifact)) : () => {};
    try {
    const generated = await generate({ abcPath: target.artifact.abcPath, catalog: target.artifact.catalog,
      sourceUnitKey: target.unit.sourceUnitKey, cacheIdentity: target.artifact.cacheIdentity,
      writeCache: !this.project.readOnly,
      ...(this.artifacts.length > 1 ? {
        workspaceUnits: this.#workspaceUnits,
        workspaceModuleHints: this.#workspaceModuleHints,
        workspaceContextHash: this.#workspaceContextHash,
      } : {}),
      ...(input.signal === undefined ? {} : { signal: input.signal }),
      ...(target.artifact.recoveryContext === undefined ? {} : { recoveryContext: target.artifact.recoveryContext }),
      ...(target.artifact.workerPath === undefined ? {} : { workerPath: target.artifact.workerPath }),
      ...(input.nameOverlays === undefined ? {} : { nameOverlays: input.nameOverlays }),
      ...(input.mode === undefined ? {} : { mode: input.mode }),
      ...(input.overlayRevision === undefined ? {} : { overlayRevision: input.overlayRevision }) });
    // Overlay text is not evidence for the immutable base's success/failure distribution.
    if (tracksBase)
      await this.#quality.record(generated.view, this.qualityScope(target.artifact));
    return generated;
    } catch (error) {
      if (tracksBase && input.signal?.aborted !== true)
        await this.#quality.recordFailure(target.unit, this.qualityScope(target.artifact), error);
      throw error;
    } finally { end(); }
  }

  private async recordView(view: import("@arkreverse/protocol").SourceResultV1): Promise<void> {
    if (view.identity.overlayId !== null) return;
    const { artifact } = this.sourceUnit(view.identity.sourceUnitKey);
    await this.#quality.record(view, this.qualityScope(artifact));
  }

  async sourceCoverage() { return this.#quality.coverage(this.qualityUnits()); }
  async availability() {
    const baselines = this.summary.baselines.map(key => this.index.baseline(key));
    const states = baselines.map(value => value?.state);
    const index = states.every(state => state === "complete") ? "ready" :
      states.every(state => state === undefined) ? "not-built" :
      states.some(state => state === "complete") ? "partial" :
      states.some(state => state === "indexing") ? "building" : "failed";
    const coverage = this.indexCoverage();
    return { directory: "ready" as const, index: index === 'ready' && !coverage.current ? 'partial' as const : index,
      indexCoverage: coverage, source: await this.sourceCoverage() };
  }
  private indexCoverage() {
    const values = this.artifacts.map(artifact => ({ artifact, baseline: this.index.baseline(artifact.cacheIdentity.baselineKey) }));
    const scanComplete = values.every(value => value.baseline?.state === 'complete');
    const current = values.every(({ artifact, baseline }) => baseline?.catalogId === artifact.catalog.catalogId &&
      artifact.descriptor.baselinePolicyVersion === BASELINE_POLICY_VERSION);
    const indexedFunctions = values.reduce((sum, { baseline }) => sum + (baseline?.indexedFunctions ?? 0), 0);
    const totalFunctions = values.reduce((sum, { artifact }) => sum + artifact.catalog.counts.functions, 0);
    return { scanComplete, current, indexedFunctions, totalFunctions,
      requiresReindex: scanComplete && !current, dynamicDispatchComplete: false as const,
      referenceEngine: this.artifacts.every(artifact => (artifact.descriptor.baselinePolicyVersion ?? 1) >= 3)
        ? 'ssa-value-flow-v1' as const : 'raw-operands-v1' as const };
  }
  recoveryEvidence() {
    return this.artifacts.map(artifact => ({ artifactId: artifact.catalog.artifactId,
      status: artifact.descriptor.recoveryEvidence === undefined ? "legacy-unverified" : "available",
      summary: artifact.descriptor.recoveryEvidence ?? null }));
  }
  async diagnostics(input: DiagnosticQuery = {}) { return this.#quality.query(this.qualityUnits(), input); }
  private qualityScope(artifact: LoadedArtifact): string {
    return canonicalHash({ catalog: artifact.catalog.catalogId, cache: artifact.cacheIdentity, view: SOURCE_VIEW_BUILD });
  }
  private qualityUnits() {
    return this.artifacts.flatMap(artifact => artifact.catalog.units.map(unit => ({ unit, scope: this.qualityScope(artifact) })));
  }

  async pandaPage(input: Omit<PandaInstructionPageInput, "abcPath" | "catalog" | "workerPath">):
  Promise<PandaInstructionPageV1> {
    const artifact = this.functionArtifact(input.functionEntityKey);
    return this.#lowLevel.pandaPage({ ...input, abcPath: artifact.abcPath, catalog: artifact.catalog,
      ...(artifact.workerPath === undefined ? {} : { workerPath: artifact.workerPath }) });
  }

  async cfgSlice(input: Omit<CfgSliceInput, "abcPath" | "catalog" | "workerPath">): Promise<BytecodeCfgSliceV1> {
    const artifact = this.functionArtifact(input.functionEntityKey);
    return this.#lowLevel.cfgSlice({ ...input, abcPath: artifact.abcPath, catalog: artifact.catalog,
      ...(artifact.workerPath === undefined ? {} : { workerPath: artifact.workerPath }) });
  }

  searchIndex(query: string, options: { readonly kind?: string; readonly limit?: number } = {}):
  HeadlessIndexSearchResult {
    const limit = bounded(options.limit, 1, 500, 100, "limit");
    const values: Array<BaselineSearchResult & { baselineKey: string }> = [];
    let truncated = false;
    for (const artifact of this.artifacts) {
      const remaining = limit - values.length;
      if (remaining <= 0) { truncated = true; break; }
      const items = this.index.baselineSearch(artifact.cacheIdentity.baselineKey, query,
        options.kind, remaining + 1);
      if (items.length > remaining) truncated = true;
      values.push(...items.slice(0, remaining).map(item => ({ ...item,
        baselineKey: artifact.cacheIdentity.baselineKey })));
    }
    return { schemaVersion: 1, kind: "headless-index-search", projectId: this.project.manifest.projectId,
      query, items: values, truncated };
  }

  indexedEntity(entityKey: string): HeadlessIndexedEntity | null {
    for (const artifact of this.artifacts) {
      const entity = this.index.baselineEntity(artifact.cacheIdentity.baselineKey, entityKey);
      if (entity !== null) return { baselineKey: artifact.cacheIdentity.baselineKey,
        artifactId: artifact.catalog.artifactId, entity };
    }
    return null;
  }

  searchPage(query: string, options: { readonly kind?: string; readonly cursor?: string; readonly limit?: number;
    readonly mode?: "exact" | "prefix" | "substring" | "fulltext" } = {}) {
    return this.index.readSnapshot(() => {
    const limit = bounded(options.limit, 1, 500, 100, "limit");
    const queryId = queryIdentity({ project: this.summary.projectId, kind: "index-search", query,
      mode: options.mode ?? "substring", entityKind: options.kind ?? null });
    const snapshotRevision = this.index.baselineQueryRevision(this.summary.baselines);
    let { artifact, offset } = readQueryCursor(options.cursor, queryId, snapshotRevision);
    const items: Array<BaselineSearchResult & { baselineKey: string }> = [];
    while (artifact < this.artifacts.length && items.length < limit) {
      const key = this.artifacts[artifact]!.cacheIdentity.baselineKey;
      const rows = this.index.baselineSearch(key, query, options.kind, limit - items.length + 1, offset, options.mode);
      const taken = rows.slice(0, limit - items.length);
      items.push(...taken.map(row => ({ ...row, baselineKey: key }))); offset += taken.length;
      if (rows.length > taken.length) break;
      artifact++; offset = 0;
    }
    // Probe remaining artifacts, so an exact boundary never advertises a spurious empty next page.
    while (artifact < this.artifacts.length && this.index.baselineSearch(
      this.artifacts[artifact]!.cacheIdentity.baselineKey, query, options.kind, 1, offset, options.mode).length === 0) { artifact++; offset = 0; }
    const hasMore = artifact < this.artifacts.length;
    const total = this.artifacts.reduce((sum, item) =>
      sum + this.index.baselineSearchCount(item.cacheIdentity.baselineKey, query, options.kind, options.mode), 0);
    let emptyFilterHint: { readonly matchedWithoutFilter: number; readonly suggestedKinds: readonly string[] } | undefined;
    if (items.length === 0 && options.kind !== undefined) {
      const breakdown = new Map<string, number>();
      for (const item of this.artifacts) {
        for (const [k, count] of Object.entries(this.index.baselineSearchKindBreakdown(item.cacheIdentity.baselineKey, query, options.mode))) {
          breakdown.set(k, (breakdown.get(k) ?? 0) + count);
        }
      }
      const matchedWithoutFilter = [...breakdown.values()].reduce((sum, count) => sum + count, 0);
      const suggestedKinds = [...breakdown.entries()].sort((a, b) => b[1] - a[1]).map(([k]) => k);
      emptyFilterHint = { matchedWithoutFilter, suggestedKinds };
    }
    const coverage = this.indexCoverage();
    return { schemaVersion: 1 as const, kind: "query-page" as const, queryId, snapshotRevision, items,
      returned: items.length, total, hasMore, nextCursor: hasMore ? writeQueryCursor(queryId, snapshotRevision, artifact, offset) : null,
      truncated: false, truncationReason: null, scopeComplete: coverage.scanComplete && coverage.current, coverage,
      ...(emptyFilterHint === undefined ? {} : emptyFilterHint) };
    });
  }

  resolveSymbolByName(query: string, options: { readonly sourcePath?: string; readonly kind?: string; readonly limit?: number } = {}) {
    const trimmed = query.trim();
    const limit = bounded(options.limit, 1, 100, 20, "limit");
    const pathFilter = options.sourcePath?.trim().toLowerCase();
    const kindFilter = options.kind?.trim();
    const matchesPath = (logicalPath: string | null | undefined): boolean => {
      if (!pathFilter) return true;
      if (!logicalPath) return false;
      const lower = logicalPath.toLowerCase();
      return lower === pathFilter || lower.endsWith(`/${pathFilter}`) || lower.includes(pathFilter);
    };
    const dotIndex = Math.max(trimmed.lastIndexOf("."), trimmed.lastIndexOf("#"));
    const ownerHint = dotIndex > 0 ? trimmed.slice(0, dotIndex).toLowerCase() : null;
    const memberHint = dotIndex > 0 ? trimmed.slice(dotIndex + 1).toLowerCase() : null;
    const lowerQuery = trimmed.toLowerCase();

    type Candidate = {
      readonly entityKey: string;
      readonly kind: string;
      readonly displayName: string;
      readonly className: string | null;
      readonly qualifiedName: string;
      readonly sourceUnitKey: string | null;
      readonly logicalPath: string | null;
      readonly artifactId: string;
      readonly score: number;
    };
    const seen = new Map<string, Candidate>();
    const addCandidate = (candidate: Candidate) => {
      const existing = seen.get(candidate.entityKey);
      if (!existing || candidate.score > existing.score) seen.set(candidate.entityKey, candidate);
    };
    const scoreMatch = (displayName: string, className: string | null): number => {
      const qualified = className ? `${className}.${displayName}` : displayName;
      const lDisplay = displayName.toLowerCase();
      const lClass = className?.toLowerCase() ?? null;
      const lQual = qualified.toLowerCase();
      if (qualified === trimmed) return 100;
      if (lQual === lowerQuery) return 95;
      if (displayName === trimmed && !ownerHint) return 90;
      if (lDisplay === lowerQuery && !ownerHint) return 85;
      if (ownerHint && memberHint && lClass && lClass.includes(ownerHint) && lDisplay === memberHint) return 80;
      if (ownerHint && memberHint && lClass && lClass.includes(ownerHint) && lDisplay.includes(memberHint)) return 65;
      if (lQual.includes(lowerQuery) || lDisplay.includes(lowerQuery)) return 50;
      if (lClass && lClass.includes(lowerQuery)) return 40;
      return 0;
    };

    for (const { artifactId, unit } of this.sourceDirectory()) {
      if (!matchesPath(unit.logicalPath)) continue;
      if (!kindFilter || kindFilter === "class") {
        for (const cls of unit.classes) {
          const score = scoreMatch(cls.displayName, null);
          if (score > 0) addCandidate({
            entityKey: cls.classUnitKey, kind: "class", displayName: cls.displayName, className: null,
            qualifiedName: cls.displayName, sourceUnitKey: unit.sourceUnitKey, logicalPath: unit.logicalPath, artifactId, score,
          });
        }
      }
      if (!kindFilter || kindFilter === "function") {
        for (const cls of unit.classes) {
          for (const fn of [cls.constructor, ...cls.methods]) {
            const score = scoreMatch(fn.displayName, cls.displayName);
            if (score > 0) addCandidate({
              entityKey: fn.entityKey, kind: "function", displayName: fn.displayName, className: cls.displayName,
              qualifiedName: `${cls.displayName}.${fn.displayName}`, sourceUnitKey: unit.sourceUnitKey,
              logicalPath: unit.logicalPath, artifactId, score,
            });
          }
        }
        for (const fn of [...unit.functions, ...unit.internalFunctions]) {
          const score = scoreMatch(fn.displayName, null);
          if (score > 0) addCandidate({
            entityKey: fn.entityKey, kind: "function", displayName: fn.displayName, className: null,
            qualifiedName: fn.displayName, sourceUnitKey: unit.sourceUnitKey, logicalPath: unit.logicalPath, artifactId, score,
          });
        }
      }
    }

    // Also include indexed entities (e.g. fields, module-records, bindings, renamed symbols) when baseline index is available.
    for (const artifact of this.artifacts) {
      for (const row of this.index.baselineSearch(artifact.cacheIdentity.baselineKey, trimmed, kindFilter, limit, 0, "substring")) {
        if (row.kind === "string" && kindFilter !== "string") continue;
        if (!matchesPath(row.sourcePath) || seen.has(row.entityKey)) continue;
        const displayName = row.displayName ?? row.stringValue ?? row.entityKey;
        const className = row.parentName ?? null;
        const rawScore = scoreMatch(displayName, className);
        if (rawScore === 0 && kindFilter !== "string") continue;
        // Prefer concrete function/class declarations over synthetic export bindings when kind is unspecified.
        const adjustedScore = (row.kind === "binding" || row.kind === "module" || row.kind === "record")
          ? Math.max(1, rawScore - 15)
          : Math.max(30, rawScore);
        addCandidate({
          entityKey: row.entityKey, kind: row.kind, displayName, className,
          qualifiedName: className ? `${className}.${displayName}` : displayName,
          sourceUnitKey: null, logicalPath: row.sourcePath, artifactId: artifact.catalog.artifactId, score: adjustedScore,
        });
      }
    }

    const sorted = [...seen.values()].sort((a, b) =>
      b.score - a.score || (a.logicalPath ?? "").localeCompare(b.logicalPath ?? "") || a.qualifiedName.localeCompare(b.qualifiedName));
    const topScore = sorted[0]?.score ?? 0;
    const exactTier = sorted.filter(item => item.score >= 80 && item.score === topScore);
    const stripScore = ({ score: _score, ...rest }: Candidate) => rest;
    return {
      query: trimmed,
      total: sorted.length,
      exactMatches: exactTier.slice(0, limit).map(stripScore),
      items: sorted.slice(0, limit).map(stripScore),
    };
  }

  /** Limit is a budget of individual usage locations, not groups. A large group resumes at site offset. */
  referencePage(entityKey: string, options: { readonly direction?: "incoming" | "outgoing" | "both";
    readonly relation?: string; readonly certainty?: string; readonly cursor?: string; readonly limit?: number } = {}) {
    return this.index.readSnapshot(() => {
    const limit = bounded(options.limit, 1, 500, 200, "limit"); const direction = options.direction ?? "both";
    const queryId = queryIdentity({ project: this.summary.projectId, kind: "references", entityKey, direction,
      relation: options.relation ?? null, certainty: options.certainty ?? null });
    const snapshotRevision = this.index.baselineQueryRevision(this.summary.baselines);
    let { artifact, offset, site } = readQueryCursor(options.cursor, queryId, snapshotRevision);
    const items: Array<Omit<BaselineReferenceResult, "sites"> & { baselineKey: string;
      sites: BaselineReferenceResult["sites"]; siteCount: number; sitesTruncated: boolean }> = [];
    const next = (): { readonly row: BaselineReferenceResult; readonly baselineKey: string } | null => {
      while (artifact < this.artifacts.length) {
        const baselineKey = this.artifacts[artifact]!.cacheIdentity.baselineKey;
        const rows = this.index.baselineReferences(baselineKey,
          entityKey, direction, 1, { offset, ...(options.relation === undefined ? {} : { relation: options.relation }),
            ...(options.certainty === undefined ? {} : { certainty: options.certainty }) });
        if (rows[0] !== undefined && rows[0].sites.length > site) return { row: rows[0], baselineKey };
        if (rows[0] !== undefined) { offset++; site = 0; continue; }
        artifact++; offset = 0; site = 0;
      }
      if (artifact === this.artifacts.length && this.#activeLinkRevision !== null) {
        while (true) {
          const rows = this.index.workspaceLinks(this.#activeLinkRevision, entityKey, direction, 1, {
            offset,
            ...(options.relation === undefined ? {} : { relation: options.relation }),
            ...(options.certainty === undefined ? {} : { certainty: options.certainty }),
          });
          if (rows[0] !== undefined && rows[0].sites.length > site) {
            return { row: rows[0], baselineKey: `workspace-link:${this.#activeLinkRevision}` };
          }
          if (rows[0] !== undefined) { offset++; site = 0; continue; }
          artifact++; offset = 0; site = 0;
          break;
        }
      }
      return null;
    };
    let returnedSites = 0; let current = next();
    while (current !== null && returnedSites < limit) {
      const sites = current.row.sites.slice(site, site + limit - returnedSites);
      items.push({ ...current.row, baselineKey: current.baselineKey,
        sites, siteCount: current.row.sites.length, sitesTruncated: false });
      returnedSites += sites.length; site += sites.length;
      if (site === current.row.sites.length) { offset++; site = 0; }
      current = next();
    }
    const hasMore = current !== null;
    const crossSites = this.#activeLinkRevision === null ? 0 : this.index.workspaceLinkSiteCount(
      this.#activeLinkRevision, entityKey, direction, {
        ...(options.relation === undefined ? {} : { relation: options.relation }),
        ...(options.certainty === undefined ? {} : { certainty: options.certainty }),
      },
    );
    const total = crossSites + this.artifacts.reduce((sum, item) =>
      sum + this.index.baselineReferenceSiteCount(item.cacheIdentity.baselineKey, entityKey, direction, {
        ...(options.relation === undefined ? {} : { relation: options.relation }),
        ...(options.certainty === undefined ? {} : { certainty: options.certainty }),
      }), 0);
    return { schemaVersion: 1 as const, kind: "query-page" as const, queryId, snapshotRevision, items,
      returned: items.length, returnedSites, total, hasMore,
      nextCursor: hasMore ? writeQueryCursor(queryId, snapshotRevision, artifact, offset, site) : null,
      truncated: false, truncationReason: null, scopeComplete: this.indexCoverage().scanComplete && this.indexCoverage().current,
      coverage: this.indexCoverage() };
    });
  }

  referenceCounts(entityKey: string) {
    return this.index.readSnapshot(() => {
      const base = this.summary.baselines.reduce((total, key) => {
        const counts = this.index.baselineReferenceCounts(key, entityKey);
        return { incoming: total.incoming + counts.incoming, outgoing: total.outgoing + counts.outgoing };
      }, { incoming: 0, outgoing: 0 });
      if (this.#activeLinkRevision === null) return base;
      const cross = this.index.workspaceLinkCounts(this.#activeLinkRevision, entityKey);
      return { incoming: base.incoming + cross.incoming, outgoing: base.outgoing + cross.outgoing };
    });
  }

  findReferences(entityKey: string, direction: "incoming" | "outgoing" | "both" = "both",
                 limitValue = 200): HeadlessReferenceResult {
    const limit = bounded(limitValue, 1, 500, 200, "limit");
    const values: Array<Omit<BaselineReferenceResult, "sites"> & { baselineKey: string;
      sites: BaselineReferenceResult["sites"]; siteCount: number; sitesTruncated: boolean }> = [];
    let truncated = false;
    for (const artifact of this.artifacts) {
      const remaining = limit - values.length;
      if (remaining <= 0) { truncated = true; break; }
      const items = this.index.baselineReferences(artifact.cacheIdentity.baselineKey, entityKey,
        direction, remaining + 1);
      if (items.length > remaining) truncated = true;
      values.push(...items.slice(0, remaining).map(item => ({ ...item,
        sites: item.sites.slice(0, 50), siteCount: item.sites.length,
        sitesTruncated: item.sites.length > 50, baselineKey: artifact.cacheIdentity.baselineKey })));
    }
    if (this.#activeLinkRevision !== null) {
      const remaining = limit - values.length;
      if (remaining <= 0) {
        if (this.index.workspaceLinks(this.#activeLinkRevision, entityKey, direction, 1).length > 0) truncated = true;
      } else {
        const cross = this.index.workspaceLinks(this.#activeLinkRevision, entityKey, direction, remaining + 1);
        if (cross.length > remaining) truncated = true;
        values.push(...cross.slice(0, remaining).map(item => ({ ...item,
          sites: item.sites.slice(0, 50), siteCount: item.sites.length,
          sitesTruncated: item.sites.length > 50, baselineKey: `workspace-link:${this.#activeLinkRevision}` })));
      }
    }
    return { schemaVersion: 1, kind: "headless-reference-result", projectId: this.project.manifest.projectId,
      entityKey, direction, items: values, truncated };
  }

  callGraph(rootEntityKey: string, options: { readonly direction?: "incoming" | "outgoing" | "both";
    readonly depth?: number; readonly maxNodes?: number; readonly certainty?: 'exact' | 'candidate' | 'unresolved' } = {}): HeadlessCallGraphResult {
    return this.index.readSnapshot(() => {
    const direction = options.direction ?? "both";
    const depth = bounded(options.depth, 1, 3, 2, "depth");
    const maxNodes = bounded(options.maxNodes, 2, 200, 60, "maxNodes");
    const root = this.findBaselineEntity(rootEntityKey);
    if (root === null || root.entity.kind !== "function") throw new Error(`Function not found: ${rootEntityKey}`);
    const nodes = new Map<string, { entityKey: string; displayName: string; distance: number; root: boolean }>();
    const edges = new Map<string, { sourceKey: string; targetKey: string; relation: string;
      certainty: string; sites: number }>();
    const queue = [{ key: rootEntityKey, distance: 0 }];
    nodes.set(rootEntityKey, { entityKey: rootEntityKey, displayName: root.entity.displayName ?? rootEntityKey,
      distance: 0, root: true });
    let truncated = false;
    for (let index = 0; index < queue.length; index += 1) {
      const current = queue[index]!;
      if (current.distance >= depth) continue;
      const references = [
        ...this.artifacts.flatMap(artifact => this.index.baselineReferences(
          artifact.cacheIdentity.baselineKey, current.key, direction, 501, { relations: ['call', 'construct'], resolvedOnly: true,
            ...(options.certainty === undefined ? {} : { certainty: options.certainty }) })),
        ...(this.#activeLinkRevision === null ? [] : this.index.workspaceLinks(
          this.#activeLinkRevision, current.key, direction, 501, { relations: ['call', 'construct'],
            ...(options.certainty === undefined ? {} : { certainty: options.certainty }) })),
      ];
      if (references.length > 500) truncated = true;
      for (const reference of references.slice(0, 500)) {
        const targetKey = reference.targetKey!;
        const neighbor = reference.sourceKey === current.key ? targetKey : reference.sourceKey;
        if (!nodes.has(neighbor) && nodes.size >= maxNodes) { truncated = true; continue; }
        const edgeKey = `${reference.sourceKey}\u0000${targetKey}\u0000${reference.relation}\u0000${reference.certainty}`;
        const priorEdge = edges.get(edgeKey);
        if (priorEdge === undefined && edges.size >= 2_000) { truncated = true; continue; }
        if (priorEdge === undefined) edges.set(edgeKey, { sourceKey: reference.sourceKey, targetKey,
          relation: reference.relation, certainty: reference.certainty, sites: reference.sites.length });
        if (nodes.has(neighbor)) continue;
        if (nodes.size >= maxNodes) { truncated = true; continue; }
        const entity = this.findBaselineEntity(neighbor)?.entity;
        nodes.set(neighbor, { entityKey: neighbor, displayName: entity?.displayName ?? neighbor,
          distance: current.distance + 1, root: false });
        queue.push({ key: neighbor, distance: current.distance + 1 });
      }
    }
    return { schemaVersion: 1, kind: "headless-call-graph", projectId: this.project.manifest.projectId,
      rootEntityKey, direction, depth, nodes: [...nodes.values()], edges: [...edges.values()], truncated,
      scopeComplete: this.indexCoverage().scanComplete && this.indexCoverage().current, dynamicDispatchComplete: false,
      snapshotRevision: this.index.baselineQueryRevision(this.summary.baselines), coverage: this.indexCoverage() };
    });
  }

  async searchSource(options: SourceTextSearchOptions & { readonly fullApplication?: boolean;
    readonly signal?: AbortSignal; readonly schedule?: import("./task-scheduler.js").WorkSchedule },
    onProgress?: (progress: SourceSearchProgress) => void): Promise<SourceSearchResultV1> {
    const artifacts = this.exportArtifacts();
    const annotations = this.sourceAnnotationState();
    const nameOverlaysBySourceUnit = Object.fromEntries(this.sourceUnits().map(unit => [unit.sourceUnitKey,
      this.unitAnnotationNames(unit, annotations.names)]));
    return options.fullApplication === true
      ? this.#sourceSearch.searchFullApplication({ ...options, artifacts,
        nameOverlaysBySourceUnit, overlayRevision: annotations.revision, writeProjectCache: !this.project.readOnly }, onProgress)
      : this.#sourceSearch.searchCached({ ...options, artifacts, nameOverlaysBySourceUnit, overlayRevision: annotations.revision }, onProgress);
  }

  private sourceAnnotationState() {
    const snapshot = this.index.annotationSnapshot();
    return { revision: snapshot.revision, names: new Map(snapshot.annotations.filter(item => item.kind === "rename").map(item => [item.entityKey, item.value])) };
  }
  private unitAnnotationNames(unit: SourceUnit, names: ReadonlyMap<string, string>) {
    const keys = [...unit.classes.flatMap(cls => [cls.classUnitKey, cls.constructor.entityKey, ...cls.methods.map(fn => fn.entityKey)]),
      ...unit.functions.map(fn => fn.entityKey), ...unit.internalFunctions.map(fn => fn.entityKey)];
    return Object.fromEntries(keys.flatMap(key => names.has(key) ? [[key, names.get(key)!]] : []));
  }

  async exportSources(input: Omit<StreamingSourceExportInput, "artifacts" | "writeProjectCache">,
                      onProgress?: (progress: StreamingSourceExportProgress) => void):
  Promise<StreamingSourceExportResult> {
    const annotations = this.sourceAnnotationState();
    const names = input.nameOverlaysBySourceUnit ?? Object.fromEntries(this.sourceUnits().map(unit => [unit.sourceUnitKey,
      this.unitAnnotationNames(unit, annotations.names)]));
    return new StreamingSourceExportService(this.#decompiler).export({ ...input,
      nameOverlaysBySourceUnit: names, overlayRevision: annotations.revision,
      artifacts: this.exportArtifacts(), writeProjectCache: !this.project.readOnly,
      onSourceView: view => this.recordView(view) }, onProgress);
  }

  async close(): Promise<void> {
    if (!this.ownsResources) return;
    this.index.close();
    await this.project.close();
  }

  private exportArtifacts(): readonly StreamingExportArtifactInput[] {
    return this.artifacts.map(({ descriptor: _descriptor, ...artifact }) => artifact);
  }

  private sourceUnit(sourceUnitKey: string): { readonly artifact: LoadedArtifact; readonly unit: SourceUnit } {
    const matches = this.artifacts.flatMap(artifact => artifact.catalog.units
      .filter(unit => unit.sourceUnitKey === sourceUnitKey).map(unit => ({ artifact, unit })));
    if (matches.length !== 1) throw new Error(matches.length === 0
      ? `Source unit not found: ${sourceUnitKey}` : `Source unit identity is ambiguous: ${sourceUnitKey}`);
    return matches[0]!;
  }

  private functionArtifact(functionEntityKey: string): LoadedArtifact {
    const matches = this.artifacts.filter(artifact => artifact.catalog.units.some(unit =>
      [...unit.classes.flatMap(sourceClass => [sourceClass.constructor, ...sourceClass.methods]),
        ...unit.functions, ...unit.internalFunctions].some(fn => fn.entityKey === functionEntityKey)));
    if (matches.length !== 1) throw new Error(matches.length === 0
      ? `Function not found: ${functionEntityKey}` : `Function identity is ambiguous: ${functionEntityKey}`);
    return matches[0]!;
  }

  private findBaselineEntity(entityKey: string): { readonly baselineKey: string;
    readonly entity: NonNullable<ReturnType<IndexService["baselineEntity"]>> } | null {
    for (const artifact of this.artifacts) {
      const entity = this.index.baselineEntity(artifact.cacheIdentity.baselineKey, entityKey);
      if (entity !== null) return { baselineKey: artifact.cacheIdentity.baselineKey, entity };
    }
    return null;
  }
}

async function loadArtifacts(project: ProjectService, workerPath?: string): Promise<{
  readonly artifacts: readonly LoadedArtifact[];
  readonly workspaceLink?: HeadlessWorkspaceLinkV1;
}> {
  const context = validateContext(JSON.parse(await readFile(join(project.root, CONTEXT_PATH), "utf8")),
    project.manifest.projectId);
  const artifacts = await Promise.all(context.artifacts.map(async descriptor => {
    const catalogPath = project.artifacts.objectPath(descriptor.catalogArtifactId);
    const recoveryContextPath = descriptor.recoveryContextArtifactId === undefined ? undefined :
      project.artifacts.objectPath(descriptor.recoveryContextArtifactId);
    const persistedCatalog = validateCatalog(JSON.parse(await readFile(catalogPath, "utf8")), descriptor.abcArtifactId);
    const persistedRecoveryContext = descriptor.recoveryContextArtifactId === undefined ? undefined
      : JSON.parse(await readFile(recoveryContextPath!, "utf8")) as RecoveryContextV1;
    const recoveryContext = persistedRecoveryContext && restoreRecoveryContextOrderV1(persistedRecoveryContext);
    let compatibleCatalog = persistedCatalog;
    if (recoveryContext && recoveryContext !== persistedRecoveryContext && persistedCatalog.recoveryContextId !== null) {
      if (persistedCatalog.recoveryContextId !== persistedRecoveryContext!.contextId)
        throw new Error("Source-unit catalog and recovery context identities differ");
      const { catalogId: _old, ...unsigned } = { ...persistedCatalog, recoveryContextId: recoveryContext.contextId };
      compatibleCatalog = { ...unsigned, catalogId: canonicalHash(unsigned) };
    }
    const catalog = recoveryContext ? refreshCatalogMemberEvidence(compatibleCatalog, recoveryContext) : compatibleCatalog;
    return { descriptor, abcPath: project.artifacts.objectPath(descriptor.abcArtifactId), catalog,
      catalogPath, cacheIdentity: catalog === persistedCatalog ? descriptor.cacheIdentity : { ...descriptor.cacheIdentity,
        packageContextHash: canonicalHash({ previous: descriptor.cacheIdentity.packageContextHash,
          catalogId: catalog.catalogId, build: 'catalog-member-evidence@1' }) },
      ...(recoveryContext === undefined ? {} : { recoveryContext }),
      ...(recoveryContextPath === undefined ? {} : { recoveryContextPath }),
      ...(workerPath === undefined ? {} : { workerPath }) };
  }));
  return { artifacts, ...(context.workspaceLink === undefined ? {} : { workspaceLink: context.workspaceLink }) };
}

function summarize(project: ProjectService, artifacts: readonly LoadedArtifact[]): HeadlessProjectSummary {
  const units = artifacts.flatMap(item => item.catalog.units);
  return { schemaVersion: 1, kind: "headless-project-summary", projectId: project.manifest.projectId,
    name: project.manifest.name, readOnly: project.readOnly, artifacts: artifacts.length,
    sourceUnits: units.length, classes: units.reduce((sum, unit) => sum + unit.classes.length, 0),
    functions: units.reduce((sum, unit) => sum + unit.functionCount, 0),
    baselines: artifacts.map(item => item.cacheIdentity.baselineKey) };
}

function validateContext(value: unknown, projectId: string): HeadlessProjectContextV1 {
  if (!isRecord(value) || value.schemaVersion !== 1 || value.kind !== "headless-project-context" ||
      value.projectId !== projectId || !Array.isArray(value.artifacts) || value.artifacts.length === 0) {
    throw new Error("Project headless context is missing or invalid");
  }
  return value as unknown as HeadlessProjectContextV1;
}

function validateCatalog(value: unknown, artifactId: string): SourceUnitCatalogV1 {
  if (!isRecord(value) || value.schemaVersion !== 1 || value.kind !== "source-unit-catalog" ||
      value.artifactId !== artifactId || value.enumerationComplete !== true || !Array.isArray(value.units)) {
    throw new Error(`Headless source-unit catalog is invalid for ${artifactId}`);
  }
  return value as unknown as SourceUnitCatalogV1;
}

function bounded(value: number | undefined, minimum: number, maximum: number,
                 fallback: number, name: string): number {
  const actual = value ?? fallback;
  if (!Number.isSafeInteger(actual) || actual < minimum || actual > maximum) {
    throw new Error(`${name} must be an integer between ${minimum} and ${maximum}`);
  }
  return actual;
}

function encodeOffsetCursor(offset: number): string {
  return Buffer.from(JSON.stringify({ v: 1, offset }), "utf8").toString("base64url");
}

function decodeOffsetCursor(cursor: string | undefined, total: number): number {
  if (cursor === undefined) return 0;
  try {
    const value = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as { v?: unknown; offset?: unknown };
    if (value.v !== 1 || !Number.isSafeInteger(value.offset) || Number(value.offset) < 0 || Number(value.offset) > total) {
      throw new Error("invalid");
    }
    return Number(value.offset);
  } catch { throw new Error("Source-unit cursor is invalid or stale"); }
}

async function atomicWriteJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.partial`;
  try {
    const file = await open(temporary, "wx", 0o600);
    try { await file.writeFile(`${JSON.stringify(value, null, 2)}\n`); await file.sync(); }
    finally { await file.close(); }
    await rename(temporary, path);
  } finally { await rm(temporary, { force: true }); }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
