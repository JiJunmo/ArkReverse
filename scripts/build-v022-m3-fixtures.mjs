import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const workspace = fileURLToPath(new URL("../", import.meta.url));
const sources = ["entry", "dependency", "state", "setup", "stars"].map(name => `fixtures/v022-m3/${name}.js`);
const destination = join(workspace, "fixtures/v022-m3/compiled.json");
const compiler =
  process.env.ARKREVERSE_ES2ABC ??
  "/Applications/DevEco-Studio.app/Contents/sdk/default/openharmony/ets/build-tools/ets-loader/bin/ark/build-mac/bin/es2abc";
const update = process.argv.includes("--update");
if (process.argv.slice(2).some((arg) => arg !== "--update"))
  throw new Error("usage: build-v022-m3-fixtures.mjs [--update]");
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const temporary = await mkdtemp(join(tmpdir(), "arkreverse-v022-m3-compile-"));
try {
  const fixtures = [];
  const inputList=join(temporary,"inputs.txt");
  const mergeRows=sources.map(path => `${path};${path.slice(0,-3)};esm;${path};entry;false;js`);
  await writeFile(inputList,mergeRows.join("\n")+"\n");
  for (const debug of [false, true]) {
    const id = debug ? "debug" : "release";
    const output = join(temporary, `${id}.abc`);
    const args = [
      "--module",
      "--merge-abc",
      "--target-api-version=18",
      ...(debug ? ["--debug-info"] : []),
      `--output=${output}`,
      `@${inputList}`,
    ];
    execFileSync(compiler, args, {
      cwd: workspace,
      timeout: 30_000,
      stdio: "pipe",
    });
    const bytes = await readFile(output);
    const version = [...bytes.subarray(12, 16)].join(".");
    assert.equal(version, "13.0.1.0");
    fixtures.push({
      id,
      abcVersion: version,
      args: args.map((arg) =>
        arg.startsWith("--output=") ? `--output=${id}.abc` : arg.startsWith("@") ? "@inputs.txt" : arg,
      ),
      sha256: hash(bytes),
      base64: bytes.toString("base64"),
    });
  }
  assert.notEqual(fixtures[0].sha256, fixtures[1].sha256);
  const manifest = {
    schemaVersion: 1,
    kind: "v022-m3-controlled-fixtures",
    mergeRows,
    sources: await Promise.all(sources.map(async path => ({ path, sha256: hash(await readFile(resolve(workspace, path))) }))),
    compiler: {
      producer: "Official DevEco Studio SDK es2abc, macOS arm64",
      sha256: hash(await readFile(compiler)),
    },
    fixtures,
  };
  if (update)
    await writeFile(destination, `${JSON.stringify(manifest, null, 2)}\n`);
  else
    assert.deepEqual(
      manifest,
      JSON.parse(await readFile(destination, "utf8")),
      "Fixture producer/output changed; review before --update",
    );
  console.log(
    `${update ? "Recorded" : "Verified"} ${fixtures.length} independent release/debug compiler outputs`,
  );
} finally {
  await rm(temporary, { recursive: true, force: true });
}
