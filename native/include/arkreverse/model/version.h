#pragma once

#include <string_view>

namespace arkreverse::model {

struct VersionInfo final {
    std::string_view name;
    std::string_view version;
    std::string_view protocolVersion;
    std::string_view status;
};

[[nodiscard]] constexpr VersionInfo GetVersionInfo() noexcept
{
    return {"ArkReverse", "0.1.0", "1.0", "engineering-baseline"};
}

}  // namespace arkreverse::model

