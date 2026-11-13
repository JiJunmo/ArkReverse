# Raw / Graph Snapshot 数据契约与验收规格

版本：1.0-draft · 日期：2026-09-11 · 适用范围：macOS arm64 MVP

## 1. 两个 snapshot 分别回答什么

`raw-snapshot.json` 是原始 ABC 的只读取证结果，回答“文件里实际存了什么”。它必须来自原件字节和与 profile 匹配的 `libpandafile`/ISA 解码器，包括稳定实体 ID、原始代码字节、字节码 PC、操作数、异常表和调试表。后续建图、优化或反编译都不能修改它。

`graph-snapshot.json` 是 AbcKit 为函数创建的分析图副本，回答“官方后端把函数解释成了什么图”。它包括 CFG 边、基本块属性、SSA 节点、输入、类型、立即数和 payload。AbcKit 对象销毁后，snapshot 仍必须能独立校验和使用。

二者不能合并，因为 AbcKit 建图可能重发射、规范化、合并、删除或新增节点。Graph instruction ID 只在一次 graph snapshot 的函数内有效，既不是原始 PC，也不是文件偏移。

```text
原始 ABC 字节
  └─ raw-snapshot
       ├─ EntityKey ───────────────┐
       └─ InstructionKey = PC      │ 经过明确 binding/origin 证据
                                   ▼
                              graph-snapshot
                                   ├─ BlockId / NodeId
                                   └─ CFG / SSA
```

## 2. 共同约定

- `schemaVersion` 首版为 `1`；不兼容修改必须提升版本。
- 所有数组按契约规定稳定排序，禁止依赖哈希表迭代顺序。
- 文件偏移、代码偏移、PC、长度、64 位整数统一用无符号十进制字符串；界面可另行显示十六进制。
- 所有区间为左闭右开 `[start, endExclusive)`，不得使用含糊的 `end`。
- 原始字节使用 Base64；原始字符串同时保存编码、原始字节和安全显示文本。
- 每个可失败阶段都有状态和诊断。不能因为部分字段不可读而丢掉已确认事实。
- `null` 表示字段适用但本次没有值；字段缺失只允许表示当前 schema 中不适用。未知、未执行和失败必须使用状态枚举区分。
- snapshot 内容采用规范 JSON 编码计算 SHA-256。`snapshotId` 不包含自身字段，具体规范化算法在实现时固定为 `canonical-json-v1`。

稳定身份：

```text
ArtifactId     = sha256:<原始 ABC 字节 SHA-256>
EntityKey      = SHA256(ArtifactId + formatNamespace + entityKind + rawEntityId)
InstructionKey = EntityKey + "@pc:" + 原始函数内 PC
GraphNodeKey   = GraphSnapshotId + FunctionGraphKey + AbcKit local instruction ID
EdgeKey        = GraphSnapshotId + FunctionGraphKey + source block + successor index
```

拼接在实现中使用带字段名和长度的规范二进制编码，不能直接拼接裸字符串。原始 `EntityKey` 不包含 parser/backend build，因此升级分析器后仍能指向同一原始实体；snapshot 本身包含 build 身份，保证结果可复现。

`EntityKey` 的首版规范编码已经固定为 `arkreverse.entity-key.v1\0` 域前缀，随后依次编码 `artifactId`、`formatNamespace`、`entityKind`、`rawEntityId`。每个字段编码为 `字段名 UTF-8 字节数（u32be）+ 字段名 UTF-8 + 字段值 UTF-8 字节数（u32be）+ 字段值 UTF-8`，最后取 SHA-256 并输出为 `sha256:<64 位小写十六进制>`。`rawEntityId` 必须是无前导零的规范十进制字符串。

## 3. `raw-snapshot.json`

### 3.1 顶层结构

```typescript
interface RawSnapshotV1 {
  schemaVersion: 1;
  kind: "raw-snapshot";
  canonicalization: "canonical-json-v1";
  snapshotId: string;
  artifact: {
    artifactId: string;
    size: U64;
    abcVersion: number[];
    sourceOccurrence?: { rootArtifactId: string; containerChain: string[]; entryPath: string };
  };
  producer: {
    profileId: string;
    parserBuildId: string;
    manifestHash: string;
    isaHash: string;
  };
  status: SnapshotStatus;
  header: RawAbcHeader;
  entities: RawEntity[];
  modules: RawModule[];
  classes: RawClass[];       // 只保存成员 EntityKey，不嵌套复制成员 payload
  fields: RawField[];
  functions: RawFunction[];
  strings: RawString[];
  literalArrays: RawLiteralArray[];
  diagnostics: SnapshotDiagnostic[];
  coverage: RawCoverage;
}
```

