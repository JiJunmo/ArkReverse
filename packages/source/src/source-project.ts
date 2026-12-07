import type { FunctionSummary } from "./model.js";

export interface SourceDebugInput {
  readonly functionKey: string;
  readonly sourceFile: string | null;
  readonly lineStart: number | null;
}

export interface RecoveryDefinitionSiteInput {
  readonly ownerRawEntityKey: string;
  readonly operationId: string;
  readonly kind: "function" | "method" | "class-constructor" | "class-method";
  readonly baseClass?: ClassBaseEvidenceInput;
  readonly member?: { readonly constructorKey: string; readonly name: string;
    readonly kind: "method" | "getter" | "setter"; readonly static: boolean; readonly definitionOperationId: string };
}

export interface ClassBaseEvidenceInput {
  readonly importSlot?: number;
  readonly kind: "none" | "null" | "class" | "named" | "unknown";
  readonly name: string | null;
  readonly rawFunctionEntityKey: string | null;
  readonly valueId: string;
  readonly operationId: string | null;
  readonly certainty: "exact" | "candidate" | "unresolved";
}

export interface RecoveryFunctionInput {
  readonly rawEntityKey: string;
  readonly entityId: string;
  readonly functionId: string;
  readonly moduleName: string;
  readonly name: string;
  readonly role: string;
  readonly parameterCount?: number;
  readonly definitionSites: readonly RecoveryDefinitionSiteInput[];
}

export interface RecoveryClassMethodInput {
  readonly name: string;
  readonly kind: "method" | "getter" | "setter";
  readonly rawFunctionEntityKey: string;
  readonly length: number;
  readonly static: boolean;
}

export interface RecoveryClassBufferInput {
  readonly rawEntityKey: string;
  readonly status: "decoded" | "unsupported";
  readonly methods: readonly RecoveryClassMethodInput[];
}

export interface RecoveryModuleInput {
  readonly declarations?: readonly { readonly slot: number; readonly rawFunctionEntityKey: string }[];
  readonly moduleName: string;
  /** Raw ABC module-record identity. Older recovery summaries may omit it. */
  readonly moduleRecordEntityId?: string;
  readonly moduleRequests?: readonly string[];
  readonly imports: readonly { readonly kind?: "regular" | "namespace"; readonly recordIndex?: number;
    readonly localName: string; readonly importedName: string;
    readonly moduleRequest: string; readonly resolvedModuleName: string | null }[];
  readonly exports: readonly { readonly kind?: "local" | "indirect" | "star"; readonly recordIndex?: number;
    readonly localCellIndex?: number | null; readonly importedName?: string | null;
    readonly exportedName: string; readonly localName: string | null;
    readonly moduleRequest: string | null; readonly resolvedModuleName: string | null }[];
}

export interface RecoveryContextInput {
  readonly functions: readonly RecoveryFunctionInput[];
  readonly classBuffers: readonly RecoveryClassBufferInput[];
  readonly modules: readonly RecoveryModuleInput[];
}

export type SourceMemberKind = "constructor" | "method" | "static-method" | "getter" | "setter" |
  "top-level" | "anonymous" | "internal";

export interface SourceFunctionSummary extends FunctionSummary {
  readonly staticMember?: boolean;
  readonly symbolName: string;
  readonly qualifiedName: string;
  readonly memberKind: SourceMemberKind;
  readonly sourcePath: string;
  readonly sourceLine: number | null;
  readonly className: string | null;
  readonly originalSymbolName?: string;
  readonly userRenamed?: boolean;
}

export interface SourceClassSummary {
  readonly id: string;
  readonly name: string;
  readonly constructorFunctionId: string;
  readonly constructor: SourceFunctionSummary;
  readonly methods: readonly SourceFunctionSummary[];
  readonly confidence: "exact" | "recovered";
  readonly baseClass: SourceBaseClassSummary | null;
  readonly originalName?: string;
  readonly userRenamed?: boolean;
}

export interface SourceBaseClassSummary {
  readonly importSlot?: number;
  readonly kind: "null" | "class" | "named" | "unknown";
  readonly displayName: string | null;
  readonly targetClassId: string | null;
  readonly targetFunctionId: string | null;
  readonly certainty: "exact" | "candidate" | "unresolved";
  readonly evidenceOperationId: string | null;
}

export function applySourceTreeNameOverlays(tree: SourceProjectTree,
                                            names: ReadonlyMap<string, string>): SourceProjectTree {
  if (names.size === 0) return tree;
  return { ...tree, files: tree.files.map((file) => applySourceFileNameOverlays(file, names)) };
}

