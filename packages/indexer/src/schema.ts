export const SCHEMA_V1 = `
CREATE TABLE project_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
) STRICT;

CREATE TABLE objects (
  object_hash TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  byte_size INTEGER NOT NULL CHECK(byte_size >= 0),
  created_at TEXT NOT NULL
) STRICT;

CREATE TABLE artifacts (
  artifact_id TEXT PRIMARY KEY,
  byte_size INTEGER NOT NULL CHECK(byte_size >= 0),
  object_hash TEXT NOT NULL UNIQUE,
  media_kind TEXT NOT NULL,
  FOREIGN KEY(object_hash) REFERENCES objects(object_hash)
) STRICT;

CREATE TABLE occurrences (
  occurrence_id TEXT PRIMARY KEY,
  parent_id TEXT,
  artifact_id TEXT NOT NULL,
  entry_ordinal INTEGER,
  raw_path TEXT NOT NULL,
  imported_at TEXT NOT NULL,
  FOREIGN KEY(parent_id) REFERENCES occurrences(occurrence_id),
  FOREIGN KEY(artifact_id) REFERENCES artifacts(artifact_id),
  UNIQUE(parent_id, entry_ordinal)
) STRICT;

CREATE TABLE raw_snapshots (
  snapshot_id TEXT PRIMARY KEY,
  artifact_id TEXT NOT NULL,
  parser_build_id TEXT NOT NULL,
  profile_id TEXT NOT NULL,
  schema_version INTEGER NOT NULL,
  manifest_object TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('indexing','complete','failed')),
  indexed_at TEXT NOT NULL,
  FOREIGN KEY(artifact_id) REFERENCES artifacts(artifact_id)
) STRICT;
CREATE INDEX raw_snapshots_artifact_status ON raw_snapshots(artifact_id, status);

CREATE TABLE entities (
  entity_key TEXT PRIMARY KEY,
  artifact_id TEXT NOT NULL,
  raw_kind TEXT NOT NULL,
  original_entity_id TEXT NOT NULL,
  FOREIGN KEY(artifact_id) REFERENCES artifacts(artifact_id),
  UNIQUE(artifact_id, raw_kind, original_entity_id)
) STRICT;

CREATE TABLE entity_facts (
  snapshot_id TEXT NOT NULL,
  entity_key TEXT NOT NULL,
  parent_key TEXT,
  display_name TEXT,
  source_path TEXT,
  code_size INTEGER,
  has_body INTEGER NOT NULL CHECK(has_body IN (0,1)),
  status TEXT NOT NULL,
  PRIMARY KEY(snapshot_id, entity_key),
  FOREIGN KEY(snapshot_id) REFERENCES raw_snapshots(snapshot_id) ON DELETE CASCADE,
  FOREIGN KEY(entity_key) REFERENCES entities(entity_key),
  FOREIGN KEY(parent_key) REFERENCES entities(entity_key)
) STRICT;
CREATE INDEX entity_facts_parent ON entity_facts(snapshot_id, parent_key);
CREATE INDEX entity_facts_name ON entity_facts(display_name COLLATE NOCASE);
CREATE INDEX entities_kind ON entities(raw_kind, entity_key);

CREATE TABLE strings (
  snapshot_id TEXT NOT NULL,
  string_key TEXT NOT NULL,
  artifact_id TEXT NOT NULL,
  original_entity_id TEXT NOT NULL,
  display_text TEXT NOT NULL,
  decode_status TEXT NOT NULL,
  PRIMARY KEY(snapshot_id, string_key),
  FOREIGN KEY(snapshot_id) REFERENCES raw_snapshots(snapshot_id) ON DELETE CASCADE,
  FOREIGN KEY(string_key) REFERENCES entities(entity_key),
  FOREIGN KEY(artifact_id) REFERENCES artifacts(artifact_id)
) STRICT;
CREATE INDEX strings_text ON strings(display_text COLLATE NOCASE);

CREATE TABLE module_bindings (
  context_hash TEXT NOT NULL,
  binding_key TEXT NOT NULL,
  owner_entity TEXT NOT NULL,
  specifier TEXT,
  status TEXT NOT NULL,
  target_key TEXT,
  PRIMARY KEY(context_hash, binding_key)
) STRICT;

CREATE TABLE analysis_runs (
  run_key TEXT PRIMARY KEY,
  artifact_id TEXT NOT NULL,
  backend_build_id TEXT NOT NULL,
  config_object TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  completed_at TEXT,
  FOREIGN KEY(artifact_id) REFERENCES artifacts(artifact_id)
) STRICT;

CREATE TABLE function_results (
  run_key TEXT NOT NULL,
  function_key TEXT NOT NULL,
  result_object TEXT NOT NULL,
  execution TEXT NOT NULL,
  decode TEXT NOT NULL,
  semantics TEXT NOT NULL,
  structure TEXT NOT NULL,
  source_kind TEXT NOT NULL,
  completed_at TEXT NOT NULL,
  PRIMARY KEY(run_key, function_key),
  FOREIGN KEY(run_key) REFERENCES analysis_runs(run_key) ON DELETE CASCADE
) STRICT;
CREATE INDEX function_results_status ON function_results(run_key, execution, source_kind);

CREATE TABLE references_graph (
  reference_id TEXT PRIMARY KEY,
  revision_key TEXT NOT NULL,
  source_key TEXT NOT NULL,
  site_id TEXT NOT NULL,
  target_key TEXT,
  target_text TEXT,
  relation TEXT NOT NULL,
  certainty TEXT NOT NULL CHECK(certainty IN ('exact','candidate','unresolved')),
  pc TEXT,
  evidence_json TEXT NOT NULL,
  FOREIGN KEY(revision_key) REFERENCES raw_snapshots(snapshot_id) ON DELETE CASCADE,
  FOREIGN KEY(source_key) REFERENCES entities(entity_key),
  FOREIGN KEY(target_key) REFERENCES entities(entity_key)
) STRICT;
CREATE INDEX references_source ON references_graph(revision_key, source_key, relation, site_id);
CREATE INDEX references_target ON references_graph(revision_key, target_key, relation, certainty);
CREATE INDEX references_target_text ON references_graph(target_text COLLATE NOCASE, relation);

CREATE TABLE origin_sets (
  run_key TEXT NOT NULL,
  origin_set_id TEXT NOT NULL,
  function_key TEXT,
  precision TEXT NOT NULL,
  locations_json TEXT NOT NULL,
  PRIMARY KEY(run_key, origin_set_id),
  FOREIGN KEY(run_key) REFERENCES analysis_runs(run_key) ON DELETE CASCADE
) STRICT;

CREATE TABLE generated_ranges (
  printed_key TEXT NOT NULL,
  generated_start INTEGER NOT NULL,
  generated_end INTEGER NOT NULL,
  function_key TEXT NOT NULL,
  ast_node_id TEXT,
  origin_set_id TEXT NOT NULL,
  view TEXT NOT NULL,
  PRIMARY KEY(printed_key, generated_start, generated_end, origin_set_id)
) STRICT;
CREATE INDEX generated_ranges_function ON generated_ranges(function_key, view);
CREATE INDEX generated_ranges_origin ON generated_ranges(origin_set_id);

CREATE TABLE diagnostics (
  diagnostic_id TEXT PRIMARY KEY,
  revision_key TEXT,
  run_key TEXT,
  artifact_id TEXT,
  function_key TEXT,
  stage TEXT NOT NULL,
  severity TEXT NOT NULL,
  code TEXT NOT NULL,
  detail_json TEXT NOT NULL
) STRICT;
CREATE INDEX diagnostics_scope ON diagnostics(revision_key, run_key, function_key, severity);

CREATE TABLE annotations (
  annotation_id TEXT PRIMARY KEY,
  entity_key TEXT NOT NULL,
  kind TEXT NOT NULL,
  value TEXT NOT NULL,
  revision INTEGER NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(entity_key, kind, revision)
) STRICT;

CREATE TABLE jobs (
  job_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  state TEXT NOT NULL,
  progress REAL NOT NULL,
  request_object TEXT NOT NULL,
  result_key TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

CREATE TABLE job_items (
  job_id TEXT NOT NULL,
  item_key TEXT NOT NULL,
  attempt_id TEXT,
  state TEXT NOT NULL,
  progress REAL NOT NULL,
  result_key TEXT,
  error_json TEXT,
  PRIMARY KEY(job_id, item_key),
  FOREIGN KEY(job_id) REFERENCES jobs(job_id) ON DELETE CASCADE
) STRICT;
CREATE UNIQUE INDEX job_items_attempt ON job_items(attempt_id) WHERE attempt_id IS NOT NULL;

CREATE TABLE search_records (
  revision_key TEXT NOT NULL,
  document_key TEXT NOT NULL,
  kind TEXT NOT NULL,
  entity_key TEXT,
  text TEXT NOT NULL,
  source_path TEXT,
  PRIMARY KEY(revision_key, document_key),
  FOREIGN KEY(revision_key) REFERENCES raw_snapshots(snapshot_id) ON DELETE CASCADE
) STRICT;
CREATE INDEX search_records_text ON search_records(text COLLATE NOCASE);

CREATE VIRTUAL TABLE search_documents USING fts5(
  revision_key UNINDEXED,
  document_key UNINDEXED,
  kind UNINDEXED,
  entity_key UNINDEXED,
  text,
  source_path,
  tokenize = 'unicode61 remove_diacritics 2'
);
`;

