import { CodeCacheStore } from "@arkreverse/storage";
import { DecompilerCodeCacheService } from "./decompiler-code-cache-service.js";
import { SourceViewService } from "./source-view-service.js";
import type { SourceOutputMode, SourceResultV1 } from "@arkreverse/protocol";
import type { StreamingExportArtifactInput } from "./streaming-source-export-service.js";

export interface SourceTextSearchOptions {
  readonly sourceMode?: SourceOutputMode;
  readonly query: string;
  readonly caseSensitive?: boolean;
  readonly mode?: "substring" | "exact-line";
  readonly maxMatches?: number;
}

export interface CachedSourceSearchInput extends SourceTextSearchOptions {
  readonly artifacts: readonly StreamingExportArtifactInput[];
  readonly nameOverlaysBySourceUnit?: Readonly<Record<string, Readonly<Record<string, string>>>>;
  readonly overlayRevision?: number;
  readonly signal?: AbortSignal;
}

export interface ProgressiveSourceSearchInput extends CachedSourceSearchInput {
  readonly schedule?: import("./task-scheduler.js").WorkSchedule;
  readonly concurrency?: number;
  readonly writeProjectCache?: boolean;
  readonly nameOverlaysBySourceUnit?: Readonly<Record<string, Readonly<Record<string, string>>>>;
  readonly signal?: AbortSignal;
}

export interface SourceTextMatch {
  readonly sourceUnitKey: string;
  readonly logicalPath: string;
  readonly moduleName: string;
  readonly sourceId: string;
  readonly offset: number;
  readonly line: number;
  readonly column: number;
  readonly length: number;
  readonly preview: string;
}

export interface SourceSearchFailure {
  readonly sourceUnitKey: string;
  readonly logicalPath: string;
  readonly message: string;
}

export interface SourceSearchResultV1 {
  readonly schemaVersion: 1;
  readonly kind: "source-search-result";
  readonly scope: "cached-source" | "full-application-source";
  readonly query: string;
  readonly mode: "substring" | "exact-line";
  readonly caseSensitive: boolean;
  readonly matches: readonly SourceTextMatch[];
  readonly totalMatches: number;
  readonly matchesTruncated: boolean;
  readonly failures: readonly SourceSearchFailure[];
  readonly coverage: {
    readonly totalSourceUnits: number;
    readonly cachedSourceUnits: number;
    readonly generatedSourceUnits: number;
    readonly searchedSourceUnits: number;
    readonly missingSourceUnits: number;
    /** Complete for the selected scope; cached-source may still cover only part of the application. */
    readonly enumerationComplete: boolean;
    readonly applicationCoverageComplete: boolean;
  };
}

export interface SourceSearchProgress {
  readonly stage: "cached" | "generate" | "complete";
  readonly completedSourceUnits: number;
  readonly totalSourceUnits: number;
  readonly sourceUnitKey: string | null;
  readonly logicalPath: string | null;
  readonly matches: number;
  readonly failures: number;
}

interface SearchUnit {
  readonly artifact: StreamingExportArtifactInput;
  readonly sourceUnitKey: string;
  readonly logicalPath: string;
  readonly moduleName: string;
}

/** Layered final-source search. Baseline symbol/path/string/Xref search remains in ProjectQueryService. */
export class SourceSearchService {
  private readonly views: SourceViewService;
  constructor(cache: CodeCacheStore, decompiler: DecompilerCodeCacheService,
    private readonly onView?: (view: SourceResultV1) => Promise<void>) {
    this.views = new SourceViewService(cache, decompiler);
  }