export function applySourceFileNameOverlays(file: SourceFileSummary,
                                            names: ReadonlyMap<string, string>): SourceFileSummary {
  if (names.size === 0) return file;
  const classes = file.classes.map((sourceClass): SourceClassSummary => {
    const className = names.get(sourceClass.constructor.id) ?? sourceClass.name;
    const constructor = { ...sourceClass.constructor, className,
      qualifiedName: `${className}.${sourceClass.constructor.symbolName}` };
    const methods = sourceClass.methods.map((fn) => renamedFunction(fn, names.get(fn.id), className));
    const baseName = sourceClass.baseClass?.targetFunctionId === null ? undefined :
      names.get(sourceClass.baseClass?.targetFunctionId ?? "");
    const baseClass = baseName === undefined || sourceClass.baseClass === null ? sourceClass.baseClass :
      { ...sourceClass.baseClass, displayName: baseName };
    return { ...sourceClass, name: className, constructor, methods, baseClass,
      ...(className === sourceClass.name ? {} : { originalName: sourceClass.name, userRenamed: true }) };
  });
  const functions = file.functions.map((fn) => renamedFunction(fn, names.get(fn.id), null));
  const internalFunctions = file.internalFunctions.map((fn) => renamedFunction(fn, names.get(fn.id), null));
  return { ...file, classes, functions, internalFunctions };
}

function renamedFunction(fn: SourceFunctionSummary, value: string | undefined,
                         className: string | null): SourceFunctionSummary {
  if (value === undefined) {
    if (className === null || fn.className === className) return fn;
    return { ...fn, className, qualifiedName: `${className}.${fn.symbolName}` };
  }
  return { ...fn, symbolName: value, className,
    qualifiedName: className === null ? value : `${className}.${value}`,
    originalSymbolName: fn.symbolName, userRenamed: true };
}

export interface SourcePackageDependency {
  readonly bundleName?: string;
  readonly moduleName: string;
  readonly versionCode?: number;
}

export interface SourcePackageSummary {
  readonly id: string;
  readonly name: string;
  readonly kind: "hap" | "hsp" | "app" | "abc" | "zip";
  readonly moduleName: string | null;
  readonly bundleName: string | null;
  readonly moduleType: string | null;
  readonly artifactIds: readonly string[];
  readonly fileCount: number;
  readonly functionCount: number;
  readonly dependencies: readonly SourcePackageDependency[];
  readonly missingDependencies: readonly { readonly bundleName?: string; readonly moduleName: string }[];
}

export interface SourceFileSummary {
  /** Per-file final-source facts, populated on demand; never a global recovery graph. */
  readonly functionScopes?: Readonly<Record<string,import("@arkreverse/protocol").SourceFunctionScopeV1>>;
  readonly classNames?:readonly import("@arkreverse/protocol").SourceClassNameEvidenceV1[];
  readonly id: string;
  readonly path: string;
  readonly name: string;
  readonly moduleName: string;
  readonly packageId?: string;
  readonly packageName?: string;
  readonly pathEvidence: "debug" | "module" | "synthetic";
  readonly moduleRequests?: readonly string[];
  readonly imports: readonly RecoveryModuleInput["imports"][number][];
  readonly exports: readonly RecoveryModuleInput["exports"][number][];
  readonly classes: readonly SourceClassSummary[];
  readonly functions: readonly SourceFunctionSummary[];
  readonly internalFunctions: readonly SourceFunctionSummary[];
  readonly functionCount: number;
  /** Large source projects load class and function details only when this file is opened. */
  readonly lazy?: boolean;
}

export interface SourceProjectTree {
  readonly files: readonly SourceFileSummary[];
  readonly packages?: readonly SourcePackageSummary[];
  readonly functionCount: number;
  readonly classCount: number;
  readonly unassignedFunctions: number;
  readonly lazyFiles?: boolean;
}

/** Build the application-wide identity lookup once, then reuse it for every file.
 * Keeping this factory separate prevents a catalog refresh from scanning all
 * functions again for each module (quadratic work on real application catalogs). */
