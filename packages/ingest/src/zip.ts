import { inflateRawSync } from "node:zlib";
import { lstat, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";

const EOCD = 0x06054b50;
const CENTRAL_HEADER = 0x02014b50;
const LOCAL_HEADER = 0x04034b50;
const MAX_EOCD_SEARCH = 65_557;

export interface ArchiveLimits {
  readonly maxArchiveBytes: number;
  readonly maxEntries: number;
  readonly maxEntryBytes: number;
  readonly maxTotalBytes: number;
  readonly maxCompressionRatio: number;
}

export const DEFAULT_ARCHIVE_LIMITS: ArchiveLimits = {
  maxArchiveBytes: 2 * 1024 * 1024 * 1024,
  maxEntries: 20_000,
  maxEntryBytes: 512 * 1024 * 1024,
  maxTotalBytes: 2 * 1024 * 1024 * 1024,
  maxCompressionRatio: 1_000,
};

export interface ZipEntry {
  readonly index: number;
  readonly name: string;
  readonly safePath: string;
  readonly compressionMethod: number;
  readonly compressedSize: number;
  readonly uncompressedSize: number;
  readonly crc32: number;
  readonly localHeaderOffset: number;
  readonly directory: boolean;
  readonly symbolicLink: boolean;
  readonly encrypted: boolean;
}

export class ArchiveError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "ArchiveError";
  }
}

export class ZipArchive {
  readonly entries: readonly ZipEntry[];

  private constructor(private readonly bytes: Buffer, entries: readonly ZipEntry[]) {
    this.entries = entries;
  }

