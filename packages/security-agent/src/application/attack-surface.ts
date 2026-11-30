import { randomUUID } from "node:crypto";
import type { AnalysisToolPort, AnalysisToolScope } from "@arkreverse/plugin-sdk/node";
import type { EntryNormalizationPolicy, EntrySkill, NormalizedEntry } from "../domain/entry-normalization.js";
import { digestOf } from "../domain/identity.js";

export interface BridgeRegistrationSite {
  readonly api: string;
  readonly functionEntityKey?: string;
  readonly functionName?: string;
  readonly fileId?: string;
  readonly path?: string;
}

export interface DiscoveredWebViewBridgeEntry extends NormalizedEntry {
  readonly moduleName: string;
  readonly source: {
    readonly kind: "webview-bridge-surface";
    readonly sites: readonly BridgeRegistrationSite[];
  };
}

export interface AttackEntryFunction {
  readonly functionEntityKey: string;
  readonly name: string;
  readonly fileId?: string;
  readonly sourcePreview?: string;
  readonly directCallees?: readonly { readonly entityKey: string; readonly name: string }[];
}

export interface PriorityHub {
  readonly entityKey: string;
  readonly name: string;
  readonly reason: string;
}

export interface BoundaryAnchor {
  readonly category: "web" | "navigation" | "ipc" | "network" | "file" | "state" | "privacy" | "data";
  readonly symbol: string;
  readonly entityKey?: string;
  readonly fileId?: string;
  readonly reachableFromEntry: boolean;
}

export interface ComponentAttackDossier {
  readonly componentId: string;
  readonly componentName: string;
  readonly srcEntry: string | null;
  readonly attackVectors: readonly string[];
  readonly skills: readonly EntrySkill[];
  readonly appPermissions?: readonly string[];
  readonly entryFiles: readonly { readonly fileId: string; readonly path?: string }[];
  readonly entryFunctions: readonly AttackEntryFunction[];
  readonly webviewHostCallers?: readonly { readonly entityKey: string; readonly name: string; readonly target: string }[];
  readonly priorityHubs?: readonly PriorityHub[];
  readonly reachableAnchors: readonly BoundaryAnchor[];
  readonly unlinkedHighRiskAnchors: readonly BoundaryAnchor[];
  readonly requiredEntryChecklist: readonly string[];
}

export interface BuildDossierInput {
  readonly port: AnalysisToolPort;
  readonly scope: Omit<AnalysisToolScope, "requestId" | "signal">;
  readonly entry: NormalizedEntry & { readonly source?: unknown };
  readonly sharedAnchors?: readonly BoundaryAnchor[];
  readonly appPermissions?: readonly string[];
  readonly signal?: AbortSignal;
}

const ENTRY_HOOKS = [
  "onCreate",
  "onNewWant",
  "onWindowStageCreate",
  "onConnect",
  "onRemoteMessageRequest",
  "onRemoteRequest",
  "onRequest",
  "onReceive",
  "query",
  "insert",
  "update",
  "delete",
  "batchInsert",
  "call",
] as const;

const WEBVIEW_BRIDGE_APIS = [
  "registerJavaScriptProxy",
  "javaScriptProxy",
  "createWebMessagePorts",
  "onInterceptRequest",
] as const;

const BOUNDARY_QUERIES: readonly { readonly category: BoundaryAnchor["category"]; readonly query: string }[] = [
  { category: "web", query: "registerJavaScriptProxy" },
  { category: "web", query: "javaScriptProxy" },
  { category: "web", query: "createWebMessagePorts" },
  { category: "web", query: "onInterceptRequest" },
  { category: "web", query: "getLastJavaScriptProxyCallingFrameInfo" },
  { category: "web", query: "loadUrl" },
  { category: "ipc", query: "startAbility" },
  { category: "ipc", query: "onRemoteMessageRequest" },
  { category: "ipc", query: "onRemoteRequest" },
  { category: "ipc", query: "getCallingUid" },
  { category: "ipc", query: "getCallingTokenId" },
  { category: "ipc", query: "verifyAccessTokenSync" },
  { category: "privacy", query: "pasteboard" },
  { category: "privacy", query: "telephony.sms" },
  { category: "privacy", query: "notificationManager" },
  { category: "privacy", query: "notificationSubscribe" },
  { category: "privacy", query: "contact" },
  { category: "privacy", query: "calendarManager" },
  { category: "privacy", query: "screenCapture" },
  { category: "privacy", query: "geoLocationManager" },
  { category: "data", query: "relationalStore" },
  { category: "data", query: "createDataShareHelper" },
  { category: "data", query: "dataShare" },
  { category: "data", query: "preferences" },
  { category: "network", query: "http.createHttp" },
  { category: "network", query: "http.request" },
  { category: "network", query: "rcp" },
  { category: "file", query: "fs.open" },
  { category: "file", query: "fileIo.open" },
  { category: "navigation", query: "router.pushUrl" },
  { category: "navigation", query: "NavPathStack" },
  { category: "state", query: "AppStorage" },
];

