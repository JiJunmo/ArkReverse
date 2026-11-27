import {
  AttachmentRegistry,
  CoreToolGateway,
  QueryScheduler,
  ToolPolicy,
  type CoreToolHandler,
    type CoreQueryContext,
} from "@arkreverse/analysis-gateway";
import { createHash } from "node:crypto";
import { PluginError, type AnalysisToolName, type PluginCapability, type ToolCoverage, type ToolEnvelope } from "@arkreverse/plugin-sdk";

export interface WorkbenchPluginSnapshot {
  readonly projectId: string;
  readonly baselines: readonly string[];
  readonly inputArtifacts?: readonly string[];
  readonly annotationsRevision: number;
}

export interface ResourceListInput {
  readonly rootId?: string;
  readonly indexFileId?: string;
  readonly query?: string;
  readonly type?: string;
  readonly qualifier?: string;
  readonly cursor?: string;
  readonly limit?: number;
}

export interface PackageFileReadResult {
  readonly file: unknown;
  readonly bytes: Uint8Array;
  readonly contentHash: string;
}

export interface WorkbenchPluginServices {
  readonly appInfo: { get(rootId?: string): Promise<unknown> } | null;
  readonly catalog: {
    projectSnapshot(): WorkbenchPluginSnapshot | null;
    listSourceFiles(input?: { readonly query?: string; readonly cursor?: string; readonly limit?: number }): Promise<unknown>;
    sourceResult(fileId: string): Promise<unknown>;
    searchIndex(query: string, options?: {
      readonly kind?: string;
      readonly cursor?: string;
      readonly limit?: number;
      readonly mode?: "exact" | "prefix" | "substring" | "fulltext";
    }): unknown;
    findReferences(entityKey: string, direction?: "incoming" | "outgoing" | "both", limit?: number): unknown;
    callGraph(entityKey: string, options?: {
      readonly direction?: "incoming" | "outgoing" | "both";
      readonly depth?: number;
      readonly maxNodes?: number;
    }): unknown;
    instructions(input: {
      readonly functionEntityKey: string;
      readonly instructionOffset?: number;
      readonly instructionLimit?: number;
    }): unknown;
    functionView(functionEntityKey: string): unknown;
  } | null;
  readonly resources: { list(input: ResourceListInput): Promise<unknown> } | null;
  readonly packageFiles: { read(fileId: string, maximumBytes?: number): Promise<PackageFileReadResult> } | null;
}

export interface WorkbenchPluginHost {
  readonly attachment: { readonly projectHandle: string; readonly attachmentEpoch: string; readonly snapshotId: string };
  invoke(input: {
    readonly tool: string;
    readonly args: unknown;
    readonly capabilities: readonly PluginCapability[];
    readonly requestId: string;
    readonly signal?: AbortSignal;
    readonly identity?: { readonly snapshotId: string; readonly attachmentEpoch: string };
  }): Promise<ToolEnvelope<unknown>>;
}

export interface CreateWorkbenchPluginHostOptions {
  readonly projectHandle: string;
  readonly attachmentEpoch: string;
  readonly snapshotId: string;
  readonly services: WorkbenchPluginServices;
}