export const SCHEMA_V2 = `
CREATE TABLE index_progress (
  revision_key TEXT NOT NULL,
  stage TEXT NOT NULL,
  position INTEGER NOT NULL CHECK(position >= 0),
  updated_at TEXT NOT NULL,
  PRIMARY KEY(revision_key, stage),
  FOREIGN KEY(revision_key) REFERENCES raw_snapshots(snapshot_id) ON DELETE CASCADE
) STRICT;
`;

export const SCHEMA_V3 = `
CREATE INDEX references_source_global ON references_graph(source_key, relation, target_key, site_id);
CREATE INDEX references_target_global ON references_graph(target_key, relation, source_key, site_id);
`;

export const SCHEMA_V4 = `
DROP INDEX IF EXISTS references_source;
DROP INDEX IF EXISTS references_target;
DROP INDEX IF EXISTS references_source_global;
DROP INDEX IF EXISTS references_target_global;
DROP INDEX IF EXISTS references_target_text;
CREATE INDEX references_source_key ON references_graph(source_key);
CREATE INDEX references_target_key ON references_graph(target_key);
CREATE INDEX references_target_text_nonnull ON references_graph(target_text COLLATE NOCASE)
  WHERE target_text IS NOT NULL;
`;

export const SCHEMA_V5 = `
ALTER TABLE jobs ADD COLUMN priority INTEGER NOT NULL DEFAULT 0;
ALTER TABLE job_items ADD COLUMN request_json TEXT NOT NULL DEFAULT '{}';
ALTER TABLE job_items ADD COLUMN attempt_count INTEGER NOT NULL DEFAULT 0;
CREATE TABLE job_attempts (
  attempt_id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL,
  item_key TEXT NOT NULL,
  worker_pid INTEGER,
  state TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  peak_rss_bytes INTEGER NOT NULL DEFAULT 0,
  error_json TEXT,
  FOREIGN KEY(job_id, item_key) REFERENCES job_items(job_id, item_key) ON DELETE CASCADE
) STRICT;
CREATE INDEX jobs_state_priority ON jobs(state, priority DESC, created_at);
CREATE INDEX job_items_state ON job_items(job_id, state, item_key);
CREATE INDEX job_attempts_item ON job_attempts(job_id, item_key, started_at);
`;

