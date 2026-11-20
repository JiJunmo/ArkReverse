import { retainRewriteOrigins } from './readable-origins.js';
import * as ts from 'typescript';
import { analyzeEnvironmentFlow, type EnvironmentFlow } from './readable-environment-flow.js';
import { readableModuleInitializers } from './readable-entry.js';
import { copyExpression, isReferenceIdentifier, LexicalBindings, runtimeNodeOffset } from './readable-ast.js';
import type { SourceFileSummary, SourceFunctionSummary } from './source-project.js';
export interface ReadableCreationSite {
    readonly offsetKind?: 'source-utf16' | 'ast-order';
    readonly ownerEntityKey: string;
    readonly offset: number;
    readonly environmentId: string | null;
    readonly kind: 'function' | 'class' | 'method';
}
export interface ReadableCapture {
    readonly environmentId: string;
    readonly slot: number;
    readonly binding: string | null;
    readonly access: 'read' | 'write';
}
export interface ReadableFunctionScope {
    readonly entityKey: string;
    readonly parentEntityKey: string | null;
    readonly placement: 'nested' | 'independent';
    readonly creationSites: readonly ReadableCreationSite[];
    readonly captures: readonly ReadableCapture[];
    readonly reasons: readonly string[];
}
interface Frame {
    id: string;
    owner: string;
    parent: Ref;
    slots: number;
    safe: boolean;
    module: boolean;
}
type Ref = {
    entry: string;
} | {
    frame: string;
} | null;
interface Access {
    fn: string;
    frame: string | null;
    slot: number;
    kind: 'load' | 'store';
    call: ts.CallExpression;
    value?: ts.Expression;
}
interface Creation {
    target: string;
    owner: string;
    ref: Ref;
    call: ts.CallExpression;
    kind: 'function' | 'class';
}
interface FunctionInfo {
    summary: SourceFunctionSummary;
    node: ts.FunctionDeclaration;
    opaque: boolean;
    module: boolean;
    bindings: LexicalBindings;
    flow: EnvironmentFlow;
}
const unwrap = (node: ts.Expression): ts.Expression => ts.isParenthesizedExpression(node) ? unwrap(node.expression) : node;
const callName = (node: ts.Node, bindings?: LexicalBindings): string | undefined => ts.isCallExpression(node) && ts.isIdentifier(node.expression) && !bindings?.reference(node.expression) ? node.expression.text : undefined;
const str = (node: ts.Expression | undefined) => node && ts.isStringLiteral(unwrap(node)) ? (unwrap(node) as ts.StringLiteral).text : undefined;
const num = (node: ts.Expression | undefined) => node && ts.isNumericLiteral(unwrap(node)) ? Number((unwrap(node) as ts.NumericLiteral).text) : undefined;
const env = (node: ts.Expression | undefined) => node && ts.isIdentifier(unwrap(node)) && (unwrap(node) as ts.Identifier).text === '__ark_env';
const walkOwned = (node: ts.Node, visit: (node: ts.Node) => void): void => {
    visit(node);
    ts.forEachChild(node, child => {
        if (!ts.isFunctionLike(child))
            walkOwned(child, visit);
    });
};
const primitive = (node: ts.Expression) => ts.isStringLiteral(node) || ts.isNumericLiteral(node) || ts.isBigIntLiteral(node) ||
    [ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword, ts.SyntaxKind.NullKeyword].includes(node.kind) ||
    ts.isVoidExpression(node) && ts.isNumericLiteral(node.expression);
