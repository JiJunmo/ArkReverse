#include <libabckit/c/abckit.h>
#include <libabckit/c/ir_core.h>
#include <libabckit/c/isa/isa_dynamic.h>
#include <libabckit/c/isa/isa_static.h>
#include <libabckit/c/metadata_core.h>

#include "backend_bridge.h"

#include <cstdint>
#include <cstring>
#include <algorithm>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <iomanip>
#include <limits>
#include <map>
#include <sstream>
#include <string>
#include <string_view>
#include <type_traits>
#include <unordered_set>
#include <utility>
#include <vector>

namespace {

#include "abckit_opcode_names.inc"

struct InstructionSnapshot final {
    std::uint32_t id {};
    std::int32_t opcode {};
    std::string opcodeName;
    bool hasConditionCode {};
    std::int32_t conditionCode {};
    std::int32_t typeId {-1};
    std::int64_t bytecodePc {-1};
    std::vector<std::uint32_t> inputs;
    std::vector<BackendPhiInput> phiInputs;
    std::vector<std::uint32_t> users;
    std::vector<std::uint64_t> immediates;
    std::vector<std::uint32_t> immediateBitWidths;
    bool hasStringPayload {};
    std::string stringPayload;
    bool hasFunctionPayload {};
    std::string functionPayloadRawName;
    bool hasLiteralArrayPayload {};
    bool hasClassPayload {};
    std::string classPayloadName;
    bool hasConstantPayload {};
    std::string constantBitsHex;
};

struct BlockSnapshot final {
    std::uint32_t id {};
    std::uint32_t rpoIndex {};
    std::int64_t immediateDominatorId {-1};
    std::uint32_t declaredInstructionCount {};
    bool conditionalBranchOrderVerified {};
    std::vector<std::uint32_t> predecessors;
    std::vector<std::uint32_t> successors;
    struct Flags final {
        bool start {};
        bool end {};
        bool loopHead {};
        bool loopPreheader {};
        bool tryBegin {};
        bool tryBody {};
        bool tryEnd {};
        bool catchBegin {};
        bool catchBody {};
    } flags;
    std::vector<InstructionSnapshot> instructions;
};

struct EdgeSnapshot final {
    std::uint32_t from {};
    std::uint32_t to {};
    std::uint32_t successorIndex {};
    std::string kind;
    std::string evidence;
};

struct GraphValidation final {
    std::string status {"not-run"};
    std::vector<std::string> errors;
};

struct FunctionSnapshot final {
    std::string name;
    std::string backendRawName;
    std::string role;
    std::string scope;
    std::string graphStatus;
    std::string isa;
    std::int32_t status {};
    std::uint32_t declaredBlockCount {};
    std::int64_t entryBlockId {-1};
    std::int64_t endBlockId {-1};
    std::vector<std::uint32_t> parameterIds;
    std::vector<BlockSnapshot> blocks;
    std::vector<EdgeSnapshot> edges;
    GraphValidation validation;
};

struct ClassSnapshot final {
    std::string name;
    std::string scope;
    std::vector<FunctionSnapshot> methods;
};

struct ImportSnapshot final {
    std::uint32_t descriptorIndex {};
    std::string kind;
    std::uint32_t recordIndex {};
    std::string name;
    std::string alias;
    std::string importedModuleName;
    bool importedModuleExternal {};
};

struct ExportSnapshot final {
    std::uint32_t descriptorIndex {};
    std::string kind;
    std::uint32_t recordIndex {};
    std::string name;
    std::string alias;
    std::string exportedModuleName;
    bool exportedModuleExternal {};
};

struct ModuleSnapshot final {
    std::string name;
    std::string target;
    std::int32_t targetId {};
    bool external {};
    std::vector<ImportSnapshot> imports;
    std::vector<ExportSnapshot> exports;
    std::vector<ClassSnapshot> classes;
    std::vector<FunctionSnapshot> functions;
};

struct Diagnostic final {
    std::string code;
    std::string context;
    std::int32_t status {};
    std::string message;
};

struct Analysis final {
    std::string path;
    std::vector<std::uint8_t> version;
    std::vector<ModuleSnapshot> modules;
    std::vector<Diagnostic> diagnostics;
};

struct GraphShardDescriptor final {
    std::string path;
    std::string moduleName;
    std::string name;
    std::string backendRawName;
    std::string role;
    std::string scope;
};

void WriteFunction(std::ostream &output, const FunctionSnapshot &function);

template <typename T>
std::string BitsHex(T value)
{
    using Unsigned = std::make_unsigned_t<T>;
    std::ostringstream stream;
    stream << std::hex << std::setfill('0') << std::setw(static_cast<int>(sizeof(T) * 2U))
           << static_cast<Unsigned>(value);
    return stream.str();
}

std::string DoubleBitsHex(double value)
{
    std::uint64_t bits {};
    static_assert(sizeof(bits) == sizeof(value));
    std::memcpy(&bits, &value, sizeof(bits));
    return BitsHex(bits);
}

class Analyzer final {
public:
    Analyzer(const AbckitApi *api, const AbckitInspectApi *inspect, const AbckitGraphApi *graph,
             const AbckitIsaApiDynamic *dynamicIsa, const AbckitIsaApiStatic *staticIsa,
             const std::filesystem::path *shardRoot = nullptr)
        : api_(api), inspect_(inspect), graph_(graph), dynamicIsa_(dynamicIsa), staticIsa_(staticIsa),
          shardRoot_(shardRoot)
    {
    }

    const std::vector<GraphShardDescriptor> &GetFunctionShards() const
    {
        return functionShards_;
    }

    bool Analyze(AbckitFile *file, Analysis &analysis)
    {
        auto *version = inspect_->fileGetVersion(file);
        if (Check("FILE_VERSION", analysis.path, analysis.diagnostics) && version != nullptr) {
            analysis.version.assign(version, version + ABCKIT_VERSION_SIZE);
        }
        ModuleContext context {this, &analysis};
        const bool completed = inspect_->fileEnumerateModules(file, &context, VisitModule);
        if (!completed || !Check("MODULE_ENUMERATION", analysis.path, analysis.diagnostics)) {
            return false;
        }
        return !context.callbackFailed;
    }

private:
    struct ModuleContext final {
        Analyzer *self;
        Analysis *analysis;
        bool callbackFailed {};
    };

    struct ClassContext final {
        Analyzer *self;
        ModuleSnapshot *module;
        std::string scope;
        std::vector<Diagnostic> *diagnostics;
        bool callbackFailed {};
    };

    struct FunctionContext final {
        Analyzer *self;
        ModuleSnapshot *module;
        std::vector<FunctionSnapshot> *functions;
        std::string role;
        std::string scope;
        std::vector<Diagnostic> *diagnostics;
        bool callbackFailed {};
    };

    struct NamespaceContext final {
        Analyzer *self;
        ModuleSnapshot *module;
        std::string parentScope;
        std::vector<Diagnostic> *diagnostics;
        bool callbackFailed {};
    };

    struct ImportContext final {
        Analyzer *self;
        ModuleSnapshot *module;
        std::vector<Diagnostic> *diagnostics;
        bool callbackFailed {};
    };

    struct ExportContext final {
        Analyzer *self;
        ModuleSnapshot *module;
        std::vector<Diagnostic> *diagnostics;
        bool callbackFailed {};
    };

    struct BlockContext final {
        Analyzer *self;
        FunctionSnapshot *function;
        AbckitIsaType isa;
        std::vector<Diagnostic> *diagnostics;
        std::string functionName;
        std::vector<AbckitBasicBlock *> visitedBlocks;
        bool optionalMetadataPartial {};
        bool callbackFailed {};
    };

    struct UserContext final {
        Analyzer *self;
        std::vector<std::uint32_t> *users;
        std::vector<Diagnostic> *diagnostics;
        std::string functionName;
        bool callbackFailed {};
    };

    static bool VisitModule(AbckitCoreModule *module, void *opaque)
    {
        auto &context = *static_cast<ModuleContext *>(opaque);
        try {
            return context.self->ProcessModule(module, *context.analysis);
        } catch (const std::exception &error) {
            context.analysis->diagnostics.push_back(
                {"CALLBACK_EXCEPTION", context.analysis->path, ABCKIT_STATUS_INTERNAL_ERROR, error.what()});
            context.callbackFailed = true;
            return false;
        }
    }

    static bool VisitClass(AbckitCoreClass *klass, void *opaque)
    {
        auto &context = *static_cast<ClassContext *>(opaque);
        try {
            return context.self->ProcessClass(klass, *context.module, context.scope, *context.diagnostics);
        } catch (const std::exception &error) {
            context.diagnostics->push_back(
                {"CALLBACK_EXCEPTION", context.scope, ABCKIT_STATUS_INTERNAL_ERROR, error.what()});
            context.callbackFailed = true;
            return false;
        }
    }

