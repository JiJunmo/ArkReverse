#!/usr/bin/env node
import {
  analyzeAbcFile,
  analyzeGraphAbcSnapshot,
  analyzeRawAbcFile,
  analyzeRawAbcSnapshot,
  analyzePackageAbcs,
  AbcHeaderError,
  doctorAbcProfile,
  loadBackendProfiles,
  nativeExecutableName,
  resolveNativeExecutablePath,
  resolveRuntimeRoot,
  type AbcAnalysis,
  type AbcArtifactAnalysis,
  type AbcFunction,
  type GraphSnapshotV1,
  type RawAbcAnalysis,
  type RawAbcMethod,
  type RawSnapshotV1,
  type ProfileDoctorReport,
} from "@arkreverse/abckit";
import { runCorpusFixture, type CorpusReportV1 } from "@arkreverse/corpus";
import { formatBytes, HeadlessProjectSession, LegacyProjectMigrationService, LightweightProjectPreparationService,
  ProjectAnalysisPipeline, ProjectExportService, ProjectQueryError, ProjectQueryService, ProjectService,
  verifyProjectExport, rebuildProjectReferenceIndex,
  type LegacyMigrationPlanV1, type LightweightProjectPreparationResult, type PandaInstructionPageV1,
  type StreamingSourceExportResult,
  type ProjectAnalysisManifest, type ProjectAnalysisStageName, type ProjectFunctionResult,
  type ProjectExportContents, type ProjectExportResult, type ProjectExportVerification,
  type ProjectSearchPage, type ProjectStorageMode, type ProjectXrefResult } from "@arkreverse/application";
import { inspectPackage, type AnalysisSession, type ArtifactKind } from "@arkreverse/ingest";
import { PROTOCOL_VERSION } from "@arkreverse/protocol";
import { runMain as runMcpMain } from "@arkreverse/mcp-server";
import { runCleanupCommand } from "./cleanup.js";
import { printJavaScriptSource, printLowLevelSource, type JavaScriptSourceV1,
  type LowLevelSourceV1 } from "@arkreverse/printer";
import { analyzeSir, buildSirAst, graphSnapshotToSir, lowerSirWithDefaultCatalog, scheduleSir, structureSir,
  type SirAnalysisV1, type SirAstV1, type SirProgramV1, type SirScheduleV1, type SirStructureV1 } from "@arkreverse/sir";
import { access } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const workspaceRoot = resolveRuntimeRoot(import.meta.url);

export interface VersionInfo {
  readonly name: "ArkReverse";
  readonly version: string;
  readonly protocol: typeof PROTOCOL_VERSION;
  readonly status: "engineering-baseline";
}

export function getVersionInfo(): VersionInfo {
  return {
    name: "ArkReverse",
    version: "0.4.0",
    protocol: PROTOCOL_VERSION,
    status: "engineering-baseline",
  };
}

