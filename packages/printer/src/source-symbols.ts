import * as ts from "typescript";

export interface SourceSymbolSeed {
  readonly entityKey: string;
  readonly start: number;
  readonly end: number;
  readonly kind: "function" | "class";
  readonly aliases?: readonly string[];
}
export interface PrintedSymbol {
  readonly start: number;
  readonly end: number;
  readonly role: "definition" | "reference";
  readonly entityKeys: readonly string[];
  readonly exact: boolean;
  readonly reason: string;
}
export type SourceImportTarget = readonly string[] | {
  readonly entityKeys: readonly string[];
  readonly exact: boolean;
  /** Renderer-owned module descriptor, not an arbitrary local with a matching name. */
  readonly localDeclaration?: boolean;
};

/** Seeds come from the renderer's entity-bearing constructs, never from a global name search. */
export function inspectSourceSymbols(
  text: string,
  seeds: readonly SourceSymbolSeed[],
  imports: ReadonlyMap<string, SourceImportTarget> = new Map(),
  parsed?:ts.SourceFile,
  reexports: ReadonlyMap<string, SourceImportTarget> = new Map(),
): readonly PrintedSymbol[] {
  if(parsed&&parsed.text!==text)throw new Error("Source symbol tree belongs to another text revision");
  const file = parsed??ts.createSourceFile(
    "view.js",
    text,
    ts.ScriptTarget.ES2022,
    true,
    ts.ScriptKind.JS,
  );
  const symbols: PrintedSymbol[] = [];
  const bindings = new Map<ts.Node, Map<string, string[]>>();
  const members = new Map<ts.Node, Map<string, string[]>>();
  const classNodes = new Map<string, ts.Node[]>();
  const definitions = new Set<ts.Node>();
  const uncertain = new Set<string>();
  const scopes: { node: ts.Node; locals: Set<string> }[] = [];
  const addBinding = (
    table: Map<ts.Node, Map<string, string[]>>,
    scope: ts.Node,
    name: string,
    key: string,
  ) => {
    const values = table.get(scope) ?? new Map();
    const keys = values.get(name) ?? [];
    if (!keys.includes(key)) keys.push(key);
    values.set(name, keys);
    table.set(scope, values);
  };
  const functionNode = (
    node: ts.Node,
  ): node is
    | ts.FunctionDeclaration
    | ts.FunctionExpression
    | ts.ArrowFunction
    | ts.MethodDeclaration
    | ts.ConstructorDeclaration
    | ts.GetAccessorDeclaration
    | ts.SetAccessorDeclaration =>
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isConstructorDeclaration(node) ||
    ts.isGetAccessor(node) ||
    ts.isSetAccessor(node);
  const scopeFor = (node: ts.Node) => {
    let parent = node.parent;
    while (
      parent !== undefined &&
      !ts.isSourceFile(parent) &&
      !ts.isBlock(parent)
    )
      parent = parent.parent;
    return parent ?? file;
  };
  const collect = (node: ts.Node) => {
    const start = node.getStart(file),
      end = node.end;
    if (functionNode(node)) {
      const seed = seeds.find(
        (seed) =>
          seed.kind === "function" && seed.start <= start && seed.end === end,
      );
      const name = ts.isConstructorDeclaration(node)
        ? node.getFirstToken(file)
        : ts.isArrowFunction(node)
          ? node.equalsGreaterThanToken
          : node.name;
      if (seed !== undefined && name !== undefined) {
        definitions.add(name);
        symbols.push({
          start: name.getStart(file),
          end: name.end,
          role: "definition",
          entityKeys: [seed.entityKey],
          exact: true,
          reason: "renderer-function-identity",
        });
        if (
          ts.isMethodDeclaration(node) ||
          ts.isGetAccessor(node) ||
          ts.isSetAccessor(node)
        ) {
          addBinding(
            members,
            node.parent,
            name.getText(file).replace(/^["']|["']$/g, ""),
            seed.entityKey,
          );
          for (const alias of seed.aliases ?? [])
            addBinding(members, node.parent, alias, seed.entityKey);
        } else if (ts.isFunctionDeclaration(node) && node.name)
          addBinding(bindings, scopeFor(node), node.name.text, seed.entityKey);
        else if(ts.isFunctionExpression(node)&&node.name){
          addBinding(bindings,node,node.name.text,seed.entityKey);
          let value:ts.Node=node;while(ts.isParenthesizedExpression(value.parent))value=value.parent;
          if(ts.isVariableDeclaration(value.parent)&&ts.isIdentifier(value.parent.name)){
            const alias=value.parent.name;definitions.add(alias);addBinding(bindings,scopeFor(value.parent),alias.text,seed.entityKey);
            symbols.push({start:alias.getStart(file),end:alias.end,role:"definition",entityKeys:[seed.entityKey],exact:true,reason:"renderer-closure-binding-identity"});
          }
        }
      }
    }
    if ((ts.isClassDeclaration(node) || ts.isClassExpression(node)) && node.name) {
      const seed = seeds.find(
        (seed) =>
          seed.kind === "class" &&
          seed.start === node.name!.getStart(file) &&
          seed.end === node.name!.end,
      );
      if (seed) {
        definitions.add(node.name);
        addBinding(bindings, ts.isClassExpression(node) ? node : scopeFor(node), node.name.text, seed.entityKey);
        const nodes = classNodes.get(seed.entityKey) ?? [];
        if (!nodes.includes(node)) nodes.push(node);
        classNodes.set(seed.entityKey, nodes);
        symbols.push({
          start: seed.start,
          end: seed.end,
          role: "definition",
          entityKeys: [seed.entityKey],
          exact: true,
          reason: "renderer-class-constructor-identity",
        });
      }
    }
    ts.forEachChild(node, collect);
  };
  collect(file);
  for (const [name, target] of imports) {
    const fact: Exclude<SourceImportTarget, readonly string[]> = Array.isArray(target) ? { entityKeys: target, exact: true } : target as Exclude<SourceImportTarget, readonly string[]>;
    for (const key of fact.entityKeys) addBinding(bindings, file, name, key);
    if (!fact.exact) uncertain.add(name);
    if (fact.localDeclaration) for (const statement of file.statements) if (ts.isVariableStatement(statement))
      for (const declaration of statement.declarationList.declarations) if (ts.isIdentifier(declaration.name) && declaration.name.text === name)
        definitions.add(declaration.name);
  }
  const declareName = (name: ts.BindingName, locals: Set<string>) => {
    if (ts.isIdentifier(name)) {if(!definitions.has(name))locals.add(name.text);}
    else
      for (const element of name.elements)
        if (ts.isBindingElement(element)) declareName(element.name, locals);
  };
  const scopeLocals = (scope: ts.Node) => {
    const locals = new Set<string>();
    if (ts.isFunctionLike(scope))
      for (const parameter of scope.parameters)
        declareName(parameter.name, locals);
    const collectLocals = (node: ts.Node) => {
      if (
        (ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) &&
        node.name &&
        !definitions.has(node.name)
      )
        locals.add(node.name.text);
      if (node !== scope && ts.isFunctionLike(node)) return;
      if (
        ts.isVariableDeclaration(node) ||
        ts.isParameter(node) ||
        ts.isBindingElement(node)
      )
        declareName(node.name, locals);
      ts.forEachChild(node, collectLocals);
    };
    collectLocals(scope);
    return locals;
  };
  const visit = (node: ts.Node) => {
    const scoped =
      ts.isSourceFile(node) ||
      ts.isFunctionLike(node) ||
      ts.isBlock(node) ||
      ts.isClassExpression(node) ||
      ts.isCatchClause(node);
    if (scoped) scopes.push({ node, locals: scopeLocals(node) });
    if (ts.isIdentifier(node) && !definitions.has(node)) {
      let keys: readonly string[] = [];
      let exact = true;
      let reason = "lexically-bound-declaration";
      const parent = node.parent;
      if (ts.isImportSpecifier(parent)) {
        keys = bindings.get(file)?.get(parent.name.text) ?? [];
        reason = "module-import-binding";
      } else if (ts.isExportSpecifier(parent)) {
        const declaration = parent.parent.parent;
        if (ts.isExportDeclaration(declaration)) {
          if (declaration.moduleSpecifier === undefined) {
            const localName = (parent.propertyName ?? parent.name).text;
            keys = bindings.get(file)?.get(localName) ?? [];
            reason = "module-local-export-binding";
          } else if (ts.isStringLiteral(declaration.moduleSpecifier)) {
            const importedName = (parent.propertyName ?? parent.name).text;
            const target = reexports.get(`${declaration.moduleSpecifier.text}\0${importedName}`);
            if (target !== undefined) {
              const fact: Exclude<SourceImportTarget, readonly string[]> = Array.isArray(target)
                ? { entityKeys: target, exact: true }
                : (target as Exclude<SourceImportTarget, readonly string[]>);
              keys = fact.entityKeys;
              exact = fact.exact;
              reason = "module-reexport-binding";
            }
          }
        }
      } else if (ts.isPropertyAccessExpression(parent) && parent.name === node) {
        if (parent.expression.kind === ts.SyntaxKind.ThisKeyword) {
          let owner: ts.Node | undefined = parent;
          while (owner && !ts.isClassDeclaration(owner) && !ts.isClassExpression(owner)) {
            // A nested ordinary function owns a different `this`; arrows inherit the method's receiver.
            if (
              ts.isFunctionExpression(owner) ||
              ts.isFunctionDeclaration(owner)
            ) {
              owner = undefined;
              break;
            }
            owner = owner.parent;
          }
          keys = owner ? (members.get(owner)?.get(node.text) ?? []) : [];
          exact = false;
          reason = "class-member-dynamic-dispatch";
        } else if (ts.isIdentifier(parent.expression)) {
          let receiverKeys: readonly string[] = [];
          for (let i = scopes.length - 1; i >= 0; i--) {
            const scope = scopes[i]!;
            if (scope.locals.has(parent.expression.text)) break;
            const found = bindings.get(scope.node)?.get(parent.expression.text);
            if (found) {
              receiverKeys = found;
              break;
            }
          }
          const matched: string[] = [];
          for (const receiverKey of receiverKeys) {
            for (const owner of classNodes.get(receiverKey) ?? []) {
              for (const memberKey of members.get(owner)?.get(node.text) ?? []) {
                if (!matched.includes(memberKey)) matched.push(memberKey);
              }
            }
          }
          keys = matched;
          exact = false;
          reason = "class-member-dynamic-dispatch";
        }
      } else if (
        !(ts.isPropertyAssignment(parent) && parent.name === node) &&
        !(ts.isVariableDeclaration(parent) && parent.name === node) &&
        !(ts.isParameter(parent) && parent.name === node) &&
        !(ts.isBindingElement(parent) && parent.name === node) &&
        !(ts.isMethodDeclaration(parent) && parent.name === node)
      ) {
        for (let i = scopes.length - 1; i >= 0; i--) {
          const scope = scopes[i]!;
          if (scope.locals.has(node.text)) break;
          const found = bindings.get(scope.node)?.get(node.text);
          if (found) {
            keys = found;
            break;
          }
        }
      }
      if (keys.length)
        symbols.push({
          start: node.getStart(file),
          end: node.end,
          role: "reference",
          entityKeys: keys,
          exact: exact && keys.length === 1 && (reason === "module-reexport-binding" || !uncertain.has(node.text)),
          reason,
        });
    }
    ts.forEachChild(node, visit);
    if (scoped) scopes.pop();
  };
  visit(file);
  return symbols.sort((a, b) => a.start - b.start || a.end - b.end);
}
