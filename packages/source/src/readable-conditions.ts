import * as ts from 'typescript';
import { copyExpression, sameStableExpression, singleAssignment } from './readable-ast.js';
import { temporary, unwrap, stable, statementIn, type Bindings } from './readable-analysis.js';
function statements(node: ts.Statement): readonly ts.Statement[] { return ts.isBlock(node) ? node.statements : [node]; }
function checkedNullish(expression:ts.Expression,kind:'null'|'undefined',operator:ts.SyntaxKind=ts.SyntaxKind.ExclamationEqualsEqualsToken):ts.Identifier|undefined {
 const test=unwrap(expression);if(!ts.isBinaryExpression(test)||test.operatorToken.kind!==operator)return;
 const matches=(value:ts.Expression)=>kind==='null'?value.kind===ts.SyntaxKind.NullKeyword:ts.isVoidExpression(value)&&ts.isNumericLiteral(value.expression);
 const a=unwrap(test.left),b=unwrap(test.right);return matches(a)&&ts.isIdentifier(b)?b:matches(b)&&ts.isIdentifier(a)?a:undefined;
}
function checkedLooseNullish(expression:ts.Expression):ts.Identifier|undefined {
 return checkedNullish(expression,'null',ts.SyntaxKind.ExclamationEqualsToken)
  ?? checkedNullish(expression,'undefined',ts.SyntaxKind.ExclamationEqualsToken);
}
function constantTruthiness(expression:ts.Expression):boolean|undefined {
 const expr=unwrap(expression);
 if(expr.kind===ts.SyntaxKind.FalseKeyword||expr.kind===ts.SyntaxKind.NullKeyword)return false;
 if(expr.kind===ts.SyntaxKind.TrueKeyword)return true;
 if(ts.isNumericLiteral(expr)){const n=Number(expr.text);return Number.isNaN(n)?undefined:n!==0;}
 if(ts.isStringLiteral(expr))return expr.text.length>0;
 if(ts.isVoidExpression(expr)){
  const inner=unwrap(expr.expression);
  if(ts.isNumericLiteral(inner)||ts.isStringLiteral(inner)||
   inner.kind===ts.SyntaxKind.NullKeyword||inner.kind===ts.SyntaxKind.TrueKeyword||inner.kind===ts.SyntaxKind.FalseKeyword)
   return false;
 }
 return;
}
function hasHoistedDeclaration(node:ts.Node):boolean {
 let found=false;
 const walk=(current:ts.Node)=>{
  if(found)return;
  if(ts.isFunctionDeclaration(current)){found=true;return;}
  if(ts.isFunctionLike(current)||ts.isClassLike(current))return;
  if(ts.isVariableDeclarationList(current)&&(current.flags&(ts.NodeFlags.Let|ts.NodeFlags.Const))===0){
   found=true;return;
  }
  ts.forEachChild(current,walk);
 };
 walk(node);
 return found;
}
function hasBlockScopedDeclaration(list:readonly ts.Statement[]):boolean {
 return list.some(stmt=>
  ts.isClassDeclaration(stmt)||ts.isFunctionDeclaration(stmt)||
  (ts.isVariableStatement(stmt)&&(stmt.declarationList.flags&(ts.NodeFlags.Let|ts.NodeFlags.Const))!==0));
}
function repeatable(node: ts.Expression, bindings: Bindings): boolean {
    node = unwrap(node);
    if (!ts.isIdentifier(node))
        return false;
    const binding = bindings.get(node.text);
    return !!binding && !binding.nested && (binding.parameter ? binding.declarations.length === 0 : binding.declarations.length === 1);
}
function choice(test: ts.Expression, yes: ts.Expression, no: ts.Expression, bindings: Bindings): ts.Expression {
    const f = ts.factory, a = unwrap(test), b = unwrap(yes);
    if (repeatable(test, bindings) && ts.isIdentifier(a) && ts.isIdentifier(b) && a.text === b.text)
        return f.createBinaryExpression(test, ts.SyntaxKind.BarBarToken, no);
    if (yes.kind === ts.SyntaxKind.FalseKeyword && no.kind === ts.SyntaxKind.TrueKeyword)
        return f.createPrefixUnaryExpression(ts.SyntaxKind.ExclamationToken, test);
    if (yes.kind === ts.SyntaxKind.TrueKeyword && no.kind === ts.SyntaxKind.FalseKeyword)
        return f.createPrefixUnaryExpression(ts.SyntaxKind.ExclamationToken, f.createPrefixUnaryExpression(ts.SyntaxKind.ExclamationToken, test));
    return f.createConditionalExpression(test, undefined, yes, undefined, no);
}
function optionalCallRegion(node:ts.IfStatement,bindings:Bindings,context:ts.TransformationContext):ts.Statement|undefined {
 const empty=(statement:ts.Statement|undefined)=>!statement||ts.isBlock(statement)&&!statement.statements.length;
 if(!empty(node.elseStatement))return;
 let base:ts.Identifier|undefined;
 let body:readonly ts.Statement[]|undefined;
 const loose=checkedLooseNullish(node.expression);
 if(loose&&repeatable(loose,bindings)){
  base=loose;body=statements(node.thenStatement);
 }else{
  const outerNull=checkedNullish(node.expression,'null');
  const outerUndef=outerNull?undefined:checkedNullish(node.expression,'undefined');
  const candidate=outerNull??outerUndef;
  const outer=statements(node.thenStatement);
  if(!candidate||!repeatable(candidate,bindings)||outer.length!==1||!ts.isIfStatement(outer[0]!))return;
  const inner=outer[0]!,defined=checkedNullish(inner.expression,outerNull?'undefined':'null');
  if(!defined||bindings.key(candidate.text,candidate)!==bindings.key(defined.text,defined)||!empty(inner.elseStatement))return;
  base=candidate;body=statements(inner.thenStatement);
 }
 if(!base||!body||body.length!==1||!ts.isExpressionStatement(body[0]!))return;
 const call=unwrap(body[0].expression);if(!ts.isCallExpression(call)||ts.isOptionalChain(call))return;
 const f=context.factory;
 const baseKey=bindings.key(base.text,base);
 const isBase=(expr:ts.Expression)=>ts.isIdentifier(expr)&&bindings.key(expr.text,expr)===baseKey;
 const lift=(expression:ts.Expression):ts.Expression|undefined=>{
  const target=unwrap(expression);
  if(ts.isOptionalChain(target))return;
  if(ts.isPropertyAccessExpression(target)){
   const receiver=unwrap(target.expression),head=isBase(receiver);
   const parent=head?copyExpression(base!,context):lift(receiver);if(!parent)return;
   return f.createPropertyAccessChain(parent,head?f.createToken(ts.SyntaxKind.QuestionDotToken):undefined,target.name);
  }
  if(ts.isElementAccessExpression(target)){
   const receiver=unwrap(target.expression),head=isBase(receiver);
   const parent=head?copyExpression(base!,context):lift(receiver);if(!parent)return;
   return f.createElementAccessChain(parent,head?f.createToken(ts.SyntaxKind.QuestionDotToken):undefined,target.argumentExpression);
  }
  if(ts.isCallExpression(target)){
   const callee=unwrap(target.expression),head=isBase(callee);
   const parent=head?copyExpression(base!,context):lift(callee);if(!parent)return;
   return f.createCallChain(parent,head?f.createToken(ts.SyntaxKind.QuestionDotToken):undefined,target.typeArguments,target.arguments);
  }
  return;
 };
 const directCallee=unwrap(call.expression);
 if(isBase(directCallee))
  return f.createExpressionStatement(f.createCallChain(copyExpression(base,context),f.createToken(ts.SyntaxKind.QuestionDotToken),call.typeArguments,call.arguments));
 const callee=lift(call.expression);if(!callee)return;
 return f.createExpressionStatement(f.createCallChain(callee,undefined,call.typeArguments,call.arguments));
}
/** Match the complete guarded property region, including private undefined-copy slots.
 * No getter is duplicated, and any outside read of a removed slot rejects the rewrite. */
