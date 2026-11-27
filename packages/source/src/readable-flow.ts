import * as ts from 'typescript';
import { isReferenceIdentifier } from './readable-ast.js';
import { ReadableEffectAnalysis } from './readable-effects.js';
import { temporary, unwrap, type Bindings } from './readable-analysis.js';

type Definitions = ReadonlySet<ts.Node | null>;
type State = Map<string, Definitions>;
const unknown: Definitions = new Set([null]);
const same = (a: Definitions, b: Definitions) => a.size === b.size && [...a].every(value => b.has(value));

/** Reaching writes in the structured tree. Missing/loop/exception values stay
 * unknown; no textual name or source offset is used as a binding identity. */
export function readableReachingWrites(body: ts.Block, bindings: Bindings) {
  const effects = new ReadableEffectAnalysis(bindings);
  const reads = new Map<ts.Identifier, Definitions>(), uses = new Map<ts.Node, ts.Identifier[]>();
  const aliases = new Map<ts.Identifier, ts.Expression>();
  const right = (write: ts.Node | null): ts.Expression | undefined => write && ts.isVariableDeclaration(write) ? write.initializer :
    write && ts.isBinaryExpression(write) && write.operatorToken.kind === ts.SyntaxKind.EqualsToken ? write.right : undefined;
  const snapshots = new Map<ts.Node, Definitions>();
  const merge = (...states: (State | null)[]): State | null => {
    const live=states.filter((state):state is State=>state!==null);if(!live.length)return null;
    return new Map([...new Set(live.flatMap(state=>[...state.keys()]))].map(key=>
      [key,new Set(live.flatMap(state=>[...(state.get(key)??unknown)]))]));
  };
  const invalidate = (node: ts.Node, state: State) => effects.of(node).writes.forEach(key=>state.set(key,unknown));
  const reference = (node: ts.Identifier, state: State) => {
    const key=bindings.key(node.text,node),defs=state.get(key)??unknown;reads.set(node,defs);
    for(const write of defs)if(write){const list=uses.get(write)??[];list.push(node);uses.set(write,list);}
    const binding=bindings.at(node.text,node);
    if(!temporary(node.text)||!binding?.bound||binding.nested||defs.has(null))return;
    const values=[...defs].map(right);if(values.some(value=>!value))return;
    const value=unwrap(values[0]!);
    if(ts.isIdentifier(value)) {
      const source=bindings.at(value.text,value),sourceKey=bindings.key(value.text,value);
      if(!source?.bound||source.nested||sourceKey===key)return;
      if(values.some(input=>!ts.isIdentifier(unwrap(input!))||bindings.key((unwrap(input!)as ts.Identifier).text,input!)!==sourceKey))return;
      const atRead=state.get(sourceKey)??unknown;
      if(source.parameter&&!source.writes.length||!atRead.has(null)&&[...defs].every(write=>same(snapshots.get(write!)??unknown,atRead)))aliases.set(node,value);
    } else if(value.kind===ts.SyntaxKind.ThisKeyword&&!bindings.hasSuperCall&&values.every(input=>unwrap(input!).kind===ts.SyntaxKind.ThisKeyword)){
      aliases.set(node,value);
    } else if(ts.isStringLiteral(value)||ts.isNumericLiteral(value)||[ts.SyntaxKind.TrueKeyword,ts.SyntaxKind.FalseKeyword,ts.SyntaxKind.NullKeyword].includes(value.kind)||
        ts.isVoidExpression(value)&&ts.isNumericLiteral(value.expression)||
        ts.isPrefixUnaryExpression(value)&&[ts.SyntaxKind.PlusToken,ts.SyntaxKind.MinusToken].includes(value.operator)&&ts.isNumericLiteral(value.operand)) {
      const token=(input:ts.Expression)=>{input=unwrap(input);if(ts.isPrefixUnaryExpression(input)&&ts.isNumericLiteral(input.operand))return input.kind+':'+input.operator+':'+input.operand.text;return ts.isStringLiteral(input)||ts.isNumericLiteral(input)?input.kind+':'+input.text:input.kind+':'+(ts.isVoidExpression(input)?'undefined':'');};
      if(values.every(input=>token(input!)===token(value)))aliases.set(node,value);
    }
  };
  const isLoopBinding=(node:ts.VariableDeclaration):boolean=>{
    const list=bindings.index.parent(node),owner=list&&bindings.index.parent(list);
    return !!owner&&(ts.isForOfStatement(owner)||ts.isForInStatement(owner));
  };
  const expression=(node:ts.Node,state:State):void=>{
    if(ts.isFunctionLike(node)||ts.isClassLike(node))return;
    if(ts.isIdentifier(node)){if(isReferenceIdentifier(node,bindings.index.parent(node)))reference(node,state);return;}
    if(ts.isVariableDeclaration(node)) {
      if(node.initializer)expression(node.initializer,state);
      if(ts.isIdentifier(node.name)){
        const key=bindings.key(node.name.text,node.name);state.set(key,new Set([node.initializer||isLoopBinding(node)?node:null]));
        if(node.initializer&&ts.isIdentifier(unwrap(node.initializer)))snapshots.set(node,state.get(bindings.key((unwrap(node.initializer)as ts.Identifier).text,node.initializer))??unknown);
      }else invalidate(node,state);
      return;
    }
    if(ts.isBinaryExpression(node)&&node.operatorToken.kind===ts.SyntaxKind.EqualsToken&&ts.isIdentifier(unwrap(node.left))){
      expression(node.right,state);const left=unwrap(node.left)as ts.Identifier;
      if(ts.isIdentifier(unwrap(node.right)))snapshots.set(node,state.get(bindings.key((unwrap(node.right)as ts.Identifier).text,node.right))??unknown);
      state.set(bindings.key(left.text,left),new Set([node]));return;
    }
    if(ts.isConditionalExpression(node)){
      expression(node.condition,state);const yes=new Map(state),no=new Map(state);expression(node.whenTrue,yes);expression(node.whenFalse,no);
      const joined=merge(yes,no)!;state.clear();joined.forEach((value,key)=>state.set(key,value));return;
    }
    if(ts.isBinaryExpression(node)&&[ts.SyntaxKind.AmpersandAmpersandToken,ts.SyntaxKind.BarBarToken,ts.SyntaxKind.QuestionQuestionToken].includes(node.operatorToken.kind)){
      expression(node.left,state);const no=new Map(state);expression(node.right,state);const joined=merge(state,no)!;state.clear();joined.forEach((value,key)=>state.set(key,value));return;
    }
    ts.forEachChild(node,child=>expression(child,state));
    if(ts.isCallExpression(node)||ts.isAwaitExpression(node)||ts.isYieldExpression(node)||ts.isPropertyAccessExpression(node)||ts.isElementAccessExpression(node))
      for(const[key,binding]of bindings.byId)if(binding.nested)state.set(key,unknown);
    if(ts.isPrefixUnaryExpression(node)||ts.isPostfixUnaryExpression(node)||ts.isBinaryExpression(node)&&node.operatorToken.kind>=ts.SyntaxKind.FirstAssignment&&node.operatorToken.kind<=ts.SyntaxKind.LastAssignment)
      invalidate(node,state);
  };
  const statement=(node:ts.Statement,state:State):State|null=>{
    if(ts.isBlock(node)){let current:State|null=state;for(const child of node.statements){if(!current)break;current=statement(child,current);}return current;}
    if(ts.isIfStatement(node)){expression(node.expression,state);return merge(statement(node.thenStatement,new Map(state)),node.elseStatement?statement(node.elseStatement,new Map(state)):state);}
    if(ts.isReturnStatement(node)||ts.isThrowStatement(node)){if(node.expression)expression(node.expression,state);return null;}
    if(ts.isBreakStatement(node)||ts.isContinueStatement(node))return null;
    if(ts.isTryStatement(node)){
      const exceptional=new Map(state);invalidate(node.tryBlock,exceptional);
      const normal=statement(node.tryBlock,new Map(state));
      const variable=node.catchClause?.variableDeclaration;
      if(variable&&ts.isIdentifier(variable.name))exceptional.set(bindings.key(variable.name.text,variable.name),new Set([variable]));
      const caught=node.catchClause?statement(node.catchClause.block,exceptional):null;
      let joined=merge(normal,caught)??new Map(state);
      if(node.finallyBlock){joined=statement(node.finallyBlock,merge(joined,exceptional)!)??joined;}
      // Only normal completion reaches the next statement. A catch explicitly
      // assigning a slot on every path establishes a normal reaching write.
      // Finally also runs for pending abrupt completions; retain that boundary.
      if(node.finallyBlock)invalidate(node,joined);
      return normal===null&&caught===null&&!node.finallyBlock?null:joined;
    }
    if(ts.isIterationStatement(node,false)||ts.isSwitchStatement(node)||ts.isLabeledStatement(node)){
      const input=new Map(state);invalidate(node,input);
      if(ts.isLabeledStatement(node))statement(node.statement,input);
      else if(ts.isForOfStatement(node)||ts.isForInStatement(node)){
        expression(node.expression,new Map(input));
        invalidate(node,input);
        if(ts.isVariableDeclarationList(node.initializer))expression(node.initializer,input);
        else invalidate(node.initializer,input);
        statement(node.statement,input);
      }else if(ts.isIterationStatement(node,false)){
        ts.forEachChild(node,child=>{if(child!==node.statement)expression(child,new Map(input));});
        invalidate(node,input);statement(node.statement,input);
      }else{expression(node.expression,input);for(const clause of node.caseBlock.clauses){let branch:State|null=new Map(input);for(const item of clause.statements){if(branch)branch=statement(item,branch);}}}
      invalidate(node,state);return state;
    }
    if(ts.isFunctionDeclaration(node)||ts.isClassDeclaration(node)){invalidate(node,state);return state;}
    expression(node,state);return state;
  };
  statement(body,new Map());
  return { reads, uses, aliases };
}
