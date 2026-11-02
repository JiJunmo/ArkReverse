import { lstat, readFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";

const ANALYSIS_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export interface ProjectDeletionTarget {
  readonly scope: "analysis" | "workspace";
  readonly path: string;
  readonly name: string;
  readonly projectId: string;
}

/** Resolves only a current workspace or one of its verified analysis directories. */
export async function resolveProjectDeletionTarget(
  projectRoot: string,
  selectedProjectId: string,
): Promise<ProjectDeletionTarget> {
  const root = resolve(projectRoot);
  const project = record(JSON.parse(await readFile(join(root, "project.json"), "utf8")), "项目清单");
  const projectId = stringProperty(project, "projectId", "项目清单");
  const projectName = stringProperty(project, "name", "项目清单");
  if (selectedProjectId === projectId) return { scope: "workspace", path: root, name: projectName, projectId };

  if (!ANALYSIS_ID.test(selectedProjectId)) throw new Error("分析项目标识无效，已拒绝删除");
  const target = join(root, "analyses", selectedProjectId);
  const targetInfo = await lstat(target);
  if (!targetInfo.isDirectory() || targetInfo.isSymbolicLink()) throw new Error("分析项目目录无效，已拒绝删除");
  const manifestPath = join(target, "pipeline.json");
  const manifestInfo = await lstat(manifestPath);
  if (!manifestInfo.isFile() || manifestInfo.isSymbolicLink()) throw new Error("分析项目清单无效，已拒绝删除");
  const manifest = record(JSON.parse(await readFile(manifestPath, "utf8")), "分析项目清单");
  if (manifest.kind !== "project-analysis-pipeline" || manifest.pipelineId !== selectedProjectId ||
      manifest.projectId !== projectId) throw new Error("分析项目清单与当前工作区不匹配，已拒绝删除");
  const rootInput = record(manifest.root, "分析输入");
  const sourceName = typeof rootInput.sourceName === "string" && rootInput.sourceName.length > 0
    ? rootInput.sourceName : basename(target);
  return { scope: "analysis", path: target, name: sourceName, projectId };
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`${label}无效，已拒绝删除`);
  return value as Record<string, unknown>;
}

function stringProperty(value: Readonly<Record<string, unknown>>, key: string, label: string): string {
  const property = value[key];
  if (typeof property !== "string" || property.length === 0) throw new Error(`${label}缺少 ${key}，已拒绝删除`);
  return property;
}