export async function runCli(args: readonly string[]): Promise<number> {
  const commandArgs = args[0] === "--" ? args.slice(1) : args;
  if (
    commandArgs.length === 0 ||
    commandArgs[0] === "hello" ||
    commandArgs[0] === "--version"
  ) {
    process.stdout.write(`${JSON.stringify(getVersionInfo())}\n`);
    return 0;
  }

  if (commandArgs[0] === "mcp") {
    try { await runMcpMain(commandArgs.slice(1)); return 0; }
    catch (error) {
      process.stderr.write(`arkreverse mcp: ${error instanceof Error ? error.message : String(error)}\n`);
      return 2;
    }
  }
  if (commandArgs[0] === "cleanup") return runCleanupCommand(commandArgs.slice(1));

  if (commandArgs[0] === "project" && commandArgs[1] === "create") {
    try {
      const options = parseProjectCreateArgs(commandArgs.slice(2));
      const service = await ProjectService.create(options.project, {
        name: options.name ?? basename(options.project).replace(/\.arkr$/, ""),
      });
      try {
        const summary = { schemaVersion: 1, kind: "project-summary", project: service.manifest,
          path: service.root };
        process.stdout.write(options.format === "json" ? `${JSON.stringify(summary, null, 2)}\n` :
          `Project: ${summary.project.name}\nID: ${summary.project.projectId}\nPath: ${summary.path}\n`);
      } finally { await service.close(); }
      return 0;
    } catch (error) {
      process.stderr.write(`arkreverse project create: ${error instanceof Error ? error.message : String(error)}\n`);
      return error instanceof CliUsageError ? 2 : 3;
    }
  }

  if (commandArgs[0] === "reindex") {
    try {
      const options = parseHeadlessProjectArgs(commandArgs.slice(1), false);
      const project = await ProjectService.openForAnalysis(options.project);
      const abort = new AbortController(), interrupt = () => abort.abort(new Error('Interrupted'));
      process.once('SIGINT', interrupt);
      try {
        const result = await rebuildProjectReferenceIndex(project, { workerPath: options.workerPath, signal: abort.signal });
        process.stdout.write(options.json ? `${JSON.stringify(result, null, 2)}\n` : formatLightweightPreparation(result));
      } finally { process.off('SIGINT', interrupt); await project.close(); }
      return 0;
    } catch (error) {
      process.stderr.write(`arkreverse reindex: ${error instanceof Error ? error.message : String(error)}\n`);
      return projectErrorExitCode(error);
    }
  }

  if (commandArgs[0] === "import") {
    try {
      const options = parseLightweightImportArgs(commandArgs.slice(1));
      const service = await openOrCreateProject(options.project, basename(options.input));
      const abort = new AbortController(); const onInterrupt = () => abort.abort(new Error("Interrupted"));
      process.once("SIGINT", onInterrupt);
      try {
        const result = await new LightweightProjectPreparationService(service).prepare({
          inputPath: options.input,
          ...(options.inputs.length > 1 ? { inputPaths: options.inputs } : {}),
          ...(options.append || options.inputs.length > 1 ? { append: true } : {}),
          workerPath: options.workerPath,
          buildIndex: options.buildIndex, signal: abort.signal,
        });
        process.stdout.write(options.format === "json" ? `${JSON.stringify(result, null, 2)}\n` :
          formatLightweightPreparation(result));
      } finally { process.off("SIGINT", onInterrupt); await service.close(); }
      return 0;
    } catch (error) {
      process.stderr.write(`arkreverse import: ${error instanceof Error ? error.message : String(error)}\n`);
      return projectErrorExitCode(error);
    }
  }

  if (commandArgs[0] === "packages") {
    try {
      const options = parseHeadlessProjectArgs(commandArgs.slice(1), false);
      const session = await HeadlessProjectSession.open(options.project, { readOnly: true, workerPath: options.workerPath });
      try {
        const packages = session.packages();
        if (options.json) {
          process.stdout.write(`${JSON.stringify({ projectId: session.summary.projectId, packages }, null, 2)}\n`);
        } else {
          for (const pkg of packages) {
            const missing = pkg.missingDependencies.length > 0
              ? ` missing=[${pkg.missingDependencies.map(dep => dep.bundleName ? `${dep.bundleName}/${dep.moduleName}` : dep.moduleName).join(", ")}]`
              : "";
            process.stdout.write(`${pkg.name} [${pkg.kind}] module=${pkg.moduleName ?? "-"} bundle=${pkg.bundleName ?? "-"} files=${pkg.fileCount} functions=${pkg.functionCount} id=${pkg.id}${missing}\n`);
          }
        }
      } finally { await session.close(); }
      return 0;
    } catch (error) {
      process.stderr.write(`arkreverse packages: ${error instanceof Error ? error.message : String(error)}\n`);
      return projectErrorExitCode(error);
    }
  }

  if (commandArgs[0] === "remove-package") {
    try {
      const options = parseHeadlessProjectArgs(commandArgs.slice(1), true);
      const service = await ProjectService.openForAnalysis(options.project);
      const abort = new AbortController(); const onInterrupt = () => abort.abort(new Error("Interrupted"));
      process.once("SIGINT", onInterrupt);
      try {
        const result = await new LightweightProjectPreparationService(service).removePackage({
          rootArtifactId: options.value as `sha256:${string}`,
          workerPath: options.workerPath,
          signal: abort.signal,
        });
        process.stdout.write(options.json ? `${JSON.stringify(result, null, 2)}\n` :
          `Removed package ${options.value}; remaining packages: ${result.artifacts.length}, cross-package edges: ${result.workspaceLink?.edgeCount ?? 0}\n`);
      } finally { process.off("SIGINT", onInterrupt); await service.close(); }
      return 0;
    } catch (error) {
      process.stderr.write(`arkreverse remove-package: ${error instanceof Error ? error.message : String(error)}\n`);
      return projectErrorExitCode(error);
    }
  }

  if (commandArgs[0] === "analyze-debug") {
    try {
      const options = parseProjectActionArgs(commandArgs.slice(1), true);
      const service = await openOrCreateProject(options.project, basename(options.input!));
      const index = await service.openIndex(); let pipeline: ProjectAnalysisPipeline | undefined;
      try {
        pipeline = await ProjectAnalysisPipeline.create(service, index, options.input!, {
          storagePolicy: { mode: options.storageMode ?? "debug",
            ...(options.minimumFreeBytes === undefined ? {} : { minimumFreeBytes: options.minimumFreeBytes }),
            ...(options.maximumProjectBytes === undefined ? {} : { maximumProjectBytes: options.maximumProjectBytes }) },
        });
        await pipeline.prepare();
        const manifest = await pipeline.run(options.throughStage === undefined ? {} : { throughStage: options.throughStage });
        writePipelineResult(manifest, options.format);
      } finally { await pipeline?.close(); index.close(); await service.close(); }
      return 0;
    } catch (error) {
      process.stderr.write(`arkreverse analyze-debug: ${error instanceof Error ? error.message : String(error)}\n`);
      return projectErrorExitCode(error);
    }
  }

  if (commandArgs[0] === "files") {
    try {
      const options = parseHeadlessProjectArgs(commandArgs.slice(1), false);
      const session = await HeadlessProjectSession.open(options.project,
        { readOnly: true, workerPath: options.workerPath });
      try {
        const result = session.listSourceUnits({ ...(options.cursor === undefined ? {} : { cursor: options.cursor }),
          ...(options.limit === undefined ? {} : { limit: options.limit }) });
        process.stdout.write(options.json ? `${JSON.stringify(result, null, 2)}\n` :
          `${result.items.map(item => `${item.logicalPath}\t${item.sourceUnitKey}`).join("\n")}\n`);
      } finally { await session.close(); }
      return 0;
    } catch (error) {
      process.stderr.write(`arkreverse files: ${error instanceof Error ? error.message : String(error)}\n`);
      return projectErrorExitCode(error);
    }
  }

  if (commandArgs[0] === "source") {
    try {
      const options = parseHeadlessProjectArgs(commandArgs.slice(1), true);
      const session = await HeadlessProjectSession.open(options.project,
        { workerPath: options.workerPath });
      try {
        const sourceUnitKey = resolveSourceUnitIdentifier(session, options.value!);
        const request = { sourceUnitKey, mode: options.mode };
        if (options.json) process.stdout.write(`${JSON.stringify(await session.getSource(request), null, 2)}\n`);
        else process.stdout.write((await session.getFinalSource(request)).view.text);
      } finally { await session.close(); }
      return 0;
    } catch (error) {
      process.stderr.write(`arkreverse source: ${error instanceof Error ? error.message : String(error)}\n`);
      return projectErrorExitCode(error);
    }
  }

  if (commandArgs[0] === "disasm") {
    try {
      const options = parseHeadlessProjectArgs(commandArgs.slice(1), true);
      const session = await HeadlessProjectSession.open(options.project,
        { readOnly: true, workerPath: options.workerPath });
      try {
        const result = await session.pandaPage({ functionEntityKey: options.value!,
          instructionOffset: options.offset ?? 0, instructionLimit: options.limit ?? 200 });
        process.stdout.write(options.json ? `${JSON.stringify(result, null, 2)}\n` : formatDisassembly(result));
      } finally { await session.close(); }
      return 0;
    } catch (error) {
      process.stderr.write(`arkreverse disasm: ${error instanceof Error ? error.message : String(error)}\n`);
      return projectErrorExitCode(error);
    }
  }

  if (commandArgs[0] === "export") {
    try {
      const options = parseExportArgs(commandArgs.slice(1));
      if (options.stream) {
        const session = await HeadlessProjectSession.open(options.project, { workerPath: options.workerPath });
        const abort = new AbortController(); const onInterrupt = () => abort.abort(new Error("Interrupted"));
        process.once("SIGINT", onInterrupt);
        try {
          const result = await session.exportSources({ destination: options.output,
            concurrency: options.concurrency, resume: options.resume, signal: abort.signal, mode: options.mode });
          process.stdout.write(options.json ? `${JSON.stringify(result, null, 2)}\n` : formatStreamingExport(result));
        } finally { process.off("SIGINT", onInterrupt); await session.close(); }
        return 0;
      }
      const service = await ProjectService.open(options.project);
      try {
        const result = await new ProjectExportService(service).export({ outputDirectory: options.output,
          contents: options.contents, ...(options.pipelineId === undefined ? {} : { pipelineId: options.pipelineId }) });
        process.stdout.write(options.json ? `${JSON.stringify(exportResultSummary(result), null, 2)}\n` :
          formatProjectExport(result));
      } finally { await service.close(); }
      return 0;
    } catch (error) {
      process.stderr.write(`arkreverse export: ${error instanceof Error ? error.message : String(error)}\n`);
      return projectErrorExitCode(error);
    }
  }

  if (commandArgs[0] === "verify") {
    try {
      const options = parseVerifyArgs(commandArgs.slice(1));
      const result = await verifyProjectExport(options.directory);
      process.stdout.write(options.json ? `${JSON.stringify(result, null, 2)}\n` : formatProjectVerification(result));
      return result.valid ? 0 : 4;
    } catch (error) {
      process.stderr.write(`arkreverse verify: ${error instanceof Error ? error.message : String(error)}\n`);
      return error instanceof CliUsageError ? 2 : 3;
    }
  }

  if (["function", "search", "xref"].includes(commandArgs[0] ?? "")) {
    const command = commandArgs[0] as "function" | "search" | "xref";
    try {
      const options = parseQueryArgs(command, commandArgs.slice(1));
      const isHeadless = options.pipelineId === undefined && await access(join(options.project,
        ".arkreverse/headless-context.json")).then(() => true).catch(() => false);
      if (isHeadless) {
        const session = await HeadlessProjectSession.open(options.project, { readOnly: true });
        try {
          const pageOptions = { ...(options.cursor === undefined ? {} : { cursor: options.cursor }),
            ...(options.limit === undefined ? {} : { limit: Math.min(options.limit, 500) }) };
          if (command === "search") {
            const page = session.searchPage(options.value, { ...pageOptions,
              ...(options.searchKind === undefined ? {} : { kind: options.searchKind }),
              ...(options.searchMode === undefined ? {} : { mode: options.searchMode }) });
            process.stdout.write(`${JSON.stringify(page, null, 2)}\n`); return 0;
          }
          const exact = session.indexedEntity(options.value);
          const candidates = exact === null ? session.searchPage(options.value, { mode: "exact", kind: "function", limit: 100 }).items
            : [{ ...exact.entity, baselineKey: exact.baselineKey }];
          if (candidates.length !== 1) {
            process.stdout.write(`${JSON.stringify({ resolution: candidates.length ? "ambiguous" : "not-found", candidates }, null, 2)}\n`);
            return 4;
          }
          const entity = candidates[0]!;
          const result = command === "xref" ? session.referencePage(entity.entityKey, { ...pageOptions,
            ...(options.direction === undefined ? {} : { direction: options.direction }),
            ...(options.relation === undefined ? {} : { relation: options.relation }),
            ...(options.certainty === undefined ? {} : { certainty: options.certainty }) })
            : { resolution: "found", entity, sourceUnits: session.sourceUnits().filter(unit =>
              [...unit.classes.flatMap(cls => [cls.constructor, ...cls.methods]), ...unit.functions, ...unit.internalFunctions]
                .some(fn => fn.entityKey === entity.entityKey)).map(unit => ({ sourceUnitKey: unit.sourceUnitKey, logicalPath: unit.logicalPath })) };
          process.stdout.write(`${JSON.stringify(result, null, 2)}\n`); return 0;
        } finally { await session.close(); }
      }
      const service = await ProjectService.open(options.project);
      const index = await service.openIndex();
      try {
        const queries = new ProjectQueryService(service, index);
        const result = command === "function" ? await queries.function({ identifier: options.value,
          ...(options.pipelineId === undefined ? {} : { pipelineId: options.pipelineId }),
          ...(options.runKey === undefined ? {} : { runKey: options.runKey }) })
          : command === "search" ? await queries.search({ text: options.value,
            ...(options.pipelineId === undefined ? {} : { pipelineId: options.pipelineId }),
            ...(options.searchKind === undefined ? {} : { kind: options.searchKind }),
            ...(options.searchMode === undefined ? {} : { mode: options.searchMode }),
            ...(options.cursor === undefined ? {} : { cursor: options.cursor }),
            ...(options.limit === undefined ? {} : { limit: options.limit }) })
          : await queries.xrefs({ identifier: options.value,
            ...(options.pipelineId === undefined ? {} : { pipelineId: options.pipelineId }),
            ...(options.direction === undefined ? {} : { direction: options.direction }),
            ...(options.relation === undefined ? {} : { relation: options.relation }),
            ...(options.certainty === undefined ? {} : { certainty: options.certainty }),
            ...(options.cursor === undefined ? {} : { cursor: options.cursor }),
            ...(options.limit === undefined ? {} : { limit: options.limit }) });
        process.stdout.write(options.format === "json" ? `${JSON.stringify(result, null, 2)}\n` :
          command === "function" ? formatFunctionQuery(result as ProjectFunctionResult) :
          command === "search" ? formatSearchQuery(result as ProjectSearchPage) :
          formatXrefQuery(result as ProjectXrefResult));
        return "resolution" in result && result.resolution !== "found" ? 4 : 0;
      } finally { index.close(); await service.close(); }
    } catch (error) {
      process.stderr.write(`arkreverse ${command}: ${error instanceof Error ? error.message : String(error)}\n`);
      return projectErrorExitCode(error);
    }
  }

  if (["storage", "clean"].includes(commandArgs[0] ?? "")) {
    const command = commandArgs[0]!;
    try {
      const options = parseProjectActionArgs(commandArgs.slice(1), false);
      const service = await ProjectService.open(options.project);
      const index = await service.openIndex();
      let pipeline: ProjectAnalysisPipeline | undefined;
      try {
        const selected = await selectPipeline(service, options.pipelineId);
        pipeline = await ProjectAnalysisPipeline.open(service, index, selected.pipelineId);
        if (command === "storage") {
          const measurement = await pipeline.storageReport();
          const result = { schemaVersion: 1, kind: "project-storage-report",
            pipelineId: pipeline.manifest.pipelineId, policy: pipeline.manifest.storage?.policy, measurement };
          process.stdout.write(options.format === "json" ? `${JSON.stringify(result, null, 2)}\n`
            : formatStorageReport(result));
        } else {
          const cleanup = await pipeline.cleanup(options.storageMode, options.execute);
          process.stdout.write(options.format === "json" ? `${JSON.stringify(cleanup, null, 2)}\n`
            : formatCleanup(cleanup));
          if (!cleanup.allowed) return 4;
        }
      } finally { await pipeline?.close(); index.close(); await service.close(); }
      return 0;
    } catch (error) {
      process.stderr.write(`arkreverse ${command}: ${error instanceof Error ? error.message : String(error)}\n`);
      return projectErrorExitCode(error);
    }
  }

  if (commandArgs[0] === "migrate") {
    try {
      const options = parseMigrationArgs(commandArgs.slice(1));
      const service = await ProjectService.open(options.project);
      try {
        const migration = new LegacyProjectMigrationService(service);
        if (options.action === "plan") {
          const result = await migration.plan({ mode: options.mode,
            ...(options.pipelineId === undefined ? {} : { pipelineId: options.pipelineId }) });
          process.stdout.write(options.json ? `${JSON.stringify(result, null, 2)}\n` : formatMigrationPlan(result));
          return result.allowed ? 0 : 4;
        }
        const result = await migration.execute({ planId: options.planId!, mode: options.mode,
          ...(options.pipelineId === undefined ? {} : { pipelineId: options.pipelineId }) });
        process.stdout.write(options.json ? `${JSON.stringify(result, null, 2)}\n` :
          `Migration: ${result.migrationId}\nVerified: yes\nReclaimed: ${formatBytes(result.reclaimedBytes)}\n` +
          `Removed paths: ${result.removedPaths}\nReport: ${result.reportPath}\n` +
          `Metadata backup: ${result.metadataBackupPath}\n`);
        return 0;
      } finally { await service.close(); }
    } catch (error) {
      process.stderr.write(`arkreverse migrate: ${error instanceof Error ? error.message : String(error)}\n`);
      return error instanceof CliUsageError ? 2 : 3;
    }
  }

  if (["analyze", "resume", "status", "cancel"].includes(commandArgs[0] ?? "")) {
    const command = commandArgs[0]!;
    try {
      const options = parseProjectActionArgs(commandArgs.slice(1), false);
      const service = await ProjectService.open(options.project);
      if (command === "status") {
        try {
          const pipelines = await ProjectAnalysisPipeline.list(service);
          const selected = options.pipelineId === undefined ? pipelines :
            pipelines.filter((pipeline) => pipeline.pipelineId === options.pipelineId);
          if (options.pipelineId !== undefined && selected.length === 0) throw new Error(`Pipeline not found: ${options.pipelineId}`);
          if (options.format === "json") process.stdout.write(`${JSON.stringify({ schemaVersion: 1,
            kind: "project-analysis-status", project: service.manifest, pipelines: selected }, null, 2)}\n`);
          else process.stdout.write(selected.length === 0 ? "No analysis pipelines.\n" :
            selected.map(formatPipeline).join("\n"));
        } finally { await service.close(); }
        return 0;
      }
      const index = await service.openIndex();
      let pipeline: ProjectAnalysisPipeline | undefined;
      try {
        const selected = await selectPipeline(service, options.pipelineId);
        pipeline = await ProjectAnalysisPipeline.open(service, index, selected.pipelineId);
        if (command === "cancel") {
          const cancelled = await pipeline.cancel();
          writePipelineResult(pipeline.manifest, options.format);
          return cancelled ? 130 : 4;
        }
        let interrupted = false;
        const onInterrupt = () => { interrupted = true; void pipeline?.cancel(); };
        process.once("SIGINT", onInterrupt);
        try {
          const manifest = await pipeline.run(options.throughStage === undefined ? {} : {
            throughStage: options.throughStage,
          });
          writePipelineResult(manifest, options.format);
          const requestedStageComplete = options.throughStage !== undefined &&
            manifest.stages.find((stage) => stage.name === options.throughStage)?.state === "completed";
          return manifest.state === "completed" || requestedStageComplete ? 0 :
            manifest.state === "cancelled" ? 130 : 4;
        } catch (error) {
          if (interrupted || pipeline.manifest.state === "cancelled") {
            writePipelineResult(pipeline.manifest, options.format); return 130;
          }
          throw error;
        } finally { process.off("SIGINT", onInterrupt); }
      } finally {
        await pipeline?.close(); index.close(); await service.close();
      }
    } catch (error) {
      process.stderr.write(`arkreverse ${command}: ${error instanceof Error ? error.message : String(error)}\n`);
      return projectErrorExitCode(error);
    }
  }

  if (commandArgs[0] === "inspect") {
    try {
      const options = parseInspectArgs(commandArgs.slice(1));
      const session = await inspectPackage(options.input);
      const abcAnalyses = options.analyzeAbc ? await analyzePackageAbcs(options.input, session) : [];
      process.stdout.write(options.format === "json"
        ? `${JSON.stringify(options.analyzeAbc ? { ...session, abcAnalyses } : session, null, 2)}\n`
        : `${formatInspection(session)}${formatAbcArtifacts(abcAnalyses)}`);
      const hasError = session.package.diagnostics.some((diagnostic) => diagnostic.severity === "error") ||
        abcAnalyses.some(({ analysis }) => analysis.diagnostics.length > 0 ||
          allFunctions(analysis).some((functionInfo) => functionInfo.graphStatus !== "decoded"));
      return hasError ? 4 : 0;
    } catch (error) {
      process.stderr.write(`arkreverse inspect: ${error instanceof Error ? error.message : String(error)}\n`);
      return error instanceof CliUsageError ? 2 : error instanceof AbcHeaderError && error.code === "PROFILE_UNAVAILABLE" ? 4 : 3;
    }
  }

  if (commandArgs[0] === "profiles") {
    try {
      const format = parseFormatOnly(commandArgs.slice(1), "usage: arkreverse profiles [--format json]");
      const profiles = (await loadBackendProfiles()).map(({ manifest, capabilities, compatibility }) => ({
        id: manifest.id,
        buildId: manifest.buildId,
        host: manifest.host,
        abcVersions: compatibility.analysisPolicy.abcVersions,
        apiLevels: compatibility.analysisPolicy.apiLevels,
        runtimeRange: compatibility.runtimePolicy,
        capabilityCounts: countCapabilities(capabilities.capabilities),
      }));
      process.stdout.write(format === "json" ? `${JSON.stringify({ schemaVersion: 1, profiles }, null, 2)}\n`
        : `${profiles.map((profile) => `${profile.id}\n  ABC: ${profile.abcVersions.join(", ")}\n` +
          `  API: ${profile.apiLevels.map((item) => `${item.minimum}-${item.maximum}`).join(", ")}\n` +
          `  Capabilities: ${profile.capabilityCounts.verified} verified, ${profile.capabilityCounts.experimental} experimental, ` +
          `${profile.capabilityCounts.unsupported} unsupported`).join("\n")}\n`);
      return 0;
    } catch (error) {
      process.stderr.write(`arkreverse profiles: ${error instanceof Error ? error.message : String(error)}\n`);
      return error instanceof CliUsageError ? 2 : 3;
    }
  }

  if (commandArgs[0] === "doctor") {
    try {
      const options = parseDoctorArgs(commandArgs.slice(1));
      const report = await doctorAbcProfile(options.input,
        options.profileId === undefined ? {} : { profileId: options.profileId });
      process.stdout.write(options.format === "json" ? `${JSON.stringify(report, null, 2)}\n` : formatDoctor(report));
      return report.status === "ready" ? 0 : 4;
    } catch (error) {
      process.stderr.write(`arkreverse doctor: ${error instanceof Error ? error.message : String(error)}\n`);
      return error instanceof CliUsageError ? 2 : error instanceof AbcHeaderError ? 4 : 3;
    }
  }

  if (commandArgs[0] === "corpus") {
    try {
      const options = parseCorpusArgs(commandArgs.slice(1));
      const report = await runCorpusFixture(workspaceRoot, options.fixtureId);
      process.stdout.write(options.format === "json" ? `${JSON.stringify(report, null, 2)}\n` : formatCorpusReport(report));
      return report.verdict === "passed" ? 0 : 4;
    } catch (error) {
      process.stderr.write(`arkreverse corpus: ${error instanceof Error ? error.message : String(error)}\n`);
      return error instanceof CliUsageError ? 2 : 3;
    }
  }

  if (commandArgs[0] === "abc") {
    try {
      const options = parseAbcArgs(commandArgs.slice(1));
      const analysis = options.mode === "raw" ? await analyzeRawAbcFile(options.input)
        : options.mode === "snapshot" ? await analyzeRawAbcSnapshot(options.input)
        : options.mode === "graph-snapshot" ? await analyzeGraphAbcSnapshot(options.input)
        : options.mode === "sir" ? await lowerSirWithDefaultCatalog(
          graphSnapshotToSir(await analyzeGraphAbcSnapshot(options.input)))
        : options.mode === "analysis" ? analyzeSir(await lowerSirWithDefaultCatalog(
          graphSnapshotToSir(await analyzeGraphAbcSnapshot(options.input))))
        : options.mode === "schedule" ? await createSirSchedule(options.input)
        : options.mode === "structure" ? await createSirStructure(options.input)
        : options.mode === "ast" ? await createSirAst(options.input)
        : options.mode === "source" ? await createLowLevelSource(options.input)
        : options.mode === "javascript" ? await createJavaScriptSource(options.input)
        : await analyzeAbcFile(options.input);
      process.stdout.write(options.format === "json"
        ? `${JSON.stringify(analysis, null, 2)}\n`
        : options.mode === "raw" ? formatRawAbcAnalysis(analysis as RawAbcAnalysis)
        : options.mode === "snapshot" ? formatRawSnapshot(analysis as RawSnapshotV1)
        : options.mode === "graph-snapshot" ? formatGraphSnapshot(analysis as GraphSnapshotV1)
        : options.mode === "sir" ? formatSirProgram(analysis as SirProgramV1)
        : options.mode === "analysis" ? formatSirAnalysis(analysis as SirAnalysisV1)
        : options.mode === "schedule" ? formatSirSchedule(analysis as SirScheduleV1)
        : options.mode === "structure" ? formatSirStructure(analysis as SirStructureV1)
        : options.mode === "ast" ? formatSirAst(analysis as SirAstV1)
        : options.mode === "source" ? (analysis as LowLevelSourceV1).text
        : options.mode === "javascript" ? (analysis as JavaScriptSourceV1).text
        : formatAbcAnalysis(analysis as AbcAnalysis));
      const partialSnapshot = options.mode === "javascript" ? (analysis as JavaScriptSourceV1).status !== "complete"
        : options.mode === "source" ? (analysis as LowLevelSourceV1).status === "analysis_only"
        : options.mode === "ast" ? ((analysis as SirAstV1).sirStatus !== "complete" ||
        (analysis as SirAstV1).sirSemantics !== "complete" ||
        (analysis as SirAstV1).coverage.degradedRegions > 0 ||
        (analysis as SirAstV1).coverage.unclassifiedTransfers > 0 ||
        (analysis as SirAstV1).coverage.unresolvedPhiOperands > 0)
        : options.mode === "structure" ? ((analysis as SirStructureV1).sirStatus !== "complete" ||
        (analysis as SirStructureV1).sirSemantics !== "complete" ||
        (analysis as SirStructureV1).coverage.degradedRegions > 0 ||
        (analysis as SirStructureV1).coverage.unclassifiedTransfers > 0)
        : options.mode === "schedule" ? ((analysis as SirScheduleV1).sirStatus !== "complete" ||
        (analysis as SirScheduleV1).sirSemantics !== "complete")
        : options.mode === "analysis" ? ((analysis as SirAnalysisV1).sirStatus !== "complete" ||
        (analysis as SirAnalysisV1).sirSemantics !== "complete")
        : options.mode === "sir" ? ((analysis as SirProgramV1).status !== "complete" ||
        (analysis as SirProgramV1).semantics !== "complete")
        : (options.mode === "snapshot" || options.mode === "graph-snapshot") &&
          (analysis as RawSnapshotV1 | GraphSnapshotV1).status.result !== "complete";
      const hasDiagnostics = "diagnostics" in analysis && analysis.diagnostics.length > 0;
      return !hasDiagnostics && !partialSnapshot ? 0 : 4;
    } catch (error) {
      process.stderr.write(`arkreverse abc: ${error instanceof Error ? error.message : String(error)}\n`);
      return error instanceof CliUsageError ? 2 : error instanceof AbcHeaderError && error.code === "PROFILE_UNAVAILABLE" ? 4 : 3;
    }
  }

  process.stderr.write(`Unknown command: ${commandArgs[0]}\n`);
  return 2;
}

