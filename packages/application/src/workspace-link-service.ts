import { AbcRandomAccessSession, createEntityKey, loadBytecodeSemanticsCatalogForVersion, readAbcHeader, toRawSnapshotFunction } from "@arkreverse/abckit";
import type { IndexService, ReferenceCertainty, ReferenceRelation, WorkspaceLinkRecord, WorkspaceLinkRevisionRecord } from "@arkreverse/index";
import type { RecoveryContextV1 } from "@arkreverse/recover";
import { buildRawCfgReferenceGraph, canonicalHash, type SirReferenceGraph } from "@arkreverse/sir";
import {
  createModuleExportOwnerResolver,
  createModuleExportResolver,
  createModuleRequestResolver,
  type ModulePackageHint,
  type SourceUnit,
  type SourceUnitCatalogV1,
} from "@arkreverse/source";
import type { BaselineCatalogInput } from "./baseline-indexer.js";
import { createSemanticReferenceAnalyzer, type SemanticUnitFunctionInput } from "./semantic-references.js";

export const WORKSPACE_LINK_POLICY_VERSION = 1 as const;
const MAX_CONCURRENT_IPC_READS = 16;

export interface WorkspaceLinkPackageInfo {
  readonly bundleName: string | null;
  readonly moduleName: string | null;
}

export interface WorkspaceLinkArtifactInput {
  readonly abcPath: string;
  readonly abcArtifactId: string;
  readonly baselineKey: string;
  readonly catalog: SourceUnitCatalogV1;
  readonly recoveryContext?: RecoveryContextV1;
  readonly packageInfo?: WorkspaceLinkPackageInfo;
}

export interface WorkspaceLinkProgress {
  readonly completedUnits: number;
  readonly totalUnits: number;
  readonly message: string;
}

export interface WorkspaceLinkResult {
  readonly revision: WorkspaceLinkRevisionRecord;
  readonly crossPackageUnits: number;
  readonly edgeCount: number;
}

interface UnitRecord {
  readonly artifact: WorkspaceLinkArtifactInput;
  readonly unit: SourceUnit;
}

/**
 * Incremental project-level cross-package linker (HAP <-> HSP).
 * Only analyzes units that contain resolved cross-package imports/exports,
 * leaving per-ABC baselines completely immutable.
 */
