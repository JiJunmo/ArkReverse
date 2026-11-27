import { z } from "zod";
import { PLUGIN_CAPABILITIES } from "./capabilities.js";
import { PluginError } from "./errors.js";

export const PLUGIN_ID_PATTERN = /^[a-z0-9]+(?:[.-][a-z0-9]+)*$/;

export const HOST_API = { major: 1, minor: 1 } as const;

const PluginIdSchema = z.string().min(1).max(128).regex(PLUGIN_ID_PATTERN);
const PluginVersionSchema = z.string().regex(/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/);

const PluginRelativePathSchema = z.string().min(1).max(512).superRefine((value, context) => {
  const problem = pluginRelativePathProblem(value);
  if (problem !== null) context.addIssue({ code: "custom", message: problem });
});

export const PluginManifestSchema = z.strictObject({
  id: PluginIdSchema,
  version: PluginVersionSchema,
  hostApi: z.strictObject({
    major: z.number().int().min(1),
    minMinor: z.number().int().min(0),
  }),
  backend: PluginRelativePathSchema,
  frontend: PluginRelativePathSchema.optional(),
  contributes: z
    .strictObject({
      workspaces: z
        .array(
          z.strictObject({
            id: z.string().min(1).max(64),
            title: z.string().min(1).max(128),
          }),
        )
        .default([]),
      commands: z.array(z.string().min(1).max(128)).default([]),
    })
    .default({ workspaces: [], commands: [] }),
  capabilities: z.array(z.enum(PLUGIN_CAPABILITIES)).default([]),
});

export type PluginManifest = z.infer<typeof PluginManifestSchema>;

export function parsePluginManifest(input: unknown): PluginManifest {
  const result = PluginManifestSchema.safeParse(input);
  if (!result.success) {
    throw new PluginError("INVALID_ARGUMENT", "Plugin manifest is invalid", {
      details: { issues: issueSummary(result.error) },
      cause: result.error,
    });
  }
  return result.data;
}

export interface HostApiCompatibility {
  readonly ok: true;
  readonly hostMajor: number;
  readonly hostMinor: number;
}

export function negotiateHostApi(
  manifest: PluginManifest,
  host: { readonly major: number; readonly minor: number } = HOST_API,
): HostApiCompatibility {
  if (manifest.hostApi.major !== host.major) {
    throw new PluginError(
      "HOST_API_MISMATCH",
      `Plugin ${manifest.id} requires host API major ${manifest.hostApi.major}, host provides ${host.major}`,
      {
        details: {
          pluginId: manifest.id,
          requiredMajor: manifest.hostApi.major,
          requiredMinMinor: manifest.hostApi.minMinor,
          hostMajor: host.major,
          hostMinor: host.minor,
        },
      },
    );
  }
  if (manifest.hostApi.minMinor > host.minor) {
    throw new PluginError(
      "HOST_API_MISMATCH",
      `Plugin ${manifest.id} requires host API >= ${manifest.hostApi.major}.${manifest.hostApi.minMinor}, host provides ${host.major}.${host.minor}`,
      {
        details: {
          pluginId: manifest.id,
          requiredMajor: manifest.hostApi.major,
          requiredMinMinor: manifest.hostApi.minMinor,
          hostMajor: host.major,
          hostMinor: host.minor,
        },
      },
    );
  }
  return { ok: true, hostMajor: host.major, hostMinor: host.minor };
}

export function pluginRelativePathProblem(value: string): string | null {
  if (value.length === 0) return "path must not be empty";
  if (value.startsWith("/") || /^[A-Za-z]:/.test(value)) return "path must be relative to the plugin root";
  if (value.includes("\\")) return "path must use forward slashes";
  for (const segment of value.split("/")) {
    if (segment === "") return "path must not contain empty segments";
    if (segment === "." || segment === "..") return "path must not contain '.' or '..' segments";
  }
  return null;
}

export function assertPluginRelativePath(value: string, field = "path"): void {
  const problem = pluginRelativePathProblem(value);
  if (problem !== null) {
    throw new PluginError("INVALID_ARGUMENT", `Invalid ${field}: ${problem}`, {
      details: { field, value },
    });
  }
}

export function issueSummary(error: z.ZodError): Array<{ path: string; message: string }> {
  return error.issues.map(issue => ({
    path: issue.path.map(String).join("."),
    message: issue.message,
  }));
}