    static bool VisitFunction(AbckitCoreFunction *function, void *opaque)
    {
        auto &context = *static_cast<FunctionContext *>(opaque);
        try {
            return context.self->ProcessFunction(function, context.role, context.scope, *context.module,
                                                 *context.functions, *context.diagnostics);
        } catch (const std::exception &error) {
            context.diagnostics->push_back(
                {"CALLBACK_EXCEPTION", context.scope, ABCKIT_STATUS_INTERNAL_ERROR, error.what()});
            context.callbackFailed = true;
            return false;
        }
    }

    static bool VisitNamespace(AbckitCoreNamespace *namespaceValue, void *opaque)
    {
        auto &context = *static_cast<NamespaceContext *>(opaque);
        try {
            return context.self->ProcessNamespace(namespaceValue, *context.module, context.parentScope,
                                                  *context.diagnostics);
        } catch (const std::exception &error) {
            context.diagnostics->push_back(
                {"CALLBACK_EXCEPTION", context.parentScope, ABCKIT_STATUS_INTERNAL_ERROR, error.what()});
            context.callbackFailed = true;
            return false;
        }
    }

    static bool VisitImport(AbckitCoreImportDescriptor *descriptor, void *opaque)
    {
        auto &context = *static_cast<ImportContext *>(opaque);
        try {
            return context.self->ProcessImport(descriptor, *context.module, *context.diagnostics);
        } catch (const std::exception &error) {
            context.diagnostics->push_back(
                {"CALLBACK_EXCEPTION", context.module->name, ABCKIT_STATUS_INTERNAL_ERROR, error.what()});
            context.callbackFailed = true;
            return false;
        }
    }

    static bool VisitExport(AbckitCoreExportDescriptor *descriptor, void *opaque)
    {
        auto &context = *static_cast<ExportContext *>(opaque);
        try {
            return context.self->ProcessExport(descriptor, *context.module, *context.diagnostics);
        } catch (const std::exception &error) {
            context.diagnostics->push_back(
                {"CALLBACK_EXCEPTION", context.module->name, ABCKIT_STATUS_INTERNAL_ERROR, error.what()});
            context.callbackFailed = true;
            return false;
        }
    }

    static bool VisitBlock(AbckitBasicBlock *block, void *opaque)
    {
        auto &context = *static_cast<BlockContext *>(opaque);
        try {
            const bool copied = context.self->ProcessBlock(block, context);
            if (copied) context.visitedBlocks.push_back(block);
            return copied;
        } catch (const std::exception &error) {
            context.diagnostics->push_back(
                {"CALLBACK_EXCEPTION", context.functionName, ABCKIT_STATUS_INTERNAL_ERROR, error.what()});
            context.callbackFailed = true;
            return false;
        }
    }

    static bool VisitUser(AbckitInst *user, void *opaque)
    {
        auto &context = *static_cast<UserContext *>(opaque);
        if (user == nullptr) {
            context.diagnostics->push_back({"INSTRUCTION_USER_NULL", context.functionName,
                                            ABCKIT_STATUS_INTERNAL_ERROR,
                                            "AbcKit returned a null instruction user."});
            context.callbackFailed = true;
            return false;
        }
        context.users->push_back(context.self->graph_->iGetId(user));
        if (!context.self->Check("INSTRUCTION_USER_ID", context.functionName, *context.diagnostics)) {
            context.callbackFailed = true;
            return false;
        }
        return true;
    }

    bool ProcessModule(AbckitCoreModule *module, Analysis &analysis)
    {
        ModuleSnapshot snapshot;
        snapshot.name = ReadString(inspect_->moduleGetName(module), "MODULE_NAME", analysis.path, analysis.diagnostics);
        snapshot.external = inspect_->moduleIsExternal(module);
        Check("MODULE_EXTERNAL", snapshot.name, analysis.diagnostics);
        const auto target = inspect_->moduleGetTarget(module);
        if (Check("MODULE_TARGET", snapshot.name, analysis.diagnostics)) {
            snapshot.targetId = static_cast<std::int32_t>(target);
            snapshot.target = TargetName(target);
        }

        analysis.modules.push_back(std::move(snapshot));
        auto &stored = analysis.modules.back();
        if (stored.external) return true;

        ImportContext imports {this, &stored, &analysis.diagnostics};
        inspect_->moduleEnumerateImports(module, &imports, VisitImport);
        const bool importsOk = Check("IMPORT_ENUMERATION", stored.name, analysis.diagnostics);

        ExportContext exports {this, &stored, &analysis.diagnostics};
        inspect_->moduleEnumerateExports(module, &exports, VisitExport);
        const bool exportsOk = Check("EXPORT_ENUMERATION", stored.name, analysis.diagnostics);

        ClassContext classContext {this, &stored, stored.name, &analysis.diagnostics};
        inspect_->moduleEnumerateClasses(module, &classContext, VisitClass);
        Check("CLASS_ENUMERATION", stored.name, analysis.diagnostics);

        FunctionContext topLevel {this, &stored, &stored.functions, "top-level", stored.name, &analysis.diagnostics};
        inspect_->moduleEnumerateTopLevelFunctions(module, &topLevel, VisitFunction);
        Check("TOP_LEVEL_FUNCTION_ENUMERATION", stored.name, analysis.diagnostics);

        FunctionContext anonymous {this, &stored, &stored.functions, "anonymous", stored.name, &analysis.diagnostics};
        inspect_->moduleEnumerateAnonymousFunctions(module, &anonymous, VisitFunction);
        Check("ANONYMOUS_FUNCTION_ENUMERATION", stored.name, analysis.diagnostics);

        NamespaceContext namespaces {this, &stored, stored.name, &analysis.diagnostics};
        inspect_->moduleEnumerateNamespaces(module, &namespaces, VisitNamespace);
        Check("NAMESPACE_ENUMERATION", stored.name, analysis.diagnostics);
        return importsOk && exportsOk &&
               !(imports.callbackFailed || exports.callbackFailed || classContext.callbackFailed ||
                 topLevel.callbackFailed || anonymous.callbackFailed || namespaces.callbackFailed);
    }

    bool ProcessImport(AbckitCoreImportDescriptor *descriptor, ModuleSnapshot &module,
                       std::vector<Diagnostic> &diagnostics)
    {
        const auto backend = ReadBackendDynamicImportInfo(descriptor);
        if (!backend.supported) {
            diagnostics.push_back({"IMPORT_LAYOUT_UNAVAILABLE", module.name, ABCKIT_STATUS_UNSUPPORTED,
                                   "The pinned backend cannot expose this import descriptor layout."});
            return false;
        }
        ImportSnapshot snapshot;
        snapshot.descriptorIndex = static_cast<std::uint32_t>(module.imports.size());
        snapshot.kind = backend.regular ? "regular" : "namespace";
        snapshot.recordIndex = backend.recordIndex;
        snapshot.name = ReadString(inspect_->importDescriptorGetName(descriptor), "IMPORT_NAME", module.name,
                                   diagnostics);
        snapshot.alias = ReadString(inspect_->importDescriptorGetAlias(descriptor), "IMPORT_ALIAS", module.name,
                                    diagnostics);
        auto *imported = inspect_->importDescriptorGetImportedModule(descriptor);
        if (!Check("IMPORTED_MODULE", module.name, diagnostics) || imported == nullptr) return false;
        snapshot.importedModuleName = ReadString(inspect_->moduleGetName(imported), "IMPORTED_MODULE_NAME",
                                                 module.name, diagnostics);
        snapshot.importedModuleExternal = inspect_->moduleIsExternal(imported);
        if (!Check("IMPORTED_MODULE_EXTERNAL", module.name, diagnostics)) return false;
        module.imports.push_back(std::move(snapshot));
        return true;
    }

    bool ProcessExport(AbckitCoreExportDescriptor *descriptor, ModuleSnapshot &module,
                       std::vector<Diagnostic> &diagnostics)
    {
        const auto backend = ReadBackendDynamicExportInfo(descriptor);
        if (!backend.supported) {
            diagnostics.push_back({"EXPORT_LAYOUT_UNAVAILABLE", module.name, ABCKIT_STATUS_UNSUPPORTED,
                                   "The pinned backend cannot expose this export descriptor layout."});
            return false;
        }
        ExportSnapshot snapshot;
        snapshot.descriptorIndex = static_cast<std::uint32_t>(module.exports.size());
        snapshot.kind = backend.kind;
        snapshot.recordIndex = backend.recordIndex;
        snapshot.name = ReadString(inspect_->exportDescriptorGetName(descriptor), "EXPORT_NAME", module.name,
                                   diagnostics);
        snapshot.alias = ReadString(inspect_->exportDescriptorGetAlias(descriptor), "EXPORT_ALIAS", module.name,
                                    diagnostics);
        auto *exported = inspect_->exportDescriptorGetExportedModule(descriptor);
        if (!Check("EXPORTED_MODULE", module.name, diagnostics) || exported == nullptr) return false;
        snapshot.exportedModuleName = ReadString(inspect_->moduleGetName(exported), "EXPORTED_MODULE_NAME",
                                                 module.name, diagnostics);
        snapshot.exportedModuleExternal = inspect_->moduleIsExternal(exported);
        if (!Check("EXPORTED_MODULE_EXTERNAL", module.name, diagnostics)) return false;
        module.exports.push_back(std::move(snapshot));
        return true;
    }

