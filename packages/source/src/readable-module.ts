import { retainRewriteOrigins } from './readable-origins.js';
import * as ts from "typescript";
import type { SourceFileSummary } from "./source-project.js";
import type { SourceClassNameEvidenceV1 } from '@arkreverse/protocol';
import { LexicalBindings } from './readable-ast.js';
import { readableModuleInitializers } from './readable-entry.js';
export interface ReadableModulePlan {
    readonly typedImports?: boolean;
    readonly header: readonly string[];
    readonly headerStatements: readonly ts.Statement[];
    readonly footerStatements: readonly ts.Statement[];
    readonly footer: readonly string[];
    readonly warnings: readonly string[];
    readonly importNames: ReadonlyMap<string, string>;
    readonly externalSlots: ReadonlyMap<number, string>;
    readonly namespaces: ReadonlyMap<string, string>;
    readonly localSlots: ReadonlyMap<number, string>;
    readonly valueSlots?: ReadonlyMap<number, string>;
    readonly owner: string;
    readonly namespaceSlots: ReadonlyMap<number, string>;
    readonly moduleEnvFunctions: ReadonlySet<string>;
}
const identifier = (value: string) => /^[$_\p{ID_Start}][$\u200c\u200d_\p{ID_Continue}]*$/u.test(value) &&
    !new Set(["await", "yield", "default", "class", "function", "var", "let", "const", "import", "export", "new", "return",
        "this", "super", "if", "else", "switch", "case", "break", "continue", "throw", "try", "catch", "finally", "void", "delete",
        "typeof", "instanceof", "in", "for", "while", "do", "with", "debugger", "true", "false", "null", "enum", "implements",
        "interface", "package", "private", "protected", "public", "static", "eval", "arguments"]).has(value);
const memberName = (value: string) => /^[$_\p{ID_Start}][$\u200c\u200d_\p{ID_Continue}]*$/u.test(value)
    ? value : JSON.stringify(value);