export async function linkWorkspacePackages(
  index: IndexService,
  input: {
    readonly packageContextHash: string;
    readonly artifacts: readonly WorkspaceLinkArtifactInput[];
    readonly workerPath?: string;
    readonly signal?: AbortSignal;
  },
  onProgress?: (progress: WorkspaceLinkProgress) => void,
): Promise<WorkspaceLinkResult> {
  const { packageContextHash, artifacts, workerPath, signal } = input;
  const sourceBaselines = artifacts.map(item => item.baselineKey);
  const linkRevision = canonicalHash({
    kind: "workspace-link-revision",
    version: WORKSPACE_LINK_POLICY_VERSION,
    packageContextHash,
    sourceBaselines,
  });

  if (artifacts.length < 2) {
    const revision = index.replaceWorkspaceLinks(
      { linkRevision, packageContextHash, linkPolicyVersion: WORKSPACE_LINK_POLICY_VERSION, sourceBaselines },
      [],
    );
    return { revision, crossPackageUnits: 0, edgeCount: 0 };
  }

  const existing = index.workspaceLinkRevision(packageContextHash);
  if (existing !== null && existing.linkRevision === linkRevision && existing.linkPolicyVersion === WORKSPACE_LINK_POLICY_VERSION) {
    return { revision: existing, crossPackageUnits: 0, edgeCount: existing.edgeCount };
  }

  const allRecords: UnitRecord[] = [];
  const hints: ModulePackageHint[] = [];
  const entityToBaseline = new Map<string, string>();
  const moduleToArtifact = new Map<string, WorkspaceLinkArtifactInput>();

  for (const artifact of artifacts) {
    for (const unit of artifact.catalog.units) {
      allRecords.push({ artifact, unit });
      if (unit.moduleName) {
        hints.push({
          moduleName: unit.moduleName,
          bundleName: artifact.packageInfo?.bundleName ?? null,
          packageModuleName: artifact.packageInfo?.moduleName ?? null,
        });
        if (!moduleToArtifact.has(unit.moduleName)) moduleToArtifact.set(unit.moduleName, artifact);
      }
      entityToBaseline.set(unit.sourceUnitKey, artifact.baselineKey);
      for (const cls of unit.classes) {
        entityToBaseline.set(cls.classUnitKey, artifact.baselineKey);
        entityToBaseline.set(cls.constructor.entityKey, artifact.baselineKey);
        for (const fn of cls.methods) entityToBaseline.set(fn.entityKey, artifact.baselineKey);
      }
      for (const fn of unit.functions) entityToBaseline.set(fn.entityKey, artifact.baselineKey);
      for (const fn of unit.internalFunctions) entityToBaseline.set(fn.entityKey, artifact.baselineKey);
    }
  }

  const rawUnits = allRecords.map(item => item.unit);
  const resolveRequest = createModuleRequestResolver(rawUnits.map(unit => unit.moduleName), hints);

  // Enrich unit imports/exports with cross-package resolvedModuleName (in-memory only)
  const enrichedRecords: UnitRecord[] = allRecords.map(({ artifact, unit }) => {
    const imports = unit.imports.map(item => {
      const resolvedModuleName = item.resolvedModuleName ?? resolveRequest(unit.moduleName, item.moduleRequest);
      return resolvedModuleName === item.resolvedModuleName ? item : { ...item, resolvedModuleName };
    });
    const exports = unit.exports.map(item => {
      const resolvedModuleName = item.resolvedModuleName ?? (item.moduleRequest ? resolveRequest(unit.moduleName, item.moduleRequest) : null);
      return resolvedModuleName === item.resolvedModuleName ? item : { ...item, resolvedModuleName };
    });
    const changed = imports.some((item, i) => item !== unit.imports[i]) || exports.some((item, i) => item !== unit.exports[i]);
    return { artifact, unit: changed ? { ...unit, imports, exports } : unit };
  });

  const enrichedUnits = enrichedRecords.map(item => item.unit);
  const resolveExport = createModuleExportResolver(enrichedUnits, hints);
  const resolveOwner = createModuleExportOwnerResolver(enrichedUnits, hints);

  const edgeBuckets = new Map<string, {
    readonly sourceBaselineKey: string;
    readonly sourceEntityKey: string;
    readonly targetBaselineKey: string;
    readonly targetEntityKey: string;
    readonly targetText: string;
    readonly relation: ReferenceRelation;
    readonly certainty: ReferenceCertainty;
    readonly sites: Set<number>;
  }>();

  const recordEdge = (
    sourceBaselineKey: string,
    sourceEntityKey: string,
    targetEntityKey: string,
    targetText: string,
    relation: ReferenceRelation,
    certainty: ReferenceCertainty,
    pc: number,
  ): void => {
    const targetBaselineKey = entityToBaseline.get(targetEntityKey);
    if (!targetBaselineKey || targetBaselineKey === sourceBaselineKey) return;
    const key = `${sourceEntityKey}\0${targetEntityKey}\0${relation}\0${certainty}`;
    const existingEdge = edgeBuckets.get(key);
    if (existingEdge) {
      existingEdge.sites.add(pc);
    } else {
      edgeBuckets.set(key, {
        sourceBaselineKey,
        sourceEntityKey,
        targetBaselineKey,
        targetEntityKey,
        targetText,
        relation,
        certainty,
        sites: new Set([pc]),
      });
    }
  };

  // Identify units with cross-package imports/exports and record structural cross-package edges
  const crossUnitsByArtifact = new Map<WorkspaceLinkArtifactInput, SourceUnit[]>();
  let totalCrossUnits = 0;

  for (const { artifact, unit } of enrichedRecords) {
    let hasCrossImport = false;
    for (const imp of unit.imports) {
      if (!imp.resolvedModuleName) continue;
      const targetArtifact = moduleToArtifact.get(imp.resolvedModuleName);
      if (!targetArtifact || targetArtifact.baselineKey === artifact.baselineKey) continue;
      hasCrossImport = true;
      const targets = imp.kind === "namespace" ? [] : resolveExport(imp.resolvedModuleName, imp.importedName);
      if (targets.length > 0) {
        for (const target of targets) {
          recordEdge(
            artifact.baselineKey,
            unit.sourceUnitKey,
            target.entityKey,
            imp.importedName,
            "import",
            targets.length === 1 ? target.certainty : "candidate",
            0,
          );
        }
      } else {
        const owners = resolveOwner(imp.resolvedModuleName, imp.kind === "namespace" ? "*" : imp.importedName);
        for (const ownerKey of owners) {
          recordEdge(
            artifact.baselineKey,
            unit.sourceUnitKey,
            ownerKey,
            imp.moduleRequest,
            "import",
            owners.length === 1 ? "exact" : "candidate",
            0,
          );
        }
      }
    }

    for (const exp of unit.exports) {
      if ((exp.kind !== "indirect" && exp.kind !== "star") || !exp.resolvedModuleName) continue;
      const targetArtifact = moduleToArtifact.get(exp.resolvedModuleName);
      if (!targetArtifact || targetArtifact.baselineKey === artifact.baselineKey) continue;
      const importedName = exp.kind === "star" ? "*" : (exp.importedName ?? exp.exportedName);
      const targets = importedName === "*" ? [] : resolveExport(exp.resolvedModuleName, importedName);
      if (targets.length > 0) {
        for (const target of targets) {
          recordEdge(
            artifact.baselineKey,
            unit.sourceUnitKey,
            target.entityKey,
            exp.exportedName,
            "export",
            targets.length === 1 ? target.certainty : "candidate",
            0,
          );
        }
      } else {
        const owners = resolveOwner(exp.resolvedModuleName, importedName);
        for (const ownerKey of owners) {
          recordEdge(
            artifact.baselineKey,
            unit.sourceUnitKey,
            ownerKey,
            exp.moduleRequest ?? exp.exportedName,
            "export",
            owners.length === 1 ? "exact" : "candidate",
            0,
          );
        }
      }
    }

    // Cross-package base class inheritance (extends)
    for (const cls of unit.classes) {
      const base = cls.baseClass;
      if (!base || base.targetClassUnitKey || !base.displayName || base.kind !== "named") continue;
      const matchingImports = unit.imports.filter(item =>
        item.kind !== "namespace" && item.resolvedModuleName &&
        (base.importSlot === undefined ? item.localName === base.displayName : item.recordIndex === base.importSlot),
      );
      if (matchingImports.length !== 1) continue;
      const targets = resolveExport(matchingImports[0]!.resolvedModuleName!, matchingImports[0]!.importedName)
        .filter(target => target.classUnitKey !== null);
      if (targets.length === 1 && targets[0]!.classUnitKey) {
        recordEdge(
          artifact.baselineKey,
          cls.classUnitKey,
          targets[0]!.classUnitKey,
          base.displayName,
          "extends",
          "exact",
          0,
        );
      }
    }

    if (hasCrossImport) {
      const list = crossUnitsByArtifact.get(artifact);
      if (list) list.push(unit);
      else crossUnitsByArtifact.set(artifact, [unit]);
      totalCrossUnits += 1;
    }
  }

  // Semantic cross-package reference analysis strictly on units with cross-package imports
  if (totalCrossUnits > 0) {
    const combinedCatalog: BaselineCatalogInput = {
      schemaVersion: 1,
      kind: "source-unit-catalog",
      catalogId: packageContextHash,
      artifactId: artifacts[0]!.abcArtifactId,
      enumerationComplete: true,
      counts: { functions: enrichedUnits.reduce((sum, u) => sum + u.functionCount, 0) },
      units: enrichedUnits,
    };

    let completedUnits = 0;
    onProgress?.({ completedUnits: 0, totalUnits: totalCrossUnits, message: `正在建立跨包调用索引（${totalCrossUnits} 个跨包单元）` });

    for (const [artifact, crossUnits] of crossUnitsByArtifact.entries()) {
      signal?.throwIfAborted();
      const crossFunctions = crossUnits.flatMap(unit => [
        ...unit.classes.flatMap(cls => [cls.constructor, ...cls.methods]),
        ...unit.functions,
        ...unit.internalFunctions,
      ]);
      const locators = crossFunctions
        .filter(fn => fn.hasBody)
        .map(fn => ({
          entityKey: fn.entityKey,
          entityId: fn.originalEntityId,
          recordEntityId: fn.originalRecordEntityId ?? "",
        }));
      if (locators.length === 0) {
        completedUnits += crossUnits.length;
        continue;
      }

      const header = await readAbcHeader(artifact.abcPath);
      const semantics = await loadBytecodeSemanticsCatalogForVersion(header.versionText);
      if (!semantics) {
        completedUnits += crossUnits.length;
        continue;
      }

      const session = await AbcRandomAccessSession.open(artifact.abcPath, {
        ...(workerPath === undefined ? {} : { workerPath }),
        locators,
        requestTimeoutMs: 120_000,
      });
      try {
        const fnMetaByKey = new Map(crossUnits.flatMap(unit => [
          ...unit.classes.flatMap(cls => [cls.constructor, ...cls.methods]),
          ...unit.functions,
          ...unit.internalFunctions,
        ].map(fn => [fn.entityKey, { unit, fn }] as const)));
        const functionNamesByEntityId = new Map(artifact.catalog.units.flatMap(unit => [
          ...unit.classes.flatMap(cls => [cls.constructor, ...cls.methods]),
          ...unit.functions,
          ...unit.internalFunctions,
        ].map(fn => [fn.originalEntityId, fn.originalName ?? fn.displayName] as const)));
        const graphCache = new Map<string, Promise<SirReferenceGraph>>();
        const loadGraph = (key: string): Promise<SirReferenceGraph> => {
          const cached = graphCache.get(key);
          if (cached) return cached;
          const promise = (async () => {
            const meta = fnMetaByKey.get(key);
            if (!meta) throw new Error(`Missing cross-package function metadata: ${key}`);
            const read = await session.readFunction(key, signal === undefined ? {} : { signal });
            const parent = createEntityKey({
              artifactId: artifact.abcArtifactId,
              formatNamespace: session.formatNamespace,
              entityKind: "class",
              rawEntityId: meta.fn.originalRecordEntityId ?? "",
            });
            const raw = toRawSnapshotFunction(read.function, parent);
            return buildRawCfgReferenceGraph(
              raw,
              semantics,
              {
                artifactId: artifact.abcArtifactId,
                profileId: semantics.profileId,
                moduleName: meta.unit.moduleName ?? "",
                stringsByEntityId: new Map(read.referencedStrings.map(value => [value.entityId, value])),
                functionNamesByEntityId,
              },
              { validate: false },
            );
          })();
          graphCache.set(key, promise);
          return promise;
        };

        const analyzer = createSemanticReferenceAnalyzer(combinedCatalog, loadGraph, {
          ...(artifact.recoveryContext ? { recoveryContext: artifact.recoveryContext } : {}),
          maxUnresolvedMemberCandidates: 0,
        });

        for (const unit of crossUnits) {
          signal?.throwIfAborted();
          const unitFns = [
            ...unit.classes.flatMap(cls => [cls.constructor, ...cls.methods]),
            ...unit.functions,
            ...unit.internalFunctions,
          ].filter(fn => fn.hasBody);

          // Fetch graphs in small concurrent batches
          const inputs: SemanticUnitFunctionInput[] = [];
          for (let offset = 0; offset < unitFns.length; offset += MAX_CONCURRENT_IPC_READS) {
            signal?.throwIfAborted();
            const batch = unitFns.slice(offset, offset + MAX_CONCURRENT_IPC_READS);
            const graphs = await Promise.all(batch.map(async fn => {
              try { return { functionKey: fn.entityKey, graph: await loadGraph(fn.entityKey) }; }
              catch { return null; }
            }));
            for (const entry of graphs) if (entry) inputs.push(entry);
          }

          if (inputs.length > 0) {
            const analyzed = await analyzer.analyzeUnit(inputs, unit);
            for (const [sourceKey, refs] of analyzed.referencesByFunction.entries()) {
              for (const ref of refs) {
                if (!ref.targetKey) continue;
                recordEdge(
                  artifact.baselineKey,
                  sourceKey,
                  ref.targetKey,
                  ref.targetText,
                  ref.relation,
                  ref.certainty,
                  ref.pc,
                );
              }
            }
          }
          graphCache.clear();
          completedUnits += 1;
          onProgress?.({
            completedUnits,
            totalUnits: totalCrossUnits,
            message: `跨包链接 ${completedUnits}/${totalCrossUnits}: ${unit.logicalPath}`,
          });
        }
      } finally {
        await session.close();
      }
    }
  }

  const links: WorkspaceLinkRecord[] = [...edgeBuckets.values()].map(edge => ({
    sourceBaselineKey: edge.sourceBaselineKey,
    sourceEntityKey: edge.sourceEntityKey,
    targetBaselineKey: edge.targetBaselineKey,
    targetEntityKey: edge.targetEntityKey,
    targetText: edge.targetText,
    relation: edge.relation,
    certainty: edge.certainty,
    sites: [...edge.sites],
  }));

  const revision = index.replaceWorkspaceLinks(
    { linkRevision, packageContextHash, linkPolicyVersion: WORKSPACE_LINK_POLICY_VERSION, sourceBaselines },
    links,
  );
  return { revision, crossPackageUnits: totalCrossUnits, edgeCount: links.length };
}