export async function discoverWebViewBridgeEntries(input: {
  readonly port: AnalysisToolPort;
  readonly scope: Omit<AnalysisToolScope, "requestId" | "signal">;
  readonly snapshotId: string;
  readonly policy: EntryNormalizationPolicy;
  readonly signal?: AbortSignal;
}): Promise<readonly DiscoveredWebViewBridgeEntry[]> {
  const { port, scope, snapshotId, policy, signal } = input;
  const byModule = new Map<string, Map<string, BridgeRegistrationSite>>();

  const addSite = (site: BridgeRegistrationSite): void => {
    const mod = inferModuleFromPath(site.path) ?? "webview";
    const key = `${site.api}:${site.functionEntityKey ?? ""}:${site.fileId ?? site.path ?? ""}`;
    let bucket = byModule.get(mod);
    if (!bucket) {
      bucket = new Map();
      byModule.set(mod, bucket);
    }
    if (!bucket.has(key)) bucket.set(key, site);
  };

  for (const api of WEBVIEW_BRIDGE_APIS) {
    signal?.throwIfAborted();
    const searchData = await safeInvoke(port, "arkreverse_search", {
      query: api,
      mode: "substring",
      limit: 20,
    }, scope, signal);
    const hits = extractItems(searchData);
    // Prioritize exact string literals (property/method accesses like .registerJavaScriptProxy) and matching functions.
    const sortedHits = [...hits].sort((a, b) => {
      const aExactStr = str(a.kind) === "string" && str(a.stringValue) === api ? 0 : 1;
      const bExactStr = str(b.kind) === "string" && str(b.stringValue) === api ? 0 : 1;
      return aExactStr - bExactStr;
    });

    for (const hit of sortedHits.slice(0, 10)) {
      const entityKey = str(hit.entityKey) ?? str(hit.functionEntityKey);
      const hitKind = str(hit.kind);
      const hitPath = str(hit.sourcePath) ?? str(hit.logicalPath) ?? str(hit.path);
      const hitFileId = str(hit.sourceUnitKey) ?? str(hit.fileId);
      const hitName = str(hit.displayName) ?? str(hit.name) ?? str(hit.symbol);

      // Exclude security-check helpers / unregister helpers from being treated as bridge registrations.
      const isNonRegistrationHelper = hitName !== undefined && (
        /getLastJavaScriptProxyCallingFrameInfo|unregisterJavaScriptProxy|deleteJavaScriptRegister/i.test(hitName)
      );
      if (isNonRegistrationHelper) continue;

      if (entityKey && (hitKind === "function" || hitKind === "method") && hitPath && hitName === api) {
        addSite({
          api,
          functionEntityKey: entityKey,
          functionName: hitName,
          ...(hitFileId ? { fileId: hitFileId } : {}),
          path: hitPath,
        });
      }

      if (!entityKey) continue;
      // Only follow incoming references for exact string literals (property accesses) or exact bridge-registration method names.
      const shouldFollowRefs = (hitKind === "string" && str(hit.stringValue) === api)
        || ((hitKind === "function" || hitKind === "method") && hitName === api);
      if (!shouldFollowRefs) continue;

      const refsData = await safeInvoke(port, "arkreverse_find_references", {
        entityKey,
        direction: "incoming",
        limit: 30,
      }, scope, signal);
      const refs = extractReferenceItems(refsData);
      const pathCache = new Map<string, string | undefined>();
      for (const ref of refs) {
        const refFnKey = str(ref.sourceKey) ?? str(ref.callerEntityKey) ?? str(ref.functionEntityKey) ?? str(ref.ownerEntityKey);
        const refFnName = str(ref.sourceName) ?? str(ref.callerName) ?? str(ref.functionName) ?? str(ref.displayName) ?? str(ref.name);
        const refFileId = str(ref.sourceUnitKey) ?? str(ref.fileId);
        let refPath = str(ref.sourcePath) ?? str(ref.logicalPath) ?? str(ref.path);
        if (!refFnKey && !refFileId && !refPath) continue;
        if (!refPath && refFnKey && refFnName) {
          if (pathCache.has(refFnKey)) {
            refPath = pathCache.get(refFnKey);
          } else {
            const lookup = await safeInvoke(port, "arkreverse_search", {
              query: refFnName,
              kind: "function",
              mode: "exact",
              limit: 20,
            }, scope, signal);
            for (const item of extractItems(lookup)) {
              const k = str(item.entityKey);
              const p = str(item.sourcePath) ?? str(item.logicalPath) ?? str(item.path);
              if (k && p) pathCache.set(k, p);
            }
            refPath = pathCache.get(refFnKey);
            if (!pathCache.has(refFnKey)) pathCache.set(refFnKey, undefined);
          }
        }
        addSite({
          api,
          ...(refFnKey ? { functionEntityKey: refFnKey } : {}),
          ...(refFnName ? { functionName: refFnName } : {}),
          ...(refFileId ? { fileId: refFileId } : {}),
          ...(refPath ? { path: refPath } : {}),
        });
      }
    }
  }

  const orderedModules = [...byModule.entries()]
    .map(([moduleName, siteMap]) => ({ moduleName, sites: [...siteMap.values()] }))
    .filter(item => item.sites.length > 0)
    .sort((a, b) => {
      const aHasPath = a.sites.some(s => s.path) ? 0 : 1;
      const bHasPath = b.sites.some(s => s.path) ? 0 : 1;
      return aHasPath - bHasPath || b.sites.length - a.sites.length || a.moduleName.localeCompare(b.moduleName);
    })
    .slice(0, 12);

  return orderedModules.map(({ moduleName, sites }) => {
    const primaryPath = sites.find(s => s.path)?.path ?? null;
    const apis = [...new Set(sites.map(s => s.api))];
    const hasProxyOrPort = apis.some(api => api === "registerJavaScriptProxy" || api === "javaScriptProxy" || api === "createWebMessagePorts");
    const name = moduleName === "entry" ? "WebViewJSBridge(entry)" : `WebViewJSBridge(${moduleName})`;
    const componentId = digestOf({
      kind: "webview-bridge-entry:v1",
      snapshotId,
      moduleName,
      name,
    });
    return {
      componentId,
      snapshotId,
      kind: "webview-bridge",
      name,
      moduleName,
      srcEntry: primaryPath,
      declaredExported: null,
      exportedState: "unknown",
      exportedBasis: `Detected ${sites.length} WebView bridge/intercept site(s): ${apis.join(", ")}. External web reachability must be verified (arbitrary webpage vs local rawfile/controlled domain).`,
      effectiveExposure: hasProxyOrPort ? "public" : "unknown",
      permissions: [],
      permissionState: "defaulted",
      permissionsBasis: "WebView bridges are only externally exploitable if an attacker can control the page loaded in the hosting WebView and bypass origin/frame guards",
      skills: [],
      attackVectors: ["untrusted-web-jsbridge", "cross-origin-sop-cors-bypass", "webview-message-port"],
      scopeComplete: true,
      coverageGaps: [],
      policyId: policy.id,
      policyVersion: policy.version,
      policyHash: policy.hash,
      platform: policy.platform,
      apiVersion: policy.apiVersion,
      configModel: policy.configModel,
      configDigest: digestOf({ moduleName, sites }),
      jsonPointer: `/webview-bridges/${moduleName}`,
      source: {
        kind: "webview-bridge-surface",
        sites,
      },
    };
  });
}

