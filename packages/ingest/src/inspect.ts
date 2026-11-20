import { createHash } from "node:crypto";
import { lstat, readFile, readdir, stat } from "node:fs/promises";
import { basename, extname, join, relative, resolve, sep } from "node:path";
import type {
  AnalysisSession,
  ArtifactInfo,
  ArtifactKind,
  Diagnostic,
  ModuleInfo,
  PackageInfo,
  PackageKind,
} from "./model.js";
import { DEFAULT_ARCHIVE_LIMITS, ZipArchive, type ArchiveLimits } from "./zip.js";

const BYTECODE_ENCRYPTION_METADATA_PATH = "encrypt/metadata.info";
const BYTECODE_ENCRYPTION_MAGIC = Buffer.from("HCIF");
const MAX_ENCRYPTION_METADATA_BYTES = 64 * 1024;

export interface InspectionOptions {
  readonly limits?: ArchiveLimits;
  readonly maxNestedDepth?: number;
  /**
   * Content-addressed project objects intentionally have no filename extension. The project
   * service can provide the already established container kind without weakening the archive
   * format checks performed below.
   */
  readonly packageKind?: Exclude<PackageKind, "directory">;
}

export async function inspectPackage(
  inputPath: string,
  options: InspectionOptions = {},
): Promise<AnalysisSession> {
  const absolutePath = resolve(inputPath);
  const inputMetadata = await lstat(absolutePath);
  if (inputMetadata.isSymbolicLink()) throw new Error("Input path must not be a symbolic link");
  const limits = options.limits ?? DEFAULT_ARCHIVE_LIMITS;
  const maxNestedDepth = options.maxNestedDepth ?? 2;
  const packageInfo = inputMetadata.isDirectory()
    ? await inspectDirectory(absolutePath, limits)
    : await inspectArchiveFile(absolutePath, limits, maxNestedDepth, options.packageKind);
  return {
    schemaVersion: 1,
    createdAt: new Date().toISOString(),
    package: packageInfo,
  };
}

export async function readArtifact(
  inputPath: string,
  artifact: ArtifactInfo,
  limits: ArchiveLimits = DEFAULT_ARCHIVE_LIMITS,
): Promise<Buffer> {
  const absolutePath = resolve(inputPath);
  const inputMetadata = await lstat(absolutePath);
  if (inputMetadata.isSymbolicLink()) throw new Error("Input path must not be a symbolic link");
  let content: Buffer;
  if (inputMetadata.isDirectory()) {
    if (artifact.containerChain.length !== 0) throw new Error("Directory artifact cannot have a container chain");
    const segments = validatePortablePath(artifact.entryPath);
    let current = absolutePath;
    for (const segment of segments) {
      current = join(current, segment);
      const metadata = await lstat(current);
      if (metadata.isSymbolicLink()) throw new Error(`Artifact path contains a symbolic link: ${artifact.entryPath}`);
    }
    const metadata = await stat(current);
    if (!metadata.isFile()) throw new Error(`Artifact is not a file: ${artifact.entryPath}`);
    if (metadata.size > limits.maxEntryBytes) throw new Error(`Artifact exceeds size limit: ${artifact.entryPath}`);
    content = await readFile(current);
  } else {
    let archive = ZipArchive.open(await readFile(absolutePath), limits);
    for (const containerEntry of artifact.containerChain) {
      const entry = archive.entries.find((candidate) => candidate.safePath === containerEntry && !candidate.directory);
      if (entry === undefined) throw new Error(`Nested package entry is missing: ${containerEntry}`);
      archive = ZipArchive.open(archive.read(entry), limits);
    }
    const entry = archive.entries.find((candidate) => candidate.safePath === artifact.entryPath && !candidate.directory);
    if (entry === undefined) throw new Error(`Artifact entry is missing: ${artifact.entryPath}`);
    content = archive.read(entry);
  }
  if (artifact.sha256 !== undefined && digest(content) !== artifact.sha256) {
    throw new Error(`Artifact hash changed after inspection: ${artifact.path}`);
  }
  return content;
}

async function inspectArchiveFile(
  path: string,
  limits: ArchiveLimits,
  maxNestedDepth: number,
  packageKind?: Exclude<PackageKind, "directory">,
): Promise<PackageInfo> {
  const metadata = await stat(path);
  if (metadata.size > limits.maxArchiveBytes) {
    throw new Error(`Archive exceeds file size limit ${limits.maxArchiveBytes}`);
  }
  const bytes = await readFile(path);
  const result = inspectArchiveBytes(bytes, packageKind ?? kindFromPath(path), [], limits, maxNestedDepth, 0);
  return {
    sourcePath: path,
    kind: result.kind,
    size: bytes.length,
    sha256: digest(bytes),
    entryCount: result.entryCount,
    totalUncompressedSize: result.totalUncompressedSize,
    modules: result.modules,
    artifacts: result.artifacts,
    diagnostics: result.diagnostics,
  };
}

interface ArchiveInspection {
  readonly kind: PackageKind;
  readonly entryCount: number;
  readonly totalUncompressedSize: number;
  readonly modules: readonly ModuleInfo[];
  readonly artifacts: readonly ArtifactInfo[];
  readonly diagnostics: readonly Diagnostic[];
}

