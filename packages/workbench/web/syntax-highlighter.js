const JAVASCRIPT_KEYWORDS = new Set([
  "as", "async", "await", "break", "case", "catch", "class", "const", "continue", "debugger",
  "declare", "default", "delete", "do", "else", "enum", "export", "extends", "finally", "for",
  "from", "function", "get", "if", "implements", "import", "in", "instanceof", "interface", "let",
  "namespace", "new", "of", "package", "private", "protected", "public", "readonly", "return", "set",
  "static", "struct", "super", "switch", "this", "throw", "try", "type", "typeof", "var", "void",
  "while", "with", "yield",
]);

const JAVASCRIPT_LITERALS = new Set(["false", "Infinity", "NaN", "null", "true", "undefined"]);
const JAVASCRIPT_BUILTINS = new Set([
  "Array", "ArrayBuffer", "BigInt", "Boolean", "DataView", "Date", "Error", "EvalError", "Function",
  "Intl", "JSON", "Map", "Math", "Number", "Object", "Promise", "Proxy", "RangeError", "ReferenceError",
  "Reflect", "RegExp", "Set", "String", "Symbol", "SyntaxError", "TypeError", "Uint8Array", "WeakMap",
  "WeakSet", "console", "globalThis", "setInterval", "setTimeout",
]);

const DECLARATION_KEYWORDS = new Set(["class", "enum", "function", "interface", "namespace", "struct", "type"]);
const OPERATORS = new Set([
  "=>", "===", "!==", "==", "!=", "<=", ">=", "++", "--", "&&", "||", "??", "?.", "**",
  "+=", "-=", "*=", "/=", "%=", "<<", ">>", ">>>", "&=", "|=", "^=", "**=", "&&=", "||=", "??=",
  "+", "-", "*", "/", "%", "=", "<", ">", "!", "~", "&", "|", "^", "?", ":", "@", ".",
]);
const MAX_HIGHLIGHT_CHARACTERS = 2_000_000;

export function syntaxTokens(content, language) {
  if (content.length > MAX_HIGHLIGHT_CHARACTERS) return [];
  if (language === "javascript" || language === "typescript") return javascriptTokens(content);
  if (language === "json") return jsonTokens(content);
  return [];
}

function javascriptTokens(content) {
  const tokens = [];
  let index = 0;
  let previous = null;
  while (index < content.length) {
    const character = content[index];
    if (isWhitespace(character)) { index += 1; continue; }
    if (character === "/" && content[index + 1] === "/") {
      const end = scanLineComment(content, index); push(tokens, index, end, "comment"); index = end; continue;
    }
    if (character === "/" && content[index + 1] === "*") {
      const end = scanBlockComment(content, index); push(tokens, index, end, "comment"); index = end; continue;
    }
    if (character === "'" || character === '"' || character === "`") {
      const end = scanQuoted(content, index, character); push(tokens, index, end, "string");
      previous = { value: content.slice(index, end), kind: "value" }; index = end; continue;
    }
    if (character === "/" && canStartRegularExpression(previous)) {
      const end = scanRegularExpression(content, index);
      if (end > index + 1) { push(tokens, index, end, "regexp"); previous = { value: "/", kind: "value" }; index = end; continue; }
    }
    if (isNumberStart(content, index)) {
      const end = scanNumber(content, index); push(tokens, index, end, "number");
      previous = { value: content.slice(index, end), kind: "value" }; index = end; continue;
    }
    if (isIdentifierStart(character)) {
      const end = scanIdentifier(content, index); const value = content.slice(index, end);
      const next = nextNonWhitespace(content, end); let kind;
      if (JAVASCRIPT_KEYWORDS.has(value)) kind = "keyword";
      else if (JAVASCRIPT_LITERALS.has(value)) kind = "literal";
      else if (JAVASCRIPT_BUILTINS.has(value)) kind = "builtin";
      else if (previous?.value === "@") kind = "decorator";
      else if (previous?.value === ".") kind = next === "(" ? "function" : "property";
      else if (DECLARATION_KEYWORDS.has(previous?.value) || previous?.value === "new" || startsWithUppercase(value)) kind = "type";
      else if (next === "(") kind = "function";
      if (kind !== undefined) push(tokens, index, end, kind);
      previous = { value, kind: JAVASCRIPT_KEYWORDS.has(value) ? "keyword" : "value" }; index = end; continue;
    }
    const end = scanOperator(content, index); const value = content.slice(index, end);
    if (isOperator(value)) push(tokens, index, end, "operator");
    previous = { value, kind: isOperator(value) ? "operator" : "punctuation" }; index = end;
  }
  return tokens;
}

