#include "libpandafile/bytecode_instruction-inl.h"
#include "libpandafile/class_data_accessor-inl.h"
#include "libpandafile/code_data_accessor-inl.h"
#include "libpandafile/debug_data_accessor-inl.h"
#include "libpandafile/file.h"
#include "libpandafile/field_data_accessor-inl.h"
#include "libpandafile/line_number_program.h"
#include "libpandafile/literal_data_accessor-inl.h"
#include "libpandafile/method_data_accessor-inl.h"
#include "libpandafile/module_data_accessor-inl.h"
#include "libpandabase/utils/utf.h"

#include <nlohmann/json.hpp>

#include <algorithm>
#include <array>
#include <cstdint>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <cmath>
#include <iomanip>
#include <iostream>
#include <limits>
#include <map>
#include <set>
#include <sstream>
#include <string>
#ifdef _WIN32
#include <fcntl.h>
#include <io.h>
#endif

namespace {

using Json = nlohmann::json;
using File = panda::panda_file::File;
using Instruction = panda::BytecodeInstructionSafe;
using FastInstruction = panda::BytecodeInstruction;

std::string Decimal(std::uint64_t value)
{
    return std::to_string(value);
}

std::string ReadMutf8(const File::StringData &value)
{
    if (value.data == nullptr) {
        return {};
    }
    return reinterpret_cast<const char *>(value.data);
}

std::string Base64(const std::uint8_t *data, std::size_t size)
{
    static constexpr char TABLE[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    std::string result;
    result.reserve(((size + 2U) / 3U) * 4U);
    for (std::size_t index = 0; index < size; index += 3U) {
        const auto remaining = size - index;
        const auto first = static_cast<std::uint32_t>(data[index]);
        const auto second = remaining > 1U ? static_cast<std::uint32_t>(data[index + 1U]) : 0U;
        const auto third = remaining > 2U ? static_cast<std::uint32_t>(data[index + 2U]) : 0U;
        const auto value = (first << 16U) | (second << 8U) | third;
        result.push_back(TABLE[(value >> 18U) & 0x3FU]);
        result.push_back(TABLE[(value >> 12U) & 0x3FU]);
        result.push_back(remaining > 1U ? TABLE[(value >> 6U) & 0x3FU] : '=');
        result.push_back(remaining > 2U ? TABLE[value & 0x3FU] : '=');
    }
    return result;
}

std::string OpcodeName(const Instruction::Opcode opcode)
{
    std::ostringstream stream;
    panda::operator<<<panda::BytecodeInstMode::SAFE>(stream, opcode);
    return stream.str();
}

const char *FormatName(const Instruction::Format format)
{
#include "raw_format_names.inc"
}

std::vector<std::uint32_t> OperandWidths(const std::string &format, const std::string &prefix)
{
    std::vector<std::uint32_t> widths;
    std::size_t position = 0;
    while ((position = format.find(prefix, position)) != std::string::npos) {
        position += prefix.size();
        std::uint32_t width = 0;
        while (position < format.size() && format[position] >= '0' && format[position] <= '9') {
            width = width * 10U + static_cast<std::uint32_t>(format[position] - '0');
            ++position;
        }
        if (width > 0U) widths.push_back(width);
    }
    return widths;
}

std::string HexBits(std::uint64_t value, std::uint32_t width)
{
    std::ostringstream stream;
    stream << std::hex << std::setfill('0') << std::setw(static_cast<int>((width + 3U) / 4U)) << value;
    return stream.str();
}

const char *LiteralTagName(panda::panda_file::LiteralTag tag)
{
    using Tag = panda::panda_file::LiteralTag;
    switch (tag) {
        case Tag::TAGVALUE: return "TAGVALUE";
        case Tag::BOOL: return "BOOL";
        case Tag::INTEGER: return "INTEGER";
        case Tag::FLOAT: return "FLOAT";
        case Tag::DOUBLE: return "DOUBLE";
        case Tag::STRING: return "STRING";
        case Tag::METHOD: return "METHOD";
        case Tag::GENERATORMETHOD: return "GENERATORMETHOD";
        case Tag::ACCESSOR: return "ACCESSOR";
        case Tag::METHODAFFILIATE: return "METHODAFFILIATE";
        case Tag::ARRAY_U1: return "ARRAY_U1";
        case Tag::ARRAY_U8: return "ARRAY_U8";
        case Tag::ARRAY_I8: return "ARRAY_I8";
        case Tag::ARRAY_U16: return "ARRAY_U16";
        case Tag::ARRAY_I16: return "ARRAY_I16";
        case Tag::ARRAY_U32: return "ARRAY_U32";
        case Tag::ARRAY_I32: return "ARRAY_I32";
        case Tag::ARRAY_U64: return "ARRAY_U64";
        case Tag::ARRAY_I64: return "ARRAY_I64";
        case Tag::ARRAY_F32: return "ARRAY_F32";
        case Tag::ARRAY_F64: return "ARRAY_F64";
        case Tag::ARRAY_STRING: return "ARRAY_STRING";
        case Tag::ASYNCGENERATORMETHOD: return "ASYNCGENERATORMETHOD";
        case Tag::LITERALBUFFERINDEX: return "LITERALBUFFERINDEX";
        case Tag::LITERALARRAY: return "LITERALARRAY";
        case Tag::BUILTINTYPEINDEX: return "BUILTINTYPEINDEX";
        case Tag::GETTER: return "GETTER";
        case Tag::SETTER: return "SETTER";
        case Tag::ETS_IMPLEMENTS: return "ETS_IMPLEMENTS";
        case Tag::NULLVALUE: return "NULLVALUE";
    }
    return "UNKNOWN";
}

const char *LiteralReferenceKind(panda::panda_file::LiteralTag tag)
{
    using Tag = panda::panda_file::LiteralTag;
    switch (tag) {
        case Tag::STRING:
        case Tag::ETS_IMPLEMENTS:
        case Tag::ARRAY_STRING:
            return "string";
        case Tag::METHOD:
        case Tag::GETTER:
        case Tag::SETTER:
        case Tag::GENERATORMETHOD:
        case Tag::ASYNCGENERATORMETHOD:
            return "method";
        case Tag::LITERALARRAY:
            return "literal-array";
        default:
            return nullptr;
    }
}

std::string FloatingText(std::uint64_t bits, std::uint32_t width)
{
    std::ostringstream stream;
    if (width == 32U) {
        const auto value = panda::bit_cast<float>(static_cast<std::uint32_t>(bits));
        if (std::isnan(value)) return "nan";
        if (std::isinf(value)) return std::signbit(value) ? "-infinity" : "+infinity";
        if (value == 0.0F && std::signbit(value)) return "-0";
        stream << std::setprecision(std::numeric_limits<float>::max_digits10) << value;
    } else {
        const auto value = panda::bit_cast<double>(bits);
        if (std::isnan(value)) return "nan";
        if (std::isinf(value)) return std::signbit(value) ? "-infinity" : "+infinity";
        if (value == 0.0 && std::signbit(value)) return "-0";
        stream << std::setprecision(std::numeric_limits<double>::max_digits10) << value;
    }
    return stream.str();
}

Json LiteralValue(std::size_t index, panda::panda_file::LiteralTag tag, std::uint64_t raw,
                  std::uint32_t bitWidth, bool isSigned, bool isFloat)
{
    Json value = {
        {"index", index},
        {"tag", {{"value", static_cast<std::uint8_t>(tag)}, {"name", LiteralTagName(tag)}}},
        {"bitWidth", bitWidth},
        {"encodedBitsHex", HexBits(raw, bitWidth)},
        {"unsignedValue", Decimal(raw)},
    };
    if (isSigned) {
        const auto shift = 64U - bitWidth;
        value["signedValue"] = std::to_string(static_cast<std::int64_t>(raw << shift) >> shift);
    }
    if (isFloat) {
        value["numberText"] = FloatingText(raw, bitWidth);
    }
    if (const auto *kind = LiteralReferenceKind(tag); kind != nullptr) {
        const File::EntityId id(static_cast<std::uint32_t>(raw));
        value["reference"] = {{"kind", kind},
                              {"entityId", id.IsValid() ? Json(Decimal(id.GetOffset())) : Json(nullptr)}};
    }
    return value;
}

bool IsArrayLiteralTag(panda::panda_file::LiteralTag tag)
{
    using Tag = panda::panda_file::LiteralTag;
    return tag >= Tag::ARRAY_U1 && tag <= Tag::ARRAY_STRING;
}

std::uint32_t ArrayElementWidth(panda::panda_file::LiteralTag tag)
{
    using Tag = panda::panda_file::LiteralTag;
    switch (tag) {
        case Tag::ARRAY_U1:
        case Tag::ARRAY_U8:
        case Tag::ARRAY_I8: return 8U;
        case Tag::ARRAY_U16:
        case Tag::ARRAY_I16: return 16U;
        case Tag::ARRAY_U32:
        case Tag::ARRAY_I32:
        case Tag::ARRAY_F32:
        case Tag::ARRAY_STRING: return 32U;
        case Tag::ARRAY_U64:
        case Tag::ARRAY_I64:
        case Tag::ARRAY_F64: return 64U;
        default: return 0U;
    }
}

bool IsSignedArrayTag(panda::panda_file::LiteralTag tag)
{
    using Tag = panda::panda_file::LiteralTag;
    return tag == Tag::ARRAY_I8 || tag == Tag::ARRAY_I16 || tag == Tag::ARRAY_I32 || tag == Tag::ARRAY_I64;
}

bool IsFloatArrayTag(panda::panda_file::LiteralTag tag)
{
    using Tag = panda::panda_file::LiteralTag;
    return tag == Tag::ARRAY_F32 || tag == Tag::ARRAY_F64;
}

std::uint64_t ReadLiteralBits(panda::Span<const std::uint8_t> *span, std::uint32_t width)
{
    if (width == 0U || width % 8U != 0U || width > 64U) {
        throw std::runtime_error("Unsupported literal bit width");
    }
    const auto byteWidth = static_cast<std::size_t>(width / 8U);
    if (span->Size() < byteWidth) {
        throw std::runtime_error("Literal value extends beyond the remaining ABC data");
    }
    switch (width) {
        case 8U: return panda::panda_file::helpers::Read<sizeof(std::uint8_t)>(span);
        case 16U: return panda::panda_file::helpers::Read<sizeof(std::uint16_t)>(span);
        case 32U: return panda::panda_file::helpers::Read<sizeof(std::uint32_t)>(span);
        case 64U: return panda::panda_file::helpers::Read<sizeof(std::uint64_t)>(span);
        default: throw std::runtime_error("Unsupported literal bit width");
    }
}

std::uint32_t ScalarWidth(panda::panda_file::LiteralTag tag)
{
    using Tag = panda::panda_file::LiteralTag;
    switch (tag) {
        case Tag::TAGVALUE:
        case Tag::BOOL:
        case Tag::ACCESSOR:
        case Tag::BUILTINTYPEINDEX:
        case Tag::NULLVALUE: return 8U;
        case Tag::METHODAFFILIATE: return 16U;
        case Tag::INTEGER:
        case Tag::FLOAT:
        case Tag::STRING:
        case Tag::METHOD:
        case Tag::GENERATORMETHOD:
        case Tag::ASYNCGENERATORMETHOD:
        case Tag::LITERALBUFFERINDEX:
        case Tag::LITERALARRAY:
        case Tag::GETTER:
        case Tag::SETTER:
        case Tag::ETS_IMPLEMENTS: return 32U;
        case Tag::DOUBLE: return 64U;
        default: return 0U;
    }
}

Json ReadLiteralArray(const File &file, File::EntityId id)
{
    if (!id.IsValid() || id.GetOffset() >= file.GetHeader()->file_size) {
        throw std::runtime_error("Literal array entity offset is outside the ABC file");
    }
    auto span = file.GetSpanFromId(id);
    const auto componentCount = static_cast<std::uint32_t>(ReadLiteralBits(&span, 32U));
    Json values = Json::array();
    bool complete = componentCount % 2U == 0U;
    for (std::size_t component = 0; complete && component < componentCount; component += 2U) {
        const auto tag = static_cast<panda::panda_file::LiteralTag>(ReadLiteralBits(&span, 8U));
        if (IsArrayLiteralTag(tag)) {
            const auto count = static_cast<std::uint32_t>(ReadLiteralBits(&span, 32U));
            const auto width = ArrayElementWidth(tag);
            const auto elementBytes = static_cast<std::size_t>(width / 8U);
            if (elementBytes == 0U || count > span.Size() / elementBytes) {
                throw std::runtime_error("Literal array payload extends beyond the remaining ABC data");
            }
            for (std::size_t index = 0; index < count; ++index) {
                const auto raw = ReadLiteralBits(&span, width);
                values.push_back(LiteralValue(index, tag, raw, width, IsSignedArrayTag(tag), IsFloatArrayTag(tag)));
            }
            component = componentCount;
            continue;
        }
        const auto width = ScalarWidth(tag);
        if (width == 0U) {
            complete = false;
            break;
        }
        const auto raw = ReadLiteralBits(&span, width);
        values.push_back(LiteralValue(values.size(), tag, raw, width, tag == panda::panda_file::LiteralTag::INTEGER,
                                      tag == panda::panda_file::LiteralTag::FLOAT ||
                                          tag == panda::panda_file::LiteralTag::DOUBLE));
    }
    return {{"entityId", Decimal(id.GetOffset())}, {"declaredComponentCount", componentCount},
            {"values", std::move(values)}, {"status", complete ? "decoded" : "partial"}};
}

const char *ReferenceKind(const FastInstruction &instruction, std::size_t index)
{
    using Flags = FastInstruction::Flags;
    if (instruction.IsIdMatchFlag(index, Flags::METHOD_ID)) {
        return "method";
    }
    if (instruction.IsIdMatchFlag(index, Flags::STRING_ID)) {
        return "string";
    }
    if (instruction.IsIdMatchFlag(index, Flags::LITERALARRAY_ID)) {
        return "literal-array";
    }
    return "unknown";
}

Json DecodeInstructions(const File &file, File::EntityId methodId,
                        const panda::panda_file::CodeDataAccessor &code, Json &diagnostics)
{
    Json instructions = Json::array();
    const auto *begin = code.GetInstructions();
    const auto codeSize = static_cast<std::size_t>(code.GetCodeSize());
    const auto *end = begin + codeSize;
    const auto baseOffset = file.GetIdFromPointer(begin).GetOffset();
    std::size_t pc = 0;
    while (pc < codeSize) {
        Instruction instruction(begin + pc, begin, end - 1U);
        if (!instruction.IsPrimaryOpcodeValid()) {
            diagnostics.push_back({
                {"code", "INVALID_PRIMARY_OPCODE"},
                {"fileOffset", Decimal(baseOffset + pc)},
                {"message", "The byte at this offset is not a valid primary opcode."},
            });
            break;
        }
        const auto opcode = instruction.GetOpcode();
        const auto format = instruction.GetFormat();
        const auto size = instruction.GetSize();
        if (!instruction.IsValid() || size == 0U || pc + size > codeSize) {
            diagnostics.push_back({
                {"code", "TRUNCATED_INSTRUCTION"},
                {"fileOffset", Decimal(baseOffset + pc)},
                {"message", "The decoded instruction extends beyond the code item."},
            });
            break;
        }
        FastInstruction operandsInstruction(begin + pc);
        const auto operandsFormat = operandsInstruction.GetFormat();
        const std::string formatName = FormatName(format);
        const auto vregWidths = OperandWidths(formatName, "V");
        const auto immediateWidths = OperandWidths(formatName, "IMM");
        const auto idWidths = OperandWidths(formatName, "ID");

        Json operands = Json::array();
        for (std::size_t index = 0; FastInstruction::HasVReg(operandsFormat, index); ++index) {
            const auto width = vregWidths.at(index);
            const auto raw = operandsInstruction.GetVReg(index);
            operands.push_back({{"kind", "vreg"}, {"index", index},
                                {"bitWidth", width}, {"encodedBitsHex", HexBits(raw, width)},
                                {"value", Decimal(raw)}});
        }
        for (std::size_t index = 0; FastInstruction::HasImm(operandsFormat, index); ++index) {
            const auto immediate = operandsInstruction.GetImmData(index);
            const auto width = immediateWidths.at(index);
            const auto mask = width == 64U ? std::numeric_limits<std::uint64_t>::max() : (1ULL << width) - 1ULL;
            const auto raw = static_cast<std::uint64_t>(operandsInstruction.GetImm64(index)) & mask;
            operands.push_back({{"kind", "immediate"}, {"index", index},
                                {"bitWidth", width}, {"encodedBitsHex", HexBits(raw, width)},
                                {"value", Decimal(raw)},
                                {"signedValue", std::to_string(immediate)}});
        }
        for (std::size_t index = 0; FastInstruction::HasId(operandsFormat, index); ++index) {
            const auto width = idWidths.at(index);
            const auto bytecodeId = operandsInstruction.GetId(index);
            const auto raw = bytecodeId.AsRawValue();
            const auto resolved = file.ResolveOffsetByIndex(methodId, bytecodeId.AsIndex());
            Json reference = {
                {"kind", ReferenceKind(operandsInstruction, index)},
                {"entityId", resolved.IsValid() ? Json(Decimal(resolved.GetOffset())) : Json(nullptr)},
            };
            operands.push_back({{"kind", "id"}, {"index", index},
                                {"bitWidth", width}, {"encodedBitsHex", HexBits(raw, width)},
                                {"value", Decimal(raw)}, {"reference", std::move(reference)}});
        }

        instructions.push_back({
            {"pc", Decimal(pc)},
            {"fileOffset", Decimal(baseOffset + pc)},
            {"size", static_cast<std::uint32_t>(size)},
            {"bytesBase64", Base64(begin + pc, size)},
            {"opcode", { {"value", static_cast<std::int64_t>(opcode)}, {"name", OpcodeName(opcode)} }},
            {"format", formatName},
            {"operands", std::move(operands)},
            {"canThrow", instruction.CanThrow()},
            {"terminator", instruction.IsTerminator()},
        });
        pc += size;
    }
    return {{"status", pc == codeSize ? "complete" : "partial"},
            {"decodedByteLength", Decimal(pc)},
            {"instructions", std::move(instructions)}};
}

Json ReadExceptions(const File &file, const File::EntityId methodId, panda::panda_file::CodeDataAccessor &code)
{
    Json tries = Json::array();
    code.EnumerateTryBlocks([&](panda::panda_file::CodeDataAccessor::TryBlock &tryBlock) {
        Json catches = Json::array();
        tryBlock.EnumerateCatchBlocks([&](const panda::panda_file::CodeDataAccessor::CatchBlock &catchBlock) {
            const auto handlerEnd = catchBlock.GetCodeSize() == 0U
                ? Json(nullptr)
                : Json(Decimal(static_cast<std::uint64_t>(catchBlock.GetHandlerPc()) + catchBlock.GetCodeSize()));
            Json catchValue = {
                {"typeIndex", Decimal(catchBlock.GetTypeIdx())},
                {"handler", { {"startPc", Decimal(catchBlock.GetHandlerPc())},
                               {"endPc", std::move(handlerEnd)} }},
            };
            if (catchBlock.GetTypeIdx() <= std::numeric_limits<File::Index>::max()) {
                const auto typeId = file.ResolveClassIndex(methodId, static_cast<File::Index>(catchBlock.GetTypeIdx()));
                catchValue["catchTypeEntityId"] = typeId.IsValid() ? Json(Decimal(typeId.GetOffset())) : Json(nullptr);
            } else {
                catchValue["catchTypeEntityId"] = nullptr;
            }
            catches.push_back(std::move(catchValue));
            return true;
        });
        tries.push_back({
            {"protected", { {"startPc", Decimal(tryBlock.GetStartPc())},
                             {"endPc", Decimal(static_cast<std::uint64_t>(tryBlock.GetStartPc()) +
                                               tryBlock.GetLength())} }},
            {"catches", std::move(catches)},
        });
        return true;
    });
    return tries;
}

Json DebugString(const File &file, File::EntityId id)
{
    return {{"entityId", Decimal(id.GetOffset())}, {"displayText", ReadMutf8(file.GetStringData(id))}};
}

Json DebugStringReference(File::EntityId id)
{
    return {{"entityId", Decimal(id.GetOffset())}};
}

class RawDebugHandler {
public:
    RawDebugHandler(const File &file, panda::panda_file::LineProgramState *state,
                    std::optional<File::EntityId> sourceFileId)
        : file_(file), state_(state), sourceFileId_(sourceFileId)
    {
    }

    panda::panda_file::LineProgramState *GetState() const { return state_; }

    void ProcessBegin() { AddPosition(); }

    void ProcessEnd()
    {
        for (auto &local : locals_) {
            if (local["endPcExclusive"].is_null()) local["endPcExclusive"] = Decimal(state_->GetAddress());
        }
    }

    bool HandleAdvanceLine(std::int32_t difference) const
    {
        state_->AdvanceLine(difference);
        return true;
    }

    bool HandleAdvancePc(std::uint32_t difference) const
    {
        state_->AdvancePc(difference);
        return true;
    }

    bool HandleSetFile(std::uint32_t id)
    {
        sourceFileId_ = File::EntityId(id);
        state_->SetFile(id);
        return true;
    }

    bool HandleSetSourceCode(std::uint32_t id)
    {
        sourceCodeId_ = File::EntityId(id);
        state_->SetSourceCode(id);
        return true;
    }

    bool HandleSetPrologueEnd() const { return true; }
    bool HandleSetEpilogueBegin() const { return true; }

    bool HandleStartLocal(std::int32_t reg, std::uint32_t nameId, std::uint32_t typeId)
    {
        return AddLocal(reg, nameId, typeId, std::nullopt);
    }

    bool HandleStartLocalExtended(std::int32_t reg, std::uint32_t nameId, std::uint32_t typeId,
                                  std::uint32_t signatureId)
    {
        return AddLocal(reg, nameId, typeId, signatureId);
    }

    bool HandleEndLocal(std::int32_t reg)
    {
        for (auto iter = locals_.rbegin(); iter != locals_.rend(); ++iter) {
            if ((*iter)["register"] == reg && (*iter)["endPcExclusive"].is_null()) {
                (*iter)["endPcExclusive"] = Decimal(state_->GetAddress());
                return true;
            }
        }
        partial_ = true;
        return true;
    }

    bool HandleSetColumn(std::int32_t column)
    {
        column_ = column;
        state_->SetColumn(column);
        return true;
    }

    bool HandleSpecialOpcode(std::uint32_t pcOffset, std::int32_t lineOffset)
    {
        state_->AdvancePc(pcOffset);
        state_->AdvanceLine(lineOffset);
        AddPosition();
        return true;
    }

    Json Result(File::EntityId debugInfoId, std::uint32_t lineStart) const
    {
        return {{"status", partial_ ? "partial" : "present"},
                {"entityId", Decimal(debugInfoId.GetOffset())},
                {"lineStart", lineStart},
                {"sourceFile", sourceFileId_.has_value() ? DebugString(file_, *sourceFileId_) : Json(nullptr)},
                // Source code can be very large and is shared by many methods. Keep
                // only its entity reference here; the string directory owns bytes/text.
                {"sourceCode", sourceCodeId_.has_value() ? DebugStringReference(*sourceCodeId_) : Json(nullptr)},
                {"positions", positions_}, {"localVariables", locals_}};
    }

private:
    bool AddLocal(std::int32_t reg, std::uint32_t nameId, std::uint32_t typeId,
                  std::optional<std::uint32_t> signatureId)
    {
        Json local = {{"register", reg}, {"startPc", Decimal(state_->GetAddress())},
                      {"endPcExclusive", nullptr}, {"name", DebugString(file_, File::EntityId(nameId))},
                      {"type", DebugString(file_, File::EntityId(typeId))}, {"typeSignature", nullptr}};
        if (signatureId.has_value()) local["typeSignature"] = DebugString(file_, File::EntityId(*signatureId));
        locals_.push_back(std::move(local));
        return true;
    }

    void AddPosition()
    {
        positions_.push_back({{"pc", Decimal(state_->GetAddress())}, {"line", state_->GetLine()},
                              {"column", column_.has_value() ? Json(*column_) : Json(nullptr)},
                              {"sourceFileEntityId", sourceFileId_.has_value()
                                  ? Json(Decimal(sourceFileId_->GetOffset())) : Json(nullptr)}});
    }

    const File &file_;
    panda::panda_file::LineProgramState *state_;
    std::optional<File::EntityId> sourceFileId_;
    std::optional<File::EntityId> sourceCodeId_;
    std::optional<std::int32_t> column_;
    Json positions_ = Json::array();
    Json locals_ = Json::array();
    bool partial_ {false};
};

Json ReadDebugInfo(const File &file, panda::panda_file::MethodDataAccessor &method,
                   std::optional<File::EntityId> sourceFileId)
{
    const auto debugInfoId = method.GetDebugInfoId();
    if (!debugInfoId.has_value()) {
        return {{"status", "absent"}, {"entityId", nullptr}, {"lineStart", nullptr},
                {"sourceFile", nullptr}, {"sourceCode", nullptr},
                {"positions", Json::array()}, {"localVariables", Json::array()}};
    }
    panda::panda_file::DebugInfoDataAccessor debug(file, *debugInfoId);
    auto constantPool = debug.GetConstantPool();
    panda::panda_file::LineProgramState state(file, sourceFileId.value_or(File::EntityId(0)),
                                               debug.GetLineStart(), constantPool);
    RawDebugHandler handler(file, &state, sourceFileId);
    panda::panda_file::LineNumberProgramProcessor<RawDebugHandler> processor(debug.GetLineNumberProgram(), &handler);
    processor.Process();
    return handler.Result(*debugInfoId, debug.GetLineStart());
}

Json ReadMethod(const File &file, panda::panda_file::MethodDataAccessor &method, Json &diagnostics,
                std::optional<File::EntityId> sourceFileId)
{
    Json debug;
    try {
        debug = ReadDebugInfo(file, method, sourceFileId);
    } catch (const std::exception &error) {
        debug = {{"status", "failed"}, {"entityId", nullptr}, {"lineStart", nullptr},
                 {"sourceFile", nullptr}, {"sourceCode", nullptr},
                 {"positions", Json::array()}, {"localVariables", Json::array()}};
        diagnostics.push_back({{"code", "DEBUG_INFO_DECODE_FAILED"},
                               {"fileOffset", Decimal(method.GetMethodId().GetOffset())},
                               {"message", error.what()}});
    }
    Json value = {
        {"entityId", Decimal(method.GetMethodId().GetOffset())},
        {"fileOffset", Decimal(method.GetMethodId().GetOffset())},
        {"name", ReadMutf8(method.GetName())},
        {"nameEntityId", Decimal(method.GetNameId().GetOffset())},
        {"classEntityId", Decimal(method.GetClassId().GetOffset())},
        {"protoEntityId", Decimal(method.GetProtoId().GetOffset())},
        {"accessFlags", Decimal(method.GetAccessFlags())},
        {"external", method.IsExternal()},
        {"code", nullptr},
        {"exceptions", Json::array()},
        {"debug", std::move(debug)},
    };
    const auto codeId = method.GetCodeId();
    if (!codeId.has_value()) {
        return value;
    }
    panda::panda_file::CodeDataAccessor code(file, *codeId);
    const auto *bytes = code.GetInstructions();
    const auto byteLength = code.GetCodeSize();
    const auto instructionOffset = file.GetIdFromPointer(bytes).GetOffset();
    value["code"] = {
        {"entityId", Decimal(codeId->GetOffset())},
        {"fileOffset", Decimal(codeId->GetOffset())},
        {"instructionFileOffset", Decimal(instructionOffset)},
        {"byteLength", Decimal(byteLength)},
        {"bytesBase64", Base64(bytes, byteLength)},
        {"numVregs", code.GetNumVregs()},
        {"numArgs", code.GetNumArgs()},
        {"declaredTryCount", code.GetTriesSize()},
        {"decode", DecodeInstructions(file, method.GetMethodId(), code, diagnostics)},
    };
    value["exceptions"] = ReadExceptions(file, method.GetMethodId(), code);
    return value;
}

class CatalogDebugHandler {
public:
    CatalogDebugHandler(panda::panda_file::LineProgramState *state,
                        std::optional<File::EntityId> sourceFileId)
        : state_(state), sourceFileId_(sourceFileId)
    {
    }

    panda::panda_file::LineProgramState *GetState() const { return state_; }
    void ProcessBegin() const {}
    void ProcessEnd() const {}
    bool HandleAdvanceLine(std::int32_t difference) const { state_->AdvanceLine(difference); return true; }
    bool HandleAdvancePc(std::uint32_t difference) const { state_->AdvancePc(difference); return true; }
    bool HandleSetFile(std::uint32_t id) { sourceFileId_ = File::EntityId(id); state_->SetFile(id); return true; }
    bool HandleSetSourceCode(std::uint32_t id) const { state_->SetSourceCode(id); return true; }
    bool HandleSetPrologueEnd() const { return true; }
    bool HandleSetEpilogueBegin() const { return true; }
    bool HandleStartLocal(std::int32_t, std::uint32_t, std::uint32_t) const { return true; }
    bool HandleStartLocalExtended(std::int32_t, std::uint32_t, std::uint32_t, std::uint32_t) const { return true; }
    bool HandleEndLocal(std::int32_t) const { return true; }
    bool HandleSetColumn(std::int32_t column) const { state_->SetColumn(column); return true; }
    bool HandleSpecialOpcode(std::uint32_t pcOffset, std::int32_t lineOffset) const
    {
        state_->AdvancePc(pcOffset); state_->AdvanceLine(lineOffset); return true;
    }
    std::optional<File::EntityId> SourceFileId() const { return sourceFileId_; }

private:
    panda::panda_file::LineProgramState *state_;
    std::optional<File::EntityId> sourceFileId_;
};

Json ReadCatalogDebug(const File &file, panda::panda_file::MethodDataAccessor &method,
                      std::optional<File::EntityId> sourceFileId)
{
    const auto debugInfoId = method.GetDebugInfoId();
    if (!debugInfoId.has_value()) return {{"sourceFile", nullptr}, {"lineStart", nullptr}};
    panda::panda_file::DebugInfoDataAccessor debug(file, *debugInfoId);
    auto constantPool = debug.GetConstantPool();
    panda::panda_file::LineProgramState state(file, sourceFileId.value_or(File::EntityId(0)),
                                               debug.GetLineStart(), constantPool);
    CatalogDebugHandler handler(&state, sourceFileId);
    panda::panda_file::LineNumberProgramProcessor<CatalogDebugHandler> processor(
        debug.GetLineNumberProgram(), &handler);
    processor.Process();
    const auto finalSourceFileId = handler.SourceFileId();
    return {{"sourceFile", finalSourceFileId.has_value()
                ? Json(ReadMutf8(file.GetStringData(*finalSourceFileId))) : Json(nullptr)},
            {"lineStart", debug.GetLineStart()}};
}

std::pair<std::size_t, bool> CountInstructions(const panda::panda_file::CodeDataAccessor &code)
{
    const auto *begin = code.GetInstructions();
    const auto codeSize = static_cast<std::size_t>(code.GetCodeSize());
    const auto *end = begin + codeSize;
    std::size_t count = 0;
    std::size_t pc = 0;
    while (pc < codeSize) {
        Instruction instruction(begin + pc, begin, end - 1U);
        if (!instruction.IsPrimaryOpcodeValid()) return {count, false};
        const auto size = instruction.GetSize();
        if (!instruction.IsValid() || size == 0U || pc + size > codeSize) return {count, false};
        pc += size;
        ++count;
    }
    return {count, pc == codeSize};
}

Json ReadCatalogMethod(const File &file, panda::panda_file::MethodDataAccessor &method,
                       std::optional<File::EntityId> sourceFileId)
{
    const auto debug = ReadCatalogDebug(file, method, sourceFileId);
    const auto codeId = method.GetCodeId();
    std::size_t instructionCount = 0;
    std::string byteLength = "0";
    bool instructionCountComplete = true;
    if (codeId.has_value()) {
        panda::panda_file::CodeDataAccessor code(file, *codeId);
        byteLength = Decimal(code.GetCodeSize());
        const auto count = CountInstructions(code);
        instructionCount = count.first;
        instructionCountComplete = count.second;
    }
    return {{"entityId", Decimal(method.GetMethodId().GetOffset())},
            {"classEntityId", Decimal(method.GetClassId().GetOffset())},
            {"name", ReadMutf8(method.GetName())},
            {"external", method.IsExternal()}, {"hasBody", codeId.has_value()},
            {"instructionCount", instructionCount}, {"instructionCountComplete", instructionCountComplete},
            {"totalCodeBytes", byteLength},
            {"debug", debug}};
}

Json ReadCatalogRecord(const File &file, File::EntityId classId)
{
    panda::panda_file::ClassDataAccessor klass(file, classId);
    bool hasModuleRecord = false;
    bool hasScopeNames = false;
    std::optional<std::uint32_t> moduleOffset;
    klass.EnumerateFields([&](panda::panda_file::FieldDataAccessor &field) {
        const auto name = ReadMutf8(file.GetStringData(field.GetNameId()));
        hasModuleRecord = hasModuleRecord || name == "moduleRecordIdx";
        hasScopeNames = hasScopeNames || name == "scopeNames";
        if (name == "moduleRecordIdx" && !field.IsExternal()) moduleOffset = field.GetValue<std::uint32_t>();
    });
    Json methods = Json::array();
    const auto sourceFileId = klass.GetSourceFileId();
    klass.EnumerateMethods([&](panda::panda_file::MethodDataAccessor &method) {
        methods.push_back(ReadCatalogMethod(file, method, sourceFileId));
    });
    Json bindings = nullptr;
    const auto &version = file.GetHeader()->version;
    if (moduleOffset.has_value() && (version == std::array<std::uint8_t, File::VERSION_SIZE> {12U, 0U, 6U, 0U} ||
                                    version == std::array<std::uint8_t, File::VERSION_SIZE> {13U, 0U, 1U, 0U} ||
                                    version == std::array<std::uint8_t, File::VERSION_SIZE> {24U, 0U, 0U, 0U})) {
        panda::panda_file::ModuleDataAccessor accessor(file, File::EntityId(*moduleOffset));
        const auto &requests = accessor.getRequestModules();
        Json imports = Json::array(); Json exports = Json::array();
        std::array<std::size_t, 5> counters {};
        std::string previousLocal; int localCell = -1;
        accessor.EnumerateModuleRecord([&](panda::panda_file::ModuleTag tag, std::uint32_t exported,
            std::uint32_t request, std::uint32_t imported, std::uint32_t local) {
            using Tag = panda::panda_file::ModuleTag;
            const auto index = counters[static_cast<std::size_t>(tag)]++;
            auto stringAt = [&](std::uint32_t id) { return ReadMutf8(file.GetStringData(File::EntityId(id))); };
            const auto requestName = tag == Tag::LOCAL_EXPORT ? std::string {} : stringAt(requests.at(request));
            if (tag == Tag::REGULAR_IMPORT || tag == Tag::NAMESPACE_IMPORT) {
                imports.push_back({{"kind", tag == Tag::REGULAR_IMPORT ? "regular" : "namespace"},
                    {"recordIndex", index}, {"localName", stringAt(local)},
                    {"importedName", tag == Tag::REGULAR_IMPORT ? stringAt(imported) : "*"}, {"moduleRequest", requestName}});
            } else if (tag == Tag::LOCAL_EXPORT) {
                const auto localName = stringAt(local);
                if (localCell < 0 || localName != previousLocal) { ++localCell; previousLocal = localName; }
                exports.push_back({{"kind", "local"}, {"recordIndex", index}, {"localCellIndex", localCell},
                    {"localName", localName}, {"exportedName", stringAt(exported)}, {"importedName", nullptr}, {"moduleRequest", nullptr}});
            } else {
                exports.push_back({{"kind", tag == Tag::INDIRECT_EXPORT ? "indirect" : "star"},
                    {"recordIndex", index}, {"localCellIndex", nullptr}, {"localName", nullptr},
                    {"exportedName", tag == Tag::INDIRECT_EXPORT ? stringAt(exported) : "*"},
                    {"importedName", tag == Tag::INDIRECT_EXPORT ? stringAt(imported) : "*"}, {"moduleRequest", requestName}});
            }
        });
        Json requestNames = Json::array();
        for (const auto id : requests) requestNames.push_back(ReadMutf8(file.GetStringData(File::EntityId(id))));
        bindings = {{"moduleRecordEntityId", Decimal(*moduleOffset)}, {"moduleRequests", std::move(requestNames)},
                    {"imports", std::move(imports)}, {"exports", std::move(exports)}};
    }
    return {{"entityId", Decimal(classId.GetOffset())}, {"name", ReadMutf8(klass.GetName())},
            {"external", file.IsExternal(classId)}, {"module", hasModuleRecord && hasScopeNames},
            {"methods", std::move(methods)}, {"moduleBindings", std::move(bindings)}};
}

std::string TypeName(const panda::panda_file::Type &type)
{
    std::ostringstream stream;
    stream << type;
    return stream.str();
}

Json ReadFieldValue(panda::panda_file::FieldDataAccessor &field, const panda::panda_file::Type &type)
{
    using TypeId = panda::panda_file::Type::TypeId;
    if (field.IsExternal()) {
        return nullptr;
    }
    std::optional<std::uint64_t> raw;
    if (type.GetId() == TypeId::I64 || type.GetId() == TypeId::U64 || type.GetId() == TypeId::F64) {
        const auto value = field.GetValue<std::uint64_t>();
        if (value.has_value()) raw = *value;
    } else if (type.GetId() == TypeId::REFERENCE) {
        const auto value = field.GetValue<File::EntityId>();
        if (value.has_value()) raw = value->GetOffset();
    } else {
        const auto value = field.GetValue<std::uint32_t>();
        if (value.has_value()) raw = *value;
    }
    if (!raw.has_value()) {
        return nullptr;
    }
    auto width = static_cast<std::uint32_t>(type.GetBitWidth());
    if (type.GetId() == TypeId::REFERENCE || type.GetId() == TypeId::TAGGED || width == 0U) width = 32U;
    if (width < 8U) width = 8U;
    Json value = {{"bitWidth", width}, {"valueBitsHex", HexBits(*raw, width)},
                  {"unsignedValue", Decimal(*raw)}};
    if (type.IsSigned() && !type.IsFloat()) {
        const auto shift = 64U - width;
        value["signedValue"] = std::to_string(static_cast<std::int64_t>(*raw << shift) >> shift);
    }
    if (type.IsFloat()) value["numberText"] = FloatingText(*raw, width);
    return value;
}

Json ReadField(const File &file, panda::panda_file::FieldDataAccessor &field)
{
    const auto name = ReadMutf8(file.GetStringData(field.GetNameId()));
    const auto rawType = field.GetType();
    const auto type = panda::panda_file::Type::GetTypeFromFieldEncoding(rawType);
    Json typeValue = {{"encoding", Decimal(rawType)}, {"name", TypeName(type)}, {"entityId", nullptr},
                      {"descriptor", nullptr}};
    if (type.IsReference()) {
        typeValue["entityId"] = Decimal(rawType);
        typeValue["descriptor"] = ReadMutf8(file.GetStringData(File::EntityId(rawType)));
    }
    auto fieldValue = ReadFieldValue(field, type);
    if (!fieldValue.is_null() && (name == "moduleRecordIdx" || name == "scopeNames")) {
        const auto id = File::EntityId(static_cast<std::uint32_t>(
            std::stoul(fieldValue["unsignedValue"].get<std::string>())));
        const auto &version = file.GetHeader()->version;
        const auto specializedModuleRecord = name == "moduleRecordIdx" &&
            (version == std::array<std::uint8_t, File::VERSION_SIZE> {12U, 0U, 6U, 0U} ||
             version == std::array<std::uint8_t, File::VERSION_SIZE> {13U, 0U, 1U, 0U});
        fieldValue["reference"] = {{"kind", specializedModuleRecord ? "module-record" : "literal-array"},
                                   {"entityId", id.IsValid() ? Json(Decimal(id.GetOffset())) : Json(nullptr)}};
    }
    return {{"entityId", Decimal(field.GetFieldId().GetOffset())},
            {"fileOffset", Decimal(field.GetFieldId().GetOffset())},
            {"name", name}, {"nameEntityId", Decimal(field.GetNameId().GetOffset())},
            {"classEntityId", Decimal(field.GetClassId().GetOffset())}, {"type", std::move(typeValue)},
            {"accessFlags", Decimal(field.GetAccessFlags())}, {"external", field.IsExternal()},
            {"value", std::move(fieldValue)}};
}

Json ReadClass(const File &file, File::EntityId classId, Json &diagnostics)
{
    panda::panda_file::ClassDataAccessor klass(file, classId);
    const auto sourceFileId = klass.GetSourceFileId();
    Json fields = Json::array();
    klass.EnumerateFields([&](panda::panda_file::FieldDataAccessor &field) {
        fields.push_back(ReadField(file, field));
    });
    Json methods = Json::array();
    klass.EnumerateMethods([&](panda::panda_file::MethodDataAccessor &method) {
        methods.push_back(ReadMethod(file, method, diagnostics, sourceFileId));
    });
    const auto hasModuleRecord = std::any_of(fields.begin(), fields.end(), [](const auto &field) {
        return field["name"] == "moduleRecordIdx";
    });
    const auto hasScopeNames = std::any_of(fields.begin(), fields.end(), [](const auto &field) {
        return field["name"] == "scopeNames";
    });
    return {
        {"entityId", Decimal(classId.GetOffset())},
        {"fileOffset", Decimal(classId.GetOffset())},
        {"name", ReadMutf8(klass.GetName())},
        {"external", file.IsExternal(classId)},
        {"accessFlags", Decimal(klass.GetAccessFlags())},
        {"module", hasModuleRecord && hasScopeNames},
        {"declaredFieldCount", klass.GetFieldsNumber()},
        {"fields", std::move(fields)},
        {"declaredMethodCount", klass.GetMethodsNumber()},
        {"methods", std::move(methods)},
    };
}

Json ReadRawString(const File &file, File::EntityId id)
{
    if (!id.IsValid() || id.GetOffset() >= file.GetHeader()->file_size) {
        throw std::runtime_error("String entity offset is outside the ABC file");
    }
    const auto data = file.GetStringData(id);
    const auto byteLength = panda::utf::Mutf8Size(data.data);
    return {
        {"entityId", Decimal(id.GetOffset())},
        {"utf16Length", data.utf16_length},
        {"ascii", data.is_ascii},
        {"mutf8BytesBase64", Base64(data.data, byteLength)},
        {"displayText", ReadMutf8(data)},
        {"decodeStatus", data.is_ascii ? "exact" : "lossy"},
    };
}

void CollectReferencedEntities(const Json &classes, std::set<std::uint32_t> &stringIds,
                               std::set<std::uint32_t> &literalArrayIds,
                               const std::array<std::uint8_t, File::VERSION_SIZE> &version, Json &diagnostics)
{
    for (const auto &klass : classes) {
        for (const auto &field : klass["fields"]) {
            stringIds.insert(static_cast<std::uint32_t>(std::stoul(field["nameEntityId"].get<std::string>())));
            if (!field["value"].is_null() && field["value"].contains("reference") &&
                field["value"]["reference"]["kind"] == "module-record" &&
                !field["value"]["reference"]["entityId"].is_null()) {
                diagnostics.push_back({{"code", "MODULE_RECORD_CONTENT_DEFERRED"},
                    {"fileOffset", field["value"]["reference"]["entityId"]},
                    {"message", "This ABC epoch stores the module record in its specialized binary layout."}});
            }
            if (!field["value"].is_null() && field["value"].contains("reference") &&
                !field["value"]["reference"]["entityId"].is_null() &&
                field["value"]["reference"]["kind"] == "literal-array") {
                const auto id = static_cast<std::uint32_t>(
                    std::stoul(field["value"]["reference"]["entityId"].get<std::string>()));
                literalArrayIds.insert(id);
            }
        }
        for (const auto &method : klass["methods"]) {
            stringIds.insert(static_cast<std::uint32_t>(std::stoul(method["nameEntityId"].get<std::string>())));
            const auto &debug = method["debug"];
            for (const auto *name : {"sourceFile", "sourceCode"}) {
                if (!debug[name].is_null()) stringIds.insert(static_cast<std::uint32_t>(
                    std::stoul(debug[name]["entityId"].get<std::string>())));
            }
            for (const auto &local : debug["localVariables"]) {
                for (const auto *name : {"name", "type", "typeSignature"}) {
                    if (!local[name].is_null()) stringIds.insert(static_cast<std::uint32_t>(
                        std::stoul(local[name]["entityId"].get<std::string>())));
                }
            }
            if (method["code"].is_null()) {
                continue;
            }
            for (const auto &instruction : method["code"]["decode"]["instructions"]) {
                for (const auto &operand : instruction["operands"]) {
                    if (operand["kind"] != "id" || operand["reference"]["entityId"].is_null()) {
                        continue;
                    }
                    const auto id = static_cast<std::uint32_t>(
                        std::stoul(operand["reference"]["entityId"].get<std::string>()));
                    if (operand["reference"]["kind"] == "string") {
                        stringIds.insert(id);
                    } else if (operand["reference"]["kind"] == "literal-array") {
                        literalArrayIds.insert(id);
                    }
                }
            }
        }
    }
}

void CollectLiteralReferences(const Json &literalArray, std::set<std::uint32_t> &stringIds,
                              std::set<std::uint32_t> &literalArrayIds)
{
    for (const auto &value : literalArray["values"]) {
        if (!value.contains("reference") || value["reference"]["entityId"].is_null()) {
            continue;
        }
        const auto id = static_cast<std::uint32_t>(
            std::stoul(value["reference"]["entityId"].get<std::string>()));
        if (value["reference"]["kind"] == "string") {
            stringIds.insert(id);
        } else if (value["reference"]["kind"] == "literal-array") {
            literalArrayIds.insert(id);
        }
    }
}

void CollectMethodReferences(const Json &method, std::set<std::uint32_t> &stringIds,
                             std::set<std::uint32_t> &literalArrayIds)
{
    stringIds.insert(static_cast<std::uint32_t>(std::stoul(method["nameEntityId"].get<std::string>())));
    const auto &debug = method["debug"];
    for (const auto *name : {"sourceFile", "sourceCode"}) {
        if (!debug[name].is_null()) {
            stringIds.insert(static_cast<std::uint32_t>(std::stoul(debug[name]["entityId"].get<std::string>())));
        }
    }
    for (const auto &local : debug["localVariables"]) {
        for (const auto *name : {"name", "type", "typeSignature"}) {
            if (!local[name].is_null()) {
                stringIds.insert(static_cast<std::uint32_t>(std::stoul(local[name]["entityId"].get<std::string>())));
            }
        }
    }
    if (method["code"].is_null()) return;
    for (const auto &instruction : method["code"]["decode"]["instructions"]) {
        for (const auto &operand : instruction["operands"]) {
            if (operand["kind"] != "id" || operand["reference"]["entityId"].is_null()) continue;
            const auto id = static_cast<std::uint32_t>(
                std::stoul(operand["reference"]["entityId"].get<std::string>()));
            if (operand["reference"]["kind"] == "string") stringIds.insert(id);
            else if (operand["reference"]["kind"] == "literal-array") literalArrayIds.insert(id);
        }
    }
}

void CollectFieldReferences(const Json &fields, std::set<std::uint32_t> &stringIds,
                            std::set<std::uint32_t> &literalArrayIds, Json &diagnostics)
{
    for (const auto &field : fields) {
        stringIds.insert(static_cast<std::uint32_t>(std::stoul(field["nameEntityId"].get<std::string>())));
        const auto &value = field["value"];
        if (value.is_null() || !value.contains("reference") || value["reference"]["entityId"].is_null()) continue;
        if (value["reference"]["kind"] == "module-record") {
            diagnostics.push_back({{"code", "MODULE_RECORD_CONTENT_DEFERRED"},
                {"fileOffset", value["reference"]["entityId"]},
                {"message", "This ABC epoch stores the module record in its specialized binary layout."}});
        } else if (value["reference"]["kind"] == "literal-array") {
            literalArrayIds.insert(static_cast<std::uint32_t>(
                std::stoul(value["reference"]["entityId"].get<std::string>())));
        }
    }
}

void WriteJsonFile(const std::filesystem::path &path, const Json &value)
{
    std::ofstream output(path, std::ios::binary | std::ios::trunc);
    if (!output) throw std::runtime_error("Unable to create shard file: " + path.string());
    output << value.dump(-1, ' ', false, Json::error_handler_t::replace) << '\n';
    if (!output) throw std::runtime_error("Unable to write shard file: " + path.string());
}

class PackedFunctionWriter {
public:
    explicit PackedFunctionWriter(std::filesystem::path outputRoot) : outputRoot_(std::move(outputRoot)) {}

    Json Write(const std::string &entityId, const Json &value)
    {
        std::ostringstream bucket;
        bucket << std::setw(3) << std::setfill('0') << (std::stoull(entityId) / 1000000ULL);
        const auto relativePath = std::filesystem::path("functions") / (bucket.str() + ".ndjson");
        auto &output = Stream(relativePath);
        const auto position = output.tellp();
        if (position < 0) throw std::runtime_error("Unable to locate function pack offset.");
        const auto payload = value.dump(-1, ' ', false, Json::error_handler_t::replace);
        output.write(payload.data(), static_cast<std::streamsize>(payload.size()));
        output.put('\n');
        if (!output) throw std::runtime_error("Unable to write function pack: " + relativePath.string());
        const auto offset = static_cast<std::uint64_t>(static_cast<std::streamoff>(position));
        return {{"path", relativePath.generic_string()}, {"offset", Decimal(offset)},
                {"byteSize", Decimal(payload.size() + 1U)}};
    }

    void Close()
    {
        for (auto &[path, output] : streams_) {
            output.flush();
            if (!output) throw std::runtime_error("Unable to flush function pack: " + path);
            output.close();
        }
        streams_.clear();
    }

private:
    std::ofstream &Stream(const std::filesystem::path &relativePath)
    {
        const auto key = relativePath.generic_string();
        const auto existing = streams_.find(key);
        if (existing != streams_.end()) return existing->second;
        const auto absolutePath = outputRoot_ / relativePath;
        std::filesystem::create_directories(absolutePath.parent_path());
        auto [entry, inserted] = streams_.try_emplace(key, absolutePath, std::ios::binary | std::ios::trunc);
        if (!inserted || !entry->second) {
            throw std::runtime_error("Unable to create function pack: " + absolutePath.string());
        }
        return entry->second;
    }

    std::filesystem::path outputRoot_;
    std::map<std::string, std::ofstream> streams_;
};

Json ReadClassSharded(const File &file, File::EntityId classId, Json &diagnostics,
                      PackedFunctionWriter &functionWriter, Json &functionShards,
                      std::set<std::uint32_t> &stringIds, std::set<std::uint32_t> &literalArrayIds)
{
    panda::panda_file::ClassDataAccessor klass(file, classId);
    const auto sourceFileId = klass.GetSourceFileId();
    Json fields = Json::array();
    klass.EnumerateFields([&](panda::panda_file::FieldDataAccessor &field) { fields.push_back(ReadField(file, field)); });
    CollectFieldReferences(fields, stringIds, literalArrayIds, diagnostics);
    Json methodEntityIds = Json::array();
    klass.EnumerateMethods([&](panda::panda_file::MethodDataAccessor &method) {
        auto value = ReadMethod(file, method, diagnostics, sourceFileId);
        CollectMethodReferences(value, stringIds, literalArrayIds);
        const auto entityId = value["entityId"].get<std::string>();
        const auto storage = functionWriter.Write(entityId, value);
        functionShards.push_back({{"entityId", entityId}, {"classEntityId", value["classEntityId"]},
                                  {"path", storage["path"]}, {"offset", storage["offset"]},
                                  {"byteSize", storage["byteSize"]}});
        methodEntityIds.push_back(entityId);
    });
    const auto hasModuleRecord = std::any_of(fields.begin(), fields.end(), [](const auto &field) {
        return field["name"] == "moduleRecordIdx";
    });
    const auto hasScopeNames = std::any_of(fields.begin(), fields.end(), [](const auto &field) {
        return field["name"] == "scopeNames";
    });
    return {{"entityId", Decimal(classId.GetOffset())}, {"fileOffset", Decimal(classId.GetOffset())},
            {"name", ReadMutf8(klass.GetName())}, {"external", file.IsExternal(classId)},
            {"accessFlags", Decimal(klass.GetAccessFlags())}, {"module", hasModuleRecord && hasScopeNames},
            {"declaredFieldCount", klass.GetFieldsNumber()}, {"fields", std::move(fields)},
            {"declaredMethodCount", klass.GetMethodsNumber()}, {"methodEntityIds", std::move(methodEntityIds)}};
}

Json AnalyzeSharded(const std::string &path, const std::filesystem::path &outputRoot)
{
    auto file = File::Open(path);
    if (!file) throw std::runtime_error("Unable to open ABC file.");
    std::filesystem::create_directories(outputRoot / "functions");
    const auto &header = *file->GetHeader();
    Json diagnostics = Json::array();
    std::error_code fileSizeError;
    const auto actualFileSize = std::filesystem::file_size(path, fileSizeError);
    Json classes = Json::array();
    Json functionShards = Json::array();
    PackedFunctionWriter functionWriter(outputRoot);
    std::set<std::uint32_t> stringIds;
    std::set<std::uint32_t> literalArrayIds;
    for (const auto classOffset : file->GetClasses()) {
        classes.push_back(ReadClassSharded(*file, File::EntityId(classOffset), diagnostics, functionWriter,
                                           functionShards, stringIds, literalArrayIds));
    }
    functionWriter.Close();
    std::set<std::uint32_t> pendingLiteralArrayIds = literalArrayIds;
    Json literalArrays = Json::array();
    while (!pendingLiteralArrayIds.empty()) {
        const auto current = pendingLiteralArrayIds.begin();
        const auto id = *current;
        pendingLiteralArrayIds.erase(current);
        try {
            auto decoded = ReadLiteralArray(*file, File::EntityId(id));
            std::set<std::uint32_t> discoveredLiteralArrayIds;
            CollectLiteralReferences(decoded, stringIds, discoveredLiteralArrayIds);
            for (const auto discoveredId : discoveredLiteralArrayIds) {
                if (literalArrayIds.insert(discoveredId).second) pendingLiteralArrayIds.insert(discoveredId);
            }
            literalArrays.push_back(std::move(decoded));
        } catch (const std::exception &error) {
            literalArrays.push_back({{"entityId", Decimal(id)}, {"declaredComponentCount", nullptr},
                                     {"values", Json::array()}, {"status", "partial"}});
            diagnostics.push_back({{"code", "LITERAL_ARRAY_DECODE_FAILED"}, {"fileOffset", Decimal(id)},
                                   {"message", error.what()}});
        }
    }
    Json strings = Json::array();
    for (const auto id : stringIds) {
        try {
            strings.push_back(ReadRawString(*file, File::EntityId(id)));
        } catch (const std::exception &error) {
            diagnostics.push_back({{"code", "STRING_DECODE_FAILED"}, {"fileOffset", Decimal(id)},
                                   {"message", error.what()}});
        }
    }
    WriteJsonFile(outputRoot / "strings.json", strings);
    WriteJsonFile(outputRoot / "literal-arrays.json", literalArrays);
    Json manifest = {{"schemaVersion", 1}, {"kind", "raw-shard-set-native"}, {"filePath", path},
        {"fileSize", Decimal(fileSizeError ? header.file_size : actualFileSize)},
        {"header", {{"magicBase64", Base64(header.magic.data(), header.magic.size())},
          {"checksum", Decimal(header.checksum)}, {"version", header.version},
          {"declaredFileSize", Decimal(header.file_size)},
          {"foreign", {{"offset", Decimal(header.foreign_off)}, {"size", Decimal(header.foreign_size)}}},
          {"classIndex", {{"count", header.num_classes}, {"offset", Decimal(header.class_idx_off)}}},
          {"lineNumberProgramIndex", {{"count", header.num_lnps}, {"offset", Decimal(header.lnp_idx_off)}}},
          {"literalArrayIndex", {{"count", header.num_literalarrays},
                                  {"offset", Decimal(header.literalarray_idx_off)}}},
          {"indexSection", {{"count", header.num_indexes}, {"offset", Decimal(header.index_section_off)}}}}},
        {"classes", std::move(classes)}, {"functionShards", std::move(functionShards)},
        {"stringsPath", "strings.json"}, {"literalArraysPath", "literal-arrays.json"},
        {"diagnostics", std::move(diagnostics)}};
    WriteJsonFile(outputRoot / "native-manifest.json", manifest);
    return {{"schemaVersion", 1}, {"kind", "raw-shard-set-result"},
            {"manifestPath", (outputRoot / "native-manifest.json").string()},
            {"functionShards", manifest["functionShards"].size()}};
}

Json Analyze(const std::string &path)
{
    auto file = File::Open(path);
    if (!file) {
        return {{"schemaVersion", 1}, {"kind", "raw-analysis"}, {"filePath", path},
                {"diagnostics", Json::array({{{"code", "OPEN_FAILED"}, {"message", "Unable to open ABC file."}}})}};
    }
    const auto &header = *file->GetHeader();
    Json diagnostics = Json::array();
    std::error_code fileSizeError;
    const auto actualFileSize = std::filesystem::file_size(path, fileSizeError);
    if (fileSizeError) {
        diagnostics.push_back({{"code", "FILE_SIZE_UNAVAILABLE"},
                               {"message", "Unable to read the physical ABC file size."}});
    }
    Json classes = Json::array();
    for (const auto classOffset : file->GetClasses()) {
        classes.push_back(ReadClass(*file, File::EntityId(classOffset), diagnostics));
    }
    std::set<std::uint32_t> stringIds;
    std::set<std::uint32_t> literalArrayIds;
    CollectReferencedEntities(classes, stringIds, literalArrayIds, header.version, diagnostics);
    std::set<std::uint32_t> pendingLiteralArrayIds = literalArrayIds;
    std::map<std::uint32_t, Json> decodedLiteralArrays;
    while (!pendingLiteralArrayIds.empty()) {
        const auto current = pendingLiteralArrayIds.begin();
        const auto id = *current;
        pendingLiteralArrayIds.erase(current);
        try {
            auto decoded = ReadLiteralArray(*file, File::EntityId(id));
            std::set<std::uint32_t> discoveredLiteralArrayIds;
            CollectLiteralReferences(decoded, stringIds, discoveredLiteralArrayIds);
            for (const auto discoveredId : discoveredLiteralArrayIds) {
                if (literalArrayIds.insert(discoveredId).second) pendingLiteralArrayIds.insert(discoveredId);
            }
            decodedLiteralArrays.emplace(id, std::move(decoded));
        } catch (const std::exception &error) {
            decodedLiteralArrays.emplace(id, Json {{"entityId", Decimal(id)}, {"declaredComponentCount", nullptr},
                                                   {"values", Json::array()}, {"status", "partial"}});
            diagnostics.push_back({{"code", "LITERAL_ARRAY_DECODE_FAILED"}, {"fileOffset", Decimal(id)},
                                   {"message", error.what()}});
        }
    }
    Json strings = Json::array();
    for (const auto id : stringIds) {
        try {
            strings.push_back(ReadRawString(*file, File::EntityId(id)));
        } catch (const std::exception &error) {
            diagnostics.push_back({{"code", "STRING_DECODE_FAILED"}, {"fileOffset", Decimal(id)},
                                   {"message", error.what()}});
        }
    }
    Json literalArrays = Json::array();
    for (auto &[id, value] : decodedLiteralArrays) {
        static_cast<void>(id);
        literalArrays.push_back(std::move(value));
    }
    return {
        {"schemaVersion", 1},
        {"kind", "raw-analysis"},
        {"filePath", path},
        {"fileSize", Decimal(fileSizeError ? header.file_size : actualFileSize)},
        {"header", {
            {"magicBase64", Base64(header.magic.data(), header.magic.size())},
            {"checksum", Decimal(header.checksum)},
            {"version", header.version},
            {"declaredFileSize", Decimal(header.file_size)},
            {"foreign", { {"offset", Decimal(header.foreign_off)}, {"size", Decimal(header.foreign_size)} }},
            {"classIndex", { {"count", header.num_classes}, {"offset", Decimal(header.class_idx_off)} }},
            {"lineNumberProgramIndex", { {"count", header.num_lnps}, {"offset", Decimal(header.lnp_idx_off)} }},
            {"literalArrayIndex", { {"count", header.num_literalarrays},
                                     {"offset", Decimal(header.literalarray_idx_off)} }},
            {"indexSection", { {"count", header.num_indexes}, {"offset", Decimal(header.index_section_off)} }},
        }},
        {"classes", std::move(classes)},
        {"strings", std::move(strings)},
        {"literalArrays", std::move(literalArrays)},
        {"diagnostics", std::move(diagnostics)},
    };
}

std::uint32_t RequestEntityId(const Json &request, const char *name)
{
    if (!request.contains(name) || !request[name].is_string()) {
        throw std::runtime_error(std::string(name) + " must be an unsigned decimal string");
    }
    const auto text = request[name].get<std::string>();
    if (text.empty() || (text.size() > 1U && text.front() == '0') ||
        !std::all_of(text.begin(), text.end(), [](unsigned char value) { return value >= '0' && value <= '9'; })) {
        throw std::runtime_error(std::string(name) + " must be a canonical unsigned decimal string");
    }
    std::size_t consumed = 0;
    const auto value = std::stoull(text, &consumed, 10);
    if (consumed != text.size() || value > std::numeric_limits<std::uint32_t>::max()) {
        throw std::runtime_error(std::string(name) + " is outside the ABC entity range");
    }
    return static_cast<std::uint32_t>(value);
}

std::size_t RequestPageNumber(const Json &request, const char *name, std::size_t fallback,
                              std::size_t maximum)
{
    if (!request.contains(name)) return fallback;
    if (!request[name].is_number_unsigned()) {
        throw std::runtime_error(std::string(name) + " must be a non-negative integer");
    }
    const auto value = request[name].get<std::uint64_t>();
    if (value > maximum) throw std::runtime_error(std::string(name) + " exceeds its maximum");
    return static_cast<std::size_t>(value);
}

Json ReadFunctionRecord(const File &file, std::uint32_t entityId, std::optional<File::EntityId> sourceFileId)
{
    Json diagnostics = Json::array();
    panda::panda_file::MethodDataAccessor methodAccessor(file, File::EntityId(entityId));
    auto method = ReadMethod(file, methodAccessor, diagnostics, sourceFileId);
    std::set<std::uint32_t> stringIds;
    std::set<std::uint32_t> literalArrayIds;
    CollectMethodReferences(method, stringIds, literalArrayIds);
    Json strings = Json::array();
    for (const auto id : stringIds) {
        try {
            strings.push_back(ReadRawString(file, File::EntityId(id)));
        } catch (const std::exception &error) {
            diagnostics.push_back({{"code", "STRING_DECODE_FAILED"}, {"fileOffset", Decimal(id)},
                                   {"message", error.what()}});
        }
    }
    Json literalReferences = Json::array();
    for (const auto id : literalArrayIds) literalReferences.push_back(Decimal(id));
    return {{"schemaVersion", 1}, {"kind", "raw-function-record"}, {"function", std::move(method)},
            {"referencedStrings", std::move(strings)},
            {"referencedLiteralArrayEntityIds", std::move(literalReferences)},
            {"diagnostics", std::move(diagnostics)}};
}

Json CopyExcept(const Json &source, const char *excluded)
{
    Json result = Json::object();
    for (auto item = source.begin(); item != source.end(); ++item) {
        if (item.key() != excluded) result[item.key()] = item.value();
    }
    return result;
}

Json ReadFunctionPage(const Json &record, std::size_t instructionOffset,
                      std::size_t instructionLimit, bool includeCodeBytes)
{
    Json response = {{"schemaVersion", 1}, {"kind", "raw-function-page"},
                     {"referencedStrings", record["referencedStrings"]},
                     {"referencedLiteralArrayEntityIds", record["referencedLiteralArrayEntityIds"]},
                     {"diagnostics", record["diagnostics"]}};
    const auto &fullMethod = record["function"];
    auto method = CopyExcept(fullMethod, "code");
    if (fullMethod["code"].is_null()) {
        method["code"] = nullptr;
    } else {
        const auto &fullCode = fullMethod["code"];
        auto code = CopyExcept(fullCode, "decode");
        const auto &fullDecode = fullCode["decode"];
        auto decode = CopyExcept(fullDecode, "instructions");
        const auto &instructions = fullDecode["instructions"];
        const auto total = instructions.size();
        const auto start = std::min(instructionOffset, total);
        const auto end = std::min(total, start + instructionLimit);
        Json page = Json::array();
        for (auto index = start; index < end; ++index) page.push_back(instructions[index]);
        decode["instructions"] = std::move(page);
        decode["page"] = {{"offset", start}, {"limit", instructionLimit}, {"returned", end - start},
                          {"total", total}, {"hasMore", end < total}};
        code["decode"] = std::move(decode);
        if (!includeCodeBytes) code.erase("bytesBase64");
        method["code"] = std::move(code);
    }
    response["function"] = std::move(method);
    return response;
}

int ServeRandomAccess(const std::string &path)
{
    std::ios::sync_with_stdio(false);
    std::cin.tie(nullptr);
    auto file = File::Open(path);
    if (!file) throw std::runtime_error("Unable to open ABC file.");
    const auto recordOffsets = file->GetClasses();
    std::set<std::uint32_t> validRecordIds;
    for (const auto classOffset : recordOffsets) validRecordIds.insert(classOffset);
    std::cout << Json({{"schemaVersion", 1}, {"kind", "raw-random-access-ready"},
                      {"protocolVersion", 2}, {"functionCount", nullptr}, {"enumeration", "lazy"},
                      {"fileSize", Decimal(file->GetHeader()->file_size)}})
                     .dump(-1, ' ', false, Json::error_handler_t::replace) << '\n' << std::flush;
    std::optional<std::uint32_t> cachedEntityId;
    std::optional<std::uint32_t> cachedRecordEntityId;
    std::optional<File::EntityId> cachedSourceFileId;
    std::set<std::uint32_t> cachedMethodIds;
    std::set<std::uint32_t> knownLiteralArrayIds;
    std::map<std::uint32_t, Json> cachedLiteralArrays;
    Json cachedRecord;
    std::string line;
    while (std::getline(std::cin, line)) {
        if (line.empty()) continue;
        Json requestId = nullptr;
        try {
            const auto request = Json::parse(line);
            if (!request.is_object()) throw std::runtime_error("request must be a JSON object");
            if (request.contains("requestId")) requestId = request["requestId"];
            const auto operation = request.value("operation", std::string {});
            if (operation == "close") {
                std::cout << Json({{"schemaVersion", 1}, {"kind", "raw-random-access-closed"},
                                  {"requestId", requestId}}).dump() << '\n' << std::flush;
                break;
            }
            if (operation == "read-literal-array") {
                const auto entityId = RequestEntityId(request, "entityId");
                if (knownLiteralArrayIds.find(entityId) == knownLiteralArrayIds.end()) {
                    throw std::runtime_error("entityId is not a literal array referenced by an opened function");
                }
                auto cached = cachedLiteralArrays.find(entityId);
                if (cached == cachedLiteralArrays.end()) {
                    cached = cachedLiteralArrays.emplace(entityId,
                        ReadLiteralArray(*file, File::EntityId(entityId))).first;
                }
                std::set<std::uint32_t> stringIds;
                std::set<std::uint32_t> nestedLiteralArrayIds;
                CollectLiteralReferences(cached->second, stringIds, nestedLiteralArrayIds);
                knownLiteralArrayIds.insert(nestedLiteralArrayIds.begin(), nestedLiteralArrayIds.end());
                Json strings = Json::array();
                Json diagnostics = Json::array();
                for (const auto stringId : stringIds) {
                    try {
                        strings.push_back(ReadRawString(*file, File::EntityId(stringId)));
                    } catch (const std::exception &error) {
                        diagnostics.push_back({{"code", "STRING_DECODE_FAILED"},
                            {"fileOffset", Decimal(stringId)}, {"message", error.what()}});
                    }
                }
                Json nested = Json::array();
                for (const auto id : nestedLiteralArrayIds) nested.push_back(Decimal(id));
                std::cout << Json({{"schemaVersion", 1}, {"kind", "raw-literal-array"},
                                  {"requestId", requestId}, {"literalArray", cached->second},
                                  {"referencedStrings", std::move(strings)},
                                  {"referencedLiteralArrayEntityIds", std::move(nested)},
                                  {"diagnostics", std::move(diagnostics)}})
                                 .dump(-1, ' ', false, Json::error_handler_t::replace) << '\n' << std::flush;
                continue;
            }
            if (operation == "enumerate-records-page") {
                if (request.contains("recordEntityId")) {
                    const auto recordId = RequestEntityId(request, "recordEntityId");
                    if (validRecordIds.find(recordId) == validRecordIds.end())
                        throw std::runtime_error("recordEntityId is not a record in this ABC file");
                    std::cout << Json({{"schemaVersion", 1}, {"kind", "raw-record-catalog-page"},
                                      {"requestId", requestId}, {"offset", 0}, {"limit", 1},
                                      {"returned", 1}, {"total", 1}, {"hasMore", false},
                                      {"records", Json::array({ReadCatalogRecord(*file, File::EntityId(recordId))})}})
                                     .dump(-1, ' ', false, Json::error_handler_t::replace) << '\n' << std::flush;
                    continue;
                }
                const auto offset = RequestPageNumber(request, "recordOffset", 0U,
                                                      std::numeric_limits<std::uint32_t>::max());
                const auto limit = RequestPageNumber(request, "recordLimit", 20U, 100U);
                if (limit == 0U) throw std::runtime_error("recordLimit must be greater than zero");
                const auto start = std::min(offset, recordOffsets.size());
                const auto end = std::min(recordOffsets.size(), start + limit);
                Json records = Json::array();
                for (auto index = start; index < end; ++index) {
                    records.push_back(ReadCatalogRecord(*file, File::EntityId(recordOffsets[index])));
                }
                std::cout << Json({{"schemaVersion", 1}, {"kind", "raw-record-catalog-page"},
                                  {"requestId", requestId}, {"offset", start}, {"limit", limit},
                                  {"returned", end - start}, {"total", recordOffsets.size()},
                                  {"hasMore", end < recordOffsets.size()}, {"records", std::move(records)}})
                                 .dump(-1, ' ', false, Json::error_handler_t::replace) << '\n' << std::flush;
                continue;
            }
            if (operation != "read-function-page") {
                throw std::runtime_error("unsupported random-access operation");
            }
            const auto entityId = RequestEntityId(request, "entityId");
            const auto recordEntityId = RequestEntityId(request, "recordEntityId");
            if (validRecordIds.find(recordEntityId) == validRecordIds.end()) {
                throw std::runtime_error("recordEntityId is not a record in this ABC file");
            }
            const auto offset = RequestPageNumber(request, "instructionOffset", 0U,
                                                  std::numeric_limits<std::uint32_t>::max());
            const auto limit = RequestPageNumber(request, "instructionLimit", 200U, 1000U);
            if (limit == 0U) throw std::runtime_error("instructionLimit must be greater than zero");
            if (request.contains("includeCodeBytes") && !request["includeCodeBytes"].is_boolean()) {
                throw std::runtime_error("includeCodeBytes must be boolean");
            }
            const auto includeBytes = request.value("includeCodeBytes", false);
            if (!cachedRecordEntityId.has_value() || *cachedRecordEntityId != recordEntityId) {
                panda::panda_file::ClassDataAccessor klass(*file, File::EntityId(recordEntityId));
                cachedSourceFileId = klass.GetSourceFileId();
                cachedMethodIds.clear();
                klass.EnumerateMethods([&](panda::panda_file::MethodDataAccessor &method) {
                    cachedMethodIds.insert(method.GetMethodId().GetOffset());
                });
                cachedRecordEntityId = recordEntityId;
                cachedEntityId.reset();
            }
            if (cachedMethodIds.find(entityId) == cachedMethodIds.end()) {
                throw std::runtime_error("entityId is not a function of recordEntityId");
            }
            if (!cachedEntityId.has_value() || *cachedEntityId != entityId) {
                cachedRecord = ReadFunctionRecord(*file, entityId, cachedSourceFileId);
                for (const auto &literalId : cachedRecord["referencedLiteralArrayEntityIds"]) {
                    knownLiteralArrayIds.insert(static_cast<std::uint32_t>(
                        std::stoul(literalId.get<std::string>())));
                }
                cachedEntityId = entityId;
            }
            auto response = ReadFunctionPage(cachedRecord, offset, limit, includeBytes);
            response["requestId"] = requestId;
            std::cout << response.dump(-1, ' ', false, Json::error_handler_t::replace) << '\n' << std::flush;
        } catch (const std::exception &error) {
            std::cout << Json({{"schemaVersion", 1}, {"kind", "raw-random-access-error"},
                              {"requestId", requestId}, {"code", "INVALID_RANDOM_ACCESS_REQUEST"},
                              {"message", error.what()}})
                             .dump(-1, ' ', false, Json::error_handler_t::replace) << '\n' << std::flush;
        }
    }
    return 0;
}

}  // namespace

int main(int argc, char **argv)
{
#ifdef _WIN32
    _setmode(_fileno(stdin), _O_BINARY);
    _setmode(_fileno(stdout), _O_BINARY);
#endif
    if (argc == 2 && std::strcmp(argv[1], "--api-check") == 0) {
        std::cout << Json({{"schemaVersion", 1}, {"kind", "backend-capabilities"}, {"backend", "raw"},
                          {"protocolVersion", 1}, {"apiVersion", 0}, {"status", "ready"},
                          {"capabilities", Json::array({"raw.metadata", "raw.instructions", "raw.exceptions",
                                                        "raw.randomAccess", "raw.instructionPaging",
                                                        "raw.lazyEntityOpen", "raw.literalArrayRandomAccess",
                                                        "mapping.entity"})}})
                         .dump(-1, ' ', false, Json::error_handler_t::replace) << '\n';
        return 0;
    }
    const bool serve = argc == 3 && std::strcmp(argv[1], "--serve") == 0;
    const bool sharded = argc == 4 && std::strcmp(argv[1], "--sharded") == 0;
    if (argc != 2 && !sharded && !serve) {
        std::cerr << "usage: arkr-raw-inspect <file.abc> | --serve <file.abc> | "
                     "--sharded <file.abc> <output-dir> | --api-check\n";
        return 2;
    }
    try {
        if (serve) return ServeRandomAccess(argv[2]);
        if (sharded) {
            std::cout << AnalyzeSharded(argv[2], argv[3]).dump(-1, ' ', false,
                Json::error_handler_t::replace) << '\n';
            return 0;
        }
        auto result = Analyze(argv[1]);
        const bool failed = result.contains("classes") == false;
        std::cout << result.dump(-1, ' ', false, Json::error_handler_t::replace) << '\n';
        return failed ? 1 : 0;
    } catch (const std::exception &error) {
        const auto *inputPath = sharded || serve ? argv[2] : argv[1];
        std::cout << Json({{"schemaVersion", 1}, {"kind", sharded ? "raw-shard-set-result" : "raw-analysis"},
                          {"filePath", inputPath},
                          {"diagnostics", Json::array({{{"code", "RAW_BACKEND_EXCEPTION"},
                                                       {"message", error.what()}}})}})
                             .dump(-1, ' ', false, Json::error_handler_t::replace) << '\n';
        return 1;
    }
}
