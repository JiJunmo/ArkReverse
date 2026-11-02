#!/usr/bin/env node
import { createHash } from "node:crypto";
import { access, readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadBackendProfiles, registeredBackendEpochs } from "../packages/abckit/dist/src/index.js";

const workspace = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const toolchainProfileId = "openharmony-7.0-release-p0";
const sourceRoot = resolve(workspace, `artifacts/toolchains/${toolchainProfileId}/src`);
const isaPath = resolve(sourceRoot, "arkcompiler/runtime_core/isa/isa.yaml");
const enumPath = resolve(sourceRoot, "out/mac_arm64.release/gen/arkcompiler/runtime_core/libpandafile/include/bytecode_instruction_enum_gen.h");
const requireSource = process.argv.includes("--require-source");
const sourceAvailable = await exists(isaPath) && await exists(enumPath);
if (requireSource && !sourceAvailable) throw new Error("Locked OpenHarmony source is required but has not been prepared");
let digest; let enumNames;
if (sourceAvailable) {
  const [isaBytes, enumText] = await Promise.all([readFile(isaPath), readFile(enumPath, "utf8")]);
  digest = createHash("sha256").update(isaBytes).digest("hex");
  const enumBody = enumText.match(/enum class Opcode\s*\{([\s\S]*?)\n\};/)?.[1];
  if (enumBody === undefined) throw new Error("Generated libpandafile Opcode enum is absent");
  enumNames = [...enumBody.matchAll(/^\s*([A-Z][A-Z0-9_]*)\s*(?:=|,)/gm)]
    .map((match) => match[1]).filter((name) => name !== "LAST");
}
const specifications = [
  { profileId: toolchainProfileId, isaVersion: "24.0.0.0" },
  { profileId: `${toolchainProfileId}-abc12`, isaVersion: "12.0.6.0" },
  { profileId: `${toolchainProfileId}-abc13`, isaVersion: "13.0.1.0" },
];
let pinnedNames;
let pinnedDigest;
for (const specification of specifications) {
  const catalogPath = resolve(workspace, `profiles/${specification.profileId}/dynamic-bytecode-semantics.json`);
  const catalog = JSON.parse(await readFile(catalogPath, "utf8"));
  if (typeof catalog.source?.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(catalog.source.sha256))
    throw new Error(`${specification.profileId} semantics source digest is invalid`);
  if (digest !== undefined && catalog.source.sha256 !== digest)
    throw new Error(`${specification.profileId} semantics source digest is stale`);
  if (catalog.profileId !== specification.profileId || catalog.isaVersion !== specification.isaVersion)
    throw new Error(`${specification.profileId} semantics identity differs`);
  const catalogNames = catalog.instructions?.map((instruction) => instruction.opcodeName);
  if (!Array.isArray(catalogNames) || catalogNames.length !== 332)
    throw new Error(`${specification.profileId} does not contain 332 locked opcodes`);
  if (enumNames !== undefined && JSON.stringify(enumNames) !== JSON.stringify(catalogNames))
    throw new Error(`${specification.profileId} does not exactly cover the generated libpandafile opcodes`);
  if (pinnedNames !== undefined && JSON.stringify(pinnedNames) !== JSON.stringify(catalogNames))
    throw new Error(`${specification.profileId} opcode order differs from the other locked epoch`);
  if (pinnedDigest !== undefined && pinnedDigest !== catalog.source.sha256)
    throw new Error(`${specification.profileId} source digest differs from the other locked epoch`);
  pinnedNames = catalogNames; pinnedDigest = catalog.source.sha256;
  const opcodes = new Set(catalog.instructions.map((instruction) => instruction.opcode));
  if (opcodes.size !== catalogNames.length) throw new Error(`${specification.profileId} contains duplicate opcode values`);
}
const profiles = await loadBackendProfiles();
if (profiles.length !== specifications.length) throw new Error("Formal profile count differs from the semantics epochs");
const epochs = await registeredBackendEpochs();
for (const specification of specifications) {
  if (epochs[specification.isaVersion] !== specification.profileId)
    throw new Error(`${specification.isaVersion} is not registered to ${specification.profileId}`);
}
process.stdout.write(sourceAvailable
  ? `Bytecode semantics and formal profiles are current for ${profiles.length} epochs and cover ${enumNames.length} dynamic opcodes each.\n`
  : `Locked bytecode semantics are internally consistent for ${profiles.length} epochs and 332 dynamic opcodes each; upstream source freshness was not checked (use --require-source).\n`);

async function exists(path) { try { await access(path); return true; }
  catch (error) { if (error?.code === "ENOENT") return false; throw error; } }
