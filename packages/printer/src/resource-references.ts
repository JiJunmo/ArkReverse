import * as ts from "typescript";
export interface JavaScriptResourceReference {
  readonly start: number; readonly end: number; readonly expression: string;
  readonly declaration: string; readonly resourceId: number | null; readonly kind: "resource-call" | "resource-object" | "rawfile-call";
}

/** Syntactic candidates only. A same-valued integer or a matching string by itself is not a resource reference. */
export function inspectResourceReferences(text: string): readonly JavaScriptResourceReference[] {
  const file = ts.createSourceFile("generated.js", text, ts.ScriptTarget.ES2022, true, ts.ScriptKind.JS);
  const references: JavaScriptResourceReference[] = [];
  const add = (node: ts.Node, declaration: string, resourceId: number | null, kind: JavaScriptResourceReference["kind"]) => {
    if (references.length >= 10000) return;
    const start = node.getStart(file), end = node.end;
    references.push({ start, end, expression: text.slice(start, Math.min(end, start + 500)), declaration, resourceId, kind });
  };
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && ["$r", "$rawfile"].includes(node.expression.text)) {
      const argument = node.arguments[0];
      if (argument !== undefined && ts.isStringLiteral(argument)) add(node, argument.text, null,
        node.expression.text === "$rawfile" ? "rawfile-call" : "resource-call");
    }
    if (ts.isObjectLiteralExpression(node)) {
      const fields = new Map(node.properties.flatMap(property => ts.isPropertyAssignment(property) &&
        (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) ? [[property.name.text, property.initializer] as const] : []));
      const id = fields.get("id"), type = fields.get("type"), params = fields.get("params");
      const name = params !== undefined && ts.isArrayLiteralExpression(params) ? params.elements[0] : undefined;
      if (id !== undefined && ts.isNumericLiteral(id) && type !== undefined && ts.isNumericLiteral(type) &&
          name !== undefined && ts.isStringLiteral(name) && /^(?:app|sys)\.[A-Za-z_]+\.[^\s]+$/.test(name.text))
        add(node, name.text, Number(id.text), "resource-object");
    }
    ts.forEachChild(node, visit);
  };
  visit(file); return references;
}
