import { retainRewriteOrigins } from './readable-origins.js';
import * as ts from 'typescript';
import { LexicalBindings, isReferenceIdentifier, type LexicalBinding } from './readable-ast.js';
import { simplifyReadableControl } from './readable-control.js';

/** Translate constructor invocations while retaining the ABI receiver cell.
 * A closure may observe that cell before super returns; native this cannot
 * represent that state. Fixed argument calls do not invoke an array iterator. */
export function recoverDerivedSuperCalls(body: ts.Block, parameters: readonly ts.ParameterDeclaration[], self: ts.Expression): ts.Block {
    const wrapper = ts.factory.createFunctionDeclaration(undefined, undefined, '__constructor', undefined, parameters, undefined, body);
    const bindings = new LexicalBindings(wrapper);
    const result = ts.transform(body, [context => {
        const visit: ts.Visitor = node => {
            if (ts.isFunctionLike(node) || ts.isClassLike(node)) return node;
            if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && !bindings.reference(node.expression) &&
                ['__ark_superCall', '__ark_superSpread'].includes(node.expression.text) && node.arguments.length === 3 &&
                ts.isIdentifier(self) && ts.isIdentifier(node.arguments[0]!) && node.arguments[0]!.text === self.text &&
                !bindings.reference(node.arguments[0] as ts.Identifier) && ts.isMetaProperty(node.arguments[1]!) &&
                node.arguments[1].keywordToken === ts.SyntaxKind.NewKeyword) {
                const args = node.arguments[2]!;
                if (node.expression.text === '__ark_superSpread' || ts.isArrayLiteralExpression(args) &&
                    !args.elements.some(element => ts.isOmittedExpression(element) || ts.isSpreadElement(element))) {
                    const argumentsList = node.expression.text === '__ark_superSpread' ? [context.factory.createSpreadElement(args)] :
                        [...(args as ts.ArrayLiteralExpression).elements] as ts.Expression[];
                    return retainRewriteOrigins(node, context.factory.createCallExpression(context.factory.createSuper(), undefined, argumentsList));
                }
            }
            return ts.visitEachChild(node, visit, context);
        };
        return root => ts.visitNode(root, visit) as ts.Block;
    }]);
    const output = result.transformed[0]!; result.dispose(); return output;
}

