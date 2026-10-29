import { randomBytes, timingSafeEqual } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { extname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { AnnotationError, AnnotationService, PROJECT_ANALYSIS_STAGES, ProjectExportService,
  ProjectQueryError, ProjectQueryService, ProjectService,
  verifyProjectExport, type ProjectAnalysisStageName, type ProjectExportContents } from "@arkreverse/application";
import type { IndexService } from "@arkreverse/index";
import { AnalysisCatalog, CatalogError } from "./catalog.js";
import type { WorkbenchView } from "./model.js";
import { WorkbenchTaskError, WorkbenchTaskManager } from "./task-manager.js";

export interface WorkbenchServerOptions {
  readonly analysesRoot: string;
  readonly projectRoot?: string;
  readonly host?: string;
  readonly port?: number;
  readonly webRoot?: string;
}

export interface RunningWorkbench {
  readonly server: Server;
  readonly url: string;
  close(): Promise<void>;
}

const VIEWS = new Set<WorkbenchView>(["source", "runtime", "bytecode", "cfg", "ir", "details"]);
const MIME = new Map([[".html", "text/html; charset=utf-8"], [".css", "text/css; charset=utf-8"],
  [".js", "text/javascript; charset=utf-8"], [".svg", "image/svg+xml"]]);

export async function startWorkbenchServer(options: WorkbenchServerOptions): Promise<RunningWorkbench> {
  const catalog = new AnalysisCatalog({ analysesRoot: options.analysesRoot });
  await catalog.refresh();
  let project: ProjectService | null = null; let index: IndexService | null = null;
  let queries: ProjectQueryService | null = null;
  if (options.projectRoot !== undefined) {
    project = await ProjectService.open(options.projectRoot);
    try { index = await project.openIndex(); queries = new ProjectQueryService(project, index); }
    catch (error) { await project.close(); throw error; }
  }
  const taskManager = project === null || index === null ? null :
    new WorkbenchTaskManager(project, index, async () => catalog.refresh());
  const annotations = index === null ? null : new AnnotationService(index);
  const mutationToken = taskManager === null ? null : randomBytes(32).toString("base64url");
  const webRoot = resolve(options.webRoot ?? fileURLToPath(new URL("../../web", import.meta.url)));
  const server = createServer(async (request, response) => {
    try {
      setSecurityHeaders(response);
      const url = new URL(request.url ?? "/", "http://localhost");
      const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
      if (request.method === "POST" && parts[0] === "api" && parts[1] === "tasks") {
        if (taskManager === null || mutationToken === null) throw new CatalogError(409, "TASK_CONTROL_UNAVAILABLE",
          "请使用 --project 打开 .arkr 项目后再管理分析任务");
        requireMutationToken(request, mutationToken);
        if (parts[2] === "import" && parts.length === 3) {
          const body = await readJsonRequest(request); const inputPath = stringBody(body, "inputPath");
          const throughStage = optionalTaskStage(body.throughStage); const storageMode = optionalStorageMode(body.storageMode);
          return json(response, 202, { task: await taskManager.import({ inputPath,
            ...(throughStage === undefined ? {} : { throughStage }),
            ...(storageMode === undefined ? {} : { storageMode }) }) });
        }
        if (parts.length === 4 && parts[3] === "resume") {
          const body = await readJsonRequest(request); const throughStage = optionalTaskStage(body.throughStage);
          const storageMode = optionalStorageMode(body.storageMode);
          return json(response, 202, { task: await taskManager.resume(parts[2]!, throughStage, storageMode) });
        }
        if (parts.length === 4 && parts[3] === "cancel") {
          await readJsonRequest(request);
          return json(response, 200, await taskManager.cancel(parts[2]!));
        }
        throw new CatalogError(404, "API_NOT_FOUND", "任务接口不存在");
      }
      if (request.method === "POST" && parts[0] === "api" && parts[1] === "exports") {
        if (project === null || mutationToken === null)
          throw new CatalogError(409, "EXPORT_UNAVAILABLE", "请使用 --project 打开 .arkr 项目后再导出");
        requireMutationToken(request, mutationToken);
        const body = await readJsonRequest(request);
        if (parts.length === 3 && parts[2] === "verify") {
          const outputPath = stringBody(body, "outputPath");
          return json(response, 200, await verifyProjectExport(outputPath));
        }
        if (parts.length !== 2) throw new CatalogError(404, "API_NOT_FOUND", "导出接口不存在");
        const pipelineId = optionalBodyString(body, "pipelineId");
        const contents = exportContents(body.contents);
        const outputPath = optionalBodyString(body, "outputPath") ?? defaultExportPath(project.root, pipelineId);
        try {
          const result = await new ProjectExportService(project).export({ outputDirectory: outputPath, contents,
            ...(pipelineId === undefined ? {} : { pipelineId }) });
          const verification = await verifyProjectExport(result.outputDirectory);
          return json(response, 201, { outputDirectory: result.outputDirectory,
            snapshotId: result.manifest.snapshotId, contents: result.manifest.contents,
            files: result.manifest.files.length, byteSize: result.byteSize,
            quality: result.manifest.quality, verification });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          throw new CatalogError(message.startsWith("Export destination already exists:") ? 409 : 400,
            "EXPORT_FAILED", message);
        }
      }
      if (request.method === "POST" && parts[0] === "api" && parts[1] === "annotations") {
        if (annotations === null || mutationToken === null)
          throw new CatalogError(409, "ANNOTATIONS_UNAVAILABLE", "请使用 --project 打开 .arkr 项目后再编辑批注");
        requireMutationToken(request, mutationToken); const body = await readJsonRequest(request);
        const entityKey = stringBody(body, "entityKey");
        if (parts.length === 2) return json(response, 200, annotations.set({ entityKey,
          kind: annotationKind(body.kind), value: stringBody(body, "value") }));
        if (parts.length === 3 && parts[2] === "clear")
          return json(response, 200, annotations.clear(entityKey, annotationKind(body.kind)));
        if (parts.length === 3 && parts[2] === "undo")
          return json(response, 200, annotations.undo(entityKey, optionalAnnotationKind(body.kind)));
        throw new CatalogError(404, "API_NOT_FOUND", "批注接口不存在");
      }
      if (request.method !== "GET") return json(response, 405,
        { error: { code: "METHOD_NOT_ALLOWED", message: "该接口不支持此请求方式" } });
      if (url.pathname === "/api/projects") {
        if (url.searchParams.get("refresh") === "1") await catalog.refresh();
        return json(response, 200, { projects: catalog.listProjects() });
      }
      if (url.pathname === "/api/capabilities") return json(response, 200, {
        projectQueries: queries !== null, taskControl: taskManager !== null, exportControl: project !== null,
        annotationControl: annotations !== null,
        projectId: project?.manifest.projectId ?? null, mutationToken,
      });
      if (url.pathname === "/api/exports/plan") {
        if (project === null) throw new CatalogError(409, "EXPORT_UNAVAILABLE",
          "请使用 --project 打开 .arkr 项目后再预估导出");
        const pipelineId = optionalParameter(url, "pipeline");
        const contents = exportContents(url.searchParams.get("contents"));
        return json(response, 200, await new ProjectExportService(project).plan({ contents,
          ...(pipelineId === undefined ? {} : { pipelineId }) }));
      }
      if (url.pathname === "/api/annotations") {
        if (annotations === null) throw new CatalogError(409, "ANNOTATIONS_UNAVAILABLE",
          "请使用 --project 打开 .arkr 项目后再查看批注");
        return json(response, 200, annotations.detail(requiredParameter(url, "entity")));
      }
      if (url.pathname === "/api/annotations/snapshot") {
        if (annotations === null) throw new CatalogError(409, "ANNOTATIONS_UNAVAILABLE",
          "请使用 --project 打开 .arkr 项目后再查看批注");
        return json(response, 200, annotations.snapshot());
      }
      if (url.pathname === "/api/tasks") {
        if (taskManager === null) throw new CatalogError(409, "TASK_CONTROL_UNAVAILABLE",
          "请使用 --project 打开 .arkr 项目后再查看分析任务");
        return json(response, 200, await taskManager.list());
      }
      if (parts[0] === "api" && parts[1] === "query") {
        if (queries === null) throw new CatalogError(409, "PROJECT_QUERY_UNAVAILABLE",
          "请使用 --project 打开 .arkr 项目后再使用全局查询");
        const pipelineId = optionalParameter(url, "pipeline");
        if (parts[2] === "search" && parts.length === 3) {
          const text = requiredParameter(url, "q"); const mode = searchMode(url.searchParams.get("mode"));
          const kind = optionalParameter(url, "kind"); const cursor = optionalParameter(url, "cursor");
          return json(response, 200, await queries.search({ text, mode, limit: queryLimit(url),
            ...(pipelineId === undefined ? {} : { pipelineId }), ...(kind === undefined ? {} : { kind }),
            ...(cursor === undefined ? {} : { cursor }) }));
        }
        if (parts[2] === "function" && parts.length === 4) {
          const runKey = optionalParameter(url, "run");
          return json(response, 200, await queries.function({ identifier: parts[3]!,
            ...(pipelineId === undefined ? {} : { pipelineId }), ...(runKey === undefined ? {} : { runKey }) }));
        }
        if (parts[2] === "xref" && parts.length === 4) {
          const cursor = optionalParameter(url, "cursor"); const relation = optionalParameter(url, "relation");
          const direction = xrefDirection(url.searchParams.get("direction"));
          const certainty = referenceCertainty(url.searchParams.get("certainty"));
          return json(response, 200, await queries.xrefs({ identifier: parts[3]!, direction,
            limit: queryLimit(url), ...(pipelineId === undefined ? {} : { pipelineId }),
            ...(cursor === undefined ? {} : { cursor }), ...(relation === undefined ? {} : { relation }),
            ...(certainty === undefined ? {} : { certainty }) }));
        }
        if (parts[2] === "call-graph" && parts.length === 4) {
          const direction = xrefDirection(url.searchParams.get("direction"));
          const certainty = referenceCertainty(url.searchParams.get("certainty"));
          return json(response, 200, await queries.callGraph({ identifier: parts[3]!, direction,
            depth: boundedInteger(url.searchParams.get("depth"), 1, 3, 2),
            maxNodes: boundedInteger(url.searchParams.get("maxNodes"), 2, 200, 60),
            ...(pipelineId === undefined ? {} : { pipelineId }),
            ...(certainty === undefined ? {} : { certainty }) }));
        }
        if (parts[2] === "diagnostics" && parts.length === 3) {
          const cursor = optionalParameter(url, "cursor"); const functionKey = optionalParameter(url, "function");
          const runKey = optionalParameter(url, "run"); const stage = optionalParameter(url, "stage");
          const severity = optionalParameter(url, "severity"); const code = optionalParameter(url, "code");
          const text = optionalParameter(url, "q");
          return json(response, 200, await queries.diagnostics({ limit: queryLimit(url),
            includeHistory: booleanParameter(url, "history"),
            ...(pipelineId === undefined ? {} : { pipelineId }), ...(cursor === undefined ? {} : { cursor }),
            ...(functionKey === undefined ? {} : { functionKey }), ...(runKey === undefined ? {} : { runKey }),
            ...(stage === undefined ? {} : { stage }), ...(severity === undefined ? {} : { severity }),
            ...(code === undefined ? {} : { code }), ...(text === undefined ? {} : { text }) }));
        }
        if (parts[2] === "history" && parts.length === 3)
          return json(response, 200, await queries.history(pipelineId));
      }
      if (parts[0] === "api" && parts[1] === "navigation" && parts[2] === "functions" && parts.length === 4) {
        const selectedProject = optionalParameter(url, "project");
        return json(response, 200, await catalog.locateFunction(parts[3]!, selectedProject, annotations?.renameMap()));
      }
      if (parts[0] === "api" && parts[1] === "projects" && parts.length === 3) {
        return json(response, 200, catalog.getProject(parts[2]!));
      }
      if (parts[0] === "api" && parts[1] === "projects" && parts[3] === "units" &&
          parts.length === 6 && parts[5] === "tree") {
        return json(response, 200, await catalog.getSourceTree(parts[2]!, parts[4]!, annotations?.renameMap()));
      }
      if (parts[0] === "api" && parts[1] === "projects" && parts[3] === "units" &&
          parts.length === 7 && parts[5] === "files") {
        return json(response, 200, await catalog.getSourceFile(parts[2]!, parts[4]!, parts[6]!, annotations?.renameMap()));
      }
      if (parts[0] === "api" && parts[1] === "projects" && parts[3] === "units" &&
          parts.length === 8 && parts[5] === "files" && parts[7] === "origins") {
        const offset = boundedInteger(url.searchParams.get("offset"), 0, 2_147_483_647, 0);
        return json(response, 200, { origins: await catalog.getSourceOrigins(parts[2]!, parts[4]!, parts[6]!, offset) });
      }
      if (parts[0] === "api" && parts[1] === "projects" && parts[3] === "units" &&
          parts.length === 9 && parts[5] === "files" && parts[7] === "view") {
        const view = parts[8];
        if (view !== "source" && view !== "runtime")
          throw new CatalogError(404, "VIEW_NOT_FOUND", "文件不支持这种查看方式");
        return json(response, 200, await catalog.getSourceFileView(parts[2]!, parts[4]!, parts[6]!, view,
          annotations?.renameMap()));
      }
      if (parts[0] === "api" && parts[1] === "projects" && parts[3] === "units" && parts[5] === "functions") {
        const projectId = parts[2]!;
        const unitId = parts[4]!;
        if (parts.length === 6) {
          const query = url.searchParams.get("query") ?? "";
          const offset = boundedInteger(url.searchParams.get("offset"), 0, 1_000_000, 0);
          const limit = boundedInteger(url.searchParams.get("limit"), 1, 500, 200);
          return json(response, 200, catalog.listFunctions(projectId, unitId, query, offset, limit));
        }
        if (parts.length === 9 && parts[7] === "view") {
          const view = parts[8] as WorkbenchView;
          if (!VIEWS.has(view)) throw new CatalogError(404, "VIEW_NOT_FOUND", "未知的查看方式");
          return json(response, 200, await catalog.getFunctionView(projectId, unitId, parts[6]!, view,
            annotations?.renameMap()));
        }
        if (parts.length === 8 && parts[7] === "generated") {
          const pc = url.searchParams.get("pc");
          if (pc === null || !/^(?:0x[0-9a-f]+|[0-9]+)$/i.test(pc))
            throw new CatalogError(400, "INVALID_PC", "需要十进制或十六进制指令地址");
          return json(response, 200, { ranges: await catalog.getGeneratedRanges(projectId, unitId, parts[6]!, pc) });
        }
        if (parts.length === 8 && parts[7] === "diagnostics")
          return json(response, 200, { diagnostics: await catalog.getFunctionDiagnostics(
            projectId, unitId, parts[6]!) });
      }
      if (url.pathname.startsWith("/api/")) throw new CatalogError(404, "API_NOT_FOUND", "接口不存在");
      return await serveStatic(response, webRoot, url.pathname);
    } catch (error) {
      if (error instanceof CatalogError) return json(response, error.status, { error: { code: error.code, message: error.message } });
      if (error instanceof ProjectQueryError) return json(response, error.code === "STALE_CURSOR" ? 409 : 400,
        { error: { code: error.code, message: error.message } });
      if (error instanceof WorkbenchTaskError) return json(response, error.status,
        { error: { code: error.code, message: error.message } });
      if (error instanceof AnnotationError) return json(response,
        error.code === "ENTITY_NOT_FOUND" ? 404 : error.code === "NAME_CONFLICT" || error.code === "NOTHING_TO_UNDO" ? 409 : 400,
        { error: { code: error.code, message: error.message } });
      console.error(error);
      return json(response, 500, { error: { code: "INTERNAL_ERROR", message: "读取分析结果时发生错误" } });
    }
  });
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 0;
  try {
    await new Promise<void>((accept, reject) => {
      server.once("error", reject);
      server.listen(port, host, () => { server.off("error", reject); accept(); });
    });
  } catch (error) {
    await taskManager?.close(); index?.close(); await project?.close(); throw error;
  }
  const address = server.address();
  if (address === null || typeof address === "string") {
    server.close(); index?.close(); await project?.close();
    throw new Error("Workbench server did not bind a TCP address");
  }
  const url = `http://${host}:${address.port}/`;
  let closed = false;
  return { server, url, close: async () => {
    if (closed) return; closed = true;
    try {
      await new Promise<void>((accept, reject) =>
        server.close((error) => error === undefined ? accept() : reject(error)));
    } finally { await taskManager?.close(); index?.close(); await project?.close(); }
  } };
}

function json(response: ServerResponse, status: number, value: unknown): void {
  const body = JSON.stringify(value);
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store" });
  response.end(body);
}

async function readJsonRequest(request: IncomingMessage): Promise<Record<string, unknown>> {
  if (!(request.headers["content-type"] ?? "").toLocaleLowerCase().startsWith("application/json"))
    throw new CatalogError(415, "INVALID_CONTENT_TYPE", "任务请求必须使用 application/json");
  const chunks: Buffer[] = []; let byteSize = 0;
  for await (const chunk of request) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    byteSize += bytes.length;
    if (byteSize > 32 * 1024) throw new CatalogError(413, "REQUEST_TOO_LARGE", "任务请求过大");
    chunks.push(bytes);
  }
  let value: unknown;
  try { value = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { throw new CatalogError(400, "INVALID_JSON", "任务请求不是有效 JSON"); }
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw new CatalogError(400, "INVALID_JSON", "任务请求必须是 JSON 对象");
  return value as Record<string, unknown>;
}

function requireMutationToken(request: IncomingMessage, expected: string): void {
  const value = request.headers["x-arkreverse-token"];
  const token = Array.isArray(value) ? value[0] : value;
  const actualBytes = Buffer.from(token ?? ""); const expectedBytes = Buffer.from(expected);
  if (actualBytes.length !== expectedBytes.length || !timingSafeEqual(actualBytes, expectedBytes))
    throw new CatalogError(403, "INVALID_MUTATION_TOKEN", "任务操作令牌无效，请刷新工作台");
}

function stringBody(body: Readonly<Record<string, unknown>>, key: string): string {
  const value = body[key];
  if (typeof value !== "string" || value.trim().length === 0)
    throw new CatalogError(400, "INVALID_QUERY", `${key} 不能为空`);
  return value;
}

function optionalBodyString(body: Readonly<Record<string, unknown>>, key: string): string | undefined {
  const value = body[key];
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string" || value.trim().length === 0)
    throw new CatalogError(400, "INVALID_QUERY", `${key} 必须是非空字符串`);
  return value.trim();
}

function exportContents(value: unknown): ProjectExportContents {
  if (value === undefined || value === null || value === "") return "mixed";
  if (value === "source" || value === "mixed" || value === "analysis") return value;
  throw new CatalogError(400, "INVALID_QUERY", "导出内容只能是 source、mixed 或 analysis");
}

function annotationKind(value: unknown): "rename" | "comment" {
  if (value === "rename" || value === "comment") return value;
  throw new CatalogError(400, "INVALID_QUERY", "批注类型只能是 rename 或 comment");
}

function optionalAnnotationKind(value: unknown): "rename" | "comment" | undefined {
  return value === undefined || value === null || value === "" ? undefined : annotationKind(value);
}

function defaultExportPath(projectRoot: string, pipelineId?: string): string {
  const timestamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
  return join(projectRoot, "exports", `${pipelineId?.slice(0, 8) ?? "latest"}-${timestamp}`);
}

function optionalTaskStage(value: unknown): ProjectAnalysisStageName | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const normalized = value === "raw-graph" ? "raw" : value;
  if (typeof normalized === "string" && (PROJECT_ANALYSIS_STAGES as readonly string[]).includes(normalized))
    return normalized as ProjectAnalysisStageName;
  throw new CatalogError(400, "INVALID_QUERY", "未知的分析截止阶段");
}

