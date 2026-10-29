#pragma once

#include <cstdint>
#include <string>
#include <vector>

struct AbckitCoreFunction;
struct AbckitCoreImportDescriptor;
struct AbckitCoreExportDescriptor;
struct AbckitInst;

std::string ReadBackendRawFunctionName(AbckitCoreFunction *function);
std::int64_t ReadBackendBytecodePc(AbckitInst *instruction);

struct BackendPhiInput final {
    std::uint32_t inputIndex {};
    std::int64_t predecessorIndex {-1};
    std::int64_t throwableInstructionId {-1};
};

std::vector<BackendPhiInput> ReadBackendPhiInputs(AbckitInst *instruction);

struct BackendDynamicImportInfo final {
    bool supported {};
    bool regular {};
    std::uint32_t recordIndex {};
};

struct BackendDynamicExportInfo final {
    bool supported {};
    std::string kind;
    std::uint32_t recordIndex {};
};

BackendDynamicImportInfo ReadBackendDynamicImportInfo(AbckitCoreImportDescriptor *descriptor);
BackendDynamicExportInfo ReadBackendDynamicExportInfo(AbckitCoreExportDescriptor *descriptor);