export function createWorkbenchPluginHost(options: CreateWorkbenchPluginHostOptions): WorkbenchPluginHost {
  const attachments = new AttachmentRegistry();
  const attachment = {
    projectHandle: options.projectHandle,
    attachmentEpoch: options.attachmentEpoch,
    snapshotId: options.snapshotId,
  };
  attachments.attach(attachment);
  const snapshotDigest = () => createHash("sha256").update(JSON.stringify(options.services.catalog?.projectSnapshot() ?? null)).digest("hex");
  const initialDigest = snapshotDigest();
  const currentAttachment = () => {
    const current = snapshotDigest();
    return { ...attachment, snapshotId: current === initialDigest ? options.snapshotId : current };
  };
  const handlers: Partial<Record<AnalysisToolName, CoreToolHandler>> = {
    arkreverse_get_app_info: async args => {
      const appInfo = options.services.appInfo;
      if (appInfo === null) throw new PluginError("PROJECT_DETACHED", "Package information is unavailable");
      const rootId = optionalString(args, "rootId");
      return { data: await appInfo.get(rootId) };
    },
    arkreverse_list_source_files: async args => {
      const catalog = options.services.catalog;
      if (catalog === null) throw new PluginError("PROJECT_DETACHED", "Source catalog is unavailable");
      return { data: await catalog.listSourceFiles({ ...(optionalString(args, "query") === undefined ? {} : { query: optionalString(args, "query")! }),
        ...(optionalString(args, "cursor") === undefined ? {} : { cursor: optionalString(args, "cursor")! }),
        ...(optionalNumber(args, "limit") === undefined ? {} : { limit: optionalNumber(args, "limit")! }) }) };
    },
    arkreverse_get_source_file: async args => {
      const catalog = options.services.catalog;
      if (catalog === null) throw new PluginError("PROJECT_DETACHED", "Source catalog is unavailable");
      const fileId = requiredString(args, "fileId");
      return { data: await catalog.sourceResult(fileId) };
    },
    arkreverse_search: async args => {
      const catalog = options.services.catalog;
      if (catalog === null) throw new PluginError("PROJECT_DETACHED", "Source catalog is unavailable");
      const query = requiredString(args, "query");
      const mode = optionalEnum(args, "mode", ["exact", "prefix", "substring", "fulltext"] as const);
      return {
        data: await catalog.searchIndex(query, {
          ...(optionalString(args, "kind") === undefined ? {} : { kind: optionalString(args, "kind") as string }),
          ...(optionalString(args, "cursor") === undefined ? {} : { cursor: optionalString(args, "cursor") as string }),
          ...(optionalNumber(args, "limit") === undefined ? {} : { limit: optionalNumber(args, "limit") as number }),
          ...(mode === undefined ? {} : { mode }),
        }),
      };
    },
    arkreverse_find_references: async args => {
      const catalog = options.services.catalog;
      if (catalog === null) throw new PluginError("PROJECT_DETACHED", "Source catalog is unavailable");
      const entityKey = requiredString(args, "entityKey");
      const direction = optionalEnum(args, "direction", ["incoming", "outgoing", "both"] as const) ?? "both";
      return { data: await catalog.findReferences(entityKey, direction, optionalNumber(args, "limit") ?? 200) };
    },
    arkreverse_get_graph: async args => {
      const catalog = options.services.catalog;
      if (catalog === null) throw new PluginError("PROJECT_DETACHED", "Source catalog is unavailable");
      const entityKey = requiredString(args, "entityKey");
      const direction = optionalEnum(args, "direction", ["incoming", "outgoing", "both"] as const);
      const depth = optionalNumber(args, "depth");
      const maxNodes = optionalNumber(args, "maxNodes");
      return {
        data: await catalog.callGraph(entityKey, {
          ...(direction === undefined ? {} : { direction }),
          ...(depth === undefined ? {} : { depth }),
          ...(maxNodes === undefined ? {} : { maxNodes }),
        }),
      };
    },
    arkreverse_get_function: async args => {
      const catalog = options.services.catalog;
      if (catalog === null) throw new PluginError("PROJECT_DETACHED", "Source catalog is unavailable");
      const functionEntityKey = requiredString(args, "functionEntityKey");
      return { data: await catalog.functionView(functionEntityKey) };
    },
    arkreverse_get_disassembly: async args => {
      const catalog = options.services.catalog;
      if (catalog === null) throw new PluginError("PROJECT_DETACHED", "Source catalog is unavailable");
      const functionEntityKey = requiredString(args, "functionEntityKey");
      const offset = optionalNumber(args, "offset");
      const limit = optionalNumber(args, "limit");
      return {
        data: await catalog.instructions({
          functionEntityKey,
          ...(offset === undefined ? {} : { instructionOffset: offset }),
          ...(limit === undefined ? {} : { instructionLimit: limit }),
        }),
      };
    },
    arkreverse_list_resources: async args => {
      const resources = options.services.resources;
      if (resources === null) throw new PluginError("PROJECT_DETACHED", "Package resources are unavailable");
      const limit = optionalNumber(args, "limit");
      return {
        data: await resources.list({
          ...(optionalString(args, "rootId") === undefined ? {} : { rootId: optionalString(args, "rootId") as string }),
          ...(optionalString(args, "indexFileId") === undefined
            ? {}
            : { indexFileId: optionalString(args, "indexFileId") as string }),
          ...(optionalString(args, "query") === undefined ? {} : { query: optionalString(args, "query") as string }),
          ...(optionalString(args, "type") === undefined ? {} : { type: optionalString(args, "type") as string }),
          ...(optionalString(args, "qualifier") === undefined
            ? {}
            : { qualifier: optionalString(args, "qualifier") as string }),
          ...(optionalString(args, "cursor") === undefined ? {} : { cursor: optionalString(args, "cursor") as string }),
          ...(limit === undefined ? {} : { limit }),
        }),
      };
    },
    arkreverse_read_resource: async args => {
      const packageFiles = options.services.packageFiles;
      if (packageFiles === null) throw new PluginError("PROJECT_DETACHED", "Package files are unavailable");
      const fileId = requiredString(args, "fileId");
      const requested = optionalNumber(args, "maxBytes") ?? 256 * 1024;
      const maximumBytes = Math.min(Math.max(requested, 1), 2 * 1024 * 1024);
      const result = await packageFiles.read(fileId, maximumBytes);
      return {
        data: {
          file: result.file,
          contentHash: result.contentHash,
          size: result.bytes.byteLength,
          // PackageFileService.read rejects files over the limit; successful reads are whole files.
          truncated: false,
          encoding: "base64",
          content: Buffer.from(result.bytes).toString("base64"),
        },
      };
    },
  };
  const gateway = new CoreToolGateway({
    policy: new ToolPolicy(),
    scheduler: new QueryScheduler({ maxHeavyPerProject: 3, maxLightPerProject: 6 }),
    attachments,
    handlers: Object.fromEntries(Object.entries(handlers).map(([name, handler]) => [name,
      async (args: unknown, context: CoreQueryContext) => {
        const output = await handler(args, context);
        return { ...output, coverage: queryCoverage(name, output.data) };
      },
    ])) as Partial<Record<AnalysisToolName, CoreToolHandler>>,
  });
  return {
    get attachment() { return currentAttachment(); },
    invoke: async input => {
      const current = currentAttachment();
      attachments.attach(current);
      const envelope = await gateway.invoke({
        tool: input.tool,
        args: input.args,
        capabilities: input.capabilities,
        identity: input.identity ?? current,
        requestId: input.requestId,
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      });
      if (currentAttachment().snapshotId !== envelope.snapshotId) throw new PluginError("SNAPSHOT_CHANGED", "Project changed during the tool query");
      return envelope;
    },
  };
}

