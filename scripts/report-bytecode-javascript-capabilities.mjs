import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { loadBytecodeSemanticsCatalogForProfile, RawFunctionShardReader } from "../packages/abckit/dist/src/index.js";
import { getJavaScriptOperationCapability } from "../packages/printer/dist/src/index.js";
import { listOpcodeLoweringCapabilities } from "../packages/sir/dist/src/index.js";

const args = parseArgs(process.argv.slice(2));
const catalog = await loadBytecodeSemanticsCatalogForProfile(args.profile);
if (catalog === undefined) throw new Error(`No bytecode catalog is registered for profile ${args.profile}`);
const lowering = new Map(listOpcodeLoweringCapabilities(catalog).map((item) => [item.opcodeName, item]));
const sample = args.rawManifest === null ? emptySample() : await countRawInstructions(args.rawManifest, args.concurrency);
const rows = catalog.instructions.map((instruction) => makeRow(instruction, lowering.get(instruction.opcodeName),
  sample.counts.get(instruction.opcodeName) ?? 0));
const unknownSampleInstructions = [...sample.counts.entries()].filter(([name]) =>
  !catalog.instructions.some((instruction) => instruction.opcodeName === name))
  .map(([opcodeName, occurrences]) => ({ opcodeName, occurrences }))
  .sort((a, b) => a.opcodeName.localeCompare(b.opcodeName));
const summary = summarize(rows, sample.decodedInstructions);
const report = {
  schemaVersion: 1,
  kind: "bytecode-javascript-capability-report",
  catalog: { profileId: catalog.profileId, isaVersion: catalog.isaVersion, source: catalog.source,
    instructionVariants: catalog.instructions.length, logicalMnemonics: new Set(catalog.instructions.map((item) =>
      item.mnemonic)).size },
  sample: { rawManifest: args.rawManifest, artifactId: sample.artifactId, abcVersion: sample.abcVersion,
    functions: sample.functions, decodedInstructions: sample.decodedInstructions,
    countedInstructions: sample.countedInstructions, unknownSampleInstructions },
  summary,
  rows,
};

await Promise.all([
  writeOutput(args.json, `${JSON.stringify(report, null, 2)}\n`),
  writeOutput(args.csv, toCsv(rows)),
  writeOutput(args.markdown, toMarkdown(report)),
]);
console.log(JSON.stringify({ profileId: catalog.profileId, isaVersion: catalog.isaVersion,
  variants: rows.length, sampleInstructions: sample.countedInstructions, summary,
  outputs: { markdown: args.markdown, json: args.json, csv: args.csv } }, null, 2));

function parseArgs(values) {
  const result = { profile: "openharmony-7.0-release-p0-abc12", rawManifest: null, concurrency: 48,
    markdown: "reports/p2/arkts-bytecode-javascript-capability-matrix.md",
    json: "artifacts/analyses/hwwallet-wallet/modules-bytecode-javascript-capability.json",
    csv: "artifacts/analyses/hwwallet-wallet/modules-bytecode-javascript-capability.csv" };
  for (let index = 0; index < values.length; index += 2) {
    const flag = values[index]; const value = values[index + 1];
    if (value === undefined) usage();
    if (flag === "--profile") result.profile = value;
    else if (flag === "--raw-manifest") result.rawManifest = value;
    else if (flag === "--concurrency") result.concurrency = Number(value);
    else if (flag === "--markdown") result.markdown = value;
    else if (flag === "--json") result.json = value;
    else if (flag === "--csv") result.csv = value;
    else usage();
  }
  if (!Number.isInteger(result.concurrency) || result.concurrency < 1 || result.concurrency > 128) usage();
  return result;
}

function usage() {
  throw new Error("usage: report-bytecode-javascript-capabilities.mjs [--profile <profile-id>] " +
    "[--raw-manifest <raw-manifest.json>] [--concurrency <1-128>] [--markdown <file>] " +
    "[--json <file>] [--csv <file>]");
}

function emptySample() {
  return { artifactId: null, abcVersion: null, functions: 0, decodedInstructions: 0,
    countedInstructions: 0, counts: new Map() };
}

