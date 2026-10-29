#!/usr/bin/env node
import { mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { IndexService } from "../packages/indexer/dist/src/index.js";
import { indexRawShardSet } from "../packages/application/dist/src/index.js";

const argumentsList = process.argv.slice(2);
const resume = argumentsList.includes("--resume");
const positional = argumentsList.filter((item) => item !== "--resume");
const manifest = positional[0];
let databasePath = positional[1];
if (manifest === undefined) {
  process.stderr.write("Usage: node scripts/index-raw-shards.mjs <raw-manifest.json> [index.sqlite] [--resume]\n");
  process.exit(2);
}
let temporary;
if (databasePath === undefined) {
  temporary = await mkdtemp(join(tmpdir(), "arkreverse-index-validation-"));
  databasePath = join(temporary, "index.sqlite");
}
const index = await IndexService.open(resolve(databasePath), { projectId: "raw-index-command" });
const startedAt = performance.now();
try {
  const lastReported = new Map();
  const summary = await indexRawShardSet(index, resolve(manifest), (event) => {
    const previous = lastReported.get(event.stage) ?? 0;
    if (event.completed !== previous && (event.completed === event.total || event.completed - previous >= 10_000)) {
      process.stderr.write(`index ${event.stage}: ${event.completed}/${event.total ?? "?"}\n`);
      lastReported.set(event.stage, event.completed);
    }
  }, { resume });
  process.stdout.write(`${JSON.stringify({ databasePath: resolve(databasePath), elapsedMs: Math.round(performance.now() - startedAt),
    summary, counts: index.counts() }, null, 2)}\n`);
} finally {
  index.close();
  if (temporary !== undefined) await rm(temporary, { recursive: true, force: true });
}
