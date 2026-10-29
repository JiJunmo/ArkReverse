#!/usr/bin/env node
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const workspace = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const source = resolve(
  workspace,
  "artifacts/toolchains/openharmony-7.0-release-p0/src/out/mac_arm64.release/gen/arkcompiler/runtime_core/libpandafile/include/bytecode_instruction_enum_gen.h",
);
const destination = resolve(workspace, "native/generated/raw_format_names.inc");
const text = await readFile(source, "utf8");
const body = text.match(/enum class Format\s*:\s*uint8_t\s*\{([\s\S]*?)\};/)?.[1];
if (body === undefined) throw new Error(`Unable to find Format enum in ${source}`);
const names = body.split("\n")
  .map((line) => line.trim().replace(/,$/, "").split("=", 1)[0]?.trim())
  .filter((name) => name !== undefined && /^[A-Z][A-Z0-9_]*$/.test(name));
if (names.length === 0) throw new Error(`Format enum is empty in ${source}`);
const output = [
  "switch (format) {",
  ...names.map((name) => `case Instruction::Format::${name}: return "${name}";`),
  "}",
  "return \"UNKNOWN\";",
  "",
].join("\n");
await mkdir(dirname(destination), { recursive: true });
await writeFile(destination, output, "utf8");
process.stdout.write(`${destination}\n`);
