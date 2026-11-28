import { canonicalJson, digestOf } from "../domain/identity.js";
import type { AnalysisFinding, TraceStep, VerificationResult } from "../domain/analysis-result.js";

export interface FindingCandidate {
  readonly findingId: string;
  readonly rootCauseLocation: string;
  readonly missingControl: string;
  readonly impactBoundary: string;
  readonly preconditions: readonly string[];
  readonly traceIds: readonly string[];
  readonly securityEffect?: string;
  readonly steps?: readonly Pick<TraceStep, "functionEntityKey" | "pc">[];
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

export interface StoredFindingLike {
  readonly findingId: string;
  readonly taskId: string;
  readonly finding: AnalysisFinding;
  readonly verification: VerificationResult | null;
}

const VERIFICATION_RANK: Readonly<Record<string, number>> = {
  "confirmed-dynamic": 4,
  "supported-static": 3,
  candidate: 2,
  "needs-evidence": 1,
  rejected: 0,
};

function stepFunctionKeys(candidate: FindingCandidate): readonly string[] {
  if (!Array.isArray(candidate.steps)) return [];
  return candidate.steps
    .map(step => step.functionEntityKey?.trim() ?? "")
    .filter(key => key.length > 0);
}

function sameStructuredRootCause(left: FindingCandidate, right: FindingCandidate): boolean {
  const leftFns = stepFunctionKeys(left);
  const rightFns = stepFunctionKeys(right);
  if (leftFns.length === 0 || rightFns.length === 0) return false;
  const leftSink = leftFns[leftFns.length - 1]!;
  const rightSink = rightFns[rightFns.length - 1]!;
  if (leftSink !== rightSink) return false;

  const leftEffect = (left.securityEffect ?? "").trim().toLowerCase();
  const rightEffect = (right.securityEffect ?? "").trim().toLowerCase();
  if (leftEffect === rightEffect) return true;

  // Different LLM tasks may classify the same bridge->sink vulnerability under adjacent effects
  // (e.g. sensitive-data-leak vs privileged-action-execution); merge when they also share an
  // intermediate chain function leading into the exact same sink function.
  const leftChain = new Set(leftFns.slice(0, -1).filter(fn => fn !== leftSink));
  for (const fn of rightFns.slice(0, -1)) {
    if (fn !== rightSink && leftChain.has(fn)) return true;
  }
  return false;
}

export function mergeFindings(candidates: readonly FindingCandidate[]): MergeResult {
  for (const candidate of candidates) {
    if (candidate.findingId.length === 0) throw new TypeError("findingId must not be empty");
  }
  const n = candidates.length;
  const parent = Array.from({ length: n }, (_, index) => index);
  const find = (index: number): number => {
    let root = index;
    while (parent[root] !== root) root = parent[root]!;
    let curr = index;
    while (parent[curr] !== root) {
      const next = parent[curr]!;
      parent[curr] = root;
      curr = next;
    }
    return root;
  };
  const union = (a: number, b: number): void => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[Math.max(ra, rb)] = Math.min(ra, rb);
  };

