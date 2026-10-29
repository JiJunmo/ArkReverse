import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

const desktopRoot = fileURLToPath(new URL("../", import.meta.url));
const defaultSource = join(desktopRoot, "assets", "ArkReverse.png");
const defaultTarget = join(desktopRoot, "assets", "ArkReverse.icns");
const run = promisify(execFile);

const representations = [
  ["icp4", 16],
  ["icp5", 32],
  ["icp6", 64],
  ["ic07", 128],
  ["ic08", 256],
  ["ic09", 512],
  ["ic10", 1024],
  ["ic11", 32],
  ["ic12", 64],
  ["ic13", 256],
  ["ic14", 512],
];

export async function buildMacOSIcon(source = defaultSource, target = defaultTarget) {
  const stage = await mkdtemp(join(tmpdir(), "arkreverse-icon-"));
  try {
    const images = new Map();
    for (const size of new Set(representations.map(([, value]) => value))) {
      const output = join(stage, `${size}.png`);
      await run("sips", ["-z", String(size), String(size), source, "--out", output]);
      images.set(size, await readFile(output));
    }
    const chunks = representations.map(([type, size]) => iconChunk(type, images.get(size)));
    const length = 8 + chunks.reduce((total, chunk) => total + chunk.length, 0);
    const header = Buffer.alloc(8);
    header.write("icns", 0, "ascii");
    header.writeUInt32BE(length, 4);
    await writeFile(target, Buffer.concat([header, ...chunks], length));
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
  return target;
}

function iconChunk(type, image) {
  if (image === undefined) throw new Error(`Missing PNG representation for ${type}`);
  const chunk = Buffer.alloc(8 + image.length);
  chunk.write(type, 0, "ascii");
  chunk.writeUInt32BE(chunk.length, 4);
  image.copy(chunk, 8);
  return chunk;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const target = await buildMacOSIcon(process.argv[2] ?? defaultSource, process.argv[3] ?? defaultTarget);
  process.stdout.write(`ArkReverse macOS icon: ${target}\n`);
}
