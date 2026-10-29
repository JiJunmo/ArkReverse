const request = JSON.parse(process.argv[2] ?? "{}");
const stage = String(request.stage ?? "");
const attemptNumber = Number(process.argv[3] ?? "1");

if (request.delayFirstStage === stage && attemptNumber === 1) {
  await new Promise((resolve) => setTimeout(resolve, 20_000));
}

if (request.failStage === stage) {
  process.stderr.write(`ARKREVERSE_WORKER_ERROR ${JSON.stringify({
    code: "CONTROLLED_STAGE_FAILURE", message: "controlled stage failure", retryable: false,
  })}\n`);
  process.exit(19);
}

if (stage === "inspect") {
  process.stdout.write(JSON.stringify({
    schemaVersion: 1,
    kind: "project-inspection",
    inputKind: "abc",
    packageKind: "abc",
    package: { kind: "abc", sourceName: request.sourceName, size: 64, entryCount: 1, diagnostics: [] },
    abcArtifacts: [{ direct: true, path: request.sourceName, size: 64 }],
  }));
} else if (stage === "profile") {
  process.stdout.write(JSON.stringify({
    schemaVersion: 1,
    kind: "project-profile",
    abcVersion: "24.0.0.0",
    profileId: "openharmony-7.0-release-p0",
    status: "ready",
  }));
} else {
  process.stdout.write(JSON.stringify({
    schemaVersion: 1,
    kind: "project-stage-result",
    stage,
    occurrenceId: request.occurrenceId ?? null,
  }));
}
