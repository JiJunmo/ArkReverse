import { readFileSync } from "node:fs";
import { RISK_OPERATION_KINDS } from "../domain/analysis-result.js";

export const PROMPT_VERSION = "2026-11-27.2";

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

export function selectPatternCards(input: {
  readonly taskKind: "component_triage" | "shared_handler" | "chain_correlation";
  readonly entryKind?: string;
  readonly hasWebViewContext?: boolean;
}): string {
  const cards: PatternCardName[] = [];
  if (input.taskKind === "component_triage") {
    cards.push(input.entryKind === "extension" ? "extension-ipc" : "ability-want-deeplink");
    if (input.hasWebViewContext) cards.push("webview-entry");
  } else if (input.taskKind === "shared_handler") {
    cards.push("webview-jsbridge");
  } else {
    cards.push("webview-entry", "webview-jsbridge");
  }
  return cards.map(card => patternCardText(card)).join("\n\n---\n\n");
}
