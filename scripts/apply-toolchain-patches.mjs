import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

const workspace = resolve(new URL("../", import.meta.url).pathname);
const sourceRoot = join(workspace, "artifacts", "toolchains", "openharmony-7.0-release-p0", "src");

const patches = [
  {
    id: "index-method-offsets-by-name",
    path: join(
      sourceRoot,
      "arkcompiler",
      "runtime_core",
      "libabckit",
      "src",
      "ir_impl.h",
    ),
    before: [
      "          strings(std::move(stringsArg)),",
      "          literalarrays(std::move(literalarraysArg))",
      "    {",
      "    }",
    ].join("\n"),
    after: [
      "          strings(std::move(stringsArg)),",
      "          literalarrays(std::move(literalarraysArg)),",
      "          methodOffsets(BuildMethodOffsets(methods))",
      "    {",
      "    }",
      "",
      "    static std::unordered_map<std::string, uint32_t> BuildMethodOffsets(",
      "        const std::unordered_map<uint32_t, std::string> &source)",
      "    {",
      "        std::unordered_map<std::string, uint32_t> result;",
      "        result.reserve(source.size());",
      "        for (const auto &[offset, name] : source) {",
      "            result.emplace(name, offset);",
      "        }",
      "        return result;",
      "    }",
    ].join("\n"),
  },
  {
    id: "use-indexed-dynamic-method-offset",
    path: join(
      sourceRoot,
      "arkcompiler",
      "runtime_core",
      "libabckit",
      "src",
      "ir_impl.h",
    ),
    before: "    std::unordered_map<uint32_t, std::string> literalarrays;",
    after: [
      "    std::unordered_map<uint32_t, std::string> literalarrays;",
      "    std::unordered_map<std::string, uint32_t> methodOffsets;",
    ].join("\n"),
  },
  {
    id: "lookup-dynamic-method-offset-by-name",
    path: join(
      sourceRoot,
      "arkcompiler",
      "runtime_core",
      "libabckit",
      "src",
      "adapter_dynamic",
      "metadata_inspect_dynamic.cpp",
    ),
    before: [
      "    uint32_t functionOffset = 0;",
      "    for (auto &[id, s] : irInterface->methods) {",
      "        if (s == func->name) {",
      "            functionOffset = id;",
      "        }",
      "    }",
    ].join("\n"),
    after: [
      "    uint32_t functionOffset = 0;",
      "    const auto methodOffset = irInterface->methodOffsets.find(func->name);",
      "    if (methodOffset != irInterface->methodOffsets.end()) {",
      "        functionOffset = methodOffset->second;",
      "    }",
    ].join("\n"),
  },
  {
    id: "use-arkts-impl-for-namespace-name",
    path: join(
      sourceRoot,
      "arkcompiler",
      "runtime_core",
      "libabckit",
      "src",
      "adapter_dynamic",
      "abckit_dynamic.cpp",
    ),
    before: [
      "        auto &nName = GetDynFunction(n->GetArkTSImpl()->f.get())->name;",
      "        panda::pandasm::Function *func = n->GetArkTSImpl()->f->GetArkTSImpl()->GetDynamicImpl();",
    ].join("\n"),
    after: [
      "        panda::pandasm::Function *func = n->GetArkTSImpl()->f->GetArkTSImpl()->GetDynamicImpl();",
      "        auto &nName = func->name;",
    ].join("\n"),
  },
  {
    id: "mark-disabled-dynamic-hierarchy-dump-unused",
    path: join(
      sourceRoot,
      "arkcompiler",
      "runtime_core",
      "libabckit",
      "src",
      "adapter_dynamic",
      "abckit_dynamic.cpp",
    ),
    before: "void DumpHierarchy(AbckitFile *file)",
    after: "[[maybe_unused]] void DumpHierarchy(AbckitFile *file)",
  },
  {
    id: "disable-unsafe-dynamic-hierarchy-dump",
    path: join(
      sourceRoot,
      "arkcompiler",
      "runtime_core",
      "libabckit",
      "src",
      "adapter_dynamic",
      "abckit_dynamic.cpp",
    ),
    before: "    LIBABCKIT_LOG_DUMP(DumpHierarchy(file), DEBUG);",
    after: [
      "    // The debug hierarchy walker assumes every wrapper contains the expected dynamic variant.",
      "    // Real merged ABC files can contain mixed wrapper shapes, so opening a valid file must not",
      "    // depend on this diagnostic-only traversal.",
      "    // ArkReverse toolchain patch: disable-unsafe-dynamic-hierarchy-dump",
    ].join("\n"),
  },
];

for (const patch of patches) {
  const source = await readFile(patch.path, "utf8");
  if (source.includes(patch.after)) {
    process.stdout.write(`Toolchain patch already applied: ${patch.id}\\n`);
    continue;
  }
  if (!source.includes(patch.before)) {
    throw new Error(`Cannot apply toolchain patch ${patch.id}: expected source text was not found`);
  }
  await writeFile(patch.path, source.replace(patch.before, patch.after));
  process.stdout.write(`Applied toolchain patch: ${patch.id}\\n`);
}
