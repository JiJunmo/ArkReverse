import * as ts from 'typescript';
import { readableNodeEvidence, retainRewriteOrigins, type ReadableBindingIdentity, type ReadableNodeEvidenceEntry, type ReadableNodeOrigins, type ReadableOperationRange } from './readable-origins.js';
import type { SourceClassNameEvidenceV1 } from '@arkreverse/protocol';
import type { SourceFileSummary, SourceFunctionSummary } from './source-project.js';
import { ReadableRuntimeAst, LexicalBindings, copyExpression, markReadableEntity, readableEntity, isReferenceIdentifier, type LexicalBinding } from './readable-ast.js';
import { rewriteReadableAbi } from './readable-abi.js';
import { recoverReadableConstructor, recoverDerivedSuperCalls, recoverRestParameters } from './readable-constructor.js';
import { readableModuleInitializers } from './readable-entry.js';
import { readableLocalClassBases } from './readable-module-classes.js';
import { ReadableScopePlan, type ReadableFunctionScope } from './readable-scopes.js';
import { planReadableModule, readableClassNameEvidence, rewriteReadableModuleBlock } from './readable-module.js';
import { simplifyReadableBlock, normalizeExpressionLayout } from './readable-transforms.js';
interface ReadableNames {
    readonly classNames: ReadonlyMap<string, string>;
    readonly functionNames: ReadonlyMap<string, string>;
    readonly memberNames: ReadonlyMap<string, string>;
    readonly closureReferences: ReadonlyMap<string, string>;
    readonly referenceExpressions: ReadonlyMap<string, ts.Expression>;
}
export type ReadableNameOverrides = ReadonlyMap<string, string>;
/** Typed creation facts and body templates, not helper-call recognition. */
export interface DirectReadableInput {
    readonly bindingIdentities?: ReadonlyMap<string, ReadableBindingIdentity>;
    readonly nativeCells?: readonly { readonly cellId: string; readonly name: string }[];
    readonly importBindings?: readonly { readonly slot: number; readonly name: string; readonly native: boolean; readonly declaration?: 'eager' | 'lazy' | 'unobserved'; readonly kind: 'regular' | 'namespace'; readonly request: string }[];
    readonly localClassBases?: ReadonlyMap<string, string>;
    readonly classExpressions?: ReadonlySet<string>;
    readonly memberArities?: ReadonlyMap<string, number>;
    readonly derivedClasses?: ReadonlyMap<string, boolean>;
    readonly moduleDeclarationSlots?: ReadonlyMap<number, string>;
    readonly initializedDeclarationSlots?: ReadonlySet<number>;
    readonly moduleValueSlots?: ReadonlyMap<number, { readonly preferredName: string; readonly writeCount: number; readonly initializerOnly: boolean }>;
    readonly cellAliases?: ReadonlyMap<string, string>;
    readonly structuredStaticInitializerKeys?: ReadonlySet<string>;
    readonly nativeEnvironments?: boolean;
    readonly headerStatements?: readonly ts.Statement[];
    readonly bodies: ReadonlyMap<string, ts.FunctionDeclaration>;
    readonly initializers: ReadonlySet<string>;
    readonly declarationOrder: readonly string[];
    readonly scopes: ReadonlyMap<string, ReadableFunctionScope>;
    readonly nestedKeys: ReadonlySet<string>;
    readonly moduleClasses: ReadonlySet<string>;
    readonly creation: (node: ts.Node) => { readonly targetKey: string; readonly kind: 'class' | 'function' | 'method' } | undefined;
}
export interface ReadableAstMetrics {
    readonly runtimeHomeRegistrations?: number;
    readonly inputParses: number;
    readonly finalParses: number;
    readonly filePrints: number;
    readonly optimizationRounds: number;
    readonly optimizationBudgetHits: number;
}
export interface ReadableAstResult {
    readonly omittedEntityKeys?: ReadonlySet<string>;
    readonly unboundNativeCells?: readonly { readonly entityKey: string; readonly cellId: string }[];
    readonly operationRanges?: readonly ReadableOperationRange[];
    readonly text: string;
    readonly parsed: ts.SourceFile;
    readonly functionRanges: ReadonlyMap<string, {
        start: number;
        end: number;
    }>;
    readonly classRanges: ReadonlyMap<string, {
        start: number;
        end: number;
    }>;
    readonly scopes: readonly ReadableFunctionScope[];
    readonly classNames: readonly SourceClassNameEvidenceV1[];
    readonly importNames: ReadonlyMap<string, string>;
    readonly warnings: readonly string[];
    readonly metrics: ReadableAstMetrics;
}
interface EntityTag {
    readonly key: string;
    readonly kind: 'function' | 'class';
}
interface Locator {
    readonly tag: EntityTag;
    readonly syntax: ts.SyntaxKind;
    readonly name: string | null;
    readonly owner: string | null;
}
const cleanComment = (value: string) => value.replace(/[\r\n\u2028\u2029]/g, ' ');
const property = (value: string): ts.PropertyName => sourceIdentifier(value) ? ts.factory.createIdentifier(value) : ts.factory.createStringLiteral(value);
const propertyText = (name: ts.Node | undefined): string | null => name && (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) ? name.text : null;
const callName = (node: ts.CallExpression) => ts.isIdentifier(node.expression) ? node.expression.text : undefined;
export function readableClosureReferences(file: SourceFileSummary, overrides: ReadableNameOverrides = new Map()): ReadonlyMap<string, string> {
    return readableNames(file, overrides).closureReferences;
}
/** One runtime parse, AST-only rewrites, one file print and one shared final parse. */
export function renderReadableSource(file: SourceFileSummary, runtimeSource: string | ts.SourceFile, overrides: ReadableNameOverrides = new Map(), trailingComments: readonly string[] = [], origins?: ReadableNodeOrigins, direct?: DirectReadableInput): ReadableAstResult {
    const runtime = direct ? { source: runtimeSource as ts.SourceFile, reservedNames: new Set<string>(), implementations: new Map<string, ts.FunctionDeclaration>() } : new ReadableRuntimeAst(runtimeSource), f = ts.factory;
    const reservedNames = new Set(runtime.reservedNames);
    if (direct) for (const node of direct.bodies.values()) {
        const reserve = (child: ts.Node): void => { if (ts.isIdentifier(child)) reservedNames.add(child.text); ts.forEachChild(child, reserve); };
        if (node.body) reserve(node.body);
    }
    for (const name of ['__ark_registerNativeClass','__ark_nativeMethod','__ark_nativeMethods','__ark_nativeDescriptor',
        '__ark_nativeHomeSet','__ark_nativeHomeGet','__ark_nativeClassAdd']) reservedNames.add(name);
    const initializers = direct?.initializers ?? readableModuleInitializers(file, runtime.source);
    const names = readableNames(file, overrides, reservedNames, initializers);
    const localBases = direct ? direct.localClassBases ?? new Map<string, string>() : readableLocalClassBases(file, runtime.source);
    const scopePlan = direct ? { functions: direct.scopes, nestedKeys: direct.nestedKeys,
        canReferenceModuleClass: (key: string) => direct.moduleClasses.has(key), rewriteFunction: (block: ts.Block, _key: string) => block } :
        ReadableScopePlan.build(file, runtime.source, [...names.classNames.values(), ...names.functionNames.values(), ...names.memberNames.values()]);
    const modulePlan = planReadableModule(file, runtime.source, new Map([...names.classNames, ...names.functionNames, ...names.memberNames]), direct?.creation, direct?.importBindings, direct?.moduleDeclarationSlots, direct?.moduleValueSlots);
    const classNames = readableClassNameEvidence(file, modulePlan, names.classNames), warnings = [...modulePlan.warnings], optimization = { rounds: 0, budgetHits:0 };
    const summaries = new Map([...file.functions, ...file.internalFunctions, ...file.classes.flatMap(cls => [cls.constructor, ...cls.methods])].map(fn => [fn.id, fn]));
    const active = new Set<string>();
    const omittedEntityKeys = new Set<string>();
    const tag = <T extends ts.Node>(node: T, key: string, kind: EntityTag['kind'] = 'function'): T => markReadableEntity(node, { key, kind });
    const note = <T extends ts.Node>(node: T, text: string): T => ts.addSyntheticLeadingComment(node, ts.SyntaxKind.SingleLineCommentTrivia, ' ' + cleanComment(text), true);
    const implementation = (fn: SourceFunctionSummary): ts.FunctionDeclaration | undefined => direct ? direct.bodies.get(fn.id) : fn.emittedName === null ? undefined : runtime.implementations.get(fn.emittedName);
    const async = (node: ts.FunctionDeclaration) => node.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.AsyncKeyword) ? [f.createModifier(ts.SyntaxKind.AsyncKeyword)] : undefined;
    const holeInitializedNames = new Set(
        [...(direct?.classExpressions ?? [])].flatMap(key => {
            const name = names.classNames.get(key);
            return name ? [name] : [];
        }),
    );
    const valueSlotNames = new Set(modulePlan.valueSlots?.values() ?? []);
    const bindingIdentities = direct && new Map(direct.bindingIdentities);
    if (bindingIdentities) for (const [slotIndex, name] of modulePlan.valueSlots ?? []) {
        bindingIdentities.set(name, { name, kind: 'module-local-slot', liveBinding: true,
            readonly: false, hasTdz: true, hoisted: false, slotIndex });
    }
    const nativeModuleBindings = [
        ...modulePlan.externalSlots.values(),
        ...modulePlan.namespaces.values(),
        ...[...modulePlan.localSlots.values()].filter(name => !holeInitializedNames.has(name) && !valueSlotNames.has(name)),
    ];
    const body = (fn: SourceFunctionSummary): {
        block: ts.Block;
        parameters: readonly ts.ParameterDeclaration[];
    } | undefined => {
        const original = implementation(fn);
        if (!original?.body)
            return;
        let block = scopePlan.rewriteFunction(original.body, fn.id);
        block = rewriteReadableModuleBlock(block, modulePlan, fn.id, original, {
            holeInitializedNames,
            ...(direct ? { initializedDeclarationSlots: direct.initializedDeclarationSlots ?? new Set<number>() } : {}),
        });
        const rewritten = f.updateFunctionDeclaration(original, original.modifiers, original.asteriskToken, original.name, original.typeParameters, original.parameters, original.type, block);
        const cls = fn.memberKind === 'constructor' ? file.classes.find(value => value.constructor.id === fn.id) : undefined;
        const derived = direct?.derivedClasses?.get(fn.id) ?? (!!cls?.baseClass || !!cls && localBases.has(cls.constructor.id));
        const self = names.referenceExpressions.get(fn.id) ?? f.createIdentifier(names.functionNames.get(fn.id) ?? 'recovered');
        const abi = rewriteReadableAbi(rewritten, self, { derivedConstructor: derived });
        block = abi.body;
        let parameters = abi.parameters;
        const localBindings = new LexicalBindings(f.updateFunctionDeclaration(rewritten, rewritten.modifiers, rewritten.asteriskToken, rewritten.name, rewritten.typeParameters, parameters, rewritten.type, block));
        // Child bodies are inserted as nodes after each child's own rewrites. No text rule ever sees them.
        const result = ts.transform(block, [context => {
                const visit: ts.Visitor = node => {
                    if (ts.isFunctionLike(node))
                        return node;
                    const creation = direct?.creation(node);
                    if (creation) {
                        if (creation.kind === 'class' && direct?.classExpressions?.has(creation.targetKey)) {
                            const cls = file.classes.find(cls => cls.constructor.id === creation.targetKey);
                            if (!cls || !ts.isCallExpression(node) || !node.arguments[0]) throw new Error('Missing class creation/base facts');
                            return f.createAssignment(f.createIdentifier(names.classNames.get(creation.targetKey)!),
                                buildClass(cls, true, node.arguments[0]) as ts.ClassExpression);
                        }
                        if (creation.kind === 'function' && scopePlan.nestedKeys.has(creation.targetKey) && !active.has(creation.targetKey)) {
                            const summary = summaries.get(creation.targetKey), child = summary && buildFunction(summary, true);
                            if (child) return direct?.nativeEnvironments && needsEnvironmentSnapshot(child) ? f.createCallExpression(f.createParenthesizedExpression(
                                f.createArrowFunction(undefined, undefined, [f.createParameterDeclaration(undefined, undefined, '__ark_capturedEnvironment')], undefined, undefined,
                                    f.createParenthesizedExpression(child))), undefined, [f.createIdentifier('__ark_env')]) : f.createParenthesizedExpression(child);
                        } else {
                            const reference = names.referenceExpressions.get(creation.targetKey);
                            if (reference) return copyExpression(reference, context);
                        }
                        throw new Error('Creation plan could not place ' + creation.targetKey);
                    }
                    if (!direct && ts.isCallExpression(node) && ts.isIdentifier(node.expression) && !localBindings.reference(node.expression) && node.arguments[0] && ts.isStringLiteral(node.arguments[0])) {
                        const key = node.arguments[0].text, helper = callName(node);
                        if (helper === '__ark_createClosure' && scopePlan.nestedKeys.has(key) && !active.has(key)) {
                            const summary = summaries.get(key);
                            if (summary) {
                                const child = buildFunction(summary, true);
                                if (child)
                                    return f.createParenthesizedExpression(child);
                            }
                        }
                        if (helper === '__ark_createClass' && scopePlan.canReferenceModuleClass(key)) {
                            const reference = names.referenceExpressions.get(key);
                            if (reference)
                                return copyExpression(reference, context);
                        }
                    }
                    return ts.visitEachChild(node, visit, context);
                };
                return root => ts.visitNode(root, visit) as ts.Block;
            }]);
        block = result.transformed[0]!;
        result.dispose();
        if (direct?.cellAliases?.size) {
            const aliasBindings = new LexicalBindings(f.updateFunctionDeclaration(rewritten, rewritten.modifiers, rewritten.asteriskToken, rewritten.name, rewritten.typeParameters, parameters, rewritten.type, block));
            const aliasResult = ts.transform(block, [context => {
                const visit: ts.Visitor = node => retainRewriteOrigins(node, rewrite(node));
                const rewrite: ts.Visitor = node => {
                    if (ts.isFunctionLike(node) || ts.isClassLike(node)) return node;
                    if (ts.isIdentifier(node) && isReferenceIdentifier(node, aliasBindings.index.parent(node)) &&
                        !aliasBindings.reference(node) && direct.cellAliases!.has(node.text)) {
                        const targetKey = direct.cellAliases!.get(node.text)!;
                        const resolvedName = names.classNames.get(targetKey) ?? names.functionNames.get(targetKey);
                        if (resolvedName) return f.createIdentifier(resolvedName);
                    }
                    return ts.visitEachChild(node, visit, context);
                };
                return root => ts.visitNode(root, visit) as ts.Block;
            }]);
            block = aliasResult.transformed[0]!;
            aliasResult.dispose();
        }
        const rest = recoverRestParameters(block, parameters);
        block = rest.body;
        parameters = rest.parameters;
        if (fn.memberKind !== 'constructor' || !derived) {
            block = recoverThisCaptures(block, parameters);
        }
        if (direct?.nativeEnvironments) {
            let usesEnvironment = false;
            const scan = (node: ts.Node): void => {
                if (ts.isFunctionLike(node)) return;
                if (ts.isIdentifier(node) && node.text === '__ark_env') usesEnvironment = true;
                ts.forEachChild(node, scan);
            }; scan(block);
            if (usesEnvironment) {
                const scope = direct.scopes.get(fn.id);
                const initial = direct.initializers.has(fn.id) ? f.createNull() :
                    f.createIdentifier(scope?.placement === 'nested' ? '__ark_capturedEnvironment' : '__ark_moduleEnvironment');
                block = f.updateBlock(block, [f.createVariableStatement(undefined, f.createVariableDeclarationList([
                    f.createVariableDeclaration('__ark_env', undefined, undefined, initial),
                ], ts.NodeFlags.Let)), ...block.statements]);
            }
        }
        block = simplifyReadableBlock(block, parameters.flatMap(parameter => ts.isIdentifier(parameter.name) ? [parameter.name.text] : []), nativeModuleBindings, fn.memberKind === 'method' || fn.memberKind === 'static-method' || fn.memberKind === 'getter' || fn.memberKind === 'setter' || fn.memberKind === 'constructor', optimization, { recoverFinally: !direct, thisInitialized: ['method','static-method','getter','setter'].includes(fn.memberKind) || (fn.memberKind === 'constructor' && !derived), methodSelf: self, ...(origins ? { origins } : {}), ...(bindingIdentities ? { bindingIdentities } : {}) });
        if (fn.memberKind === 'constructor') {
            const cls = file.classes.find(value => value.constructor.id === fn.id);
            const ctorSelf = names.referenceExpressions.get(fn.id) ?? self;
            if (cls && readableInheritance(cls, names, modulePlan.importNames, localBases).expression)
                block = recoverReadableConstructor(block, parameters, ctorSelf);
        }
        if (derived) block = recoverDerivedSuperCalls(block, parameters, self);
        if (fn.memberKind === 'constructor' && block.statements.length === 1 && ts.isReturnStatement(block.statements[0]!) && block.statements[0].expression?.kind === ts.SyntaxKind.ThisKeyword)
            block = f.createBlock([], false);
        return { block, parameters };
    };
    function buildFunction(fn: SourceFunctionSummary, nested: true): ts.FunctionExpression | undefined;
    function buildFunction(fn: SourceFunctionSummary, nested?: false): ts.FunctionDeclaration | undefined;
    function buildFunction(fn: SourceFunctionSummary, nested = false): ts.FunctionDeclaration | ts.FunctionExpression | undefined {
        if (active.has(fn.id))
            return;
        active.add(fn.id);
        try {
            const original = implementation(fn), parts = body(fn);
            if (!original || !parts)
                return;
            const name = names.functionNames.get(fn.id) ?? functionIdentifier(fn, 1);
            const node = nested ? f.createFunctionExpression(async(original), original.asteriskToken, name, undefined, parts.parameters, undefined, parts.block) :
                f.createFunctionDeclaration(async(original), original.asteriskToken, name, undefined, parts.parameters, undefined, parts.block);
            if (!nested && name !== fn.symbolName && fn.memberKind !== 'anonymous' && !fn.symbolName.startsWith('匿名函数'))
                note(node, '原始函数名：' + JSON.stringify(fn.symbolName));
            return tag(node, fn.id);
        }
        finally {
            active.delete(fn.id);
        }
    }
    const statements: ts.Statement[] = [...modulePlan.headerStatements, ...direct?.headerStatements ?? []];
    if (modulePlan.valueSlots?.size) statements.push(f.createVariableStatement(undefined,
        f.createVariableDeclarationList([...new Set(modulePlan.valueSlots.values())].map(name =>
            f.createVariableDeclaration(name, undefined, undefined, undefined)), ts.NodeFlags.Let)));
    if (direct?.classExpressions?.size) statements.push(f.createVariableStatement(undefined,
        f.createVariableDeclarationList([...direct.classExpressions].map(key => f.createVariableDeclaration(
            names.classNames.get(key)!, undefined, undefined, f.createIdentifier('__ark_hole'))), ts.NodeFlags.Let)));
    // Class declarations have a temporal dead zone. Stable dependency order is required even
    // when the source catalog is alphabetically sorted. Initializer bodies retain their identity.
    const orderedClasses: SourceFileSummary['classes'][number][] = [], ordered = new Set<string>(), ordering = new Set<string>();
    const orderClass = (cls: SourceFileSummary['classes'][number]): void => {
        if (ordered.has(cls.constructor.id) || ordering.has(cls.constructor.id)) return;
        ordering.add(cls.constructor.id);
        const parent = file.classes.find(candidate => candidate.constructor.id ===
            (cls.baseClass?.targetFunctionId ?? localBases.get(cls.constructor.id)));
        if (parent) orderClass(parent);
        ordering.delete(cls.constructor.id); ordered.add(cls.constructor.id); orderedClasses.push(cls);
    };
    const inlinedNodeOwners = new WeakMap<ts.Node, string>();
    const markInlined = <T extends ts.Node>(node: T, entityKey: string): T => {
        inlinedNodeOwners.set(node, entityKey);
        return node;
    };
    const classOrder = direct ? [...file.classes].sort((a, b) => direct.declarationOrder.indexOf(a.constructor.id) - direct.declarationOrder.indexOf(b.constructor.id)) : file.classes;
    classOrder.forEach(orderClass);
    function buildClass(cls: SourceFileSummary['classes'][number], expression = false, base?: ts.Expression): ts.ClassDeclaration | ts.ClassExpression {
        const className = names.classNames.get(cls.constructor.id)!, members: ts.ClassElement[] = [];
        for (const fn of [cls.constructor, ...cls.methods]) {
            active.add(fn.id);
            let parts: ReturnType<typeof body>;
            try {
                parts = body(fn);
            }
            finally {
                active.delete(fn.id);
            }
            if (!parts)
                continue;
            const arity = direct?.memberArities?.get(fn.id);
            if (arity !== undefined && arity < parts.parameters.length && parts.parameters.every(parameter => ts.isIdentifier(parameter.name) && !parameter.dotDotDotToken)) {
                if (fn.memberKind === 'setter' && arity === 0 && parts.parameters.length === 1) {
                    const parameter = parts.parameters[0]!;
                    parts = { ...parts, parameters: [f.updateParameterDeclaration(parameter, parameter.modifiers, parameter.dotDotDotToken,
                        parameter.name, parameter.questionToken, parameter.type, f.createVoidZero())] };
                } else {
                    const extra = parts.parameters.slice(arity).map((parameter, index) => f.createVariableDeclaration(
                        parameter.name, undefined, undefined, f.createElementAccessExpression(f.createIdentifier('arguments'), arity + index)));
                    parts = { parameters: parts.parameters.slice(0, arity), block: f.updateBlock(parts.block,
                        [f.createVariableStatement(undefined, f.createVariableDeclarationList(extra, ts.NodeFlags.Let)), ...parts.block.statements]) };
                }
            }
            const original = implementation(fn)!, memberName = names.memberNames.get(fn.id) ?? fn.symbolName;
            if (fn.symbolName === 'static_initializer' && direct?.structuredStaticInitializerKeys?.has(fn.id)) {
                const isVoidZero = (expr: ts.Expression): boolean => ts.isVoidExpression(expr) &&
                    ts.isNumericLiteral(expr.expression) && expr.expression.text === '0' ||
                    ts.isIdentifier(expr) && expr.text === 'undefined';
                const extractDefineOwn = (stmt: ts.Statement): { prop: string; value: ts.Expression } | null => {
                    if (!ts.isExpressionStatement(stmt) || !ts.isCallExpression(stmt.expression) ||
                        !ts.isIdentifier(stmt.expression.expression) || stmt.expression.expression.text !== '__ark_defineOwn' ||
                        stmt.expression.arguments.length !== 3 || stmt.expression.arguments[0]!.kind !== ts.SyntaxKind.ThisKeyword) return null;
                    const keyArg = stmt.expression.arguments[1]!;
                    if (!ts.isStringLiteral(keyArg) && !ts.isNumericLiteral(keyArg)) return null;
                    return { prop: keyArg.text, value: stmt.expression.arguments[2]! };
                };
                const defines = parts.block.statements.map(extractDefineOwn);
                if (parts.block.statements.length > 0 && defines.every((d): d is { prop: string; value: ts.Expression } => d !== null)) {
                    for (const item of defines) members.push(markInlined(f.createPropertyDeclaration(
                        [f.createModifier(ts.SyntaxKind.StaticKeyword)], property(item.prop), undefined, undefined,
                        isVoidZero(item.value) ? undefined : item.value), fn.id));
                } else {
                    const rewritten = parts.block.statements.map(stmt => {
                        const item = extractDefineOwn(stmt);
                        if (!item) return stmt;
                        const lhs = sourceIdentifier(item.prop) ?
                            f.createPropertyAccessExpression(f.createThis(), item.prop) :
                            f.createElementAccessExpression(f.createThis(), f.createStringLiteral(item.prop));
                        return f.createExpressionStatement(f.createAssignment(lhs, item.value));
                    });
                    if (rewritten.length) members.push(markInlined(f.createClassStaticBlockDeclaration(f.updateBlock(parts.block, rewritten)), fn.id));
                }
                omittedEntityKeys.add(fn.id);
                continue;
            }
            const modifiers = fn.memberKind === 'static-method' || fn.staticMember ? [f.createModifier(ts.SyntaxKind.StaticKeyword), ...async(original) ?? []] : async(original);
            const node = fn.memberKind === 'constructor' ? f.createConstructorDeclaration(undefined, parts.parameters, parts.block) :
                fn.memberKind === 'getter' ? f.createGetAccessorDeclaration(modifiers, property(memberName), parts.parameters, undefined, parts.block) :
                    fn.memberKind === 'setter' ? f.createSetAccessorDeclaration(modifiers, property(memberName), parts.parameters, parts.block) :
                        f.createMethodDeclaration(modifiers, original.asteriskToken, property(memberName), undefined, undefined, parts.parameters, undefined, parts.block);
            if (fn.memberKind !== 'constructor' && memberName !== fn.symbolName)
                note(node, '原始方法名：' + JSON.stringify(fn.symbolName));
            members.push(tag(node, fn.id));
        }
        const inheritance = readableInheritance(cls, names, modulePlan.importNames, localBases);
        const localParent = names.classNames.get(localBases.get(cls.constructor.id) ?? '');
        const hasBase = direct?.derivedClasses?.get(cls.constructor.id) ?? (!!cls.baseClass || localBases.has(cls.constructor.id));
        const parent = expression ? hasBase ?
            localParent ? f.createIdentifier(localParent) : base : undefined : localParent ? f.createIdentifier(localParent) : inheritance.expression;
        const heritage = parent ? [f.createHeritageClause(ts.SyntaxKind.ExtendsKeyword, [f.createExpressionWithTypeArguments(parent, undefined)])] : undefined;
        const node = tag(expression ? f.createClassExpression(undefined, className, undefined, heritage, members) :
            f.createClassDeclaration(undefined, className, undefined, heritage, members), cls.constructor.id, 'class');
        const publicNames = classNames.find(fact => fact.constructorEntityKey === cls.constructor.id)!.publicNames;
        if (publicNames.length)
            note(node, `公开导出名：${publicNames.map(name => JSON.stringify(name)).join(', ')}（模块槽已确认；不等同于原始声明名）`);
        if (className !== cls.name)
            note(node, '原始类名：' + JSON.stringify(cls.name));
        if (inheritance.note && !expression)
            note(node, inheritance.note);
        return node;
    }
    for (const cls of orderedClasses) if (!direct?.classExpressions?.has(cls.constructor.id)) statements.push(buildClass(cls) as ts.ClassDeclaration);
    const initializerNodes: { fn: SourceFunctionSummary; label: string; node: ts.FunctionDeclaration }[] = [];
    for (const [label, functions] of [['顶层函数', file.functions], ['内部与匿名函数', file.internalFunctions.filter(fn => !scopePlan.nestedKeys.has(fn.id))]] as const) {
        let first = true;
        for (const fn of functions) {
            const node = buildFunction(fn);
            if (node) {
                if (initializers.has(fn.id) && direct) {
                    initializerNodes.push({ fn, label, node });
                    continue;
                }
                if (first)
                    note(node, label);
                statements.push(node);
                first = false;
            }
        }
    }
    const isNameReferenced = (targetName: string, nodes: readonly ts.Node[]): boolean => {
        let found = false;
        const scan = (node: ts.Node): void => {
            if (found) return;
            if (ts.isIdentifier(node) && node.text === targetName) { found = true; return; }
            ts.forEachChild(node, scan);
        };
        nodes.forEach(scan);
        return found;
    };
    let footerStatements: ts.Statement[] = [...modulePlan.footerStatements];
    for (const item of initializerNodes) {
        const fnName = item.node.name?.text;
        const referenced = fnName ? isNameReferenced(fnName, statements) ||
            initializerNodes.some(other => other !== item && isNameReferenced(fnName, [other.node])) : true;
        if (!referenced && item.node.body && direct?.moduleValueSlots?.size && modulePlan.valueSlots?.size) {
            const flattened = flattenValueInitializer(item.node.body, modulePlan.valueSlots, direct.moduleValueSlots, statements, footerStatements);
            if (flattened) {
                footerStatements = flattened.footerStatements;
                for (const emittedStmt of flattened.emittedStatements) {
                    markInlined(emittedStmt, item.fn.id);
                    statements.push(emittedStmt);
                }
                omittedEntityKeys.add(item.fn.id);
                continue;
            }
        }
        note(item.node, item.label);
        statements.push(item.node);
    }
    if (direct) {
        const rank = new Map(direct.declarationOrder.map((key, index) => [key, index]));
        const positions = statements.flatMap((node, index) => rank.has(readableEntity(node)?.key ?? '') ? [index] : []);
        const orderedNodes = positions.map(index => statements[index]!).sort((a, b) => rank.get(readableEntity(a)!.key)! - rank.get(readableEntity(b)!.key)!);
        positions.forEach((index, i) => { statements[index] = orderedNodes[i]!; });
        for (const key of rank.keys()) if (!orderedNodes.some(node => readableEntity(node)?.key === key))
            throw new Error('Creation declaration missing: ' + key);
    }
    statements.push(...footerStatements);
    if (trailingComments.length) {
        const notes = f.createNotEmittedStatement(runtime.source);
        for (const message of trailingComments)
            note(notes, message);
        statements.push(notes);
    }
    if (!statements.length)
        statements.push(f.createNotEmittedStatement(runtime.source));
    const leading = ts.getSyntheticLeadingComments(statements[0]!);
    ts.setSyntheticLeadingComments(statements[0]!, undefined);
    for (const message of ['ArkReverse 可读源码视图', '原始模块：' + file.moduleName, '名字、字符串和函数关系来自字节码；无法确定的捕获环境仍以 __ark_env 表示。', '“底层实现”视图保留完整运行辅助代码和实体注册关系。', ...modulePlan.warnings])
        note(statements[0]!, message);
    if (leading)
        ts.setSyntheticLeadingComments(statements[0]!, [...ts.getSyntheticLeadingComments(statements[0]!) ?? [], ...leading]);
    let outputFile = formatMultilineStringLiterals(f.updateSourceFile(runtime.source, statements), inlinedNodeOwners);
    const runtimeHomeRegistrations = 0;
    const functionLocators = new Map<number, Locator>(), classLocators = new Map<number, Locator>();
    const inlinedNodeLocators = new Map<number, { syntax: ts.SyntaxKind; entityKey: string }>();
    let functionOrdinal = 0, classOrdinal = 0, statementOrdinal = 0, inlinedOrdinal = 0;
    const isInlinedAnchor = (node: ts.Node) =>
        ts.isVariableStatement(node) || ts.isPropertyDeclaration(node) || ts.isClassStaticBlockDeclaration(node);
    const operationLocators = new Map<number, { syntax: ts.SyntaxKind; owner: string | null; functionEntityKey: string; evidence: ReturnType<ReadableNodeOrigins['get']> }>();
    const operationRanges: ReadableOperationRange[] = [];
    const declarationLocators = new Map<number, ReturnType<ReadableNodeOrigins['get']>>();
    const statementShape: { kind: ts.SyntaxKind; owner: string | null }[] = [];
    let shapeMatches = true;
    // isStatement(Block) depends on parent pointers, which factory trees do not retain after edits.
    const originAnchor = (node: ts.Node) => ts.isStatement(node) && !ts.isBlock(node) || ts.isParameter(node);
    const evidenceForStatement = (node: ts.Node) => {
        const evidence: ReturnType<ReadableNodeOrigins['get']>[number][] = [];
        const scan = (current: ts.Node): void => {
            evidence.push(...readableNodeEvidence(current, origins!));
            ts.forEachChild(current, child => {
                if (!ts.isFunctionLike(child) && !ts.isStatement(child) && !ts.isBlock(child)) scan(child);
            });
        };
        scan(node);
        return evidence;
    };
    const collect = (node: ts.Node, owner: string | null): void => {
        const entity = readableEntity(node);
        if (ts.isFunctionLike(node)) {
            if (entity)
                functionLocators.set(functionOrdinal, { tag: entity, syntax: node.kind, name: propertyText(node.name), owner });
            functionOrdinal++;
            if (entity)
                owner = entity.key;
        }
        if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) {
            if (entity)
                classLocators.set(classOrdinal, { tag: entity, syntax: node.kind, name: propertyText(node.name), owner });
            classOrdinal++;
        }
        if (isInlinedAnchor(node)) {
            const inlinedKey = inlinedNodeOwners.get(node);
            if (inlinedKey) inlinedNodeLocators.set(inlinedOrdinal, { syntax: node.kind, entityKey: inlinedKey });
            inlinedOrdinal++;
        }
        if (originAnchor(node)) {
            statementShape.push({ kind: node.kind, owner });
            if (entity && (ts.isClassDeclaration(node) || ts.isFunctionDeclaration(node))) {
                const evidence = origins?.declaration?.(entity.key);
                if (evidence?.length) declarationLocators.set(statementOrdinal, evidence);
            }
            if (origins && owner) {
                const evidence = evidenceForStatement(node).filter(item => item.functionEntityKey === owner);
                if (evidence.length) operationLocators.set(statementOrdinal, { syntax: node.kind, owner, functionEntityKey: owner, evidence });
            } else if (origins && !owner && omittedEntityKeys.size) {
                const evidence = evidenceForStatement(node).filter(item => omittedEntityKeys.has(item.functionEntityKey));
                if (evidence.length) {
                    const fnKey = evidence[0]!.functionEntityKey;
                    const sameFn = evidence.filter(item => item.functionEntityKey === fnKey);
                    operationLocators.set(statementOrdinal, { syntax: node.kind, owner: null, functionEntityKey: fnKey, evidence: sameFn });
                }
            }
            statementOrdinal++;
        }
        ts.forEachChild(node, child => collect(child, owner));
    };
    collect(outputFile, null);
    normalizeExpressionLayout(outputFile);
    const text = ts.createPrinter({ newLine: ts.NewLineKind.LineFeed }).printFile(outputFile);
    const parsed = ts.createSourceFile('readable.js', text, ts.ScriptTarget.ES2022, true, ts.ScriptKind.JS);
    const functionRanges = new Map<string, {
        start: number;
        end: number;
    }>(), classRanges = new Map<string, {
        start: number;
        end: number;
    }>();
    functionOrdinal = 0;
    classOrdinal = 0;
    statementOrdinal = 0;
    inlinedOrdinal = 0;
    const appendRange = (node: ts.Node, functionEntityKey: string,
        evidence: ReturnType<ReadableNodeOrigins['get']>, declaration = false): void => {
        operationRanges.push({
            functionEntityKey,
            operationIds: [...new Set(evidence.flatMap(item => item.operationIds))],
            originSetIds: [...new Set(evidence.flatMap(item => item.originSetIds))],
            bindingIds: [...new Set(evidence.flatMap(item => item.bindingIds))],
            cellIds: [...new Set(evidence.flatMap(item => item.cellIds))],
            start: node.getStart(parsed), end: node.end, precision: 'region',
            ...(declaration ? { declaration: true } : {}),
        });
    };
    const locate = (node: ts.Node, owner: string | null): void => {
        if (ts.isFunctionLike(node)) {
            const locator = functionLocators.get(functionOrdinal++);
            if (locator) {
                if (locator.syntax === node.kind && locator.name === propertyText(node.name) && locator.owner === owner) {
                    functionRanges.set(locator.tag.key, { start: node.getStart(parsed), end: node.end });
                    owner = locator.tag.key;
                }
                else
                    warnings.push(`函数 ${locator.tag.key} 的结构位置无法对齐，未生成虚假跨度。`);
            }
        }
        if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) {
            const locator = classLocators.get(classOrdinal++);
            if (locator && node.name && locator.name === node.name.text)
                classRanges.set(locator.tag.key, { start: node.name.getStart(parsed), end: node.name.end });
        }
        if (isInlinedAnchor(node)) {
            const inlined = inlinedNodeLocators.get(inlinedOrdinal++);
            if (inlined && inlined.syntax === node.kind) {
                const start = node.getStart(parsed);
                const end = node.end;
                const prev = functionRanges.get(inlined.entityKey);
                functionRanges.set(inlined.entityKey, prev
                    ? { start: Math.min(prev.start, start), end: Math.max(prev.end, end) }
                    : { start, end });
            }
        }
        if (originAnchor(node)) {
            const shape = statementShape[statementOrdinal];
            if (!shape || shape.kind !== node.kind || shape.owner !== owner) shapeMatches = false;
            const locator = operationLocators.get(statementOrdinal);
            if (locator && locator.syntax === node.kind && locator.owner === owner)
                appendRange(node, locator.functionEntityKey, locator.evidence);
            const declarations = declarationLocators.get(statementOrdinal++);
            if (declarations && shape?.kind === node.kind && shape.owner === owner &&
                (ts.isClassDeclaration(node) || ts.isFunctionDeclaration(node)) && node.name) {
                const byOwner = new Map<string, ReadableNodeEvidenceEntry[]>();
                for (const item of declarations) {
                    const entries = byOwner.get(item.functionEntityKey) ?? [];
                    entries.push(item);
                    byOwner.set(item.functionEntityKey, entries);
                }
                const name = node.name;
                for (const [fn, entries] of byOwner) appendRange(name, fn, entries, true);
            }
        }
        ts.forEachChild(node, child => locate(child, owner));
    };
    locate(parsed, null);
    if (!shapeMatches || statementOrdinal !== statementShape.length) {
        operationRanges.length = 0;
        if (origins) warnings.push('可读语法节点与最终文本未完整对齐，来源定位降为函数级。');
    }
    const scopes = [...scopePlan.functions.values()].map(scope => ({ ...scope, creationSites: scope.creationSites.map(site => ({
        ...site, offsetKind: typeof runtimeSource === 'string' ? 'source-utf16' as const : 'ast-order' as const,
    })) }));
    const unboundNativeCells: { entityKey: string; cellId: string }[] = [];
    if (direct?.nativeCells?.length) {
        const wrapper = f.createFunctionDeclaration(undefined, undefined, '__ark_scopeCheck', undefined, [], undefined, f.createBlock([...parsed.statements]));
        const lexical = new LexicalBindings(wrapper), cells = new Map(direct.nativeCells.map(cell => [cell.name, cell.cellId]));
        const check = (node: ts.Node): void => {
            if (ts.isIdentifier(node) && cells.has(node.text) && isReferenceIdentifier(node, node.parent) && !lexical.reference(node)) {
                const offset = node.getStart(parsed), owner = [...functionRanges].filter(([,r]) => offset >= r.start && offset < r.end)
                    .sort((a,b) => (a[1].end-a[1].start)-(b[1].end-b[1].start))[0];
                if (owner) unboundNativeCells.push({ entityKey: owner[0], cellId: cells.get(node.text)! });
            }
            ts.forEachChild(node, check);
        }; check(parsed);
    }
    return { text, parsed, functionRanges, classRanges, operationRanges, scopes, classNames, importNames: modulePlan.importNames, warnings, unboundNativeCells,
        ...(omittedEntityKeys.size ? { omittedEntityKeys } : {}),
        metrics: { inputParses: typeof runtimeSource === 'string' ? 1 : 0, finalParses: 1, filePrints: 1, optimizationRounds: optimization.rounds,
          optimizationBudgetHits:optimization.budgetHits, runtimeHomeRegistrations } };
}

