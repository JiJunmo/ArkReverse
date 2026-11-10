import * as ts from 'typescript';
import type { SourceFileSummary } from './source-project.js';

/** Prefer recorded entry registrations when a catalog has lost the display name. A filename,
 * anonymous-function ordinal or export position is never evidence of a module initializer. */
export function readableModuleInitializers(file: SourceFileSummary, source: ts.SourceFile): ReadonlySet<string> {
    const summaries = [...file.functions, ...file.internalFunctions];
    const keys = new Set(summaries.filter(fn => fn.symbolName === 'func_main_0' || fn.symbolName === '模块初始化').map(fn => fn.id));
    const available = new Set(summaries.map(fn => fn.id));
    for (const statement of source.statements) {
        if (!ts.isExpressionStatement(statement) || !ts.isBinaryExpression(statement.expression) || statement.expression.operatorToken.kind !== ts.SyntaxKind.EqualsToken) continue;
        const { left, right } = statement.expression;
        if (!ts.isElementAccessExpression(left) || !ts.isIdentifier(left.expression) || left.expression.text !== '__ark_entryFunctions' ||
            !left.argumentExpression || !ts.isStringLiteral(left.argumentExpression) || !ts.isCallExpression(right) ||
            !ts.isIdentifier(right.expression) || right.expression.text !== '__ark_createClosure' || right.arguments.length !== 4 ||
            !ts.isStringLiteral(right.arguments[0]!) || right.arguments[0].text !== left.argumentExpression.text ||
            right.arguments[1]?.kind !== ts.SyntaxKind.NullKeyword || !ts.isStringLiteral(right.arguments[2]!) || right.arguments[2].text !== 'func_main_0') continue;
        if (available.has(left.argumentExpression.text)) keys.add(left.argumentExpression.text);
    }
    return keys;
}
