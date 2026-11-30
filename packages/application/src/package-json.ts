import * as ts from "typescript";

function pointerKeys(pointer: string): string[] | null {
  if (pointer === "") return [];
  if (!pointer.startsWith("/") || /~(?![01])/.test(pointer)) return null;
  return pointer.slice(1).split("/").map(key => key.replaceAll("~1", "/").replaceAll("~0", "~"));
}

export function jsonValueAtPointer(value: unknown, pointer: string): unknown {
  const keys = pointerKeys(pointer);
  if (keys === null) return undefined;
  for (const key of keys) {
    if (value === null || typeof value !== "object" || !Object.hasOwn(value, key) ||
      (Array.isArray(value) && !/^(0|[1-9]\d*)$/.test(key))) return undefined;
    value = (value as Record<string, unknown>)[key];
  }
  return value;
}

/** Offsets refer to the same UTF-16 text returned by the package preview. */
export function jsonLocation(text: string, pointer: string): { start: number; end: number; line: number } | null {
  const keys = pointerKeys(pointer);
  if (keys === null) return null;
  try {
    if (jsonValueAtPointer(JSON.parse(text), pointer) === undefined) return null;
    const file = ts.parseJsonText("package.json", text);
    let value: ts.Node | undefined = file.statements[0]?.expression;
    let field = value;
    for (const key of keys) {
      if (value === undefined) return null;
      if (ts.isObjectLiteralExpression(value)) {
        let property: ts.PropertyAssignment | undefined;
        for (let index = value.properties.length - 1; index >= 0; index--) {
          const node = value.properties[index]!;
          if (ts.isPropertyAssignment(node) && ts.isStringLiteral(node.name) && node.name.text === key) {
            property = node;
            break;
          }
        }
        if (property === undefined) return null;
        field = property;
        value = property.initializer;
      } else if (ts.isArrayLiteralExpression(value)) {
        field = value = value.elements[Number(key)];
      } else return null;
    }
    if (field === undefined) return null;
    const start = field.getStart(file);
    return { start, end: field.getEnd(), line: file.getLineAndCharacterOfPosition(start).line + 1 };
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof RangeError) return null;
    throw error;
  }
}
