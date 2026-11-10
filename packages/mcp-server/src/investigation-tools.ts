import { randomUUID } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import type { McpServiceRuntime } from "./service-runtime.js";
import { McpAdapterError } from "./errors.js";
import { jsonResult, toolResult } from "./tools.js";
import { NavigationService, trashProjectDirectory } from "@arkreverse/application";

const id = z.string().min(1).max(8192);
const project = { projectId: z.string().min(1).max(256) };
const mode = z.enum(["readable-js", "low-level-js"]).default("readable-js");
const paging = { cursor: z.string().max(8192).optional(), limit: z.number().int().min(1).max(500).optional() };
const annotationKind = z.enum(["rename", "comment"]);

function defined<T extends object>(value: T): { [K in keyof T]: Exclude<T[K], undefined> } {
  return Object.fromEntries(Object.entries(value).filter(([, value]) => value !== undefined)) as
    { [K in keyof T]: Exclude<T[K], undefined> };
}

export function registerInvestigationTools(server: McpServer, runtime: McpServiceRuntime, transport: "stdio" | "streamable-http" = "stdio"): void {
  const { projects, authorizer, resources, jobs } = runtime;
  const data = (projectId: string, value: unknown, title: string) => {
    const uri = `arkreverse://project/${encodeURIComponent(projectId)}/data/${randomUUID()}`;
    if (!resources.put({ uri, mimeType: "application/json", text: JSON.stringify(value) }))
      throw new McpAdapterError("INVALID_ARGUMENT", "Result exceeds the bounded resource store; request a smaller file/page");
    return jsonResult({ projectId, resourceUri: uri }, [{ uri, name: title, mimeType: "application/json" }]);
  };
  server.registerTool("arkreverse_list_package_files", {
    description: "List original package roots or page one container. Nested containers expose childContainerId; read-only.",
    inputSchema: z.object({ ...project, containerId: id.optional(), prefix: z.string().max(4096).optional(),
      recursive: z.boolean().optional(), query: z.string().max(4096).optional(),
      kind: z.enum(["directory", "container", "configuration", "text", "image", "native-library", "abc", "resource-index", "binary"]).optional(), ...paging }).strict(),
  }, input => toolResult(async () => {
    const files = projects.require(input.projectId).files;
    if (input.containerId === undefined) return jsonResult({ roots: (await files.roots()).map(root => ({
      ...root, containerId: files.rootContainerId(root.rootId) })) });
    return jsonResult(await files.list(defined({ ...input, containerId: input.containerId })));
  }));
  server.registerTool("arkreverse_read_package_file", {
    description: "Read a bounded original package file range as a resource. Offsets are bytes; binary is base64. Read-only, maximum file budget 64 MiB.",
    inputSchema: z.object({ ...project, fileId: id, offset: z.number().int().min(0).default(0),
      limit: z.number().int().min(1).max(2 * 1024 ** 2).default(256 * 1024) }).strict(),
  }, (input, context) => toolResult(async () => {
    const value = await runtime.query(input.projectId, `package:${input.fileId}`, () =>
      projects.require(input.projectId).files.read(input.fileId), context.mcpReq.signal);
    if (input.offset > value.bytes.length) throw new McpAdapterError("INVALID_ARGUMENT", "Offset exceeds file size");
    const bytes = value.bytes.subarray(input.offset, input.offset + input.limit);
    let text: string | null = null;
    if (["text", "configuration"].includes(value.file.kind)) {
      try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { /* Byte ranges may split UTF-8. */ }
    }
    return data(input.projectId, { file: value.file, contentHash: value.contentHash, offset: input.offset,
      returnedBytes: bytes.length, totalBytes: value.bytes.length, hasMore: input.offset + bytes.length < value.bytes.length,
      encoding: "base64", bytes: bytes.toString("base64"), text }, value.file.name);
  }));
  server.registerTool("arkreverse_get_app_info", {
    description: "Get application/module/component/permission summary with original configuration evidence. Read-only.",
    inputSchema: z.object({ ...project, rootId: id.optional() }).strict(),
  }, input => toolResult(async () => data(input.projectId,
    await projects.require(input.projectId).appInfo.get(input.rootId), "Application information")));
  server.registerTool("arkreverse_list_resources", {
    description: "Page decoded resource values by name, type and qualifier; unknown formats retain diagnostics. Read-only.",
    inputSchema: z.object({ ...project, rootId: id.optional(), indexFileId: id.optional(), query: z.string().max(4096).optional(),
      type: z.string().max(128).optional(), qualifier: z.string().max(256).optional(), ...paging }).strict(),
  }, input => toolResult(async () => jsonResult(await projects.require(input.projectId).packageResources.list(defined(input)))));
  server.registerTool("arkreverse_get_resource", {
    description: "Read a resource by exact resourceKey, retaining language/density variants and media file identities. Read-only.",
    inputSchema: z.object({ ...project, resourceKey: id }).strict(),
  }, input => toolResult(async () => data(input.projectId,
    await projects.require(input.projectId).packageResources.get(input.resourceKey), "Resource value")));
  server.registerTool("arkreverse_get_source_file", {
    description: "Read catalog metadata, classes, inheritance and functions for one exact source unit without generating code. Read-only.",
    inputSchema: z.object({ ...project, sourceUnitKey: id }).strict(),
  }, input => toolResult(() => data(input.projectId,
    projects.require(input.projectId).sourceFile(input.sourceUnitKey), "Source file catalog")));
  server.registerTool("arkreverse_get_function", {
    description: "Get a function's verified identity, final JS body/range, quality and diagnostics. Read-only; may generate its source unit.",
    inputSchema: z.object({ ...project, functionEntityKey: id, mode }).strict(),
  }, (input, context) => toolResult(async () => {
    const session = projects.require(input.projectId), info = session.functionInfo(input.functionEntityKey);
    const result = await runtime.query(input.projectId, `source:${info.sourceUnitKey}:${input.mode}:${session.annotations.snapshot().revision}`,
      signal => session.getFinalSource({ sourceUnitKey: info.sourceUnitKey, mode: input.mode, signal }), context.mcpReq.signal);
    const fn = result.view.functions.find(fn => fn.entityKey === input.functionEntityKey);
    const range = fn?.bodyRange ?? null;
    return data(input.projectId, { ...info, sourceId: result.view.sourceId, mode: input.mode, quality: fn ?? null,
      text: range === null ? null : result.view.text.slice(range.start, range.end),
      diagnostics: result.view.diagnostics.filter(value => value.functionEntityKey === input.functionEntityKey) }, "Function result");
  }));
  server.registerTool("arkreverse_resolve_symbol", {
    description: "Resolve an exact entity or a versioned UTF-16 source offset. Dynamic/unproven members remain candidates or unresolved. Read-only.",
    inputSchema: z.object({ ...project, entityKey: id.optional(), sourceUnitKey: id.optional(), sourceId: id.optional(),
      offset: z.number().int().min(0).optional(), mode }).strict(),
  }, (input, context) => toolResult(async () => {
    const session = projects.require(input.projectId);
    const navigation = new NavigationService({ units: () => session.sourceUnits(), source: async (key, mode) =>
      (await runtime.query(input.projectId, `source:${key}:${mode}:${session.annotations.snapshot().revision}`,
        signal => session.getFinalSource({ sourceUnitKey: key, mode, signal }), context.mcpReq.signal)).view });
    if (input.entityKey !== undefined) {
      const entity = session.queryEntity(input.entityKey);
      if (entity === null) throw new McpAdapterError("NOT_FOUND", "Entity is not present in this project's index");
      return jsonResult({ entity, locations: ["function", "class"].includes(entity.kind)
        ? await navigation.locate(input.entityKey, input.mode) : [],
        definitionScope: ["function", "class"].includes(entity.kind) ? "source" : "index-only" });
    }
    if (input.sourceUnitKey === undefined || input.sourceId === undefined || input.offset === undefined)
      throw new McpAdapterError("INVALID_ARGUMENT", "Provide entityKey or sourceUnitKey, sourceId and offset");
    return jsonResult(await navigation.resolve({ sourceUnitKey: input.sourceUnitKey,
      sourceId: input.sourceId, offset: input.offset, mode: input.mode }));
  }));
  server.registerTool("arkreverse_get_diagnostics", {
    description: "Page actual recorded function diagnostics; ungenerated code is not counted as successfully generated. Read-only.",
    inputSchema: z.object({ ...project, functionKey: id.optional(), stage: z.string().max(128).optional(),
      severity: z.string().max(64).optional(), code: z.string().max(128).optional(), text: z.string().max(4096).optional(), ...paging }).strict(),
  }, input => toolResult(async () => jsonResult(await projects.require(input.projectId).diagnostics(defined(input)))));
  server.registerTool("arkreverse_get_annotations", {
    description: "Read confirmed display-name/comment overlays and their revision. Read-only.",
    inputSchema: z.object({ ...project, entityKey: id.optional() }).strict(),
  }, input => toolResult(() => jsonResult(input.entityKey === undefined ? projects.require(input.projectId).annotations.snapshot() :
    projects.require(input.projectId).annotations.detail(input.entityKey))));
  server.registerTool("arkreverse_set_annotation", {
    description: "Set an exact entity's display name or comment. Requires analysis-write and expectedRevision; never changes original bytecode names.",
    inputSchema: z.object({ ...project, entityKey: id, kind: annotationKind, value: z.string().min(1).max(20000),
      expectedRevision: z.number().int().min(0) }).strict(),
  }, input => toolResult(() => { authorizer.assertPermission("analysis-write"); runtime.assertIdle(input.projectId);
    const result = projects.require(input.projectId).setAnnotation(input); resources.clear(); return jsonResult(result); }));
  server.registerTool("arkreverse_undo_annotation", {
    description: "Undo an exact entity overlay change. Requires analysis-write and expectedRevision.",
    inputSchema: z.object({ ...project, entityKey: id, kind: annotationKind.optional(), expectedRevision: z.number().int().min(0) }).strict(),
  }, input => toolResult(() => { authorizer.assertPermission("analysis-write"); runtime.assertIdle(input.projectId);
    const result = projects.require(input.projectId).undoAnnotation(input.entityKey, input.expectedRevision, input.kind);
    resources.clear(); return jsonResult(result); }));
  server.registerTool("arkreverse_list_projects", {
    description: "List shared open/discovered projects within configured roots, depth two and 500-project budget. Read-only.",
    inputSchema: z.object({}).strict(),
  }, () => toolResult(async () => jsonResult(await projects.listAvailable())));
  server.registerTool("arkreverse_project_close", {
    description: "Close a shared open project after all work has settled; leaves stored results intact. Requires analysis-write.",
    inputSchema: z.object(project).strict(),
  }, input => toolResult(async () => { authorizer.assertPermission("analysis-write");
    await runtime.closeProject(input.projectId); return jsonResult({ projectId: input.projectId, closed: true }); }));
  server.registerTool("arkreverse_list_jobs", {
    description: "List service-owned active/recent jobs, shared across HTTP clients and retained across restart.",
    inputSchema: z.object({ projectId: project.projectId.optional() }).strict(),
  }, input => toolResult(() => jsonResult({ items: jobs.list(input.projectId) })));
  server.registerTool("arkreverse_upload_info", {
    description: "Get the HTTP raw-body upload contract; upload first, then import using artifactId. Requires analysis-write.",
    inputSchema: z.object({}).strict(),
  }, () => toolResult(() => { authorizer.assertPermission("analysis-write");
    if (runtime.artifacts === undefined || transport !== "streamable-http") throw new McpAdapterError("INVALID_ARGUMENT", "Uploads require --data-dir and HTTP transport");
    return jsonResult({ method: "POST", path: "/upload?name=<URL-encoded-filename>", contentType: "application/octet-stream",
      maximumBytes: runtime.artifacts.maximumBytes, importTool: "arkreverse_artifact_import", identityField: "artifactId" }); }));
  server.registerTool("arkreverse_project_history", {
    description: "Read persistent analysis attempts, input identities, interrupted states and retry policy. Read-only.",
    inputSchema: z.object(project).strict(),
  }, input => toolResult(async () => jsonResult({ items: await runtime.projectHistory(input.projectId) })));
  server.registerTool("arkreverse_retry_analysis", {
    description: "Retry a failed/cancelled/interrupted preparation from its stored input. Rebuilds catalog and reuses matching index checkpoints; not an instruction-level resume. Requires analysis-write.",
    inputSchema: z.object({ ...project, runId: z.string().uuid() }).strict(),
  }, input => toolResult(async () => jsonResult(await runtime.retryPreparation(input.projectId, input.runId))));
  server.registerTool("arkreverse_cleanup_preview", {
    description: "Preview removal of a historical analysis or provably unreferenced objects. Retains inputs, annotations and live indexed/context objects. Requires manage.",
    inputSchema: z.object({ ...project, scope: z.enum(["unreferenced", "analysis"]).default("unreferenced"), analysisId: z.string().uuid().optional() }).strict(),
  }, input => toolResult(async () => {
    authorizer.assertPermission("manage"); runtime.assertIdle(input.projectId);
    return jsonResult(await runtime.query(input.projectId, `cleanup-preview:${randomUUID()}`,
      () => projects.require(input.projectId).cleanup.preview(defined(input))));
  }));
  server.registerTool("arkreverse_cleanup_execute", {
    description: "Execute a saved cleanup preview using its planId and digest. Revalidates roots/files, refuses stale/tampered plans. Requires manage.",
    inputSchema: z.object({ ...project, planId: z.string().uuid(), digest: z.string().regex(/^[0-9a-f]{64}$/) }).strict(),
  }, input => toolResult(async () => {
    authorizer.assertPermission("manage"); runtime.assertIdle(input.projectId);
    return jsonResult(await runtime.query(input.projectId, `cleanup-execute:${input.planId}`,
      () => projects.require(input.projectId).cleanup.execute(input.planId, input.digest)));
  }));
  server.registerTool("arkreverse_project_trash", {
    description: "Close an idle project and move the entire directory to the host trash. Requires manage and matching confirmProjectId.",
    inputSchema: z.object({ ...project, confirmProjectId: project.projectId }).strict(),
  }, input => toolResult(async () => {
    authorizer.assertPermission("manage"); runtime.assertIdle(input.projectId);
    if (input.confirmProjectId !== input.projectId) throw new McpAdapterError("INVALID_ARGUMENT", "Project confirmation does not match");
    const root = projects.require(input.projectId).project.root;
    await runtime.closeProject(input.projectId); return jsonResult(await trashProjectDirectory(root, input.projectId));
  }));
}
