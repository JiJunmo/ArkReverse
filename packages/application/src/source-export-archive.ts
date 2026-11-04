import { createReadStream, createWriteStream } from "node:fs";
import { lstat, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGzip } from "node:zlib";

/** Streaming POSIX tar+gzip, including PAX paths. No shell, native archive executable or full-file buffering. */
export async function archiveSourceExport(directory: string, destination: string, signal?: AbortSignal): Promise<void> {
  const header = (name: string, size: number, kind = "0") => {
    const bytes = Buffer.alloc(512);
    bytes.write(name, 0, 100, "utf8"); bytes.write("0000600\0", 100); bytes.write("0000000\0", 108);
    bytes.write("0000000\0", 116); bytes.write(`${size.toString(8).padStart(11, "0")}\0`, 124);
    bytes.write("00000000000\0", 136); bytes.fill(32, 148, 156); bytes.write(kind, 156);
    bytes.write("ustar\0", 257); bytes.write("00", 263);
    const checksum = bytes.reduce((sum, byte) => sum + byte, 0);
    bytes.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148); return bytes;
  };
  const padding = (size: number) => Buffer.alloc((512 - size % 512) % 512);
  let ordinal = 0;
  async function* walk(relative = ""): AsyncGenerator<Buffer> {
    for (const entry of (await readdir(join(directory, relative), { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      signal?.throwIfAborted(); const name = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) throw new Error("Export archive refuses symbolic links");
      if (entry.isDirectory()) { yield* walk(name); continue; }
      if (!entry.isFile()) throw new Error("Export archive requires regular files");
      const path = join(directory, name), info = await lstat(path);
      if (!info.isFile() || info.isSymbolicLink()) throw new Error("Export file changed during archive");
      const payload = `path=${name}\n`; let length = Buffer.byteLength(payload) + 2;
      while (Buffer.byteLength(`${length} ${payload}`) !== length) length = Buffer.byteLength(`${length} ${payload}`);
      const pax = Buffer.from(`${length} ${payload}`);
      yield header(`PaxHeaders/${ordinal}`, pax.length, "x"); yield pax; yield padding(pax.length);
      yield header(`entry-${ordinal++}`, info.size);
      let read = 0;
      for await (const chunk of createReadStream(path, signal === undefined ? {} : { signal })) {
        read += chunk.length; if (read > info.size) throw new Error("Export file grew during archive"); yield chunk;
      }
      if (read !== info.size) throw new Error("Export file shrank during archive");
      yield padding(info.size);
    }
  }
  async function* chunks() { yield* walk(); yield Buffer.alloc(1024); }
  try {
    await pipeline(Readable.from(chunks()), createGzip(), createWriteStream(destination, { flags: "wx", mode: 0o600 }),
      signal === undefined ? {} : { signal });
  } catch (error) { await rm(destination, { force: true }); throw error; }
}
