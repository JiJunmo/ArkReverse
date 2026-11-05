import { randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { ProjectService } from "@arkreverse/application";

export interface LibraryProject {
  readonly path: string;
  readonly projectId: string;
  readonly name: string;
  readonly lastOpened: string;
}
export interface LibraryProjectStatus extends LibraryProject {
  readonly available: boolean;
  readonly reason: string | null;
}

/** Durable catalogue independent of the bounded recent menu. */
export class ProjectLibrary {
  private updates = Promise.resolve();
  constructor(private readonly path: string) {}
  private async entries(): Promise<LibraryProject[]> {
    try {
      const value = JSON.parse(await readFile(this.path, "utf8"));
      if (value.schemaVersion !== 1 || !Array.isArray(value.projects)) throw new Error("项目管理目录格式无效");
      return value.projects.filter((item: LibraryProject) => typeof item?.path === "string" && typeof item.projectId === "string" &&
        typeof item.name === "string" && typeof item.lastOpened === "string");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      if (error instanceof SyntaxError) { await rename(this.path, `${this.path}.corrupt-${Date.now()}`); return []; }
      throw error;
    }
  }
  private change(action: (entries: LibraryProject[]) => Promise<LibraryProject[]>): Promise<void> {
    const next = this.updates.then(async () => {
      const projects = await action(await this.entries());
      await mkdir(dirname(this.path), { recursive: true });
      const temporary = `${this.path}.${randomUUID()}.tmp`;
      await writeFile(temporary, JSON.stringify({ schemaVersion: 1, projects }, null, 2));
      await rename(temporary, this.path);
    });
    this.updates = next.catch(() => {}); return next;
  }
  async add(path: string, opened = true): Promise<void> {
    const normalized = resolve(path); const manifest = await readProjectIdentity(normalized);
    await this.change(async entries => {
      const prior = entries.find(item => item.path === normalized);
      return [...entries.filter(item => item.path !== normalized), { path: normalized, projectId: manifest.projectId,
        name: manifest.name, lastOpened: opened ? new Date().toISOString() : prior?.lastOpened ?? manifest.createdAt ?? "" }];
    });
  }
  async discover(paths: readonly string[], legacyRoot: string): Promise<void> {
    const candidates = new Set(paths.map(path => resolve(path)));
    try { for (const entry of await readdir(legacyRoot, { withFileTypes: true }))
      if (entry.isDirectory() && entry.name.endsWith(".arkr")) candidates.add(join(legacyRoot, entry.name)); }
    catch (error) { if (!["ENOENT", "ENOTDIR", "EACCES", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error; }
    for (const path of candidates) {
      try { await this.add(path, false); } catch { /* An invalid recent entry must not block other projects. */ }
    }
  }
  async list(): Promise<LibraryProjectStatus[]> {
    await this.updates;
    return Promise.all((await this.entries()).sort((a, b) => b.lastOpened.localeCompare(a.lastOpened)).map(async item => {
      try {
        const manifest = await readProjectIdentity(item.path);
        if (manifest.projectId !== item.projectId) throw new Error("该位置已被另一个项目替换");
        return { ...item, name: manifest.name, available: true, reason: null };
      } catch (error) { return { ...item, available: false, reason: error instanceof Error ? error.message : String(error) }; }
    }));
  }
  async require(path: string): Promise<LibraryProjectStatus> {
    const item = (await this.list()).find(item => item.path === resolve(path));
    if (!item) throw new Error("该项目未登记，请先通过打开项目加入管理列表");
    return item;
  }
  async remove(path: string): Promise<void> {
    await this.change(async entries => entries.filter(item => item.path !== resolve(path)));
  }
}

export async function readProjectIdentity(path: string) {
  const root = await lstat(path), manifestPath = join(path, "project.json");
  if (!root.isDirectory() || root.isSymbolicLink()) throw new Error("项目目录无效或是符号链接");
  const info = await lstat(manifestPath);
  if (!info.isFile() || info.isSymbolicLink()) throw new Error("项目清单无效或是符号链接");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  if (typeof manifest.projectId !== "string" || !manifest.projectId || typeof manifest.name !== "string")
    throw new Error("项目清单缺少身份");
  return manifest as { projectId: string; name: string; createdAt?: string };
}

export async function assertProjectCanBeTrashed(path: string, projectId: string): Promise<void> {
  if ((await readProjectIdentity(path)).projectId !== projectId) throw new Error("项目身份已变化，已取消删除");
  try { await lstat(join(path, "project.lock")); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
  // Use the storage layer's PID/start-identity rules. A lock left by a dead process is not an active project.
  try {
    const probe = await ProjectService.open(path);
    try { if (probe.manifest.projectId !== projectId) throw new Error("项目身份已变化"); }
    finally { await probe.close(); }
  } catch (error) {
    throw new Error(`项目仍被分析服务占用或锁无法安全恢复，请关闭相应桌面或 MCP 项目后再删除。${error instanceof Error ? error.message : String(error)}`);
  }
  if ((await readProjectIdentity(path)).projectId !== projectId) throw new Error("项目身份已变化，已取消删除");
}

export async function projectDiskUsage(path: string) {
  await readProjectIdentity(path);
  let bytes = 0, files = 0, complete = true; const pending = [path];
  while (pending.length) {
    const current = pending.pop()!;
    for (const entry of await readdir(current, { withFileTypes: true })) {
      if (++files > 100_000) { complete = false; pending.length = 0; break; }
      if (entry.isSymbolicLink()) { complete = false; continue; }
      const target = join(current, entry.name);
      if (entry.isDirectory()) pending.push(target);
      else if (entry.isFile()) bytes += (await lstat(target)).size;
    }
  }
  return { bytes, complete };
}

const RETENTION_FILE = ".arkreverse/desktop-retention.json";
export async function projectNeedsRetentionChoice(path: string): Promise<boolean> {
  try {
    const state = JSON.parse(await readFile(join(path, RETENTION_FILE), "utf8"));
    return state.projectId === (await readProjectIdentity(path)).projectId && state.decision === "pending";
  } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
}
export async function setProjectRetention(path: string, decision: "pending" | "keep"): Promise<void> {
  const manifest = await readProjectIdentity(path), target = join(path, RETENTION_FILE);
  await mkdir(dirname(target), { recursive: true });
  const temporary = `${target}.${randomUUID()}.tmp`;
  await writeFile(temporary, JSON.stringify({ schemaVersion: 1, projectId: manifest.projectId, decision, updatedAt: new Date().toISOString() }));
  await rename(temporary, target);
}
