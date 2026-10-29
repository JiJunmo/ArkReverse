#include "backend_bridge.h"

#include "arkcompiler/runtime_core/libabckit/src/metadata_inspect_impl.h"
#include "arkcompiler/runtime_core/assembler/assembly-function.h"

std::string ReadBackendRawFunctionName(AbckitCoreFunction *function)
{
    switch (function->owningModule->target) {
        case ABCKIT_TARGET_JS: return function->GetJsImpl()->impl->name;
        case ABCKIT_TARGET_ARK_TS_V1: return function->GetArkTSImpl()->GetDynamicImpl()->name;
        default: return {};
    }
}

BackendDynamicImportInfo ReadBackendDynamicImportInfo(AbckitCoreImportDescriptor *descriptor)
{
    if (descriptor == nullptr || descriptor->importingModule == nullptr) return {};
    switch (descriptor->importingModule->target) {
        case ABCKIT_TARGET_JS: {
            const auto &payload = descriptor->GetJsImpl()->payload.GetDynId();
            return {true, payload.isRegularImport, payload.moduleRecordIndexOff};
        }
        case ABCKIT_TARGET_ARK_TS_V1: {
            const auto &payload = descriptor->GetArkTSImpl()->payload.GetDynId();
            return {true, payload.isRegularImport, payload.moduleRecordIndexOff};
        }
        default: return {};
    }
}

BackendDynamicExportInfo ReadBackendDynamicExportInfo(AbckitCoreExportDescriptor *descriptor)
{
    if (descriptor == nullptr || descriptor->exportingModule == nullptr) return {};
    AbckitDynamicExportDescriptorPayload *payload = nullptr;
    switch (descriptor->exportingModule->target) {
        case ABCKIT_TARGET_JS: payload = &descriptor->GetJsImpl()->payload.GetDynamicPayload(); break;
        case ABCKIT_TARGET_ARK_TS_V1: payload = &descriptor->GetArkTSImpl()->payload.GetDynamicPayload(); break;
        default: return {};
    }
    const char *kind = "unknown";
    switch (payload->kind) {
        case ABCKIT_DYNAMIC_EXPORT_KIND_LOCAL_EXPORT: kind = "local"; break;
        case ABCKIT_DYNAMIC_EXPORT_KIND_INDIRECT_EXPORT: kind = "indirect"; break;
        case ABCKIT_DYNAMIC_EXPORT_KIND_STAR_EXPORT: kind = "star"; break;
    }
    return {true, kind, payload->moduleRecordIndexOff};
}
