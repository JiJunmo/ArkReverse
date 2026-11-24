import { SqliteSaver } from "@langchain/langgraph-checkpoint-sqlite";

export interface CheckpointStore {
  readonly saver: SqliteSaver;
  close(): void;
}

export function openCheckpointStore(path: string): CheckpointStore {
  const saver = SqliteSaver.fromConnString(path);
  if (path !== ":memory:") {
    saver.db.pragma("journal_mode = WAL");
    saver.db.pragma("synchronous = NORMAL");
    saver.db.pragma("busy_timeout = 5000");
  }
  return {
    saver,
    close: () => {
      saver.db.close();
    },
  };
}

export async function deleteRunCheckpoints(path: string, runId: string, knownThreadIds: readonly string[]): Promise<void> {
  const store = openCheckpointStore(path);
  try {
    // Public read initializes the saver tables without creating a checkpoint.
    await store.saver.getTuple({ configurable: { thread_id: `thread:${runId}:__deletion_setup__` } });
    const threads = new Set(knownThreadIds);
    const rows = store.saver.db.prepare("SELECT thread_id FROM checkpoints UNION SELECT thread_id FROM writes").all() as { thread_id: string }[];
    for (const row of rows) if (row.thread_id.startsWith(`thread:${runId}:`)) threads.add(row.thread_id);
    for (const threadId of threads) await store.saver.deleteThread(threadId);
  } finally { store.close(); }
}
