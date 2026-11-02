import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { LightweightProjectPreparationService, ProjectService } from "@arkreverse/application";
import type { ProjectRootAuthorizer } from "./authorization.js";
import { asMcpAdapterError, toolErrorResult } from "./errors.js";
import type { McpJobRegistry } from "./jobs.js";
import type { McpProjectRegistry } from "./project-registry.js";
import { cfgUri, disassemblyUri, McpTextResourceStore, projectManifestUri, sourceUri } from "./resource-store.js";

const projectId = z.string().min(1).max(256);
const identity = z.string().min(1).max(1024);

export function registerArkReverseTools(server: McpServer, dependencies: {
  readonly authorizer: ProjectRootAuthorizer;
  readonly projects: McpProjectRegistry;
  readonly jobs: McpJobRegistry;
  readonly resources: McpTextResourceStore;
}): void {
  const { authorizer, projects, jobs, resources } = dependencies;

  server.registerTool("arkreverse_artifact_import", {
    title: "Import HarmonyOS artifact",
    description: "Create a new authorized ArkReverse project from ABC/HAP/APP/HSP/ZIP using the lightweight baseline pipeline.",
    inputSchema: z.object({ inputPath: z.string().min(1).max(4096),
      projectPath: z.string().min(1).max(4096), projectName: z.string().min(1).max(256).optional(),
      buildIndex: z.boolean().default(true) }).strict(),
  }, async ({ inputPath, projectPath, projectName, buildIndex }) => toolResult(async () => {
    authorizer.assertPermission("analysis-write");
    const input = await authorizer.authorizeExistingFile(inputPath, "analysis-write");
    const destination = await authorizer.authorizeCreatableProject(projectPath, "analysis-write");
    const workerPath = projects.rawWorkerPath;
    if (workerPath === undefined) throw new Error("MCP artifact import requires a configured --worker path");
    const project = await ProjectService.create(destination.realPath,
      projectName === undefined ? {} : { name: projectName });
    const id = project.manifest.projectId;
    const job = jobs.start(id, "project-import", async (signal, onProgress) => {
      try {
        const result = await new LightweightProjectPreparationService(project).prepare({
          inputPath: input.realPath, workerPath, buildIndex, signal,
        }, onProgress);
        await project.close();
        const summary = await projects.open(destination.realPath);
        return { ...result, summary };
      } catch (error) {
        await project.close(); throw error;
      }
    });
    return jsonResult({ ...job, projectPath: destination.realPath },
      [{ uri: job.reportUri, name: `Import job ${job.jobId}`, mimeType: "application/json" }]);
  }));

  server.registerTool("arkreverse_project_open", {
    title: "Open ArkReverse project",
    description: "Open an authorized local ArkReverse project and load its lightweight baseline context.",
    inputSchema: z.object({ projectPath: z.string().min(1).max(4096) }).strict(),
  }, async ({ projectPath }) => toolResult(async () => {
    const summary = await projects.open(projectPath);
    return jsonResult(summary, [{ uri: projectManifestUri(summary.projectId), name: `${summary.name} manifest`,
      mimeType: "application/json" }]);
  }));

  server.registerTool("arkreverse_list_source_files", {
    title: "List recovered source files",
    description: "Page through recovered source paths, classes, inheritance summaries, and function counts without decompiling source.",
    inputSchema: z.object({ projectId: projectId, cursor: z.string().max(1024).optional(),
      limit: z.number().int().min(1).max(200).optional() }).strict(),
  }, async ({ projectId: id, cursor, limit }) => toolResult(async () => jsonResult(
    projects.require(id).listSourceUnits({ ...(cursor === undefined ? {} : { cursor }),
      ...(limit === undefined ? {} : { limit }) }))));

  server.registerTool("arkreverse_get_source", {
    title: "Get decompiled JavaScript",
    description: "Generate or read one final JavaScript source unit. The large source text is returned by resource URI.",
    inputSchema: z.object({ projectId, sourceUnitKey: identity,
      mode: z.enum(["readable-js", "low-level-js"]).default("readable-js") }).strict(),
  }, async ({ projectId: id, sourceUnitKey, mode }) => toolResult(async () => {
    const generated = await projects.require(id).getSource({ sourceUnitKey, mode });
    const uri = sourceUri(id, sourceUnitKey, mode, generated.result.sourceId);
    resources.put({ uri, mimeType: "text/javascript", text: generated.result.text });
    return jsonResult({ schemaVersion: 1, kind: "arkreverse-source-result", projectId: id, sourceUnitKey,
      logicalPath: generated.result.logicalPath, sourceId: generated.result.sourceId,
      cacheStatus: generated.cacheStatus, overlayId: generated.overlayId,
      mode: generated.view.identity.sourceMode, syntax: generated.result.syntax,
      coverage: generated.view.coverage, diagnostics: generated.view.diagnostics, resourceUri: uri },
    [{ uri, name: generated.result.logicalPath, mimeType: "text/javascript" }]);
  }));

  server.registerTool("arkreverse_get_disassembly", {
    title: "Get Panda disassembly page",
    description: "Decode one bounded page of Panda instructions and return it through a JSON resource URI.",
    inputSchema: z.object({ projectId, functionEntityKey: identity,
      offset: z.number().int().min(0).optional(), limit: z.number().int().min(1).max(500).optional() }).strict(),
  }, async ({ projectId: id, functionEntityKey, offset = 0, limit = 200 }) => toolResult(async () => {
    const page = await projects.require(id).pandaPage({ functionEntityKey,
      instructionOffset: offset, instructionLimit: limit });
    const uri = disassemblyUri(id, functionEntityKey, offset, limit);
    resources.put({ uri, mimeType: "application/json", text: JSON.stringify(page) });
    return jsonResult({ schemaVersion: 1, kind: "arkreverse-disassembly-result", projectId: id,
      functionEntityKey, displayName: page.displayName, page: page.page,
      diagnostics: page.diagnostics.length, resourceUri: uri },
    [{ uri, name: `${page.displayName} Panda ${offset}`, mimeType: "application/json" }]);
  }));

  server.registerTool("arkreverse_search", {
    title: "Search ArkReverse project",
    description: "Search the baseline index, cached final JavaScript, or start an explicit progressive full-source search job.",
    inputSchema: z.object({ projectId, query: z.string().min(1).max(4096),
      scope: z.enum(["index", "cached-source", "full-source"]).default("index"),
      kind: z.string().min(1).max(64).optional(), caseSensitive: z.boolean().optional(),
      mode: z.enum(["substring", "exact-line"]).optional(),
      cursor: z.string().max(8192).optional(), limit: z.number().int().min(1).max(5000).optional() }).strict(),
  }, async ({ projectId: id, query, scope, kind, caseSensitive, mode, limit, cursor }) => toolResult(async () => {
    const session = projects.require(id);
    if (scope === "index") return jsonResult(session.searchPage(query, {
      ...(cursor === undefined ? {} : { cursor }), ...(kind === undefined ? {} : { kind }),
      ...(limit === undefined ? {} : { limit: Math.min(limit, 500) }) }));
    const requestedMatches = limit ?? 500;
    const searchOptions = { query, ...(caseSensitive === undefined ? {} : { caseSensitive }),
      ...(mode === undefined ? {} : { mode }),
      maxMatches: scope === "cached-source" ? Math.min(requestedMatches, 500) : requestedMatches };
    if (scope === "cached-source") return jsonResult(await session.searchSource(searchOptions));
    const job = jobs.start(id, "full-source-search", signal =>
      session.searchSource({ ...searchOptions, fullApplication: true, signal }));
    return jsonResult(job, [{ uri: job.reportUri, name: `Search job ${job.jobId}`, mimeType: "application/json" }]);
  }));

  server.registerTool("arkreverse_find_references", {
    title: "Find references",
    description: "Read bounded incoming/outgoing baseline references for an exact entity key.",
    inputSchema: z.object({ projectId, entityKey: identity,
      direction: z.enum(["incoming", "outgoing", "both"]).default("both"),
      relation: z.string().optional(), certainty: z.enum(["exact", "candidate", "unresolved"]).optional(),
      cursor: z.string().max(8192).optional(), limit: z.number().int().min(1).max(500).optional() }).strict(),
  }, async ({ projectId: id, entityKey, direction, limit, cursor, relation, certainty }) => toolResult(async () => jsonResult(
    projects.require(id).referencePage(entityKey, { direction, ...(limit === undefined ? {} : { limit }),
      ...(cursor === undefined ? {} : { cursor }), ...(relation === undefined ? {} : { relation }),
      ...(certainty === undefined ? {} : { certainty }) }))));

  server.registerTool("arkreverse_get_graph", {
    title: "Get control-flow or call graph",
    description: "Get a bounded call graph inline, or a transient CFG slice through a JSON resource URI.",
    inputSchema: z.discriminatedUnion("graph", [
      z.object({ graph: z.literal("call"), projectId, functionEntityKey: identity,
        direction: z.enum(["incoming", "outgoing", "both"]).optional(),
        depth: z.number().int().min(1).max(3).optional(), maxNodes: z.number().int().min(2).max(200).optional() }),
      z.object({ graph: z.literal("cfg"), projectId, functionEntityKey: identity,
        maxBlocks: z.number().int().min(1).max(500).optional(), maxEdges: z.number().int().min(1).max(5000).optional() }),
    ]),
  }, async (input) => toolResult(async () => {
    const session = projects.require(input.projectId);
    if (input.graph === "call") return jsonResult(session.callGraph(input.functionEntityKey, {
      ...(input.direction === undefined ? {} : { direction: input.direction }),
      ...(input.depth === undefined ? {} : { depth: input.depth }),
      ...(input.maxNodes === undefined ? {} : { maxNodes: input.maxNodes }) }));
    const maxBlocks = input.maxBlocks ?? 100; const maxEdges = input.maxEdges ?? 1000;
    const graph = await session.cfgSlice({ functionEntityKey: input.functionEntityKey, maxBlocks, maxEdges });
    const uri = cfgUri(input.projectId, input.functionEntityKey, maxBlocks, maxEdges);
    resources.put({ uri, mimeType: "application/json", text: JSON.stringify(graph) });
    return jsonResult({ schemaVersion: 1, kind: "arkreverse-cfg-result", projectId: input.projectId,
      functionEntityKey: input.functionEntityKey, blocks: graph.blocks.length, edges: graph.edges.length,
      truncated: graph.truncated, resourceUri: uri },
    [{ uri, name: `${graph.displayName} CFG`, mimeType: "application/json" }]);
  }));

  server.registerTool("arkreverse_export_sources", {
    title: "Export all sources",
    description: "Start a resumable streaming full-source export job. Requires manage access and an existing authorized destination directory.",
    inputSchema: z.object({ projectId, destination: z.string().min(1).max(4096),
      mode: z.enum(["readable-js", "low-level-js"]).default("readable-js"),
      concurrency: z.number().int().min(1).max(16).optional(), resume: z.boolean().optional() }).strict(),
  }, async ({ projectId: id, destination, concurrency, resume, mode }) => toolResult(async () => {
    authorizer.assertPermission("manage");
    const authorized = await authorizer.authorizeExistingProject(destination, "manage");
    const session = projects.require(id);
    const job = jobs.start(id, "source-export", (signal, onProgress) => session.exportSources({
      destination: authorized.realPath, signal, mode,
      ...(concurrency === undefined ? {} : { concurrency }), ...(resume === undefined ? {} : { resume })
    }, onProgress));
    return jsonResult(job, [{ uri: job.reportUri, name: `Export job ${job.jobId}`, mimeType: "application/json" }]);
  }));

  server.registerTool("arkreverse_job_status", {
    title: "Get ArkReverse job status",
    description: "Return current status, progress, error, and report URI for a long-running job.",
    inputSchema: z.object({ projectId, jobId: z.string().uuid() }).strict(),
  }, async ({ projectId: id, jobId }) => toolResult(async () => jsonResult(jobs.status(id, jobId))));

  server.registerTool("arkreverse_job_cancel", {
    title: "Cancel ArkReverse job",
    description: "Request cooperative cancellation of a progressive search or streaming export job.",
    inputSchema: z.object({ projectId, jobId: z.string().uuid() }).strict(),
  }, async ({ projectId: id, jobId }) => toolResult(async () => jsonResult(jobs.cancel(id, jobId))));
}

async function toolResult(action: () => Promise<CallToolResult> | CallToolResult): Promise<CallToolResult> {
  try { return await action(); }
  catch (error) { return toolErrorResult(asMcpAdapterError(error)); }
}

function jsonResult(value: unknown,
                    links: readonly { readonly uri: string; readonly name: string; readonly mimeType: string }[] = []):
CallToolResult {
  return { content: [
    { type: "text" as const, text: JSON.stringify(value) },
    ...links.map(link => ({ type: "resource_link" as const, uri: link.uri, name: link.name,
      mimeType: link.mimeType })),
  ], structuredContent: value as Record<string, unknown> };
}