    bool ProcessNamespace(AbckitCoreNamespace *namespaceValue, ModuleSnapshot &module, const std::string &parentScope,
                          std::vector<Diagnostic> &diagnostics)
    {
        const auto name = ReadString(inspect_->namespaceGetName(namespaceValue), "NAMESPACE_NAME", parentScope,
                                     diagnostics);
        const auto scope = JoinScope(parentScope, name);
        ClassContext classes {this, &module, scope, &diagnostics};
        inspect_->namespaceEnumerateClasses(namespaceValue, &classes, VisitClass);
        Check("NAMESPACE_CLASS_ENUMERATION", scope, diagnostics);
        FunctionContext functions {this, &module, &module.functions, "namespace", scope, &diagnostics};
        inspect_->namespaceEnumerateTopLevelFunctions(namespaceValue, &functions, VisitFunction);
        Check("NAMESPACE_FUNCTION_ENUMERATION", scope, diagnostics);
        NamespaceContext namespaces {this, &module, scope, &diagnostics};
        inspect_->namespaceEnumerateNamespaces(namespaceValue, &namespaces, VisitNamespace);
        Check("NESTED_NAMESPACE_ENUMERATION", scope, diagnostics);
        return !(classes.callbackFailed || functions.callbackFailed || namespaces.callbackFailed);
    }

    bool ProcessClass(AbckitCoreClass *klass, ModuleSnapshot &module, const std::string &scope,
                      std::vector<Diagnostic> &diagnostics)
    {
        ClassSnapshot snapshot;
        snapshot.name = ReadString(inspect_->classGetName(klass), "CLASS_NAME", scope, diagnostics);
        snapshot.scope = scope;
        const auto className = snapshot.name;
        FunctionContext methods {this, &module, &snapshot.methods, "method", JoinScope(scope, className), &diagnostics};
        inspect_->classEnumerateMethods(klass, &methods, VisitFunction);
        Check("METHOD_ENUMERATION", JoinScope(scope, className), diagnostics);
        // Processing a method can discover nested classes and grow module.classes.
        // Keep this class local until its callbacks finish so vector growth cannot
        // invalidate the destination used by the callback.
        module.classes.push_back(std::move(snapshot));
        return !methods.callbackFailed;
    }

    bool ProcessFunction(AbckitCoreFunction *function, const std::string &role, const std::string &scope,
                         ModuleSnapshot &module, std::vector<FunctionSnapshot> &functions,
                         std::vector<Diagnostic> &diagnostics)
    {
        // AbcKit's module-level anonymous enumeration overlaps top-level and
        // nested enumeration. The same metadata object must produce one graph.
        if (!processedFunctions_.insert(function).second) return true;
        FunctionSnapshot snapshot;
        snapshot.name = ReadString(inspect_->functionGetName(function), "FUNCTION_NAME", scope, diagnostics);
        snapshot.backendRawName = ReadBackendRawFunctionName(function);
        snapshot.role = role;
        snapshot.scope = scope;
        PopulateGraph(function, snapshot, diagnostics);
        const auto nestedScope = JoinScope(scope, snapshot.name);
        if (shardRoot_ == nullptr) functions.push_back(std::move(snapshot));
        else WriteFunctionShard(snapshot, module.name);

        FunctionContext nestedFunctions {this, &module, &functions, "nested", nestedScope, &diagnostics};
        inspect_->functionEnumerateNestedFunctions(function, &nestedFunctions, VisitFunction);
        Check("NESTED_FUNCTION_ENUMERATION", nestedScope, diagnostics);
        ClassContext nestedClasses {this, &module, nestedScope, &diagnostics};
        inspect_->functionEnumerateNestedClasses(function, &nestedClasses, VisitClass);
        Check("NESTED_CLASS_ENUMERATION", nestedScope, diagnostics);
        return !(nestedFunctions.callbackFailed || nestedClasses.callbackFailed);
    }

    void WriteFunctionShard(const FunctionSnapshot &snapshot, const std::string &moduleName)
    {
        const auto ordinal = functionShards_.size();
        std::ostringstream bucket;
        bucket << std::setw(3) << std::setfill('0') << (ordinal / 1000U);
        std::ostringstream fileName;
        fileName << std::setw(9) << std::setfill('0') << ordinal << ".json";
        const auto relativePath = std::filesystem::path("functions") / bucket.str() / fileName.str();
        const auto absolutePath = *shardRoot_ / relativePath;
        std::filesystem::create_directories(absolutePath.parent_path());
        std::ofstream output(absolutePath, std::ios::binary | std::ios::trunc);
        if (!output) throw std::runtime_error("Unable to create graph shard: " + absolutePath.string());
        WriteFunction(output, snapshot);
        output << '\n';
        if (!output) throw std::runtime_error("Unable to write graph shard: " + absolutePath.string());
        functionShards_.push_back({relativePath.generic_string(), moduleName, snapshot.name,
                                   snapshot.backendRawName, snapshot.role, snapshot.scope});
    }

    void PopulateGraph(AbckitCoreFunction *function, FunctionSnapshot &snapshot, std::vector<Diagnostic> &diagnostics)
    {
        auto *graphValue = inspect_->createGraphFromFunction(function);
        const auto creationStatus = api_->getLastError();
        snapshot.status = static_cast<std::int32_t>(creationStatus);
        if (graphValue == nullptr || creationStatus != ABCKIT_STATUS_NO_ERROR) {
            snapshot.graphStatus = "failed";
            snapshot.isa = "unknown";
            diagnostics.push_back({"GRAPH_CREATE_FAILED", JoinScope(snapshot.scope, snapshot.name), snapshot.status,
                                   "AbcKit could not create a graph for this function."});
            return;
        }

        const auto isa = graph_->gGetIsa(graphValue);
        if (!Check("GRAPH_ISA", JoinScope(snapshot.scope, snapshot.name), diagnostics)) {
            snapshot.graphStatus = "failed";
            snapshot.isa = "unknown";
            api_->destroyGraph(graphValue);
            return;
        }
        snapshot.isa = IsaName(isa);
        bool metadataOk = true;
        snapshot.declaredBlockCount = graph_->gGetNumberOfBasicBlocks(graphValue);
        metadataOk &= Check("GRAPH_BLOCK_COUNT", JoinScope(snapshot.scope, snapshot.name), diagnostics);

        auto *entryBlock = graph_->gGetStartBasicBlock(graphValue);
        metadataOk &= Check("GRAPH_ENTRY_BLOCK", JoinScope(snapshot.scope, snapshot.name), diagnostics);
        if (entryBlock != nullptr) {
            snapshot.entryBlockId = graph_->bbGetId(entryBlock);
            metadataOk &= Check("GRAPH_ENTRY_BLOCK_ID", JoinScope(snapshot.scope, snapshot.name), diagnostics);
        }
        auto *endBlock = graph_->gGetEndBasicBlock(graphValue);
        metadataOk &= Check("GRAPH_END_BLOCK", JoinScope(snapshot.scope, snapshot.name), diagnostics);
        if (endBlock != nullptr) {
            snapshot.endBlockId = graph_->bbGetId(endBlock);
            metadataOk &= Check("GRAPH_END_BLOCK_ID", JoinScope(snapshot.scope, snapshot.name), diagnostics);
        }

        const auto parameterCount = graph_->gGetNumberOfParameters(graphValue);
        metadataOk &= Check("GRAPH_PARAMETER_COUNT", JoinScope(snapshot.scope, snapshot.name), diagnostics);
        snapshot.parameterIds.reserve(parameterCount);
        for (std::uint32_t index = 0; index < parameterCount; ++index) {
            auto *parameter = graph_->gGetParameter(graphValue, index);
            metadataOk &= Check("GRAPH_PARAMETER", JoinScope(snapshot.scope, snapshot.name), diagnostics);
            if (parameter == nullptr) {
                metadataOk = false;
                break;
            }
            snapshot.parameterIds.push_back(graph_->iGetId(parameter));
            metadataOk &= Check("GRAPH_PARAMETER_ID", JoinScope(snapshot.scope, snapshot.name), diagnostics);
        }

        BlockContext context {this, &snapshot, isa, &diagnostics, JoinScope(snapshot.scope, snapshot.name), {}, false,
                              false};
        const bool completed = graph_->gVisitBlocksRpo(graphValue, &context, VisitBlock);
        const bool enumerationOk = Check("BLOCK_ENUMERATION", context.functionName, diagnostics);
        const auto rpoBlockCount = snapshot.blocks.size();
        const bool closureOk = CompleteBlockClosure(entryBlock, endBlock, context);
        const bool rpoComplete = snapshot.blocks.size() == rpoBlockCount;
        if (!rpoComplete) {
            diagnostics.push_back({"GRAPH_RPO_INCOMPLETE", context.functionName, ABCKIT_STATUS_INTERNAL_ERROR,
                                   "AbcKit RPO omitted blocks referenced by the graph; the worker added their "
                                   "connected closure and kept this graph partial."});
        }
        FinalizeAndValidateGraph(snapshot, diagnostics, context.functionName);
        const bool graphOk = metadataOk && completed && enumerationOk && closureOk && rpoComplete &&
                             !context.optionalMetadataPartial && !context.callbackFailed &&
                             snapshot.validation.status == "valid";
        snapshot.graphStatus = graphOk ? "decoded" : "partial";
        api_->destroyGraph(graphValue);
        Check("GRAPH_DESTROY", context.functionName, diagnostics);
    }

