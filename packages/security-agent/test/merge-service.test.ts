import assert from "node:assert/strict";
import test from "node:test";
import { mergeFindings, type FindingCandidate } from "../src/index.js";

const base: FindingCandidate = {
  findingId: "finding-1",
  rootCauseLocation: "EntryAbility:onCreate@0x10",
  missingControl: "no caller permission check",
  impactBoundary: "reads private data of any caller",
  preconditions: ["exported=true"],
  traceIds: ["trace-1"],
};

test("findings sharing root cause, control and impact merge with all preconditions", () => {
  const result = mergeFindings([
    base,
    { ...base, findingId: "finding-2", preconditions: ["caller holds permission A"], traceIds: ["trace-2"] },
  ]);
  assert.equal(result.groups.length, 1);
  assert.deepEqual(result.groups[0]?.findingIds, ["finding-1", "finding-2"]);
  assert.deepEqual(result.groups[0]?.preconditions, ["caller holds permission A", "exported=true"]);
  assert.deepEqual(result.groups[0]?.traceIds, ["trace-1", "trace-2"]);
  assert.equal(result.mapping["finding-1"], result.groups[0]?.groupId);
  assert.equal(result.mapping["finding-2"], result.groups[0]?.groupId);
});

test("different root cause or impact boundary remains a separate finding", () => {
  const result = mergeFindings([
    base,
    { ...base, findingId: "finding-2", rootCauseLocation: "EntryAbility:onCreate@0x20" },
    { ...base, findingId: "finding-3", impactBoundary: "writes shared storage" },
  ]);
  assert.equal(result.groups.length, 3);
  assert.equal(new Set(Object.values(result.mapping)).size, 3);
});

test("findings ending at the same verified sink function merge despite differing LLM prose", () => {
  const f1: FindingCandidate = {
    findingId: "finding:a",
    rootCauseLocation: "XTranscodeWebEnvHelper.ts: attachWebView (pc 116); DomCoreBridge.ts: call; CoreBridgeJsInvoker.ts: ajax (pc 291)",
    missingControl: "缺少页面来源 origin 校验与 URL 白名单",
    impactBoundary: "浏览器标签页 WebView 任意页面",
    preconditions: ["MainAbility exported"],
    traceIds: ["trace:a"],
    securityEffect: "sensitive-data-leak",
    steps: [
      { functionEntityKey: "sha256:attach", pc: 116 },
      { functionEntityKey: "sha256:bridge", pc: 103 },
      { functionEntityKey: "sha256:ajax", pc: 291 },
    ],
  };
  const f2: FindingCandidate = {
    findingId: "finding:b",
    rootCauseLocation: "DomCoreBridge.ts（call/invoke）；CoreBridgeJsInvoker.ts（ajax 无 allowlist）",
    missingControl: "未做 host 白名单",
    impactBoundary: "AWC 自定义标签页",
    preconditions: ["CustomTabAbility exported"],
    traceIds: ["trace:b"],
    securityEffect: "privileged-action-execution",
    steps: [
      { functionEntityKey: "sha256:bridge", pc: 264 },
      { functionEntityKey: "sha256:ajax", pc: 279 },
    ],
  };
  const distinctSink: FindingCandidate = {
    findingId: "finding:c",
    rootCauseLocation: "ArkWebControllerPageController.ts: onPermissionRequest",
    missingControl: "无用户确认直接 grant",
    impactBoundary: "自定义标签页权限",
    preconditions: ["CustomTabAbility exported"],
    traceIds: ["trace:c"],
    securityEffect: "privileged-action-execution",
    steps: [
      { functionEntityKey: "sha256:perm", pc: 17 },
    ],
  };
  const result = mergeFindings([f1, f2, distinctSink]);
  assert.equal(result.groups.length, 2);
  assert.equal(result.mapping["finding:a"], result.mapping["finding:b"]);
  assert.notEqual(result.mapping["finding:a"], result.mapping["finding:c"]);
  const mergedGroup = result.groups.find(g => g.findingIds.includes("finding:a"))!;
  assert.deepEqual(mergedGroup.findingIds, ["finding:a", "finding:b"]);
  assert.deepEqual(mergedGroup.traceIds, ["trace:a", "trace:b"]);
  assert.deepEqual(mergedGroup.preconditions, ["CustomTabAbility exported", "MainAbility exported"]);
});
