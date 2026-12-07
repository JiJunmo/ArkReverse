import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import type { ProjectRootAuthorizer } from "./authorization.js";
import { asMcpAdapterError, McpAdapterError, toolErrorResult } from "./errors.js";
import type { McpJobRegistry } from "./jobs.js";
import type { McpProjectRegistry } from "./project-registry.js";
import { cfgUri, disassemblyUri, McpTextResourceStore, projectManifestUri, sourceUri } from "./resource-store.js";
import type { McpServiceRuntime } from "./service-runtime.js";

const projectId = z.string().min(1).max(256);
const projectPathOpt = z.string().min(1).max(4096).optional();
const identity = z.string().min(1).max(1024);

export function createProgressReporter(context: unknown): (progress: unknown) => void {
  const mcpReq = (context as {
    mcpReq?: {
      _meta?: { progressToken?: string | number };
      notify?: (notification: { method: string; params: Record<string, unknown> }) => Promise<void>;
      log?: (level: "info", data: unknown, logger?: string) => Promise<void>;
    };
  } | undefined)?.mcpReq;
  const token = mcpReq?._meta?.progressToken;
  let lastLogAt = 0;
  let lastStage: unknown;
  return (progress: unknown) => {
    const rec = typeof progress === "object" && progress !== null ? progress as Record<string, unknown> : {};
    const completed = typeof rec.completed === "number" ? rec.completed :
      typeof rec.completedUnits === "number" ? rec.completedUnits :
      typeof rec.completedFunctions === "number" ? rec.completedFunctions :
      typeof rec.percent === "number" ? rec.percent : 0;
    const total = typeof rec.total === "number" ? rec.total :
      typeof rec.totalUnits === "number" ? rec.totalUnits :
      typeof rec.totalFunctions === "number" ? rec.totalFunctions :
      typeof rec.percent === "number" ? 100 : undefined;
    const message = typeof rec.message === "string" ? rec.message : undefined;
    if (token !== undefined && typeof mcpReq?.notify === "function") {
      void mcpReq.notify({
        method: "notifications/progress",
        params: {
          progressToken: token,
          progress: completed,
          ...(total === undefined ? {} : { total }),
          ...(message === undefined ? {} : { message }),
        },
      }).catch(() => undefined);
    }
    const now = Date.now();
    if (typeof mcpReq?.log === "function" && (rec.stage !== lastStage || now - lastLogAt >= 1_000)) {
      lastStage = rec.stage;
      lastLogAt = now;
      void mcpReq.log("info", progress, "arkreverse-job").catch(() => undefined);
    }
  };
}

