import { createHash, randomUUID } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { copyFile, lstat, mkdir, stat } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { INDEX_SCHEMA_VERSION, type AnalysisIndexCounts, type AnalysisRunIndexRecord, type AnnotationIdentity,
  type AnnotationKind, type AnnotationOperation, type AnnotationRecord, type AnnotationSnapshot,
  type AnnotationState, type ArtifactIndexRecord, type EntityIndexRecord,
  type AnalysisRunQueryResult, type DiagnosticQueryResult, type EntityQueryResult,
  type FunctionAnalysisQueryResult, type FunctionResultIndexRecord,
  type FunctionSourceQueryResult, type GeneratedRangeIndexRecord, type IndexCounts,
  type EntityIdentityRecord, type JobAttemptRecord, type JobItemRecord, type JobItemState, type JobRecord, type JobState,
  type OriginSetIndexRecord, type PrintedSourceIndexRecord, type SourceOriginQueryResult,
  type SourceMappingPackIndexRecord,
  type RawSnapshotIndexRecord, type ReferenceIndexRecord, type ReferenceQueryResult,
  type BaselineEntityIndexRecord, type BaselineIndexCounts, type BaselineIndexRecord, type BaselineReferenceResult,
  type BaselineSearchResult, type BaselineStringIndexRecord, type BaselineUsageIndexRecord,
  type SearchResult, type StringIndexRecord, type WorkspaceLinkRecord, type WorkspaceLinkRevisionRecord } from "./model.js";
import { decodeSourceMappingPack, type DecodedSourceMappingPack } from "./mapping-pack.js";
import { decodeUsageSites, encodeUsageSites } from "./usage-pack.js";
import { SCHEMA_V1, SCHEMA_V2, SCHEMA_V3, SCHEMA_V4, SCHEMA_V5, SCHEMA_V6, SCHEMA_V7,
  SCHEMA_V8, SCHEMA_V9, SCHEMA_V10 } from "./schema.js";

export interface OpenIndexOptions {
  readonly projectId: string;
  readonly migrationBackupDirectory?: string;
  readonly readOnly?: boolean;
  readonly allowMissing?: boolean;
}

export interface SearchOptions {
  readonly kind?: string;
  readonly cursor?: string;
  readonly limit?: number;
  readonly mode?: "exact" | "prefix" | "substring" | "fulltext";
  readonly artifactIds?: readonly string[];
}

export interface EntityQueryOptions {
  readonly artifactIds?: readonly string[];
}

export interface FunctionAnalysisQueryOptions extends EntityQueryOptions {
  readonly runKey?: string;
  readonly limit?: number;
}

export interface ReferenceQueryOptions extends EntityQueryOptions {
  readonly direction?: "incoming" | "outgoing" | "both";
  readonly relation?: string;
  readonly certainty?: "exact" | "candidate" | "unresolved";
  readonly cursor?: string;
  readonly limit?: number;
}

export interface DiagnosticQueryOptions extends EntityQueryOptions {
  readonly functionKey?: string;
  readonly runKey?: string;
  readonly stage?: string;
  readonly severity?: string;
  readonly code?: string;
  readonly text?: string;
  readonly currentOnly?: boolean;
  readonly cursor?: string;
  readonly limit?: number;
}

export interface AnalysisRunQueryOptions extends EntityQueryOptions {
  readonly status?: AnalysisRunQueryResult["status"];
  readonly limit?: number;
}

export class IndexService {
  private readonly mappingPackCache = new Map<string, DecodedSourceMappingPack>();
  private baselineStatements: {
    readonly entity: ReturnType<DatabaseSync["prepare"]>;
    readonly string: ReturnType<DatabaseSync["prepare"]>;
    readonly usage: ReturnType<DatabaseSync["prepare"]>;
    readonly updateBaseline: ReturnType<DatabaseSync["prepare"]>;
  } | null = null;
  private constructor(readonly path: string, private readonly database: DatabaseSync,
                      private readonly readOnly = false, private readonly schemaVersion: number = INDEX_SCHEMA_VERSION) {}

  static async open(path: string, options: OpenIndexOptions): Promise<IndexService> {
    const target = resolve(path);
    if (options.readOnly === true) {
      try { if (options.allowMissing === true) await lstat(target); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        // A published source directory can precede index creation.
        const empty = new DatabaseSync(":memory:");
        try {
          migrate(empty, 0);
          empty.exec("PRAGMA query_only=ON");
          return new IndexService(target, empty, true, INDEX_SCHEMA_VERSION);
        } catch (error) { empty.close(); throw error; }
      }
      const database = new DatabaseSync(target, { readOnly: true });
      try {
        configureReadOnly(database);
        const version = pragmaVersion(database);
        if (version !== INDEX_SCHEMA_VERSION && version !== 9)
          throw new Error(`Index schema ${version} requires a writable migration to ${INDEX_SCHEMA_VERSION}`);
        const identity = database.prepare("SELECT value FROM project_meta WHERE key='project_id'")
          .get() as { value: string } | undefined;
        if (identity !== undefined && identity.value !== options.projectId)
          throw new Error("Index belongs to another project identity");
        return new IndexService(target, database, true, version);
      } catch (error) { database.close(); throw error; }
    }
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    const existed = await nonEmptyFile(target);
    let database = new DatabaseSync(target);
    configure(database);
    const version = pragmaVersion(database);
    if (version > INDEX_SCHEMA_VERSION) {
      database.close();
      throw new Error(`Index schema ${version} is newer than supported schema ${INDEX_SCHEMA_VERSION}`);
    }
    if (version < INDEX_SCHEMA_VERSION) {
      if (version > 0 || existed) {
        database.exec("PRAGMA wal_checkpoint(TRUNCATE)");
        database.close();
        const backupDirectory = options.migrationBackupDirectory ?? join(dirname(target), "migration-backups");
        await mkdir(backupDirectory, { recursive: true, mode: 0o700 });
        await copyFile(target, join(backupDirectory, `index-v${version}-${Date.now()}-${randomUUID()}.sqlite`));
        database = new DatabaseSync(target);
        configure(database);
      }
      migrate(database, version);
    }
    const service = new IndexService(target, database);
    service.setProjectMeta("schema_version", String(INDEX_SCHEMA_VERSION));
    service.setProjectMeta("project_id", options.projectId);
    return service;
  }

  close(): void {
    this.mappingPackCache.clear();
    if (!this.readOnly) this.database.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    this.database.close();
  }

  compact(): void {
    this.database.exec("PRAGMA wal_checkpoint(TRUNCATE); VACUUM; PRAGMA optimize");
  }

  /** Conservative GC roots: retain identities from every index/annotation table, including history. */
  artifactReferences(): readonly string[] {
    const values = new Set<string>();
    const tables = this.database.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[];
    for (const { name } of tables) {
      const quoted = `"${name.replaceAll('"', '""')}"`;
      const columns = this.database.prepare(`PRAGMA table_info(${quoted})`).all() as { name: string }[];
      for (const column of columns.filter(item => ["artifact_id", "catalog_id", "sha256"].includes(item.name) || /_(?:object|hash|sha256)$/.test(item.name))) {
        for (const row of this.database.prepare(`SELECT DISTINCT "${column.name}" AS value FROM ${quoted} WHERE "${column.name}" IS NOT NULL`).iterate()) {
          if (typeof row.value === "string" && /^(?:sha256:)?[0-9a-f]{64}$/.test(row.value))
            values.add(row.value.startsWith("sha256:") ? row.value : `sha256:${row.value}`);
        }
      }
    }
    return [...values].sort();
  }
  referencedFilePaths(): readonly string[] {
    const paths = new Set<string>();
    const tables = this.database.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[];
    for (const { name } of tables) {
      const quoted = `"${name.replaceAll('"', '""')}"`;
      const columns = this.database.prepare(`PRAGMA table_info(${quoted})`).all() as { name: string }[];
      for (const column of columns.filter(item => /_(?:path|object)$/.test(item.name)))
        for (const row of this.database.prepare(`SELECT DISTINCT "${column.name}" AS path FROM ${quoted} WHERE "${column.name}" IS NOT NULL`).iterate())
          if (typeof row.path === "string" && !/^(?:sha256:)?[0-9a-f]{64}$/.test(row.path)) paths.add(row.path);
    }
    return [...paths].sort();
  }

  resetBaseline(record: BaselineIndexRecord): void {
    validateBaselineRecord(record);
    const now = new Date().toISOString();
    this.transaction(() => {
      this.database.prepare("DELETE FROM baselines WHERE baseline_key=?").run(record.baselineKey);
      this.database.prepare(`INSERT INTO baselines(baseline_key,artifact_id,catalog_id,state,structure_complete,
        enumeration_complete,expected_functions,indexed_functions,checkpoint_ordinal,created_at,updated_at,error_json)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,NULL)`).run(record.baselineKey, record.artifactId, record.catalogId,
        record.state, record.structureComplete ? 1 : 0, record.enumerationComplete ? 1 : 0,
        record.expectedFunctions, record.indexedFunctions,
        record.checkpointOrdinal, now, now);
    });
  }

  baseline(baselineKey: string): BaselineIndexRecord | null {
    const row = this.database.prepare(`SELECT baseline_key AS baselineKey,artifact_id AS artifactId,
      catalog_id AS catalogId,state,structure_complete AS structureComplete,
      enumeration_complete AS enumerationComplete,
      expected_functions AS expectedFunctions,indexed_functions AS indexedFunctions,
      checkpoint_ordinal AS checkpointOrdinal FROM baselines WHERE baseline_key=?`).get(baselineKey) as
      Record<string, unknown> | undefined;
    return row === undefined ? null : mapBaseline(row);
  }

  resumeBaseline(baselineKey: string): BaselineIndexRecord {
    const result = this.database.prepare(`UPDATE baselines SET state='indexing',error_json=NULL,updated_at=?
      WHERE baseline_key=?`).run(new Date().toISOString(), baselineKey);
    if (Number(result.changes) !== 1) throw new Error(`Baseline is missing: ${baselineKey}`);
    return this.baseline(baselineKey)!;
  }

  completeBaselineStructure(baselineKey: string): void {
    const result = this.database.prepare(`UPDATE baselines SET structure_complete=1,updated_at=?
      WHERE baseline_key=? AND state='indexing'`).run(new Date().toISOString(), baselineKey);
    if (Number(result.changes) !== 1) throw new Error(`Baseline is not indexing: ${baselineKey}`);
  }

  upsertBaselineEntities(records: readonly BaselineEntityIndexRecord[]): void {
    if (records.length === 0) return;
    const baselineId = this.baselineIdForRecords(records);
    const statement = this.database.prepare(`INSERT INTO baseline_entities(baseline_id,local_id,entity_key,kind,
      raw_entity_id,parent_id,display_name,source_path,flags) VALUES(?,?,?,?,?,?,?,?,?)
      ON CONFLICT(baseline_id,local_id) DO UPDATE SET entity_key=excluded.entity_key,kind=excluded.kind,
      raw_entity_id=excluded.raw_entity_id,parent_id=excluded.parent_id,display_name=excluded.display_name,
      source_path=excluded.source_path,flags=excluded.flags`);
    this.transaction(() => { for (const record of records) {
      if (!Number.isSafeInteger(record.localId) || record.localId <= 0) throw new Error("Baseline local ID must be positive");
      statement.run(baselineId, record.localId, record.entityKey, record.kind, record.rawEntityId,
        record.parentId, record.displayName, record.sourcePath, record.flags);
    } });
  }

  baselineEntities(baselineKey: string): readonly BaselineEntityIndexRecord[] {
    const baselineId = this.baselineId(baselineKey);
    if (baselineId === null) return [];
    return (this.database.prepare(`SELECT ? AS baselineKey,local_id AS localId,entity_key AS entityKey,
      kind,raw_entity_id AS rawEntityId,parent_id AS parentId,display_name AS displayName,source_path AS sourcePath,flags
      FROM baseline_entities WHERE baseline_id=? ORDER BY local_id`).all(baselineKey, baselineId) as Record<string, unknown>[])
      .map(mapBaselineEntity);
  }

  baselineEntity(baselineKey: string, entityKey: string): BaselineEntityIndexRecord | null {
    const baselineId = this.baselineId(baselineKey);
    if (baselineId === null) return null;
    const row = this.database.prepare(`SELECT ? AS baselineKey,local_id AS localId,entity_key AS entityKey,
      kind,raw_entity_id AS rawEntityId,parent_id AS parentId,display_name AS displayName,source_path AS sourcePath,flags
      FROM baseline_entities WHERE baseline_id=? AND entity_key=?`).get(baselineKey, baselineId, entityKey) as
      Record<string, unknown> | undefined;
    return row === undefined ? null : mapBaselineEntity(row);
  }

  baselineCounts(baselineKey: string): BaselineIndexCounts {
    const baselineId = this.baselineId(baselineKey);
    if (baselineId === null) return { entities: 0, strings: 0, usageEdges: 0, usageSites: 0 };
    const row = this.database.prepare(`SELECT
      (SELECT count(*) FROM baseline_entities WHERE baseline_id=?) AS entities,
      (SELECT count(*) FROM baseline_strings WHERE baseline_id=?) AS strings,
      (SELECT count(*) FROM baseline_usages WHERE baseline_id=?) AS usageEdges,
      (SELECT coalesce(sum(site_count),0) FROM baseline_usages WHERE baseline_id=?) AS usageSites`)
      .get(baselineId, baselineId, baselineId, baselineId) as Record<string, unknown>;
    return { entities: Number(row.entities), strings: Number(row.strings),
      usageEdges: Number(row.usageEdges), usageSites: Number(row.usageSites) };
  }

  upsertBaselineStrings(records: readonly BaselineStringIndexRecord[]): void {
    if (records.length === 0) return;
    const baselineId = this.baselineIdForRecords(records);
    const statement = this.database.prepare(`INSERT INTO baseline_strings(baseline_id,entity_id,display_text,decode_status)
      VALUES(?,?,?,?) ON CONFLICT(baseline_id,entity_id) DO UPDATE SET
      display_text=excluded.display_text,decode_status=excluded.decode_status`);
    this.transaction(() => { for (const record of records) statement.run(baselineId, record.entityId,
      record.displayText, record.decodeStatus); });
  }

  upsertBaselineUsages(records: readonly BaselineUsageIndexRecord[]): void {
    if (records.length === 0) return;
    const baselineId = this.baselineIdForRecords(records);
    const statement = this.database.prepare(`INSERT INTO baseline_usages(baseline_id,source_id,target_id,target_text,
      relation,certainty,site_count,site_pack) VALUES(?,?,?,?,?,?,?,?)
      ON CONFLICT(baseline_id,source_id,target_id,target_text,relation,certainty) DO UPDATE SET
      site_count=excluded.site_count,site_pack=excluded.site_pack`);
    this.transaction(() => { for (const record of records) {
      const packed = encodeUsageSites(record.sites);
      statement.run(baselineId, record.sourceId, record.targetId, record.targetText,
        record.relation, record.certainty, record.sites.length, packed);
    } });
  }

