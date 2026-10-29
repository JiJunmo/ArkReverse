#!/usr/bin/env node
import { mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { canonicalHash } from "../packages/sir/dist/src/index.js";
import { runApiCases, runHostCases } from "../packages/corpus/dist/src/index.js";

const update = process.argv.includes("--update");
if (!update) throw new Error("Refusing to rewrite reviewed oracle traces without --update.");
const workspace = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const manifestDirectory = resolve(workspace, "fixtures/corpus");
const names = (await readdir(manifestDirectory)).filter((name) => /^\d{2}-[a-z0-9-]+\.json$/.test(name)).sort();
if (names.length !== 12) throw new Error(`Expected 12 controlled fixtures, found ${names.length}.`);

for (const name of names) {
  const manifest = JSON.parse(await readFile(resolve(manifestDirectory, name), "utf8"));
  let traces;
  if (Array.isArray(manifest.sources)) {
    const entry = manifest.sources.find((item) => item.entry === true);
    if (entry === undefined) throw new Error(`${manifest.fixtureId} has no entry module.`);
    const moduleUrl = pathToFileURL(resolve(workspace, entry.path));
    moduleUrl.searchParams.set("corpus", canonicalHash(manifest.cases));
    const api = await import(moduleUrl.href);
    traces = runApiCases(api, manifest.cases);
  } else {
    const source = await readFile(resolve(workspace, manifest.source), "utf8");
    traces = runHostCases(source, manifest.originalExports, manifest.cases);
  }
  const unsigned = { schemaVersion: 1, kind: "corpus-expected-trace", fixtureId: manifest.fixtureId,
    profileId: manifest.profileId, cases: traces };
  const record = { ...unsigned, traceId: canonicalHash(unsigned) };
  const output = resolve(workspace, manifest.expectedTrace);
  await mkdir(dirname(output), { recursive: true, mode: 0o700 });
  await writeAtomic(output, `${JSON.stringify(record, null, 2)}\n`);
  process.stdout.write(`${manifest.fixtureId}: ${traces.length} case(s), ${record.traceId}\n`);
}

async function writeAtomic(path, text) {
  const temporary = `${path}.tmp-${process.pid}`;
  await writeFile(temporary, text, "utf8");
  await rename(temporary, path);
}
