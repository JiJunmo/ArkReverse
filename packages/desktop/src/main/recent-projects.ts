import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { randomUUID } from "node:crypto";

export class RecentProjectsStore {
  readonly #path: string;
  readonly #limit: number;

  constructor(path: string, limit = 8) {
    this.#path = resolve(path);
    this.#limit = limit;
  }

  async list(): Promise<readonly string[]> {
    try {
      const parsed: unknown = JSON.parse(await readFile(this.#path, "utf8"));
      if (!Array.isArray(parsed)) return [];
      return uniquePaths(parsed.filter((value): value is string => typeof value === "string")).slice(0, this.#limit);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT" || error instanceof SyntaxError) return [];
      throw error;
    }
  }

  async add(path: string): Promise<readonly string[]> {
    const normalized = resolve(path);
    const next = [normalized, ...(await this.list()).filter((item) => item !== normalized)].slice(0, this.#limit);
    await this.#write(next);
    return next;
  }

  async remove(path: string): Promise<readonly string[]> {
    const normalized = resolve(path);
    const next = (await this.list()).filter((item) => item !== normalized);
    await this.#write(next);
    return next;
  }

  async clear(): Promise<void> { await this.#write([]); }

  async #write(projects: readonly string[]): Promise<void> {
    await mkdir(dirname(this.#path), { recursive: true, mode: 0o700 });
    const temporary = `${this.#path}.${randomUUID()}.tmp`;
    await writeFile(temporary, `${JSON.stringify(projects, null, 2)}\n`, { mode: 0o600 });
    await rename(temporary, this.#path);
  }
}

function uniquePaths(paths: readonly string[]): string[] {
  return [...new Set(paths.map((path) => resolve(path)))];
}
