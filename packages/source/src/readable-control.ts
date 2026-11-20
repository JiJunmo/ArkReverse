import { invalidateReadablePlacement, retainRewriteOrigins } from './readable-origins.js';
import * as ts from 'typescript';
import { bindingIdentifiers } from './readable-ast.js';

/** Language-level cleanup of a proved region tree. Never moves a loop header operation out
 * of its repeated position, and preserves lexical blocks when removing an abrupt else arm. */
export function simplifyReadableControl(body: ts.Block): { body: ts.Block; changed: boolean } {
    const f = ts.factory; let changed = false;
    const abrupt = (node: ts.Statement): boolean => ts.isReturnStatement(node) || ts.isThrowStatement(node) ||
        ts.isBreakStatement(node) || ts.isContinueStatement(node) ||
        ts.isBlock(node) && node.statements.length > 0 && abrupt(node.statements.at(-1)!) ||
        ts.isIfStatement(node) && !!node.elseStatement && abrupt(node.thenStatement) && abrupt(node.elseStatement);
    const negate = (condition: ts.Expression) => ts.isPrefixUnaryExpression(condition) && condition.operator === ts.SyntaxKind.ExclamationToken ?
        condition.operand : f.createPrefixUnaryExpression(ts.SyntaxKind.ExclamationToken, f.createParenthesizedExpression(condition));
    const normalizeTruthTest = (test: ts.Expression): ts.Expression => {
        let value = test, count = 0;
        while (true) {
            if (ts.isParenthesizedExpression(value)) { value = value.expression; continue; }
            if (!ts.isPrefixUnaryExpression(value) || value.operator !== ts.SyntaxKind.ExclamationToken) break;
            value = value.operand;
            count++;
        }
        if (count < 2) return test;
        changed = true;
        return count % 2 ? f.createPrefixUnaryExpression(ts.SyntaxKind.ExclamationToken, value) : value;
    };
    const single = (node: ts.Statement) => ts.isBlock(node) && node.statements.length === 1 ? node.statements[0]! : node;
    const lexicalNames = (statement: ts.Statement): readonly string[] => {
        if ((ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) && statement.name) return [statement.name.text];
        return ts.isVariableStatement(statement) && (statement.declarationList.flags & ts.NodeFlags.BlockScoped) ?
            statement.declarationList.declarations.flatMap(declaration => bindingIdentifiers(declaration.name).map(id => id.text)) : [];
    };
    const refersToBodyBinding = (expression: ts.Expression, statements: readonly ts.Statement[]): boolean => {
        const names = new Set(statements.flatMap(lexicalNames));
        const visit = (node: ts.Node): boolean => ts.isIdentifier(node) && names.has(node.text) || !!ts.forEachChild(node, visit);
        return names.size > 0 && visit(expression);
    };
    const flattenable = (node: ts.Block) => node.statements.every(statement =>
        !ts.isFunctionDeclaration(statement) && !ts.isClassDeclaration(statement) &&
        !(ts.isVariableStatement(statement) && (statement.declarationList.flags & ts.NodeFlags.BlockScoped)) &&
        // A string moved to the start of a function could become a directive.
        !(ts.isExpressionStatement(statement) && ts.isStringLiteral(statement.expression)));
    const countedLoop = (initial: ts.Statement, node: ts.Statement): ts.ForStatement | undefined => {
        if (!ts.isExpressionStatement(initial) || !ts.isBinaryExpression(initial.expression) ||
            initial.expression.operatorToken.kind !== ts.SyntaxKind.EqualsToken || !ts.isIdentifier(initial.expression.left) ||
            !ts.isWhileStatement(node) || !ts.isBlock(node.statement) || !ts.isBinaryExpression(node.expression)) return;
        const name = initial.expression.left.text;
        const isCounter = (expression: ts.Expression) => ts.isIdentifier(expression) && expression.text === name;
        const comparison = node.expression.operatorToken.kind;
        if (![ts.SyntaxKind.LessThanToken, ts.SyntaxKind.LessThanEqualsToken,
            ts.SyntaxKind.GreaterThanToken, ts.SyntaxKind.GreaterThanEqualsToken].includes(comparison) ||
            !isCounter(node.expression.left) && !isCounter(node.expression.right)) return;
        const update = node.statement.statements.at(-1);
        if (!update || !ts.isExpressionStatement(update) || !ts.isBinaryExpression(update.expression) ||
            update.expression.operatorToken.kind !== ts.SyntaxKind.EqualsToken || !isCounter(update.expression.left)) return;
        const increment = update.expression.right;
        if (!ts.isBinaryExpression(increment) || !isCounter(increment.left) || !ts.isNumericLiteral(increment.right) ||
            ![ts.SyntaxKind.PlusToken, ts.SyntaxKind.MinusToken].includes(increment.operatorToken.kind)) return;
        const hasContinue = (child: ts.Node): boolean => !ts.isFunctionLike(child) &&
            (ts.isContinueStatement(child) || !!ts.forEachChild(child, hasContinue));
        if (node.statement.statements.some(child => lexicalNames(child).includes(name)) || hasContinue(node.statement)) return;
        return f.createForStatement(initial.expression, node.expression, update.expression,
            f.updateBlock(node.statement, node.statement.statements.slice(0, -1)));
    };
    const matches = (node: ts.Statement, kind: 'break' | 'continue', label?: string) =>
        (kind === 'break' ? ts.isBreakStatement(node) : ts.isContinueStatement(node)) &&
        (!(node as ts.BreakOrContinueStatement).label || (node as ts.BreakOrContinueStatement).label!.text === label);
    const loop = (node: ts.WhileStatement, label?: string): ts.Statement => {
        if (node.expression.kind !== ts.SyntaxKind.TrueKeyword || !ts.isBlock(node.statement)) return node;
        const statements = [...node.statement.statements], tail = statements.at(-1);
        if (tail && matches(tail, 'continue', label)) { statements.pop(); changed = true; }
        const first = statements[0];
        if (first && ts.isIfStatement(first)) {
            const yes = single(first.thenStatement), no = first.elseStatement && single(first.elseStatement);
            if ((matches(yes, 'break', label) || no && matches(no, 'break', label)) && !refersToBodyBinding(first.expression, statements)) {
                changed = true;
                const breaksOnTrue = matches(yes, 'break', label);
                const remainder = breaksOnTrue ? first.elseStatement : first.thenStatement;
                return f.updateWhileStatement(node, breaksOnTrue ? negate(first.expression) : first.expression,
                    f.updateBlock(node.statement, [...remainder ? [remainder] : [], ...statements.slice(1)]));
            }
        }
        return statements.length === node.statement.statements.length ? node : f.updateWhileStatement(node, node.expression,
            f.updateBlock(node.statement, statements));
    };
    const transformed = ts.transform(body, [context => {
        const visit: ts.Visitor = node => retainRewriteOrigins(node, rewrite(node));
        const rewrite: ts.Visitor = node => {
            if (ts.isFunctionLike(node) || ts.isClassLike(node)) return node;
            if (ts.isLabeledStatement(node) && ts.isWhileStatement(node.statement)) {
                const visited = ts.visitEachChild(node.statement, visit, context);
                const statement = loop(f.updateWhileStatement(visited, normalizeTruthTest(visited.expression), visited.statement), node.label.text);
                let referenced = false;
                const inspect = (child: ts.Node): void => {
                    if (ts.isFunctionLike(child)) return;
                    if ((ts.isBreakStatement(child) || ts.isContinueStatement(child)) && child.label?.text === node.label.text) referenced = true;
                    ts.forEachChild(child, inspect);
                };
                inspect(statement);
                if (!referenced) { changed = true; return statement; }
                return f.updateLabeledStatement(node, node.label, statement);
            }
            const next = ts.visitEachChild(node, visit, context);
            if(ts.isIfStatement(next)&&ts.isBlock(next.thenStatement)&&!next.thenStatement.statements.length&&next.elseStatement){
                changed=true;return f.updateIfStatement(next,normalizeTruthTest(negate(next.expression)),next.elseStatement,undefined);
            }
            if (ts.isIfStatement(next))
                return f.updateIfStatement(next, normalizeTruthTest(next.expression), next.thenStatement, next.elseStatement);
            if (ts.isConditionalExpression(next))
                return f.updateConditionalExpression(next, normalizeTruthTest(next.condition), next.questionToken,
                    next.whenTrue, next.colonToken, next.whenFalse);
            if (ts.isWhileStatement(next))
                return loop(f.updateWhileStatement(next, normalizeTruthTest(next.expression), next.statement));
            if (ts.isDoStatement(next))
                return f.updateDoStatement(next, next.statement, normalizeTruthTest(next.expression));
            if (ts.isForStatement(next) && next.condition)
                return f.updateForStatement(next, next.initializer, normalizeTruthTest(next.condition), next.incrementor, next.statement);
            if (ts.isTryStatement(next) && !next.finallyBlock) {
                const bodyStmts = next.tryBlock.statements.filter(stmt => !ts.isEmptyStatement(stmt));
                if (!bodyStmts.length) { changed = true; return f.createEmptyStatement(); }
                if (next.catchClause?.variableDeclaration && ts.isIdentifier(next.catchClause.variableDeclaration.name)) {
                    const errName = next.catchClause.variableDeclaration.name.text;
                    const catchStmts = next.catchClause.block.statements.filter(stmt => !ts.isEmptyStatement(stmt));
                    if (catchStmts.length === 1 && ts.isThrowStatement(catchStmts[0]!) && catchStmts[0].expression &&
                        ts.isIdentifier(catchStmts[0].expression) && catchStmts[0].expression.text === errName) {
                        changed = true;
                        bodyStmts.forEach(statement => invalidateReadablePlacement(statement));
                        return f.updateBlock(next.tryBlock, bodyStmts);
                    }
                }
            }
            if (ts.isBlock(next)) {
                const statements: ts.Statement[] = []; let edited = false;
                const append = (statement: ts.Statement): void => {
                    if (ts.isEmptyStatement(statement)) { edited = true; return; }
                    if (ts.isBlock(statement) && flattenable(statement)) { edited = true; statement.statements.forEach(append); }
                    else statements.push(statement);
                };
                for (const statement of next.statements) {
                    if (ts.isIfStatement(statement) && statement.elseStatement && abrupt(statement.thenStatement)) {
                        edited = true;
                        append(f.updateIfStatement(statement, statement.expression, statement.thenStatement, undefined));
                        // Retain the old else block when its declarations need that scope.
                        // The else arm leaves the conditional without leaving its enclosing try.
                        invalidateReadablePlacement(statement.elseStatement, 'relocate-in-domain');
                        append(ts.isBlock(statement.elseStatement) ? statement.elseStatement : f.createBlock([statement.elseStatement], true));
                    } else append(statement);
                }
                for (let index = 1; index < statements.length; index++) {
                    const counted = countedLoop(statements[index - 1]!, statements[index]!);
                    if (!counted) continue;
                    statements.splice(index - 1, 2, counted);
                    edited = true;
                }
                if (edited) {
                    const stringStatement = (statement: ts.Statement | undefined) => statement && ts.isExpressionStatement(statement) && ts.isStringLiteral(statement.expression);
                    if (stringStatement(statements[0]) && !stringStatement(next.statements[0])) statements.unshift(f.createEmptyStatement());
                    changed = true;
                    return f.updateBlock(next, statements);
                }
            }
            return next;
        };
        return root => ts.visitNode(root, visit) as ts.Block;
    }]);
    const result = transformed.transformed[0]!; transformed.dispose();
    return { body: result, changed };
}
