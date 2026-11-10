import * as ts from "typescript";
import { recoverReadableConditional } from "./readable-conditions.js";
import { transformReadableValues } from './readable-values.js';
import { simplifyReadableControl } from './readable-control.js';
import { recoverReadableFinally } from './readable-finally.js';
import { copyExpression, singleAssignment } from "./readable-ast.js";
import { temporary, unwrap, helper, declaredName, writeIdentifier, facts, stable, isReadonlyAt, statementIn, firstEvaluation, equalBranchCopies, type Bindings } from "./readable-analysis.js";
/** Source positions from replaced nodes must not dictate new line breaks. */
export function normalizeExpressionLayout(node: ts.Node): void {
    if (ts.isExpression(node)) {
        ts.setEmitFlags(node,ts.EmitFlags.SingleLine|(ts.isStringLiteral(node)||ts.isNoSubstitutionTemplateLiteral(node)?ts.EmitFlags.NoAsciiEscaping:0));
        ts.setTextRange(node, { pos: -1, end: -1 });
    }
    ts.forEachChild(node, normalizeExpressionLayout);
}
function definitelyString(node: ts.Expression): boolean {
    node = unwrap(node);
    return ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) ||
        ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken && (definitelyString(node.left) || definitelyString(node.right));
}
/** Conservative AST edits. Every alias stays in its proven block and retains evaluation order. */
export function simplifyReadableAst(body: string, parameters: readonly string[] = [], moduleBindings: readonly string[] = [], member = false): string {
    const parsed = ts.createSourceFile('body.js', `async function __body(${parameters.join(',')}) ` + body, ts.ScriptTarget.ES2022, true, ts.ScriptKind.JS);
    const fn = parsed.statements[0];
    if (!fn || !ts.isFunctionDeclaration(fn) || !fn.body || (parsed as ts.SourceFile & {
        parseDiagnostics: readonly ts.Diagnostic[];
    }).parseDiagnostics.length)
        return body;
    const root = simplifyReadableBlock(fn.body, parameters, moduleBindings, member);
    if (root === fn.body)
        return body;
    normalizeExpressionLayout(root);
    return ts.createPrinter({ newLine: ts.NewLineKind.LineFeed }).printNode(ts.EmitHint.Unspecified, root, parsed);
}
export interface ReadableOptimizationMetrics {
    rounds: number;
}
export function simplifyReadableBlock(body: ts.Block, parameters: readonly string[] = [], moduleBindings: readonly string[] = [], member = false, metrics?: ReadableOptimizationMetrics): ts.Block {
    let dynamicScope = false;
    const inspectScope = (node: ts.Node): void => {
        if (ts.isWithStatement(node) || ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "eval")
            dynamicScope = true;
        // The binding facts below intentionally handle generated simple assignments.
        // Destructuring writes and pre-super this initialization require richer facts.
        if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
            (ts.isObjectLiteralExpression(unwrap(node.left)) || ts.isArrayLiteralExpression(unwrap(node.left))) ||
            (ts.isForInStatement(node) || ts.isForOfStatement(node)) && !ts.isVariableDeclarationList(node.initializer) ||
            ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.SuperKeyword)
            dynamicScope = true;
        ts.forEachChild(node, inspectScope);
    };
    inspectScope(body);
    if (dynamicScope)
        return body;
    let root = body;
    // Copy chains have their own bounded budget; leave room for normalizations
    // after they converge rather than spending every pass on branch forwarding.
    for (let pass = 0; pass < 12; pass++) {
        // Rebuild structural facts from this revision. Factory nodes have no reliable source positions.
        if (metrics)
            metrics.rounds++;
        const control = simplifyReadableControl(root);
        root = control.body;
        const values = transformReadableValues(root, parameters);
        root = values.body;
        const bindings = values.changed ? facts(root, parameters) : values.bindings, index = bindings.index;
        const branchCopies = pass < 6 ? equalBranchCopies(root, bindings) : new Map<string, ts.Expression>();
        const branchCopyReads = new Set([...branchCopies.keys()].flatMap(name => bindings.get(name)!.reads));
        let changed = values.changed || control.changed;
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
                            if (assignment && branchCopies.has(assignment.name)) {
                                changed = true;
                                return f.createEmptyStatement();
                            }
                        }
                        if (ts.isShorthandPropertyAssignment(node) && branchCopyReads.has(node.name)) {
                            changed = true;
                            return f.createPropertyAssignment(node.name, copyExpression(branchCopies.get(node.name.text)!, context));
                        }
                        if (ts.isIdentifier(node) && branchCopyReads.has(node)) {
                            changed = true;
                            return copyExpression(branchCopies.get(node.text)!, context);
                        }
                        const updated = ts.visitEachChild(node, visit, context);
                        if (ts.isBlock(updated))
                            return f.updateBlock(updated, updated.statements.filter(statement => !ts.isEmptyStatement(statement)));
                        if (ts.isCaseClause(updated))
                            return f.updateCaseClause(updated, updated.expression, updated.statements.filter(statement => !ts.isEmptyStatement(statement)));
                        if (ts.isDefaultClause(updated))
                            return f.updateDefaultClause(updated, updated.statements.filter(statement => !ts.isEmptyStatement(statement)));
                        return updated;
                    }
                    if (ts.isReturnStatement(node) && node.expression && ts.isVoidExpression(unwrap(node.expression)) &&
                        ts.isNumericLiteral((unwrap(node.expression) as ts.VoidExpression).expression)) {
                        changed = true;
                        return f.createReturnStatement();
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
                            const declared = declaration && index.parent(declaration), list = declared && index.parent(declared);
                            if (binding && !binding.nested && binding.reads.length === 0 && binding.declarations.length === 1 && declaration && declared && list &&
                                ts.isVariableDeclaration(declared) && (list.flags & ts.NodeFlags.Let) && index.before(declaration, node) && binding.writes.every(write => {
                                const parent = index.parent(write);
                                return ts.isBinaryExpression(write) && parent !== undefined && ts.isExpressionStatement(parent);
                            })) {
                                const scope = index.blockOf(declaration);
                                if (scope && statementIn(node, scope, bindings)) {
                                    changed = true;
                                    return stable(assignment.value, node, bindings) && unwrap(assignment.value).kind !== ts.SyntaxKind.ThisKeyword ? f.createEmptyStatement() : f.createExpressionStatement(assignment.value);
                                }
                            }
                        }
                    }
                    if (ts.isIfStatement(node)) {
                        const next = recoverReadableConditional(node, bindings, context);
                        if (next) {
                            changed = true;
                            return Array.isArray(next) ? next.map(statement => ts.visitNode(statement, visit) as ts.Statement) : ts.visitEachChild(next as ts.Statement, visit, context);
                        }
                    }
                    if (ts.isExpressionStatement(node) && helper(unwrap(node.expression), '__ark_definedLexical', bindings)) {
                        const call = unwrap(node.expression) as ts.CallExpression, arg = call.arguments[0];
                        if (arg && knownModuleValue(arg, node) && ts.isIdentifier(unwrap(arg)) && isReadonlyAt((unwrap(arg) as ts.Identifier).text, node, bindings)) {
                            changed = true;
                            return undefined;
                        }
                    }
                    if (ts.isCallExpression(node)) {
                        if (helper(node, '__ark_definedLexical', bindings) && node.arguments[0] && knownModuleValue(node.arguments[0], node)) {
                            changed = true;
                            return ts.visitNode(node.arguments[0], visit);
                        }
                        if (helper(node, '__ark_construct', bindings) && node.arguments.length === 2 && node.arguments[0] && ts.isArrayLiteralExpression(unwrap(node.arguments[1]!))) {
                            const args = unwrap(node.arguments[1]!) as ts.ArrayLiteralExpression;
                            if (!args.elements.some(element => ts.isSpreadElement(element) || ts.isOmittedExpression(element))) {
                                changed = true;
                                return ts.visitEachChild(f.createNewExpression(node.arguments[0], undefined, args.elements), visit, context);
                            }
                        }
                        if (helper(node, '__ark_call', bindings) && node.arguments.length === 3) {
                            const callee = unwrap(node.arguments[0]!), receiver = unwrap(node.arguments[1]!), args = unwrap(node.arguments[2]!);
                            if (member && helper(callee, '__ark_superGet', bindings) && callee.arguments.length === 3 &&
                                callee.arguments[0] && ts.isIdentifier(callee.arguments[0]) &&
                                callee.arguments[1]?.kind === ts.SyntaxKind.ThisKeyword && receiver.kind === ts.SyntaxKind.ThisKeyword &&
                                callee.arguments[2] && ts.isStringLiteral(callee.arguments[2]) && ts.isArrayLiteralExpression(args) &&
                                !args.elements.some(element => ts.isSpreadElement(element) || ts.isOmittedExpression(element))) {
                                const name = callee.arguments[2].text;
                                const target = /^[$A-Z_a-z][$\w]*$/.test(name) ? f.createPropertyAccessExpression(f.createSuper(), name) :
                                    f.createElementAccessExpression(f.createSuper(), callee.arguments[2]);
                                changed = true;
                                return ts.visitEachChild(f.createCallExpression(target, undefined, args.elements), visit, context);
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
                        if (statements.length !== node.statements.length)
                            changed = true;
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
                            if (binding.reads.some(read => { const use = statementIn(read, node, bindings); return !use || statements.indexOf(use) <= i; }))
                                continue;
                            // Do not combine a one-use effectful producer with a many-use alias
                            // in this pass: resolving both would duplicate the producer at every use.
                            let dependsOnSelected = false;
                            const checkDependency = (node: ts.Node): void => {
                                if (ts.isIdentifier(node) && replacements.has(node.text))
                                    dependsOnSelected = true;
                                ts.forEachChild(node, checkDependency);
                            };
                            checkDependency(value);
                            if (dependsOnSelected)
                                continue;
                            let allowed = stable(value, statement, bindings);
                            if (!allowed && binding.reads.length === 1) {
                                const next = statements[i + 1], use = binding.reads[0]!;
                                if (next && statementIn(use, node, bindings) === next) {
                                    const returned = ts.isReturnStatement(next) || ts.isThrowStatement(next) ? next.expression : undefined;
                                    const assignment = singleAssignment(next);
                                    const decl = ts.isVariableStatement(next) && next.declarationList.declarations.length === 1 ? next.declarationList.declarations[0] : undefined;
                                    allowed = returned === use || assignment?.value === use && temporary(assignment.name) || decl?.initializer === use;
                                    const expression = returned ?? (ts.isIfStatement(next) || ts.isSwitchStatement(next) ? next.expression :
                                        ts.isExpressionStatement(next) ? next.expression : assignment?.value ?? decl?.initializer);
                                    if (expression && firstEvaluation(expression, use, value, statement, bindings))
                                        allowed = true;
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
                                return f.createPropertyAssignment(child.name, replace(copyExpression(replacements.get(child.name.text)!, context), active) as ts.Expression);
                            if (ts.isIdentifier(child) && !declaredName(child, index) && !writeIdentifier(child, index) && replacements.has(child.text) && !active.has(child.text))
                                return replace(copyExpression(replacements.get(child.text)!, context), new Set([...active, child.text]));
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
    const output = cleanup.transformed[0]!;
    cleanup.dispose();
    return recoverReadableFinally(output, parameters);
}
