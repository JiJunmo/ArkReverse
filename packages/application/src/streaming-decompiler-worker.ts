import { parentPort, workerData } from "node:worker_threads";
import { AbcRandomAccessSession } from "@arkreverse/abckit";
import type { RecoveryContextV1 } from "@arkreverse/recover";
import type { SourceUnit, SourceUnitCatalogV1 } from "@arkreverse/source";
import { DecompilerSessionService } from "./decompiler-session-service.js";

interface WorkerInitialization {
  readonly abcPath: string;
  readonly catalog: Omit<SourceUnitCatalogV1, "units">;
  readonly functionNames: readonly (readonly [string, string])[];
  readonly classNames: readonly (readonly [string, string])[];
  readonly workerPath?: string;
}

interface DecompileMessage {
  readonly outputMode?: "readable-js" | "low-level-js";
  readonly type: "decompile";
  readonly requestId: number;
  readonly sourceUnit: SourceUnit;
  readonly recoveryContext?: RecoveryContextV1;
  readonly nameOverlays?: Readonly<Record<string, string>>;
}

interface CloseMessage { readonly type: "close" }

if (parentPort === null) throw new Error("Streaming decompiler worker requires a parent port");
const port = parentPort;
const initialization = workerData as WorkerInitialization;
const functionNames = new Map(initialization.functionNames);
const classNames = new Map(initialization.classNames);
const randomAccess = await AbcRandomAccessSession.open(initialization.abcPath, {
  ...(initialization.workerPath === undefined ? {} : { workerPath: initialization.workerPath }),
  requestTimeoutMs: 120_000,
});
if (randomAccess.artifactId !== initialization.catalog.artifactId) {
  await randomAccess.close(); throw new Error("Streaming worker catalog belongs to another ABC artifact");
}
const decompiler = new DecompilerSessionService();
let chain = Promise.resolve();
let closing = false;

port.on("message", (message: DecompileMessage | CloseMessage) => {
  if (message.type === "close") {
    closing = true;
    chain = chain.finally(async () => {
      await randomAccess.close(); port.postMessage({ type: "closed" }); port.close();
    });
    return;
  }
  if (closing) return;
  chain = chain.then(async () => {
    try {
      const catalog: SourceUnitCatalogV1 = { ...initialization.catalog,
        recoveryContextId: message.recoveryContext?.contextId ?? initialization.catalog.recoveryContextId,
        units: [message.sourceUnit] };
      const result = await decompiler.decompileSourceUnit({ abcPath: initialization.abcPath, catalog,
        ...(message.outputMode === undefined ? {} : { outputMode: message.outputMode }),
        sourceUnitKey: message.sourceUnit.sourceUnitKey, randomAccessSession: randomAccess,
        functionNamesByEntityId: functionNames, classNamesByEntityId: classNames,
        ...(message.recoveryContext === undefined ? {} : { recoveryContext: message.recoveryContext }),
        ...(initialization.workerPath === undefined ? {} : { workerPath: initialization.workerPath }),
        ...(message.nameOverlays === undefined ? {} : { nameOverlays: message.nameOverlays }) });
      port.postMessage({ type: "result", requestId: message.requestId, result });
    } catch (error) {
      port.postMessage({ type: "error", requestId: message.requestId,
        message: error instanceof Error ? error.message : String(error),
        stack: error instanceof Error ? error.stack : undefined });
    }
  });
});
port.postMessage({ type: "ready" });
