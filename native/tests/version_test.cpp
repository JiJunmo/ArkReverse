#include <cassert>

#include "arkreverse/model/version.h"

int main()
{
    constexpr auto info = arkreverse::model::GetVersionInfo();
    static_assert(info.name == "ArkReverse");
    static_assert(info.version == "0.3.0");
    static_assert(info.protocolVersion == "1.0");
    assert(info.status == "engineering-baseline");
    return 0;
}