/** A native closure needs a frame snapshot only if it still reads runtime state.
 * Ordinary recovered cells already have the language's per-allocation binding. */
function needsEnvironmentSnapshot(node: ts.FunctionExpression): boolean {
    const bindings = new LexicalBindings(node); let needed = false;
    const visit = (child: ts.Node): void => {
        if (ts.isIdentifier(child) && child.text === '__ark_capturedEnvironment' &&
            isReferenceIdentifier(child, bindings.index.parent(child)) && !bindings.reference(child)) needed = true;
        if (!needed) ts.forEachChild(child, visit);
    }; visit(node); return needed;
}

/** Serializable metadata beside the final text; no AST or duplicate source text is stored. */
export interface ReadableSourceMetadata {
    readonly importRecovery?: { readonly nativeReads: number; readonly removedChecks: number; readonly lazyReads: number; readonly compactReads: number; readonly retainedChecks: number; readonly unobservedBindings: number };
    readonly importBindings?: readonly { readonly bindingId: string; readonly owner: string; readonly slot: number; readonly localName: string; readonly name: string; readonly descriptorName?: string; readonly importedName: string; readonly request: string; readonly kind: 'regular' | 'namespace'; readonly native: boolean; readonly declaration: 'eager' | 'lazy' | 'unobserved' }[];
    readonly importEvents?: readonly { readonly functionId: string; readonly operationId: string; readonly bindingId: string; readonly lazy: boolean; readonly representation: 'native' | 'deferred'; readonly checkOperationId: string | null; readonly checkOperationIds: readonly string[]; readonly fusedCheck: boolean; readonly reason: 'native-binding' | 'lazy-read' | 'guard-order-retained' }[];
    readonly organization?: { readonly strategy: string; readonly reasons: readonly string[]; readonly directCreations: number; readonly scopeHelperInference: boolean };
    readonly operationRanges?: readonly ReadableOperationRange[];
    readonly bindingDiagnostics?: readonly {
        readonly code: string;
        readonly functionEntityKey: string | null;
        readonly operationId: string | null;
    }[];
    readonly functionRanges: readonly (readonly [string, { readonly start: number; readonly end: number }])[];
    readonly classRanges: readonly (readonly [string, { readonly start: number; readonly end: number }])[];
    readonly scopes: ReadableAstResult['scopes'];
    readonly classNames: ReadableAstResult['classNames'];
    readonly importNames: readonly (readonly [string, string])[];
    readonly warnings: readonly string[];
    readonly omittedEntityKeys?: readonly string[];
    readonly metrics: ReadableAstMetrics;
}
export function readableSourceMetadata(result: ReadableAstResult): ReadableSourceMetadata {
    return { ...(result.operationRanges ? { operationRanges: result.operationRanges } : {}), functionRanges: [...result.functionRanges], classRanges: [...result.classRanges], scopes: result.scopes,
        classNames: result.classNames, importNames: [...result.importNames], warnings: result.warnings,
        ...(result.omittedEntityKeys?.size ? { omittedEntityKeys: [...result.omittedEntityKeys] } : {}), metrics: result.metrics };
}
export function restoreReadableSource(text: string, metadata: ReadableSourceMetadata): ReadableAstResult {
    const { omittedEntityKeys, ...rest } = metadata;
    return { ...rest, text, parsed: ts.createSourceFile('readable.js', text, ts.ScriptTarget.ES2022, true, ts.ScriptKind.JS),
        functionRanges: new Map(metadata.functionRanges), classRanges: new Map(metadata.classRanges), importNames: new Map(metadata.importNames),
        ...(omittedEntityKeys?.length ? { omittedEntityKeys: new Set(omittedEntityKeys) } : {}) };
}
export function renderReadableSourceFile(file: SourceFileSummary, runtimeSource: string, overrides: ReadableNameOverrides = new Map(), onFunction?: (key: string, start: number, end: number) => void, onClass?: (key: string, start: number, end: number) => void, onImports?: (names: ReadonlyMap<string, string>, warnings: readonly string[]) => void, onScopes?: (facts: readonly ReadableFunctionScope[]) => void, onClassNames?: (facts: readonly SourceClassNameEvidenceV1[]) => void): string {
    const result = renderReadableSource(file, runtimeSource, overrides);
    for (const [key, range] of result.functionRanges)
        onFunction?.(key, range.start, range.end);
    for (const [key, range] of result.classRanges)
        onClass?.(key, range.start, range.end);
    onImports?.(result.importNames, result.warnings);
    onScopes?.(result.scopes);
    onClassNames?.(result.classNames);
    return result.text;
}
/** Compatibility entry: selecting a function never invokes another rewriting engine. */
export function renderReadableFunction(fn: SourceFunctionSummary, runtimeSource: string, anonymousIndex = 1, preferredName?: string, _closureReferences: ReadonlyMap<string, string> = new Map(), fileContext?: SourceFileSummary): string {
    const file = fileContext ?? { id: fn.sourceFileId ?? fn.id, path: fn.sourcePath, name: fn.sourcePath.split('/').at(-1) ?? 'source.js', moduleName: '<standalone>', pathEvidence: 'synthetic', imports: [], exports: [], classes: [], functions: [fn], internalFunctions: [], functionCount: 1 };
    const name = preferredName ?? functionIdentifier(fn, anonymousIndex), result = renderReadableSource(file, runtimeSource, new Map([[fn.id, name]])), range = result.functionRanges.get(fn.id);
    return range ? result.text.slice(range.start, range.end) : `// 未找到 ${cleanComment(fn.qualifiedName)} 的底层函数体。`;
}
function readableInheritance(cls: SourceFileSummary['classes'][number], names: ReadableNames, imports: ReadonlyMap<string, string>, localBases: ReadonlyMap<string, string> = new Map()): {
    expression: ts.Expression | undefined;
    note: string | null;
} {
    const base = cls.baseClass;
    if (base?.kind === 'unknown') {
        const name = names.classNames.get(localBases.get(cls.constructor.id) ?? '');
        if (name) return { expression: ts.factory.createIdentifier(name), note: null };
    }
    if (!base)
        return { expression: undefined, note: null };
    if (base.kind === 'null')
        return { expression: ts.factory.createNull(), note: null };
    const rawName = base.displayName === null ? undefined : imports.get(base.displayName) ??
        (base.displayName.includes('.') ? (() => {
            const parts = base.displayName.split('.');
            const mapped = imports.get(parts[0]!);
            return mapped ? [mapped, ...parts.slice(1)].join('.') : base.displayName;
        })() : base.displayName);
    const value = (base.targetFunctionId ? names.classNames.get(base.targetFunctionId) : undefined) ?? rawName;
    if (value && value.split('.').every(sourceIdentifier)) {
        const parts = value.split('.');
        let expression: ts.Expression = ts.factory.createIdentifier(parts[0]!);
        for (const part of parts.slice(1))
            expression = ts.factory.createPropertyAccessExpression(expression, part);
        return { expression, note: base.certainty === 'exact' ? null : '父类名来自字节码，但尚未解析到本应用内的类实体。' };
    }
    return { expression: undefined, note: '父类存在，但当前还无法可靠解析；未猜测父类名。' };
}
function sourceIdentifier(value: string): boolean { return /^[$_\p{ID_Start}][$\u200c\u200d_\p{ID_Continue}]*$/u.test(value) && !reserved(value); }
function readableNames(file: SourceFileSummary, overrides: ReadableNameOverrides, reservedNames: Iterable<string> = [], initializers: ReadonlySet<string> = new Set()): ReadableNames {
    const usedNames = new Set<string>(reservedNames);
    const classNames = new Map<string, string>();
    const functionNames = new Map<string, string>();
    const memberNames = new Map<string, string>();
    const closureReferences = new Map<string, string>();
    const referenceExpressions = new Map<string, ts.Expression>();
    const f = ts.factory;
    for (const sourceClass of file.classes) {
        const className = uniqueIdentifier(safeIdentifier(overrides.get(sourceClass.constructor.id) ?? sourceClass.name, `RecoveredClass_${shortId(sourceClass.constructor.entityId)}`), usedNames);
        classNames.set(sourceClass.constructor.id, className);
        memberNames.set(sourceClass.constructor.id, className);
        closureReferences.set(sourceClass.constructor.id, className);
        referenceExpressions.set(sourceClass.constructor.id, f.createIdentifier(className));
        for (const method of sourceClass.methods) {
            const memberName = overrides.get(method.id) ?? method.symbolName;
            memberNames.set(method.id, memberName);
            const owner = method.memberKind === "static-method" || method.staticMember ? className : `${className}.prototype`;
            const descriptor = method.memberKind === "getter" || method.memberKind === "setter";
            const property = JSON.stringify(memberName);
            const reference = descriptor
                ? `Object.getOwnPropertyDescriptor(${owner}, ${property}).${method.memberKind === "getter" ? "get" : "set"}`
                : `${owner}[${property}]`;
            closureReferences.set(method.id, reference);
            const ownerNode = method.memberKind === 'static-method' || method.staticMember ? f.createIdentifier(className) : f.createPropertyAccessExpression(f.createIdentifier(className), 'prototype');
            referenceExpressions.set(method.id, descriptor ? f.createPropertyAccessExpression(f.createCallExpression(f.createPropertyAccessExpression(f.createIdentifier('Object'), 'getOwnPropertyDescriptor'), undefined, [ownerNode, f.createStringLiteral(memberName)]), method.memberKind === 'getter' ? 'get' : 'set') : f.createElementAccessExpression(ownerNode, f.createStringLiteral(memberName)));
        }
    }
    for (const fn of file.functions) {
        const name = uniqueIdentifier(overrides.get(fn.id) ?? (initializers.has(fn.id) ? 'func_main_0' : functionIdentifier(fn, 1)), usedNames);
        functionNames.set(fn.id, name);
        closureReferences.set(fn.id, name);
        referenceExpressions.set(fn.id, f.createIdentifier(name));
    }
    for (const [index, fn] of file.internalFunctions.entries()) {
        const name = uniqueIdentifier(overrides.get(fn.id) ?? (initializers.has(fn.id) ? 'func_main_0' : functionIdentifier(fn, index + 1)), usedNames);
        functionNames.set(fn.id, name);
        closureReferences.set(fn.id, name);
        referenceExpressions.set(fn.id, f.createIdentifier(name));
    }
    return { classNames, functionNames, memberNames, closureReferences, referenceExpressions };
}
function readableSymbol(value: string, index: number): string {
    if (value === "模块初始化")
        return "module_initializer";
    if (value.startsWith("匿名函数"))
        return `anonymous_${index}`;
    return value;
}
function functionIdentifier(fn: SourceFunctionSummary, anonymousIndex: number): string {
    const fallback = fn.memberKind === "anonymous" ? `anonymous_${anonymousIndex}` :
        `recovered_${shortId(fn.entityId)}`;
    return safeIdentifier(readableSymbol(fn.symbolName, anonymousIndex), fallback);
}
function safeIdentifier(value: string, fallback: string): string {
    if (sourceIdentifier(value))
        return value;
    const normalized = value.replace(/[^A-Za-z0-9_$]/g, "_");
    return /^[A-Za-z_$]/.test(normalized) && normalized.length > 0 && !reserved(normalized) ? normalized : fallback;
}
function uniqueIdentifier(base: string, used: Set<string>): string {
    let candidate = base;
    let suffix = 2;
    while (used.has(candidate))
        candidate = `${base}_${suffix++}`;
    used.add(candidate);
    return candidate;
}
function shortId(value: string | null): string { return (value ?? "unknown").replace(/[^A-Za-z0-9_$]/g, "_"); }
function reserved(value: string): boolean {
    return new Set(["await", "break", "case", "catch", "class", "const", "continue", "debugger", "default",
        "delete", "do", "else", "enum", "export", "extends", "false", "finally", "for", "function", "if",
        "import", "in", "instanceof", "let", "new", "null", "return", "static", "super", "switch", "this",
        "throw", "true", "try", "typeof", "var", "void", "while", "with", "yield"]).has(value);
}