    bool CompleteBlockClosure(AbckitBasicBlock *entryBlock, AbckitBasicBlock *endBlock, BlockContext &context)
    {
        std::unordered_set<std::uint32_t> copiedIds;
        std::unordered_set<std::uint32_t> expandedIds;
        for (const auto &block : context.function->blocks) copiedIds.insert(block.id);

        std::vector<AbckitBasicBlock *> queue = context.visitedBlocks;
        if (entryBlock != nullptr) queue.push_back(entryBlock);
        if (endBlock != nullptr) queue.push_back(endBlock);
        for (std::size_t queueIndex = 0; queueIndex < queue.size(); ++queueIndex) {
            auto *block = queue[queueIndex];
            if (block == nullptr) continue;
            const auto blockId = graph_->bbGetId(block);
            if (!Check("BLOCK_CLOSURE_ID", context.functionName, *context.diagnostics)) return false;
            if (!expandedIds.insert(blockId).second) continue;
            if (copiedIds.insert(blockId).second && !ProcessBlock(block, context)) return false;

            const auto predecessorCount = graph_->bbGetPredBlockCount(block);
            if (!Check("BLOCK_CLOSURE_PREDECESSOR_COUNT", context.functionName, *context.diagnostics) ||
                predecessorCount > std::numeric_limits<std::uint32_t>::max()) return false;
            for (std::uint32_t index = 0; index < predecessorCount; ++index) {
                auto *neighbor = graph_->bbGetPredBlock(block, index);
                if (!Check("BLOCK_CLOSURE_PREDECESSOR", context.functionName, *context.diagnostics) ||
                    neighbor == nullptr) return false;
                queue.push_back(neighbor);
            }

            const auto successorCount = graph_->bbGetSuccBlockCount(block);
            if (!Check("BLOCK_CLOSURE_SUCCESSOR_COUNT", context.functionName, *context.diagnostics) ||
                successorCount > std::numeric_limits<std::uint32_t>::max()) return false;
            for (std::uint32_t index = 0; index < successorCount; ++index) {
                auto *neighbor = graph_->bbGetSuccBlock(block, index);
                if (!Check("BLOCK_CLOSURE_SUCCESSOR", context.functionName, *context.diagnostics) ||
                    neighbor == nullptr) return false;
                queue.push_back(neighbor);
            }

            auto *dominator = graph_->bbGetImmediateDominator(block);
            if (!Check("BLOCK_CLOSURE_IMMEDIATE_DOMINATOR", context.functionName, *context.diagnostics)) return false;
            if (dominator != nullptr) queue.push_back(dominator);
        }
        return true;
    }