export interface GlobalWebViewBridgeSummary {
  readonly moduleName: string;
  readonly apis: readonly string[];
  readonly primaryPath: string | null;
  readonly sites: readonly BridgeRegistrationSite[];
}

export interface GlobalSecurityIndex {
  readonly anchors: readonly BoundaryAnchor[];
  readonly webviewBridges: readonly GlobalWebViewBridgeSummary[];
  readonly appPermissions: readonly string[];
}

export async function buildGlobalSecurityIndex(input: {
  readonly port: AnalysisToolPort;
  readonly scope: Omit<AnalysisToolScope, "requestId" | "signal">;
  readonly snapshotId: string;
  readonly policy: EntryNormalizationPolicy;
  readonly signal?: AbortSignal;
}): Promise<GlobalSecurityIndex> {
  const [anchors, bridgeEntries, appInfo] = await Promise.all([
    prefetchGlobalBoundaryAnchors({ port: input.port, scope: input.scope, ...(input.signal ? { signal: input.signal } : {}) }),
    discoverWebViewBridgeEntries(input),
    safeInvoke(input.port, "arkreverse_get_app_info", {}, input.scope, input.signal),
  ]);
  const webviewBridges: GlobalWebViewBridgeSummary[] = bridgeEntries.map(entry => ({
    moduleName: entry.moduleName,
    apis: [...new Set(entry.source.sites.map(site => site.api))],
    primaryPath: entry.srcEntry,
    sites: entry.source.sites.slice(0, 8),
  }));
  const appPermissions = extractDeclaredAppPermissions(appInfo);
  return { anchors, webviewBridges, appPermissions };
}

