#!/usr/bin/env node
import { createHash } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import { dirname, relative, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { decodeSourceMappingPack } from "../packages/indexer/dist/src/index.js";

const [databaseArgument] = process.argv.slice(2);
if (databaseArgument === undefined || process.argv.length !== 3) {
  process.stderr.write("Usage: node scripts/validate-source-mapping-packs.mjs <index.sqlite>\n");
  process.exit(2);
}
const databasePath = resolve(databaseArgument); const root = dirname(databasePath);
const database = new DatabaseSync(databasePath); database.exec("PRAGMA query_only=ON; PRAGMA foreign_keys=ON");
const rows = database.prepare(`SELECT p.run_key AS runKey,p.printed_key AS printedKey,p.pack_path AS packPath,
  p.pack_sha256 AS packSha256,p.compressed_byte_size AS compressedByteSize,
  p.uncompressed_byte_size AS uncompressedByteSize,p.origin_set_count AS originSetCount,
  p.generated_range_count AS generatedRangeCount,p.range_origin_relation_count AS relationCount
  FROM source_mapping_packs p JOIN analysis_runs a ON a.run_key=p.run_key AND a.status='complete'
  ORDER BY p.run_key,p.printed_key`).all();
const functionCount = database.prepare(`SELECT count(*) AS value FROM source_mapping_functions
  WHERE run_key=? AND printed_key=?`);
let compressedBytes = 0; let uncompressedBytes = 0; let origins = 0; let ranges = 0; let relations = 0;
for (let position = 0; position < rows.length; position++) {
  const row = rows[position]; const path = contained(root, String(row.packPath)); const info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink() || info.size !== Number(row.compressedByteSize))
    throw new Error(`Invalid mapping pack file: ${row.packPath}`);
  const bytes = await readFile(path); const hash = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
  if (hash !== row.packSha256) throw new Error(`Mapping pack hash differs: ${row.packPath}`);
  const decoded = decodeSourceMappingPack(bytes);
  const decodedRelations = decoded.ranges.reduce((sum, range) => sum + range.originIndexes.length, 0);
  const decodedFunctions = new Set(decoded.ranges.map((range) => range.functionKey)).size;
  const indexedFunctions = Number(functionCount.get(row.runKey, row.printedKey).value);
  if (decoded.origins.length !== Number(row.originSetCount) || decoded.ranges.length !== Number(row.generatedRangeCount) ||
      decodedRelations !== Number(row.relationCount) || decodedFunctions > indexedFunctions)
    throw new Error(`Mapping pack catalog differs: ${row.packPath}`);
  compressedBytes += bytes.length; uncompressedBytes += Number(row.uncompressedByteSize);
  origins += decoded.origins.length; ranges += decoded.ranges.length; relations += decodedRelations;
  if ((position + 1) % 500 === 0 || position + 1 === rows.length)
    process.stderr.write(`validate source mapping packs: ${position + 1}/${rows.length}\n`);
}
database.close();
process.stdout.write(`${JSON.stringify({ databasePath: relative(process.cwd(), databasePath), packs: rows.length,
  compressedBytes, uncompressedBytes, originSets: origins, generatedRanges: ranges,
  rangeOriginRelations: relations, status: "passed" }, null, 2)}\n`);

function contained(base, child) {
  const target = resolve(base, child); const rel = relative(base, target);
  if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`)) throw new Error(`Path escapes database directory: ${child}`);
  return target;
}
