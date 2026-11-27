import * as ts from 'typescript';
import { LexicalBindings } from './readable-ast.js';

function assignment(statement: ts.Statement | undefined) {
    if (!statement || !ts.isExpressionStatement(statement) || !ts.isBinaryExpression(statement.expression)) return;
    const node = statement.expression;
    return node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(node.left) ? { left: node.left, right: node.right } : undefined;
}

/** Recover shared compiler cleanup at a function tail. The normal and caught paths
 * must run identical code after writing the pending completion slot. Keep the final
 * rethrow test after cleanup, including any effects of that comparison. */
export function recoverReadableFinally(body: ts.Block, parameters: readonly string[]): ts.Block {
    const statements = body.statements;
    if (!statements.some(statement => ts.isTryStatement(statement) && statement.catchClause)) return body;
    const f = ts.factory;
    const wrapper = f.createFunctionDeclaration(undefined, undefined, '__body', undefined,
        parameters.map(name => f.createParameterDeclaration(undefined, undefined, name)), undefined, body);
    const bindings = new LexicalBindings(wrapper);
    const isCatchName = (node: ts.Expression, clause: ts.CatchClause): boolean => {
        const name = clause.variableDeclaration?.name;
        return !!name && ts.isIdentifier(name) && ts.isIdentifier(node) && bindings.reference(node) === bindings.declaration(name);
    };
    const writableBefore = (name: ts.Identifier, before: number): boolean => {
        const binding = bindings.reference(name);
        if (binding?.declarations.length !== 1) return false;
        const declaration = bindings.index.parent(binding.declarations[0]!);
        const list = declaration && bindings.index.parent(declaration);
        const statement = list && bindings.index.parent(list);
        return !!list && ts.isVariableDeclarationList(list) && !(list.flags & ts.NodeFlags.Const) &&
            !!statement && ts.isVariableStatement(statement) && statements.slice(0, before).includes(statement);
    };
    const sameTree = (a: ts.Node, b: ts.Node): boolean => {
        if (a.kind !== b.kind) return false;
        if (ts.isIdentifier(a) && ts.isIdentifier(b)) return a.text === b.text && bindings.reference(a) === bindings.reference(b);
        if (ts.isLiteralExpression(a) && ts.isLiteralExpression(b)) return a.text === b.text;
        // Moving declarations or a closure would need separate binding and identity proofs.
        if (ts.isFunctionLike(a) || ts.isClassLike(a) || ts.isVariableDeclaration(a) || ts.isLabeledStatement(a) ||
            ts.isBreakStatement(a) || ts.isContinueStatement(a) || ts.isTemplateExpression(a)) return false;
        const left: ts.Node[] = [], right: ts.Node[] = [];
        ts.forEachChild(a, child => { left.push(child); });
        ts.forEachChild(b, child => { right.push(child); });
        return left.length === right.length && left.every((child, index) => sameTree(child, right[index]!));
    };
    const skipsNormalCleanup = (node: ts.Node): boolean => !ts.isFunctionLike(node) && (ts.isReturnStatement(node) ||
        ts.isBreakStatement(node) || ts.isContinueStatement(node) || !!ts.forEachChild(node, skipsNormalCleanup));
    for (let index = 0; index < statements.length; index++) {
        const statement = statements[index]!, normal = assignment(statements[index + 1]);
        if (!ts.isTryStatement(statement) || !statement.catchClause || statement.finallyBlock ||
            !normal || !ts.isIdentifier(normal.right) || normal.right.text !== '__ark_hole' || bindings.reference(normal.right) ||
            !writableBefore(normal.left, index) || skipsNormalCleanup(statement.tryBlock)) continue;
        const outer = statement.catchClause;
        let clause = outer, caught = [...outer.block.statements], relayValue: ts.Expression | undefined;
        const relayPrefix: ts.Statement[] = [];
        const relay = caught[1], alias = assignment(caught[0]);
        if (caught.length === 2 && alias && isCatchName(alias.right, outer) && writableBefore(alias.left, index) &&
            relay && ts.isTryStatement(relay) && relay.catchClause && !relay.finallyBlock && relay.tryBlock.statements.length === 1) {
            const thrown = relay.tryBlock.statements[0]!;
            if (ts.isThrowStatement(thrown) && ts.isIdentifier(thrown.expression) &&
                bindings.reference(thrown.expression) === bindings.reference(alias.left)) {
                relayValue = thrown.expression;
                relayPrefix.push(caught[0]!);
                clause = relay.catchClause;
                caught = [...clause.block.statements];
            }
        }
        const pending = assignment(caught[0]);
        if (!pending || !isCatchName(pending.right, clause) || bindings.reference(pending.left) !== bindings.reference(normal.left)) continue;
        const last = caught.at(-1);
        if (!last || !ts.isReturnStatement(last) || last.expression) continue;
        const normalTail = statements.slice(index + 2), caughtTail = caught.slice(1, -1);
        const guard = normalTail.at(-1);
        if (normalTail.length < 2 || normalTail.length !== caughtTail.length || !guard || !ts.isIfStatement(guard) || guard.elseStatement ||
            !normalTail.every((node, i) => sameTree(node, caughtTail[i]!))) continue;
        const guardBody = ts.isBlock(guard.thenStatement) && guard.thenStatement.statements.length === 1 ? guard.thenStatement.statements[0]! : guard.thenStatement;
        if (!ts.isThrowStatement(guardBody)) continue;
        const setPending = relayValue ? f.createExpressionStatement(f.createAssignment(pending.left, relayValue)) : caught[0]!;
        const recovered = f.updateTryStatement(statement,
            f.updateBlock(statement.tryBlock, [...statement.tryBlock.statements, statements[index + 1]!]),
            f.updateCatchClause(outer, outer.variableDeclaration, f.updateBlock(outer.block, [...relayPrefix, setPending])),
            f.createBlock(normalTail.slice(0, -1), true));
        return f.updateBlock(body, [...statements.slice(0, index), recovered, guard]);
    }
    return recoverReadableReturnFinally(body, parameters);
}

