import { canonicalHash } from "@arkreverse/sir";
import { ProjectQueryError } from "./project-query-service.js";

export function queryIdentity(query: unknown): string { return canonicalHash(query); }
export function readQueryCursor(cursor: string | undefined, queryId: string, revision: string):
  { readonly artifact: number; readonly offset: number; readonly site: number } {
  if (cursor === undefined) return { artifact: 0, offset: 0, site: 0 };
  let value;
  try { value = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")); }
  catch { throw new ProjectQueryError("INVALID_CURSOR", "Malformed query cursor"); }
  if (value?.version !== 1 || typeof value.queryId !== "string" || typeof value.revision !== "string" ||
      ![value.artifact, value.offset, value.site].every(item => Number.isSafeInteger(item) && item >= 0))
    throw new ProjectQueryError("INVALID_CURSOR", "Malformed query cursor fields");
  if (value.queryId !== queryId) throw new ProjectQueryError("INVALID_CURSOR", "Cursor query/filter differs");
  if (value.revision !== revision) throw new ProjectQueryError("STALE_CURSOR", "Index or result revision changed");
  return value;
}
export function writeQueryCursor(queryId: string, revision: string, artifact: number, offset: number, site = 0): string {
  return Buffer.from(JSON.stringify({ version: 1, queryId, revision, artifact, offset, site })).toString("base64url");
}
