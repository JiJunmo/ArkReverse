import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

const desktopRoot = fileURLToPath(new URL("../", import.meta.url));
const defaultSource = join(desktopRoot, "assets", "ArkReverse.png");
const defaultTarget = join(desktopRoot, "assets", "ArkReverse.ico");
const run = promisify(execFile);

const sizes = [16, 24, 32, 48, 64, 128, 256];

export async function buildWindowsIcon(source = defaultSource, target = defaultTarget) {
  if (process.platform !== "win32") {
    return target;
  }
  const stage = await mkdtemp(join(tmpdir(), "arkreverse-win-icon-"));
  try {
    const script = [
      "Add-Type -AssemblyName System.Drawing",
      `$src = [System.Drawing.Image]::FromFile('${escapePs(source)}')`,
      "try {",
      ...sizes.map((size) => [
        `$bmp = New-Object System.Drawing.Bitmap(${size}, ${size})`,
        "$g = [System.Drawing.Graphics]::FromImage($bmp)",
        "$g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic",
        "$g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality",
        "$g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality",
        `$g.DrawImage($src, 0, 0, ${size}, ${size})`,
        "$g.Dispose()",
        `$bmp.Save('${escapePs(join(stage, `${size}.png`))}', [System.Drawing.Imaging.ImageFormat]::Png)`,
        "$bmp.Dispose()",
      ].join("; ")),
      "} finally { $src.Dispose() }",
    ].join("; ");
    await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script]);

    const images = await Promise.all(
      sizes.map(async (size) => ({ size, data: await readFile(join(stage, `${size}.png`)) })),
    );
    const header = Buffer.alloc(6);
    header.writeUInt16LE(0, 0);
    header.writeUInt16LE(1, 2);
    header.writeUInt16LE(images.length, 4);

    let offset = 6 + images.length * 16;
    const entries = images.map(({ size, data }) => {
      const entry = Buffer.alloc(16);
      entry.writeUInt8(size >= 256 ? 0 : size, 0);
      entry.writeUInt8(size >= 256 ? 0 : size, 1);
      entry.writeUInt8(0, 2);
      entry.writeUInt8(0, 3);
      entry.writeUInt16LE(1, 4);
      entry.writeUInt16LE(32, 6);
      entry.writeUInt32LE(data.length, 8);
      entry.writeUInt32LE(offset, 12);
      offset += data.length;
      return entry;
    });

    await writeFile(target, Buffer.concat([header, ...entries, ...images.map((item) => item.data)]));
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
  return target;
}

function escapePs(value) {
  return value.replaceAll("'", "''");
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const target = await buildWindowsIcon(process.argv[2] ?? defaultSource, process.argv[3] ?? defaultTarget);
  process.stdout.write(`ArkReverse Windows icon: ${target}\n`);
}