export function createSourceMemberEvidence(context: RecoveryContextInput): (file: SourceFileSummary) => SourceFileSummary {
  const functions = new Map(context.functions.map(fn => [fn.rawEntityKey, fn]));
  return file => ({ ...file, classes: file.classes.map(cls => ({ ...cls, methods: cls.methods.map(fn => {
    const facts = functions.get(fn.id)?.definitionSites.flatMap(site => site.member ? [site.member] : []) ?? [];
    const first = facts[0];
    if (!first || !facts.every(m => m.constructorKey === cls.constructor.id && m.name === first.name && m.kind === first.kind && m.static === first.static)) return fn;
    return { ...fn, symbolName: fn.userRenamed ? fn.symbolName : first.name,
      memberKind: first.kind === 'method' && first.static ? 'static-method' as const : first.kind,
      staticMember: first.static };
  }) })) });
}

/** Refresh a standalone unit without inferring members from emitted text. */
export function applySourceMemberEvidence(file: SourceFileSummary, context: RecoveryContextInput): SourceFileSummary {
  return createSourceMemberEvidence(context)(file);
}

export interface SourceProjectBuildInput {
  readonly functions: readonly FunctionSummary[];
  readonly debug: readonly SourceDebugInput[];
  readonly context: RecoveryContextInput | null;
}

interface MutableClass {
  readonly id: string;
  readonly name: string;
  readonly constructorFunctionId: string;
  readonly ownerToken: string | null;
  readonly moduleName: string;
  readonly definitionSignature: string;
  readonly baseClassEvidence: ClassBaseEvidenceInput | null;
  readonly methodMetadata: ReadonlyMap<string, RecoveryClassMethodInput>;
  readonly methods: SourceFunctionSummary[];
}

interface ClassBufferIndex {
  readonly exact: ReadonlyMap<string, RecoveryClassBufferInput>;
  readonly byMethod: ReadonlyMap<string, readonly RecoveryClassBufferInput[]>;
  readonly ordinal: ReadonlyMap<RecoveryClassBufferInput, number>;
}

