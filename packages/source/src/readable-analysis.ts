import * as ts from "typescript";
import { AstIndex, LexicalBindings, isReferenceIdentifier, type LexicalBinding } from "./readable-ast.js";
import { readableNodeSemanticFacts, type ReadableBindingIdentity, type ReadableNodeOrigins } from "./readable-origins.js";
export const temporary = (name: string) => /^(?:tmp|phi)\d+$/.test(name);
export const unwrap = (expression: ts.Expression): ts.Expression => ts.isParenthesizedExpression(expression) ? unwrap(expression.expression) : expression;
export const helper = (node: ts.Node, name: string, bindings?: Bindings): node is ts.CallExpression => ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === name &&
    !bindings?.at(name, node.expression)?.bound;
export const declaredName = (node: ts.Identifier, index: AstIndex) => {
    const p = index.parent(node);
    if (!p)
        return false;
    return (ts.isVariableDeclaration(p) || ts.isParameter(p) || ts.isBindingElement(p)) && p.name === node ||
        (ts.isFunctionDeclaration(p) || ts.isFunctionExpression(p) || ts.isClassDeclaration(p)) && p.name === node ||
        ts.isPropertyAccessExpression(p) && p.name === node ||
        (ts.isLabeledStatement(p) || ts.isBreakStatement(p) || ts.isContinueStatement(p)) && p.label === node ||
        (ts.isPropertyAssignment(p) || ts.isMethodDeclaration(p)) && p.name === node;
};
export const writeIdentifier = (node: ts.Identifier, index: AstIndex) => {
    const p = index.parent(node);
    if (!p)
        return false;
    return ts.isBinaryExpression(p) && p.left === node && p.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && p.operatorToken.kind <= ts.SyntaxKind.LastAssignment ||
        (ts.isPrefixUnaryExpression(p) || ts.isPostfixUnaryExpression(p)) && p.operand === node &&
            (p.operator === ts.SyntaxKind.PlusPlusToken || p.operator === ts.SyntaxKind.MinusMinusToken);
};
export interface Binding {
    opaqueWrites?: boolean;
    declarations: ts.Identifier[];
    writes: ts.Node[];
    reads: ts.Identifier[];
    parameter: boolean;
    nested: boolean;
    bound: boolean;
}
export type Bindings = Map<string, Binding> & {
    readonly index: AstIndex;
    readonly byId: ReadonlyMap<string, Binding>;
    at(name: string, node: ts.Node): Binding | undefined;
    key(name: string, node: ts.Node): string;
    hasSuperCall: boolean;
};
export function facts(root: ts.Block, parameters: readonly string[]): Bindings {
    const holder = ts.factory.createFunctionDeclaration(undefined, undefined, '__body', undefined,
        parameters.map(name => ts.factory.createParameterDeclaration(undefined, undefined, name)), undefined, root);
    const lexical = new LexicalBindings(holder), index = lexical.index;
    const byId = new Map<string, Binding>(), names = new Map<string, Set<string>>();
    const key = (name: string, node: ts.Node) => {
        const identity = ts.isIdentifier(node) && node.text === name ?
            lexical.declaration(node) ?? lexical.reference(node) ?? lexical.resolve(name, node) : lexical.resolve(name, node);
        return identity ? `binding:${identity.id}` : `external:${name}`;
    };
    const result: Bindings = Object.assign(new Map<string, Binding>(), { index, byId, key, hasSuperCall:false,
        at: (name: string, node: ts.Node) => byId.get(key(name, node)) });
    const get = (name: string, node: ts.Node, identity?: LexicalBinding): Binding => {
        const id = key(name, node), group = names.get(name) ?? new Set<string>();
        group.add(id); names.set(name, group);
        let binding = byId.get(id);
        if (!binding) {
            binding = { declarations: [], writes: [], reads: [], nested: false, bound: identity !== undefined,
                parameter: !!identity?.declarations.some(d => holder.parameters.some(p => p.name === d)) };
            byId.set(id, binding);
        }
        return binding;
    };
    for (const parameter of holder.parameters) if (ts.isIdentifier(parameter.name))
        get(parameter.name.text, parameter.name, lexical.declaration(parameter.name));
    let argumentsAlias = false;
    const opaqueWrites:ts.Identifier[]=[];
    const walk = (node: ts.Node, nested = false): void => {
        if(!nested&&ts.isCallExpression(node)&&node.expression.kind===ts.SyntaxKind.SuperKeyword)result.hasSuperCall=true;
        if(ts.isBinaryExpression(node)&&node.operatorToken.kind===ts.SyntaxKind.EqualsToken&&
          (ts.isObjectLiteralExpression(unwrap(node.left))||ts.isArrayLiteralExpression(unwrap(node.left)))||
          (ts.isForOfStatement(node)||ts.isForInStatement(node))&&!ts.isVariableDeclarationList(node.initializer)){
          const target=ts.isBinaryExpression(node)?node.left:(node as ts.ForOfStatement|ts.ForInStatement).initializer;
          const collect=(child:ts.Node):void=>{if(ts.isIdentifier(child))opaqueWrites.push(child);ts.forEachChild(child,collect);};collect(target);
        }
        nested ||= ts.isFunctionLike(node) || ts.isClassDeclaration(node) || ts.isClassExpression(node);
        if (ts.isIdentifier(node)) {
            const parent = index.parent(node);
            const declaration = parent && (ts.isVariableDeclaration(parent) || ts.isParameter(parent) || ts.isBindingElement(parent)) && parent.name === node;
            if (!declaration && !isReferenceIdentifier(node, parent)) return;
            const identity = lexical.declaration(node) ?? lexical.reference(node);
            const binding = get(node.text, node, identity);
            if (node.text === 'arguments' && !identity && !nested) argumentsAlias = true;
            binding.nested ||= nested;
            if (declaration) {
                binding.declarations.push(node);
                if (ts.isVariableDeclaration(parent) && parent.initializer) binding.writes.push(parent);
            } else if (writeIdentifier(node, index)) binding.writes.push(parent!);
            else if (!declaredName(node, index)) binding.reads.push(node);
        }
        ts.forEachChild(node, child => walk(child, nested));
    };
    walk(root);
    for(const node of opaqueWrites){const binding=byId.get(key(node.text,node));if(binding){binding.nested=true;binding.opaqueWrites=true;}}
    if (argumentsAlias) for (const binding of byId.values()) if (binding.parameter) binding.nested = true;
    // Compatibility index for rules that require an unambiguous spelling. These
    // summaries never drive occurrence substitution, effects or local scheduling.
    for (const [name, ids] of names) {
        const bindings = [...ids].map(id => byId.get(id)!);
        result.set(name, bindings.length === 1 ? bindings[0]! : {
            declarations: bindings.flatMap(binding => binding.declarations),
            writes: bindings.flatMap(binding => binding.writes), reads: bindings.flatMap(binding => binding.reads),
            parameter: parameters.includes(name), nested: true, bound: bindings.some(binding => binding.bound),
        });
    }
    return result;
}
export function statementIn(node: ts.Node, block: ts.Block | ts.CaseClause | ts.DefaultClause, bindings: Bindings): ts.Statement | undefined {
    return bindings.index.statementIn(node, block);
}
export function isReadonlyAt(name: string, location: ts.Node, bindings: Bindings): boolean {
    const binding = bindings.at(name, location);
    if (!binding || binding.nested || binding.declarations.length > 1 || binding.declarations.length === 0 && !binding.parameter || binding.parameter && binding.declarations.length > 0)
        return false;
    if (binding.parameter && binding.writes.length === 0)
        return true;
    const declaration=binding.declarations[0]&&bindings.index.parent(binding.declarations[0]);
    const declarationParent=declaration&&bindings.index.parent(declaration);
    if(!binding.writes.length&&declaration&&ts.isVariableDeclaration(declaration)&&declarationParent&&ts.isCatchClause(declarationParent))
        return true;
    if (binding.writes.length !== 1)
        return false;
    const write = binding.writes[0]!, block = bindings.index.blockOf(write);
    if (!block)
        return false;
    const statement = statementIn(write, block, bindings), target = statementIn(location, block, bindings);
    return statement !== undefined && target !== undefined && bindings.index.before(statement, target);
}
export function stable(expression: ts.Expression, at: ts.Node, bindings: Bindings): boolean {
    const node = unwrap(expression);
    return ts.isStringLiteral(node) || ts.isNumericLiteral(node) || node.kind === ts.SyntaxKind.TrueKeyword || node.kind === ts.SyntaxKind.FalseKeyword ||
        node.kind === ts.SyntaxKind.NullKeyword || node.kind === ts.SyntaxKind.ThisKeyword && !bindings.hasSuperCall || ts.isVoidExpression(node) && ts.isNumericLiteral(node.expression) ||
        ts.isPrefixUnaryExpression(node) && (node.operator === ts.SyntaxKind.MinusToken || node.operator === ts.SyntaxKind.PlusToken) && ts.isNumericLiteral(node.operand) ||
        ts.isIdentifier(node) && isReadonlyAt(node.text, at, bindings);
}
/** A move into a shadowing lexical scope must not rebind any free identifier. */
export function canRelocate(expression: ts.Node, target: ts.Node, bindings: Bindings): boolean {
    const local = new Set<string>();
    const declarations = (node: ts.Node): void => {
        if (ts.isIdentifier(node)) {
            const parent = bindings.index.parent(node);
            if (parent && ((ts.isVariableDeclaration(parent) || ts.isParameter(parent) || ts.isBindingElement(parent) ||
                ts.isFunctionExpression(parent) || ts.isFunctionDeclaration(parent) || ts.isClassExpression(parent) || ts.isClassDeclaration(parent)) && parent.name === node))
                local.add(bindings.key(node.text, node));
        }
        ts.forEachChild(node, declarations);
    };
    declarations(expression);
    const visit = (node: ts.Node): boolean => {
        if (ts.isIdentifier(node) && isReferenceIdentifier(node, bindings.index.parent(node)) &&
            !local.has(bindings.key(node.text, node)) && bindings.key(node.text, node) !== bindings.key(node.text, target)) return false;
        return !ts.forEachChild(node, child => !visit(child));
    };
    return visit(expression);
}
const intrinsicCalls = new Set(["__ark_call", "__ark_construct", "__ark_apply", "__ark_definedLexical",
    "__ark_defineOwn", "__ark_loadLexical", "__ark_storeLexical", "__ark_createClosure", "__ark_createMethod"]);
