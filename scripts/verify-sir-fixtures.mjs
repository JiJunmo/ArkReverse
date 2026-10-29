import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { resolve } from "node:path";
import { analyzeGraphAbcSnapshot } from "../packages/abckit/dist/src/index.js";
import { printJavaScriptSource, printLowLevelSource, validateJavaScriptSource,
  validateLowLevelSource } from "../packages/printer/dist/src/index.js";
import { analyzeSir, buildSirAst, graphSnapshotToSir, lowerSirWithDefaultCatalog, scheduleSir, structureSir,
  validateSirAnalysis, validateSirAst, validateSirProgram, validateSirSchedule,
  validateSirStructure } from "../packages/sir/dist/src/index.js";

const root = resolve(new URL("../", import.meta.url).pathname);
const cases = [
  { name: "basic-control-flow", status: "complete", phiInputs: 6 },
  { name: "try-catch", status: "partial", phiInputs: 0 },
  { name: "literal-arrays", status: "complete", phiInputs: 0 },
];

const missing = cases
  .map((fixture) => resolve(root, `artifacts/fixtures/p1/${fixture.name}.abc`))
  .filter((path) => !existsSync(path));
if (missing.length > 0) {
  process.stdout.write("SIR fixture verification skipped: pinned ABC are absent; " +
    "rebuild them with pnpm fixture:build:p1 in a toolchain environment.\n");
  process.exit(0);
}