function optionalStorageMode(value: unknown): "source" | "standard" | "debug" | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (value === "source" || value === "standard" || value === "debug") return value;
  throw new CatalogError(400, "INVALID_QUERY", "未知的产物保留模式");
}

async function serveStatic(response: ServerResponse, webRoot: string, requestPath: string): Promise<void> {
  const relative = requestPath === "/" ? "index.html" : normalize(requestPath).replace(/^[/\\]+/, "");
  const candidate = resolve(webRoot, relative);
  if (candidate !== webRoot && !candidate.startsWith(`${webRoot}${sep}`)) throw new CatalogError(404, "FILE_NOT_FOUND", "文件不存在");
  let info;
  try { info = await stat(candidate); } catch { throw new CatalogError(404, "FILE_NOT_FOUND", "文件不存在"); }
  if (!info.isFile()) throw new CatalogError(404, "FILE_NOT_FOUND", "文件不存在");
  response.writeHead(200, { "Content-Type": MIME.get(extname(candidate)) ?? "application/octet-stream",
    "Content-Length": info.size, "Cache-Control": "no-cache" });
  createReadStream(candidate).pipe(response);
}

function setSecurityHeaders(response: ServerResponse): void {
  response.setHeader("Content-Security-Policy", "default-src 'self'; style-src 'self'; script-src 'self'; worker-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'");
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("Referrer-Policy", "no-referrer");
}

