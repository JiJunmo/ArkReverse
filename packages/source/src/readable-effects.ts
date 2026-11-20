import * as ts from 'typescript';
import { isReferenceIdentifier } from './readable-ast.js';
import { unwrap, type Bindings } from './readable-analysis.js';
import { readableNodeSemanticFacts, type ReadableNodeOrigins } from './readable-origins.js';

/** Effects refer to one tree revision. Same-spelled shadows are excluded by Bindings. */
export interface ReadableEffects {
  readonly reads: Set<string>;
  readonly writes: Set<string>;
  mayThrow: boolean;
  invokes: boolean;
  suspends: boolean;
  allocates: boolean;
  control: boolean;
}
const empty = (): ReadableEffects => ({ reads: new Set(), writes: new Set(), mayThrow: false,
  invokes: false, suspends: false, allocates: false, control: false });
export const unionNames = (...sets: readonly ReadonlySet<string>[]): Set<string> => new Set(sets.flatMap(set => [...set]));
export const observableEffects = (effect: ReadableEffects): boolean => effect.mayThrow || effect.invokes ||
  effect.suspends || effect.allocates || effect.control;

export class ReadableEffectAnalysis {
  private readonly cache = new Map<ts.Node, ReadableEffects>();
  constructor(private readonly bindings: Bindings, private readonly origins?: ReadableNodeOrigins) {}

  key(node: ts.Identifier): string { return this.bindings.key(node.text, node); }
  of(node: ts.Node): ReadableEffects {
    const cached = this.cache.get(node);
    if (cached) return cached;
    const result = empty();
    const add = (child: ts.Node | undefined): void => {
      if (!child) return;
      const value = this.of(child);
      value.reads.forEach(name => result.reads.add(name));
      value.writes.forEach(name => result.writes.add(name));
      for (const key of ['mayThrow', 'invokes', 'suspends', 'allocates', 'control'] as const)
        result[key] ||= value[key];
    };
    if (ts.isFunctionLike(node)) {
      // Its body executes later. Captured bindings are protected independently.
      result.allocates = true;
    } else if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) {
      ts.forEachChild(node, add); // Includes eager static work; instance reads are a safe overapproximation.
      result.allocates = result.invokes = result.mayThrow = true;
    } else if (ts.isVariableDeclaration(node)) {
      add(node.initializer);
      if (ts.isIdentifier(node.name)) result.writes.add(this.key(node.name));
      else result.invokes = result.mayThrow = true;
    } else if (ts.isBinaryExpression(node) && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
        node.operatorToken.kind <= ts.SyntaxKind.LastAssignment) {
      const left = unwrap(node.left);
      if (ts.isIdentifier(left)) {
        result.writes.add(this.key(left));
        const binding = this.bindings.at(left.text, left), declaration = binding?.declarations[0];
        const variable = declaration && this.bindings.index.parent(declaration);
        const list = variable && this.bindings.index.parent(variable);
        if (!binding?.bound || !binding.parameter && (!declaration || !this.bindings.index.before(declaration, node)) ||
            list && ts.isVariableDeclarationList(list) && (list.flags & ts.NodeFlags.Const)) result.mayThrow = true;
        if (node.operatorToken.kind !== ts.SyntaxKind.EqualsToken) {
          result.reads.add(this.key(left));
          result.invokes = result.mayThrow = true;
        }
      } else {
        add(node.left);
        result.invokes = result.mayThrow = true;
      }
      add(node.right);
    } else {
      ts.forEachChild(node, add);
      if (ts.isIdentifier(node) && isReferenceIdentifier(node, this.bindings.index.parent(node))) {
        result.reads.add(this.key(node));
        const binding = this.bindings.at(node.text, node);
        const declaration = binding?.declarations[0];
        if (!binding?.bound || !binding.parameter && (!declaration || !this.bindings.index.before(declaration, node)))
          result.mayThrow = true;
      }
      if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node) || ts.isSpreadElement(node) ||
          ts.isSpreadAssignment(node) || ts.isTaggedTemplateExpression(node)) result.invokes = result.mayThrow = true;
      if (ts.isCallExpression(node)) result.invokes = result.mayThrow = true;
      if (ts.isNewExpression(node)) result.allocates = result.invokes = result.mayThrow = true;
      if (ts.isAwaitExpression(node) || ts.isYieldExpression(node)) result.suspends = result.mayThrow = true;
      if (ts.isObjectLiteralExpression(node) || ts.isArrayLiteralExpression(node) || ts.isRegularExpressionLiteral(node))
        result.allocates = true;
      if (ts.isBinaryExpression(node) && ![ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken,
          ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken,
          ts.SyntaxKind.CommaToken].includes(node.operatorToken.kind)) result.invokes = result.mayThrow = true;
      if (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) {
        if (node.operator !== ts.SyntaxKind.ExclamationToken) result.invokes = result.mayThrow = true;
        if (ts.isIdentifier(node.operand) && [ts.SyntaxKind.PlusPlusToken, ts.SyntaxKind.MinusMinusToken].includes(node.operator))
          result.writes.add(this.key(node.operand));
      }
      if (ts.isDeleteExpression(node) || ts.isTemplateExpression(node)) result.invokes = result.mayThrow = true;
      if (node.kind === ts.SyntaxKind.ThisKeyword) result.mayThrow = true; // May be pre-super.
      if (ts.isIfStatement(node) || ts.isIterationStatement(node, false) || ts.isTryStatement(node) ||
          ts.isSwitchStatement(node) || ts.isReturnStatement(node) || ts.isThrowStatement(node) ||
          ts.isBreakStatement(node) || ts.isContinueStatement(node) || ts.isLabeledStatement(node)) result.control = true;
    }
    if (!ts.isFunctionLike(node) && (ts.isCallExpression(node) || ts.isNewExpression(node) ||
        ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node))) {
      const evidence = readableNodeSemanticFacts(node, this.origins);
      if (evidence) {
        result.mayThrow ||= evidence.mayThrow;
        result.invokes ||= evidence.mayInvokeUserCode;
      }
    }
    this.cache.set(node, result);
    return result;
  }

  /** Moving a producer past this statement must not change effects or dependent values. */
  transparent(statement: ts.Statement, dependencies: ReadonlySet<string>): boolean {
    const effect = this.of(statement);
    return !observableEffects(effect) && [...effect.writes].every(name => !dependencies.has(name) &&
      !this.bindings.byId.get(name)?.nested);
  }
}