interface InspectOptions {
  readonly input: string;
  readonly format: "text" | "json";
  readonly analyzeAbc: boolean;
}

class CliUsageError extends Error {}

interface LightweightImportCliOptions {
  readonly input: string;
  readonly inputs: readonly string[];
  readonly append: boolean;
  readonly project: string;
  readonly workerPath: string;
  readonly buildIndex: boolean;
  readonly format: "text" | "json";
}

interface HeadlessProjectCliOptions {
  readonly mode: "readable-js" | "low-level-js";
  readonly project: string;
  readonly workerPath: string;
  readonly value?: string;
  readonly cursor?: string;
  readonly limit?: number;
  readonly offset?: number;
  readonly json: boolean;
}

interface ProjectActionOptions {
  readonly project: string;
  readonly input?: string;
  readonly pipelineId?: string;
  readonly throughStage?: ProjectAnalysisStageName;
  readonly storageMode?: ProjectStorageMode;
  readonly minimumFreeBytes?: number;
  readonly maximumProjectBytes?: number;
  readonly execute: boolean;
  readonly format: "text" | "json";
}

interface QueryCliOptions {
  readonly project: string;
  readonly value: string;
  readonly pipelineId?: string;
  readonly runKey?: string;
  readonly searchKind?: string;
  readonly searchMode?: "exact" | "prefix" | "substring" | "fulltext";
  readonly direction?: "incoming" | "outgoing" | "both";
  readonly relation?: string;
  readonly certainty?: "exact" | "candidate" | "unresolved";
  readonly cursor?: string;
  readonly limit?: number;
  readonly format: "text" | "json";
}

interface ExportCliOptions {
  readonly mode: "readable-js" | "low-level-js";
  readonly project: string;
  readonly output: string;
  readonly pipelineId?: string;
  readonly contents: ProjectExportContents;
  readonly json: boolean;
  readonly stream: boolean;
  readonly workerPath: string;
  readonly concurrency: number;
  readonly resume: boolean;
}

