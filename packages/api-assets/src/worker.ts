import { parentPort, workerData } from "node:worker_threads";
import { HeadlessProjectSession } from "@arkreverse/application";
import { scopeRevision, type ScanScope } from "./contracts.js";
import { scanProject } from "./scan.js";
import { AssetStore } from "./store.js";

const data = workerData as { readonly projectRoot: string; readonly database: string; readonly key: string;
  readonly scope: ScanScope; readonly workerPath?: string };
const controller = new AbortController();
parentPort?.once("message", () => controller.abort(new Error("扫描已暂停")));
const store = new AssetStore(data.database);
let session: HeadlessProjectSession | undefined;
try {
  session = await HeadlessProjectSession.open(data.projectRoot, { readOnly: true,
    ...(data.workerPath === undefined ? {} : { workerPath: data.workerPath }) });
  const index = await session.project.openIndex();
  try {
    if (session.summary.projectId !== data.scope.projectId ||
        JSON.stringify(session.summary.baselines) !== JSON.stringify(data.scope.baselines) ||
        scopeRevision(data.scope.baselines, key => index.baseline(key)) !== data.scope.revision) {
      throw new Error("项目索引已变化，请重新扫描");
    }
  } finally { index.close(); }
  await scanProject(session, store, data.key, data.workerPath, controller.signal);
} catch (error) {
  store.finish(data.key, controller.signal.aborted ? "paused" : "failed",
    controller.signal.aborted ? undefined : (error instanceof Error ? error.message : String(error)).slice(0, 500));
} finally {
  try { await session?.close(); } finally { store.close(); }
  parentPort?.close();
}