for (const fixture of cases) {
  const path = resolve(root, `artifacts/fixtures/p1/${fixture.name}.abc`);
  const graph = await analyzeGraphAbcSnapshot(path);
  const sir = await lowerSirWithDefaultCatalog(graphSnapshotToSir(graph));
  assert.deepEqual(validateSirProgram(sir), [], `${fixture.name} SIR must satisfy every invariant`);
  const facts = analyzeSir(sir);
  assert.deepEqual(validateSirAnalysis(facts, sir), [], `${fixture.name} analysis facts must satisfy every invariant`);
  const schedule = scheduleSir(sir, facts);
  assert.deepEqual(validateSirSchedule(schedule, sir, facts), [], `${fixture.name} schedule must satisfy every invariant`);
  const structure = structureSir(sir, facts, schedule);
  assert.deepEqual(validateSirStructure(structure, sir, facts, schedule), [],
    `${fixture.name} structure must satisfy every invariant`);
  const ast = buildSirAst(sir, facts, schedule, structure);
  assert.deepEqual(validateSirAst(ast, sir, facts, schedule, structure), [],
    `${fixture.name} AST plan must satisfy every invariant`);
  const source = printLowLevelSource(sir, ast);
  const javascript = printJavaScriptSource(sir, ast);
  assert.deepEqual(validateLowLevelSource(source, sir, ast), [],
    `${fixture.name} low-level source must satisfy every invariant`);
  assert.equal(source.coverage.spannedOperations, sir.coverage.operations,
    `${fixture.name} low-level source must span every operation`);
  assert.deepEqual(validateJavaScriptSource(javascript, sir, ast), [],
    `${fixture.name} JavaScript candidates must satisfy every invariant`);
  assert.equal(javascript.syntax.status, "valid", `${fixture.name} emitted JavaScript must parse as ES2022`);
  assert.equal(schedule.coverage.operations, sir.coverage.operations,
    `${fixture.name} scheduling must preserve every operation exactly once`);
  assert.equal(structure.coverage.blocks, sir.coverage.blocks, `${fixture.name} structure must own every block exactly once`);
  assert.equal(structure.coverage.edges, sir.coverage.edges, `${fixture.name} structure must classify every EdgeId exactly once`);
  assert.equal(ast.coverage.sourceOperations, sir.coverage.operations,
    `${fixture.name} AST plan must account for every source operation`);
  assert.equal(ast.coverage.blocks, sir.coverage.blocks, `${fixture.name} AST plan must preserve every block`);
  assert.equal(sir.status, fixture.status, `${fixture.name} completeness must stay visible`);
  assert.equal(sir.coverage.totalPhiOperands, fixture.phiInputs, `${fixture.name} Phi arity must be preserved`);
  assert.equal(sir.coverage.boundPhiOperands, fixture.phiInputs, `${fixture.name} Phi edges must stay bound`);
  assert.equal(sir.coverage.operations, graph.coverage.nodes, `${fixture.name} must preserve every graph node`);
  assert.equal(sir.coverage.values, graph.coverage.nodes, `${fixture.name} must create one imported value per node`);
  if (fixture.name === "basic-control-flow") {
    const operations = sir.functions.flatMap((fn) => fn.operations);
    const add = operations.find((item) => item.opcode.name === "ADD2");
    const read = operations.find((item) => item.opcode.name === "LDOBJBYNAME");
    const write = operations.find((item) => item.opcode.name === "STOBJBYNAME");
    const call = operations.find((item) => item.opcode.name === "CALLTHIS1");
    const conditions = operations.filter((item) => item.opcode.name === "IF");
    assert.deepEqual(add?.operandRoles, ["right", "left"]);
    assert.equal(add?.effects.mayInvokeUserCode, true);
    assert.deepEqual(read?.operandRoles, ["receiver"]);
    assert.deepEqual(read?.effects.reads, ["heap"]);
    assert.deepEqual(write?.operandRoles, ["value", "receiver"]);
    assert.deepEqual(call?.operandRoles, ["callee", "receiver", "argument0"]);
    assert.deepEqual(conditions.map((item) => item.conditionCode), [1, 1],
      "basic control-flow IF conditions must come from the official AbcKit getter");
    assert.equal((source.text.match(/Control\.If cc\.eq#1/g) ?? []).length, 2);
    assert.equal(javascript.coverage.emittedFunctions, 3,
      "the target adapter must emit the constructor plus the proven if and natural-loop functions");
    assert.match(javascript.text, /function Counter\(arg0\)/);
    assert.match(javascript.text, /function sum\(arg0\)/);
    assert.match(javascript.text, /while \(phi2 < phi0\)/);
    assert.match(javascript.text, /function increment\(arg0\)/);
    assert.match(javascript.text, /if \(arg0 > tmp1\)/);
    assert.match(javascript.text, /this\.value = arg0;/);
    assert.match(javascript.text, /return this;/);
    const { Counter, sum, increment } = runInNewContext(`${javascript.text}\n({ Counter, sum, increment })`);
    const instance = new Counter(7);
    assert.equal(instance.value, 7, "the emitted constructor must preserve the controlled fixture behavior");
    assert.equal(sum(5), 10, "the emitted natural loop must apply its Phi copies on entry and backedge");
    assert.equal(increment.call(instance, 2), 9, "the emitted true if arm must update the receiver");
    assert.equal(increment.call(instance, -1), 9, "the emitted false if arm must skip the update");
    const scheduleValues = new Map(schedule.functions.flatMap((fn) => fn.values).map((item) => [item.valueId, item]));
    for (const operation of operations.filter((item) => ["LDOBJBYNAME", "CALLARG1", "CALLTHIS1", "NEWOBJRANGE"]
      .includes(item.opcode.name))) {
      assert.equal(schedule.functions.flatMap((fn) => fn.blocks)
        .flatMap((block) => block.operationOrder).filter((id) => id === operation.operationId).length, 1,
      `${operation.opcode.name} must be scheduled exactly once`);
      for (const resultId of operation.resultValueIds) {
        if ((scheduleValues.get(resultId)?.userOperationIds.length ?? 0) > 0) {
          assert.equal(scheduleValues.get(resultId)?.disposition, "temporary",
            `${operation.opcode.name} result must be materialized before use`);
        }
      }
    }
    for (const operation of operations.filter((item) => ["ADD2", "LESS", "GREATER", "LDOBJBYNAME",
      "STOBJBYNAME", "CALLARG1", "CALLTHIS1", "NEWOBJRANGE", "RETURN", "RETURNUNDEFINED", "IF", "PHI"]
      .includes(item.opcode.name))) assert.equal(operation.semanticStatus, "lowered", `${operation.opcode.name} must lower`);
    assert.equal(structure.coverage.ifs, 1, "basic control flow must recover its evidenced if");
    assert.equal(structure.coverage.loops, 1, "basic control flow must recover its natural loop");
    assert.equal(structure.coverage.degradedRegions, 0, "basic control flow must not need a CFG fallback");
    assert.equal(structure.coverage.unclassifiedTransfers, 0, "basic control flow must classify every transfer");
    assert.equal(ast.coverage.phiBindings, 3, "basic control flow must materialize three non-trivial Phi values");
    assert.equal(ast.coverage.parallelCopies, 5, "basic control flow must place five non-self Phi copies");
    assert.equal(ast.coverage.unresolvedPhiOperands, 0, "basic control flow must resolve all ordinary Phi operands");
  }
  if (fixture.name === "try-catch") {
    assert.ok(structure.coverage.degradedRegions > 0, "unknown try/catch edges must remain degraded");
    assert.ok(structure.coverage.unclassifiedTransfers > 0, "unknown try/catch transfers must stay visible");
  }
  const repeated = await lowerSirWithDefaultCatalog(graphSnapshotToSir(graph));
  assert.equal(repeated.sirId, sir.sirId, `${fixture.name} SIR identity must be deterministic`);
  assert.equal(scheduleSir(repeated, analyzeSir(repeated)).scheduleId, schedule.scheduleId,
    `${fixture.name} schedule identity must be deterministic`);
  const repeatedFacts = analyzeSir(repeated); const repeatedSchedule = scheduleSir(repeated, repeatedFacts);
  assert.equal(structureSir(repeated, repeatedFacts, repeatedSchedule).structureId, structure.structureId,
    `${fixture.name} structure identity must be deterministic`);
  const repeatedStructure = structureSir(repeated, repeatedFacts, repeatedSchedule);
  assert.equal(buildSirAst(repeated, repeatedFacts, repeatedSchedule, repeatedStructure).astId, ast.astId,
    `${fixture.name} AST identity must be deterministic`);
  const repeatedAst = buildSirAst(repeated, repeatedFacts, repeatedSchedule, repeatedStructure);
  assert.equal(printLowLevelSource(repeated, repeatedAst).sourceId, source.sourceId,
    `${fixture.name} low-level source identity must be deterministic`);
  assert.equal(printJavaScriptSource(repeated, repeatedAst).sourceId, javascript.sourceId,
    `${fixture.name} JavaScript source identity must be deterministic`);
  process.stdout.write(`${fixture.name}: ${sir.status}, ${sir.coverage.operations} ops, ` +
    `${sir.coverage.exactOrigins} exact origins, ${sir.coverage.boundPhiOperands}/${sir.coverage.totalPhiOperands} phi, ` +
    `${sir.coverage.loweredOperations} lowered/${sir.coverage.opaqueOperations} opaque, ` +
    `${facts.coverage.naturalLoops} loops/${facts.coverage.irreducibleSccs} irreducible, ` +
    `${schedule.coverage.inlineValues} inline/${schedule.coverage.temporaryValues} temporary/` +
    `${schedule.coverage.barriers} barriers, ${structure.coverage.sequences} sequences/${structure.coverage.ifs} if/` +
    `${structure.coverage.loops} loops/${structure.coverage.degradedRegions} degraded, ` +
    `${ast.coverage.phiBindings} phi bindings/${ast.coverage.parallelCopies} copies/` +
    `${ast.coverage.criticalEdgeBlocks} critical splits, ${source.coverage.spannedOperations} source spans/` +
    `${source.diagnostics.length} diagnostics/${source.status}, ${javascript.coverage.emittedFunctions}/` +
    `${javascript.coverage.functions} JavaScript functions/${javascript.status}\n`);
}
