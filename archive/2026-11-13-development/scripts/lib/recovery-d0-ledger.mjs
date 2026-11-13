import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import ts from 'typescript';
import { LexicalBindings } from '../../packages/source/dist/src/readable-ast.js';
import { facts, canRelocate, firstEvaluation } from '../../packages/source/dist/src/readable-analysis.js';

export const sha = text => createHash('sha256').update(text).digest('hex');
const temporary = name => /^(tmp\d+|phi\d+|v\d+|acc)$/.test(name);
const unparen = node => ts.isParenthesizedExpression(node) ? unparen(node.expression) : node;
const callName = node => ts.isCallExpression(node) && ts.isIdentifier(node.expression) ? node.expression.text : '';

/** Declaration identity, not name, distinguishes shadows and nested callbacks. */
export function declarationLedger(result, trace, displayName) {
  const fn = result.functions.find(f => f.displayName === displayName || f.displayName.endsWith('#' + displayName));
  assert.ok(fn?.functionSpan, displayName);
  const source = ts.createSourceFile('view.js', result.text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  let target;
  const locate = node => {
    if (ts.isFunctionLike(node) && node.body && node.getStart(source) === fn.functionSpan.start.offset) target = node;
    ts.forEachChild(node, locate);
  }; locate(source); assert.ok(target, displayName + ' AST root');
  const binder = new LexicalBindings(target), parameters = new Set();
  const movementFacts = facts(target.body, target.parameters.flatMap(p => ts.isIdentifier(p.name) ? [p.name.text] : []));
  for (const p of target.parameters) if (ts.isIdentifier(p.name)) parameters.add(binder.declaration(p.name));
  const nodes = [], declarations = [];
  const collect = n => { nodes.push(n); if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && temporary(n.name.text)) declarations.push(n); ts.forEachChild(n, collect); };
  collect(target);
  const meta = result.readableSource?.operationRanges ?? [];
  const allOps = new Map(trace.functions.flatMap(x => x.fn.operations.map(op => [op.operationId, op])));
  const astBindings = new Map(trace.functions.flatMap(x => x.ast.bindings.map(b => [b.bindingId, b])));
  const defs = new Map(trace.functions.flatMap(x => x.fn.operations.flatMap(op => op.resultValueIds.map(id => [id, op]))));
  const index = binder.index;
  const write = id => {
    const p = index.parent(id);
    return ts.isBinaryExpression(p) && p.left === id && p.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && p.operatorToken.kind <= ts.SyntaxKind.LastAssignment ||
      (ts.isPrefixUnaryExpression(p) || ts.isPostfixUnaryExpression(p)) && p.operand === id && [ts.SyntaxKind.PlusPlusToken, ts.SyntaxKind.MinusMinusToken].includes(p.operator);
  };
  const roots = (id, seen = new Set()) => {
    if (seen.has(id)) return [id];
    const op = defs.get(id), next = new Set([...seen, id]);
    if (op?.kind === 'Core.Move') return roots(op.operandValueIds[0], next);
    if (op?.kind === 'Core.Phi') return [...new Set(op.operandValueIds.flatMap(v => roots(v, next)))];
    return [id];
  };
  const statement = node => {
    let current = node; while (current && !ts.isStatement(current)) current = index.parent(current); return current;
  };
  return { functionEntityKey: fn.rawFunctionEntityKey, displayName, declarations: declarations.map((decl, ordinal) => {
    const binding = binder.declaration(decl.name); assert.ok(binding);
    const refs = nodes.filter(n => ts.isIdentifier(n) && binder.reference(n) === binding);
    const writes = refs.filter(write), reads = refs.filter(n => !write(n) || !ts.isBinaryExpression(index.parent(n)) || index.parent(n).operatorToken.kind !== ts.SyntaxKind.EqualsToken);
    const definitions = (decl.initializer ? [{ node: decl, value: decl.initializer }] : []).concat(writes.map(n => ({ node: index.parent(n), value: ts.isBinaryExpression(index.parent(n)) ? index.parent(n).right : undefined })));
    const owner = result.functions.filter(f => f.functionSpan && decl.getStart(source) >= f.functionSpan.start.offset && decl.end <= f.functionSpan.end.offset)
      .sort((a, b) => a.functionSpan.end.offset - a.functionSpan.start.offset - (b.functionSpan.end.offset - b.functionSpan.start.offset))[0];
    const locations = [decl.name, ...refs], operationIds = new Set(), bindingIds = new Set();
    for (const location of locations) {
      const ranges = meta.filter(r => r.functionEntityKey === owner.rawFunctionEntityKey && r.start <= location.getStart(source) && r.end >= location.end);
      const smallest = Math.min(...ranges.map(r => r.end - r.start));
      for (const range of ranges.filter(r => r.end - r.start === smallest)) {
        range.operationIds.forEach(id => operationIds.add(id)); range.bindingIds.forEach(id => bindingIds.add(id));
      }
    }
    // A regional origin can cover several operands. Only an identity-bearing
    // range AND the corresponding generated binding may identify this variable.
    // Same-name lookup alone would conflate sibling declarations.
    const ast = [...bindingIds].map(id => astBindings.get(id)).filter(b => b?.name === decl.name.text);
    const sourceValues = ast.flatMap(b => b.valueId ? [b.valueId] : []);
    const producing = [...new Set([...operationIds].map(id => allOps.get(id)?.kind).filter(Boolean))];
    const text = node => node?.getText(source) ?? null;
    const groups = [];
    if (decl.name.text.startsWith('phi')) groups.push('branch-forwarding');
    if (definitions.some(d => ['__ark_loadExternalModule', '__ark_definedLexical'].includes(callName(unparen(d.value ?? decl.name))))) groups.push('module-read-and-check');
    if (definitions.some(d => ['__ark_loadLexical', '__ark_createClosure'].includes(callName(unparen(d.value ?? decl.name))))) groups.push('capture-environment');
    if (definitions.some(d => d.value && ts.isPropertyAccessExpression(unparen(d.value)))) groups.push('property-snapshot');
    const rootKinds = [...new Set(sourceValues.flatMap(v => roots(v)).map(v => defs.get(v)?.kind).filter(Boolean))].sort();
    if (rootKinds.includes('Core.CatchPhi') || decl.name.text.startsWith('phi') && rootKinds.includes('Literal.Hole')) groups.push('exception-completion');
    if (!groups.length) groups.push('expression-and-order');
    let classification = 'unresolved', reason = 'evaluation_order_or_region_proof_pending', evidence = null;
    if (!reads.length) { classification = 'recoverable'; reason = 'unused_generated_target_keep_all_rhs_effects'; }
    else if (definitions.length && definitions.every(d => d.value && unparen(d.value).kind === ts.SyntaxKind.ThisKeyword)) {
      classification = 'recoverable'; reason = 'immutable_this_alias_with_unchanged_lexical_receiver';
    } else if (decl.name.text.startsWith('phi') && sourceValues.length && ast.every(b => b.valueId && roots(b.valueId).length === 1) && new Set(sourceValues.flatMap(v => roots(v))).size === 1 &&
      sourceValues.every(v => roots(v)[0] !== v) && ['Literal.String', 'Literal.Integer', 'Literal.Boolean', 'Literal.Null', 'Literal.Undefined'].includes(defs.get(roots(sourceValues[0])[0])?.kind)) {
      // A catch alias may escape its catch scope, and a heap-valued phi may
      // still require a snapshot. Certify only a forwarded immutable leaf here.
      classification = 'recoverable'; reason = 'same_immutable_ssa_leaf_forwarded_without_repeating_computation';
    } else if (definitions.length === 1 && definitions[0].value && ts.isIdentifier(unparen(definitions[0].value)) && parameters.has(binder.reference(unparen(definitions[0].value)))) {
      const rhsBinding = binder.reference(unparen(definitions[0].value));
      const parameterWrites = nodes.some(n => ts.isIdentifier(n) && binder.reference(n) === rhsBinding && write(n));
      const dynamic = nodes.some(n => ts.isIdentifier(n) && n.text === 'arguments' || ts.isWithStatement(n) || ts.isCallExpression(n) && callName(n) === 'eval');
      if (!parameterWrites && !dynamic) { classification = 'recoverable'; reason = 'unchanged_parameter_alias_without_arguments_or_dynamic_scope'; }
    }
    // Already emitted a materialized scalar RHS immediately before its sole use.
    // Only literal values; allocations, property reads and calls remain unresolved.
    if (classification === 'unresolved' && definitions.length === 1 && definitions[0].value && reads.length === 1) {
      const value = unparen(definitions[0].value), a = statement(definitions[0].node), b = statement(reads[0]);
      const parent = a && index.parent(a), adjacent = parent && ts.isBlock(parent) && b && parent.statements.indexOf(b) === parent.statements.indexOf(a) + 1;
      if (adjacent && (ts.isStringLiteral(value) || ts.isNumericLiteral(value) || [ts.SyntaxKind.NullKeyword, ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword].includes(value.kind))) {
        classification = 'recoverable'; reason = 'single_use_adjacent_scalar_literal';
      }
      const expression = b && (ts.isExpressionStatement(b) || ts.isReturnStatement(b) || ts.isThrowStatement(b) || ts.isIfStatement(b)) ? b.expression : undefined;
      if (adjacent && expression && canRelocate(value, reads[0], movementFacts) && firstEvaluation(expression, reads[0], value, b, movementFacts)) {
        classification = 'recoverable'; reason = 'adjacent_single_evaluation_at_first_observable_use';
      }
    }
    const phase = groups.includes('exception-completion') ? 'D4/D5' : groups.includes('module-read-and-check') ? 'D3/D5' : groups.includes('capture-environment') ? 'D2/D5' : 'D5';
    const questions = {
      'module-read-and-check': 'Can one import-binding read retain the original load/check point and receiver/argument order without a saved intermediate?',
      'capture-environment': 'Which CellId, creation and initialization event does this value use, and can native lexical scope retain that timing?',
      'property-snapshot': 'Can this getter result move once or become an optional/native call receiver, or is it observed across a callback/write barrier?',
      'branch-forwarding': 'Which branch value or short-circuit expression replaces this edge copy without repeated evaluation or scope escape?',
      'exception-completion': 'Which pending completion/error snapshot does the region carry, and can structured catch/finally own it?',
      'expression-and-order': 'After region/capture recovery, can this single-evaluation producer join its consumer without crossing an observable event?',
    };
    const row = { id: sha(`${fn.rawFunctionEntityKey}:${ordinal}:${decl.getStart(source)}`), ordinal, name: decl.name.text,
      functionEntityKey: owner.rawFunctionEntityKey, scopeBindingId: binding.id, span: { start: decl.getStart(source), end: decl.end },
      reads: reads.length, writes: definitions.length, referenceSpans: refs.map(n => ({ start: n.getStart(source), end: n.end, write: write(n) })),
      source: { precision: operationIds.size ? 'region' : 'function', operationIds: [...operationIds].sort(), bindingIds: [...bindingIds].sort(),
        valueIds: [...new Set(sourceValues)].sort(), rootKinds, operationKinds: producing.sort() },
      classification, reason, groups, phase, evidence,
      proofQuestions: groups.map(g => questions[g]),
      private: { definitions: definitions.map(d => ({ position: d.node.getStart(source), rhs: text(d.value) })),
        reads: reads.map(n => ({ position: n.getStart(source), statement: text(statement(n)) })) } };
    return row;
  }) };
}
