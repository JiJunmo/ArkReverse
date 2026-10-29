import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { zstdCompressSync } from "node:zlib";
import { analyzeBytecodeCfgShardSet, analyzeGraphAbcShardSet, analyzeRawAbcFile, analyzeRawAbcShardSet,
  assembleApplicationBytecodeCfgSnapshot, assembleGraphSnapshot, assembleRawSnapshot, canonicalJson, enrichRawAnalysis,
  loadBytecodeSemanticsCatalog,
  RawFunctionShardReader,
  validateRawAbcAnalysis, validateRawSnapshot, type RawAbcAnalysis, type RawSnapshotProducer,
  validateApplicationBytecodeCfgSnapshot, validateBytecodeCfgShardFiles, validateBytecodeCfgShardSet, validateGraphSnapshot,
  type AbcAnalysis, type GraphSnapshotProducer, type GraphSnapshotV1,
  type RawSnapshotV1 } from "../src/index.js";

function validRaw(): RawAbcAnalysis {
  return {
    schemaVersion: 1,
    kind: "raw-analysis",
    filePath: "fixture.abc",
    fileSize: "128",
    header: {
      magicBase64: "UEFOREEAAA==",
      checksum: "1",
      version: [24, 0, 0, 0],
      declaredFileSize: "128",
      foreign: { offset: "0", size: "0" },
      classIndex: { count: 1, offset: "60" },
      lineNumberProgramIndex: { count: 0, offset: "0" },
      literalArrayIndex: { count: 0, offset: "0" },
      indexSection: { count: 0, offset: "0" },
    },
    classes: [{
      entityId: "64", fileOffset: "64", name: "Lentry;", external: false, accessFlags: "1",
      module: false, declaredFieldCount: 0, fields: [],
      declaredMethodCount: 1,
      methods: [{
        entityId: "72", fileOffset: "72", name: "main", nameEntityId: "80", classEntityId: "64",
        protoEntityId: "84", accessFlags: "8", external: false, exceptions: [],
        debug: { status: "absent", entityId: null, lineStart: null, sourceFile: null, sourceCode: null,
          positions: [], localVariables: [] },
        code: {
          entityId: "88", fileOffset: "88", instructionFileOffset: "92", byteLength: "1",
          bytesBase64: "AA==", numVregs: 0, numArgs: 0, declaredTryCount: 0,
          decode: {
            status: "complete", decodedByteLength: "1",
            instructions: [{
              pc: "0", fileOffset: "92", size: 1, bytesBase64: "AA==",
              opcode: { value: 0, name: "LDUNDEFINED" }, format: "NONE", operands: [],
              canThrow: false, terminator: false,
            }],
          },
        },
      }],
    }],
    strings: [],
    literalArrays: [],
    diagnostics: [],
  };
}

test("accepts a contiguous byte-exact raw analysis", () => {
  assert.deepEqual(validateRawAbcAnalysis(validRaw()), []);
});

test("canonicalizes JSON with stable property order and JSON number rules", () => {
  assert.equal(canonicalJson({ z: 1, a: [true, { y: "x", b: null }], omitted: undefined }),
    '{"a":[true,{"b":null,"y":"x"}],"z":1}');
  assert.equal(canonicalJson(-0), "0");
  assert.throws(() => canonicalJson(Number.POSITIVE_INFINITY), /non-finite/);
});