  static open(bytes: Buffer, limits: ArchiveLimits = DEFAULT_ARCHIVE_LIMITS): ZipArchive {
    if (bytes.length > limits.maxArchiveBytes) {
      throw new ArchiveError("ARCHIVE_FILE_SIZE_LIMIT", `Archive exceeds file size limit ${limits.maxArchiveBytes}`);
    }
    if (bytes.length < 22) throw new ArchiveError("ARCHIVE_INVALID", "ZIP end record is missing");
    const searchStart = Math.max(0, bytes.length - MAX_EOCD_SEARCH);
    let eocdOffset = -1;
    for (let offset = bytes.length - 22; offset >= searchStart; offset -= 1) {
      if (
        bytes.readUInt32LE(offset) === EOCD &&
        offset + 22 <= bytes.length &&
        bytes.readUInt16LE(offset + 20) === bytes.length - offset - 22
      ) {
        eocdOffset = offset;
        break;
      }
    }
    if (eocdOffset < 0) throw new ArchiveError("ARCHIVE_INVALID", "ZIP end record is missing");

    const disk = bytes.readUInt16LE(eocdOffset + 4);
    const centralDisk = bytes.readUInt16LE(eocdOffset + 6);
    const diskEntries = bytes.readUInt16LE(eocdOffset + 8);
    const entryCount = bytes.readUInt16LE(eocdOffset + 10);
    const centralSize = bytes.readUInt32LE(eocdOffset + 12);
    const centralOffset = bytes.readUInt32LE(eocdOffset + 16);
    if (disk !== 0 || centralDisk !== 0 || diskEntries !== entryCount) {
      throw new ArchiveError("ARCHIVE_MULTIDISK_UNSUPPORTED", "Multi-disk ZIP archives are unsupported");
    }
    if (entryCount === 0xffff || centralSize === 0xffffffff || centralOffset === 0xffffffff) {
      throw new ArchiveError("ARCHIVE_ZIP64_UNSUPPORTED", "ZIP64 archives are not supported yet");
    }
    if (entryCount > limits.maxEntries) {
      throw new ArchiveError("ARCHIVE_ENTRY_LIMIT", `Archive has ${entryCount} entries; limit is ${limits.maxEntries}`);
    }
    if (centralOffset + centralSize > eocdOffset) {
      throw new ArchiveError("ARCHIVE_INVALID", "ZIP central directory is outside the file");
    }

    const entries: ZipEntry[] = [];
    let totalSize = 0;
    let offset = centralOffset;
    for (let index = 0; index < entryCount; index += 1) {
      ensureRange(bytes, offset, 46, "central directory header");
      if (bytes.readUInt32LE(offset) !== CENTRAL_HEADER) {
        throw new ArchiveError("ARCHIVE_INVALID", `Invalid central directory entry ${index}`);
      }
      const versionMadeBy = bytes.readUInt16LE(offset + 4);
      const flags = bytes.readUInt16LE(offset + 8);
      const compressionMethod = bytes.readUInt16LE(offset + 10);
      const crc = bytes.readUInt32LE(offset + 16);
      const compressedSize = bytes.readUInt32LE(offset + 20);
      const uncompressedSize = bytes.readUInt32LE(offset + 24);
      const nameLength = bytes.readUInt16LE(offset + 28);
      const extraLength = bytes.readUInt16LE(offset + 30);
      const commentLength = bytes.readUInt16LE(offset + 32);
      const externalAttributes = bytes.readUInt32LE(offset + 38);
      const localHeaderOffset = bytes.readUInt32LE(offset + 42);
      ensureRange(bytes, offset + 46, nameLength + extraLength + commentLength, "central directory entry");
      const name = bytes.subarray(offset + 46, offset + 46 + nameLength).toString("utf8");
      const safePath = validateEntryPath(name);
      const directory = name.endsWith("/") || name.endsWith("\\");
      const unixMode = versionMadeBy >>> 8 === 3 ? externalAttributes >>> 16 : 0;
      const symbolicLink = (unixMode & 0o170000) === 0o120000;
      if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff || localHeaderOffset === 0xffffffff) {
        throw new ArchiveError("ARCHIVE_ZIP64_UNSUPPORTED", `ZIP64 entry is unsupported: ${name}`);
      }
      if (uncompressedSize > limits.maxEntryBytes) {
        throw new ArchiveError("ARCHIVE_ENTRY_SIZE_LIMIT", `Entry exceeds size limit: ${name}`);
      }
      if (compressedSize === 0 && uncompressedSize > 0) {
        throw new ArchiveError("ARCHIVE_RATIO_LIMIT", `Entry has an invalid compression ratio: ${name}`);
      }
      if (compressedSize > 0 && uncompressedSize / compressedSize > limits.maxCompressionRatio) {
        throw new ArchiveError("ARCHIVE_RATIO_LIMIT", `Entry exceeds compression ratio limit: ${name}`);
      }
      totalSize += uncompressedSize;
      if (totalSize > limits.maxTotalBytes) {
        throw new ArchiveError("ARCHIVE_TOTAL_SIZE_LIMIT", "Archive exceeds total uncompressed size limit");
      }
      entries.push({
        index,
        name,
        safePath,
        compressionMethod,
        compressedSize,
        uncompressedSize,
        crc32: crc,
        localHeaderOffset,
        directory,
        symbolicLink,
        encrypted: (flags & 1) !== 0,
      });
      offset += 46 + nameLength + extraLength + commentLength;
    }
    if (offset !== centralOffset + centralSize) {
      throw new ArchiveError("ARCHIVE_INVALID", "ZIP central directory size does not match its entries");
    }
    return new ZipArchive(bytes, entries);
  }

  read(entry: ZipEntry): Buffer {
    if (entry.directory) return Buffer.alloc(0);
    if (entry.symbolicLink) throw new ArchiveError("ARCHIVE_SYMLINK", `Symbolic link is rejected: ${entry.name}`);
    if (entry.encrypted) throw new ArchiveError("ARCHIVE_ENCRYPTED", `Encrypted entry is unsupported: ${entry.name}`);
    const offset = entry.localHeaderOffset;
    ensureRange(this.bytes, offset, 30, "local file header");
    if (this.bytes.readUInt32LE(offset) !== LOCAL_HEADER) {
      throw new ArchiveError("ARCHIVE_INVALID", `Invalid local header: ${entry.name}`);
    }
    const nameLength = this.bytes.readUInt16LE(offset + 26);
    const extraLength = this.bytes.readUInt16LE(offset + 28);
    const dataOffset = offset + 30 + nameLength + extraLength;
    ensureRange(this.bytes, dataOffset, entry.compressedSize, `entry data for ${entry.name}`);
    const compressed = this.bytes.subarray(dataOffset, dataOffset + entry.compressedSize);
    let result: Buffer;
    if (entry.compressionMethod === 0) result = Buffer.from(compressed);
    else if (entry.compressionMethod === 8) {
      result = inflateRawSync(compressed, { maxOutputLength: Math.max(1, entry.uncompressedSize) });
    } else {
      throw new ArchiveError("ARCHIVE_COMPRESSION_UNSUPPORTED", `Compression method ${entry.compressionMethod} is unsupported: ${entry.name}`);
    }
    if (result.length !== entry.uncompressedSize || crc32(result) !== entry.crc32) {
      throw new ArchiveError("ARCHIVE_INTEGRITY", `Size or CRC check failed: ${entry.name}`);
    }
    return result;
  }

  async extract(destination: string): Promise<void> {
    const finalPath = resolve(destination);
    try {
      await lstat(finalPath);
      throw new ArchiveError("ARCHIVE_DESTINATION_EXISTS", `Extraction destination already exists: ${finalPath}`);
    } catch (error) {
      if (error instanceof ArchiveError) throw error;
      if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error;
    }
    const temporaryPath = join(dirname(finalPath), `.${basename(finalPath)}.arkreverse-${randomUUID()}`);
    await mkdir(temporaryPath, { recursive: false, mode: 0o700 });
    try {
      for (const entry of this.entries) {
        if (entry.symbolicLink) throw new ArchiveError("ARCHIVE_SYMLINK", `Symbolic link is rejected: ${entry.name}`);
        const output = join(temporaryPath, ...entry.safePath.split("/"));
        if (entry.directory) await mkdir(output, { recursive: true, mode: 0o700 });
        else {
          await mkdir(dirname(output), { recursive: true, mode: 0o700 });
          await writeFile(output, this.read(entry), { flag: "wx", mode: 0o600 });
        }
      }
      await rename(temporaryPath, finalPath);
    } catch (error) {
      await rm(temporaryPath, { recursive: true, force: true });
      throw error;
    }
  }
}