    bool ProcessBlock(AbckitBasicBlock *block, BlockContext &context)
    {
        BlockSnapshot snapshot;
        snapshot.id = graph_->bbGetId(block);
        if (!Check("BLOCK_ID", context.functionName, *context.diagnostics)) return false;
        snapshot.rpoIndex = static_cast<std::uint32_t>(context.function->blocks.size());

        const auto predecessorCount = graph_->bbGetPredBlockCount(block);
        if (!Check("BLOCK_PREDECESSOR_COUNT", context.functionName, *context.diagnostics) ||
            predecessorCount > std::numeric_limits<std::uint32_t>::max()) {
            return false;
        }
        snapshot.predecessors.reserve(static_cast<std::size_t>(predecessorCount));
        for (std::uint32_t index = 0; index < predecessorCount; ++index) {
            auto *predecessor = graph_->bbGetPredBlock(block, index);
            if (!Check("BLOCK_PREDECESSOR", context.functionName, *context.diagnostics) || predecessor == nullptr) {
                return false;
            }
            snapshot.predecessors.push_back(graph_->bbGetId(predecessor));
            if (!Check("BLOCK_PREDECESSOR_ID", context.functionName, *context.diagnostics)) return false;
        }

        const auto successorCount = graph_->bbGetSuccBlockCount(block);
        if (!Check("BLOCK_SUCCESSOR_COUNT", context.functionName, *context.diagnostics) ||
            successorCount > std::numeric_limits<std::uint32_t>::max()) {
            return false;
        }
        snapshot.successors.reserve(static_cast<std::size_t>(successorCount));
        for (std::uint32_t index = 0; index < successorCount; ++index) {
            auto *successor = graph_->bbGetSuccBlock(block, index);
            if (!Check("BLOCK_SUCCESSOR", context.functionName, *context.diagnostics) || successor == nullptr) {
                return false;
            }
            snapshot.successors.push_back(graph_->bbGetId(successor));
            if (!Check("BLOCK_SUCCESSOR_ID", context.functionName, *context.diagnostics)) return false;
        }

        auto *immediateDominator = graph_->bbGetImmediateDominator(block);
        if (!Check("BLOCK_IMMEDIATE_DOMINATOR", context.functionName, *context.diagnostics)) return false;
        if (immediateDominator != nullptr) {
            snapshot.immediateDominatorId = graph_->bbGetId(immediateDominator);
            if (!Check("BLOCK_IMMEDIATE_DOMINATOR_ID", context.functionName, *context.diagnostics)) return false;
        }

        snapshot.flags.start = graph_->bbIsStart(block);
        if (!Check("BLOCK_IS_START", context.functionName, *context.diagnostics)) return false;
        snapshot.flags.end = graph_->bbIsEnd(block);
        if (!Check("BLOCK_IS_END", context.functionName, *context.diagnostics)) return false;
        snapshot.flags.loopHead = graph_->bbIsLoopHead(block);
        if (!Check("BLOCK_IS_LOOP_HEAD", context.functionName, *context.diagnostics)) return false;
        snapshot.flags.loopPreheader = graph_->bbIsLoopPrehead(block);
        if (!Check("BLOCK_IS_LOOP_PREHEADER", context.functionName, *context.diagnostics)) return false;
        snapshot.flags.tryBegin = graph_->bbIsTryBegin(block);
        if (!Check("BLOCK_IS_TRY_BEGIN", context.functionName, *context.diagnostics)) return false;
        snapshot.flags.tryBody = graph_->bbIsTry(block);
        if (!Check("BLOCK_IS_TRY", context.functionName, *context.diagnostics)) return false;
        snapshot.flags.tryEnd = graph_->bbIsTryEnd(block);
        if (!Check("BLOCK_IS_TRY_END", context.functionName, *context.diagnostics)) return false;
        snapshot.flags.catchBegin = graph_->bbIsCatchBegin(block);
        if (!Check("BLOCK_IS_CATCH_BEGIN", context.functionName, *context.diagnostics)) return false;
        snapshot.flags.catchBody = graph_->bbIsCatch(block);
        if (!Check("BLOCK_IS_CATCH", context.functionName, *context.diagnostics)) return false;

        const auto count = graph_->bbGetNumberOfInstructions(block);
        if (!Check("INSTRUCTION_COUNT", context.functionName, *context.diagnostics)) return false;
        snapshot.declaredInstructionCount = count;
        auto *instruction = graph_->bbGetFirstInst(block);
        if (!Check("FIRST_INSTRUCTION", context.functionName, *context.diagnostics)) return false;
        snapshot.instructions.reserve(count);
        for (std::uint32_t index = 0; index < count; ++index) {
            if (instruction == nullptr) {
                context.diagnostics->push_back({"INSTRUCTION_CHAIN_TRUNCATED", context.functionName,
                                                ABCKIT_STATUS_INTERNAL_ERROR,
                                                "Instruction chain ended before the declared block count."});
                return false;
            }
            InstructionSnapshot item;
            item.id = graph_->iGetId(instruction);
            if (!Check("INSTRUCTION_ID", context.functionName, *context.diagnostics)) return false;
            item.bytecodePc = ReadBackendBytecodePc(instruction);
            if (context.isa == ABCKIT_ISA_TYPE_DYNAMIC) {
                const auto opcode = dynamicIsa_->iGetOpcode(instruction);
                item.opcode = static_cast<std::int32_t>(opcode);
                item.opcodeName = DynamicOpcodeName(opcode);
            } else if (context.isa == ABCKIT_ISA_TYPE_STATIC) {
                const auto opcode = staticIsa_->iGetOpcode(instruction);
                item.opcode = static_cast<std::int32_t>(opcode);
                item.opcodeName = StaticOpcodeName(opcode);
            } else {
                item.opcode = -1;
                item.opcodeName = "UNSUPPORTED";
            }
            if (!Check("INSTRUCTION_OPCODE", context.functionName, *context.diagnostics)) return false;
            if (context.isa == ABCKIT_ISA_TYPE_DYNAMIC && item.opcodeName == "IF") {
                item.conditionCode = static_cast<std::int32_t>(dynamicIsa_->iGetConditionCode(instruction));
                if (!Check("INSTRUCTION_CONDITION_CODE", context.functionName, *context.diagnostics)) return false;
                item.hasConditionCode = true;
            }
            item.phiInputs = ReadBackendPhiInputs(instruction);

            auto *type = graph_->iGetType(instruction);
            if (!Check("INSTRUCTION_TYPE", context.functionName, *context.diagnostics) || type == nullptr) {
                return false;
            }
            item.typeId = static_cast<std::int32_t>(inspect_->typeGetTypeId(type));
            if (!Check("INSTRUCTION_TYPE_ID", context.functionName, *context.diagnostics)) return false;

            const auto inputCount = graph_->iGetInputCount(instruction);
            if (!Check("INSTRUCTION_INPUT_COUNT", context.functionName, *context.diagnostics)) return false;
            item.inputs.reserve(inputCount);
            for (std::uint32_t inputIndex = 0; inputIndex < inputCount; ++inputIndex) {
                auto *input = graph_->iGetInput(instruction, inputIndex);
                if (!Check("INSTRUCTION_INPUT", context.functionName, *context.diagnostics) || input == nullptr) {
                    return false;
                }
                item.inputs.push_back(graph_->iGetId(input));
                if (!Check("INSTRUCTION_INPUT_ID", context.functionName, *context.diagnostics)) return false;
            }

            UserContext users {this, &item.users, context.diagnostics, context.functionName};
            const bool usersCompleted = graph_->iVisitUsers(instruction, &users, VisitUser);
            if (!Check("INSTRUCTION_USERS", context.functionName, *context.diagnostics) ||
                !usersCompleted || users.callbackFailed) {
                return false;
            }
            std::sort(item.users.begin(), item.users.end());

            const auto immediateCount = graph_->iGetImmediateCount(instruction);
            if (!Check("INSTRUCTION_IMMEDIATE_COUNT", context.functionName, *context.diagnostics)) return false;
            item.immediates.reserve(static_cast<std::size_t>(immediateCount));
            item.immediateBitWidths.reserve(static_cast<std::size_t>(immediateCount));
            for (std::uint64_t immediateIndex = 0; immediateIndex < immediateCount; ++immediateIndex) {
                item.immediates.push_back(graph_->iGetImmediate(instruction, static_cast<std::size_t>(immediateIndex)));
                if (!Check("INSTRUCTION_IMMEDIATE", context.functionName, *context.diagnostics)) return false;
                item.immediateBitWidths.push_back(static_cast<std::uint32_t>(
                    graph_->iGetImmediateSize(instruction, static_cast<std::size_t>(immediateIndex))));
                if (!Check("INSTRUCTION_IMMEDIATE_SIZE", context.functionName, *context.diagnostics)) return false;
            }
            if (HasStringPayload(item.opcodeName)) {
                auto *payload = graph_->iGetString(instruction);
                if (Check("INSTRUCTION_STRING_PAYLOAD", context.functionName, *context.diagnostics) &&
                    payload != nullptr) {
                    item.stringPayload = ReadString(payload, "INSTRUCTION_STRING_PAYLOAD_VALUE", context.functionName,
                                                    *context.diagnostics);
                    item.hasStringPayload = api_->getLastError() == ABCKIT_STATUS_NO_ERROR;
                }
                if (!item.hasStringPayload) context.optionalMetadataPartial = true;
            }
            if (HasFunctionPayload(item.opcodeName)) {
                auto *payload = graph_->iGetFunction(instruction);
                if (Check("INSTRUCTION_FUNCTION_PAYLOAD", context.functionName, *context.diagnostics) &&
                    payload != nullptr) {
                    item.functionPayloadRawName = ReadBackendRawFunctionName(payload);
                }
                if (item.functionPayloadRawName.empty()) {
                    context.diagnostics->push_back({"INSTRUCTION_FUNCTION_PAYLOAD_NAME", context.functionName,
                                                    ABCKIT_STATUS_INTERNAL_ERROR,
                                                    "Function payload is unavailable from this AbcKit build."});
                    context.optionalMetadataPartial = true;
                } else {
                    item.hasFunctionPayload = true;
                }
            }
            if (HasLiteralArrayPayload(item.opcodeName)) {
                auto *payload = graph_->iGetLiteralArray(instruction);
                item.hasLiteralArrayPayload = Check("INSTRUCTION_LITERAL_ARRAY_PAYLOAD", context.functionName,
                                                    *context.diagnostics) && payload != nullptr;
                if (!item.hasLiteralArrayPayload) context.optionalMetadataPartial = true;
            }
            if (context.isa == ABCKIT_ISA_TYPE_STATIC && HasClassPayload(item.opcodeName)) {
                auto *payload = staticIsa_->iGetClass(instruction);
                if (Check("INSTRUCTION_CLASS_PAYLOAD", context.functionName, *context.diagnostics) &&
                    payload != nullptr) {
                    item.classPayloadName = ReadString(inspect_->classGetName(payload),
                                                       "INSTRUCTION_CLASS_PAYLOAD_NAME", context.functionName,
                                                       *context.diagnostics);
                    item.hasClassPayload = api_->getLastError() == ABCKIT_STATUS_NO_ERROR;
                }
                if (!item.hasClassPayload) context.optionalMetadataPartial = true;
            }
            if (item.opcodeName == "CONSTANT") {
                if (item.typeId == ABCKIT_TYPE_ID_I32 || item.typeId == ABCKIT_TYPE_ID_U32) {
                    item.constantBitsHex = BitsHex(graph_->iGetConstantValueI32(instruction));
                    if (!Check("INSTRUCTION_CONSTANT_I32", context.functionName, *context.diagnostics)) return false;
                    item.hasConstantPayload = true;
                } else if (item.typeId == ABCKIT_TYPE_ID_I64 || item.typeId == ABCKIT_TYPE_ID_U64) {
                    item.constantBitsHex = BitsHex(graph_->iGetConstantValueI64(instruction));
                    if (!Check("INSTRUCTION_CONSTANT_I64", context.functionName, *context.diagnostics)) return false;
                    item.hasConstantPayload = true;
                } else if (item.typeId == ABCKIT_TYPE_ID_F64) {
                    item.constantBitsHex = DoubleBitsHex(graph_->iGetConstantValueF64(instruction));
                    if (!Check("INSTRUCTION_CONSTANT_F64", context.functionName, *context.diagnostics)) return false;
                    item.hasConstantPayload = true;
                }
            }
            snapshot.instructions.push_back(std::move(item));
            if (index + 1U < count) {
                instruction = graph_->iGetNext(instruction);
                if (!Check("NEXT_INSTRUCTION", context.functionName, *context.diagnostics)) return false;
            }
        }
        if (snapshot.successors.size() == 2U && !snapshot.instructions.empty() &&
            snapshot.instructions.back().opcodeName == "IF") {
            auto *trueBranch = graph_->bbGetTrueBranch(block);
            if (!Check("BLOCK_TRUE_BRANCH", context.functionName, *context.diagnostics) || trueBranch == nullptr) {
                return false;
            }
            const auto trueId = graph_->bbGetId(trueBranch);
            if (!Check("BLOCK_TRUE_BRANCH_ID", context.functionName, *context.diagnostics)) return false;
            auto *falseBranch = graph_->bbGetFalseBranch(block);
            if (!Check("BLOCK_FALSE_BRANCH", context.functionName, *context.diagnostics) || falseBranch == nullptr) {
                return false;
            }
            const auto falseId = graph_->bbGetId(falseBranch);
            if (!Check("BLOCK_FALSE_BRANCH_ID", context.functionName, *context.diagnostics)) return false;
            if (trueId != snapshot.successors[0] || falseId != snapshot.successors[1]) {
                context.diagnostics->push_back({"BLOCK_BRANCH_ORDER_MISMATCH", context.functionName,
                                                ABCKIT_STATUS_INTERNAL_ERROR,
                                                "True/false branches disagree with successor slot order."});
                return false;
            }
            snapshot.conditionalBranchOrderVerified = true;
        }
        context.function->blocks.push_back(std::move(snapshot));
        return true;
    }