/** Backward may-liveness, including handlers/finally and deferred capture observations.
 * Loops and switches deliberately overapproximate until region analysis proves more. */
export function readableLiveness(body: ts.Block, effects: ReadableEffectAnalysis): ReadonlyMap<ts.Statement, ReadonlySet<string>> {
  const after = new Map<ts.Statement, ReadonlySet<string>>();
  interface Context {
    exceptional: ReadonlySet<string>;
    completion: ReadonlySet<string>;
    breakTarget?: ReadonlySet<string>;
    continueTarget?: ReadonlySet<string>;
    labeledBreakTargets?: ReadonlyMap<string, ReadonlySet<string>>;
    labeledContinueTargets?: ReadonlyMap<string, ReadonlySet<string>>;
    pendingLabels?: readonly string[];
  }
  const sameSet = (a: ReadonlySet<string>, b: ReadonlySet<string>): boolean =>
    a.size === b.size && [...a].every(item => b.has(item));
  const withLoopTargets = (base: Context, breakTarget: ReadonlySet<string>, continueTarget: ReadonlySet<string>,
    labels?: readonly string[]): Context => {
    if (!labels?.length) return { ...base, breakTarget, continueTarget };
    const labeledContinueTargets = new Map(base.labeledContinueTargets);
    for (const label of labels) labeledContinueTargets.set(label, continueTarget);
    return { ...base, breakTarget, continueTarget, labeledContinueTargets };
  };
  const transfer = (node: ts.Node, output: ReadonlySet<string>, context: Context): Set<string> => {
    const effect = effects.of(node), result = new Set(output);
    // A summary write is only a MAY-write (short circuit / nested assignment).
    // Kill only the target whose assignment is guaranteed on normal completion.
    const expression = ts.isExpressionStatement(node) ? unwrap(node.expression) : node;
    if (ts.isBinaryExpression(expression) && expression.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(expression.left))
      result.delete(effects.key(expression.left));
    if (ts.isVariableStatement(node)) for (const declaration of node.declarationList.declarations)
      if (ts.isIdentifier(declaration.name)) result.delete(effects.key(declaration.name));
    effect.reads.forEach(name => result.add(name));
    if (effect.mayThrow) context.exceptional.forEach(name => result.add(name));
    return result;
  };
  const sequence = (statements: readonly ts.Statement[], output: ReadonlySet<string>, context: Context): Set<string> => {
    let live = new Set(output);
    for (const statement of [...statements].reverse()) live = visit(statement, live, context);
    return live;
  };
  const visit = (statement: ts.Statement, output: ReadonlySet<string>, context: Context): Set<string> => {
    after.set(statement, new Set(output));
    if (ts.isLabeledStatement(statement)) {
      const label = statement.label.text;
      const labeledBreakTargets = new Map(context.labeledBreakTargets);
      labeledBreakTargets.set(label, output);
      return visit(statement.statement, output, {
        ...context,
        labeledBreakTargets,
        pendingLabels: [...(context.pendingLabels ?? []), label],
        completion: unionNames(context.completion, output),
      });
    }
    const { pendingLabels, ...baseContext } = context;
    const innerContext: Context = pendingLabels ? baseContext : context;
    if (ts.isBlock(statement)) return sequence(statement.statements, output, innerContext);
    if (ts.isIfStatement(statement)) return transfer(statement.expression,
      unionNames(visit(statement.thenStatement, output, innerContext), statement.elseStatement
        ? visit(statement.elseStatement, output, innerContext) : output), innerContext);
    if (ts.isTryStatement(statement)) {
      const finallyReads = statement.finallyBlock ? effects.of(statement.finallyBlock).reads : new Set<string>();
      const completion = unionNames(innerContext.completion, finallyReads);
      // A finally also exits by propagating a pending throw/return. Stores in it
      // may be read by an enclosing catch even when the cleanup itself cannot
      // throw. Normal continuation liveness alone incorrectly deletes them.
      const finalInput = statement.finallyBlock ? visit(statement.finallyBlock,
        unionNames(output, innerContext.exceptional, innerContext.completion), innerContext) : new Set(output);
      const catchInput = statement.catchClause ? visit(statement.catchClause.block, finalInput,
        { ...innerContext, exceptional: unionNames(innerContext.exceptional, finallyReads), completion }) : unionNames(innerContext.exceptional, finallyReads);
      return visit(statement.tryBlock, finalInput, { ...innerContext, exceptional: catchInput, completion });
    }
    if (ts.isSwitchStatement(statement)) {
      const switchCtx: Context = { ...innerContext, breakTarget: output };
      let fallthrough = output;
      const caseEntries: { clause: ts.CaseClause; input: ReadonlySet<string> }[] = [];
      let unmatched = output;
      for (const clause of [...statement.caseBlock.clauses].reverse()) {
        const clauseIn = sequence(clause.statements, fallthrough, switchCtx);
        if (ts.isDefaultClause(clause)) unmatched = clauseIn;
        else caseEntries.push({ clause, input: clauseIn });
        fallthrough = clauseIn;
      }
      // Selection evaluates case expressions in source order, including cases
      // after default. A match enters the body without evaluating later tests;
      // body fallthrough likewise does not re-evaluate their case expressions.
      let selection = unmatched;
      for (const { clause, input } of caseEntries)
        selection = transfer(clause.expression, unionNames(input, selection), innerContext);
      return transfer(statement.expression, selection, innerContext);
    }
    if (ts.isIterationStatement(statement, false)) {
      const stepLoop = (head: ReadonlySet<string>): Set<string> => {
        if (ts.isDoStatement(statement)) {
          const condIn = transfer(statement.expression, unionNames(output, head), innerContext);
          return visit(statement.statement, condIn, withLoopTargets(innerContext, output, condIn, pendingLabels));
        }
        if (ts.isWhileStatement(statement)) {
          const bodyIn = visit(statement.statement, head, withLoopTargets(innerContext, output, head, pendingLabels));
          return transfer(statement.expression, unionNames(output, bodyIn), innerContext);
        }
        if (ts.isForStatement(statement)) {
          const incrIn = statement.incrementor ? transfer(statement.incrementor, head, innerContext) : new Set(head);
          const bodyIn = visit(statement.statement, incrIn, withLoopTargets(innerContext, output, incrIn, pendingLabels));
          return statement.condition ? transfer(statement.condition, unionNames(output, bodyIn), innerContext) : unionNames(output, bodyIn);
        }
        const forOf = statement as ts.ForInOrOfStatement;
        const iterExit = unionNames(output, head);
        const bodyIn = visit(forOf.statement, iterExit, withLoopTargets(innerContext, output, iterExit, pendingLabels));
        const iterIn = new Set(bodyIn);
        if (ts.isVariableDeclarationList(forOf.initializer)) {
          for (const decl of forOf.initializer.declarations) if (ts.isIdentifier(decl.name)) iterIn.delete(effects.key(decl.name));
        } else {
          effects.of(forOf.initializer).reads.forEach(name => iterIn.add(name));
        }
        return unionNames(output, iterIn);
      };
      let loopHead: Set<string> = new Set(output);
      let converged = false;
      for (let round = 0; round < 12; round++) {
        const grown = unionNames(loopHead, stepLoop(loopHead));
        if (sameSet(grown, loopHead)) { converged = true; break; }
        loopHead = grown;
      }
      let entry = loopHead;
      if (!converged) {
        entry = unionNames(loopHead, effects.of(statement).reads, innerContext.exceptional, innerContext.completion);
        stepLoop(entry);
      }
      if (ts.isForStatement(statement) && statement.initializer) entry = transfer(statement.initializer, entry, innerContext);
      if ((ts.isForOfStatement(statement) || ts.isForInStatement(statement))) {
        entry = transfer(statement.expression, entry, innerContext);
      }
      return entry;
    }
    if (ts.isReturnStatement(statement)) return statement.expression
      ? transfer(statement.expression, innerContext.completion, innerContext) : new Set(innerContext.completion);
    if (ts.isThrowStatement(statement)) return transfer(statement.expression,
      unionNames(innerContext.exceptional, innerContext.completion), innerContext);
    if (ts.isBreakStatement(statement)) {
      const target = statement.label
        ? (innerContext.labeledBreakTargets?.get(statement.label.text) ?? output)
        : (innerContext.breakTarget ?? output);
      return unionNames(target, innerContext.completion);
    }
    if (ts.isContinueStatement(statement)) {
      const target = statement.label
        ? (innerContext.labeledContinueTargets?.get(statement.label.text) ?? output)
        : (innerContext.continueTarget ?? output);
      return unionNames(target, innerContext.completion);
    }
    return transfer(statement, output, innerContext);
  };
  sequence(body.statements, new Set(), { exceptional: new Set(), completion: new Set() });
  return after;
}