function inspectArchiveBytes(
  bytes: Buffer,
  kind: PackageKind,
  containerChain: readonly string[],
  limits: ArchiveLimits,
  maxNestedDepth: number,
  depth: number,
): ArchiveInspection {
  const archive = ZipArchive.open(bytes, limits);
  const artifacts: ArtifactInfo[] = [];
  const modules: ModuleInfo[] = [];
  const diagnostics: Diagnostic[] = [];
  const protectedBytecode = hasBytecodeEncryptionMetadata(archive);
  let entryCount = archive.entries.length;
  let totalUncompressedSize = archive.entries.reduce((total, entry) => total + entry.uncompressedSize, 0);

  if (protectedBytecode) {
    diagnostics.push({
      code: "ARCHIVE_PROTECTED_BYTECODE",
      severity: "error",
      path: [...containerChain, BYTECODE_ENCRYPTION_METADATA_PATH].join("!/"),
      message: "The package declares bytecode encryption. ABC contents were not inspected.",
    });
  }

  for (const entry of archive.entries) {
    if (entry.directory) continue;
    const artifactKind = classifyArtifact(entry.safePath);
    const containerPath = containerChain.join("!/");
    const occurrencePath = [...containerChain, entry.safePath].join("!/");
    let content: Buffer | undefined;
    const shouldRead = (artifactKind === "abc" && !protectedBytecode) ||
      artifactKind === "configuration" || artifactKind === "nested-package";
    if (entry.symbolicLink) {
      diagnostics.push({
        code: "ARCHIVE_SYMLINK_REJECTED",
        severity: "error",
        path: occurrencePath,
        message: "Symbolic-link entries are never followed or extracted.",
      });
    } else if (entry.encrypted) {
      diagnostics.push({
        code: "ARCHIVE_ENCRYPTED_ENTRY",
        severity: "warning",
        path: occurrencePath,
        message: "Encrypted entry content was not inspected.",
      });
    } else if (entry.compressionMethod !== 0 && entry.compressionMethod !== 8) {
      diagnostics.push({
        code: "ARCHIVE_COMPRESSION_UNSUPPORTED",
        severity: "warning",
        path: occurrencePath,
        message: `Compression method ${entry.compressionMethod} is unsupported.`,
      });
    } else if (shouldRead) {
      try {
        content = archive.read(entry);
      } catch (error) {
        diagnostics.push({
          code: error instanceof Error && "code" in error ? String(error.code) : "ARCHIVE_ENTRY_READ_FAILED",
          severity: "error",
          path: occurrencePath,
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }

    artifacts.push({
      path: occurrencePath,
      containerPath,
      containerChain,
      entryPath: entry.safePath,
      kind: artifactKind,
      size: entry.uncompressedSize,
      compressedSize: entry.compressedSize,
      ...(content === undefined ? {} : { sha256: digest(content) }),
    });

    if (artifactKind === "configuration" && content !== undefined) {
      const module = parseModule(content, occurrencePath, containerPath, diagnostics);
      if (module !== undefined) modules.push(module);
    }

    if (artifactKind === "nested-package" && content !== undefined) {
      if (depth >= maxNestedDepth) {
        diagnostics.push({
          code: "ARCHIVE_NESTING_LIMIT",
          severity: "warning",
          path: occurrencePath,
          message: `Nested package depth exceeds limit ${maxNestedDepth}.`,
        });
      } else {
        try {
          const nested = inspectArchiveBytes(
            content,
            kindFromPath(entry.safePath),
            [...containerChain, entry.safePath],
            limits,
            maxNestedDepth,
            depth + 1,
          );
          entryCount += nested.entryCount;
          totalUncompressedSize += nested.totalUncompressedSize;
          if (entryCount > limits.maxEntries) {
            throw new Error(`Nested package tree exceeds entry limit ${limits.maxEntries}`);
          }
          if (totalUncompressedSize > limits.maxTotalBytes) {
            throw new Error("Nested package tree exceeds total uncompressed size limit");
          }
          artifacts.push(...nested.artifacts);
          modules.push(...nested.modules);
          diagnostics.push(...nested.diagnostics);
        } catch (error) {
          diagnostics.push({
            code: "NESTED_PACKAGE_INVALID",
            severity: "error",
            path: occurrencePath,
            message: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }
  }

  return { kind, entryCount, totalUncompressedSize, modules, artifacts, diagnostics };
}

function hasBytecodeEncryptionMetadata(archive: ZipArchive): boolean {
  const metadata = archive.entries.find(entry => entry.safePath === BYTECODE_ENCRYPTION_METADATA_PATH &&
    !entry.directory && !entry.symbolicLink && !entry.encrypted &&
    entry.uncompressedSize >= 8 && entry.uncompressedSize <= MAX_ENCRYPTION_METADATA_BYTES);
  if (metadata === undefined || !archive.entries.some(entry =>
    !entry.directory && !entry.symbolicLink && classifyArtifact(entry.safePath) === "abc")) return false;
  try {
    return archive.read(metadata).subarray(0, BYTECODE_ENCRYPTION_MAGIC.length).equals(BYTECODE_ENCRYPTION_MAGIC);
  } catch {
    // Unreadable metadata is insufficient evidence. The ABC check still runs during import.
    return false;
  }
}

async function inspectDirectory(path: string, limits: ArchiveLimits): Promise<PackageInfo> {
  const artifacts: ArtifactInfo[] = [];
  const modules: ModuleInfo[] = [];
  const diagnostics: Diagnostic[] = [];
  let totalSize = 0;

  async function visit(directory: string): Promise<void> {
    const entries = await readdir(directory, { withFileTypes: true });
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      const absolute = join(directory, entry.name);
      const item = await lstat(absolute);
      const portablePath = relative(path, absolute).split(sep).join("/");
      if (item.isSymbolicLink()) {
        diagnostics.push({
          code: "DIRECTORY_SYMLINK_REJECTED",
          severity: "error",
          path: portablePath,
          message: "Symbolic links are not followed during directory inspection.",
        });
        continue;
      }
      if (item.isDirectory()) {
        await visit(absolute);
        continue;
      }
      if (!item.isFile()) continue;
      if (artifacts.length >= limits.maxEntries) throw new Error(`Directory exceeds entry limit ${limits.maxEntries}`);
      if (item.size > limits.maxEntryBytes) throw new Error(`File exceeds size limit: ${portablePath}`);
      totalSize += item.size;
      if (totalSize > limits.maxTotalBytes) throw new Error("Directory exceeds total size limit");
      const kind = classifyArtifact(portablePath);
      const shouldRead = kind === "abc" || kind === "configuration";
      const content = shouldRead ? await readFile(absolute) : undefined;
      artifacts.push({
        path: portablePath,
        containerPath: "",
        containerChain: [],
        entryPath: portablePath,
        kind,
        size: item.size,
        ...(content === undefined ? {} : { sha256: digest(content) }),
      });
      if (kind === "configuration" && content !== undefined) {
        const module = parseModule(content, portablePath, "", diagnostics);
        if (module !== undefined) modules.push(module);
      }
    }
  }
  await visit(path);
  return {
    sourcePath: path,
    kind: "directory",
    size: totalSize,
    entryCount: artifacts.length,
    totalUncompressedSize: totalSize,
    modules,
    artifacts,
    diagnostics,
  };
}

function parseModule(
  bytes: Buffer,
  path: string,
  containerPath: string,
  diagnostics: Diagnostic[],
): ModuleInfo | undefined {
  const name = basename(path).toLowerCase();
  const configurationFormat = name === "config.json"
    ? "legacy-json" as const
    : name.endsWith(".json5") ? "json5" as const : "json" as const;
  if (configurationFormat === "json5") {
    diagnostics.push({
      code: "CONFIG_JSON5_PRESERVED",
      severity: "warning",
      path,
      message: "JSON5 configuration was discovered and preserved; semantic parsing is deferred.",
    });
    return { containerPath, configurationPath: path, configurationFormat };
  }
  try {
    const document: unknown = JSON.parse(bytes.toString("utf8"));
    const root = asRecord(document);
    const module = asRecord(root?.module) ?? root;
    return {
      containerPath,
      ...(typeof module?.name === "string" ? { name: module.name } : {}),
      ...(typeof module?.type === "string" ? { type: module.type } : {}),
      configurationPath: path,
      configurationFormat,
    };
  } catch (error) {
    diagnostics.push({
      code: "CONFIG_PARSE_FAILED",
      severity: "error",
      path,
      message: error instanceof Error ? error.message : String(error),
    });
    return undefined;
  }
}

function asRecord(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Readonly<Record<string, unknown>>
    : undefined;
}

function kindFromPath(path: string): PackageKind {
  const extension = extname(path).toLowerCase();
  if (extension === ".hap") return "hap";
  if (extension === ".app") return "app";
  if (extension === ".hsp") return "hsp";
  return "zip";
}

function classifyArtifact(path: string): ArtifactKind {
  const lower = path.toLowerCase();
  const name = basename(lower);
  const extension = extname(lower);
  if ([".hap", ".hsp"].includes(extension)) return "nested-package";
  if (extension === ".abc") return "abc";
  if (["module.json", "module.json5", "config.json"].includes(name)) return "configuration";
  if (extension === ".so") return "native-library";
  if (lower.startsWith("meta-inf/") || [".p7b", ".cer", ".rsa", ".sf"].includes(extension)) return "signature";
  if (lower.startsWith("resources/") || lower.includes("/resources/") || lower.startsWith("rawfile/")) return "resource";
  return "other";
}

function digest(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function validatePortablePath(path: string): readonly string[] {
  if (path.length === 0 || path.includes("\0") || path.startsWith("/") || path.includes("\\") || /^[A-Za-z]:/.test(path)) {
    throw new Error(`Unsafe artifact path: ${path}`);
  }
  const segments = path.split("/");
  if (segments.some((segment) => segment.length === 0 || segment === "." || segment === "..")) {
    throw new Error(`Unsafe artifact path: ${path}`);
  }
  return segments;
}