/** Whether evaluating up to this use skips only proven non-observable reads. */
export function firstEvaluation(expression: ts.Expression, use: ts.Identifier, replacement: ts.Expression, at: ts.Node, bindings: Bindings): boolean {
    const prefixSafe=(input:ts.Expression):boolean=>{
        if(stable(input,at,bindings))return true;
        const id=unwrap(input);if(!ts.isIdentifier(id))return false;
        const binding=bindings.at(id.text,id),declaration=binding?.declarations[0];
        if(!binding?.bound||binding.nested||binding.declarations.length!==1||!declaration||!bindings.index.before(declaration,at))return false;
        const scope=bindings.index.blockOf(declaration);if(!scope||!statementIn(at,scope,bindings))return false;
        // Reading an initialized private local before a producer is harmless if
        // that producer cannot change it. User calls cannot capture this binding.
        const key=bindings.key(id.text,id);let written=false;
        const scan=(node:ts.Node):void=>{if(ts.isIdentifier(node)&&writeIdentifier(node,bindings.index)&&bindings.key(node.text,node)===key)written=true;
            ts.forEachChild(node,scan);};scan(replacement);return !written;
    };
    const node = unwrap(expression);
    if (node === use)
        return true;
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
        const callee = unwrap(node.expression);
        if (callee === use)
            return ts.isNewExpression(node) || !(ts.isPropertyAccessExpression(unwrap(replacement))||ts.isElementAccessExpression(unwrap(replacement))||
                unwrap(replacement).kind===ts.SyntaxKind.SuperKeyword||ts.isIdentifier(unwrap(replacement))&&(unwrap(replacement)as ts.Identifier).text==='eval');
        if (ts.isPropertyAccessExpression(callee) && firstEvaluation(callee.expression, use, replacement, at, bindings))
            return true;
        // Optional call arguments may not execute. Only its base/callee is unconditional.
        if (ts.isCallChain(node))
            return false;
        if (!(ts.isIdentifier(callee) && intrinsicCalls.has(callee.text) && !bindings.at(callee.text, callee)?.bound) && !prefixSafe(callee))
            return false;
        for (const argument of node.arguments ?? []) {
            if (firstEvaluation(argument, use, replacement, at, bindings))
                return true;
            if (!prefixSafe(argument))
                return false;
        }
        return false;
    }
    if (ts.isArrayLiteralExpression(node)) {
        for (const element of node.elements) {
            if (ts.isOmittedExpression(element))
                continue;
            if (ts.isSpreadElement(element))
                return false;
            if (firstEvaluation(element, use, replacement, at, bindings))
                return true;
            if (!prefixSafe(element))
                return false;
        }
    }
    if (ts.isPropertyAccessExpression(node))
        return firstEvaluation(node.expression, use, replacement, at, bindings);
    if (ts.isElementAccessExpression(node))
        return firstEvaluation(node.expression, use, replacement, at, bindings) ||
            !ts.isElementAccessChain(node) && prefixSafe(node.expression) && firstEvaluation(node.argumentExpression, use, replacement, at, bindings);
    if (ts.isAwaitExpression(node) || ts.isTypeOfExpression(node) || ts.isVoidExpression(node))
        return firstEvaluation(node.expression, use, replacement, at, bindings);
    if (ts.isPrefixUnaryExpression(node) && ![ts.SyntaxKind.PlusPlusToken, ts.SyntaxKind.MinusMinusToken].includes(node.operator))
        return firstEvaluation(node.operand, use, replacement, at, bindings);
    if (ts.isBinaryExpression(node)) {
        if (node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
            const left=unwrap(node.left);
            if(ts.isPropertyAccessExpression(left)||ts.isElementAccessExpression(left))
                return firstEvaluation(left.expression,use,replacement,at,bindings);
            if (!ts.isIdentifier(node.left))
                return false;
            const target=bindings.at(node.left.text,node.left);
            if(target?.parameter)return firstEvaluation(node.right,use,replacement,at,bindings);
            const declaration = target?.declarations[0];
            if (!declaration || !bindings.index.before(declaration, at))
                return false;
            const scope = bindings.index.blockOf(declaration);
            return scope !== undefined && statementIn(at, scope, bindings) !== undefined &&
                firstEvaluation(node.right, use, replacement, at, bindings);
        }
        if (firstEvaluation(node.left, use, replacement, at, bindings))
            return true;
        if ([ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken].includes(node.operatorToken.kind))
            return false;
        return prefixSafe(node.left) && firstEvaluation(node.right, use, replacement, at, bindings);
    }
    if (ts.isConditionalExpression(node))
        return firstEvaluation(node.condition, use, replacement, at, bindings);
    return false;
}

