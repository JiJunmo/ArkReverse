import * as ts from 'typescript';
import { retainRewriteOrigins } from './readable-origins.js';
export interface ReadableEntityTag {
    readonly key: string;
    readonly kind: 'function' | 'class';
}
const entityTag = Symbol('readable-entity');
const factoryOrders = new WeakMap<ts.SourceFile, ReadonlyMap<ts.Node, number>>();
/** Factory node order is separate from TypeScript's character offsets and literal text ranges. */
export function runtimeNodeOffset(node: ts.Node, source: ts.SourceFile): number {
    const order = factoryOrders.get(source);
    return order ? order.get(node) ?? order.get(ts.getOriginalNode(node)) ?? -1 : node.getStart(source);
}
export function markReadableEntity<T extends ts.Node>(node: T, tag: ReadableEntityTag): T {
    Object.assign(node, { [entityTag]: tag });
    return node;
}
export function readableEntity(node: ts.Node): ReadableEntityTag | undefined {
    const tagged = node as ts.Node & {
        [entityTag]?: ReadableEntityTag;
    };
    return tagged[entityTag] ?? (ts.getOriginalNode(node) as typeof tagged)[entityTag];
}
/** Structural facts belong to one immutable tree revision, never to source offsets. */
export class AstIndex {
    private readonly parents = new Map<ts.Node, ts.Node>();
    private readonly order = new Map<ts.Node, number>();
    private readonly end = new Map<ts.Node, number>();
    private readonly shared = new Set<ts.Node>();
    constructor(root: ts.Node) {
        let serial = 0;
        const walk = (node: ts.Node, parent?: ts.Node): void => {
            if (this.order.has(node)) {
                this.shared.add(node);
                return;
            }
            if (parent)
                this.parents.set(node, parent);
            this.order.set(node, serial++);
            ts.forEachChild(node, child => walk(child, node));
            this.end.set(node, serial++);
        };
        walk(root);
    }
    parent(node: ts.Node): ts.Node | undefined { return this.shared.has(node) ? undefined : this.parents.get(node); }
    contains(node: ts.Node): boolean { return this.order.has(node) && !this.shared.has(node); }
    before(left: ts.Node, right: ts.Node): boolean {
        return this.contains(left) && this.contains(right) && (this.end.get(left) ?? Infinity) < (this.order.get(right) ?? -1);
    }
    statementIn(node: ts.Node, block: ts.Node): ts.Statement | undefined {
        let current = node, parent = this.parent(current);
        while (parent && parent !== block) {
            current = parent;
            parent = this.parent(current);
        }
        return parent === block && ts.isStatement(current) ? current : undefined;
    }
    blockOf(node: ts.Node): ts.Block | ts.CaseClause | ts.DefaultClause | undefined {
        let parent = this.parent(node);
        while (parent && !ts.isBlock(parent) && !ts.isCaseClause(parent) && !ts.isDefaultClause(parent))
            parent = this.parent(parent);
        return parent;
    }
}
export function bindingIdentifiers(name: ts.BindingName): ts.Identifier[] {
    return ts.isIdentifier(name) ? [name] : name.elements.flatMap(element => ts.isBindingElement(element) ? bindingIdentifiers(element.name) : []);
}
export function singleAssignment(statement: ts.Statement | undefined): {
    name: string;
    value: ts.Expression;
} | null {
    const values = statement && ts.isBlock(statement) ? statement.statements : statement ? [statement] : [];
    if (values.length !== 1 || !ts.isExpressionStatement(values[0]!))
        return null;
    const expression = values[0].expression;
    return ts.isBinaryExpression(expression) && expression.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(expression.left) ? { name: expression.left.text, value: expression.right } : null;
}
/** Identifier spelling is not enough: property names, labels and declarations are not reads. */
export function isReferenceIdentifier(node: ts.Identifier, parent: ts.Node | undefined): boolean {
    if (!parent)
        return false;
    if ((ts.isVariableDeclaration(parent) || ts.isParameter(parent) || ts.isBindingElement(parent)) && parent.name === node)
        return false;
    if ((ts.isFunctionDeclaration(parent) || ts.isFunctionExpression(parent) || ts.isClassDeclaration(parent) || ts.isClassExpression(parent)) && parent.name === node)
        return false;
    if (ts.isPropertyAccessExpression(parent) && parent.name === node)
        return false;
    if ((ts.isPropertyAssignment(parent) || ts.isMethodDeclaration(parent) || ts.isGetAccessor(parent) || ts.isSetAccessor(parent) || ts.isPropertyDeclaration(parent)) && parent.name === node)
        return false;
    if (ts.isBindingElement(parent) && parent.propertyName === node)
        return false;
    if ((ts.isLabeledStatement(parent) || ts.isBreakStatement(parent) || ts.isContinueStatement(parent)) && parent.label === node)
        return false;
    return true;
}
export interface LexicalBinding {
    readonly id: number;
    readonly name: string;
    readonly declarations: ts.Identifier[];
}
interface LexicalScope {
    parent: LexicalScope | undefined;
    bindings: Map<string, LexicalBinding>;
    functionScope: LexicalScope;
}
/** A small lexical binder for generated JS, also covering shadows in preserved nested code. */
export class LexicalBindings {
    readonly index: AstIndex;
    private readonly bound = new Map<ts.Identifier, LexicalBinding>();
    private readonly declarations = new Map<ts.Identifier, LexicalBinding>();
    private readonly scopes = new Map<ts.Node, LexicalScope>();
    constructor(root: ts.FunctionDeclaration | ts.FunctionExpression) {
        this.index = new AstIndex(root);
        let serial = 0;
        const scope = (parent?: LexicalScope, fn = false): LexicalScope => { const result = { parent, bindings: new Map(), functionScope: null } as unknown as LexicalScope; result.functionScope = fn || !parent ? result : parent.functionScope; return result; };
        const declare = (name: ts.BindingName, target: LexicalScope): void => {
            for (const id of bindingIdentifiers(name)) {
                let binding = target.bindings.get(id.text);
                if (!binding) {
                    binding = { id: serial++, name: id.text, declarations: [] };
                    target.bindings.set(id.text, binding);
                }
                binding.declarations.push(id);
                this.declarations.set(id, binding);
            }
        };
        const lookup = (name: string, current: LexicalScope): LexicalBinding | undefined => current.bindings.get(name) ?? (current.parent ? lookup(name, current.parent) : undefined);
        const predeclare = (nodes: readonly ts.Statement[], target: LexicalScope): void => {
            for (const statement of nodes) {
                if (ts.isVariableStatement(statement) && (statement.declarationList.flags & ts.NodeFlags.BlockScoped))
                    for (const value of statement.declarationList.declarations)
                        declare(value.name, target);
                if ((ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) && statement.name)
                    declare(statement.name, target);
            }
        };
        const vars = (node: ts.Node, target: LexicalScope): void => {
            if (ts.isFunctionLike(node))
                return;
            if (ts.isVariableDeclarationList(node) && !(node.flags & ts.NodeFlags.BlockScoped))
                for (const declaration of node.declarations)
                    declare(declaration.name, target.functionScope);
            ts.forEachChild(node, child => vars(child, target));
        };
        const visit = (node: ts.Node, current: LexicalScope): void => {
            this.scopes.set(node, current);
            if (ts.isFunctionLike(node)) {
                const inner = scope(current, true);
                if ((ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node)) && node.name)
                    declare(node.name, inner);
                for (const parameter of node.parameters)
                    declare(parameter.name, inner);
                if ('body' in node && node.body)
                    vars(node.body, inner);
                ts.forEachChild(node, child => visit(child, inner));
                return;
            }
            if (ts.isBlock(node)) {
                const inner = scope(current);
                predeclare(node.statements, inner);
                ts.forEachChild(node, child => visit(child, inner));
                return;
            }
            if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) {
                const inner = scope(current);
                if (node.name)
                    declare(node.name, inner);
                ts.forEachChild(node, child => visit(child, inner));
                return;
            }
            if (ts.isCatchClause(node)) {
                const inner = scope(current);
                if (node.variableDeclaration)
                    declare(node.variableDeclaration.name, inner);
                ts.forEachChild(node, child => visit(child, inner));
                return;
            }
            if (ts.isForStatement(node) || ts.isForInStatement(node) || ts.isForOfStatement(node)) {
                const inner = scope(current), init = node.initializer;
                if (init && ts.isVariableDeclarationList(init) && (init.flags & ts.NodeFlags.BlockScoped))
                    for (const declaration of init.declarations)
                        declare(declaration.name, inner);
                ts.forEachChild(node, child => visit(child, inner));
                return;
            }
            if (ts.isCaseBlock(node)) {
                const inner = scope(current);
                predeclare(node.clauses.flatMap(clause => [...clause.statements]), inner);
                ts.forEachChild(node, child => visit(child, inner));
                return;
            }
            if (ts.isIdentifier(node) && isReferenceIdentifier(node, this.index.parent(node))) {
                const binding = lookup(node.text, current);
                if (binding)
                    this.bound.set(node, binding);
            }
            ts.forEachChild(node, child => visit(child, current));
        };
        visit(root, scope(undefined, true));
    }
    resolve(name: string, at: ts.Node): LexicalBinding | undefined {
        let scope = this.scopes.get(at) ?? this.scopes.get(ts.getOriginalNode(at));
        while (scope) {
            const binding = scope.bindings.get(name);
            if (binding) return binding;
            scope = scope.parent;
        }
        return undefined;
    }
    reference(node: ts.Identifier): LexicalBinding | undefined { return this.bound.get(node); }
    declaration(node: ts.Identifier): LexicalBinding | undefined { return this.declarations.get(node); }
}
/** Compare the stable atoms accepted by readability rules; never print expressions to compare them. */
export function sameStableExpression(a: ts.Expression, b: ts.Expression): boolean {
    while (ts.isParenthesizedExpression(a))
        a = a.expression;
    while (ts.isParenthesizedExpression(b))
        b = b.expression;
    if (a.kind !== b.kind)
        return false;
    if (ts.isIdentifier(a) && ts.isIdentifier(b))
        return a.text === b.text;
    if (ts.isStringLiteral(a) && ts.isStringLiteral(b) || ts.isNumericLiteral(a) && ts.isNumericLiteral(b))
        return a.text === b.text;
    if (ts.isVoidExpression(a) && ts.isVoidExpression(b))
        return sameStableExpression(a.expression, b.expression);
    if (ts.isPrefixUnaryExpression(a) && ts.isPrefixUnaryExpression(b))
        return a.operator === b.operator && sameStableExpression(a.operand, b.operand);
    return [ts.SyntaxKind.ThisKeyword, ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword, ts.SyntaxKind.NullKeyword].includes(a.kind);
}
/** New occurrences must not share parent/position identity with another insertion. */
export function copyExpression(expression: ts.Expression, context: ts.TransformationContext,
    kind: 'copy-node' | 'relocate-across-block' = 'copy-node'): ts.Expression {
    const clone: ts.Visitor = node => {
        const copied = Object.assign(Object.create(Object.getPrototypeOf(node)), node, { parent: undefined, pos: -1, end: -1, flags: node.flags | ts.NodeFlags.Synthesized, emitNode: undefined }) as ts.Node;
        ts.setOriginalNode(copied, node);
        const result = ts.visitEachChild(copied, clone, context);
        retainRewriteOrigins(node, result, kind);
        return result;
    };
    return ts.visitNode(expression, clone) as ts.Expression;
}
/** Parsed once by the file pipeline; all facts retain original runtime positions. */
export class ReadableRuntimeAst {
    readonly source: ts.SourceFile;
    readonly implementations: ReadonlyMap<string, ts.FunctionDeclaration>;
    readonly reservedNames: ReadonlySet<string>;
    constructor(text: string | ts.SourceFile) {
        this.source = typeof text === 'string' ? ts.createSourceFile('runtime.js', text, ts.ScriptTarget.ES2022, true, ts.ScriptKind.JS) : text;
        if (typeof text !== 'string') {
            // Never put traversal order in pos/end: the TS printer uses those fields
            // to read original literal text. This source has no intermediate text.
            let position = 0;
            const order = new Map<ts.Node, number>();
            const attach = (node: ts.Node, parent: ts.Node | undefined): void => {
                const mutable = node as unknown as { parent: ts.Node | undefined; pos: number; end: number; flags: ts.NodeFlags };
                order.set(node, position++);
                mutable.parent = parent; mutable.pos = -1; mutable.end = -1;
                mutable.flags |= ts.NodeFlags.Synthesized;
                ts.forEachChild(node, child => attach(child, node));
            };
            attach(this.source, undefined);
            factoryOrders.set(this.source, order);
        }
        this.implementations = new Map(this.source.statements.filter(ts.isFunctionDeclaration).flatMap(fn => fn.name && fn.body ? [[fn.name.text, fn] as const] : []));
        const reserved = new Set<string>();
        const collect = (node: ts.Node): void => {
            if (ts.isIdentifier(node) && node.text.startsWith('__ark_')) reserved.add(node.text);
            ts.forEachChild(node, collect);
        };
        collect(this.source);
        this.reservedNames = reserved;
    }
}