    static void FinalizeAndValidateGraph(FunctionSnapshot &function, std::vector<Diagnostic> &diagnostics,
                                         const std::string &context)
    {
        for (const auto &block : function.blocks) {
            const bool conditional = block.conditionalBranchOrderVerified;
            for (std::size_t index = 0; index < block.successors.size(); ++index) {
                EdgeSnapshot edge;
                edge.from = block.id;
                edge.to = block.successors[index];
                edge.successorIndex = static_cast<std::uint32_t>(index);
                edge.kind = conditional ? (index == 0U ? "true" : "false") : "unknown";
                edge.evidence = conditional ? (index == 0U ? "abckit-true-branch" : "abckit-false-branch")
                                            : "abckit-successor";
                function.edges.push_back(std::move(edge));
            }
        }

        auto fail = [&function](std::string message) { function.validation.errors.push_back(std::move(message)); };
        if (function.blocks.size() != function.declaredBlockCount) {
            fail("RPO block count does not match the graph-declared block count.");
        }

        std::unordered_set<std::uint32_t> blockIds;
        std::unordered_set<std::uint32_t> instructionIds;
        std::map<std::pair<std::uint32_t, std::uint32_t>, std::size_t> successorPairs;
        std::map<std::pair<std::uint32_t, std::uint32_t>, std::size_t> predecessorPairs;
        std::size_t startBlockCount = 0;
        std::size_t endBlockCount = 0;
        for (std::size_t rpoIndex = 0; rpoIndex < function.blocks.size(); ++rpoIndex) {
            const auto &block = function.blocks[rpoIndex];
            if (!blockIds.insert(block.id).second) fail("Duplicate basic-block ID.");
            if (block.rpoIndex != rpoIndex) fail("RPO indices are not contiguous.");
            if (block.flags.start) {
                ++startBlockCount;
                if (function.entryBlockId < 0 || block.id != static_cast<std::uint32_t>(function.entryBlockId)) {
                    fail("Start flag does not match the graph entry block.");
                }
            }
            if (block.flags.end) {
                ++endBlockCount;
                if (function.endBlockId < 0 || block.id != static_cast<std::uint32_t>(function.endBlockId)) {
                    fail("End flag does not match the graph end block.");
                }
            }
            if (block.instructions.size() != block.declaredInstructionCount) {
                fail("Stored instruction count does not match its block declaration.");
            }
            for (const auto successor : block.successors) ++successorPairs[{block.id, successor}];
            for (const auto predecessor : block.predecessors) ++predecessorPairs[{predecessor, block.id}];
            for (const auto &instruction : block.instructions) {
                if (!instructionIds.insert(instruction.id).second) fail("Duplicate instruction ID.");
            }
        }

        if (function.entryBlockId < 0 || blockIds.count(static_cast<std::uint32_t>(function.entryBlockId)) == 0U) {
            fail("Entry block is absent from the RPO block set.");
        }
        if (function.endBlockId < 0 || blockIds.count(static_cast<std::uint32_t>(function.endBlockId)) == 0U) {
            fail("End block is absent from the RPO block set.");
        }
        if (startBlockCount != 1U) fail("Graph must contain exactly one start block flag.");
        if (endBlockCount != 1U) fail("Graph must contain exactly one end block flag.");
        for (const auto &block : function.blocks) {
            if (block.immediateDominatorId >= 0 &&
                blockIds.count(static_cast<std::uint32_t>(block.immediateDominatorId)) == 0U) {
                fail("Immediate dominator references an unknown block.");
            }
            for (const auto predecessor : block.predecessors) {
                if (blockIds.count(predecessor) == 0U) fail("Predecessor references an unknown block.");
            }
            for (const auto successor : block.successors) {
                if (blockIds.count(successor) == 0U) fail("Successor references an unknown block.");
            }
            for (const auto &instruction : block.instructions) {
                for (const auto input : instruction.inputs) {
                    if (instructionIds.count(input) == 0U) fail("Instruction input references an unknown instruction.");
                }
            }
        }
        for (const auto parameter : function.parameterIds) {
            if (instructionIds.count(parameter) == 0U) fail("Parameter references an unknown instruction.");
        }
        if (successorPairs != predecessorPairs) fail("Predecessor and successor edge multiplicities are inconsistent.");
        std::size_t successorTotal = 0;
        for (const auto &block : function.blocks) successorTotal += block.successors.size();
        if (function.edges.size() != successorTotal) fail("Edge list does not cover every successor slot.");

        function.validation.status = function.validation.errors.empty() ? "valid" : "invalid";
        if (!function.validation.errors.empty()) {
            diagnostics.push_back({"GRAPH_INVARIANT_FAILED", context, ABCKIT_STATUS_INTERNAL_ERROR,
                                   "The copied graph failed one or more structural invariants."});
        }
    }

    std::string ReadString(AbckitString *value, std::string_view code, const std::string &context,
                           std::vector<Diagnostic> &diagnostics)
    {
        if (!Check(std::string(code) + "_GET", context, diagnostics) || value == nullptr) return {};
        const char *text = inspect_->abckitStringToString(value);
        if (!Check(std::string(code) + "_CONVERT", context, diagnostics) || text == nullptr) return {};
        return text;
    }

    bool Check(const std::string &code, const std::string &context, std::vector<Diagnostic> &diagnostics) const
    {
        const auto status = api_->getLastError();
        if (status == ABCKIT_STATUS_NO_ERROR) return true;
        diagnostics.push_back({code, context, static_cast<std::int32_t>(status), StatusName(status)});
        return false;
    }

    static std::string JoinScope(const std::string &left, const std::string &right)
    {
        if (left.empty()) return right;
        if (right.empty()) return left;
        return left + "::" + right;
    }

    static const char *TargetName(AbckitTarget target)
    {
        switch (target) {
            case ABCKIT_TARGET_UNKNOWN: return "unknown";
            case ABCKIT_TARGET_ARK_TS_V1: return "arkts-v1";
            case ABCKIT_TARGET_ARK_TS_V2: return "arkts-v2";
            case ABCKIT_TARGET_TS: return "ts";
            case ABCKIT_TARGET_JS: return "js";
            case ABCKIT_TARGET_NATIVE: return "native";
        }
        return "unknown";
    }

    static const char *IsaName(AbckitIsaType isa)
    {
        switch (isa) {
            case ABCKIT_ISA_TYPE_UNSUPPORTED: return "unsupported";
            case ABCKIT_ISA_TYPE_DYNAMIC: return "dynamic";
            case ABCKIT_ISA_TYPE_STATIC: return "static";
        }
        return "unknown";
    }

    static const char *StatusName(AbckitStatus status)
    {
        switch (status) {
            case ABCKIT_STATUS_NO_ERROR: return "NO_ERROR";
            case ABCKIT_STATUS_BAD_ARGUMENT: return "BAD_ARGUMENT";
            case ABCKIT_STATUS_MEMORY_ALLOCATION: return "MEMORY_ALLOCATION";
            case ABCKIT_STATUS_WRONG_MODE: return "WRONG_MODE";
            case ABCKIT_STATUS_WRONG_TARGET: return "WRONG_TARGET";
            case ABCKIT_STATUS_WRONG_LITERAL_TYPE: return "WRONG_LITERAL_TYPE";
            case ABCKIT_STATUS_UNSUPPORTED: return "UNSUPPORTED";
            case ABCKIT_STATUS_WRONG_CTX: return "WRONG_CTX";
            case ABCKIT_STATUS_INTERNAL_ERROR: return "INTERNAL_ERROR";
            case ABCKIT_STATUS_UNKNOWN_API_VERSION: return "UNKNOWN_API_VERSION";
        }
        return "UNKNOWN_STATUS";
    }

