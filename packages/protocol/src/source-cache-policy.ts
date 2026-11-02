import { assertSourceResult, createSourceViewCacheKey, type SourceResultV1,
  type SourceViewIdentityV1 } from "./source-result.js";

export type SourceViewCacheDecisionV1 =
  | { readonly decision: "hit"; readonly result: SourceResultV1 }
  | { readonly decision: "legacy-input-only"; readonly reason: "legacy-runtime-js-requires-validation" }
  | { readonly decision: "miss"; readonly reason: "unknown-format" | "invalid-result" | "identity-mismatch" };

/**
 * Reads nothing and mutates nothing. Legacy is only a candidate input: the caller must use the old
 * validated loader to check artifact/unit/cache metadata and spans before applying a new view pass.
 * Even a low-level-js request cannot directly accept a legacy readable-js-labelled result.
 */
export function classifySourceViewCache(value: unknown, expected: SourceViewIdentityV1): SourceViewCacheDecisionV1 {
  const expectedKey = createSourceViewCacheKey(expected);
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return { decision: "miss", reason: "unknown-format" };
  const entry = value as Record<string, unknown>;
  if (entry.schemaVersion === 1 && (entry.kind === "decompiled-source-unit" ||
      entry.kind === "decompiled-source-unit-cache-metadata"))
    return { decision: "legacy-input-only", reason: "legacy-runtime-js-requires-validation" };
  if (entry.kind !== "source-view-result" || entry.schemaVersion !== 1)
    return { decision: "miss", reason: "unknown-format" };
  try { assertSourceResult(value); }
  catch { return { decision: "miss", reason: "invalid-result" }; }
  if (createSourceViewCacheKey(value.identity) !== expectedKey)
    return { decision: "miss", reason: "identity-mismatch" };
  return { decision: "hit", result: value };
}
