import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { backendProfileForVersion, doctorAbcProfile, loadBackendProfiles, probeAbcHeader,
  registeredBackendEpochs, resolveBackendProfile } from "../src/index.js";

function header(version: readonly number[]): Buffer {
  const bytes = Buffer.alloc(64); bytes.set([0x50, 0x41, 0x4e, 0x44, 0x41, 0, 0, 0]); bytes.set(version, 12); return bytes;
}

test("formal profiles have verified component digests and distinct exact epochs", async () => {
  const profiles = await loadBackendProfiles();
  assert.equal(profiles.length, 3);
  assert.deepEqual(await registeredBackendEpochs(), {
    "12.0.6.0": "openharmony-7.0-release-p0-abc12",
    "13.0.1.0": "openharmony-7.0-release-p0-abc13",
    "24.0.0.0": "openharmony-7.0-release-p0",
  });
  const abc12 = await backendProfileForVersion("12.0.6.0");
  const abc13 = await backendProfileForVersion("13.0.1.0");
  const abc24 = await backendProfileForVersion("24.0.0.0");
  assert.equal(abc12?.manifest.buildId,
    "sha256:e0d46d15399ccf6f16907fc8e4b61241b7f38cd3dea3af7eefd363c25f5b4580");
  assert.equal(abc24?.manifest.buildId,
    "sha256:201f690dbe6b7558c72203ff9c7f612c1da7d1ffd140ce7ad20b5013d5fd84b6");
  assert.equal(abc13?.manifest.buildId,
    "sha256:0ce5d3bece13bf6f7e4de07fadb678abddc297c47d8ecc24316708ed918553f7");
  assert.notEqual(abc12?.manifest.components.semantics.sha256, abc24?.manifest.components.semantics.sha256);
  assert.notEqual(abc12?.manifest.components.semantics.sha256, abc13?.manifest.components.semantics.sha256);
  assert.equal(abc12?.compatibility.analysisPolicy.selection, "exact-epoch-only");
  assert.equal(abc12?.capabilities.capabilities["source.js"]?.status, "experimental");
  assert.equal(abc12?.capabilities.capabilities["source.origin.production"]?.status, "verified");
  assert.equal(abc24?.capabilities.capabilities["source.origin.production"]?.status, "experimental");
});

test("resolver distinguishes runtime compatibility from independently verified analysis", async () => {
  const abc12 = await resolveBackendProfile(probeAbcHeader(header([12, 0, 6, 0])));
  assert.equal(abc12.decision, "selected");
  assert.equal(abc12.selectedProfileId, "openharmony-7.0-release-p0-abc12");
  const abc13 = await resolveBackendProfile(probeAbcHeader(header([13, 0, 1, 0])));
  assert.equal(abc13.decision, "selected");
  assert.equal(abc13.selectedProfileId, "openharmony-7.0-release-p0-abc13");
  const unregistered = await resolveBackendProfile(probeAbcHeader(header([9, 0, 0, 0])));
  assert.equal(unregistered.runtimeCompatibility, "compatible");
  assert.equal(unregistered.decision, "unavailable");
  assert.match(unregistered.diagnostics[0]!.message, /no independently validated analysis profile/);
  const wrongOverride = await resolveBackendProfile(probeAbcHeader(header([12, 0, 6, 0])),
    { profileId: "openharmony-7.0-release-p0" });
  assert.equal(wrongOverride.decision, "invalid_override");
});

test("doctor accepts matching capability handshakes and reports missing backends", async () => {
  const root = await mkdtemp(join(tmpdir(), "arkreverse-profile-doctor-"));
  try {
    const abc = join(root, "wallet.abc"); await writeFile(abc, header([12, 0, 6, 0]));
    const raw = await worker(root, "raw", ["raw.metadata", "raw.instructions", "raw.exceptions", "mapping.entity"]);
    const graph = await worker(root, "graph", ["graph.ssa", "mapping.instruction"]);
    const ready = await doctorAbcProfile(abc, { rawBackendPath: raw, graphBackendPath: graph });
    assert.equal(ready.status, "ready", JSON.stringify(ready.backends));
    assert.deepEqual(ready.backends.map((backend) => backend.status), ["ready", "ready"]);
    assert.deepEqual(ready.capabilityCounts, { unsupported: 2, experimental: 4, verified: 8 });
    const rawOnly = await doctorAbcProfile(abc, { rawBackendPath: raw,
      graphBackendPath: join(root, "missing-graph"), requiredBackends: ["raw"] });
    assert.equal(rawOnly.status, "ready");
    assert.deepEqual(rawOnly.backends.map((backend) => backend.status), ["ready"]);
    const missing = await doctorAbcProfile(abc, { rawBackendPath: join(root, "missing-raw"),
      graphBackendPath: join(root, "missing-graph") });
    assert.equal(missing.status, "backend_unavailable");
    assert.deepEqual(missing.backends.map((backend) => backend.status), ["missing", "missing"]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

async function worker(root: string, backend: "raw" | "graph", capabilities: readonly string[]): Promise<string> {
  const path = join(root, backend);
  // The handshake contract should not depend on a separate Node startup fitting its 2 s budget under test load.
  const payload = JSON.stringify({ schemaVersion: 1, kind: "backend-capabilities", backend,
    protocolVersion: 1, apiVersion: 0, status: "ready", capabilities });
  const body = `#!/bin/sh\nprintf '%s' '${payload.replaceAll("'", "'\\''")}'\n`;
  await writeFile(path, body, { mode: 0o700 }); await chmod(path, 0o700); return path;
}