  commitBaselineBatch(baselineKey: string, records: {
    readonly entities: readonly BaselineEntityIndexRecord[];
    readonly strings: readonly BaselineStringIndexRecord[];
    readonly usages: readonly BaselineUsageIndexRecord[];
  }, checkpointOrdinal: number, indexedFunctions: number): void {
    if (!Number.isSafeInteger(checkpointOrdinal) || checkpointOrdinal < 0 ||
        !Number.isSafeInteger(indexedFunctions) || indexedFunctions < 0) throw new Error("Invalid baseline checkpoint");
    for (const values of [records.entities, records.strings, records.usages]) {
      if (values.some((record) => record.baselineKey !== baselineKey)) {
        throw new Error("Baseline batch record belongs to another baseline");
      }
    }
    const baselineId = this.baselineId(baselineKey);
    if (baselineId === null) throw new Error(`Baseline is missing: ${baselineKey}`);
    const statements = this.baselineStatements ??= {
      entity: this.database.prepare(`INSERT INTO baseline_entities(baseline_id,local_id,entity_key,kind,
        raw_entity_id,parent_id,display_name,source_path,flags) VALUES(?,?,?,?,?,?,?,?,?)
        ON CONFLICT(baseline_id,local_id) DO UPDATE SET entity_key=excluded.entity_key,kind=excluded.kind,
        raw_entity_id=excluded.raw_entity_id,parent_id=excluded.parent_id,display_name=excluded.display_name,
        source_path=excluded.source_path,flags=excluded.flags`),
      string: this.database.prepare(`INSERT INTO baseline_strings(baseline_id,entity_id,display_text,decode_status)
        VALUES(?,?,?,?) ON CONFLICT(baseline_id,entity_id) DO UPDATE SET
        display_text=excluded.display_text,decode_status=excluded.decode_status`),
      usage: this.database.prepare(`INSERT INTO baseline_usages(baseline_id,source_id,target_id,target_text,
        relation,certainty,site_count,site_pack) VALUES(?,?,?,?,?,?,?,?)
        ON CONFLICT(baseline_id,source_id,target_id,target_text,relation,certainty) DO UPDATE SET
        site_count=excluded.site_count,site_pack=excluded.site_pack`),
      updateBaseline: this.database.prepare(`UPDATE baselines SET checkpoint_ordinal=?,indexed_functions=?,updated_at=?
        WHERE baseline_key=? AND state='indexing'`),
    };
    this.transaction(() => {
      for (const record of records.entities) {
        if (!Number.isSafeInteger(record.localId) || record.localId <= 0) throw new Error("Baseline local ID must be positive");
        statements.entity.run(baselineId, record.localId, record.entityKey, record.kind, record.rawEntityId,
          record.parentId, record.displayName, record.sourcePath, record.flags);
      }
      for (const record of records.strings) statements.string.run(baselineId, record.entityId,
        record.displayText, record.decodeStatus);
      for (const record of records.usages) {
        const packed = encodeUsageSites(record.sites);
        statements.usage.run(baselineId, record.sourceId, record.targetId, record.targetText,
          record.relation, record.certainty, record.sites.length, packed);
      }
      const result = statements.updateBaseline.run(checkpointOrdinal, indexedFunctions,
        new Date().toISOString(), baselineKey);
      if (Number(result.changes) !== 1) throw new Error(`Baseline is not indexing: ${baselineKey}`);
    });
  }

  advanceBaseline(baselineKey: string, checkpointOrdinal: number, indexedFunctions: number): void {
    if (!Number.isSafeInteger(checkpointOrdinal) || checkpointOrdinal < 0 ||
        !Number.isSafeInteger(indexedFunctions) || indexedFunctions < 0) throw new Error("Invalid baseline checkpoint");
    const result = this.database.prepare(`UPDATE baselines SET checkpoint_ordinal=?,indexed_functions=?,updated_at=?
      WHERE baseline_key=? AND state='indexing'`).run(checkpointOrdinal, indexedFunctions,
      new Date().toISOString(), baselineKey);
    if (Number(result.changes) !== 1) throw new Error(`Baseline is not indexing: ${baselineKey}`);
  }

  completeBaseline(baselineKey: string): void {
    const result = this.database.prepare(`UPDATE baselines SET state='complete',enumeration_complete=1,
      indexed_functions=expected_functions,checkpoint_ordinal=expected_functions,updated_at=?,error_json=NULL
      WHERE baseline_key=? AND structure_complete=1 AND indexed_functions=expected_functions`)
      .run(new Date().toISOString(), baselineKey);
    if (Number(result.changes) !== 1) throw new Error(`Baseline is incomplete or missing: ${baselineKey}`);
  }

  failBaseline(baselineKey: string, error: Readonly<Record<string, unknown>>): void {
    this.database.prepare(`UPDATE baselines SET state='failed',updated_at=?,error_json=? WHERE baseline_key=?`)
      .run(new Date().toISOString(), JSON.stringify(error), baselineKey);
  }

  baselineSearch(baselineKey: string, text: string, kind?: string, limit = 100, offset = 0,
    mode: "exact" | "prefix" | "substring" | "fulltext" = "substring"): readonly BaselineSearchResult[] {
    if (!Number.isSafeInteger(offset) || offset < 0) throw new Error("Invalid search offset");
    const baselineId = this.baselineId(baselineKey);
    if (baselineId === null) return [];
    const { predicate, patternParams } = buildBaselineSearchPredicate(text, mode);
    const kindClause = kind === undefined ? "" : " AND e.kind=?";
    const parameters: (string | number)[] = [baselineId, ...patternParams];
    if (kind !== undefined) parameters.push(kind);
    parameters.push(boundedLimit(limit), offset);
    return (this.database.prepare(`SELECT e.local_id AS localId,e.entity_key AS entityKey,e.kind,
      coalesce(a.value,e.display_name) AS displayName,
      CASE WHEN p.kind='class' THEN coalesce(pa.value,p.display_name) ELSE NULL END AS parentName,
      coalesce(e.source_path,p.source_path,g.source_path) AS sourcePath,
      s.display_text AS stringValue
      FROM baseline_entities e LEFT JOIN baseline_strings s
        ON s.baseline_id=e.baseline_id AND s.entity_id=e.local_id
      LEFT JOIN annotation_state a ON a.entity_key=e.entity_key AND a.kind='rename'
      LEFT JOIN baseline_entities p ON p.baseline_id=e.baseline_id AND p.local_id=e.parent_id
      LEFT JOIN annotation_state pa ON pa.entity_key=p.entity_key AND pa.kind='rename'
      LEFT JOIN baseline_entities g ON g.baseline_id=e.baseline_id AND g.local_id=p.parent_id
      WHERE e.baseline_id=? AND ${predicate}${kindClause}
      ORDER BY e.local_id LIMIT ? OFFSET ?`).all(...parameters) as Record<string, unknown>[]).map(mapBaselineSearch);
  }

  baselineSearchCount(baselineKey: string, text: string, kind?: string,
    mode: "exact" | "prefix" | "substring" | "fulltext" = "substring"): number {
    const baselineId = this.baselineId(baselineKey);
    if (baselineId === null) return 0;
    const { predicate, patternParams } = buildBaselineSearchPredicate(text, mode);
    const kindClause = kind === undefined ? "" : " AND e.kind=?";
    const parameters: (string | number)[] = [baselineId, ...patternParams];
    if (kind !== undefined) parameters.push(kind);
    const row = this.database.prepare(`SELECT COUNT(*) AS count
      FROM baseline_entities e LEFT JOIN baseline_strings s
        ON s.baseline_id=e.baseline_id AND s.entity_id=e.local_id
      LEFT JOIN annotation_state a ON a.entity_key=e.entity_key AND a.kind='rename'
      LEFT JOIN baseline_entities p ON p.baseline_id=e.baseline_id AND p.local_id=e.parent_id
      LEFT JOIN annotation_state pa ON pa.entity_key=p.entity_key AND pa.kind='rename'
      WHERE e.baseline_id=? AND ${predicate}${kindClause}`).get(...parameters) as { count?: number } | undefined;
    return Number(row?.count ?? 0);
  }

  baselineSearchKindBreakdown(baselineKey: string, text: string,
    mode: "exact" | "prefix" | "substring" | "fulltext" = "substring"): Record<string, number> {
    const baselineId = this.baselineId(baselineKey);
    if (baselineId === null) return {};
    const { predicate, patternParams } = buildBaselineSearchPredicate(text, mode);
    const rows = this.database.prepare(`SELECT e.kind AS kind, COUNT(*) AS count
      FROM baseline_entities e LEFT JOIN baseline_strings s
        ON s.baseline_id=e.baseline_id AND s.entity_id=e.local_id
      LEFT JOIN annotation_state a ON a.entity_key=e.entity_key AND a.kind='rename'
      LEFT JOIN baseline_entities p ON p.baseline_id=e.baseline_id AND p.local_id=e.parent_id
      LEFT JOIN annotation_state pa ON pa.entity_key=p.entity_key AND pa.kind='rename'
      WHERE e.baseline_id=? AND ${predicate}
      GROUP BY e.kind ORDER BY count DESC, e.kind ASC`).all(baselineId, ...patternParams) as { kind: string; count: number }[];
    return Object.fromEntries(rows.map(row => [String(row.kind), Number(row.count)]));
  }

  baselineReferenceSiteCount(baselineKey: string, entityKey: string,
                             direction: "incoming" | "outgoing" | "both" = "both",
                             options: { readonly relation?: string; readonly certainty?: string } = {}): number {
    const baselineId = this.baselineId(baselineKey);
    if (baselineId === null) return 0;
    const entity = this.database.prepare(`SELECT local_id AS localId FROM baseline_entities
      WHERE baseline_id=? AND entity_key=?`).get(baselineId, entityKey) as { localId: number } | undefined;
    if (entity === undefined) return 0;
    const predicate = direction === "incoming" ? "u.target_id=?" : direction === "outgoing" ? "u.source_id=?" :
      "(u.source_id=? OR u.target_id=?)";
    const ids = direction === "both" ? [entity.localId, entity.localId] : [entity.localId];
    const filters: string[] = []; const filterParameters: string[] = [];
    if (options.relation !== undefined) { filters.push("u.relation=?"); filterParameters.push(options.relation); }
    if (options.certainty !== undefined) { filters.push("u.certainty=?"); filterParameters.push(options.certainty); }
    const row = this.database.prepare(`SELECT COALESCE(SUM(u.site_count), 0) AS totalSites FROM baseline_usages u
      WHERE u.baseline_id=? AND ${predicate}${filters.length ? ` AND ${filters.join(" AND ")}` : ""}`)
      .get(baselineId, ...ids, ...filterParameters) as { totalSites?: number } | undefined;
    return Number(row?.totalSites ?? 0);
  }

  baselineReferences(baselineKey: string, entityKey: string,
                     direction: "incoming" | "outgoing" | "both" = "both", limit = 200,
                     options: { readonly offset?: number; readonly relation?: string; readonly relations?: readonly string[];
                       readonly certainty?: string; readonly resolvedOnly?: boolean } = {}): readonly BaselineReferenceResult[] {
    const offset = options.offset ?? 0;
    if (!Number.isSafeInteger(offset) || offset < 0) throw new Error("Invalid reference offset");
    const baselineId = this.baselineId(baselineKey);
    if (baselineId === null) return [];
    const entity = this.database.prepare(`SELECT local_id AS localId FROM baseline_entities
      WHERE baseline_id=? AND entity_key=?`).get(baselineId, entityKey) as { localId: number } | undefined;
    if (entity === undefined) return [];
    const predicate = direction === "incoming" ? "u.target_id=?" : direction === "outgoing" ? "u.source_id=?" :
      "(u.source_id=? OR u.target_id=?)";
    const ids = direction === "both" ? [entity.localId, entity.localId] : [entity.localId];
    const filters: string[] = []; const filterParameters: string[] = [];
    if (options.relation !== undefined) { filters.push("u.relation=?"); filterParameters.push(options.relation); }
    if (options.relations !== undefined) {
      if (!options.relations.length) return [];
      filters.push(`u.relation IN (${options.relations.map(() => '?').join(',')})`);
      filterParameters.push(...options.relations);
    }
    if (options.certainty !== undefined) { filters.push("u.certainty=?"); filterParameters.push(options.certainty); }
    if (options.resolvedOnly) filters.push("te.entity_key IS NOT NULL");
    const rows = this.database.prepare(`SELECT u.source_id AS sourceId,se.entity_key AS sourceKey,
      se.display_name AS sourceName,u.target_id AS targetId,te.entity_key AS targetKey,
      te.display_name AS targetName,u.target_text AS targetText,u.relation,u.certainty,u.site_count AS siteCount,
      u.site_pack AS sitePack FROM baseline_usages u
      JOIN baseline_entities se ON se.baseline_id=u.baseline_id AND se.local_id=u.source_id
      LEFT JOIN baseline_entities te ON te.baseline_id=u.baseline_id AND te.local_id=u.target_id
      WHERE u.baseline_id=? AND ${predicate}${filters.length ? ` AND ${filters.join(" AND ")}` : ""}
      ORDER BY u.source_id,u.target_id,u.target_text,u.relation,u.certainty LIMIT ? OFFSET ?`)
      .all(baselineId, ...ids, ...filterParameters, boundedLimit(limit), offset) as Record<string, unknown>[];
    return rows.map(mapBaselineReference);
  }

  baselineReferenceCounts(baselineKey: string, entityKey: string): { incoming: number; outgoing: number } {
    const baselineId = this.baselineId(baselineKey);
    if (baselineId === null) return { incoming: 0, outgoing: 0 };
    const entity = this.database.prepare("SELECT local_id AS id FROM baseline_entities WHERE baseline_id=? AND entity_key=?")
      .get(baselineId, entityKey) as { id: number } | undefined;
    if (entity === undefined) return { incoming: 0, outgoing: 0 };
    const count = (column: "source_id" | "target_id") => Number((this.database.prepare(
      `SELECT coalesce(sum(site_count),0) AS count FROM baseline_usages WHERE baseline_id=? AND ${column}=?`)
      .get(baselineId, entity.id) as { count: number }).count);
    return { incoming: count("target_id"), outgoing: count("source_id") };
  }

  /** Freeze the revision and all rows of a synchronous query against concurrent processes. */
  readSnapshot<T>(operation: () => T): T {
    if (this.database.isTransaction) return operation();
    this.database.exec("BEGIN");
    try { const result = operation(); this.database.exec("COMMIT"); return result; }
    catch (error) { this.database.exec("ROLLBACK"); throw error; }
  }

  baselineQueryRevision(keys: readonly string[]): string {
    const rows = keys.map(key => this.database.prepare(`SELECT baseline_key,state,indexed_functions,
      checkpoint_ordinal,updated_at FROM baselines WHERE baseline_key=?`).get(key));
    const token = this.database.prepare("SELECT value FROM project_meta WHERE key='query_revision'").get();
    return `sha256:${createHash("sha256").update(JSON.stringify([rows, token, this.annotationRevision()])).digest("hex")}`;
  }

