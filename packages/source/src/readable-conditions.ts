import * as ts from 'typescript';
import { copyExpression, sameStableExpression, singleAssignment } from './readable-ast.js';
import { temporary, unwrap, stable, statementIn, type Bindings } from './readable-analysis.js';
function statements(node: ts.Statement): readonly ts.Statement[] { return ts.isBlock(node) ? node.statements : [node]; }
function repeatable(node: ts.Expression, bindings: Bindings): boolean {
    node = unwrap(node);
    if (!ts.isIdentifier(node))
        return false;
    const binding = bindings.get(node.text);
    return !!binding && !binding.nested && (binding.parameter ? binding.declarations.length === 0 : binding.declarations.length === 1);
}
function choice(test: ts.Expression, yes: ts.Expression, no: ts.Expression, bindings: Bindings): ts.Expression {
    const f = ts.factory, a = unwrap(test), b = unwrap(yes);
    if (repeatable(test, bindings) && ts.isIdentifier(a) && ts.isIdentifier(b) && a.text === b.text)
        return f.createBinaryExpression(test, ts.SyntaxKind.BarBarToken, no);
    if (yes.kind === ts.SyntaxKind.FalseKeyword && no.kind === ts.SyntaxKind.TrueKeyword)
        return f.createPrefixUnaryExpression(ts.SyntaxKind.ExclamationToken, test);
    if (yes.kind === ts.SyntaxKind.TrueKeyword && no.kind === ts.SyntaxKind.FalseKeyword)
        return f.createPrefixUnaryExpression(ts.SyntaxKind.ExclamationToken, f.createPrefixUnaryExpression(ts.SyntaxKind.ExclamationToken, test));
    return f.createConditionalExpression(test, undefined, yes, undefined, no);
}
/** Match the complete guarded property region, including private undefined-copy slots.
 * No getter is duplicated, and any outside read of a removed slot rejects the rewrite. */
