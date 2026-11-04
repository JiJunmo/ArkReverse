import { extractFunctionSource } from "./extract.js";
import type { SourceFileSummary, SourceFunctionSummary } from "./source-project.js";

interface ImplementationParts {
  readonly async: boolean;
  readonly parameters: readonly string[];
  readonly body: string;
}

interface ReadableNames {
  readonly classNames: ReadonlyMap<string, string>;
  readonly functionNames: ReadonlyMap<string, string>;
  readonly memberNames: ReadonlyMap<string, string>;
  readonly closureReferences: ReadonlyMap<string, string>;
}

export type ReadableNameOverrides = ReadonlyMap<string, string>;

export function readableClosureReferences(file: SourceFileSummary,
                                           overrides: ReadableNameOverrides = new Map()): ReadonlyMap<string, string> {
  return readableNames(file, overrides).closureReferences;
}

export function renderReadableSourceFile(file: SourceFileSummary, runtimeSource: string,
                                         overrides: ReadableNameOverrides = new Map(),
                                         onFunction?: (entityKey: string, start: number, end: number) => void,
                                         onClass?: (constructorKey: string, start: number, end: number) => void): string {
  const lines = [
    `// ArkReverse 可读源码视图`,
    `// 原始模块：${file.moduleName}`,
    "// 名字、字符串和函数关系来自字节码；无法确定的捕获环境仍以 __ark_env 表示。",
    "// “底层实现”视图保留完整运行辅助代码和实体注册关系。",
    "",
  ];
  const names = readableNames(file, overrides);
  const appendFunction = (fn: SourceFunctionSummary, content: string) => {
    const start = lines.join("\n").length + 1;
    lines.push(content);
    if (extractFunctionSource(runtimeSource, fn.emittedName) !== null)
      onFunction?.(fn.id, start, start + content.length);
  };
  appendBindings(lines, file);
  for (const sourceClass of file.classes) {
    const className = names.classNames.get(sourceClass.constructor.id)!;
    if (className !== sourceClass.name) lines.push(`// 原始类名：${JSON.stringify(sourceClass.name)}`);
    const inheritance = readableInheritance(sourceClass, names);
    if (inheritance.note !== null) lines.push(inheritance.note);
    const classStart = lines.join("\n").length + 1;
    lines.push(`class ${className}${inheritance.clause} {`);
    onClass?.(sourceClass.constructor.id, classStart + 6, classStart + 6 + className.length);
    appendFunction(sourceClass.constructor, indent(renderReadableMember(sourceClass.constructor, runtimeSource, className,
      names.closureReferences, names.memberNames.get(sourceClass.constructor.id))));
    for (const method of sourceClass.methods) {
      lines.push(""); appendFunction(method, indent(renderReadableMember(method, runtimeSource, className,
        names.closureReferences, names.memberNames.get(method.id))));
    }
    lines.push("}", "");
  }
  if (file.functions.length > 0) {
    lines.push("// 顶层函数");
    for (const fn of file.functions) {
      const name = names.functionNames.get(fn.id)!;
      appendFunction(fn, renderReadableFunction(fn, runtimeSource, 1, name, names.closureReferences)); lines.push("");
    }
  }
  if (file.internalFunctions.length > 0) {
    lines.push("// 内部与匿名函数");
    for (const [index, fn] of file.internalFunctions.entries()) {
      const name = names.functionNames.get(fn.id)!;
      appendFunction(fn, renderReadableFunction(fn, runtimeSource, index + 1, name, names.closureReferences)); lines.push("");
    }
  }
  return `${lines.join("\n").trimEnd()}\n`;
}

function readableInheritance(sourceClass: SourceFileSummary["classes"][number], names: ReadableNames): {
  readonly clause: string;
  readonly note: string | null;
} {
  const base = sourceClass.baseClass;
  if (base === null) return { clause: "", note: null };
  if (base.kind === "null") return { clause: " extends null", note: null };
  const resolvedName = base.targetFunctionId === null ? undefined : names.classNames.get(base.targetFunctionId);
  const displayName = resolvedName ?? base.displayName;
  if (displayName !== null && sourceExpressionPath(displayName)) {
    const note = base.certainty === "exact" ? null : `// 父类名来自字节码，但尚未解析到本应用内的类实体。`;
    return { clause: ` extends ${displayName}`, note };
  }
  return { clause: "", note: "// 父类存在，但当前还无法可靠解析；未猜测父类名。" };
}

function sourceExpressionPath(value: string): boolean {
  return value.split(".").every((part) => /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(part) && !reserved(part));
}

export function renderReadableFunction(fn: SourceFunctionSummary, runtimeSource: string,
                                       anonymousIndex = 1, preferredName?: string,
                                       closureReferences: ReadonlyMap<string, string> = new Map()): string {
  const source = extractFunctionSource(runtimeSource, fn.emittedName);
  if (source === null) return `// 未找到 ${fn.qualifiedName} 的底层函数体。`;
  const parts = implementationParts(source);
  if (parts === null) return source;
  const name = preferredName ?? functionIdentifier(fn, anonymousIndex);
  const parameters = visibleParameters(parts.parameters);
  const body = readableBody(parts.body, name, false, false, closureReferences);
  const original = name === fn.symbolName || fn.memberKind === "anonymous" ? "" :
    `// 原始函数名：${JSON.stringify(fn.symbolName)}\n`;
  return `${original}${parts.async ? "async " : ""}function ${name}(${parameters.join(", ")}) ${body}`;
}