function parseLightweightImportArgs(args: readonly string[]): LightweightImportCliOptions {
  const inputs: string[] = []; let project: string | undefined; let append = false;
  let workerPath = defaultRawWorkerPath(); let buildIndex = true; let format: "text" | "json" = "text";
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === "--project") {
      const value = args[++index]; if (value === undefined) throw new CliUsageError("--project expects a path");
      project = resolve(value);
    } else if (argument === "--worker") {
      const value = args[++index]; if (value === undefined) throw new CliUsageError("--worker expects a path");
      workerPath = resolve(value);
    } else if (argument === "--append") append = true;
    else if (argument === "--no-index") buildIndex = false;
    else if (argument === "--json") format = "json";
    else if (argument === "--format" && args[index + 1] === "json") { format = "json"; index += 1; }
    else if (["--storage-mode", "--min-free-gib", "--max-project-gib", "--through"].includes(argument ?? "")) {
      throw new CliUsageError(`${argument} belongs to the legacy full pipeline; use arkreverse analyze-debug`);
    } else if (argument?.startsWith("-")) throw new CliUsageError(`unknown option ${argument}`);
    else if (argument !== undefined) inputs.push(resolve(argument));
  }
  if (inputs.length === 0 || project === undefined) throw new CliUsageError(
    "usage: arkreverse import <abc|hap|app|hsp|zip> [more-packages...] --project <project.arkr> [--append] [--worker PATH] [--no-index] [--format json]");
  const primary = inputs.find(item => /\.(hap|app)$/i.test(item)) ?? inputs[0]!;
  const ordered = inputs.length > 1 ? [primary, ...inputs.filter(item => item !== primary)] : inputs;
  return { input: primary, inputs: ordered, append, project, workerPath, buildIndex, format };
}

function parseHeadlessProjectArgs(args: readonly string[], requiresValue: boolean): HeadlessProjectCliOptions {
  let mode: "readable-js" | "low-level-js" = "readable-js";
  let project: string | undefined; let value: string | undefined; let cursor: string | undefined;
  let limit: number | undefined; let offset: number | undefined; let json = false;
  let workerPath = defaultRawWorkerPath();
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === "--project") {
      const item = args[++index]; if (item === undefined) throw new CliUsageError("--project expects a path");
      project = resolve(item);
    } else if (argument === "--worker") {
      const item = args[++index]; if (item === undefined) throw new CliUsageError("--worker expects a path");
      workerPath = resolve(item);
    } else if (argument === "--cursor") {
      cursor = args[++index]; if (cursor === undefined) throw new CliUsageError("--cursor expects a value");
    } else if (argument === "--limit") {
      limit = boundedCliInteger(args[++index], "--limit", 1, 500);
    } else if (argument === "--offset") {
      offset = boundedCliInteger(args[++index], "--offset", 0, Number.MAX_SAFE_INTEGER);
    } else if (argument === "--source-mode") {
      const value = args[++index];
      if (value !== "readable-js" && value !== "low-level-js") throw new CliUsageError("--source-mode expects readable-js or low-level-js");
      mode = value;
    } else if (argument === "--json" || argument === "--format" && args[index + 1] === "json") {
      json = true; if (argument === "--format") index += 1;
    } else if (argument?.startsWith("-")) throw new CliUsageError(`unknown option ${argument}`);
    else if (value === undefined && argument !== undefined) value = argument;
    else if (argument !== undefined) throw new CliUsageError(`unexpected argument ${argument}`);
  }
  if (project === undefined || requiresValue && value === undefined) throw new CliUsageError(
    `usage: arkreverse ${requiresValue ? "<source|disasm> <identity>" : "files"} --project <project.arkr> [options]`);
  return { project, workerPath, json, mode, ...(value === undefined ? {} : { value }),
    ...(cursor === undefined ? {} : { cursor }), ...(limit === undefined ? {} : { limit }),
    ...(offset === undefined ? {} : { offset }) };
}

function boundedCliInteger(value: string | undefined, option: string, minimum: number, maximum: number): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new CliUsageError(`${option} expects an integer between ${minimum} and ${maximum}`);
  }
  return parsed;
}

function parseExportArgs(args: readonly string[]): ExportCliOptions {
  let mode: "readable-js" | "low-level-js" = "readable-js";
  let project: string | undefined; let output: string | undefined; let pipelineId: string | undefined;
  let contents: ProjectExportContents = "mixed"; let json = false; let stream = false; let resume = false;
  let workerPath = defaultRawWorkerPath(); let concurrency = 4;
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === "--project") {
      const value = args[++index]; if (value === undefined) throw new CliUsageError("--project expects a path");
      project = resolve(value);
    } else if (argument === "--out") {
      const value = args[++index]; if (value === undefined) throw new CliUsageError("--out expects a path");
      output = resolve(value);
    } else if (argument === "--pipeline") {
      pipelineId = args[++index]; if (pipelineId === undefined) throw new CliUsageError("--pipeline expects an ID");
    } else if (argument === "--stream") stream = true;
    else if (argument === "--resume") resume = true;
    else if (argument === "--worker") {
      const value = args[++index]; if (value === undefined) throw new CliUsageError("--worker expects a path");
      workerPath = resolve(value);
    } else if (argument === "--concurrency") {
      concurrency = boundedCliInteger(args[++index], "--concurrency", 1, 16);
    } else if (argument === "--format" || argument === "--contents") {
      const value = args[++index];
      if (value !== "source" && value !== "mixed" && value !== "analysis")
        throw new CliUsageError(`${argument} expects source, mixed, or analysis`);
      contents = value;
    } else if (argument === "--source-mode") {
      const value = args[++index];
      if (value !== "readable-js" && value !== "low-level-js") throw new CliUsageError("--source-mode expects readable-js or low-level-js");
      mode = value;
    } else if (argument === "--json") json = true;
    else throw new CliUsageError(argument?.startsWith("-") ? `unknown option ${argument}` : `unexpected argument ${argument}`);
  }
  if (project === undefined || output === undefined) throw new CliUsageError(
    "usage: arkreverse export --project <project.arkr> --out <directory> [--stream --concurrency N --resume] [--json]");
  if (stream && (pipelineId !== undefined || contents !== "mixed")) {
    throw new CliUsageError("--stream exports final source and compact metadata; --pipeline/--contents apply only to legacy exports");
  }
  return { project, output, contents, json, stream, workerPath, concurrency, resume, mode,
    ...(pipelineId === undefined ? {} : { pipelineId }) };
}

function parseVerifyArgs(args: readonly string[]): { readonly directory: string; readonly json: boolean } {
  let directory: string | undefined; let json = false;
  for (const argument of args) {
    if (argument === "--json") json = true;
    else if (argument.startsWith("-")) throw new CliUsageError(`unknown option ${argument}`);
    else if (directory === undefined) directory = resolve(argument);
    else throw new CliUsageError(`unexpected argument ${argument}`);
  }
  if (directory === undefined) throw new CliUsageError("usage: arkreverse verify <export-directory> [--json]");
  return { directory, json };
}

function parseProjectCreateArgs(args: readonly string[]): { readonly project: string; readonly name?: string;
  readonly format: "text" | "json" } {
  let project: string | undefined; let name: string | undefined; let format: "text" | "json" = "text";
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === "--name") { name = args[++index]; if (name === undefined) throw new CliUsageError("--name expects text"); }
    else if (argument === "--json") format = "json";
    else if (argument === "--format" && args[index + 1] === "json") { format = "json"; index += 1; }
    else if (argument?.startsWith("-")) throw new CliUsageError(`unknown option ${argument}`);
    else if (project === undefined && argument !== undefined) project = resolve(argument);
    else if (argument !== undefined) throw new CliUsageError(`unexpected argument ${argument}`);
  }
  if (project === undefined) throw new CliUsageError("usage: arkreverse project create <project.arkr> [--name NAME] [--format json]");
  return { project, format, ...(name === undefined ? {} : { name }) };
}

function parseMigrationArgs(args: readonly string[]): { readonly action: "plan" | "execute";
  readonly project: string; readonly pipelineId?: string; readonly mode: "standard" | "source";
  readonly planId?: string; readonly json: boolean } {
  const action = args[0];
  if (action !== "plan" && action !== "execute") throw new CliUsageError(
    "usage: arkreverse migrate <plan|execute> --project <project.arkr> [--pipeline ID] [--mode standard|source] [--plan ID] [--json]");
  let project: string | undefined; let pipelineId: string | undefined; let planId: string | undefined;
  let mode: "standard" | "source" = "standard"; let json = false;
  for (let index = 1; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === "--project") { const value = args[++index];
      if (value === undefined) throw new CliUsageError("--project expects a path"); project = resolve(value); }
    else if (argument === "--pipeline") { pipelineId = args[++index];
      if (pipelineId === undefined) throw new CliUsageError("--pipeline expects an ID"); }
    else if (argument === "--plan") { planId = args[++index];
      if (planId === undefined) throw new CliUsageError("--plan expects an ID"); }
    else if (argument === "--mode") { const value = args[++index];
      if (value !== "standard" && value !== "source") throw new CliUsageError("--mode expects standard or source");
      mode = value; }
    else if (argument === "--json") json = true;
    else throw new CliUsageError(`unknown option ${argument ?? ""}`);
  }
  if (project === undefined) throw new CliUsageError("migrate requires --project");
  if (action === "execute" && planId === undefined) throw new CliUsageError("migrate execute requires --plan from a fresh preview");
  if (action === "plan" && planId !== undefined) throw new CliUsageError("--plan is only valid with migrate execute");
  return { action, project, mode, json, ...(pipelineId === undefined ? {} : { pipelineId }),
    ...(planId === undefined ? {} : { planId }) };
}

function parseProjectActionArgs(args: readonly string[], requiresInput: boolean): ProjectActionOptions {
  let project: string | undefined; let input: string | undefined; let pipelineId: string | undefined;
  let throughStage: ProjectAnalysisStageName | undefined;
  let storageMode: ProjectStorageMode | undefined; let minimumFreeBytes: number | undefined;
  let maximumProjectBytes: number | undefined; let execute = false;
  let format: "text" | "json" = "text";
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === "--project") {
      const value = args[++index]; if (value === undefined) throw new CliUsageError("--project expects a path"); project = resolve(value);
    } else if (argument === "--pipeline") {
      pipelineId = args[++index]; if (pipelineId === undefined) throw new CliUsageError("--pipeline expects an ID");
    } else if (argument === "--through") {
      const value = args[++index];
      const normalized = value === "raw-graph" ? "raw" : value;
      if (normalized === undefined || !["inspect", "profile", "raw", "cfg", "application-cfg", "sir",
        "module-bindings", "recovery-context", "source", "index"].includes(normalized)) {
        throw new CliUsageError("--through expects a project analysis stage");
      }
      throughStage = normalized as ProjectAnalysisStageName;
    } else if (argument === "--storage-mode") {
      const value = args[++index];
      if (value !== "debug" && value !== "standard" && value !== "source") {
        throw new CliUsageError("--storage-mode expects debug, standard, or source");
      }
      storageMode = value;
    } else if (argument === "--min-free-gib") {
      minimumFreeBytes = gibibytes(args[++index], "--min-free-gib", true);
    } else if (argument === "--max-project-gib") {
      maximumProjectBytes = gibibytes(args[++index], "--max-project-gib", false);
    } else if (argument === "--execute") {
      execute = true;
    } else if (argument === "--all") {
      // Full-project analysis is the default. The flag is accepted for parity with the documented CLI.
    } else if (argument === "--json") format = "json";
    else if (argument === "--format" && args[index + 1] === "json") { format = "json"; index += 1; }
    else if (argument?.startsWith("-")) throw new CliUsageError(`unknown option ${argument}`);
    else if (input === undefined && argument !== undefined) input = resolve(argument);
    else if (argument !== undefined) throw new CliUsageError(`unexpected argument ${argument}`);
  }
  if (project === undefined || (requiresInput && input === undefined)) throw new CliUsageError(requiresInput
    ? "usage: arkreverse import <abc|hap|app|hsp|zip> --project <project.arkr> [--storage-mode MODE] [--min-free-gib N] [--max-project-gib N] [--format json]"
    : "usage: arkreverse <analyze|resume|status|cancel|storage|clean> --project <project.arkr> [--pipeline ID] [--format json]");
  return { project, format, ...(input === undefined ? {} : { input }),
    ...(pipelineId === undefined ? {} : { pipelineId }),
    ...(throughStage === undefined ? {} : { throughStage }),
    ...(storageMode === undefined ? {} : { storageMode }),
    ...(minimumFreeBytes === undefined ? {} : { minimumFreeBytes }),
    ...(maximumProjectBytes === undefined ? {} : { maximumProjectBytes }), execute };
}