function optionalRegion(node: ts.IfStatement, bindings: Bindings, context: ts.TransformationContext): ts.Statement | undefined {
    const f = context.factory, removed = new Set<string>();
    const inside = (child: ts.Node): boolean => { let current: ts.Node | undefined = child; while (current) {
        if (current === node)
            return true;
        current = bindings.index.parent(current);
    } return false; };
    const local = (name: string) => { const value = bindings.get(name); return !!value && !value.nested && value.declarations.length === 1; };
    const undefinedLeaf = (statement: ts.Statement | undefined): string | undefined => {
        if (!statement)
            return;
        const known = new Set<string>();
        let target: string | undefined;
        for (const value of statements(statement)) {
            let next = singleAssignment(value);
            if (!next && ts.isVariableStatement(value) && value.declarationList.declarations.length === 1) {
                const declaration = value.declarationList.declarations[0]!;
                if (ts.isIdentifier(declaration.name) && declaration.initializer)
                    next = { name: declaration.name.text, value: declaration.initializer };
            }
            if (!next || !temporary(next.name) || !local(next.name))
                return;
            const expression = unwrap(next.value);
            if (!(ts.isVoidExpression(expression) && ts.isNumericLiteral(expression.expression) || ts.isIdentifier(expression) && known.has(expression.text)))
                return;
            if (target)
                removed.add(target);
            known.add(next.name);
            target = next.name;
        }
        return target;
    };
    interface Match {
        target: string;
        expression: ts.Expression;
    }
    const match = (outer: ts.IfStatement, prefix?: ts.Expression, expected?: string): Match | undefined => {
        const base = checkedNullish(outer.expression, 'null');
        if (!base || expected && base.text !== expected || !repeatable(base, bindings))
            return;
        const first = statements(outer.thenStatement);
        if (first.length !== 1 || !ts.isIfStatement(first[0]!))
            return;
        const inner = first[0], defined = checkedNullish(inner.expression, 'undefined');
        if (!defined || defined.text !== base.text)
            return;
        const a = undefinedLeaf(outer.elseStatement), b = undefinedLeaf(inner.elseStatement);
        if (!a || a !== b)
            return;
        const success = statements(inner.thenStatement), last = success.at(-1);
        if (!last)
            return;
        const root = prefix ?? base;
        if (success.length === 1) {
            const end = singleAssignment(last), value = end && unwrap(end.value);
            if (end?.name !== a || !value || !ts.isPropertyAccessExpression(value) || !ts.isIdentifier(unwrap(value.expression)) || (unwrap(value.expression) as ts.Identifier).text !== base.text)
                return;
            return { target: a, expression: f.createPropertyAccessChain(root, f.createToken(ts.SyntaxKind.QuestionDotToken), value.name) };
        }
        if (success.length !== 2 || !ts.isIfStatement(last))
            return;
        let stored = singleAssignment(success[0]!);
        if (!stored && ts.isVariableStatement(success[0]!) && success[0].declarationList.declarations.length === 1) {
            const declaration = success[0].declarationList.declarations[0]!;
            if (ts.isIdentifier(declaration.name) && declaration.initializer)
                stored = { name: declaration.name.text, value: declaration.initializer };
        }
        const value = stored && unwrap(stored.value);
        if (!stored || !temporary(stored.name) || !local(stored.name) || !value || !ts.isPropertyAccessExpression(value) ||
            !ts.isIdentifier(unwrap(value.expression)) || (unwrap(value.expression) as ts.Identifier).text !== base.text)
            return;
        removed.add(stored.name);
        const nested = match(last, f.createPropertyAccessChain(root, f.createToken(ts.SyntaxKind.QuestionDotToken), value.name), stored.name);
        return nested?.target === a ? nested : undefined;
    };
    const result = match(node);
    if (!result || !local(result.target))
        return;
    if ([...removed].some(name => bindings.get(name)!.reads.some(read => !inside(read))))
        return;
    return f.createExpressionStatement(f.createAssignment(f.createIdentifier(result.target), copyExpression(result.expression, context)));
}
/** Fold the two strict nullish tests only after branch copies expose the values. */
export function recoverReadableNullish(node:ts.ConditionalExpression,bindings:Bindings):ts.Expression|undefined {
 const equal=(a:ts.Node,b:ts.Node):boolean=>{
  if(a.kind!==b.kind)return false;
  if(ts.isClassLike(a))return false;
  if(ts.isFunctionLike(a)&&ts.isFunctionLike(b)){
   if(!(ts.isFunctionExpression(a)&&ts.isFunctionExpression(b)||ts.isArrowFunction(a)&&ts.isArrowFunction(b)))return false;
   if(a.parameters.length!==0||b.parameters.length!==0)return false;
   if((a.modifiers?.length??0)!==0||(b.modifiers?.length??0)!==0)return false;
   if(ts.isFunctionExpression(a)&&ts.isFunctionExpression(b)&&(a.name?.text??'')!==(b.name?.text??''))return false;
   return !!a.body&&!!b.body&&ts.isBlock(a.body)&&ts.isBlock(b.body)&&a.body.statements.length===0&&b.body.statements.length===0;
  }
  if(ts.isIdentifier(a)&&ts.isIdentifier(b))return a.text===b.text&&bindings.key(a.text,a)===bindings.key(b.text,b);
  if(ts.isLiteralExpression(a)&&ts.isLiteralExpression(b))return a.text===b.text;
  const left:ts.Node[]=[],right:ts.Node[]=[];ts.forEachChild(a,n=>{left.push(n);});ts.forEachChild(b,n=>{right.push(n);});
  return left.length===right.length&&left.every((child,i)=>equal(child,right[i]!));
 };
 const fold=(base:ts.Identifier,value:ts.Expression,fallback:ts.Expression):ts.Expression|undefined=>{
  if(ts.isIdentifier(value)&&bindings.key(value.text,value)===bindings.key(base.text,base)){
   const unwrappedFb=unwrap(fallback);
   const rhs=ts.isBinaryExpression(unwrappedFb)&&
    (unwrappedFb.operatorToken.kind===ts.SyntaxKind.AmpersandAmpersandToken||
     unwrappedFb.operatorToken.kind===ts.SyntaxKind.BarBarToken)
    ? ts.factory.createParenthesizedExpression(unwrappedFb) : fallback;
   return ts.factory.createBinaryExpression(base,ts.SyntaxKind.QuestionQuestionToken,rhs);
  }
  const unwrappedFallback=unwrap(fallback);
  if(!ts.isVoidExpression(unwrappedFallback)||!ts.isNumericLiteral(unwrappedFallback.expression))return;
  const baseKey=bindings.key(base.text,base);
  const isBase=(expr:ts.Expression)=>ts.isIdentifier(expr)&&bindings.key(expr.text,expr)===baseKey;
  const liftChain=(expr:ts.Expression):ts.Expression|undefined=>{
   const target=unwrap(expr);
   if(ts.isOptionalChain(target))return;
   if(ts.isPropertyAccessExpression(target)){
    const receiver=unwrap(target.expression),head=isBase(receiver);
    const parent=head?base:liftChain(receiver);if(!parent)return;
    return ts.factory.createPropertyAccessChain(parent,head?ts.factory.createToken(ts.SyntaxKind.QuestionDotToken):undefined,target.name);
   }
   if(ts.isElementAccessExpression(target)){
    const receiver=unwrap(target.expression),head=isBase(receiver);
    const parent=head?base:liftChain(receiver);if(!parent)return;
    return ts.factory.createElementAccessChain(parent,head?ts.factory.createToken(ts.SyntaxKind.QuestionDotToken):undefined,target.argumentExpression);
   }
   if(ts.isCallExpression(target)){
    const callee=unwrap(target.expression),head=isBase(callee);
    const parent=head?base:liftChain(callee);if(!parent)return;
    return ts.factory.createCallChain(parent,head?ts.factory.createToken(ts.SyntaxKind.QuestionDotToken):undefined,target.typeArguments,target.arguments);
   }
   return;
  };
  return liftChain(value);
 };
 // Pattern 1: x !== null ? (x !== void 0 ? value : fallback) : fallback
 const neqNull=checkedNullish(node.condition,'null',ts.SyntaxKind.ExclamationEqualsEqualsToken);
 const neqUndef=neqNull?undefined:checkedNullish(node.condition,'undefined',ts.SyntaxKind.ExclamationEqualsEqualsToken);
 const neqBase=neqNull??neqUndef;
 if(neqBase&&repeatable(neqBase,bindings)){
  const inner=unwrap(node.whenTrue);
  if(ts.isConditionalExpression(inner)){
   const second=checkedNullish(inner.condition,neqNull?'undefined':'null',ts.SyntaxKind.ExclamationEqualsEqualsToken);
   if(second&&bindings.key(second.text,second)===bindings.key(neqBase.text,neqBase)&&equal(inner.whenFalse,node.whenFalse))
    return fold(neqBase,unwrap(inner.whenTrue),node.whenFalse);
  }
 }
 // Pattern 2: null === x ? fallback : (void 0 === x ? fallback : value)
 const eqNull=checkedNullish(node.condition,'null',ts.SyntaxKind.EqualsEqualsEqualsToken);
 const eqUndef=eqNull?undefined:checkedNullish(node.condition,'undefined',ts.SyntaxKind.EqualsEqualsEqualsToken);
 const eqBase=eqNull??eqUndef;
 if(eqBase&&repeatable(eqBase,bindings)){
  const inner=unwrap(node.whenFalse);
  if(ts.isConditionalExpression(inner)){
   const second=checkedNullish(inner.condition,eqNull?'undefined':'null',ts.SyntaxKind.EqualsEqualsEqualsToken);
   if(second&&bindings.key(second.text,second)===bindings.key(eqBase.text,eqBase)&&equal(inner.whenTrue,node.whenTrue))
    return fold(eqBase,unwrap(inner.whenFalse),node.whenTrue);
  }
 }
 return;
}
export function recoverReadableConditional(node: ts.IfStatement, bindings: Bindings, context: ts.TransformationContext): ts.Statement | readonly ts.Statement[] | undefined {
    const f = context.factory, index = bindings.index, parent = index.parent(node);
    const truthy = constantTruthiness(node.expression);
    if (truthy !== undefined && (!parent || !ts.isLabeledStatement(parent))) {
        const live = truthy ? node.thenStatement : node.elseStatement;
        const dead = truthy ? node.elseStatement : node.thenStatement;
        if (!dead || !hasHoistedDeclaration(dead)) {
            const canSplice = !!parent && (ts.isBlock(parent) || ts.isSourceFile(parent) || ts.isCaseClause(parent) || ts.isDefaultClause(parent));
            if (!live)
                return canSplice ? [] : f.createEmptyStatement();
            if (ts.isBlock(live))
                return canSplice && !hasBlockScopedDeclaration(live.statements) ? [...live.statements] : live;
            return live;
        }
    }
    const optionalCall=optionalCallRegion(node,bindings,context);if(optionalCall)return optionalCall;
    const optional = optionalRegion(node, bindings, context);
    if (optional)
        return optional;
    const emptyBranch = (statement: ts.Statement | undefined): boolean =>
        !statement || (ts.isBlock(statement) && !statement.statements.length);
    const outerThen = statements(node.thenStatement);
    if (emptyBranch(node.elseStatement) && outerThen.length === 1 && ts.isIfStatement(outerThen[0]!) &&
        emptyBranch(outerThen[0].elseStatement)) {
        const inner = outerThen[0];
        const outerNull = checkedNullish(node.expression, 'null');
        const outerUndef = outerNull ? undefined : checkedNullish(node.expression, 'undefined');
        const outerBase = outerNull ?? outerUndef;
        const innerMatch = outerBase ? checkedNullish(inner.expression, outerNull ? 'undefined' : 'null') : undefined;
        const keepForOptionalSelf = !!outerBase && !!innerMatch &&
            bindings.key(outerBase.text, outerBase) === bindings.key(innerMatch.text, innerMatch);
        if (keepForOptionalSelf && repeatable(outerBase, bindings)) {
            return f.updateIfStatement(
                node,
                f.createBinaryExpression(copyExpression(outerBase, context), ts.SyntaxKind.ExclamationEqualsToken, f.createNull()),
                inner.thenStatement,
                undefined,
            );
        }
        const innerThen = statements(inner.thenStatement);
        const innerNull = checkedNullish(inner.expression, 'null');
        const innerUndef = innerNull ? undefined : checkedNullish(inner.expression, 'undefined');
        const innerBase = innerNull ?? innerUndef;
        const innerChildMatch = innerBase && innerThen.length === 1 && ts.isIfStatement(innerThen[0]!) ?
            checkedNullish(innerThen[0].expression, innerNull ? 'undefined' : 'null') : undefined;
        const innerLoose = checkedLooseNullish(inner.expression);
        const keepForOptionalInner = (!!innerBase && !!innerChildMatch &&
            bindings.key(innerBase.text, innerBase) === bindings.key(innerChildMatch.text, innerChildMatch)) ||
            (!!innerLoose && innerThen.length === 1 && ts.isExpressionStatement(innerThen[0]!));
        if (!keepForOptionalSelf && !keepForOptionalInner) {
            const wrapForAnd = (expr: ts.Expression): ts.Expression => {
                if (ts.isParenthesizedExpression(expr)) return expr;
                if (ts.isConditionalExpression(expr) || ts.isArrowFunction(expr) || ts.isYieldExpression(expr) || ts.isSpreadElement(expr))
                    return f.createParenthesizedExpression(expr);
                if (ts.isBinaryExpression(expr)) {
                    const op = expr.operatorToken.kind;
                    if (op === ts.SyntaxKind.BarBarToken || op === ts.SyntaxKind.QuestionQuestionToken ||
                        op === ts.SyntaxKind.CommaToken ||
                        (op >= ts.SyntaxKind.FirstAssignment && op <= ts.SyntaxKind.LastAssignment))
                        return f.createParenthesizedExpression(expr);
                }
                return expr;
            };
            return f.updateIfStatement(
                node,
                f.createBinaryExpression(wrapForAnd(node.expression), ts.SyntaxKind.AmpersandAmpersandToken, wrapForAnd(inner.expression)),
                inner.thenStatement,
                undefined,
            );
        }
    }
    if (parent && (ts.isBlock(parent) || ts.isCaseClause(parent) || ts.isDefaultClause(parent)) && ts.isBlock(node.thenStatement) && node.elseStatement && ts.isBlock(node.elseStatement)) {
        const yes = [...node.thenStatement.statements], no = [...node.elseStatement.statements], common: ts.Statement[] = [];
        while (yes.length && no.length) {
            const a = singleAssignment(yes.at(-1)!), b = singleAssignment(no.at(-1)!);
            if (!a || !b || a.name !== b.name || !temporary(a.name) || !stable(a.value, node, bindings) || !stable(b.value, node, bindings))
                break;
            const target = bindings.get(a.name), declaration = target?.declarations[0];
            if (!target || target.nested || target.declarations.length !== 1 || !declaration || !index.before(declaration, node))
                break;
            const scope = index.blockOf(declaration);
            if (!scope || !statementIn(node, scope, bindings) || !sameStableExpression(a.value, b.value))
                break;
            common.unshift(yes.pop()!);
            no.pop();
        }
        if (common.length)
            return [yes.length || no.length ? f.updateIfStatement(node, node.expression, f.updateBlock(node.thenStatement, yes), no.length ? f.updateBlock(node.elseStatement, no) : undefined) : f.createExpressionStatement(node.expression), ...common];
    }
    const yes = singleAssignment(node.thenStatement), no = node.elseStatement && singleAssignment(node.elseStatement);
    const binding = yes && bindings.get(yes.name);
    if (yes && no && yes.name === no.name && temporary(yes.name) && binding && !binding.nested && binding.declarations.length === 1)
        return f.createExpressionStatement(f.createAssignment(f.createIdentifier(yes.name), choice(node.expression, yes.value, no.value, bindings)));
    const a = statements(node.thenStatement), b = node.elseStatement ? statements(node.elseStatement) : [];
    if (a.length === 1 && b.length === 1 && ts.isReturnStatement(a[0]!) && a[0].expression && ts.isReturnStatement(b[0]!) && b[0].expression)
        return f.createReturnStatement(choice(node.expression, a[0].expression, b[0].expression, bindings));
    return;
}
