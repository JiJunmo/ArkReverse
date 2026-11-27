import { retainRewriteOrigins, type ReadableNodeOrigins } from './readable-origins.js';
import * as ts from 'typescript';
import { copyExpression, singleAssignment } from './readable-ast.js';
import { facts, canRelocate, firstEvaluation, helper, stable, statementIn, temporary, unwrap, type Bindings } from './readable-analysis.js';
import { observableEffects, ReadableEffectAnalysis, readableLiveness } from './readable-effects.js';
import { readableReachingWrites } from './readable-flow.js';

const primitive = (expression: ts.Expression): boolean => {
  const node = unwrap(expression);
  return ts.isStringLiteral(node) || ts.isNumericLiteral(node) || ts.isBigIntLiteral(node) ||
    [ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword, ts.SyntaxKind.NullKeyword].includes(node.kind) ||
    ts.isVoidExpression(node) && ts.isNumericLiteral(node.expression) ||
    ts.isPrefixUnaryExpression(node) && [ts.SyntaxKind.PlusToken, ts.SyntaxKind.MinusToken].includes(node.operator) && ts.isNumericLiteral(node.operand);
};
function producer(statement: ts.Statement): { name: string; value: ts.Expression; declaration?: ts.VariableDeclaration } | undefined {
  if (ts.isVariableStatement(statement) && statement.declarationList.declarations.length === 1) {
    const declaration = statement.declarationList.declarations[0]!;
    if (ts.isIdentifier(declaration.name) && declaration.initializer)
      return { name: declaration.name.text, value: declaration.initializer, declaration };
  }
  return singleAssignment(statement) ?? undefined;
}
function replaceProducer(statement: ts.Statement, value: ts.Expression): ts.Statement {
  const item = producer(statement)!;
  if (item.declaration && ts.isVariableStatement(statement)) return ts.factory.updateVariableStatement(statement,
    statement.modifiers, ts.factory.updateVariableDeclarationList(statement.declarationList, [ts.factory.updateVariableDeclaration(
      item.declaration, item.declaration.name, item.declaration.exclamationToken, item.declaration.type, value)]));
  return ts.factory.createExpressionStatement(ts.factory.createAssignment(ts.factory.createIdentifier(item.name), value));
}
function consumerExpression(statement: ts.Statement): ts.Expression | undefined {
  if (ts.isReturnStatement(statement) || ts.isThrowStatement(statement)) return statement.expression;
  if (ts.isExpressionStatement(statement)) return statement.expression;
  if (ts.isIfStatement(statement) || ts.isSwitchStatement(statement)) return statement.expression;
  return producer(statement)?.value;
}
/** Strict equality is symmetric, but evaluation order is not. Orient it to keep the
 * already-evaluated producer first before embedding it into its unique use. */
function orientFirst(expression: ts.Expression, use: ts.Identifier, value: ts.Expression, at: ts.Statement,
    bindings: Bindings, context: ts.TransformationContext): ts.Expression | undefined {
  if (firstEvaluation(expression, use, value, at, bindings)) return expression;
  const visit: ts.Visitor = node => retainRewriteOrigins(node, rewrite(node));
        const rewrite: ts.Visitor = node => {
    if (ts.isFunctionLike(node)) return node;
    if (ts.isBinaryExpression(node) && [ts.SyntaxKind.EqualsEqualsEqualsToken,
        ts.SyntaxKind.ExclamationEqualsEqualsToken].includes(node.operatorToken.kind) &&
        firstEvaluation(node.right, use, value, at, bindings))
      return ts.factory.updateBinaryExpression(node, node.right, node.operatorToken, node.left);
    return ts.visitEachChild(node, visit, context);
  };
  const result = ts.visitNode(expression, visit) as ts.Expression;
  return firstEvaluation(result, use, value, at, bindings) ? result : undefined;
}

