import { createReadStream } from "node:fs";

export async function readTopLevelValues(path: string, names: readonly string[]): Promise<Readonly<Record<string, unknown>>> {
  const wanted = new Set(names);
  const values: Record<string, unknown> = {};
  let curly = 0;
  let square = 0;
  let inString = false;
  let escaped = false;
  let rootString = "";
  let rootStringActive = false;
  let candidateKey: string | undefined;
  let pendingKey: string | undefined;
  let capture: Capture | undefined;

  for await (const chunk of createReadStream(path, { encoding: "utf8" })) {
    for (const character of chunk) {
      if (capture !== undefined) {
        capture.buffer += character;
        if (captureStringCharacter(capture, character)) {
          values[capture.key] = JSON.parse(capture.buffer) as unknown;
          capture = undefined;
        }
        continue;
      }
      if (inString) {
        if (rootStringActive) rootString += character;
        if (escaped) escaped = false;
        else if (character === "\\") escaped = true;
        else if (character === '"') {
          inString = false;
          if (rootStringActive) {
            candidateKey = JSON.parse(rootString) as string;
            rootStringActive = false;
          }
        }
        continue;
      }
      if (character === ":" && candidateKey !== undefined && curly === 1 && square === 0) {
        pendingKey = candidateKey;
        candidateKey = undefined;
        continue;
      }
      if (pendingKey !== undefined && !/\s/.test(character)) {
        const key = pendingKey;
        pendingKey = undefined;
        if (wanted.has(key)) {
          if (character !== "{" && character !== "[" && character !== '"') {
            throw new Error(`Top-level value ${key} has an unsupported scalar representation`);
          }
          capture = createCapture(key, character);
          if (capture.done) {
            values[key] = JSON.parse(capture.buffer) as unknown;
            capture = undefined;
          }
          continue;
        }
      }
      if (character === '"') {
        inString = true;
        if (curly === 1 && square === 0) {
          rootStringActive = true;
          rootString = '"';
        }
        continue;
      }
      if (character === "{") curly += 1;
      else if (character === "}") curly -= 1;
      else if (character === "[") square += 1;
      else if (character === "]") square -= 1;
      if (!/\s/.test(character) && character !== ":") candidateKey = undefined;
    }
  }
  for (const name of names) if (!(name in values)) throw new Error(`Top-level JSON property is missing: ${name}`);
  return values;
}

export async function* streamTopLevelArray(path: string, property?: string): AsyncGenerator<unknown> {
  let found = false;
  let curly = 0;
  let square = 0;
  let inString = false;
  let escaped = false;
  let rootString = "";
  let rootStringActive = false;
  let candidateKey: string | undefined;
  let pendingMatch = property === undefined;
  let item: string[] = [];
  let itemDepth = 0;
  let itemInString = false;
  let itemEscaped = false;

  for await (const chunk of createReadStream(path, { encoding: "utf8" })) {
    for (const character of chunk) {
      if (found) {
        if (item.length === 0) {
          if (/\s/.test(character) || character === ",") continue;
          if (character === "]") return;
          if (character !== "{") throw new Error(`Expected an object in JSON array${property === undefined ? "" : ` ${property}`}`);
          item.push(character);
          itemDepth = 1;
          itemInString = false;
          itemEscaped = false;
          continue;
        }
        item.push(character);
        if (itemInString) {
          if (itemEscaped) itemEscaped = false;
          else if (character === "\\") itemEscaped = true;
          else if (character === '"') itemInString = false;
        } else if (character === '"') itemInString = true;
        else if (character === "{" || character === "[") itemDepth += 1;
        else if (character === "}" || character === "]") itemDepth -= 1;
        if (itemDepth === 0) {
          yield JSON.parse(item.join("")) as unknown;
          item = [];
        }
        continue;
      }

      if (inString) {
        if (rootStringActive) rootString += character;
        if (escaped) escaped = false;
        else if (character === "\\") escaped = true;
        else if (character === '"') {
          inString = false;
          if (rootStringActive) {
            candidateKey = JSON.parse(rootString) as string;
            rootStringActive = false;
          }
        }
        continue;
      }
      if (character === '"') {
        inString = true;
        if (curly === 1 && square === 0) {
          rootStringActive = true;
          rootString = '"';
        }
        continue;
      }
      if (property !== undefined && character === ":" && candidateKey === property && curly === 1 && square === 0) {
        pendingMatch = true;
        candidateKey = undefined;
        continue;
      }
      if (pendingMatch && !/\s/.test(character)) {
        if (character !== "[") throw new Error(`JSON property ${property ?? "root"} is not an array`);
        found = true;
        continue;
      }
      if (character === "{") curly += 1;
      else if (character === "}") curly -= 1;
      else if (character === "[") square += 1;
      else if (character === "]") square -= 1;
      if (!/\s/.test(character) && character !== ":") candidateKey = undefined;
    }
  }
  if (!found) throw new Error(`JSON array is missing: ${property ?? "root"}`);
  if (item.length > 0) throw new Error(`JSON array is truncated: ${property ?? "root"}`);
}

interface Capture {
  readonly key: string;
  buffer: string;
  depth: number;
  inString: boolean;
  escaped: boolean;
  readonly scalarString: boolean;
  done: boolean;
}

function createCapture(key: string, character: string): Capture {
  return { key, buffer: character, depth: character === '"' ? 0 : 1, inString: character === '"', escaped: false,
    scalarString: character === '"', done: false };
}

function captureStringCharacter(capture: Capture, character: string): boolean {
  if (capture.inString) {
    if (capture.escaped) capture.escaped = false;
    else if (character === "\\") capture.escaped = true;
    else if (character === '"') {
      capture.inString = false;
      if (capture.scalarString) capture.done = true;
    }
    return capture.done;
  }
  if (character === '"') capture.inString = true;
  else if (character === "{" || character === "[") capture.depth += 1;
  else if (character === "}" || character === "]") capture.depth -= 1;
  if (capture.depth === 0) capture.done = true;
  return capture.done;
}
