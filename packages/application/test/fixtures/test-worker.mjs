const request = JSON.parse(process.argv[2] ?? "{}");
const attemptNumber = Number(process.argv[3] ?? "1");
const mode = String(request.mode ?? "success");

if (mode === "crash-once" && attemptNumber === 1) {
  process.stderr.write("controlled first-attempt crash\n");
  process.exit(17);
}

if (mode === "external-retry" && attemptNumber === 1) {
  setTimeout(() => writeResult(), 20_000);
} else if (mode === "ignore-term") {
  process.on("SIGTERM", () => {});
  setTimeout(() => writeResult(), Number(request.delayMs ?? 20_000));
} else if (mode === "sleep") {
  setTimeout(() => writeResult(), Number(request.delayMs ?? 200));
} else if (mode === "large-output") {
  process.stdout.write("x".repeat(Number(request.byteCount ?? 1024)));
} else if (mode === "reported-failure") {
  process.stderr.write(`ARKREVERSE_WORKER_ERROR ${JSON.stringify({
    code: "CONTROLLED_FAILURE", message: "受控的明确错误", retryable: false,
  })}\n`);
  process.exit(23);
} else {
  writeResult();
}

function writeResult() {
  process.stdout.write(JSON.stringify({ mode, attemptNumber, value: request.value ?? null }));
}
