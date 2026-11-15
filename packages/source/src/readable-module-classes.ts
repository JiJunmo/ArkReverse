import * as ts from 'typescript';
import { LexicalBindings } from './readable-ast.js';
import { readableModuleInitializers } from './readable-entry.js';
import type { SourceFileSummary } from './source-project.js';

/** Track class identity through a straight-line module prefix and uniquely written local cells.
 * Branches, dynamic evaluation and unknown calls invalidate the proof. This view-level evidence
 * supplements an unresolved catalog base; it never overrides an existing inheritance fact. */
export function readableLocalClassBases(file: SourceFileSummary, source: ts.SourceFile): ReadonlyMap<string, string> {
    const initializers = readableModuleInitializers(file, source);
    const summaries = [...file.functions, ...file.internalFunctions];
    const entryNames = new Set(summaries.filter(fn => initializers.has(fn.id)).map(fn => fn.emittedName));
    const classes = new Set(file.classes.map(cls => cls.constructor.id));
    const storeCounts = new Map<number, number>(), creationCounts = new Map<string, number>();
    const text = (node: ts.Node | undefined) => node && ts.isStringLiteral(node) ? node.text : undefined;
    const slot = (node: ts.Node | undefined) => node && ts.isNumericLiteral(node) ? Number(node.text) : undefined;
    for (const fn of source.statements.filter(ts.isFunctionDeclaration)) {
        if (!fn.body || !fn.name?.text.startsWith('__ark_impl_')) continue;
        const bindings = new LexicalBindings(fn);
        const gather = (node: ts.Node): void => {
            if (ts.isFunctionLike(node)) return;
            if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && !bindings.reference(node.expression)) {
                if (node.expression.text === '__ark_storeLocalModule' && text(node.arguments[0]) === file.moduleName) {
                    const index = slot(node.arguments[1]); if (index !== undefined) storeCounts.set(index, (storeCounts.get(index) ?? 0) + 1);
                }
                if (node.expression.text === '__ark_createClass') {
                    const key = text(node.arguments[0]); if (key) creationCounts.set(key, (creationCounts.get(key) ?? 0) + 1);
                }
            }
            ts.forEachChild(node, gather);
        };
        gather(fn.body);
    }
    const result = new Map<string, string>();
    for (const fn of source.statements.filter(ts.isFunctionDeclaration)) {
        if (!fn.body || !fn.name || !entryNames.has(fn.name.text)) continue;
        const bindings = new LexicalBindings(fn), values = new Map<string, string>(), cells = new Map<number, string>();
        const invalidate = () => { values.clear(); cells.clear(); };
        const evaluate = (node: ts.Expression): string | undefined => {
            if (ts.isParenthesizedExpression(node)) return evaluate(node.expression);
            if (ts.isIdentifier(node)) return values.get(node.text);
            if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && !bindings.reference(node.expression)) {
                const args = node.arguments;
                switch (node.expression.text) {
                    case '__ark_createClass': {
                        const key = text(args[0]), base = args[4] && evaluate(args[4]);
                        if (key && classes.has(key) && creationCounts.get(key) === 1) {
                            if (base && base !== key) result.set(key, base);
                            return key;
                        }
                        invalidate(); return;
                    }
                    case '__ark_storeLocalModule': {
                        const index = slot(args[1]), value = args[2] && evaluate(args[2]);
                        if (text(args[0]) === file.moduleName && index !== undefined) {
                            if (storeCounts.get(index) === 1 && value) cells.set(index, value); else cells.delete(index);
                        } else invalidate();
                        return;
                    }
                    case '__ark_loadLocalModule': return text(args[0]) === file.moduleName ? cells.get(slot(args[1])!) : undefined;
                    case '__ark_definedLexical': return args[0] && evaluate(args[0]);
                    case '__ark_createClosure': case '__ark_pushLexicalEnvironment': case '__ark_popLexicalEnvironment': return;
                }
            }
            if (ts.isPropertyAccessExpression(node) && node.name.text === 'prototype' && evaluate(node.expression)) return;
            if (!ts.isLiteralExpression(node) && !(ts.isArrayLiteralExpression(node) && node.elements.length === 0) && node.kind !== ts.SyntaxKind.NullKeyword) invalidate();
            return;
        };
        for (const statement of fn.body.statements) {
            if (ts.isVariableStatement(statement)) for (const declaration of statement.declarationList.declarations) {
                const value = declaration.initializer && evaluate(declaration.initializer);
                if (!ts.isIdentifier(declaration.name)) { invalidate(); continue; }
                if (value) values.set(declaration.name.text, value); else values.delete(declaration.name.text);
            } else if (ts.isExpressionStatement(statement)) {
                const expression = statement.expression;
                if (ts.isBinaryExpression(expression) && expression.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(expression.left)) {
                    const value = evaluate(expression.right);
                    if (value) values.set(expression.left.text, value); else values.delete(expression.left.text);
                } else evaluate(expression);
            } else if (!ts.isReturnStatement(statement) && !ts.isEmptyStatement(statement)) invalidate();
        }
    }
    return result;
}