export async function buildFollowupTaskDossier(input: {
  readonly port: AnalysisToolPort;
  readonly scope: Omit<AnalysisToolScope, "requestId" | "signal">;
  readonly targetName: string;
  readonly continuationTargets: readonly { readonly symbol: string; readonly filePath?: string; readonly functionEntityKey?: string; readonly reason: string }[];
  readonly globalIndex?: GlobalSecurityIndex;
  readonly signal?: AbortSignal;
}): Promise<{
  readonly entryFiles: readonly { readonly fileId: string; readonly path?: string }[];
  readonly entryFunctions: readonly AttackEntryFunction[];
  readonly matchedBridges: readonly GlobalWebViewBridgeSummary[];
}> {
  const { port, scope, targetName, continuationTargets, globalIndex, signal } = input;
  const entryFiles = new Map<string, { readonly fileId: string; readonly path?: string }>();
  const targetFns = new Map<string, AttackEntryFunction>();

  // Match any global WebView bridge modules referenced by targetName or continuationTargets
  const needles = [
    targetName.toLowerCase(),
    ...continuationTargets.flatMap(t => [t.symbol.toLowerCase(), t.filePath?.toLowerCase() ?? ""]),
  ].filter(Boolean);
  const matchedBridges = (globalIndex?.webviewBridges ?? []).filter(bridge =>
    needles.some(n => n.includes(bridge.moduleName.toLowerCase()) || (bridge.primaryPath && n.includes(bridge.primaryPath.toLowerCase()))),
  );

  for (const t of continuationTargets) {
    if (t.filePath) {
      if (!entryFiles.has(t.filePath)) {
        const listed = await safeInvoke(port, "arkreverse_list_source_files", { query: t.filePath, limit: 5 }, scope, signal);
        const files = Array.isArray(listed?.files) ? listed.files : Array.isArray(listed?.items) ? listed.items : [];
        let matchedAny = false;
        for (const raw of files) {
          const rec = asRecord(raw);
          const fileId = str(rec?.fileId) ?? str(rec?.id);
          const path = str(rec?.path) ?? str(rec?.logicalPath) ?? str(rec?.name);
          if (fileId && !entryFiles.has(fileId)) {
            entryFiles.set(fileId, path ? { fileId, path } : { fileId });
            matchedAny = true;
          }
        }
        if (!matchedAny) entryFiles.set(t.filePath, { fileId: t.filePath, path: t.filePath });
      }
    }
    if (t.functionEntityKey && !targetFns.has(t.functionEntityKey)) {
      targetFns.set(t.functionEntityKey, {
        functionEntityKey: t.functionEntityKey,
        name: t.symbol,
        ...(t.filePath ? { fileId: t.filePath } : {}),
      });
    } else if (!t.functionEntityKey && t.symbol) {
      const found = await safeInvoke(port, "arkreverse_search", {
        query: t.symbol,
        kind: "function",
        mode: "substring",
        limit: 8,
      }, scope, signal);
      for (const item of extractItems(found)) {
        const k = str(item.entityKey);
        const p = str(item.sourcePath) ?? str(item.logicalPath) ?? str(item.path);
        const fid = str(item.sourceUnitKey) ?? str(item.fileId);
        if (!k) continue;
        if (t.filePath && p && !p.includes(t.filePath)) continue;
        const entryKey = fid ?? p;
        if (!targetFns.has(k)) {
          targetFns.set(k, { functionEntityKey: k, name: str(item.displayName) ?? str(item.name) ?? t.symbol, ...(entryKey ? { fileId: entryKey } : {}) });
        }
        if (entryKey && !entryFiles.has(entryKey)) entryFiles.set(entryKey, p ? { fileId: entryKey, path: p } : { fileId: entryKey });
        break;
      }
    }
  }

  for (const bridge of matchedBridges) {
    for (const site of bridge.sites) {
      const entryKey = site.fileId ?? site.path;
      if (entryKey && !entryFiles.has(entryKey)) entryFiles.set(entryKey, site.path ? { fileId: entryKey, path: site.path } : { fileId: entryKey });
      if (site.functionEntityKey && !targetFns.has(site.functionEntityKey)) {
        targetFns.set(site.functionEntityKey, {
          functionEntityKey: site.functionEntityKey,
          name: site.functionName ? `${site.functionName} [${site.api}]` : site.api,
          ...(site.fileId ? { fileId: site.fileId } : {}),
        });
      }
    }
  }

  const enriched: AttackEntryFunction[] = [];
  let budget = 10_000;
  let count = 0;
  for (const fn of targetFns.values()) {
    if (count >= 3 || budget <= 500) {
      enriched.push(fn);
      continue;
    }
    count++;
    signal?.throwIfAborted();
    const [graph, fnData] = await Promise.all([
      safeInvoke(port, "arkreverse_get_graph", { entityKey: fn.functionEntityKey, direction: "outgoing", depth: 3, maxNodes: 60 }, scope, signal),
      safeInvoke(port, "arkreverse_get_function", { functionEntityKey: fn.functionEntityKey, offset: 0, limit: 3500 }, scope, signal),
    ]);
    const fnPath = str(fnData?.logicalPath) ?? str(fnData?.sourcePath) ?? str(fnData?.filename);
    const fnFileId = str(fnData?.sourceUnitKey) ?? str(fnData?.fileId) ?? str(fnData?.sourceId) ?? fn.fileId ?? fnPath;
    if (fnFileId && !entryFiles.has(fnFileId)) {
      entryFiles.set(fnFileId, fnPath ? { fileId: fnFileId, path: fnPath } : { fileId: fnFileId });
    }
    const directCallees = extractDirectCallees(graph, fn.functionEntityKey).slice(0, 10);
    const rawSource = extractFunctionSourceText(fnData);
    let sourcePreview: string | undefined;
    if (rawSource) {
      const sliceLen = Math.min(3500, budget);
      sourcePreview = rawSource.length > sliceLen ? `${rawSource.slice(0, sliceLen)}\n/* ...truncated */` : rawSource;
      budget -= sourcePreview.length;
    }
    enriched.push({
      ...fn,
      ...(fnFileId && !fn.fileId ? { fileId: fnFileId } : {}),
      ...(sourcePreview ? { sourcePreview } : {}),
      ...(directCallees.length > 0 ? { directCallees } : {}),
    });
  }

  return {
    entryFiles: [...entryFiles.values()].slice(0, 10),
    entryFunctions: enriched.slice(0, 10),
    matchedBridges,
  };
}

export async function prefetchGlobalBoundaryAnchors(input: {
  readonly port: AnalysisToolPort;
  readonly scope: Omit<AnalysisToolScope, "requestId" | "signal">;
  readonly signal?: AbortSignal;
}): Promise<readonly BoundaryAnchor[]> {
  return findBoundaryAnchors(input.port, input.scope, new Set(), new Set(), [], input.signal);
}

