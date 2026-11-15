import * as ts from 'typescript';

export type EnvironmentReference = { entry: string } | { frame: string } | null;
export interface EnvironmentFlow {
    readonly at: ReadonlyMap<ts.Node, EnvironmentReference>;
    readonly pushes: ReadonlyMap<ts.Statement, string>;
    readonly pops: ReadonlyMap<ts.Statement, string | null>;
    readonly ambiguous: boolean;
}
/** Structured normal-flow propagation. A join is usable only when all continuing predecessors
 * carry the same environment identity. Allocation inside a loop/exception region is deliberately
 * retained: a static allocation site is not proof of one runtime capture instance. */
export function analyzeEnvironmentFlow(body: ts.Block, entry: EnvironmentReference, callbacks: {
    name(node: ts.Node): string | undefined;
    push(parent: EnvironmentReference, count: number): string;
    pop(ref: EnvironmentReference): { frame: string; parent: EnvironmentReference } | null;
}): EnvironmentFlow {
    const at = new Map<ts.Node, EnvironmentReference>(), pushes = new Map<ts.Statement, string>(), pops = new Map<ts.Statement, string | null>();
    let ambiguous = false;
    const same = (a: EnvironmentReference, b: EnvironmentReference) => a === b || a !== null && b !== null &&
        ('entry' in a && 'entry' in b && a.entry === b.entry || 'frame' in a && 'frame' in b && a.frame === b.frame);
    const mark = (node: ts.Node, ref: EnvironmentReference): void => {
        at.set(node, ref);
        if (!ts.isFunctionLike(node)) ts.forEachChild(node, child => mark(child, ref));
    };
    const changesEnvironment = (node: ts.Node): boolean => {
        if (ts.isFunctionLike(node)) return false;
        if (['__ark_pushLexicalEnvironment', '__ark_popLexicalEnvironment'].includes(callbacks.name(node) ?? '')) return true;
        return !!ts.forEachChild(node, changesEnvironment);
    };
    interface Exit { ref: EnvironmentReference; falls: boolean }
    const statement = (node: ts.Statement, ref: EnvironmentReference): Exit => {
        at.set(node, ref);
        if (ts.isBlock(node)) {
            let current = ref, falls = true;
            for (const child of node.statements) {
                const result = statement(child, falls ? current : null);
                current = result.ref; falls &&= result.falls;
            }
            // Even a single continuing predecessor cannot expose its block-scoped cell
            // past the closing brace. Retain the runtime frame if the allocation escapes.
            if (falls && node !== body && current && 'frame' in current) {
                const frame = current.frame;
                if (node.statements.some(child => pushes.get(child) === frame)) ambiguous = true;
            }
            return { ref: current, falls };
        }
        if (ts.isIfStatement(node)) {
            mark(node.expression, ref);
            if (changesEnvironment(node.expression)) ambiguous = true;
            const yes = statement(node.thenStatement, ref), no = node.elseStatement ? statement(node.elseStatement, ref) : { ref, falls: true };
            if (!yes.falls) return no;
            if (!no.falls) return yes;
            if (!same(yes.ref, no.ref)) ambiguous = true;
            return { ref: same(yes.ref, no.ref) ? yes.ref : null, falls: true };
        }
        if (ts.isExpressionStatement(node) && ts.isBinaryExpression(node.expression)) {
            const assignment = node.expression, rhs = assignment.right;
            const name = callbacks.name(rhs);
            if (assignment.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(assignment.left) &&
                assignment.left.text === '__ark_env' && ts.isCallExpression(rhs) &&
                rhs.arguments[0] && ts.isIdentifier(rhs.arguments[0]) && rhs.arguments[0].text === '__ark_env') {
                mark(node, ref);
                if (name === '__ark_pushLexicalEnvironment') {
                    const count = rhs.arguments[1];
                    if (rhs.arguments.length !== 2 || !count || !ts.isNumericLiteral(count) || !Number.isSafeInteger(Number(count.text)) || Number(count.text) < 0) {
                        ambiguous = true; return { ref: null, falls: true };
                    }
                    const frame = callbacks.push(ref, Number(count.text)); pushes.set(node, frame);
                    return { ref: { frame }, falls: true };
                }
                if (name === '__ark_popLexicalEnvironment') {
                    const popped = rhs.arguments.length === 1 ? callbacks.pop(ref) : null;
                    pops.set(node, popped?.frame ?? null);
                    if (!popped) ambiguous = true;
                    return { ref: popped?.parent ?? null, falls: true };
                }
            }
        }
        mark(node, ref);
        if (changesEnvironment(node)) ambiguous = true;
        return { ref, falls: !ts.isReturnStatement(node) && !ts.isThrowStatement(node) && !ts.isBreakStatement(node) && !ts.isContinueStatement(node) };
    };
    statement(body, entry);
    return { at, pushes, pops, ambiguous };
}