  async searchCached(input: CachedSourceSearchInput,
                     onProgress?: (progress: SourceSearchProgress) => void): Promise<SourceSearchResultV1> {
    const options = validateOptions(input); const units = searchUnits(input.artifacts);
    const collector = new MatchCollector(options.maxMatches);
    const failures: SourceSearchFailure[] = []; let cached = 0;
    for (let index = 0; index < units.length; index += 1) {
      if (index % 16 === 0) await new Promise<void>(accept => setImmediate(accept));
      throwIfAborted(input.signal);
      const unit = units[index]!;
      try {
        const hit = await this.views.readCached({ ...unit.artifact, sourceUnitKey: unit.sourceUnitKey,
          mode: input.sourceMode ?? "readable-js", overlayRevision: input.overlayRevision ?? 0,
          nameOverlays: input.nameOverlaysBySourceUnit?.[unit.sourceUnitKey] ?? {} });
        if (hit !== null) {
          cached++;
          collector.add(searchText(hit.text, hit.sourceId, unit, options, collector.remaining));
        }
      } catch (error) { failures.push(failure(unit, error)); }
      onProgress?.(searchProgress("cached", index + 1, units.length, unit, collector.total, failures.length));
    }
    onProgress?.(searchProgress("complete", units.length, units.length, null, collector.total, failures.length));
    return result("cached-source", options, collector, failures, units.length, cached, 0, cached,
      units.length - cached, failures.length === 0, cached === units.length && failures.length === 0);
  }

  async searchFullApplication(input: ProgressiveSourceSearchInput,
                              onProgress?: (progress: SourceSearchProgress) => void): Promise<SourceSearchResultV1> {
    const options = validateOptions(input); const units = searchUnits(input.artifacts);
    const concurrency = boundedConcurrency(input.concurrency); const collector = new MatchCollector(options.maxMatches);
    const failures: SourceSearchFailure[] = []; let cached = 0; let generated = 0; let searched = 0; let completed = 0;
    await runBounded(units, concurrency, async (unit) => {
      await new Promise<void>(accept => setImmediate(accept));
      throwIfAborted(input.signal);
      try {
        const overlays = input.nameOverlaysBySourceUnit?.[unit.sourceUnitKey];
        let text: string; let sourceId: string;
        const hit = await this.views.readCached({ ...unit.artifact, sourceUnitKey: unit.sourceUnitKey,
          mode: input.sourceMode ?? "readable-js", overlayRevision: input.overlayRevision ?? 0, ...(overlays === undefined ? {} : { nameOverlays: overlays }) });
        if (hit !== null) { text = hit.text; sourceId = hit.sourceId; cached++;
          if (overlays === undefined || Object.keys(overlays).length === 0) await this.onView?.(hit); }
        else {
          const value = await this.generate(unit, input, overlays, onProgress, completed, units.length,
            collector.total, failures.length);
          text = value.result.text; sourceId = value.result.sourceId; generated++;
          if (overlays === undefined || Object.keys(overlays).length === 0) await this.onView?.(value.view);
        }
        collector.add(searchText(text, sourceId, unit, options, collector.remaining)); searched++;
      } catch (error) {
        if (input.signal?.aborted === true) throw input.signal.reason ?? new Error("Source search cancelled");
        failures.push(failure(unit, error));
      } finally {
        completed++;
        onProgress?.(searchProgress("cached", completed, units.length, unit, collector.total, failures.length));
      }
    });
    throwIfAborted(input.signal);
    onProgress?.(searchProgress("complete", completed, units.length, null, collector.total, failures.length));
    return result("full-application-source", options, collector, failures, units.length, cached, generated, searched,
      units.length - searched, failures.length === 0 && searched === units.length,
      failures.length === 0 && searched === units.length);
  }