    const AbckitApi *api_;
    const AbckitInspectApi *inspect_;
    const AbckitGraphApi *graph_;
    const AbckitIsaApiDynamic *dynamicIsa_;
    const AbckitIsaApiStatic *staticIsa_;
    std::unordered_set<AbckitCoreFunction *> processedFunctions_;
    const std::filesystem::path *shardRoot_;
    std::vector<GraphShardDescriptor> functionShards_;
};

void WriteEscaped(std::ostream &output, std::string_view value)
{
    output << '"';
    for (const unsigned char byte : value) {
        switch (byte) {
            case '"': output << "\\\""; break;
            case '\\': output << "\\\\"; break;
            case '\b': output << "\\b"; break;
            case '\f': output << "\\f"; break;
            case '\n': output << "\\n"; break;
            case '\r': output << "\\r"; break;
            case '\t': output << "\\t"; break;
            default:
                if (byte < 0x20U) {
                    constexpr char HEX[] = "0123456789abcdef";
                    output << "\\u00" << HEX[byte >> 4U] << HEX[byte & 0x0fU];
                } else {
                    output << static_cast<char>(byte);
                }
        }
    }
    output << '"';
}

template <class Collection, class Writer>
void WriteArray(std::ostream &output, const Collection &items, Writer writer)
{
    output << '[';
    bool first = true;
    for (const auto &item : items) {
        if (!first) output << ',';
        first = false;
        writer(item);
    }
    output << ']';
}

void WriteFunction(std::ostream &output, const FunctionSnapshot &function)
{
    output << "{\"name\":";
    WriteEscaped(output, function.name);
    output << ",\"backendRawName\":";
    WriteEscaped(output, function.backendRawName);
    output << ",\"role\":";
    WriteEscaped(output, function.role);
    output << ",\"scope\":";
    WriteEscaped(output, function.scope);
    output << ",\"graphStatus\":";
    WriteEscaped(output, function.graphStatus);
    output << ",\"status\":" << function.status << ",\"isa\":";
    WriteEscaped(output, function.isa);
    output << ",\"declaredBlockCount\":" << function.declaredBlockCount << ",\"entryBlockId\":";
    if (function.entryBlockId < 0) output << "null";
    else output << function.entryBlockId;
    output << ",\"endBlockId\":";
    if (function.endBlockId < 0) output << "null";
    else output << function.endBlockId;
    output << ",\"parameterIds\":";
    WriteArray(output, function.parameterIds, [&output](std::uint32_t id) { output << id; });
    output << ",\"basicBlocks\":";
    WriteArray(output, function.blocks, [&output](const BlockSnapshot &block) {
        output << "{\"id\":" << block.id << ",\"rpoIndex\":" << block.rpoIndex
               << ",\"immediateDominatorId\":";
        if (block.immediateDominatorId < 0) output << "null";
        else output << block.immediateDominatorId;
        output << ",\"declaredInstructionCount\":" << block.declaredInstructionCount
               << ",\"predecessors\":";
        WriteArray(output, block.predecessors, [&output](std::uint32_t id) { output << id; });
        output << ",\"successors\":";
        WriteArray(output, block.successors, [&output](std::uint32_t id) { output << id; });
        output << ",\"flags\":{\"start\":" << (block.flags.start ? "true" : "false")
               << ",\"end\":" << (block.flags.end ? "true" : "false")
               << ",\"loopHead\":" << (block.flags.loopHead ? "true" : "false")
               << ",\"loopPreheader\":" << (block.flags.loopPreheader ? "true" : "false")
               << ",\"tryBegin\":" << (block.flags.tryBegin ? "true" : "false")
               << ",\"tryBody\":" << (block.flags.tryBody ? "true" : "false")
               << ",\"tryEnd\":" << (block.flags.tryEnd ? "true" : "false")
               << ",\"catchBegin\":" << (block.flags.catchBegin ? "true" : "false")
               << ",\"catchBody\":" << (block.flags.catchBody ? "true" : "false")
               << "},\"instructions\":";
        WriteArray(output, block.instructions, [&output](const InstructionSnapshot &instruction) {
            output << "{\"id\":" << instruction.id << ",\"opcode\":" << instruction.opcode
                   << ",\"opcodeName\":";
            WriteEscaped(output, instruction.opcodeName);
            output << ",\"conditionCode\":";
            if (instruction.hasConditionCode) output << instruction.conditionCode;
            else output << "null";
            output << ",\"typeId\":" << instruction.typeId << ",\"bytecodePc\":";
            if (instruction.bytecodePc < 0) output << "null";
            else WriteEscaped(output, std::to_string(instruction.bytecodePc));
            output << ",\"inputs\":";
            WriteArray(output, instruction.inputs, [&output](std::uint32_t input) { output << input; });
            output << ",\"phiInputs\":";
            WriteArray(output, instruction.phiInputs, [&output](const BackendPhiInput &input) {
                output << "{\"inputIndex\":" << input.inputIndex << ",\"predecessorIndex\":";
                if (input.predecessorIndex < 0) output << "null";
                else output << input.predecessorIndex;
                output << ",\"throwableInstructionId\":";
                if (input.throwableInstructionId < 0) output << "null";
                else output << input.throwableInstructionId;
                output << '}';
            });
            output << ",\"users\":";
            WriteArray(output, instruction.users, [&output](std::uint32_t user) { output << user; });
            output << ",\"immediates\":";
            WriteArray(output, instruction.immediates, [&output](std::uint64_t immediate) {
                WriteEscaped(output, std::to_string(immediate));
            });
            output << ",\"immediateBitWidths\":";
            WriteArray(output, instruction.immediateBitWidths, [&output](std::uint32_t width) { output << width; });
            output << ",\"payload\":{\"stringValue\":";
            if (instruction.hasStringPayload) WriteEscaped(output, instruction.stringPayload);
            else output << "null";
            output << ",\"functionBackendRawName\":";
            if (instruction.hasFunctionPayload) WriteEscaped(output, instruction.functionPayloadRawName);
            else output << "null";
            output << ",\"literalArray\":" << (instruction.hasLiteralArrayPayload ? "true" : "false")
                   << ",\"className\":";
            if (instruction.hasClassPayload) WriteEscaped(output, instruction.classPayloadName);
            else output << "null";
            output << ",\"constantBitsHex\":";
            if (instruction.hasConstantPayload) WriteEscaped(output, instruction.constantBitsHex);
            else output << "null";
            output << '}';
            output << '}';
        });
        output << '}';
    });
    output << ",\"edges\":";
    WriteArray(output, function.edges, [&output](const EdgeSnapshot &edge) {
        output << "{\"from\":" << edge.from << ",\"to\":" << edge.to
               << ",\"successorIndex\":" << edge.successorIndex << ",\"kind\":";
        WriteEscaped(output, edge.kind);
        output << ",\"evidence\":";
        WriteEscaped(output, edge.evidence);
        output << '}';
    });
    output << ",\"validation\":{\"status\":";
    WriteEscaped(output, function.validation.status);
    output << ",\"errors\":";
    WriteArray(output, function.validation.errors, [&output](const std::string &error) { WriteEscaped(output, error); });
    output << '}';
    output << '}';
}

void WriteImports(std::ostream &output, const std::vector<ImportSnapshot> &imports)
{
    WriteArray(output, imports, [&output](const ImportSnapshot &item) {
        output << "{\"descriptorIndex\":" << item.descriptorIndex << ",\"kind\":";
        WriteEscaped(output, item.kind);
        output << ",\"recordIndex\":" << item.recordIndex << ",\"name\":";
        WriteEscaped(output, item.name);
        output << ",\"alias\":";
        WriteEscaped(output, item.alias);
        output << ",\"importedModuleName\":";
        WriteEscaped(output, item.importedModuleName);
        output << ",\"importedModuleExternal\":" << (item.importedModuleExternal ? "true" : "false") << '}';
    });
}

void WriteExports(std::ostream &output, const std::vector<ExportSnapshot> &exports)
{
    WriteArray(output, exports, [&output](const ExportSnapshot &item) {
        output << "{\"descriptorIndex\":" << item.descriptorIndex << ",\"kind\":";
        WriteEscaped(output, item.kind);
        output << ",\"recordIndex\":" << item.recordIndex << ",\"name\":";
        WriteEscaped(output, item.name);
        output << ",\"alias\":";
        WriteEscaped(output, item.alias);
        output << ",\"exportedModuleName\":";
        WriteEscaped(output, item.exportedModuleName);
        output << ",\"exportedModuleExternal\":" << (item.exportedModuleExternal ? "true" : "false") << '}';
    });
}

void WriteAnalysis(std::ostream &output, const Analysis &analysis)
{
    output << "{\"schemaVersion\":1,\"apiVersion\":" << ABCKIT_VERSION_RELEASE_1_0_0 << ",\"filePath\":";
    WriteEscaped(output, analysis.path);
    output << ",\"fileVersion\":";
    WriteArray(output, analysis.version, [&output](std::uint8_t value) { output << static_cast<unsigned>(value); });
    output << ",\"modules\":";
    WriteArray(output, analysis.modules, [&output](const ModuleSnapshot &module) {
        output << "{\"name\":";
        WriteEscaped(output, module.name);
        output << ",\"target\":";
        WriteEscaped(output, module.target);
        output << ",\"targetId\":" << module.targetId << ",\"external\":"
               << (module.external ? "true" : "false") << ",\"imports\":";
        WriteImports(output, module.imports);
        output << ",\"exports\":";
        WriteExports(output, module.exports);
        output << ",\"classes\":";
        WriteArray(output, module.classes, [&output](const ClassSnapshot &klass) {
            output << "{\"name\":";
            WriteEscaped(output, klass.name);
            output << ",\"scope\":";
            WriteEscaped(output, klass.scope);
            output << ",\"methods\":";
            WriteArray(output, klass.methods, [&output](const FunctionSnapshot &function) {
                WriteFunction(output, function);
            });
            output << '}';
        });
        output << ",\"functions\":";
        WriteArray(output, module.functions,
                   [&output](const FunctionSnapshot &function) { WriteFunction(output, function); });
        output << '}';
    });
    output << ",\"diagnostics\":";
    WriteArray(output, analysis.diagnostics, [&output](const Diagnostic &diagnostic) {
        output << "{\"code\":";
        WriteEscaped(output, diagnostic.code);
        output << ",\"context\":";
        WriteEscaped(output, diagnostic.context);
        output << ",\"status\":" << diagnostic.status << ",\"message\":";
        WriteEscaped(output, diagnostic.message);
        output << '}';
    });
    output << "}\n";
}

void WriteGraphShardManifest(std::ostream &output, const Analysis &analysis,
                             const std::vector<GraphShardDescriptor> &shards)
{
    output << "{\"schemaVersion\":1,\"kind\":\"graph-shard-set-native\",\"filePath\":";
    WriteEscaped(output, analysis.path);
    output << ",\"fileVersion\":";
    WriteArray(output, analysis.version, [&output](std::uint8_t value) { output << static_cast<unsigned>(value); });
    output << ",\"modules\":";
    WriteArray(output, analysis.modules, [&output](const ModuleSnapshot &module) {
        output << "{\"name\":"; WriteEscaped(output, module.name);
        output << ",\"target\":"; WriteEscaped(output, module.target);
        output << ",\"targetId\":" << module.targetId << ",\"external\":"
               << (module.external ? "true" : "false") << ",\"imports\":";
        WriteImports(output, module.imports);
        output << ",\"exports\":";
        WriteExports(output, module.exports);
        output << ",\"classes\":";
        WriteArray(output, module.classes, [&output](const ClassSnapshot &klass) {
            output << "{\"name\":"; WriteEscaped(output, klass.name);
            output << ",\"scope\":"; WriteEscaped(output, klass.scope); output << '}';
        });
        output << '}';
    });
    output << ",\"functionShards\":";
    WriteArray(output, shards, [&output](const GraphShardDescriptor &shard) {
        output << "{\"path\":"; WriteEscaped(output, shard.path);
        output << ",\"moduleName\":"; WriteEscaped(output, shard.moduleName);
        output << ",\"name\":"; WriteEscaped(output, shard.name);
        output << ",\"backendRawName\":"; WriteEscaped(output, shard.backendRawName);
        output << ",\"role\":"; WriteEscaped(output, shard.role);
        output << ",\"scope\":"; WriteEscaped(output, shard.scope); output << '}';
    });
    output << ",\"diagnostics\":";
    WriteArray(output, analysis.diagnostics, [&output](const Diagnostic &diagnostic) {
        output << "{\"code\":"; WriteEscaped(output, diagnostic.code);
        output << ",\"context\":"; WriteEscaped(output, diagnostic.context);
        output << ",\"status\":" << diagnostic.status << ",\"message\":";
        WriteEscaped(output, diagnostic.message); output << '}';
    });
    output << "}\n";
}

bool ApiAvailable(const AbckitApi *api, const AbckitInspectApi *inspect, const AbckitGraphApi *graph,
                  const AbckitIsaApiDynamic *dynamicIsa, const AbckitIsaApiStatic *staticIsa)
{
    return api != nullptr && inspect != nullptr && graph != nullptr && dynamicIsa != nullptr && staticIsa != nullptr &&
           api->openAbc != nullptr && api->closeFile != nullptr && api->destroyGraph != nullptr &&
           api->setNeedOptimize != nullptr &&
           inspect->fileEnumerateModules != nullptr && inspect->createGraphFromFunction != nullptr &&
           inspect->moduleEnumerateImports != nullptr && inspect->moduleEnumerateExports != nullptr &&
           inspect->importDescriptorGetName != nullptr && inspect->importDescriptorGetAlias != nullptr &&
           inspect->importDescriptorGetImportedModule != nullptr && inspect->exportDescriptorGetName != nullptr &&
           inspect->exportDescriptorGetAlias != nullptr && inspect->exportDescriptorGetExportedModule != nullptr &&
           graph->gVisitBlocksRpo != nullptr && graph->gGetStartBasicBlock != nullptr &&
           graph->gGetEndBasicBlock != nullptr && graph->gGetNumberOfBasicBlocks != nullptr &&
           graph->gGetNumberOfParameters != nullptr && graph->gGetParameter != nullptr &&
           graph->bbGetPredBlockCount != nullptr && graph->bbGetPredBlock != nullptr &&
           graph->bbGetSuccBlockCount != nullptr && graph->bbGetSuccBlock != nullptr &&
           graph->bbGetTrueBranch != nullptr && graph->bbGetFalseBranch != nullptr &&
           graph->bbGetImmediateDominator != nullptr && graph->bbIsStart != nullptr && graph->bbIsEnd != nullptr &&
           graph->bbIsLoopHead != nullptr && graph->bbIsLoopPrehead != nullptr && graph->bbIsTryBegin != nullptr &&
           graph->bbIsTry != nullptr && graph->bbIsTryEnd != nullptr && graph->bbIsCatchBegin != nullptr &&
           graph->bbIsCatch != nullptr && graph->iGetType != nullptr && graph->iVisitUsers != nullptr &&
           inspect->typeGetTypeId != nullptr && dynamicIsa->iGetOpcode != nullptr &&
           dynamicIsa->iGetConditionCode != nullptr && staticIsa->iGetOpcode != nullptr;
}

}  // namespace

