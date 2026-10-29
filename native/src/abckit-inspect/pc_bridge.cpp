#include "backend_bridge.h"

#include "arkcompiler/runtime_core/static_core/compiler/optimizer/ir/inst.h"

namespace {

// Pinned to OpenHarmony 7.0 release-p0's private libabckit ABI. Keep this tiny
// layout mirror isolated from the public SDK-facing translation unit: including
// ir_impl.h here also pulls the dynamic pandasm headers into static-core IR.
struct BackendInstLayout {
    void *graph;
    ark::compiler::Inst *impl;
};

}  // namespace

std::int64_t ReadBackendBytecodePc(AbckitInst *instruction)
{
    if (instruction == nullptr) {
        return -1;
    }
    auto *backend = reinterpret_cast<BackendInstLayout *>(instruction);
    if (backend->impl == nullptr || backend->impl->GetPc() == ark::compiler::INVALID_PC) {
        return -1;
    }
    return backend->impl->GetPc();
}

std::vector<BackendPhiInput> ReadBackendPhiInputs(AbckitInst *instruction)
{
    std::vector<BackendPhiInput> result;
    if (instruction == nullptr) {
        return result;
    }
    auto *impl = reinterpret_cast<BackendInstLayout *>(instruction)->impl;
    if (impl == nullptr) {
        return result;
    }
    if (impl->GetOpcode() == ark::compiler::Opcode::Phi) {
        auto *phi = impl->CastToPhi();
        result.reserve(phi->GetInputsCount());
        for (std::uint32_t index = 0; index < phi->GetInputsCount(); ++index) {
            result.push_back({index, phi->GetPhiInputBbNum(index), -1});
        }
    } else if (impl->GetOpcode() == ark::compiler::Opcode::CatchPhi) {
        auto *phi = impl->CastToCatchPhi();
        const auto *throwables = phi->GetThrowableInsts();
        result.reserve(phi->GetInputsCount());
        for (std::uint32_t index = 0; index < phi->GetInputsCount(); ++index) {
            const auto throwableId = throwables != nullptr && index < throwables->size()
                ? static_cast<std::int64_t>(throwables->at(index)->GetId()) : -1;
            result.push_back({index, -1, throwableId});
        }
    }
    return result;
}
