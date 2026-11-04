import { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { ProjectRootAuthorizer, type McpPermissionMode } from "./authorization.js";
import { McpJobRegistry } from "./jobs.js";
import { McpProjectRegistry } from "./project-registry.js";
import { registerArkReverseResources } from "./resources.js";
import { registerArkReverseTools } from "./tools.js";
import { McpServiceRuntime, type ServiceRuntimeOptions } from "./service-runtime.js";
import { registerInvestigationTools } from "./investigation-tools.js";

export const ARKREVERSE_MCP_VERSION = "0.2.0";
export const ARKREVERSE_SERVER_INFO_URI = "arkreverse://server/info";

export interface ArkReverseMcpServerOptions extends ServiceRuntimeOptions {
  readonly runtime?: McpServiceRuntime;
  readonly transport?: "stdio" | "streamable-http";
}

export interface ArkReverseMcpServerInstance {
  readonly server: McpServer;
  readonly authorizer: ProjectRootAuthorizer;
  readonly projects: McpProjectRegistry;
  readonly jobs: McpJobRegistry;
  readonly runtime: McpServiceRuntime;
  close(): Promise<void>;
}

export interface ArkReverseServerInfo {
  readonly schemaVersion: 1;
  readonly kind: "arkreverse-server-info";
  readonly name: "ArkReverse";
  readonly version: string;
  readonly transport: "stdio" | "streamable-http";
  readonly permission: McpPermissionMode;
  readonly allowedProjectRoots: readonly string[];
  readonly capabilities: {
    readonly baselineIndex: true;
    readonly onDemandDecompile: true;
    readonly streamingExport: true;
    readonly lowLevelViews: true;
    readonly sourceSearch: true;
  };
}

export async function createArkReverseMcpServer(
  options: ArkReverseMcpServerOptions = {},
): Promise<ArkReverseMcpServerInstance> {
  const ownsRuntime = options.runtime === undefined;
  const runtime = options.runtime ?? await McpServiceRuntime.create(options);
  const { authorizer, projects, jobs, resources } = runtime;
  const server = new McpServer({ name: "arkreverse", version: ARKREVERSE_MCP_VERSION }, {
    instructions: "Use ArkReverse project IDs and resource URIs. Host filesystem paths are accepted only by explicitly authorized project operations.",
  });
  const serverInfo = (): ArkReverseServerInfo => ({
    schemaVersion: 1,
    kind: "arkreverse-server-info",
    name: "ArkReverse",
    version: ARKREVERSE_MCP_VERSION,
    transport: options.transport ?? "stdio",
    permission: authorizer.permission,
    allowedProjectRoots: authorizer.allowedRoots,
    capabilities: {
      baselineIndex: true,
      onDemandDecompile: true,
      streamingExport: true,
      lowLevelViews: true,
      sourceSearch: true,
    },
  });

  server.registerTool(
    "arkreverse_server_info",
    {
      title: "ArkReverse server information",
      description: "Return the local ArkReverse MCP version, permission mode, authorized project roots, and core capabilities.",
      inputSchema: z.object({}).strict(),
      outputSchema: z.object({
        schemaVersion: z.literal(1),
        kind: z.literal("arkreverse-server-info"),
        name: z.literal("ArkReverse"),
        version: z.string(),
        transport: z.enum(["stdio", "streamable-http"]),
        permission: z.enum(["read-only", "analysis-write", "manage"]),
        allowedProjectRoots: z.array(z.string()),
        capabilities: z.object({
          baselineIndex: z.literal(true),
          onDemandDecompile: z.literal(true),
          streamingExport: z.literal(true),
          lowLevelViews: z.literal(true),
          sourceSearch: z.literal(true),
        }),
      }),
    },
    async () => {
      const info = serverInfo();
      return {
        content: [{ type: "text" as const, text: JSON.stringify(info) }],
        structuredContent: info,
      };
    },
  );

  server.registerResource(
    "arkreverse-server-info",
    ARKREVERSE_SERVER_INFO_URI,
    {
      title: "ArkReverse server information",
      description: "Version, permissions, authorized roots, and headless analysis capabilities.",
      mimeType: "application/json",
    },
    async uri => ({
      contents: [{
        uri: uri.href,
        mimeType: "application/json",
        text: JSON.stringify(serverInfo()),
      }],
    }),
  );

  registerArkReverseTools(server, { authorizer, projects, jobs, resources, runtime });
  registerInvestigationTools(server, runtime, options.transport ?? "stdio");
  registerArkReverseResources(server, { projects, jobs, resources, runtime });

  let cleanupPromise: Promise<void> | undefined;
  const cleanup = (): Promise<void> => cleanupPromise ??= ownsRuntime ? runtime.close() : Promise.resolve();
  server.server.onclose = () => { void cleanup(); };

  return { server, authorizer, projects, jobs, runtime, close: async () => {
    await server.close();
    await cleanup();
  } };
}