int main(int argc, char **argv)
{
    const auto *api = AbckitGetApiImpl(ABCKIT_VERSION_RELEASE_1_0_0);
    const auto *inspect = AbckitGetInspectApiImpl(ABCKIT_VERSION_RELEASE_1_0_0);
    const auto *graph = AbckitGetGraphApiImpl(ABCKIT_VERSION_RELEASE_1_0_0);
    const auto *dynamicIsa = AbckitGetIsaApiDynamicImpl(ABCKIT_VERSION_RELEASE_1_0_0);
    const auto *staticIsa = AbckitGetIsaApiStaticImpl(ABCKIT_VERSION_RELEASE_1_0_0);
    if (!ApiAvailable(api, inspect, graph, dynamicIsa, staticIsa)) {
        std::cerr << "required AbcKit API table is unavailable\n";
        return 2;
    }
    if (argc == 2 && std::strcmp(argv[1], "--api-check") == 0) {
        std::cout << "{\"schemaVersion\":1,\"kind\":\"backend-capabilities\",\"backend\":\"graph\","
                     "\"protocolVersion\":1,\"apiVersion\":" << ABCKIT_VERSION_RELEASE_1_0_0
                  << ",\"status\":\"ready\",\"capabilities\":[\"graph.ssa\",\"graph.exceptionEdges\","
                     "\"graph.captureInfo\",\"mapping.entity\",\"mapping.instruction\"]}\n";
        return 0;
    }
    const bool sharded = argc == 4 && std::strcmp(argv[1], "--sharded") == 0;
    if (argc != 2 && !sharded) {
        std::cerr << "usage: arkr-abckit-inspect <file.abc> | --sharded <file.abc> <output-dir> | --api-check\n";
        return 2;
    }

    Analysis analysis;
    analysis.path = sharded ? argv[2] : argv[1];
    auto *file = api->openAbc(analysis.path.c_str(), analysis.path.size());
    const auto openStatus = api->getLastError();
    if (file == nullptr || openStatus != ABCKIT_STATUS_NO_ERROR) {
        analysis.diagnostics.push_back(
            {"ABC_OPEN_FAILED", analysis.path, static_cast<std::int32_t>(openStatus),
             "AbcKit rejected the input as an unsupported or invalid ABC file."});
        WriteAnalysis(std::cout, analysis);
        return 3;
    }

    std::filesystem::path shardRoot;
    if (sharded) {
        shardRoot = argv[3];
        std::filesystem::create_directories(shardRoot / "functions");
        // In the default inspection mode AbcKit re-emits the complete pandasm program for every
        // function graph. The optimization mode owns a reusable emitted file and IR interface,
        // while its memory threshold still bounds cached graphs. Shards are serialized before a
        // cached graph can be reclaimed.
        api->setNeedOptimize(file, true);
        const auto cacheStatus = api->getLastError();
        if (cacheStatus != ABCKIT_STATUS_NO_ERROR) {
            analysis.diagnostics.push_back(
                {"GRAPH_CACHE_ENABLE_FAILED", analysis.path, static_cast<std::int32_t>(cacheStatus),
                 "AbcKit could not enable its reusable graph-generation cache."});
            api->closeFile(file);
            return 4;
        }
    }
    Analyzer analyzer(api, inspect, graph, dynamicIsa, staticIsa, sharded ? &shardRoot : nullptr);
    const bool completed = analyzer.Analyze(file, analysis);
    api->closeFile(file);
    const auto closeStatus = api->getLastError();
    if (closeStatus != ABCKIT_STATUS_NO_ERROR) {
        analysis.diagnostics.push_back({"ABC_CLOSE_FAILED", analysis.path,
                                        static_cast<std::int32_t>(closeStatus),
                                        "AbcKit reported an error while closing the file."});
    }
    if (sharded) {
        std::ofstream manifest(shardRoot / "native-manifest.json", std::ios::binary | std::ios::trunc);
        if (!manifest) {
            std::cerr << "unable to create graph shard manifest\n";
            return 5;
        }
        WriteGraphShardManifest(manifest, analysis, analyzer.GetFunctionShards());
        manifest.close();
        std::cout << "{\"schemaVersion\":1,\"kind\":\"graph-shard-set-result\",\"functionShards\":"
                  << analyzer.GetFunctionShards().size() << "}\n";
    } else {
        WriteAnalysis(std::cout, analysis);
    }
    return completed ? 0 : 4;
}