test("reads packed, compressed, and legacy function shards without loading an entire pack", async () => {
  const root = await mkdtemp(join(tmpdir(), "arkreverse-raw-reader-"));
  try {
    await mkdir(join(root, "functions"), { recursive: true });
    const first = Buffer.from('{"entityId":"1"}\n');
    const second = Buffer.from('{"entityId":"2"}\n');
    const compressed = zstdCompressSync(second);
    await writeFile(join(root, "functions", "000.ndjson"), Buffer.concat([first, second]));
    await writeFile(join(root, "functions", "000.pack"), compressed);
    await mkdir(join(root, "functions", "000"), { recursive: true });
    await writeFile(join(root, "functions", "000", "3.json"), '{"entityId":"3"}\n');
    const reader = new RawFunctionShardReader(root);
    try {
      assert.equal((await reader.read({ path: "functions/000.ndjson", offset: "0",
        byteSize: first.length.toString() })).toString("utf8"), first.toString("utf8"));
      assert.equal((await reader.read({ path: "functions/000.ndjson", offset: first.length.toString(),
        byteSize: second.length.toString() })).toString("utf8"), second.toString("utf8"));
      assert.equal((await reader.read({ path: "functions/000/3.json",
        byteSize: Buffer.byteLength('{"entityId":"3"}\n').toString() })).toString("utf8"), '{"entityId":"3"}\n');
      const storedSha256 = `sha256:${createHash("sha256").update(compressed).digest("hex")}`;
      assert.equal((await reader.read({ path: "functions/000.pack", offset: "0",
        byteSize: second.length.toString(), compression: "zstd", storedByteSize: compressed.length.toString(),
        storedSha256 })).toString("utf8"), second.toString("utf8"));
      await assert.rejects(reader.read({ path: "functions/000.pack", offset: "0",
        byteSize: second.length.toString(), compression: "zstd", storedByteSize: compressed.length.toString(),
        storedSha256: `sha256:${"0".repeat(64)}` }), /stored digest differs/);
    } finally { await reader.close(); }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("assembles a deterministic content-addressed raw snapshot", async () => {
  const artifactId = `sha256:${"a".repeat(64)}`;
  const producer: RawSnapshotProducer = {
    profileId: "openharmony-7.0-release-p0",
    parserBuildId: `sha256:${"b".repeat(64)}`,
    manifestHash: `sha256:${"c".repeat(64)}`,
    isaHash: `sha256:${"d".repeat(64)}`,
  };
  const enriched = enrichRawAnalysis(validRaw(), await loadBytecodeSemanticsCatalog(), artifactId);
  const first = assembleRawSnapshot(enriched, producer);
  const moved = assembleRawSnapshot({ ...enriched, filePath: "/another/location/fixture.abc" }, producer);
  assert.equal(first.snapshotId, moved.snapshotId);
  assert.equal(first.status.result, "complete");
  assert.equal(first.coverage.decodedCodeBytes, "1");
  assert.equal("methods" in first.classes[0]!, false);
  assert.equal(first.classes[0]?.methodEntityKeys[0], first.functions[0]?.entityKey);
  assert.equal(first.functions[0]?.parentEntityKey, first.classes[0]?.entityKey);
  assert.deepEqual(validateRawSnapshot(first), []);
  const tampered = { ...first, coverage: { ...first.coverage, totalCodeBytes: "2" } } as RawSnapshotV1;
  assert.match(validateRawSnapshot(tampered).join("; "), /snapshotId|coverage/);
});

test("binds a graph function to its raw EntityKey and emits stable graph keys", async () => {
  const rawProducer: RawSnapshotProducer = {
    profileId: "openharmony-7.0-release-p0", parserBuildId: `sha256:${"b".repeat(64)}`,
    manifestHash: `sha256:${"c".repeat(64)}`, isaHash: `sha256:${"d".repeat(64)}`,
  };
  const raw = assembleRawSnapshot(
    enrichRawAnalysis(validRaw(), await loadBytecodeSemanticsCatalog(), `sha256:${"a".repeat(64)}`), rawProducer);
  const flags = { start: true, end: true, loopHead: false, loopPreheader: false, tryBegin: false,
    tryBody: false, tryEnd: false, catchBegin: false, catchBody: false };
  const graph: AbcAnalysis = {
    schemaVersion: 1, apiVersion: 0, filePath: "moved.abc", fileVersion: [24, 0, 0, 0], diagnostics: [],
    modules: [{ name: "entry", target: "js", targetId: 4, external: false, classes: [], functions: [{
      name: "main", backendRawName: "entry.main", role: "top-level", scope: "entry",
      graphStatus: "decoded", status: 0, isa: "dynamic",
      declaredBlockCount: 1, entryBlockId: 0, endBlockId: 0, parameterIds: [], edges: [],
      validation: { status: "valid", errors: [] },
      basicBlocks: [{ id: 0, rpoIndex: 0, immediateDominatorId: null, declaredInstructionCount: 1,
        predecessors: [], successors: [], flags,
        instructions: [{ id: 1, opcode: 80, opcodeName: "RETURN", conditionCode: null, typeId: 1,
          bytecodePc: "0", inputs: [], phiInputs: [], users: [], immediates: [], immediateBitWidths: [],
          payload: { stringValue: null, functionBackendRawName: null, literalArray: false,
            className: null, constantBitsHex: null } }] }],
    }] }],
  };
  const graphProducer: GraphSnapshotProducer = { profileId: raw.producer.profileId,
    graphWorkerBuildId: `sha256:${"e".repeat(64)}`, manifestHash: raw.producer.manifestHash,
    abckitApiVersion: 0 };
  const snapshot = assembleGraphSnapshot(graph, raw, graphProducer);
  assert.equal(snapshot.functions[0]?.binding.status, "bound");
  assert.equal(snapshot.functions[0]?.functionGraphKey, raw.functions[0]?.entityKey);
  assert.match(snapshot.functions[0]?.basicBlocks[0]?.instructions[0]?.nodeKey ?? "", /:ir:1$/);
  assert.equal(snapshot.coverage.typedNodes, 1);
  assert.equal(snapshot.coverage.nodesWithInstructionOrigin, 1);
  assert.equal(snapshot.functions[0]?.basicBlocks[0]?.instructions[0]?.origin.rawInstructionKeys[0],
    raw.functions[0]?.code?.decode.instructions[0]?.instructionKey);
  assert.deepEqual(validateGraphSnapshot(snapshot, raw), []);
  const tampered = { ...snapshot, coverage: { ...snapshot.coverage, nodes: 2 } } as GraphSnapshotV1;
  assert.match(validateGraphSnapshot(tampered).join("; "), /snapshotId|coverage/);
});

test("rejects raw instructions that do not match code bytes and offsets", () => {
  const source = validRaw();
  const instruction = source.classes[0]!.methods[0]!.code!.decode.instructions[0]!;
  const malformed = {
    ...source,
    classes: [{ ...source.classes[0]!, methods: [{ ...source.classes[0]!.methods[0]!, code: {
      ...source.classes[0]!.methods[0]!.code!, decode: {
        ...source.classes[0]!.methods[0]!.code!.decode,
        instructions: [{ ...instruction, pc: "2", bytesBase64: "AAA=" }],
      },
    } }] }],
  } as RawAbcAnalysis;
  assert.match(validateRawAbcAnalysis(malformed).join("; "), /PCs are not contiguous|Base64 length differs/);
});

test("assigns stable keys to literal values that reference entities", async () => {
  const source: RawAbcAnalysis = {
    ...validRaw(),
    strings: [{ entityId: "100", utf16Length: 5, ascii: true, mutf8BytesBase64: "aGVsbG8=",
      displayText: "hello", decodeStatus: "exact" }],
    literalArrays: [{ entityId: "108", declaredComponentCount: 2, status: "decoded", values: [{
      index: 0, tag: { value: 5, name: "STRING" }, bitWidth: 32,
      encodedBitsHex: "00000064", unsignedValue: "100", reference: { kind: "string", entityId: "100" },
    }] }],
  };
  assert.deepEqual(validateRawAbcAnalysis(source), []);
  const enriched = enrichRawAnalysis(source, await loadBytecodeSemanticsCatalog(), `sha256:${"a".repeat(64)}`);
  const stringKey = enriched.strings[0]?.entityKey;
  assert.match(stringKey ?? "", /^sha256:[0-9a-f]{64}$/);
  assert.equal(enriched.literalArrays[0]?.values[0]?.reference?.entityKey, stringKey);
  assert.equal(enriched.entities?.find((entity) => entity.entityKey === stringKey)?.displayName, "hello");
});

test("attaches decoded debug positions and local-variable ranges to instructions", async () => {
  const source = validRaw();
  const rawString = (entityId: string, displayText: string) => ({
    entityId, utf16Length: displayText.length, ascii: true,
    mutf8BytesBase64: Buffer.from(displayText).toString("base64"), displayText, decodeStatus: "exact" as const,
  });
  const debugString = (entityId: string, displayText: string) => ({ entityId, displayText });
  const method = source.classes[0]!.methods[0]!;
  const withDebug: RawAbcAnalysis = {
    ...source,
    classes: [{ ...source.classes[0]!, methods: [{ ...method, debug: {
      status: "present", entityId: "120", lineStart: 7,
      sourceFile: debugString("100", "fixture.js"), sourceCode: null,
      positions: [{ pc: "0", line: 7, column: 3, sourceFileEntityId: "100" }],
      localVariables: [{ register: 0, startPc: "0", endPcExclusive: "1",
        name: debugString("104", "value"), type: debugString("108", "any"), typeSignature: null }],
    } }] }],
    strings: [rawString("100", "fixture.js"), rawString("104", "value"), rawString("108", "any")],
  };
  assert.deepEqual(validateRawAbcAnalysis(withDebug), []);
  const enriched = enrichRawAnalysis(withDebug, await loadBytecodeSemanticsCatalog(), `sha256:${"c".repeat(64)}`);
  const enrichedMethod = enriched.classes[0]!.methods[0]!;
  assert.equal(enrichedMethod.code?.decode.instructions[0]?.sourceLocation?.line, 7);
  assert.equal(enrichedMethod.code?.decode.instructions[0]?.sourceLocation?.column, 3);
  assert.equal(enrichedMethod.debug.localVariables[0]?.name.entityKey,
    enriched.strings.find((value) => value.entityId === "104")?.entityKey);
});

test("classifies an official marker record as a module and parents its fields and function", async () => {
  const field = (entityId: string, name: string, nameEntityId: string) => ({
    entityId, fileOffset: entityId, name, nameEntityId, classEntityId: "64",
    type: { encoding: "6", name: "u32", entityId: null, descriptor: null },
    accessFlags: "0", external: false,
    value: { bitWidth: 32, valueBitsHex: "00000078", unsignedValue: "120",
      reference: { kind: "literal-array" as const, entityId: "120" } },
  });
  const source: RawAbcAnalysis = {
    ...validRaw(),
    classes: [{ ...validRaw().classes[0]!, module: true, declaredFieldCount: 2,
      fields: [field("96", "scopeNames", "112"), field("104", "moduleRecordIdx", "114")] }],
    strings: [
      { entityId: "112", utf16Length: 10, ascii: true,
        mutf8BytesBase64: Buffer.from("scopeNames").toString("base64"), displayText: "scopeNames", decodeStatus: "exact" },
      { entityId: "114", utf16Length: 15, ascii: true,
        mutf8BytesBase64: Buffer.from("moduleRecordIdx").toString("base64"), displayText: "moduleRecordIdx", decodeStatus: "exact" },
    ],
    literalArrays: [{ entityId: "120", declaredComponentCount: 0, values: [], status: "decoded" }],
  };
  assert.deepEqual(validateRawAbcAnalysis(source), []);
  const enriched = enrichRawAnalysis(source, await loadBytecodeSemanticsCatalog(), `sha256:${"b".repeat(64)}`);
  assert.equal(enriched.modules?.[0]?.displayName, "entry");
  assert.equal(enriched.entities?.find((entity) => entity.kind === "module")?.rawEntityId, "64");
  assert.equal(enriched.entities?.filter((entity) => entity.kind === "field").length, 2);
  assert.ok(enriched.entities?.filter((entity) => entity.kind === "field")
    .every((entity) => entity.parentEntityKey === enriched.modules?.[0]?.entityKey));
  assert.equal(enriched.classes[0]?.methods[0]?.entityKey, enriched.modules?.[0]?.functionEntityKeys[0]);
});

test("runs the raw worker contract and validates its output", async () => {
  const root = await mkdtemp(join(tmpdir(), "arkreverse-raw-"));
  try {
    const worker = join(root, "worker");
    const abc = join(root, "fixture.abc");
    const result = validRaw();
    const abcBytes = Buffer.alloc(128);
    abcBytes.set([0x50, 0x41, 0x4e, 0x44, 0x41, 0, 0, 0], 0);
    abcBytes.set([24, 0, 0, 0], 12);
    await writeFile(abc, abcBytes);
    await writeFile(worker, `#!${process.execPath}\nprocess.stdout.write(${JSON.stringify(JSON.stringify(result))});\n`, { mode: 0o700 });
    await chmod(worker, 0o700);
    const analysis = await analyzeRawAbcFile(abc, { workerPath: worker });
    assert.equal(analysis.kind, "raw-analysis");
    assert.equal(analysis.classes[0]?.methods[0]?.code?.decode.status, "complete");
    assert.equal(analysis.classes[0]?.methods[0]?.code?.decode.instructions[0]?.semantics?.mnemonic, "ldundefined");
    assert.match(analysis.artifact?.artifactId ?? "", /^sha256:[0-9a-f]{64}$/);
    assert.match(analysis.classes[0]?.entityKey ?? "", /^sha256:[0-9a-f]{64}$/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("validates raw and bytecode CFG shard sets", async () => {
  const root = await mkdtemp(join(tmpdir(), "arkreverse-raw-shards-"));
  try {
    const worker = join(root, "worker"); const abc = join(root, "fixture.abc");
    const output = join(root, "output"); const cfgOutput = join(root, "cfg-output");
    const abcBytes = Buffer.alloc(128); abcBytes.set([0x50, 0x41, 0x4e, 0x44, 0x41, 0, 0, 0], 0);
    abcBytes.set([24, 0, 0, 0], 12); await writeFile(abc, abcBytes);
    const method = { entityId: "72", fileOffset: "72", name: "main", nameEntityId: "80",
      classEntityId: "64", protoEntityId: "84", accessFlags: "8", external: false, code: null, exceptions: [],
      debug: { status: "absent", entityId: null, lineStart: null, sourceFile: null, sourceCode: null,
        positions: [], localVariables: [] } };
    const methodLine = `${JSON.stringify(method)}\n`;
    const native = { schemaVersion: 1, kind: "raw-shard-set-native", filePath: abc, fileSize: "128",
      header: { version: [24, 0, 0, 0], classIndex: { count: 1, offset: "60" } },
      classes: [{ entityId: "64", name: "Lentry;", module: false, declaredFieldCount: 0, fields: [],
        declaredMethodCount: 1, methodEntityIds: ["72"] }],
      functionShards: [{ entityId: "72", classEntityId: "64", path: "functions/000.ndjson", offset: "0",
        byteSize: Buffer.byteLength(methodLine).toString() }],
      stringsPath: "strings.json", literalArraysPath: "literal-arrays.json", diagnostics: [] };
    await writeFile(worker, `#!${process.execPath}\nconst fs=require("node:fs"),p=require("node:path");
const out=process.argv[4];fs.mkdirSync(p.join(out,"functions"),{recursive:true});
fs.writeFileSync(p.join(out,"functions/000.ndjson"),${JSON.stringify(methodLine)});
fs.writeFileSync(p.join(out,"strings.json"),"[]");fs.writeFileSync(p.join(out,"literal-arrays.json"),"[]");
fs.writeFileSync(p.join(out,"native-manifest.json"),${JSON.stringify(JSON.stringify(native))});
process.stdout.write(JSON.stringify({schemaVersion:1,kind:"raw-shard-set-result"}));\n`, { mode: 0o700 });
    await chmod(worker, 0o700);
    const manifest = await analyzeRawAbcShardSet(abc, output, { workerPath: worker });
    assert.equal(manifest.status.result, "complete"); assert.equal(manifest.functions.length, 1);
    assert.equal(manifest.functions[0]?.decodeStatus, "absent");
    assert.equal(manifest.coverage.enumeratedFunctions, 1);
    assert.match(manifest.snapshotId, /^sha256:[0-9a-f]{64}$/);
    const cfg = await analyzeBytecodeCfgShardSet(output, cfgOutput, manifest, { concurrency: 1 });
    assert.equal(cfg.status.result, "complete");
    assert.equal(cfg.coverage.absentFunctions, 1);
    assert.equal(cfg.coverage.failedFunctions, 0);
    assert.deepEqual(validateBytecodeCfgShardSet(cfg), []);
    assert.deepEqual(await validateBytecodeCfgShardFiles(cfgOutput, cfg, { concurrency: 1 }), []);
    const cfgReader = new RawFunctionShardReader(cfgOutput);
    const functionCfg = JSON.parse((await cfgReader.read(cfg.functions[0]!)).toString("utf8"));
    await cfgReader.close();
    assert.equal(functionCfg.status, "absent");
    assert.equal(functionCfg.functionEntityKey, manifest.functions[0]?.entityKey);
    const application = assembleApplicationBytecodeCfgSnapshot(
      { artifactId: `sha256:${"f".repeat(64)}`, size: "256", kind: "hap" },
      [{ occurrencePath: "ets/modules.abc", rawDirectory: "modules-raw", cfgDirectory: "modules-cfg",
        raw: manifest, cfg }],
    );
    assert.equal(application.status.result, "complete");
    assert.equal(application.coverage.abcArtifacts, 1);
    assert.equal(application.coverage.enumeratedFunctions, 1);
    assert.deepEqual(validateApplicationBytecodeCfgSnapshot(application), []);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("validates and binds a per-function graph shard set", async () => {
  const root = await mkdtemp(join(tmpdir(), "arkreverse-graph-shards-"));
  try {
    const abc = join(root, "fixture.abc"); const rawOutput = join(root, "raw"); const graphOutput = join(root, "graph");
    const rawWorker = join(root, "raw-worker"); const graphWorker = join(root, "graph-worker");
    const abcBytes = Buffer.alloc(128); abcBytes.set([0x50, 0x41, 0x4e, 0x44, 0x41, 0, 0, 0], 0);
    abcBytes.set([24, 0, 0, 0], 12); await writeFile(abc, abcBytes);
    const method = { entityId: "72", fileOffset: "72", name: "main", nameEntityId: "80", classEntityId: "64",
      protoEntityId: "84", accessFlags: "8", external: false, code: null, exceptions: [], debug: { status: "absent",
        entityId: null, lineStart: null, sourceFile: null, sourceCode: null, positions: [], localVariables: [] } };
    const methodLine = `${JSON.stringify(method)}\n`;
    const nativeRaw = { schemaVersion: 1, kind: "raw-shard-set-native", filePath: abc, fileSize: "128",
      header: { version: [24, 0, 0, 0], classIndex: { count: 1, offset: "60" } },
      classes: [{ entityId: "64", name: "Lentry;", module: true, declaredFieldCount: 0, fields: [],
        declaredMethodCount: 1, methodEntityIds: ["72"] }], functionShards: [{ entityId: "72", classEntityId: "64",
        path: "functions/000/72.json", byteSize: Buffer.byteLength(methodLine).toString() }], stringsPath: "strings.json",
      literalArraysPath: "literal-arrays.json", diagnostics: [] };
    await writeFile(rawWorker, `#!${process.execPath}\nconst fs=require("node:fs"),p=require("node:path"),o=process.argv[4];
fs.mkdirSync(p.join(o,"functions/000"),{recursive:true});fs.writeFileSync(p.join(o,"functions/000/72.json"),${JSON.stringify(methodLine)});
fs.writeFileSync(p.join(o,"strings.json"),"[]");fs.writeFileSync(p.join(o,"literal-arrays.json"),"[]");
fs.writeFileSync(p.join(o,"native-manifest.json"),${JSON.stringify(JSON.stringify(nativeRaw))});process.stdout.write(JSON.stringify({schemaVersion:1,kind:"raw-shard-set-result"}));`, { mode: 0o700 });
    const fn = { name: "main", backendRawName: "entry.main", role: "top-level", scope: "entry",
      graphStatus: "decoded", status: 0, isa: "dynamic", declaredBlockCount: 1, entryBlockId: 0, endBlockId: 0,
      parameterIds: [], edges: [], validation: { status: "valid", errors: [] }, basicBlocks: [{ id: 0, rpoIndex: 0,
        immediateDominatorId: null, declaredInstructionCount: 0, predecessors: [], successors: [], flags: { start: true,
          end: true, loopHead: false, loopPreheader: false, tryBegin: false, tryBody: false, tryEnd: false,
          catchBegin: false, catchBody: false }, instructions: [] }] };
    const nativeGraph = { schemaVersion: 1, kind: "graph-shard-set-native", filePath: abc,
      fileVersion: [24, 0, 0, 0], modules: [{ name: "entry", target: "js", targetId: 4, external: false, classes: [] }],
      functionShards: [{ path: "functions/000/000000000.json", moduleName: "entry", name: "main",
        backendRawName: "entry.main", role: "top-level", scope: "entry" }], diagnostics: [] };
    await writeFile(graphWorker, `#!${process.execPath}\nconst fs=require("node:fs"),p=require("node:path"),o=process.argv[4];
fs.mkdirSync(p.join(o,"functions/000"),{recursive:true});fs.writeFileSync(p.join(o,"functions/000/000000000.json"),${JSON.stringify(JSON.stringify(fn))});
fs.writeFileSync(p.join(o,"native-manifest.json"),${JSON.stringify(JSON.stringify(nativeGraph))});process.stdout.write(JSON.stringify({schemaVersion:1,kind:"graph-shard-set-result"}));`, { mode: 0o700 });
    await chmod(rawWorker, 0o700); await chmod(graphWorker, 0o700);
    const raw = await analyzeRawAbcShardSet(abc, rawOutput, { workerPath: rawWorker });
    assert.equal(raw.functions[0]?.path, "functions/000.ndjson");
    assert.equal(raw.functions[0]?.offset, "0");
    const graph = await analyzeGraphAbcShardSet(abc, graphOutput, raw, { workerPath: graphWorker });
    assert.equal(graph.coverage.boundFunctions, 1); assert.equal(graph.coverage.decodedFunctions, 1);
    assert.equal(graph.coverage.structurallyValid, true); assert.match(graph.snapshotId, /^sha256:[0-9a-f]{64}$/);
  } finally { await rm(root, { recursive: true, force: true }); }
});