`entities` 是完整目录，至少覆盖 module/record、namespace、class、function/method、field、string 和 literal-array。实体以 `rawEntityId`（优先使用 `File::EntityId` 的原始 offset）排序；`parentEntityKey` 表达层级。名称不能作为身份。

```typescript
interface RawEntity {
  entityKey: string;
  kind: "module" | "namespace" | "class" | "function" | "field" | "string" | "literal-array" | "unknown";
  rawEntityId: U64;
  fileOffset: U64 | null;
  parentEntityKey: string | null;
  name: RawStringValue | null;
  flags: U64;
  hasBody: boolean;
  status: "decoded" | "partial" | "opaque";
}

interface RawField {
  entityKey: string;
  fieldEntityId: U64;
  parentEntityKey: string;
  name: RawStringValue;
  type: { encoding: U64; displayName: string; entityKey: string | null; descriptor: string | null };
  flags: U64;
  external: boolean;
  value: null | {
    bitWidth: 8 | 16 | 32 | 64;
    valueBitsHex: string;
    unsignedValue: U64;
    signedValue?: string;
    numberText?: string;
    referenceEntityKey?: string | null;
  };
}
```

动态 ABC 的 module 使用其真实 module descriptor record 作为原始实体：当且仅当 record 同时包含 `moduleRecordIdx` 和 `scopeNames` 字段时，将该 record 分类为 `module`，并以该 record 的 `File::EntityId` 生成 module EntityKey。不得从文件名生成虚拟 module ID。其 field 和顶层 function 的 `parentEntityKey` 指向这个 module。

字符串、类型、操作数和字面量都保留“原始编码事实”和“解析结果”；解析结果不能覆盖原值：

```typescript
interface RawStringValue {
  encoding: "mutf8" | "utf8" | "utf16le" | "bytes";
  bytesBase64: string;
  displayText: string;       // 仅显示；允许替换不可显示字符
  decodeStatus: "exact" | "lossy" | "failed";
}

interface RawString {
  entityKey: string;
  rawEntityId: U64;
  value: RawStringValue;
}

interface RawTypeRef {
  descriptor: RawStringValue;
  entityKey: string | null;
}

interface RawOperand {
  index: number;
  kind: "register" | "signed-immediate" | "unsigned-immediate" | "entity-id" | "relative-pc" | "unknown";
  bitWidth: number;
  encodedBitsHex: string;
  signedDecimal?: string;
  unsignedDecimal?: U64;
  register?: number;
  targetPc?: U64;
  entityKey?: string | null;
}

interface RawLiteralArray {
  entityKey: string;
  rawEntityId: U64;
  declaredComponentCount: number | null;
  values: Array<{
    index: number;
    tag: { value: number; name: string };
    bitWidth: 8 | 16 | 32 | 64;
    encodedBitsHex: string;
    unsignedValue: U64;
    signedValue?: string;
    numberText?: string; // 有限浮点数、nan、+infinity、-infinity 或 -0
    reference?: { kind: "method" | "string" | "literal-array"; entityKey: string | null };
  }>;
  status: "decoded" | "partial" | "opaque";
}
```

### 3.2 原始函数与指令

```typescript
interface RawFunction {
  entityKey: string;
  methodEntityId: U64;
  codeEntityId: U64 | null;
  signature: {
    argumentCount: number;
    virtualRegisterCount: number;
    returnType: RawTypeRef | null;
    parameterTypes: RawTypeRef[];
  };
  code: null | {
    fileOffset: U64;
    byteLength: U64;
    bytesBase64: string;
    decode: "complete" | "partial" | "failed";
    decodedByteLength: U64;
    remainingBytesBase64: string;
    instructions: RawInstruction[];
  };
  exceptionRegions: RawExceptionRegion[];
  debug: RawDebugInfo;
  diagnostics: SnapshotDiagnostic[];
}

interface RawInstruction {
  instructionKey: string;
  pc: U64;                  // 相对本函数 code bytes 起点
  fileOffset: U64;          // 原始 ABC 中的绝对字节位置
  size: U64;
  bytesBase64: string;
  opcode: { value: number; name: string; isa: string };
  operands: RawOperand[];   // 保留编码宽度、符号性、原值及解析后的引用
  controlFlow: "none" | "fallthrough" | "branch" | "conditional" | "switch" | "return" | "throw" | "unknown";
  targets: U64[];           // 目标 PC；不是指令数组下标
  mayThrow: boolean | null;
  semanticsStatus: "official" | "runtime-required";
  status: "decoded" | "unknown-opcode" | "invalid-operands";
}
```

