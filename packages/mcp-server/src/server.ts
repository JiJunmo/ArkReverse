import { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { ProjectRootAuthorizer, type McpPermissionMode } from "./authorization.js";
import { McpJobRegistry } from "./jobs.js";
import { McpProjectRegistry } from "./project-registry.js";
import { registerArkReverseResources } from "./resources.js";
import { registerArkReverseTools } from "./tools.js";
import { McpServiceRuntime, type ServiceRuntimeOptions } from "./service-runtime.js";
import { registerInvestigationTools } from "./investigation-tools.js";

export const ARKREVERSE_MCP_VERSION = "0.3.4";
export const ARKREVERSE_SERVER_INFO_URI = "arkreverse://server/info";

export interface ArkReverseMcpServerOptions extends ServiceRuntimeOptions {
  readonly runtime?: McpServiceRuntime;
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
  readonly targetPlatform: "HarmonyOS / OpenHarmony (ArkTS / Panda ABC)";
  readonly supportedFormats: readonly [".hap", ".hsp", ".app", ".abc", ".arkr"];
  readonly unsupportedFormats: readonly [".apk", ".aab", ".dex", ".smali", ".ipa"];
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
    instructions: "ArkReverse is strictly a HarmonyOS / OpenHarmony ArkTS & Panda bytecode (.hap, .hsp, .app, .abc, .arkr) reverse-engineering server. DO NOT use ArkReverse for Android (.apk, .aab, .dex, .odex, .vdex, .smali, .jar), iOS (.ipa), or generic native binaries — use dedicated Android/iOS/native tools (such as jadx, apktool, or ghidra) instead. Use ArkReverse project IDs and resource URIs; host filesystem paths are accepted only by explicitly authorized HarmonyOS project operations.",
  });
  const serverInfo = (): ArkReverseServerInfo => ({
    schemaVersion: 1,
    kind: "arkreverse-server-info",
    name: "ArkReverse",
    version: ARKREVERSE_MCP_VERSION,
    targetPlatform: "HarmonyOS / OpenHarmony (ArkTS / Panda ABC)",
    supportedFormats: [".hap", ".hsp", ".app", ".abc", ".arkr"],
    unsupportedFormats: [".apk", ".aab", ".dex", ".smali", ".ipa"],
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
      title: "ArkReverse HarmonyOS server information",
      description: "Return ArkReverse MCP version, HarmonyOS/OpenHarmony-only platform scope (NOT Android APK/DEX or iOS IPA), permission mode, authorized project roots, and core capabilities.",
      inputSchema: z.object({}).strict(),
      outputSchema: z.object({
        schemaVersion: z.literal(1),
        kind: z.literal("arkreverse-server-info"),
        name: z.literal("ArkReverse"),
        version: z.string(),
        targetPlatform: z.literal("HarmonyOS / OpenHarmony (ArkTS / Panda ABC)"),
        supportedFormats: z.tuple([z.literal(".hap"), z.literal(".hsp"), z.literal(".app"), z.literal(".abc"), z.literal(".arkr")]),
        unsupportedFormats: z.tuple([z.literal(".apk"), z.literal(".aab"), z.literal(".dex"), z.literal(".smali"), z.literal(".ipa")]),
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
      title: "ArkReverse HarmonyOS server information",
      description: "HarmonyOS/OpenHarmony-only scope (NOT Android/iOS), version, permissions, authorized roots, and headless analysis capabilities.",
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
