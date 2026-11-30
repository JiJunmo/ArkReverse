import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { inflateRawSync } from "node:zlib";
import { ArchiveError, crc32, DEFAULT_ARCHIVE_LIMITS, ZipArchive, type ZipEntry } from "./zip.js";

/** A seekable ZIP reader. Only directory metadata and the requested bounded entry enter memory. */
export class FileArchive {
  private constructor(readonly path: string, readonly entries: readonly ZipEntry[], private readonly centralOffset: number) {}

  static async open(path: string): Promise<FileArchive> {
    const linkInfo = await lstat(path);
    if (linkInfo.isSymbolicLink()) throw new ArchiveError("ARCHIVE_SYMLINK_REJECTED", "Archive path must not be a symbolic link");
    const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const info = await file.stat();
      if (!info.isFile() || info.size < 22 || info.size > DEFAULT_ARCHIVE_LIMITS.maxArchiveBytes)
        throw new ArchiveError("ARCHIVE_FILE_SIZE_LIMIT", "Invalid or oversized archive");
      const tail = Buffer.alloc(Math.min(info.size, 65_557));
      await exactRead(file, tail, info.size - tail.length);
      let position = tail.length - 22;
      for (; position >= 0; position--) if (tail.readUInt32LE(position) === 0x06054b50 &&
          position + 22 + tail.readUInt16LE(position + 20) === tail.length) break;
      if (position < 0) throw new ArchiveError("ARCHIVE_INVALID", "ZIP end record is missing");
      const size = tail.readUInt32LE(position + 12); const offset = tail.readUInt32LE(position + 16);
      if (size > 16 * 1024 * 1024 || offset + size > info.size - tail.length + position)
        throw new ArchiveError("ARCHIVE_DIRECTORY_LIMIT", "ZIP directory is oversized or outside the archive");
      const directory = Buffer.alloc(size); await exactRead(file, directory, offset);
      // Relocate the directory to buffer offset zero for the shared directory validator.
      // Entry local-header offsets remain the original physical offsets; no payload is read here.
      const end = Buffer.from(tail.subarray(position)); end.writeUInt32LE(0, 16);
      const metadata = ZipArchive.open(Buffer.concat([directory, end]));
      return new FileArchive(path, metadata.entries, offset);
    } finally { await file.close(); }
  }

  async read(entry: ZipEntry, maximumBytes: number): Promise<Buffer> {
    if (this.entries[entry.index] !== entry) throw new ArchiveError("ARCHIVE_ENTRY_INVALID", "Unknown ZIP entry");
    if (entry.directory) return Buffer.alloc(0);
    if (entry.symbolicLink || entry.encrypted) throw new ArchiveError("ARCHIVE_ENTRY_BLOCKED", "Encrypted entries and symbolic links cannot be read");
    if (entry.uncompressedSize > maximumBytes || entry.compressedSize > maximumBytes)
      throw new ArchiveError("PACKAGE_READ_LIMIT", `Entry exceeds the ${maximumBytes} byte read budget`);
    const linkInfo = await lstat(this.path);
    if (linkInfo.isSymbolicLink()) throw new ArchiveError("ARCHIVE_SYMLINK_REJECTED", "Archive path must not be a symbolic link");
    const file = await open(this.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const header = Buffer.alloc(30); await exactRead(file, header, entry.localHeaderOffset);
      if (header.readUInt32LE() !== 0x04034b50 || header.readUInt16LE(8) !== entry.compressionMethod ||
          (header.readUInt16LE(6) & 1) !== 0) throw new ArchiveError("ARCHIVE_INTEGRITY", "Local ZIP header differs from directory");
      const length = header.readUInt16LE(26); const localName = Buffer.alloc(length);
      await exactRead(file, localName, entry.localHeaderOffset + 30);
      if (localName.toString("utf8") !== entry.name) throw new ArchiveError("ARCHIVE_INTEGRITY", "Local ZIP filename differs from directory");
      const start = entry.localHeaderOffset + 30 + length + header.readUInt16LE(28);
      if (start + entry.compressedSize > this.centralOffset) throw new ArchiveError("ARCHIVE_TRUNCATED", "ZIP entry crosses its data boundary");
      const compressed = Buffer.alloc(entry.compressedSize); await exactRead(file, compressed, start);
      const bytes = entry.compressionMethod === 0 ? compressed : entry.compressionMethod === 8
        ? inflateRawSync(compressed, { maxOutputLength: Math.max(1, entry.uncompressedSize) }) : null;
      if (bytes === null) throw new ArchiveError("ARCHIVE_COMPRESSION_UNSUPPORTED", "Unsupported ZIP compression");
      if (bytes.length !== entry.uncompressedSize || crc32(bytes) !== entry.crc32)
        throw new ArchiveError("ARCHIVE_INTEGRITY", "ZIP entry size or CRC differs");
      return bytes;
    } finally { await file.close(); }
  }
}

async function exactRead(file: Awaited<ReturnType<typeof open>>, bytes: Buffer, position: number): Promise<void> {
  let read = 0;
  while (read < bytes.length) {
    const result = await file.read(bytes, read, bytes.length - read, position + read);
    if (result.bytesRead === 0) throw new ArchiveError("ARCHIVE_TRUNCATED", "Unexpected end of ZIP file");
    read += result.bytesRead;
  }
}
