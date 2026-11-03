import { createHash } from "node:crypto";
import { basename } from "node:path";
import { FileArchive, ZipArchive, type ZipEntry } from "@arkreverse/ingest";
import type { PackageFileKind, PackageFileV1, PackageRootV1 } from "@arkreverse/protocol";
import type { Sha256Hash } from "@arkreverse/storage";
import type { ProjectService } from "./project-service.js";
import { queryIdentity, readQueryCursor, writeQueryCursor } from "./query-cursor.js";

export class PackageContentError extends Error {
  constructor(readonly code: string, message: string, readonly status = 400) { super(message); }
}
interface Address { readonly v: 1; readonly r: string; readonly c: readonly number[]; readonly e?: number; readonly d?: string }
interface Container { readonly root: PackageRootV1; readonly chain: readonly number[]; readonly paths: readonly string[]; readonly zip: FileArchive | ZipArchive }
const PREVIEW_LIMIT = 2 * 1024 * 1024;
export const PACKAGE_DOWNLOAD_LIMIT = 64 * 1024 * 1024;
const NESTED_LIMIT = 128 * 1024 * 1024;
const PACKAGE_MEDIA = new Set(["application/vnd.harmony.hap", "application/vnd.harmony.app", "application/vnd.harmony.hsp", "application/zip"]);

/** Project-owned inputs only. No method accepts an arbitrary host path from an adapter. */
export class PackageFileService {
  private readonly containers = new Map<string, Container>();
  private readonly pendingContainers = new Map<string, Promise<Container>>();
  constructor(readonly project: ProjectService) {}

  async roots(): Promise<readonly PackageRootV1[]> {
    const state = await this.project.state(); const roots: PackageRootV1[] = []; const seen = new Set<string>();
    for (const occurrence of state.occurrences) {
      const artifact = state.artifacts[occurrence.artifactId];
      if (occurrence.parentOccurrenceId !== undefined || artifact === undefined || !PACKAGE_MEDIA.has(artifact.mediaKind) || seen.has(artifact.artifactId)) continue;
      seen.add(artifact.artifactId);
      roots.push({ rootId: artifact.artifactId, artifactId: artifact.artifactId, name: basename(occurrence.sourcePath), size: artifact.byteSize });
    }
    return roots;
  }

  rootContainerId(rootId: string): string { return encode("pc1", { v: 1, r: rootId, c: [] }); }

  async describeContainer(containerId: string) {
    const container = await this.container(containerId);
    return { containerId, rootId: container.root.rootId, name: [container.root.name, ...container.paths].join("!/"),
      paths: container.paths, root: container.root };
  }

  /** Resolve provenance only when the imported occurrence path names one unambiguous container chain. */
  async containersForArtifact(artifactId: string): Promise<{ containerIds: readonly string[]; scopeComplete: boolean }> {
    const state = await this.project.state(); const roots = await this.roots(); const result = new Set<string>(); let scopeComplete = true;
    const parents = new Map(state.occurrences.map(item => [item.occurrenceId, item.artifactId]));
    for (const owner of state.occurrences.filter(item => item.artifactId === artifactId)) {
      const root = roots.find(root => root.artifactId === parents.get(owner.parentOccurrenceId ?? ""));
      if (root === undefined) continue;
      const parts = owner.sourcePath.split("!/"); parts.pop(); let id = this.rootContainerId(root.rootId);
      try {
        for (const path of parts) {
          const current = await this.container(id), matches = current.zip.entries.filter(entry => entry.safePath === path);
          if (matches.length !== 1) throw new Error("Ambiguous occurrence chain");
          const child = this.file(current, matches[0]!).childContainerId;
          if (child === null) throw new Error("Unsupported occurrence chain"); id = child;
        }
        result.add(id);
      } catch { scopeComplete = false; }
    }
    return { containerIds: [...result], scopeComplete };
  }

  async matchingFiles(containerId: string, paths: readonly string[]): Promise<readonly PackageFileV1[]> {
    const container = await this.container(containerId); const matches = new Set(paths);
    return container.zip.entries.filter(entry => !entry.directory && matches.has(entry.safePath)).map(entry => this.file(container, entry));
  }