  private async generate(unit: SearchUnit, input: ProgressiveSourceSearchInput,
                         overlays: Readonly<Record<string, string>> | undefined,
                         onProgress: ((progress: SourceSearchProgress) => void) | undefined,
                         completed: number, total: number, matches: number, failures: number) {
    onProgress?.(searchProgress("generate", completed, total, unit, matches, failures));
    const generate = () => this.views.getSource({ abcPath: unit.artifact.abcPath, catalog: unit.artifact.catalog,
      mode: input.sourceMode ?? "readable-js", overlayRevision: input.overlayRevision ?? 0,
      sourceUnitKey: unit.sourceUnitKey, cacheIdentity: unit.artifact.cacheIdentity,
      ...(unit.artifact.recoveryContext === undefined ? {} : { recoveryContext: unit.artifact.recoveryContext }),
      ...(unit.artifact.workerPath === undefined ? {} : { workerPath: unit.artifact.workerPath }),
      ...(input.signal === undefined ? {} : { signal: input.signal }),
      writeCache: input.writeProjectCache !== false,
      ...(overlays === undefined ? {} : { nameOverlays: overlays }) });
    return input.schedule === undefined ? generate() : input.schedule(unit.sourceUnitKey, generate);
  }
}

class MatchCollector {
  readonly values: SourceTextMatch[] = [];
  total = 0;
  constructor(readonly limit: number) {}
  get remaining(): number { return Math.max(0, this.limit - this.values.length); }
  add(result: { readonly values: readonly SourceTextMatch[]; readonly total: number }): void {
    this.total += result.total;
    const remaining = this.limit - this.values.length;
    if (remaining > 0) this.values.push(...result.values.slice(0, remaining));
  }
}

function searchText(text: string, sourceId: string, unit: SearchUnit,
                    options: ReturnType<typeof validateOptions>, captureLimit: number):
                    { readonly values: readonly SourceTextMatch[]; readonly total: number } {
  const starts = lineStarts(text); const matches: SourceTextMatch[] = []; let total = 0;
  if (options.mode === "exact-line") {
    for (let lineIndex = 0; lineIndex < starts.length; lineIndex += 1) {
      const start = starts[lineIndex]!; const end = lineIndex + 1 < starts.length ? starts[lineIndex + 1]! - 1 : text.length;
      const raw = text.slice(start, end).replace(/\r$/, "");
      const candidate = options.caseSensitive ? raw : raw.toLocaleLowerCase();
      if (candidate !== options.needle) continue;
      total++;
      if (matches.length < captureLimit)
        matches.push(match(unit, sourceId, start, lineIndex + 1, 0, raw.length, raw));
    }
    return { values: matches, total };
  }
  const haystack = options.caseSensitive ? text : text.toLocaleLowerCase();
  let offset = 0;
  while (offset <= haystack.length - options.needle.length) {
    const found = haystack.indexOf(options.needle, offset); if (found < 0) break;
    total++;
    const lineIndex = lineIndexAt(starts, found); const lineStart = starts[lineIndex]!;
    const lineEnd = lineIndex + 1 < starts.length ? starts[lineIndex + 1]! - 1 : text.length;
    if (matches.length < captureLimit) matches.push(match(unit, sourceId, found, lineIndex + 1, found - lineStart,
      options.query.length, text.slice(lineStart, lineEnd).replace(/\r$/, "")));
    offset = found + Math.max(1, options.needle.length);
  }
  return { values: matches, total };
}

function match(unit: SearchUnit, sourceId: string, offset: number, line: number, column: number,
               length: number, preview: string): SourceTextMatch {
  const compact = preview.length <= 500 ? preview : `${preview.slice(0, 497)}...`;
  return { sourceUnitKey: unit.sourceUnitKey, logicalPath: unit.logicalPath, moduleName: unit.moduleName,
    sourceId, offset, line, column, length, preview: compact };
}

function searchUnits(artifacts: readonly StreamingExportArtifactInput[]): SearchUnit[] {
  const output = artifacts.flatMap((artifact) => artifact.catalog.units.map((unit) => ({ artifact,
    sourceUnitKey: unit.sourceUnitKey, logicalPath: unit.logicalPath, moduleName: unit.moduleName })));
  if (new Set(output.map((item) => item.sourceUnitKey)).size !== output.length) {
    throw new Error("Source search inputs contain duplicate SourceUnitKey values");
  }
  return output.sort((a, b) => a.logicalPath.localeCompare(b.logicalPath) ||
    a.sourceUnitKey.localeCompare(b.sourceUnitKey));
}

