import * as ts from "typescript";
const temporary = (name: string) => /^(?:tmp|phi)\d+$/.test(name);
const unwrap = (expression: ts.Expression): ts.Expression => ts.isParenthesizedExpression(expression) ? unwrap(expression.expression) : expression;
const helper = (node: ts.Node, name: string): node is ts.CallExpression => ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === name;
const declaredName = (node: ts.Identifier) => {
    const p = node.parent;
    if (!p)
        return false;
    return (ts.isVariableDeclaration(p) || ts.isParameter(p) || ts.isBindingElement(p)) && p.name === node ||
        (ts.isFunctionDeclaration(p) || ts.isFunctionExpression(p) || ts.isClassDeclaration(p)) && p.name === node ||
        ts.isPropertyAccessExpression(p) && p.name === node ||
        (ts.isLabeledStatement(p) || ts.isBreakStatement(p) || ts.isContinueStatement(p)) && p.label === node ||
        (ts.isPropertyAssignment(p) || ts.isMethodDeclaration(p)) && p.name === node;
};
const writeIdentifier = (node: ts.Identifier) => {
    const p = node.parent;
    if (!p)
        return false;
    return ts.isBinaryExpression(p) && p.left === node && p.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && p.operatorToken.kind <= ts.SyntaxKind.LastAssignment ||
        (ts.isPrefixUnaryExpression(p) || ts.isPostfixUnaryExpression(p)) && p.operand === node &&
            (p.operator === ts.SyntaxKind.PlusPlusToken || p.operator === ts.SyntaxKind.MinusMinusToken);
};
interface Binding {
    declarations: ts.Identifier[];
    writes: ts.Node[];
    reads: ts.Identifier[];
    parameter: boolean;
    nested: boolean;
}
function facts(root: ts.Block, parameters: readonly string[]): Map<string, Binding> {
    const result = new Map<string, Binding>();
    const get = (name: string) => { let binding = result.get(name); if (!binding) {
        binding = { declarations: [], writes: [], reads: [], parameter: parameters.includes(name), nested: false };
        result.set(name, binding);
    } return binding; };
    for (const name of parameters)
        get(name);
    const walk = (node: ts.Node, nested = false): void => {
        nested ||= ts.isFunctionLike(node);
        if (ts.isIdentifier(node)) {
            const binding = get(node.text);
            if (nested)
                binding.nested = true;
            if ((ts.isVariableDeclaration(node.parent) || ts.isParameter(node.parent)) && node.parent.name === node) {
                binding.declarations.push(node);
                if (ts.isVariableDeclaration(node.parent) && node.parent.initializer)
                    binding.writes.push(node.parent);
            }
            else if (writeIdentifier(node))
                binding.writes.push(node.parent);
            else if (!declaredName(node))
                binding.reads.push(node);
        }
        ts.forEachChild(node, child => walk(child, nested));
    };
    walk(root);
    return result;
}
function statementIn(node: ts.Node, block: ts.Block | ts.CaseClause | ts.DefaultClause): ts.Statement | undefined {
    let current = node;
    while (current.parent && current.parent !== block)
        current = current.parent;
    return current.parent === block && ts.isStatement(current) ? current : undefined;
}
function isReadonlyAt(name: string, location: ts.Node, bindings: ReadonlyMap<string, Binding>): boolean {
    const binding = bindings.get(name);
    if (!binding || binding.nested || binding.declarations.length > 1 || binding.declarations.length === 0 && !binding.parameter)
        return false;
    if (binding.parameter && binding.writes.length === 0)
        return true;
    if (binding.writes.length !== 1)
        return false;
    let write: ts.Node = binding.writes[0]!;
    while (write.parent && !ts.isBlock(write.parent) && !ts.isCaseClause(write.parent) && !ts.isDefaultClause(write.parent))
        write = write.parent;
    const block = write.parent;
    if (!block || (!ts.isBlock(block) && !ts.isCaseClause(block) && !ts.isDefaultClause(block)))
        return false;
    const target = statementIn(location, block);
    return target !== undefined && write.end <= target.pos;
}
function stable(expression: ts.Expression, at: ts.Node, bindings: ReadonlyMap<string, Binding>): boolean {
    const node = unwrap(expression);
    return ts.isStringLiteral(node) || ts.isNumericLiteral(node) || node.kind === ts.SyntaxKind.TrueKeyword || node.kind === ts.SyntaxKind.FalseKeyword ||
        node.kind === ts.SyntaxKind.NullKeyword || node.kind === ts.SyntaxKind.ThisKeyword || ts.isVoidExpression(node) && ts.isNumericLiteral(node.expression) ||
        ts.isPrefixUnaryExpression(node) && (node.operator === ts.SyntaxKind.MinusToken || node.operator === ts.SyntaxKind.PlusToken) && ts.isNumericLiteral(node.operand) ||
        ts.isIdentifier(node) && isReadonlyAt(node.text, at, bindings);
}
const intrinsicCalls = new Set(["__ark_call", "__ark_construct", "__ark_apply", "__ark_definedLexical",
    "__ark_defineOwn", "__ark_loadLexical", "__ark_storeLexical", "__ark_createClosure", "__ark_createMethod"]);