function optionalRegion(node: ts.IfStatement, bindings: Bindings, context: ts.TransformationContext): ts.Statement | undefined {
    const f = context.factory, removed = new Set<string>();
    const inside = (child: ts.Node): boolean => { let current: ts.Node | undefined = child; while (current) {
        if (current === node)
            return true;
        current = bindings.index.parent(current);
    } return false; };
    const local = (name: string) => { const value = bindings.get(name); return !!value && !value.nested && value.declarations.length === 1; };
    const undefinedLeaf = (statement: ts.Statement | undefined): string | undefined => {
        if (!statement)
            return;
        const known = new Set<string>();
        let target: string | undefined;
        for (const value of statements(statement)) {
            let next = singleAssignment(value);
            if (!next && ts.isVariableStatement(value) && value.declarationList.declarations.length === 1) {
                const declaration = value.declarationList.declarations[0]!;
                if (ts.isIdentifier(declaration.name) && declaration.initializer)
                    next = { name: declaration.name.text, value: declaration.initializer };
            }
            if (!next || !temporary(next.name) || !local(next.name))
                return;
            const expression = unwrap(next.value);
            if (!(ts.isVoidExpression(expression) && ts.isNumericLiteral(expression.expression) || ts.isIdentifier(expression) && known.has(expression.text)))
                return;
            if (target)
                removed.add(target);
            known.add(next.name);
            target = next.name;
        }
        return target;
    };
    const checked = (test: ts.Expression, nullish: 'null' | 'undefined'): ts.Identifier | undefined => {
        test = unwrap(test);
        if (!ts.isBinaryExpression(test) || test.operatorToken.kind !== ts.SyntaxKind.ExclamationEqualsEqualsToken)
            return;
        const left = unwrap(test.left), right = unwrap(test.right);
        const matches = (value: ts.Expression) => nullish === 'null' ? value.kind === ts.SyntaxKind.NullKeyword : ts.isVoidExpression(value) && ts.isNumericLiteral(value.expression);
        return matches(left) && ts.isIdentifier(right) ? right : matches(right) && ts.isIdentifier(left) ? left : undefined;
    };
    interface Match {
        target: string;
        expression: ts.Expression;
    }
    const match = (outer: ts.IfStatement, prefix?: ts.Expression, expected?: string): Match | undefined => {
        const base = checked(outer.expression, 'null');
        if (!base || expected && base.text !== expected || !repeatable(base, bindings))
            return;
        const first = statements(outer.thenStatement);
        if (first.length !== 1 || !ts.isIfStatement(first[0]!))
            return;
        const inner = first[0], defined = checked(inner.expression, 'undefined');
        if (!defined || defined.text !== base.text)
            return;
        const a = undefinedLeaf(outer.elseStatement), b = undefinedLeaf(inner.elseStatement);
        if (!a || a !== b)
            return;
        const success = statements(inner.thenStatement), last = success.at(-1);
        if (!last)
            return;
        const root = prefix ?? base;
        if (success.length === 1) {
            const end = singleAssignment(last), value = end && unwrap(end.value);
            if (end?.name !== a || !value || !ts.isPropertyAccessExpression(value) || !ts.isIdentifier(unwrap(value.expression)) || (unwrap(value.expression) as ts.Identifier).text !== base.text)
                return;
            return { target: a, expression: f.createPropertyAccessChain(root, f.createToken(ts.SyntaxKind.QuestionDotToken), value.name) };
        }
        if (success.length !== 2 || !ts.isIfStatement(last))
            return;
        let stored = singleAssignment(success[0]!);
        if (!stored && ts.isVariableStatement(success[0]!) && success[0].declarationList.declarations.length === 1) {
            const declaration = success[0].declarationList.declarations[0]!;
            if (ts.isIdentifier(declaration.name) && declaration.initializer)
                stored = { name: declaration.name.text, value: declaration.initializer };
        }
        const value = stored && unwrap(stored.value);
        if (!stored || !temporary(stored.name) || !local(stored.name) || !value || !ts.isPropertyAccessExpression(value) ||
            !ts.isIdentifier(unwrap(value.expression)) || (unwrap(value.expression) as ts.Identifier).text !== base.text)
            return;
        removed.add(stored.name);
        const nested = match(last, f.createPropertyAccessChain(root, f.createToken(ts.SyntaxKind.QuestionDotToken), value.name), stored.name);
        return nested?.target === a ? nested : undefined;
    };
    const result = match(node);
    if (!result || !local(result.target))
        return;
    if ([...removed].some(name => bindings.get(name)!.reads.some(read => !inside(read))))
        return;
    return f.createExpressionStatement(f.createAssignment(f.createIdentifier(result.target), copyExpression(result.expression, context)));
}
export function recoverReadableConditional(node: ts.IfStatement, bindings: Bindings, context: ts.TransformationContext): ts.Statement | readonly ts.Statement[] | undefined {
    const optional = optionalRegion(node, bindings, context);
    if (optional)
        return optional;
    const f = context.factory, index = bindings.index, parent = index.parent(node);
    if (parent && (ts.isBlock(parent) || ts.isCaseClause(parent) || ts.isDefaultClause(parent)) && ts.isBlock(node.thenStatement) && node.elseStatement && ts.isBlock(node.elseStatement)) {
        const yes = [...node.thenStatement.statements], no = [...node.elseStatement.statements], common: ts.Statement[] = [];
        while (yes.length && no.length) {
            const a = singleAssignment(yes.at(-1)!), b = singleAssignment(no.at(-1)!);
            if (!a || !b || a.name !== b.name || !temporary(a.name) || !stable(a.value, node, bindings) || !stable(b.value, node, bindings))
                break;
            const target = bindings.get(a.name), declaration = target?.declarations[0];
            if (!target || target.nested || target.declarations.length !== 1 || !declaration || !index.before(declaration, node))
                break;
            const scope = index.blockOf(declaration);
            if (!scope || !statementIn(node, scope, bindings) || !sameStableExpression(a.value, b.value))
                break;
            common.unshift(yes.pop()!);
            no.pop();
        }
        if (common.length)
            return [yes.length || no.length ? f.updateIfStatement(node, node.expression, f.updateBlock(node.thenStatement, yes), no.length ? f.updateBlock(node.elseStatement, no) : undefined) : f.createExpressionStatement(node.expression), ...common];
    }
    const yes = singleAssignment(node.thenStatement), no = node.elseStatement && singleAssignment(node.elseStatement);
    const binding = yes && bindings.get(yes.name);
    if (yes && no && yes.name === no.name && temporary(yes.name) && binding && !binding.nested && binding.declarations.length === 1)
        return f.createExpressionStatement(f.createAssignment(f.createIdentifier(yes.name), choice(node.expression, yes.value, no.value, bindings)));
    const a = statements(node.thenStatement), b = node.elseStatement ? statements(node.elseStatement) : [];
    if (a.length === 1 && b.length === 1 && ts.isReturnStatement(a[0]!) && a[0].expression && ts.isReturnStatement(b[0]!) && b[0].expression)
        return f.createReturnStatement(choice(node.expression, a[0].expression, b[0].expression, bindings));
    return;
}
