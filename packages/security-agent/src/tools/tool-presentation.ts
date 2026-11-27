/** Compact model views. Immutable evidence keeps the complete original DTO. */
export function presentToolData(tool: string, value: unknown, args: Record<string, unknown> = {}, componentName?: string): unknown {
  const data = record(value);
  if (tool === "arkreverse_get_source_file" && typeof data.text === "string") {
    const offset = range(args.offset, 0, 100_000_000), limit = range(args.limit, 6_000, 12_000, 1);
    const includeFunctions = offset === 0 || args.functionOffset !== undefined;
    const functionOffset = range(args.functionOffset, 0, 1_000_000), functions = array(data.functions);
    const identity = pick(record(data.identity), ["artifactId", "sourceUnitKey"]);
    return {
      sourceId: data.sourceId,
      logicalPath: data.logicalPath,
      ...(Object.keys(identity).length ? { identity } : {}),
      text: data.text.slice(offset, offset + limit),
      offset,
      totalCharacters: data.text.length,
      nextOffset: offset + limit < data.text.length ? offset + limit : null,
      ...(includeFunctions
        ? {
            functions: functions.slice(functionOffset, functionOffset + 40).map(value => pick(record(value), ["entityKey", "displayName", "state"])),
            nextFunctionOffset: functionOffset + 40 < functions.length ? functionOffset + 40 : null,
          }
        : {}),
      coverage: data.coverage,
      diagnostics: shortDiagnostics(data.diagnostics),
      diagnosticsTruncated: array(data.diagnostics).length > 8,
    };
  }
  if (tool === "arkreverse_get_function" && typeof data.content === "string") {
    const offset = range(args.offset, 0, 100_000_000), limit = range(args.limit, 6_000, 12_000, 1);
    return { sourceId: data.sourceId, filename: data.filename, mapping: data.mapping,
      content: data.content.slice(offset, offset + limit), offset, totalCharacters: data.content.length,
      nextOffset: offset + limit < data.content.length ? offset + limit : null, quality: data.quality,
      diagnostics: shortDiagnostics(data.diagnostics), diagnosticsTruncated: array(data.diagnostics).length > 8 };
  }
  if (tool === "arkreverse_get_disassembly") return { ...pick(data, ["artifactId", "sourceUnitKey", "logicalPath", "functionEntityKey", "displayName", "page"]),
    instructions: array(data.instructions).map(value => {
      const instruction = record(value), opcode = record(instruction.opcode);
      const operands = array(instruction.operands)
        .filter(v => record(v).reference !== undefined)
        .map(v => pick(record(v), ["kind", "value", "signedValue", "reference"]));
      return { pc: instruction.pc, opcode: opcode.name ?? instruction.opcode, text: instruction.text,
        ...(operands.length ? { operands } : {}),
        ...(array(instruction.targets).length ? { targets: instruction.targets } : {}),
        ...(instruction.canThrow ? { canThrow: true } : {}),
        ...(instruction.terminator ? { terminator: true } : {}) };
    }) };
  if (tool === "arkreverse_get_app_info") return { scopeComplete: data.scopeComplete, diagnostics: data.diagnostics,
    modules: array(data.modules).map(value => {
      const module = record(value);
      return { name: module.name, app: pick(record(module.app), ["bundleName", "versionName", "minAPIVersion", "targetAPIVersion"]),
        permissions: array(module.permissions).map(value => record(value).name ?? value),
        components: array(module.components).filter(value => !componentName || record(value).name === componentName)
          .map(value => pick(record(value), ["name", "type", "source", "evidence"])) };
    }) };
  return value;
}

function record(value: unknown): Record<string, unknown> { return value && typeof value === "object" ? value as Record<string, unknown> : {}; }
function array(value: unknown): unknown[] { return Array.isArray(value) ? value : []; }
function pick(value: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> {
  return Object.fromEntries(keys.filter(key => value[key] !== undefined).map(key => [key, value[key]]));
}
function range(value: unknown, fallback: number, maximum: number, minimum = 0): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= minimum ? Math.min(value, maximum) : fallback;
}
function shortDiagnostics(value: unknown): unknown[] {
  return array(value).slice(0, 8).map(value => {
    const entry = record(value);
    return { code: entry.code, message: typeof entry.message === "string" ? entry.message.slice(0, 300) : String(value).slice(0, 300) };
  });
}
