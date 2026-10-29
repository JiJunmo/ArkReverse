import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

const request = JSON.parse(process.argv[2] ?? "{}");
const attemptNumber = Number(process.argv[3] ?? "1");

if (request.delayFirstAttempt === true && attemptNumber === 1) {
  setTimeout(() => void summarize(), 20_000);
} else {
  await summarize();
}

async function summarize() {
  const bytes = await readFile(String(request.path));
  const value = JSON.parse(bytes.toString("utf8"));
  process.stdout.write(JSON.stringify({
    attemptNumber,
    path: request.path,
    byteSize: bytes.byteLength,
    sha256: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
    schemaVersion: value.schemaVersion ?? null,
    kind: value.kind ?? null,
    functionEntityId: value.functionEntityId ?? value.function?.entityId ?? null,
    rootKeys: Object.keys(value).sort(),
  }));
}