export function buildSourceProjectTree(input: SourceProjectBuildInput): SourceProjectTree {
  const contextFunctions = new Map((input.context?.functions ?? []).map((item) => [item.rawEntityKey, item]));
  const debug = new Map(input.debug.map((item) => [item.functionKey, item]));
  const functionByKey = new Map(input.functions.map((item) => [item.id, item]));
  const moduleMetadata = new Map((input.context?.modules ?? []).map((item) => [item.moduleName, item]));
  const classes = recoverClasses(input.context, functionByKey, contextFunctions);
  const classByConstructor = new Map(classes.map((item) => [item.constructorFunctionId, item]));
  const classByFunction = new Map<string, MutableClass>();
  const classByDefinition = new Map<string, MutableClass>();
  const classByOwnerToken = new Map<string, MutableClass>();
  const classesByModule = new Map<string, MutableClass[]>();
  for (const item of classes) classByFunction.set(item.constructorFunctionId, item);
  for (const item of classes) {
    putFirst(classByDefinition, moduleKey(item.moduleName, item.definitionSignature), item);
    if (item.ownerToken !== null) putFirst(classByOwnerToken, moduleKey(item.moduleName, item.ownerToken), item);
    const moduleClasses = classesByModule.get(item.moduleName) ?? [];
    moduleClasses.push(item); classesByModule.set(item.moduleName, moduleClasses);
  }

  for (const fn of input.context?.functions ?? []) {
    const members = fn.definitionSites.flatMap(site => site.member ? [site.member] : []);
    if (members.length && members.every(m => m.constructorKey === members[0]!.constructorKey &&
      m.name === members[0]!.name && m.kind === members[0]!.kind && m.static === members[0]!.static)) {
      const owner = classByConstructor.get(members[0]!.constructorKey);
      if (owner) classByFunction.set(fn.rawEntityKey, owner);
    }
    const site = fn.definitionSites.find((item) => item.kind === "class-method");
    if (site === undefined) continue;
    const owner = classByDefinition.get(moduleKey(fn.moduleName, siteSignature(site)));
    if (owner !== undefined && !classByFunction.has(fn.rawEntityKey)) classByFunction.set(fn.rawEntityKey, owner);
  }

  for (const fn of input.functions) {
    const context = contextFunctions.get(fn.id);
    const encoded = parseEncodedName(context?.name ?? fn.displayName);
    if (classByFunction.has(fn.id) || context === undefined || encoded === null ||
        encoded.ownerToken === null || encoded.kind === "constructor") continue;
    const owner = classByOwnerToken.get(moduleKey(context.moduleName, encoded.ownerToken));
    if (owner !== undefined && (encoded.kind === "instance" || encoded.kind === "static")) classByFunction.set(fn.id, owner);
  }

  const files = new Map<string, { path: string; moduleName: string; evidence: SourceFileSummary["pathEvidence"];
    functions: SourceFunctionSummary[] }>();
  for (const fn of input.functions) {
    const context = contextFunctions.get(fn.id);
    const source = debug.get(fn.id);
    const resolved = resolveSourcePath(source?.sourceFile ?? null, context?.moduleName ?? null, fn.entityId ?? fn.id);
    const owner = classByFunction.get(fn.id) ?? null;
    const memberEvidence = context?.definitionSites.flatMap(site => site.member ? [site.member] : []);
    const member = memberEvidence?.length && memberEvidence.every(m => m.constructorKey === owner?.constructorFunctionId &&
      m.name === memberEvidence[0]!.name && m.kind === memberEvidence[0]!.kind && m.static === memberEvidence[0]!.static) ? memberEvidence[0] : undefined;
    const metadata = member ? { ...member, rawFunctionEntityKey: fn.id, length: 0 } : owner?.methodMetadata.get(fn.id);
    const encoded = parseEncodedName(context?.name ?? fn.displayName);
    const memberKind = sourceMemberKind(fn.id === owner?.constructorFunctionId, metadata, encoded, context?.role);
    const symbolName = fn.id === owner?.constructorFunctionId ? "constructor" :
      context?.role === "top-level" && context.name === "#*#" ? "模块初始化" :
      metadata?.name ?? encoded?.symbolName ?? cleanFunctionName(context?.name ?? fn.displayName, fn.emittedName);
    const summary: SourceFunctionSummary = { ...fn, symbolName,
      qualifiedName: owner === null ? symbolName : `${owner.name}.${symbolName}`,
      memberKind, ...(metadata?.static ? { staticMember: true } : {}), sourcePath: resolved.path, sourceLine: validLine(source?.lineStart), className: owner?.name ?? null };
    const file = files.get(resolved.path) ?? { path: resolved.path, moduleName: context?.moduleName ?? "<unknown>",
      evidence: resolved.evidence, functions: [] };
    file.functions.push(summary); files.set(resolved.path, file);
    if (owner !== null && memberKind !== "constructor") owner.methods.push(summary);
  }

  const output: SourceFileSummary[] = [];
  for (const file of files.values()) {
    const module = moduleMetadata.get(file.moduleName);
    const fileFunctionsById = new Map(file.functions.map((fn) => [fn.id, fn]));
    const fileClasses = (classesByModule.get(file.moduleName) ?? [])
      .filter((item) => fileFunctionsById.has(item.constructorFunctionId))
      .map((item): SourceClassSummary => {
        const constructor = fileFunctionsById.get(item.constructorFunctionId)!;
        return { id: item.id, name: item.name, constructorFunctionId: item.constructorFunctionId, constructor,
          methods: uniqueFunctions(item.methods).sort(compareSourceFunctions),
          confidence: item.methodMetadata.size > 0 ? "exact" : "recovered",
          baseClass: sourceBaseClass(item.baseClassEvidence, classByConstructor) };
      }).sort((a, b) => a.name.localeCompare(b.name));
    const classFunctionIds = new Set(fileClasses.flatMap((item) => [item.constructorFunctionId, ...item.methods.map((fn) => fn.id)]));
    const ordinary = file.functions.filter((fn) => !classFunctionIds.has(fn.id) && fn.memberKind === "top-level")
      .sort(compareSourceFunctions);
    const internal = file.functions.filter((fn) => !classFunctionIds.has(fn.id) && fn.memberKind !== "top-level")
      .sort(compareSourceFunctions).map((fn, index) =>
        (fn.symbolName.startsWith("__ark_impl_") || /^func_main_[0-9]+$/.test(fn.symbolName)) ?
        { ...fn, symbolName: `匿名函数 ${index + 1}`, qualifiedName: `匿名函数 ${index + 1}` } : fn);
    output.push({ id: `source-file:${file.path}`, path: file.path, name: file.path.split("/").at(-1) ?? file.path,
      moduleName: file.moduleName, pathEvidence: file.evidence,
      ...(module?.moduleRequests === undefined ? {} : { moduleRequests: module.moduleRequests }),
      imports: module?.imports ?? [], exports: module?.exports ?? [],
      classes: fileClasses, functions: ordinary, internalFunctions: internal, functionCount: file.functions.length });
  }
  output.sort((a, b) => a.path.localeCompare(b.path));
  const assigned = output.reduce((count, file) => count + file.functionCount, 0);
  return { files: output, functionCount: input.functions.length,
    classCount: output.reduce((count, file) => count + file.classes.length, 0),
    unassignedFunctions: input.functions.length - assigned };
}