  async list(input: { readonly containerId: string; readonly prefix?: string; readonly recursive?: boolean;
    readonly query?: string; readonly kind?: string; readonly cursor?: string; readonly limit?: number }) {
    const container = await this.container(input.containerId); const prefix = cleanPrefix(input.prefix ?? "");
    const limit = input.limit ?? 200;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) throw new PackageContentError("INVALID_LIMIT", "文件页大小必须为 1–500");
    const recursive = input.recursive === true || Boolean(input.query) || Boolean(input.kind);
    const directoryPaths = new Set<string>(); const files: PackageFileV1[] = [];
    for (const entry of container.zip.entries) {
      if (!entry.safePath.startsWith(prefix)) continue;
      const rest = entry.safePath.slice(prefix.length); if (rest === "") continue;
      const slash = rest.indexOf("/");
      if (!recursive && slash >= 0) { directoryPaths.add(prefix + rest.slice(0, slash + 1)); continue; }
      if (entry.directory) directoryPaths.add(entry.safePath.replace(/\/?$/, "/"));
      else files.push(this.file(container, entry));
    }
    for (const path of directoryPaths) files.push({ fileId: encode("pd1", { v: 1, r: container.root.rootId, c: container.chain, d: path }),
      rootId: container.root.rootId, containerId: input.containerId, path, name: basename(path), kind: "directory", size: null,
      compressedSize: null, directory: true, childContainerId: null, crc32: null, contentHash: null,
      readable: false, unavailableReason: "目录没有文件内容", architecture: null });
    const query = input.query?.toLocaleLowerCase();
    const filtered = files.filter(file => (query === undefined || file.path.toLocaleLowerCase().includes(query)) &&
      (input.kind === undefined || file.kind === input.kind)).sort((a,b) => Number(b.directory) - Number(a.directory) ||
        a.path.localeCompare(b.path) || a.fileId.localeCompare(b.fileId));
    const queryId = queryIdentity({ project: this.project.manifest.projectId, operation: "package-files", container: input.containerId,
      prefix, recursive, query: query ?? null, kind: input.kind ?? null });
    const revision = queryIdentity({ artifact: container.root.artifactId, chain: container.chain });
    const { offset } = readQueryCursor(input.cursor, queryId, revision);
    const items = filtered.slice(offset, offset + limit); const hasMore = offset + items.length < filtered.length;
    return { schemaVersion: 1 as const, kind: "query-page" as const, queryId, snapshotRevision: revision, items,
      returned: items.length, total: filtered.length, hasMore, nextCursor: hasMore ? writeQueryCursor(queryId, revision, 0, offset + items.length) : null,
      truncated: false, truncationReason: null, scopeComplete: true, container: await this.describeContainer(input.containerId), prefix };
  }

  async entry(fileId: string): Promise<{ file: PackageFileV1; container: Container; entry: ZipEntry }> {
    const address = decode(fileId, "pf1");
    if (!Number.isSafeInteger(address.e) || address.e! < 0) throw new PackageContentError("INVALID_FILE_ID", "无效的包文件身份");
    const container = await this.container(encode("pc1", { v: 1, r: address.r, c: address.c }));
    const entry = container.zip.entries[address.e!];
    if (entry === undefined || entry.directory) throw new PackageContentError("PACKAGE_FILE_NOT_FOUND", "找不到该包文件", 404);
    return { file: this.file(container, entry), container, entry };
  }

  async read(fileId: string, maximumBytes = PACKAGE_DOWNLOAD_LIMIT): Promise<{ file: PackageFileV1; bytes: Buffer; contentHash: string }> {
    const target = await this.entry(fileId);
    if (!target.file.readable) throw new PackageContentError("PACKAGE_FILE_BLOCKED", target.file.unavailableReason ?? "不能读取该文件", 422);
    if (target.entry.uncompressedSize > maximumBytes || target.entry.compressedSize > maximumBytes)
      throw new PackageContentError("PACKAGE_READ_LIMIT", `文件超过当前读取上限 ${maximumBytes} 字节`, 413);
    const bytes = target.container.zip instanceof FileArchive ? await target.container.zip.read(target.entry, maximumBytes) : target.container.zip.read(target.entry);
    const contentHash = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
    return { file: { ...target.file, contentHash }, bytes, contentHash };
  }

  async preview(fileId: string) {
    const target = await this.entry(fileId);
    if (!target.file.readable) return { file: target.file, status: "blocked", message: target.file.unavailableReason, text: null, image: false };
    if (target.file.size! > PREVIEW_LIMIT || target.file.compressedSize! > PREVIEW_LIMIT)
      return { file: target.file, status: "too-large", message: "文件超过 2 MiB 预览上限，可在 64 MiB 导出预算内下载", text: null, image: false };
    const { file, bytes } = await this.read(fileId, PREVIEW_LIMIT); const image = imageMime(bytes);
    if (image !== null) return { file, status: "image", mimeType: image, message: null, text: null, image: true };
    if (["configuration", "text"].includes(file.kind)) {
      try {
        const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        if (text.includes("\0")) throw new Error("NUL in text");
        return { file, status: "text", language: /\.json5?$/i.test(file.path) ? "json" : /\.[cm]?[jt]sx?$/i.test(file.path) ? "javascript" : "plaintext",
          message: null, text, image: false };
      } catch { /* Preserve undecodable content as binary; never execute HTML/SVG. */ }
    }
    return { file, status: "binary", message: "二进制文件，可导出后使用对应工具分析", text: bytes.subarray(0, 512).toString("hex").match(/.{1,32}/g)?.join("\n") ?? "",
      language: "plaintext", image: false, shownBytes: Math.min(bytes.length, 512) };
  }

  private file(container: Container, entry: ZipEntry): PackageFileV1 {
    const kind = classifyPackageFile(entry.safePath); const readable = !entry.encrypted && !entry.symbolicLink && [0,8].includes(entry.compressionMethod);
    return { fileId: encode("pf1", { v: 1, r: container.root.rootId, c: container.chain, e: entry.index }),
      rootId: container.root.rootId, containerId: encode("pc1", { v: 1, r: container.root.rootId, c: container.chain }),
      path: entry.safePath, name: basename(entry.safePath), kind, size: entry.uncompressedSize, compressedSize: entry.compressedSize,
      directory: false, childContainerId: kind === "container" && container.chain.length < 2 ? encode("pc1", { v: 1, r: container.root.rootId, c: [...container.chain, entry.index] }) : null,
      crc32: entry.crc32.toString(16).padStart(8, "0"), contentHash: null, readable,
      unavailableReason: readable ? null : "加密、符号链接或不支持的压缩方式",
      architecture: kind === "native-library" ? /(?:^|\/)(?:libs|lib)\/([^/]+)\//.exec(entry.safePath)?.[1] ?? null : null };
  }

  private async container(id: string): Promise<Container> {
    const cached = this.containers.get(id);
    if (cached !== undefined) { this.containers.delete(id); this.containers.set(id, cached); return cached; }
    const pending = this.pendingContainers.get(id); if (pending !== undefined) return pending;
    const task = this.loadContainer(id).finally(() => this.pendingContainers.delete(id));
    this.pendingContainers.set(id, task); return task;
  }

  private async loadContainer(id: string): Promise<Container> {
    const address = decode(id, "pc1"); const root = (await this.roots()).find(root => root.rootId === address.r);
    if (root === undefined) throw new PackageContentError("PACKAGE_ROOT_NOT_FOUND", "当前项目没有该原包", 404);
    let zip: FileArchive | ZipArchive = await FileArchive.open(this.project.artifacts.objectPath(root.artifactId as Sha256Hash));
    const paths: string[] = [];
    for (const ordinal of address.c) {
      const entry = zip.entries[ordinal];
      if (entry === undefined || classifyPackageFile(entry.safePath) !== "container" || entry.directory || entry.symbolicLink || entry.encrypted)
        throw new PackageContentError("INVALID_CONTAINER_ID", "嵌套容器身份无效");
      if (entry.uncompressedSize > NESTED_LIMIT || entry.compressedSize > NESTED_LIMIT)
        throw new PackageContentError("PACKAGE_NESTED_LIMIT", "嵌套包超过 128 MiB 展开上限", 413);
      paths.push(entry.safePath);
      zip = ZipArchive.open(zip instanceof FileArchive ? await zip.read(entry, NESTED_LIMIT) : zip.read(entry));
    }
    const container: Container = { root, chain: address.c, paths, zip }; this.containers.set(id, container);
    while (this.containers.size > 2) this.containers.delete(this.containers.keys().next().value!);
    return container;
  }
}

