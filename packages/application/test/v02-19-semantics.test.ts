import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import test from "node:test";
import {
  HeadlessProjectSession,
  LightweightProjectPreparationService,
  ProjectService,
} from "../src/index.js";

test("V02-19 release/debug compiler pairs preserve operators, shared conditions, lexical cells and all super arguments", async (context) => {
  const workspace = fileURLToPath(new URL("../../../../", import.meta.url));
  const worker = join(workspace, "build/dev/native/arkr-raw-inspect");
  try {
    await access(worker);
  } catch {
    context.skip(
      "Native worker unavailable; no compiler is required to run pinned fixtures",
    );
    return;
  }
  const manifest = JSON.parse(
    await readFile(join(workspace, "fixtures/v02-19/compiled.json"), "utf8"),
  );
  const source = await readFile(join(workspace, manifest.source), "utf8");
  assert.equal(
    createHash("sha256").update(source).digest("hex"),
    manifest.sourceSha256,
  );
  const root = await mkdtemp(join(tmpdir(), "arkreverse-v02-19-semantics-"));
  const observedOpcodes = new Map<string, Set<string>>();
  try {
    for (const fixture of manifest.fixtures) {
      const bytes = Buffer.from(fixture.base64, "base64");
      assert.equal(
        createHash("sha256").update(bytes).digest("hex"),
        fixture.sha256,
      );
      assert.equal([...bytes.subarray(12, 16)].join("."), fixture.abcVersion);
      const input = join(root, `${fixture.id}.abc`),
        projectPath = join(root, `${fixture.id}.arkr`);
      await writeFile(input, bytes);
      const project = await ProjectService.create(projectPath);
      try {
        await new LightweightProjectPreparationService(project).prepare({
          inputPath: input,
          workerPath: worker,
        });
      } finally {
        await project.close();
      }
      const session = await HeadlessProjectSession.open(projectPath, {
        readOnly: true,
        workerPath: worker,
      });
      try {
        const [unit] = session.sourceUnits();
        assert.ok(unit);
        const result = await session.getSource({
          sourceUnitKey: unit.sourceUnitKey,
          mode: "low-level-js",
        });
        assert.equal(
          result.view.coverage.counts.generated,
          result.view.coverage.totalFunctions,
          result.view.diagnostics
            .map((diagnostic) => diagnostic.message)
            .join("; "),
        );
        const initializer = result.result.functions.find(
          (fn) => fn.displayName === "func_main_0",
        );
        assert.ok(initializer);
        function Parent(this: any, ...args: unknown[]) {
          this.args = args;
          this.target = new.target;
        }
        const slots = runInNewContext(
          `${result.result.text}\n__ark_entryFunctions[${JSON.stringify(initializer.rawFunctionEntityKey)}]();
          __ark_moduleCells[${JSON.stringify(unit.moduleName)}];`,
          { V19Base: Parent },
        );
        const recovered: Record<string, any> = Object.fromEntries(
          unit.exports.map((binding) => {
            // The summary type omits the raw module-cell index; require its actual
            // decoded evidence instead of guessing a slot from an export name.
            const slot =
              "localCellIndex" in binding ? binding.localCellIndex : undefined;
            assert.ok(
              typeof slot === "number" &&
                Number.isSafeInteger(slot) &&
                slot >= 0,
            );
            return [binding.exportedName, slots[slot]];
          }),
        );
        const original = runInNewContext(
          `${source.replace(/^export /gm, "")}\n({ bits, sharedCondition, logicalCondition, capture, ForwardAll })`,
          { V19Base: Parent },
        );

        for (const [left, right] of [
          [-1, 2],
          [2147483648, 33],
          [NaN, -1],
        ])
          assert.deepEqual(
            [...recovered.bits(left, right)],
            [...original.bits(left, right)],
          );
        for (const values of [
          [1n, 1],
          [1n, 2n],
        ])
          assert.throws(() => recovered.bits(...values), /TypeError|BigInt/);
        for (const pair of [
          [1, 2],
          [3, 2],
        ]) {
          const order: string[] = [];
          const value = recovered.sharedCondition(
            {
              valueOf() {
                order.push("left");
                return pair[0];
              },
            },
            {
              valueOf() {
                order.push("right");
                return pair[1];
              },
            },
            (result: boolean) => order.push(`observe:${result}`),
          );
          assert.equal(value, pair[0]! < pair[1]!);
          assert.deepEqual(order, ["left", "right", `observe:${value}`]);
        }
        const marker = new Error("conversion");
        assert.throws(
          () =>
            recovered.sharedCondition(
              {
                valueOf() {
                  throw marker;
                },
              },
              2,
              () => assert.fail("observer executed after an exception"),
            ),
          (error) => error === marker,
        );
        for (const value of [null, undefined, 0, false, "", "text", {}]) {
          const observations: unknown[] = [];
          const expected = original.logicalCondition(value, (result: unknown) =>
            observations.push(result),
          );
          assert.equal(
            recovered.logicalCondition(value, (result: unknown) =>
              observations.push(result),
            ),
            expected,
          );
          assert.equal(observations.length, 2);
          assert.equal(observations[0], observations[1]);
        }
        const first = recovered.capture(10),
          second = recovered.capture(100);
        assert.equal(first(2), 12);
        assert.equal(first(3), 15);
        assert.equal(second(1), 101);
        assert.equal(first(0), 15);
        for (const args of [[], [undefined], [1, 2, 3]]) {
          const instance = new recovered.ForwardAll(...args);
          assert.deepEqual(instance.args, args);
          assert.equal(instance.target, recovered.ForwardAll);
          assert.equal(
            Object.getPrototypeOf(instance),
            recovered.ForwardAll.prototype,
          );
        }
        const replacement = {};
        Object.setPrototypeOf(recovered.ForwardAll, function () {
          return replacement;
        });
        assert.equal(new recovered.ForwardAll(1), replacement);
        Object.setPrototypeOf(recovered.ForwardAll, function () {
          throw marker;
        });
        assert.throws(
          () => new recovered.ForwardAll(),
          (error) => error === marker,
        );
        const readable = await session.getSource({
          sourceUnitKey: unit.sourceUnitKey,
        });
        assert.ok(
          !readable.result.text.includes(
            "Array.prototype.slice.call(arguments, 4)",
          ),
        );
        assert.match(
          readable.result.text,
          /Array\.prototype\.slice\.call\(arguments\)/,
        );
        const opcodes = new Set<string>();
        for (const fn of result.view.functions) {
          const page = await session.pandaPage({
            functionEntityKey: fn.entityKey,
            instructionLimit: 500,
          });
          page.instructions.forEach((instruction) =>
            opcodes.add(instruction.opcode.name),
          );
        }
        observedOpcodes.set(fixture.id, opcodes);
      } finally {
        await session.close();
      }
    }
    assert.ok(
      [...observedOpcodes.get("debug")!].some((opcode) =>
        opcode.includes("NEWLEXENVWITHNAME"),
      ),
    );
    assert.ok(
      [...observedOpcodes.get("release")!].some((opcode) =>
        opcode.startsWith("NEWLEXENV_"),
      ),
    );
    for (const opcodes of observedOpcodes.values())
      assert.ok(
        [...opcodes].some((opcode) =>
          opcode.includes("SUPERCALLFORWARDALLARGS"),
        ),
      );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
