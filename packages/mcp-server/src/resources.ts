import { McpServer, ProtocolError, ProtocolErrorCode, ResourceTemplate } from "@modelcontextprotocol/server";
import { asMcpAdapterError, normalizeMcpAdapterError } from "./errors.js";
import type { McpJobRegistry } from "./jobs.js";
import type { McpProjectRegistry } from "./project-registry.js";
import { cfgUri, disassemblyUri, McpTextResourceStore, sourceUri } from "./resource-store.js";

export function registerArkReverseResources(server: McpServer, dependencies: {
  readonly projects: McpProjectRegistry;
  readonly jobs: McpJobRegistry;
  readonly resources: McpTextResourceStore;
}): void {
  const { projects, jobs, resources } = dependencies;

  server.registerResource("arkreverse-project-manifest",
    new ResourceTemplate("arkreverse://project/{projectId}/manifest", { list: async () => ({
      resources: projects.summaries().map(summary => ({
        uri: `arkreverse://project/${encodeURIComponent(summary.projectId)}/manifest`,
        name: `${summary.name} manifest`, mimeType: "application/json",
      })),
    }) }),
    { title: "ArkReverse project manifest", description: "Compact project identity and baseline coverage.",
      mimeType: "application/json" },
    async (uri, { projectId }) => resourceResult(uri.href, () => JSON.stringify(projects.require(String(projectId)).summary)));

  server.registerResource("arkreverse-source",
    new ResourceTemplate("arkreverse://project/{projectId}/source/{sourceUnitKey}", { list: undefined }),
    { title: "ArkReverse JavaScript source", description: "Final JavaScript pseudocode for one source unit.",
      mimeType: "text/javascript" },
    async (uri, { projectId, sourceUnitKey }) => resourceResult(uri.href, async () => {
      const cached = resources.get(uri.href);
      if (cached !== null) return cached.text;
      const source = await projects.require(String(projectId)).getSource({ sourceUnitKey: String(sourceUnitKey) });
      const normalizedUri = sourceUri(String(projectId), String(sourceUnitKey));
      resources.put({ uri: normalizedUri, mimeType: "text/javascript", text: source.result.text });
      return source.result.text;
    }, "text/javascript"));

  server.registerResource("arkreverse-source-view",
    new ResourceTemplate("arkreverse://project/{projectId}/source/{sourceUnitKey}/view/{mode}/{sourceId}", { list: undefined }),
    { title: "Versioned source view", mimeType: "text/javascript" },
    async (uri, values) => resourceResult(uri.href, async () => {
      const cached = resources.get(uri.href); if (cached !== null) return cached.text;
      if (values.mode !== "readable-js" && values.mode !== "low-level-js") throw new Error("Unknown source mode");
      const generated = await projects.require(String(values.projectId)).getSource({
        sourceUnitKey: String(values.sourceUnitKey), mode: values.mode });
      if (generated.result.sourceId !== values.sourceId) throw new Error("STALE_SOURCE: source view identity changed");
      resources.put({ uri: uri.href, mimeType: "text/javascript", text: generated.result.text });
      return generated.result.text;
    }, "text/javascript"));

  server.registerResource("arkreverse-disassembly",
    new ResourceTemplate("arkreverse://project/{projectId}/function/{functionKey}/disassembly/{offset}/{limit}",
      { list: undefined }),
    { title: "ArkReverse Panda disassembly", description: "Bounded Panda instruction page.",
      mimeType: "application/json" },
    async (uri, values) => resourceResult(uri.href, async () => {
      const cached = resources.get(uri.href); if (cached !== null) return cached.text;
      const offset = integerVariable(values.offset, 0, Number.MAX_SAFE_INTEGER, "offset");
      const limit = integerVariable(values.limit, 1, 500, "limit");
      const page = await projects.require(String(values.projectId)).pandaPage({
        functionEntityKey: String(values.functionKey), instructionOffset: offset, instructionLimit: limit });
      const text = JSON.stringify(page);
      resources.put({ uri: disassemblyUri(String(values.projectId), String(values.functionKey), offset, limit),
        mimeType: "application/json", text });
      return text;
    }));

  server.registerResource("arkreverse-cfg",
    new ResourceTemplate("arkreverse://project/{projectId}/function/{functionKey}/cfg/{maxBlocks}/{maxEdges}",
      { list: undefined }),
    { title: "ArkReverse CFG slice", description: "Bounded transient control-flow graph slice.",
      mimeType: "application/json" },
    async (uri, values) => resourceResult(uri.href, async () => {
      const cached = resources.get(uri.href); if (cached !== null) return cached.text;
      const maxBlocks = integerVariable(values.maxBlocks, 1, 500, "maxBlocks");
      const maxEdges = integerVariable(values.maxEdges, 1, 5000, "maxEdges");
      const graph = await projects.require(String(values.projectId)).cfgSlice({
        functionEntityKey: String(values.functionKey), maxBlocks, maxEdges });
      const text = JSON.stringify(graph);
      resources.put({ uri: cfgUri(String(values.projectId), String(values.functionKey), maxBlocks, maxEdges),
        mimeType: "application/json", text });
      return text;
    }));

  server.registerResource("arkreverse-job-report",
    new ResourceTemplate("arkreverse://project/{projectId}/job/{jobId}/report", { list: undefined }),
    { title: "ArkReverse job report", description: "Completed progressive search or streaming export report.",
      mimeType: "application/json" },
    async (uri, { projectId, jobId }) => resourceResult(uri.href,
      () => JSON.stringify(jobs.result(String(projectId), String(jobId)))));
}

async function resourceResult(uri: string, read: () => string | Promise<string>,
                              mimeType = "application/json") {
  try { return { contents: [{ uri, mimeType, text: await read() }] }; }
  catch (error) {
    const normalized = asMcpAdapterError(error);
    throw new ProtocolError(normalized.code === "INVALID_ARGUMENT" ? ProtocolErrorCode.InvalidParams :
      ProtocolErrorCode.InternalError, normalized.message, normalizeMcpAdapterError(normalized));
  }
}

function integerVariable(value: unknown, minimum: number, maximum: number, name: string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new Error(`${name} must be an integer between ${minimum} and ${maximum}`);
  }
  return parsed;
}