完整 opcode 语义目录不在每条指令中重复嵌入；快照通过 producer 的 `isaHash` 绑定有效目录。指令只固化本次解释所需的 mnemonic、controlFlow、mayThrow 和 semanticsStatus，操作数只保存编码事实、引用和来源。

遇到未知 opcode 或无法确认长度时，必须在最后一个可靠边界停止：`decode=partial`，保存剩余原始字节并产生诊断。禁止扫描字节猜测下一条指令边界。

### 3.3 异常和调试信息

```typescript
interface RawExceptionRegion {
  regionId: string;
  tryStartPc: U64;
  tryEndPcExclusive: U64;
  handlers: Array<{
    order: number;
    handlerStartPc: U64;
    handlerEndPcExclusive: U64 | null;
    catchTypeEntityKey: string | null; // null 表示 catch-all
  }>;
}

interface RawDebugInfo {
  status: "present" | "absent" | "partial" | "failed";
  entityId: U64 | null;       // DebugInfo item 的 File::EntityId
  lineStart: number | null;
  sourceFile: RawDebugStringRef | null;
  sourceCode: RawDebugStringRef | null;
  positions: Array<{
    pc: U64;
    line: number;             // 允许 -1，表示编译器生成、没有用户源码行
    column: number | null;
    sourceFileEntityId: U64 | null;
  }>;
  localVariables: Array<{
    register: number;
    startPc: U64;
    endPcExclusive: U64;
    name: RawDebugStringRef;
    type: RawDebugStringRef;
    typeSignature: RawDebugStringRef | null;
  }>;
}

interface RawDebugStringRef {
  entityId: U64;
  entityKey: string;
  displayText: string;       // 便于查看；原始 MUTF-8 字节位于顶层 strings 表
}
```

位置表按行号程序产生顺序保存，允许同一 PC 出现多个状态点。指令的显示位置取不大于该指令 PC 的最后一个状态点，并标记 `evidence: "debug-position"`。异常表的保护区和 handler 顺序属于原始事实。调试行列只作为另一类定位证据，不能替代 PC，也不能用于制造 EntityKey。

## 4. `graph-snapshot.json`

### 4.1 顶层与函数绑定

```typescript
interface GraphSnapshotV1 {
  schemaVersion: 1;
  kind: "graph-snapshot";
  snapshotId: string;
  artifact: { artifactId: string; size: U64; abcVersion: number[] };
  rawSnapshotId: string;
  producer: {
    profileId: string;
    graphWorkerBuildId: string;
    abckitApiVersion: number;
    manifestHash: string;
  };
  status: SnapshotStatus;
  functions: ImportedFunction[];
  diagnostics: SnapshotDiagnostic[];
  coverage: GraphCoverage;
}

interface ImportedFunction {
  functionGraphKey: string;
  moduleName: string;
  name: string;
  backendRawName: string; // 锁定后端 side table 的完整 pandasm 标识
  role: "top-level" | "anonymous" | "namespace" | "method" | "nested";
  target: string;
  binding: {
    rawFunctionEntityKey: string | null;
    rawMethodEntityId: U64 | null;
    status: "bound" | "unbound" | "ambiguous";
    evidence: "pinned-backend-side-table" | "none";
    candidateEntityKeys: string[];
    reason: string;
  };
  graphStatus: "decoded" | "partial" | "failed";
  isa: "dynamic" | "static" | "unsupported" | "unknown";
  entryBlockId: string | null;
  endBlockId: string | null;
  parameterNodeIds: string[];
  blocks: GraphBlock[];
  edges: GraphEdge[];
  nodes: GraphNode[];
  origins: NodeOriginBinding[];
  validation: GraphValidation;
  diagnostics: SnapshotDiagnostic[];
}
```

重复名字、匿名函数和嵌套函数不能通过公开显示名或遍历位置绑定。当前锁定 profile 从后端对象取得完整 pandasm 标识，并用 `moduleName + "." + rawMethod.name` 建立 side table；仅有一个精确候选时才允许 `bound`。没有该证据时必须是 `unbound` 或 `ambiguous`。

