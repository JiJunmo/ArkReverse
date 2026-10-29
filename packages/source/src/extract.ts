export function extractFunctionSource(applicationSource: string, emittedName: string): string | null {
  return extractFunctionSourceLocation(applicationSource, emittedName)?.content ?? null;
}

export function extractFunctionSourceLocation(applicationSource: string, emittedName: string): {
  readonly content: string;
  readonly start: number;
  readonly end: number;
} | null {
  const escaped = emittedName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const startPattern = new RegExp(`^(?:async\\s+)?function\\s+${escaped}\\s*\\([^)]*\\)\\s*\\{`, "m");
  const match = startPattern.exec(applicationSource);
  if (match === null) return null;
  const open = match.index + match[0].lastIndexOf("{");
  const close = matchingBrace(applicationSource, open);
  if (close === null) return null;
  const raw = applicationSource.slice(match.index, close + 1);
  const content = raw.trimEnd();
  return { content, start: match.index, end: match.index + content.length };
}

function matchingBrace(source: string, open: number): number | null {
  let depth = 0; let state: "code" | "single" | "double" | "template" | "line" | "block" = "code";
  for (let index = open; index < source.length; index++) {
    const char = source[index]!; const next = source[index + 1];
    if (state === "code") {
      if (char === "'") state = "single";
      else if (char === '"') state = "double";
      else if (char === "`") state = "template";
      else if (char === "/" && next === "/") { state = "line"; index++; }
      else if (char === "/" && next === "*") { state = "block"; index++; }
      else if (char === "{") depth++;
      else if (char === "}" && --depth === 0) return index;
    } else if ((state === "single" || state === "double" || state === "template") && char === "\\") index++;
    else if (state === "single" && char === "'") state = "code";
    else if (state === "double" && char === '"') state = "code";
    else if (state === "template" && char === "`") state = "code";
    else if (state === "line" && (char === "\n" || char === "\r")) state = "code";
    else if (state === "block" && char === "*" && next === "/") { state = "code"; index++; }
  }
  return null;
}
