#!/usr/bin/env node
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { canonicalHash } from "../packages/sir/dist/src/index.js";

const execFileAsync = promisify(execFile);
const workspace = resolve(new URL("../", import.meta.url).pathname);
const { abcArgument, rawManifestArgument, outputArgument, disassemblerArgument } = parseArguments(process.argv.slice(2));
const abcPath = resolve(abcArgument); const rawManifestPath = resolve(rawManifestArgument);
const raw = JSON.parse(await readFile(rawManifestPath, "utf8"));
if (raw.kind !== "raw-snapshot-shard-set" || typeof raw.artifact?.artifactId !== "string" ||
    typeof raw.storage?.nativeManifest !== "string") {
  throw new Error(`Expected a raw-snapshot-shard-set manifest: ${rawManifestPath}`);
}
const abcBytes = await readFile(abcPath);
const artifactId = `sha256:${createHash("sha256").update(abcBytes).digest("hex")}`;
if (artifactId !== raw.artifact.artifactId) throw new Error("ABC and raw snapshot artifact IDs differ.");
const rawRoot = resolve(dirname(rawManifestPath), raw.storage.root ?? ".");
const native = JSON.parse(await readFile(resolveContained(rawRoot, raw.storage.nativeManifest), "utf8"));
if (native.kind !== "raw-shard-set-native" || !Array.isArray(native.classes)) {
  throw new Error("Raw native manifest does not contain class metadata.");
}
const recordToModule = new Map();
for (const klass of native.classes) {
  const field = klass.fields?.find((item) => item.name === "moduleRecordIdx");
  const entityId = field?.value?.reference?.kind === "module-record" ? field.value.reference.entityId : undefined;
  if (entityId === undefined) continue;
  if (recordToModule.has(entityId)) throw new Error(`Duplicate module record ${entityId}.`);
  recordToModule.set(entityId, klass.name);
}

