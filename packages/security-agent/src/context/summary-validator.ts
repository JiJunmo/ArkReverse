import { PluginError } from "@arkreverse/plugin-sdk";

export interface SummaryFact {
  readonly claim: string;
  readonly evidenceIds: readonly string[];
  readonly scope: string;
}

export interface SummaryHypothesis {
  readonly claim: string;
  readonly requiredEvidence: readonly string[];
}

export interface SummaryUnresolved {
  readonly workId: string;
  readonly reason: string;
}

export interface SummaryV1 {
  readonly schemaVersion: 1;
  readonly sourceRefs: readonly string[];
  readonly facts: readonly SummaryFact[];
  readonly hypotheses: readonly SummaryHypothesis[];
  readonly counterEvidence: readonly SummaryFact[];
  readonly unresolved: readonly SummaryUnresolved[];
  readonly conditions: readonly string[];
  readonly retainedIds: readonly string[];
}

export interface SummaryExpectations {
  readonly availableSourceRefs: ReadonlySet<string>;
  readonly knownEvidenceIds: ReadonlySet<string>;
  readonly requiredRetainedIds: ReadonlySet<string>;
  readonly requiredSourceRefs?: ReadonlySet<string>;
  readonly requiredWorkIds?: ReadonlySet<string>;
  readonly allowedRetainedIds?: ReadonlySet<string>;
  readonly maxBytes?: number;
}

export interface SummaryValidation {
  readonly ok: boolean;
  readonly errors: readonly string[];
  readonly summary: SummaryV1 | null;
}

export function validateSummary(value: unknown, expectations: SummaryExpectations): SummaryValidation {
  const errors: string[] = [];
  const summary = parseSummary(value, errors);
  if (summary === null) return { ok: false, errors, summary: null };

  for (const ref of summary.sourceRefs) {
    if (!expectations.availableSourceRefs.has(ref)) errors.push(`source-ref-missing:${ref}`);
  }
  for (const ref of expectations.requiredSourceRefs ?? []) {
    if (!summary.sourceRefs.includes(ref)) errors.push(`source-ref-required:${ref}`);
  }
  for (const fact of [...summary.facts, ...summary.counterEvidence]) {
    if (fact.evidenceIds.length === 0) errors.push(`fact-evidence-empty:${fact.claim}`);
    for (const id of fact.evidenceIds) {
      if (!expectations.knownEvidenceIds.has(id)) errors.push(`evidence-id-missing:${id}`);
    }
  }
  const retained = new Set(summary.retainedIds);
  for (const id of retained) {
    if (expectations.allowedRetainedIds && !expectations.allowedRetainedIds.has(id)) errors.push(`retained-id-unknown:${id}`);
  }
  for (const id of expectations.requiredRetainedIds) {
    if (!retained.has(id)) errors.push(`retained-id-missing:${id}`);
  }
  const unresolved = new Set(summary.unresolved.map(work => work.workId));
  for (const id of expectations.requiredWorkIds ?? []) {
    if (!unresolved.has(id)) errors.push(`unresolved-work-missing:${id}`);
  }
  if (expectations.maxBytes !== undefined) {
    const bytes = new TextEncoder().encode(JSON.stringify(summary)).byteLength;
    if (bytes > expectations.maxBytes) errors.push(`size-exceeded:${bytes}`);
  }
  return { ok: errors.length === 0, errors, summary };
}

export function assertValidSummary(value: unknown, expectations: SummaryExpectations): SummaryV1 {
  const result = validateSummary(value, expectations);
  if (!result.ok || result.summary === null) {
    throw new PluginError("INVALID_ARGUMENT", "Summary failed validation", {
      details: { errors: result.errors },
    });
  }
  return result.summary;
}

function parseSummary(value: unknown, errors: string[]): SummaryV1 | null {
  if (typeof value !== "object" || value === null) {
    errors.push("schema-invalid:not-an-object");
    return null;
  }
  const record = value as Record<string, unknown>;
  if (record.schemaVersion !== 1) errors.push("schema-invalid:version");
  const sourceRefs = stringArray(record.sourceRefs, "sourceRefs", errors);
  const conditions = stringArray(record.conditions, "conditions", errors);
  const retainedIds = stringArray(record.retainedIds, "retainedIds", errors);
  const facts = factsArray(record.facts, "facts", errors);
  const counterEvidence = factsArray(record.counterEvidence, "counterEvidence", errors);
  const hypotheses = hypothesesArray(record.hypotheses, errors);
  const unresolved = unresolvedArray(record.unresolved, errors);
  if (sourceRefs === null || conditions === null || retainedIds === null || facts === null
    || counterEvidence === null || hypotheses === null || unresolved === null) return null;
  return {
    schemaVersion: 1,
    sourceRefs,
    facts,
    hypotheses,
    counterEvidence,
    unresolved,
    conditions,
    retainedIds,
  };
}

function stringArray(value: unknown, field: string, errors: string[]): string[] | null {
  if (!Array.isArray(value) || value.some(entry => typeof entry !== "string" || entry.length === 0)) {
    errors.push(`schema-invalid:${field}`);
    return null;
  }
  return [...value] as string[];
}

function factsArray(value: unknown, field: string, errors: string[]): SummaryFact[] | null {
  if (!Array.isArray(value)) {
    errors.push(`schema-invalid:${field}`);
    return null;
  }
  const facts: SummaryFact[] = [];
  for (const entry of value) {
    if (typeof entry !== "object" || entry === null) {
      errors.push(`schema-invalid:${field}`);
      return null;
    }
    const record = entry as Record<string, unknown>;
    if (typeof record.claim !== "string" || typeof record.scope !== "string" || !Array.isArray(record.evidenceIds)
      || record.evidenceIds.some(id => typeof id !== "string")) {
      errors.push(`schema-invalid:${field}`);
      return null;
    }
    facts.push({
      claim: record.claim,
      scope: record.scope,
      evidenceIds: [...record.evidenceIds] as string[],
    });
  }
  return facts;
}

function hypothesesArray(value: unknown, errors: string[]): SummaryHypothesis[] | null {
  if (!Array.isArray(value)) {
    errors.push("schema-invalid:hypotheses");
    return null;
  }
  const hypotheses: SummaryHypothesis[] = [];
  for (const entry of value) {
    if (typeof entry !== "object" || entry === null) {
      errors.push("schema-invalid:hypotheses");
      return null;
    }
    const record = entry as Record<string, unknown>;
    if (typeof record.claim !== "string" || !Array.isArray(record.requiredEvidence)
      || record.requiredEvidence.some(item => typeof item !== "string")) {
      errors.push("schema-invalid:hypotheses");
      return null;
    }
    hypotheses.push({ claim: record.claim, requiredEvidence: [...record.requiredEvidence] as string[] });
  }
  return hypotheses;
}

function unresolvedArray(value: unknown, errors: string[]): SummaryUnresolved[] | null {
  if (!Array.isArray(value)) {
    errors.push("schema-invalid:unresolved");
    return null;
  }
  const unresolved: SummaryUnresolved[] = [];
  for (const entry of value) {
    if (typeof entry !== "object" || entry === null) {
      errors.push("schema-invalid:unresolved");
      return null;
    }
    const record = entry as Record<string, unknown>;
    if (typeof record.workId !== "string" || typeof record.reason !== "string") {
      errors.push("schema-invalid:unresolved");
      return null;
    }
    unresolved.push({ workId: record.workId, reason: record.reason });
  }
  return unresolved;
}