const unwrap = (node: ts.Expression): ts.Expression => ts.isParenthesizedExpression(node) ? unwrap(node.expression) : node;
/** Join public aliases through local module cells; log strings and file paths supply no name evidence. */
export function readableClassNameEvidence(file: SourceFileSummary, plan: ReadableModulePlan, declarations: ReadonlyMap<string, string>): readonly SourceClassNameEvidenceV1[] {
    return file.classes.map(cls => ({ constructorEntityKey: cls.constructor.id, originalName: cls.originalName ?? cls.name,
        publicNames: [...new Set(file.exports.filter(item => (item.kind === 'local' || item.kind === undefined && item.moduleRequest === null) &&
                item.exportedName !== 'default' && item.exportedName !== '*' && item.localCellIndex != null &&
                declarations.has(cls.constructor.id) && plan.localSlots.get(item.localCellIndex) === declarations.get(cls.constructor.id)).map(item => item.exportedName))] }));
}
const string = (node: ts.Expression | undefined) => node && ts.isStringLiteral(unwrap(node)) ? (unwrap(node) as ts.StringLiteral).text : undefined;
const number = (node: ts.Expression | undefined) => node && ts.isNumericLiteral(unwrap(node)) ? Number((unwrap(node) as ts.NumericLiteral).text) : undefined;
const callName = (node: ts.Node): string | undefined => ts.isCallExpression(node) && ts.isIdentifier(node.expression) ? node.expression.text : undefined;
/** Module cells and declarations are joined by recorded function identities, never by similar names. */
export function planReadableModule(file: SourceFileSummary, runtime: string | ts.SourceFile, declarations: ReadonlyMap<string, string>, creation?: (node: ts.Node) => { readonly targetKey: string } | undefined,
    imports?: readonly { readonly slot: number; readonly name: string; readonly native: boolean; readonly declaration?: 'eager' | 'lazy' | 'unobserved'; readonly kind: 'regular' | 'namespace'; readonly request: string }[], moduleDeclarationSlots?: ReadonlyMap<number, string>,
    moduleValueSlots?: ReadonlyMap<number, { readonly preferredName: string; readonly writeCount: number; readonly initializerOnly: boolean }>): ReadableModulePlan {
    const parsed = typeof runtime === "string" ? ts.createSourceFile("runtime.js", runtime, ts.ScriptTarget.ES2022, true, ts.ScriptKind.JS) : runtime;
    const initializers = readableModuleInitializers(file, parsed);
    const used = new Set([...declarations.values(), "args", "method"]);
    const lazy = new Set<number>();
    const stores = new Map<number, (string | null)[]>();
    const capturedNamespaces = new Map<number, (string | undefined)[]>();
    const moduleEnvFunctions = new Set<string>();
    const emitted = new Set(parsed.statements.filter(ts.isFunctionDeclaration).flatMap(fn => fn.name?.text ?? []));
    const available = new Map([...file.classes.map(cls => cls.constructor), ...file.functions, ...file.internalFunctions]
        .filter(fn => fn.emittedName !== null && emitted.has(fn.emittedName)).flatMap(fn => {
        const name = declarations.get(fn.id);
        return name !== undefined && identifier(name) ? [[fn.id, name] as const] : [];
    }));
    const collectNames = (node: ts.Node): void => {
        if ((ts.isVariableDeclaration(node) || ts.isParameter(node) || ts.isBindingElement(node)) && ts.isIdentifier(node.name))
            used.add(node.name.text);
        if (!imports && callName(node) === "__ark_loadExternalModule") {
            const call = node as ts.CallExpression;
            if (string(call.arguments[0]) === file.moduleName && call.arguments[2]?.kind === ts.SyntaxKind.TrueKeyword) {
                const slot = number(call.arguments[1]);
                if (slot !== undefined)
                    lazy.add(slot);
            }
        }
        ts.forEachChild(node, collectNames);
    };
    collectNames(parsed);
    // Legacy string inputs alone infer creation/environment ownership from helpers.
    if (!moduleDeclarationSlots) for (const fn of parsed.statements.filter(ts.isFunctionDeclaration)) {
        if (!fn.body || fn.name?.text.startsWith("__ark_") !== true || fn.name.text.startsWith("__ark_impl_") !== true)
            continue;
        const bindings = new LexicalBindings(fn);
        const definitions = new Map<string, ts.Expression[]>();
        const gather = (node: ts.Node): void => {
            if (node !== fn && ts.isFunctionLike(node))
                return;
            if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
                const values = definitions.get(node.name.text) ?? [];
                values.push(node.initializer);
                definitions.set(node.name.text, values);
            }
            if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(node.left)) {
                const values = definitions.get(node.left.text) ?? [];
                values.push(node.right);
                definitions.set(node.left.text, values);
            }
            ts.forEachChild(node, gather);
        };
        gather(fn.body);
        const moduleInitializer = [...file.functions, ...file.internalFunctions].some(value => value.emittedName === fn.name!.text &&
            initializers.has(value.id));
        const namespaceRequest = (input: ts.Expression, seen = new Set<string>()): string | undefined => {
            const node = unwrap(input);
            if (ts.isIdentifier(node)) {
                const values = definitions.get(node.text);
                return seen.has(node.text) || values?.length !== 1 ? undefined : namespaceRequest(values[0]!, new Set([...seen, node.text]));
            }
            if (helperNamespace(node))
                return string(node.arguments[1]);
            return undefined;
        };
        const helperNamespace = (node: ts.Node): node is ts.CallExpression => callName(node) === '__ark_getModuleNamespace' && ts.isCallExpression(node) && string(node.arguments[0]) === file.moduleName;
        const resolve = (input: ts.Expression, seen = new Set<string>()): string | null => {
            const node = unwrap(input);
            const direct = creation?.(node);
            if (direct) return available.get(direct.targetKey) ?? null;
            if (ts.isIdentifier(node)) {
                if (seen.has(node.text))
                    return null;
                const values = definitions.get(node.text);
                if (values?.length !== 1)
                    return null;
                return resolve(values[0]!, new Set([...seen, node.text]));
            }
            if (ts.isCallExpression(node) && ["__ark_createClosure", "__ark_createClass"].includes(callName(node) ?? "")) {
                if (ts.isIdentifier(node.expression) && bindings.reference(node.expression))
                    return null;
                const key = string(node.arguments[0]);
                return key === undefined ? null : available.get(key) ?? null;
            }
            return null;
        };
        const walk = (node: ts.Node): void => {
            if (node !== fn && ts.isFunctionLike(node))
                return;
            if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && bindings.reference(node.expression)) {
                ts.forEachChild(node, walk);
                return;
            }
            if (moduleInitializer && ts.isCallExpression(node)) {
                if (['__ark_createClosure', '__ark_createClass'].includes(callName(node) ?? '') && ts.isIdentifier(node.arguments[1]!) && (node.arguments[1] as ts.Identifier).text === '__ark_env') {
                    const key = string(node.arguments[0]);
                    if (key)
                        moduleEnvFunctions.add(key);
                }
                if (callName(node) === '__ark_storeLexical' && ts.isIdentifier(node.arguments[0]!) && (node.arguments[0] as ts.Identifier).text === '__ark_env' && number(node.arguments[1]) === 0) {
                    const slot = number(node.arguments[2]), request = node.arguments[3] && namespaceRequest(node.arguments[3]);
                    if (slot !== undefined)
                        capturedNamespaces.set(slot, [...capturedNamespaces.get(slot) ?? [], request]);
                }
            }
            if (callName(node) === "__ark_storeLocalModule") {
                const call = node as ts.CallExpression, slot = number(call.arguments[1]);
                if (string(call.arguments[0]) === file.moduleName && slot !== undefined && call.arguments[2]) {
                    const targets = stores.get(slot) ?? [];
                    targets.push(resolve(call.arguments[2]));
                    stores.set(slot, targets);
                }
            }
            ts.forEachChild(node, walk);
        };
        walk(fn.body);
    }
    if (moduleDeclarationSlots) for (const [slot, key] of moduleDeclarationSlots) {
        const name = available.get(key);
        if (name) stores.set(slot, [name]);
    }
    const localSlots = new Map<number, string>();
    for (const [slot, targets] of stores)
        if (targets.length > 0 && targets[0] !== null && targets.every(target => target === targets[0]))
            localSlots.set(slot, targets[0]!);
    const externalSlots = new Map<number, string>(), namespaces = new Map<string, string>(), importNames = new Map<string, string>(), valueSlots = new Map<number, string>();
    const importLines = new Map<string, string[]>(), reexports = new Map<string, string[]>(), notes: string[] = [], footer: string[] = [];
    const f = ts.factory, statements = new Map<string, ts.Statement>();
    const publicName = (name: string) => identifier(name) ? f.createIdentifier(name) : f.createStringLiteral(name);
    const unique = (preferred: string) => {
        let name = preferred, index = 2;
        while (used.has(name))
            name = preferred + '_' + index++;
        used.add(name);
        return name;
    };
    const add = (table: Map<string, string[]>, request: string, line: string, node: ts.Statement) => { statements.set(line, node); table.set(request, [...table.get(request) ?? [], line]); };
    const indirectReexports = new Set(
        file.exports
            .filter(item => (item.kind ?? (item.localName !== null && item.moduleRequest === null ? 'local' : undefined)) === 'indirect' && item.moduleRequest !== null && item.importedName != null)
            .map(item => `${item.moduleRequest}\0${item.importedName}`),
    );
    for (const item of file.imports) {
        if (!identifier(item.localName) || !item.moduleRequest || item.localName.startsWith("__ark_")) {
            notes.push(`// 未还原导入 ${JSON.stringify(item.localName)}：缺少可表示的本地绑定。`);
            continue;
        }
        const typed = imports?.find(binding => binding.kind === (item.kind ?? 'regular') && binding.slot === item.recordIndex);
        if (imports && !typed) {
            notes.push(`// 导入 ${JSON.stringify(item.localName)} 尚无可表示的绑定事实；保留原始模块读取。`);
            continue;
        }
        if (typed && !typed.native) {
            if (typed.declaration === 'unobserved' && indirectReexports.has(`${item.moduleRequest}\0${item.importedName}`)) {
                continue;
            }
            notes.push(typed.declaration === 'unobserved' ?
                `// 未观测到导入 ${JSON.stringify(item.localName)} 的读取，声明加载方式待确认；描述符 ${typed.name} 不触发加载。` :
                `// 逐次导入读取 ${JSON.stringify(item.localName)} from ${JSON.stringify(item.moduleRequest)}：描述符 ${typed.name} 不触发加载。`);
            continue;
        }
        if (!imports && item.kind !== "namespace" && item.recordIndex !== undefined && lazy.has(item.recordIndex)) {
            notes.push(`// 延迟导入 ${JSON.stringify(item.localName)} from ${JSON.stringify(item.moduleRequest)}：保留原辅助读取，未改为提前加载。`);
            continue;
        }
        const name = typed?.name ?? unique(item.localName), request = JSON.stringify(item.moduleRequest);
        used.add(name);
        if (item.kind === "namespace") {
            add(importLines, item.moduleRequest, `import * as ${name} from ${request};`, f.createImportDeclaration(undefined, f.createImportClause(false, undefined, f.createNamespaceImport(f.createIdentifier(name))), f.createStringLiteral(item.moduleRequest)));
            namespaces.set(item.moduleRequest, name);
        }
        else if (item.importedName !== "*" && (item.kind === "regular" || item.kind === undefined)) {
            add(importLines, item.moduleRequest, item.importedName === 'default' ? `import ${name} from ${request};` :
                `import { ${memberName(item.importedName)}${item.importedName === name ? '' : ` as ${name}`} } from ${request};`, f.createImportDeclaration(undefined, f.createImportClause(false, item.importedName === 'default' ? f.createIdentifier(name) : undefined, item.importedName === 'default' ? undefined : f.createNamedImports([f.createImportSpecifier(false, item.importedName === name ? undefined : publicName(item.importedName), f.createIdentifier(name))])), f.createStringLiteral(item.moduleRequest)));
            if (item.recordIndex !== undefined)
                externalSlots.set(item.recordIndex, name);
        }
        else {
            notes.push(`// 未还原导入 ${JSON.stringify(item.localName)}：缺少明确的命名空间种类。`);
            continue;
        }
        importNames.set(item.localName, name);
    }
    if (moduleValueSlots) for (const [slot, info] of moduleValueSlots) {
        if (localSlots.has(slot)) continue;
        const name = unique(identifier(info.preferredName) ? info.preferredName : `_export_${slot}`);
        localSlots.set(slot, name);
        valueSlots.set(slot, name);
    }
    const exported = new Set<string>();
    for (const item of file.exports) {
        if (exported.has(item.exportedName) && item.kind !== 'star') {
            notes.push(`// 未还原重复导出 ${JSON.stringify(item.exportedName)}。`);
            continue;
        }
        const kind = item.kind ?? (item.localName !== null && item.moduleRequest === null ? 'local' : undefined);
        if (kind === 'local') {
            const local = item.localCellIndex == null ? undefined : localSlots.get(item.localCellIndex);
            if (local !== undefined) {
                const line = `export { ${local}${local === item.exportedName ? '' : ` as ${memberName(item.exportedName)}`} };`;
                footer.push(line);
                statements.set(line, f.createExportDeclaration(undefined, false, f.createNamedExports([f.createExportSpecifier(false, local === item.exportedName ? undefined : f.createIdentifier(local), publicName(item.exportedName))])));
                exported.add(item.exportedName);
            }
            else
                notes.push(`// 未还原导出 ${JSON.stringify(item.exportedName)}：槽 ${item.localCellIndex ?? '?'} 尚无身份明确、已生成的局部声明。`);
        }
        else if (kind === 'indirect' && item.moduleRequest !== null && item.importedName != null) {
            add(reexports, item.moduleRequest, `export { ${memberName(item.importedName)}${item.importedName === item.exportedName ? '' : ` as ${memberName(item.exportedName)}`} } from ${JSON.stringify(item.moduleRequest)};`, f.createExportDeclaration(undefined, false, f.createNamedExports([f.createExportSpecifier(false, item.importedName === item.exportedName ? undefined : publicName(item.importedName), publicName(item.exportedName))]), f.createStringLiteral(item.moduleRequest)));
            exported.add(item.exportedName);
        }
        else if (kind === 'star' && item.moduleRequest !== null)
            add(reexports, item.moduleRequest, `export * from ${JSON.stringify(item.moduleRequest)};`, f.createExportDeclaration(undefined, false, undefined, f.createStringLiteral(item.moduleRequest)));
        else
            notes.push(`// 未还原导出 ${JSON.stringify(item.exportedName)}：转导出种类或原始名称证据不足。`);
    }
    const requests = file.moduleRequests ?? [...new Set([...file.imports.map(item => item.moduleRequest), ...file.exports.flatMap(item => item.moduleRequest ?? [])])];
    const header: string[] = [], seen = new Set<string>();
    for (const request of requests) {
        if (seen.has(request))
            continue;
        seen.add(request);
        const lines = [...importLines.get(request) ?? [], ...reexports.get(request) ?? []];
        if (lines.length)
            header.push(...lines);
        else if (file.moduleRequests !== undefined && !file.imports.some(item => item.moduleRequest === request) && !file.exports.some(item => item.moduleRequest === request)) {
            const line = `import ${JSON.stringify(request)};`;
            header.push(line);
            statements.set(line, f.createImportDeclaration(undefined, undefined, f.createStringLiteral(request)));
        }
    }
    // Do not silently drop descriptors when an incomplete legacy request table is supplied.
    for (const [request, lines] of [...importLines, ...reexports])
        if (!seen.has(request))
            header.push(...lines);
    if (file.moduleRequests === undefined && file.imports.length > 0)
        notes.push('// 原模块请求顺序缺失；以上依赖按现存描述符顺序展示，未推测副作用导入。');
    const namespaceSlots = new Map([...capturedNamespaces].flatMap(([slot, requests]) => {
        if (requests[0] === undefined || requests.some(request => request !== requests[0]))
            return [];
        const name = namespaces.get(requests[0]);
        return name === undefined ? [] : [[slot, name] as const];
    }));
    return { ...(imports ? { typedImports: true } : {}), ...(valueSlots.size ? { valueSlots } : {}), header: [...header, ...notes], footer, headerStatements: header.flatMap(line => statements.get(line) ?? []), footerStatements: footer.map(line => statements.get(line)!), warnings: notes.map(note => note.replace(/^\/\/ /, "")), importNames, externalSlots, namespaces, localSlots, owner: file.moduleName,
        namespaceSlots, moduleEnvFunctions };
}
/** Only statically identified module slots become lexical module bindings; lazy loads remain explicit. */
export function rewriteReadableModuleBody(body: string, plan: ReadableModulePlan, functionKey?: string): string {
    if (plan.externalSlots.size === 0 && plan.namespaces.size === 0 && plan.localSlots.size === 0)
        return body;
    const source = ts.createSourceFile('body.js', 'function __body() ' + body, ts.ScriptTarget.ES2022, true, ts.ScriptKind.JS);
    const fn = source.statements[0];
    if (!fn || !ts.isFunctionDeclaration(fn) || !fn.body)
        return body;
    const output = rewriteReadableModuleBlock(fn.body, plan, functionKey, fn);
    return ts.createPrinter().printNode(ts.EmitHint.Unspecified, output, source);
}
export function rewriteReadableModuleBlock(body: ts.Block, plan: ReadableModulePlan, functionKey?: string, owner?: ts.FunctionDeclaration,
    options: { readonly holeInitializedNames?: ReadonlySet<string>; readonly initializedDeclarationSlots?: ReadonlySet<number> } = {}): ts.Block {
    const bindings = owner ? new LexicalBindings(ts.factory.updateFunctionDeclaration(owner, owner.modifiers, owner.asteriskToken, owner.name, owner.typeParameters, owner.parameters, owner.type, body)) : undefined;
    let allocation = false;
    const check = (node: ts.Node): void => {
        if (ts.isFunctionLike(node))
            return;
        if (['__ark_pushLexicalEnvironment', '__ark_popLexicalEnvironment'].includes(callName(node) ?? ''))
            allocation = true;
        ts.forEachChild(node, check);
    };
    check(body);
    const moduleReference = (input: ts.Expression): string | undefined => {
        const node = unwrap(input);
        if (!ts.isCallExpression(node) || ts.isIdentifier(node.expression) && bindings?.reference(node.expression))
            return;
        const name = callName(node);
        if (name === '__ark_definedLexical' && node.arguments[0]) {
            if (options.initializedDeclarationSlots) return;
            const target = moduleReference(node.arguments[0]);
            return target !== undefined && !options.holeInitializedNames?.has(target) ? target : undefined;
        }
        if (name === '__ark_loadLexical' && functionKey !== undefined && plan.moduleEnvFunctions.has(functionKey) && !allocation &&
            node.arguments[0] && ts.isIdentifier(node.arguments[0]) && node.arguments[0].text === '__ark_env' && number(node.arguments[1]) === 0) {
            const slot = number(node.arguments[2]);
            return slot === undefined ? undefined : plan.namespaceSlots.get(slot);
        }
        if (string(node.arguments[0]) !== plan.owner)
            return;
        if (name === '__ark_getModuleNamespace') {
            const request = string(node.arguments[1]);
            return request === undefined ? undefined : plan.namespaces.get(request);
        }
        const slot = number(node.arguments[1]);
        if (slot === undefined)
            return;
        if (!plan.typedImports && name === '__ark_loadExternalModule' && node.arguments[2]?.kind !== ts.SyntaxKind.TrueKeyword)
            return plan.externalSlots.get(slot);
        if (name === '__ark_loadLocalModule') {
            if (options.initializedDeclarationSlots && !options.initializedDeclarationSlots.has(slot) && !plan.valueSlots?.has(slot)) return;
            return plan.localSlots.get(slot);
        }
        return;
    };
    const result = ts.transform(body, [context => {
            const visit: ts.Visitor = node => retainRewriteOrigins(node, rewrite(node));
        const rewrite: ts.Visitor = node => {
                if (ts.isFunctionLike(node))
                    return node;
                if (ts.isCallExpression(node)) {
                    if (callName(node) === '__ark_storeLocalModule' && !bindings?.reference(node.expression as ts.Identifier) &&
                        string(node.arguments[0]) === plan.owner) {
                        const slot = number(node.arguments[1]);
                        const targetName = slot === undefined ? undefined : plan.valueSlots?.get(slot);
                        if (targetName !== undefined && node.arguments[2]) {
                            const rhs = ts.visitNode(node.arguments[2], visit) as ts.Expression;
                            return context.factory.createAssignment(context.factory.createIdentifier(targetName), rhs);
                        }
                    }
                    const name = moduleReference(node);
                    if (name !== undefined)
                        return context.factory.createIdentifier(name);
                }
                return ts.visitEachChild(node, visit, context);
            };
            return root => ts.visitNode(root, visit) as ts.Block;
        }]);
    const output = result.transformed[0]!;
    result.dispose();
    return output;
}
