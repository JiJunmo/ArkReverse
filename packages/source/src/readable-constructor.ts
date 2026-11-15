import { retainRewriteOrigins } from './readable-origins.js';
import * as ts from 'typescript';
import { LexicalBindings, isReferenceIdentifier } from './readable-ast.js';
import { simplifyReadableControl } from './readable-control.js';

/** Recover a single, unconditional native super call only when the emitted class has an
 * evidenced superclass. Do not infer argument names, change formal arity or merge repeated
 * super calls. The native constructor preserves new.target and a parent's replacement object. */
export function recoverReadableConstructor(body: ts.Block, parameters: readonly ts.ParameterDeclaration[], self: ts.Expression): ts.Block {
    const f = ts.factory, wrapper = f.createFunctionDeclaration(undefined, undefined, '__constructor', undefined, parameters, undefined, body);
    const bindings = new LexicalBindings(wrapper), index = bindings.index;
    const helper = (node: ts.Node, name: string): node is ts.CallExpression => ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) && node.expression.text === name && !bindings.reference(node.expression);
    const sameSelf = (node: ts.Expression) => ts.isIdentifier(self) && ts.isIdentifier(node) && self.text === node.text && !bindings.reference(node);
    const statements = [...body.statements];
    let call: ts.CallExpression | undefined, target: ts.Identifier | undefined, at = -1;
    for (let i = 0; i < statements.length; i++) {
        const statement = statements[i]!;
        let value: ts.Expression | undefined, name: ts.Identifier | undefined;
        if (ts.isVariableStatement(statement) && statement.declarationList.declarations.length === 1) {
            const declaration = statement.declarationList.declarations[0]!;
            if (ts.isIdentifier(declaration.name)) { value = declaration.initializer; name = declaration.name; }
        } else if (ts.isExpressionStatement(statement) && ts.isBinaryExpression(statement.expression) &&
            statement.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(statement.expression.left)) {
            value = statement.expression.right; name = statement.expression.left;
        }
        if (value && (helper(value, '__ark_superSpread') || helper(value, '__ark_superCall')) && value.arguments.length === 3 && sameSelf(value.arguments[0]!) &&
            ts.isMetaProperty(value.arguments[1]!) && value.arguments[1].keywordToken === ts.SyntaxKind.NewKeyword && value.arguments[1].name.text === 'target') {
            if (call) return body;
            call = value; target = name; at = i;
        }
    }
    if (!call || !target || at + 1 >= statements.length) return body;
    let argumentList = call.arguments[2]!;
    let snapshotStatement: ts.Statement | undefined;
    if (helper(call, '__ark_superCall')) {
        // Forward-all uses a compiler snapshot of this invocation, not the array
        // iterator protocol of SuperCallSpread. Recover the original arguments
        // object so a patched Array iterator cannot change the forwarded values.
        if (!ts.isIdentifier(argumentList) || argumentList.text !== '__ark_args' ||
            parameters.some(parameter => !ts.isIdentifier(parameter.name) || parameter.initializer || parameter.dotDotDotToken)) return body;
        const snapshot = bindings.reference(argumentList);
        if (snapshot?.declarations.length !== 1) return body;
        const declaration = index.parent(snapshot.declarations[0]!);
        if (!declaration || !ts.isVariableDeclaration(declaration) || !declaration.initializer || !ts.isCallExpression(declaration.initializer)) return body;
        const list = index.parent(declaration);
        snapshotStatement = list && index.parent(list) as ts.Statement | undefined;
        if (!list || !ts.isVariableDeclarationList(list) || !(list.flags & ts.NodeFlags.Const) || list.declarations.length !== 1 ||
            !snapshotStatement || !statements.slice(0, at).includes(snapshotStatement)) return body;
        const copy = declaration.initializer;
        const source = copy.arguments[0];
        if (copy.arguments.length !== 1 || !source || !ts.isIdentifier(source) || source.text !== 'arguments' || bindings.reference(source)) return body;
        let callee: ts.Expression = copy.expression;
        for (const property of ['call', 'slice', 'prototype']) {
            if (!ts.isPropertyAccessExpression(callee) || callee.questionDotToken || callee.name.text !== property) return body;
            callee = callee.expression;
        }
        if (!ts.isIdentifier(callee) || callee.text !== 'Array' || bindings.reference(callee) || copy.questionDotToken ||
            statements.slice(0, at).some(statement => statement !== snapshotStatement && !ts.isEmptyStatement(statement) &&
                (!ts.isVariableStatement(statement) || statement.declarationList.declarations.some(item => item.initializer)))) return body;
        const escapes = (node: ts.Node): boolean => (ts.isIdentifier(node) && node !== argumentList && bindings.reference(node) === snapshot) ||
            !!ts.forEachChild(node, escapes);
        if (escapes(body)) return body;
        argumentList = source;
    }
    const guard = statements[at + 1]!;
    if (!ts.isExpressionStatement(guard) || !helper(guard.expression, '__ark_superCorrectCall') || guard.expression.arguments.length !== 2 ||
        guard.expression.arguments[0]?.kind !== ts.SyntaxKind.ThisKeyword || !ts.isNumericLiteral(guard.expression.arguments[1]!) || guard.expression.arguments[1].text !== '1') return body;
    const guardThis = guard.expression.arguments[0];
    const binding = bindings.reference(target) ?? bindings.declaration(target);
    if (binding?.declarations.length !== 1) return body;
    const declaration = index.parent(binding.declarations[0]!);
    if (!declaration || !ts.isVariableDeclaration(declaration)) return body;
    if (declaration.initializer !== call) {
        const list = index.parent(declaration);
        const statement = list && index.parent(list);
        if (declaration.initializer || !list || !ts.isVariableDeclarationList(list) || (list.flags & ts.NodeFlags.Const) ||
            !statement || !ts.isVariableStatement(statement) || !statements.slice(0, at).includes(statement)) return body;
    }
    const writesReceiver = (node: ts.Node): boolean => {
        if (ts.isIdentifier(node)) return bindings.reference(node) === binding;
        if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) return false;
        return !!ts.forEachChild(node, writesReceiver);
    };
    let unsafe = false, supers = 0;
    const inspect = (node: ts.Node, after: boolean, nested = false): void => {
        if (ts.isWithStatement(node) || helper(node, 'eval')) unsafe = true;
        if (helper(node, '__ark_superSpread') || helper(node, '__ark_superCall') || ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.SuperKeyword) supers++;
        if (node.kind === ts.SyntaxKind.ThisKeyword && node !== guardThis) unsafe = true;
        if (ts.isBinaryExpression(node) && node.left !== target && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
            node.operatorToken.kind <= ts.SyntaxKind.LastAssignment && writesReceiver(node.left) ||
            (ts.isForInStatement(node) || ts.isForOfStatement(node)) && writesReceiver(node.initializer)) unsafe = true;
        if (ts.isIdentifier(node) && isReferenceIdentifier(node, index.parent(node)) && bindings.reference(node) === binding && node !== target) {
            if (!after || nested) unsafe = true;
            const parent = index.parent(node);
            if (parent && (ts.isBinaryExpression(parent) && parent.left === node && parent.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && parent.operatorToken.kind <= ts.SyntaxKind.LastAssignment ||
                (ts.isPrefixUnaryExpression(parent) || ts.isPostfixUnaryExpression(parent)) && parent.operand === node && [ts.SyntaxKind.PlusPlusToken, ts.SyntaxKind.MinusMinusToken].includes(parent.operator))) unsafe = true;
        }
        ts.forEachChild(node, child => inspect(child, after, nested || ts.isFunctionLike(child) || ts.isClassLike(child)));
    };
    statements.forEach((statement, i) => inspect(statement, i > at));
    if (unsafe || supers !== 1) return body;
    // Keep prefix evaluations (including rest-array construction) in exactly their original
    // order. Control regions before initialization need a separate path-sensitive proof.
    for (const statement of statements.slice(0, at)) {
        if (!ts.isVariableStatement(statement) && !ts.isExpressionStatement(statement) && !ts.isEmptyStatement(statement)) return body;
    }
    const transformed = ts.transform(body, [context => {
        const visit: ts.Visitor = node => retainRewriteOrigins(node, rewrite(node));
        const rewrite: ts.Visitor = node => {
            if (node === snapshotStatement) return f.createEmptyStatement();
            if (node === statements[at]) return f.createExpressionStatement(f.createCallExpression(f.createSuper(), undefined,
                [f.createSpreadElement(argumentList)]));
            if (node === guard) return f.createEmptyStatement();
            if (ts.isExpressionStatement(node) && helper(node.expression, '__ark_superCorrectCall') && node.expression.arguments.length === 2 &&
                ts.isIdentifier(node.expression.arguments[0]!) && bindings.reference(node.expression.arguments[0] as ts.Identifier) === binding &&
                ts.isNumericLiteral(node.expression.arguments[1]!) && node.expression.arguments[1].text === '0') return f.createEmptyStatement();
            if (ts.isVariableStatement(node)) {
                const remaining = node.declarationList.declarations.filter(d => !ts.isIdentifier(d.name) || bindings.declaration(d.name) !== binding);
                if (remaining.length !== node.declarationList.declarations.length) return remaining.length ?
                    f.updateVariableStatement(node, node.modifiers, f.updateVariableDeclarationList(node.declarationList, remaining)) : f.createEmptyStatement();
            }
            if (ts.isIdentifier(node) && bindings.reference(node) === binding) {
                const parent = index.parent(node);
                if (parent && ts.isShorthandPropertyAssignment(parent)) return node;
                return f.createThis();
            }
            if (ts.isShorthandPropertyAssignment(node) && bindings.reference(node.name) === binding)
                return f.createPropertyAssignment(node.name, f.createThis());
            return ts.visitEachChild(node, visit, context);
        };
        return root => ts.visitNode(root, visit) as ts.Block;
    }]);
    const result = transformed.transformed[0]!; transformed.dispose();
    const output = result.statements.filter(s => !ts.isEmptyStatement(s));
    if (output.at(-1) && ts.isReturnStatement(output.at(-1)!) && (output.at(-1) as ts.ReturnStatement).expression?.kind === ts.SyntaxKind.ThisKeyword) output.pop();
    return simplifyReadableControl(f.updateBlock(result, output)).body;
}
