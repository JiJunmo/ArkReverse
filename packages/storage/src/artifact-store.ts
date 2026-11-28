import { createHash, randomUUID } from "node:crypto";
import { constants as fsConstants, createReadStream, createWriteStream } from "node:fs";
import { chmod, copyFile, link, mkdir, open, rm, stat, unlink } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import { Transform } from "node:stream";
import { StorageError } from "./errors.js";
import type { ArtifactRef, Sha256Hash } from "./model.js";
import { syncDirectory } from "./atomic-file.js";

const SHA256_PATTERN = /^sha256:([0-9a-f]{64})$/;

export class ArtifactStore {
  readonly objectsRoot: string;
  readonly temporaryRoot: string;

  constructor(readonly projectRoot: string, private readonly readOnly = false) {
    this.objectsRoot = join(resolve(projectRoot), "objects", "sha256");
    this.temporaryRoot = join(resolve(projectRoot), "tmp", "objects");
  }

  async initialize(): Promise<void> {
    if (this.readOnly) return;
    await mkdir(this.objectsRoot, { recursive: true, mode: 0o700 });
    await mkdir(this.temporaryRoot, { recursive: true, mode: 0o700 });
  }

  async putFile(sourcePath: string): Promise<ArtifactRef> {
    this.assertWritable();
    await this.initialize();
    const temporary = join(this.temporaryRoot, `${randomUUID()}.partial`);
    const digest = createHash("sha256");
    let byteSize = 0;
    const observer = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        digest.update(chunk);
        byteSize += chunk.length;
        callback(null, chunk);
      },
    });
    try {
      await pipeline(
        createReadStream(sourcePath),
        observer,
        createWriteStream(temporary, { flags: "wx", mode: 0o600 }),
      );
      await syncFile(temporary);
      const objectHash = asSha256Hash(digest.digest("hex"));
      await this.publishTemporary(temporary, objectHash, byteSize);
      return { artifactId: objectHash, objectHash, byteSize };
    } catch (error) {
      await rm(temporary, { force: true });
      throw error;
    }
  }

  async putBytes(contents: Uint8Array): Promise<ArtifactRef> {
    this.assertWritable();
    await this.initialize();
    const temporary = join(this.temporaryRoot, `${randomUUID()}.partial`);
    const file = await open(temporary, "wx", 0o600);
    try {
      await file.writeFile(contents);
      await file.sync();
    } finally {
      await file.close();
    }
    const hex = createHash("sha256").update(contents).digest("hex");
    const objectHash = asSha256Hash(hex);
    try {
      await this.publishTemporary(temporary, objectHash, contents.byteLength);
      return { artifactId: objectHash, objectHash, byteSize: contents.byteLength };
    } catch (error) {
      await rm(temporary, { force: true });
      throw error;
    }
  }

  objectPath(hash: Sha256Hash): string {
    const hex = parseSha256Hash(hash);
    const candidate = resolve(this.objectsRoot, hex.slice(0, 2), hex);
    const root = `${resolve(this.objectsRoot)}${sep}`;
    if (!candidate.startsWith(root)) throw new StorageError("OBJECT_PATH_INVALID", `Invalid object hash: ${hash}`);
    return candidate;
  }

  async verify(ref: ArtifactRef): Promise<void> {
    const path = this.objectPath(ref.objectHash);
    const details = await stat(path).catch((error: unknown) => {
      throw new StorageError("OBJECT_MISSING", `Object is missing: ${ref.objectHash}`, { cause: error });
    });
    if (!details.isFile() || details.size !== ref.byteSize) {
      throw new StorageError("OBJECT_SIZE_MISMATCH", `Object size does not match: ${ref.objectHash}`);
    }
    const actual = await hashFile(path);
    if (actual !== ref.objectHash) {
      throw new StorageError("OBJECT_HASH_MISMATCH", `Object hash does not match: ${ref.objectHash}`);
    }
  }

  async export(ref: ArtifactRef, destination: string, overwrite = false): Promise<void> {
    await this.verify(ref);
    const output = resolve(destination);
    await mkdir(dirname(output), { recursive: true, mode: 0o700 });
    const temporary = join(dirname(output), `.${basename(output)}.${randomUUID()}.partial`);
    try {
      await copyFile(this.objectPath(ref.objectHash), temporary);
      await syncFile(temporary);
      if (!overwrite) {
        await linkOrCopyExclusive(temporary, output).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "EEXIST") {
            throw new StorageError("EXPORT_EXISTS", `Export destination already exists: ${output}`);
          }
          throw error;
        });
        await unlink(temporary);
      } else {
        const { rename } = await import("node:fs/promises");
        await rename(temporary, output);
      }
      await syncDirectory(dirname(output));
    } finally {
      await rm(temporary, { force: true });
    }
  }

  private async publishTemporary(temporary: string, hash: Sha256Hash, byteSize: number): Promise<void> {
    const destination = this.objectPath(hash);
    await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
    try {
      await linkOrCopyExclusive(temporary, destination);
      if (process.platform !== "win32") await chmod(destination, 0o400);
      await syncDirectory(dirname(destination));
    } catch (error) {
      if (!(error instanceof Error) || !("code" in error) || error.code !== "EEXIST") throw error;
      const existing = { artifactId: hash, objectHash: hash, byteSize } as const;
      await this.verify(existing);
    } finally {
      await rm(temporary, { force: true });
    }
  }

  private assertWritable(): void {
    if (this.readOnly) throw new StorageError("PROJECT_READ_ONLY", "Artifact store is read-only");
  }
}

export function asSha256Hash(hex: string): Sha256Hash {
  if (!/^[0-9a-f]{64}$/.test(hex)) throw new StorageError("OBJECT_HASH_INVALID", `Invalid SHA-256 digest: ${hex}`);
  return `sha256:${hex}`;
}

export function parseSha256Hash(hash: string): string {
  const match = SHA256_PATTERN.exec(hash);
  if (match?.[1] === undefined) throw new StorageError("OBJECT_HASH_INVALID", `Invalid SHA-256 object hash: ${hash}`);
  return match[1];
}

async function hashFile(path: string): Promise<Sha256Hash> {
  const digest = createHash("sha256");
  for await (const chunk of createReadStream(path)) digest.update(chunk as Buffer);
  return asSha256Hash(digest.digest("hex"));
}

async function syncFile(path: string): Promise<void> {
  const file = await open(path, process.platform === "win32" ? "r+" : "r");
  try {
    await file.sync();
  } finally {
    await file.close();
  }
}

async function linkOrCopyExclusive(source: string, destination: string): Promise<void> {
  try {
    await link(source, destination);
  } catch (error) {
    if (
      process.platform === "win32" &&
      error instanceof Error &&
      "code" in error &&
      (error.code === "EPERM" || error.code === "EXDEV" || error.code === "EACCES")
    ) {
      await copyFile(source, destination, fsConstants.COPYFILE_EXCL);
      return;
    }
    throw error;
  }
}
