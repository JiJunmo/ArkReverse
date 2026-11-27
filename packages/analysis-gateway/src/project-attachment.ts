import { PluginError } from "@arkreverse/plugin-sdk";

export interface ProjectAttachment {
  readonly projectHandle: string;
  readonly attachmentEpoch: string;
  readonly snapshotId: string;
}

export class AttachmentRegistry {
  #active: ProjectAttachment | undefined;
  #leases = 0;

  attach(attachment: ProjectAttachment): void {
    if (this.#leases > 0) {
      throw new PluginError("PROJECT_BUSY", "Cannot attach while an analysis lease is active");
    }
    this.#active = { ...attachment };
  }

  detach(attachmentEpoch: string): void {
    if (this.#active === undefined || this.#active.attachmentEpoch !== attachmentEpoch) return;
    this.#active = undefined;
  }

  current(): ProjectAttachment | undefined {
    return this.#active === undefined ? undefined : { ...this.#active };
  }

  assertActive(expected: { readonly attachmentEpoch: string; readonly snapshotId: string }): void {
    if (this.#active === undefined) {
      throw new PluginError("PROJECT_DETACHED", "No active project attachment");
    }
    if (this.#active.attachmentEpoch !== expected.attachmentEpoch) {
      throw new PluginError("PROJECT_DETACHED", "Attachment epoch is stale", {
        details: { expected: this.#active.attachmentEpoch, actual: expected.attachmentEpoch },
      });
    }
    if (this.#active.snapshotId !== expected.snapshotId) {
      throw new PluginError("SNAPSHOT_CHANGED", "Snapshot identity changed", {
        details: { expected: this.#active.snapshotId, actual: expected.snapshotId },
      });
    }
  }

  acquireLease(expected: { readonly attachmentEpoch: string; readonly snapshotId: string }): () => void {
    this.assertActive(expected);
    this.#leases += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#leases -= 1;
    };
  }

  get leaseCount(): number {
    return this.#leases;
  }

  assertMutable(operation: string): void {
    if (this.#leases > 0) {
      throw new PluginError("PROJECT_BUSY", `Project is busy with ${this.#leases} active analysis lease(s)`, {
        details: { operation, leases: this.#leases },
      });
    }
    if (this.#active === undefined) {
      throw new PluginError("PROJECT_DETACHED", "No active project attachment", { details: { operation } });
    }
  }
}
