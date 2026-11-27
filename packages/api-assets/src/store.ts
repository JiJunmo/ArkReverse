import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Asset, ScanStatus } from "./contracts.js";

export class AssetStore {
  readonly #db: DatabaseSync;
  constructor(path: string) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.#db = new DatabaseSync(path);
    this.#db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA busy_timeout=3000;
      CREATE TABLE IF NOT EXISTS asset_runs (
        analysis_key TEXT PRIMARY KEY, state TEXT NOT NULL, checked INTEGER NOT NULL, total INTEGER NOT NULL,
        failed INTEGER NOT NULL, config_done INTEGER NOT NULL, config_failed INTEGER NOT NULL, error TEXT
      ) STRICT;
      CREATE TABLE IF NOT EXISTS assets (
        analysis_key TEXT NOT NULL, id TEXT NOT NULL, kind TEXT NOT NULL, search_text TEXT NOT NULL,
        payload TEXT NOT NULL, PRIMARY KEY(analysis_key, id)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS asset_kind_idx ON assets(analysis_key, kind, id);
    `);
  }

  status(key: string): ScanStatus | null {
    const row = this.#db.prepare(`SELECT analysis_key AS analysisKey, state, checked, total, failed,
      config_done AS configDone, config_failed AS configFailed, error FROM asset_runs WHERE analysis_key=?`).get(key);
    return row ? { ...(row as unknown as ScanStatus), configDone: row.configDone === 1 } : null;
  }

  history(): readonly ScanStatus[] {
    return this.#db.prepare("SELECT analysis_key AS key FROM asset_runs ORDER BY rowid DESC").all()
      .map(row => this.status(String(row.key))!);
  }

  start(key: string, reset: boolean): void {
    this.transaction(() => {
      if (reset) {
        this.#db.prepare("DELETE FROM assets WHERE analysis_key=?").run(key);
        this.#db.prepare("DELETE FROM asset_runs WHERE analysis_key=?").run(key);
      }
      this.#db.prepare(`INSERT INTO asset_runs VALUES (?, 'running', 0, 0, 0, 0, 0, NULL)
        ON CONFLICT(analysis_key) DO UPDATE SET state='running', error=NULL`).run(key);
    });
  }

  setTotal(key: string, total: number): void {
    this.#db.prepare("UPDATE asset_runs SET total=? WHERE analysis_key=?").run(total, key);
  }

  commit(key: string, results: readonly Asset[], checked: number, failed: number, error?: string): void {
    this.transaction(() => {
      this.put(key, results);
      this.#db.prepare("UPDATE asset_runs SET checked=?, failed=?, error=COALESCE(?,error) WHERE analysis_key=?")
        .run(checked, failed, error ?? null, key);
    });
  }

  commitConfiguration(key: string, results: readonly Asset[], failed: number): void {
    this.transaction(() => {
      this.put(key, results);
      this.#db.prepare("UPDATE asset_runs SET config_done=1, config_failed=? WHERE analysis_key=?").run(failed, key);
    });
  }

  finish(key: string, state: ScanStatus["state"], error?: string): void {
    this.#db.prepare("UPDATE asset_runs SET state=?, error=COALESCE(?,error) WHERE analysis_key=?").run(state, error ?? null, key);
  }

  list(key: string, kind: Asset["kind"], query: string, after: string | null, limit: number) {
    const pattern = query.toLocaleLowerCase();
    const rows = this.#db.prepare(`SELECT id,payload FROM assets WHERE analysis_key=? AND kind=? AND id>?
      AND INSTR(search_text,?)>0 ORDER BY id LIMIT ?`).all(key, kind, after ?? "", pattern, limit + 1);
    const items = rows.slice(0, limit).map(row => JSON.parse(String(row.payload)) as Asset);
    // SQLite's instr(X, '') is 1, so an empty filter includes the complete view.
    return { items, nextCursor: rows.length > limit ? String(rows[limit - 1]!.id) : null };
  }

  report(key: string) {
    const run = this.status(key);
    if (!run) return null;
    const assets = this.#db.prepare("SELECT payload FROM assets WHERE analysis_key=? ORDER BY kind,id").all(key);
    return { schemaVersion: 1, kind: "arkreverse-api-assets", rules: "harmony-http@1", run,
      assets: assets.map(row => JSON.parse(String(row.payload)) as Asset) };
  }

  close(): void { this.#db.close(); }

  private put(key: string, results: readonly Asset[]): void {
    const insert = this.#db.prepare(`INSERT INTO assets VALUES (?,?,?,?,?) ON CONFLICT(analysis_key,id)
      DO UPDATE SET kind=excluded.kind, search_text=excluded.search_text, payload=excluded.payload`);
    for (const item of results) {
      const tokens = item.kind === "request"
        ? [item.address.value, item.method.value, item.logicalPath, item.module, item.functionName,
          { resolved: "已解析", partial: "部分解析", unknown: "未知" }[item.address.state]]
        : [item.address, item.path, item.pointer];
      insert.run(key, item.id, item.kind, tokens.join(" ").toLocaleLowerCase(), JSON.stringify(item));
    }
  }

  private transaction(operation: () => void): void {
    this.#db.exec("BEGIN IMMEDIATE");
    try { operation(); this.#db.exec("COMMIT"); }
    catch (error) { this.#db.exec("ROLLBACK"); throw error; }
  }
}
