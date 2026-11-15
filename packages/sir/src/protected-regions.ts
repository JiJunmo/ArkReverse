import type { SirFunction } from "./model.js";
import { planRegionWorkgraph } from "./region-workgraph.js";
export type { ProtectedRegion, ProtectedRegionPlan } from "./region-workgraph.js";
/** Compatibility entry for low-level output. Readable recovery uses the complete work graph. */
export function planProtectedRegions(fn: SirFunction, ignored: ReadonlySet<string>, selected: ReadonlyMap<string,string>,
  mergeCatch: (edgeIds: readonly string[], handler: string) => string | undefined,
  onReject?: (reason: string) => void) {
  return planRegionWorkgraph(fn, ignored, selected, mergeCatch, onReject, [], false);
}