function parseQueryArgs(command: "function" | "search" | "xref", args: readonly string[]): QueryCliOptions {
  let project: string | undefined; let value: string | undefined; let pipelineId: string | undefined;
  let runKey: string | undefined; let searchKind: string | undefined;
  let searchMode: QueryCliOptions["searchMode"]; let direction: QueryCliOptions["direction"];
  let relation: string | undefined; let certainty: QueryCliOptions["certainty"];
  let cursor: string | undefined; let limit: number | undefined; let format: "text" | "json" = "text";
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === "--project") {
      const item = args[++index]; if (item === undefined) throw new CliUsageError("--project expects a path");
      project = resolve(item);
    } else if (argument === "--pipeline") {
      pipelineId = args[++index]; if (pipelineId === undefined) throw new CliUsageError("--pipeline expects an ID");
    } else if (argument === "--run" && command === "function") {
      runKey = args[++index]; if (runKey === undefined) throw new CliUsageError("--run expects an ID");
    } else if (argument === "--kind" && command === "search") {
      searchKind = args[++index]; if (searchKind === undefined) throw new CliUsageError("--kind expects a value");
    } else if (argument === "--mode" && command === "search") {
      const item = args[++index];
      if (item !== "exact" && item !== "prefix" && item !== "substring" && item !== "fulltext")
        throw new CliUsageError("--mode expects exact, prefix, substring, or fulltext");
      searchMode = item;
    } else if (argument === "--direction" && command === "xref") {
      const item = args[++index];
      if (item !== "incoming" && item !== "outgoing" && item !== "both")
        throw new CliUsageError("--direction expects incoming, outgoing, or both");
      direction = item;
    } else if (argument === "--relation" && command === "xref") {
      relation = args[++index]; if (relation === undefined) throw new CliUsageError("--relation expects a value");
    } else if (argument === "--certainty" && command === "xref") {
      const item = args[++index];
      if (item !== "exact" && item !== "candidate" && item !== "unresolved")
        throw new CliUsageError("--certainty expects exact, candidate, or unresolved");
      certainty = item;
    } else if (argument === "--cursor" && command !== "function") {
      cursor = args[++index]; if (cursor === undefined) throw new CliUsageError("--cursor expects a value");
    } else if (argument === "--limit" && command !== "function") {
      const item = Number(args[++index]);
      if (!Number.isSafeInteger(item) || item < 1 || item > 1_000)
        throw new CliUsageError("--limit expects an integer between 1 and 1000");
      limit = item;
    } else if (argument === "--json") format = "json";
    else if (argument === "--format" && args[index + 1] === "json") { format = "json"; index += 1; }
    else if (argument?.startsWith("-")) throw new CliUsageError(`unknown option ${argument}`);
    else if (value === undefined && argument !== undefined) value = argument;
    else if (argument !== undefined) throw new CliUsageError(`unexpected argument ${argument}`);
  }
  if (project === undefined || value === undefined) throw new CliUsageError(
    `usage: arkreverse ${command} <${command === "search" ? "query" : "entity-key-or-name"}> --project <project.arkr> [--pipeline ID] [--format json]`);
  return { project, value, format, ...(pipelineId === undefined ? {} : { pipelineId }),
    ...(runKey === undefined ? {} : { runKey }), ...(searchKind === undefined ? {} : { searchKind }),
    ...(searchMode === undefined ? {} : { searchMode }), ...(direction === undefined ? {} : { direction }),
    ...(relation === undefined ? {} : { relation }), ...(certainty === undefined ? {} : { certainty }),
    ...(cursor === undefined ? {} : { cursor }), ...(limit === undefined ? {} : { limit }) };
}

function gibibytes(value: string | undefined, option: string, zeroAllowed: boolean): number {
  const number = Number(value);
  if (!Number.isFinite(number) || number < (zeroAllowed ? 0 : Number.MIN_VALUE)) {
    throw new CliUsageError(`${option} expects ${zeroAllowed ? "a non-negative" : "a positive"} number`);
  }
  const bytes = Math.round(number * 1024 ** 3);
  if (!Number.isSafeInteger(bytes)) throw new CliUsageError(`${option} is too large`);
  return bytes;
}

function projectErrorExitCode(error: unknown): number {
  if (error instanceof CliUsageError) return 2;
  if (error instanceof ProjectQueryError || error instanceof Error &&
      (error.message.startsWith("PROJECT_DISK_SPACE:") || error.message.startsWith("Pipeline not found:"))) return 4;
  return 3;
}