function validateOptions(input: SourceTextSearchOptions) {
  const query = input.query;
  if (query.length === 0 || Buffer.byteLength(query, "utf8") > 4096) {
    throw new Error("Source search query must contain between 1 and 4096 UTF-8 bytes");
  }
  const caseSensitive = input.caseSensitive ?? true; const mode = input.mode ?? "substring";
  const maxMatches = input.maxMatches ?? 500;
  if (!Number.isSafeInteger(maxMatches) || maxMatches < 1 || maxMatches > 5_000) {
    throw new Error("maxMatches must be an integer between 1 and 5000");
  }
  return { query, needle: caseSensitive ? query : query.toLocaleLowerCase(), caseSensitive, mode, maxMatches };
}

function result(scope: SourceSearchResultV1["scope"], options: ReturnType<typeof validateOptions>,
                collector: MatchCollector, failures: SourceSearchFailure[], total: number, cached: number,
                generated: number, searched: number, missing: number, enumerationComplete: boolean,
                applicationCoverageComplete: boolean): SourceSearchResultV1 {
  return { schemaVersion: 1, kind: "source-search-result", scope, query: options.query, mode: options.mode,
    caseSensitive: options.caseSensitive,
    matches: collector.values.sort((a, b) => a.logicalPath.localeCompare(b.logicalPath) || a.offset - b.offset),
    totalMatches: collector.total, matchesTruncated: collector.total > collector.values.length,
    failures: failures.sort((a, b) => a.logicalPath.localeCompare(b.logicalPath)),
    coverage: { totalSourceUnits: total, cachedSourceUnits: cached, generatedSourceUnits: generated,
      searchedSourceUnits: searched, missingSourceUnits: missing, enumerationComplete, applicationCoverageComplete } };
}

function failure(unit: SearchUnit, error: unknown): SourceSearchFailure {
  return { sourceUnitKey: unit.sourceUnitKey, logicalPath: unit.logicalPath,
    message: error instanceof Error ? error.message : String(error) };
}

function searchProgress(stage: SourceSearchProgress["stage"], completedSourceUnits: number,
                        totalSourceUnits: number, unit: SearchUnit | null, matches: number,
                        failures: number): SourceSearchProgress {
  return { stage, completedSourceUnits, totalSourceUnits, sourceUnitKey: unit?.sourceUnitKey ?? null,
    logicalPath: unit?.logicalPath ?? null, matches, failures };
}

function lineStarts(text: string): number[] {
  const starts = [0];
  for (let index = 0; index < text.length; index++) if (text.charCodeAt(index) === 10) starts.push(index + 1);
  return starts;
}

function lineIndexAt(starts: readonly number[], offset: number): number {
  let low = 0; let high = starts.length;
  while (low + 1 < high) { const middle = Math.floor((low + high) / 2);
    if (starts[middle]! <= offset) low = middle; else high = middle; }
  return low;
}

async function runBounded<T>(values: readonly T[], concurrency: number,
                             action: (value: T) => Promise<void>): Promise<void> {
  let next = 0; let firstError: unknown;
  const workers = Array.from({ length: Math.min(concurrency, values.length) }, async () => {
    while (firstError === undefined) {
      const index = next++; if (index >= values.length) return;
      try { await action(values[index]!); } catch (error) { firstError ??= error; }
    }
  });
  await Promise.allSettled(workers);
  if (firstError !== undefined) throw firstError;
}

function boundedConcurrency(value?: number): number {
  const actual = value ?? 4;
  if (!Number.isSafeInteger(actual) || actual < 1 || actual > 16) {
    throw new Error("concurrency must be an integer between 1 and 16");
  }
  return actual;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted === true) throw signal.reason ?? new Error("Source search cancelled");
}