/** Recover native rest parameter syntax (`...rest`) from ABI `slice.call(arguments)` + `__ark_restArgs`. */
export function recoverRestParameters(body: ts.Block, parameters: readonly ts.ParameterDeclaration[]): {
    body: ts.Block;
    parameters: readonly ts.ParameterDeclaration[];
} {
    if (parameters.some(parameter => !ts.isIdentifier(parameter.name) || parameter.initializer || parameter.dotDotDotToken))
        return { body, parameters };
    const f = ts.factory;
    const wrapper = f.createFunctionDeclaration(undefined, undefined, '__rest', undefined, parameters, undefined, body);
    const bindings = new LexicalBindings(wrapper), index = bindings.index;
    const helper = (node: ts.Node, name: string): node is ts.CallExpression => ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) && node.expression.text === name && !bindings.reference(node.expression);
    const isArgumentsSlice = (node: ts.Expression): boolean => {
        if (!ts.isCallExpression(node) || node.questionDotToken || node.arguments.length !== 1) return false;
        const source = node.arguments[0]!;
        if (!ts.isIdentifier(source) || source.text !== 'arguments' || bindings.reference(source)) return false;
        let callee: ts.Expression = node.expression;
        for (const prop of ['call', 'slice', 'prototype']) {
            if (!ts.isPropertyAccessExpression(callee) || callee.questionDotToken || callee.name.text !== prop) return false;
            callee = callee.expression;
        }
        return ts.isIdentifier(callee) && callee.text === 'Array' && !bindings.reference(callee);
    };
    let sliceName: string | undefined, sliceStmt: ts.Statement | undefined;
    let restCall: ts.CallExpression | undefined, restStart = -1, declared: ts.Identifier[] = [];
    for (const stmt of body.statements) {
        if (!ts.isVariableStatement(stmt) || stmt.declarationList.declarations.length !== 1) continue;
        const decl = stmt.declarationList.declarations[0]!;
        if (ts.isIdentifier(decl.name) && decl.initializer && isArgumentsSlice(decl.initializer)) {
            sliceName = decl.name.text; sliceStmt = stmt; break;
        }
    }
    if (!sliceName || !sliceStmt) return { body, parameters };
    const scan = (node: ts.Node): void => {
        if (ts.isFunctionLike(node) || ts.isClassLike(node)) return;
        if (!restCall && helper(node, '__ark_restArgs') && node.arguments.length === 3 &&
            ts.isIdentifier(node.arguments[0]!) && node.arguments[0].text === sliceName &&
            ts.isNumericLiteral(node.arguments[1]!) && ts.isArrayLiteralExpression(node.arguments[2]!)) {
            const start = Number(node.arguments[1].text);
            const items = node.arguments[2].elements;
            if (Number.isInteger(start) && start >= 0 && start <= parameters.length &&
                items.every(ts.isIdentifier)) {
                restCall = node; restStart = start; declared = [...items] as ts.Identifier[];
            }
        }
        ts.forEachChild(node, scan);
    };
    scan(body);
    if (!restCall || restStart + declared.length !== parameters.length) return { body, parameters };
    // Ensure sliceName is only read by restCall, and trailing declared parameters are only read inside restCall.
    const sliceBinding = bindings.declaration((sliceStmt as ts.VariableStatement).declarationList.declarations[0]!.name as ts.Identifier);
    const trailingParamBindings = new Map<LexicalBinding, number>();
    for (let i = restStart; i < parameters.length; i++) {
        const paramName = parameters[i]!.name as ts.Identifier;
        const paramBinding = bindings.declaration(paramName);
        if (!paramBinding) return { body, parameters };
        trailingParamBindings.set(paramBinding, i - restStart);
    }
    let safe = true;
    const verify = (node: ts.Node): void => {
        if (ts.isIdentifier(node)) {
            const b = bindings.reference(node);
            if (b && b === sliceBinding && node !== restCall!.arguments[0]) safe = false;
            if (b && trailingParamBindings.has(b)) {
                const idx = trailingParamBindings.get(b)!;
                if (node !== declared[idx]) safe = false;
            }
            const p = index.parent(node);
            if (p && ts.isBinaryExpression(p) && p.left === node &&
                p.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && p.operatorToken.kind <= ts.SyntaxKind.LastAssignment) {
                const targetB = bindings.reference(node);
                if (targetB && (targetB === sliceBinding || trailingParamBindings.has(targetB))) safe = false;
            }
        }
        ts.forEachChild(node, verify);
    };
    verify(body);
    if (!safe) return { body, parameters };
    const usedNames = new Set<string>(parameters.slice(0, restStart).map(p => (p.name as ts.Identifier).text));
    const collectUsed = (node: ts.Node): void => { if (ts.isIdentifier(node)) usedNames.add(node.text); ts.forEachChild(node, collectUsed); };
    collectUsed(body);
    let restName = declared[0]?.text ?? 'args';
    if (!declared[0] && usedNames.has(restName)) {
        let suffix = 2;
        while (usedNames.has(`args_${suffix}`)) suffix++;
        restName = `args_${suffix}`;
    }
    const restParam = f.createParameterDeclaration(undefined, f.createToken(ts.SyntaxKind.DotDotDotToken), restName);
    const nextParams = [...parameters.slice(0, restStart), restParam];
    const transformed = ts.transform(body, [context => {
        const visit: ts.Visitor = node => retainRewriteOrigins(node, rewrite(node));
        const rewrite: ts.Visitor = node => {
            if (node === sliceStmt) return f.createEmptyStatement();
            if (node === restCall) return f.createIdentifier(restName);
            return ts.visitEachChild(node, visit, context);
        };
        return root => ts.visitNode(root, visit) as ts.Block;
    }]);
    const nextBody = transformed.transformed[0]!;
    transformed.dispose();
    return {
        parameters: nextParams,
        body: f.updateBlock(nextBody, nextBody.statements.filter(stmt => !ts.isEmptyStatement(stmt))),
    };
}

/** Recover a single, unconditional native super call only when the emitted class has an
 * evidenced superclass. Do not infer argument names, change formal arity or merge repeated
 * super calls. The native constructor preserves new.target and a parent's replacement object. */