async function openOrCreateProject(path: string, inputName: string): Promise<ProjectService> {
  try { await access(join(path, "project.json")); return ProjectService.open(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return ProjectService.create(path, { name: basename(inputName, extnameForName(inputName)) });
  }
}

async function selectPipeline(service: ProjectService, pipelineId?: string): Promise<ProjectAnalysisManifest> {
  const pipelines = await ProjectAnalysisPipeline.list(service);
  const selected = pipelineId === undefined ? pipelines[0] : pipelines.find((item) => item.pipelineId === pipelineId);
  if (selected === undefined) throw new Error(pipelineId === undefined ? "Project has no analysis pipeline" :
    `Pipeline not found: ${pipelineId}`);
  return selected;
}

function writePipelineResult(manifest: ProjectAnalysisManifest, format: "text" | "json"): void {
  process.stdout.write(format === "json" ? `${JSON.stringify(manifest, null, 2)}\n` : formatPipeline(manifest));
}

function formatPipeline(manifest: ProjectAnalysisManifest): string {
  const completed = manifest.stages.filter((stage) => stage.state === "completed").length;
  const current = manifest.stages.find((stage) => stage.state !== "completed");
  return `Pipeline: ${manifest.pipelineId}\nInput: ${manifest.root.sourceName}\nState: ${manifest.state}\n` +
    `ABC files: ${manifest.abcArtifacts.length}\nStages: ${completed}/${manifest.stages.length}` +
    `${current === undefined ? "" : ` (next: ${current.name}, ${current.state})`}\n`;
}

function formatFunctionQuery(result: ProjectFunctionResult): string {
  if (result.resolution !== "found" || result.function === null) return formatResolution(
    `Function: ${result.identifier}`, result.resolution, result.candidates, result.candidatesTruncated);
  const detail = result.function; const entity = detail.entity;
  const lines = [
    `Function: ${entity.displayName ?? "<unnamed>"}`,
    `Entity: ${entity.entityKey}`,
    `Artifact: ${entity.artifactId}`,
    `Source: ${entity.sourcePath ?? "unknown"}`,
    `Decode: ${entity.status}`,
    `References: ${detail.references.incoming} incoming, ${detail.references.outgoing} outgoing`,
    `Analysis runs: ${detail.analyses.length}`,
  ];
  for (const analysis of detail.analyses) {
    lines.push(`  ${analysis.runKey}: ${analysis.execution}/${analysis.decode}/${analysis.semantics}/` +
      `${analysis.structure}, source=${analysis.sourceKind}`);
    for (const source of analysis.sources) lines.push(`    ${source.sourcePath}` +
      `${source.projectPath === null ? " [not attached]" : ` -> ${source.projectPath}`}`);
  }
  return `${lines.join("\n")}\n`;
}

function formatSearchQuery(result: ProjectSearchPage): string {
  const lines = [`Search: ${result.query}`, `Results: ${result.items.length}`];
  for (const item of result.items) lines.push(`  ${item.kind.padEnd(14)} ${item.text}` +
    `${item.sourcePath === null ? "" : `  ${item.sourcePath}`}  ${item.entityKey ?? item.documentKey}`);
  if (result.nextCursor !== null) lines.push(`Next cursor: ${result.nextCursor}`);
  return `${lines.join("\n")}\n`;
}

function formatXrefQuery(result: ProjectXrefResult): string {
  if (result.resolution !== "found" || result.entity === null) return formatResolution(
    `Xref: ${result.identifier}`, result.resolution, result.candidates, result.candidatesTruncated);
  const lines = [`Xref: ${result.entity.displayName ?? result.entity.entityKey}`,
    `Entity: ${result.entity.entityKey}`, `Direction: ${result.direction}`, `References: ${result.total}`];
  for (const item of result.items) lines.push(`  ${item.directions.join("+").padEnd(9)} ` +
    `${item.certainty.padEnd(10)} ${item.relation.padEnd(13)} pc=${item.pc ?? "?"} ` +
    `${item.sourceName ?? item.sourceKey} -> ${item.targetName ?? item.targetText ?? item.targetKey ?? "<unresolved>"}`);
  if (result.nextCursor !== null) lines.push(`Next cursor: ${result.nextCursor}`);
  return `${lines.join("\n")}\n`;
}

function formatResolution(prefix: string, resolution: "found" | "ambiguous" | "not-found",
                          candidates: ProjectFunctionResult["candidates"], truncated: boolean): string {
  const lines = [prefix, `Resolution: ${resolution}`];
  for (const candidate of candidates) lines.push(`  ${candidate.kind} ${candidate.displayName ?? "<unnamed>"} ` +
    `${candidate.entityKey}${candidate.sourcePath === null ? "" : `  ${candidate.sourcePath}`}`);
  if (truncated) lines.push("  ... more exact-name candidates omitted");
  return `${lines.join("\n")}\n`;
}

function exportResultSummary(result: ProjectExportResult): Readonly<Record<string, unknown>> {
  return { schemaVersion: 1, kind: "project-export-result", outputDirectory: result.outputDirectory,
    snapshotId: result.manifest.snapshotId, contents: result.manifest.contents,
    files: result.manifest.files.length, byteSize: result.byteSize, quality: result.manifest.quality };
}

function formatProjectExport(result: ProjectExportResult): string {
  return `Export: ${result.outputDirectory}\nSnapshot: ${result.manifest.snapshotId}\n` +
    `Contents: ${result.manifest.contents}\nFiles: ${result.manifest.files.length}\n` +
    `Size: ${formatBytes(result.byteSize)}\nSource: ${result.manifest.quality.emittedFunctions}/` +
    `${result.manifest.quality.functions} functions\n`;
}

function formatProjectVerification(result: ProjectExportVerification): string {
  return `Export: ${result.directory}\nValid: ${result.valid ? "yes" : "no"}\n` +
    `Snapshot: ${result.snapshotId ?? "unavailable"}\nChecked: ${result.checkedFiles} files, ` +
    `${formatBytes(result.checkedBytes)}\n${result.errors.map((item) => `  error: ${item}\n`).join("")}` +
    `${result.warnings.map((item) => `  warning: ${item}\n`).join("")}`;
}

function formatStorageReport(result: { readonly pipelineId: string;
  readonly policy: { readonly mode: string; readonly minimumFreeBytes: number; readonly maximumProjectBytes?: number } | undefined;
  readonly measurement: { readonly totalBytes: number; readonly availableBytes: number;
    readonly categories: readonly { readonly name: string; readonly byteSize: number; readonly pathCount: number }[] } }): string {
  const policy = result.policy;
  return `Pipeline: ${result.pipelineId}\nMode: ${policy?.mode ?? "debug (legacy)"}\n` +
    `Project size: ${formatBytes(result.measurement.totalBytes)}\nAvailable: ${formatBytes(result.measurement.availableBytes)}\n` +
    `${result.measurement.categories.map((item) => `  ${item.name}: ${formatBytes(item.byteSize)} (${item.pathCount} paths)`).join("\n")}\n`;
}

function formatCleanup(result: { readonly mode: string; readonly execute: boolean; readonly allowed: boolean;
  readonly reason: string | null; readonly reclaimableBytes: number; readonly reclaimedBytes: number;
  readonly actions: readonly { readonly category: string; readonly relativePath: string; readonly byteSize: number }[] }): string {
  return `Cleanup mode: ${result.mode}\nAction: ${result.execute ? "execute" : "preview"}\n` +
    `Allowed: ${result.allowed ? "yes" : "no"}\nReclaimable: ${formatBytes(result.reclaimableBytes)}\n` +
    `${result.execute ? `Reclaimed: ${formatBytes(result.reclaimedBytes)}\n` : ""}` +
    `${result.reason === null ? "" : `Reason: ${result.reason}\n`}` +
    `${result.actions.map((item) => `  ${item.category}: ${item.relativePath} (${formatBytes(item.byteSize)})`).join("\n")}` +
    `${result.actions.length === 0 ? "No removable artifacts.\n" : "\n"}`;
}

function formatMigrationPlan(result: LegacyMigrationPlanV1): string {
  const lines = [
    `Migration plan: ${result.planId}`,
    `Mode: ${result.mode}`,
    `Allowed: ${result.allowed ? "yes" : "no"}`,
    `Reclaimable: ${formatBytes(result.reclaimableBytes)}`,
    `Preserved: ${result.preservedFiles} files, ${formatBytes(result.preservedBytes)}`,
    `Preserved digest: ${result.preservedDigest}`,
  ];
  if (result.reason !== null) lines.push(`Reason: ${result.reason}`);
  for (const pipeline of result.pipelines) {
    lines.push(`Pipeline: ${pipeline.pipelineId} (${pipeline.inputName})`,
      `  Reusable: ${pipeline.reusable ? "yes" : "no"}`,
      `  Source/index/recovery: ${pipeline.sourceReady ? "yes" : "no"}/` +
      `${pipeline.indexReady ? "yes" : "no"}/${pipeline.recoveryArtifactPath === null ? "no" : "yes"}`,
      `  Reclaimable: ${formatBytes(pipeline.reclaimableBytes)}`);
    if (pipeline.reason !== null) lines.push(`  Reason: ${pipeline.reason}`);
    for (const action of pipeline.actions) {
      lines.push(`  ${action.category}: ${action.relativePath} (${formatBytes(action.byteSize)})`);
    }
  }
  if (result.allowed) lines.push("Execute only after reviewing this plan:",
    `  arkreverse migrate execute --project <project.arkr> --mode ${result.mode} --plan ${result.planId}`);
  return `${lines.join("\n")}\n`;
}

function formatLightweightPreparation(result: LightweightProjectPreparationResult): string {
  const sourceUnits = result.artifacts.reduce((sum, item) => sum + item.sourceUnits, 0);
  const classes = result.artifacts.reduce((sum, item) => sum + item.classes, 0);
  const functions = result.artifacts.reduce((sum, item) => sum + item.functions, 0);
  const indexed = result.artifacts.filter(item => item.baseline !== null).length;
  return `Project: ${result.projectId}\nMode: baseline + on-demand\nABC files: ${result.artifacts.length}\n` +
    `Source files: ${sourceUnits}\nClasses: ${classes}\nFunctions: ${functions}\n` +
    `Indexes: ${indexed}/${result.artifacts.length}\n`;
}

function formatStreamingExport(result: StreamingSourceExportResult): string {
  return `Export: ${result.destination}\nMode: streaming final source\nStatus: ${result.status}\n` +
    `Files: ${result.completedUnits}/${result.totalUnits}\nResumed: ${result.resumedUnits}\n` +
    `Functions: ${result.coverage.emittedFunctions}/${result.coverage.functions}\n` +
    `Manifest: ${result.manifestPath}\nReport: ${result.reportPath}\n`;
}

function resolveSourceUnitIdentifier(session: HeadlessProjectSession, identifier: string): string {
  let cursor: string | undefined; const matches: string[] = [];
  do {
    const page = session.listSourceUnits({ ...(cursor === undefined ? {} : { cursor }), limit: 200 });
    for (const item of page.items) {
      if (item.sourceUnitKey === identifier) return item.sourceUnitKey;
      if (item.logicalPath === identifier) matches.push(item.sourceUnitKey);
    }
    cursor = page.nextCursor ?? undefined;
  } while (cursor !== undefined);
  if (matches.length === 1) return matches[0]!;
  if (matches.length > 1) throw new Error(`Source path is ambiguous: ${identifier}`);
  throw new Error(`Source unit not found: ${identifier}`);
}

function formatDisassembly(result: PandaInstructionPageV1): string {
  const lines = [`Function: ${result.displayName}`, `Entity: ${result.functionEntityKey}`,
    `Instructions: ${result.page.offset}-${result.page.offset + result.page.returned}/${result.page.total}`];
  for (const instruction of result.instructions) {
    const operands = instruction.operands.map(operand => operand.reference?.entityKey ??
      operand.reference?.entityId ?? operand.signedValue ?? operand.value).join(", ");
    lines.push(`${String(instruction.pc).padStart(8)}  ${instruction.opcode.name}${operands.length === 0 ? "" : ` ${operands}`}`);
  }
  if (result.page.hasMore) lines.push(`Next offset: ${result.page.offset + result.page.returned}`);
  return `${lines.join("\n")}\n`;
}

function defaultRawWorkerPath(): string {
  return resolveNativeExecutablePath(
    resolve(process.env.ARKREVERSE_RAW_INSPECTOR ?? join(workspaceRoot, nativeExecutableName("build/dev/native/arkr-raw-inspect"))),
  );
}

function extnameForName(name: string): string {
  const index = name.lastIndexOf("."); return index < 0 ? "" : name.slice(index);
}

function parseFormatOnly(args: readonly string[], usage: string): "text" | "json" {
  let format: "text" | "json" = "text";
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === "--json") format = "json";
    else if (argument === "--format" && args[index + 1] === "json") { format = "json"; index += 1; }
    else throw new CliUsageError(argument?.startsWith("-") ? `unknown option ${argument}` : usage);
  }
  return format;
}

function parseDoctorArgs(args: readonly string[]): { readonly input: string; readonly profileId?: string;
  readonly format: "text" | "json" } {
  let input: string | undefined; let profileId: string | undefined; let format: "text" | "json" = "text";
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === "--json") format = "json";
    else if (argument === "--format" && args[index + 1] === "json") { format = "json"; index += 1; }
    else if (argument === "--profile") {
      profileId = args[index + 1]; if (profileId === undefined) throw new CliUsageError("--profile expects an id"); index += 1;
    } else if (argument?.startsWith("-")) throw new CliUsageError(`unknown option ${argument}`);
    else if (input === undefined && argument !== undefined) input = argument;
    else if (argument !== undefined) throw new CliUsageError(`unexpected argument ${argument}`);
  }
  if (input === undefined) throw new CliUsageError("usage: arkreverse doctor <file.abc> [--profile id] [--format json]");
  return { input, format, ...(profileId === undefined ? {} : { profileId }) };
}

function countCapabilities(capabilities: Readonly<Record<string, { readonly status: string }>>):
  { readonly verified: number; readonly experimental: number; readonly unsupported: number } {
  const counts = { verified: 0, experimental: 0, unsupported: 0 };
  for (const value of Object.values(capabilities)) {
    if (value.status === "verified") counts.verified += 1;
    else if (value.status === "experimental") counts.experimental += 1;
    else counts.unsupported += 1;
  }
  return counts;
}

function formatDoctor(report: ProfileDoctorReport): string {
  const lines = [
    `Input: ${report.input}`,
    `ABC version: ${report.header.versionText}`,
    `Runtime compatibility: ${report.resolution.runtimeCompatibility}`,
    `Profile decision: ${report.resolution.decision}`,
    `Profile: ${report.resolution.selectedProfileId ?? "none"}`,
    `Profile build: ${report.profileBuildId ?? "none"}`,
    `Capabilities: ${report.capabilityCounts.verified} verified, ${report.capabilityCounts.experimental} experimental, ` +
      `${report.capabilityCounts.unsupported} unsupported`,
    ...report.backends.map((backend) => `Backend ${backend.backend}: ${backend.status} — ${backend.message}`),
    `Status: ${report.status}`,
  ];
  if (report.diagnostics.length > 0) lines.push("Diagnostics:",
    ...report.diagnostics.map((diagnostic) => `  ${diagnostic.severity.toUpperCase()} ${diagnostic.code}: ${diagnostic.message}`));
  return `${lines.join("\n")}\n`;
}

function parseCorpusArgs(args: readonly string[]): { fixtureId: string; format: "text" | "json" } {
  if (args[0] !== "run") throw new CliUsageError("usage: arkreverse corpus run <fixture-id> [--format json]");
  let fixtureId: string | undefined; let format: "text" | "json" = "text";
  for (let index = 1; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === "--json") format = "json";
    else if (argument === "--format" && args[index + 1] === "json") { format = "json"; index += 1; }
    else if (argument?.startsWith("-")) throw new CliUsageError(`unknown option ${argument}`);
    else if (fixtureId === undefined && argument !== undefined) fixtureId = argument;
    else if (argument !== undefined) throw new CliUsageError(`unexpected argument ${argument}`);
  }
  if (fixtureId === undefined) throw new CliUsageError("usage: arkreverse corpus run <fixture-id> [--format json]");
  return { fixtureId, format };
}

function parseInspectArgs(args: readonly string[]): InspectOptions {
  let input: string | undefined;
  let format: "text" | "json" = "text";
  let analyzeAbc = false;
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === "--json") format = "json";
    else if (argument === "--abc") analyzeAbc = true;
    else if (argument === "--format") {
      const value = args[index + 1];
      if (value !== "text" && value !== "json") throw new CliUsageError("--format expects text or json");
      format = value;
      index += 1;
    } else if (argument?.startsWith("--format=")) {
      const value = argument.slice("--format=".length);
      if (value !== "text" && value !== "json") throw new CliUsageError("--format expects text or json");
      format = value;
    } else if (argument?.startsWith("-")) throw new CliUsageError(`unknown option ${argument}`);
    else if (input === undefined && argument !== undefined) input = argument;
    else if (argument !== undefined) throw new CliUsageError(`unexpected argument ${argument}`);
  }
  if (input === undefined) throw new CliUsageError("usage: arkreverse inspect <hap|app|hsp|zip|directory> [--abc] [--format json]");
  return { input, format, analyzeAbc };
}