### 4.2 基本块、边和节点

```typescript
interface GraphBlock {
  blockId: string;
  abckitId: number;
  rpoIndex: number;
  instructionNodeIds: string[];
  immediateDominatorBlockId: string | null;
  flags: {
    start: boolean;
    end: boolean;
    loopHead: boolean;
    loopPreheader: boolean;
    tryBegin: boolean;
    tryBody: boolean;
    tryEnd: boolean;
    catchBegin: boolean;
    catchBody: boolean;
  };
}

interface GraphEdge {
  edgeId: string;
  fromBlockId: string;
  toBlockId: string;
  successorIndex: number;
  kind: "fallthrough" | "true" | "false" | "switch-case" | "exception" | "resume" | "unknown";
  evidence: "abckit-true-branch" | "abckit-false-branch" | "abckit-successor" | "raw-exception-table" | "derived";
}

interface GraphNode {
  nodeId: string;
  abckitId: number;
  blockId: string;
  orderInBlock: number;
  isa: "dynamic" | "static";
  opcode: { value: number; name: string };
  conditionCode: 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 | null;
  type: GraphType | null;
  inputs: Array<{ index: number; nodeId: string }>;
  users: Array<{ nodeId: string; inputIndex: number }>;
  immediates: Array<{ index: number; bitWidth: number | null; unsignedDecimal: U64 }>;
  payloads: Array<GraphPayload>; // 字符串、literal array、function/type/entity 引用等
  phiInputs: Array<{
    inputIndex: number;
    inputNodeKey: string;
    kind: "predecessor-edge" | "throwable";
    predecessorBlockKey: string | null;
    edgeKey: string | null;
    throwableNodeKey: string | null;
    status: "bound" | "partial";
    evidence: "pinned-backend-phi-slot" | "pinned-backend-throwable";
    reason: string;
  }>;
}

interface GraphType {
  id: number;
  name: string;
  referencedEntityKey: string | null;
}

type GraphPayload =
  | { kind: "string"; rawEntityKey: string | null; displayText: string; evidence: PayloadEvidence }
  | { kind: "literal-array"; rawEntityKey: string | null; evidence: PayloadEvidence }
  | { kind: "function"; rawEntityKey: string | null; backendRawName: string; evidence: PayloadEvidence }
  | { kind: "class"; rawEntityKey: string | null; displayName: string | null; evidence: PayloadEvidence | "raw-origin" }
  | { kind: "constant-bits"; typeId: number; bitsHex: string; evidence: "abckit-getter" };

type PayloadEvidence = "abckit-getter+raw-origin" | "abckit-getter";
```

动态 `IF` 的 `conditionCode` 直接来自公共 `iGetConditionCode`，对应锁定 SDK 的
`CC_EQ/NE/LT/LE/GT/GE/B/BE/A/AE/TST_EQ/TST_NE`（数值 1–12）。动态 `IF` 必须有值，
其余节点必须为 `null`。该字段与 true/false successor 一起决定实际分支方向；不能只把第一个输入当成
JavaScript truthy 值，也不能根据已知样本源码反推条件。

边独立存储。锁定后端的普通 Phi 输入直接保存 predecessor slot；bridge 导出该 slot 后，通过目标块的 predecessor 数组解析来源块，并且仅当来源块到目标块存在唯一 CFG edge 时绑定 `EdgeKey`。CatchPhi 的 throwable instruction 单独绑定 NodeKey，不能当成普通前驱边。异常 CFG 边只有结合原始异常表或明确 API 证据后才能标为 `exception`。

### 4.3 来源关系

```typescript
interface NodeOriginBinding {
  nodeId: string;
  precision: "instruction-exact" | "region" | "function" | "unknown";
  rawInstructionKeys: string[];
  rawPcRanges: Array<{ startPc: U64; endPcExclusive: U64 }>;
  transform: "lowered" | "expanded" | "synthetic" | "unknown";
  evidence: "pinned-backend-pc" | "function-binding" | "none";
  reason: string;
}
```

当前锁定 profile 从私有 `ark::compiler::Inst::GetPc()` 读取 IR builder 保存的函数内字节码 PC。只有函数已经精确绑定、PC 等于某条已解码 raw instruction 的起点且节点不是已知合成节点时，才升级为 `instruction-exact`。一个普通节点对应该 PC 时记为 `lowered`，多个时记为 `expanded`。Phi、Parameter、Constant 等合成节点即使带 PC 也最多是 `region`；无 PC 时保留 `function`。不得根据 opcode 顺序或指令数量推断 PC。

