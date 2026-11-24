import { readFileSync } from "node:fs";
import { RISK_OPERATION_KINDS } from "../domain/risk.js";

export const PROMPT_VERSION = "2026-11-23.1";
export function promptText(name: "system" | "component" | "discover" | "trace" | "verifier" | "summary"): string {
  return readFileSync(new URL(`../../../prompts/${name}.md`, import.meta.url), "utf8")
    .replaceAll("{{OPERATION_KINDS}}", JSON.stringify(RISK_OPERATION_KINDS)).trim();
}

export const ROLE_PROMPTS = {
  component: promptText("component"),
  correlator:
    "You correlate component findings through shared resources. "
    + "Only link components when the same resource identity is supported by evidence.",
  verifier: promptText("verifier").split("\n")[0]!,
  reporter:
    "You turn structured findings into a readable report. Do not add findings, counts, or conclusions "
    + "that are absent from the structured input.",
} as const;

export type PromptRole = keyof typeof ROLE_PROMPTS;

export function promptForRole(role: PromptRole): string {
  return ROLE_PROMPTS[role];
}