/** Replace immutable `capture = this` aliases and turn pure capturing callbacks into arrow functions. */
function recoverThisCaptures(body: ts.Block, parameters: readonly ts.ParameterDeclaration[]): ts.Block {
    const f = ts.factory;
    const wrapper = f.createFunctionDeclaration(undefined, undefined, '__thisCapture', undefined, parameters, undefined, body);
    const bindings = new LexicalBindings(wrapper), index = bindings.index;
    const paramNames = new Set(parameters.flatMap(p => ts.isIdentifier(p.name) ? [p.name.text] : []));
    const usesOuterScopeSyntax = (fn: ts.FunctionExpression): boolean => {
        let unsafe = false;
        const innerBindings = new LexicalBindings(fn);
        const scan = (node: ts.Node): void => {
            if (unsafe) return;
            if (node !== fn && ((ts.isFunctionLike(node) && !ts.isArrowFunction(node)) || ts.isClassLike(node))) return;
            if (node.kind === ts.SyntaxKind.ThisKeyword || node.kind === ts.SyntaxKind.SuperKeyword ||
                (ts.isMetaProperty(node) && node.keywordToken === ts.SyntaxKind.NewKeyword)) {
                unsafe = true;
                return;
            }
            if (ts.isIdentifier(node) && node.text === 'arguments' &&
                isReferenceIdentifier(node, innerBindings.index.parent(node)) && !innerBindings.reference(node)) {
                unsafe = true;
                return;
            }
            ts.forEachChild(node, scan);
        };
        scan(fn.body);
        return unsafe;
    };
    const isDynamicFunctionUse = (fn: ts.FunctionExpression): boolean => {
        if (fn.asteriskToken) return true;
        let cur: ts.Node = fn;
        while (index.parent(cur) && ts.isParenthesizedExpression(index.parent(cur)!)) cur = index.parent(cur)!;
        const p = index.parent(cur);
        if (!p) return false;
        if (ts.isNewExpression(p) && p.expression === cur) return true;
        if (ts.isPropertyAccessExpression(p) && p.expression === cur &&
            ['prototype', 'bind', 'call', 'apply'].includes(p.name.text)) return true;
        return false;
    };
    const refsByBinding = new Map<LexicalBinding, ts.Identifier[]>();
    const writesByBinding = new Map<LexicalBinding, ts.Identifier[]>();
    const collect = (node: ts.Node): void => {
        if (ts.isIdentifier(node) && isReferenceIdentifier(node, index.parent(node))) {
            const b = bindings.reference(node);
            if (b) {
                const p = index.parent(node);
                if (p && ts.isBinaryExpression(p) && p.left === node &&
                    p.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && p.operatorToken.kind <= ts.SyntaxKind.LastAssignment) {
                    writesByBinding.set(b, [...writesByBinding.get(b) ?? [], node]);
                } else if (p && (ts.isPrefixUnaryExpression(p) || ts.isPostfixUnaryExpression(p)) &&
                    (p.operator === ts.SyntaxKind.PlusPlusToken || p.operator === ts.SyntaxKind.MinusMinusToken)) {
                    writesByBinding.set(b, [...writesByBinding.get(b) ?? [], node]);
                } else {
                    refsByBinding.set(b, [...refsByBinding.get(b) ?? [], node]);
                }
            }
        }
        ts.forEachChild(node, collect);
    };
    collect(body);
    const convertedBindings = new Set<LexicalBinding>();
    const removedDecls = new Set<ts.VariableDeclaration>();
    const removedStmts = new Set<ts.Statement>();
    const arrows = new Set<ts.FunctionExpression>();
    const candidateFns = new Map<ts.FunctionExpression, boolean>();
    const checkFn = (fn: ts.FunctionExpression): boolean => {
        let cached = candidateFns.get(fn);
        if (cached === undefined) {
            cached = !isDynamicFunctionUse(fn) && !usesOuterScopeSyntax(fn);
            candidateFns.set(fn, cached);
        }
        return cached;
    };
    for (let i = 0; i < body.statements.length; i++) {
        const stmt = body.statements[i]!;
        if (!ts.isVariableStatement(stmt)) continue;
        for (const decl of stmt.declarationList.declarations) {
            if (!ts.isIdentifier(decl.name) || paramNames.has(decl.name.text)) continue;
            const binding = bindings.declaration(decl.name);
            if (!binding || binding.declarations.length !== 1) continue;
            const holeInit = decl.initializer === undefined ||
                ts.isIdentifier(decl.initializer) && decl.initializer.text === '__ark_hole' && !bindings.reference(decl.initializer);
            const thisInit = decl.initializer?.kind === ts.SyntaxKind.ThisKeyword;
            if (!holeInit && !thisInit) continue;
            const writes = writesByBinding.get(binding) ?? [];
            let writeStmt: ts.Statement | undefined;
            let writeIndex = i;
            if (thisInit) {
                if (writes.length !== 0) continue;
            } else {
                if (writes.length !== 1) continue;
                const writeId = writes[0]!;
                const bin = index.parent(writeId);
                const exprStmt = bin && index.parent(bin);
                if (!bin || !ts.isBinaryExpression(bin) || bin.operatorToken.kind !== ts.SyntaxKind.EqualsToken ||
                    bin.right.kind !== ts.SyntaxKind.ThisKeyword || !exprStmt || !ts.isExpressionStatement(exprStmt)) continue;
                const pos = body.statements.indexOf(exprStmt);
                if (pos < i) continue;
                writeStmt = exprStmt;
                writeIndex = pos;
            }
            const refs = refsByBinding.get(binding) ?? [];
            if (!refs.length && !writeStmt && holeInit) continue;
            let safe = true;
            const localArrows = new Set<ts.FunctionExpression>();
            for (const ref of refs) {
                let stmtAt: ts.Node = ref;
                while (index.parent(stmtAt) && index.parent(stmtAt) !== body) stmtAt = index.parent(stmtAt)!;
                const stmtPos = index.parent(stmtAt) === body ? body.statements.indexOf(stmtAt as ts.Statement) : -1;
                if (stmtPos <= writeIndex) { safe = false; break; }
                let cur: ts.Node | undefined = index.parent(ref);
                while (cur && cur !== wrapper) {
                    if (ts.isFunctionLike(cur) || ts.isClassLike(cur)) {
                        if (ts.isArrowFunction(cur)) { cur = index.parent(cur); continue; }
                        if (ts.isFunctionExpression(cur) && checkFn(cur)) {
                            localArrows.add(cur);
                            cur = index.parent(cur);
                            continue;
                        }
                        safe = false;
                        break;
                    }
                    cur = index.parent(cur);
                }
                if (!safe) break;
            }
            if (!safe) continue;
            convertedBindings.add(binding);
            removedDecls.add(decl);
            if (writeStmt) removedStmts.add(writeStmt);
            for (const arrowFn of localArrows) arrows.add(arrowFn);
        }
    }
    if (!convertedBindings.size) return body;
    const usedNames = new Set<string>(['arguments', 'eval', 'undefined', 'globalThis']);
    const collectUsedNames = (node: ts.Node): void => {
        if (ts.isIdentifier(node)) {
            const p = index.parent(node);
            if (!(p && ts.isFunctionExpression(p) && p.name === node && arrows.has(p))) usedNames.add(node.text);
        }
        ts.forEachChild(node, collectUsedNames);
    };
    collectUsedNames(wrapper);
    const renamedTmps = new Map<LexicalBinding, string>();
    for (const arrowFn of arrows) {
        if (!arrowFn.name || !ts.isIdentifier(arrowFn.name)) continue;
        const fnName = arrowFn.name.text;
        if (/^anonymous(?:_\d+)?$/.test(fnName) || usedNames.has(fnName)) continue;
        let cur: ts.Node = arrowFn;
        while (index.parent(cur) && ts.isParenthesizedExpression(index.parent(cur)!)) cur = index.parent(cur)!;
        const decl = index.parent(cur);
        if (!decl || !ts.isVariableDeclaration(decl) || decl.initializer !== cur || !ts.isIdentifier(decl.name) ||
            !/^tmp\d+$/.test(decl.name.text)) continue;
        const tmpBinding = bindings.declaration(decl.name);
        if (!tmpBinding || tmpBinding.declarations.length !== 1 || (writesByBinding.get(tmpBinding)?.length ?? 0) > 0) continue;
        renamedTmps.set(tmpBinding, fnName);
        usedNames.add(fnName);
    }
    const canDropParens = (paren: ts.ParenthesizedExpression): boolean => {
        const p = index.parent(paren);
        if (!p) return false;
        return ts.isCallExpression(p) && p.arguments.includes(paren) ||
            ts.isNewExpression(p) && (p.arguments?.includes(paren) ?? false) ||
            ts.isArrayLiteralExpression(p) ||
            ts.isPropertyAssignment(p) && p.initializer === paren ||
            ts.isVariableDeclaration(p) && p.initializer === paren ||
            ts.isReturnStatement(p) ||
            ts.isBinaryExpression(p) && p.right === paren && p.operatorToken.kind === ts.SyntaxKind.EqualsToken;
    };
    const transformed = ts.transform(body, [context => {
        const visit: ts.Visitor = node => retainRewriteOrigins(node, rewrite(node));
        const rewrite: ts.Visitor = node => {
            if (ts.isStatement(node) && removedStmts.has(node)) return f.createEmptyStatement();
            if (ts.isVariableStatement(node)) {
                const kept = node.declarationList.declarations.filter(d => !removedDecls.has(d));
                if (kept.length === 0) return f.createEmptyStatement();
                if (kept.length !== node.declarationList.declarations.length) {
                    const updated = f.updateVariableStatement(node, node.modifiers,
                        f.updateVariableDeclarationList(node.declarationList, kept));
                    return ts.visitEachChild(updated, visit, context);
                }
            }
            if (ts.isShorthandPropertyAssignment(node)) {
                const b = bindings.reference(node.name);
                const renamed = b ? renamedTmps.get(b) : undefined;
                if (renamed !== undefined) {
                    return f.createPropertyAssignment(f.createIdentifier(node.name.text), f.createIdentifier(renamed));
                }
            }
            if (ts.isIdentifier(node)) {
                const declBinding = bindings.declaration(node);
                const renamedDecl = declBinding ? renamedTmps.get(declBinding) : undefined;
                if (renamedDecl !== undefined) return f.createIdentifier(renamedDecl);
            }
            if (ts.isIdentifier(node) && isReferenceIdentifier(node, index.parent(node))) {
                const b = bindings.reference(node);
                if (b && convertedBindings.has(b)) return f.createThis();
                const renamed = b ? renamedTmps.get(b) : undefined;
                if (renamed !== undefined) return f.createIdentifier(renamed);
            }
            if (ts.isParenthesizedExpression(node) && ts.isFunctionExpression(node.expression) &&
                arrows.has(node.expression) && canDropParens(node)) {
                return visit(node.expression);
            }
            if (ts.isFunctionExpression(node) && arrows.has(node)) {
                const visitedBody = ts.visitNode(node.body, visit) as ts.Block;
                const parameters = node.parameters.map(parameter => ts.visitNode(parameter, visit) as ts.ParameterDeclaration);
                const arrow = f.createArrowFunction(node.modifiers, node.typeParameters, parameters,
                    node.type, f.createToken(ts.SyntaxKind.EqualsGreaterThanToken), visitedBody);
                const entity = readableEntity(node);
                const tagged = entity ? markReadableEntity(arrow, entity) : arrow;
                const selfBinding = node.name && bindings.declaration(node.name);
                if (node.name && selfBinding && ((refsByBinding.get(selfBinding)?.length ?? 0) > 0 ||
                    (writesByBinding.get(selfBinding)?.length ?? 0) > 0)) {
                    // A named function's self binding is private to this value.
                    // Preserve it independently of any mutable outer alias, also
                    // making it available to recursive parameter defaults.
                    return f.createCallExpression(f.createParenthesizedExpression(f.createArrowFunction(
                        undefined, undefined, [], undefined, f.createToken(ts.SyntaxKind.EqualsGreaterThanToken),
                        f.createBlock([
                            f.createVariableStatement(undefined, f.createVariableDeclarationList([
                                f.createVariableDeclaration(node.name, undefined, undefined, tagged),
                            ], ts.NodeFlags.Const)),
                            f.createReturnStatement(f.createIdentifier(node.name.text)),
                        ], true))), undefined, []);
                }
                return tagged;
            }
            return ts.visitEachChild(node, visit, context);
        };
        return root => ts.visitNode(root, visit) as ts.Block;
    }]);
    const nextBody = transformed.transformed[0]!;
    transformed.dispose();
    return f.updateBlock(nextBody, nextBody.statements.filter(stmt => !ts.isEmptyStatement(stmt)));
}

