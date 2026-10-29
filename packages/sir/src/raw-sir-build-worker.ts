import { parentPort, workerData } from "node:worker_threads";
import { promisify } from "node:util";
import { zstdCompress } from "node:zlib";
import {
  createRawMethodEnricher,
  loadBytecodeSemanticsCatalogForVersion,
  toRawSnapshotFunction,
  validateBytecodeCfg,
  type BytecodeCfgFunctionV1,
  type RawAbcMethod,
} from "@arkreverse/abckit";
import { importRawCfgFunction } from "./import-raw-cfg.js";
import { canonicalJson } from "./canonical.js";
import { buildSir } from "./sir.js";
import { lowerSir } from "./lower.js";
import { validateSirProgram } from "./validate.js";

const zstdCompressAsync = promisify(zstdCompress);

export interface RawSirBuildWorkerData {
  readonly abcVersion: string;
  readonly artifactId: string;
  readonly rawSnapshotId: string;
  readonly bytecodeCfgSnapshotId: string;
  readonly profileId: string;
  readonly stringsByEntityId: ReadonlyMap<string, { readonly entityKey?: string; readonly displayText: string }>;
  readonly functionNamesByEntityId: ReadonlyMap<string, string>;
  readonly classNamesByEntityId: ReadonlyMap<string, string>;
}

export interface RawSirBuildWorkerTask {
  readonly taskId: number;
  readonly functionEntityId: string;
  readonly functionEntityKey: string;
  readonly parentEntityKey: string;
  readonly moduleName: string;
  readonly role: "top-level" | "method";
  readonly rawBytes: Uint8Array<ArrayBuffer>;
  readonly cfgBytes: Uint8Array<ArrayBuffer>;
}

export interface RawSirBuildWorkerResult {
  readonly taskId: number;
  readonly outputBytes: Uint8Array<ArrayBuffer>;
  readonly storedBytes: Uint8Array<ArrayBuffer>;
  readonly sirId: string;
  readonly importStatus: "complete" | "partial";
  readonly semantics: "complete" | "partial" | "unlowered";
  readonly blocks: number;
  readonly edges: number;
  readonly operations: number;
  readonly values: number;
  readonly phiOperations: number;
  readonly boundPhiOperands: number;
  readonly loweredOperations: number;
  readonly opaqueOperations: number;
}

interface WorkerResponse {
  readonly taskId: number;
  readonly result?: RawSirBuildWorkerResult;
  readonly error?: string;
}

const port = parentPort;
if (port === null) throw new Error("Raw SIR build worker requires a parent port");
const data = workerData as RawSirBuildWorkerData;
const initialized = initialize(data);

port.on("message", (task: RawSirBuildWorkerTask) => {
  void execute(task).then((result) => {
    const response: WorkerResponse = { taskId: task.taskId, result };
    port.postMessage(response, [result.outputBytes.buffer, result.storedBytes.buffer]);
  }, (error: unknown) => {
    const response: WorkerResponse = { taskId: task.taskId,
      error: error instanceof Error ? error.stack ?? error.message : String(error) };
    port.postMessage(response);
  });
});

async function initialize(context: RawSirBuildWorkerData) {
  const catalog = await loadBytecodeSemanticsCatalogForVersion(context.abcVersion);
  if (catalog === undefined || catalog.profileId !== context.profileId) {
    throw new Error(`SIR worker has no matching semantics catalog for ABC ${context.abcVersion}`);
  }
  return { catalog, enrich: createRawMethodEnricher(catalog, context.artifactId) };
}

async function execute(task: RawSirBuildWorkerTask): Promise<RawSirBuildWorkerResult> {
  const { catalog, enrich } = await initialized;
  const method = parseRecord(task.rawBytes, `Raw function ${task.functionEntityId}`) as unknown as RawAbcMethod;
  const cfg = parseRecord(task.cfgBytes, `CFG function ${task.functionEntityId}`) as unknown as BytecodeCfgFunctionV1;
  const cfgErrors = validateBytecodeCfg(cfg);
  if (cfgErrors.length > 0) throw new Error(`CFG function ${task.functionEntityId}: ${cfgErrors.join("; ")}`);
  const snapshotFunction = toRawSnapshotFunction(enrich(method), task.parentEntityKey);
  const imported = importRawCfgFunction(snapshotFunction, cfg, catalog, {
    artifactId: data.artifactId,
    rawSnapshotId: data.rawSnapshotId,
    bytecodeCfgSnapshotId: data.bytecodeCfgSnapshotId,
    profileId: data.profileId,
    moduleName: task.moduleName,
    role: task.role,
    stringsByEntityId: data.stringsByEntityId,
    functionNamesByEntityId: data.functionNamesByEntityId,
    classNamesByEntityId: data.classNamesByEntityId,
  });
  const program = lowerSir(buildSir(imported), catalog);
  const sirErrors = validateSirProgram(program);
  if (sirErrors.length > 0) throw new Error(`SIR function ${task.functionEntityId}: ${sirErrors.join("; ")}`);
  const output = Buffer.from(`${canonicalJson(program)}\n`);
  const stored = await zstdCompressAsync(output);
  const fn = program.functions[0]!;
  return {
    taskId: task.taskId,
    outputBytes: exactBytes(output),
    storedBytes: exactBytes(stored),
    sirId: program.sirId,
    importStatus: fn.importStatus,
    semantics: fn.semantics,
    blocks: fn.blocks.length,
    edges: fn.edges.length,
    operations: fn.operations.length,
    values: fn.values.length,
    phiOperations: fn.operations.filter((item) =>
      item.opcode.name === "PHI" || item.opcode.name === "CATCHPHI").length,
    boundPhiOperands: fn.operations.reduce((count, item) =>
      count + item.phiOperands.filter((operand) => operand.status === "bound").length, 0),
    loweredOperations: fn.operations.filter((item) => item.semanticStatus === "lowered").length,
    opaqueOperations: fn.operations.filter((item) => item.semanticStatus === "opaque").length,
  };
}

function parseRecord(bytes: Uint8Array, context: string): Record<string, unknown> {
  let value: unknown;
  try { value = JSON.parse(Buffer.from(bytes).toString("utf8")); }
  catch { throw new Error(`${context} is not valid JSON`); }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${context} is not an object`);
  }
  return value as Record<string, unknown>;
}

function exactBytes(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const result = new Uint8Array(bytes.byteLength); result.set(bytes); return result;
}
