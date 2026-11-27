import { retainRewriteOrigins, type ReadableBindingIdentity, type ReadableNodeOrigins } from './readable-origins.js';
import { createHash } from 'node:crypto';
import * as ts from "typescript";
import { recoverReadableConditional, recoverReadableNullish } from "./readable-conditions.js";
import { transformReadableCopies } from './readable-copies.js';
import { readableReachingWrites } from './readable-flow.js';
import { transformReadableTails } from './readable-tails.js';
import { transformReadableValues } from './readable-values.js';
import { simplifyReadableControl } from './readable-control.js';
import { recoverReadableFinally, recoverReadableReturnFinally } from './readable-finally.js';
import { temporary, unwrap, helper, facts, isReadonlyAt, isInitializationProvenAt, sameExceptionDomain, stable, type Bindings } from "./readable-analysis.js";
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
    budgetHits?: number;
}
export interface ReadableOptimizationEvent { phase: string; revision: number; changed: boolean; reason?: 'budget' | 'cycle' }
export interface ReadableOptimizationOptions {
    readonly recoverFinally?: boolean;
    readonly thisInitialized?: boolean;
    readonly methodSelf?: ts.Expression;
    readonly origins?: ReadableNodeOrigins;
    readonly bindingIdentities?: ReadonlyMap<string, ReadableBindingIdentity>;
    readonly observe?: (event: ReadableOptimizationEvent) => void;
}
/** A revision work queue. Each phase rebuilds its own binding/effect facts. No
 * printer or parser participates in this fixed point; only syntax structure. */
