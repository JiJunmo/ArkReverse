import { contract, count, object, text } from "./contract-validation.js";

export interface QueryPageV1<T> {
  readonly schemaVersion: 1;
  readonly kind: "query-page";
  /** Opaque identity of project revision + query + filters + ordering; never a display name. */
  readonly queryId: string;
  readonly snapshotRevision: string;
  readonly items: readonly T[];
  readonly returned: number;
  /** Exact total for this filtered scope, or null if it has not been counted. */
  readonly total: number | null;
  readonly hasMore: boolean;
  readonly nextCursor: string | null;
  /** Some results were dropped by a hard budget, not merely deferred to another page. */
  readonly truncated: boolean;
  readonly truncationReason: string | null;
  /** Describes the underlying indexed/searched scope, independently of page boundaries. */
  readonly scopeComplete: boolean;
}

/** Item validation is mandatory so protocol adapters cannot validate an envelope but trust its payload. */
export function assertQueryPage<T>(value: unknown, assertItem: (value: unknown) => asserts value is T,
                                  expected?: { readonly queryId: string; readonly snapshotRevision: string }):
asserts value is QueryPageV1<T> {
  const page = object(value, "query page");
  contract(page.schemaVersion === 1 && page.kind === "query-page", "unsupported query page contract");
  text(page.queryId, "queryId"); text(page.snapshotRevision, "snapshotRevision");
  if (expected !== undefined) {
    contract(page.queryId === expected.queryId && page.snapshotRevision === expected.snapshotRevision,
      "query page belongs to another query or snapshot");
  }
  contract(Array.isArray(page.items), "page.items must be an array"); page.items.forEach(assertItem);
  count(page.returned, "returned"); contract(page.returned === page.items.length, "returned must equal page length");
  if (page.total !== null) { count(page.total, "total"); contract(page.total >= page.returned, "total is smaller than this page"); }
  contract(typeof page.hasMore === "boolean" && typeof page.truncated === "boolean" &&
    typeof page.scopeComplete === "boolean", "page completeness fields must be booleans");
  if (page.hasMore) {
    text(page.nextCursor, "nextCursor"); contract(page.returned > 0, "continuation page must make progress");
  } else contract(page.nextCursor === null, "terminal page must not have a nextCursor");
  if (page.truncated) text(page.truncationReason, "truncationReason");
  else contract(page.truncationReason === null, "non-truncated page must not claim a truncation reason");
}