function recoverClasses(context: RecoveryContextInput | null, functions: ReadonlyMap<string, FunctionSummary>,
                        contextFunctions: ReadonlyMap<string, RecoveryFunctionInput>): MutableClass[] {
  if (context === null) return [];
  const buffers = context.classBuffers.filter((item) => item.status === "decoded");
  const bufferIndex = indexClassBuffers(buffers);
  const methodKeysBySignature = new Map<string, Set<string>>();
  for (const fn of context.functions) {
    for (const site of fn.definitionSites) {
      if (site.kind !== "class-method") continue;
      const signature = siteSignature(site);
      const keys = methodKeysBySignature.get(signature) ?? new Set<string>();
      keys.add(fn.rawEntityKey); methodKeysBySignature.set(signature, keys);
    }
  }
  const output: MutableClass[] = [];
  for (const constructor of context.functions) {
    for (const site of constructor.definitionSites.filter((item) => item.kind === "class-constructor")) {
      const signature = siteSignature(site);
      const methodKeys = methodKeysBySignature.get(signature) ?? new Set<string>();
      const buffer = bestClassBuffer(bufferIndex, methodKeys);
      const encoded = parseEncodedName(constructor.name);
      const name = encoded?.kind === "constructor" && encoded.symbolName.length > 0 ? encoded.symbolName :
        cleanFunctionName(constructor.name, functions.get(constructor.rawEntityKey)?.emittedName ?? `Class_${constructor.entityId}`);
      output.push({ id: `source-class:${constructor.rawEntityKey}`, name,
        constructorFunctionId: constructor.rawEntityKey, ownerToken: encoded?.ownerToken ?? null,
        moduleName: constructor.moduleName, definitionSignature: signature, baseClassEvidence: site.baseClass ?? null,
        methodMetadata: new Map((buffer?.methods ?? []).map((item) => [item.rawFunctionEntityKey, item])), methods: [] });
    }
  }
  return output;
}

function sourceBaseClass(evidence: ClassBaseEvidenceInput | null,
                         classes: ReadonlyMap<string, MutableClass>): SourceBaseClassSummary | null {
  if (evidence === null || evidence.kind === "none") return null;
  const target = evidence.rawFunctionEntityKey === null ? undefined : classes.get(evidence.rawFunctionEntityKey);
  return { kind: evidence.kind, displayName: target?.name ?? evidence.name,
    ...(evidence.importSlot === undefined ? {} : { importSlot: evidence.importSlot }),
    targetClassId: target?.id ?? null, targetFunctionId: evidence.rawFunctionEntityKey,
    certainty: evidence.certainty, evidenceOperationId: evidence.operationId };
}

function indexClassBuffers(buffers: readonly RecoveryClassBufferInput[]): ClassBufferIndex {
  const exact = new Map<string, RecoveryClassBufferInput>();
  const byMethod = new Map<string, RecoveryClassBufferInput[]>();
  const ordinal = new Map<RecoveryClassBufferInput, number>();
  buffers.forEach((buffer, index) => {
    ordinal.set(buffer, index);
    const keys = [...new Set(buffer.methods.map((item) => item.rawFunctionEntityKey))];
    putFirst(exact, methodSetSignature(keys), buffer);
    for (const key of keys) {
      const values = byMethod.get(key) ?? [];
      values.push(buffer); byMethod.set(key, values);
    }
  });
  return { exact, byMethod, ordinal };
}

function bestClassBuffer(index: ClassBufferIndex, methodKeys: ReadonlySet<string>): RecoveryClassBufferInput | null {
  const exact = index.exact.get(methodSetSignature(methodKeys));
  if (exact !== undefined) return exact;
  const candidates = new Set<RecoveryClassBufferInput>();
  for (const key of methodKeys) for (const buffer of index.byMethod.get(key) ?? []) candidates.add(buffer);
  let best: RecoveryClassBufferInput | null = null; let bestScore = -1;
  const ordered = [...candidates].sort((left, right) => index.ordinal.get(left)! - index.ordinal.get(right)!);
  for (const buffer of ordered) {
    const keys = new Set(buffer.methods.map((item) => item.rawFunctionEntityKey));
    let overlap = 0; for (const key of methodKeys) if (keys.has(key)) overlap++;
    const exact = keys.size === methodKeys.size && overlap === keys.size;
    const score = exact ? 1_000_000 + overlap : overlap;
    if (score > bestScore && (overlap > 0 || methodKeys.size === 0 && keys.size === 0)) { best = buffer; bestScore = score; }
  }
  return best;
}