export function simplifyReadableBlock(body: ts.Block, parameters: readonly string[] = [], moduleBindings: readonly string[] = [], member = false, metrics?: ReadableOptimizationMetrics, options: ReadableOptimizationOptions = {}): ts.Block {
    let dynamicScope=false,nodes=0;
    const scan=(node:ts.Node):void=>{nodes++;
      if(ts.isWithStatement(node)||ts.isCallExpression(node)&&ts.isIdentifier(node.expression)&&node.expression.text==='eval')dynamicScope=true;
      ts.forEachChild(node,scan);};scan(body);if(dynamicScope)return body;
    const signature=(node:ts.Node):string=>{const parts:string[]=[];const visit=(child:ts.Node):void=>{
      parts.push(String(child.kind));if(ts.isIdentifier(child)||ts.isLiteralExpression(child))parts.push(JSON.stringify(child.text));
      if(ts.isVariableDeclarationList(child))parts.push(String(child.flags&ts.NodeFlags.BlockScoped));
      if(ts.isPrefixUnaryExpression(child)||ts.isPostfixUnaryExpression(child))parts.push(String(child.operator));
      parts.push(String(child.flags&ts.NodeFlags.OptionalChain));
      ts.forEachChild(child,visit);parts.push(')');};visit(node);return createHash('sha256').update(parts.join(':')).digest('hex');};
    const phases=[
      {name:'copies',run:(root:ts.Block)=>transformReadableCopies(root,parameters).body},
      {name:'control',run:(root:ts.Block)=>simplifyReadableControl(root).body},
      {name:'tails',run:(root:ts.Block)=>transformReadableTails(root,parameters).body},
      {name:'values',run:(root:ts.Block)=>transformReadableValues(root,parameters,options).body},
      {name:'conditions-calls',run:(root:ts.Block)=>normalizeReadableBlock(root,parameters,moduleBindings,member,options.methodSelf,false,options.origins,options.bindingIdentities)},
      ...(options.recoverFinally===false
        ? [{name:'finally-return',run:(root:ts.Block)=>recoverReadableReturnFinally(root,parameters)}]
        : [{name:'finally-compat',run:(root:ts.Block)=>recoverReadableFinally(root,parameters)}]),
    ];
    const queue=[...phases],queued=new Set(phases),seen=new Set<string>();let root=body,revision=0,current=signature(root);
    const budget=Math.min(8192,Math.max(128,nodes*2));let steps=0;
    while(queue.length&&steps++<budget){
      const phase=queue.shift()!;queued.delete(phase);if(metrics)metrics.rounds++;
      const before=current,next=phase.run(root),after=signature(next),changed=before!==after;
      if(changed){root=next;current=after;revision++;}
      options.observe?.({phase:phase.name,revision,changed});
      if(changed){for(const nextPhase of phases)if(!queued.has(nextPhase)){queue.push(nextPhase);queued.add(nextPhase);}
        const key=current+'|'+queue.map(phase=>phase.name).join(',');
        if(seen.has(key)){if(metrics)metrics.budgetHits=(metrics.budgetHits??0)+1;options.observe?.({phase:phase.name,revision,changed,reason:'cycle'});return root;}seen.add(key);
      }
    }
    if(queue.length){if(metrics)metrics.budgetHits=(metrics.budgetHits??0)+1;options.observe?.({phase:'queue',revision,changed:false,reason:'budget'});}
    // Super writes are last: inlining a later effectful RHS into a native
    // assignment could move superclass lookup across that effect.
    return normalizeReadableBlock(root, parameters, moduleBindings, member, options.methodSelf, true, options.origins, options.bindingIdentities);
}
function normalizeReadableBlock(body:ts.Block,parameters:readonly string[],moduleBindings:readonly string[],member:boolean,methodSelf?:ts.Expression,finalWrites=false,origins?:ReadableNodeOrigins,bindingIdentities?:ReadonlyMap<string,ReadableBindingIdentity>):ts.Block {
    let root = body;
    {
        const bindings=facts(root,parameters),index=bindings.index;
        let changed=false;
        const sameSelf = (input: ts.Expression, expected: ts.Expression): boolean => {
            const left = unwrap(input), right = unwrap(expected);
            if (ts.isIdentifier(left) && ts.isIdentifier(right)) return left.text === right.text && !bindings.at(left.text, left)?.bound;
            if (ts.isPropertyAccessExpression(left) && ts.isPropertyAccessExpression(right))
                return left.name.text === right.name.text && sameSelf(left.expression, right.expression);
            if (ts.isStringLiteral(left) && ts.isStringLiteral(right)) return left.text === right.text;
            if (ts.isCallExpression(left) && ts.isCallExpression(right) && left.arguments.length === right.arguments.length &&
                (ts.isIdentifier(right.expression) && right.expression.text === '__ark_nativeMethod' ||
                ts.isPropertyAccessExpression(right.expression) && ts.isIdentifier(right.expression.expression) &&
                right.expression.expression.text === 'Object' && right.expression.name.text === 'getOwnPropertyDescriptor'))
                return sameSelf(left.expression, right.expression) && left.arguments.every((argument, index) => sameSelf(argument, right.arguments[index]!));
            if (ts.isElementAccessExpression(left) && ts.isElementAccessExpression(right))
                return !!left.argumentExpression && !!right.argumentExpression && ts.isStringLiteral(left.argumentExpression) &&
                    ts.isStringLiteral(right.argumentExpression) && left.argumentExpression.text === right.argumentExpression.text && sameSelf(left.expression, right.expression);
            return false;
        };
        let reaching:ReturnType<typeof readableReachingWrites>|undefined;
        const isThis = (input: ts.Expression, seen = new Set<ts.Node>()): boolean => {
            const node = unwrap(input);
            if (node.kind === ts.SyntaxKind.ThisKeyword) return true;
            if (!ts.isIdentifier(node) || seen.has(node)) return false;
            const binding = bindings.at(node.text, node);
            if (!binding?.bound || binding.opaqueWrites || binding.writes.some(write => {
                let owner: ts.Node | undefined = write;
                while (owner && owner !== root) { if (ts.isFunctionLike(owner)) return true; owner = index.parent(owner); }
                return false;
            })) return false;
            const writes = (reaching ??= readableReachingWrites(root, bindings)).reads.get(node);
            if (!writes?.size || writes.has(null)) {
                // Calls may conservatively kill captured slots even when no
                // closure writes them. A dominating root assignment to this,
                // followed only by assignments of this, stays the same receiver.
                const statement = (input: ts.Node): ts.Statement | undefined => {
                    let current = input;
                    while (index.parent(current) && index.parent(current) !== root) current = index.parent(current)!;
                    return index.parent(current) === root ? current as ts.Statement : undefined;
                };
                const at = statement(node), atIndex = at ? root.statements.indexOf(at) : -1;
                const value = (write: ts.Node) => ts.isVariableDeclaration(write) ? write.initializer : ts.isBinaryExpression(write) ? write.right : undefined;
                return binding.writes.some(write => {
                    if (value(write)?.kind !== ts.SyntaxKind.ThisKeyword) return false;
                    const container = ts.isVariableDeclaration(write) ? index.parent(index.parent(write)!) : index.parent(write);
                    if (!container || index.parent(container) !== root ||
                        !ts.isVariableStatement(container) && !ts.isExpressionStatement(container)) return false;
                    const declaredAt = statement(write), ordinal = declaredAt ? root.statements.indexOf(declaredAt) : -1;
                    if (ordinal < 0 || ordinal >= atIndex) return false;
                    return binding.writes.every(other => {
                        const owner = statement(other), position = owner ? root.statements.indexOf(owner) : -1;
                        return position >= 0 && (position < ordinal || value(other)?.kind === ts.SyntaxKind.ThisKeyword);
                    });
                });
            }
            const next = new Set(seen).add(node);
            return [...writes].every(write => {
                const value = write && ts.isVariableDeclaration(write) ? write.initializer :
                    write && ts.isBinaryExpression(write) ? write.right : undefined;
                return !!value && isThis(value, next);
            });
        };
        const sameSnapshot=(left:ts.Identifier,right:ts.Identifier):boolean=>{
          if(bindings.key(left.text,left)!==bindings.key(right.text,right)||bindings.at(left.text,left)?.nested)return false;
          const flow=reaching??=readableReachingWrites(root,bindings),a=flow.reads.get(left),b=flow.reads.get(right);
          return !!a&&!!b&&!a.has(null)&&a.size===b.size&&[...a].every(value=>b.has(value));
        };
        const provenInitializedGuard = (node: ts.CallExpression): boolean =>
            isInitializationProvenAt(node, origins);
        const knownModuleValue = (input: ts.Expression, at: ts.Node, seen = new Set<string>()): boolean => {
            const node = unwrap(input);
            if (!ts.isIdentifier(node) || seen.has(node.text))
                return false;
            const binding = bindings.at(node.text, node);
            if (!binding || binding.declarations.length === 0 && !binding.parameter) {
                const identity = bindingIdentities?.get(node.text);
                if (identity) {
                    if (identity.kind === 'hoisted-function') return !identity.hasTdz && identity.initializedBeforeEntry === true;
                    if (identity.kind === 'external-import' || identity.kind === 'tdz-class') return moduleBindings.includes(node.text);
                    return false;
                }
                if (moduleBindings.includes(node.text))
                    return true;
            }
            if (!binding || !isReadonlyAt(node.text, at, bindings) || binding.writes.length !== 1)
                return false;
            const write = binding.writes[0]!, value = ts.isVariableDeclaration(write) ? write.initializer : ts.isBinaryExpression(write) ? write.right : undefined;
            return value !== undefined && knownModuleValue(value, write, new Set([...seen, node.text]));
        };
        const transformed = ts.transform(root, [context => {
                const f = context.factory;
                const visit: ts.Visitor = node => retainRewriteOrigins(node, rewrite(node));
        const rewrite: ts.Visitor = node => {
                    if (ts.isFunctionLike(node))
                        return node;
                    if (ts.isReturnStatement(node) && node.expression && ts.isVoidExpression(unwrap(node.expression)) &&
                        ts.isNumericLiteral((unwrap(node.expression) as ts.VoidExpression).expression)) {
                        changed = true;
                        return f.createReturnStatement();
                    }
                    if (ts.isIfStatement(node)) {
                        const next = recoverReadableConditional(node, bindings, context);
                        if (next) {
                            changed = true;
                            return Array.isArray(next) ? next.map(statement => ts.visitNode(statement, visit) as ts.Statement) : ts.visitEachChild(next as ts.Statement, visit, context);
                        }
                    }
                    if(ts.isConditionalExpression(node)){
                        const next=recoverReadableNullish(node,bindings);if(next){changed=true;return ts.visitEachChild(next,visit,context);}
                    }
                    if (ts.isExpressionStatement(node) && helper(unwrap(node.expression), '__ark_definedLexical', bindings)) {
                        const call = unwrap(node.expression) as ts.CallExpression, arg = call.arguments[0];
                        if (arg && (provenInitializedGuard(call) || knownModuleValue(arg, node)) && ts.isIdentifier(unwrap(arg)) && isReadonlyAt((unwrap(arg) as ts.Identifier).text, node, bindings)) {
                            changed = true;
                            return undefined;
                        }
                    }
                    if (ts.isCallExpression(node)) {
                        if(helper(node,'__ark_definedLexical',bindings)&&node.arguments.length===2&&node.arguments[0]&&
                            helper(unwrap(node.arguments[0]),'__ark_readImport',bindings)&&ts.isStringLiteral(node.arguments[1]!)){
                            const read=unwrap(node.arguments[0])as ts.CallExpression;
                            if(read.arguments.length===3){changed=true;return ts.visitNode(read,visit);}
                            if(read.arguments.length===2){changed=true;
                                return ts.visitEachChild(f.updateCallExpression(read,read.expression,read.typeArguments,
                                  [read.arguments[0]!,read.arguments[1]!,node.arguments[1]!]),visit,context);
                            }
                        }
                        if (helper(node, '__ark_definedLexical', bindings) && node.arguments[0] && (provenInitializedGuard(node) || knownModuleValue(node.arguments[0], node))) {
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
                            if (member && (ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee)) &&
                                unwrap(callee.expression).kind === ts.SyntaxKind.SuperKeyword && isThis(receiver) &&
                                ts.isArrayLiteralExpression(args) && !args.elements.some(element => ts.isSpreadElement(element) || ts.isOmittedExpression(element))) {
                                changed = true;
                                return ts.visitEachChild(f.createCallExpression(callee, undefined, args.elements), visit, context);
                            }
                            if (member && helper(callee, '__ark_superGet', bindings) && callee.arguments.length === 3 &&
                                callee.arguments[0] && (methodSelf ? sameSelf(callee.arguments[0], methodSelf) : ts.isIdentifier(callee.arguments[0])) &&
                                callee.arguments[1] && isThis(callee.arguments[1]) && isThis(receiver) &&
                                callee.arguments[2] && ts.isArrayLiteralExpression(args) &&
                                !args.elements.some(element => ts.isSpreadElement(element) || ts.isOmittedExpression(element))) {
                                const key = unwrap(callee.arguments[2]);
                                const target = ts.isStringLiteral(key) && /^[$A-Z_a-z][$\w]*$/.test(key.text) ?
                                    f.createPropertyAccessExpression(f.createSuper(), key.text) :
                                    f.createElementAccessExpression(f.createSuper(), key);
                                changed = true;
                                return ts.visitEachChild(f.createCallExpression(target, undefined, args.elements), visit, context);
                            }
                            const receiverIdentity = ts.isIdentifier(receiver) && !bindings.at(receiver.text, receiver)?.bound
                                ? bindingIdentities?.get(receiver.text) : undefined;
                            const mutableLiveReceiver = receiverIdentity?.liveBinding === true;
                            const sameReceiver = !mutableLiveReceiver &&
                                (ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee) && stable(receiver, node, bindings)) &&
                                (receiver.kind === ts.SyntaxKind.ThisKeyword && unwrap(callee.expression).kind === ts.SyntaxKind.ThisKeyword ||
                                    ts.isIdentifier(receiver) && ts.isIdentifier(unwrap(callee.expression)) && (unwrap(callee.expression) as ts.Identifier).text === receiver.text && (isReadonlyAt(receiver.text, node, bindings)||sameSnapshot(unwrap(callee.expression) as ts.Identifier,receiver)));
                            const standalone = (ts.isVoidExpression(receiver) && ts.isNumericLiteral(receiver.expression)) &&
                                ts.isIdentifier(callee) && callee.text !== 'eval' && isReadonlyAt(callee.text, node, bindings);
                            if ((sameReceiver || standalone) && (!origins || sameExceptionDomain(callee, node, origins)) &&
                                ts.isArrayLiteralExpression(args) && !args.elements.some(element => ts.isSpreadElement(element) || ts.isOmittedExpression(element))) {
                                changed = true;
                                return ts.visitEachChild(f.createCallExpression(callee, undefined, args.elements), visit, context);
                            }
                        }
                        if (member && finalWrites && ts.isIdentifier(node.expression) && (helper(node, '__ark_superGet', bindings) || helper(node, '__ark_superSet', bindings)) &&
                            node.arguments[0] && (methodSelf ? sameSelf(node.arguments[0], methodSelf) : ts.isIdentifier(node.arguments[0])) &&
                            node.arguments[1] && isThis(node.arguments[1]) && node.arguments[2] &&
                            (node.expression.text === '__ark_superGet' ? node.arguments.length === 3 : node.arguments.length === 4)) {
                            const key = unwrap(node.arguments[2]);
                            const property = ts.isStringLiteral(key) && /^[$A-Z_a-z][$\w]*$/.test(key.text) ?
                                f.createPropertyAccessExpression(f.createSuper(), key.text) :
                                f.createElementAccessExpression(f.createSuper(), key);
                            changed = true;
                            return ts.visitEachChild(node.expression.text === '__ark_superSet' ?
                                f.createAssignment(property, node.arguments[3]!) : property, visit, context);
                        }
                    }
                    if(ts.isBinaryExpression(node)&&node.operatorToken.kind===ts.SyntaxKind.PlusToken&&ts.isStringLiteral(unwrap(node.left))&&ts.isStringLiteral(unwrap(node.right))){
                        changed=true;return f.createStringLiteral((unwrap(node.left)as ts.StringLiteral).text+(unwrap(node.right)as ts.StringLiteral).text);
                    }
                    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken && ts.isStringLiteral(unwrap(node.right)) && (unwrap(node.right) as ts.StringLiteral).text === '' && definitelyString(node.left)) {
                        changed = true;
                        return ts.visitNode(node.left, visit);
                    }
                    if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.ExclamationToken) {
                        const inner = unwrap(node.operand);
                        if (ts.isBinaryExpression(inner) && (inner.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken || inner.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken)) {
                            const flipped = inner.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken ? ts.SyntaxKind.ExclamationEqualsEqualsToken : ts.SyntaxKind.EqualsEqualsEqualsToken;
                            changed = true;
                            return ts.visitEachChild(f.createBinaryExpression(inner.left, flipped, inner.right), visit, context);
                        }
                    }
                    if (ts.isParenthesizedExpression(node)) {
                        const inner = unwrap(node.expression);
                        if (ts.isIdentifier(inner) || ts.isStringLiteral(inner) || ts.isNumericLiteral(inner) || ts.isPropertyAccessExpression(inner) || ts.isElementAccessExpression(inner) || ts.isCallExpression(inner) || inner.kind === ts.SyntaxKind.ThisKeyword) {
                            changed = true;
                            return ts.visitNode(inner, visit);
                        }
                    }
                    return ts.visitEachChild(node, visit, context);
                };
                return node => ts.visitNode(node, visit) as ts.Block;
            }]);
        root = transformed.transformed[0]!;
        transformed.dispose();
        const incFolded = foldNumericUpdates(root, parameters);
        if (incFolded.changed) { root = incFolded.body; changed = true; }
    }
    // Remove declarations whose last owned use disappeared. Initializers and assignments stay observable.
    const finalFacts = facts(root, parameters);
    const cleanup = ts.transform(root, [context => {
            const f = context.factory;
            const visit: ts.Visitor = node => retainRewriteOrigins(node, rewrite(node));
        const rewrite: ts.Visitor = node => {
                if (ts.isFunctionLike(node))
                    return node;
                if (ts.isVariableStatement(node)) {
                    const kept = node.declarationList.declarations.filter(decl => !ts.isIdentifier(decl.name) || !temporary(decl.name.text) || decl.initializer ||
                        (finalFacts.at(decl.name.text, decl.name)?.reads.length ?? 0) > 0 || (finalFacts.at(decl.name.text, decl.name)?.writes.length ?? 0) > 0);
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
    return output;
}

function foldNumericUpdates(body: ts.Block, parameters: readonly string[]): { body: ts.Block; changed: boolean } {
    const f = ts.factory;
    const bindings = facts(body, parameters);
    let changed = false;
    const matchNumericIife = (expr: ts.Expression): { kind: 'toNumeric' | 'inc' | 'dec'; arg: ts.Expression } | null => {
        const call = unwrap(expr);
        if (!ts.isCallExpression(call) || call.arguments.length !== 1) return null;
        const fn = unwrap(call.expression);
        if (!ts.isArrowFunction(fn) || fn.parameters.length !== 1) return null;
        const p = fn.parameters[0]!;
        if (!ts.isIdentifier(p.name) || p.name.text !== '__ark_numericInput') return null;
        if (ts.isPostfixUnaryExpression(fn.body) && fn.body.operator === ts.SyntaxKind.PlusPlusToken &&
            ts.isIdentifier(fn.body.operand) && fn.body.operand.text === '__ark_numericInput') {
            return { kind: 'toNumeric', arg: unwrap(call.arguments[0]!) };
        }
        if (ts.isPrefixUnaryExpression(fn.body) && ts.isIdentifier(fn.body.operand) &&
            fn.body.operand.text === '__ark_numericInput') {
            if (fn.body.operator === ts.SyntaxKind.PlusPlusToken) return { kind: 'inc', arg: unwrap(call.arguments[0]!) };
            if (fn.body.operator === ts.SyntaxKind.MinusMinusToken) return { kind: 'dec', arg: unwrap(call.arguments[0]!) };
        }
        return null;
    };
    const localVar = (expr: ts.Expression, ref: ts.Identifier): boolean => {
        if (!ts.isIdentifier(expr) || expr.text !== ref.text) return false;
        const b = bindings.at(expr.text, expr);
        return !!b?.bound && !b.nested && bindings.key(expr.text, expr) === bindings.key(ref.text, ref);
    };
    const isSimpleTempProducer = (stmt: ts.Statement): { name: string; id: ts.Identifier; value: ts.Expression; binding: NonNullable<ReturnType<Bindings['at']>> } | null => {
        let targetId: ts.Identifier | undefined, init: ts.Expression | undefined;
        if (ts.isVariableStatement(stmt) && stmt.declarationList.declarations.length === 1) {
            const d = stmt.declarationList.declarations[0]!;
            if (ts.isIdentifier(d.name) && d.initializer) { targetId = d.name; init = unwrap(d.initializer); }
        } else if (ts.isExpressionStatement(stmt) && ts.isBinaryExpression(stmt.expression) &&
            stmt.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(stmt.expression.left)) {
            targetId = stmt.expression.left; init = unwrap(stmt.expression.right);
        }
        if (!targetId || !init || !temporary(targetId.text)) return null;
        const b = bindings.at(targetId.text, targetId);
        if (!b?.bound || b.nested || b.declarations.length !== 1) return null;
        return { name: targetId.text, id: targetId, value: init, binding: b };
    };
    const isAssignTo = (stmt: ts.Statement): { target: ts.Identifier; value: ts.Expression } | null => {
        if (!ts.isExpressionStatement(stmt) || !ts.isBinaryExpression(stmt.expression) ||
            stmt.expression.operatorToken.kind !== ts.SyntaxKind.EqualsToken || !ts.isIdentifier(stmt.expression.left)) return null;
        return { target: stmt.expression.left, value: unwrap(stmt.expression.right) };
    };
    const makeUpdate = (kind: 'inc' | 'dec', target: ts.Identifier, postfix: boolean): ts.Expression => {
        const tok = kind === 'inc' ? ts.SyntaxKind.PlusPlusToken : ts.SyntaxKind.MinusMinusToken;
        return postfix ? f.createPostfixUnaryExpression(f.createIdentifier(target.text), tok) :
            f.createPrefixUnaryExpression(tok, f.createIdentifier(target.text));
    };
    const transformed = ts.transform(body, [context => {
        const visit: ts.Visitor = node => retainRewriteOrigins(node, rewrite(node));
        const rewrite: ts.Visitor = node => {
            if (ts.isFunctionLike(node) || ts.isClassLike(node)) return node;
            if (ts.isBlock(node)) {
                const stmts = [...node.statements];
                let edited = false;
                for (let i = 0; i < stmts.length; i++) {
                    const s0 = stmts[i]!;
                    // Pattern 1: x = (__ark_numericInput => ++__ark_numericInput)(x);
                    const a0 = isAssignTo(s0);
                    if (a0) {
                        const m = matchNumericIife(a0.value);
                        if (m && (m.kind === 'inc' || m.kind === 'dec') && localVar(m.arg, a0.target)) {
                            const upd = f.createExpressionStatement(makeUpdate(m.kind, a0.target, false));
                            retainRewriteOrigins(s0, upd);
                            stmts.splice(i, 1, upd);
                            edited = true; break;
                        }
                    }
                    // Pattern 2: tmp = inc/dec(x); x = tmp;  (1-read tmp)
                    const p0 = isSimpleTempProducer(s0);
                    if (p0 && i + 1 < stmts.length) {
                        const s1 = stmts[i + 1]!, a1 = isAssignTo(s1);
                        const m0 = matchNumericIife(p0.value);
                        if (m0 && (m0.kind === 'inc' || m0.kind === 'dec') && a1 && localVar(m0.arg, a1.target) &&
                            ts.isIdentifier(a1.value) && a1.value.text === p0.name &&
                            p0.binding.writes.length === 1 && p0.binding.reads.length === 1) {
                            const upd = f.createExpressionStatement(makeUpdate(m0.kind, a1.target, false));
                            retainRewriteOrigins(s0, upd);
                            stmts.splice(i, 2, upd);
                            edited = true; break;
                        }
                        // Pattern 3a: tmp = x | tonum(x); x = inc/dec(tmp);
                        if (a1 && ts.isIdentifier(m0?.arg ?? p0.value) &&
                            (m0?.kind === 'toNumeric' && localVar(m0.arg, a1.target) || !m0 && localVar(p0.value, a1.target)) &&
                            p0.binding.writes.length === 1) {
                            const m1 = matchNumericIife(a1.value);
                            if (m1 && (m1.kind === 'inc' || m1.kind === 'dec') && ts.isIdentifier(m1.arg) && m1.arg.text === p0.name) {
                                if (p0.binding.reads.length === 1) {
                                    const upd = f.createExpressionStatement(makeUpdate(m1.kind, a1.target, true));
                                    retainRewriteOrigins(s1, upd);
                                    stmts.splice(i, 2, upd);
                                    edited = true; break;
                                }
                                if (m0?.kind === 'toNumeric') {
                                    const upd = s0 && ts.isVariableStatement(s0) && s0.declarationList.declarations[0] ?
                                        f.updateVariableStatement(s0, s0.modifiers, f.updateVariableDeclarationList(s0.declarationList, [
                                            f.updateVariableDeclaration(s0.declarationList.declarations[0], s0.declarationList.declarations[0].name,
                                                undefined, undefined, makeUpdate(m1.kind, a1.target, true))])) :
                                        f.createExpressionStatement(f.createAssignment(f.createIdentifier(p0.name), makeUpdate(m1.kind, a1.target, true)));
                                    retainRewriteOrigins(s0, upd);
                                    stmts.splice(i, 2, upd);
                                    edited = true; break;
                                }
                            }
                        }
                        // Pattern 3b: tmp0 = x | tonum(x); tmp1 = inc/dec(tmp0); x = tmp1;
                        if (i + 2 < stmts.length) {
                            const p1 = isSimpleTempProducer(s1), a2 = isAssignTo(stmts[i + 2]!);
                            if (p1 && a2 && p0.binding.writes.length === 1 && p1.binding.writes.length === 1 &&
                                p1.binding.reads.length === 1 && ts.isIdentifier(a2.value) && a2.value.text === p1.name) {
                                const m1 = matchNumericIife(p1.value);
                                if (m1 && (m1.kind === 'inc' || m1.kind === 'dec') && ts.isIdentifier(m1.arg) && m1.arg.text === p0.name &&
                                    (m0?.kind === 'toNumeric' && localVar(m0.arg, a2.target) || !m0 && localVar(p0.value, a2.target))) {
                                    if (p0.binding.reads.length === 1) {
                                        const upd = f.createExpressionStatement(makeUpdate(m1.kind, a2.target, m0?.kind === 'toNumeric'));
                                        retainRewriteOrigins(stmts[i + 2]!, upd);
                                        stmts.splice(i, 3, upd);
                                        edited = true; break;
                                    }
                                    if (m0?.kind === 'toNumeric') {
                                        const upd = ts.isVariableStatement(s0) && s0.declarationList.declarations[0] ?
                                            f.updateVariableStatement(s0, s0.modifiers, f.updateVariableDeclarationList(s0.declarationList, [
                                                f.updateVariableDeclaration(s0.declarationList.declarations[0], s0.declarationList.declarations[0].name,
                                                    undefined, undefined, makeUpdate(m1.kind, a2.target, true))])) :
                                            f.createExpressionStatement(f.createAssignment(f.createIdentifier(p0.name), makeUpdate(m1.kind, a2.target, true)));
                                        retainRewriteOrigins(s0, upd);
                                        stmts.splice(i, 3, upd);
                                        edited = true; break;
                                    }
                                }
                            }
                        }
                    }
                }
                const nextStmts = stmts.map(stmt => ts.visitNode(stmt, visit) as ts.Statement);
                if (edited) changed = true;
                return edited || nextStmts.some((s, idx) => s !== node.statements[idx]) ? f.updateBlock(node, nextStmts) : node;
            }
            return ts.visitEachChild(node, visit, context);
        };
        return root => ts.visitNode(root, visit) as ts.Block;
    }]);
    const next = transformed.transformed[0]!;
    transformed.dispose();
    return { body: next, changed };
}
