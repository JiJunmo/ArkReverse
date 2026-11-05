import { ReadableRuntimeAst } from './readable-ast.js';
export function extractFunctionSource(applicationSource: string, emittedName: string): string | null {
    return extractFunctionSourceLocation(applicationSource, emittedName)?.content ?? null;
}
/** Legacy text adapter. Production readable rendering shares one indexed runtime AST. */
export function extractFunctionSourceLocation(applicationSource: string, emittedName: string): {
    readonly content: string;
    readonly start: number;
    readonly end: number;
} | null {
    const runtime = new ReadableRuntimeAst(applicationSource), fn = runtime.implementations.get(emittedName);
    if (!fn)
        return null;
    const start = fn.getStart(runtime.source), end = fn.end;
    return { content: applicationSource.slice(start, end), start, end };
}
