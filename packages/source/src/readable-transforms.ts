import { retainRewriteOrigins } from './readable-origins.js';
import { createHash } from 'node:crypto';
import * as ts from "typescript";
import { recoverReadableConditional, recoverReadableNullish } from "./readable-conditions.js";
import { transformReadableCopies } from './readable-copies.js';
import { readableReachingWrites } from './readable-flow.js';
import { transformReadableTails } from './readable-tails.js';
import { transformReadableValues } from './readable-values.js';
import { simplifyReadableControl } from './readable-control.js';
import { recoverReadableFinally } from './readable-finally.js';
import { temporary, unwrap, helper, facts, isReadonlyAt, stable, type Bindings } from "./readable-analysis.js";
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
export interface ReadableOptimizationOptions { readonly recoverFinally?: boolean; readonly thisInitialized?:boolean; readonly observe?: (event: ReadableOptimizationEvent) => void }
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
      {name:'conditions-calls',run:(root:ts.Block)=>normalizeReadableBlock(root,parameters,moduleBindings,member)},
      ...(options.recoverFinally===false?[]:[{name:'finally-compat',run:(root:ts.Block)=>recoverReadableFinally(root,parameters)}]),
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
    return root;
}
function normalizeReadableBlock(body:ts.Block,parameters:readonly string[],moduleBindings:readonly string[],member:boolean):ts.Block {
    let root = body;
    {
        const bindings=facts(root,parameters),index=bindings.index;
        let changed=false;
        let reaching:ReturnType<typeof readableReachingWrites>|undefined;
        const sameSnapshot=(left:ts.Identifier,right:ts.Identifier):boolean=>{
          if(bindings.key(left.text,left)!==bindings.key(right.text,right)||bindings.at(left.text,left)?.nested)return false;
          const flow=reaching??=readableReachingWrites(root,bindings),a=flow.reads.get(left),b=flow.reads.get(right);
          return !!a&&!!b&&!a.has(null)&&a.size===b.size&&[...a].every(value=>b.has(value));
        };
        const knownModuleValue = (input: ts.Expression, at: ts.Node, seen = new Set<string>()): boolean => {
            const node = unwrap(input);
            if (!ts.isIdentifier(node) || seen.has(node.text))
                return false;
            const binding = bindings.at(node.text, node);
            if (moduleBindings.includes(node.text) && (!binding || binding.declarations.length === 0 && !binding.parameter))
                return true;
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
                        if (arg && knownModuleValue(arg, node) && ts.isIdentifier(unwrap(arg)) && isReadonlyAt((unwrap(arg) as ts.Identifier).text, node, bindings)) {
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
                            const sameReceiver = (ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee) && stable(receiver, node, bindings)) &&
                                (receiver.kind === ts.SyntaxKind.ThisKeyword && unwrap(callee.expression).kind === ts.SyntaxKind.ThisKeyword ||
                                    ts.isIdentifier(receiver) && ts.isIdentifier(unwrap(callee.expression)) && (unwrap(callee.expression) as ts.Identifier).text === receiver.text && (isReadonlyAt(receiver.text, node, bindings)||sameSnapshot(unwrap(callee.expression) as ts.Identifier,receiver)));
                            const standalone = (ts.isVoidExpression(receiver) && ts.isNumericLiteral(receiver.expression)) &&
                                ts.isIdentifier(callee) && callee.text !== 'eval' && isReadonlyAt(callee.text, node, bindings);
                            if ((sameReceiver || standalone) && ts.isArrayLiteralExpression(args) && !args.elements.some(element => ts.isSpreadElement(element) || ts.isOmittedExpression(element))) {
                                changed = true;
                                return ts.visitEachChild(f.createCallExpression(callee, undefined, args.elements), visit, context);
                            }
                        }
                    }
                    if(ts.isBinaryExpression(node)&&node.operatorToken.kind===ts.SyntaxKind.PlusToken&&ts.isStringLiteral(unwrap(node.left))&&ts.isStringLiteral(unwrap(node.right))){
                        changed=true;return f.createStringLiteral((unwrap(node.left)as ts.StringLiteral).text+(unwrap(node.right)as ts.StringLiteral).text);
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
                    return ts.visitEachChild(node, visit, context);
                };
                return node => ts.visitNode(node, visit) as ts.Block;
            }]);
        root = transformed.transformed[0]!;
        transformed.dispose();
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