function methodSetSignature(keys: Iterable<string>): string { return [...keys].sort().join("\u0000"); }
function moduleKey(moduleName: string, value: string): string { return `${moduleName}\u0000${value}`; }
function putFirst<K, V>(map: Map<K, V>, key: K, value: V): void { if (!map.has(key)) map.set(key, value); }

function sourceMemberKind(constructor: boolean, metadata: RecoveryClassMethodInput | undefined,
                          encoded: ReturnType<typeof parseEncodedName>, role: string | undefined): SourceMemberKind {
  if (constructor) return "constructor";
  if (metadata?.kind === "getter") return "getter";
  if (metadata?.kind === "setter") return "setter";
  if (metadata?.static === true || encoded?.kind === "static") return "static-method";
  if (metadata !== undefined || encoded?.kind === "instance") return "method";
  if (role === "top-level") return "top-level";
  if (role === "anonymous" || encoded === null) return "anonymous";
  return "internal";
}

function parseEncodedName(name: string): { ownerToken: string | null; symbolName: string;
  kind: "constructor" | "instance" | "static" } | null {
  const match = /^#~([^=<>]+)([=<>])#([^*^]+)(?:\^[0-9a-z]+)?$/i.exec(name);
  if (match === null) return null;
  return { ownerToken: match[1] ?? null, symbolName: match[3] ?? name,
    kind: match[2] === "=" ? "constructor" : match[2] === "<" ? "static" : "instance" };
}

export function resolveSourcePath(sourceFile: string | null, moduleName: string | null,
                                  fallbackId: string): { path: string; evidence: SourceFileSummary["pathEvidence"] } {
  if (sourceFile !== null && sourceFile.length > 0) {
    const parts = sourceFile.split("|");
    const relative = parts.length >= 4 ? parts.slice(3).join("/") : sourceFile;
    const packageName = parts.length >= 4 ? parts[1]! : "";
    const prefix = packageName.length > 0 ? packageName : parts[0] ?? "";
    const path = safePath([prefix, relative].filter(Boolean).join("/"));
    if (path.length > 0) return { path, evidence: "debug" };
  }
  if (moduleName !== null) {
    const path = modulePath(moduleName);
    if (path.length > 0) return { path: ensureExtension(path), evidence: "module" };
  }
  return { path: `_unassigned/function-${fallbackId}.js`, evidence: "synthetic" };
}

function modulePath(moduleName: string): string {
  let value = moduleName.replace(/^L&?/, "").replace(/;$/, "");
  const version = value.lastIndexOf("&"); if (version >= 0) value = value.slice(0, version);
  return safePath(value);
}

function ensureExtension(path: string): string { return /\.[A-Za-z0-9]+$/.test(path) ? path : `${path}.ts`; }
function safePath(value: string): string {
  return value.replaceAll("\\", "/").split("/").filter((part) => part.length > 0 && part !== "." && part !== "..")
    .join("/");
}
function validLine(value: number | null | undefined): number | null {
  return value === undefined || value === null || !Number.isSafeInteger(value) || value <= 0 || value === 0xffffffff ? null : value;
}
function cleanFunctionName(value: string, fallback: string): string {
  if (value.length === 0) return fallback;
  if (value.startsWith("#")) {
    const suffix = value.slice(value.lastIndexOf("#") + 1).replace(/\^[0-9a-z]+$/i, "");
    if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(suffix)) return suffix;
    return fallback;
  }
  return value;
}
function siteSignature(site: RecoveryDefinitionSiteInput): string { return `${site.ownerRawEntityKey}\u0000${site.operationId}`; }
function uniqueFunctions(values: readonly SourceFunctionSummary[]): SourceFunctionSummary[] {
  return [...new Map(values.map((item) => [item.id, item])).values()];
}
function compareSourceFunctions(left: SourceFunctionSummary, right: SourceFunctionSummary): number {
  if (left.sourceLine !== null && right.sourceLine !== null && left.sourceLine !== right.sourceLine)
    return left.sourceLine - right.sourceLine;
  if (left.sourceLine !== null) return -1;
  if (right.sourceLine !== null) return 1;
  const a = Number(left.entityId); const b = Number(right.entityId);
  return (Number.isFinite(a) && Number.isFinite(b) ? a - b : 0) || left.symbolName.localeCompare(right.symbolName);
}
