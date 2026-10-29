import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { analyzeBytecodeCfgShardSet, analyzeRawAbcShardSet,
  RawFunctionShardReader } from "@arkreverse/abckit";
import { buildRawSirShardSet, validateRawSirShardFiles } from "../src/index.js";

test("parallel packed SIR build is deterministic and directly readable", async () => {
  const root = await mkdtemp(join(tmpdir(), "arkreverse-sir-packed-"));
  try {
    const abc = join(root, "fixture.abc"); const worker = join(root, "raw-worker");
    const rawDirectory = join(root, "raw"); const cfgDirectory = join(root, "cfg");
    const abcBytes = Buffer.alloc(128); abcBytes.set([0x50, 0x41, 0x4e, 0x44, 0x41, 0, 0, 0], 0);
    abcBytes.set([24, 0, 0, 0], 12); await writeFile(abc, abcBytes);
    const methods = ["72", "80", "88", "96"].map((entityId, index) => ({
      entityId, fileOffset: entityId, name: `function${index}`, nameEntityId: String(104 + index * 8),
      classEntityId: "64", protoEntityId: "120", accessFlags: "8", external: false,
      code: { entityId: String(160 + index * 8), fileOffset: String(160 + index * 8),
        instructionFileOffset: String(192 + index), byteLength: "1", bytesBase64: "AA==",
        numVregs: 0, numArgs: 0, declaredTryCount: 0, decode: { status: "complete",
          decodedByteLength: "1", instructions: [{ pc: "0", fileOffset: String(192 + index), size: 1,
            bytesBase64: "AA==", opcode: { value: 0, name: "LDUNDEFINED" }, format: "NONE", operands: [],
            canThrow: false, terminator: false }] } },
      exceptions: [], debug: { status: "absent", entityId: null, lineStart: null,
        sourceFile: null, sourceCode: null, positions: [], localVariables: [] },
    }));
    const lines = methods.map((method) => `${JSON.stringify(method)}\n`);
    const offsets: string[] = []; let offset = 0;
    for (const line of lines) { offsets.push(String(offset)); offset += Buffer.byteLength(line); }
    const native = { schemaVersion: 1, kind: "raw-shard-set-native", filePath: abc, fileSize: "128",
      header: { version: [24, 0, 0, 0], classIndex: { count: 1, offset: "60" } },
      classes: [{ entityId: "64", name: "Lentry;", module: false, declaredFieldCount: 0, fields: [],
        declaredMethodCount: methods.length, methodEntityIds: methods.map((method) => method.entityId) }],
      functionShards: methods.map((method, index) => ({ entityId: method.entityId, classEntityId: "64",
        path: "functions/000.ndjson", offset: offsets[index], byteSize: Buffer.byteLength(lines[index]!).toString() })),
      stringsPath: "strings.json", literalArraysPath: "literal-arrays.json", diagnostics: [] };
    await writeFile(worker, `#!${process.execPath}\nconst fs=require("node:fs"),p=require("node:path");
const out=process.argv[4];fs.mkdirSync(p.join(out,"functions"),{recursive:true});
fs.writeFileSync(p.join(out,"functions/000.ndjson"),${JSON.stringify(lines.join(""))});
fs.writeFileSync(p.join(out,"strings.json"),"[]");fs.writeFileSync(p.join(out,"literal-arrays.json"),"[]");
fs.writeFileSync(p.join(out,"native-manifest.json"),${JSON.stringify(JSON.stringify(native))});
process.stdout.write(JSON.stringify({schemaVersion:1,kind:"raw-shard-set-result"}));\n`);
    await chmod(worker, 0o700);
    const raw = await analyzeRawAbcShardSet(abc, rawDirectory, { workerPath: worker });
    const cfg = await analyzeBytecodeCfgShardSet(rawDirectory, cfgDirectory, raw, { concurrency: 2 });
    const serialDirectory = join(root, "sir-serial"); const parallelDirectory = join(root, "sir-parallel");
    const serial = await buildRawSirShardSet(rawDirectory, cfgDirectory, serialDirectory, raw, cfg,
      { concurrency: 1 });
    const parallel = await buildRawSirShardSet(rawDirectory, cfgDirectory, parallelDirectory, raw, cfg,
      { concurrency: 4 });
    assert.equal(parallel.snapshotId, serial.snapshotId);
    assert.deepEqual(parallel.storage, serial.storage);
    assert.equal(parallel.storage.format, "packed-zstd-v1");
    assert.equal(parallel.storage.packFiles, 1);
    assert.ok(BigInt(parallel.storage.storedByteSize!) < BigInt(parallel.storage.logicalByteSize!));
    assert.ok(parallel.functions.every((item) => item.compression === "zstd" && item.offset !== undefined));
    assert.deepEqual(await validateRawSirShardFiles(parallelDirectory, parallel, { concurrency: 4 }), []);
    const reader = new RawFunctionShardReader(parallelDirectory);
    try {
      const program = JSON.parse((await reader.read(parallel.functions[0]!)).toString("utf8"));
      assert.equal(program.functions[0]?.functionId, parallel.functions[0]?.functionEntityKey);
    } finally { await reader.close(); }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
