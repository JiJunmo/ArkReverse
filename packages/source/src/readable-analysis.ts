import * as ts from "typescript";
import { AstIndex, LexicalBindings, isReferenceIdentifier, sameStableExpression, singleAssignment, type LexicalBinding } from "./readable-ast.js";
export const temporary = (name: string) => /^(?:tmp|phi)\d+$/.test(name);
export const unwrap = (expression: ts.Expression): ts.Expression => ts.isParenthesizedExpression(expression) ? unwrap(expression.expression) : expression;
export const helper = (node: ts.Node, name: string, bindings?: Bindings): node is ts.CallExpression => ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === name &&
    !bindings?.get(name)?.bound;
export const declaredName = (node: ts.Identifier, index: AstIndex) => {
    const p = index.parent(node);
    if (!p)
        return false;
    return (ts.isVariableDeclaration(p) || ts.isParameter(p) || ts.isBindingElement(p)) && p.name === node ||
        (ts.isFunctionDeclaration(p) || ts.isFunctionExpression(p) || ts.isClassDeclaration(p)) && p.name === node ||
        ts.isPropertyAccessExpression(p) && p.name === node ||
        (ts.isLabeledStatement(p) || ts.isBreakStatement(p) || ts.isContinueStatement(p)) && p.label === node ||
        (ts.isPropertyAssignment(p) || ts.isMethodDeclaration(p)) && p.name === node;
};
export const writeIdentifier = (node: ts.Identifier, index: AstIndex) => {
    const p = index.parent(node);
    if (!p)
        return false;
    return ts.isBinaryExpression(p) && p.left === node && p.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && p.operatorToken.kind <= ts.SyntaxKind.LastAssignment ||
        (ts.isPrefixUnaryExpression(p) || ts.isPostfixUnaryExpression(p)) && p.operand === node &&
            (p.operator === ts.SyntaxKind.PlusPlusToken || p.operator === ts.SyntaxKind.MinusMinusToken);
};
export interface Binding {
    declarations: ts.Identifier[];
    writes: ts.Node[];
    reads: ts.Identifier[];
    parameter: boolean;
    nested: boolean;
    bound: boolean;
}
export type Bindings = Map<string, Binding> & {
    readonly index: AstIndex;
};
export function facts(root: ts.Block, parameters: readonly string[]): Bindings {
    const holder = ts.factory.createFunctionDeclaration(undefined, undefined, '__body', undefined, parameters.map(name => ts.factory.createParameterDeclaration(undefined, undefined, name)), undefined, root);
    const lexical = new LexicalBindings(holder), index = lexical.index, result = Object.assign(new Map<string, Binding>(), { index });
    const identities = new Map<string, Set<LexicalBinding | undefined>>();
    let argumentsAlias = false;
    const get = (name: string) => {
        let binding = result.get(name);
        if (!binding) {
            binding = { declarations: [], writes: [], reads: [], parameter: parameters.includes(name), nested: false, bound: false };
            result.set(name, binding);
        }
        return binding;
    };
    for (const name of parameters)
        get(name);
    const walk = (node: ts.Node, nested = false): void => {
        // Instance fields execute later, and static fields/keys may observe outer
        // values during class construction. Treat either class boundary as a capture.
        nested ||= ts.isFunctionLike(node) || ts.isClassDeclaration(node) || ts.isClassExpression(node);
        if (ts.isIdentifier(node)) {
            const parent = index.parent(node);
            const declaration = parent && (ts.isVariableDeclaration(parent) || ts.isParameter(parent) || ts.isBindingElement(parent)) && parent.name === node;
            if (!declaration && !isReferenceIdentifier(node, parent))
                return;
            const binding = get(node.text);
            const identity = lexical.declaration(node) ?? lexical.reference(node);
            binding.bound ||= identity !== undefined;
            if (node.text === 'arguments' && !identity && !nested)
                argumentsAlias = true;
            const keys = identities.get(node.text) ?? new Set();
            keys.add(identity);
            identities.set(node.text, keys);
            if (nested)
                binding.nested = true;
            if (declaration) {
                binding.declarations.push(node);
                if (ts.isVariableDeclaration(parent) && parent.initializer)
                    binding.writes.push(parent);
            }
            else if (writeIdentifier(node, index))
                binding.writes.push(parent!);
            else if (!declaredName(node, index))
                binding.reads.push(node);
        }
        ts.forEachChild(node, child => walk(child, nested));
    };
    walk(root);
    // Name-indexed generated temporaries are eligible only when every occurrence
    // resolves to the same declaration. Class/catch/block shadows stay untouched.
    for (const [name, keys] of identities)
        if (keys.size > 1)
            result.get(name)!.nested = true;
    if (argumentsAlias)
        for (const name of parameters)
            result.get(name)!.nested = true;
    return result;
}
export function statementIn(node: ts.Node, block: ts.Block | ts.CaseClause | ts.DefaultClause, bindings: Bindings): ts.Statement | undefined {
    return bindings.index.statementIn(node, block);
}
export function isReadonlyAt(name: string, location: ts.Node, bindings: Bindings): boolean {
    const binding = bindings.get(name);
    if (!binding || binding.nested || binding.declarations.length > 1 || binding.declarations.length === 0 && !binding.parameter || binding.parameter && binding.declarations.length > 0)
        return false;
    if (binding.parameter && binding.writes.length === 0)
        return true;
    if (binding.writes.length !== 1)
        return false;
    const write = binding.writes[0]!, block = bindings.index.blockOf(write);
    if (!block)
        return false;
    const statement = statementIn(write, block, bindings), target = statementIn(location, block, bindings);
    return statement !== undefined && target !== undefined && bindings.index.before(statement, target);
}
export function stable(expression: ts.Expression, at: ts.Node, bindings: Bindings): boolean {
    const node = unwrap(expression);
    return ts.isStringLiteral(node) || ts.isNumericLiteral(node) || node.kind === ts.SyntaxKind.TrueKeyword || node.kind === ts.SyntaxKind.FalseKeyword ||
        node.kind === ts.SyntaxKind.NullKeyword || node.kind === ts.SyntaxKind.ThisKeyword || ts.isVoidExpression(node) && ts.isNumericLiteral(node.expression) ||
        ts.isPrefixUnaryExpression(node) && (node.operator === ts.SyntaxKind.MinusToken || node.operator === ts.SyntaxKind.PlusToken) && ts.isNumericLiteral(node.operand) ||
        ts.isIdentifier(node) && isReadonlyAt(node.text, at, bindings);
}
const intrinsicCalls = new Set(["__ark_call", "__ark_construct", "__ark_apply", "__ark_definedLexical",
    "__ark_defineOwn", "__ark_loadLexical", "__ark_storeLexical", "__ark_createClosure", "__ark_createMethod"]);
