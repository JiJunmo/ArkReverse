import { randomUUID } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import type { McpServiceRuntime } from "./service-runtime.js";
import { McpAdapterError } from "./errors.js";
import { jsonResult, toolResult } from "./tools.js";
import { NavigationService, trashProjectDirectory } from "@arkreverse/application";

const id = z.string().min(1).max(8192);
const project = {
  projectId: z.string().min(1).max(256),
  projectPath: z.string().min(1).max(4096).optional(),
};
const mode = z.enum(["readable-js", "low-level-js"]).default("readable-js");
const paging = { cursor: z.string().max(8192).optional(), limit: z.number().int().min(1).max(500).optional() };
const annotationKind = z.enum(["rename", "comment"]);
const INLINE_BUDGET_CHARS = 256 * 1024;

function defined<T extends object>(value: T): { [K in keyof T]: Exclude<T[K], undefined> } {
  return Object.fromEntries(Object.entries(value).filter(([, value]) => value !== undefined)) as
    { [K in keyof T]: Exclude<T[K], undefined> };
}

export function registerInvestigationTools(server: McpServer, runtime: McpServiceRuntime, transport: "stdio" | "streamable-http" = "stdio"): void {
  const { projects, authorizer, resources, jobs } = runtime;
  const data = (projectId: string, value: unknown, title: string, includeContent = true) => {
    const uri = `arkreverse://project/${encodeURIComponent(projectId)}/data/${randomUUID()}`;
    const serialized = JSON.stringify(value);
    if (!resources.put({ uri, mimeType: "application/json", text: serialized }))
      throw new McpAdapterError("INVALID_ARGUMENT", "Result exceeds the bounded resource store; request a smaller file/page");
    if (includeContent && typeof value === "object" && value !== null && !Array.isArray(value)) {
      if (serialized.length <= INLINE_BUDGET_CHARS) {
        return jsonResult({ ...(value as Record<string, unknown>), projectId, resourceUri: uri },
          [{ uri, name: title, mimeType: "application/json" }]);
      }
      return jsonResult({
        projectId,
        resourceUri: uri,
        inlineOmitted: true,
        inlineOmittedReason: "Payload exceeds 256 KiB inline budget; read resourceUri or request a smaller range.",
      }, [{ uri, name: title, mimeType: "application/json" }]);
    }
    return jsonResult({ projectId, resourceUri: uri }, [{ uri, name: title, mimeType: "application/json" }]);
  };

  server.registerTool("arkreverse_list_package_files", {
    description: "[HarmonyOS / OpenHarmony] List original HarmonyOS HAP/HSP/APP package roots (when called with only projectId) or list/filter files inside a container. If containerId is omitted while prefix/query/kind/recursive/cursor/limit is passed, automatically targets the sole package root (or errors if multiple roots exist).",
    inputSchema: z.object({ ...project, containerId: id.optional(), prefix: z.string().max(4096).optional(),
      recursive: z.boolean().optional(), query: z.string().max(4096).optional(),
      kind: z.enum(["directory", "container", "configuration", "text", "image", "native-library", "abc", "resource-index", "binary"]).optional(), ...paging }).strict(),
  }, input => toolResult(async () => {
    const session = await runtime.ensureProject(input.projectId, input.projectPath);
    const files = session.files;
    let containerId = input.containerId;
    if (containerId === undefined) {
      const roots = await files.roots();
      const hasFilter = input.prefix !== undefined || input.recursive !== undefined || input.query !== undefined
        || input.kind !== undefined || input.cursor !== undefined || input.limit !== undefined;
      if (!hasFilter) {
        return jsonResult({ roots: roots.map(root => ({ ...root, containerId: files.rootContainerId(root.rootId) })) });
      }
      if (roots.length === 0) {
        throw new McpAdapterError("NOT_FOUND", "Project has no package archive containers (imported directly from raw .abc)");
      }
      if (roots.length > 1) {
        throw new McpAdapterError("INVALID_ARGUMENT", "Project has multiple package roots; specify containerId when filtering with prefix/query/kind/recursive", {
          details: { roots: roots.map(root => ({ ...root, containerId: files.rootContainerId(root.rootId) })) },
        });
      }
      containerId = files.rootContainerId(roots[0]!.rootId);
    }
    const { projectPath: _projectPath, ...listInput } = input;
    return jsonResult(await files.list(defined({ ...listInput, containerId })));
  }));

  server.registerTool("arkreverse_read_package_file", {
    description: "[HarmonyOS / OpenHarmony — Read Raw Package File] Read a bounded byte range from an original HarmonyOS HAP/HSP/APP archive entry (e.g. module.json, rawfile, .so) by fileId from list_package_files. Returns inline UTF-8 text (for text/config) + base64 bytes + resourceUri. Use get_source for decompiled JS code.",
    inputSchema: z.object({ ...project, fileId: id, offset: z.number().int().min(0).default(0),
      limit: z.number().int().min(1).max(2 * 1024 ** 2).default(256 * 1024),
      includeContent: z.boolean().default(true) }).strict(),
  }, (input, context) => toolResult(async () => {
    const session = await runtime.ensureProject(input.projectId, input.projectPath);
    const value = await runtime.query(input.projectId, `package:${input.fileId}`, () =>
      session.files.read(input.fileId), context.mcpReq.signal);
    if (input.offset > value.bytes.length) throw new McpAdapterError("INVALID_ARGUMENT", "Offset exceeds file size");
    const bytes = value.bytes.subarray(input.offset, input.offset + input.limit);
    let text: string | null = null;
    if (["text", "configuration"].includes(value.file.kind)) {
      try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { /* Byte ranges may split UTF-8. */ }
    }
    return data(input.projectId, { file: value.file, contentHash: value.contentHash, offset: input.offset,
      returnedBytes: bytes.length, totalBytes: value.bytes.length, hasMore: input.offset + bytes.length < value.bytes.length,
      encoding: "base64", bytes: bytes.toString("base64"), text }, value.file.name, input.includeContent);
  }));

  server.registerTool("arkreverse_get_app_info", {
    description: "[HarmonyOS / OpenHarmony ONLY] Get HarmonyOS module.json / pack.info application, module, Ability/ExtensionAbility component, and ohos permission summary (NOT AndroidManifest.xml) with original configuration evidence (inline + resourceUri). Read-only.",
    inputSchema: z.object({ ...project, rootId: id.optional(), includeContent: z.boolean().default(true) }).strict(),
  }, input => toolResult(async () => {
    const session = await runtime.ensureProject(input.projectId, input.projectPath);
    return data(input.projectId, await session.appInfo.get(input.rootId), "Application information", input.includeContent);
  }));

  server.registerTool("arkreverse_list_packages", {
    description: "[HarmonyOS / OpenHarmony] List all HarmonyOS HAP/HSP/APP/ABC packages explicitly imported in this project, including module.json metadata and read-only missingDependencies declared in module.json. Read-only.",
    inputSchema: z.object({ ...project }).strict(),
  }, input => toolResult(async () => {
    const session = await runtime.ensureProject(input.projectId, input.projectPath);
    return jsonResult({ projectId: session.summary.projectId, workspaceContextHash: session.workspaceContextHash(), packages: session.packages() });
  }));

  server.registerTool("arkreverse_list_resources", {
    description: "[HarmonyOS / OpenHarmony] Page decoded HarmonyOS resources.index values (NOT Android resources.arsc) by name, type and qualifier; unknown formats retain diagnostics. Read-only.",
    inputSchema: z.object({ ...project, rootId: id.optional(), indexFileId: id.optional(), query: z.string().max(4096).optional(),
      type: z.string().max(128).optional(), qualifier: z.string().max(256).optional(), ...paging }).strict(),
  }, input => toolResult(async () => {
    const session = await runtime.ensureProject(input.projectId, input.projectPath);
    const { projectPath: _projectPath, ...listInput } = input;
    return jsonResult(await session.packageResources.list(defined(listInput)));
  }));

  server.registerTool("arkreverse_get_resource", {
    description: "[HarmonyOS / OpenHarmony — Read Compiled Resource] Read decoded HarmonyOS resources.index entries (NOT Android resources.arsc; includes language/density variants and media refs) by resourceKey from list_resources (inline + resourceUri). Use read_package_file for raw archive files.",
    inputSchema: z.object({ ...project, resourceKey: id, includeContent: z.boolean().default(true) }).strict(),
  }, input => toolResult(async () => {
    const session = await runtime.ensureProject(input.projectId, input.projectPath);
    return data(input.projectId, await session.packageResources.get(input.resourceKey), "Resource value", input.includeContent);
  }));

  server.registerTool("arkreverse_get_source_file", {
    description: "[HarmonyOS / OpenHarmony — Read File Symbol Catalog] Read HarmonyOS ArkTS catalog metadata, classes, inheritance and function entityKeys for one sourceUnitKey WITHOUT decompiling JS code (inline + resourceUri). Use get_source if you want decompiled JS code.",
    inputSchema: z.object({ ...project, sourceUnitKey: id, includeContent: z.boolean().default(true) }).strict(),
  }, input => toolResult(async () => {
    const session = await runtime.ensureProject(input.projectId, input.projectPath);
    return data(input.projectId, session.sourceFile(input.sourceUnitKey), "Source file catalog", input.includeContent);
  }));

  server.registerTool("arkreverse_get_function", {
    description: "[HarmonyOS / OpenHarmony — Read Single Function JS] Get one HarmonyOS ArkTS function's verified identity, decompiled JS body, quality and diagnostics by functionEntityKey or symbol (inline + resourceUri). Use get_source for an entire file.",
    inputSchema: z.object({ ...project,
      functionEntityKey: id.optional(),
      symbol: z.string().min(1).max(1024).optional(),
      sourcePath: z.string().min(1).max(4096).optional(),
      mode,
      includeContent: z.boolean().default(true) }).strict(),
  }, (input, context) => toolResult(async () => {
    const session = await runtime.ensureProject(input.projectId, input.projectPath);
    const resolvedKey = runtime.resolveEntityKey(session, {
      ...(input.functionEntityKey === undefined ? {} : { entityKey: input.functionEntityKey }),
      ...(input.symbol === undefined ? {} : { symbol: input.symbol }),
      ...(input.sourcePath === undefined ? {} : { sourcePath: input.sourcePath }),
      kind: "function",
    });
    const info = session.functionInfo(resolvedKey);
    const result = await runtime.query(input.projectId, `source:${info.sourceUnitKey}:${input.mode}:${session.annotations.snapshot().revision}`,
      signal => session.getFinalSource({ sourceUnitKey: info.sourceUnitKey, mode: input.mode, signal }), context.mcpReq.signal);
    const fn = result.view.functions.find(fn => fn.entityKey === resolvedKey);
    const range = fn?.bodyRange ?? null;
    const inlinedInParent = fn?.state === "generated" && range === null;
    return data(input.projectId, { ...info, sourceId: result.view.sourceId, mode: input.mode, quality: fn ?? null,
      ...(inlinedInParent ? { inlinedInParent: true } : {}),
      text: range !== null ? result.view.text.slice(range.start, range.end) : inlinedInParent ? result.view.text : null,
      diagnostics: result.view.diagnostics.filter(value => value.functionEntityKey === resolvedKey) }, "Function result", input.includeContent);
  }));

  server.registerTool("arkreverse_resolve_symbol", {
    description: "[HarmonyOS / OpenHarmony] Resolve HarmonyOS ArkTS symbols in 3 modes: (1) by name/qualified name (symbol='ClassName.methodName' + optional sourcePath/kind) -> returns matching entityKeys; (2) by entityKey -> returns entity metadata + source locations; (3) by versioned UTF-16 offset (sourceUnitKey + sourceId + offset). Read-only.",
    inputSchema: z.object({ ...project,
      symbol: z.string().min(1).max(1024).optional(),
      sourcePath: z.string().min(1).max(4096).optional(),
      kind: z.string().min(1).max(64).optional(),
      limit: z.number().int().min(1).max(100).optional(),
      includeLocations: z.boolean().default(false),
      entityKey: id.optional(),
      sourceUnitKey: id.optional(),
      sourceId: id.optional(),
      offset: z.number().int().min(0).optional(),
      mode }).strict(),
  }, (input, context) => toolResult(async () => {
    const session = await runtime.ensureProject(input.projectId, input.projectPath);
    const navigation = new NavigationService({ units: () => session.sourceUnits(), source: async (key, mode) =>
      (await runtime.query(input.projectId, `source:${key}:${mode}:${session.annotations.snapshot().revision}`,
        signal => session.getFinalSource({ sourceUnitKey: key, mode, signal }), context.mcpReq.signal)).view });
    if (input.symbol !== undefined) {
      const resolved = session.resolveSymbolByName(input.symbol, {
        ...(input.sourcePath === undefined ? {} : { sourcePath: input.sourcePath }),
        ...(input.kind === undefined ? {} : { kind: input.kind }),
        ...(input.limit === undefined ? {} : { limit: input.limit }),
      });
      const single = resolved.exactMatches.length === 1 ? resolved.exactMatches[0]! :
        resolved.items.length === 1 ? resolved.items[0]! : undefined;
      const locations = input.includeLocations && single && ["function", "class"].includes(single.kind)
        ? await navigation.locate(single.entityKey, input.mode).catch(() => [])
        : undefined;
      return jsonResult({
        ...resolved,
        ...(single === undefined ? {} : { entityKey: single.entityKey }),
        ...(locations === undefined ? {} : { locations }),
      });
    }
    if (input.entityKey !== undefined) {
      const entity = session.queryEntity(input.entityKey);
      if (entity === null) throw new McpAdapterError("NOT_FOUND", "Entity is not present in this project's index");
      const locations = ["function", "class"].includes(entity.kind)
        ? await navigation.locate(input.entityKey, input.mode) : [];
      const bodyVerifiable = entity.kind === "function"
        ? locations.some(loc => loc.state === "generated")
        : undefined;
      return jsonResult({
        entity,
        locations,
        definitionScope: ["function", "class"].includes(entity.kind) ? "source" : "index-only",
        ...(bodyVerifiable === undefined ? {} : { bodyVerifiable }),
      });
    }
    if (input.sourceUnitKey === undefined || input.sourceId === undefined || input.offset === undefined)
      throw new McpAdapterError("INVALID_ARGUMENT", "Provide symbol (e.g. 'ClassName.methodName'), entityKey, or (sourceUnitKey, sourceId, offset)");
    return jsonResult(await navigation.resolve({ sourceUnitKey: input.sourceUnitKey,
      sourceId: input.sourceId, offset: input.offset, mode: input.mode }));
  }));

  server.registerTool("arkreverse_get_diagnostics", {
    description: "Page actual recorded function diagnostics; ungenerated code is not counted as successfully generated. Read-only.",
    inputSchema: z.object({ ...project, functionKey: id.optional(), stage: z.string().max(128).optional(),
      severity: z.string().max(64).optional(), code: z.string().max(128).optional(), text: z.string().max(4096).optional(), ...paging }).strict(),
  }, input => toolResult(async () => {
    const session = await runtime.ensureProject(input.projectId, input.projectPath);
    const { projectPath: _projectPath, ...diagInput } = input;
    return jsonResult(await session.diagnostics(defined(diagInput)));
  }));

  server.registerTool("arkreverse_get_annotations", {
    description: "Read confirmed display-name/comment overlays and their revision. Read-only.",
    inputSchema: z.object({ ...project, entityKey: id.optional() }).strict(),
  }, input => toolResult(async () => {
    const session = await runtime.ensureProject(input.projectId, input.projectPath);
    return jsonResult(input.entityKey === undefined ? session.annotations.snapshot() :
      session.annotations.detail(input.entityKey));
  }));

  server.registerTool("arkreverse_set_annotation", {
    description: "Set an exact entity's display name or comment. Requires analysis-write and expectedRevision; never changes original bytecode names.",
    inputSchema: z.object({ ...project, entityKey: id, kind: annotationKind, value: z.string().min(1).max(20000),
      expectedRevision: z.number().int().min(0) }).strict(),
  }, input => toolResult(async () => {
    authorizer.assertPermission("analysis-write");
    runtime.assertIdle(input.projectId);
    const session = await runtime.ensureProject(input.projectId, input.projectPath);
    const result = session.setAnnotation(input);
    resources.clear();
    return jsonResult(result);
  }));

  server.registerTool("arkreverse_undo_annotation", {
    description: "Undo an exact entity overlay change. Requires analysis-write and expectedRevision.",
    inputSchema: z.object({ ...project, entityKey: id, kind: annotationKind.optional(), expectedRevision: z.number().int().min(0) }).strict(),
  }, input => toolResult(async () => {
    authorizer.assertPermission("analysis-write");
    runtime.assertIdle(input.projectId);
    const session = await runtime.ensureProject(input.projectId, input.projectPath);
    const result = session.undoAnnotation(input.entityKey, input.expectedRevision, input.kind);
    resources.clear();
    return jsonResult(result);
  }));

  server.registerTool("arkreverse_list_projects", {
    description: "List open projects and discover .arkr projects within configured roots (or optional absolute scan roots in local mode). Read-only.",
    inputSchema: z.object({ roots: z.array(z.string().min(1).max(4096)).max(16).optional() }).strict(),
  }, ({ roots }) => toolResult(async () => jsonResult(await projects.listAvailable(roots))));

  server.registerTool("arkreverse_project_scan", {
    description: "Scan one or more absolute directory roots (depth <= 2) to discover .arkr projects and cache their projectId->path mappings for opening. Read-only.",
    inputSchema: z.object({ roots: z.array(z.string().min(1).max(4096)).min(1).max(16) }).strict(),
  }, ({ roots }) => toolResult(async () => jsonResult(await projects.listAvailable(roots))));

  server.registerTool("arkreverse_project_close", {
    description: "Close a shared open project after all work has settled; leaves stored results intact. Requires analysis-write.",
    inputSchema: z.object({ projectId: project.projectId }).strict(),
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
    inputSchema: z.object({ projectId: project.projectId }).strict(),
  }, input => toolResult(async () => jsonResult({ items: await runtime.projectHistory(input.projectId) })));

  server.registerTool("arkreverse_retry_analysis", {
    description: "Retry a failed/cancelled/interrupted preparation from its stored input. Rebuilds catalog and reuses matching index checkpoints; not an instruction-level resume. Requires analysis-write.",
    inputSchema: z.object({ projectId: project.projectId, runId: z.string().uuid() }).strict(),
  }, input => toolResult(async () => jsonResult(await runtime.retryPreparation(input.projectId, input.runId))));

  server.registerTool("arkreverse_cleanup_preview", {
    description: "Preview removal of a historical analysis or provably unreferenced objects. Retains inputs, annotations and live indexed/context objects. Requires manage.",
    inputSchema: z.object({ ...project, scope: z.enum(["unreferenced", "analysis"]).default("unreferenced"), analysisId: z.string().uuid().optional() }).strict(),
  }, input => toolResult(async () => {
    authorizer.assertPermission("manage"); runtime.assertIdle(input.projectId);
    const session = await runtime.ensureProject(input.projectId, input.projectPath);
    const { projectPath: _projectPath, ...previewInput } = input;
    return jsonResult(await runtime.query(input.projectId, `cleanup-preview:${randomUUID()}`,
      () => session.cleanup.preview(defined(previewInput))));
  }));

  server.registerTool("arkreverse_cleanup_execute", {
    description: "Execute a saved cleanup preview using its planId and digest. Revalidates roots/files, refuses stale/tampered plans. Requires manage.",
    inputSchema: z.object({ ...project, planId: z.string().uuid(), digest: z.string().regex(/^[0-9a-f]{64}$/) }).strict(),
  }, input => toolResult(async () => {
    authorizer.assertPermission("manage"); runtime.assertIdle(input.projectId);
    const session = await runtime.ensureProject(input.projectId, input.projectPath);
    return jsonResult(await runtime.query(input.projectId, `cleanup-execute:${input.planId}`,
      () => session.cleanup.execute(input.planId, input.digest)));
  }));

  server.registerTool("arkreverse_project_trash", {
    description: "Close an idle project and move the entire directory to the host trash. Requires manage and matching confirmProjectId.",
    inputSchema: z.object({ projectId: project.projectId, confirmProjectId: project.projectId }).strict(),
  }, input => toolResult(async () => {
    authorizer.assertPermission("manage"); runtime.assertIdle(input.projectId);
    if (input.confirmProjectId !== input.projectId) throw new McpAdapterError("INVALID_ARGUMENT", "Project confirmation does not match");
    const session = await runtime.ensureProject(input.projectId);
    const root = session.project.root;
    await runtime.closeProject(input.projectId); return jsonResult(await trashProjectDirectory(root, input.projectId));
  }));
}
