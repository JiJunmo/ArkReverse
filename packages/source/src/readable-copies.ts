import * as ts from 'typescript';
import { copyExpression, singleAssignment } from './readable-ast.js';
import { canRelocate, facts, temporary, unwrap } from './readable-analysis.js';
import { readableReachingWrites } from './readable-flow.js';
import { ReadableEffectAnalysis } from './readable-effects.js';
import { retainRewriteOrigins } from './readable-origins.js';

/** Copies are resolved per reaching write, not by a function-wide spelling. */
export function transformReadableCopies(body:ts.Block,parameters:readonly string[]):{body:ts.Block;changed:boolean}{
 const bindings=facts(body,parameters),flow=readableReachingWrites(body,bindings),effects=new ReadableEffectAnalysis(bindings);
 let changed=false;
 const transformed=ts.transform(body,[context=>{
  const f=context.factory;
  const visit:ts.Visitor=node=>retainRewriteOrigins(node,rewrite(node));
  const rewrite:ts.Visitor=node=>{
   if(ts.isFunctionLike(node)||ts.isClassLike(node))return node;
   if(ts.isShorthandPropertyAssignment(node)&&flow.aliases.has(node.name)){
    const value=flow.aliases.get(node.name)!;if(canRelocate(value,node.name,bindings)){changed=true;return f.createPropertyAssignment(node.name,copyExpression(value,context));}
   }
   if(ts.isIdentifier(node)&&flow.aliases.has(node)){
    const value=flow.aliases.get(node)!;if(canRelocate(value,node,bindings)){changed=true;return copyExpression(value,context);}
   }
   if(ts.isBlock(node)){
    const known=new Map<string,{value:string;statement:ts.Statement}>(),kept:ts.Statement[]=[];
    for(const statement of node.statements){
     const store=singleAssignment(statement),binding=store&&bindings.at(store.name,statement),value=store&&unwrap(store.value);
     const key=store?bindings.key(store.name,statement):undefined;
     const declaration=binding?.declarations[0],variable=declaration&&bindings.index.parent(declaration),list=variable&&bindings.index.parent(variable);
     const literal=value&&(ts.isNumericLiteral(value)||ts.isStringLiteral(value)?value.kind+':'+value.text:
      [ts.SyntaxKind.TrueKeyword,ts.SyntaxKind.FalseKeyword,ts.SyntaxKind.NullKeyword].includes(value.kind)?String(value.kind):undefined);
     if(key&&literal&&binding?.bound&&!binding.nested&&binding.declarations.length===1&&
       list&&ts.isVariableDeclarationList(list)&&(list.flags&ts.NodeFlags.Let)&&bindings.index.before(declaration!,statement)&&
       (temporary(store!.name)||/^__ark_catchRoute(?:_\d+)?$/.test(store!.name))){
      if(known.get(key)?.value===literal){retainRewriteOrigins(statement,known.get(key)!.statement);changed=true;continue;}
      known.set(key,{value:literal,statement});
     }else for(const written of effects.of(statement).writes)known.delete(written);
     kept.push(statement);
    }
    return ts.visitEachChild(kept.length===node.statements.length?node:f.updateBlock(node,kept),visit,context);
   }
   return ts.visitEachChild(node,visit,context);
  };return root=>ts.visitNode(root,visit)as ts.Block;
 }]);const result=transformed.transformed[0]!;transformed.dispose();return{body:result,changed};
}
