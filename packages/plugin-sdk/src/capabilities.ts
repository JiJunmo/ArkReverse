export const PLUGIN_CAPABILITIES = [
  "project.read",
  "source.generate",
  "navigation.open",
  "plugin.storage",
  "models.invoke",
] as const;

export type PluginCapability = (typeof PLUGIN_CAPABILITIES)[number];

export function isPluginCapability(value: unknown): value is PluginCapability {
  return typeof value === "string" && (PLUGIN_CAPABILITIES as readonly string[]).includes(value);
}

export function hasCapabilities(
  granted: readonly PluginCapability[],
  required: readonly PluginCapability[],
): boolean {
  const available = new Set(granted);
  return required.every(capability => available.has(capability));
}

export function missingCapabilities(
  granted: readonly PluginCapability[],
  required: readonly PluginCapability[],
): PluginCapability[] {
  const available = new Set(granted);
  return required.filter(capability => !available.has(capability));
}