export function recoverReadableConstructor(body: ts.Block, parameters: readonly ts.ParameterDeclaration[], self: ts.Expression): ts.Block {
    const direct = recoverDirectReadableConstructor(body, parameters, self);
    if (direct !== body) return direct;
    return recoverCapturedThisConstructor(body, parameters, self);
}

function recoverDirectReadableConstructor(body: ts.Block, parameters: readonly ts.ParameterDeclaration[], self: ts.Expression): ts.Block {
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
    let argumentList: ts.Expression | undefined = call.arguments[2]!;
    let directArguments: readonly ts.Expression[] | undefined;
    let snapshotStatement: ts.Statement | undefined;
    let derivedThisStatement: ts.Statement | undefined;
    let derivedThisBinding: LexicalBinding | undefined;
    if (helper(call, '__ark_superCall')) {
        if (ts.isArrayLiteralExpression(argumentList)) {
            if (argumentList.elements.some(element => ts.isOmittedExpression(element) || ts.isSpreadElement(element))) return body;
            directArguments = [...argumentList.elements];
            argumentList = undefined;
        } else {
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
            if (!ts.isIdentifier(callee) || callee.text !== 'Array' || bindings.reference(callee) || copy.questionDotToken) return body;
            const escapes = (node: ts.Node): boolean => (ts.isIdentifier(node) && node !== argumentList && bindings.reference(node) === snapshot) ||
                !!ts.forEachChild(node, escapes);
            if (escapes(body)) return body;
            argumentList = source;
        }
    } else if (ts.isArrayLiteralExpression(argumentList) &&
        !argumentList.elements.some(element => ts.isOmittedExpression(element) || ts.isSpreadElement(element))) {
        directArguments = [...argumentList.elements];
        argumentList = undefined;
    }
    const guard = statements[at + 1]!;
    if (!ts.isExpressionStatement(guard) || !helper(guard.expression, '__ark_superCorrectCall') || guard.expression.arguments.length !== 2 ||
        !ts.isNumericLiteral(guard.expression.arguments[1]!) || guard.expression.arguments[1].text !== '1') return body;
    const guardThis = guard.expression.arguments[0]!;
    if (guardThis.kind !== ts.SyntaxKind.ThisKeyword) {
        if (!ts.isIdentifier(guardThis) || guardThis.text !== '__ark_thisValue') return body;
        derivedThisBinding = bindings.reference(guardThis) ?? undefined;
        if (derivedThisBinding?.declarations.length !== 1) return body;
        const decl = index.parent(derivedThisBinding.declarations[0]!);
        const list = decl && index.parent(decl);
        derivedThisStatement = list && index.parent(list) as ts.Statement | undefined;
        if (!decl || !ts.isVariableDeclaration(decl) || !decl.initializer ||
            !(ts.isVoidExpression(decl.initializer) && ts.isNumericLiteral(decl.initializer.expression)) ||
            !list || !ts.isVariableDeclarationList(list) || list.declarations.length !== 1 ||
            !derivedThisStatement || !statements.slice(0, at).includes(derivedThisStatement)) return body;
    }
    if (helper(call, '__ark_superCall') && argumentList) {
        if (statements.slice(0, at).some(statement => statement !== snapshotStatement && statement !== derivedThisStatement &&
            !ts.isEmptyStatement(statement) && (!ts.isVariableStatement(statement) ||
            statement.declarationList.declarations.some(item => item.initializer)))) return body;
    }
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
        if (!after && node.kind === ts.SyntaxKind.ThisKeyword && node !== guardThis) unsafe = true;
        if (derivedThisBinding && ts.isIdentifier(node) && isReferenceIdentifier(node, index.parent(node)) &&
            bindings.reference(node) === derivedThisBinding && node !== guardThis) unsafe = true;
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
            if (node === snapshotStatement || node === derivedThisStatement) return f.createEmptyStatement();
            if (node === statements[at]) return f.createExpressionStatement(f.createCallExpression(f.createSuper(), undefined,
                directArguments ?? [f.createSpreadElement(argumentList!)]));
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

/** Recover a derived constructor whose `this` is stored in a lexical capture cell
 * (e.g. `let capture0; capture0 = __ark_thisValue; tmp = __ark_superCall(...); tmp0 = capture0; __ark_superCorrectCall(tmp0, 1); capture0 = tmp;`).
 * Only succeeds when `capture0` is never observed before `super(...)` completes and
 * never reassigned afterward. Preserves `const capture0 = this;` if any nested
 * non-arrow function reads `capture0`. */
function recoverCapturedThisConstructor(body: ts.Block, parameters: readonly ts.ParameterDeclaration[], self: ts.Expression): ts.Block {
    const f = ts.factory, wrapper = f.createFunctionDeclaration(undefined, undefined, '__constructor', undefined, parameters, undefined, body);
    const bindings = new LexicalBindings(wrapper), index = bindings.index;
    const helper = (node: ts.Node, name: string): node is ts.CallExpression => ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) && node.expression.text === name && !bindings.reference(node.expression);
    const sameSelf = (node: ts.Expression) => ts.isIdentifier(self) && ts.isIdentifier(node) && self.text === node.text && !bindings.reference(node);
    const statements = [...body.statements];
    const isAssignStmt = (stmt: ts.Statement | undefined): { left: ts.Identifier; right: ts.Expression } | undefined => {
        if (!stmt || !ts.isExpressionStatement(stmt) || !ts.isBinaryExpression(stmt.expression) ||
            stmt.expression.operatorToken.kind !== ts.SyntaxKind.EqualsToken || !ts.isIdentifier(stmt.expression.left)) return;
        return { left: stmt.expression.left, right: stmt.expression.right };
    };
    const isSingleVarStmt = (stmt: ts.Statement | undefined): { name: ts.Identifier; init: ts.Expression | undefined; isConst: boolean } | undefined => {
        if (!stmt || !ts.isVariableStatement(stmt) || stmt.declarationList.declarations.length !== 1) return;
        const decl = stmt.declarationList.declarations[0]!;
        if (!ts.isIdentifier(decl.name)) return;
        return { name: decl.name, init: decl.initializer, isConst: !!(stmt.declarationList.flags & ts.NodeFlags.Const) };
    };
    // 1. Find the unique __ark_superCall / __ark_superSpread statement.
    let call: ts.CallExpression | undefined, callTarget: ts.Identifier | undefined, at = -1;
    for (let i = 0; i < statements.length; i++) {
        const v = isSingleVarStmt(statements[i]), a = isAssignStmt(statements[i]);
        const value = v?.init ?? a?.right, name = v?.name ?? a?.left;
        if (value && (helper(value, '__ark_superSpread') || helper(value, '__ark_superCall')) && value.arguments.length === 3 &&
            sameSelf(value.arguments[0]!) && ts.isMetaProperty(value.arguments[1]!) &&
            value.arguments[1].keywordToken === ts.SyntaxKind.NewKeyword && value.arguments[1].name.text === 'target') {
            if (call) return body;
            call = value; callTarget = name; at = i;
        }
    }
    if (!call || !callTarget || at + 2 >= statements.length) return body;
    // 2. Resolve arguments for super(...).
    let argumentList: ts.Expression | undefined = call.arguments[2]!;
    let directArguments: readonly ts.Expression[] | undefined;
    let snapshotStatement: ts.Statement | undefined;
    if (helper(call, '__ark_superCall')) {
        if (ts.isArrayLiteralExpression(argumentList)) {
            if (argumentList.elements.some(e => ts.isOmittedExpression(e) || ts.isSpreadElement(e))) return body;
            directArguments = [...argumentList.elements];
            argumentList = undefined;
        } else {
            if (!ts.isIdentifier(argumentList) || argumentList.text !== '__ark_args' ||
                parameters.some(p => !ts.isIdentifier(p.name) || p.initializer || p.dotDotDotToken)) return body;
            const snapshot = bindings.reference(argumentList);
            if (snapshot?.declarations.length !== 1) return body;
            const decl = index.parent(snapshot.declarations[0]!);
            const list = decl && index.parent(decl);
            snapshotStatement = list && index.parent(list) as ts.Statement | undefined;
            if (!decl || !ts.isVariableDeclaration(decl) || !decl.initializer || !ts.isCallExpression(decl.initializer) ||
                !list || !ts.isVariableDeclarationList(list) || !(list.flags & ts.NodeFlags.Const) || list.declarations.length !== 1 ||
                !snapshotStatement || !statements.slice(0, at).includes(snapshotStatement)) return body;
            const copy = decl.initializer, source = copy.arguments[0];
            if (copy.arguments.length !== 1 || !source || !ts.isIdentifier(source) || source.text !== 'arguments' || bindings.reference(source)) return body;
            let callee: ts.Expression = copy.expression;
            for (const prop of ['call', 'slice', 'prototype']) {
                if (!ts.isPropertyAccessExpression(callee) || callee.questionDotToken || callee.name.text !== prop) return body;
                callee = callee.expression;
            }
            if (!ts.isIdentifier(callee) || callee.text !== 'Array' || bindings.reference(callee) || copy.questionDotToken) return body;
            const escapes = (n: ts.Node): boolean => (ts.isIdentifier(n) && n !== argumentList && bindings.reference(n) === snapshot) || !!ts.forEachChild(n, escapes);
            if (escapes(body)) return body;
            argumentList = source;
        }
    } else if (ts.isArrayLiteralExpression(argumentList) && !argumentList.elements.some(e => ts.isOmittedExpression(e) || ts.isSpreadElement(e))) {
        directArguments = [...argumentList.elements];
        argumentList = undefined;
    }
    // 3. Match guard + capture assignment right after superCall:
    //    either [__ark_superCorrectCall(capture0, 1); capture0 = tmp9;]
    //    or     [const tmp0 = capture0; __ark_superCorrectCall(tmp0, 1); capture0 = tmp9;]
    let guardAliasStmt: ts.Statement | undefined, guardAliasBinding: LexicalBinding | undefined;
    let guardStmt: ts.Statement, storeStmt: ts.Statement, captureBinding: LexicalBinding | undefined, afterStoreIdx: number;
    const next0 = statements[at + 1]!, next1 = statements[at + 2]!, next2 = statements[at + 3];
    const alias0 = isSingleVarStmt(next0);
    if (alias0?.init && ts.isIdentifier(alias0.init) && next2 &&
        ts.isExpressionStatement(next1) && helper(next1.expression, '__ark_superCorrectCall') &&
        next1.expression.arguments.length === 2 && ts.isIdentifier(next1.expression.arguments[0]!) &&
        bindings.reference(next1.expression.arguments[0] as ts.Identifier) === bindings.declaration(alias0.name) &&
        ts.isNumericLiteral(next1.expression.arguments[1]!) && next1.expression.arguments[1].text === '1') {
        guardAliasStmt = next0;
        guardAliasBinding = bindings.declaration(alias0.name);
        captureBinding = bindings.reference(alias0.init);
        guardStmt = next1;
        storeStmt = next2;
        afterStoreIdx = at + 4;
    } else if (ts.isExpressionStatement(next0) && helper(next0.expression, '__ark_superCorrectCall') &&
        next0.expression.arguments.length === 2 && ts.isIdentifier(next0.expression.arguments[0]!) &&
        ts.isNumericLiteral(next0.expression.arguments[1]!) && next0.expression.arguments[1].text === '1') {
        captureBinding = bindings.reference(next0.expression.arguments[0] as ts.Identifier);
        guardStmt = next0;
        storeStmt = next1;
        afterStoreIdx = at + 3;
    } else {
        return body;
    }
    const storeAssign = isAssignStmt(storeStmt);
    const callTargetBinding = bindings.reference(callTarget) ?? bindings.declaration(callTarget);
    if (!captureBinding || captureBinding.declarations.length !== 1 || !callTargetBinding ||
        !storeAssign || bindings.reference(storeAssign.left) !== captureBinding ||
        !ts.isIdentifier(storeAssign.right) || bindings.reference(storeAssign.right) !== callTargetBinding) return body;
    // 4. Find `var __ark_thisValue = void 0;` and `capture0 = __ark_thisValue;` before `at`.
    let derivedThisStmt: ts.Statement | undefined, derivedThisBinding: LexicalBinding | undefined;
    let initCaptureStmt: ts.Statement | undefined, captureDeclStmt: ts.Statement | undefined;
    const captureDeclNode = index.parent(captureBinding.declarations[0]!);
    const captureDeclList = captureDeclNode && index.parent(captureDeclNode);
    captureDeclStmt = captureDeclList && index.parent(captureDeclList) as ts.Statement | undefined;
    if (!captureDeclNode || !ts.isVariableDeclaration(captureDeclNode) || captureDeclNode.initializer ||
        !captureDeclList || !ts.isVariableDeclarationList(captureDeclList) || captureDeclList.declarations.length !== 1 ||
        !captureDeclStmt || !statements.slice(0, at).includes(captureDeclStmt)) return body;
    const unusedArgStmts = new Set<ts.Statement>();
    for (const stmt of statements.slice(0, at)) {
        if (stmt === snapshotStatement || stmt === captureDeclStmt || ts.isEmptyStatement(stmt)) continue;
        const v = isSingleVarStmt(stmt);
        if (v && v.name.text === '__ark_thisValue' && v.init && ts.isVoidExpression(v.init) && ts.isNumericLiteral(v.init.expression)) {
            derivedThisStmt = stmt; derivedThisBinding = bindings.declaration(v.name); continue;
        }
        const a = isAssignStmt(stmt);
        if (a && bindings.reference(a.left) === captureBinding && ts.isIdentifier(a.right) && a.right.text === '__ark_thisValue') {
            initCaptureStmt = stmt; continue;
        }
        // Allow unused `let argN = arguments[N];` materializations before super(...).
        if (v && v.init && ts.isElementAccessExpression(v.init) && ts.isIdentifier(v.init.expression) &&
            v.init.expression.text === 'arguments' && !bindings.reference(v.init.expression) && ts.isNumericLiteral(v.init.argumentExpression)) {
            const b = bindings.declaration(v.name);
            let used = false;
            const checkUse = (n: ts.Node): void => {
                if (ts.isIdentifier(n) && isReferenceIdentifier(n, index.parent(n)) && bindings.reference(n) === b) used = true;
                ts.forEachChild(n, checkUse);
            };
            checkUse(body);
            if (!used) { unusedArgStmts.add(stmt); continue; }
        }
        return body;
    }
    if (!derivedThisStmt || !derivedThisBinding || !initCaptureStmt) return body;
    // 5. Verify safety: no pre-super reads of capture0, no rewrites of capture0 after storeStmt,
    //    no extra uses of callTarget or guardAlias or derivedThisBinding, only 1 super call.
    let unsafe = false, supers = 0, nestedNonArrowReadsCapture = false;
    const checkedThisAliases = new Map<LexicalBinding, { declStmt: ts.Statement; guardStmt: ts.Statement }>();
    const afterStmts = statements.slice(afterStoreIdx);
    for (let i = 0; i < afterStmts.length - 1; i++) {
        const v = isSingleVarStmt(afterStmts[i]);
        const g = afterStmts[i + 1]!;
        if (v?.isConst && v.init && ts.isIdentifier(v.init) && bindings.reference(v.init) === captureBinding &&
            ts.isExpressionStatement(g) && helper(g.expression, '__ark_superCorrectCall') &&
            g.expression.arguments.length === 2 && ts.isIdentifier(g.expression.arguments[0]!) &&
            bindings.reference(g.expression.arguments[0] as ts.Identifier) === bindings.declaration(v.name) &&
            ts.isNumericLiteral(g.expression.arguments[1]!) && g.expression.arguments[1].text === '0') {
            const b = bindings.declaration(v.name)!;
            checkedThisAliases.set(b, { declStmt: afterStmts[i]!, guardStmt: g });
        }
    }
    const isCaptureWrite = (n: ts.Node): boolean =>
        ts.isBinaryExpression(n) && n.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
        n.operatorToken.kind <= ts.SyntaxKind.LastAssignment && ts.isIdentifier(n.left) &&
        bindings.reference(n.left) === captureBinding;
    const inspect = (node: ts.Node, stmtIdx: number, inFn: boolean, inNonArrow: boolean): void => {
        if (ts.isWithStatement(node) || helper(node, 'eval')) unsafe = true;
        if (helper(node, '__ark_superSpread') || helper(node, '__ark_superCall') ||
            ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.SuperKeyword) supers++;
        if (isCaptureWrite(node) && statements[stmtIdx] !== initCaptureStmt && statements[stmtIdx] !== storeStmt) unsafe = true;
        if (ts.isIdentifier(node) && isReferenceIdentifier(node, index.parent(node))) {
            const b = bindings.reference(node);
            if (b === derivedThisBinding && statements[stmtIdx] !== initCaptureStmt) unsafe = true;
            if (b === callTargetBinding && statements[stmtIdx] !== storeStmt) unsafe = true;
            if (guardAliasBinding && b === guardAliasBinding && statements[stmtIdx] !== guardStmt) unsafe = true;
            if (b === captureBinding) {
                if (stmtIdx < afterStoreIdx && statements[stmtIdx] !== initCaptureStmt &&
                    statements[stmtIdx] !== guardAliasStmt && statements[stmtIdx] !== guardStmt && statements[stmtIdx] !== storeStmt) unsafe = true;
                if (inNonArrow) nestedNonArrowReadsCapture = true;
            }
            if (b && checkedThisAliases.has(b) && inFn) unsafe = true;
        }
        const nextFn = inFn || ts.isFunctionLike(node) || ts.isClassLike(node);
        const nextNonArrow = inNonArrow || (ts.isFunctionLike(node) && !ts.isArrowFunction(node)) || ts.isClassLike(node);
        ts.forEachChild(node, child => inspect(child, stmtIdx, nextFn, nextNonArrow));
    };
    statements.forEach((stmt, i) => inspect(stmt, i, false, false));
    if (unsafe || supers !== 1) return body;
    // 6. Rewrite: emit `super(...)`, optionally `const capture0 = this;` if read by non-arrow nested functions,
    //    remove all checked alias declarations & `__ark_superCorrectCall(..., 0)` guards, replace alias/capture reads with `this`.
    const removedStmts = new Set<ts.Statement>([
        derivedThisStmt, initCaptureStmt, captureDeclStmt, guardStmt, storeStmt,
        ...(snapshotStatement ? [snapshotStatement] : []),
        ...(guardAliasStmt ? [guardAliasStmt] : []),
        ...unusedArgStmts,
        ...[...checkedThisAliases.values()].flatMap(x => [x.declStmt, x.guardStmt]),
    ]);
    const captureName = captureBinding.name;
    const transformed = ts.transform(body, [context => {
        const visit = (node: ts.Node, inNonArrow: boolean): ts.VisitResult<ts.Node | undefined> => {
            if (ts.isStatement(node) && removedStmts.has(node)) return f.createEmptyStatement();
            if (node === statements[at]) {
                const superStmt = f.createExpressionStatement(f.createCallExpression(f.createSuper(), undefined,
                    directArguments ?? [f.createSpreadElement(argumentList!)]));
                if (nestedNonArrowReadsCapture) {
                    const bindCapture = f.createVariableStatement(undefined, f.createVariableDeclarationList([
                        f.createVariableDeclaration(captureName, undefined, undefined, f.createThis())], ts.NodeFlags.Const));
                    return [superStmt, bindCapture];
                }
                return superStmt;
            }
            if (ts.isExpressionStatement(node) && helper(node.expression, '__ark_superCorrectCall') &&
                node.expression.arguments.length === 2 && ts.isIdentifier(node.expression.arguments[0]!) &&
                bindings.reference(node.expression.arguments[0] as ts.Identifier) === captureBinding &&
                ts.isNumericLiteral(node.expression.arguments[1]!) && node.expression.arguments[1].text === '0') {
                return f.createEmptyStatement();
            }
            if (ts.isIdentifier(node) && isReferenceIdentifier(node, index.parent(node))) {
                const b = bindings.reference(node);
                if (b && checkedThisAliases.has(b)) {
                    const p = index.parent(node);
                    return p && ts.isShorthandPropertyAssignment(p) ? node : f.createThis();
                }
                if (b === captureBinding && !inNonArrow) {
                    const p = index.parent(node);
                    return p && ts.isShorthandPropertyAssignment(p) ? node : f.createThis();
                }
            }
            const nextNonArrow = inNonArrow || (ts.isFunctionLike(node) && !ts.isArrowFunction(node)) || ts.isClassLike(node);
            return retainRewriteOrigins(node, ts.visitEachChild(node, child => visit(child, nextNonArrow), context));
        };
        return root => ts.visitNode(root, n => visit(n, false)) as ts.Block;
    }]);
    const result = transformed.transformed[0]!; transformed.dispose();
    const output = result.statements.filter(s => !ts.isEmptyStatement(s));
    if (output.at(-1) && ts.isReturnStatement(output.at(-1)!) && (output.at(-1) as ts.ReturnStatement).expression?.kind === ts.SyntaxKind.ThisKeyword) output.pop();
    return simplifyReadableControl(f.updateBlock(result, output)).body;
}