export async function buildComponentAttackDossier(input: BuildDossierInput): Promise<ComponentAttackDossier> {
  const { port, scope, entry, signal } = input;
  const stem = srcStem(entry.srcEntry, entry.name);
  const bridgeSites = extractBridgeSites(entry.source);
  const entryFiles = bridgeSites.length > 0
    ? collectBridgeEntryFiles(bridgeSites)
    : await findEntryFiles(port, scope, stem, entry.name, signal);
  const entryFunctions = bridgeSites.length > 0
    ? collectBridgeEntryFunctions(bridgeSites)
    : await findEntryFunctions(port, scope, stem, entry.name, entryFiles, signal);

  const reachableKeys = new Set<string>();
  const reachableNames = new Set<string>();
  const calleeFanIn = new Map<string, { name: string; count: number }>();
  const webviewHostCallers: { readonly entityKey: string; readonly name: string; readonly target: string }[] = [];
  const seenHostCaller = new Set<string>();
  const enrichedEntries: AttackEntryFunction[] = [];
  let sourceBudget = 12_000;
  const maxEnriched = 3;
  for (let i = 0; i < entryFunctions.length; i++) {
    const fn = entryFunctions[i]!;
    if (i >= maxEnriched) {
      enrichedEntries.push(fn);
      continue;
    }
    signal?.throwIfAborted();
    const [graph, fnData, incomingRefs] = await Promise.all([
      safeInvoke(port, "arkreverse_get_graph", {
        entityKey: fn.functionEntityKey,
        direction: "outgoing",
        depth: 3,
        maxNodes: 80,
      }, scope, signal),
      sourceBudget > 500
        ? safeInvoke(port, "arkreverse_get_function", { functionEntityKey: fn.functionEntityKey, offset: 0, limit: 3500 }, scope, signal)
        : Promise.resolve(null),
      bridgeSites.length > 0
        ? safeInvoke(port, "arkreverse_find_references", { entityKey: fn.functionEntityKey, direction: "incoming", limit: 12 }, scope, signal)
        : Promise.resolve(null),
    ]);
    collectGraphNodes(graph, reachableKeys, reachableNames);
    if (incomingRefs) {
      for (const ref of extractReferenceItems(incomingRefs)) {
        const callerKey = str(ref.sourceKey) ?? str(ref.callerEntityKey);
        const callerName = str(ref.sourceName) ?? str(ref.callerName) ?? callerKey;
        if (!callerKey || callerKey === fn.functionEntityKey || seenHostCaller.has(callerKey)) continue;
        seenHostCaller.add(callerKey);
        webviewHostCallers.push({ entityKey: callerKey, name: callerName ?? callerKey, target: fn.name });
        if (webviewHostCallers.length >= 12) break;
      }
    }
    const directCallees = extractDirectCallees(graph, fn.functionEntityKey).slice(0, 12);
    const seenForEntry = new Set<string>();
    for (const callee of directCallees) {
      if (seenForEntry.has(callee.entityKey)) continue;
      seenForEntry.add(callee.entityKey);
      const prev = calleeFanIn.get(callee.entityKey);
      calleeFanIn.set(callee.entityKey, { name: callee.name, count: (prev?.count ?? 0) + 1 });
    }
    const rawSource = extractFunctionSourceText(fnData);
    let sourcePreview: string | undefined;
    if (rawSource && sourceBudget > 0) {
      const sliceLen = Math.min(3500, sourceBudget);
      sourcePreview = rawSource.length > sliceLen ? `${rawSource.slice(0, sliceLen)}\n/* ...truncated */` : rawSource;
      sourceBudget -= sourcePreview.length;
    }
    enrichedEntries.push({
      ...fn,
      ...(sourcePreview ? { sourcePreview } : {}),
      ...(directCallees.length > 0 ? { directCallees } : {}),
    });
  }

  const entryFileIds = new Set(entryFiles.map(file => file.fileId));
  const anchors = input.sharedAnchors
    ? input.sharedAnchors.map(anchor => ({
        ...anchor,
        reachableFromEntry: (anchor.entityKey !== undefined && reachableKeys.has(anchor.entityKey))
          || reachableNames.has(anchor.symbol)
          || (anchor.fileId !== undefined && entryFileIds.has(anchor.fileId)),
      }))
    : await findBoundaryAnchors(port, scope, reachableKeys, reachableNames, entryFiles, signal);
  const reachableAnchors = anchors.filter(item => item.reachableFromEntry);
  const unlinkedHighRiskAnchors = selectBalancedHighRiskAnchors(
    anchors.filter(item => !item.reachableFromEntry && item.category !== "navigation" && item.category !== "state"),
    24,
  );

  const priorityHubs: PriorityHub[] = [];
  const seenHub = new Set<string>();
  for (const [entityKey, info] of [...calleeFanIn.entries()].sort((a, b) => b[1].count - a[1].count)) {
    if (info.count < 2 || seenHub.has(entityKey)) continue;
    seenHub.add(entityKey);
    priorityHubs.push({ entityKey, name: info.name, reason: `shared callee of ${info.count} entry functions` });
    if (priorityHubs.length >= 4) break;
  }
  for (const anchor of reachableAnchors) {
    if (!anchor.entityKey || seenHub.has(anchor.entityKey)) continue;
    if (anchor.category === "navigation" || anchor.category === "state") continue;
    seenHub.add(anchor.entityKey);
    priorityHubs.push({ entityKey: anchor.entityKey, name: anchor.symbol, reason: `reachable ${anchor.category} sink anchor` });
    if (priorityHubs.length >= 6) break;
  }

  const requiredEntryChecklist = [
    ...enrichedEntries.map(fn => `entry:${fn.name} (${fn.functionEntityKey})`),
    ...reachableAnchors.slice(0, 8).map(anchor => `reachable-${anchor.category}:${anchor.symbol}${anchor.entityKey ? ` (${anchor.entityKey})` : ""}`),
  ];

  return {
    componentId: entry.componentId,
    componentName: entry.name,
    srcEntry: entry.srcEntry,
    attackVectors: entry.attackVectors,
    skills: entry.skills,
    ...(input.appPermissions && input.appPermissions.length > 0 ? { appPermissions: input.appPermissions } : {}),
    entryFiles,
    entryFunctions: enrichedEntries,
    ...(webviewHostCallers.length > 0 ? { webviewHostCallers } : {}),
    ...(priorityHubs.length > 0 ? { priorityHubs } : {}),
    reachableAnchors,
    unlinkedHighRiskAnchors,
    requiredEntryChecklist,
  };
}