/** Explicit preconditions for syntax-sugar transforms retained in @arkreverse/source. */
export const READABLE_TRANSFORM_PRECONDITIONS = {
    super: ["home-object-match", "no-pre-super-this-capture", "known-new-target"] as const,
    numericUpdate: ["local-writable-binding", "single-to-numeric", "no-intervening-observation"] as const,
    spread: ["exact-iterator-call-order", "no-holes"] as const,
    localMethodCallFallback: ["same-receiver-evaluation", "no-intervening-write", "same-exception-domain"] as const,
    optionalAndNullish: ["repeatable-receiver", "no-repeated-getter"] as const,
    logicalAndTernary: ["no-else-or-isomorphic-arms", "exact-short-circuit-count"] as const,
} as const;

/** Conservatively checks whether two AST nodes belong to the same proven exception domain. */
export function sameExceptionDomain(left: ts.Node, right: ts.Node, origins: ReadableNodeOrigins | undefined): boolean {
    const a = readableNodeSemanticFacts(left, origins);
    const b = readableNodeSemanticFacts(right, origins);
    return a !== undefined && b !== undefined && a.exceptionDomain !== null && a.exceptionDomain === b.exceptionDomain;
}

/** Conservatively checks whether SIR/Recover proved initialization at this node and no rewrite invalidated it. */
export function isInitializationProvenAt(node: ts.Node, origins: ReadableNodeOrigins | undefined,
    bindingIdentities?: ReadonlyMap<string, ReadableBindingIdentity>): boolean {
    const facts = readableNodeSemanticFacts(node, origins);
    if (facts?.initializedProven) return true;
    if (ts.isIdentifier(node) && bindingIdentities) {
        const identity = bindingIdentities.get(node.text);
        if (identity && !identity.hasTdz && (identity.hoisted || identity.initializedBeforeEntry === true)) return true;
    }
    return false;
}

/** Conservatively checks whether SIR/Recover proved a node cannot throw. */
export function isSemanticallyNonThrowing(node: ts.Node, origins: ReadableNodeOrigins | undefined): boolean {
    const facts = readableNodeSemanticFacts(node, origins);
    return facts !== undefined && !facts.mayThrow;
}
