import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { backendProfileById, backendProfileForVersion, registeredBackendEpochs } from "./profiles.js";
import { resolveRuntimeRoot } from "./runtime-root.js";

const workspace = resolveRuntimeRoot(import.meta.url);
const defaultCatalogPath = resolve(
  workspace,
  "profiles/openharmony-7.0-release-p0/dynamic-bytecode-semantics.json",
);

export type BytecodeControlFlow = "fallthrough" | "branch" | "conditional" | "return" | "throw";
export type BytecodeReferenceKind = "method" | "type" | "field" | "string" | "literal-array";

export interface BytecodeOperandSemantics {
  readonly index: number;
  readonly encodedIndex: number;
  readonly name: string;
  readonly kind: "register" | "immediate" | "entity-id" | "unknown";
  readonly reads: boolean;
  readonly writes: boolean;
  readonly valueType: string;
  readonly bitWidth: number;
  readonly bitOffset: number;
  readonly referenceKind?: BytecodeReferenceKind;
}

export interface BytecodeSemantics {
  readonly opcode: number;
  readonly opcodeHex: string;
  readonly opcodeName: string;
  readonly mnemonic: string;
  readonly namespace: string;
  readonly prefix: string | null;
  readonly signature: string;
  readonly format: { readonly name: string; readonly displayName: string; readonly byteSize: number };
  readonly operands: readonly BytecodeOperandSemantics[];
  readonly accumulator: { readonly signature: string; readonly reads: boolean; readonly writes: boolean };
  readonly properties: readonly string[];
  readonly exceptions: readonly string[];
  readonly verification: readonly string[];
  readonly controlFlow: BytecodeControlFlow;
  readonly relativePcOperandIndices: readonly number[];
  readonly mayThrow: boolean;
  readonly pseudo: string;
  readonly semantics: string;
  readonly semanticsStatus: "official" | "runtime-required";
}

export interface BytecodeSemanticsCatalog {
  readonly schemaVersion: 1;
  readonly kind: "bytecode-semantics-catalog";
  readonly profileId: string;
  readonly isa: "dynamic";
  readonly isaVersion: string;
  readonly source: { readonly authority: "OpenHarmony"; readonly path: string; readonly sha256: string };
  readonly instructions: readonly BytecodeSemantics[];
}

let defaultCatalog: Promise<BytecodeSemanticsCatalog> | undefined;
const catalogsByPath = new Map<string, Promise<BytecodeSemanticsCatalog>>();

export function loadBytecodeSemanticsCatalog(path = defaultCatalogPath): Promise<BytecodeSemanticsCatalog> {
  if (path !== defaultCatalogPath) return readCatalog(path);
  defaultCatalog ??= readCatalog(path);
  return defaultCatalog;
}

export async function loadBytecodeSemanticsCatalogForVersion(version: string): Promise<BytecodeSemanticsCatalog | undefined> {
  const path = (await backendProfileForVersion(version))?.semanticsPath;
  if (path === undefined) return undefined;
  if (path === defaultCatalogPath) return loadBytecodeSemanticsCatalog();
  let catalog = catalogsByPath.get(path);
  if (catalog === undefined) { catalog = readCatalog(path); catalogsByPath.set(path, catalog); }
  return catalog;
}

export async function loadBytecodeSemanticsCatalogForProfile(profileId: string): Promise<BytecodeSemanticsCatalog | undefined> {
  const path = (await backendProfileById(profileId))?.semanticsPath;
  if (path === undefined) return undefined;
  if (path === defaultCatalogPath) return loadBytecodeSemanticsCatalog();
  let catalog = catalogsByPath.get(path);
  if (catalog === undefined) { catalog = readCatalog(path); catalogsByPath.set(path, catalog); }
  return catalog;
}

export function registeredBytecodeAnalysisEpochs(): Promise<Readonly<Record<string, string>>> {
  return registeredBackendEpochs();
}

export function indexBytecodeSemantics(catalog: BytecodeSemanticsCatalog): ReadonlyMap<number, BytecodeSemantics> {
  return new Map(catalog.instructions.map((instruction) => [instruction.opcode, instruction]));
}

async function readCatalog(path: string): Promise<BytecodeSemanticsCatalog> {
  const value: unknown = JSON.parse(await readFile(path, "utf8"));
  if (!isRecord(value) || value.schemaVersion !== 1 || value.kind !== "bytecode-semantics-catalog" ||
      value.isa !== "dynamic" || typeof value.profileId !== "string" || typeof value.isaVersion !== "string" ||
      !Array.isArray(value.instructions)) {
    throw new Error(`Invalid bytecode semantics catalog: ${path}`);
  }
  const catalog = value as unknown as BytecodeSemanticsCatalog;
  const seen = new Set<number>();
  for (const instruction of catalog.instructions) {
    if (!Number.isInteger(instruction.opcode) || seen.has(instruction.opcode) ||
        typeof instruction.opcodeName !== "string" || !Array.isArray(instruction.operands) ||
        !Number.isInteger(instruction.format?.byteSize) || instruction.format.byteSize <= 0) {
      throw new Error(`Invalid or duplicate opcode in bytecode semantics catalog: ${path}`);
    }
    seen.add(instruction.opcode);
  }
  return catalog;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