/** Recover `try { ...body; return safeExpr; } finally { ...cleanup; }` when Panda emitted
 * duplicated cleanup before `return safeExpr` and in `catch (err) { ...cleanup; if (__ark_hole != err) throw err; return; }`. */
export function recoverReadableReturnFinally(body: ts.Block, parameters: readonly string[]): ts.Block {
    const statements = body.statements;
    const lastStmt = statements.at(-1);
    if (!lastStmt || !ts.isTryStatement(lastStmt) || !lastStmt.catchClause || lastStmt.finallyBlock) return body;
    const f = ts.factory;
    const wrapper = f.createFunctionDeclaration(undefined, undefined, '__body', undefined,
        parameters.map(name => f.createParameterDeclaration(undefined, undefined, name)), undefined, body);
    const bindings = new LexicalBindings(wrapper);
    const isCatchName = (node: ts.Expression, clause: ts.CatchClause): boolean => {
        const name = clause.variableDeclaration?.name;
        return !!name && ts.isIdentifier(name) && ts.isIdentifier(node) && bindings.reference(node) === bindings.declaration(name);
    };
    const sameTree = (a: ts.Node, b: ts.Node): boolean => {
        if (a.kind !== b.kind) return false;
        if (ts.isIdentifier(a) && ts.isIdentifier(b)) return a.text === b.text && bindings.reference(a) === bindings.reference(b);
        if (ts.isLiteralExpression(a) && ts.isLiteralExpression(b)) return a.text === b.text;
        if (ts.isFunctionLike(a) || ts.isClassLike(a) || ts.isVariableDeclaration(a) || ts.isLabeledStatement(a) ||
            ts.isBreakStatement(a) || ts.isContinueStatement(a) || ts.isTemplateExpression(a)) return false;
        const left: ts.Node[] = [], right: ts.Node[] = [];
        ts.forEachChild(a, child => { left.push(child); });
        ts.forEachChild(b, child => { right.push(child); });
        return left.length === right.length && left.every((child, index) => sameTree(child, right[index]!));
    };
    const skipsNormalCleanup = (node: ts.Node): boolean => !ts.isFunctionLike(node) && (ts.isReturnStatement(node) ||
        ts.isBreakStatement(node) || ts.isContinueStatement(node) || !!ts.forEachChild(node, skipsNormalCleanup));
    const tryStmts = lastStmt.tryBlock.statements;
    const catchStmts = lastStmt.catchClause.block.statements;
    const ret = tryStmts.at(-1);
    const catchRet = catchStmts.at(-1);
    const catchGuard = catchStmts.length >= 2 ? catchStmts.at(-2) : undefined;
    const isHoleRethrowGuard = (stmt: ts.Statement | undefined, clause: ts.CatchClause): boolean => {
        if (!stmt || !ts.isIfStatement(stmt) || stmt.elseStatement) return false;
        const test = stmt.expression;
        if (!ts.isBinaryExpression(test) ||
            (test.operatorToken.kind !== ts.SyntaxKind.ExclamationEqualsToken &&
             test.operatorToken.kind !== ts.SyntaxKind.ExclamationEqualsEqualsToken)) return false;
        const isHole = (e: ts.Expression) => ts.isIdentifier(e) && e.text === '__ark_hole' && !bindings.reference(e);
        const matches = (isHole(test.left) && isCatchName(test.right, clause)) ||
            (isHole(test.right) && isCatchName(test.left, clause));
        if (!matches) return false;
        const thenBody = ts.isBlock(stmt.thenStatement) && stmt.thenStatement.statements.length === 1
            ? stmt.thenStatement.statements[0]! : stmt.thenStatement;
        return ts.isThrowStatement(thenBody) && !!thenBody.expression && isCatchName(thenBody.expression, clause);
    };
    if (ret && ts.isReturnStatement(ret) && catchRet && ts.isReturnStatement(catchRet) && !catchRet.expression &&
        isHoleRethrowGuard(catchGuard, lastStmt.catchClause)) {
        const cleanup = catchStmts.slice(0, -2);
        const isSafeReturnValue = (expr: ts.Expression | undefined): boolean => {
            if (!expr) return true;
            if (ts.isLiteralExpression(expr) || expr.kind === ts.SyntaxKind.NullKeyword ||
                expr.kind === ts.SyntaxKind.TrueKeyword || expr.kind === ts.SyntaxKind.FalseKeyword) return true;
            if (ts.isVoidExpression(expr) && ts.isNumericLiteral(expr.expression)) return true;
            if (ts.isIdentifier(expr)) {
                const b = bindings.reference(expr);
                if (!b) return false;
                let captured = false;
                const checkCapture = (n: ts.Node, inFn: boolean): void => {
                    if (inFn && ts.isIdentifier(n) && bindings.reference(n) === b) captured = true;
                    ts.forEachChild(n, c => checkCapture(c, inFn || ts.isFunctionLike(n) || ts.isClassLike(n)));
                };
                checkCapture(body, false);
                if (captured) return false;
                let writesTarget = false;
                const scan = (n: ts.Node): void => {
                    if (ts.isBinaryExpression(n) && n.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
                        n.operatorToken.kind <= ts.SyntaxKind.LastAssignment) {
                        const checkLhs = (lhs: ts.Node): void => {
                            if (ts.isIdentifier(lhs) && bindings.reference(lhs) === b) writesTarget = true;
                            else if (!ts.isPropertyAccessExpression(lhs) && !ts.isElementAccessExpression(lhs)) ts.forEachChild(lhs, checkLhs);
                        };
                        checkLhs(n.left);
                    }
                    if ((ts.isPrefixUnaryExpression(n) || ts.isPostfixUnaryExpression(n)) &&
                        (n.operator === ts.SyntaxKind.PlusPlusToken || n.operator === ts.SyntaxKind.MinusMinusToken) &&
                        ts.isIdentifier(n.operand) && bindings.reference(n.operand) === b) writesTarget = true;
                    ts.forEachChild(n, scan);
                };
                cleanup.forEach(scan);
                return !writesTarget;
            }
            return false;
        };
        if (cleanup.length > 0 && tryStmts.length > cleanup.length && isSafeReturnValue(ret.expression)) {
            const tryCleanup = tryStmts.slice(tryStmts.length - 1 - cleanup.length, tryStmts.length - 1);
            const tryBody = tryStmts.slice(0, tryStmts.length - 1 - cleanup.length);
            if (!tryBody.some(skipsNormalCleanup) &&
                tryCleanup.every((stmt, i) => sameTree(stmt, cleanup[i]!))) {
                const recovered = f.updateTryStatement(lastStmt,
                    f.updateBlock(lastStmt.tryBlock, [...tryBody, ret]),
                    undefined,
                    f.createBlock(cleanup, true));
                return f.updateBlock(body, [...statements.slice(0, -1), recovered]);
            }
        }
    }
    return body;
}