interface AbcOptions extends Omit<InspectOptions, "analyzeAbc"> {
  readonly mode: "graph" | "raw" | "snapshot" | "graph-snapshot" | "sir" | "analysis" | "schedule" | "structure" | "ast" | "source" | "javascript";
}

function parseAbcArgs(args: readonly string[]): AbcOptions {
  const mode = args[0] === "raw" ? "raw" : args[0] === "snapshot" ? "snapshot"
    : args[0] === "graph-snapshot" ? "graph-snapshot" : args[0] === "sir" ? "sir"
    : args[0] === "analysis" ? "analysis" : args[0] === "schedule" ? "schedule"
    : args[0] === "structure" ? "structure" : args[0] === "ast" ? "ast" : args[0] === "source" ? "source"
    : args[0] === "javascript" ? "javascript" : "graph";
  const normalized = ["list", "raw", "snapshot", "graph-snapshot", "sir", "analysis", "schedule", "structure", "ast", "source", "javascript"]
    .includes(args[0] ?? "") ? args.slice(1) : args;
  let input: string | undefined;
  let format: "text" | "json" = "text";
  for (let index = 0; index < normalized.length; index += 1) {
    const argument = normalized[index];
    if (argument === "--json") format = "json";
    else if (argument === "--format") {
      const value = normalized[index + 1];
      if (value !== "text" && value !== "json") throw new CliUsageError("--format expects text or json");
      format = value;
      index += 1;
    } else if (argument?.startsWith("--format=")) {
      const value = argument.slice("--format=".length);
      if (value !== "text" && value !== "json") throw new CliUsageError("--format expects text or json");
      format = value;
    } else if (argument?.startsWith("-")) throw new CliUsageError(`unknown option ${argument}`);
    else if (input === undefined && argument !== undefined) input = argument;
    else if (argument !== undefined) throw new CliUsageError(`unexpected argument ${argument}`);
  }
  if (input === undefined) throw new CliUsageError("usage: arkreverse abc <list|raw|snapshot|graph-snapshot|sir|analysis|schedule|structure|ast|source|javascript> <file.abc> [--format json]");
  return { input, format, mode };
}

