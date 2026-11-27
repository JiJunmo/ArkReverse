import { createHash } from "node:crypto";
import { AbcRandomAccessSession, createEntityKey, loadBytecodeSemanticsCatalogForVersion,
  readAbcHeader, toRawSnapshotFunction } from "@arkreverse/abckit";
import type { HeadlessProjectSession } from "@arkreverse/application";
import { buildRawCfgReferenceGraph } from "@arkreverse/sir";
import type { SourceUnitFunction } from "@arkreverse/source";
import type { ConfigurationAddress, RequestSite } from "./contracts.js";
import { includesHttpImport, recoverHttpSites } from "./harmony-http.js";
import type { AssetStore } from "./store.js";

export async function scanProject(session: HeadlessProjectSession, store: AssetStore, key: string,
                                  workerPath: string | undefined, signal: AbortSignal): Promise<void> {
  const units = session.sourceDirectory().filter(({ unit }) => includesHttpImport(unit)).map(({ artifactId, unit }) => ({
    artifactId, unit, functions: [...unit.functions, ...unit.internalFunctions, ...unit.classes.flatMap(cls => [cls.constructor, ...cls.methods])]
      .filter(fn => fn.hasBody && fn.instructionCount > 0),
  }));
  let { checked, failed, configDone, configFailed } = store.status(key)!;
  store.setTotal(key, units.reduce((sum, unit) => sum + unit.functions.length, 0));

  let cursor = 0;
  let batch: RequestSite[] = [];
  let lastError: string | undefined;
  for (const artifactId of new Set(units.map(item => item.artifactId))) {
    const artifactUnits = units.filter(item => item.artifactId === artifactId);
    const functions = artifactUnits.flatMap(item => item.functions);
    if (cursor + functions.length <= checked) { cursor += functions.length; continue; }
    if (!isArtifactId(artifactId)) throw new Error("ABC 中的制品身份无效");
    const abcPath = session.project.artifacts.objectPath(artifactId);
    const semantics = await loadBytecodeSemanticsCatalogForVersion((await readAbcHeader(abcPath)).versionText);
    if (!semantics) throw new Error("未加载该 ABC 的字节码语义");
    signal.throwIfAborted();
    const native = await AbcRandomAccessSession.open(abcPath, {
      ...(workerPath === undefined ? {} : { workerPath }),
      locators: functions.map(fn => ({ entityKey: fn.entityKey, entityId: fn.originalEntityId, recordEntityId: fn.originalRecordEntityId })),
    });
    const onAbort = () => { void native.close().catch(() => {}); };
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      for (const { unit, functions } of artifactUnits) for (const fn of functions) {
        signal.throwIfAborted();
        if (cursor++ < checked) continue;
        try {
          const result = await native.readFunction(fn.entityKey, { signal });
          const parent = createEntityKey({ artifactId, formatNamespace: native.formatNamespace,
            entityKind: "class", rawEntityId: fn.originalRecordEntityId });
          const raw = toRawSnapshotFunction(result.function, parent);
          if (!raw.code || raw.code.decode.status !== "complete")
            throw new Error("字节码指令未完整解码");
          const graph = buildRawCfgReferenceGraph(raw, semantics, { artifactId, profileId: semantics.profileId,
            moduleName: unit.moduleName, stringsByEntityId: new Map(result.referencedStrings.map(item => [item.entityId, item])),
          }, { validate: false });
          const literals = new Map(result.referencedLiteralArrays.map(item => [item.entityKey, item.entityId]));
          const loaded = new Map<string, Promise<Awaited<ReturnType<typeof native.readLiteralArray>>>>();
          batch.push(...await recoverHttpSites({ artifactId, unit, fn, graph, readLiteral: async key => {
            const entityId = literals.get(key);
            if (entityId === undefined) return;
            let source = loaded.get(entityId);
            if (!source) { source = native.readLiteralArray(entityId); loaded.set(entityId, source); }
            return source;
          } }));
        } catch (error) {
          signal.throwIfAborted();
          failed++;
          lastError = diagnostic(fn, error);
        }
        if (cursor - checked >= 16) {
          store.commit(key, batch, cursor, failed, lastError);
          checked = cursor; batch = []; lastError = undefined;
        }
      }
      store.commit(key, batch, cursor, failed, lastError);
      checked = cursor; batch = []; lastError = undefined;
    } finally {
      signal.removeEventListener("abort", onAbort);
      await native.close();
    }
  }
  if (!configDone) {
    const config = await configurationAddresses(session, signal);
    store.commitConfiguration(key, config.items, config.failed);
    configFailed = config.failed;
  }
  signal.throwIfAborted();
  store.finish(key, failed || configFailed ? "partial" : "complete");
}

function isArtifactId(id: string): id is `sha256:${string}` { return /^sha256:[0-9a-f]{64}$/.test(id); }
function diagnostic(fn: SourceUnitFunction, error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return `${fn.displayName}: ${message}`.slice(0, 500);
}

async function configurationAddresses(session: HeadlessProjectSession, signal: AbortSignal) {
  const roots = await session.files.roots(), seen = new Set<string>();
  const pending = roots.map(root => session.files.rootContainerId(root.rootId));
  const items: ConfigurationAddress[] = [];
  let failed = 0;
  for (const containerId of pending) {
    signal.throwIfAborted();
    if (seen.has(containerId)) continue;
    seen.add(containerId);
    let cursor: string | undefined;
    try {
      do {
        const page = await session.files.list({ containerId, recursive: true, limit: 500, ...(cursor === undefined ? {} : { cursor }) });
        for (const file of page.items) {
          signal.throwIfAborted();
          if (file.childContainerId) pending.push(file.childContainerId);
          if (!file.readable || !/(?:grs|service|network|endpoint|route|config)[^/]*\.json$/i.test(file.name)) continue;
          try {
            const { bytes, contentHash } = await session.files.read(file.fileId, 1024 * 1024);
            const todo: { value: unknown; pointer: string }[] = [{ value: JSON.parse(bytes.toString("utf8")), pointer: "" }];
            for (const { value, pointer } of todo) {
              if (typeof value === "string" && /^https?:\/\/\S+$/i.test(value)) {
                let url: URL;
                try { url = new URL(value); } catch { continue; }
                if (!url.host) continue;
                const id = createHash("sha256").update(JSON.stringify([file.fileId, pointer])).digest("hex");
                items.push({ id, kind: "configuration", address: value, fileId: file.fileId, path: file.path, pointer, contentHash });
              } else if (value !== null && typeof value === "object") {
                for (const [key, child] of Object.entries(value)) {
                  todo.push({ value: child, pointer: `${pointer}/${key.replaceAll("~", "~0").replaceAll("/", "~1")}` });
                }
              }
            }
          } catch { failed++; }
        }
        cursor = page.nextCursor ?? undefined;
      } while (cursor !== undefined);
    } catch (error) { signal.throwIfAborted(); failed++; }
  }
  return { items, failed };
}