### 4.4 大文件的 manifest + per-function shards

单体 JSON 只适合 fixture 和小型 ABC。正式分析大文件时，Raw 与 Graph 分别写成独立的 shard set；任一进程都不得把全量函数正文拼成一个字符串。目录布局固定如下：

```text
<raw-root>/
├── manifest.json
├── native-manifest.json
├── strings.json
├── literal-arrays.json
└── functions/<entity-id / 1000000, 3 位补零>/<method-entity-id>.json

<graph-root>/
├── manifest.json
├── native-manifest.json
└── functions/<ordinal / 1000, 3 位补零>/<ordinal, 9 位补零>.json
```

`native-manifest.json` 是原生 worker 写出的临时交接清单；只有 Node 校验层逐文件完成路径约束、schema、不变量、字节数和 SHA-256 校验后，才写正式 `manifest.json`。消费方必须以正式 manifest 存在且 `status.execution="completed"` 作为完整 shard set 的提交标志；没有正式 manifest 的目录只是可清理或后续恢复的中间产物。

Raw 正式 manifest 保存 artifact/producer 身份、class 与 field/function 数量、共享字符串和 literal-array 文件描述符，以及每个函数的 `EntityKey`、相对路径、字节数、SHA-256、解码状态和覆盖率。函数路径来自原始 method entity ID，不得使用函数名。Graph 正式 manifest 保存 `rawSnapshotId`、每个函数的 `FunctionGraphKey`、raw 绑定状态、相对路径、SHA-256、图状态和 block/edge/node 数量。Graph producer build ID 同时绑定 worker 可执行文件与其实际加载的 `libabckit.so`；只哈希可执行文件不足以区分动态运行库补丁。

每个 shard 都是一个独立、不可变的 JSON 文档。相对路径必须经过根目录 containment 检查，文件必须是普通文件且不能是符号链接。函数 shard 的 hash 与正式 manifest 一起参与 `snapshotId` 的规范 JSON 哈希；因此修改、替换、遗漏或跨分析混用任一 shard 都能被检测。manifest 数组按稳定身份排序，物理写入顺序不作为身份。

Raw worker 先顺序读取 ABC，并把函数规范 JSON 直接追加到按 EntityId 分桶的连续文件；native manifest 保存每个函数的路径、偏移和长度。Node 端以有界并发随机读取对应范围，增量校验指令 PC、opcode 目录、长度与 code byte accounting，不得先创建逐函数文件再二次重打包。Graph worker在同一次 AbcKit 文件会话中逐函数建图、复制并立即落盘；启用 AbcKit 的可复用发射缓存，由其内存阈值回收已序列化图。Node 端有界并发验证每个图 shard，并以 `moduleName + backendRawName` 对 Raw manifest 做唯一候选绑定。未绑定或多候选必须保留为 `unbound`/`ambiguous`，不能按遍历 ordinal 猜测。

正式 shard set v1 支持增量校验和按需装载，但尚不把中断目录声明为可恢复结果。后续断点续作必须增加 attempt 身份、worker build/profile 校验和已完成 shard 复验，不能仅凭文件存在跳过函数。

## 5. 状态、诊断和覆盖率

```typescript
interface SnapshotStatus {
  execution: "completed" | "failed" | "cancelled" | "timed-out";
  result: "complete" | "partial" | "failed";
}

interface SnapshotDiagnostic {
  code: string;
  severity: "info" | "warning" | "error";
  stage: "open" | "enumerate" | "decode" | "bind" | "graph" | "validate" | "close";
  entityKey: string | null;
  pc: U64 | null;
  message: string;
}

interface RawCoverage {
  scope: "declared-containers-and-reachable-entity-closure";
  declaredEntities: number;
  enumeratedEntities: number;
  declaredClasses: number;
  enumeratedClasses: number;
  declaredFields: number;
  enumeratedFields: number;
  declaredFunctions: number;
  enumeratedFunctions: number;
  referencedStrings: number;
  decodedStrings: number;
  referencedLiteralArrays: number;
  decodedLiteralArrays: number;
  functionsWithBody: number;
  functionsDecodedComplete: number;
  functionsDecodedPartial: number;
  functionsDecodedFailed: number;
  decodedCodeBytes: U64;
  totalCodeBytes: U64;
  enumerationComplete: boolean;
}

interface GraphCoverage {
  declaredFunctions: number;
  enumeratedFunctions: number;
  boundFunctions: number;
  ambiguousFunctions: number;
  unboundFunctions: number;
  decodedFunctions: number;
  partialFunctions: number;
  failedFunctions: number;
  blocks: number;
  edges: number;
  nodes: number;
  typedNodes: number;
  nodesWithUsers: number;
  nodesWithInstructionOrigin: number;
  nodesWithPayload: number;
  nodesWithBoundEntityPayload: number;
  constantNodesWithBits: number;
  phiNodes: number;
  phiInputs: number;
  boundPhiInputs: number;
  complete: boolean;
}
```