function boundedInteger(value: string | null, min: number, max: number, fallback: number): number {
  if (value === null || !/^\d+$/.test(value)) return fallback;
  const parsed = Number(value);
  return Math.max(min, Math.min(max, parsed));
}

function requiredParameter(url: URL, name: string): string {
  const value = url.searchParams.get(name)?.trim();
  if (value === undefined || value.length === 0) throw new CatalogError(400, "INVALID_QUERY", `${name} 不能为空`);
  return value;
}

function optionalParameter(url: URL, name: string): string | undefined {
  const value = url.searchParams.get(name)?.trim(); return value === undefined || value.length === 0 ? undefined : value;
}

function queryLimit(url: URL): number { return boundedInteger(url.searchParams.get("limit"), 1, 1_000, 200); }

function booleanParameter(url: URL, name: string): boolean {
  const value = url.searchParams.get(name);
  if (value === null || value === "0" || value === "false") return false;
  if (value === "1" || value === "true") return true;
  throw new CatalogError(400, "INVALID_QUERY", `${name} 只能是 0 或 1`);
}

function searchMode(value: string | null): "exact" | "prefix" | "substring" | "fulltext" {
  if (value === null) return "fulltext";
  if (value === "exact" || value === "prefix" || value === "substring" || value === "fulltext") return value;
  throw new CatalogError(400, "INVALID_SEARCH_MODE", "未知的搜索方式");
}

function xrefDirection(value: string | null): "incoming" | "outgoing" | "both" {
  if (value === null) return "both";
  if (value === "incoming" || value === "outgoing" || value === "both") return value;
  throw new CatalogError(400, "INVALID_XREF_DIRECTION", "未知的引用方向");
}

function referenceCertainty(value: string | null): "exact" | "candidate" | "unresolved" | undefined {
  if (value === null || value.length === 0) return undefined;
  if (value === "exact" || value === "candidate" || value === "unresolved") return value;
  throw new CatalogError(400, "INVALID_REFERENCE_CERTAINTY", "未知的引用可信度");
}