const disassembler = await resolveDisassembler(disassemblerArgument);
const temporary = await mkdtemp(resolve(tmpdir(), "arkreverse-module-bindings-"));
let assembly;
try {
  const assemblyPath = resolve(temporary, "artifact.pa");
  const disassemblyTimeoutMs = Math.min(12 * 60_000,
    Math.max(120_000, Math.ceil(abcBytes.length / (1024 * 1024)) * 10_000));
  await execFileAsync(disassembler, [abcPath, assemblyPath], { timeout: disassemblyTimeoutMs,
    maxBuffer: 8 * 1024 * 1024,
    env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", LANG: "C" } });
  assembly = await readFile(assemblyPath, "utf8");
} finally {
  await rm(temporary, { recursive: true, force: true });
}
const arrays = parseModuleArrays(assembly);
const localModuleNames = new Set(recordToModule.values());
const modules = [];
for (const [entityId, moduleName] of recordToModule) {
  const entries = arrays.get(entityId);
  if (entries === undefined) throw new Error(`Disassembly omitted module record ${entityId} for ${moduleName}.`);
  modules.push({ moduleName, moduleRecordEntityId: entityId,
    imports: entries.imports.map((item) => ({ ...item,
      resolvedModuleName: resolveModuleRequest(moduleName, item.moduleRequest, localModuleNames) })),
    exports: entries.exports.map((item) => ({ ...item,
      resolvedModuleName: item.kind === "local" ? moduleName :
        resolveModuleRequest(moduleName, item.moduleRequest, localModuleNames) })) });
}
modules.sort((left, right) => compareText(left.moduleName, right.moduleName));
const unsigned = { schemaVersion: 1, kind: "module-bindings", canonicalization: "canonical-json-v1",
  artifactId, abcVersion: raw.artifact.abcVersion, producer: {
    kind: "pinned-ark-disassembler", executable: relative(workspace, disassembler),
    executableSha256: `sha256:${createHash("sha256").update(await readFile(disassembler)).digest("hex")}` }, modules };
const result = { ...unsigned, moduleBindingsId: canonicalHash(unsigned) };
const output = resolve(outputArgument); await writeFile(output, `${JSON.stringify(result, null, 2)}\n`, "utf8");
process.stdout.write(`${JSON.stringify({ output: relative(process.cwd(), output),
  moduleBindingsId: result.moduleBindingsId, modules: modules.length,
  imports: modules.reduce((count, item) => count + item.imports.length, 0),
  exports: modules.reduce((count, item) => count + item.exports.length, 0) }, null, 2)}\n`);

function parseModuleArrays(text) {
  const lines = text.split(/\r?\n/); const result = new Map();
  for (let index = 0; index < lines.length; index++) {
    const header = /^(\d+)\s+(0x[0-9a-fA-F]+)\s+\{\s+\d+\s+\[$/.exec(lines[index]);
    if (header === null) continue;
    const body = [];
    for (index++; index < lines.length && lines[index] !== "]}"; index++) body.push(lines[index]);
    if (!body.some((line) => line.includes("MODULE_REQUEST_ARRAY:"))) continue;
    const entityId = BigInt(header[2]).toString(); const imports = []; const exports = [];
    const counters = { regular: 0, namespace: 0, local: 0, indirect: 0, star: 0 };
    let previousLocalName = null; let localCellIndex = -1;
    for (const line of body) {
      const tag = /^\s*ModuleTag:\s+([A-Z_]+)(?:,\s*(.*?))?;\s*$/.exec(line);
      if (tag === null) continue;
      const fields = Object.fromEntries((tag[2] ?? "").split(/,\s*/).filter(Boolean).map((item) => {
        const separator = item.indexOf(":");
        if (separator < 0) throw new Error(`Malformed module descriptor field: ${item}`);
        return [item.slice(0, separator).trim(), item.slice(separator + 1).trim()];
      }));
      if (tag[1] === "REGULAR_IMPORT") imports.push({ kind: "regular", recordIndex: counters.regular++,
        localName: required(fields, "local_name", line), importedName: required(fields, "import_name", line),
        moduleRequest: required(fields, "module_request", line) });
      else if (tag[1] === "NAMESPACE_IMPORT") imports.push({ kind: "namespace", recordIndex: counters.namespace++,
        localName: required(fields, "local_name", line), importedName: "*",
        moduleRequest: required(fields, "module_request", line) });
      else if (tag[1] === "LOCAL_EXPORT") {
        const localName = required(fields, "local_name", line);
        if (localName !== previousLocalName) { localCellIndex++; previousLocalName = localName; }
        exports.push({ kind: "local", recordIndex: counters.local++, localCellIndex, localName,
          exportedName: required(fields, "export_name", line), importedName: null, moduleRequest: null });
      } else if (tag[1] === "INDIRECT_EXPORT") exports.push({ kind: "indirect", recordIndex: counters.indirect++,
        localCellIndex: null, localName: null, exportedName: required(fields, "export_name", line),
        importedName: required(fields, "import_name", line),
        moduleRequest: required(fields, "module_request", line) });
      else if (tag[1] === "STAR_EXPORT") exports.push({ kind: "star", recordIndex: counters.star++,
        localCellIndex: null, localName: null, exportedName: "*", importedName: "*",
        moduleRequest: required(fields, "module_request", line) });
      else throw new Error(`Unsupported module descriptor tag ${tag[1]}.`);
    }
    result.set(entityId, { imports, exports });
  }
  return result;
}

function resolveModuleRequest(owner, request, localNames) {
  const normalizedPrefix = "@normalized:N&&&";
  if (request.startsWith(normalizedPrefix)) {
    const candidate = `L&${request.slice(normalizedPrefix.length)};`;
    return localNames.has(candidate) ? candidate : null;
  }
  if (request.startsWith("./") || request.startsWith("../")) {
    const ownerBody = owner.startsWith("L") && owner.endsWith(";") ? owner.slice(1, -1) : owner;
    const base = ownerBody.slice(0, Math.max(0, ownerBody.lastIndexOf("/") + 1));
    const parts = `${base}${request}`.split("/"); const normalized = [];
    for (const part of parts) { if (part === "." || part === "") continue;
      if (part === "..") normalized.pop(); else normalized.push(part); }
    const candidate = `L${normalized.join("/")};`;
    return localNames.has(candidate) ? candidate : null;
  }
  return localNames.has(request) ? request : null;
}

function required(fields, key, line) { const value = fields[key];
  if (typeof value !== "string") throw new Error(`Module descriptor has no ${key}: ${line}`); return value; }
function resolveContained(root, child) { const target = resolve(root, child); const prefix = root.endsWith("/") ? root : `${root}/`;
  if (target !== root && !target.startsWith(prefix)) throw new Error(`Path escapes raw snapshot root: ${child}`); return target; }
function compareText(left, right) { return left < right ? -1 : left > right ? 1 : 0; }
async function resolveDisassembler(argument) {
  const candidates = argument === undefined ? [
    process.env.ARKREVERSE_ARK_DISASSEMBLER,
    resolve(workspace, "artifacts/sdk/openharmony-7.0-release-p0/darwin-arm64/bin/ark_disasm"),
    "/Applications/DevEco-Studio.app/Contents/sdk/default/openharmony/toolchains/ark_disasm",
    resolve(workspace,
      "artifacts/toolchains/openharmony-7.0-release-p0/src/out/mac_arm64.release/arkcompiler/runtime_core/ark_disasm"),
  ] : [argument];
  for (const candidate of candidates) {
    if (typeof candidate !== "string" || candidate.length === 0) continue;
    const path = resolve(candidate);
    try { await access(path); return path; }
    catch (error) { if (error?.code !== "ENOENT") throw error; }
  }
  throw new Error("ark_disasm is unavailable; set ARKREVERSE_ARK_DISASSEMBLER or install the OpenHarmony DevEco SDK");
}
function parseArguments(args) {
  let abcArgument; let rawManifestArgument; let outputArgument; let disassemblerArgument;
  for (let index = 0; index < args.length; index++) { const value = args[index];
    if (value === "--raw-manifest") rawManifestArgument = args[++index];
    else if (value === "--output") outputArgument = args[++index];
    else if (value === "--disassembler") disassemblerArgument = args[++index];
    else if (value?.startsWith("-")) throw new Error(`Unknown option ${value}.`);
    else if (abcArgument === undefined) abcArgument = value; else throw new Error(`Unexpected argument ${value}.`); }
  if (abcArgument === undefined || rawManifestArgument === undefined || outputArgument === undefined)
    throw new Error("usage: extract-module-bindings.mjs <file.abc> --raw-manifest <manifest.json> --output <bindings.json>");
  return { abcArgument, rawManifestArgument, outputArgument, disassemblerArgument };
}
