import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";

const WINDOWS_TRANSIENT_FS_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);
const DEFAULT_WINDOWS_FS_RETRY_DELAYS_MS = [5, 10, 15, 20, 25, 30, 40, 50, 50, 50, 50, 50] as const;

export interface WindowsFsRetryOptions {
  readonly platform?: NodeJS.Platform;
  readonly delaysMs?: readonly number[];
}

export async function retryWindowsTransientFs<T>(
  operation: () => Promise<T>,
  options: WindowsFsRetryOptions = {},
): Promise<T> {
  const platform = options.platform ?? process.platform;
  const delays = platform === "win32" ? (options.delaysMs ?? DEFAULT_WINDOWS_FS_RETRY_DELAYS_MS) : [];
  let attempt = 0;
  for (;;) {
    try {
      return await operation();
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
      if (attempt >= delays.length || code === undefined || !WINDOWS_TRANSIENT_FS_CODES.has(code)) {
        throw error;
      }
      const delayMs = delays[attempt]!;
      attempt += 1;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}

export async function readTextFileWithRetry(path: string): Promise<string> {
  return retryWindowsTransientFs(() => readFile(path, "utf8"));
}

export async function atomicWriteFile(path: string, contents: string | Uint8Array, mode = 0o600): Promise<void> {
  const parent = dirname(path);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const temporary = join(parent, `.${randomUUID()}.arkreverse-tmp`);
  let published = false;
  try {
    const file = await open(temporary, "wx", mode);
    try {
      await file.writeFile(contents);
      await file.sync();
    } finally {
      await file.close();
    }
    await retryWindowsTransientFs(() => rename(temporary, path));
    published = true;
    await syncDirectory(parent);
  } finally {
    if (!published) await rm(temporary, { force: true });
  }
}

export async function atomicWriteJson(path: string, value: unknown): Promise<void> {
  await atomicWriteFile(path, `${JSON.stringify(value, null, 2)}\n`);
}

export async function syncDirectory(path: string): Promise<void> {
  if (process.platform === "win32") return;
  const directory = await open(path, "r");
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}