/** Whether evaluating up to this use skips only proven non-observable reads. */
export function firstEvaluation(expression: ts.Expression, use: ts.Identifier, replacement: ts.Expression, at: ts.Node, bindings: Bindings): boolean {
    const node = unwrap(expression);
    if (node === use)
        return true;
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
        const callee = unwrap(node.expression);
        if (callee === use)
            return ts.isNewExpression(node) || ts.isIdentifier(unwrap(replacement)) && (unwrap(replacement) as ts.Identifier).text !== "eval";
        if (ts.isPropertyAccessExpression(callee) && firstEvaluation(callee.expression, use, replacement, at, bindings))
            return true;
        // Optional call arguments may not execute. Only its base/callee is unconditional.
        if (ts.isCallChain(node))
            return false;
        if (!(ts.isIdentifier(callee) && intrinsicCalls.has(callee.text) && !bindings.get(callee.text)?.bound) && !stable(callee, at, bindings))
            return false;
        for (const argument of node.arguments ?? []) {
            if (firstEvaluation(argument, use, replacement, at, bindings))
                return true;
            if (!stable(argument, at, bindings))
                return false;
        }
        return false;
    }
    if (ts.isArrayLiteralExpression(node)) {
        for (const element of node.elements) {
            if (ts.isOmittedExpression(element))
                continue;
            if (ts.isSpreadElement(element))
                return false;
            if (firstEvaluation(element, use, replacement, at, bindings))
                return true;
            if (!stable(element, at, bindings))
                return false;
        }
    }
    if (ts.isPropertyAccessExpression(node))
        return firstEvaluation(node.expression, use, replacement, at, bindings);
    if (ts.isElementAccessExpression(node))
        return firstEvaluation(node.expression, use, replacement, at, bindings) ||
            !ts.isElementAccessChain(node) && stable(node.expression, at, bindings) && firstEvaluation(node.argumentExpression, use, replacement, at, bindings);
    if (ts.isAwaitExpression(node) || ts.isTypeOfExpression(node) || ts.isVoidExpression(node))
        return firstEvaluation(node.expression, use, replacement, at, bindings);
    if (ts.isPrefixUnaryExpression(node) && ![ts.SyntaxKind.PlusPlusToken, ts.SyntaxKind.MinusMinusToken].includes(node.operator))
        return firstEvaluation(node.operand, use, replacement, at, bindings);
    if (ts.isBinaryExpression(node)) {
        if (node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
            if (!ts.isIdentifier(node.left) || !temporary(node.left.text))
                return false;
            const declaration = bindings.get(node.left.text)?.declarations[0];
            if (!declaration || !bindings.index.before(declaration, at))
                return false;
            const scope = bindings.index.blockOf(declaration);
            return scope !== undefined && statementIn(at, scope, bindings) !== undefined &&
                firstEvaluation(node.right, use, replacement, at, bindings);
        }
        if (firstEvaluation(node.left, use, replacement, at, bindings))
            return true;
        if ([ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken].includes(node.operatorToken.kind))
            return false;
        return stable(node.left, at, bindings) && firstEvaluation(node.right, use, replacement, at, bindings);
    }
    if (ts.isConditionalExpression(node))
        return firstEvaluation(node.condition, use, replacement, at, bindings);
    return false;
}
/** Eliminate equal branch copies only when every read is definitely assigned.
 * Loops, handlers and switch fall-through never establish facts outside their region.
 * Values are immutable reads, not property access or freshly allocated objects.
 */