async function safeInvoke(
  port: AnalysisToolPort,
  tool: string,
  args: unknown,
  scope: Omit<AnalysisToolScope, "requestId" | "signal">,
  signal?: AbortSignal,
): Promise<Record<string, unknown> | null> {
  signal?.throwIfAborted();
  try {
    const res = await port.invoke(tool, args, {
      ...scope,
      requestId: randomUUID(),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000),
    });
    return asRecord(res.data);
  } catch (error) {
    if (signal?.aborted) throw error;
    return null;
  }
}

async function findEntryFiles(
  port: AnalysisToolPort,
  scope: Omit<AnalysisToolScope, "requestId" | "signal">,
  stem: string,
  componentName: string,
  signal?: AbortSignal,
): Promise<readonly { readonly fileId: string; readonly path?: string }[]> {
  const queries = [...new Set([stem, componentName].filter(Boolean))];
  const byId = new Map<string, { readonly fileId: string; readonly path?: string }>();
  for (const query of queries) {
    const data = await safeInvoke(port, "arkreverse_list_source_files", { query, limit: 10 }, scope, signal);
    const files = Array.isArray(data?.files) ? data.files : Array.isArray(data?.items) ? data.items : [];
    for (const raw of files) {
      const rec = asRecord(raw);
      const fileId = str(rec?.fileId) ?? str(rec?.id);
      const path = str(rec?.path) ?? str(rec?.name);
      if (fileId && !byId.has(fileId)) byId.set(fileId, path ? { fileId, path } : { fileId });
    }
    if (byId.size >= 6) break;
  }
  return [...byId.values()].slice(0, 6);
}

