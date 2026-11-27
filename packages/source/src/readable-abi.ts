import { retainRewriteOrigins } from './readable-origins.js';
import * as ts from 'typescript';
import { LexicalBindings, copyExpression } from './readable-ast.js';
const hidden = ['__ark_env', '__ark_funcObj', '__ark_newTarget', '__ark_thisValue'];
/** Translate only references bound to the four implementation parameters. */
export function rewriteReadableAbi(fn: ts.FunctionDeclaration, self: ts.Expression, options: { derivedConstructor?: boolean } = {}): {
    body: ts.Block;
    parameters: readonly ts.ParameterDeclaration[];
} {
    if (!fn.body)
        throw new Error('Readable function requires a body');
    if (!hidden.every((name, index) => fn.parameters[index] && ts.isIdentifier(fn.parameters[index]!.name) &&
        (fn.parameters[index]!.name as ts.Identifier).text === name))
        return { body: fn.body, parameters: [...fn.parameters] };
    const bindings = new LexicalBindings(fn), index = bindings.index;
    const bound = new Map(fn.parameters.slice(0, 4).flatMap(parameter => ts.isIdentifier(parameter.name) ? [[parameter.name.text, bindings.declaration(parameter.name)!] as const] : []));
    const aliases = new Set<string>();
    const nearestFunction = (node: ts.Node): ts.Node | undefined => { let parent = index.parent(node); while (parent && !ts.isFunctionLike(parent) && !ts.isClassDeclaration(parent) && !ts.isClassExpression(parent))
        parent = index.parent(parent); return parent; };
    let dynamic = false;
    const inspect = (node: ts.Node): void => {
        if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'eval' && !bindings.reference(node.expression))
            dynamic = true;
        if (ts.isIdentifier(node)) {
            const binding = bindings.reference(node), name = node.text, parent = index.parent(node);
            if (binding && binding === bound.get(name) && name !== '__ark_env') {
                const write = parent && (ts.isBinaryExpression(parent) && parent.left === node && parent.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && parent.operatorToken.kind <= ts.SyntaxKind.LastAssignment ||
                    (ts.isPrefixUnaryExpression(parent) || ts.isPostfixUnaryExpression(parent)) && parent.operand === node && [ts.SyntaxKind.PlusPlusToken, ts.SyntaxKind.MinusMinusToken].includes(parent.operator));
                if (write || nearestFunction(node) !== fn)
                    aliases.add(name);
            }
        }
        ts.forEachChild(node, inspect);
    };
    inspect(fn.body);
    // A derived ABI starts with an uninitialized receiver, not native JS this.
    // Keep that storage until the actual super result is assigned, including
    // callbacks invoked synchronously by the parent constructor.
    if (options.derivedConstructor) aliases.add('__ark_thisValue');
    if (dynamic)
        for (const name of hidden.slice(1))
            aliases.add(name);
    const f = ts.factory, value = (name: string): ts.Expression => name === '__ark_thisValue' ? f.createThis() : name === '__ark_newTarget' ?
        f.createMetaProperty(ts.SyntaxKind.NewKeyword, f.createIdentifier('target')) : self;
    const result = ts.transform(fn.body, [context => {
            const replacement = (node: ts.Identifier): ts.Expression | undefined => {
                const binding = bindings.reference(node);
                if (!binding || binding !== bound.get(node.text) || node.text === '__ark_env' || aliases.has(node.text))
                    return;
                return copyExpression(value(node.text), context);
            };
            const visit: ts.Visitor = node => retainRewriteOrigins(node, rewrite(node));
        const rewrite: ts.Visitor = node => {
                if (ts.isShorthandPropertyAssignment(node)) {
                    const next = replacement(node.name);
                    if (next)
                        return f.createPropertyAssignment(node.name, next);
                }
                if (ts.isIdentifier(node)) {
                    const next = replacement(node);
                    if (next)
                        return next;
                }
                if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === '__ark_args' && node.initializer && nearestFunction(node) === fn) {
                    const call = node.initializer;
                    if (ts.isCallExpression(call) && call.arguments.length === 2 && ts.isIdentifier(call.arguments[0]!) && call.arguments[0].text === 'arguments' &&
                        !bindings.reference(call.arguments[0]) && ts.isNumericLiteral(call.arguments[1]!) && call.arguments[1].text === '4') {
                        const path = ['call', 'slice', 'prototype'];
                        let target: ts.Expression = call.expression;
                        let exact = true;
                        for (const name of path) {
                            if (!ts.isPropertyAccessExpression(target) || target.name.text !== name) {
                                exact = false;
                                break;
                            }
                            target = target.expression;
                        }
                        if (exact && ts.isIdentifier(target) && target.text === 'Array' && !bindings.reference(target))
                            return f.updateVariableDeclaration(node, node.name, node.exclamationToken, node.type, f.updateCallExpression(call, call.expression, call.typeArguments, [call.arguments[0]]));
                    }
                }
                return ts.visitEachChild(node, visit, context);
            };
            return root => ts.visitNode(root, visit) as ts.Block;
        }]);
    const body = result.transformed[0]!;
    result.dispose();
    const declarations = [...aliases].map(name => f.createVariableDeclaration(name, undefined, undefined,
        options.derivedConstructor && name === '__ark_thisValue' ? f.createVoidZero() : value(name)));
    return { body: declarations.length ? f.updateBlock(body, [f.createVariableStatement(undefined, f.createVariableDeclarationList(declarations, ts.NodeFlags.None)), ...body.statements]) : body,
        parameters: fn.parameters.slice(4) };
}