/** Whether evaluating up to this use skips only proven non-observable reads. */
function firstEvaluation(expression: ts.Expression, use: ts.Identifier, replacement: ts.Expression,
    at: ts.Node, bindings: ReadonlyMap<string, Binding>): boolean {
    const node = unwrap(expression);
    if (node === use) return true;
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
        const callee = unwrap(node.expression);
        if (callee === use) return ts.isNewExpression(node) || ts.isIdentifier(unwrap(replacement)) && (unwrap(replacement) as ts.Identifier).text !== "eval";
        if (ts.isPropertyAccessExpression(callee) && firstEvaluation(callee.expression, use, replacement, at, bindings)) return true;
        if (!(ts.isIdentifier(callee) && intrinsicCalls.has(callee.text)) && !stable(callee, at, bindings)) return false;
        for (const argument of node.arguments ?? []) {
            if (firstEvaluation(argument, use, replacement, at, bindings)) return true;
            if (!stable(argument, at, bindings)) return false;
        }
        return false;
    }
    if (ts.isArrayLiteralExpression(node)) {
        for (const element of node.elements) {
            if (ts.isOmittedExpression(element)) continue;
            if (ts.isSpreadElement(element)) return false;
            if (firstEvaluation(element, use, replacement, at, bindings)) return true;
            if (!stable(element, at, bindings)) return false;
        }
    }
    if (ts.isPropertyAccessExpression(node)) return firstEvaluation(node.expression, use, replacement, at, bindings);
    if (ts.isElementAccessExpression(node)) return firstEvaluation(node.expression, use, replacement, at, bindings) ||
        stable(node.expression, at, bindings) && firstEvaluation(node.argumentExpression, use, replacement, at, bindings);
    if (ts.isAwaitExpression(node) || ts.isTypeOfExpression(node) || ts.isVoidExpression(node)) return firstEvaluation(node.expression, use, replacement, at, bindings);
    if (ts.isPrefixUnaryExpression(node) && ![ts.SyntaxKind.PlusPlusToken, ts.SyntaxKind.MinusMinusToken].includes(node.operator)) return firstEvaluation(node.operand, use, replacement, at, bindings);
    if (ts.isBinaryExpression(node)) {
        if (node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
            if (!ts.isIdentifier(node.left) || !temporary(node.left.text)) return false;
            const declaration = bindings.get(node.left.text)?.declarations[0];
            if (!declaration || declaration.getStart() >= at.getStart()) return false;
            let scope: ts.Node = declaration;
            while (scope.parent && !ts.isBlock(scope.parent)) scope = scope.parent;
            return scope.parent !== undefined && ts.isBlock(scope.parent) && statementIn(at, scope.parent) !== undefined &&
                firstEvaluation(node.right, use, replacement, at, bindings);
        }
        if (firstEvaluation(node.left, use, replacement, at, bindings)) return true;
        if ([ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken].includes(node.operatorToken.kind)) return false;
        return stable(node.left, at, bindings) && firstEvaluation(node.right, use, replacement, at, bindings);
    }
    if (ts.isConditionalExpression(node)) return firstEvaluation(node.condition, use, replacement, at, bindings);
    return false;
}

/** Eliminate equal branch copies only when every read is definitely assigned.
 * Loops, handlers and switch fall-through never establish facts outside their region.
 * Values are immutable reads, not property access or freshly allocated objects.
 */