  const exactKeyByIndex = candidates.map(candidate => canonicalJson({
    rootCauseLocation: candidate.rootCauseLocation,
    missingControl: candidate.missingControl,
    impactBoundary: candidate.impactBoundary,
  }));
  const firstByExactKey = new Map<string, number>();
  for (let i = 0; i < n; i++) {
    const key = exactKeyByIndex[i]!;
    const existing = firstByExactKey.get(key);
    if (existing !== undefined) union(existing, i);
    else firstByExactKey.set(key, i);
  }

  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      if (find(i) === find(j)) continue;
      if (sameStructuredRootCause(candidates[i]!, candidates[j]!)) union(i, j);
    }
  }

  const buckets = new Map<number, number[]>();
  for (let i = 0; i < n; i++) {
    const root = find(i);
    const list = buckets.get(root);
    if (list) list.push(i);
    else buckets.set(root, [i]);
  }

  const mapping: Record<string, string> = {};
  const merged: MergeGroup[] = [];
  for (const indices of buckets.values()) {
    const members = indices.map(i => candidates[i]!);
    const representative = [...members].sort((a, b) =>
      stepFunctionKeys(b).length - stepFunctionKeys(a).length || a.findingId.localeCompare(b.findingId),
    )[0]!;
    const hasSteps = members.some(member => stepFunctionKeys(member).length > 0);
    const groupId = hasSteps
      ? `finding-group:${digestOf({
        sinkFunctions: [...new Set(members.map(m => stepFunctionKeys(m).at(-1)).filter(Boolean))].sort(),
        securityEffects: [...new Set(members.map(m => (m.securityEffect ?? "").trim().toLowerCase()).filter(Boolean))].sort(),
      }).slice(0, 16)}`
      : `finding-group:${canonicalJson({
        rootCauseLocation: representative.rootCauseLocation,
        missingControl: representative.missingControl,
        impactBoundary: representative.impactBoundary,
      })}`;
    const preconditions = new Set<string>();
    const traceIds = new Set<string>();
    const findingIds: string[] = [];
    for (const member of members) {
      findingIds.push(member.findingId);
      mapping[member.findingId] = groupId;
      for (const precondition of member.preconditions) preconditions.add(precondition);
      for (const traceId of member.traceIds) traceIds.add(traceId);
    }
    merged.push({
      groupId,
      rootCauseLocation: representative.rootCauseLocation,
      missingControl: representative.missingControl,
      impactBoundary: representative.impactBoundary,
      findingIds: findingIds.sort(),
      preconditions: [...preconditions].sort(),
      traceIds: [...traceIds].sort(),
    });
  }
  merged.sort((left, right) => left.groupId.localeCompare(right.groupId));
  return { groups: merged, mapping };
}

export function pickGroupRepresentative<T extends StoredFindingLike>(members: readonly T[]): T {
  return [...members].sort((a, b) => {
    const rankDiff = (VERIFICATION_RANK[b.verification?.status ?? "candidate"] ?? 0)
      - (VERIFICATION_RANK[a.verification?.status ?? "candidate"] ?? 0);
    if (rankDiff !== 0) return rankDiff;
    const stepDiff = (b.finding.steps?.length ?? 0) - (a.finding.steps?.length ?? 0);
    if (stepDiff !== 0) return stepDiff;
    const evDiff = b.finding.evidence.length - a.finding.evidence.length;
    if (evDiff !== 0) return evDiff;
    return a.findingId.localeCompare(b.findingId);
  })[0]!;
}

export function consolidateGroupFinding(group: MergeGroup, members: readonly StoredFindingLike[]): {
  readonly representative: StoredFindingLike;
  readonly finding: AnalysisFinding;
  readonly status: NonNullable<VerificationResult["status"]> | "candidate";
  readonly counterEvidence: readonly string[];
  readonly taskIds: readonly string[];
} {
  const representative = pickGroupRepresentative(members);
  const status = representative.verification?.status ?? "candidate";

  const seenStep = new Set<string>();
  const steps: TraceStep[] = [];
  const orderedMembers = [representative, ...members.filter(m => m.findingId !== representative.findingId)];
  for (const member of orderedMembers) {
    for (const step of member.finding.steps ?? []) {
      const key = `${step.artifactId}|${step.functionEntityKey}|${step.pc ?? ""}`;
      if (seenStep.has(key)) continue;
      seenStep.add(key);
      steps.push(step);
    }
  }

  const seenEvidence = new Set<string>();
  const evidence = [];
  for (const member of orderedMembers) {
    for (const ref of member.finding.evidence) {
      if (seenEvidence.has(ref.evidenceId)) continue;
      seenEvidence.add(ref.evidenceId);
      evidence.push(ref);
    }
  }

  const winningRank = VERIFICATION_RANK[status] ?? 0;
  const verificationReasons = orderedMembers
    .filter(m => m.verification?.reason && (VERIFICATION_RANK[m.verification.status] ?? 0) >= winningRank)
    .map(m => m.verification!.reason);
  const counterEvidence = [
    ...new Set([
      ...orderedMembers.flatMap(m => m.finding.counterEvidence),
      ...verificationReasons,
    ]),
  ];

  const finding: AnalysisFinding = {
    ...representative.finding,
    preconditions: group.preconditions,
    traceIds: group.traceIds,
    ...(steps.length > 0 ? { steps } : {}),
    evidence,
    counterEvidence,
  };
  return {
    representative,
    finding,
    status,
    counterEvidence,
    taskIds: [...new Set(members.map(m => m.taskId))],
  };
}
