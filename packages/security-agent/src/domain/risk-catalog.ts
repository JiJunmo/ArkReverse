import { PluginError } from "@arkreverse/plugin-sdk";
import { RISK_OPERATION_KINDS, type RiskOperationKind } from "./risk.js";

export interface RiskCategory {
  readonly id: string;
  readonly title: string;
  readonly operationKind: RiskOperationKind;
  readonly hints: readonly string[];
}

export interface RiskCatalog {
  readonly schemaVersion: 1;
  readonly version: string;
  readonly categories: readonly RiskCategory[];
}

export function parseRiskCatalog(value: unknown): RiskCatalog {
  if (typeof value !== "object" || value === null) {
    throw new PluginError("INVALID_ARGUMENT", "Risk catalog must be an object");
  }
  const record = value as Record<string, unknown>;
  if (record.schemaVersion !== 1) throw new PluginError("INVALID_ARGUMENT", "Risk catalog schemaVersion must be 1");
  if (typeof record.version !== "string" || record.version.length === 0) {
    throw new PluginError("INVALID_ARGUMENT", "Risk catalog requires a version");
  }
  if (!Array.isArray(record.categories) || record.categories.length === 0) {
    throw new PluginError("INVALID_ARGUMENT", "Risk catalog requires categories");
  }
  const seen = new Set<string>();
  const categories = record.categories.map((entry, index) => {
    if (typeof entry !== "object" || entry === null) {
      throw new PluginError("INVALID_ARGUMENT", `Risk category ${index} is invalid`);
    }
    const category = entry as Record<string, unknown>;
    if (typeof category.id !== "string" || category.id.length === 0) {
      throw new PluginError("INVALID_ARGUMENT", `Risk category ${index} has no id`);
    }
    if (seen.has(category.id)) {
      throw new PluginError("INVALID_ARGUMENT", `Duplicate risk category ${category.id}`);
    }
    seen.add(category.id);
    if (typeof category.title !== "string" || category.title.length === 0) {
      throw new PluginError("INVALID_ARGUMENT", `Risk category ${category.id} has no title`);
    }
    if (typeof category.operationKind !== "string"
      || !(RISK_OPERATION_KINDS as readonly string[]).includes(category.operationKind)) {
      throw new PluginError("INVALID_ARGUMENT", `Risk category ${category.id} has an unknown operation kind`);
    }
    if (!Array.isArray(category.hints) || category.hints.length === 0
      || category.hints.some(hint => typeof hint !== "string" || hint.length === 0)) {
      throw new PluginError("INVALID_ARGUMENT", `Risk category ${category.id} has invalid hints`);
    }
    return {
      id: category.id,
      title: category.title,
      operationKind: category.operationKind as RiskOperationKind,
      hints: [...category.hints] as string[],
    };
  });
  return { schemaVersion: 1, version: record.version, categories };
}

export function categoryForOperation(catalog: RiskCatalog, kind: RiskOperationKind): readonly RiskCategory[] {
  return catalog.categories.filter(category => category.operationKind === kind);
}
