#!/usr/bin/env node
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, relative, resolve } from "node:path";
import { createEntityKey, decodeModifiedUtf8Base64,
  RawFunctionShardReader } from "../packages/abckit/dist/src/index.js";
import { buildRecoveryContextV1, recoverClassBaseEvidenceV1,
  resolveClassBaseEvidenceV1 } from "../packages/recover/dist/src/index.js";

const { manifestArgument, sirManifestArgument, moduleBindingsArgument, outputArgument } = parseArguments(process.argv.slice(2));
const manifestPath = resolve(manifestArgument);
const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
if (manifest.kind !== "raw-snapshot-shard-set" || typeof manifest.artifact?.artifactId !== "string" ||
    !Array.isArray(manifest.artifact?.abcVersion)) {
  throw new Error(`Expected a raw-snapshot-shard-set manifest: ${manifestPath}`);
}
const root = resolve(dirname(manifestPath), manifest.storage?.root ?? ".");
const strings = JSON.parse(await readFile(resolve(root, manifest.storage.strings.path), "utf8"));
const literalArrays = JSON.parse(await readFile(resolve(root, manifest.storage.literalArrays.path), "utf8"));
if (!Array.isArray(strings) || !Array.isArray(literalArrays)) throw new Error("Raw shared shards must be JSON arrays.");
const stringsById = new Map(strings.map((item) => [item.entityId, item]));
const formatNamespace = `panda-abc:dynamic:${manifest.artifact.abcVersion.join(".")}`;
const functionData = sirManifestArgument === undefined ? { inputs: [], classDefinitions: [] } :
  await readFunctionInputs(resolve(sirManifestArgument), manifest.artifact.artifactId, ({ completed, total }) => {
    if (completed === total || completed % 1000 === 0) console.error(`context: ${completed}/${total}`);
  });
const classBufferKeys = new Set(functionData.classDefinitions.map((item) => item.bufferRawEntityKey));
const inputs = literalArrays.map((entry) => ({
  rawEntityKey: createEntityKey({ artifactId: manifest.artifact.artifactId, formatNamespace,
    entityKind: "literal-array", rawEntityId: entry.entityId }),
  status: entry.status,
  classBuffer: classBufferKeys.has(createEntityKey({ artifactId: manifest.artifact.artifactId, formatNamespace,
    entityKind: "literal-array", rawEntityId: entry.entityId })),
  values: entry.values.map((value) => {
    const string = value.reference?.kind === "string" ? stringsById.get(value.reference.entityId) : undefined;
    const decodedString = string === undefined ? undefined :
      decodeModifiedUtf8Base64(string.mutf8BytesBase64, string.utf16Length);
    return { tag: value.tag.name, unsignedValue: value.unsignedValue, signedValue: value.signedValue,
      numberText: value.numberText, stringValue: decodedString,
      referenceKind: value.reference?.kind, referenceEntityId: value.reference?.entityId };
  }),
}));
const moduleInputs = moduleBindingsArgument === undefined ? [] : await readModuleInputs(
  resolve(moduleBindingsArgument), manifest.artifact.artifactId);
const classDefinitions = resolveExternalBaseNames(functionData.classDefinitions, functionData.inputs, moduleInputs);
const functionInputs = addClassDefinitionSites(functionData.inputs, classDefinitions, inputs);
const context = buildRecoveryContextV1(manifest.artifact.artifactId, inputs, functionInputs, moduleInputs);
const output = resolve(outputArgument);
await mkdir(dirname(output), { recursive: true });
await writeFile(output, `${JSON.stringify(context, null, 2)}\n`, "utf8");
const decoded = context.literalArrays.filter((item) => item.status === "decoded").length;
process.stdout.write(`${JSON.stringify({ output: relative(process.cwd(), output), contextId: context.contextId,
  literalArrays: context.literalArrays.length, decoded, unsupported: context.literalArrays.length - decoded,
  classBuffers: context.classBuffers.length,
  decodedClassBuffers: context.classBuffers.filter((item) => item.status === "decoded").length,
  functions: context.functions.length,
  definitionSites: context.functions.reduce((count, item) => count + item.definitionSites.length, 0),
  lexicalAccesses: context.functions.reduce((count, item) => count + item.lexicalAccesses.length, 0),
  environmentEvents: context.functions.reduce((count, item) => count + item.environmentEvents.length, 0),
  modules: context.modules.length,
  imports: context.modules.reduce((count, item) => count + item.imports.length, 0),
  exports: context.modules.reduce((count, item) => count + item.exports.length, 0) }, null, 2)}\n`);