function equalBranchCopies(root: ts.Block, bindings: ReadonlyMap<string, Binding>): Map<string, ts.Expression> {
    const candidates = new Map<string, ts.Expression>();
    const printer = ts.createPrinter();
    for (const [name, binding] of bindings) {
        if (!temporary(name) || binding.nested || binding.declarations.length !== 1 || binding.writes.length < 2 || !binding.reads.length) continue;
        const declaration = binding.declarations[0]!.parent;
        if (!ts.isVariableDeclaration(declaration) || declaration.initializer || declaration.parent.parent.parent !== root ||
            !(declaration.parent.flags & ts.NodeFlags.Let)) continue;
        let value: ts.Expression | undefined, text: string | undefined, valid = true;
        for (const write of binding.writes) {
            if (!ts.isBinaryExpression(write) || write.operatorToken.kind !== ts.SyntaxKind.EqualsToken || !ts.isExpressionStatement(write.parent) ||
                write.getStart() < declaration.end || !stable(write.right, write, bindings)) { valid = false; break; }
            const next = printer.printNode(ts.EmitHint.Expression, unwrap(write.right), root.getSourceFile());
            if (text !== undefined && next !== text) { valid = false; break; }
            text = next; value = write.right;
        }
        if (valid && value && binding.reads.every(read => stable(value!, read, bindings))) candidates.set(name, value);
    }
    if (!candidates.size) return candidates;
    const invalid = new Set<string>();
    const reads = new Map<ts.Identifier, string>();
    for (const name of candidates.keys()) for (const read of bindings.get(name)!.reads) reads.set(read, name);
    const check = (node: ts.Node, assigned: ReadonlySet<string>): void => {
        if (ts.isFunctionLike(node)) return;
        const name = ts.isIdentifier(node) ? reads.get(node) : undefined;
        if (name && !assigned.has(name)) invalid.add(name);
        ts.forEachChild(node, child => check(child, assigned));
    };
    type Flow = Set<string> | null;
    const join = (left: Flow, right: Flow): Flow => left === null ? right : right === null ? left : new Set([...left].filter(name => right.has(name)));
    const sequence = (nodes: readonly ts.Statement[], incoming: Set<string>): Flow => {
        let state: Flow = new Set(incoming);
        for (const node of nodes) { if (state === null) break; state = statement(node, state); }
        return state;
    };
    const statement = (node: ts.Statement, incoming: Set<string>): Flow => {
        if (ts.isBlock(node)) return sequence(node.statements, incoming);
        if (ts.isIfStatement(node)) {
            check(node.expression, incoming);
            return join(statement(node.thenStatement, new Set(incoming)), node.elseStatement ? statement(node.elseStatement, new Set(incoming)) : incoming);
        }
        if (ts.isReturnStatement(node) || ts.isThrowStatement(node)) { if (node.expression) check(node.expression, incoming); return null; }
        if (ts.isBreakStatement(node) || ts.isContinueStatement(node)) return null;
        if (ts.isTryStatement(node)) {
            statement(node.tryBlock, new Set(incoming));
            if (node.catchClause) statement(node.catchClause.block, new Set(incoming));
            if (node.finallyBlock) statement(node.finallyBlock, new Set(incoming));
            return incoming;
        }
        if (ts.isWhileStatement(node) || ts.isDoStatement(node) || ts.isForStatement(node) || ts.isForInStatement(node) || ts.isForOfStatement(node)) {
            ts.forEachChild(node, child => { if (child !== node.statement) check(child, incoming); });
            statement(node.statement, new Set(incoming)); return incoming;
        }
        if (ts.isSwitchStatement(node)) {
            check(node.expression, incoming);
            for (const clause of node.caseBlock.clauses) { if (ts.isCaseClause(clause)) check(clause.expression, incoming); sequence(clause.statements, incoming); }
            return incoming;
        }
        if (ts.isLabeledStatement(node)) { statement(node.statement, new Set(incoming)); return incoming; }
        check(node, incoming);
        const assignment = ts.isExpressionStatement(node) && singleAssignment(node);
        if (assignment && candidates.has(assignment.name)) return new Set([...incoming, assignment.name]);
        return incoming;
    };
    sequence(root.statements, new Set());
    for (const name of invalid) candidates.delete(name);
    return candidates;
}

/** Source positions from replaced nodes must not dictate new line breaks. */
function normalizeExpressionLayout(node: ts.Node): void {
    if (ts.isExpression(node)) {
        ts.setEmitFlags(node, ts.EmitFlags.SingleLine);
        ts.setTextRange(node, { pos: -1, end: -1 });
    }
    ts.forEachChild(node, normalizeExpressionLayout);
}