async function findEntryFunctions(
  port: AnalysisToolPort,
  scope: Omit<AnalysisToolScope, "requestId" | "signal">,
  stem: string,
  componentName: string,
  entryFiles: readonly { readonly fileId: string; readonly path?: string }[],
  signal?: AbortSignal,
): Promise<readonly AttackEntryFunction[]> {
  const fileIds = new Set(entryFiles.map(file => file.fileId));
  const byKey = new Map<string, AttackEntryFunction>();
  const needles = [stem.toLowerCase(), componentName.toLowerCase()].filter(Boolean);
  const hookSet = new Set(ENTRY_HOOKS.map(h => h.toLowerCase()));

  // First harvest entry hook functions directly from the component's own source file(s),
  // avoiding global top-N truncation in large multi-module apps.
  for (const file of entryFiles.slice(0, 3)) {
    const fileData = await safeInvoke(port, "arkreverse_get_source_file", {
      fileId: file.fileId,
      offset: 0,
      limit: 1,
    }, scope, signal);
    const functions = Array.isArray(fileData?.functions) ? fileData.functions : [];
    for (const rawFn of functions) {
      const rec = asRecord(rawFn);
      const key = str(rec?.entityKey) ?? str(rec?.functionEntityKey);
      const name = str(rec?.displayName) ?? str(rec?.name);
      if (!key || !name) continue;
      const tail = (name.split(/[.:#]/).pop() ?? name).toLowerCase();
      if (hookSet.has(tail) && !byKey.has(key)) {
        byKey.set(key, { functionEntityKey: key, name, fileId: file.fileId });
      }
      if (byKey.size >= 8) break;
    }
    if (byKey.size >= 8) break;
  }

  for (const hook of ENTRY_HOOKS) {
    if (byKey.size >= 8) break;
    let cursor: string | undefined;
    for (let page = 0; page < 2 && byKey.size < 8; page++) {
      const data = await safeInvoke(port, "arkreverse_search", {
        query: hook,
        kind: "function",
        mode: "substring",
        limit: 40,
        ...(cursor ? { cursor } : {}),
      }, scope, signal);
      const items = extractItems(data);
      for (const item of items) {
        const key = str(item.entityKey) ?? str(item.functionEntityKey);
        const name = str(item.name) ?? str(item.displayName) ?? str(item.symbol) ?? hook;
        const fileId = str(item.fileId) ?? str(item.sourceUnitKey);
        const sourcePath = str(item.sourcePath) ?? str(item.logicalPath) ?? str(item.path);
        if (!key) continue;
        const matchesComponent = (fileId !== undefined && fileIds.has(fileId))
          || needles.some(n =>
            key.toLowerCase().includes(n)
            || name.toLowerCase().includes(n)
            || (sourcePath !== undefined && sourcePath.toLowerCase().includes(n)),
          );
        if (matchesComponent && !byKey.has(key)) {
          byKey.set(key, { functionEntityKey: key, name, ...(fileId ? { fileId } : {}) });
        }
      }
      const nextCursor = str(data?.nextCursor);
      if (!nextCursor || byKey.size > 0) break;
      cursor = nextCursor;
    }
  }
  return [...byKey.values()].slice(0, 8);
}

async function findBoundaryAnchors(
  port: AnalysisToolPort,
  scope: Omit<AnalysisToolScope, "requestId" | "signal">,
  reachableKeys: ReadonlySet<string>,
  reachableNames: ReadonlySet<string>,
  entryFiles: readonly { readonly fileId: string; readonly path?: string }[],
  signal?: AbortSignal,
): Promise<readonly BoundaryAnchor[]> {
  const entryFileIds = new Set(entryFiles.map(file => file.fileId));
  const seen = new Set<string>();
  const anchors: BoundaryAnchor[] = [];
  for (const spec of BOUNDARY_QUERIES) {
    const data = await safeInvoke(port, "arkreverse_search", {
      query: spec.query,
      mode: "substring",
      limit: 6,
    }, scope, signal);
    for (const item of extractItems(data)) {
      const entityKey = str(item.entityKey) ?? str(item.functionEntityKey);
      const fileId = str(item.fileId);
      const symbol = str(item.name) ?? str(item.symbol) ?? spec.query;
      const dedupeKey = `${spec.category}:${entityKey ?? symbol}:${fileId ?? ""}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      const reachableFromEntry = (entityKey !== undefined && reachableKeys.has(entityKey))
        || reachableNames.has(symbol)
        || (fileId !== undefined && entryFileIds.has(fileId));
      anchors.push({
        category: spec.category,
        symbol,
        ...(entityKey ? { entityKey } : {}),
        ...(fileId ? { fileId } : {}),
        reachableFromEntry,
      });
    }
  }
  return anchors;
}

function collectGraphNodes(data: Record<string, unknown> | null, keys: Set<string>, names: Set<string>): void {
  if (!data) return;
  const lists = [data.nodes, data.callees, data.edges, data.items];
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const raw of list) {
      const rec = asRecord(raw);
      if (!rec) continue;
      for (const k of [str(rec.entityKey), str(rec.functionEntityKey), str(rec.to), str(rec.target)]) {
        if (k) keys.add(k);
      }
      for (const n of [str(rec.name), str(rec.symbol)]) {
        if (n) names.add(n);
      }
    }
  }
}

function extractItems(data: Record<string, unknown> | null): readonly Record<string, unknown>[] {
  if (!data) return [];
  const rawList = Array.isArray(data.items) ? data.items
    : Array.isArray(data.results) ? data.results
      : Array.isArray(data.matches) ? data.matches
        : [];
  return rawList.map(asRecord).filter((item): item is Record<string, unknown> => item !== null);
}

function srcStem(srcEntry: string | null, fallback: string): string {
  if (!srcEntry) return fallback;
  const base = srcEntry.split(/[\\/]/).pop() ?? "";
  return base.replace(/\.(ets|ts|js)$/iu, "") || fallback;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function extractDirectCallees(data: Record<string, unknown> | null, rootKey: string): { readonly entityKey: string; readonly name: string }[] {
  if (!data) return [];
  const nameByKey = new Map<string, string>();
  for (const list of [data.nodes, data.items, data.callees]) {
    if (!Array.isArray(list)) continue;
    for (const raw of list) {
      const rec = asRecord(raw);
      const k = str(rec?.entityKey) ?? str(rec?.functionEntityKey) ?? str(rec?.id);
      const n = str(rec?.name) ?? str(rec?.displayName) ?? str(rec?.symbol);
      if (k && n) nameByKey.set(k, n);
    }
  }
  const direct = new Map<string, string>();
  if (Array.isArray(data.edges)) {
    for (const raw of data.edges) {
      const rec = asRecord(raw);
      const from = str(rec?.from) ?? str(rec?.source) ?? str(rec?.callerEntityKey);
      const to = str(rec?.to) ?? str(rec?.target) ?? str(rec?.calleeEntityKey);
      if (to && to !== rootKey && (from === undefined || from === rootKey)) {
        direct.set(to, nameByKey.get(to) ?? str(rec?.targetName) ?? to);
      }
    }
  }
  if (direct.size === 0 && Array.isArray(data.callees)) {
    for (const raw of data.callees) {
      const rec = asRecord(raw);
      const k = str(rec?.entityKey) ?? str(rec?.functionEntityKey);
      if (k && k !== rootKey) direct.set(k, str(rec?.name) ?? str(rec?.displayName) ?? k);
    }
  }
  return [...direct.entries()].map(([entityKey, name]) => ({ entityKey, name }));
}

function extractFunctionSourceText(data: Record<string, unknown> | null): string | undefined {
  if (!data) return undefined;
  for (const candidate of [data.source, data.text, data.code, asRecord(data.function)?.source, asRecord(data.view)?.text]) {
    const s = str(candidate);
    if (s) return s;
  }
  return undefined;
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

function selectBalancedHighRiskAnchors(anchors: readonly BoundaryAnchor[], maxTotal: number): BoundaryAnchor[] {
  const byCategory = new Map<BoundaryAnchor["category"], BoundaryAnchor[]>();
  for (const anchor of anchors) {
    const list = byCategory.get(anchor.category) ?? [];
    list.push(anchor);
    byCategory.set(anchor.category, list);
  }
  const order: BoundaryAnchor["category"][] = ["privacy", "data", "ipc", "web", "network", "file"];
  const selected: BoundaryAnchor[] = [];
  const cursors = new Map<BoundaryAnchor["category"], number>();
  let progressed = true;
  while (selected.length < maxTotal && progressed) {
    progressed = false;
    for (const category of order) {
      if (selected.length >= maxTotal) break;
      const list = byCategory.get(category);
      const index = cursors.get(category) ?? 0;
      if (!list || index >= list.length) continue;
      selected.push(list[index]!);
      cursors.set(category, index + 1);
      progressed = true;
    }
  }
  return selected;
}

const SENSITIVE_PERMISSION_RE = /PASTE|NOTIFICATION|SMS|TELEPHONY|CONTACT|CALENDAR|LOCATION|CAMERA|MICROPHONE|SCREEN|MEDIA|FILE|DATA|READ_|WRITE_|ACCESS_|MANAGE_|GET_|SYSTEM/i;

function extractDeclaredAppPermissions(appInfo: Record<string, unknown> | null): readonly string[] {
  if (!appInfo || !Array.isArray(appInfo.modules)) return [];
  const all = new Set<string>();
  for (const modRaw of appInfo.modules) {
    const mod = asRecord(modRaw);
    if (!mod || !Array.isArray(mod.permissions)) continue;
    for (const permRaw of mod.permissions) {
      const perm = typeof permRaw === "string" ? permRaw.trim() : str(asRecord(permRaw)?.name);
      if (perm) all.add(perm);
    }
  }
  return [...all]
    .sort((a, b) => {
      const aSensitive = SENSITIVE_PERMISSION_RE.test(a) ? 0 : 1;
      const bSensitive = SENSITIVE_PERMISSION_RE.test(b) ? 0 : 1;
      return aSensitive - bSensitive || a.localeCompare(b);
    })
    .slice(0, 40);
}

function extractReferenceItems(data: Record<string, unknown> | null): readonly Record<string, unknown>[] {
  if (!data) return [];
  const rawList = Array.isArray(data.references) ? data.references
    : Array.isArray(data.items) ? data.items
      : Array.isArray(data.results) ? data.results
        : [];
  return rawList.map(asRecord).filter((item): item is Record<string, unknown> => item !== null);
}

function inferModuleFromPath(path: string | undefined): string | null {
  if (!path) return null;
  const normalized = path.replace(/^\/+/, "");
  const parts = normalized.split("/").filter(Boolean);
  if (parts.length === 0) return null;
  if (parts[0]!.startsWith("@") && parts.length >= 2) return `${parts[0]}/${parts[1]}`;
  return parts[0]!;
}

function extractBridgeSites(source: unknown): readonly BridgeRegistrationSite[] {
  const rec = asRecord(source);
  if (!rec || rec.kind !== "webview-bridge-surface" || !Array.isArray(rec.sites)) return [];
  return rec.sites.map(asRecord).filter((item): item is Record<string, unknown> => item !== null).map(item => ({
    api: str(item.api) ?? "javaScriptProxy",
    ...(str(item.functionEntityKey) ? { functionEntityKey: str(item.functionEntityKey)! } : {}),
    ...(str(item.functionName) ? { functionName: str(item.functionName)! } : {}),
    ...(str(item.fileId) ? { fileId: str(item.fileId)! } : {}),
    ...(str(item.path) ? { path: str(item.path)! } : {}),
  }));
}

function collectBridgeEntryFiles(sites: readonly BridgeRegistrationSite[]): readonly { readonly fileId: string; readonly path?: string }[] {
  const byId = new Map<string, { readonly fileId: string; readonly path?: string }>();
  for (const site of sites) {
    const fileId = site.fileId ?? site.path;
    if (!fileId || byId.has(fileId)) continue;
    byId.set(fileId, site.path ? { fileId, path: site.path } : { fileId });
    if (byId.size >= 10) break;
  }
  return [...byId.values()];
}

function collectBridgeEntryFunctions(sites: readonly BridgeRegistrationSite[]): readonly AttackEntryFunction[] {
  const byKey = new Map<string, AttackEntryFunction>();
  for (const site of sites) {
    if (!site.functionEntityKey || byKey.has(site.functionEntityKey)) continue;
    byKey.set(site.functionEntityKey, {
      functionEntityKey: site.functionEntityKey,
      name: site.functionName ? `${site.functionName} [${site.api}]` : site.api,
      ...(site.fileId ? { fileId: site.fileId } : {}),
    });
    if (byKey.size >= 12) break;
  }
  return [...byKey.values()];
}