export function equalBranchCopies(root: ts.Block, bindings: Bindings): Map<string, ts.Expression> {
    const candidates = new Map<string, ts.Expression>();
    for (const [name, binding] of bindings) {
        if (!temporary(name) || binding.nested || binding.declarations.length !== 1 || binding.writes.length < 2 || !binding.reads.length)
            continue;
        const declaration = bindings.index.parent(binding.declarations[0]!);
        const list = declaration && bindings.index.parent(declaration), statement = list && bindings.index.parent(list);
        if (!declaration || !ts.isVariableDeclaration(declaration) || declaration.initializer || !list || !ts.isVariableDeclarationList(list) ||
            !statement || bindings.index.parent(statement) !== root || !(list.flags & ts.NodeFlags.Let))
            continue;
        let value: ts.Expression | undefined, valid = true;
        for (const write of binding.writes) {
            const parent = bindings.index.parent(write);
            if (!ts.isBinaryExpression(write) || write.operatorToken.kind !== ts.SyntaxKind.EqualsToken || !parent || !ts.isExpressionStatement(parent) ||
                !bindings.index.before(declaration, write) || !stable(write.right, write, bindings)) {
                valid = false;
                break;
            }
            if (value && !sameStableExpression(value, write.right)) {
                valid = false;
                break;
            }
            value = write.right;
        }
        if (valid && value && binding.reads.every(read => stable(value!, read, bindings)))
            candidates.set(name, value);
    }
    if (!candidates.size)
        return candidates;
    const invalid = new Set<string>();
    const reads = new Map<ts.Identifier, string>();
    for (const name of candidates.keys())
        for (const read of bindings.get(name)!.reads)
            reads.set(read, name);
    const check = (node: ts.Node, assigned: ReadonlySet<string>): void => {
        if (ts.isFunctionLike(node))
            return;
        const name = ts.isIdentifier(node) ? reads.get(node) : undefined;
        if (name && !assigned.has(name))
            invalid.add(name);
        ts.forEachChild(node, child => check(child, assigned));
    };
    type Flow = Set<string> | null;
    const join = (left: Flow, right: Flow): Flow => left === null ? right : right === null ? left : new Set([...left].filter(name => right.has(name)));
    const sequence = (nodes: readonly ts.Statement[], incoming: Set<string>): Flow => {
        let state: Flow = new Set(incoming);
        for (const node of nodes) {
            if (state === null)
                break;
            state = statement(node, state);
        }
        return state;
    };
    const statement = (node: ts.Statement, incoming: Set<string>): Flow => {
        if (ts.isBlock(node))
            return sequence(node.statements, incoming);
        if (ts.isIfStatement(node)) {
            check(node.expression, incoming);
            return join(statement(node.thenStatement, new Set(incoming)), node.elseStatement ? statement(node.elseStatement, new Set(incoming)) : incoming);
        }
        if (ts.isReturnStatement(node) || ts.isThrowStatement(node)) {
            if (node.expression)
                check(node.expression, incoming);
            return null;
        }
        if (ts.isBreakStatement(node) || ts.isContinueStatement(node))
            return null;
        if (ts.isTryStatement(node)) {
            const normal = statement(node.tryBlock, new Set(incoming));
            const caught = node.catchClause ? statement(node.catchClause.block, new Set(incoming)) : null;
            if (node.catchClause && !node.finallyBlock)
                return join(normal, caught);
            if (node.finallyBlock)
                statement(node.finallyBlock, new Set(incoming));
            return incoming;
        }
        if (ts.isWhileStatement(node) || ts.isDoStatement(node) || ts.isForStatement(node) || ts.isForInStatement(node) || ts.isForOfStatement(node)) {
            ts.forEachChild(node, child => { if (child !== node.statement)
                check(child, incoming); });
            statement(node.statement, new Set(incoming));
            return incoming;
        }
        if (ts.isSwitchStatement(node)) {
            check(node.expression, incoming);
            for (const clause of node.caseBlock.clauses) {
                if (ts.isCaseClause(clause))
                    check(clause.expression, incoming);
                sequence(clause.statements, incoming);
            }
            return incoming;
        }
        if (ts.isLabeledStatement(node)) {
            statement(node.statement, new Set(incoming));
            return incoming;
        }
        check(node, incoming);
        const assignment = ts.isExpressionStatement(node) && singleAssignment(node);
        if (assignment && candidates.has(assignment.name))
            return new Set([...incoming, assignment.name]);
        return incoming;
    };
    sequence(root.statements, new Set());
    for (const name of invalid)
        candidates.delete(name);
    return candidates;
}
