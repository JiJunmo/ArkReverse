import type { AnnotationKind, AnnotationRecord, AnnotationSnapshot, AnnotationState,
  EntityKind, EntityQueryResult, IndexService } from "@arkreverse/index";

const RENAMEABLE = new Set<EntityKind>(["module", "module-record", "class", "function", "field"]);
const RESERVED = new Set(["await", "break", "case", "catch", "class", "const", "continue", "debugger",
  "default", "delete", "do", "else", "enum", "export", "extends", "false", "finally", "for", "function",
  "if", "import", "in", "instanceof", "let", "new", "null", "return", "static", "super", "switch",
  "this", "throw", "true", "try", "typeof", "var", "void", "while", "with", "yield"]);

export interface ProjectAnnotationState extends AnnotationState {
  readonly attached: boolean;
  readonly currentDisplayName: string | null;
}

export interface ProjectAnnotationSnapshot extends Omit<AnnotationSnapshot, "annotations"> {
  readonly schemaVersion: 1;
  readonly kind: "project-annotation-snapshot";
  readonly annotations: readonly ProjectAnnotationState[];
}

export interface ProjectAnnotationDetail {
  readonly schemaVersion: 1;
  readonly kind: "project-annotation-detail";
  readonly revision: number;
  readonly entityKey: string;
  readonly entity: EntityQueryResult | null;
  readonly current: readonly ProjectAnnotationState[];
  readonly history: readonly AnnotationRecord[];
}

export class AnnotationError extends Error {
  constructor(readonly code: "ENTITY_NOT_FOUND" | "INVALID_ANNOTATION" | "NAME_CONFLICT" | "NOTHING_TO_UNDO",
              message: string) { super(message); }
}

/** User-owned overlay. It never rewrites raw facts, generated source, or target application bytes. */
export class AnnotationService {
  constructor(private readonly index: IndexService,
              private readonly fallbackEntity?: (entityKey: string) => EntityQueryResult | null) {}

  detail(entityKey: string): ProjectAnnotationDetail {
    const entity = this.entity(entityKey);
    const snapshot = this.index.annotationSnapshot([entityKey]);
    return { schemaVersion: 1, kind: "project-annotation-detail", revision: snapshot.revision,
      entityKey, entity, current: snapshot.annotations.map((item) => present(item, entity)),
      history: this.index.annotationHistory(entityKey) };
  }

  snapshot(entityKeys?: readonly string[]): ProjectAnnotationSnapshot {
    const snapshot = this.index.annotationSnapshot(entityKeys);
    return { schemaVersion: 1, kind: "project-annotation-snapshot", revision: snapshot.revision,
      annotations: snapshot.annotations.map((item) => present(item, this.entity(item.entityKey))) };
  }

  renameMap(entityKeys?: readonly string[]): ReadonlyMap<string, string> {
    const snapshot = this.index.annotationSnapshot(entityKeys);
    return new Map(snapshot.annotations.filter((item) => item.kind === "rename")
      .map((item) => [item.entityKey, item.value]));
  }

  set(input: { readonly entityKey: string; readonly kind: AnnotationKind; readonly value: string }): ProjectAnnotationDetail {
    const entity = this.requireEntity(input.entityKey); const value = validateValue(input.kind, input.value);
    if (input.kind === "rename") {
      if (!RENAMEABLE.has(entity.kind)) throw new AnnotationError("INVALID_ANNOTATION",
        `这种实体不能重命名：${entity.kind}`);
      const conflict = this.index.renameConflict(entity.entityKey, value)?.entityKey ??
        this.index.baselineRenameConflict(entity.entityKey, value);
      if (conflict !== null) throw new AnnotationError("NAME_CONFLICT",
        `同一作用域已经存在名称 ${JSON.stringify(value)}：${conflict}`);
    }
    this.index.setAnnotation(identity(entity), input.kind, value);
    return this.detail(input.entityKey);
  }

  clear(entityKey: string, kind: AnnotationKind): ProjectAnnotationDetail {
    const entity = this.requireEntity(entityKey);
    if (this.index.annotationState(entityKey, kind).length > 0) this.index.setAnnotation(identity(entity), kind, null);
    return this.detail(entityKey);
  }

  undo(entityKey: string, kind?: AnnotationKind): ProjectAnnotationDetail {
    this.requireEntity(entityKey);
    if (this.index.undoAnnotation(entityKey, kind) === null)
      throw new AnnotationError("NOTHING_TO_UNDO", "没有可以撤销的批注操作");
    return this.detail(entityKey);
  }

  private requireEntity(entityKey: string): EntityQueryResult {
    const entity = this.entity(entityKey);
    if (entity === null) throw new AnnotationError("ENTITY_NOT_FOUND", `项目索引中找不到实体：${entityKey}`);
    return entity;
  }

  private entity(entityKey: string): EntityQueryResult | null {
    return this.index.entity(entityKey) ?? this.fallbackEntity?.(entityKey) ?? null;
  }
}

function identity(entity: EntityQueryResult) {
  return { entityKey: entity.entityKey, artifactId: entity.artifactId,
    entityKind: entity.kind, originalEntityId: entity.originalEntityId } as const;
}

function validateValue(kind: AnnotationKind, input: string): string {
  const value = input.replaceAll("\r\n", "\n").replaceAll("\r", "\n").trim();
  if (value.length === 0) throw new AnnotationError("INVALID_ANNOTATION",
    kind === "rename" ? "名称不能为空" : "批注不能为空");
  if (kind === "comment") {
    if ([...value].length > 10_000) throw new AnnotationError("INVALID_ANNOTATION", "批注不能超过 10000 个字符");
    return value;
  }
  if ([...value].length > 128) throw new AnnotationError("INVALID_ANNOTATION", "名称不能超过 128 个字符");
  if (!/^[$_\p{ID_Start}][$\u200c\u200d_\p{ID_Continue}]*$/u.test(value) || RESERVED.has(value))
    throw new AnnotationError("INVALID_ANNOTATION", "名称必须是合法且非保留的 JavaScript 标识符");
  return value;
}

function present(annotation: AnnotationState, entity: EntityQueryResult | null): ProjectAnnotationState {
  return { ...annotation, attached: entity !== null && entity.artifactId === annotation.artifactId &&
    entity.kind === annotation.entityKind && entity.originalEntityId === annotation.originalEntityId,
    currentDisplayName: entity?.displayName ?? null };
}
