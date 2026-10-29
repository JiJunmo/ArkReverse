#!/usr/bin/env node
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { RawFunctionShardReader } from "../packages/abckit/dist/src/index.js";
import { canonicalHash, validateRawSirShardFiles } from "../packages/sir/dist/src/index.js";

const [directoryArgument, outputArgument] = process.argv.slice(2);
if (directoryArgument === undefined || outputArgument === undefined) {
  console.error("usage: report-opaque-sir-operations.mjs <sir-shard-directory> <output.json>");
  process.exitCode = 2;
} else {
  const directory = resolve(directoryArgument);
  const output = resolve(outputArgument);
  const manifest = JSON.parse(await readFile(resolve(directory, "manifest.json"), "utf8"));
  const validationErrors = await validateRawSirShardFiles(directory, manifest);
  if (validationErrors.length > 0) throw new Error(validationErrors.join("\n"));

  const aggregates = new Map();
  const reader = new RawFunctionShardReader(directory);
  try {
    for (const descriptor of manifest.functions) {
      const bytes = await reader.read(descriptor);
      const program = JSON.parse(bytes.toString("utf8"));
      for (const fn of program.functions) {
        for (const operation of fn.operations) {
          if (operation.semanticStatus !== "opaque") continue;
          const name = operation.opcode.name;
          let aggregate = aggregates.get(name);
          if (aggregate === undefined) {
            aggregate = { opcodeName: name, occurrences: 0, functionIds: new Set(), opcodeValues: new Set(),
              ruleIds: new Set(), reasons: new Set() };
            aggregates.set(name, aggregate);
          }
          aggregate.occurrences += 1;
          aggregate.functionIds.add(fn.functionId);
          aggregate.opcodeValues.add(operation.opcode.value);
          aggregate.ruleIds.add(operation.lowering.ruleId);
          aggregate.reasons.add(operation.lowering.reason);
        }
      }
    }
  } finally {
    await reader.close();
  }

  const operations = [...aggregates.values()].map((item) => ({
    opcodeName: item.opcodeName,
    occurrences: item.occurrences,
    functions: item.functionIds.size,
    opcodeValues: [...item.opcodeValues].sort((a, b) => a - b),
    ruleIds: [...item.ruleIds].sort(compareText),
    reasons: [...item.reasons].sort(compareText),
  })).sort((a, b) => b.occurrences - a.occurrences || compareText(a.opcodeName, b.opcodeName));
  const totalOpaqueOperations = operations.reduce((sum, item) => sum + item.occurrences, 0);
  const unsigned = {
    schemaVersion: 1,
    kind: "sir-opaque-operation-report",
    sourceSnapshotId: manifest.snapshotId,
    sourceProfileId: manifest.producer.profileId,
    totalOperations: manifest.coverage.operations,
    totalOpaqueOperations,
    distinctOpaqueOpcodes: operations.length,
    operations,
  };
  const report = { ...unsigned, reportId: canonicalHash(unsigned) };
  await writeFile(output, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  console.log(JSON.stringify({ output, reportId: report.reportId, totalOperations: report.totalOperations,
    totalOpaqueOperations, distinctOpaqueOpcodes: operations.length }, null, 2));
}

function compareText(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}