export const SCHEMA_V6 = `
ALTER TABLE generated_ranges ADD COLUMN run_key TEXT REFERENCES analysis_runs(run_key) ON DELETE CASCADE;
CREATE INDEX generated_ranges_run_function ON generated_ranges(run_key, function_key, view);

CREATE TABLE printed_sources (
  printed_key TEXT PRIMARY KEY,
  run_key TEXT NOT NULL,
  source_path TEXT NOT NULL,
  byte_size INTEGER NOT NULL CHECK(byte_size >= 0),
  sha256 TEXT NOT NULL,
  FOREIGN KEY(run_key) REFERENCES analysis_runs(run_key) ON DELETE CASCADE
) STRICT;
CREATE INDEX printed_sources_run_path ON printed_sources(run_key, source_path);
`;

/**
 * Source mappings used to be expanded into origin_sets + generated_ranges. A large application
 * repeats millions of content hashes and JSON objects in those tables and their indexes. Schema 7
 * keeps only a small catalog in SQLite; immutable mapping facts live in content-addressed,
 * per-source binary packs next to the database.
 *
 * Legacy tables remain readable so opening an existing project is non-destructive.
 */
export const SCHEMA_V7 = `
CREATE TABLE source_mapping_packs (
  run_key TEXT NOT NULL,
  printed_key TEXT NOT NULL,
  pack_path TEXT NOT NULL,
  pack_sha256 TEXT NOT NULL,
  codec TEXT NOT NULL CHECK(codec = 'arkr-map-v1+br'),
  compressed_byte_size INTEGER NOT NULL CHECK(compressed_byte_size >= 0),
  uncompressed_byte_size INTEGER NOT NULL CHECK(uncompressed_byte_size >= 0),
  origin_set_count INTEGER NOT NULL CHECK(origin_set_count >= 0),
  generated_range_count INTEGER NOT NULL CHECK(generated_range_count >= 0),
  range_origin_relation_count INTEGER NOT NULL CHECK(range_origin_relation_count >= 0),
  PRIMARY KEY(run_key, printed_key),
  FOREIGN KEY(run_key) REFERENCES analysis_runs(run_key) ON DELETE CASCADE,
  FOREIGN KEY(printed_key) REFERENCES printed_sources(printed_key) ON DELETE CASCADE
) STRICT, WITHOUT ROWID;

CREATE TABLE source_mapping_functions (
  run_key TEXT NOT NULL,
  function_key TEXT NOT NULL,
  printed_key TEXT NOT NULL,
  PRIMARY KEY(run_key, function_key, printed_key),
  FOREIGN KEY(run_key, printed_key) REFERENCES source_mapping_packs(run_key, printed_key) ON DELETE CASCADE
) STRICT, WITHOUT ROWID;
`;