async function countRawInstructions(manifestPath, concurrency) {
  const absoluteManifest = resolve(manifestPath); const root = dirname(absoluteManifest);
  const manifest = JSON.parse(await readFile(absoluteManifest, "utf8"));
  if (manifest.kind !== "raw-snapshot-shard-set" || !Array.isArray(manifest.functions))
    throw new Error(`${manifestPath} is not a raw snapshot shard manifest`);
  let next = 0; let countedInstructions = 0; const counts = new Map();
  const opcodePattern = /"opcode":\{"name":"([^"]+)"/g;
  const reader = new RawFunctionShardReader(root);
  const workers = Array.from({ length: Math.min(concurrency, manifest.functions.length) }, async () => {
    while (true) {
      const index = next++; if (index >= manifest.functions.length) return;
      const descriptor = manifest.functions[index];
      const text = (await reader.read(descriptor)).toString("utf8");
      opcodePattern.lastIndex = 0; let match;
      while ((match = opcodePattern.exec(text)) !== null) {
        counts.set(match[1], (counts.get(match[1]) ?? 0) + 1); countedInstructions++;
      }
    }
  });
  try { await Promise.all(workers); } finally { await reader.close(); }
  const decodedInstructions = manifest.coverage?.decodedInstructions ?? countedInstructions;
  if (countedInstructions !== decodedInstructions) throw new Error(
    `Counted ${countedInstructions} instructions, manifest declares ${decodedInstructions}`);
  return { artifactId: manifest.artifact?.artifactId ?? null,
    abcVersion: Array.isArray(manifest.artifact?.abcVersion) ? manifest.artifact.abcVersion.join(".") : null,
    functions: manifest.functions.length, decodedInstructions, countedInstructions, counts };
}

function makeRow(instruction, loweringCapability, sampleOccurrences) {
  if (loweringCapability === undefined) throw new Error(`Missing lowering capability for ${instruction.opcodeName}`);
  const javascript = loweringCapability.status === "lowered"
    ? getJavaScriptOperationCapability(loweringCapability.kind, true)
    : { support: "unsupported", reason: "The instruction has no reviewed SIR semantic rule." };
  const readability = classifyReadability(loweringCapability, javascript);
  return { opcode: instruction.opcode, opcodeHex: instruction.opcodeHex, opcodeName: instruction.opcodeName,
    mnemonic: instruction.mnemonic, signature: instruction.signature,
    catalogSemantics: instruction.semanticsStatus, loweringStatus: loweringCapability.status,
    loweringRuleId: loweringCapability.ruleId, sirKind: loweringCapability.kind,
    javascriptSupport: javascript.support, readability: readability.status,
    limitation: readability.reason, sampleOccurrences };
}

function classifyReadability(lowering, javascript) {
  if (lowering.status === "opaque") return { status: "D-unimplemented-semantics",
    reason: "尚无经审核的 SIR 指令语义规则" };
  if (javascript.support === "unsupported") return { status: "C-no-javascript-mapping",
    reason: "已有 SIR 语义，但 JavaScript 后端尚无映射" };
  if (javascript.support === "contextual") return { status: "B-context-dependent",
    reason: "需要与控制流或相邻指令组成已审核的模式" };
  if (javascript.support === "application-runtime") return { status: "B-context-dependent",
    reason: "全应用模式可输出，依赖模块、闭包、类或词法环境上下文" };
  if (/^(Dyn\.(Call|Apply|New|Super|Define|GetIterator|CloseIterator|Tryldglobal|Ldglobal)|Definition\.(Class|Method|Function)|Binding\.|Environment\.|Guard\.|Async\.|Generator\.)/.test(lowering.kind)) {
    return { status: "B-context-dependent", reason: "可生成 JavaScript；复杂调用可能保留 __ark_* 语义辅助函数" };
  }
  return { status: "A-good", reason: "已有直接且经审核的 JavaScript 映射" };
}

