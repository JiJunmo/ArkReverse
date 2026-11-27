import { isAbsolute, relative, resolve } from "node:path";
import {
  HOST_API,
  PluginError,
  negotiateHostApi,
  parsePluginManifest,
  type PluginManifest,
} from "@arkreverse/plugin-sdk";

export interface PluginRegistration {
  readonly manifest: PluginManifest;
  readonly rootDir: string;
  readonly backendPath: string;
  readonly frontendPath: string | undefined;
  readonly enabled: boolean;
}

export interface RegisterPluginOptions {
  readonly rootDir: string;
  readonly enabled?: boolean;
  readonly hostApi?: { readonly major: number; readonly minor: number };
}

interface PluginRecord extends PluginRegistration {
  readonly enabled: boolean;
}

export class PluginRegistry {
  readonly #records = new Map<string, PluginRecord>();

  register(input: unknown, options: RegisterPluginOptions): PluginRegistration {
    const manifest = parsePluginManifest(input);
    negotiateHostApi(manifest, options.hostApi ?? HOST_API);
    if (this.#records.has(manifest.id)) {
      throw new PluginError("INVALID_ARGUMENT", `Plugin ${manifest.id} is already registered`, {
        details: { pluginId: manifest.id },
      });
    }
    const rootDir = resolve(options.rootDir);
    const backendPath = resolveInsideRoot(rootDir, manifest.backend, "backend");
    const frontendPath =
      manifest.frontend === undefined ? undefined : resolveInsideRoot(rootDir, manifest.frontend, "frontend");
    const record: PluginRecord = {
      manifest,
      rootDir,
      backendPath,
      frontendPath,
      enabled: options.enabled ?? true,
    };
    this.#records.set(manifest.id, record);
    return record;
  }

  get(pluginId: string): PluginRegistration | undefined {
    return this.#records.get(pluginId);
  }

  require(pluginId: string): PluginRegistration {
    const record = this.#records.get(pluginId);
    if (record === undefined) {
      throw new PluginError("PLUGIN_NOT_FOUND", `Plugin ${pluginId} is not registered`, {
        details: { pluginId },
      });
    }
    return record;
  }

  list(): PluginRegistration[] {
    return [...this.#records.values()];
  }

  setEnabled(pluginId: string, enabled: boolean): void {
    const record = this.require(pluginId);
    this.#records.set(pluginId, { ...record, enabled });
  }

  unregister(pluginId: string): boolean {
    return this.#records.delete(pluginId);
  }
}

function resolveInsideRoot(rootDir: string, relativePath: string, field: string): string {
  const resolved = resolve(rootDir, relativePath);
  const relation = relative(rootDir, resolved);
  if (relation === "" || relation.startsWith("..") || isAbsolute(relation)) {
    throw new PluginError("INVALID_ARGUMENT", `Plugin ${field} path escapes the plugin root`, {
      details: { field, relativePath, rootDir },
    });
  }
  return resolved;
}
