import * as ts from 'typescript';
import type { SourceClassNameEvidenceV1 } from '@arkreverse/protocol';
import type { SourceFileSummary, SourceFunctionSummary } from './source-project.js';
import { ReadableRuntimeAst, LexicalBindings, copyExpression, markReadableEntity, readableEntity } from './readable-ast.js';
import { rewriteReadableAbi } from './readable-abi.js';
import { recoverReadableConstructor } from './readable-constructor.js';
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
export interface ReadableAstMetrics {
    readonly inputParses: number;
    readonly finalParses: number;
    readonly filePrints: number;
    readonly optimizationRounds: number;
}
export interface ReadableAstResult {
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
export function renderReadableSource(file: SourceFileSummary, runtimeSource: string, overrides: ReadableNameOverrides = new Map(), trailingComments: readonly string[] = []): ReadableAstResult {
    const runtime = new ReadableRuntimeAst(runtimeSource), f = ts.factory;
    const names = readableNames(file, overrides, runtime.reservedNames, readableModuleInitializers(file, runtime.source));
    const localBases = readableLocalClassBases(file, runtime.source);
    const scopePlan = ReadableScopePlan.build(file, runtime.source, [...names.classNames.values(), ...names.functionNames.values(), ...names.memberNames.values()]);
    const modulePlan = planReadableModule(file, runtime.source, new Map([...names.classNames, ...names.functionNames, ...names.memberNames]));
    const classNames = readableClassNameEvidence(file, modulePlan, names.classNames), warnings = [...modulePlan.warnings], optimization = { rounds: 0 };
    const summaries = new Map([...file.functions, ...file.internalFunctions, ...file.classes.flatMap(cls => [cls.constructor, ...cls.methods])].map(fn => [fn.id, fn]));
    const active = new Set<string>();
    const tag = <T extends ts.Node>(node: T, key: string, kind: EntityTag['kind'] = 'function'): T => markReadableEntity(node, { key, kind });
    const note = <T extends ts.Node>(node: T, text: string): T => ts.addSyntheticLeadingComment(node, ts.SyntaxKind.SingleLineCommentTrivia, ' ' + cleanComment(text), true);
    const implementation = (fn: SourceFunctionSummary): ts.FunctionDeclaration | undefined => fn.emittedName === null ? undefined : runtime.implementations.get(fn.emittedName);
    const async = (node: ts.FunctionDeclaration) => node.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.AsyncKeyword) ? [f.createModifier(ts.SyntaxKind.AsyncKeyword)] : undefined;
    const body = (fn: SourceFunctionSummary): {
        block: ts.Block;
        parameters: readonly ts.ParameterDeclaration[];
    } | undefined => {
        const original = implementation(fn);
        if (!original?.body)
            return;
        let block = scopePlan.rewriteFunction(original.body, fn.id);
        block = rewriteReadableModuleBlock(block, modulePlan, fn.id, original);
        const rewritten = f.updateFunctionDeclaration(original, original.modifiers, original.asteriskToken, original.name, original.typeParameters, original.parameters, original.type, block);
        const abi = rewriteReadableAbi(rewritten, names.referenceExpressions.get(fn.id) ?? f.createIdentifier(names.functionNames.get(fn.id) ?? 'recovered'));
        block = abi.body;
        const localBindings = new LexicalBindings(f.updateFunctionDeclaration(rewritten, rewritten.modifiers, rewritten.asteriskToken, rewritten.name, rewritten.typeParameters, abi.parameters, rewritten.type, block));
        // Child bodies are inserted as nodes after each child's own rewrites. No text rule ever sees them.
        const result = ts.transform(block, [context => {
                const visit: ts.Visitor = node => {
                    if (ts.isFunctionLike(node))
                        return node;
                    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && !localBindings.reference(node.expression) && node.arguments[0] && ts.isStringLiteral(node.arguments[0])) {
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
        block = simplifyReadableBlock(block, abi.parameters.flatMap(parameter => ts.isIdentifier(parameter.name) ? [parameter.name.text] : []), [...modulePlan.externalSlots.values(), ...modulePlan.namespaces.values(), ...modulePlan.localSlots.values()], fn.memberKind === 'method' || fn.memberKind === 'static-method' || fn.memberKind === 'getter' || fn.memberKind === 'setter' || fn.memberKind === 'constructor', optimization);
        if (fn.memberKind === 'constructor') {
            const cls = file.classes.find(value => value.constructor.id === fn.id);
            const self = names.referenceExpressions.get(fn.id);
            if (cls && self && readableInheritance(cls, names, modulePlan.importNames, localBases).expression)
                block = recoverReadableConstructor(block, abi.parameters, self);
        }
        if (fn.memberKind === 'constructor' && block.statements.length === 1 && ts.isReturnStatement(block.statements[0]!) && block.statements[0].expression?.kind === ts.SyntaxKind.ThisKeyword)
            block = f.createBlock([], false);
        return { block, parameters: abi.parameters };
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
    const statements: ts.Statement[] = [...modulePlan.headerStatements];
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
    file.classes.forEach(orderClass);
    for (const cls of orderedClasses) {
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
            const original = implementation(fn)!, memberName = names.memberNames.get(fn.id) ?? fn.symbolName;
            const modifiers = fn.memberKind === 'static-method' ? [f.createModifier(ts.SyntaxKind.StaticKeyword), ...async(original) ?? []] : async(original);
            const node = fn.memberKind === 'constructor' ? f.createConstructorDeclaration(undefined, parts.parameters, parts.block) :
                fn.memberKind === 'getter' ? f.createGetAccessorDeclaration(undefined, property(memberName), parts.parameters, undefined, parts.block) :
                    fn.memberKind === 'setter' ? f.createSetAccessorDeclaration(undefined, property(memberName), parts.parameters, parts.block) :
                        f.createMethodDeclaration(modifiers, original.asteriskToken, property(memberName), undefined, undefined, parts.parameters, undefined, parts.block);
            if (fn.memberKind !== 'constructor' && memberName !== fn.symbolName)
                note(node, '原始方法名：' + JSON.stringify(fn.symbolName));
            members.push(tag(node, fn.id));
        }
        const inheritance = readableInheritance(cls, names, modulePlan.importNames, localBases);
        const node = tag(f.createClassDeclaration(undefined, className, undefined, inheritance.expression ? [f.createHeritageClause(ts.SyntaxKind.ExtendsKeyword, [f.createExpressionWithTypeArguments(inheritance.expression, undefined)])] : undefined, members), cls.constructor.id, 'class');
        const publicNames = classNames.find(fact => fact.constructorEntityKey === cls.constructor.id)!.publicNames;
        if (publicNames.length)
            note(node, `公开导出名：${publicNames.map(name => JSON.stringify(name)).join(', ')}（模块槽已确认；不等同于原始声明名）`);
        if (className !== cls.name)
            note(node, '原始类名：' + JSON.stringify(cls.name));
        if (inheritance.note)
            note(node, inheritance.note);
        statements.push(node);
    }
    for (const [label, functions] of [['顶层函数', file.functions], ['内部与匿名函数', file.internalFunctions.filter(fn => !scopePlan.nestedKeys.has(fn.id))]] as const) {
        let first = true;
        for (const fn of functions) {
            const node = buildFunction(fn);
            if (node) {
                if (first)
                    note(node, label);
                statements.push(node);
                first = false;
            }
        }
    }
    statements.push(...modulePlan.footerStatements);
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
    const outputFile = f.updateSourceFile(runtime.source, statements);
    const functionLocators = new Map<number, Locator>(), classLocators = new Map<number, Locator>();
    let functionOrdinal = 0, classOrdinal = 0;
    const collect = (node: ts.Node, owner: string | null): void => {
        const entity = readableEntity(node);
        if (ts.isFunctionLike(node)) {
            if (entity)
                functionLocators.set(functionOrdinal, { tag: entity, syntax: node.kind, name: propertyText(node.name), owner });
            functionOrdinal++;
            if (entity)
                owner = entity.key;
        }
        if (ts.isClassDeclaration(node)) {
            if (entity)
                classLocators.set(classOrdinal, { tag: entity, syntax: node.kind, name: propertyText(node.name), owner });
            classOrdinal++;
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
        if (ts.isClassDeclaration(node)) {
            const locator = classLocators.get(classOrdinal++);
            if (locator && node.name && locator.name === node.name.text)
                classRanges.set(locator.tag.key, { start: node.name.getStart(parsed), end: node.name.end });
        }
        ts.forEachChild(node, child => locate(child, owner));
    };
    locate(parsed, null);
    return { text, parsed, functionRanges, classRanges, scopes: [...scopePlan.functions.values()], classNames, importNames: modulePlan.importNames, warnings,
        metrics: { inputParses: 1, finalParses: 1, filePrints: 1, optimizationRounds: optimization.rounds } };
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
    const value = (base.targetFunctionId ? names.classNames.get(base.targetFunctionId) : undefined) ?? (base.displayName === null ? undefined : imports.get(base.displayName) ?? base.displayName);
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
            const owner = method.memberKind === "static-method" ? className : `${className}.prototype`;
            const descriptor = method.memberKind === "getter" || method.memberKind === "setter";
            const property = JSON.stringify(memberName);
            const reference = descriptor
                ? `Object.getOwnPropertyDescriptor(${owner}, ${property}).${method.memberKind === "getter" ? "get" : "set"}`
                : `${owner}[${property}]`;
            closureReferences.set(method.id, reference);
            const ownerNode = method.memberKind === 'static-method' ? f.createIdentifier(className) : f.createPropertyAccessExpression(f.createIdentifier(className), 'prototype');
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
