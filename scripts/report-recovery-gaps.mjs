import { HeadlessProjectSession, recoveryGapReport } from "../packages/application/dist/src/index.js";

const args = process.argv.slice(2);
const options = new Map();
for (let index = 0; index < args.length; index += 2) {
  if (!["--project", "--max-units", "--worker"].includes(args[index]) || args[index + 1] === undefined)
    throw new Error("usage: report-recovery-gaps.mjs --project PATH [--max-units 50] [--worker PATH]");
  options.set(args[index], args[index + 1]);
}
if (!options.has("--project")) throw new Error("--project is required");
const maximum = Number(options.get("--max-units") ?? 50);
if (!Number.isSafeInteger(maximum) || maximum < 1 || maximum > 500) throw new Error("--max-units must be 1..500");
const session = await HeadlessProjectSession.open(options.get("--project"), { readOnly: true,
  ...(options.has("--worker") ? { workerPath: options.get("--worker") } : {}) });
try {
  const units = [...session.sourceUnits()].sort((a,b) => a.logicalPath.localeCompare(b.logicalPath));
  const views = [];
  for (const unit of units.slice(0, maximum)) views.push((await session.getSource({ sourceUnitKey: unit.sourceUnitKey })).view);
  process.stdout.write(`${JSON.stringify({ ...recoveryGapReport(views, units.length),
    sample: { selection: "logicalPath ascending, first N", maximumUnits: maximum,
      sourceUnits: views.map(view => ({ sourceUnitKey: view.identity.sourceUnitKey, logicalPath: view.logicalPath, sourceId: view.sourceId })) },
    recoveryEvidence: session.recoveryEvidence() }, null, 2)}\n`);
} finally { await session.close(); }
