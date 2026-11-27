import { createHash } from "node:crypto";
import { createCodeCacheKey, isSha256Digest, type CodeCacheKeyInput, type Sha256Digest } from "./analysis-identity.js";
import { assertSourceCoverage, assertSourceDiagnostic, FUNCTION_SOURCE_STATES, type FunctionSourceState,
  type SourceCoverageV1, type SourceDiagnosticV1 } from "./analysis-quality.js";
import { contract, count, member, object, text } from "./contract-validation.js";
import { assertSourceOrigin, assertSourceTextRange, assertSymbolOccurrence,
  type SourceOriginV1, type SourceTextRangeV1, type SymbolOccurrenceV1 } from "./source-location.js";

export interface SourceViewIdentityV1 extends CodeCacheKeyInput {
  readonly artifactId: Sha256Digest;
  readonly projectRevision: string;
  /** Includes the readable transform and metadata-generation rules, not just the core printer. */
  readonly viewBuildId: string;
  readonly overlayRevision: number;
  readonly overlayId: Sha256Digest | null;
}

export interface SourceFunctionResultV1 {
  readonly entityKey: string;
  readonly displayName: string;
  readonly state: Exclude<FunctionSourceState, "not-generated" | "generating">;
  /** Null for placeholders/unsupported/no-body, or generated functions whose body was inlined with no standalone span. */
  readonly bodyRange: SourceTextRangeV1 | null;
  readonly inlined?: boolean;
  readonly diagnostics: readonly SourceDiagnosticV1[];
  readonly scope?: SourceFunctionScopeV1;
}

/** Allocation-site evidence; environment IDs identify static frames, never runtime instances. */
export interface SourceFunctionScopeV1 {
  readonly parentEntityKey: string | null;
  readonly placement: "nested" | "independent";
  readonly creationSites: readonly {readonly ownerEntityKey:string;readonly environmentId:string|null;
    readonly offsetKind?: "source-utf16" | "ast-order";
    /** Legacy UTF-16 position, or traversal position when offsetKind is ast-order. Never a PC. */
    readonly offset:number;readonly kind:"function"|"class"|"method"}[];
  readonly captures: readonly {readonly environmentId:string;readonly slot:number;readonly binding:string|null;
    readonly access:"read"|"write"}[];
  readonly reasons:readonly string[];
}

export interface SourceResultV1 {
  readonly schemaVersion: 1;
  readonly kind: "source-view-result";
  readonly identity: SourceViewIdentityV1;
  readonly sourceId: Sha256Digest;
  readonly logicalPath: string;
  readonly language: "javascript";
  readonly text: string;
  readonly syntax: "valid" | "invalid" | "not-checked";
  readonly functions: readonly SourceFunctionResultV1[];
  readonly classNames?: readonly SourceClassNameEvidenceV1[];
  readonly coverage: SourceCoverageV1;
  readonly diagnostics: readonly SourceDiagnosticV1[];
  readonly symbols: readonly SymbolOccurrenceV1[];
  readonly origins: readonly SourceOriginV1[];
}

/** Public aliases are module-slot evidence, not a claim about the original class declaration name. */
export interface SourceClassNameEvidenceV1 {
  readonly constructorEntityKey:string;
  readonly originalName:string;
  readonly publicNames:readonly string[];
}

export function assertSourceViewIdentity(value: unknown): asserts value is SourceViewIdentityV1 {
  const identity = object(value, "source identity");
  // Validates every existing baseline/semantic/printer/output-mode compatibility field.
  createCodeCacheKey(identity as unknown as CodeCacheKeyInput);
  contract(isSha256Digest(identity.artifactId), "source identity artifactId must be a digest");
  text(identity.projectRevision, "projectRevision"); text(identity.viewBuildId, "viewBuildId");
  count(identity.overlayRevision, "overlayRevision");
  contract(identity.overlayId === null || typeof identity.overlayId === "string" && /^sha256:[0-9a-f]{64}$/.test(identity.overlayId),
    "overlayId must be a digest or null");
}

