import assert from "node:assert/strict";
import test from "node:test";
import { PluginError } from "@arkreverse/plugin-sdk";
import {
  PHASE_ANALYSIS_TOOLS,
  PHASE_FILESYSTEM_TOOLS,
  assertAnalysisToolAllowed,
  assertFilesystemToolAllowed,
  allowedAnalysisTools,
} from "../src/index.js";

test("phase tool surfaces expose only the intended analysis tools", () => {
  assert.equal(allowedAnalysisTools("discover").includes("arkreverse_read_resource"), true);
  assert.equal(allowedAnalysisTools("verify").includes("arkreverse_list_source_files"), false);
  assert.equal(allowedAnalysisTools("report").includes("arkreverse_search"), false);
  assert.equal(PHASE_ANALYSIS_TOOLS.correlate.includes("arkreverse_list_resources"), true);
  for (const phase of ["discover", "trace", "verify", "correlate", "report"] as const) {
    assert.equal(PHASE_ANALYSIS_TOOLS[phase].includes("arkreverse_artifact_import" as never), false);
  }
});

test("phase filesystem tools are write-restricted outside discovery and trace", () => {
  assert.equal(PHASE_FILESYSTEM_TOOLS.discover.includes("write_file"), true);
  assert.equal(PHASE_FILESYSTEM_TOOLS.verify.includes("write_file"), false);
  assert.doesNotThrow(() => assertFilesystemToolAllowed("trace", "edit_file"));
  assert.throws(
    () => assertFilesystemToolAllowed("verify", "write_file"),
    (error: unknown) => error instanceof PluginError && error.code === "CAPABILITY_DENIED",
  );
});

test("phase tool assertions reject tools outside the phase", () => {
  assert.doesNotThrow(() => assertAnalysisToolAllowed("discover", "arkreverse_get_graph"));
  assert.throws(
    () => assertAnalysisToolAllowed("report", "arkreverse_get_graph"),
    (error: unknown) => error instanceof PluginError && error.code === "CAPABILITY_DENIED",
  );
  assert.throws(
    () => assertAnalysisToolAllowed("verify", "exec_shell"),
    (error: unknown) => error instanceof PluginError && error.code === "CAPABILITY_DENIED",
  );
});
