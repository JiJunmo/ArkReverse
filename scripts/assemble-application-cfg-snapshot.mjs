import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, relative, resolve, sep } from "node:path";
import { assembleApplicationBytecodeCfgSnapshot } from "../packages/abckit/dist/src/index.js";

const options = parseArgs(process.argv.slice(2));
const output = resolve(options.output);
const outputRoot = dirname(output);
const inputs = [];
for (const item of options.artifacts) {
  const rawDirectory = resolve(item.rawDirectory);
  const cfgDirectory = resolve(item.cfgDirectory);
  inputs.push({ occurrencePath: item.occurrencePath,
    rawDirectory: containedRelative(outputRoot, rawDirectory),
    cfgDirectory: containedRelative(outputRoot, cfgDirectory),
    raw: JSON.parse(await readFile(resolve(rawDirectory, "manifest.json"), "utf8")),
    cfg: JSON.parse(await readFile(resolve(cfgDirectory, "manifest.json"), "utf8")) });
}
const snapshot = assembleApplicationBytecodeCfgSnapshot(
  { artifactId: options.packageId, size: options.packageSize, kind: options.packageKind }, inputs);
await mkdir(outputRoot, { recursive: true, mode: 0o700 });
await writeFile(output, `${JSON.stringify(snapshot, null, 2)}\n`, { flag: "wx", mode: 0o600 });
process.stdout.write(`${JSON.stringify({ output, snapshotId: snapshot.snapshotId,
  status: snapshot.status, coverage: snapshot.coverage }, null, 2)}\n`);

function parseArgs(args) {
  let output; let packageId; let packageSize; let packageKind; const artifacts = [];
  for (let index = 0; index < args.length; index += 1) {
    const value = args[index];
    if (value === "--output") output = required(args[++index], value);
    else if (value === "--package-id") packageId = required(args[++index], value);
    else if (value === "--package-size") packageSize = required(args[++index], value);
    else if (value === "--package-kind") packageKind = required(args[++index], value);
    else if (value === "--abc") artifacts.push({ occurrencePath: required(args[++index], value),
      rawDirectory: required(args[++index], value), cfgDirectory: required(args[++index], value) });
    else throw new Error(`Unknown argument ${value}`);
  }
  if (output === undefined || packageId === undefined || packageSize === undefined || packageKind === undefined ||
      artifacts.length === 0) throw new Error("usage: node scripts/assemble-application-cfg-snapshot.mjs --package-id sha256:... --package-size N --package-kind hap --output <manifest.json> --abc <path> <raw-dir> <cfg-dir> [...]");
  if (!["hap", "app", "hsp", "zip", "directory"].includes(packageKind)) throw new Error("Invalid package kind");
  return { output, packageId, packageSize, packageKind, artifacts };
}

function required(value, option) { if (value === undefined) throw new Error(`${option} requires a value`); return value; }
function containedRelative(root, path) {
  const result = relative(root, path);
  if (result === "" || result === ".." || result.startsWith(`..${sep}`)) {
    throw new Error(`Shard directory must be below application snapshot root: ${path}`);
  }
  return result.split(sep).join("/");
}