/**
 * Annotation rows become an append-only event log. The separate state table makes current overlay
 * reads cheap while history remains independent from analysis-run cleanup.
 */
export const SCHEMA_V8 = `
ALTER TABLE annotations ADD COLUMN operation TEXT NOT NULL DEFAULT 'set';
ALTER TABLE annotations ADD COLUMN previous_value TEXT;
ALTER TABLE annotations ADD COLUMN undo_of_revision INTEGER;
ALTER TABLE annotations ADD COLUMN undo_of_annotation_id TEXT;
ALTER TABLE annotations ADD COLUMN artifact_id TEXT;
ALTER TABLE annotations ADD COLUMN entity_kind TEXT;
ALTER TABLE annotations ADD COLUMN original_entity_id TEXT;

CREATE INDEX annotations_entity_history ON annotations(entity_key,kind,revision DESC);
CREATE INDEX annotations_undo_target ON annotations(undo_of_annotation_id) WHERE undo_of_annotation_id IS NOT NULL;

UPDATE annotations SET
  artifact_id=coalesce(artifact_id,(SELECT artifact_id FROM entities e WHERE e.entity_key=annotations.entity_key),''),
  entity_kind=coalesce(entity_kind,(SELECT raw_kind FROM entities e WHERE e.entity_key=annotations.entity_key),'function'),
  original_entity_id=coalesce(original_entity_id,
    (SELECT original_entity_id FROM entities e WHERE e.entity_key=annotations.entity_key),'');

CREATE TABLE annotation_state (
  entity_key TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('rename','comment')),
  value TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK(revision > 0),
  updated_at TEXT NOT NULL,
  artifact_id TEXT NOT NULL,
  entity_kind TEXT NOT NULL,
  original_entity_id TEXT NOT NULL,
  PRIMARY KEY(entity_key,kind)
) STRICT, WITHOUT ROWID;
CREATE INDEX annotation_state_value ON annotation_state(kind,value COLLATE NOCASE,entity_key);

INSERT INTO annotation_state(entity_key,kind,value,revision,updated_at,artifact_id,entity_kind,original_entity_id)
SELECT a.entity_key,a.kind,a.value,a.revision,a.updated_at,
       coalesce(a.artifact_id,e.artifact_id,''),coalesce(a.entity_kind,e.raw_kind,'function'),
       coalesce(a.original_entity_id,e.original_entity_id,'')
FROM annotations a LEFT JOIN entities e ON e.entity_key=a.entity_key
WHERE a.kind IN ('rename','comment') AND a.revision=(
  SELECT max(latest.revision) FROM annotations latest
  WHERE latest.entity_key=a.entity_key AND latest.kind=a.kind
);

INSERT INTO project_meta(key,value) VALUES('overlay_revision',
  coalesce((SELECT cast(max(revision) AS TEXT) FROM annotations),'0'))
ON CONFLICT(key) DO NOTHING;
`;

/**
 * The interactive baseline uses compact integer identities and one packed site list per logical
 * edge. It is deliberately independent from generated source and the legacy expanded Raw index.
 */