export function classifyPackageFile(path: string): PackageFileKind {
  if (/\.(?:hap|hsp|app|zip)$/i.test(path)) return "container";
  if (/(?:^|\/)resources\.index$/i.test(path)) return "resource-index";
  if (/\.(?:so|dylib)$/i.test(path)) return "native-library";
  if (/\.abc$/i.test(path)) return "abc";
  if (/(?:^|\/)(?:module\.json5?|config\.json|pack\.info|pkgContextInfo\.json)$/i.test(path) || /\/(?:profile|element)\/.*\.json$/i.test(path)) return "configuration";
  if (/\.(?:png|jpe?g|webp|gif)$/i.test(path)) return "image";
  if (/\.(?:json5?|html?|svg|xml|txt|md|css|js|ts|ets|csv|map|properties|yaml|yml)$/i.test(path)) return "text";
  return "binary";
}
export function imageMime(bytes: Buffer): string | null {
  if (bytes.subarray(0,8).equals(Buffer.from("89504e470d0a1a0a", "hex"))) return "image/png";
  if (bytes.length > 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return "image/jpeg";
  if (bytes.toString("ascii",0,4) === "RIFF" && bytes.toString("ascii",8,12) === "WEBP") return "image/webp";
  if (["GIF87a","GIF89a"].includes(bytes.toString("ascii",0,6))) return "image/gif";
  return null;
}
function encode(kind: string, address: Address): string { return `${kind}.${Buffer.from(JSON.stringify(address)).toString("base64url")}`; }
function decode(id: string, prefix: string): Address {
  try {
    if (!id.startsWith(`${prefix}.`) || id.length > 2048) throw new Error("prefix");
    const value = JSON.parse(Buffer.from(id.slice(prefix.length + 1), "base64url").toString("utf8")) as Address;
    if (value.v !== 1 || !/^sha256:[a-f0-9]{64}$/.test(value.r) || !Array.isArray(value.c) || value.c.length > 2 ||
        !value.c.every(value => Number.isSafeInteger(value) && value >= 0)) throw new Error("fields");
    return value;
  } catch { throw new PackageContentError("INVALID_PACKAGE_ID", "包文件或容器身份无效"); }
}
function cleanPrefix(value: string): string {
  if (value.includes("\0") || value.includes("\\") || value.startsWith("/") || value.split("/").some(part => part === "..") || /^[a-z]:/i.test(value))
    throw new PackageContentError("INVALID_PACKAGE_PREFIX", "包内路径无效");
  return value === "" ? "" : value.replace(/\/+$/, "") + "/";
}
