import { canonicalJson } from "../domain/identity.js";

export interface FindingCandidate {
  readonly findingId: string;
  readonly rootCauseLocation: string;
  readonly missingControl: string;
  readonly impactBoundary: string;
  readonly preconditions: readonly string[];
  readonly traceIds: readonly string[];
}

export interface MergeGroup {
  readonly groupId: string;
  readonly rootCauseLocation: string;
  readonly missingControl: string;
  readonly impactBoundary: string;
  readonly findingIds: readonly string[];
  readonly preconditions: readonly string[];
  readonly traceIds: readonly string[];
}

export interface MergeResult {
  readonly groups: readonly MergeGroup[];
  readonly mapping: Readonly<Record<string, string>>;
}

export function mergeFindings(candidates: readonly FindingCandidate[]): MergeResult {
  const groups = new Map<string, {
    rootCauseLocation: string;
    missingControl: string;
    impactBoundary: string;
    findingIds: string[];
    preconditions: Set<string>;
    traceIds: Set<string>;
  }>();
  for (const candidate of candidates) {
    if (candidate.findingId.length === 0) throw new TypeError("findingId must not be empty");
    const key = canonicalJson({
      rootCauseLocation: candidate.rootCauseLocation,
      missingControl: candidate.missingControl,
      impactBoundary: candidate.impactBoundary,
    });
    let group = groups.get(key);
    if (group === undefined) {
      group = {
        rootCauseLocation: candidate.rootCauseLocation,
        missingControl: candidate.missingControl,
        impactBoundary: candidate.impactBoundary,
        findingIds: [],
        preconditions: new Set(),
        traceIds: new Set(),
      };
      groups.set(key, group);
    }
    group.findingIds.push(candidate.findingId);
    for (const precondition of candidate.preconditions) group.preconditions.add(precondition);
    for (const traceId of candidate.traceIds) group.traceIds.add(traceId);
  }

  const mapping: Record<string, string> = {};
  const merged: MergeGroup[] = [];
  for (const [key, group] of groups) {
    const groupId = `finding-group:${key}`;
    for (const findingId of group.findingIds) mapping[findingId] = groupId;
    merged.push({
      groupId,
      rootCauseLocation: group.rootCauseLocation,
      missingControl: group.missingControl,
      impactBoundary: group.impactBoundary,
      findingIds: [...group.findingIds].sort(),
      preconditions: [...group.preconditions].sort(),
      traceIds: [...group.traceIds].sort(),
    });
  }
  merged.sort((left, right) => left.groupId.localeCompare(right.groupId));
  return { groups: merged, mapping };
}
