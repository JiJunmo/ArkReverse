import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { access, readFile } from "node:fs/promises";
import { constants } from "node:fs";
import { dirname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { classifyAbcCompatibility, readAbcHeader, type AbcHeaderProbe } from "./abc-header.js";
import {
  nativeExecutableName,
  nativeSubprocessEnv,
  resolveNativeExecutablePath,
  resolveNativeInvocation,
  resolveRuntimeRoot,
} from "./runtime-root.js";

const execFileAsync = promisify(execFile);
const workspace = resolveRuntimeRoot(import.meta.url);
const profilesRoot = resolve(workspace, "profiles");
const registryPath = resolve(profilesRoot, "registry.json");
const SHA256 = /^[0-9a-f]{64}$/;

export type CapabilityStatus = "unsupported" | "experimental" | "verified";

export interface CapabilityDeclaration {
  readonly status: CapabilityStatus;
  readonly evidence: readonly string[];
}

export interface ProfileCapabilities {
  readonly schemaVersion: 1;
  readonly kind: "profile-capabilities";
  readonly profileId: string;
  readonly capabilities: Readonly<Record<string, CapabilityDeclaration>>;
}

export interface ProfileCompatibility {
  readonly schemaVersion: 1;
  readonly kind: "profile-compatibility";
  readonly profileId: string;
  readonly runtimePolicy: {
    readonly minimum: string; readonly maximum: string; readonly excluded: readonly string[]; readonly evidence: string;
  };
  readonly analysisPolicy: {
    readonly selection: "exact-epoch-only";
    readonly abcVersions: readonly string[];
    readonly apiLevels: readonly { readonly minimum: number; readonly maximum: number; readonly abcVersion: string }[];
    readonly target: "dynamic" | "static";
    readonly sharedIsaSource: { readonly withProfileId: string; readonly reason: string };
  };
  readonly testedArtifacts: readonly Readonly<Record<string, unknown>>[];
  readonly limitations: readonly string[];
}

interface ProfileComponent {
  readonly path: string;
  readonly sha256: string;
}

export interface BackendRequirement {
  readonly backend: "raw" | "graph";
  readonly protocolVersion: number;
  readonly apiVersion?: number;
  readonly requiredCapabilities: readonly string[];
}

export interface BackendProfile {
  readonly schemaVersion: 1;
  readonly kind: "backend-profile";
  readonly id: string;
  readonly buildId: string;
  readonly host: { readonly os: "darwin"; readonly arch: "arm64"; readonly abi: string;
    readonly minimumVersion: string | null };
  readonly additionalRawHosts?: readonly (
    { readonly os: "linux"; readonly arch: "x64" | "arm64" } |
    { readonly os: "win32"; readonly arch: "x64" }
  )[];
  readonly upstream: Readonly<Record<string, string>>;
  readonly targets: readonly ("dynamic-js" | "dynamic-arkts" | "static-arkts")[];
  readonly versionPolicy: {
    readonly runtimeRange: { readonly minimum: string; readonly maximum: string; readonly excluded: readonly string[] };
    readonly analysisEpochs: readonly { readonly abcVersion: string; readonly apiMinimum: number; readonly apiMaximum: number;
      readonly formatTableSha256: string; readonly semanticTableSha256: string }[];
  };
  readonly formatRules: readonly Readonly<Record<string, unknown>>[];
  readonly components: {
    readonly semantics: ProfileComponent;
    readonly capabilities: ProfileComponent;
    readonly compatibility: ProfileComponent;
    readonly recoveryRules: { readonly paths: readonly string[]; readonly sha256: string };
  };
  readonly backendRequirements: readonly BackendRequirement[];
  readonly testedConfigurations: readonly Readonly<Record<string, unknown>>[];
  readonly toolchainRefs: readonly string[];
}

export interface LoadedBackendProfile {
  readonly manifest: BackendProfile;
  readonly capabilities: ProfileCapabilities;
  readonly compatibility: ProfileCompatibility;
  readonly directory: string;
  readonly semanticsPath: string;
}

export interface ProfileDiagnostic {
  readonly code: string;
  readonly severity: "info" | "warning" | "error";
  readonly message: string;
}

export interface ProfileResolution {
  readonly decision: "selected" | "unavailable" | "ambiguous" | "invalid_override" | "host_unsupported";
  readonly abcVersion: string;
  readonly runtimeCompatibility: ReturnType<typeof classifyAbcCompatibility>["runtime"];
  readonly selectedProfileId: string | null;
  readonly candidateProfileIds: readonly string[];
  readonly diagnostics: readonly ProfileDiagnostic[];
  readonly profile: LoadedBackendProfile | null;
}

export interface BackendHandshake {
  readonly backend: "raw" | "graph";
  readonly path: string;
  readonly status: "ready" | "missing" | "invalid" | "failed";
  readonly protocolVersion: number | null;
  readonly apiVersion: number | null;
  readonly capabilities: readonly string[];
  readonly message: string;
}

export interface ProfileDoctorReport {
  readonly schemaVersion: 1;
  readonly kind: "profile-doctor-report";
  readonly input: string;
  readonly header: AbcHeaderProbe;
  readonly resolution: Omit<ProfileResolution, "profile">;
  readonly profileBuildId: string | null;
  readonly capabilityCounts: Readonly<Record<CapabilityStatus, number>>;
  readonly backends: readonly BackendHandshake[];
  readonly status: "ready" | "unsupported" | "backend_unavailable";
  readonly diagnostics: readonly ProfileDiagnostic[];
}

let loadedProfiles: Promise<readonly LoadedBackendProfile[]> | undefined;

export function loadBackendProfiles(): Promise<readonly LoadedBackendProfile[]> {
  loadedProfiles ??= readBackendProfiles();
  return loadedProfiles;
}

export async function backendProfileById(profileId: string): Promise<LoadedBackendProfile | undefined> {
  return (await loadBackendProfiles()).find((profile) => profile.manifest.id === profileId);
}

export async function backendProfileForVersion(abcVersion: string): Promise<LoadedBackendProfile | undefined> {
  const candidates = (await loadBackendProfiles()).filter((profile) =>
    profile.compatibility.analysisPolicy.abcVersions.includes(abcVersion));
  return candidates.length === 1 ? candidates[0] : undefined;
}

export async function registeredBackendEpochs(): Promise<Readonly<Record<string, string>>> {
  const result: Record<string, string> = {};
  for (const profile of await loadBackendProfiles()) {
    for (const version of profile.compatibility.analysisPolicy.abcVersions) {
      if (result[version] !== undefined) throw new Error(`Multiple profiles are registered for ABC ${version}`);
      result[version] = profile.manifest.id;
    }
  }
  return result;
}

export async function resolveBackendProfile(header: AbcHeaderProbe,
                                            options: { readonly profileId?: string; readonly ignoreHost?: boolean } = {}): Promise<ProfileResolution> {
  const profiles = await loadBackendProfiles();
  const runtimeCompatibility = classifyAbcCompatibility(header, {}).runtime;
  const versionCandidates = profiles.filter((profile) =>
    profile.compatibility.analysisPolicy.abcVersions.includes(header.versionText));
  const diagnostics: ProfileDiagnostic[] = [];
  let candidates = versionCandidates;
  if (options.profileId !== undefined) {
    const override = profiles.find((profile) => profile.manifest.id === options.profileId);
    if (override === undefined) return resolution("invalid_override", null,
      [`Unknown profile override: ${options.profileId}`], versionCandidates, header, runtimeCompatibility);
    if (!versionCandidates.includes(override)) return resolution("invalid_override", null,
      [`Profile ${options.profileId} does not accept ABC ${header.versionText}`], versionCandidates, header, runtimeCompatibility);
    candidates = [override];
    diagnostics.push({ code: "PROFILE_USER_OVERRIDE", severity: "warning",
      message: `Profile ${options.profileId} was selected explicitly; structural checks remain enabled.` });
  }
  if (candidates.length === 0) {
    const message = runtimeCompatibility === "compatible"
      ? `ABC ${header.versionText} is inside the runtime range but has no independently validated analysis profile.`
      : `ABC ${header.versionText} is not accepted by the registered runtime policy (${runtimeCompatibility}).`;
    return resolution("unavailable", null, [message], candidates, header, runtimeCompatibility);
  }
  if (candidates.length > 1) return resolution("ambiguous", null,
    [`ABC ${header.versionText} matches multiple profiles; automatic selection is disabled.`], candidates, header, runtimeCompatibility);
  const selected = candidates[0]!;
  if (options.ignoreHost !== true && profileBackendsForHost(selected.manifest).length === 0) {
    const hosts = [selected.manifest.host, ...(selected.manifest.additionalRawHosts ?? [])];
    return resolution("host_unsupported", null,
      [`Profile ${selected.manifest.id} supports ${hosts.map(host => `${host.os}/${host.arch}`).join(", ")}; current host is ${process.platform}/${process.arch}.`],
      candidates, header, runtimeCompatibility);
  }
  diagnostics.push({ code: "PROFILE_EXACT_EPOCH", severity: "info",
    message: `ABC ${header.versionText} exactly matches profile ${selected.manifest.id}.` });
  return { decision: "selected", abcVersion: header.versionText, runtimeCompatibility,
    selectedProfileId: selected.manifest.id, candidateProfileIds: candidates.map((item) => item.manifest.id),
    diagnostics, profile: selected };
}

export function profileBackendsForHost(profile: BackendProfile, platform = process.platform,
                                       arch = process.arch): readonly BackendRequirement["backend"][] {
  if (platform === profile.host.os && arch === profile.host.arch) {
    return profile.backendRequirements.map(requirement => requirement.backend);
  }
  return profile.additionalRawHosts?.some(host => host.os === platform && host.arch === arch) ? ["raw"] : [];
}

export async function doctorAbcProfile(path: string, options: { readonly profileId?: string;
  readonly rawBackendPath?: string; readonly graphBackendPath?: string;
  readonly requiredBackends?: readonly BackendRequirement["backend"][] } = {}): Promise<ProfileDoctorReport> {
  const input = resolve(path);
  const header = await readAbcHeader(input);
  const selected = await resolveBackendProfile(header, { ...(options.profileId === undefined ? {} : { profileId: options.profileId }) });
  const diagnostics = [...selected.diagnostics];
  const counts: Record<CapabilityStatus, number> = { unsupported: 0, experimental: 0, verified: 0 };
  const backends: BackendHandshake[] = [];
  if (selected.profile !== null) {
    for (const declaration of Object.values(selected.profile.capabilities.capabilities)) counts[declaration.status] += 1;
    const requiredBackends = new Set(options.requiredBackends ?? profileBackendsForHost(selected.profile.manifest));
    if (options.requiredBackends === undefined && process.platform === "win32" &&
        (options.graphBackendPath ?? process.env.ARKREVERSE_ABCKIT_INSPECTOR)) requiredBackends.add("graph");
    for (const requirement of selected.profile.manifest.backendRequirements) {
      if (!requiredBackends.has(requirement.backend)) continue;
      const backendPath = requirement.backend === "raw"
        ? resolve(options.rawBackendPath ?? process.env.ARKREVERSE_RAW_INSPECTOR ?? joinWorkspace(nativeExecutableName("build/dev/native/arkr-raw-inspect")))
        : resolve(options.graphBackendPath ?? process.env.ARKREVERSE_ABCKIT_INSPECTOR ?? joinWorkspace(nativeExecutableName("build/dev/native/arkr-abckit-inspect")));
      const handshake = await probeBackend(backendPath, requirement);
      backends.push(handshake);
      if (handshake.status !== "ready") diagnostics.push({ code: `BACKEND_${handshake.status.toUpperCase()}`,
        severity: "error", message: `${requirement.backend} backend: ${handshake.message}` });
    }
  }
  const status = selected.decision !== "selected" ? "unsupported"
    : backends.some((backend) => backend.status !== "ready") ? "backend_unavailable" : "ready";
  return { schemaVersion: 1, kind: "profile-doctor-report", input, header,
    resolution: { decision: selected.decision, abcVersion: selected.abcVersion,
      runtimeCompatibility: selected.runtimeCompatibility, selectedProfileId: selected.selectedProfileId,
      candidateProfileIds: selected.candidateProfileIds, diagnostics: selected.diagnostics },
    profileBuildId: selected.profile?.manifest.buildId ?? null, capabilityCounts: counts, backends, status, diagnostics };
}

async function readBackendProfiles(): Promise<readonly LoadedBackendProfile[]> {
  const registryValue = parseObject(await readFile(registryPath, "utf8"), registryPath);
  if (registryValue.schemaVersion !== 1 || registryValue.kind !== "profile-registry" || !Array.isArray(registryValue.profiles)) {
    throw new Error(`Invalid profile registry: ${registryPath}`);
  }
  const output: LoadedBackendProfile[] = [];
  for (const entry of registryValue.profiles) {
    if (typeof entry !== "string") throw new Error("Profile registry entries must be strings");
    const manifestPath = controlledPath(profilesRoot, entry);
    const manifest = parseObject(await readFile(manifestPath, "utf8"), manifestPath) as unknown as BackendProfile;
    validateManifest(manifest, manifestPath);
    const directory = dirname(manifestPath);
    const semanticsPath = controlledPath(directory, manifest.components.semantics.path);
    const capabilitiesPath = controlledPath(directory, manifest.components.capabilities.path);
    const compatibilityPath = controlledPath(directory, manifest.components.compatibility.path);
    const [semanticsBytes, capabilitiesBytes, compatibilityBytes] = await Promise.all([
      readFile(semanticsPath), readFile(capabilitiesPath), readFile(compatibilityPath),
    ]);
    verifyDigest(semanticsBytes, manifest.components.semantics.sha256, "semantics", manifest.id);
    verifyDigest(capabilitiesBytes, manifest.components.capabilities.sha256, "capabilities", manifest.id);
    verifyDigest(compatibilityBytes, manifest.components.compatibility.sha256, "compatibility", manifest.id);
    const semantics = parseObject(semanticsBytes.toString("utf8"), semanticsPath);
    const capabilities = parseObject(capabilitiesBytes.toString("utf8"), capabilitiesPath) as unknown as ProfileCapabilities;
    const compatibility = parseObject(compatibilityBytes.toString("utf8"), compatibilityPath) as unknown as ProfileCompatibility;
    validateCompanions(manifest, semantics, capabilities, compatibility);
    const recoveryDigest = await hashPathBundle(manifest.components.recoveryRules.paths);
    if (recoveryDigest !== manifest.components.recoveryRules.sha256) throw new Error(
      `Profile ${manifest.id} recovery-rule digest is stale: expected ${manifest.components.recoveryRules.sha256}, got ${recoveryDigest}`);
    const buildId = profileBuildId(manifest.id, manifest.components.semantics.sha256,
      manifest.components.capabilities.sha256, manifest.components.compatibility.sha256, recoveryDigest);
    if (manifest.buildId !== buildId) throw new Error(`Profile ${manifest.id} buildId is stale: expected ${buildId}`);
    output.push({ manifest, capabilities, compatibility, directory, semanticsPath });
  }
  if (new Set(output.map((profile) => profile.manifest.id)).size !== output.length) throw new Error("Duplicate profile id");
  return output;
}

function validateManifest(value: BackendProfile, path: string): void {
  if (!isRecord(value) || value.schemaVersion !== 1 || value.kind !== "backend-profile" ||
      typeof value.id !== "string" || !/^sha256:[0-9a-f]{64}$/.test(value.buildId) ||
      !isRecord(value.host) || !isRecord(value.versionPolicy) || !Array.isArray(value.versionPolicy.analysisEpochs) ||
      !isRecord(value.components) || !Array.isArray(value.backendRequirements)) throw new Error(`Invalid backend profile: ${path}`);
  if (value.additionalRawHosts !== undefined && (!Array.isArray(value.additionalRawHosts) ||
      value.additionalRawHosts.some(host => !isRecord(host) ||
        !((host.os === "linux" && (host.arch === "x64" || host.arch === "arm64")) ||
          (host.os === "win32" && host.arch === "x64"))))) throw new Error(`Invalid Raw backend hosts: ${path}`);
  for (const component of [value.components.semantics, value.components.capabilities, value.components.compatibility]) {
    if (!isRecord(component) || typeof component.path !== "string" || typeof component.sha256 !== "string" ||
        !SHA256.test(component.sha256)) throw new Error(`Invalid component in backend profile: ${path}`);
  }
}

function validateCompanions(manifest: BackendProfile, semantics: Record<string, unknown>,
                            capabilities: ProfileCapabilities, compatibility: ProfileCompatibility): void {
  if (semantics.profileId !== manifest.id || semantics.kind !== "bytecode-semantics-catalog" || typeof semantics.isaVersion !== "string")
    throw new Error(`Profile ${manifest.id} semantics identity differs`);
  if (capabilities.schemaVersion !== 1 || capabilities.kind !== "profile-capabilities" ||
      capabilities.profileId !== manifest.id || !isRecord(capabilities.capabilities))
    throw new Error(`Profile ${manifest.id} capabilities identity differs`);
  for (const [key, declaration] of Object.entries(capabilities.capabilities)) {
    if (key.length === 0 || !isRecord(declaration) || !["unsupported", "experimental", "verified"].includes(String(declaration.status)) ||
        !Array.isArray(declaration.evidence)) throw new Error(`Profile ${manifest.id} has an invalid capability ${key}`);
    if (declaration.status === "verified" && declaration.evidence.length === 0)
      throw new Error(`Verified capability ${key} in ${manifest.id} has no evidence`);
  }
  if (compatibility.schemaVersion !== 1 || compatibility.kind !== "profile-compatibility" ||
      compatibility.profileId !== manifest.id || compatibility.analysisPolicy.selection !== "exact-epoch-only")
    throw new Error(`Profile ${manifest.id} compatibility identity differs`);
  const manifestVersions = manifest.versionPolicy.analysisEpochs.map((epoch) => epoch.abcVersion).sort();
  const compatibleVersions = [...compatibility.analysisPolicy.abcVersions].sort();
  if (JSON.stringify(manifestVersions) !== JSON.stringify(compatibleVersions) ||
      !compatibleVersions.includes(String(semantics.isaVersion))) throw new Error(`Profile ${manifest.id} epoch declarations differ`);
  for (const requirement of manifest.backendRequirements) {
    for (const capability of requirement.requiredCapabilities) {
      if (capabilities.capabilities[capability]?.status === undefined || capabilities.capabilities[capability]?.status === "unsupported")
        throw new Error(`Profile ${manifest.id} requires unavailable capability ${capability}`);
    }
  }
}

async function probeBackend(path: string, requirement: BackendRequirement): Promise<BackendHandshake> {
  const resolvedPath = resolveNativeExecutablePath(path);
  try { await access(resolvedPath, constants.X_OK); } catch {
    return handshake(requirement.backend, path, "missing", null, null, [], "executable is missing or not executable");
  }
  try {
    const invocation = resolveNativeInvocation(resolvedPath, ["--api-check"]);
    const { stdout } = await execFileAsync(invocation.file, invocation.args, { encoding: "utf8", timeout: 2_000,
      maxBuffer: 1024 * 1024, env: nativeSubprocessEnv() });
    const value = parseObject(stdout, `${path} --api-check`);
    const capabilities = Array.isArray(value.capabilities) && value.capabilities.every((item) => typeof item === "string")
      ? value.capabilities as string[] : [];
    const protocolVersion = typeof value.protocolVersion === "number" ? value.protocolVersion : null;
    const apiVersion = typeof value.apiVersion === "number" ? value.apiVersion : null;
    if (value.schemaVersion !== 1 || value.kind !== "backend-capabilities" || value.backend !== requirement.backend ||
        value.status !== "ready" || protocolVersion !== requirement.protocolVersion ||
        (requirement.apiVersion !== undefined && apiVersion !== requirement.apiVersion)) {
      return handshake(requirement.backend, path, "invalid", protocolVersion, apiVersion, capabilities,
        "capability handshake identity does not match the profile requirement");
    }
    const missing = requirement.requiredCapabilities.filter((capability) => !capabilities.includes(capability));
    return missing.length === 0
      ? handshake(requirement.backend, path, "ready", protocolVersion, apiVersion, capabilities, "capability handshake accepted")
      : handshake(requirement.backend, path, "invalid", protocolVersion, apiVersion, capabilities,
          `handshake is missing ${missing.join(", ")}`);
  } catch (error) {
    return handshake(requirement.backend, path, "failed", null, null, [], error instanceof Error ? error.message : String(error));
  }
}

function resolution(decision: ProfileResolution["decision"], profile: LoadedBackendProfile | null, messages: readonly string[],
                    candidates: readonly LoadedBackendProfile[], header: AbcHeaderProbe,
                    runtimeCompatibility: ProfileResolution["runtimeCompatibility"]): ProfileResolution {
  return { decision, abcVersion: header.versionText, runtimeCompatibility, selectedProfileId: profile?.manifest.id ?? null,
    candidateProfileIds: candidates.map((item) => item.manifest.id), diagnostics: messages.map((message) => ({
      code: decision === "unavailable" ? "PROFILE_UNAVAILABLE" : decision === "ambiguous" ? "PROFILE_AMBIGUOUS" :
        decision === "host_unsupported" ? "PROFILE_HOST_UNSUPPORTED" : "PROFILE_OVERRIDE_INVALID",
      severity: "error" as const, message,
    })), profile };
}

function handshake(backend: BackendHandshake["backend"], path: string, status: BackendHandshake["status"],
                   protocolVersion: number | null, apiVersion: number | null, capabilities: readonly string[],
                   message: string): BackendHandshake {
  return { backend, path, status, protocolVersion, apiVersion, capabilities, message };
}

function controlledPath(root: string, relative: string): string {
  const target = resolve(root, relative);
  if (target !== root && !target.startsWith(`${root}${sep}`)) throw new Error(`Profile path escapes its root: ${relative}`);
  return target;
}

function joinWorkspace(relative: string): string { return controlledPath(workspace, relative); }

function parseObject(text: string, source: string): Record<string, unknown> {
  let value: unknown;
  try { value = JSON.parse(text); } catch (error) {
    throw new Error(`Invalid JSON in ${source}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!isRecord(value)) throw new Error(`Expected a JSON object in ${source}`);
  return value;
}

function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function verifyDigest(bytes: Uint8Array, expected: string, component: string, profileId: string): void {
  const actual = createHash("sha256").update(bytes).digest("hex");
  if (actual === expected) return;
  const normalized = Buffer.from(Buffer.from(bytes).toString("utf8").replace(/\r\n/g, "\n"), "utf8");
  if (createHash("sha256").update(normalized).digest("hex") === expected) return;
  throw new Error(`Profile ${profileId} ${component} digest is stale: expected ${expected}, got ${actual}`);
}

async function hashPathBundle(paths: readonly string[]): Promise<string> {
  const digest = createHash("sha256");
  for (const relative of paths) {
    const path = controlledPath(workspace, relative);
    const raw = await readFile(path);
    const bytes = raw.includes(13) ? Buffer.from(raw.toString("utf8").replace(/\r\n/g, "\n"), "utf8") : raw;
    digest.update(relative); digest.update("\0"); digest.update(bytes); digest.update("\0");
  }
  return digest.digest("hex");
}

function profileBuildId(profileId: string, semantics: string, capabilities: string,
                        compatibility: string, recoveryRules: string): string {
  return `sha256:${createHash("sha256").update(
    `arkreverse.profile-build.v1\0${profileId}\0${semantics}\0${capabilities}\0${compatibility}\0${recoveryRules}`,
  ).digest("hex")}`;
}