function queryCoverage(tool: string, value: unknown): ToolCoverage {
  const data = typeof value === "object" && value !== null ? value as Record<string, unknown> : {};
  const page = typeof data.page === "object" && data.page !== null ? data.page as Record<string, unknown> : data;
  const truncated = data.truncated === true || page.truncated === true || data.diagnosticsTruncated === true;
  const hasMore = page.hasMore === true || data.enumerationComplete === false;
  let nextCursor = typeof page.nextCursor === "string" ? page.nextCursor : null;
  // Disassembly uses numeric offsets rather than the index's opaque cursors.
  if (nextCursor === null && hasMore && typeof page.offset === "number" && typeof page.returned === "number") {
    nextCursor = String(page.offset + page.returned);
  }
  const gaps = Array.isArray(data.diagnostics) ? data.diagnostics.filter((item): item is string => typeof item === "string") : [];
  if (data.scopeComplete === false || page.scopeComplete === false) gaps.push("scope-incomplete");
  if (truncated) gaps.push(typeof data.truncationReason === "string" ? data.truncationReason : "result-truncated");
  if (hasMore && nextCursor === null) gaps.push("continuation-unavailable");
  const knownComplete = data.scopeComplete === true || page.scopeComplete === true
    || page.hasMore === false || data.enumerationComplete === true || data.truncated === false
    || ["arkreverse_list_source_files", "arkreverse_get_source_file", "arkreverse_get_function", "arkreverse_read_resource"].includes(tool);
  if (!knownComplete && !hasMore && !truncated && gaps.length === 0) gaps.push("coverage-unknown");
  return { complete: knownComplete && !hasMore && nextCursor === null && !truncated && gaps.length === 0,
    nextCursor, truncated, gaps };
}

function requiredString(value: unknown, field: string): string {
  if (typeof value !== "object" || value === null) {
    throw new PluginError("INVALID_ARGUMENT", `Expected ${field} in tool arguments`);
  }
  const candidate = (value as Record<string, unknown>)[field];
  if (typeof candidate !== "string" || candidate.length === 0) {
    throw new PluginError("INVALID_ARGUMENT", `Missing required string argument ${field}`);
  }
  return candidate;
}

function optionalNumber(value: unknown, field: string): number | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const candidate = (value as Record<string, unknown>)[field];
  if (candidate === undefined) return undefined;
  if (typeof candidate !== "number" || !Number.isFinite(candidate)) {
    throw new PluginError("INVALID_ARGUMENT", `${field} must be a finite number`);
  }
  return candidate;
}

function optionalEnum<T extends string>(value: unknown, field: string, allowed: readonly T[]): T | undefined {
  const candidate = optionalString(value, field);
  if (candidate === undefined) return undefined;
  if (!(allowed as readonly string[]).includes(candidate)) {
    throw new PluginError("INVALID_ARGUMENT", `${field} must be one of ${allowed.join(", ")}`);
  }
  return candidate as T;
}

function optionalString(value: unknown, field: string): string | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const candidate = (value as Record<string, unknown>)[field];
  return typeof candidate === "string" && candidate.length > 0 ? candidate : undefined;
}