/** Complete an unescaped literal before its first observation. No getter is considered pure. */
function literalPlan(statements: readonly ts.Statement[], start: number, block: ts.Block,
    bindings: Bindings, context: ts.TransformationContext): { statement: ts.Statement; prefix: readonly ts.Statement[]; end: number } | undefined {
  const initial = statements[start]!, item = producer(initial);
  if (!item || !temporary(item.name)) return;
  const literal = unwrap(item.value), array = ts.isArrayLiteralExpression(literal), object = ts.isObjectLiteralExpression(literal);
  if (!array && !object) return;
  const binding = bindings.at(item.name, initial);
  if (!binding || binding.nested || binding.declarations.length !== 1 || binding.writes.length !== 1 || !binding.reads.length) return;
  if (object && literal.properties.some(property => !ts.isPropertyAssignment(property) ||
      !(ts.isIdentifier(property.name) || ts.isStringLiteral(property.name) || ts.isNumericLiteral(property.name)))) return;
  const stores: { key: string; value: ts.Expression }[] = [], receivers = new Set<ts.Identifier>();
  let end = start + 1;
  const prefix: ts.Statement[] = [];
  const routeStatement = statements[end], route = singleAssignment(routeStatement);
  const routeBinding = route && bindings.at(route.name, routeStatement!);
  const routeDeclaration = routeBinding?.declarations[0] && bindings.index.parent(routeBinding.declarations[0]);
  const routeList = routeDeclaration && bindings.index.parent(routeDeclaration);
  const literalHasNoUserWork = array && literal.elements.every(primitive) ||
    object && (literal as ts.ObjectLiteralExpression).properties.every(property =>
      ts.isPropertyAssignment(property) && primitive(property.initializer));
  // An initialized private route store cannot observe the fresh literal. Move
  // only this first marker, before any field RHS; later route changes stay put.
  if (route && /^__ark_catchRoute(?:_\d+)?$/.test(route.name) && ts.isNumericLiteral(unwrap(route.value)) &&
      literalHasNoUserWork && routeBinding?.bound && !routeBinding.nested && routeBinding.declarations.length === 1 &&
      routeList && ts.isVariableDeclarationList(routeList) && !!(routeList.flags & ts.NodeFlags.Let) &&
      bindings.index.before(routeBinding.declarations[0]!, initial)) {
    prefix.push(routeStatement!); end++;
  }
  for (; end < statements.length; end++) {
    const statement = statements[end]!;
    if (!ts.isExpressionStatement(statement)) break;
    const call = unwrap(statement.expression);
    if (!helper(call, '__ark_defineOwn', bindings) || call.arguments.length !== 3) break;
    const receiver = call.arguments[0]!, key = unwrap(call.arguments[1]!), value = call.arguments[2]!;
    if (!ts.isIdentifier(receiver) || receiver.text !== item.name || !(ts.isStringLiteral(key) || ts.isNumericLiteral(key))) break;
    let observed = false;
    const check = (node: ts.Node): void => {
      if (ts.isIdentifier(node) && node.text === item.name) observed = true;
      ts.forEachChild(node, check);
    };
    check(value);
    if (observed) return;
    stores.push({ key: key.text, value }); receivers.add(receiver);
  }
  if (!stores.length) return;
  // Catch/finally or an earlier observation can see partial initialization.
  if (binding.reads.some(read => !receivers.has(read) && (() => {
    const use = statementIn(read, block, bindings);
    return !use || statements.indexOf(use) < end;
  })())) return;
  let result: ts.Expression;
  if (array) {
    const elements: ts.Expression[] = [...(literal as ts.ArrayLiteralExpression).elements] as ts.Expression[];
    for (const store of stores) {
      const index = Number(store.key);
      if (!/^(0|[1-9]\d*)$/.test(store.key) || !Number.isSafeInteger(index) || index < elements.length || index > 256) return;
      while (elements.length < index) elements.push(ts.factory.createOmittedExpression());
      elements.push(copyExpression(store.value, context));
    }
    result = ts.factory.createArrayLiteralExpression(elements);
  } else {
    const properties = [...literal.properties] as ts.PropertyAssignment[];
    const names = properties.map(property => (property.name as ts.Identifier | ts.StringLiteral | ts.NumericLiteral).text);
    if (names.includes('__proto__')) return;
    let lastIndex = -1;
    // Existing observable values execute before appended stores. Never move a
    // store in front of one or erase it by replacing an observable initializer.
    const lastInitialEffect = properties.reduce((last, property, index) => primitive(property.initializer) ? last : index, -1);
    for (const store of stores) {
      const index = names.indexOf(store.key);
      // Existing placeholder keys retain insertion order and value-evaluation order.
      if (index >= 0 && (index < lastIndex || !primitive(properties[index]!.initializer) || index <= lastInitialEffect)) return;
      const name = store.key === '__proto__' ? ts.factory.createComputedPropertyName(ts.factory.createStringLiteral(store.key)) :
        ts.factory.createStringLiteral(store.key);
      const property = ts.factory.createPropertyAssignment(name, copyExpression(store.value, context));
      if (index >= 0) { properties[index] = property; lastIndex = index; }
      else { names.push(store.key); properties.push(property); lastIndex = properties.length - 1; }
    }
    // Repeated stores would erase an earlier observable RHS.
    if (new Set(stores.map(store => store.key)).size !== stores.length) return;
    result = ts.factory.createObjectLiteralExpression(properties);
  }
  const statement = replaceProducer(initial, result);
  for (const original of statements.slice(start, end)) retainRewriteOrigins(original, statement);
  return { statement, prefix, end };
}