export function registerArkReverseTools(server: McpServer, dependencies: {
  readonly authorizer: ProjectRootAuthorizer;
  readonly projects: McpProjectRegistry;
  readonly jobs: McpJobRegistry;
  readonly resources: McpTextResourceStore;
  readonly runtime: McpServiceRuntime;
}): void {
  const { projects, jobs, resources, runtime } = dependencies;

  server.registerTool("arkreverse_artifact_import", {
    title: "Import HarmonyOS / OpenHarmony package(s)",
    description: "[HarmonyOS / OpenHarmony ONLY — NOT for Android .apk/.aab/.dex or iOS .ipa] Create and open (or append to, with append=true) an authorized ArkReverse project from one or more HarmonyOS/OpenHarmony ArkTS packages (.hap, .hsp, .app, .abc, or .zip containing HarmonyOS modules.abc) with cross-package HAP/HSP linking. Set buildIndex=false for sub-second open and run arkreverse_reindex in the background if needed. Waits up to waitMs (default 5000ms) to return the opened summary directly when fast.",
    inputSchema: z.object({ inputPath: z.string().min(1).max(4096).optional(),
      inputPaths: z.array(z.string().min(1).max(4096)).min(1).max(64).optional(),
      artifactId: z.string().max(128).optional(),
      projectPath: z.string().min(1).max(4096).optional(), projectName: z.string().min(1).max(256).optional(),
      append: z.boolean().optional(),
      buildIndex: z.boolean().default(true),
      waitMs: z.number().int().min(0).max(120_000).default(5_000) }).strict(),
  }, async ({ waitMs, ...input }, context) => toolResult(async () => {
    const job = await runtime.importArtifact(
      { ...input, ...(input.inputPath === undefined ? {} : { inputPath: input.inputPath }) } as Parameters<McpServiceRuntime["importArtifact"]>[0],
      createProgressReporter(context),
    );
    const current = waitMs > 0 ? await jobs.waitFor(job.projectId, job.jobId, waitMs) : job;
    const reportResult = current.state === "completed"
      ? jobs.result(job.projectId, job.jobId) as { summary?: unknown } | undefined
      : undefined;
    return jsonResult({
      ...current,
      projectPath: job.projectPath,
      ...(reportResult?.summary === undefined ? {} : { completed: true, open: true, summary: reportResult.summary }),
    }, [{ uri: job.reportUri, name: `Import job ${job.jobId}`, mimeType: "application/json" }]);
  }));

  server.registerTool("arkreverse_reindex", {
    title: "Build or resume baseline index",
    description: "Build or resume the global symbol/reference/string baseline index in the background (for example after arkreverse_artifact_import with buildIndex=false). Requires analysis-write.",
    inputSchema: z.object({ projectId, projectPath: projectPathOpt,
      waitMs: z.number().int().min(0).max(120_000).default(5_000) }).strict(),
  }, async ({ projectId: id, projectPath, waitMs }, context) => toolResult(async () => {
    const job = await runtime.reindexProject(id, projectPath, createProgressReporter(context));
    const current = waitMs > 0 ? await jobs.waitFor(job.projectId, job.jobId, waitMs) : job;
    const reportResult = current.state === "completed"
      ? jobs.result(job.projectId, job.jobId) as { summary?: unknown; baselines?: unknown } | undefined
      : undefined;
    return jsonResult({
      ...current,
      projectPath: job.projectPath,
      ...(reportResult === undefined ? {} : { completed: true, open: true, summary: reportResult.summary, baselines: reportResult.baselines }),
    }, [{ uri: job.reportUri, name: `Reindex job ${job.jobId}`, mimeType: "application/json" }]);
  }));

  server.registerTool("arkreverse_project_open", {
    title: "Open ArkReverse HarmonyOS project",
    description: "[HarmonyOS / OpenHarmony] Open an existing ArkReverse HarmonyOS analysis project (.arkr directory) by absolute .arkr path or by a project ID available to this service.",
    inputSchema: z.object({ projectPath: z.string().min(1).max(4096).optional(), projectId: projectId.optional() }).strict(),
  }, async ({ projectPath, projectId: id }) => toolResult(async () => {
    if ((projectPath === undefined) === (id === undefined)) {
      throw new McpAdapterError("INVALID_ARGUMENT", "Provide exactly one projectPath or projectId");
    }
    const resolvedPath = projectPath ?? (projects.rememberedPath(id!) ?? await runtime.projectPath(id!));
    const summary = await projects.open(resolvedPath);
    return jsonResult(summary, [{ uri: projectManifestUri(summary.projectId), name: `${summary.name} manifest`,
      mimeType: "application/json" }]);
  }));

  server.registerTool("arkreverse_list_source_files", {
    title: "List recovered HarmonyOS source files",
    description: "[HarmonyOS / OpenHarmony] Page through recovered HarmonyOS ArkTS/JS source paths, classes, inheritance summaries, and function counts in an open .arkr project without decompiling source. Optional query filters by path or class name.",
    inputSchema: z.object({ projectId, projectPath: projectPathOpt,
      query: z.string().max(4096).optional(),
      cursor: z.string().max(1024).optional(),
      limit: z.number().int().min(1).max(200).optional() }).strict(),
  }, async ({ projectId: id, projectPath, query, cursor, limit }) => toolResult(async () => {
    const session = await runtime.ensureProject(id, projectPath);
    if (query === undefined || query.trim() === "") {
      return jsonResult(session.listSourceUnits({
        ...(cursor === undefined ? {} : { cursor }),
        ...(limit === undefined ? {} : { limit }),
      }));
    }
    const needle = query.trim().toLowerCase();
    const matched = session.sourceDirectory()
      .filter(({ unit }) =>
        unit.logicalPath.toLowerCase().includes(needle)
        || unit.moduleName.toLowerCase().includes(needle)
        || unit.classes.some(cls => cls.displayName.toLowerCase().includes(needle)))
      .sort((a, b) => a.unit.logicalPath.localeCompare(b.unit.logicalPath) || a.unit.sourceUnitKey.localeCompare(b.unit.sourceUnitKey));
    const offset = cursor === undefined ? 0 : Number.parseInt(cursor, 10);
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > matched.length) {
      throw new McpAdapterError("INVALID_ARGUMENT", "Source-unit cursor is invalid or stale");
    }
    const pageLimit = limit ?? 100;
    const slice = matched.slice(offset, offset + pageLimit);
    const nextOffset = offset + slice.length;
    return jsonResult({
      schemaVersion: 1,
      kind: "headless-source-unit-page",
      projectId: id,
      items: slice.map(({ artifactId, unit }) => ({
        sourceUnitKey: unit.sourceUnitKey,
        artifactId,
        logicalPath: unit.logicalPath,
        moduleName: unit.moduleName,
        pathEvidence: unit.pathEvidence,
        classCount: unit.classes.length,
        functionCount: unit.functionCount,
        classes: unit.classes.map(cls => ({ classUnitKey: cls.classUnitKey, displayName: cls.displayName, baseClass: cls.baseClass })),
      })),
      nextCursor: nextOffset < matched.length ? String(nextOffset) : null,
      total: matched.length,
      enumerationComplete: nextOffset >= matched.length,
    });
  }));

  server.registerTool("arkreverse_get_source", {
    title: "Get decompiled HarmonyOS ArkTS/JS source",
    description: "[HarmonyOS / OpenHarmony — Read Decompiled File JS] Generate/read decompiled JavaScript code from HarmonyOS Panda bytecode (.abc) for one sourceUnitKey (returns inline text by default + resourceUri). Decision guide: get_source = full file JS code; get_function = single function JS code; get_source_file = class/function symbol catalog without decompiling; read_package_file = raw HarmonyOS HAP/HSP/APP archive entry (module.json/rawfile/.so); get_resource = decoded HarmonyOS resources.index entry.",
    inputSchema: z.object({ projectId, projectPath: projectPathOpt, sourceUnitKey: identity,
      mode: z.enum(["readable-js", "low-level-js"]).default("readable-js"),
      includeContent: z.boolean().default(true),
      offset: z.number().int().min(0).optional(),
      limit: z.number().int().min(1).max(200_000).optional() }).strict(),
  }, async ({ projectId: id, projectPath, sourceUnitKey, mode, includeContent, offset = 0, limit = 64_000 }, context) => toolResult(async () => {
    const session = await runtime.ensureProject(id, projectPath);
    const generated = await runtime.query(id, `source:${sourceUnitKey}:${mode}:${session.annotations.snapshot().revision}`,
      signal => session.getFinalSource({ sourceUnitKey, mode, signal }), context.mcpReq.signal);
    const uri = sourceUri(id, sourceUnitKey, mode, generated.view.sourceId);
    resources.put({ uri, mimeType: "text/javascript", text: generated.view.text });
    const fullText = generated.view.text;
    const clampedOffset = Math.min(offset, fullText.length);
    const slice = fullText.slice(clampedOffset, clampedOffset + limit);
    const nextOffset = clampedOffset + slice.length < fullText.length ? clampedOffset + slice.length : null;
    return jsonResult({
      schemaVersion: 1,
      kind: "arkreverse-source-result",
      projectId: id,
      sourceUnitKey,
      logicalPath: generated.view.logicalPath,
      sourceId: generated.view.sourceId,
      cacheStatus: generated.cacheStatus,
      overlayId: generated.overlayId,
      mode: generated.view.identity.sourceMode,
      syntax: {
        status: generated.view.syntax,
        diagnostics: generated.view.diagnostics.filter(value => value.category === "syntax").map(value => value.message),
      },
      coverage: generated.view.coverage,
      diagnostics: generated.view.diagnostics,
      resourceUri: uri,
      ...(includeContent ? {
        text: slice,
        offset: clampedOffset,
        totalCharacters: fullText.length,
        nextOffset,
      } : {}),
    }, [{ uri, name: generated.view.logicalPath, mimeType: "text/javascript" }]);
  }));

  server.registerTool("arkreverse_get_disassembly", {
    title: "Get HarmonyOS Panda disassembly page",
    description: "[HarmonyOS / OpenHarmony] Decode one bounded page of ArkTS/Panda bytecode instructions (NOT Android Dalvik/Smali) by functionEntityKey or symbol (e.g. 'ClassName.methodName'). Returns instructions inline by default plus resourceUri.",
    inputSchema: z.object({ projectId, projectPath: projectPathOpt,
      functionEntityKey: identity.optional(),
      symbol: z.string().min(1).max(1024).optional(),
      sourcePath: z.string().min(1).max(4096).optional(),
      offset: z.number().int().min(0).optional(),
      limit: z.number().int().min(1).max(500).optional(),
      includeContent: z.boolean().default(true) }).strict(),
  }, async ({ projectId: id, projectPath, functionEntityKey, symbol, sourcePath, offset = 0, limit = 200, includeContent }, context) => toolResult(async () => {
    const session = await runtime.ensureProject(id, projectPath);
    const resolvedKey = runtime.resolveEntityKey(session, {
      ...(functionEntityKey === undefined ? {} : { entityKey: functionEntityKey }),
      ...(symbol === undefined ? {} : { symbol }),
      ...(sourcePath === undefined ? {} : { sourcePath }),
      kind: "function",
    });
    const page = await runtime.query(id, `panda:${resolvedKey}:${offset}:${limit}`, signal =>
      session.pandaPage({ functionEntityKey: resolvedKey, instructionOffset: offset, instructionLimit: limit, signal }), context.mcpReq.signal);
    const uri = disassemblyUri(id, resolvedKey, offset, limit);
    resources.put({ uri, mimeType: "application/json", text: JSON.stringify(page) });
    return jsonResult({
      schemaVersion: 1,
      kind: "arkreverse-disassembly-result",
      projectId: id,
      functionEntityKey: resolvedKey,
      displayName: page.displayName,
      page: page.page,
      diagnostics: page.diagnostics.length,
      resourceUri: uri,
      ...(includeContent ? {
        artifactId: page.artifactId,
        sourceUnitKey: page.sourceUnitKey,
        logicalPath: page.logicalPath,
        instructions: page.instructions,
        referencedStrings: page.referencedStrings,
      } : {}),
    }, [{ uri, name: `${page.displayName} Panda ${offset}`, mimeType: "application/json" }]);
  }));

  server.registerTool("arkreverse_search", {
    title: "Search ArkReverse HarmonyOS project",
    description: "[HarmonyOS / OpenHarmony] Search an open HarmonyOS (.arkr) project's baseline index (supports ClassName, methodName, or ClassName.methodName), cached final JavaScript, or start a progressive full-source search job.",
    inputSchema: z.object({ projectId, projectPath: projectPathOpt, query: z.string().min(1).max(4096),
      scope: z.enum(["index", "cached-source", "full-source"]).default("index"),
      kind: z.string().min(1).max(64).optional(), caseSensitive: z.boolean().optional(),
      mode: z.enum(["substring", "exact-line", "exact", "prefix", "fulltext"]).optional(),
      cursor: z.string().max(8192).optional(), limit: z.number().int().min(1).max(5000).optional() }).strict(),
  }, async ({ projectId: id, projectPath, query, scope, kind, caseSensitive, mode, limit, cursor }, context) => toolResult(async () => {
    const session = await runtime.ensureProject(id, projectPath);
    if (scope === "index") {
      const indexMode = mode === "exact-line" ? "exact" : mode;
      return jsonResult(session.searchPage(query, {
        ...(cursor === undefined ? {} : { cursor }),
        ...(kind === undefined ? {} : { kind }),
        ...(indexMode === undefined ? {} : { mode: indexMode }),
        ...(limit === undefined ? {} : { limit: Math.min(limit, 500) }),
      }));
    }
    const requestedMatches = limit ?? 500;
    const sourceMode = mode === "exact" || mode === "exact-line" ? "exact-line" as const :
      mode === undefined ? undefined : "substring" as const;
    const searchOptions = { query, ...(caseSensitive === undefined ? {} : { caseSensitive }),
      ...(sourceMode === undefined ? {} : { mode: sourceMode }),
      maxMatches: scope === "cached-source" ? Math.min(requestedMatches, 500) : requestedMatches };
    if (scope === "cached-source") return jsonResult(await session.searchSource(searchOptions));
    const job = jobs.start(id, "full-source-search", (signal, progress) =>
      session.searchSource({ ...searchOptions, fullApplication: true, signal, schedule: runtime.bulkSchedule(id, signal) }, progress),
      createProgressReporter(context));
    return jsonResult(job, [{ uri: job.reportUri, name: `Search job ${job.jobId}`, mimeType: "application/json" }]);
  }));

  server.registerTool("arkreverse_find_references", {
    title: "Find HarmonyOS symbol references",
    description: "[HarmonyOS / OpenHarmony] Read bounded incoming/outgoing references inside an open HarmonyOS (.arkr) project for an exact entityKey OR by symbol name (e.g. 'BridgeJsInvoker.allowSamePageHost' + optional sourcePath). scopeComplete denotes index scan coverage, not complete dynamic dispatch resolution.",
    inputSchema: z.object({ projectId, projectPath: projectPathOpt,
      entityKey: identity.optional(),
      symbol: z.string().min(1).max(1024).optional(),
      sourcePath: z.string().min(1).max(4096).optional(),
      kind: z.string().min(1).max(64).optional(),
      direction: z.enum(["incoming", "outgoing", "both"]).default("both"),
      relation: z.string().optional(), certainty: z.enum(["exact", "candidate", "unresolved"]).optional(),
      cursor: z.string().max(8192).optional(), limit: z.number().int().min(1).max(500).optional() }).strict(),
  }, async ({ projectId: id, projectPath, entityKey, symbol, sourcePath, kind, direction, limit, cursor, relation, certainty }) => toolResult(async () => {
    const session = await runtime.ensureProject(id, projectPath);
    const resolvedKey = runtime.resolveEntityKey(session, {
      ...(entityKey === undefined ? {} : { entityKey }),
      ...(symbol === undefined ? {} : { symbol }),
      ...(sourcePath === undefined ? {} : { sourcePath }),
      ...(kind === undefined ? {} : { kind }),
    });
    return jsonResult(session.referencePage(resolvedKey, {
      direction,
      ...(limit === undefined ? {} : { limit }),
      ...(cursor === undefined ? {} : { cursor }),
      ...(relation === undefined ? {} : { relation }),
      ...(certainty === undefined ? {} : { certainty }),
    }));
  }));

  server.registerTool("arkreverse_get_graph", {
    title: "Get HarmonyOS CFG or call graph",
    description: "[HarmonyOS / OpenHarmony] Get a bounded call/constructor graph (graph='call') or control-flow graph slice (graph='cfg') from an open HarmonyOS (.arkr) project by functionEntityKey or symbol (e.g. 'ClassName.methodName').",
    inputSchema: z.object({
      graph: z.enum(["call", "cfg"]),
      projectId,
      projectPath: projectPathOpt,
      functionEntityKey: identity.optional(),
      symbol: z.string().min(1).max(1024).optional(),
      sourcePath: z.string().min(1).max(4096).optional(),
      direction: z.enum(["incoming", "outgoing", "both"]).optional(),
      depth: z.number().int().min(1).max(3).optional(),
      maxNodes: z.number().int().min(2).max(200).optional(),
      certainty: z.enum(["exact", "candidate", "unresolved"]).optional(),
      maxBlocks: z.number().int().min(1).max(500).optional(),
      maxEdges: z.number().int().min(1).max(5000).optional(),
      includeContent: z.boolean().default(true),
    }).strict(),
  }, async (input, context) => toolResult(async () => {
    if (input.graph === "call" && (input.maxBlocks !== undefined || input.maxEdges !== undefined)) {
      throw new McpAdapterError("INVALID_ARGUMENT", "maxBlocks and maxEdges are only valid when graph='cfg'");
    }
    if (input.graph === "cfg" && (input.direction !== undefined || input.depth !== undefined || input.maxNodes !== undefined || input.certainty !== undefined)) {
      throw new McpAdapterError("INVALID_ARGUMENT", "direction, depth, maxNodes, and certainty are only valid when graph='call'");
    }
    const session = await runtime.ensureProject(input.projectId, input.projectPath);
    const resolvedKey = runtime.resolveEntityKey(session, {
      ...(input.functionEntityKey === undefined ? {} : { entityKey: input.functionEntityKey }),
      ...(input.symbol === undefined ? {} : { symbol: input.symbol }),
      ...(input.sourcePath === undefined ? {} : { sourcePath: input.sourcePath }),
      kind: "function",
    });
    if (input.graph === "call") {
      return jsonResult(session.callGraph(resolvedKey, {
        ...(input.direction === undefined ? {} : { direction: input.direction }),
        ...(input.depth === undefined ? {} : { depth: input.depth }),
        ...(input.maxNodes === undefined ? {} : { maxNodes: input.maxNodes }),
        ...(input.certainty === undefined ? {} : { certainty: input.certainty }),
      }));
    }
    const maxBlocks = input.maxBlocks ?? 100;
    const maxEdges = input.maxEdges ?? 1000;
    const graph = await runtime.query(input.projectId, `cfg:${resolvedKey}:${maxBlocks}:${maxEdges}`, signal =>
      session.cfgSlice({ functionEntityKey: resolvedKey, maxBlocks, maxEdges, signal }), context.mcpReq.signal);
    const uri = cfgUri(input.projectId, resolvedKey, maxBlocks, maxEdges);
    resources.put({ uri, mimeType: "application/json", text: JSON.stringify(graph) });
    return jsonResult({
      schemaVersion: 1,
      kind: "arkreverse-cfg-result",
      projectId: input.projectId,
      functionEntityKey: resolvedKey,
      blocks: graph.blocks.length,
      edges: graph.edges.length,
      truncated: graph.truncated,
      resourceUri: uri,
      ...(input.includeContent ? { cfg: graph } : {}),
    }, [{ uri, name: `${graph.displayName} CFG`, mimeType: "application/json" }]);
  }));

  server.registerTool("arkreverse_export_sources", {
    title: "Export all HarmonyOS decompiled sources",
    description: "[HarmonyOS / OpenHarmony] Start a resumable streaming full-source export job for an open HarmonyOS (.arkr) project. Requires manage access and an existing authorized destination directory.",
    inputSchema: z.object({ projectId, projectPath: projectPathOpt, destination: z.string().min(1).max(4096).optional(),
      mode: z.enum(["readable-js", "low-level-js"]).default("readable-js"),
      concurrency: z.number().int().min(1).max(16).optional(), resume: z.boolean().optional() }).strict(),
  }, async ({ projectId: id, projectPath, destination, concurrency, resume, mode }, context) => toolResult(async () => {
    const job = await runtime.exportSources({ projectId: id, projectPath, destination, mode, concurrency, resume }, createProgressReporter(context));
    return jsonResult(job, [{ uri: job.reportUri, name: `Export job ${job.jobId}`, mimeType: "application/json" }]);
  }));

  server.registerTool("arkreverse_job_status", {
    title: "Get ArkReverse job status",
    description: "Return current status, progress (with percent), error, and report URI for a long-running job.",
    inputSchema: z.object({ projectId, jobId: z.string().uuid() }).strict(),
  }, async ({ projectId: id, jobId }) => toolResult(async () => jsonResult(jobs.status(id, jobId))));

  server.registerTool("arkreverse_job_cancel", {
    title: "Cancel ArkReverse job",
    description: "Request cooperative cancellation of a progressive search, indexing, or streaming export job.",
    inputSchema: z.object({ projectId, jobId: z.string().uuid() }).strict(),
  }, async ({ projectId: id, jobId }) => toolResult(async () => jsonResult(jobs.cancel(id, jobId))));
}

export async function toolResult(action: () => Promise<CallToolResult> | CallToolResult): Promise<CallToolResult> {
  try { return await action(); }
  catch (error) { return toolErrorResult(asMcpAdapterError(error)); }
}

export function jsonResult(value: unknown,
                    links: readonly { readonly uri: string; readonly name: string; readonly mimeType: string }[] = []):
CallToolResult {
  return { content: [
    { type: "text" as const, text: JSON.stringify(value) },
    ...links.map(link => ({ type: "resource_link" as const, uri: link.uri, name: link.name,
      mimeType: link.mimeType })),
  ], structuredContent: value as Record<string, unknown> };
}
