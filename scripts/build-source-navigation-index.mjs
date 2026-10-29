#!/usr/bin/env node
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

const options = parseArguments(process.argv.slice(2));
const projectRoot = resolve(options.projectArgument);
const contextPath = resolve(options.contextArgument);
const manifest = await readJson(resolve(projectRoot, "manifest.json"));
const context = await readJson(contextPath);
if (manifest.kind !== "javascript-source-project" || !Array.isArray(manifest.files))
  throw new Error(`Expected a javascript-source-project manifest in ${projectRoot}.`);
if (context.kind !== "recovery-context" || !Array.isArray(context.functions) ||
    !Array.isArray(context.classBuffers) || !Array.isArray(context.modules))
  throw new Error(`Expected a recovery-context document: ${contextPath}`);
if (manifest.recoveryContextId !== context.contextId)
  throw new Error("The source project and recovery context have different identities.");

const functionsByKey = new Map(context.functions.map((item) => [item.rawEntityKey, item]));
const buffersByMethodKey = new Map();
for (const buffer of context.classBuffers) {
  for (const method of buffer.methods) {
    const values = buffersByMethodKey.get(method.rawFunctionEntityKey) ?? [];
    values.push(buffer); buffersByMethodKey.set(method.rawFunctionEntityKey, values);
  }
}
const modulesByName = new Map(context.modules.map((item) => [item.moduleName, item]));
const outputRoot = resolve(projectRoot, "navigation");
await mkdir(outputRoot, { recursive: true, mode: 0o700 });

let completed = 0; let skipped = 0;
for (let start = 0; start < manifest.files.length; start += options.concurrency) {
  const batch = manifest.files.slice(start, start + options.concurrency);
  await Promise.all(batch.map(async (descriptor) => {
    const outputPath = resolve(outputRoot, safeFileToken(descriptor.classEntityId) + ".json");
    if (options.resume && await isFile(outputPath)) { skipped++; return; }
    const report = await readJson(resolveContained(projectRoot, descriptor.reportPath));
    const keys = new Set((report.functions ?? []).flatMap((item) =>
      typeof item.rawFunctionEntityKey === "string" ? [item.rawFunctionEntityKey] : []));
    const buffers = new Map();
    for (const key of keys) {
      for (const buffer of buffersByMethodKey.get(key) ?? []) buffers.set(buffer.rawEntityKey, buffer);
    }
    const module = modulesByName.get(descriptor.moduleName);
    const navigation = { functions: [...keys].flatMap((key) => functionsByKey.has(key) ?
        [navigationFunction(functionsByKey.get(key))] : []),
      classBuffers: [...buffers.values()].map(navigationClassBuffer), modules: module === undefined ? [] : [module] };
    await writeAtomic(outputPath, Buffer.from(`${JSON.stringify(navigation)}\n`));
    completed++;
  }));
  const handled = Math.min(start + batch.length, manifest.files.length);
  if (handled === manifest.files.length || handled % 256 === 0)
    process.stderr.write(`navigation: ${handled}/${manifest.files.length} files\n`);
}
process.stdout.write(`${JSON.stringify({ project: projectRoot, files: manifest.files.length,
  written: completed, skipped }, null, 2)}\n`);

function parseArguments(args) {
  let projectArgument; let contextArgument; let resume = false; let concurrency = 16;
  for (let index = 0; index < args.length; index++) {
    const value = args[index];
    if (value === "--context") contextArgument = args[++index];
    else if (value === "--resume") resume = true;
    else if (value === "--concurrency") concurrency = Number(args[++index]);
    else if (value?.startsWith("-")) throw new Error(`Unknown option ${value}.`);
    else if (projectArgument === undefined) projectArgument = value;
    else throw new Error(`Unexpected argument ${value}.`);
  }
  if (projectArgument === undefined || contextArgument === undefined ||
      !Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 64)
    throw new Error("usage: build-source-navigation-index.mjs <source-project> --context <recovery-context.json> [--resume] [--concurrency <1-64>]");
  return { projectArgument, contextArgument, resume, concurrency };
}
function resolveContained(root, child) {
  const base = resolve(root); const candidate = resolve(base, child);
  if (candidate === base || !candidate.startsWith(`${base}/`)) throw new Error(`Path escapes project: ${child}`);
  return candidate;
}
function safeFileToken(value) { return String(value).replace(/[^A-Za-z0-9._-]/g, "_"); }
function navigationFunction(item) {
  return { rawEntityKey: item.rawEntityKey, entityId: item.entityId, functionId: item.functionId,
    moduleName: item.moduleName, name: item.name, role: item.role, parameterCount: item.parameterCount,
    definitionSites: item.definitionSites };
}
function navigationClassBuffer(item) {
  return { rawEntityKey: item.rawEntityKey, status: item.status, methods: item.methods };
}
async function isFile(path) { try { return (await stat(path)).isFile(); } catch { return false; } }
async function readJson(path) { return JSON.parse(await readFile(path, "utf8")); }
async function writeAtomic(path, bytes) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.tmp-${process.pid}`;
  await writeFile(temporary, bytes, { flag: "w", mode: 0o600 }); await rename(temporary, path);
}