function jsonTokens(content) {
  const tokens = [];
  let index = 0;
  while (index < content.length) {
    const character = content[index];
    if (character === '"') {
      const end = scanQuoted(content, index, character);
      push(tokens, index, end, nextNonWhitespace(content, end) === ":" ? "property" : "string");
      index = end; continue;
    }
    if (isNumberStart(content, index)) {
      const end = scanNumber(content, index); push(tokens, index, end, "number"); index = end; continue;
    }
    if (isIdentifierStart(character)) {
      const end = scanIdentifier(content, index); const value = content.slice(index, end);
      if (JAVASCRIPT_LITERALS.has(value)) push(tokens, index, end, "literal");
      index = end; continue;
    }
    index += 1;
  }
  return tokens;
}

function scanLineComment(content, start) {
  const end = content.indexOf("\n", start + 2); return end === -1 ? content.length : end;
}

function scanBlockComment(content, start) {
  const end = content.indexOf("*/", start + 2); return end === -1 ? content.length : end + 2;
}

function scanQuoted(content, start, quote) {
  let index = start + 1;
  while (index < content.length) {
    if (content[index] === "\\") { index += 2; continue; }
    if (content[index] === quote) return index + 1;
    index += 1;
  }
  return content.length;
}

function scanRegularExpression(content, start) {
  let index = start + 1; let inCharacterClass = false;
  while (index < content.length && content[index] !== "\n") {
    if (content[index] === "\\") { index += 2; continue; }
    if (content[index] === "[") inCharacterClass = true;
    else if (content[index] === "]") inCharacterClass = false;
    else if (content[index] === "/" && !inCharacterClass) {
      index += 1; while (/[a-z]/i.test(content[index] ?? "")) index += 1; return index;
    }
    index += 1;
  }
  return start + 1;
}

function scanNumber(content, start) {
  const match = content.slice(start).match(/^(?:0[xX][\da-fA-F](?:_?[\da-fA-F])*|0[bB][01](?:_?[01])*|0[oO][0-7](?:_?[0-7])*|(?:\d(?:_?\d)*)?(?:\.\d(?:_?\d)*)?(?:[eE][+-]?\d(?:_?\d)*)?)[n]?/);
  return start + Math.max(1, match?.[0].length ?? 0);
}

function scanIdentifier(content, start) {
  let index = start + 1; while (isIdentifierPart(content[index])) index += 1; return index;
}

function scanOperator(content, start) {
  for (const width of [4, 3, 2]) {
    const candidate = content.slice(start, start + width);
    if (isOperator(candidate)) return start + width;
  }
  return start + 1;
}

function isOperator(value) {
  return OPERATORS.has(value);
}

function canStartRegularExpression(previous) {
  return previous === null || (previous.kind === "operator" && !["++", "--", ".", "?."].includes(previous.value)) ||
    ["(", "[", "{", ",", ";", "return", "case", "throw", "=>"].includes(previous.value);
}

function isNumberStart(content, index) {
  return /\d/.test(content[index]) || (content[index] === "." && /\d/.test(content[index + 1] ?? ""));
}

function isWhitespace(value) { return value !== undefined && /\s/.test(value); }
function isIdentifierStart(value) { return value !== undefined && (/[A-Za-z_$]/.test(value) || value.charCodeAt(0) > 127); }
function isIdentifierPart(value) { return value !== undefined && (/[\w$]/.test(value) || value.charCodeAt(0) > 127); }
function startsWithUppercase(value) { return /^[A-Z]/.test(value); }

function nextNonWhitespace(content, start) {
  let index = start; while (isWhitespace(content[index])) index += 1; return content[index];
}

function push(tokens, start, end, kind) {
  if (end > start) tokens.push({ start, end, className: `syntax-${kind}` });
}