export function transformReadableValues(body: ts.Block, parameters: readonly string[],
    options: { readonly thisInitialized?: boolean; readonly origins?: ReadableNodeOrigins } = {}): { body: ts.Block; changed: boolean; bindings: Bindings } {
  const bindings = facts(body, parameters), effects = new ReadableEffectAnalysis(bindings, options.origins);
  let reaching: ReturnType<typeof readableReachingWrites> | undefined;
  let liveness: ReturnType<typeof readableLiveness> | undefined;
  const live = () => liveness ??= readableLiveness(body, effects);
  let changed = false;
  const result = ts.transform(body, [context => {
    const f = context.factory;
    const catchRoute = (name: string): boolean => /^__ark_catchRoute(?:_\d+)?$/.test(name);
    const initializedLocal = (node: ts.Expression, rootOnly: boolean): boolean => {
      if (!ts.isIdentifier(node)) return false;
      const binding = bindings.at(node.text, node);
      if (!binding?.bound || binding.declarations.length !== 1) return false;
      const name = binding.declarations[0]!;
      const declaration = bindings.index.parent(name);
      const list = declaration && bindings.index.parent(declaration);
      const statement = list && bindings.index.parent(list);
      const scope = statement && bindings.index.parent(statement);
      return !!list && ts.isVariableDeclarationList(list) && !!statement && ts.isVariableStatement(statement) &&
        !!scope && ts.isBlock(scope) && (!rootOnly || scope === body) &&
        !!statementIn(node, scope, bindings) && bindings.index.before(name, node);
    };
    const visit: ts.Visitor = node => retainRewriteOrigins(node, rewrite(node));
        const rewrite: ts.Visitor = node => {
      if (ts.isFunctionLike(node)) return node;
      if (ts.isExpressionStatement(node)) {
        const expression = unwrap(node.expression);
        if(options.thisInitialized&&expression.kind===ts.SyntaxKind.ThisKeyword){changed=true;return f.createEmptyStatement();}
        if (ts.isBinaryExpression(expression) && expression.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
            ts.isIdentifier(expression.left) && catchRoute(expression.left.text) && ts.isNumericLiteral(expression.right) &&
            initializedLocal(expression.left, false) && !effects.of(expression).mayThrow) {
          const binding = bindings.at(expression.left.text, expression.left);
          if (binding && !binding.nested && !binding.reads.length) { changed = true; return f.createEmptyStatement(); }
        }
        if (ts.isIdentifier(expression) && (initializedLocal(expression, !temporary(expression.text) ? false : true) ||
            initializedLocal(expression, false) || stable(expression, node, bindings))) {
          changed = true; return f.createEmptyStatement();
        }
        if (helper(expression, '__ark_definedLexical', bindings) && expression.arguments[0] && primitive(expression.arguments[0]) &&
            expression.arguments.slice(1).every(primitive)) { changed = true; return f.createEmptyStatement(); }
      }
      // One owner for unused producers: the same effect facts used by forwarding.
      if (ts.isVariableStatement(node) && node.declarationList.declarations.length === 1) {
        const declaration = node.declarationList.declarations[0]!;
        if (ts.isIdentifier(declaration.name) && temporary(declaration.name.text) && declaration.initializer) {
          const binding = bindings.at(declaration.name.text, declaration.name);
          if (binding?.bound && !binding.nested && binding.declarations.length === 1 &&
              binding.reads.length === 0 && binding.writes.length === 1) {
            const effect = effects.of(declaration.initializer);
            changed = true;
            return observableEffects(effect) || effect.writes.size > 0
              ? f.createExpressionStatement(declaration.initializer) : f.createEmptyStatement();
          }
        }
      }
      if (ts.isIfStatement(node)) {
        const test = unwrap(node.expression);
        const undef = (value: ts.Expression) => { const operand = unwrap(value); return ts.isVoidExpression(operand) && ts.isNumericLiteral(operand.expression); };
        if (ts.isBinaryExpression(test) &&
            (test.operatorToken.kind === ts.SyntaxKind.EqualsEqualsToken || test.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken) &&
            undef(test.left) && undef(test.right)) {
          changed = true; return ts.visitNode(node.thenStatement, visit);
        }
      }
      if (ts.isSwitchStatement(node) && ts.isIdentifier(node.expression) && catchRoute(node.expression.text) &&
          initializedLocal(node.expression, false) && node.caseBlock.clauses.every(clause =>
            (!ts.isCaseClause(clause) || ts.isNumericLiteral(clause.expression)) && clause.statements.every(statement =>
              ts.isEmptyStatement(statement) || ts.isBreakStatement(statement) && !statement.label))) {
        changed = true; return f.createEmptyStatement();
      }
      if (ts.isVariableStatement(node) && (node.declarationList.flags & ts.NodeFlags.Let) && node.declarationList.declarations.length === 1) {
        const declaration = node.declarationList.declarations[0]!;
        if (ts.isIdentifier(declaration.name) && catchRoute(declaration.name.text) && !declaration.initializer) {
          const binding = bindings.at(declaration.name.text, declaration.name);
          if (binding?.bound && !binding.nested && binding.declarations.length === 1 && !binding.reads.length && !binding.writes.length) {
            changed = true; return f.createEmptyStatement();
          }
        }
      }
      if (helper(node, '__ark_definedLexical', bindings) && node.arguments[0] && primitive(node.arguments[0]) &&
          node.arguments.slice(1).every(primitive)) { changed = true; return ts.visitNode(node.arguments[0], visit); }
      if (ts.isIfStatement(node) && node.elseStatement && ts.isBlock(node.elseStatement) && !node.elseStatement.statements.length) {
        changed = true; return ts.visitEachChild(f.updateIfStatement(node, node.expression, node.thenStatement, undefined), visit, context);
      }
      if (ts.isTryStatement(node) && node.catchClause?.variableDeclaration &&
          ts.isIdentifier(node.catchClause.variableDeclaration.name) && node.catchClause.block.statements.length === 1) {
        const statement = node.catchClause.block.statements[0]!;
        if (ts.isThrowStatement(statement) && statement.expression && ts.isIdentifier(statement.expression) &&
            statement.expression.text === node.catchClause.variableDeclaration.name.text) {
          changed = true;
          if (node.finallyBlock) {
            return ts.visitEachChild(f.updateTryStatement(node, node.tryBlock, undefined, node.finallyBlock), visit, context);
          }
          // Keep the try body's lexical block, including declarations and nested entity tags.
          return ts.visitNode(node.tryBlock, visit);
        }
      }
      if(ts.isCatchClause(node)&&node.variableDeclaration&&ts.isIdentifier(node.variableDeclaration.name)){
        const alias=singleAssignment(node.block.statements[0]),error=node.variableDeclaration.name;
        const target=alias&&bindings.at(alias.name,node.block.statements[0]!),caught=bindings.at(error.text,error);
        const inside=(read:ts.Node)=>{let current:ts.Node|undefined=read;while(current){if(current===node)return true;current=bindings.index.parent(current);}return false;};
        if(alias&&temporary(alias.name)&&ts.isIdentifier(alias.value)&&bindings.key(alias.value.text,alias.value)===bindings.key(error.text,error)&&
          target?.bound&&!target.nested&&target.declarations.length===1&&target.writes.length===1&&target.reads.every(inside)&&
          caught?.reads.length===1&&caught.reads[0]===alias.value){
          changed=true;const variable=f.updateVariableDeclaration(node.variableDeclaration,f.createIdentifier(alias.name),undefined,node.variableDeclaration.type,undefined);
          retainRewriteOrigins(node.block.statements[0]!,variable);
          return ts.visitEachChild(f.updateCatchClause(node,variable,f.updateBlock(node.block,node.block.statements.slice(1))),visit,context);
        }
      }
      if (ts.isBlock(node)) {
        let statements = [...node.statements];
        let edited = false;
        for (let i = 0; i < statements.length; i++) {
          const statement = statements[i]!, item = producer(statement);
          const guardStatement=statements[i+1];
          const guard=guardStatement&&ts.isExpressionStatement(guardStatement)?unwrap(guardStatement.expression):undefined;
          const callStatement=statements[i+2],call=callStatement&&ts.isExpressionStatement(callStatement)?unwrap(callStatement.expression):undefined;
          if(item&&temporary(item.name)&&item.declaration&&guard&&helper(guard,'__ark_definedLexical',bindings)&&
            call&&helper(call,'__ark_call',bindings)&&call.arguments.length===3&&ts.isArrayLiteralExpression(call.arguments[2]!)){
            const args=call.arguments[2],last=args.elements.at(-1),binding=bindings.at(item.name,statement);
            if(last&&ts.isIdentifier(last)&&last.text===item.name&&binding?.bound&&!binding.nested&&binding.writes.length===1&&
              binding.reads.length===1&&binding.reads[0]===last&&firstEvaluation(call,last,item.value,statement,bindings)&&
              canRelocate(item.value,last,bindings)&&!ts.isFunctionLike(unwrap(item.value))&&!ts.isClassExpression(unwrap(item.value))){
              const store=f.createAssignment(f.createIdentifier(item.name),copyExpression(item.value,context));
              retainRewriteOrigins(statement,store);
              const value=f.createParenthesizedExpression(f.createCommaListExpression([store,guard,copyExpression(last,context)]));
              const array=f.updateArrayLiteralExpression(args,[...args.elements.slice(0,-1),value]);
              const updated=f.updateCallExpression(call,call.expression,call.typeArguments,[call.arguments[0]!,call.arguments[1]!,array]);
              const declaration=f.createVariableStatement(undefined,f.createVariableDeclarationList([
                f.updateVariableDeclaration(item.declaration,item.declaration.name,item.declaration.exclamationToken,item.declaration.type,undefined)],ts.NodeFlags.Let));
              retainRewriteOrigins(statement,declaration);
              statements.splice(i,3,declaration,f.updateExpressionStatement(callStatement as ts.ExpressionStatement,updated));edited=true;break;
            }
          }
          if(item&&temporary(item.name)&&guard&&helper(guard,'__ark_definedLexical',bindings)&&guard.arguments.length===2&&
            ts.isIdentifier(guard.arguments[0]!)&&guard.arguments[0].text===item.name&&ts.isStringLiteral(guard.arguments[1]!)){
            const binding=bindings.at(item.name,statement);
            if(binding?.bound&&!binding.nested&&binding.declarations.length===1&&binding.reads.every(read=>{
              const use=statementIn(read,node,bindings);return !!use&&statements.indexOf(use)>i;
            })){
              const value=f.updateCallExpression(guard,guard.expression,guard.typeArguments,[item.value,guard.arguments[1]!]);
              retainRewriteOrigins(guardStatement!,value);
              statements.splice(i,2,replaceProducer(statement,value));edited=true;break;
            }
          }
          const literal = literalPlan(statements, i, node, bindings, context);
          if (literal) { statements.splice(i, literal.end - i, ...literal.prefix, literal.statement); edited = true; break; }
          if (!item || !temporary(item.name)) continue;
          const binding = bindings.at(item.name, statement);
          if (!binding || binding.nested || binding.declarations.length !== 1) continue;
          if (!item.declaration && !live().get(statement)?.has(bindings.key(item.name, statement)) && live().has(statement)) {
            const declaration = binding.declarations[0]!;
            const variable = bindings.index.parent(declaration), list = variable && bindings.index.parent(variable);
            if (!list || !ts.isVariableDeclarationList(list) || (list.flags & ts.NodeFlags.Const)) continue;
            if (!bindings.index.before(declaration, statement)) continue;
            const scope = bindings.index.blockOf(declaration);
            if (!scope || !statementIn(statement, scope, bindings)) continue;
            const effect = effects.of(item.value);
            statements.splice(i, 1, ...(observableEffects(effect) || effect.writes.size > 0 ? [f.createExpressionStatement(item.value)] : []));
            edited = true; break;
          }
          const write=item.declaration??(ts.isExpressionStatement(statement)?unwrap(statement.expression):undefined);
          const value = unwrap(item.value);
          const copyableAtom = primitive(value) || value.kind === ts.SyntaxKind.ThisKeyword && options.thisInitialized === true;
          if (copyableAtom && binding.writes.length === 1 && binding.reads.length > 1) {
            const readTargets = binding.reads.map(read => ({ read, stmt: statementIn(read, node, bindings) }));
            if (readTargets.every(t => t.stmt && statements.indexOf(t.stmt) > i && canRelocate(item.value, t.read, bindings))) {
              const targetReadSet = new Set(binding.reads);
              const sub: ts.Visitor = child => ts.isIdentifier(child) && targetReadSet.has(child) ?
                copyExpression(item.value, context) : ts.visitEachChild(child, sub, context);
              for (let k = i + 1; k < statements.length; k++) {
                statements[k] = ts.visitNode(statements[k]!, sub) as ts.Statement;
              }
              statements.splice(i, 1); edited = true; break;
            }
          }
          const flow=()=>reaching??=readableReachingWrites(body,bindings);
          const uses=binding.writes.length===1&&binding.reads.length===1?binding.reads:
            write&&!binding.reads.some(read=>!flow().reads.has(read)||flow().reads.get(read)!.has(null))?flow().uses.get(write)??[]:[];
          if(uses.length!==1||binding.writes.length!==1&&flow().reads.get(uses[0]!)?.size!==1)continue;
          if (item.declaration && binding.writes.length > 1 && ts.isVariableStatement(statement) &&
              (statement.declarationList.flags & ts.NodeFlags.Const)) continue;
          if (item.declaration && (ts.isArrowFunction(value) || ts.isFunctionExpression(value) && !value.name ||
              ts.isClassExpression(value) && !value.name)) continue;
          const use = uses[0]!, target = statementIn(use, node, bindings), targetIndex = target ? statements.indexOf(target) : -1;
          if (targetIndex <= i || !target || !canRelocate(item.value, use, bindings)) continue;
          const dependency = effects.of(item.value).reads;
          if (statements.slice(i + 1, targetIndex).some(gap => !effects.transparent(gap, dependency))) continue;
          const expression = consumerExpression(target);
          if (!expression) continue;
          const oriented = orientFirst(expression, use, item.value, statement, bindings, context);
          if (!oriented) continue;
          const substitute: ts.Visitor = child => {
            if (child === use) return copyExpression(item.value, context);
            return retainRewriteOrigins(child, ts.visitEachChild(child, substitute, context));
          };
          const replacement = ts.visitNode(oriented, substitute) as ts.Expression;
          const replace: ts.Visitor = child => retainRewriteOrigins(child, child === expression ? replacement : ts.visitEachChild(child, replace, context));
          statements[targetIndex] = ts.visitNode(target, replace) as ts.Statement;
          if (item.declaration && binding.writes.length > 1 && ts.isVariableStatement(statement)) {
            // Forward this initializer while keeping storage for later writes.
            // Removing the declaration would turn those writes into globals or
            // ReferenceErrors, including for saved recursive callbacks.
            statements[i] = f.updateVariableStatement(statement, statement.modifiers,
              f.updateVariableDeclarationList(statement.declarationList, [f.updateVariableDeclaration(
                item.declaration, item.declaration.name, item.declaration.exclamationToken, item.declaration.type, undefined)]));
          } else statements.splice(i, 1);
          edited = true; break;
        }
        if (node === body && statements.at(-1) && ts.isReturnStatement(statements.at(-1)!) &&
            !(statements.at(-1)! as ts.ReturnStatement).expression) { statements.pop(); edited = true; }
        if (edited) changed = true;
        const children = statements.map(statement => ts.visitNode(statement, visit) as ts.Statement);
        return !edited && children.every((statement, index) => statement === node.statements[index]) ? node : f.updateBlock(node, children);
      }
      return ts.visitEachChild(node, visit, context);
    };
    return root => ts.visitNode(root, visit) as ts.Block;
  }]);
  const output = result.transformed[0]!; result.dispose();
  return { body: output, changed, bindings };
}