function renderReadableMember(fn: SourceFunctionSummary, runtimeSource: string, className: string,
                              closureReferences: ReadonlyMap<string, string>, preferredName?: string): string {
  const source = extractFunctionSource(runtimeSource, fn.emittedName);
  if (source === null) return `// 未找到 ${fn.qualifiedName} 的底层函数体。`;
  const parts = implementationParts(source);
  if (parts === null) return source;
  const parameters = visibleParameters(parts.parameters);
  const constructor = fn.memberKind === "constructor";
  const memberName = preferredName ?? fn.symbolName;
  const body = readableBody(parts.body, constructor ? className : safeIdentifier(memberName, "method"), constructor,
    true, closureReferences);
  if (constructor) return `constructor(${parameters.join(", ")}) ${body}`;
  const prefix = fn.memberKind === "static-method" ? "static " :
    fn.memberKind === "getter" ? "get " : fn.memberKind === "setter" ? "set " : "";
  const name = propertyName(memberName);
  const asyncPrefix = parts.async && fn.memberKind !== "getter" && fn.memberKind !== "setter" ? "async " : "";
  const original = memberName === fn.symbolName ? "" : `// 原始方法名：${JSON.stringify(fn.symbolName)}\n`;
  return `${original}${prefix}${asyncPrefix}${name}(${parameters.join(", ")}) ${body}`;
}

function implementationParts(source: string): ImplementationParts | null {
  const match = /^(async\s+)?function\s+[A-Za-z_$][A-Za-z0-9_$]*\s*\(([^)]*)\)\s*\{/.exec(source);
  if (match === null) return null;
  const open = match[0].lastIndexOf("{"); const close = source.lastIndexOf("}");
  if (close < open) return null;
  return { async: match[1] !== undefined,
    parameters: splitParameters(match[2] ?? ""), body: source.slice(open, close + 1) };
}

function visibleParameters(parameters: readonly string[]): string[] {
  const hidden = ["__ark_env", "__ark_funcObj", "__ark_newTarget", "__ark_thisValue"];
  const visible = hidden.every((name, index) => parameters[index] === name) ? parameters.slice(hidden.length) : [...parameters];
  return visible.map((item) => item === "...__ark_args" ? "...args" : item);
}

function readableBody(body: string, functionName: string, constructor: boolean, member: boolean,
                      closureReferences: ReadonlyMap<string, string>): string {
  let output = replaceIdentifiers(body, new Map([
    ["__ark_thisValue", "this"], ["__ark_newTarget", "new.target"], ["__ark_funcObj", functionName],
  ]));
  // Readable declarations omit the four implementation ABI arguments.
  // This exact generated prologue captures actual user arguments, including extras.
  output = output.replace(/^(\s*const __ark_args = Array\.prototype\.slice\.call\(arguments), 4(\);)$/gm, "$1$2");
  output = replaceRuntimeFunctionReferences(output, closureReferences);
  output = recoverReadableBindings(output);
  output = recoverInlineBindings(output);
  output = simplifyReadableTemporaries(output);
  output = recoverStablePhis(output);
  output = simplifyReadableTemporaries(output);
  output = collapseUndefinedPhiAssignments(output);
  output = recoverOptionalChains(output);
  output = simplifyReadableTemporaries(output);
  output = recoverLogicalPhiBranches(output);
  output = simplifyReadableTemporaries(output);
  output = recoverRuntimeCalls(output);
  output = simplifyReadableTemporaries(output);
  output = simplifyReadableConditions(output);
  if (member) output = recoverSuperOperations(output);
  if (constructor && /^\{\s*return\s+this\s*;?\s*\}$/.test(output)) output = "{}";
  return output;
}

/**
 * Recover source-level names only when the bytecode emitted an exact lexical-name guard.
 * The guard is the compiler's own evidence that a module/captured value had this name;
 * no name is invented here.
 */