function summarize(rows, sampleInstructions) {
  const variantStatuses = countBy(rows, (row) => row.readability);
  const sampleStatuses = {};
  for (const row of rows) sampleStatuses[row.readability] = (sampleStatuses[row.readability] ?? 0) + row.sampleOccurrences;
  const loweringStatuses = countBy(rows, (row) => row.loweringStatus);
  const javascriptStatuses = countBy(rows, (row) => row.javascriptSupport);
  return { variants: rows.length, loweringStatuses, javascriptStatuses, readabilityStatuses: variantStatuses,
    sampleInstructions, sampleReadabilityStatuses: sampleStatuses };
}

function countBy(items, key) {
  const result = {}; for (const item of items) { const value = key(item); result[value] = (result[value] ?? 0) + 1; }
  return result;
}

function toCsv(rows) {
  const fields = ["opcode", "opcodeHex", "opcodeName", "mnemonic", "signature", "catalogSemantics",
    "loweringStatus", "loweringRuleId", "sirKind", "javascriptSupport", "readability", "sampleOccurrences",
    "limitation"];
  const quote = (value) => `"${String(value).replaceAll('"', '""')}"`;
  return `${fields.map(quote).join(",")}\n${rows.map((row) => fields.map((field) => quote(row[field])).join(",")).join("\n")}\n`;
}

