import * as ts from 'typescript';
import { copyExpression, isReferenceIdentifier, readableEntity } from './readable-ast.js';
import { canRelocate, facts } from './readable-analysis.js';
import { invalidateReadablePlacement, retainRewriteOrigins } from './readable-origins.js';

/** Factor mutually exclusive tails at their common continuation. Effects are
 * allowed; both old paths execute that exact tail once in the same try scope. */
export function transformReadableTails(body:ts.Block,parameters:readonly string[]):{body:ts.Block;changed:boolean}{
 const bindings=facts(body,parameters),f=ts.factory;let changed=false;
 const safeFunction=(node:ts.Node):boolean=>{
  let dynamic=false;const scan=(child:ts.Node):void=>{if(ts.isWithStatement(child)||ts.isCallExpression(child)&&ts.isIdentifier(child.expression)&&child.expression.text==='eval')dynamic=true;ts.forEachChild(child,scan);};scan(node);return !dynamic;
 };
 const equal=(a:ts.Node,b:ts.Node):boolean=>{
  if(a.kind!==b.kind)return false;
  if(ts.isFunctionLike(a)||ts.isClassLike(a))return readableEntity(a)?.key!==undefined&&readableEntity(a)?.key===readableEntity(b)?.key&&safeFunction(a)&&safeFunction(b);
  if(ts.isIdentifier(a)&&ts.isIdentifier(b))return a.text===b.text&&
   (!isReferenceIdentifier(a,bindings.index.parent(a))||bindings.key(a.text,a)===bindings.key(b.text,b));
  if(ts.isLiteralExpression(a)&&ts.isLiteralExpression(b))return a.text===b.text;
  if(ts.isVariableDeclarationList(a)&&ts.isVariableDeclarationList(b)&&a.flags!==b.flags)return false;
  const left:ts.Node[]=[],right:ts.Node[]=[];ts.forEachChild(a,n=>{left.push(n);});ts.forEachChild(b,n=>{right.push(n);});
  return left.length===right.length&&left.every((node,i)=>equal(node,right[i]!));
 };
 const transferable=(node:ts.Statement,at:ts.Node)=>
  (ts.isExpressionStatement(node)||ts.isReturnStatement(node)||ts.isThrowStatement(node))&&canRelocate(node,at,bindings);
 const abrupt=(node:ts.Statement|undefined)=>!!node&&(ts.isReturnStatement(node)||ts.isThrowStatement(node));
 const not=(node:ts.Expression)=>ts.isPrefixUnaryExpression(node)&&node.operator===ts.SyntaxKind.ExclamationToken?node.operand:
  f.createPrefixUnaryExpression(ts.SyntaxKind.ExclamationToken,f.createParenthesizedExpression(node));
 const result=ts.transform(body,[context=>{
  const visit:ts.Visitor=node=>retainRewriteOrigins(node,rewrite(node));
  const rewrite:ts.Visitor=node=>{
   if(ts.isFunctionLike(node)||ts.isClassLike(node))return node;
   const parent=bindings.index.parent(node);
   if(ts.isIfStatement(node)&&parent&&(ts.isBlock(parent)||ts.isCaseClause(parent)||ts.isDefaultClause(parent))&&
     ts.isBlock(node.thenStatement)&&node.elseStatement&&ts.isBlock(node.elseStatement)){
    const yes=[...node.thenStatement.statements],no=[...node.elseStatement.statements],tail:ts.Statement[]=[];
    while(yes.length&&no.length&&transferable(yes.at(-1)!,node)&&transferable(no.at(-1)!,node)&&equal(yes.at(-1)!,no.at(-1)!)){
     const a = yes.pop()! as ts.ExpressionStatement | ts.ReturnStatement | ts.ThrowStatement;
     const b = no.pop()!;
     // Clone the surviving tail so the original occurrence retains its own facts.
     const expression = a.expression && copyExpression(a.expression, context, 'relocate-across-block');
     const moved = ts.isReturnStatement(a) ? f.createReturnStatement(expression) :
      ts.isThrowStatement(a) ? f.createThrowStatement(expression!) : f.createExpressionStatement(expression!);
     retainRewriteOrigins(a, moved, 'relocate-across-block');
     retainRewriteOrigins(b, moved, 'relocate-across-block');
     tail.unshift(moved);
    }
    if(tail.length){changed=true;return [yes.length||no.length?f.updateIfStatement(node,node.expression,
     f.updateBlock(node.thenStatement,yes),no.length?f.updateBlock(node.elseStatement,no):undefined):f.createExpressionStatement(node.expression),...tail];}
   }
   if(ts.isBlock(node)){
    const statements=[...node.statements];
    for(let i=0;i<statements.length-2;i++){
     const first=statements[i]!,second=statements[i+1]!;
     if(!ts.isIfStatement(first)||first.elseStatement||!ts.isBlock(first.thenStatement)||!abrupt(first.thenStatement.statements.at(-1))||
       !ts.isIfStatement(second)||second.elseStatement||!ts.isBlock(second.thenStatement)||!abrupt(second.thenStatement.statements.at(-1)))continue;
     const tail=statements.slice(i+2),prefix=first.thenStatement.statements;
     if(!tail.length||tail.length!==prefix.length||!tail.every((statement,index)=>transferable(statement,first)&&
       transferable(prefix[index]!,first)&&equal(statement,prefix[index]!))||!canRelocate(second.expression,first,bindings))continue;
     changed=true;prefix.forEach((statement,index)=>retainRewriteOrigins(statement,tail[index]!));
     const test=f.createBinaryExpression(not(first.expression),ts.SyntaxKind.AmpersandAmpersandToken,second.expression);
     invalidateReadablePlacement(second.expression, 'relocate-in-domain');
     const combined=f.updateIfStatement(second,test,second.thenStatement,undefined);retainRewriteOrigins(first,combined);
     return f.updateBlock(node,[...statements.slice(0,i),combined,...tail]);
    }
   }
   return ts.visitEachChild(node,visit,context);
  };return root=>ts.visitNode(root,visit)as ts.Block;
 }]);const output=result.transformed[0]!;result.dispose();return{body:output,changed};
}
