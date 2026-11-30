import { readFileSync } from "node:fs";
import { RISK_OPERATION_KINDS } from "../domain/analysis-result.js";

export const PROMPT_VERSION = "2026-11-30.1";

export type PromptName = "system" | "component" | "shared-handler" | "chain-correlation" | "verifier" | "summary";
export type PatternCardName = "ability-want-deeplink" | "extension-ipc" | "webview-entry" | "webview-jsbridge";

export function promptText(name: PromptName): string {
  return readFileSync(new URL(`../../../prompts/${name}.md`, import.meta.url), "utf8")
    .replaceAll("{{OPERATION_KINDS}}", JSON.stringify(RISK_OPERATION_KINDS))
    .trim();
}

export function patternCardText(name: PatternCardName): string {
  return readFileSync(new URL(`../../../prompts/patterns/${name}.md`, import.meta.url), "utf8").trim();
}

const WEBVIEW_TARGET_RE = /webview|jsbridge|bridge:|registerjavascriptproxy|javascriptproxy|webmessage|oninterceptrequest/i;
const IPC_TARGET_RE = /\b(ipc|rpc|stub|service|extension|datashare|dispatch|handler|module|ipc-module)\b/i;

export function selectPatternCards(input: {
  readonly taskKind: "component_triage" | "shared_handler" | "chain_correlation";
  readonly entryKind?: string;
  readonly hasWebViewContext?: boolean;
  readonly targetContext?: string;
}): string {
  const cards: PatternCardName[] = [];
  const targetText = input.targetContext ?? "";
  const isWebViewTarget = WEBVIEW_TARGET_RE.test(targetText)
    || (Boolean(input.hasWebViewContext) && !IPC_TARGET_RE.test(targetText));
  const isIpcTarget = input.entryKind === "extension" || IPC_TARGET_RE.test(targetText);

  if (input.taskKind === "component_triage") {
    cards.push(input.entryKind === "extension" ? "extension-ipc" : "ability-want-deeplink");
    if (input.hasWebViewContext) cards.push("webview-entry");
  } else if (input.taskKind === "shared_handler") {
    if (isWebViewTarget) cards.push("webview-jsbridge");
    if (isIpcTarget || !isWebViewTarget) cards.push("extension-ipc");
  } else {
    if (isWebViewTarget) cards.push("webview-entry", "webview-jsbridge");
    if (isIpcTarget || !isWebViewTarget) cards.push("extension-ipc");
  }
  return [...new Set(cards)].map(card => patternCardText(card)).join("\n\n---\n\n");
}