function toMarkdown(report) {
  const { catalog, sample, summary, rows } = report;
  const count = (values, key) => (values[key] ?? 0).toLocaleString("en-US");
  const percent = (value, total) => total === 0 ? "0.00%" : `${(value / total * 100).toFixed(2)}%`;
  const sampleA = summary.sampleReadabilityStatuses["A-good"] ?? 0;
  const sampleB = summary.sampleReadabilityStatuses["B-context-dependent"] ?? 0;
  const sampleC = summary.sampleReadabilityStatuses["C-no-javascript-mapping"] ?? 0;
  const sampleD = summary.sampleReadabilityStatuses["D-unimplemented-semantics"] ?? 0;
  const lines = [
    "# ArkTS 动态字节码到 JavaScript 能力矩阵",
    "",
    "## 结论边界",
    "",
    "这份清单覆盖当前锁定 OpenHarmony 动态字节码目录中的全部编码变体。它把三个层次分开：先能否识别并建立指令语义，再看 JavaScript 后端能否表达，最后评估输出是否通常可读。单条指令标为支持，并不保证包含它的任意函数都能生成；函数还会受到控制流、异常区域、Phi 合并、操作数形态和必要上下文完整性的约束。",
    "",
    "最近针对 `MainAbility.onCreate` 暴露的问题所做的生产代码修改都是通用规则：父类属性读写按 `LDSUPERBYNAME` / `STSUPERBYNAME` 语义实现；父类方法调用通过方法所属类对象求值；捕获的 `this` 和参数按词法槽证据消除；Phi 转发、逻辑或、可选属性访问和普通方法调用按编译形态识别。生产代码没有按 HwWallet 包名、`MainAbility`、具体源码路径或函数编号分支。HwWallet 只用于确定优先级、提供真实证据和做回归验证。",
    "",
    "其中可选属性访问、逻辑合并等可读性规则仍是形态受限的通用规则：只有输入满足已审核形态才会改写；不满足时保留较低层结果，不猜变量名或业务含义。",
    "",
    "## 目录和样本",
    "",
    `- Profile：\`${catalog.profileId}\``,
    `- ABC/ISA 版本：\`${catalog.isaVersion}\``,
    `- 权威目录：\`${catalog.source.path}\`，SHA-256：\`${catalog.source.sha256}\``,
    `- 编码变体：${catalog.instructionVariants.toLocaleString("en-US")}；逻辑助记符：${catalog.logicalMnemonics.toLocaleString("en-US")}`,
    `- 样本：HwWallet \`modules.abc\`，ABC ${sample.abcVersion}，${sample.functions.toLocaleString("en-US")} 个函数，${sample.countedInstructions.toLocaleString("en-US")} 条真实指令`,
    "",
    "`12.0.6.0`、`13.0.1.0` 和项目默认的 `24.0.0.0` profile 当前引用同一个锁定的 OpenHarmony ISA 源及同一组 332 个编码变体；三个 profile 的作用是分别声明 ABC 文件格式兼容边界和独立验证证据。",
    "",
    "## 状态定义",
    "",
    "| 等级 | 含义 |",
    "| --- | --- |",
    "| A 较好 | 已有直接、经审核的 JavaScript 映射；通常能形成普通表达式或语句 |",
    "| B 依赖上下文 | 可以输出，但需要控制流组合、相邻指令、模块/闭包/类上下文，或可能保留 `__ark_*` 辅助函数 |",
    "| C 无 JS 映射 | 已有中间语义，JavaScript 后端尚未实现 |",
    "| D 语义未实现 | 还没有经审核的中间语义规则，只能保守保存为未知操作 |",
    "",
    "## 汇总",
    "",
    "| 范围 | A 较好 | B 依赖上下文 | C 无 JS 映射 | D 语义未实现 |",
    "| --- | ---: | ---: | ---: | ---: |",
    `| 全部 ${rows.length} 个编码变体 | ${count(summary.readabilityStatuses, "A-good")} | ${count(summary.readabilityStatuses, "B-context-dependent")} | ${count(summary.readabilityStatuses, "C-no-javascript-mapping")} | ${count(summary.readabilityStatuses, "D-unimplemented-semantics")} |`,
    `| HwWallet ${sample.countedInstructions.toLocaleString("en-US")} 条指令 | ${sampleA.toLocaleString("en-US")}（${percent(sampleA, sample.countedInstructions)}） | ${sampleB.toLocaleString("en-US")}（${percent(sampleB, sample.countedInstructions)}） | ${sampleC.toLocaleString("en-US")}（${percent(sampleC, sample.countedInstructions)}） | ${sampleD.toLocaleString("en-US")}（${percent(sampleD, sample.countedInstructions)}） |`,
    "",
    `语义层已经覆盖 ${count(summary.loweringStatuses, "lowered")} / ${rows.length} 个编码变体；全应用 JavaScript 后端声明支持 ${rows.filter((row) => row.javascriptSupport !== "unsupported").length} / ${rows.length} 个编码变体。这里的“声明支持”仍要经过函数级形态检查，不能替代源码工程 manifest 中的真实函数生成率。`,
    "",
    "## 全部指令编码变体",
    "",
    "| 编码 | 指令变体 | 指令签名 | SIR 语义 | JS 输出 | 可读等级 | HwWallet 命中 | 当前边界 |",
    "| ---: | --- | --- | --- | --- | --- | ---: | --- |",
  ];
  const lowerLabel = (row) => row.loweringStatus === "lowered" ? `支持：${row.sirKind}` : "未支持";
  const jsLabels = { direct: "直接", contextual: "组合规则", "application-runtime": "全应用上下文",
    unsupported: "未支持" };
  const readabilityLabels = { "A-good": "A 较好", "B-context-dependent": "B 依赖上下文",
    "C-no-javascript-mapping": "C 无 JS 映射", "D-unimplemented-semantics": "D 语义未实现" };
  for (const row of rows) lines.push(`| \`${escapeMd(row.opcodeHex)}\` | \`${escapeMd(row.opcodeName)}\` | \`${escapeMd(row.signature)}\` | ${escapeMd(lowerLabel(row))} | ${jsLabels[row.javascriptSupport]} | ${readabilityLabels[row.readability]} | ${row.sampleOccurrences.toLocaleString("en-US")} | ${escapeMd(row.limitation)} |`);
  lines.push("", "## 可复现命令", "", "```bash",
    "pnpm build",
    "node scripts/report-bytecode-javascript-capabilities.mjs \\",
    "  --profile openharmony-7.0-release-p0-abc12 \\",
    "  --raw-manifest artifacts/analyses/hwwallet-wallet/modules-raw/manifest.json",
    "```", "",
    "同目录下的 JSON 保存完整结构化字段，CSV 便于按命中数、支持等级或指令名筛选。", "");
  return lines.join("\n");
}

function escapeMd(value) {
  return String(value).replaceAll("|", "\\|").replaceAll("\n", " ");
}

async function writeOutput(path, content) {
  const absolute = resolve(path); await mkdir(dirname(absolute), { recursive: true }); await writeFile(absolute, content);
}
