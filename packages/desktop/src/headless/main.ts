import { constants, existsSync } from "node:fs";
import { access } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { configureAnalysisRuntime, runtimePaths } from "../shared/runtime-paths.js";

// Configure before dynamically importing any module that resolves profiles/native backends.
const packagedRoot = fileURLToPath(new URL("../../", import.meta.url));
const root = process.env.ARKREVERSE_RUNTIME_ROOT ?? (existsSync(join(packagedRoot, "profiles", "registry.json"))
  ? packagedRoot : fileURLToPath(new URL("../../../../../", import.meta.url)));
const paths = runtimePaths(root); configureAnalysisRuntime(paths);

try {
  if (process.argv.includes("--self-check")) {
    await Promise.all([
      access(paths.rawInspectorPath, constants.X_OK),
      ...(process.platform === "win32" && !existsSync(paths.graphInspectorPath)
        ? []
        : [access(paths.graphInspectorPath, constants.X_OK)]),
      access(join(root, "profiles", "registry.json")),
    ]);
    const [{ loadBackendProfiles }, mcp] = await Promise.all([import("@arkreverse/abckit"), import("@arkreverse/mcp-server")]);
    const profiles = await loadBackendProfiles();
    const major = Number(process.versions.node.split(".")[0]);
    if (major < 24 || major >= 27) throw new Error(`Unsupported Node runtime: ${process.versions.node}`);
    const compatible = profiles.some(profile =>
      (profile.manifest.host.os === process.platform && profile.manifest.host.arch === process.arch) ||
      (process.platform === "win32" && process.arch === "x64"));
    if (!compatible) throw new Error(`No supported native profile for ${process.platform}/${process.arch}`);
    process.stdout.write(`${JSON.stringify({ ok: true, node: process.versions.node, platform: process.platform, arch: process.arch,
      version: mcp.ARKREVERSE_MCP_VERSION, runtimeRoot: root, nativeWorker: paths.rawInspectorPath,
      profiles: profiles.map(profile => profile.manifest.id), transports: ["stdio", "streamable-http"] })}\n`);
  } else {
    const { runMain } = await import("@arkreverse/mcp-server"); await runMain();
  }
} catch (error) {
  process.stderr.write(`ArkReverse headless startup failed: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 2;
}
