import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";

/** Hash a file without creating a Buffer the size of the file. */
export async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path, { highWaterMark: 1024 * 1024 })) {
    hash.update(chunk);
  }
  return `sha256:${hash.digest("hex")}`;
}

