#!/usr/bin/env node
import { createHash } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const workspace = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const toolchainProfileId = "openharmony-7.0-release-p0";
const runtimeCore = resolve(workspace, `artifacts/toolchains/${toolchainProfileId}/src/arkcompiler/runtime_core`);
const generator = resolve(runtimeCore, "isa/gen.rb");
const data = resolve(runtimeCore, "isa/isa.yaml");
const isapi = resolve(runtimeCore, "isa/isapi.rb");
const template = resolve(workspace, "scripts/templates/bytecode-semantics.json.erb");
const generatedEnum = resolve(
  runtimeCore,
  "../../out/mac_arm64.release/gen/arkcompiler/runtime_core/libpandafile/include/bytecode_instruction_enum_gen.h",
);
const digest = createHash("sha256").update(await readFile(data)).digest("hex");
const enumText = await readFile(generatedEnum, "utf8");
const enumBody = enumText.match(/enum class Opcode\s*\{([\s\S]*?)\n\};/)?.[1];
if (enumBody === undefined) throw new Error(`Unable to find Opcode enum in ${generatedEnum}`);
const generatedNames = [...enumBody.matchAll(/^\s*([A-Z][A-Z0-9_]*)\s*(?:=|,)/gm)]
  .map((match) => match[1])
  .filter((name) => name !== "LAST");
for (const specification of [
  { profileId: toolchainProfileId, isaVersion: "24.0.0.0" },
  { profileId: `${toolchainProfileId}-abc12`, isaVersion: "12.0.6.0" },
  { profileId: `${toolchainProfileId}-abc13`, isaVersion: "13.0.1.0" },
]) {
  const output = resolve(workspace, `profiles/${specification.profileId}/dynamic-bytecode-semantics.json`);
  await mkdir(dirname(output), { recursive: true });
  const result = spawnSync("/usr/bin/ruby", [generator, "--template", template, "--data", data, "--output", output,
    "--require", isapi], { cwd: workspace, encoding: "utf8", env: { ...process.env,
      ARKR_PROFILE_ID: specification.profileId, ARKR_ISA_VERSION: specification.isaVersion, ARKR_ISA_SHA256: digest } });
  if (result.error !== undefined) throw result.error;
  if (result.status !== 0) throw new Error(result.stderr || `ISA generator exited with ${result.status}`);
  const catalog = JSON.parse(await readFile(output, "utf8"));
  const catalogNames = catalog.instructions.map((instruction) => instruction.opcodeName);
  if (generatedNames.length !== 332 || JSON.stringify(catalogNames) !== JSON.stringify(generatedNames))
    throw new Error("Generated semantics catalog does not exactly match the libpandafile Opcode enum");
  process.stdout.write(`Generated ${output}: ${catalog.instructions.length} opcodes for analysis epoch ${catalog.isaVersion}\n`);
}