function singleAssignment(statement: ts.Statement | undefined): {
    name: string;
    value: ts.Expression;
} | null {
    const body = statement && ts.isBlock(statement) ? statement.statements : statement ? [statement] : [];
    if (body.length !== 1 || !ts.isExpressionStatement(body[0]!))
        return null;
    const expr = (body[0] as ts.ExpressionStatement).expression;
    return ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(expr.left) ? { name: expr.left.text, value: expr.right } : null;
}
function returns(statement: ts.Statement | undefined): ts.Expression | undefined {
    const body = statement && ts.isBlock(statement) ? statement.statements : statement ? [statement] : [];
    return body.length === 1 && ts.isReturnStatement(body[0]!) ? body[0].expression : undefined;
}
function booleanChoice(condition: ts.Expression, yes: ts.Expression, no: ts.Expression, f: ts.NodeFactory, sameValue = false): ts.Expression {
    const test = unwrap(condition), matched = unwrap(yes);
    if (sameValue && ts.isIdentifier(test) && ts.isIdentifier(matched) && test.text === matched.text)
        return f.createBinaryExpression(condition, ts.SyntaxKind.BarBarToken, no);
    if (yes.kind === ts.SyntaxKind.FalseKeyword && no.kind === ts.SyntaxKind.TrueKeyword)
        return f.createPrefixUnaryExpression(ts.SyntaxKind.ExclamationToken, condition);
    if (yes.kind === ts.SyntaxKind.TrueKeyword && no.kind === ts.SyntaxKind.FalseKeyword)
        return f.createPrefixUnaryExpression(ts.SyntaxKind.ExclamationToken, f.createPrefixUnaryExpression(ts.SyntaxKind.ExclamationToken, condition));
    return f.createConditionalExpression(condition, undefined, yes, undefined, no);
}
function definitelyString(node: ts.Expression): boolean {
    node = unwrap(node);
    return ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) ||
        ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken && (definitelyString(node.left) || definitelyString(node.right));
}
/** Conservative AST edits. Every alias stays in its proven block and retains evaluation order. */
export function simplifyReadableAst(body: string, parameters: readonly string[] = [], moduleBindings: readonly string[] = [], member = false): string {
    const prefix = `async function __body(${parameters.join(',')}) `;
    const parsed = ts.createSourceFile('body.js', prefix + body, ts.ScriptTarget.ES2022, true, ts.ScriptKind.JS);
    const fn = parsed.statements[0];
    if (!fn || !ts.isFunctionDeclaration(fn) || !fn.body)
        return body;
    const diagnostics = (parsed as ts.SourceFile & {
        parseDiagnostics: readonly ts.Diagnostic[];
    }).parseDiagnostics;
    if (diagnostics.length)
        return body;
    let dynamicScope = false;
    const inspectScope = (node: ts.Node): void => {
        if (ts.isWithStatement(node) || ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "eval") dynamicScope = true;
        // The binding facts below intentionally handle generated simple assignments.
        // Destructuring writes and pre-super this initialization require richer facts.
        if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
            (ts.isObjectLiteralExpression(unwrap(node.left)) || ts.isArrayLiteralExpression(unwrap(node.left))) ||
            (ts.isForInStatement(node) || ts.isForOfStatement(node)) && !ts.isVariableDeclarationList(node.initializer) ||
            ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.SuperKeyword) dynamicScope = true;
        ts.forEachChild(node, inspectScope);
    };
    inspectScope(fn.body);
    if (dynamicScope) return body;

    let root = fn.body;
    let owner = parsed;
    const printer = ts.createPrinter({ newLine: ts.NewLineKind.LineFeed });
    // Copy chains have their own bounded budget; leave room for normalizations
    // after they converge rather than spending every pass on branch forwarding.
    for (let pass = 0; pass < 12; pass++) {
        // Reparse between passes: parent/scope positions must describe the current tree.
        const current = ts.createSourceFile('body.js', prefix + printer.printNode(ts.EmitHint.Unspecified, root, owner), ts.ScriptTarget.ES2022, true, ts.ScriptKind.JS);
        root = (current.statements[0] as ts.FunctionDeclaration).body!;
        owner = current;
        const bindings = facts(root, parameters);
        const branchCopies = pass < 6 ? equalBranchCopies(root, bindings) : new Map<string, ts.Expression>();
        const branchCopyReads = new Set([...branchCopies.keys()].flatMap(name => bindings.get(name)!.reads));
        let changed = false;
        const knownModuleValue = (input: ts.Expression, at: ts.Node, seen = new Set<string>()): boolean => {
            const node = unwrap(input);
            if (!ts.isIdentifier(node) || seen.has(node.text))
                return false;
            const binding = bindings.get(node.text);
            if (moduleBindings.includes(node.text) && (!binding || binding.declarations.length === 0 && !binding.parameter))
                return true;
            if (!binding || !isReadonlyAt(node.text, at, bindings) || binding.writes.length !== 1)
                return false;
            const write = binding.writes[0]!, value = ts.isVariableDeclaration(write) ? write.initializer : ts.isBinaryExpression(write) ? write.right : undefined;
            return value !== undefined && knownModuleValue(value, write, new Set([...seen, node.text]));
        };
        const transformed = ts.transform(root, [context => {
                const f = context.factory;
                const visit: ts.Visitor = node => {
                    if (ts.isFunctionLike(node))
                        return node;
                    // Keep copy substitution separate from forwarding. Otherwise an
                    // inserted RHS can refer to an alias already removed in this pass.
                    if (branchCopies.size) {
                        if (ts.isExpressionStatement(node)) {
                            const assignment = singleAssignment(node);
                            if (assignment && branchCopies.has(assignment.name)) { changed = true; return f.createEmptyStatement(); }
                        }
                        if (ts.isShorthandPropertyAssignment(node) && branchCopyReads.has(node.name)) {
                            changed = true; return f.createPropertyAssignment(node.name, branchCopies.get(node.name.text)!);
                        }
                        if (ts.isIdentifier(node) && branchCopyReads.has(node)) { changed = true; return branchCopies.get(node.text)!; }
                        const updated = ts.visitEachChild(node, visit, context);
                        if (ts.isBlock(updated)) return f.updateBlock(updated, updated.statements.filter(statement => !ts.isEmptyStatement(statement)));
                        if (ts.isCaseClause(updated)) return f.updateCaseClause(updated, updated.expression, updated.statements.filter(statement => !ts.isEmptyStatement(statement)));
                        if (ts.isDefaultClause(updated)) return f.updateDefaultClause(updated, updated.statements.filter(statement => !ts.isEmptyStatement(statement)));
                        return updated;
                    }
                    if (ts.isReturnStatement(node) && node.expression && ts.isVoidExpression(unwrap(node.expression)) &&
                        ts.isNumericLiteral((unwrap(node.expression) as ts.VoidExpression).expression)) {
                        changed = true; return f.createReturnStatement();
                    }
                    if (ts.isVariableStatement(node) && node.declarationList.declarations.length === 1) {
                        const declaration = node.declarationList.declarations[0]!;
                        if (ts.isIdentifier(declaration.name) && temporary(declaration.name.text) && declaration.initializer) {
                            const binding = bindings.get(declaration.name.text);
                            if (binding && !binding.nested && binding.declarations.length === 1 && binding.reads.length === 0 && binding.writes.length === 1) {
                                changed = true;
                                return stable(declaration.initializer, node, bindings) && unwrap(declaration.initializer).kind !== ts.SyntaxKind.ThisKeyword
                                    ? f.createEmptyStatement() : f.createExpressionStatement(declaration.initializer);
                            }
                        }
                    }
                    if (ts.isExpressionStatement(node)) {
                        const assignment = singleAssignment(node);
                        if (assignment && temporary(assignment.name)) {
                            const binding = bindings.get(assignment.name), declaration = binding?.declarations[0];
                            if (node.pos >= 0 && binding && !binding.nested && binding.reads.length === 0 && binding.declarations.length === 1 && declaration &&
                                ts.isVariableDeclaration(declaration.parent) && (declaration.parent.parent.flags & ts.NodeFlags.Let) &&
                                declaration.getStart(current) < node.getStart(current) && binding.writes.every(write => ts.isBinaryExpression(write) && ts.isExpressionStatement(write.parent))) {
                                let scope: ts.Node = declaration;
                                while (scope.parent && !ts.isBlock(scope.parent)) scope = scope.parent;
                                if (scope.parent && ts.isBlock(scope.parent) && statementIn(node, scope.parent)) {
                                    changed = true;
                                    return stable(assignment.value, node, bindings) && unwrap(assignment.value).kind !== ts.SyntaxKind.ThisKeyword ? f.createEmptyStatement() : f.createExpressionStatement(assignment.value);
                                }
                            }
                        }
                    }
                    if (ts.isIfStatement(node)) {
                        if (node.parent && (ts.isBlock(node.parent) || ts.isCaseClause(node.parent) || ts.isDefaultClause(node.parent)) &&
                            ts.isBlock(node.thenStatement) && node.elseStatement && ts.isBlock(node.elseStatement)) {
                            const yesStatements = [...node.thenStatement.statements], noStatements = [...node.elseStatement.statements];
                            const common: ts.Statement[] = [];
                            while (yesStatements.length && noStatements.length) {
                                const yes = singleAssignment(yesStatements.at(-1)), no = singleAssignment(noStatements.at(-1));
                                if (!yes || !no || yes.name !== no.name || !temporary(yes.name) ||
                                    !stable(yes.value, node, bindings) || !stable(no.value, node, bindings)) break;
                                const target = bindings.get(yes.name), declaration = target?.declarations[0];
                                if (!target || target.nested || target.declarations.length !== 1 || !declaration || declaration.getStart(current) >= node.getStart(current)) break;
                                let scope: ts.Node = declaration;
                                while (scope.parent && !ts.isBlock(scope.parent)) scope = scope.parent;
                                if (!scope.parent || !ts.isBlock(scope.parent) || !statementIn(node, scope.parent)) break;
                                if (printer.printNode(ts.EmitHint.Expression, yes.value, current) !== printer.printNode(ts.EmitHint.Expression, no.value, current)) break;
                                common.unshift(yesStatements.pop()!); noStatements.pop();
                            }
                            if (common.length) {
                                changed = true;
                                const conditional = yesStatements.length || noStatements.length
                                    ? f.updateIfStatement(node, node.expression, f.updateBlock(node.thenStatement, yesStatements),
                                        noStatements.length ? f.updateBlock(node.elseStatement, noStatements) : undefined)
                                    : f.createExpressionStatement(node.expression);
                                return [ts.visitNode(conditional, visit) as ts.Statement, ...common];
                            }
                        }
                        const yes = singleAssignment(node.thenStatement), no = singleAssignment(node.elseStatement);
                        if (yes && no && yes.name === no.name && temporary(yes.name) && bindings.get(yes.name)?.declarations.length === 1) {
                            changed = true;
                            return ts.visitEachChild(f.createExpressionStatement(f.createAssignment(f.createIdentifier(yes.name), booleanChoice(node.expression, yes.value, no.value, f, stable(node.expression, node, bindings)))), visit, context);
                        }
                        const a = returns(node.thenStatement), b = returns(node.elseStatement);
                        if (a && b) {
                            changed = true;
                            return ts.visitEachChild(f.createReturnStatement(booleanChoice(node.expression, a, b, f, stable(node.expression, node, bindings))), visit, context);
                        }
                    }
                    if (ts.isExpressionStatement(node) && helper(unwrap(node.expression), '__ark_definedLexical')) {
                        const call = unwrap(node.expression) as ts.CallExpression, arg = call.arguments[0];
                        if (arg && knownModuleValue(arg, node) && ts.isIdentifier(unwrap(arg)) && isReadonlyAt((unwrap(arg) as ts.Identifier).text, node, bindings)) {
                            changed = true;
                            return undefined;
                        }
                    }
                    if (ts.isCallExpression(node)) {
                        if (helper(node, '__ark_definedLexical') && node.arguments[0] && knownModuleValue(node.arguments[0], node)) {
                            changed = true;
                            return ts.visitNode(node.arguments[0], visit);
                        }
                        if (helper(node, '__ark_construct') && node.arguments.length === 2 && node.arguments[0] && ts.isArrayLiteralExpression(unwrap(node.arguments[1]!))) {
                            const args = unwrap(node.arguments[1]!) as ts.ArrayLiteralExpression;
                            if (!args.elements.some(element => ts.isSpreadElement(element) || ts.isOmittedExpression(element))) {
                                changed = true;
                                return ts.visitEachChild(f.createNewExpression(node.arguments[0], undefined, args.elements), visit, context);
                            }
                        }
                        if (helper(node, '__ark_call') && node.arguments.length === 3) {
                            const callee = unwrap(node.arguments[0]!), receiver = unwrap(node.arguments[1]!), args = unwrap(node.arguments[2]!);
                            if (member && helper(callee, '__ark_superGet') && callee.arguments.length === 3 &&
                                callee.arguments[0] && ts.isIdentifier(callee.arguments[0]) &&
                                callee.arguments[1]?.kind === ts.SyntaxKind.ThisKeyword && receiver.kind === ts.SyntaxKind.ThisKeyword &&
                                callee.arguments[2] && ts.isStringLiteral(callee.arguments[2]) && ts.isArrayLiteralExpression(args) &&
                                !args.elements.some(element => ts.isSpreadElement(element) || ts.isOmittedExpression(element))) {
                                const name = callee.arguments[2].text;
                                const target = /^[$A-Z_a-z][$\w]*$/.test(name) ? f.createPropertyAccessExpression(f.createSuper(), name) :
                                    f.createElementAccessExpression(f.createSuper(), callee.arguments[2]);
                                changed = true; return ts.visitEachChild(f.createCallExpression(target, undefined, args.elements), visit, context);
                            }
                            const sameReceiver = ts.isPropertyAccessExpression(callee) &&
                                (receiver.kind === ts.SyntaxKind.ThisKeyword && unwrap(callee.expression).kind === ts.SyntaxKind.ThisKeyword ||
                                    ts.isIdentifier(receiver) && ts.isIdentifier(unwrap(callee.expression)) && (unwrap(callee.expression) as ts.Identifier).text === receiver.text && isReadonlyAt(receiver.text, node, bindings));
                            const standalone = (ts.isVoidExpression(receiver) && ts.isNumericLiteral(receiver.expression)) &&
                                ts.isIdentifier(callee) && callee.text !== 'eval' && isReadonlyAt(callee.text, node, bindings);
                            if ((sameReceiver || standalone) && ts.isArrayLiteralExpression(args) && !args.elements.some(element => ts.isSpreadElement(element) || ts.isOmittedExpression(element))) {
                                changed = true;
                                return ts.visitEachChild(f.createCallExpression(callee, undefined, args.elements), visit, context);
                            }
                        }
                    }
                    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken && ts.isStringLiteral(unwrap(node.right)) && (unwrap(node.right) as ts.StringLiteral).text === '' && definitelyString(node.left)) {
                        changed = true;
                        return ts.visitNode(node.left, visit);
                    }
                    if (ts.isParenthesizedExpression(node)) {
                        const inner = unwrap(node.expression);
                        if (ts.isIdentifier(inner) || ts.isStringLiteral(inner) || ts.isNumericLiteral(inner) || ts.isPropertyAccessExpression(inner) || ts.isElementAccessExpression(inner) || ts.isCallExpression(inner) || inner.kind === ts.SyntaxKind.ThisKeyword) {
                            changed = true;
                            return ts.visitNode(inner, visit);
                        }
                    }
                    if (ts.isBlock(node) || ts.isCaseClause(node) || ts.isDefaultClause(node)) {
                        let statements = node.statements.filter(statement => !ts.isEmptyStatement(statement));
                        if (statements.length !== node.statements.length) changed = true;
                        const replacements = new Map<string, ts.Expression>(), removed = new Set<ts.Statement>();
                        for (let i = 0; i < statements.length; i++) {
                            const statement = statements[i]!;
                            let name: string | undefined, value: ts.Expression | undefined;
                            if (ts.isVariableStatement(statement) && statement.declarationList.declarations.length === 1) {
                                const decl = statement.declarationList.declarations[0]!;
                                if (ts.isIdentifier(decl.name) && decl.initializer) {
                                    name = decl.name.text;
                                    value = decl.initializer;
                                }
                            }
                            else {
                                const assignment = singleAssignment(statement);
                                if (assignment) {
                                    name = assignment.name;
                                    value = assignment.value;
                                }
                            }
                            if (!name || !value || !temporary(name))
                                continue;
                            const binding = bindings.get(name);
                            if (!binding || binding.nested || binding.writes.length !== 1 || binding.declarations.length !== 1 || binding.reads.length === 0)
                                continue;
                            if (binding.reads.some(read => { const use = statementIn(read, node); return !use || statements.indexOf(use) <= i; }))
                                continue;
                            // Do not combine a one-use effectful producer with a many-use alias
                            // in this pass: resolving both would duplicate the producer at every use.
                            let dependsOnSelected = false;
                            const checkDependency = (node: ts.Node): void => {
                                if (ts.isIdentifier(node) && replacements.has(node.text)) dependsOnSelected = true;
                                ts.forEachChild(node, checkDependency);
                            };
                            checkDependency(value);
                            if (dependsOnSelected) continue;
                            let allowed = stable(value, statement, bindings);
                            if (!allowed && binding.reads.length === 1) {
                                const next = statements[i + 1], use = binding.reads[0]!;
                                if (next && statementIn(use, node) === next) {
                                    const returned = ts.isReturnStatement(next) || ts.isThrowStatement(next) ? next.expression : undefined;
                                    const assignment = singleAssignment(next);
                                    const decl = ts.isVariableStatement(next) && next.declarationList.declarations.length === 1 ? next.declarationList.declarations[0] : undefined;
                                    allowed = returned === use || assignment?.value === use && temporary(assignment.name) || decl?.initializer === use;
                                    const expression = returned ?? (ts.isIfStatement(next) || ts.isSwitchStatement(next) ? next.expression :
                                        ts.isExpressionStatement(next) ? next.expression : assignment?.value ?? decl?.initializer);
                                    if (expression && firstEvaluation(expression, use, value, statement, bindings)) allowed = true;
                                }
                            }
                            if (allowed) {
                                replacements.set(name, value);
                                removed.add(statement);
                                changed = true;
                            }
                        }
                        const replace = (child: ts.Node, active = new Set<string>()): ts.VisitResult<ts.Node> => {
                            if (ts.isFunctionLike(child))
                                return child;
                            if (ts.isShorthandPropertyAssignment(child) && replacements.has(child.name.text))
                                return f.createPropertyAssignment(child.name, replace(replacements.get(child.name.text)!, active) as ts.Expression);
                            if (ts.isIdentifier(child) && !declaredName(child) && !writeIdentifier(child) && replacements.has(child.text) && !active.has(child.text))
                                return replace(replacements.get(child.text)!, new Set([...active, child.text]));
                            return ts.visitEachChild(child, n => replace(n, active), context);
                        };
                        statements = statements.filter(statement => !removed.has(statement)).map(statement => ts.visitNode(statement, replace) as ts.Statement);
                        const updated = ts.isBlock(node) ? f.updateBlock(node, statements) : ts.isCaseClause(node) ? f.updateCaseClause(node, node.expression, statements) : f.updateDefaultClause(node, statements);
                        return ts.visitEachChild(updated, visit, context);
                    }
                    return ts.visitEachChild(node, visit, context);
                };
                return node => ts.visitNode(node, visit) as ts.Block;
            }]);
        root = transformed.transformed[0]!;
        transformed.dispose();
        if (!changed)
            break;
    }
    // Remove declarations whose last owned use disappeared. Initializers and assignments stay observable.
    const finalFile = ts.createSourceFile('body.js', prefix + printer.printNode(ts.EmitHint.Unspecified, root, owner), ts.ScriptTarget.ES2022, true, ts.ScriptKind.JS);
    root = (finalFile.statements[0] as ts.FunctionDeclaration).body!;
    const finalFacts = facts(root, parameters);
    const cleanup = ts.transform(root, [context => {
            const f = context.factory;
            const visit: ts.Visitor = node => {
                if (ts.isFunctionLike(node))
                    return node;
                if (ts.isVariableStatement(node)) {
                    const kept = node.declarationList.declarations.filter(decl => !ts.isIdentifier(decl.name) || !temporary(decl.name.text) || decl.initializer ||
                        (finalFacts.get(decl.name.text)?.reads.length ?? 0) > 0 || (finalFacts.get(decl.name.text)?.writes.length ?? 0) > 0);
                    if (kept.length === 0)
                        return undefined;
                    return f.updateVariableStatement(node, node.modifiers, f.updateVariableDeclarationList(node.declarationList, kept));
                }
                if (ts.isBlock(node))
                    return f.updateBlock(node, node.statements.filter(statement => !ts.isEmptyStatement(statement)).map(statement => ts.visitNode(statement, visit) as ts.Statement).filter(Boolean));
                return ts.visitEachChild(node, visit, context);
            };
            return node => ts.visitNode(node, visit) as ts.Block;
        }]);
    normalizeExpressionLayout(cleanup.transformed[0]!);
    const output = printer.printNode(ts.EmitHint.Unspecified, cleanup.transformed[0]!, finalFile);
    cleanup.dispose();
    return output;
}
