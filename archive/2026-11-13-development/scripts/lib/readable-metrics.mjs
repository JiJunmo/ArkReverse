import * as ts from 'typescript';

/** Structural counters, not semantic scores. Nested bodies are counted only for file metrics. */
export function readableMetrics(text, ownedBodyOnly = false) {
  const source = ts.createSourceFile('view.js', text, ts.ScriptTarget.ES2022, true, ts.ScriptKind.JS);
  const counts = { characters: text.length, statements: 0, temporaryDeclarations: 0, helpers: 0,
    dispatchers: 0, functions: 0 };
  const visit = node => {
    if (ts.isStatement(node)) counts.statements++;
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
      if (/^(?:tmp\d+|phi\d+|v\d+|acc)$/.test(node.name.text)) counts.temporaryDeclarations++;
      if (/^__ark_dispatchState(?:\d+)?$|^__ark_regionState_/.test(node.name.text)) counts.dispatchers++;
    }
    if (ts.isFunctionLike(node) && node.body) {
      counts.functions++;
      if (ownedBodyOnly && counts.functions > 1) return;
    }
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && /^(?:__ark_|xpanda_)/.test(node.expression.text))
      counts.helpers++;
    ts.forEachChild(node, visit);
  };
  if (ownedBodyOnly && text.trim()) {
    let root = source.statements.find(ts.isFunctionDeclaration);
    if (!root) {
      // Function ranges can be class methods, not standalone JS declarations.
      const wrapped = ts.createSourceFile('method.js', 'class __Metrics {\n' + text + '\n}', ts.ScriptTarget.ES2022, true, ts.ScriptKind.JS);
      root = wrapped.statements.find(ts.isClassDeclaration)?.members[0];
    }
    if (root) visit(root);
  } else if (!ownedBodyOnly) visit(source);
  return counts;
}