  setProjectMeta(key: string, value: string): void {
    this.database.prepare(`INSERT INTO project_meta(key,value) VALUES(?,?)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(key, value);
  }

  annotationRevision(): number {
    const row = this.database.prepare("SELECT value FROM project_meta WHERE key='overlay_revision'")
      .get() as { value: string } | undefined;
    return row === undefined ? 0 : Number(row.value);
  }

  annotationSnapshot(entityKeys?: readonly string[]): AnnotationSnapshot {
    let rows: Record<string, unknown>[];
    if (entityKeys !== undefined) {
      if (entityKeys.length === 0) return { revision: this.annotationRevision(), annotations: [] };
      const placeholders = entityKeys.map(() => "?").join(",");
      rows = this.database.prepare(`SELECT entity_key AS entityKey,kind,value,revision,updated_at AS updatedAt,
        artifact_id AS artifactId,entity_kind AS entityKind,original_entity_id AS originalEntityId
        FROM annotation_state WHERE entity_key IN (${placeholders}) ORDER BY entity_key,kind`)
        .all(...entityKeys) as Record<string, unknown>[];
    } else {
      rows = this.database.prepare(`SELECT entity_key AS entityKey,kind,value,revision,updated_at AS updatedAt,
        artifact_id AS artifactId,entity_kind AS entityKind,original_entity_id AS originalEntityId
        FROM annotation_state ORDER BY entity_key,kind`).all() as Record<string, unknown>[];
    }
    return { revision: this.annotationRevision(), annotations: rows.map(mapAnnotationState) };
  }

  annotationState(entityKey: string, kind?: AnnotationKind): readonly AnnotationState[] {
    const rows = kind === undefined ? this.database.prepare(`SELECT entity_key AS entityKey,kind,value,revision,
      updated_at AS updatedAt,artifact_id AS artifactId,entity_kind AS entityKind,
      original_entity_id AS originalEntityId FROM annotation_state WHERE entity_key=? ORDER BY kind`).all(entityKey) :
      this.database.prepare(`SELECT entity_key AS entityKey,kind,value,revision,updated_at AS updatedAt,
        artifact_id AS artifactId,entity_kind AS entityKind,original_entity_id AS originalEntityId
        FROM annotation_state WHERE entity_key=? AND kind=?`).all(entityKey, kind);
    return (rows as Record<string, unknown>[]).map(mapAnnotationState);
  }

  annotationHistory(entityKey: string, limit = 100): readonly AnnotationRecord[] {
    return (this.database.prepare(`SELECT annotation_id AS annotationId,entity_key AS entityKey,kind,value,
      previous_value AS previousValue,revision,updated_at AS updatedAt,operation,
      undo_of_revision AS undoOfRevision,undo_of_annotation_id AS undoOfAnnotationId,
      artifact_id AS artifactId,entity_kind AS entityKind,original_entity_id AS originalEntityId
      FROM annotations WHERE entity_key=? ORDER BY revision DESC,updated_at DESC LIMIT ?`)
      .all(entityKey, boundedLimit(limit)) as Record<string, unknown>[]).map(mapAnnotationRecord);
  }

  setAnnotation(identity: AnnotationIdentity, kind: AnnotationKind, value: string | null): AnnotationRecord {
    const annotationId = `annotation:${randomUUID()}`; const updatedAt = new Date().toISOString();
    return this.transaction(() => {
      const previous = this.database.prepare("SELECT value FROM annotation_state WHERE entity_key=? AND kind=?")
        .get(identity.entityKey, kind) as { value: string } | undefined;
      const revision = this.nextAnnotationRevision(); const operation: AnnotationOperation = value === null ? "clear" : "set";
      this.database.prepare(`INSERT INTO annotations(annotation_id,entity_key,kind,value,revision,updated_at,
        operation,previous_value,undo_of_revision,undo_of_annotation_id,artifact_id,entity_kind,original_entity_id)
        VALUES(?,?,?,?,?,?,?,?,NULL,NULL,?,?,?)`).run(annotationId, identity.entityKey, kind, value ?? "", revision,
        updatedAt, operation, previous?.value ?? null, identity.artifactId, identity.entityKind, identity.originalEntityId);
      if (value === null) this.database.prepare("DELETE FROM annotation_state WHERE entity_key=? AND kind=?")
        .run(identity.entityKey, kind);
      else this.database.prepare(`INSERT INTO annotation_state(entity_key,kind,value,revision,updated_at,artifact_id,
        entity_kind,original_entity_id) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(entity_key,kind) DO UPDATE SET
        value=excluded.value,revision=excluded.revision,updated_at=excluded.updated_at,
        artifact_id=excluded.artifact_id,entity_kind=excluded.entity_kind,
        original_entity_id=excluded.original_entity_id`).run(identity.entityKey, kind, value, revision, updatedAt,
        identity.artifactId, identity.entityKind, identity.originalEntityId);
      this.refreshAnnotationSearch(identity.entityKey, kind, value);
      return { annotationId, ...identity, kind, operation, value, previousValue: previous?.value ?? null,
        revision, undoOfRevision: null, undoOfAnnotationId: null, updatedAt };
    });
  }

  undoAnnotation(entityKey?: string, kind?: AnnotationKind): AnnotationRecord | null {
    return this.transaction(() => {
      const filters = ["a.operation IN ('set','clear')", `NOT EXISTS (SELECT 1 FROM annotations u
        WHERE u.operation='undo' AND u.undo_of_annotation_id=a.annotation_id)`];
      const parameters: string[] = [];
      if (entityKey !== undefined) { filters.push("a.entity_key=?"); parameters.push(entityKey); }
      if (kind !== undefined) { filters.push("a.kind=?"); parameters.push(kind); }
      const target = this.database.prepare(`SELECT annotation_id AS annotationId,entity_key AS entityKey,kind,value,
        previous_value AS previousValue,revision,updated_at AS updatedAt,operation,
        undo_of_revision AS undoOfRevision,undo_of_annotation_id AS undoOfAnnotationId,
        artifact_id AS artifactId,entity_kind AS entityKind,original_entity_id AS originalEntityId
        FROM annotations a WHERE ${filters.join(" AND ")} ORDER BY a.revision DESC,a.updated_at DESC LIMIT 1`)
        .get(...parameters) as Record<string, unknown> | undefined;
      if (target === undefined) return null;
      const undone = mapAnnotationRecord(target); const annotationId = `annotation:${randomUUID()}`;
      const revision = this.nextAnnotationRevision(); const updatedAt = new Date().toISOString();
      const current = this.database.prepare("SELECT value FROM annotation_state WHERE entity_key=? AND kind=?")
        .get(undone.entityKey, undone.kind) as { value: string } | undefined;
      this.database.prepare(`INSERT INTO annotations(annotation_id,entity_key,kind,value,revision,updated_at,
        operation,previous_value,undo_of_revision,undo_of_annotation_id,artifact_id,entity_kind,original_entity_id)
        VALUES(?,?,?,?,?,?,'undo',?,?,?,?,?,?)`).run(annotationId, undone.entityKey, undone.kind,
        undone.previousValue ?? "", revision, updatedAt, current?.value ?? null, undone.revision, undone.annotationId,
        undone.artifactId, undone.entityKind, undone.originalEntityId);
      if (undone.previousValue === null) this.database.prepare(
        "DELETE FROM annotation_state WHERE entity_key=? AND kind=?").run(undone.entityKey, undone.kind);
      else this.database.prepare(`INSERT INTO annotation_state(entity_key,kind,value,revision,updated_at,artifact_id,
        entity_kind,original_entity_id) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(entity_key,kind) DO UPDATE SET
        value=excluded.value,revision=excluded.revision,updated_at=excluded.updated_at,
        artifact_id=excluded.artifact_id,entity_kind=excluded.entity_kind,
        original_entity_id=excluded.original_entity_id`).run(undone.entityKey, undone.kind, undone.previousValue,
        revision, updatedAt, undone.artifactId, undone.entityKind, undone.originalEntityId);
      this.refreshAnnotationSearch(undone.entityKey, undone.kind, undone.previousValue);
      return { annotationId, entityKey: undone.entityKey, kind: undone.kind, operation: "undo",
        value: undone.previousValue, previousValue: current?.value ?? null, revision,
        undoOfRevision: undone.revision, undoOfAnnotationId: undone.annotationId, updatedAt,
        artifactId: undone.artifactId, entityKind: undone.entityKind, originalEntityId: undone.originalEntityId };
    });
  }

  overlayEntitiesByName(value: string, artifactIds?: readonly string[]): readonly EntityQueryResult[] {
    const artifact = artifactFilter("s.artifact_id", artifactIds);
    const rows = this.database.prepare(`SELECT s.entity_key AS entityKey FROM annotation_state s
      WHERE s.kind='rename' AND s.value=? COLLATE NOCASE${artifact.sql} ORDER BY s.entity_key LIMIT 51`)
      .all(value, ...artifact.parameters) as { entityKey: string }[];
    const options = artifactIds === undefined ? {} : { artifactIds };
    return rows.flatMap((row) => { const entity = this.entity(row.entityKey, options); return entity === null ? [] : [entity]; });
  }

  renameConflict(entityKey: string, value: string): EntityQueryResult | null {
    const target = this.entity(entityKey); if (target === null) return null;
    const rows = this.database.prepare(`SELECT e.entity_key AS entityKey FROM entities e
      JOIN raw_snapshots r ON r.artifact_id=e.artifact_id AND r.status='complete'
      JOIN entity_facts f ON f.snapshot_id=r.snapshot_id AND f.entity_key=e.entity_key
      LEFT JOIN annotation_state a ON a.entity_key=e.entity_key AND a.kind='rename'
      WHERE e.entity_key<>? AND e.artifact_id=? AND
        ((? IS NOT NULL AND f.parent_key=?) OR (? IS NULL AND f.parent_key IS NULL AND f.source_path IS ?)) AND
        coalesce(a.value,f.display_name)=? COLLATE NOCASE AND ${latestSnapshotPredicate("r")}
      ORDER BY e.entity_key LIMIT 1`).all(entityKey, target.artifactId, target.parentKey, target.parentKey,
        target.parentKey, target.sourcePath, value) as { entityKey: string }[];
    const conflict = rows[0]; return conflict === undefined ? null : this.entity(conflict.entityKey);
  }

  /** Compact projects do not populate legacy entity_facts; check their actual structural parent. */
  baselineRenameConflict(entityKey: string, value: string): string | null {
    const row = this.database.prepare(`SELECT e.entity_key AS entityKey FROM baseline_entities t
      JOIN baselines b ON b.baseline_id=t.baseline_id AND b.structure_complete=1
      JOIN baseline_entities e ON e.baseline_id=t.baseline_id AND e.parent_id IS t.parent_id
      LEFT JOIN annotation_state a ON a.entity_key=e.entity_key AND a.kind='rename'
      WHERE t.entity_key=? AND e.entity_key<>t.entity_key AND e.kind=t.kind AND
        coalesce(a.value,e.display_name)=? COLLATE NOCASE ORDER BY b.baseline_id DESC,e.local_id LIMIT 1`)
      .get(entityKey, value) as { entityKey: string } | undefined;
    return row?.entityKey ?? null;
  }

  private nextAnnotationRevision(): number {
    const revision = this.annotationRevision() + 1;
    this.database.prepare(`INSERT INTO project_meta(key,value) VALUES('overlay_revision',?)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(String(revision));
    return revision;
  }

  registerObject(objectHash: string, kind: string, byteSize: number): void {
    this.database.prepare(`INSERT INTO objects(object_hash,kind,byte_size,created_at) VALUES(?,?,?,?)
      ON CONFLICT(object_hash) DO UPDATE SET kind=excluded.kind,byte_size=excluded.byte_size`)
      .run(objectHash, kind, byteSize, new Date().toISOString());
  }

  resetAnalysisRun(record: AnalysisRunIndexRecord): void {
    const now = new Date().toISOString();
    this.transaction(() => {
      this.database.prepare("DELETE FROM diagnostics WHERE run_key=?").run(record.runKey);
      this.database.prepare("DELETE FROM analysis_runs WHERE run_key=?").run(record.runKey);
      this.database.prepare(`INSERT INTO analysis_runs(run_key,artifact_id,backend_build_id,config_object,status,
        created_at,completed_at) VALUES(?,?,?,?,?,?,NULL)`).run(record.runKey, record.artifactId,
        record.backendBuildId, record.configObject, record.status, now);
    });
  }

  completeAnalysisRun(runKey: string): void {
    const changes = this.database.prepare(`UPDATE analysis_runs SET status='complete',completed_at=? WHERE run_key=?`)
      .run(new Date().toISOString(), runKey).changes;
    if (Number(changes) !== 1) throw new Error(`Analysis run is missing: ${runKey}`);
  }

  upsertFunctionResults(records: readonly FunctionResultIndexRecord[]): void {
    if (records.length === 0) return;
    const statement = this.database.prepare(`INSERT INTO function_results(run_key,function_key,result_object,execution,
      decode,semantics,structure,source_kind,completed_at) VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(run_key,function_key)
      DO UPDATE SET result_object=excluded.result_object,execution=excluded.execution,decode=excluded.decode,
      semantics=excluded.semantics,structure=excluded.structure,source_kind=excluded.source_kind,
      completed_at=excluded.completed_at`);
    const now = new Date().toISOString();
    this.transaction(() => { for (const record of records) statement.run(record.runKey, record.functionKey,
      record.resultObject, record.execution, record.decode, record.semantics, record.structure, record.sourceKind, now); });
  }

  upsertOriginSets(records: readonly OriginSetIndexRecord[]): void {
    if (records.length === 0) return;
    const statement = this.database.prepare(`INSERT INTO origin_sets(run_key,origin_set_id,function_key,precision,
      locations_json) VALUES(?,?,?,?,?) ON CONFLICT(run_key,origin_set_id) DO UPDATE SET
      function_key=excluded.function_key,precision=excluded.precision,locations_json=excluded.locations_json`);
    this.transaction(() => { for (const record of records) statement.run(record.runKey, record.originSetId,
      record.functionKey, record.precision, JSON.stringify({ instructionEntityKeys: record.instructionEntityKeys,
        pcRanges: record.pcRanges })); });
  }

  upsertPrintedSources(records: readonly PrintedSourceIndexRecord[]): void {
    if (records.length === 0) return;
    const statement = this.database.prepare(`INSERT INTO printed_sources(printed_key,run_key,source_path,byte_size,sha256)
      VALUES(?,?,?,?,?) ON CONFLICT(printed_key) DO UPDATE SET run_key=excluded.run_key,
      source_path=excluded.source_path,byte_size=excluded.byte_size,sha256=excluded.sha256`);
    this.transaction(() => { for (const record of records) statement.run(record.printedKey, record.runKey,
      record.sourcePath, record.byteSize, record.sha256); });
  }

  upsertGeneratedRanges(records: readonly GeneratedRangeIndexRecord[]): void {
    if (records.length === 0) return;
    const statement = this.database.prepare(`INSERT INTO generated_ranges(printed_key,generated_start,generated_end,
      function_key,ast_node_id,origin_set_id,view,run_key) VALUES(?,?,?,?,?,?,?,?)
      ON CONFLICT(printed_key,generated_start,generated_end,origin_set_id) DO UPDATE SET
      function_key=excluded.function_key,ast_node_id=excluded.ast_node_id,view=excluded.view,run_key=excluded.run_key`);
    this.transaction(() => { for (const record of records) statement.run(record.printedKey, record.generatedStart,
      record.generatedEnd, record.functionKey, record.astNodeId, record.originSetId, record.view, record.runKey); });
  }

  upsertSourceMappingPack(record: SourceMappingPackIndexRecord): void {
    if (!Number.isSafeInteger(record.compressedByteSize) || record.compressedByteSize < 0 ||
        !Number.isSafeInteger(record.uncompressedByteSize) || record.uncompressedByteSize < 0 ||
        !Number.isSafeInteger(record.originSetCount) || record.originSetCount < 0 ||
        !Number.isSafeInteger(record.generatedRangeCount) || record.generatedRangeCount < 0 ||
        !Number.isSafeInteger(record.rangeOriginRelationCount) || record.rangeOriginRelationCount < 0)
      throw new Error("Source mapping pack counts must be non-negative safe integers");
    containedPath(dirname(this.path), record.packPath);
    this.transaction(() => {
      this.database.prepare(`INSERT INTO source_mapping_packs(run_key,printed_key,pack_path,pack_sha256,codec,
        compressed_byte_size,uncompressed_byte_size,origin_set_count,generated_range_count,range_origin_relation_count)
        VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(run_key,printed_key) DO UPDATE SET
        pack_path=excluded.pack_path,pack_sha256=excluded.pack_sha256,codec=excluded.codec,
        compressed_byte_size=excluded.compressed_byte_size,uncompressed_byte_size=excluded.uncompressed_byte_size,
        origin_set_count=excluded.origin_set_count,generated_range_count=excluded.generated_range_count,
        range_origin_relation_count=excluded.range_origin_relation_count`).run(record.runKey, record.printedKey,
        record.packPath, record.packSha256, record.codec, record.compressedByteSize, record.uncompressedByteSize,
        record.originSetCount, record.generatedRangeCount, record.rangeOriginRelationCount);
      this.database.prepare("DELETE FROM source_mapping_functions WHERE run_key=? AND printed_key=?")
        .run(record.runKey, record.printedKey);
      const insert = this.database.prepare(`INSERT INTO source_mapping_functions(run_key,function_key,printed_key)
        VALUES(?,?,?)`);
      for (const functionKey of new Set(record.functionKeys)) insert.run(record.runKey, functionKey, record.printedKey);
    });
    this.mappingPackCache.delete(record.packSha256);
  }

  generatedAt(runKey: string, printedKey: string, offset: number, limit = 200): readonly SourceOriginQueryResult[] {
    if (!Number.isSafeInteger(offset) || offset < 0) throw new Error("Generated offset must be a non-negative integer");
    const packed = this.database.prepare(`SELECT p.run_key AS runKey,p.printed_key AS printedKey,p.pack_path AS packPath,
      p.pack_sha256 AS packSha256,p.compressed_byte_size AS compressedByteSize,
      p.uncompressed_byte_size AS uncompressedByteSize,p.origin_set_count AS originSetCount,
      p.generated_range_count AS generatedRangeCount,s.source_path AS sourcePath
      FROM source_mapping_packs p JOIN printed_sources s ON s.printed_key=p.printed_key AND s.run_key=p.run_key
      JOIN analysis_runs a ON a.run_key=p.run_key AND a.status='complete'
      WHERE p.run_key=? AND p.printed_key=?`).get(runKey, printedKey) as MappingPackRow | undefined;
    if (packed !== undefined) {
      const pack = this.loadMappingPack(packed);
      return expandPackedMappings(pack, packed, (range) =>
        range.generatedStart <= offset && range.generatedEnd > offset)
        .sort(compareSourceMappings).slice(0, boundedLimit(limit));
    }
    const rows = this.database.prepare(`SELECT g.printed_key AS printedKey,g.run_key AS runKey,
      g.generated_start AS generatedStart,g.generated_end AS generatedEnd,g.function_key AS functionKey,
      g.ast_node_id AS astNodeId,g.origin_set_id AS originSetId,g.view,s.source_path AS sourcePath,
      o.precision,o.locations_json AS locationsJson FROM generated_ranges g
      JOIN printed_sources s ON s.printed_key=g.printed_key AND s.run_key=g.run_key
      JOIN origin_sets o ON o.run_key=g.run_key AND o.origin_set_id=g.origin_set_id
      JOIN analysis_runs a ON a.run_key=g.run_key AND a.status='complete'
      WHERE g.run_key=? AND g.printed_key=? AND g.generated_start<=? AND g.generated_end>?
      ORDER BY (g.generated_end-g.generated_start),CASE o.precision WHEN 'instruction_exact' THEN 0
        WHEN 'region' THEN 1 WHEN 'function' THEN 2 ELSE 3 END,g.generated_start LIMIT ?`)
      .all(runKey, printedKey, offset, offset, boundedLimit(limit)) as Record<string, unknown>[];
    return rows.map(mapSourceOrigin);
  }

  generatedForPc(runKey: string, functionKey: string, pc: string, limit = 200): readonly SourceOriginQueryResult[] {
    const target = parseUnsignedPc(pc);
    const packedRows = this.database.prepare(`SELECT p.run_key AS runKey,p.printed_key AS printedKey,
      p.pack_path AS packPath,p.pack_sha256 AS packSha256,p.compressed_byte_size AS compressedByteSize,
      p.uncompressed_byte_size AS uncompressedByteSize,p.origin_set_count AS originSetCount,
      p.generated_range_count AS generatedRangeCount,s.source_path AS sourcePath
      FROM source_mapping_functions f
      JOIN source_mapping_packs p ON p.run_key=f.run_key AND p.printed_key=f.printed_key
      JOIN printed_sources s ON s.printed_key=p.printed_key AND s.run_key=p.run_key
      JOIN analysis_runs a ON a.run_key=p.run_key AND a.status='complete'
      WHERE f.run_key=? AND f.function_key=? ORDER BY p.printed_key`).all(runKey, functionKey) as unknown as MappingPackRow[];
    if (packedRows.length > 0) {
      const results = packedRows.flatMap((row) => expandPackedMappings(this.loadMappingPack(row), row, (range, origin) =>
        range.functionKey === functionKey && origin.pcRanges.some((item) =>
          parseUnsignedPc(item.startPc) <= target && target < parseUnsignedPc(item.endPcExclusive))));
      return results.sort(compareSourceMappings).slice(0, boundedLimit(limit));
    }
    const rows = this.database.prepare(`SELECT g.printed_key AS printedKey,g.run_key AS runKey,
      g.generated_start AS generatedStart,g.generated_end AS generatedEnd,g.function_key AS functionKey,
      g.ast_node_id AS astNodeId,g.origin_set_id AS originSetId,g.view,s.source_path AS sourcePath,
      o.precision,o.locations_json AS locationsJson FROM generated_ranges g
      JOIN printed_sources s ON s.printed_key=g.printed_key AND s.run_key=g.run_key
      JOIN origin_sets o ON o.run_key=g.run_key AND o.origin_set_id=g.origin_set_id
      JOIN analysis_runs a ON a.run_key=g.run_key AND a.status='complete'
      WHERE g.run_key=? AND g.function_key=? ORDER BY g.generated_start,g.generated_end`)
      .all(runKey, functionKey) as Record<string, unknown>[];
    return rows.map(mapSourceOrigin).filter((row) => row.pcRanges.some((range) =>
      parseUnsignedPc(range.startPc) <= target && target < parseUnsignedPc(range.endPcExclusive))).slice(0, boundedLimit(limit));
  }

  analysisCounts(runKey: string): AnalysisIndexCounts {
    const count = (table: string) => Number((this.database.prepare(`SELECT count(*) AS value FROM ${table}
      WHERE run_key=?`).get(runKey) as { value: number }).value);
    const packed = this.database.prepare(`SELECT count(*) AS packs,coalesce(sum(origin_set_count),0) AS origins,
      coalesce(sum(generated_range_count),0) AS ranges,coalesce(sum(range_origin_relation_count),0) AS relations,
      coalesce(sum(compressed_byte_size),0) AS compressed,coalesce(sum(uncompressed_byte_size),0) AS uncompressed
      FROM source_mapping_packs WHERE run_key=?`).get(runKey) as Record<string, number>;
    const mappingPacks = Number(packed.packs);
    if (mappingPacks > 0) return { functions: count("function_results"), sources: count("printed_sources"),
      originSets: Number(packed.origins), generatedRanges: Number(packed.relations),
      compactRanges: Number(packed.ranges), mappingPacks, compressedBytes: Number(packed.compressed),
      uncompressedBytes: Number(packed.uncompressed), mappingStorage: "packed" };
    const originSets = count("origin_sets"); const generatedRanges = count("generated_ranges");
    return { functions: count("function_results"), sources: count("printed_sources"), originSets, generatedRanges,
      compactRanges: generatedRanges, mappingPacks: 0, compressedBytes: 0, uncompressedBytes: 0,
      mappingStorage: originSets > 0 || generatedRanges > 0 ? "expanded" : "none" };
  }

  private loadMappingPack(row: MappingPackRow): DecodedSourceMappingPack {
    const cached = this.mappingPackCache.get(row.packSha256);
    if (cached !== undefined) {
      this.mappingPackCache.delete(row.packSha256); this.mappingPackCache.set(row.packSha256, cached); return cached;
    }
    const path = containedPath(dirname(this.path), row.packPath); const info = lstatSync(path);
    if (!info.isFile() || info.isSymbolicLink()) throw new Error(`Source mapping pack is not a regular file: ${row.packPath}`);
    const bytes = readFileSync(path);
    if (bytes.length !== row.compressedByteSize) throw new Error(`Source mapping pack size differs: ${row.packPath}`);
    const actualHash = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
    if (actualHash !== row.packSha256) throw new Error(`Source mapping pack hash differs: ${row.packPath}`);
    const pack = decodeSourceMappingPack(bytes);
    if (pack.origins.length !== row.originSetCount || pack.ranges.length !== row.generatedRangeCount)
      throw new Error(`Source mapping pack counts differ: ${row.packPath}`);
    this.mappingPackCache.set(row.packSha256, pack);
    while (this.mappingPackCache.size > 8) this.mappingPackCache.delete(this.mappingPackCache.keys().next().value!);
    return pack;
  }

  createJob(input: { readonly jobId: string; readonly kind: string; readonly priority: number;
    readonly request: Readonly<Record<string, unknown>>; readonly items: readonly {
      readonly itemKey: string; readonly request: Readonly<Record<string, unknown>> }[] }): JobRecord {
    if (input.items.length === 0) throw new Error("A job must contain at least one item");
    const now = new Date().toISOString();
    this.transaction(() => {
      this.database.prepare(`INSERT INTO jobs(job_id,kind,state,progress,request_object,result_key,created_at,updated_at,priority)
        VALUES(?,?,'queued',0,?,NULL,?,?,?)`).run(input.jobId, input.kind, JSON.stringify(input.request), now, now, input.priority);
      const statement = this.database.prepare(`INSERT INTO job_items(job_id,item_key,attempt_id,state,progress,result_key,
        error_json,request_json,attempt_count) VALUES(?,?,NULL,'queued',0,NULL,NULL,?,0)`);
      for (const item of input.items) statement.run(input.jobId, item.itemKey, JSON.stringify(item.request));
    });
    return this.job(input.jobId)!;
  }

  job(jobId: string): JobRecord | null {
    const row = this.database.prepare(`SELECT job_id,kind,state,progress,request_object,result_key,priority,created_at,updated_at
      FROM jobs WHERE job_id=?`).get(jobId) as Record<string, unknown> | undefined;
    return row === undefined ? null : mapJob(row);
  }

  jobs(states?: readonly JobState[]): readonly JobRecord[] {
    if (states === undefined || states.length === 0) {
      return (this.database.prepare(`SELECT job_id,kind,state,progress,request_object,result_key,priority,created_at,updated_at
        FROM jobs ORDER BY priority DESC,created_at`).all() as Record<string, unknown>[]).map(mapJob);
    }
    const placeholders = states.map(() => "?").join(",");
    return (this.database.prepare(`SELECT job_id,kind,state,progress,request_object,result_key,priority,created_at,updated_at
      FROM jobs WHERE state IN (${placeholders}) ORDER BY priority DESC,created_at`).all(...states) as Record<string, unknown>[]).map(mapJob);
  }

  jobItems(jobId: string): readonly JobItemRecord[] {
    return (this.database.prepare(`SELECT job_id,item_key,attempt_id,attempt_count,state,progress,request_json,result_key,error_json
      FROM job_items WHERE job_id=? ORDER BY item_key`).all(jobId) as Record<string, unknown>[]).map(mapJobItem);
  }

  jobAttempts(jobId: string): readonly JobAttemptRecord[] {
    return (this.database.prepare(`SELECT attempt_id,job_id,item_key,worker_pid,state,started_at,finished_at,
      peak_rss_bytes,error_json FROM job_attempts WHERE job_id=? ORDER BY started_at`).all(jobId) as Record<string, unknown>[])
      .map(mapJobAttempt);
  }

  setJobState(jobId: string, state: JobState): void {
    const changes = this.database.prepare("UPDATE jobs SET state=?,updated_at=? WHERE job_id=?")
      .run(state, new Date().toISOString(), jobId).changes;
    if (Number(changes) !== 1) throw new Error(`Job is missing: ${jobId}`);
  }

  startJobItem(jobId: string, itemKey: string, attemptId: string, workerPid: number | null): JobItemRecord {
    const now = new Date().toISOString();
    this.transaction(() => {
      const item = this.database.prepare("SELECT state FROM job_items WHERE job_id=? AND item_key=?")
        .get(jobId, itemKey) as { state: JobItemState } | undefined;
      if (item === undefined || !["queued", "interrupted"].includes(item.state)) {
        throw new Error(`Job item is not runnable: ${jobId}/${itemKey}`);
      }
      this.database.prepare(`UPDATE job_items SET state='running',attempt_id=?,attempt_count=attempt_count+1,
        progress=0,error_json=NULL WHERE job_id=? AND item_key=?`).run(attemptId, jobId, itemKey);
      this.database.prepare(`INSERT INTO job_attempts(attempt_id,job_id,item_key,worker_pid,state,started_at,
        finished_at,peak_rss_bytes,error_json) VALUES(?,?,?,?,'running',?,NULL,0,NULL)`)
        .run(attemptId, jobId, itemKey, workerPid, now);
      this.database.prepare("UPDATE jobs SET state='running',updated_at=? WHERE job_id=?").run(now, jobId);
    });
    return this.jobItems(jobId).find((item) => item.itemKey === itemKey)!;
  }

  updateAttemptRss(attemptId: string, rssBytes: number): void {
    this.database.prepare(`UPDATE job_attempts SET peak_rss_bytes=max(peak_rss_bytes,?)
      WHERE attempt_id=? AND state='running'`).run(rssBytes, attemptId);
  }

  finishJobItem(input: { readonly jobId: string; readonly itemKey: string; readonly attemptId: string;
    readonly state: Exclude<JobItemState, "queued" | "running" | "interrupted">;
    readonly resultKey?: string; readonly error?: Readonly<Record<string, unknown>> }): boolean {
    const now = new Date().toISOString();
    let accepted = false;
    this.transaction(() => {
      const result = this.database.prepare(`UPDATE job_items SET state=?,progress=?,result_key=?,error_json=?
        WHERE job_id=? AND item_key=? AND attempt_id=? AND state='running'`).run(input.state,
        input.state === "completed" ? 1 : 0, input.resultKey ?? null,
        input.error === undefined ? null : JSON.stringify(input.error), input.jobId, input.itemKey, input.attemptId);
      accepted = Number(result.changes) === 1;
      if (!accepted) return;
      this.database.prepare(`UPDATE job_attempts SET state=?,finished_at=?,error_json=? WHERE attempt_id=?`)
        .run(input.state, now, input.error === undefined ? null : JSON.stringify(input.error), input.attemptId);
      this.refreshJobProgress(input.jobId, now);
    });
    return accepted;
  }

  requeueJobItem(jobId: string, itemKey: string, attemptId: string,
                 error: Readonly<Record<string, unknown>>): boolean {
    const now = new Date().toISOString();
    let accepted = false;
    this.transaction(() => {
      const result = this.database.prepare(`UPDATE job_items SET state='queued',attempt_id=NULL,progress=0,error_json=?
        WHERE job_id=? AND item_key=? AND attempt_id=? AND state='running'`)
        .run(JSON.stringify(error), jobId, itemKey, attemptId);
      accepted = Number(result.changes) === 1;
      if (!accepted) return;
      this.database.prepare(`UPDATE job_attempts SET state='failed',finished_at=?,error_json=? WHERE attempt_id=?`)
        .run(now, JSON.stringify(error), attemptId);
      this.refreshJobProgress(jobId, now);
    });
    return accepted;
  }

  interruptJobItem(jobId: string, itemKey: string, attemptId: string,
                   error: Readonly<Record<string, unknown>>): boolean {
    const now = new Date().toISOString();
    let accepted = false;
    this.transaction(() => {
      const result = this.database.prepare(`UPDATE job_items SET state='interrupted',attempt_id=NULL,progress=0,error_json=?
        WHERE job_id=? AND item_key=? AND attempt_id=? AND state='running'`)
        .run(JSON.stringify(error), jobId, itemKey, attemptId);
      accepted = Number(result.changes) === 1;
      if (!accepted) return;
      this.database.prepare(`UPDATE job_attempts SET state='interrupted',finished_at=?,error_json=? WHERE attempt_id=?`)
        .run(now, JSON.stringify(error), attemptId);
      this.database.prepare("UPDATE jobs SET state='interrupted',updated_at=? WHERE job_id=?").run(now, jobId);
    });
    return accepted;
  }

  cancelQueuedJobItems(jobId: string): void {
    const now = new Date().toISOString();
    this.transaction(() => {
      this.database.prepare(`UPDATE job_items SET state='cancelled',progress=0,error_json=?
        WHERE job_id=? AND state IN ('queued','interrupted')`).run(JSON.stringify({ code: "JOB_CANCELLED" }), jobId);
      this.refreshJobProgress(jobId, now);
    });
  }

  recoverInterruptedJobs(): readonly string[] {
    const now = new Date().toISOString();
    const jobIds = (this.database.prepare(`SELECT job_id AS jobId FROM jobs
      WHERE state IN ('running','cancelling','interrupted')`).all() as { jobId: string }[]).map((item) => item.jobId);
    this.transaction(() => {
      this.database.prepare(`UPDATE job_attempts SET state='interrupted',finished_at=?,error_json=? WHERE state='running'`)
        .run(now, JSON.stringify({ code: "SUPERVISOR_RESTART" }));
      this.database.prepare(`UPDATE job_items SET state='queued',attempt_id=NULL,progress=0,error_json=?
        WHERE state IN ('running','interrupted')`).run(JSON.stringify({ code: "SUPERVISOR_RESTART" }));
      this.database.prepare(`UPDATE jobs SET state='queued',updated_at=? WHERE state IN ('running','cancelling','interrupted')`).run(now);
    });
    return jobIds;
  }

  private refreshJobProgress(jobId: string, now: string): void {
    const rows = this.database.prepare(`SELECT state,count(*) AS count FROM job_items WHERE job_id=? GROUP BY state`)
      .all(jobId) as { state: JobItemState; count: number }[];
    const counts = new Map(rows.map((row) => [row.state, Number(row.count)]));
    const total = rows.reduce((sum, row) => sum + Number(row.count), 0);
    const completed = Number(counts.get("completed") ?? 0);
    const terminal = completed + Number(counts.get("failed") ?? 0) + Number(counts.get("cancelled") ?? 0) +
      Number(counts.get("timed_out") ?? 0);
    const current = this.job(jobId);
    let state: JobState = current?.state ?? "running";
    if (terminal === total) {
      state = completed === total ? "completed" : completed === 0 && Number(counts.get("cancelled") ?? 0) === total
        ? "cancelled" : "completed";
    }
    this.database.prepare("UPDATE jobs SET state=?,progress=?,updated_at=? WHERE job_id=?")
      .run(state, total === 0 ? 0 : terminal / total, now, jobId);
  }

  upsertArtifact(record: ArtifactIndexRecord): void {
    this.transaction(() => {
      this.database.prepare(`INSERT INTO objects(object_hash,kind,byte_size,created_at) VALUES(?,?,?,?)
        ON CONFLICT(object_hash) DO UPDATE SET byte_size=excluded.byte_size`).run(
        record.objectHash, "input", record.byteSize, new Date().toISOString());
      this.database.prepare(`INSERT INTO artifacts(artifact_id,byte_size,object_hash,media_kind) VALUES(?,?,?,?)
        ON CONFLICT(artifact_id) DO UPDATE SET byte_size=excluded.byte_size,
          object_hash=excluded.object_hash,media_kind=excluded.media_kind`).run(
        record.artifactId, record.byteSize, record.objectHash, record.mediaKind);
    });
  }

  upsertOccurrence(record: { readonly occurrenceId: string; readonly parentId: string | null;
    readonly artifactId: string; readonly entryOrdinal: number | null; readonly rawPath: string;
    readonly importedAt: string }): void {
    this.database.prepare(`INSERT INTO occurrences(occurrence_id,parent_id,artifact_id,entry_ordinal,raw_path,imported_at)
      VALUES(?,?,?,?,?,?) ON CONFLICT(occurrence_id) DO UPDATE SET parent_id=excluded.parent_id,
      artifact_id=excluded.artifact_id,entry_ordinal=excluded.entry_ordinal,raw_path=excluded.raw_path,
      imported_at=excluded.imported_at`).run(record.occurrenceId, record.parentId, record.artifactId,
      record.entryOrdinal, record.rawPath, record.importedAt);
  }

  resetRawSnapshot(record: RawSnapshotIndexRecord): void {
    this.transaction(() => {
      this.database.prepare("DELETE FROM diagnostics WHERE revision_key=?").run(record.snapshotId);
      this.database.prepare("DELETE FROM search_documents WHERE revision_key=?").run(record.snapshotId);
      this.database.prepare("DELETE FROM raw_snapshots WHERE snapshot_id=?").run(record.snapshotId);
      this.database.prepare(`INSERT INTO raw_snapshots(snapshot_id,artifact_id,parser_build_id,profile_id,
        schema_version,manifest_object,status,indexed_at) VALUES(?,?,?,?,?,?,?,?)`).run(
        record.snapshotId, record.artifactId, record.parserBuildId, record.profileId,
        record.schemaVersion, record.manifestObject, "indexing", new Date().toISOString());
    });
  }

  completeRawSnapshot(snapshotId: string): void {
    this.transaction(() => {
      this.database.prepare("DELETE FROM search_documents WHERE revision_key=?").run(snapshotId);
      this.database.prepare(`INSERT INTO search_documents(revision_key,document_key,kind,entity_key,text,source_path)
        SELECT revision_key,document_key,kind,entity_key,text,source_path FROM search_records WHERE revision_key=?`).run(snapshotId);
      const result = this.database.prepare("UPDATE raw_snapshots SET status='complete',indexed_at=? WHERE snapshot_id=?")
        .run(new Date().toISOString(), snapshotId);
      if (Number(result.changes) !== 1) throw new Error(`Raw snapshot is not registered: ${snapshotId}`);
    });
  }

  failRawSnapshot(snapshotId: string): void {
    this.database.prepare("UPDATE raw_snapshots SET status='failed',indexed_at=? WHERE snapshot_id=?")
      .run(new Date().toISOString(), snapshotId);
  }

  resumeRawSnapshot(snapshotId: string): void {
    const result = this.database.prepare("UPDATE raw_snapshots SET status='indexing',indexed_at=? WHERE snapshot_id=?")
      .run(new Date().toISOString(), snapshotId);
    if (Number(result.changes) !== 1) throw new Error(`Raw snapshot is not registered: ${snapshotId}`);
  }

  rawSnapshotStatus(snapshotId: string): "indexing" | "complete" | "failed" | null {
    const row = this.database.prepare("SELECT status FROM raw_snapshots WHERE snapshot_id=?").get(snapshotId) as
      { status: "indexing" | "complete" | "failed" } | undefined;
    return row?.status ?? null;
  }

  indexProgress(snapshotId: string, stage: string): number {
    const row = this.database.prepare("SELECT position FROM index_progress WHERE revision_key=? AND stage=?")
      .get(snapshotId, stage) as { position: number } | undefined;
    return row?.position ?? 0;
  }

  setIndexProgress(snapshotId: string, stage: string, position: number): void {
    this.database.prepare(`INSERT INTO index_progress(revision_key,stage,position,updated_at) VALUES(?,?,?,?)
      ON CONFLICT(revision_key,stage) DO UPDATE SET position=excluded.position,updated_at=excluded.updated_at`)
      .run(snapshotId, stage, position, new Date().toISOString());
  }

  upsertEntities(records: readonly EntityIndexRecord[]): void {
    if (records.length === 0) return;
    const entity = this.database.prepare(`INSERT INTO entities(entity_key,artifact_id,raw_kind,original_entity_id)
      VALUES(?,?,?,?) ON CONFLICT(entity_key) DO UPDATE SET artifact_id=excluded.artifact_id,
      raw_kind=excluded.raw_kind,original_entity_id=excluded.original_entity_id`);
    const fact = this.database.prepare(`INSERT INTO entity_facts(snapshot_id,entity_key,parent_key,display_name,
      source_path,code_size,has_body,status) VALUES(?,?,?,?,?,?,?,?)
      ON CONFLICT(snapshot_id,entity_key) DO UPDATE SET parent_key=excluded.parent_key,
      display_name=excluded.display_name,source_path=excluded.source_path,code_size=excluded.code_size,
      has_body=excluded.has_body,status=excluded.status`);
    const search = this.database.prepare(`INSERT INTO search_records(revision_key,document_key,kind,entity_key,text,source_path)
      VALUES(?,?,?,?,?,?) ON CONFLICT(revision_key,document_key) DO UPDATE SET text=excluded.text,
      source_path=excluded.source_path,kind=excluded.kind,entity_key=excluded.entity_key`);
    this.transaction(() => {
      for (const record of records) {
        entity.run(record.entityKey, record.artifactId, record.kind, record.originalEntityId);
        fact.run(record.snapshotId, record.entityKey, record.parentKey, record.displayName, record.sourcePath,
          record.codeSize, record.hasBody ? 1 : 0, record.status);
        if (record.displayName !== null) {
          const documentKey = `entity:${record.entityKey}`;
          search.run(record.snapshotId, documentKey, record.kind, record.entityKey, record.displayName, record.sourcePath);
        }
        const overlays = this.annotationState(record.entityKey);
        for (const overlay of overlays) search.run(record.snapshotId,
          `overlay:${overlay.kind}:${record.entityKey}`, `annotation-${overlay.kind}`, record.entityKey,
          overlay.value, record.sourcePath);
      }
    });
  }

  ensureEntities(records: readonly EntityIdentityRecord[]): void {
    if (records.length === 0) return;
    const statement = this.database.prepare(`INSERT INTO entities(entity_key,artifact_id,raw_kind,original_entity_id)
      VALUES(?,?,?,?) ON CONFLICT(entity_key) DO NOTHING`);
    this.transaction(() => {
      for (const record of records) statement.run(record.entityKey, record.artifactId, record.kind, record.originalEntityId);
    });
  }

  updateEntitySources(records: readonly { readonly snapshotId: string; readonly entityKey: string;
    readonly sourcePath: string | null }[]): void {
    if (records.length === 0) return;
    const fact = this.database.prepare("UPDATE entity_facts SET source_path=? WHERE snapshot_id=? AND entity_key=?");
    const search = this.database.prepare("UPDATE search_records SET source_path=? WHERE revision_key=? AND document_key=?");
    this.transaction(() => {
      for (const record of records) {
        const result = fact.run(record.sourcePath, record.snapshotId, record.entityKey);
        if (Number(result.changes) !== 1) throw new Error(`Entity fact is missing: ${record.entityKey}`);
        search.run(record.sourcePath, record.snapshotId, `entity:${record.entityKey}`);
      }
    });
  }

  upsertStrings(records: readonly StringIndexRecord[]): void {
    if (records.length === 0) return;
    const entity = this.database.prepare(`INSERT INTO entities(entity_key,artifact_id,raw_kind,original_entity_id)
      VALUES(?,?,'string',?) ON CONFLICT(entity_key) DO NOTHING`);
    const string = this.database.prepare(`INSERT INTO strings(snapshot_id,string_key,artifact_id,original_entity_id,
      display_text,decode_status) VALUES(?,?,?,?,?,?) ON CONFLICT(snapshot_id,string_key) DO UPDATE SET
      display_text=excluded.display_text,decode_status=excluded.decode_status`);
    const search = this.database.prepare(`INSERT INTO search_records(revision_key,document_key,kind,entity_key,text,source_path)
      VALUES(?,?,'string',?,?,NULL) ON CONFLICT(revision_key,document_key) DO UPDATE SET text=excluded.text`);
    this.transaction(() => {
      for (const record of records) {
        entity.run(record.stringKey, record.artifactId, record.originalEntityId);
        string.run(record.snapshotId, record.stringKey, record.artifactId, record.originalEntityId,
          record.displayText, record.decodeStatus);
        const documentKey = `string:${record.stringKey}`;
        search.run(record.snapshotId, documentKey, record.stringKey, record.displayText);
      }
    });
  }

  upsertReferences(records: readonly ReferenceIndexRecord[]): void {
    if (records.length === 0) return;
    const statement = this.database.prepare(`INSERT INTO references_graph(reference_id,revision_key,source_key,site_id,
      target_key,target_text,relation,certainty,pc,evidence_json) VALUES(?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(reference_id) DO UPDATE SET target_key=excluded.target_key,target_text=excluded.target_text,
      relation=excluded.relation,certainty=excluded.certainty,evidence_json=excluded.evidence_json`);
    this.transaction(() => {
      for (const record of records) statement.run(record.referenceId, record.revisionKey, record.sourceKey,
        record.siteId, record.targetKey, record.targetText, record.relation, record.certainty, record.pc,
        JSON.stringify(record.evidence));
    });
  }

  addDiagnostic(input: { readonly diagnosticId: string; readonly revisionKey?: string; readonly runKey?: string;
    readonly artifactId?: string; readonly functionKey?: string; readonly stage: string; readonly severity: string;
    readonly code: string; readonly detail: unknown }): void {
    this.database.prepare(`INSERT INTO diagnostics(diagnostic_id,revision_key,run_key,artifact_id,function_key,stage,
      severity,code,detail_json) VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(diagnostic_id) DO UPDATE SET
      severity=excluded.severity,detail_json=excluded.detail_json`).run(input.diagnosticId, input.revisionKey ?? null,
      input.runKey ?? null, input.artifactId ?? null, input.functionKey ?? null, input.stage, input.severity,
      input.code, JSON.stringify(input.detail));
  }

  diagnostics(options: DiagnosticQueryOptions = {}): readonly DiagnosticQueryResult[] {
    const filter = diagnosticFilter(options);
    const rows = this.database.prepare(`SELECT d.diagnostic_id AS diagnosticId,d.revision_key AS revisionKey,
      d.run_key AS runKey,d.artifact_id AS artifactId,d.function_key AS functionKey,d.stage,d.severity,d.code,
      d.detail_json AS detailJson,
      (SELECT coalesce(a.value,f.display_name) FROM entity_facts f
        JOIN raw_snapshots r ON r.snapshot_id=f.snapshot_id
        LEFT JOIN annotation_state a ON a.entity_key=f.entity_key AND a.kind='rename'
        WHERE f.entity_key=d.function_key AND r.status='complete' AND ${latestSnapshotPredicate("r")}
        ORDER BY r.indexed_at DESC LIMIT 1) AS functionName,
      (SELECT f.source_path FROM entity_facts f JOIN raw_snapshots r ON r.snapshot_id=f.snapshot_id
        WHERE f.entity_key=d.function_key AND r.status='complete' AND ${latestSnapshotPredicate("r")}
        ORDER BY r.indexed_at DESC LIMIT 1) AS sourcePath
      FROM diagnostics d WHERE ${filter.sql} AND d.diagnostic_id>?
      ORDER BY d.diagnostic_id LIMIT ?`).all(...filter.parameters, options.cursor ?? "",
        boundedLimit(options.limit)) as unknown as Record<string, unknown>[];
    return rows.map(mapDiagnosticQuery);
  }

  diagnosticCount(options: Omit<DiagnosticQueryOptions, "cursor" | "limit"> = {}): number {
    const filter = diagnosticFilter(options);
    return Number((this.database.prepare(`SELECT count(*) AS value FROM diagnostics d WHERE ${filter.sql}`)
      .get(...filter.parameters) as { value: number }).value);
  }

  diagnosticRevision(options: EntityQueryOptions = {}): string {
    const artifact = artifactFilter("d.artifact_id", options.artifactIds);
    const rows = this.database.prepare(`SELECT d.diagnostic_id AS diagnosticId,d.severity,d.code,d.detail_json AS detailJson
      FROM diagnostics d WHERE 1=1${artifact.sql} ORDER BY d.diagnostic_id`)
      .all(...artifact.parameters) as unknown as { diagnosticId: string; severity: string; code: string; detailJson: string }[];
    const runArtifact = artifactFilter("a.artifact_id", options.artifactIds);
    const runs = this.database.prepare(`SELECT a.run_key AS runKey,a.status,a.completed_at AS completedAt
      FROM analysis_runs a WHERE 1=1${runArtifact.sql}
      ORDER BY a.run_key`).all(...runArtifact.parameters) as unknown as
      { runKey: string; status: string; completedAt: string | null }[];
    const snapshotArtifact = artifactFilter("r.artifact_id", options.artifactIds);
    const snapshots = this.database.prepare(`SELECT r.snapshot_id AS snapshotId,r.status,r.indexed_at AS indexedAt
      FROM raw_snapshots r WHERE 1=1${snapshotArtifact.sql} ORDER BY r.snapshot_id`)
      .all(...snapshotArtifact.parameters) as unknown as { snapshotId: string; status: string; indexedAt: string }[];
    const digest = createHash("sha256");
    for (const row of rows) digest.update(row.diagnosticId).update("\0").update(row.severity).update("\0")
      .update(row.code).update("\0").update(row.detailJson).update("\0");
    for (const run of runs) digest.update(run.runKey).update("\0").update(run.status).update("\0")
      .update(run.completedAt ?? "").update("\0");
    for (const snapshot of snapshots) digest.update(snapshot.snapshotId).update("\0").update(snapshot.status)
      .update("\0").update(snapshot.indexedAt).update("\0");
    digest.update("overlay\0").update(String(this.annotationRevision()));
    return `sha256:${digest.digest("hex")}`;
  }

  analysisRuns(options: AnalysisRunQueryOptions = {}): readonly AnalysisRunQueryResult[] {
    const artifact = artifactFilter("a.artifact_id", options.artifactIds);
    const status = options.status === undefined ? { sql: "", parameters: [] as string[] } :
      { sql: " AND a.status=?", parameters: [options.status] };
    return this.database.prepare(`SELECT a.run_key AS runKey,a.artifact_id AS artifactId,
      a.backend_build_id AS backendBuildId,a.config_object AS configObject,a.status,
      a.created_at AS createdAt,a.completed_at AS completedAt,
      (SELECT count(*) FROM function_results f WHERE f.run_key=a.run_key) AS functions,
      (SELECT count(*) FROM printed_sources p WHERE p.run_key=a.run_key) AS sources,
      (SELECT count(*) FROM diagnostics d WHERE d.run_key=a.run_key) AS diagnostics
      FROM analysis_runs a WHERE 1=1${status.sql}${artifact.sql}
      ORDER BY a.created_at DESC,a.run_key DESC LIMIT ?`).all(...status.parameters, ...artifact.parameters,
        boundedLimit(options.limit)) as unknown as AnalysisRunQueryResult[];
  }

  snapshotRevision(options: EntityQueryOptions = {}): string {
    const artifact = artifactFilter("r.artifact_id", options.artifactIds);
    const rows = this.database.prepare(`SELECT snapshot_id AS snapshotId,indexed_at AS indexedAt
      FROM raw_snapshots r WHERE r.status='complete'${artifact.sql} AND ${latestSnapshotPredicate("r")}
      ORDER BY snapshot_id`).all(...artifact.parameters) as unknown as { snapshotId: string; indexedAt: string }[];
    const digest = createHash("sha256");
    for (const row of rows) digest.update(row.snapshotId).update("\0").update(row.indexedAt).update("\0");
    digest.update("overlay\0").update(String(this.annotationRevision()));
    return `sha256:${digest.digest("hex")}`;
  }

  entity(entityKey: string, options: EntityQueryOptions = {}): EntityQueryResult | null {
    const artifact = artifactFilter("e.artifact_id", options.artifactIds);
    const row = this.database.prepare(`SELECT r.snapshot_id AS snapshotId,e.artifact_id AS artifactId,
      e.entity_key AS entityKey,e.raw_kind AS kind,e.original_entity_id AS originalEntityId,
      f.parent_key AS parentKey,coalesce(pa.value,p.display_name) AS parentName,
      coalesce(f.display_name,s.display_text) AS originalDisplayName,a.value AS overlayName,
      coalesce(a.value,f.display_name,s.display_text) AS displayName,
      f.source_path AS sourcePath,f.code_size AS codeSize,coalesce(f.has_body,0) AS hasBody,
      coalesce(f.status,CASE s.decode_status WHEN 'exact' THEN 'decoded' WHEN 'lossy' THEN 'partial' ELSE 'opaque' END,
        'opaque') AS status,r.indexed_at AS indexedAt
      FROM entities e JOIN raw_snapshots r ON r.artifact_id=e.artifact_id AND r.status='complete'
      LEFT JOIN entity_facts f ON f.snapshot_id=r.snapshot_id AND f.entity_key=e.entity_key
      LEFT JOIN entity_facts p ON p.snapshot_id=r.snapshot_id AND p.entity_key=f.parent_key
      LEFT JOIN strings s ON s.snapshot_id=r.snapshot_id AND s.string_key=e.entity_key
      LEFT JOIN annotation_state a ON a.entity_key=e.entity_key AND a.kind='rename'
      LEFT JOIN annotation_state pa ON pa.entity_key=f.parent_key AND pa.kind='rename'
      WHERE e.entity_key=?${artifact.sql} AND ${latestSnapshotPredicate("r")}
        AND (f.entity_key IS NOT NULL OR s.string_key IS NOT NULL)
      ORDER BY r.indexed_at DESC,r.snapshot_id DESC LIMIT 1`).get(entityKey, ...artifact.parameters) as
      Record<string, unknown> | undefined;
    return row === undefined ? null : mapEntityQuery(row);
  }

  functionAnalyses(functionKey: string,
                   options: FunctionAnalysisQueryOptions = {}): readonly FunctionAnalysisQueryResult[] {
    const artifact = artifactFilter("a.artifact_id", options.artifactIds);
    const run = options.runKey === undefined ? { sql: "", parameters: [] as string[] } :
      { sql: " AND f.run_key=?", parameters: [options.runKey] };
    const rows = this.database.prepare(`SELECT f.run_key AS runKey,f.function_key AS functionKey,
      f.result_object AS resultObject,f.execution,f.decode,f.semantics,f.structure,f.source_kind AS sourceKind,
      f.completed_at AS completedAt,a.artifact_id AS artifactId,a.backend_build_id AS backendBuildId
      FROM function_results f JOIN analysis_runs a ON a.run_key=f.run_key AND a.status='complete'
      WHERE f.function_key=?${run.sql}${artifact.sql}
      ORDER BY f.completed_at DESC,f.run_key DESC LIMIT ?`).all(functionKey, ...run.parameters,
        ...artifact.parameters, boundedLimit(options.limit)) as unknown as FunctionAnalysisQueryResult[];
    return rows;
  }

  functionSources(runKey: string, functionKey: string, limit = 200): readonly FunctionSourceQueryResult[] {
    return this.database.prepare(`SELECT DISTINCT p.run_key AS runKey,? AS functionKey,p.printed_key AS printedKey,
      p.source_path AS sourcePath,p.byte_size AS byteSize,p.sha256 FROM printed_sources p
      JOIN analysis_runs a ON a.run_key=p.run_key AND a.status='complete'
      WHERE p.run_key=? AND (EXISTS (SELECT 1 FROM source_mapping_functions f
        WHERE f.run_key=p.run_key AND f.printed_key=p.printed_key AND f.function_key=?)
        OR EXISTS (SELECT 1 FROM generated_ranges g WHERE g.run_key=p.run_key
          AND g.printed_key=p.printed_key AND g.function_key=?))
      ORDER BY p.source_path,p.printed_key LIMIT ?`).all(functionKey, runKey, functionKey, functionKey,
        boundedLimit(limit)) as unknown as FunctionSourceQueryResult[];
  }

  search(text: string, options: SearchOptions = {}): readonly SearchResult[] {
    const query = text.trim();
    if (query.length === 0) return [];
    const limit = boundedLimit(options.limit);
    const cursor = options.cursor ?? "";
    const kind = options.kind ?? null;
    const mode = options.mode ?? "substring";
    const artifact = artifactFilter("r.artifact_id", options.artifactIds);
    if (mode === "fulltext") {
      const terms = query.split(/\s+/).filter(Boolean).map((term) => `"${term.replaceAll('"', '""')}"*`).join(" AND ");
      return this.database.prepare(`SELECT d.document_key AS documentKey,d.kind,d.entity_key AS entityKey,d.text,
        d.source_path AS sourcePath,r.artifact_id AS artifactId,r.snapshot_id AS snapshotId
        FROM search_documents d JOIN raw_snapshots r ON r.snapshot_id=d.revision_key AND r.status='complete'
        WHERE search_documents MATCH ? AND d.document_key>? AND (? IS NULL OR d.kind=?)${artifact.sql}
          AND ${latestSnapshotPredicate("r")}
        ORDER BY d.document_key LIMIT ?`).all(terms, cursor, kind, kind, ...artifact.parameters,
          limit) as unknown as SearchResult[];
    }
    const predicate = mode === "exact" ? "s.text = ? COLLATE NOCASE" :
      mode === "prefix" ? "s.text LIKE ? ESCAPE '\\' COLLATE NOCASE" : "instr(lower(s.text),lower(?)) > 0";
    const value = mode === "prefix" ? `${escapeLike(query)}%` : query;
    return this.database.prepare(`SELECT s.document_key AS documentKey,s.kind,s.entity_key AS entityKey,s.text,
      s.source_path AS sourcePath,r.artifact_id AS artifactId,r.snapshot_id AS snapshotId
      FROM search_records s JOIN raw_snapshots r ON r.snapshot_id=s.revision_key AND r.status='complete'
      WHERE ${predicate} AND s.document_key>? AND (? IS NULL OR s.kind=?)${artifact.sql}
        AND ${latestSnapshotPredicate("r")}
      ORDER BY s.document_key LIMIT ?`).all(value, cursor, kind, kind, ...artifact.parameters,
        limit) as unknown as SearchResult[];
  }

  references(entityKey: string, options: ReferenceQueryOptions = {}): readonly ReferenceQueryResult[] {
    const direction = options.direction ?? "both";
    const directionPredicate = direction === "incoming" ? "g.target_key=?" : direction === "outgoing" ?
      "g.source_key=?" : "(g.source_key=? OR g.target_key=?)";
    const directionParameters = direction === "both" ? [entityKey, entityKey] : [entityKey];
    const filters = referenceFilters(options);
    return this.referenceQuery(`${directionPredicate}${filters.sql} AND g.reference_id>?`,
      [...directionParameters, ...filters.parameters, options.cursor ?? ""], options.limit ?? 200,
      options.artifactIds);
  }

  referenceCount(entityKey: string, options: Omit<ReferenceQueryOptions, "cursor" | "limit"> = {}): number {
    const direction = options.direction ?? "both";
    const directionPredicate = direction === "incoming" ? "g.target_key=?" : direction === "outgoing" ?
      "g.source_key=?" : "(g.source_key=? OR g.target_key=?)";
    const directionParameters = direction === "both" ? [entityKey, entityKey] : [entityKey];
    const filters = referenceFilters(options);
    const artifact = artifactFilter("r.artifact_id", options.artifactIds);
    const row = this.database.prepare(`SELECT count(*) AS value FROM references_graph g
      JOIN raw_snapshots r ON r.snapshot_id=g.revision_key AND r.status='complete'
      WHERE ${directionPredicate}${filters.sql}${artifact.sql} AND ${latestSnapshotPredicate("r")}`).get(...directionParameters,
        ...filters.parameters, ...artifact.parameters) as { value: number };
    return Number(row.value);
  }

  callers(targetKey: string, limit = 200): readonly ReferenceQueryResult[] {
    return this.referenceQuery("g.target_key=?", [targetKey], limit);
  }

  callees(sourceKey: string, limit = 200): readonly ReferenceQueryResult[] {
    return this.referenceQuery("g.source_key=?", [sourceKey], limit);
  }

  referencesToText(text: string, limit = 200): readonly ReferenceQueryResult[] {
    const bounded = boundedLimit(limit);
    const output = [...this.referenceQuery("g.target_text=? COLLATE NOCASE", [text], bounded)];
    const seen = new Set(output.map((item) => item.referenceId));
    const keys = this.database.prepare(`SELECT DISTINCT s.string_key AS stringKey FROM strings s
      JOIN raw_snapshots r ON r.snapshot_id=s.snapshot_id AND r.status='complete'
      WHERE s.display_text=? COLLATE NOCASE AND ${latestSnapshotPredicate("r")} LIMIT 100`)
      .all(text) as unknown as { stringKey: string }[];
    for (const { stringKey } of keys) {
      if (output.length >= bounded) break;
      for (const reference of this.callers(stringKey, bounded - output.length)) {
        if (!seen.has(reference.referenceId)) { seen.add(reference.referenceId); output.push(reference); }
      }
    }
    return output;
  }

  counts(): IndexCounts {
    const count = (table: string, clause = "") => Number((this.database.prepare(`SELECT count(*) AS value FROM ${table} ${clause}`).get() as { value: number }).value);
    return {
      artifacts: count("artifacts"),
      snapshots: count("raw_snapshots", "WHERE status='complete'"),
      entities: count("entities"),
      strings: count("strings"),
      references: count("references_graph"),
      diagnostics: count("diagnostics"),
    };
  }

  revisionReferenceCount(snapshotId: string): number {
    return Number((this.database.prepare("SELECT count(*) AS value FROM references_graph WHERE revision_key=?")
      .get(snapshotId) as { value: number }).value);
  }

  revisionDiagnosticCount(snapshotId: string): number {
    return Number((this.database.prepare("SELECT count(*) AS value FROM diagnostics WHERE revision_key=?")
      .get(snapshotId) as { value: number }).value);
  }

  private referenceQuery(predicate: string, parameters: readonly (string | number)[], limit: number,
                         artifactIds?: readonly string[]): readonly ReferenceQueryResult[] {
    const artifact = artifactFilter("r.artifact_id", artifactIds);
    return this.database.prepare(`SELECT g.reference_id AS referenceId,g.revision_key AS revisionKey,
      g.source_key AS sourceKey,g.site_id AS siteId,g.target_key AS targetKey,g.target_text AS targetText,
      g.relation,g.certainty,g.pc,coalesce(sa.value,sf.display_name) AS sourceName,
      coalesce(ta.value,tf.display_name,ts.display_text) AS targetName,
      r.artifact_id AS artifactId,g.evidence_json AS evidenceJson
      FROM references_graph g JOIN raw_snapshots r ON r.snapshot_id=g.revision_key AND r.status='complete'
      LEFT JOIN entity_facts sf ON sf.snapshot_id=g.revision_key AND sf.entity_key=g.source_key
      LEFT JOIN entity_facts tf ON tf.snapshot_id=g.revision_key AND tf.entity_key=g.target_key
      LEFT JOIN strings ts ON ts.snapshot_id=g.revision_key AND ts.string_key=g.target_key
      LEFT JOIN annotation_state sa ON sa.entity_key=g.source_key AND sa.kind='rename'
      LEFT JOIN annotation_state ta ON ta.entity_key=g.target_key AND ta.kind='rename'
      WHERE ${predicate}${artifact.sql} AND ${latestSnapshotPredicate("r")}
      ORDER BY g.reference_id LIMIT ?`).all(...parameters,
        ...artifact.parameters, boundedLimit(limit)).map((row) => mapReferenceQuery(row as Record<string, unknown>));
  }

  private refreshAnnotationSearch(entityKey: string, kind: AnnotationKind, value: string | null): void {
    const documentKey = `overlay:${kind}:${entityKey}`;
    this.database.prepare("DELETE FROM search_documents WHERE document_key=?").run(documentKey);
    this.database.prepare("DELETE FROM search_records WHERE document_key=?").run(documentKey);
    if (value === null) return;
    this.database.prepare(`INSERT INTO search_records(revision_key,document_key,kind,entity_key,text,source_path)
      SELECT r.snapshot_id,?,'annotation-' || ?,?, ?,f.source_path
      FROM entities e JOIN raw_snapshots r ON r.artifact_id=e.artifact_id AND r.status='complete'
      LEFT JOIN entity_facts f ON f.snapshot_id=r.snapshot_id AND f.entity_key=e.entity_key
      WHERE e.entity_key=?`).run(documentKey, kind, entityKey, value, entityKey);
    this.database.prepare(`INSERT INTO search_documents(revision_key,document_key,kind,entity_key,text,source_path)
      SELECT revision_key,document_key,kind,entity_key,text,source_path FROM search_records WHERE document_key=?`)
      .run(documentKey);
  }

  replaceWorkspaceLinks(
    revision: {
      readonly linkRevision: string;
      readonly packageContextHash: string;
      readonly linkPolicyVersion: number;
      readonly sourceBaselines: readonly string[];
    },
    links: readonly WorkspaceLinkRecord[],
  ): WorkspaceLinkRevisionRecord {
    if (this.readOnly) throw new Error("Index is read-only");
    const now = new Date().toISOString();
    this.transaction(() => {
      this.database.prepare("DELETE FROM workspace_link_revisions WHERE package_context_hash=? OR link_revision=?")
        .run(revision.packageContextHash, revision.linkRevision);
      this.database.prepare(`INSERT INTO workspace_link_revisions(
        link_revision, package_context_hash, link_policy_version, state, source_baselines_json, edge_count, created_at, updated_at
      ) VALUES(?, ?, ?, 'complete', ?, ?, ?, ?)`).run(
        revision.linkRevision,
        revision.packageContextHash,
        revision.linkPolicyVersion,
        JSON.stringify([...revision.sourceBaselines]),
        links.length,
        now,
        now,
      );
      const insert = this.database.prepare(`INSERT OR REPLACE INTO workspace_links(
        link_revision, source_baseline_key, source_entity_key, target_baseline_key, target_entity_key,
        target_text, relation, certainty, site_count, site_pack
      ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      for (const link of links) {
        const sortedSites = [...new Set(link.sites)]
          .filter(pc => Number.isSafeInteger(pc) && pc >= 0)
          .sort((a, b) => a - b)
          .map(pc => ({ pc, operandIndex: -1 }));
        const pack = encodeUsageSites(sortedSites);
        insert.run(
          revision.linkRevision,
          link.sourceBaselineKey,
          link.sourceEntityKey,
          link.targetBaselineKey,
          link.targetEntityKey,
          link.targetText,
          link.relation,
          link.certainty,
          sortedSites.length,
          pack,
        );
      }
    });
    return {
      linkRevision: revision.linkRevision,
      packageContextHash: revision.packageContextHash,
      linkPolicyVersion: revision.linkPolicyVersion,
      state: "complete",
      sourceBaselines: [...revision.sourceBaselines],
      edgeCount: links.length,
      createdAt: now,
      updatedAt: now,
    };
  }

  workspaceLinkRevision(packageContextHash: string): WorkspaceLinkRevisionRecord | null {
    if (this.schemaVersion < 10) return null;
    const row = this.database.prepare(`SELECT link_revision AS linkRevision, package_context_hash AS packageContextHash,
      link_policy_version AS linkPolicyVersion, state, source_baselines_json AS sourceBaselinesJson,
      edge_count AS edgeCount, created_at AS createdAt, updated_at AS updatedAt
      FROM workspace_link_revisions WHERE package_context_hash=? AND state='complete'
      ORDER BY updated_at DESC LIMIT 1`).get(packageContextHash) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      linkRevision: String(row.linkRevision),
      packageContextHash: String(row.packageContextHash),
      linkPolicyVersion: Number(row.linkPolicyVersion),
      state: row.state as WorkspaceLinkRevisionRecord["state"],
      sourceBaselines: JSON.parse(String(row.sourceBaselinesJson)) as string[],
      edgeCount: Number(row.edgeCount),
      createdAt: String(row.createdAt),
      updatedAt: String(row.updatedAt),
    };
  }

  workspaceLinks(
    linkRevision: string,
    entityKey: string,
    direction: "incoming" | "outgoing" | "both" = "both",
    limit = 200,
    options: { readonly offset?: number; readonly relation?: string; readonly relations?: readonly string[];
      readonly certainty?: string } = {},
  ): readonly BaselineReferenceResult[] {
    if (this.schemaVersion < 10 || !linkRevision) return [];
    const offset = options.offset ?? 0;
    const dirClause = direction === "incoming"
      ? "l.target_entity_key=?"
      : direction === "outgoing"
        ? "l.source_entity_key=?"
        : "(l.source_entity_key=? OR l.target_entity_key=?)";
    const params: (string | number)[] = direction === "both"
      ? [linkRevision, entityKey, entityKey]
      : [linkRevision, entityKey];
    const filters: string[] = [];
    if (options.relation !== undefined) { filters.push("l.relation=?"); params.push(options.relation); }
    if (options.relations !== undefined && options.relations.length > 0) {
      filters.push(`l.relation IN (${options.relations.map(() => "?").join(",")})`);
      params.push(...options.relations);
    }
    if (options.certainty !== undefined) { filters.push("l.certainty=?"); params.push(options.certainty); }
    const filterSql = filters.length > 0 ? ` AND ${filters.join(" AND ")}` : "";
    const rows = this.database.prepare(`SELECT
      0 AS sourceId,
      l.source_entity_key AS sourceKey,
      coalesce(sa.value, se.display_name) AS sourceName,
      0 AS targetId,
      l.target_entity_key AS targetKey,
      coalesce(ta.value, te.display_name) AS targetName,
      l.target_text AS targetText,
      l.relation,
      l.certainty,
      l.site_count AS siteCount,
      l.site_pack AS sitePack
      FROM workspace_links l
      LEFT JOIN baselines sb ON sb.baseline_key=l.source_baseline_key
      LEFT JOIN baseline_entities se ON se.baseline_id=sb.baseline_id AND se.entity_key=l.source_entity_key
      LEFT JOIN annotation_state sa ON sa.entity_key=l.source_entity_key AND sa.kind='rename'
      LEFT JOIN baselines tb ON tb.baseline_key=l.target_baseline_key
      LEFT JOIN baseline_entities te ON te.baseline_id=tb.baseline_id AND te.entity_key=l.target_entity_key
      LEFT JOIN annotation_state ta ON ta.entity_key=l.target_entity_key AND ta.kind='rename'
      WHERE l.link_revision=? AND ${dirClause}${filterSql}
      ORDER BY l.source_entity_key, l.target_entity_key, l.relation, l.certainty
      LIMIT ? OFFSET ?`).all(...params, boundedLimit(limit), Math.max(0, offset)) as Record<string, unknown>[];
    return rows.map(mapBaselineReference);
  }

  workspaceLinkCounts(linkRevision: string, entityKey: string): { readonly incoming: number; readonly outgoing: number } {
    if (this.schemaVersion < 10 || !linkRevision) return { incoming: 0, outgoing: 0 };
    const inc = Number((this.database.prepare(
      "SELECT coalesce(sum(site_count), 0) AS value FROM workspace_links WHERE link_revision=? AND target_entity_key=?",
    ).get(linkRevision, entityKey) as { value: number }).value);
    const out = Number((this.database.prepare(
      "SELECT coalesce(sum(site_count), 0) AS value FROM workspace_links WHERE link_revision=? AND source_entity_key=?",
    ).get(linkRevision, entityKey) as { value: number }).value);
    return { incoming: inc, outgoing: out };
  }

  workspaceLinkSiteCount(
    linkRevision: string,
    entityKey: string,
    direction: "incoming" | "outgoing" | "both" = "both",
    options: { readonly relation?: string; readonly certainty?: string } = {},
  ): number {
    if (this.schemaVersion < 10 || !linkRevision) return 0;
    const dirClause = direction === "incoming"
      ? "target_entity_key=?"
      : direction === "outgoing"
        ? "source_entity_key=?"
        : "(source_entity_key=? OR target_entity_key=?)";
    const params: string[] = direction === "both"
      ? [linkRevision, entityKey, entityKey]
      : [linkRevision, entityKey];
    const filters: string[] = [];
    if (options.relation !== undefined) { filters.push("relation=?"); params.push(options.relation); }
    if (options.certainty !== undefined) { filters.push("certainty=?"); params.push(options.certainty); }
    const filterSql = filters.length > 0 ? ` AND ${filters.join(" AND ")}` : "";
    return Number((this.database.prepare(
      `SELECT coalesce(sum(site_count), 0) AS value FROM workspace_links WHERE link_revision=? AND ${dirClause}${filterSql}`,
    ).get(...params) as { value: number }).value);
  }

  private baselineId(baselineKey: string): number | null {
    const row = this.database.prepare("SELECT baseline_id AS baselineId FROM baselines WHERE baseline_key=?")
      .get(baselineKey) as { baselineId: number } | undefined;
    return row === undefined ? null : Number(row.baselineId);
  }

  private baselineIdForRecords(records: readonly { readonly baselineKey: string }[]): number {
    const baselineKey = records[0]?.baselineKey;
    if (baselineKey === undefined) throw new Error("Baseline record batch cannot be empty");
    if (records.some((record) => record.baselineKey !== baselineKey)) {
      throw new Error("Baseline record batch cannot mix baseline identities");
    }
    const baselineId = this.baselineId(baselineKey);
    if (baselineId === null) throw new Error(`Baseline is missing: ${baselineKey}`);
    return baselineId;
  }

  private transaction<T>(operation: () => T): T {
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const result = operation();
      this.setProjectMeta("query_revision", randomUUID());
      this.database.exec("COMMIT");
      return result;
    } catch (error) {
      this.database.exec("ROLLBACK");
      throw error;
    }
  }
}

function mapAnnotationState(row: Record<string, unknown>): AnnotationState {
  return { entityKey: String(row.entityKey), kind: row.kind as AnnotationKind, value: String(row.value),
    revision: Number(row.revision), updatedAt: String(row.updatedAt), artifactId: String(row.artifactId),
    entityKind: row.entityKind as AnnotationState["entityKind"], originalEntityId: String(row.originalEntityId) };
}

function mapAnnotationRecord(row: Record<string, unknown>): AnnotationRecord {
  const operation = row.operation as AnnotationOperation;
  const storedValue = String(row.value);
  return { annotationId: String(row.annotationId), entityKey: String(row.entityKey),
    kind: row.kind as AnnotationKind, operation, value: operation === "clear" || storedValue === "" ? null : storedValue,
    previousValue: row.previousValue === null ? null : String(row.previousValue), revision: Number(row.revision),
    undoOfRevision: row.undoOfRevision === null ? null : Number(row.undoOfRevision),
    undoOfAnnotationId: row.undoOfAnnotationId === null ? null : String(row.undoOfAnnotationId),
    updatedAt: String(row.updatedAt), artifactId: String(row.artifactId),
    entityKind: row.entityKind as AnnotationRecord["entityKind"], originalEntityId: String(row.originalEntityId) };
}

function mapJob(row: Record<string, unknown>): JobRecord {
  return {
    jobId: String(row.job_id), kind: String(row.kind), state: row.state as JobState,
    progress: Number(row.progress), request: parseJsonRecord(row.request_object),
    resultKey: row.result_key === null ? null : String(row.result_key), priority: Number(row.priority),
    createdAt: String(row.created_at), updatedAt: String(row.updated_at),
  };
}

function mapJobItem(row: Record<string, unknown>): JobItemRecord {
  return {
    jobId: String(row.job_id), itemKey: String(row.item_key),
    attemptId: row.attempt_id === null ? null : String(row.attempt_id), attemptCount: Number(row.attempt_count),
    state: row.state as JobItemState, progress: Number(row.progress), request: parseJsonRecord(row.request_json),
    resultKey: row.result_key === null ? null : String(row.result_key),
    error: row.error_json === null ? null : parseJsonRecord(row.error_json),
  };
}

function mapJobAttempt(row: Record<string, unknown>): JobAttemptRecord {
  return {
    attemptId: String(row.attempt_id), jobId: String(row.job_id), itemKey: String(row.item_key),
    workerPid: row.worker_pid === null ? null : Number(row.worker_pid), state: row.state as JobItemState,
    startedAt: String(row.started_at), finishedAt: row.finished_at === null ? null : String(row.finished_at),
    peakRssBytes: Number(row.peak_rss_bytes),
    error: row.error_json === null ? null : parseJsonRecord(row.error_json),
  };
}

function parseJsonRecord(value: unknown): Readonly<Record<string, unknown>> {
  const parsed = JSON.parse(String(value)) as unknown;
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Stored job JSON is invalid");
  return parsed as Readonly<Record<string, unknown>>;
}

function validateBaselineRecord(record: BaselineIndexRecord): void {
  for (const [name, value] of [["expectedFunctions", record.expectedFunctions],
    ["indexedFunctions", record.indexedFunctions], ["checkpointOrdinal", record.checkpointOrdinal]] as const) {
    if (!Number.isSafeInteger(value) || value < 0) throw new Error(`${name} must be a non-negative integer`);
  }
  if (record.indexedFunctions > record.expectedFunctions || record.checkpointOrdinal > record.expectedFunctions) {
    throw new Error("Baseline progress exceeds the expected function count");
  }
}

function mapBaseline(row: Record<string, unknown>): BaselineIndexRecord {
  return { baselineKey: String(row.baselineKey), artifactId: String(row.artifactId),
    catalogId: String(row.catalogId), state: row.state as BaselineIndexRecord["state"],
    structureComplete: Number(row.structureComplete) === 1,
    enumerationComplete: Number(row.enumerationComplete) === 1,
    expectedFunctions: Number(row.expectedFunctions), indexedFunctions: Number(row.indexedFunctions),
    checkpointOrdinal: Number(row.checkpointOrdinal) };
}

function mapBaselineEntity(row: Record<string, unknown>): BaselineEntityIndexRecord {
  return { baselineKey: String(row.baselineKey), localId: Number(row.localId), entityKey: String(row.entityKey),
    kind: row.kind as BaselineEntityIndexRecord["kind"], rawEntityId: row.rawEntityId === null ? null : String(row.rawEntityId),
    parentId: row.parentId === null ? null : Number(row.parentId),
    displayName: row.displayName === null ? null : String(row.displayName),
    sourcePath: row.sourcePath === null ? null : String(row.sourcePath), flags: Number(row.flags) };
}

function buildBaselineSearchPredicate(text: string, mode: "exact" | "prefix" | "substring" | "fulltext") {
  const terms = mode === "fulltext" ? text.trim().split(/\s+/).filter(Boolean) : [text];
  const patterns = terms.map(term => mode === "exact" ? escapeLike(term) : mode === "prefix" ? `${escapeLike(term)}%` : `%${escapeLike(term)}%`);
  const predicate = patterns.map(() => `(coalesce(a.value,e.display_name,'') LIKE ? ESCAPE '\\' COLLATE NOCASE OR
      coalesce(s.display_text,'') LIKE ? ESCAPE '\\' COLLATE NOCASE OR
      (p.local_id IS NOT NULL AND p.kind='class' AND (
        coalesce(pa.value,p.display_name,'') LIKE ? ESCAPE '\\' COLLATE NOCASE OR
        (coalesce(pa.value,p.display_name,'') || '.' || coalesce(a.value,e.display_name,'')) LIKE ? ESCAPE '\\' COLLATE NOCASE
      )))`).join(" AND ") || "0";
  return { predicate, patternParams: patterns.flatMap(pattern => [pattern, pattern, pattern, pattern]) };
}

function mapBaselineSearch(row: Record<string, unknown>): BaselineSearchResult {
  return { localId: Number(row.localId), entityKey: String(row.entityKey),
    kind: row.kind as BaselineSearchResult["kind"],
    displayName: row.displayName === null ? null : String(row.displayName),
    ...(row.parentName !== undefined && row.parentName !== null ? { parentName: String(row.parentName) } : {}),
    sourcePath: row.sourcePath === null ? null : String(row.sourcePath),
    stringValue: row.stringValue === null ? null : String(row.stringValue) };
}

function mapBaselineReference(row: Record<string, unknown>): BaselineReferenceResult {
  const pack = row.sitePack;
  if (!(pack instanceof Uint8Array)) throw new Error("Stored baseline site pack is invalid");
  const sites = decodeUsageSites(pack);
  if (sites.length !== Number(row.siteCount)) throw new Error("Stored baseline site count differs from its pack");
  return { sourceId: Number(row.sourceId), sourceKey: String(row.sourceKey),
    sourceName: row.sourceName === null ? null : String(row.sourceName), targetId: Number(row.targetId),
    targetKey: row.targetKey === null ? null : String(row.targetKey),
    targetName: row.targetName === null ? null : String(row.targetName), targetText: String(row.targetText),
    relation: row.relation as BaselineReferenceResult["relation"],
    certainty: row.certainty as BaselineReferenceResult["certainty"], sites };
}

function configure(database: DatabaseSync): void {
  database.exec("PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA temp_store=MEMORY; PRAGMA cache_size=-32768; PRAGMA busy_timeout=5000");
}

function configureReadOnly(database: DatabaseSync): void {
  database.exec("PRAGMA foreign_keys=ON; PRAGMA query_only=ON; PRAGMA busy_timeout=5000");
}

function pragmaVersion(database: DatabaseSync): number {
  return Number((database.prepare("PRAGMA user_version").get() as { user_version: number }).user_version);
}

function migrate(database: DatabaseSync, version: number): void {
  database.exec("BEGIN EXCLUSIVE");
  try {
    let current = version;
    if (current === 0) { database.exec(SCHEMA_V1); current = 1; }
    if (current === 1) { database.exec(SCHEMA_V2); current = 2; }
    if (current === 2) { database.exec(SCHEMA_V3); current = 3; }
    if (current === 3) { database.exec(SCHEMA_V4); current = 4; }
    if (current === 4) { database.exec(SCHEMA_V5); current = 5; }
    if (current === 5) { database.exec(SCHEMA_V6); current = 6; }
    if (current === 6) { database.exec(SCHEMA_V7); current = 7; }
    if (current === 7) { database.exec(SCHEMA_V8); current = 8; }
    if (current === 8) { database.exec(SCHEMA_V9); current = 9; }
    if (current === 9) { database.exec(SCHEMA_V10); current = 10; }
    if (current !== INDEX_SCHEMA_VERSION) throw new Error(`No index migration is defined from schema ${version}`);
    database.exec(`PRAGMA user_version=${INDEX_SCHEMA_VERSION}`);
    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
}

function mapSourceOrigin(row: Record<string, unknown>): SourceOriginQueryResult {
  const locations = parseJsonRecord(row.locationsJson) as { instructionEntityKeys?: unknown; pcRanges?: unknown };
  const instructionEntityKeys = Array.isArray(locations.instructionEntityKeys)
    ? locations.instructionEntityKeys.map(String) : [];
  const pcRanges = Array.isArray(locations.pcRanges) ? locations.pcRanges.flatMap((value) => {
    if (value === null || typeof value !== "object") return [];
    const item = value as Record<string, unknown>;
    return item.startPc === undefined || item.endPcExclusive === undefined ? [] : [{
      startPc: String(item.startPc), endPcExclusive: String(item.endPcExclusive) }];
  }) : [];
  return { printedKey: String(row.printedKey), runKey: String(row.runKey),
    generatedStart: Number(row.generatedStart), generatedEnd: Number(row.generatedEnd),
    functionKey: String(row.functionKey), astNodeId: row.astNodeId === null ? null : String(row.astNodeId),
    originSetId: String(row.originSetId), view: row.view as "javascript" | "arkir",
    sourcePath: String(row.sourcePath), precision: row.precision as SourceOriginQueryResult["precision"],
    instructionEntityKeys, pcRanges };
}

function mapEntityQuery(row: Record<string, unknown>): EntityQueryResult {
  return {
    snapshotId: String(row.snapshotId), artifactId: String(row.artifactId), entityKey: String(row.entityKey),
    kind: row.kind as EntityQueryResult["kind"], originalEntityId: String(row.originalEntityId),
    parentKey: row.parentKey === null ? null : String(row.parentKey),
    parentName: row.parentName === null ? null : String(row.parentName),
    originalDisplayName: row.originalDisplayName === null ? null : String(row.originalDisplayName),
    overlayName: row.overlayName === null ? null : String(row.overlayName),
    displayName: row.displayName === null ? null : String(row.displayName),
    sourcePath: row.sourcePath === null ? null : String(row.sourcePath),
    codeSize: row.codeSize === null ? null : Number(row.codeSize), hasBody: Number(row.hasBody) === 1,
    status: row.status as EntityQueryResult["status"], indexedAt: String(row.indexedAt),
  };
}

function mapReferenceQuery(row: Record<string, unknown>): ReferenceQueryResult {
  return {
    referenceId: String(row.referenceId), revisionKey: String(row.revisionKey),
    sourceKey: String(row.sourceKey), siteId: String(row.siteId),
    targetKey: row.targetKey === null ? null : String(row.targetKey),
    targetText: row.targetText === null ? null : String(row.targetText),
    relation: row.relation as ReferenceQueryResult["relation"],
    certainty: row.certainty as ReferenceQueryResult["certainty"],
    pc: row.pc === null ? null : String(row.pc),
    sourceName: row.sourceName === null ? null : String(row.sourceName),
    targetName: row.targetName === null ? null : String(row.targetName),
    artifactId: String(row.artifactId), evidence: parseJsonRecord(row.evidenceJson),
  };
}

function mapDiagnosticQuery(row: Record<string, unknown>): DiagnosticQueryResult {
  return {
    diagnosticId: String(row.diagnosticId), revisionKey: row.revisionKey === null ? null : String(row.revisionKey),
    runKey: row.runKey === null ? null : String(row.runKey),
    artifactId: row.artifactId === null ? null : String(row.artifactId),
    functionKey: row.functionKey === null ? null : String(row.functionKey),
    functionName: row.functionName === null ? null : String(row.functionName),
    sourcePath: row.sourcePath === null ? null : String(row.sourcePath),
    stage: String(row.stage), severity: String(row.severity), code: String(row.code),
    detail: parseJsonRecord(row.detailJson),
  };
}

interface MappingPackRow {
  readonly runKey: string;
  readonly printedKey: string;
  readonly packPath: string;
  readonly packSha256: string;
  readonly compressedByteSize: number;
  readonly uncompressedByteSize: number;
  readonly originSetCount: number;
  readonly generatedRangeCount: number;
  readonly sourcePath: string;
}

function expandPackedMappings(pack: DecodedSourceMappingPack, row: MappingPackRow,
                              predicate: (range: DecodedSourceMappingPack["ranges"][number],
                                origin: DecodedSourceMappingPack["origins"][number]) => boolean): SourceOriginQueryResult[] {
  const results: SourceOriginQueryResult[] = [];
  for (const range of pack.ranges) for (const originIndex of range.originIndexes) {
    const origin = pack.origins[originIndex];
    if (origin === undefined || !predicate(range, origin)) continue;
    results.push({ printedKey: row.printedKey, runKey: row.runKey, generatedStart: range.generatedStart,
      generatedEnd: range.generatedEnd, functionKey: range.functionKey, astNodeId: range.astNodeId,
      originSetId: origin.originSetId, view: "javascript", sourcePath: row.sourcePath,
      precision: origin.precision, instructionEntityKeys: origin.instructionEntityKeys,
      pcRanges: origin.pcRanges });
  }
  return results;
}

function compareSourceMappings(a: SourceOriginQueryResult, b: SourceOriginQueryResult): number {
  return (a.generatedEnd - a.generatedStart) - (b.generatedEnd - b.generatedStart) ||
    precisionRank(a.precision) - precisionRank(b.precision) || a.generatedStart - b.generatedStart ||
    a.originSetId.localeCompare(b.originSetId);
}

function precisionRank(value: SourceOriginQueryResult["precision"]): number {
  return value === "instruction_exact" ? 0 : value === "region" ? 1 : value === "function" ? 2 : 3;
}

function parseUnsignedPc(value: string): bigint {
  if (!/^(?:0x[0-9a-f]+|[0-9]+)$/i.test(value)) throw new Error(`Invalid unsigned PC: ${value}`);
  return BigInt(value);
}

async function nonEmptyFile(path: string): Promise<boolean> {
  try { return (await stat(path)).size > 0; } catch { return false; }
}

function containedPath(base: string, child: string): string {
  const target = resolve(base, child); const rel = relative(base, target);
  if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`)) throw new Error(`Path escapes index directory: ${child}`);
  return target;
}

function boundedLimit(limit = 100): number {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1_000) throw new Error("Query limit must be between 1 and 1000");
  return limit;
}

function artifactFilter(column: string, artifactIds?: readonly string[]): {
  readonly sql: string; readonly parameters: readonly string[] } {
  if (artifactIds === undefined) return { sql: "", parameters: [] };
  const unique = [...new Set(artifactIds)];
  if (unique.length === 0) return { sql: " AND 0", parameters: [] };
  return { sql: ` AND ${column} IN (${unique.map(() => "?").join(",")})`, parameters: unique };
}

function referenceFilters(options: Pick<ReferenceQueryOptions, "relation" | "certainty">): {
  readonly sql: string; readonly parameters: readonly string[] } {
  const clauses: string[] = []; const parameters: string[] = [];
  if (options.relation !== undefined) { clauses.push("g.relation=?"); parameters.push(options.relation); }
  if (options.certainty !== undefined) { clauses.push("g.certainty=?"); parameters.push(options.certainty); }
  return { sql: clauses.length === 0 ? "" : ` AND ${clauses.join(" AND ")}`, parameters };
}

function diagnosticFilter(options: Omit<DiagnosticQueryOptions, "cursor" | "limit">): {
  readonly sql: string; readonly parameters: readonly string[] } {
  const clauses = ["1=1"]; const parameters: string[] = [];
  const artifact = artifactFilter("d.artifact_id", options.artifactIds);
  if (artifact.sql.length > 0) { clauses.push(artifact.sql.replace(/^ AND /, "")); parameters.push(...artifact.parameters); }
  for (const [column, value] of [["d.function_key", options.functionKey], ["d.run_key", options.runKey],
    ["d.stage", options.stage], ["d.severity", options.severity], ["d.code", options.code]] as const) {
    if (value !== undefined) { clauses.push(`${column}=?`); parameters.push(value); }
  }
  if (options.text !== undefined && options.text.trim().length > 0) {
    const value = `%${escapeLike(options.text.trim())}%`;
    clauses.push("(d.code LIKE ? ESCAPE '\\' COLLATE NOCASE OR d.detail_json LIKE ? ESCAPE '\\' COLLATE NOCASE)");
    parameters.push(value, value);
  }
  if (options.currentOnly !== false && options.runKey === undefined) {
    clauses.push(`(d.revision_key IS NULL OR EXISTS (SELECT 1 FROM raw_snapshots r
      WHERE r.snapshot_id=d.revision_key AND r.status='complete' AND ${latestSnapshotPredicate("r")}))`);
    clauses.push(`(d.run_key IS NULL OR EXISTS (SELECT 1 FROM analysis_runs a
      WHERE a.run_key=d.run_key AND a.status='complete' AND NOT EXISTS (SELECT 1 FROM analysis_runs newer_run
        WHERE newer_run.artifact_id=a.artifact_id AND newer_run.status='complete' AND
          (newer_run.created_at>a.created_at OR
            (newer_run.created_at=a.created_at AND newer_run.run_key>a.run_key)))))`);
  }
  return { sql: clauses.join(" AND "), parameters };
}

function latestSnapshotPredicate(alias: string): string {
  return `NOT EXISTS (SELECT 1 FROM raw_snapshots newer_snapshot
    WHERE newer_snapshot.artifact_id=${alias}.artifact_id AND newer_snapshot.status='complete'
      AND (newer_snapshot.indexed_at>${alias}.indexed_at OR
        (newer_snapshot.indexed_at=${alias}.indexed_at AND newer_snapshot.snapshot_id>${alias}.snapshot_id)))`;
}

function escapeLike(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");
}