/** Flatten pure module value initializers (e.g. `export const __BUNDLE_NAME__ = ...`) out of `func_main_0`. */
function flattenValueInitializer(fnBlock: ts.Block, valueSlots: ReadonlyMap<number, string>,
    moduleValueSlots: ReadonlyMap<number, { readonly preferredName: string; readonly writeCount: number; readonly initializerOnly: boolean }>,
    statements: ts.Statement[], footerStatements: readonly ts.Statement[]): {
    emittedStatements: readonly ts.Statement[];
    footerStatements: ts.Statement[];
} | null {
    const f = ts.factory;
    if (!moduleValueSlots.size) return null;
    for (const info of moduleValueSlots.values()) {
        if (!info.initializerOnly || info.writeCount !== 1) return null;
    }
    const slotNames = new Set(valueSlots.values());
    let unsafe = false;
    const scanFn = (node: ts.Node): void => {
        if (unsafe) return;
        if (ts.isFunctionLike(node) || ts.isClassLike(node)) return;
        if (node.kind === ts.SyntaxKind.ThisKeyword || node.kind === ts.SyntaxKind.SuperKeyword ||
            (ts.isMetaProperty(node) && node.keywordToken === ts.SyntaxKind.NewKeyword) ||
            ts.isReturnStatement(node) && !!node.expression || ts.isThrowStatement(node) ||
            ts.isIdentifier(node) && node.text === 'arguments') {
            unsafe = true;
            return;
        }
        ts.forEachChild(node, scanFn);
    };
    for (const stmt of fnBlock.statements) scanFn(stmt);
    if (unsafe) return null;
    const assignedValues = new Set<string>();
    const entries: { kind: 'assign'; name: string; value: ts.Expression; sourceStmt: ts.Statement }[] = [];
    for (let i = 0; i < fnBlock.statements.length; i++) {
        const stmt = fnBlock.statements[i]!;
        if (ts.isEmptyStatement(stmt)) continue;
        if (ts.isReturnStatement(stmt) && !stmt.expression && i === fnBlock.statements.length - 1) continue;
        if (ts.isExpressionStatement(stmt) && ts.isBinaryExpression(stmt.expression) &&
            stmt.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(stmt.expression.left) &&
            slotNames.has(stmt.expression.left.text)) {
            const name = stmt.expression.left.text;
            if (assignedValues.has(name)) return null;
            assignedValues.add(name);
            entries.push({ kind: 'assign', name, value: stmt.expression.right, sourceStmt: stmt });
            continue;
        }
        return null;
    }
    if (!entries.length) return null;
    const sameNameExported = new Set<string>();
    const nextFooter: ts.Statement[] = [];
    for (const stmt of footerStatements) {
        if (ts.isExportDeclaration(stmt) && !stmt.moduleSpecifier && stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
            const remaining: ts.ExportSpecifier[] = [];
            for (const spec of stmt.exportClause.elements) {
                const local = (spec.propertyName ?? spec.name).text;
                const exported = spec.name.text;
                if (assignedValues.has(local) && local === exported) {
                    sameNameExported.add(local);
                } else {
                    remaining.push(spec);
                }
            }
            if (remaining.length) {
                nextFooter.push(f.updateExportDeclaration(stmt, stmt.modifiers, stmt.isTypeOnly,
                    f.updateNamedExports(stmt.exportClause, remaining), stmt.moduleSpecifier, stmt.attributes));
            }
            continue;
        }
        nextFooter.push(stmt);
    }
    for (let i = statements.length - 1; i >= 0; i--) {
        const stmt = statements[i]!;
        if (!ts.isVariableStatement(stmt) || (stmt.declarationList.flags & ts.NodeFlags.Let) === 0) continue;
        const kept = stmt.declarationList.declarations.filter(d => !ts.isIdentifier(d.name) || !assignedValues.has(d.name.text));
        if (kept.length === 0) statements.splice(i, 1);
        else if (kept.length !== stmt.declarationList.declarations.length) {
            statements[i] = f.updateVariableStatement(stmt, stmt.modifiers, f.updateVariableDeclarationList(stmt.declarationList, kept));
        }
    }
    const emittedStatements = entries.map(entry => retainRewriteOrigins(entry.sourceStmt, f.createVariableStatement(
        sameNameExported.has(entry.name) ? [f.createModifier(ts.SyntaxKind.ExportKeyword)] : undefined,
        f.createVariableDeclarationList([f.createVariableDeclaration(entry.name, undefined, undefined, entry.value)], ts.NodeFlags.Const))) as ts.Statement);
    return { emittedStatements, footerStatements: nextFooter };
}