/** A bounded per-file view of lexical allocation sites. Runtime instances are never merged into global variables. */
export class ReadableScopePlan {
    readonly functions: ReadonlyMap<string, ReadableFunctionScope>;
    readonly nestedKeys: ReadonlySet<string>;
    private constructor(readonly file: SourceFileSummary, private readonly infos: Map<string, FunctionInfo>, private readonly frames: Map<string, Frame>, private readonly entries: Map<string, Ref[]>, private readonly constants: Map<string, ts.Expression>, private readonly cells: Map<string, string>, functions: Map<string, ReadableFunctionScope>) { this.functions = functions; this.nestedKeys = new Set([...functions.values()].filter(f => f.placement === 'nested').map(f => f.entityKey)); }
    canReferenceModuleClass(key: string): boolean {
        const sites = this.functions.get(key)?.creationSites;
        return sites?.length === 1 && sites[0]!.kind === 'class' && this.infos.get(sites[0]!.ownerEntityKey)?.module === true;
    }
    static build(file: SourceFileSummary, runtime: string | ts.SourceFile, reservedNames: Iterable<string> = []): ReadableScopePlan {
        const source = typeof runtime === 'string' ? ts.createSourceFile('runtime.js', runtime, ts.ScriptTarget.ES2022, true, ts.ScriptKind.JS) : runtime;
        const initializers = readableModuleInitializers(file, source);
        const summaries = [...file.functions, ...file.internalFunctions, ...file.classes.flatMap(c => [c.constructor, ...c.methods])];
        const byEmitted = new Map(summaries.map(fn => [fn.emittedName, fn]));
        const infos = new Map<string, FunctionInfo>(), frames = new Map<string, Frame>(), entries = new Map<string, Ref[]>(), creations: Creation[] = [];
        const used = new Set<string>([...reservedNames, ...file.imports.map(i => i.localName), ...summaries.map(f => f.symbolName), ...file.classes.map(c => c.name)]);
        for (const node of source.statements.filter(ts.isFunctionDeclaration)) {
            const summary = node.name && byEmitted.get(node.name.text);
            if (!summary || !node.body)
                continue;
            let opaque = false;
            const bindings = new LexicalBindings(node);
            const allocated: Frame[] = [];
            for (const parameter of node.parameters)
                walkOwned(parameter, n => {
                    if (ts.isIdentifier(n))
                        used.add(n.text);
                });
            walkOwned(node.body, n => {
                if (ts.isIdentifier(n))
                    used.add(n.text);
                if (ts.isCallExpression(n) && callName(n, bindings) === 'eval')
                    opaque = true;
                if (ts.isIdentifier(n) && n.text === '__ark_env' && isReferenceIdentifier(n, n.parent)) {
                    const parent = n.parent;
                    const allowedArgument = ts.isCallExpression(parent) &&
                        ((parent.arguments[0] === n && ['__ark_loadLexical', '__ark_storeLexical', '__ark_pushLexicalEnvironment', '__ark_popLexicalEnvironment'].includes(callName(parent, bindings) ?? '')) ||
                            (parent.arguments[1] === n && ['__ark_createClosure', '__ark_createClass'].includes(callName(parent, bindings) ?? '')));
                    const allowedAssignment = ts.isBinaryExpression(parent) && parent.left === n && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
                        ['__ark_pushLexicalEnvironment', '__ark_popLexicalEnvironment'].includes(callName(parent.right, bindings) ?? '');
                    if (!allowedArgument && !allowedAssignment)
                        opaque = true;
                }
                if (callName(n, bindings) === '__ark_pushLexicalEnvironment' || callName(n, bindings) === '__ark_popLexicalEnvironment') {
                    const parent = n.parent;
                    if (!ts.isBinaryExpression(parent) || !ts.isExpressionStatement(parent.parent) || !ts.isBlock(parent.parent.parent) ||
                        !ts.isIdentifier(parent.left) || parent.left.text !== '__ark_env' || !env((n as ts.CallExpression).arguments[0]))
                        opaque = true;
                }
            });
            const flow = analyzeEnvironmentFlow(node.body, { entry: summary.id }, {
                name: n => callName(n, bindings),
                push: (parent, slots) => {
                    const frame: Frame = { id: `scope:${summary.id}:${allocated.length}`, owner: summary.id, parent, slots,
                        safe: !opaque, module: initializers.has(summary.id) };
                    allocated.push(frame); frames.set(frame.id, frame); return frame.id;
                },
                pop: ref => ref && 'frame' in ref ? { frame: ref.frame, parent: frames.get(ref.frame)?.parent ?? null } : null,
            });
            opaque ||= flow.ambiguous;
            if (opaque) for (const frame of allocated) frame.safe = false;
            infos.set(summary.id, { summary, node, opaque, module: initializers.has(summary.id), bindings, flow });
        }
        const at = (fn: FunctionInfo, node: ts.Node): Ref => fn.opaque ? null : fn.flow.at.get(node) ?? null;
        const add = (target: string | undefined, owner: FunctionInfo, call: ts.CallExpression, kind: Creation['kind']) => {
            if (!target || !infos.has(target))
                return;
            const ref = env(call.arguments[1]) ? at(owner, call) : null;
            creations.push({ target, owner: owner.summary.id, ref, call, kind });
            entries.set(target, [...entries.get(target) ?? [], ref]);
        };
        for (const fn of infos.values())
            walkOwned(fn.node.body!, node => {
                if (!ts.isCallExpression(node))
                    return;
                if (callName(node, fn.bindings) === '__ark_createClosure' || callName(node, fn.bindings) === '__ark_createClass') {
                    const kind = callName(node, fn.bindings) === '__ark_createClass' ? 'class' : 'function', key = str(node.arguments[0]);
                    add(key, fn, node, kind);
                    if (kind === 'class')
                        for (const cls of file.classes.filter(c => c.constructor.id === key))
                            for (const method of cls.methods)
                                add(method.id, fn, node, 'class');
                }
            });
        const resolve = (ref: Ref, seen = new Set<string>()): Frame | null => {
            if (!ref)
                return null;
            if ('frame' in ref)
                return frames.get(ref.frame) ?? null;
            if (seen.has(ref.entry))
                return null;
            const refs = entries.get(ref.entry);
            if (!refs?.length)
                return null;
            const values = refs.map(r => resolve(r, new Set([...seen, ref.entry])));
            return values[0] && values.every(f => f?.id === values[0]!.id) ? values[0] : null;
        };
        const lookup = (fn: FunctionInfo, call: ts.CallExpression): Frame | null => {
            if (!env(call.arguments[0]))
                return null;
            let frame = resolve(at(fn, call));
            const level = num(call.arguments[1]);
            if (level === undefined || level < 0)
                return null;
            for (let i = 0; i < level && frame; i++)
                frame = resolve(frame.parent);
            return frame;
        };
        const accesses: Access[] = [], unresolvedAccess = new Set<string>();
        const unsafe = (ref: Ref) => {
            let frame = resolve(ref);
            const seen = new Set<string>();
            while (frame && !seen.has(frame.id)) {
                seen.add(frame.id);
                frame.safe = false;
                frame = resolve(frame.parent);
            }
        };
        for (const fn of infos.values())
            walkOwned(fn.node.body!, node => {
                if (!ts.isCallExpression(node))
                    return;
                const name = callName(node, fn.bindings);
                if (name === '__ark_loadLexical' || name === '__ark_storeLexical') {
                    const frame = lookup(fn, node), slot = num(node.arguments[2]);
                    if (slot === undefined || slot < 0 || !frame || slot >= frame.slots) {
                        unresolvedAccess.add(fn.summary.id);
                        unsafe(at(fn, node));
                        return;
                    }
                    accesses.push({ fn: fn.summary.id, frame: frame.id, slot, kind: name === '__ark_loadLexical' ? 'load' : 'store', call: node, ...(node.arguments[3] ? { value: node.arguments[3] } : {}) });
                }
                else if (node.arguments.some(env) && !['__ark_pushLexicalEnvironment', '__ark_popLexicalEnvironment', '__ark_createClosure', '__ark_createClass'].includes(name ?? ''))
                    unsafe(at(fn, node));
                if ((name === '__ark_createClosure' || name === '__ark_createClass') && !infos.has(str(node.arguments[0]) ?? ''))
                    unsafe(at(fn, node));
            });
        for (const site of creations.filter(c => c.kind === 'class' && !infos.get(c.owner)?.module))
            unsafe(site.ref);
        // Only generated nested declarations with one static creation can move into their owner.
        const internal = new Set(file.internalFunctions.map(fn => fn.id));
        const reflected = (site: Creation): boolean => {
            const owner = infos.get(site.owner)!;
            let value: ts.Node = site.call;
            while (ts.isParenthesizedExpression(value.parent))
                value = value.parent;
            if (ts.isNewExpression(value.parent) && value.parent.expression === value ||
                ts.isPropertyAccessExpression(value.parent) && value.parent.expression === value && ['name', 'length', 'prototype', 'caller', 'arguments', 'toString'].includes(value.parent.name.text) ||
                ts.isElementAccessExpression(value.parent) && value.parent.expression === value)
                return true;
            const aliases = new Set<string>();
            if (ts.isVariableDeclaration(value.parent) && ts.isIdentifier(value.parent.name))
                aliases.add(value.parent.name.text);
            if (ts.isBinaryExpression(value.parent) && value.parent.right === value && ts.isIdentifier(value.parent.left))
                aliases.add(value.parent.left.text);
            const refers = (node: ts.Expression) => ts.isIdentifier(unwrap(node)) && aliases.has((unwrap(node) as ts.Identifier).text);
            let changed = true;
            while (changed) {
                changed = false;
                walkOwned(owner.node.body!, node => {
                    const left = ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) ? node.name : ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(node.left) ? node.left : undefined;
                    const right = ts.isVariableDeclaration(node) ? node.initializer : ts.isBinaryExpression(node) ? node.right : undefined;
                    if (left && right && refers(right) && !aliases.has(left.text)) {
                        aliases.add(left.text);
                        changed = true;
                    }
                });
            }
            let found = false;
            walkOwned(owner.node.body!, node => {
                if (ts.isPropertyAccessExpression(node) && refers(node.expression) && ['name', 'length', 'prototype', 'caller', 'arguments', 'toString'].includes(node.name.text) ||
                    ts.isElementAccessExpression(node) && refers(node.expression) ||
                    ts.isNewExpression(node) && refers(node.expression) ||
                    ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.InstanceOfKeyword && refers(node.right))
                    found = true;
                if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && ts.isIdentifier(node.expression.expression) &&
                    ['Reflect', 'Object'].includes(node.expression.expression.text) && node.arguments.some(refers))
                    found = true;
            });
            return found;
        };
        const invocationContext = (node: ts.Node): boolean => {
            let found = false;
            walkOwned(node, child => { if (ts.isIdentifier(child) && ['__ark_funcObj', '__ark_newTarget'].includes(child.text) && isReferenceIdentifier(child, child.parent))
                found = true; });
            return found;
        };
        // The catalog can put named module declarations in internalFunctions.
        // Their emitted bodies are independent roots, so their children need not
        // require that root itself to be inlined into the module initializer.
        const moduleOwnedRoots = new Set(creations.filter(site => site.kind === 'function' &&
            infos.get(site.owner)?.module && creations.filter(other => other.target === site.target).length === 1)
            .map(site => site.target));
        const candidates = new Set([...infos.values()].filter(fn => {
            const sites = creations.filter(c => c.target === fn.summary.id);
            return internal.has(fn.summary.id) && sites.length === 1 && sites[0]!.kind === 'function' &&
                sites[0]!.call.arguments.length === 4 && str(sites[0]!.call.arguments[2]) !== undefined && num(sites[0]!.call.arguments[3]) !== undefined &&
                !infos.get(sites[0]!.owner)?.module && sites[0]!.owner !== fn.summary.id && !fn.opaque && !reflected(sites[0]!) &&
                !invocationContext(fn.node.body!);
        }).map(fn => fn.summary.id));
        let changed = true;
        while (changed) {
            changed = false;
            for (const key of [...candidates]) {
                const site = creations.find(c => c.target === key)!, owner = infos.get(site.owner)!;
                if (internal.has(owner.summary.id) && !owner.module && !moduleOwnedRoots.has(owner.summary.id) && !candidates.has(owner.summary.id)) {
                    candidates.delete(key);
                    changed = true;
                    continue;
                }
                const info = infos.get(key)!;
                let unresolved = info.opaque;
                const chain = new Set([key]);
                let parent: string | undefined = site.owner;
                while (parent) {
                    if (chain.has(parent)) {
                        unresolved = true;
                        break;
                    }
                    chain.add(parent);
                    parent = creations.find(c => c.target === parent)?.owner;
                }
                walkOwned(info.node.body!, node => {
                    if ((callName(node, info.bindings) === '__ark_loadLexical' || callName(node, info.bindings) === '__ark_storeLexical') && !accesses.some(a => a.call === node))
                        unresolved = true;
                });
                if (unresolved) {
                    candidates.delete(key);
                    changed = true;
                }
            }
            for (const site of creations.filter(c => c.kind === 'function' && !infos.get(c.owner)?.module && !candidates.has(c.target)))
                unsafe(site.ref);
            for (const key of [...candidates])
                if (accesses.some(a => a.fn === key && a.frame && !frames.get(a.frame)!.safe)) {
                    candidates.delete(key);
                    changed = true;
                }
        }
        const constants = new Map<string, ts.Expression>(), cells = new Map<string, string>();
        const printer = ts.createPrinter();
        let serial = 0;
        const fresh = () => {
            let name: string;
            do {
                name = `capture${serial++}`;
            } while (used.has(name));
            used.add(name);
            return name;
        };
        for (const frame of frames.values()) {
            if (!frame.safe)
                continue;
            const frameAccesses = accesses.filter(access => access.frame === frame.id);
            const slots = [...new Set(frameAccesses.map(access => access.slot))].sort((a, b) => a - b);
            for (const slot of slots) {
                const list = frameAccesses.filter(a => a.slot === slot), stores = list.filter(a => a.kind === 'store');
                const cell = `${frame.id}:${slot}`;
                if (frame.module) {
                    if (stores.length !== 1 || !stores[0]!.value)
                        continue;
                    const store = stores[0]!, fn = infos.get(frame.owner)!;
                    const defs = new Map<string, ts.Expression[]>(), mutated = new Set<string>();
                    walkOwned(fn.node.body!, n => {
                        if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer)
                            defs.set(n.name.text, [...defs.get(n.name.text) ?? [], n.initializer]);
                        if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(n.left))
                            defs.set(n.left.text, [...defs.get(n.left.text) ?? [], n.right]);
                        if (ts.isBinaryExpression(n) && n.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && n.operatorToken.kind <= ts.SyntaxKind.LastAssignment && n.operatorToken.kind !== ts.SyntaxKind.EqualsToken && ts.isIdentifier(n.left))
                            mutated.add(n.left.text);
                        if ((ts.isPrefixUnaryExpression(n) || ts.isPostfixUnaryExpression(n)) && [ts.SyntaxKind.PlusPlusToken, ts.SyntaxKind.MinusMinusToken].includes(n.operator) && ts.isIdentifier(n.operand))
                            mutated.add(n.operand.text);
                    });
                    const literal = (n: ts.Expression, seen = new Set<string>(), before = runtimeNodeOffset(store.call, source)): ts.Expression | undefined => {
                        n = unwrap(n);
                        if (primitive(n))
                            return n;
                        if (!ts.isIdentifier(n) || seen.has(n.text) || mutated.has(n.text))
                            return;
                        const d = defs.get(n.text);
                        if (d?.length !== 1 || runtimeNodeOffset(d[0]!, source) >= before)
                            return;
                        let statement: ts.Node = d[0]!;
                        while (statement.parent && statement.parent !== fn.node.body)
                            statement = statement.parent;
                        if (statement.parent !== fn.node.body || !ts.isVariableStatement(statement) && !ts.isExpressionStatement(statement))
                            return;
                        return literal(d[0]!, new Set([...seen, n.text]), runtimeNodeOffset(d[0]!, source));
                    };
                    const value = literal(store.value!);
                    let statement: ts.Node = store.call;
                    while (statement.parent && statement.parent !== fn.node.body)
                        statement = statement.parent;
                    const firstCreation = Math.min(...creations.filter(c => c.owner === frame.owner && resolve(c.ref)?.id === frame.id).map(c => runtimeNodeOffset(c.call, source)));
                    if (value && store.fn === frame.owner && ts.isExpressionStatement(statement) && statement.parent === fn.node.body &&
                        runtimeNodeOffset(statement, source) < firstCreation && list.filter(a => a.kind === 'load' && a.fn === frame.owner).every(a => runtimeNodeOffset(a.call, source) > runtimeNodeOffset(statement, source)))
                        constants.set(cell, value);
                }
                else if (!infos.get(frame.owner)!.opaque && list.every(a => a.fn === frame.owner || candidates.has(a.fn)))
                    cells.set(cell, fresh());
            }
        }
        // Reach a fixed point: retaining any closure that shares a frame invalidates all
        // cell replacements for that frame, including descendants previously eligible.
        changed = true;
        while (changed) {
            changed = false;
            for (const key of [...candidates]) {
                const ancestors = new Set<string>();
                let current = creations.find(c => c.target === key)?.owner;
                while (current && !ancestors.has(current)) {
                    ancestors.add(current);
                    current = creations.find(c => c.target === current)?.owner;
                }
                if (accesses.filter(a => a.fn === key).some(a => a.frame && frames.get(a.frame)!.owner !== key &&
                    !constants.has(`${a.frame}:${a.slot}`) && (!cells.has(`${a.frame}:${a.slot}`) || !ancestors.has(frames.get(a.frame)!.owner))) ||
                    (internal.has(creations.find(c => c.target === key)!.owner) && !infos.get(creations.find(c => c.target === key)!.owner)!.module &&
                        !moduleOwnedRoots.has(creations.find(c => c.target === key)!.owner) && !candidates.has(creations.find(c => c.target === key)!.owner))) {
                    candidates.delete(key);
                    changed = true;
                }
            }
            for (const frame of frames.values())
                if (!frame.module && accesses.some(a => a.frame === frame.id && a.fn !== frame.owner && !candidates.has(a.fn))) {
                    frame.safe = false;
                    for (const cell of [...cells.keys()])
                        if (cell.startsWith(frame.id + ':')) {
                            cells.delete(cell);
                            changed = true;
                        }
                }
        }
        const functions = new Map<string, ReadableFunctionScope>();
        for (const fn of infos.values()) {
            const sites = creations.filter(c => c.target === fn.summary.id);
            const captures = accesses.filter(a => a.fn === fn.summary.id && a.frame && frames.get(a.frame)!.owner !== fn.summary.id);
            const nested = candidates.has(fn.summary.id) && captures.every(a => constants.has(`${a.frame}:${a.slot}`) || cells.has(`${a.frame}:${a.slot}`));
            const reasons: string[] = [];
            if (unresolvedAccess.has(fn.summary.id))
                reasons.push('存在尚未确认环境身份的词法读写');
            if (fn.opaque)
                reasons.push('存在不一致的环境汇合、循环/异常区域环境变更、环境逃逸或动态求值');
            if (sites.some(site => site.kind === 'class' && !infos.get(site.owner)?.module))
                reasons.push('局部类保留逐次创建，未替换为全局类对象');
            if (captures.some(a => !constants.has(`${a.frame}:${a.slot}`) && !cells.has(`${a.frame}:${a.slot}`)))
                reasons.push('捕获槽尚无可证明的外层绑定');
            if (internal.has(fn.summary.id) && !nested && !infos.get(sites[0]?.owner ?? '')?.module) {
                if (sites.length !== 1)
                    reasons.push('创建位置不是唯一已确认的位置');
                if (!reasons.length)
                    reasons.push('函数形式或上下文尚不能安全内嵌');
            }
            const owners = new Set([fn.summary.id]);
            let parent = sites.length === 1 ? sites[0]!.owner : null, current = parent;
            while (current) {
                if (owners.has(current)) {
                    parent = null;
                    break;
                }
                owners.add(current);
                const next = creations.filter(c => c.target === current);
                current = next.length === 1 ? next[0]!.owner : null;
            }
            functions.set(fn.summary.id, { entityKey: fn.summary.id, parentEntityKey: parent,
                placement: nested ? 'nested' : 'independent', creationSites: sites.map(c => ({ ownerEntityKey: c.owner, offset: runtimeNodeOffset(c.call, source), environmentId: resolve(c.ref)?.id ?? null, kind: c.kind })),
                captures: [...new Map(captures.map(a => { const constant = constants.get(`${a.frame}:${a.slot}`); const binding = cells.get(`${a.frame}:${a.slot}`) ?? (constant ? printer.printNode(ts.EmitHint.Expression, constant, source) : null); return [`${a.frame}:${a.slot}:${a.kind}`, { environmentId: a.frame!, slot: a.slot, binding, access: a.kind === 'store' ? 'write' as const : 'read' as const }]; })).values()], reasons });
        }
        return new ReadableScopePlan(file, infos, frames, entries, constants, cells, functions);
    }
    /** Rewrite original nodes before ABI or module rewrites; no string round trip. */
    rewriteFunction(body: ts.Block, key: string): ts.Block {
        const info = this.infos.get(key);
        if (!info || info.opaque)
            return body;
        const resolve = (ref: Ref, seen = new Set<string>()): Frame | null => {
            if (!ref)
                return null;
            if ('frame' in ref)
                return this.frames.get(ref.frame) ?? null;
            if (seen.has(ref.entry))
                return null;
            const values = (this.entries.get(ref.entry) ?? []).map(r => resolve(r, new Set([...seen, ref.entry])));
            return values.length && values[0] && values.every(v => v?.id === values[0]!.id) ? values[0] : null;
        };
        const holeCheckedCellIds = new Set<string>();
        for (const otherInfo of this.infos.values()) {
            walkOwned(otherInfo.node, child => {
                if (!ts.isCallExpression(child) || callName(child, otherInfo.bindings) !== '__ark_definedLexical') return;
                const inner = unwrap(child.arguments[0] ?? ts.factory.createVoidZero());
                if (!ts.isCallExpression(inner) || callName(inner, otherInfo.bindings) !== '__ark_loadLexical' || !env(inner.arguments[0])) return;
                let targetFrame = resolve(otherInfo.flow.at.get(inner) ?? null);
                const lvl = num(inner.arguments[1]), slt = num(inner.arguments[2]);
                if (lvl === undefined || slt === undefined) return;
                for (let i = 0; i < lvl && targetFrame; i++) targetFrame = resolve(targetFrame.parent);
                if (targetFrame) holeCheckedCellIds.add(`${targetFrame.id}:${slt}`);
            });
        }
        const transformed = ts.transform(body, [context => {
                const f = context.factory;
                const binding = (node: ts.CallExpression): {
                    name?: string;
                    constant?: ts.Expression;
                } | undefined => {
                    if (!env(node.arguments[0]))
                        return;
                    let frame = resolve(info.flow.at.get(node) ?? null);
                    const level = num(node.arguments[1]), slot = num(node.arguments[2]);
                    if (level === undefined || slot === undefined)
                        return;
                    for (let i = 0; i < level && frame; i++)
                        frame = resolve(frame.parent);
                    if (!frame)
                        return;
                    const id = `${frame.id}:${slot}`, name = this.cells.get(id), constant = this.constants.get(id);
                    return { ...(name === undefined ? {} : { name }), ...(constant === undefined ? {} : { constant }) };
                };
                const visit: ts.Visitor = node => retainRewriteOrigins(node, rewrite(node));
        const rewrite: ts.Visitor = node => {
                    if (ts.isFunctionLike(node))
                        return node;
                    if (ts.isCallExpression(node)) {
                        const name = callName(node, info.bindings);
                        if (name === '__ark_definedLexical' && node.arguments.length === 2 && str(node.arguments[1]) !== undefined &&
                            ts.isCallExpression(node.arguments[0]!) && callName(node.arguments[0]!, info.bindings) === '__ark_loadLexical') {
                            const value = binding(node.arguments[0] as ts.CallExpression)?.constant;
                            if (value)
                                return copyExpression(value, context);
                        }
                        if (name === '__ark_loadLexical' || name === '__ark_storeLexical') {
                            const value = binding(node);
                            if (name === '__ark_loadLexical') {
                                if (value?.name)
                                    return f.createIdentifier(value.name);
                                if (value?.constant)
                                    return copyExpression(value.constant, context);
                            }
                            else if (value?.name && node.arguments[3])
                                return f.createParenthesizedExpression(f.createAssignment(f.createIdentifier(value.name), ts.visitNode(node.arguments[3], visit) as ts.Expression));
                        }
                    }
                    return ts.visitEachChild(node, visit, context);
                };
                const visitStatement: ts.Visitor = node => {
                    if (ts.isFunctionLike(node)) return node;
                    if (ts.isStatement(node)) {
                        const pushed = info.flow.pushes.get(node), popped = info.flow.pops.get(node);
                        const frame = pushed ? this.frames.get(pushed) : popped ? this.frames.get(popped) : undefined;
                        if (frame && !frame.module && frame.safe) {
                            if (!pushed) return f.createEmptyStatement();
                            const entries = [...this.cells].filter(([id]) => id.startsWith(frame.id + ':'));
                            return entries.length ? f.createVariableStatement(undefined, f.createVariableDeclarationList(entries.map(([id, name]) =>
                                f.createVariableDeclaration(name, undefined, undefined, holeCheckedCellIds.has(id) ? f.createIdentifier('__ark_hole') : undefined)), ts.NodeFlags.Let)) : f.createEmptyStatement();
                        }
                    }
                    // Apply access rewriting to original nodes; recursively descend statements so allocations
                    // stay inside the exact branch that creates that runtime environment instance.
                    if (ts.isCallExpression(node)) return visit(node);
                    return ts.visitEachChild(node, visitStatement, context);
                };
                return root => ts.visitNode(root, visitStatement) as ts.Block;
            }]);
        const result = transformed.transformed[0]!;
        transformed.dispose();
        return result;
    }
}