function formatInspection(session: AnalysisSession): string {
  const info = session.package;
  const counts = new Map<ArtifactKind, number>();
  for (const artifact of info.artifacts) counts.set(artifact.kind, (counts.get(artifact.kind) ?? 0) + 1);
  const lines = [
    `Source: ${info.sourcePath}`,
    `Type: ${info.kind}`,
    `SHA-256: ${info.sha256 ?? "(directory)"}`,
    `Entries: ${info.entryCount}`,
    `Uncompressed bytes: ${info.totalUncompressedSize}`,
    `Modules: ${info.modules.length}`,
    `ABC files: ${counts.get("abc") ?? 0}`,
    `Native libraries: ${counts.get("native-library") ?? 0}`,
    `Configurations: ${counts.get("configuration") ?? 0}`,
    `Nested packages: ${counts.get("nested-package") ?? 0}`,
  ];
  if (info.modules.length > 0) {
    lines.push("", "Module inventory:");
    for (const module of info.modules) {
      lines.push(`  ${module.name ?? "(unnamed)"}${module.type === undefined ? "" : ` [${module.type}]`} — ${module.configurationPath}`);
    }
  }
  const selected = info.artifacts.filter((artifact) => ["abc", "native-library", "configuration", "nested-package"].includes(artifact.kind));
  if (selected.length > 0) {
    lines.push("", "Relevant artifacts:");
    for (const artifact of selected) lines.push(`  ${artifact.kind.padEnd(16)} ${artifact.size.toString().padStart(10)}  ${artifact.path}`);
  }
  if (info.diagnostics.length > 0) {
    lines.push("", "Diagnostics:");
    for (const diagnostic of info.diagnostics) {
      lines.push(`  ${diagnostic.severity.toUpperCase()} ${diagnostic.code}${diagnostic.path === undefined ? "" : ` (${diagnostic.path})`}: ${diagnostic.message}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

function formatAbcArtifacts(results: readonly AbcArtifactAnalysis[]): string {
  if (results.length === 0) return "";
  return results.map(({ artifact, analysis }) => `\nABC artifact: ${artifact.path}\n${formatAbcAnalysis(analysis)}`).join("");
}

function formatAbcAnalysis(analysis: AbcAnalysis): string {
  const functions = allFunctions(analysis);
  const classCount = analysis.modules.reduce((total, module) => total + module.classes.length, 0);
  const instructionCount = functions.reduce(
    (total, functionInfo) => total + functionInfo.basicBlocks.reduce(
      (blockTotal, block) => blockTotal + block.instructions.length,
      0,
    ),
    0,
  );
  const edgeCount = functions.reduce((total, functionInfo) => total + functionInfo.edges.length, 0);
  const lines = [
    `File: ${analysis.filePath}`,
    `ABC version: ${analysis.fileVersion.join(".")}`,
    `Modules: ${analysis.modules.length}`,
    `Classes: ${classCount}`,
    `Functions: ${functions.length}`,
    `CFG edges: ${edgeCount}`,
    `Instructions: ${instructionCount}`,
  ];
  for (const module of analysis.modules) {
    lines.push("", `Module ${module.name} [${module.target}]${module.external ? " external" : ""}`);
    for (const klass of module.classes) {
      lines.push(`  Class ${qualified(klass.scope, klass.name)}`);
      for (const method of klass.methods) appendFunction(lines, method, "    ");
    }
    for (const functionInfo of module.functions) appendFunction(lines, functionInfo, "  ");
  }
  if (analysis.diagnostics.length > 0) {
    lines.push("", "ABC diagnostics:");
    for (const diagnostic of analysis.diagnostics) {
      lines.push(`  ${diagnostic.code} status=${diagnostic.status} (${diagnostic.context}): ${diagnostic.message}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

function formatRawAbcAnalysis(analysis: RawAbcAnalysis): string {
  const methods = analysis.classes.flatMap((klass) => klass.methods);
  const instructions = methods.reduce((total, method) => total + (method.code?.decode.instructions.length ?? 0), 0);
  const tries = methods.reduce((total, method) => total + method.exceptions.length, 0);
  const fields = analysis.classes.reduce((total, klass) => total + klass.fields.length, 0);
  const lines = [
    `File: ${analysis.filePath}`,
    `Raw ABC bytes: ${analysis.fileSize}`,
    `ABC version: ${analysis.header.version.join(".")}`,
    `Classes: ${analysis.classes.length}`,
    `Modules: ${analysis.modules?.length ?? analysis.classes.filter((klass) => klass.module).length}`,
    `Fields: ${fields}`,
    `Methods: ${methods.length}`,
    `Decoded instructions: ${instructions}`,
    `Try blocks: ${tries}`,
    `Literal arrays: ${analysis.literalArrays.length}`,
  ];
  for (const klass of analysis.classes) {
    lines.push("", `${klass.module ? "Module record" : "Class"} ${klass.name} @${klass.fileOffset}${klass.external ? " external" : ""}`);
    for (const field of klass.fields) {
      const value = field.value === null ? "" : ` = ${field.value.numberText ?? field.value.signedValue ?? field.value.unsignedValue}`;
      const reference = field.value?.reference?.entityId === undefined
        ? ""
        : ` ->${field.value.reference.kind}@${field.value.reference.entityId ?? "unresolved"}`;
      lines.push(`  Field ${field.name} @${field.fileOffset}: ${field.type.descriptor ?? field.type.name}${value}${reference}`);
    }
    for (const method of klass.methods) appendRawMethod(lines, method, "  ");
  }
  for (const literalArray of analysis.literalArrays) {
    lines.push("", `Literal array @${literalArray.entityId} values=${literalArray.values.length} status=${literalArray.status}`);
    for (const value of literalArray.values) {
      const decoded = value.numberText ?? value.signedValue ?? value.unsignedValue;
      const reference = value.reference?.entityId === undefined
        ? ""
        : ` ->${value.reference.kind}@${value.reference.entityId ?? "unresolved"}`;
      lines.push(`  [${value.index}] ${value.tag.name} bits=${value.encodedBitsHex} value=${decoded}${reference}`);
    }
  }
  if (analysis.diagnostics.length > 0) {
    lines.push("", "Raw diagnostics:");
    for (const diagnostic of analysis.diagnostics) {
      lines.push(`  ${diagnostic.code}${diagnostic.fileOffset === undefined ? "" : ` @${diagnostic.fileOffset}`}: ${diagnostic.message}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

function formatRawSnapshot(snapshot: RawSnapshotV1): string {
  const lines = [
    `Raw snapshot: ${snapshot.snapshotId}`,
    `Artifact: ${snapshot.artifact.artifactId}`,
    `Profile: ${snapshot.producer.profileId}`,
    `Status: ${snapshot.status.execution}/${snapshot.status.result}`,
    `Entities: ${snapshot.coverage.enumeratedEntities}/${snapshot.coverage.declaredEntities}`,
    `Functions: ${snapshot.coverage.enumeratedFunctions} (${snapshot.coverage.functionsWithBody} with body)`,
    `Decoded code bytes: ${snapshot.coverage.decodedCodeBytes}/${snapshot.coverage.totalCodeBytes}`,
    `Coverage scope: ${snapshot.coverage.scope}`,
    `Diagnostics: ${snapshot.diagnostics.length}`,
  ];
  return `${lines.join("\n")}\n`;
}

function formatGraphSnapshot(snapshot: GraphSnapshotV1): string {
  const lines = [
    `Graph snapshot: ${snapshot.snapshotId}`,
    `Raw snapshot: ${snapshot.rawSnapshotId}`,
    `Artifact: ${snapshot.artifact.artifactId}`,
    `Profile: ${snapshot.producer.profileId}`,
    `Status: ${snapshot.status.execution}/${snapshot.status.result}`,
    `Functions: ${snapshot.coverage.decodedFunctions}/${snapshot.coverage.enumeratedFunctions} decoded`,
    `Bindings: ${snapshot.coverage.boundFunctions} bound, ${snapshot.coverage.ambiguousFunctions} ambiguous, ${snapshot.coverage.unboundFunctions} unbound`,
    `Graph: ${snapshot.coverage.blocks} blocks, ${snapshot.coverage.edges} edges, ${snapshot.coverage.nodes} nodes`,
    `Typed/users: ${snapshot.coverage.typedNodes}/${snapshot.coverage.nodes}, ${snapshot.coverage.nodesWithUsers}/${snapshot.coverage.nodes}`,
    `Instruction origins: ${snapshot.coverage.nodesWithInstructionOrigin}/${snapshot.coverage.nodes}`,
    `Diagnostics: ${snapshot.diagnostics.length}`,
  ];
  return `${lines.join("\n")}\n`;
}

function formatSirProgram(program: SirProgramV1): string {
  const lines = [
    `SIR: ${program.sirId}`,
    `Imported graph: ${program.importedGraphId}`,
    `Graph snapshot: ${program.sourceGraphSnapshotId}`,
    `Artifact: ${program.artifactId}`,
    `Profile: ${program.profileId}`,
    `Status: ${program.status}`,
    `Functions: ${program.coverage.completeFunctions}/${program.coverage.functions} complete`,
    `IR: ${program.coverage.blocks} blocks, ${program.coverage.edges} edges, ${program.coverage.operations} operations, ${program.coverage.values} values`,
    `Exact origins: ${program.coverage.exactOrigins}/${program.coverage.operations}`,
    `Phi operands: ${program.coverage.boundPhiOperands}/${program.coverage.totalPhiOperands} bound`,
    `Semantics: ${program.semantics} (${program.coverage.loweredOperations} lowered, ${program.coverage.opaqueOperations} opaque)`,
  ];
  return `${lines.join("\n")}\n`;
}

function formatSirAnalysis(analysis: SirAnalysisV1): string {
  const lines = [
    `SIR analysis: ${analysis.analysisId}`,
    `SIR: ${analysis.sirId}`,
    `Status: ${analysis.sirStatus}/${analysis.sirSemantics}`,
    `CFG: ${analysis.coverage.reachableBlocks}/${analysis.coverage.blocks} reachable, ${analysis.coverage.nonTerminatingBlocks} non-terminating`,
    `SCC: ${analysis.coverage.sccs} total, ${analysis.coverage.cyclicSccs} cyclic, ${analysis.coverage.irreducibleSccs} irreducible`,
    `Natural loops: ${analysis.coverage.naturalLoops}`,
    `Edges: ${analysis.coverage.classifiedEdges} classified, ${analysis.coverage.unclassifiedEdges} unclassified`,
    `Phi edge uses: ${analysis.coverage.phiEdgeUses}`,
  ];
  return `${lines.join("\n")}\n`;
}

async function createSirSchedule(input: string): Promise<SirScheduleV1> {
  const sir = await lowerSirWithDefaultCatalog(graphSnapshotToSir(await analyzeGraphAbcSnapshot(input)));
  const analysis = analyzeSir(sir);
  return scheduleSir(sir, analysis);
}

function formatSirSchedule(schedule: SirScheduleV1): string {
  const coverage = schedule.coverage;
  const lines = [
    `SIR schedule: ${schedule.scheduleId}`,
    `SIR: ${schedule.sirId}`,
    `Analysis: ${schedule.analysisId}`,
    `Status: ${schedule.sirStatus}/${schedule.sirSemantics}`,
    `Order: ${coverage.operations} operations, ${coverage.observableOperations} observable, ${coverage.barriers} barriers`,
    `Values: ${coverage.inlineValues} inline, ${coverage.temporaryValues} temporary, ${coverage.phiValues} Phi, ${coverage.aliases} aliases, ${coverage.unusedValues} unused`,
  ];
  return `${lines.join("\n")}\n`;
}

async function createSirStructure(input: string): Promise<SirStructureV1> {
  const sir = await lowerSirWithDefaultCatalog(graphSnapshotToSir(await analyzeGraphAbcSnapshot(input)));
  const analysis = analyzeSir(sir); const schedule = scheduleSir(sir, analysis);
  return structureSir(sir, analysis, schedule);
}

function formatSirStructure(structure: SirStructureV1): string {
  const coverage = structure.coverage;
  return `${[
    `SIR structure: ${structure.structureId}`,
    `Schedule: ${structure.scheduleId}`,
    `Status: ${structure.sirStatus}/${structure.sirSemantics}`,
    `CFG: ${coverage.blocks} blocks, ${coverage.edges} transfers, ${coverage.unclassifiedTransfers} unclassified`,
    `Regions: ${coverage.sequences} sequences, ${coverage.ifs} if, ${coverage.switches} switch, ${coverage.loops} loops`,
    `Fallback: ${coverage.degradedRegions} regions, ${coverage.degradedBlocks} blocks`,
  ].join("\n")}\n`;
}

async function createSirAst(input: string): Promise<SirAstV1> {
  const sir = await lowerSirWithDefaultCatalog(graphSnapshotToSir(await analyzeGraphAbcSnapshot(input)));
  const analysis = analyzeSir(sir); const schedule = scheduleSir(sir, analysis);
  const structure = structureSir(sir, analysis, schedule);
  return buildSirAst(sir, analysis, schedule, structure);
}

async function createLowLevelSource(input: string): Promise<LowLevelSourceV1> {
  const sir = await lowerSirWithDefaultCatalog(graphSnapshotToSir(await analyzeGraphAbcSnapshot(input)));
  const analysis = analyzeSir(sir); const schedule = scheduleSir(sir, analysis);
  const structure = structureSir(sir, analysis, schedule);
  return printLowLevelSource(sir, buildSirAst(sir, analysis, schedule, structure));
}

async function createJavaScriptSource(input: string): Promise<JavaScriptSourceV1> {
  const sir = await lowerSirWithDefaultCatalog(graphSnapshotToSir(await analyzeGraphAbcSnapshot(input)));
  const analysis = analyzeSir(sir); const schedule = scheduleSir(sir, analysis);
  const structure = structureSir(sir, analysis, schedule);
  return printJavaScriptSource(sir, buildSirAst(sir, analysis, schedule, structure));
}

function formatSirAst(ast: SirAstV1): string {
  const coverage = ast.coverage;
  return `${[
    `SIR AST: ${ast.astId}`,
    `Structure: ${ast.structureId}`,
    `Status: ${ast.sirStatus}/${ast.sirSemantics}`,
    `Nodes: ${coverage.blocks} blocks, ${coverage.regions} regions, ${coverage.operationNodes}/${coverage.sourceOperations} operation nodes`,
    `Bindings: ${coverage.bindings} total, ${coverage.phiBindings} Phi, ${coverage.scratchBindings} scratch`,
    `Phi: ${coverage.parallelCopies} copies, ${coverage.criticalEdgeBlocks} critical-edge blocks, ${coverage.unresolvedPhiOperands} unresolved`,
    `Fallback: ${coverage.degradedRegions} regions, ${coverage.unclassifiedTransfers} transfers`,
  ].join("\n")}\n`;
}

function appendRawMethod(lines: string[], method: RawAbcMethod, indentation: string): void {
  if (method.code === null) {
    lines.push(`${indentation}Method ${method.name} @${method.fileOffset} [no code]`);
    return;
  }
  const code = method.code;
  lines.push(`${indentation}Method ${method.name} @${method.fileOffset} code=@${code.fileOffset} bytes=${code.byteLength} vregs=${code.numVregs} args=${code.numArgs} decode=${code.decode.status}`);
  if (method.debug.status !== "absent") {
    lines.push(`${indentation}  debug=${method.debug.status} @${method.debug.entityId ?? "?"} source=${method.debug.sourceFile?.displayText ?? "?"} positions=${method.debug.positions.length} locals=${method.debug.localVariables.length}`);
  }
  for (const instruction of code.decode.instructions) {
    const operands = instruction.operands.map((operand) => {
      if (operand.kind === "immediate" && operand.signedValue !== undefined) return `imm${operand.index}=${operand.signedValue}`;
      const reference = operand.reference?.entityId === undefined
        ? ""
        : `->${operand.reference.kind}@${operand.reference.entityId ?? "unresolved"}`;
      return `${operand.kind}${operand.index}=${operand.value}${reference}`;
    }).join(", ");
    const targets = instruction.targets === undefined || instruction.targets.length === 0
      ? ""
      : ` targets=${instruction.targets.join(",")}`;
    const source = instruction.sourceLocation === undefined ? ""
      : ` source=${instruction.sourceLocation.line}:${instruction.sourceLocation.column ?? "?"}`;
    lines.push(`${indentation}  pc=${instruction.pc.padStart(4)} @${instruction.fileOffset} +${instruction.size} ${instruction.opcode.name}${operands.length === 0 ? "" : ` ${operands}`}${targets}${source}`);
  }
  for (const local of method.debug.localVariables) {
    lines.push(`${indentation}  local v${local.register} ${local.name.displayText}:${local.type.displayText} [${local.startPc},${local.endPcExclusive})`);
  }
  for (const tryBlock of method.exceptions) {
    lines.push(`${indentation}  try [${tryBlock.protected.startPc},${tryBlock.protected.endPc}) catches=${tryBlock.catches.length}`);
    for (const catchBlock of tryBlock.catches) {
      lines.push(`${indentation}    catch type=${catchBlock.catchTypeEntityId ?? "any"} handler=[${catchBlock.handler.startPc},${catchBlock.handler.endPc ?? "?"})`);
    }
  }
}

function formatCorpusReport(report: CorpusReportV1): string {
  const lines = [
    `Corpus: ${report.fixtureId}`,
    `Profile: ${report.profileId}`,
    `Verdict: ${report.verdict}`,
    `Runtime evidence: ${report.runtimeEvidence}`,
    `Functions: ${report.emittedFunctions.join(", ") || "none"}`,
    `Unsupported: ${report.unsupportedFunctions.map((item) => item.name).join(", ") || "none"}`,
    "Stages:",
    ...report.stages.map((stage) => `  ${stage.stage.padEnd(20)} ${stage.status.padEnd(7)} ${stage.message}`),
    `Cases: ${report.originalTraces.length}, Node mismatches: ${report.mismatches.length}, Ark mismatches: ${report.arkMismatches.length}`,
    ...(report.functionResults === null ? [] : [`Result contract: ${report.functionResults.exportPlan.mode}, source ` +
      `${report.functionResults.quality.sourceEmitted.numerator}/${report.functionResults.quality.sourceEmitted.denominator}, ` +
      `operations ${report.functionResults.quality.operationsRepresented.numerator}/` +
      `${report.functionResults.quality.operationsRepresented.denominator}`]),
    `Report: ${report.reportId}`,
  ];
  return `${lines.join("\n")}\n`;
}

function appendFunction(lines: string[], functionInfo: AbcFunction, indentation: string): void {
  lines.push(`${indentation}Function ${qualified(functionInfo.scope, functionInfo.name)} [${functionInfo.role}, ${functionInfo.isa}, ${functionInfo.graphStatus}, validation=${functionInfo.validation.status}]`);
  for (const block of functionInfo.basicBlocks) {
    const flags = Object.entries(block.flags).filter(([, enabled]) => enabled).map(([name]) => name).join(",") || "none";
    const predecessors = block.predecessors.map((id) => `bb${id}`).join(",") || "-";
    const successors = block.successors.map((id) => `bb${id}`).join(",") || "-";
    lines.push(`${indentation}  Block bb${block.id} rpo=${block.rpoIndex} idom=${block.immediateDominatorId === null ? "-" : `bb${block.immediateDominatorId}`} pred=${predecessors} succ=${successors} flags=${flags}`);
    for (const instruction of block.instructions) {
      const inputs = instruction.inputs.length === 0 ? "" : ` inputs=${instruction.inputs.map((id) => `%${id}`).join(",")}`;
      const immediates = instruction.immediates.length === 0 ? "" : ` imm=${instruction.immediates.join(",")}`;
      const condition = instruction.conditionCode === null ? "" : ` cc=${instruction.conditionCode}`;
      lines.push(`${indentation}  bb${block.id} %${instruction.id} ${instruction.opcodeName}(${instruction.opcode})${condition}${inputs}${immediates}`);
    }
  }
  for (const edge of functionInfo.edges) {
    lines.push(`${indentation}  Edge bb${edge.from} -> bb${edge.to} [${edge.kind}, ${edge.evidence}, slot=${edge.successorIndex}]`);
  }
}

function allFunctions(analysis: AbcAnalysis): readonly AbcFunction[] {
  return analysis.modules.flatMap((module) => [
    ...module.functions,
    ...module.classes.flatMap((klass) => klass.methods),
  ]);
}

function qualified(scope: string, name: string): string {
  return scope.length === 0 ? name : `${scope}::${name}`;
}

const isEntryPoint = process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;
if (isEntryPoint) {
  process.exitCode = await runCli(process.argv.slice(2));
}
