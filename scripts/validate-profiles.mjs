import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { doctorAbcProfile, loadBackendProfiles, loadBytecodeSemanticsCatalogForProfile,
  probeAbcHeader, resolveBackendProfile } from "../packages/abckit/dist/src/index.js";

const workspace = resolve(fileURLToPath(new URL("..", import.meta.url)));
const outputPath = resolve(process.argv[2] ?? joinWorkspace("artifacts/validation/profile-compatibility.json"));
const temporary = await mkdtemp(join(tmpdir(), "arkreverse-profile-validation-"));
const abc12Path = join(temporary, "basic-control-flow-abc12.abc");
const abc13Path = join(temporary, "basic-control-flow-abc13.abc");
const api12FixturePath = joinWorkspace("artifacts/fixtures/p1/basic-control-flow-api12.abc");
const fixtureBytes = await readFile(existsSync(api12FixturePath)
  ? api12FixturePath
  : joinWorkspace("artifacts/fixtures/p1/basic-control-flow.abc"));
const abc12Bytes = Buffer.from(fixtureBytes);
abc12Bytes.set([12, 0, 6, 0], 12); await writeFile(abc12Path, abc12Bytes);
const abc13Bytes = Buffer.from(fixtureBytes);
abc13Bytes.set([13, 0, 1, 0], 12); await writeFile(abc13Path, abc13Bytes);
const samples = [
  { name: "controlled ABC12 profile probe", path: abc12Path,
    expectedVersion: "12.0.6.0", expectedProfile: "openharmony-7.0-release-p0-abc12" },
  { name: "controlled ABC13 profile probe", path: abc13Path,
    expectedVersion: "13.0.1.0", expectedProfile: "openharmony-7.0-release-p0-abc13" },
  { name: "controlled basic-control-flow.abc", path: joinWorkspace("artifacts/fixtures/p1/basic-control-flow.abc"),
    expectedVersion: "24.0.0.0", expectedProfile: "openharmony-7.0-release-p0" },
];
const profiles = await loadBackendProfiles();
const results = [];
for (const sample of samples) {
  const report = await doctorAbcProfile(sample.path,
    process.platform === "win32" ? { requiredBackends: ["raw"] } : {});
  assert.equal(report.header.versionText, sample.expectedVersion);
  assert.equal(report.resolution.selectedProfileId, sample.expectedProfile);
  assert.equal(report.status, "ready");
  results.push({ name: sample.name, path: sample.path, doctor: report });
}

const unknownHeader = Buffer.alloc(16);
unknownHeader.set([0x50, 0x41, 0x4e, 0x44, 0x41, 0, 0, 0]); unknownHeader.set([9, 0, 0, 0], 12);
const unsupported = await resolveBackendProfile(probeAbcHeader(unknownHeader));
assert.equal(unsupported.runtimeCompatibility, "compatible");
assert.equal(unsupported.decision, "unavailable");

const catalogs = [];
for (const profile of profiles) {
  const catalog = await loadBytecodeSemanticsCatalogForProfile(profile.manifest.id);
  assert.equal(catalog?.instructions.length, 332);
  catalogs.push({ profileId: profile.manifest.id, buildId: profile.manifest.buildId,
    abcVersions: profile.compatibility.analysisPolicy.abcVersions, isaSource: catalog.source,
    instructions: catalog.instructions.length, capabilities: profile.capabilities.capabilities });
}
assert.equal(new Set(catalogs.map((item) => item.buildId)).size, catalogs.length);
assert.equal(new Set(catalogs.map((item) => item.isaSource.sha256)).size, 1);

const report = { schemaVersion: 1, kind: "profile-validation", profiles: catalogs, samples: results,
  unsupportedRuntimeCompatibleEpoch: {
    abcVersion: "9.0.0.0", runtimeCompatibility: unsupported.runtimeCompatibility,
    decision: unsupported.decision, diagnostics: unsupported.diagnostics,
  },
  assertions: {
    distinctProfileBuilds: true,
    exactEpochSelection: true,
    runtimeRangeNotTreatedAsAnalysisRange: true,
    backendCapabilityHandshakes: true,
    semanticsCatalogsComplete: true,
  } };
await mkdir(dirname(outputPath), { recursive: true });
await writeFile(outputPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
await rm(temporary, { recursive: true, force: true });
process.stdout.write(`${JSON.stringify({ outputPath, profiles: catalogs.map((item) => ({ profileId: item.profileId,
  buildId: item.buildId, abcVersions: item.abcVersions })), samples: results.map((item) => ({ name: item.name,
  version: item.doctor.header.versionText, profile: item.doctor.resolution.selectedProfileId,
  status: item.doctor.status })), unsupported: report.unsupportedRuntimeCompatibleEpoch }, null, 2)}\n`);

function joinWorkspace(relative) {
  const path = resolve(workspace, relative);
  if (!path.startsWith(`${workspace}${sep}`)) throw new Error(`Path escapes workspace: ${relative}`);
  return path;
}
