export class StorageError extends Error {
  constructor(readonly code: string, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "StorageError";
  }
}

export class ProjectLockError extends StorageError {
  constructor(message: string, readonly holder?: unknown) {
    super("PROJECT_LOCKED", message);
    this.name = "ProjectLockError";
  }
}