function validateEntryPath(name: string): string {
  if (name.length === 0 || name.includes("\0")) {
    throw new ArchiveError("ARCHIVE_UNSAFE_PATH", "Archive entry has an empty or NUL-containing path");
  }
  const portable = name.replaceAll("\\", "/");
  if (portable.startsWith("/") || /^[A-Za-z]:/.test(portable)) {
    throw new ArchiveError("ARCHIVE_UNSAFE_PATH", `Absolute archive path is rejected: ${name}`);
  }
  const segments = portable.split("/").filter((segment) => segment.length > 0 && segment !== ".");
  if (segments.length === 0 || segments.some((segment) => segment === "..")) {
    throw new ArchiveError("ARCHIVE_UNSAFE_PATH", `Traversal archive path is rejected: ${name}`);
  }
  return segments.join("/");
}

function ensureRange(bytes: Buffer, offset: number, length: number, label: string): void {
  if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length < 0 || offset + length > bytes.length) {
    throw new ArchiveError("ARCHIVE_TRUNCATED", `Truncated ${label}`);
  }
}

const CRC_TABLE = Array.from({ length: 256 }, (_, index) => {
  let value = index;
  for (let bit = 0; bit < 8; bit += 1) value = (value & 1) !== 0 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  return value >>> 0;
});

export function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = (CRC_TABLE[(crc ^ byte) & 0xff] ?? 0) ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}