function recoverReadableBindings(source: string): string {
  const lines = source.split("\n");
  const parent = new Map<string, string>();
  const find = (value: string): string => {
    const current = parent.get(value);
    if (current === undefined) { parent.set(value, value); return value; }
    if (current === value) return value;
    const root = find(current); parent.set(value, root); return root;
  };
  const join = (left: string, right: string): void => {
    const leftRoot = find(left); const rightRoot = find(right);
    if (leftRoot !== rightRoot) parent.set(rightRoot, leftRoot);
  };
  for (const line of lines) {
    const alias = /^\s*(?:(?:const|let)\s+)?(tmp\d+)\s*=\s*(tmp\d+)\s*;\s*$/.exec(line);
    if (alias !== null) join(alias[1]!, alias[2]!);
  }
  const namesByRoot = new Map<string, Set<string>>();
  for (const line of lines) {
    const guard = /^\s*__ark_definedLexical\((tmp\d+),\s*("(?:[^"\\]|\\.)*")\);\s*$/.exec(line);
    if (guard === null) continue;
    let name: string;
    try { name = JSON.parse(guard[2]!) as string; } catch { continue; }
    if (!sourceIdentifier(name) || name.startsWith("__ark_")) continue;
    const root = find(guard[1]!); const names = namesByRoot.get(root) ?? new Set<string>();
    names.add(name); namesByRoot.set(root, names);
  }
  const replacement = new Map<string, string>();
  for (const value of parent.keys()) {
    const names = namesByRoot.get(find(value));
    if (names?.size === 1) replacement.set(value, [...names][0]!);
  }
  if (replacement.size > 0) {
    const kept: string[] = [];
    for (const line of lines) {
      const guard = /^\s*__ark_definedLexical\((tmp\d+),/.exec(line);
      if (guard !== null && replacement.has(guard[1]!)) continue;
      const bare = /^\s*let\s+(tmp\d+)\s*;\s*$/.exec(line);
      if (bare !== null && replacement.has(bare[1]!)) continue;
      const assignment = /^\s*(?:(?:const|let)\s+)?(tmp\d+)\s*=\s*(.+);\s*$/.exec(line);
      if (assignment !== null && replacement.has(assignment[1]!)) {
        const right = assignment[2]!.trim();
        const rightTemporary = /^(tmp\d+)$/.exec(right);
        if ((rightTemporary !== null && replacement.get(rightTemporary[1]!) === replacement.get(assignment[1]!)) ||
            /^__ark_loadExternalModule\(/.test(right) || /^__ark_loadLexical\(/.test(right)) continue;
      }
      kept.push(replaceIdentifiers(line, replacement));
    }
    source = kept.join("\n");
  }

  // The compiler stores `this` and user parameters in local lexical cells when nested
  // callbacks capture them. Their exact source expressions are still available here.
  const localCells = new Map<string, string>();
  for (const line of source.split("\n")) {
    const store = /^\s*__ark_storeLexical\(__ark_env,\s*0,\s*(\d+),\s*(this|arg\d+)\);\s*$/.exec(line);
    if (store !== null) localCells.set(store[1]!, store[2]!);
  }
  if (localCells.size > 0) {
    for (const [slot, expression] of localCells) source = source.replaceAll(
      new RegExp(`__ark_loadLexical\\(__ark_env,\\s*0,\\s*${slot}\\)`, "g"), expression);
    source = source.split("\n").filter((line) => {
      const store = /^\s*__ark_storeLexical\(__ark_env,\s*0,\s*(\d+),\s*(?:this|arg\d+)\);\s*$/.exec(line);
      return store === null || !localCells.has(store[1]!);
    }).join("\n");
    if (!/__ark_(?:load|store)Lexical\(/.test(source)) {
      source = source.replace(/(^|\n)\s*__ark_env = __ark_pushLexicalEnvironment\(__ark_env,\s*\d+\);/, "$1");
    }
  }
  return recoverDirectCalls(source);
}

function recoverSuperOperations(source: string): string {
  return source.split("\n").map((line) => {
    const call = /^(\s*)__ark_call\(\s*\(*__ark_superGet\([^,]+,\s*this,\s*("(?:[^"\\]|\\.)*")\)\)*,\s*this,\s*\[(.*)\]\);\s*$/.exec(line);
    if (call !== null) {
      let name: string;
      try { name = JSON.parse(call[2]!) as string; } catch { return line; }
      return `${call[1]}super${propertyAccess(name)}(${call[3]});`;
    }
    const store = /^(\s*)__ark_superSet\([^,]+,\s*this,\s*("(?:[^"\\]|\\.)*"),\s*(.*)\);\s*$/.exec(line);
    if (store === null) return line;
    let name: string;
    try { name = JSON.parse(store[2]!) as string; } catch { return line; }
    return `${store[1]}super${propertyAccess(name)} = ${store[3]};`;
  }).join("\n");
}

function recoverInlineBindings(source: string): string {
  const guarded = /__ark_definedLexical\(__ark_load(?:ExternalModule|Lexical)\([^()]*\),\s*("(?:[^"\\]|\\.)*")\)/g;
  return source.replace(guarded, (original, encoded: string) => {
    try {
      const name = JSON.parse(encoded) as string;
      return sourceIdentifier(name) && !name.startsWith("__ark_") ? name : original;
    } catch { return original; }
  });
}

function recoverStablePhis(source: string): string {
  const lines = source.split("\n");
  const assignments = new Map<string, string[]>();
  for (const line of lines) {
    const match = /^\s*(phi\d+)\s*=\s*(.+);\s*$/.exec(line);
    if (match === null) continue;
    const values = assignments.get(match[1]!) ?? [];
    values.push(match[2]!.trim()); assignments.set(match[1]!, values);
  }
  const replacements = new Map<string, string>();
  for (let pass = 0; pass < assignments.size; pass++) {
    let changed = false;
    for (const [name, values] of assignments) {
      if (replacements.has(name) || values.length === 0) continue;
      const normalized = values.map((value) => replaceIdentifiers(value, replacements));
      if (normalized.every((value) => value === normalized[0])) {
        replacements.set(name, normalized[0]!); changed = true;
      }
    }
    if (!changed) break;
  }
  if (replacements.size === 0) return source;
  const normalizedReplacements = new Map<string, string>();
  for (const [name, value] of replacements) {
    let normalized = value;
    for (let pass = 0; pass < replacements.size; pass++) {
      const next = replaceIdentifiers(normalized, replacements);
      if (next === normalized) break;
      normalized = next;
    }
    normalizedReplacements.set(name, normalized);
  }
  return lines.flatMap((line) => {
    const declaration = /^\s*let\s+(phi\d+)\s*;\s*$/.exec(line);
    if (declaration !== null && normalizedReplacements.has(declaration[1]!)) return [];
    const assignment = /^\s*(phi\d+)\s*=/.exec(line);
    if (assignment !== null && normalizedReplacements.has(assignment[1]!)) return [];
    return [replaceIdentifiers(line, normalizedReplacements)];
  }).join("\n");
}

function recoverOptionalChains(source: string): string {
  const pattern = /^(\s*)if \(null !== (arg\d+)\) \{\n\1    if \(void 0 !== \2\) \{\n\1        (?:const\s+)?(tmp\d+)\s*=\s*\2\.([A-Za-z_$][A-Za-z0-9_$]*);\n\1        if \(null !== \3\) \{\n\1            if \(void 0 !== \3\) \{\n\1                (phi\d+)\s*=\s*\(?\3\.([A-Za-z_$][A-Za-z0-9_$]*)\)?;\n\1            \}\n\1            else \{\n\1                \5\s*=\s*void 0;\n\1            \}\n\1        \}\n\1        else \{\n\1            \5\s*=\s*void 0;\n\1        \}\n\1    \}\n\1    else \{\n\1        \5\s*=\s*void 0;\n\1    \}\n\1\}\n\1else \{\n\1    \5\s*=\s*void 0;\n\1\}/gm;
  let output = source;
  for (let pass = 0; pass < 32; pass++) {
    const next = output.replace(pattern, (_match, indent: string, base: string, _temporary: string,
      firstProperty: string, target: string, secondProperty: string) =>
      `${indent}${target} = ${base}?.${firstProperty}?.${secondProperty};`);
    if (next === output) break;
    output = next;
  }
  return output;
}

function collapseUndefinedPhiAssignments(source: string): string {
  const pattern = /^(\s*)(tmp\d+) = void 0;\n\1(tmp\d+) = \2;\n\1(phi\d+) = \3;/gm;
  let output = source;
  for (let pass = 0; pass < 32; pass++) {
    const next = output.replace(pattern, "$1$4 = void 0;");
    if (next === output) break;
    output = next;
  }
  return output;
}

function recoverLogicalPhiBranches(source: string): string {
  const pattern = /^(\s*)if \(([^\n]+)\) \{\n\1    (phi\d+) = ([^;\n]+);\n\1\}\n\1else \{\n\1    \3 = ([^;\n]+);\n\1\}/gm;
  let output = source;
  for (let pass = 0; pass < 32; pass++) {
    let changed = false;
    output = output.replace(pattern, (_match, indent: string, condition: string, target: string,
      whenTrue: string, whenFalse: string) => {
      if (stripOuterParentheses(whenTrue.trim()) !== stripOuterParentheses(condition.trim())) return _match;
      changed = true;
      return `${indent}${target} = (${condition.trim()}) || (${whenFalse.trim()});`;
    });
    if (!changed) break;
  }
  return output;
}

function recoverRuntimeCalls(source: string): string {
  return source.split("\n").map((line) => {
    const indent = /^\s*/.exec(line)![0]!; const trimmed = line.trim();
    if (!trimmed.startsWith("__ark_call(") || !trimmed.endsWith(");")) return line;
    const open = trimmed.indexOf("("); const close = matchingCallEnd(trimmed, open);
    if (close !== trimmed.length - 1) return line;
    const parts = splitTopLevel(trimmed.slice(open + 1, close - 1));
    if (parts.length !== 3) return line;
    const callee = stripOuterParentheses(parts[0]!.trim());
    const receiver = stripOuterParentheses(parts[1]!.trim());
    const argumentsList = parts[2]!.trim();
    if (!argumentsList.startsWith("[") || !argumentsList.endsWith("]")) return line;
    const member = splitMemberAccess(callee);
    if (member === null || stripOuterParentheses(member.receiver) !== receiver) return line;
    return `${indent}${receiver}${member.access}(${argumentsList.slice(1, -1)});`;
  }).join("\n");
}

function simplifyReadableConditions(source: string): string {
  return source.split("\n").map((line) => {
    const match = /^(\s*if\s*)\((.*)\)(\s*\{\s*)$/.exec(line);
    if (match === null) return line;
    const expression = stripOuterParentheses(match[2]!);
    const terms = flattenLogicalOr(expression).map((term) => simplifyComparison(term));
    if (terms.length < 2 || terms.some((term) => term === null))
      return `${match[1]}(${expression})${match[3]}`;
    return `${match[1]}(${terms.join(" || ")})${match[3]}`;
  }).join("\n");
}

function flattenLogicalOr(value: string): string[] {
  const expression = stripOuterParentheses(value);
  const parts = splitTopLevelOperator(expression, "||");
  return parts.length < 2 ? [expression] : parts.flatMap(flattenLogicalOr);
}

function simplifyComparison(value: string): string | null {
  const expression = stripOuterParentheses(value);
  for (const operator of ["===", "!==", "==", "!=", ">=", "<=", ">", "<"]) {
    const parts = splitTopLevelOperator(expression, operator);
    if (parts.length === 2) return `${stripOuterParentheses(parts[0]!)} ${operator} ${stripOuterParentheses(parts[1]!)}`;
  }
  return null;
}

function splitTopLevelOperator(value: string, operator: string): string[] {
  const result: string[] = []; let start = 0;
  let parentheses = 0; let brackets = 0; let braces = 0;
  let state: "code" | "single" | "double" | "template" = "code";
  for (let index = 0; index < value.length; index++) {
    const char = value[index]!;
    if (state !== "code") {
      if (char === "\\") { index++; continue; }
      if ((state === "single" && char === "'") || (state === "double" && char === '"') ||
          (state === "template" && char === "`")) state = "code";
      continue;
    }
    if (char === "'") state = "single";
    else if (char === '"') state = "double";
    else if (char === "`") state = "template";
    else if (char === "(") parentheses++;
    else if (char === ")") parentheses--;
    else if (char === "[") brackets++;
    else if (char === "]") brackets--;
    else if (char === "{") braces++;
    else if (char === "}") braces--;
    else if (parentheses === 0 && brackets === 0 && braces === 0 && value.startsWith(operator, index)) {
      result.push(value.slice(start, index).trim()); start = index + operator.length; index += operator.length - 1;
    }
  }
  if (result.length === 0) return [value.trim()];
  result.push(value.slice(start).trim()); return result;
}

function propertyAccess(name: string): string {
  return sourceIdentifier(name) ? `.${name}` : `[${JSON.stringify(name)}]`;
}

function recoverDirectCalls(source: string): string {
  const lines = source.split("\n");
  const definitions = new Map<string, string>();
  for (const line of lines) {
    const assignment = /^\s*(?:(?:const|let)\s+)?(tmp\d+)\s*=\s*(.+);\s*$/.exec(line);
    if (assignment !== null) definitions.set(assignment[1]!, assignment[2]!.trim());
  }
  const consumedDefinitionNames = new Set<string>();
  const resolve = (value: string): { readonly value: string; readonly definitions: readonly string[] } => {
    const seen = new Set<string>(); let current = value;
    while (/^tmp\d+$/.test(current) && !seen.has(current)) {
      seen.add(current); const next = definitions.get(current);
      if (next === undefined) break; current = next;
    }
    return { value: current, definitions: [...seen] };
  };
  const recovered = lines.map((line) => {
    const call = /^(\s*)__ark_call\((tmp\d+|[A-Za-z_$][A-Za-z0-9_$]*\.[A-Za-z_$][A-Za-z0-9_$]*),\s*([A-Za-z_$][A-Za-z0-9_$]*),\s*\[(.*)\]\);\s*$/.exec(line);
    if (call === null) return line;
    const resolved = resolve(call[2]!); const receiver = call[3]!;
    const member = new RegExp(`^${escapeRegExp(receiver)}\\.([A-Za-z_$][A-Za-z0-9_$]*)$`).exec(resolved.value);
    if (member === null) return line;
    resolved.definitions.forEach((name) => consumedDefinitionNames.add(name));
    return `${call[1]}${receiver}.${member[1]}(${call[4]});`;
  });
  const removableDefinitions = new Set(consumedDefinitionNames);
  for (const line of recovered) {
    const bare = /^\s*let\s+(tmp\d+)\s*;\s*$/.exec(line);
    if (bare !== null && consumedDefinitionNames.has(bare[1]!)) continue;
    const assignment = /^\s*(?:(?:const|let)\s+)?(tmp\d+)\s*=/.exec(line);
    if (assignment !== null && consumedDefinitionNames.has(assignment[1]!)) continue;
    for (const name of consumedDefinitionNames)
      if (identifierCount(line, name) > 0) removableDefinitions.delete(name);
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (const line of recovered) {
      const assignment = /^\s*(?:(?:const|let)\s+)?(tmp\d+)\s*=\s*(.+);\s*$/.exec(line);
      if (assignment === null || removableDefinitions.has(assignment[1]!)) continue;
      for (const name of consumedDefinitionNames) if (removableDefinitions.has(name) &&
          identifierCount(assignment[2]!, name) > 0) {
        removableDefinitions.delete(name); changed = true;
      }
    }
  }
  return recovered.filter((line) => {
    const assignment = /^\s*(?:(?:const|let)\s+)?(tmp\d+)\s*=/.exec(line);
    return assignment === null || !removableDefinitions.has(assignment[1]!);
  }).join("\n");
}

function simplifyReadableTemporaries(source: string): string {
  let output = source;
  for (let pass = 0; pass < 256; pass++) {
    const lines = output.split("\n");
    const definitions = temporaryDefinitions(lines);
    let changed = false;
    for (const [name, definition] of definitions) {
      const uses = temporaryUseLines(lines, name, definition.line);
      if (uses.length > 0 && uses.every((line) => line > definition.line) &&
          stableReadableAlias(definition.expression)) {
        for (const useLine of uses) lines[useLine] = replaceIdentifiers(lines[useLine]!,
          new Map([[name, definition.expression]]));
        lines[definition.line] = ""; changed = true; break;
      }
      if (uses.length === 1 && uses[0]! > definition.line &&
          identifierCount(lines[uses[0]!]!, name) === 1 &&
          (pureReadableExpression(definition.expression) || nextCodeLine(lines, definition.line) === uses[0])) {
        const useLine = uses[0]!;
        lines[useLine] = replaceIdentifiers(lines[useLine]!,
          new Map([[name, inlineReadableExpression(definition.expression, lines[useLine]!, name)]]));
        lines[definition.line] = ""; changed = true; break;
      }
      if (uses.length === 0) {
        lines[definition.line] = pureReadableExpression(definition.expression) ? "" :
          `${definition.indent}${definition.expression};`;
        changed = true; break;
      }
    }
    if (!changed) break;
    output = lines.join("\n");
  }
  let lines = output.split("\n");
  lines = lines.filter((line) => {
    if (/^\s*;\s*$/.test(line)) return false;
    const declaration = /^\s*let\s+((?:tmp|phi)\d+)\s*;\s*$/.exec(line);
    return declaration === null || identifierCount(lines.join("\n"), declaration[1]!) > 1;
  });
  output = lines.join("\n")
    .replace(/(^|[^A-Za-z0-9_$])\(this\)\./gm, "$1this.")
    .replace(/(^|[^A-Za-z0-9_$])\(([A-Za-z_$][A-Za-z0-9_$]*)\)\./gm, "$1$2.")
    .replace(/\(\(("(?:[^"\\]|\\.)*" \+ [^()\n;]+)\) \+ ""\)/g, "($1)")
    .replace(/!\((this\.[^;\n]+)\)/g, "!$1")
    .replace(/return\s+\(?void 0\)?;/g, "return;");
  output = output.split("\n").map(simplifyAwaitExpression).join("\n");
  output = output.split("\n").filter((line) => line.trim().length > 0).join("\n");
  return output;
}

function simplifyAwaitExpression(line: string): string {
  const match = /^(.*\bawait\s+)(.+)(;\s*)$/.exec(line);
  if (match === null) return line;
  return `${match[1]}${stripOuterParentheses(match[2]!)}${match[3]}`;
}

interface TemporaryDefinition { readonly line: number; readonly indent: string; readonly expression: string }

function temporaryDefinitions(lines: readonly string[]): Map<string, TemporaryDefinition> {
  const candidates = new Map<string, TemporaryDefinition[]>();
  for (const [lineNumber, line] of lines.entries()) {
    const match = /^(\s*)(?:(?:const|let)\s+)?((?:tmp|phi)\d+)\s*=\s*(.+);\s*$/.exec(line);
    if (match === null) continue;
    const definitions = candidates.get(match[2]!) ?? [];
    definitions.push({ line: lineNumber, indent: match[1]!, expression: match[3]!.trim() });
    candidates.set(match[2]!, definitions);
  }
  return new Map([...candidates].flatMap(([name, definitions]) =>
    definitions.length === 1 ? [[name, definitions[0]!] as const] : []));
}

function temporaryUseLines(lines: readonly string[], name: string, definitionLine: number): number[] {
  const result: number[] = [];
  for (const [lineNumber, line] of lines.entries()) {
    if (lineNumber === definitionLine || /^\s*let\s+(?:tmp|phi)\d+\s*;\s*$/.test(line)) continue;
    if (identifierCount(line, name) > 0) result.push(lineNumber);
  }
  return result;
}

function nextCodeLine(lines: readonly string[], line: number): number | null {
  for (let index = line + 1; index < lines.length; index++)
    if (lines[index]!.trim().length > 0) return index;
  return null;
}

function pureReadableExpression(value: string): boolean {
  const expression = value.trim();
  return expression === "this" || expression === "void 0" || expression === "true" || expression === "false" ||
    expression === "null" || /^-?(?:\d+(?:\.\d+)?|\.\d+)$/.test(expression) ||
    /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(expression) ||
    /^"(?:[^"\\]|\\.)*"$/.test(expression) || /^'(?:[^'\\]|\\.)*'$/.test(expression);
}

function stableReadableAlias(value: string): boolean {
  const expression = value.trim();
  return expression === "this" || /^arg\d+$/.test(expression) || expression === "void 0" ||
    expression === "true" || expression === "false" || expression === "null" ||
    /^-?(?:\d+(?:\.\d+)?|\.\d+)$/.test(expression) ||
    /^"(?:[^"\\]|\\.)*"$/.test(expression) || /^'(?:[^'\\]|\\.)*'$/.test(expression);
}

function inlineReadableExpression(value: string, useLine: string, name: string): string {
  const expression = value.trim();
  const direct = new RegExp(`^\\s*(?:(?:const|let)\\s+)?tmp\\d+\\s*=\\s*${escapeRegExp(name)}\\s*;\\s*$`).test(useLine) ||
    new RegExp(`^\\s*return\\s+${escapeRegExp(name)}\\s*;\\s*$`).test(useLine);
  return pureReadableExpression(expression) || direct ? expression : `(${expression})`;
}

function stripOuterParentheses(value: string): string {
  let result = value.trim();
  while (result.startsWith("(")) {
    const end = matchingCallEnd(result, 0);
    if (end !== result.length) break;
    result = result.slice(1, -1).trim();
  }
  return result;
}

function splitTopLevel(value: string): string[] {
  const result: string[] = []; let start = 0;
  let parentheses = 0; let brackets = 0; let braces = 0;
  let state: "code" | "single" | "double" | "template" = "code";
  for (let index = 0; index < value.length; index++) {
    const char = value[index]!;
    if (state !== "code") {
      if (char === "\\") { index++; continue; }
      if ((state === "single" && char === "'") || (state === "double" && char === '"') ||
          (state === "template" && char === "`")) state = "code";
      continue;
    }
    if (char === "'") state = "single";
    else if (char === '"') state = "double";
    else if (char === "`") state = "template";
    else if (char === "(") parentheses++;
    else if (char === ")") parentheses--;
    else if (char === "[") brackets++;
    else if (char === "]") brackets--;
    else if (char === "{") braces++;
    else if (char === "}") braces--;
    else if (char === "," && parentheses === 0 && brackets === 0 && braces === 0) {
      result.push(value.slice(start, index)); start = index + 1;
    }
  }
  result.push(value.slice(start));
  return result;
}

function splitMemberAccess(value: string): { readonly receiver: string; readonly access: string } | null {
  let parentheses = 0; let brackets = 0; let candidate = -1;
  let state: "code" | "single" | "double" | "template" = "code";
  for (let index = 0; index < value.length; index++) {
    const char = value[index]!;
    if (state !== "code") {
      if (char === "\\") { index++; continue; }
      if ((state === "single" && char === "'") || (state === "double" && char === '"') ||
          (state === "template" && char === "`")) state = "code";
      continue;
    }
    if (char === "'") state = "single";
    else if (char === '"') state = "double";
    else if (char === "`") state = "template";
    else if (char === "(") parentheses++;
    else if (char === ")") parentheses--;
    else if (char === "[") brackets++;
    else if (char === "]") brackets--;
    else if (char === "." && parentheses === 0 && brackets === 0) candidate = index;
  }
  return candidate >= 0 && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(value.slice(candidate + 1))
    ? { receiver: value.slice(0, candidate), access: value.slice(candidate) } : null;
}

function identifierCount(source: string, identifier: string): number {
  let count = 0; replaceIdentifiers(source, new Map([[identifier, `__counted_${identifier}`]])).replace(
    new RegExp(`__counted_${escapeRegExp(identifier)}`, "g"), () => { count++; return ""; });
  return count;
}

function sourceIdentifier(value: string): boolean {
  return /^[$_\p{ID_Start}][$\u200c\u200d_\p{ID_Continue}]*$/u.test(value) && !reserved(value);
}

function escapeRegExp(value: string): string { return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }

function replaceRuntimeFunctionReferences(source: string, references: ReadonlyMap<string, string>): string {
  if (references.size === 0) return source;
  const helpers = new Set(["__ark_createClosure", "__ark_createMethod", "__ark_createClass"]);
  let output = ""; let copiedUntil = 0; let index = 0;
  let state: "code" | "single" | "double" | "template" | "line" | "block" = "code";
  while (index < source.length) {
    const char = source[index]!; const next = source[index + 1];
    if (state === "code") {
      if (char === "'") state = "single";
      else if (char === '"') state = "double";
      else if (char === "`") state = "template";
      else if (char === "/" && next === "/") { state = "line"; index += 2; continue; }
      else if (char === "/" && next === "*") { state = "block"; index += 2; continue; }
      else if (/[A-Za-z_$]/.test(char)) {
        let end = index + 1;
        while (end < source.length && /[A-Za-z0-9_$]/.test(source[end]!)) end++;
        const helper = source.slice(index, end); let open = end;
        while (open < source.length && /\s/.test(source[open]!)) open++;
        if (helpers.has(helper) && source[open] === "(") {
          const callEnd = matchingCallEnd(source, open);
          const key = firstStringArgument(source, open + 1);
          const reference = key === null ? undefined : references.get(key);
          if (callEnd !== null && reference !== undefined) {
            output += source.slice(copiedUntil, index) + reference;
            copiedUntil = callEnd; index = callEnd; continue;
          }
        }
        index = end; continue;
      }
    } else if ((state === "single" || state === "double" || state === "template") && char === "\\") {
      index += 2; continue;
    } else if (state === "single" && char === "'") state = "code";
    else if (state === "double" && char === '"') state = "code";
    else if (state === "template" && char === "`") state = "code";
    else if (state === "line" && (char === "\n" || char === "\r")) state = "code";
    else if (state === "block" && char === "*" && next === "/") { index += 2; state = "code"; continue; }
    index++;
  }
  return output + source.slice(copiedUntil);
}

function firstStringArgument(source: string, start: number): string | null {
  let index = start; while (index < source.length && /\s/.test(source[index]!)) index++;
  if (source[index] !== '"') return null;
  const begin = index++;
  while (index < source.length) {
    if (source[index] === "\\") { index += 2; continue; }
    if (source[index] === '"') {
      try { return JSON.parse(source.slice(begin, index + 1)) as string; }
      catch { return null; }
    }
    index++;
  }
  return null;
}

function matchingCallEnd(source: string, open: number): number | null {
  let depth = 0; let index = open;
  let state: "code" | "single" | "double" | "template" | "line" | "block" = "code";
  while (index < source.length) {
    const char = source[index]!; const next = source[index + 1];
    if (state === "code") {
      if (char === "'") state = "single";
      else if (char === '"') state = "double";
      else if (char === "`") state = "template";
      else if (char === "/" && next === "/") { state = "line"; index += 2; continue; }
      else if (char === "/" && next === "*") { state = "block"; index += 2; continue; }
      else if (char === "(") depth++;
      else if (char === ")" && --depth === 0) return index + 1;
    } else if ((state === "single" || state === "double" || state === "template") && char === "\\") {
      index += 2; continue;
    } else if (state === "single" && char === "'") state = "code";
    else if (state === "double" && char === '"') state = "code";
    else if (state === "template" && char === "`") state = "code";
    else if (state === "line" && (char === "\n" || char === "\r")) state = "code";
    else if (state === "block" && char === "*" && next === "/") { index += 2; state = "code"; continue; }
    index++;
  }
  return null;
}

function readableNames(file: SourceFileSummary, overrides: ReadableNameOverrides): ReadableNames {
  const usedNames = new Set<string>();
  const classNames = new Map<string, string>();
  const functionNames = new Map<string, string>();
  const memberNames = new Map<string, string>();
  const closureReferences = new Map<string, string>();
  for (const sourceClass of file.classes) {
    const className = uniqueIdentifier(safeIdentifier(overrides.get(sourceClass.constructor.id) ?? sourceClass.name,
      `RecoveredClass_${shortId(sourceClass.constructor.entityId)}`), usedNames);
    classNames.set(sourceClass.constructor.id, className);
    memberNames.set(sourceClass.constructor.id, className);
    closureReferences.set(sourceClass.constructor.id, className);
    for (const method of sourceClass.methods) {
      const memberName = overrides.get(method.id) ?? method.symbolName;
      memberNames.set(method.id, memberName);
      const owner = method.memberKind === "static-method" ? className : `${className}.prototype`;
      const descriptor = method.memberKind === "getter" || method.memberKind === "setter";
      const property = JSON.stringify(memberName);
      const reference = descriptor
        ? `Object.getOwnPropertyDescriptor(${owner}, ${property}).${method.memberKind === "getter" ? "get" : "set"}`
        : `${owner}[${property}]`;
      closureReferences.set(method.id, reference);
    }
  }
  for (const fn of file.functions) {
    const name = uniqueIdentifier(overrides.get(fn.id) ?? functionIdentifier(fn, 1), usedNames);
    functionNames.set(fn.id, name); closureReferences.set(fn.id, name);
  }
  for (const [index, fn] of file.internalFunctions.entries()) {
    const name = uniqueIdentifier(overrides.get(fn.id) ?? functionIdentifier(fn, index + 1), usedNames);
    functionNames.set(fn.id, name); closureReferences.set(fn.id, name);
  }
  return { classNames, functionNames, memberNames, closureReferences };
}

function replaceIdentifiers(source: string, replacements: ReadonlyMap<string, string>): string {
  let output = ""; let index = 0; let state: "code" | "single" | "double" | "template" | "line" | "block" = "code";
  while (index < source.length) {
    const char = source[index]!; const next = source[index + 1];
    if (state === "code") {
      if (char === "'") state = "single";
      else if (char === '"') state = "double";
      else if (char === "`") state = "template";
      else if (char === "/" && next === "/") { state = "line"; output += "//"; index += 2; continue; }
      else if (char === "/" && next === "*") { state = "block"; output += "/*"; index += 2; continue; }
      else if (/[A-Za-z_$]/.test(char)) {
        let end = index + 1;
        while (end < source.length && /[A-Za-z0-9_$]/.test(source[end]!)) end++;
        const token = source.slice(index, end); output += replacements.get(token) ?? token; index = end; continue;
      }
    } else if ((state === "single" || state === "double" || state === "template") && char === "\\") {
      output += source.slice(index, index + 2); index += 2; continue;
    } else if (state === "single" && char === "'") state = "code";
    else if (state === "double" && char === '"') state = "code";
    else if (state === "template" && char === "`") state = "code";
    else if (state === "line" && (char === "\n" || char === "\r")) state = "code";
    else if (state === "block" && char === "*" && next === "/") {
      output += "*/"; index += 2; state = "code"; continue;
    }
    output += char; index++;
  }
  return output;
}

function appendBindings(lines: string[], file: SourceFileSummary): void {
  if (file.imports.length > 0) {
    lines.push("// 导入关系");
    for (const item of file.imports) lines.push(`// ${item.localName} ← ${item.importedName} from ${JSON.stringify(item.moduleRequest)}`);
    lines.push("");
  }
  if (file.exports.length > 0) {
    lines.push("// 导出关系");
    for (const item of file.exports) lines.push(`// ${item.exportedName} ← ${item.localName ?? "转出"}`);
    lines.push("");
  }
}

function splitParameters(value: string): string[] {
  return value.split(",").map((item) => item.trim()).filter(Boolean);
}
function readableSymbol(value: string, index: number): string {
  if (value === "模块初始化") return "module_initializer";
  if (value.startsWith("匿名函数")) return `anonymous_${index}`;
  return value;
}
function functionIdentifier(fn: SourceFunctionSummary, anonymousIndex: number): string {
  const fallback = fn.memberKind === "anonymous" ? `anonymous_${anonymousIndex}` :
    `recovered_${shortId(fn.entityId)}`;
  return safeIdentifier(readableSymbol(fn.symbolName, anonymousIndex), fallback);
}
function propertyName(value: string): string {
  return sourceIdentifier(value) ? value : `[${JSON.stringify(value)}]`;
}
function safeIdentifier(value: string, fallback: string): string {
  if (sourceIdentifier(value)) return value;
  const normalized = value.replace(/[^A-Za-z0-9_$]/g, "_");
  return /^[A-Za-z_$]/.test(normalized) && normalized.length > 0 && !reserved(normalized) ? normalized : fallback;
}
function uniqueIdentifier(base: string, used: Set<string>): string {
  let candidate = base; let suffix = 2;
  while (used.has(candidate)) candidate = `${base}_${suffix++}`;
  used.add(candidate); return candidate;
}
function shortId(value: string | null): string { return (value ?? "unknown").replace(/[^A-Za-z0-9_$]/g, "_"); }
function indent(value: string): string { return value.split("\n").map((line) => line.length === 0 ? line : `  ${line}`).join("\n"); }
function reserved(value: string): boolean {
  return new Set(["await", "break", "case", "catch", "class", "const", "continue", "debugger", "default",
    "delete", "do", "else", "enum", "export", "extends", "false", "finally", "for", "function", "if",
    "import", "in", "instanceof", "let", "new", "null", "return", "static", "super", "switch", "this",
    "throw", "true", "try", "typeof", "var", "void", "while", "with", "yield"]).has(value);
}