/** Format multiline string literals (e.g. embedded JS/HTML/CSS assets) as exact-semantics template literals in readable view. */
function formatMultilineStringLiterals(sourceFile: ts.SourceFile, inlinedNodeOwners?: WeakMap<ts.Node, string>): ts.SourceFile {
    const f = ts.factory;
    const isNonExpressionStringPosition = (node: ts.StringLiteral, parent: ts.Node | undefined): boolean => {
        if (!parent) return true;
        if (ts.isImportDeclaration(parent) || ts.isExportDeclaration(parent) ||
            ts.isExternalModuleReference(parent) || ts.isImportSpecifier(parent) || ts.isExportSpecifier(parent)) return true;
        if ((ts.isPropertyAssignment(parent) || ts.isPropertyDeclaration(parent) || ts.isMethodDeclaration(parent) ||
            ts.isGetAccessorDeclaration(parent) || ts.isSetAccessorDeclaration(parent) || ts.isEnumMember(parent)) &&
            parent.name === node) return true;
        if (ts.isBindingElement(parent) && parent.propertyName === node) return true;
        if (ts.isExpressionStatement(parent) && parent.expression === node) return true;
        return false;
    };
    const isSafeMultilineTemplate = (text: string): boolean => {
        if (!text.includes('\n')) return false;
        const newlines = text.split('\n').length - 1;
        if (newlines < 2 && text.length < 80) return false;
        if (text.includes('\r')) return false;
        if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u2028\u2029]/.test(text)) return false;
        if (/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(text)) return false;
        return true;
    };
    let changed = false;
    const transformNode = <T extends ts.Node>(node: T, parent: ts.Node | undefined, context: ts.TransformationContext): T => {
        if (ts.isStringLiteral(node) && !isNonExpressionStringPosition(node, parent) && isSafeMultilineTemplate(node.text)) {
            changed = true;
            const rawText = node.text.replace(/\\/g, '\\\\').replace(/`/g, '\\`').replace(/\$\{/g, '\\${');
            return retainRewriteOrigins(node, f.createNoSubstitutionTemplateLiteral(node.text, rawText)) as unknown as T;
        }
        const visited = ts.visitEachChild(node, child => transformNode(child, node, context), context);
        if (visited !== node && inlinedNodeOwners?.has(node)) {
            inlinedNodeOwners.set(visited, inlinedNodeOwners.get(node)!);
        }
        return visited;
    };
    const result = ts.transform(sourceFile, [context => root => transformNode(root, undefined, context)]);
    const next = result.transformed[0]!;
    result.dispose();
    return changed ? next : sourceFile;
}