export const SCHEMA_V9 = `
CREATE TABLE baselines (
  baseline_id INTEGER PRIMARY KEY,
  baseline_key TEXT NOT NULL UNIQUE,
  artifact_id TEXT NOT NULL,
  catalog_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('indexing','complete','failed')),
  structure_complete INTEGER NOT NULL CHECK(structure_complete IN (0,1)),
  enumeration_complete INTEGER NOT NULL CHECK(enumeration_complete IN (0,1)),
  expected_functions INTEGER NOT NULL CHECK(expected_functions >= 0),
  indexed_functions INTEGER NOT NULL CHECK(indexed_functions >= 0),
  checkpoint_ordinal INTEGER NOT NULL CHECK(checkpoint_ordinal >= 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  error_json TEXT
) STRICT;
CREATE INDEX baselines_artifact_state ON baselines(artifact_id,state,updated_at);

CREATE TABLE baseline_entities (
  baseline_id INTEGER NOT NULL,
  local_id INTEGER NOT NULL CHECK(local_id > 0),
  entity_key TEXT NOT NULL,
  kind TEXT NOT NULL,
  raw_entity_id TEXT,
  parent_id INTEGER,
  display_name TEXT,
  source_path TEXT,
  flags INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(baseline_id,local_id),
  UNIQUE(baseline_id,entity_key),
  FOREIGN KEY(baseline_id) REFERENCES baselines(baseline_id) ON DELETE CASCADE,
  FOREIGN KEY(baseline_id,parent_id) REFERENCES baseline_entities(baseline_id,local_id)
) STRICT, WITHOUT ROWID;
CREATE INDEX baseline_entities_name ON baseline_entities(baseline_id,display_name COLLATE NOCASE,local_id);
CREATE INDEX baseline_entities_path ON baseline_entities(baseline_id,source_path COLLATE NOCASE,local_id);
CREATE INDEX baseline_entities_kind ON baseline_entities(baseline_id,kind,local_id);

CREATE TABLE baseline_strings (
  baseline_id INTEGER NOT NULL,
  entity_id INTEGER NOT NULL,
  display_text TEXT NOT NULL,
  decode_status TEXT NOT NULL,
  PRIMARY KEY(baseline_id,entity_id),
  FOREIGN KEY(baseline_id,entity_id) REFERENCES baseline_entities(baseline_id,local_id) ON DELETE CASCADE
) STRICT, WITHOUT ROWID;
CREATE INDEX baseline_strings_text ON baseline_strings(baseline_id,display_text COLLATE NOCASE,entity_id);

CREATE TABLE baseline_usages (
  baseline_id INTEGER NOT NULL,
  source_id INTEGER NOT NULL,
  target_id INTEGER NOT NULL CHECK(target_id >= 0),
  target_text TEXT NOT NULL DEFAULT '',
  relation TEXT NOT NULL,
  certainty TEXT NOT NULL CHECK(certainty IN ('exact','candidate','unresolved')),
  site_count INTEGER NOT NULL CHECK(site_count >= 0),
  site_pack BLOB NOT NULL,
  PRIMARY KEY(baseline_id,source_id,target_id,target_text,relation,certainty),
  FOREIGN KEY(baseline_id,source_id) REFERENCES baseline_entities(baseline_id,local_id) ON DELETE CASCADE
) STRICT, WITHOUT ROWID;
CREATE INDEX baseline_usages_target ON baseline_usages(baseline_id,target_id,relation,source_id);
`;

/**
 * Cross-package (HAP <-> HSP) workspace link edges. Stored separately from per-ABC baselines
 * so adding/removing packages never invalidates immutable per-ABC baseline indexes.
 */
export const SCHEMA_V10 = `
CREATE TABLE workspace_link_revisions (
  link_revision TEXT PRIMARY KEY,
  package_context_hash TEXT NOT NULL,
  link_policy_version INTEGER NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('linking','complete','failed')),
  source_baselines_json TEXT NOT NULL,
  edge_count INTEGER NOT NULL DEFAULT 0 CHECK(edge_count >= 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;
CREATE INDEX workspace_link_revisions_context ON workspace_link_revisions(package_context_hash, state, updated_at);

CREATE TABLE workspace_links (
  link_revision TEXT NOT NULL,
  source_baseline_key TEXT NOT NULL,
  source_entity_key TEXT NOT NULL,
  target_baseline_key TEXT NOT NULL,
  target_entity_key TEXT NOT NULL,
  target_text TEXT NOT NULL DEFAULT '',
  relation TEXT NOT NULL,
  certainty TEXT NOT NULL CHECK(certainty IN ('exact','candidate','unresolved')),
  site_count INTEGER NOT NULL CHECK(site_count >= 0),
  site_pack BLOB NOT NULL,
  PRIMARY KEY(link_revision, source_entity_key, target_entity_key, relation, certainty),
  FOREIGN KEY(link_revision) REFERENCES workspace_link_revisions(link_revision) ON DELETE CASCADE
) STRICT, WITHOUT ROWID;
CREATE INDEX workspace_links_source ON workspace_links(link_revision, source_entity_key, relation);
CREATE INDEX workspace_links_target ON workspace_links(link_revision, target_entity_key, relation);
`;