/** Separate namespace: v0.1.0 readable-js cache entries cannot be a new source-view hit. */
export function createSourceViewCacheKey(identity: SourceViewIdentityV1): `source-view-cache:v1:sha256:${string}` {
  assertSourceViewIdentity(identity);
  return `source-view-cache:v1:sha256:${hash(["arkreverse-source-view-cache", 1, identityFields(identity)])}`;
}

/** Output text, mode, overlay, input revision and rendering build all participate in position identity. */
export function createSourceViewId(identity: SourceViewIdentityV1, content: string): Sha256Digest {
  assertSourceViewIdentity(identity); contract(typeof content === "string", "source text must be a string");
  return `sha256:${hash(["arkreverse-source-view-text", 1, identityFields(identity), content])}`;
}

export function assertSourceResult(value: unknown): asserts value is SourceResultV1 {
  const result = object(value, "source result");
  contract(result.schemaVersion === 1 && result.kind === "source-view-result", "unsupported source result contract");
  assertSourceViewIdentity(result.identity); text(result.logicalPath, "logicalPath");
  contract(result.language === "javascript" && typeof result.text === "string", "source result requires JavaScript text");
  const content = result.text;
  const sourceId = createSourceViewId(result.identity, content);
  contract(result.sourceId === sourceId, "sourceId does not match text and view identity");
  member(result.syntax, ["valid", "invalid", "not-checked"], "syntax");
  assertSourceCoverage(result.coverage);
  contract(Array.isArray(result.functions), "functions must be an array");
  const keys = new Set<string>();
  const counts: Record<FunctionSourceState, number> = {
    "not-generated": 0, generating: 0, generated: 0, unsupported: 0, failed: 0, "no-body": 0,
  };
  for (const value of result.functions) {
    const fn = object(value, "function result"); text(fn.entityKey, "function entityKey"); text(fn.displayName, "displayName");
    contract(!keys.has(fn.entityKey), "duplicate function entityKey"); keys.add(fn.entityKey);
    member(fn.state, ["generated", "unsupported", "failed", "no-body"], "function state"); counts[fn.state]++;
    contract(Array.isArray(fn.diagnostics), "function diagnostics must be an array");
    for (const item of fn.diagnostics) {
      assertSourceDiagnostic(item);
      contract(item.functionEntityKey === fn.entityKey, "function diagnostic belongs to another entity");
    }
    if(fn.scope!==undefined){
      const scope=object(fn.scope,"function scope");member(scope.placement,["nested","independent"],"scope placement");
      if(scope.parentEntityKey!==null)text(scope.parentEntityKey,"scope parentEntityKey");
      contract(scope.parentEntityKey!==fn.entityKey,"a function cannot own itself");
      contract(Array.isArray(scope.creationSites)&&Array.isArray(scope.captures)&&Array.isArray(scope.reasons),"scope facts must be arrays");
      for(const value of scope.creationSites){const site=object(value,"creation site");text(site.ownerEntityKey,"creation owner");count(site.offset,"creation offset");
        if(site.offsetKind!==undefined)member(site.offsetKind,["source-utf16","ast-order"],"creation offset kind");
        member(site.kind,["function","class","method"],"creation kind");if(site.environmentId!==null)text(site.environmentId,"creation environment");}
      for(const value of scope.captures){const capture=object(value,"capture");text(capture.environmentId,"capture environment");count(capture.slot,"capture slot");
        member(capture.access,["read","write"],"capture access");if(capture.binding!==null)text(capture.binding,"capture binding");}
      for(const reason of scope.reasons)text(reason,"scope reason");
      if(scope.placement==="nested")contract(scope.parentEntityKey!==null&&scope.creationSites.length===1&&scope.reasons.length===0,"nested functions require one proven creation site");
    }
    if (fn.state === "generated") {
      if (fn.inlined !== undefined) contract(typeof fn.inlined === "boolean", "function inlined flag must be boolean");
      if (!fn.inlined || fn.bodyRange !== null) assertSourceTextRange(fn.bodyRange, sourceId, content);
      contract(result.syntax === "valid", "generated functions require checked valid syntax");
    } else {
      contract(fn.bodyRange === null, "placeholder/unsupported/failed/no-body cannot claim generated code");
      if (fn.state === "unsupported" || fn.state === "failed")
        contract(fn.diagnostics.length > 0, "unsupported/failed functions require a diagnostic");
    }
  }
  const functionsByKey=new Map((result.functions as unknown as SourceFunctionResultV1[]).map(fn=>[fn.entityKey,fn]));
  if(result.classNames!==undefined){
    contract(Array.isArray(result.classNames),"classNames must be an array");const constructors=new Set<string>();
    for(const value of result.classNames){const fact=object(value,"class name evidence");text(fact.constructorEntityKey,"class constructor");text(fact.originalName,"original class name");
      contract(keys.has(fact.constructorEntityKey)&&!constructors.has(fact.constructorEntityKey),"class name evidence must identify one current constructor");constructors.add(fact.constructorEntityKey);
      contract(Array.isArray(fact.publicNames),"public class names must be an array");for(const name of fact.publicNames)text(name,"public class name");
      contract(new Set(fact.publicNames).size===fact.publicNames.length&&!fact.publicNames.includes("default"),"public class names must be unique named exports");
    }
  }
  for(const fn of functionsByKey.values())if(fn.scope){
    const scope=fn.scope,parent=scope.parentEntityKey===null?undefined:functionsByKey.get(scope.parentEntityKey);
    contract(scope.parentEntityKey===null||parent!==undefined,"scope parent belongs to another source unit");
    contract(scope.creationSites.every(site=>keys.has(site.ownerEntityKey)),"creation owner belongs to another source unit");
    const seen=new Set([fn.entityKey]);let ancestor=parent;
    while(ancestor){contract(!seen.has(ancestor.entityKey),"function ownership contains a cycle");seen.add(ancestor.entityKey);
      ancestor=ancestor.scope?.parentEntityKey?functionsByKey.get(ancestor.scope.parentEntityKey):undefined;}
    if(scope.placement==="nested"){
      contract(scope.creationSites[0]!.ownerEntityKey===scope.parentEntityKey,"nested creation owner differs from parent");
      if(fn.state==="generated")contract(parent?.state==="generated"&&parent.bodyRange!==null&&fn.bodyRange!==null&&
        parent.bodyRange.start<fn.bodyRange.start&&parent.bodyRange.end>fn.bodyRange.end,"nested source range must lie inside its parent");
    }
  }
  contract(result.coverage.totalFunctions === keys.size, "source coverage must enumerate every function exactly once");
  for (const state of FUNCTION_SOURCE_STATES)
    contract(result.coverage.counts[state] === counts[state], `coverage disagrees with function state ${state}`);
  contract(Array.isArray(result.diagnostics) && Array.isArray(result.symbols) && Array.isArray(result.origins),
    "diagnostics, symbols and origins must be arrays");
  for (const value of result.diagnostics) {
    assertSourceDiagnostic(value);
    contract(value.functionEntityKey === null || keys.has(value.functionEntityKey),
      "diagnostic belongs to another source unit");
    if (value.location !== null)
      contract(value.location.artifactId === result.identity.artifactId, "diagnostic belongs to another artifact");
  }
  result.symbols.forEach(value => assertSymbolOccurrence(value, sourceId, content));
  const artifactId = result.identity.artifactId;
  for (const value of result.origins) {
    assertSourceOrigin(value, sourceId, content);
    if (value.precision === "function") {
      contract(value.artifactId === artifactId && keys.has(value.functionEntityKey),
        "function origin belongs to another artifact or source unit");
    } else if (value.precision === "instruction" || value.precision === "region") {
      contract(value.locations.every(location => location.artifactId === artifactId &&
        keys.has(location.functionEntityKey)), "origin location belongs to another artifact or source unit");
    }
  }
}

function identityFields(identity: SourceViewIdentityV1): readonly unknown[] {
  return [identity.artifactId, createCodeCacheKey(identity), identity.projectRevision, identity.viewBuildId,
    identity.overlayRevision, identity.overlayId];
}

function hash(value: unknown): string {
  // Fixed tuples avoid key-order ambiguity; JSON escaping preserves even unpaired UTF-16 surrogates.
  return createHash("sha256").update(JSON.stringify(value), "utf8").digest("hex");
}