async function readModuleInputs(path, artifactId) {
  const value = JSON.parse(await readFile(path, "utf8"));
  if (value.kind !== "module-bindings" || value.artifactId !== artifactId || !Array.isArray(value.modules))
    throw new Error(`Expected matching module bindings: ${path}`);
  return value.modules;
}

async function readFunctionInputs(sirManifestPath, artifactId, onProgress) {
  const sirManifest = JSON.parse(await readFile(sirManifestPath, "utf8"));
  if (sirManifest.kind !== "raw-sir-shard-set" || sirManifest.artifact?.artifactId !== artifactId ||
      !Array.isArray(sirManifest.functions)) {
    throw new Error(`Expected a matching raw-sir-shard-set manifest: ${sirManifestPath}`);
  }
  const sirRoot = resolve(dirname(sirManifestPath), sirManifest.storage?.root ?? ".");
  const summaries = []; const definitionSites = new Map(); const classDefinitions = [];
  const reader = new RawFunctionShardReader(sirRoot);
  try { for (const descriptor of sirManifest.functions) {
    const program = JSON.parse((await reader.read(descriptor)).toString("utf8"));
    if (!Array.isArray(program.functions) || program.functions.length !== 1)
      throw new Error(`Expected one function in SIR shard ${descriptor.path}.`);
    const fn = program.functions[0];
    if (typeof fn.rawFunctionEntityKey !== "string")
      throw new Error(`SIR function ${descriptor.functionEntityId} has no raw entity key.`);
    const lexicalAccesses = fn.operations.flatMap((operation) => {
      const kind = operation.kind === "Binding.LexicalLoad" ? "load" :
        operation.kind === "Binding.LexicalStore" ? "store" : undefined;
      if (kind === undefined) return [];
      return [{ operationId: operation.operationId, kind,
        environmentLevel: immediate(operation, 0, "environment level"),
        slot: immediate(operation, 1, "lexical slot") }];
    });
    const environmentEvents = fn.operations.flatMap((operation) => {
      if (operation.kind !== "Environment.Push" && operation.kind !== "Environment.Pop") return [];
      return [{ operationId: operation.operationId, blockId: operation.blockId, order: operation.order,
        kind: operation.kind === "Environment.Push" ? "push" : "pop",
        slotCount: operation.kind === "Environment.Push" ? immediate(operation, 0, "environment slot count") : null }];
    });
    for (const operation of fn.operations) {
      if (operation.kind === "Definition.Class") {
        const constructorRawEntityKey = operation.payload.values.find((value) => value.kind === "function")?.rawEntityKey;
        const bufferRawEntityKey = operation.payload.values.find((value) => value.kind === "literal-array")?.rawEntityKey;
        if (typeof constructorRawEntityKey !== "string" || typeof bufferRawEntityKey !== "string")
          throw new Error(`Definition.Class ${operation.operationId} has incomplete class payload.`);
        classDefinitions.push({ ownerRawEntityKey: fn.rawFunctionEntityKey, operationId: operation.operationId,
          constructorRawEntityKey, bufferRawEntityKey, baseClass: recoverClassBaseEvidenceV1(fn, operation) });
        continue;
      }
      if (operation.kind !== "Definition.Function" && operation.kind !== "Definition.Method") continue;
      const target = operation.payload.values.find((value) => value.kind === "function")?.rawEntityKey;
      if (typeof target !== "string") throw new Error(`${operation.kind} ${operation.operationId} has no function key.`);
      const sites = definitionSites.get(target) ?? [];
      sites.push({ ownerRawEntityKey: fn.rawFunctionEntityKey, operationId: operation.operationId,
        kind: operation.kind === "Definition.Function" ? "function" : "method" });
      definitionSites.set(target, sites);
    }
    summaries.push({ rawEntityKey: fn.rawFunctionEntityKey, entityId: String(descriptor.functionEntityId),
      functionId: fn.functionId, moduleName: fn.moduleName, name: fn.name, role: fn.role, target: fn.target,
      parameterCount: fn.parameterValueIds.length, definitionSites: [], lexicalAccesses, environmentEvents });
    onProgress?.({ completed: summaries.length, total: sirManifest.functions.length });
  } } finally { await reader.close(); }
  return { inputs: summaries.map((summary) => ({ ...summary,
    definitionSites: definitionSites.get(summary.rawEntityKey) ?? [] })), classDefinitions };
}

