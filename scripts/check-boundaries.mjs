import { readFile, readdir } from "node:fs/promises";
import { extname, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = new URL("../", import.meta.url);
const packagesRoot = new URL("../packages/", import.meta.url);
const errors = [];

const allowedPackageImports = new Map([
  ["protocol", new Set()],
  ["storage", new Set()],
  ["indexer", new Set()],
  ["plugin-sdk", new Set()],
  ["plugin-host", new Set(["plugin-sdk"])],
  ["security-agent", new Set(["plugin-sdk"])],
  ["api-assets", new Set(["abckit", "application", "sir", "source"])],
  ["analysis-gateway", new Set(["plugin-sdk", "application"])],
  ["source", new Set(["protocol"])],
  ["application", new Set(["abckit", "index", "ingest", "printer", "protocol", "recover", "sir", "source", "storage"])],
  ["ingest", new Set(["protocol"])],
  ["abckit", new Set(["ingest"])],
  ["sir", new Set(["abckit"])],
  ["recover", new Set(["sir"])],
  ["printer", new Set(["recover", "sir"])],
  ["result", new Set(["printer", "sir"])],
  ["corpus", new Set(["abckit", "printer", "recover", "result", "sir"])],
  ["cli", new Set(["abckit", "application", "corpus", "ingest", "mcp-server", "printer", "protocol", "result", "sir"])],
  ["mcp-server", new Set(["application"])],
  ["workbench", new Set(["analysis-gateway", "api-assets", "application", "index", "plugin-sdk", "printer", "protocol", "sir", "source"])],
  ["desktop", new Set(["abckit", "application", "mcp-server", "plugin-host", "plugin-sdk", "workbench"])],
]);

for (const [packageName, allowed] of allowedPackageImports) {
  const sourceRoot = new URL(`${packageName}/src/`, packagesRoot);
  for (const file of await sourceFiles(sourceRoot)) {
    const source = await readFile(file, "utf8");
    for (const match of source.matchAll(/from\s+["']@arkreverse\/([^"'/]+)[^"']*["']/g)) {
      const dependency = match[1];
      if (dependency !== undefined && !allowed.has(dependency)) {
        errors.push(`${relative(fileURLToPath(root), fileURLToPath(file))} imports disallowed package ${dependency}`);
      }
    }
  }
}

if (errors.length > 0) {
  process.stderr.write(`${errors.join("\n")}\n`);
  process.exitCode = 1;
} else {
  process.stdout.write("Package dependency boundaries are valid.\n");
}

async function sourceFiles(directory) {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = new URL(`${entry.name}${entry.isDirectory() ? "/" : ""}`, directory);
    if (entry.isDirectory()) {
      files.push(...await sourceFiles(path));
    } else if ([".ts", ".tsx"].includes(extname(entry.name))) {
      files.push(path);
    }
  }
  return files;
}