动态 ABC 没有可直接使用的“全文件所有字符串”总数，因此 Raw v1 的完整性范围固定为“header 声明的 class、class 声明的 field/method，以及从这些实体递归发现的 string/literal-array 引用闭包”。`declaredEntities` 是该闭包去重后的分母，`scope` 必须随快照输出，不能把它解释为对文件中不可达字节对象的穷举。声明数量、引用闭包、代码解码和 debug 状态全部闭合时才允许 `enumerationComplete=true`。单函数建图失败不应丢弃其他函数，但顶层 snapshot 必须为 `partial`。

## 6. 必须执行的校验

Raw snapshot：

1. `artifactId` 与原件字节一致，所有 `fileOffset + size` 不越界。
2. 同一函数指令 PC 严格递增、无重叠，完整解码时大小之和等于 code size。
3. 分支目标、异常区间和调试 PC 均位于合法函数边界；允许指向 code end 的字段需单独规定。
4. `InstructionKey`、`EntityKey` 唯一且能按定义重算。
5. catch handler 保留文件顺序，不能排序后丢失优先级。

Graph snapshot：

1. block/node/edge ID 唯一，所有引用存在；每个 node 恰好属于一个 block。
2. RPO 块集合与枚举块集合一致，start/end block 唯一。
3. 每条 successor 都有 edge；block 的前驱与 edge 反向索引一致。
4. 每个 input 同时出现在定义节点的 users 中，index 一致。
5. 普通 phi 的输入数量与可证明的入边关系一致；无法证明时明确降级。
6. `exact` 函数绑定必须存在对应 raw entity；`instruction-exact` origin 必须引用存在的 raw instruction。
7. 动态 `IF` 必须保存 1–12 的官方 condition code，其他节点不得携带该值。
8. AbcKit graph 销毁后重新载入 snapshot，以上校验仍通过。

## 7. 当前实现状态与剩余差距

Raw Snapshot 已提供实体引用闭包、原始字符串、literal array、field/module、代码字节、InstructionKey、PC、异常表、debug、稳定身份、覆盖率和规范 JSON。Graph Snapshot 已提供 producer/snapshot 身份、稳定函数/块/节点/边 key、节点 type/users、立即数位宽、动态 IF condition code、图不变量、部分图状态，以及由锁定后端完整 pandasm 标识和 bytecode PC 建立的 Raw function/原始指令来源绑定。string/function/literal-array payload 使用 AbcKit getter 与 raw instruction operand 联合绑定，整数和浮点常量保存精确位模式。

普通 Phi 输入已通过锁定后端 predecessor slot 绑定唯一 EdgeKey，CatchPhi 则保留 throwable NodeKey。实体 payload 在没有 exact raw origin 或唯一匹配 operand 时保持 `partial`。不能用 opcode 顺序、数量或公开名称猜测。`try-catch` fixture 还暴露出 AbcKit RPO 少于声明块数，当前按有效的部分图保留并将 snapshot 标成 `partial`；异常 CFG edge 的补全仍需结合 raw exception region。

## 8. P0 验收产物布局

```text
artifacts/p0/snapshots/<fixture-id>/
├── input.json                    输入 hash、编译命令、profile、host
├── raw-snapshot.json             原始事实
├── graph-snapshot.json           AbcKit 图副本与 binding/origin
├── raw-disassembly.txt           便于人工审阅，不作为内部事实源
├── graph.txt                     便于人工审阅
└── validation.json               schema、不变量、官方工具对照结果
```

每个特征 fixture 至少比较 debug/release 或优化开关之一。Snapshot 相同只能证明输出稳定，不能单独证明语义正确；必须同时检查原始字节覆盖率、实体分母、图不变量和针对特征的预期事实。

`U64` 在以上 TypeScript 伪类型中表示仅含十进制数字的字符串。