function addClassDefinitionSites(functionInputs, classDefinitions, literalInputs) {
  const byKey = new Map(functionInputs.map((item) => [item.rawEntityKey, item]));
  const keyByEntityId = new Map(functionInputs.map((item) => [item.entityId, item.rawEntityKey]));
  const literalsByKey = new Map(literalInputs.map((item) => [item.rawEntityKey, item]));
  const additions = new Map();
  const add = (target, site) => {
    if (!byKey.has(target)) throw new Error(`Class definition references missing function ${target}.`);
    const sites = additions.get(target) ?? []; sites.push(site); additions.set(target, sites);
  };
  for (const definition of classDefinitions) {
    add(definition.constructorRawEntityKey, { ownerRawEntityKey: definition.ownerRawEntityKey,
      operationId: definition.operationId, kind: "class-constructor", baseClass: definition.baseClass });
    const buffer = literalsByKey.get(definition.bufferRawEntityKey);
    if (buffer === undefined) throw new Error(`Class definition references missing buffer ${definition.bufferRawEntityKey}.`);
    for (let index = 1; index < buffer.values.length - 1; index += 3) {
      const value = buffer.values[index];
      if (value?.referenceKind !== "method" || value.referenceEntityId === undefined) continue;
      const target = keyByEntityId.get(value.referenceEntityId);
      if (target === undefined) throw new Error(`Class buffer references missing function ${value.referenceEntityId}.`);
      add(target, { ownerRawEntityKey: definition.ownerRawEntityKey,
        operationId: definition.operationId, kind: "class-method" });
    }
  }
  return functionInputs.map((item) => ({ ...item,
    definitionSites: [...item.definitionSites, ...(additions.get(item.rawEntityKey) ?? [])] }));
}

function resolveExternalBaseNames(definitions, functions, modules) {
  const functionsByKey = new Map(functions.map((item) => [item.rawEntityKey, item]));
  const modulesByName = new Map(modules.map((item) => [item.moduleName, item]));
  return definitions.map((definition) => {
    const owner = functionsByKey.get(definition.ownerRawEntityKey);
    const module = owner === undefined ? undefined : modulesByName.get(owner.moduleName);
    return { ...definition, baseClass: resolveClassBaseEvidenceV1(definition.baseClass, module) };
  });
}

function immediate(operation, index, label) {
  const value = operation.immediates[index]?.value;
  if (typeof value !== "string" || !/^[0-9]+$/.test(value))
    throw new Error(`${operation.kind} ${operation.operationId} has no ${label}.`);
  const number = Number(value);
  if (!Number.isSafeInteger(number)) throw new Error(`${operation.kind} ${operation.operationId} ${label} is too large.`);
  return number;
}

function resolveContained(root, child) {
  const target = resolve(root, child); const prefix = root.endsWith("/") ? root : `${root}/`;
  if (target !== root && !target.startsWith(prefix)) throw new Error(`SIR shard path escapes its root: ${child}`);
  return target;
}

function parseArguments(args) {
  let manifestArgument; let sirManifestArgument; let moduleBindingsArgument; let outputArgument;
  for (let index = 0; index < args.length; index++) {
    const value = args[index];
    if (value === "--output") outputArgument = args[++index];
    else if (value === "--sir-manifest") sirManifestArgument = args[++index];
    else if (value === "--module-bindings") moduleBindingsArgument = args[++index];
    else if (value?.startsWith("-")) throw new Error(`Unknown option ${value}.`);
    else if (manifestArgument === undefined) manifestArgument = value;
    else throw new Error(`Unexpected argument ${value}.`);
  }
  if (manifestArgument === undefined || outputArgument === undefined)
    throw new Error("usage: build-recovery-context.mjs <raw-manifest.json> [--sir-manifest <sir-manifest.json>] [--module-bindings <bindings.json>] --output <context.json>");
  return { manifestArgument, sirManifestArgument, moduleBindingsArgument, outputArgument };
}
