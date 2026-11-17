import { PluginError, type ContextManifest } from "@arkreverse/plugin-sdk";

export interface ContextAnchor {
  readonly ref: string;
  readonly hash: string;
  readonly estimatedTokens: number;
}

export interface ContextItemInput {
  readonly kind: "summary" | "evidence" | "message" | "task";
  readonly ref: string;
  readonly hash: string;
  readonly estimatedTokens: number;
  readonly sourceRange?: { readonly start: number; readonly end: number };
}

export interface BuildContextManifestInput {
  readonly contextId: string;
  readonly sessionId: string;
  readonly epoch: number;
  readonly snapshotId: string;
  readonly modelProfileRevision: string;
  readonly promptVersion: string;
  readonly contextWindow: number;
  readonly maxOutputTokens: number;
  readonly anchors: readonly ContextAnchor[];
  readonly items: readonly ContextItemInput[];
  readonly estimateMethod: string;
}

export type ContextPressure = "normal" | "precompact" | "must-compact";

export interface BuiltContextManifest {
  readonly manifest: ContextManifest;
  readonly inputBudget: number;
  readonly estimatedInputTokens: number;
  readonly pressure: ContextPressure;
  readonly fits: boolean;
  readonly compactAt: number;
  readonly mustCompactAt: number;
}

const SAFETY_MARGIN_MIN = 4_096;

export function buildContextManifest(input: BuildContextManifestInput): BuiltContextManifest {
  if (!Number.isFinite(input.contextWindow) || input.contextWindow <= 0) {
    throw new PluginError("INVALID_ARGUMENT", "contextWindow must be positive");
  }
  const outputReserve = Math.max(0, Math.min(input.maxOutputTokens, input.contextWindow));
  const safety = Math.max(SAFETY_MARGIN_MIN, Math.ceil(input.contextWindow * 0.08));
  const inputBudget = input.contextWindow - outputReserve - safety;
  if (inputBudget <= 0) {
    throw new PluginError("CONTEXT_OVERFLOW", "Model context window cannot cover output and safety reserves", {
      details: { contextWindow: input.contextWindow, outputReserve, safety },
    });
  }
  const anchorTokens = input.anchors.reduce((sum, anchor) => sum + anchor.estimatedTokens, 0);
  const itemTokens = input.items.reduce((sum, item) => sum + item.estimatedTokens, 0);
  const estimatedInputTokens = anchorTokens + itemTokens;
  if (anchorTokens > inputBudget) {
    throw new PluginError("CONTEXT_OVERFLOW", "Fixed context anchors exceed the input budget", {
      details: { anchorTokens, inputBudget },
    });
  }
  const ratio = estimatedInputTokens / inputBudget;
  const pressure: ContextPressure = ratio >= 0.9 ? "must-compact" : ratio >= 0.75 ? "precompact" : "normal";
  const manifest: ContextManifest = {
    contextId: input.contextId,
    sessionId: input.sessionId,
    epoch: input.epoch,
    snapshotId: input.snapshotId,
    modelProfileRevision: input.modelProfileRevision,
    promptVersion: input.promptVersion,
    anchors: input.anchors.map(anchor => ({ ref: anchor.ref, hash: anchor.hash })),
    items: input.items.map(item => ({
      kind: item.kind,
      ref: item.ref,
      hash: item.hash,
      estimatedTokens: item.estimatedTokens,
      ...(item.sourceRange === undefined ? {} : { sourceRange: item.sourceRange }),
    })),
    estimatedInputTokens,
    outputReserve,
    contextWindow: input.contextWindow,
    estimateMethod: input.estimateMethod,
  };
  return {
    manifest,
    inputBudget,
    estimatedInputTokens,
    pressure,
    fits: estimatedInputTokens <= inputBudget,
    compactAt: Math.floor(inputBudget * 0.75),
    mustCompactAt: Math.floor(inputBudget * 0.9),
  };
}

export function assertManifestRefs(
  manifest: ContextManifest,
  requiredRefs: readonly string[],
): void {
  const available = new Set([
    ...manifest.anchors.map(anchor => anchor.ref),
    ...manifest.items.map(item => item.ref),
  ]);
  const missing = requiredRefs.filter(ref => !available.has(ref));
  if (missing.length > 0) {
    throw new PluginError("CONTEXT_OVERFLOW", "Required context references are missing from the manifest", {
      details: { missing },
    });
  }
}
