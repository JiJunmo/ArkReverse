import { SqliteSaver } from "@langchain/langgraph-checkpoint-sqlite";

export interface CheckpointStore {
  readonly saver: SqliteSaver;
  close(): void;
}

export function openCheckpointStore(path: string): CheckpointStore {
  const saver = SqliteSaver.fromConnString(path);
  return {
    saver,
    close: () => {
      saver.db.close();
    },
  };
}
