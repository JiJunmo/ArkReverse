import type { SourceOutputMode, SourceResultV1 } from "@arkreverse/protocol";
import type { SourceUnit } from "@arkreverse/source";

export class NavigationError extends Error {
  constructor(
    readonly code: "STALE_SOURCE" | "INVALID_OFFSET" | "ENTITY_NOT_FOUND",
    message: string,
  ) {
    super(message);
  }
}
export interface NavigationProvider {
  readonly units: () => readonly SourceUnit[];
  readonly source: (
    key: string,
    mode: SourceOutputMode,
  ) => Promise<SourceResultV1>;
}
export class NavigationService {
  constructor(private readonly provider: NavigationProvider) {}
  async resolve(input: {
    readonly sourceUnitKey: string;
    readonly sourceId: string;
    readonly offset: number;
    readonly mode?: SourceOutputMode;
  }) {
    const view = await this.provider.source(
      input.sourceUnitKey,
      input.mode ?? "readable-js",
    );
    if (view.sourceId !== input.sourceId)
      throw new NavigationError(
        "STALE_SOURCE",
        "源码版本已变化，请刷新后再定位",
      );
    if (
      !Number.isSafeInteger(input.offset) ||
      input.offset < 0 ||
      input.offset > view.text.length
    )
      throw new NavigationError("INVALID_OFFSET", "字符位置无效");
    const strict = view.symbols
      .filter(
        (symbol) =>
          symbol.range.start <= input.offset && input.offset < symbol.range.end,
      )
      .sort(
        (a, b) => a.range.end - a.range.start - (b.range.end - b.range.start),
      )[0];
    // Allow clicking immediately after an identifier (e.g. `foo|()`) when no symbol strictly contains the caret.
    const symbol =
      strict ??
      view.symbols
        .filter(
          (symbol) =>
            symbol.range.start < symbol.range.end &&
            symbol.range.end === input.offset,
        )
        .sort(
          (a, b) => a.range.end - a.range.start - (b.range.end - b.range.start),
        )[0];
    const keys =
      symbol?.target.resolution === "exact"
        ? [symbol.target.entityKey]
        : symbol?.target.resolution === "candidate"
          ? symbol.target.entityKeys
          : [];
    const candidates = keys.flatMap((entityKey) =>
      this.provider.units().flatMap((unit) => {
        if (unit.sourceUnitKey === entityKey) {
          return [{
            entityKey,
            displayName: unit.logicalPath.split("/").at(-1) ?? unit.logicalPath,
            logicalPath: unit.logicalPath,
          }];
        }
        const matchedClass = unit.classes.find((cls) => cls.classUnitKey === entityKey);
        if (matchedClass) {
          return [{
            entityKey,
            displayName: matchedClass.displayName,
            logicalPath: unit.logicalPath,
          }];
        }
        return functions(unit)
          .filter((fn) => fn.entityKey === entityKey)
          .map((fn) => ({
            entityKey,
            displayName: fn.displayName,
            logicalPath: unit.logicalPath,
          }));
      }),
    );
    return {
      sourceId: view.sourceId,
      symbol: symbol ?? null,
      candidates,
      target: symbol?.target ?? {
        resolution: "unresolved" as const,
        reason:
          "该位置没有可验证实体；局部变量、普通字符串和注释不能按名称跳转",
      },
    };
  }
  async locate(
    entityKey: string,
    mode: SourceOutputMode = "readable-js",
    pc?: string,
  ) {
    if (pc !== undefined && !/^(?:0|[1-9][0-9]*)$/.test(pc))
      throw new NavigationError("INVALID_OFFSET", "PC 必须为十进制非负整数");
    const units = this.provider
      .units()
      .filter((unit) =>
        unit.sourceUnitKey === entityKey || functions(unit).some((fn) => fn.entityKey === entityKey) || unit.classes.some(cls => cls.classUnitKey === entityKey),
      );
    if (!units.length)
      throw new NavigationError("ENTITY_NOT_FOUND", "实体没有源码归属");
    return Promise.all(
      units.map(async (unit) => {
        const view = await this.provider.source(unit.sourceUnitKey, mode);
        const symbol = view.symbols.find(
          (symbol) =>
            symbol.role === "definition" &&
            symbol.target.resolution === "exact" &&
            symbol.target.entityKey === entityKey,
        );
        const fn = view.functions.find((fn) => fn.entityKey === entityKey);
        const origin =
          pc === undefined
            ? undefined
            : view.origins
                .filter(
                  (item) =>
                    "range" in item &&
                    item.locations.some(
                      (location) =>
                        location.functionEntityKey === entityKey &&
                        BigInt(location.startPc) <= BigInt(pc) &&
                        BigInt(pc) < BigInt(location.endPcExclusive),
                    ),
                )
                .sort(
                  (a, b) =>
                    ("range" in a ? a.range.end - a.range.start : Infinity) -
                    ("range" in b ? b.range.end - b.range.start : Infinity),
                )[0];
        const owningClass = !symbol && fn?.state === "generated" && fn.bodyRange === null
          ? unit.classes.find(cls => cls.constructor.entityKey === entityKey || cls.methods.some(m => m.entityKey === entityKey))
          : undefined;
        const classSymbol = owningClass
          ? view.symbols.find(s => s.role === "definition" && s.target.resolution === "exact" && s.target.entityKey === owningClass.classUnitKey)
          : undefined;
        const resolvedState = fn?.state ?? (symbol || unit.sourceUnitKey === entityKey ? "generated" : "unsupported");
        const inlinedInParent = fn?.state === "generated" && fn.bodyRange === null;
        return {
          entityKey,
          sourceUnitKey: unit.sourceUnitKey,
          logicalPath: unit.logicalPath,
          sourceId: view.sourceId,
          sourceMode: mode,
          range:
            origin && "range" in origin
              ? origin.range
              : (symbol?.range ?? fn?.bodyRange ?? classSymbol?.range ?? (unit.sourceUnitKey === entityKey || inlinedInParent ? { sourceId: view.sourceId, start: 0, end: 0 } : null)),
          precision: origin?.precision ?? "function",
          state: resolvedState,
          bodyVerifiable: resolvedState === "generated",
          ...(inlinedInParent ? { inlinedInParent: true } : {}),
          reason: unit.sourceUnitKey === entityKey ? '模块级引用，定位到所属源码文件' : symbol
            ? "带实体身份的源码定义"
            : inlinedInParent
              ? "函数体已验证并内联为类静态字段/静态块或模块顶层语句"
              : "函数尚未生成定义，保留字节码和诊断入口",
        };
      }),
    );
  }
}
function functions(unit: SourceUnit) {
  return [
    ...unit.functions,
    ...unit.internalFunctions,
    ...unit.classes.flatMap((cls) => [cls.constructor, ...cls.methods]),
  ];
}
