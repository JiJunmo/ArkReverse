#include <iostream>
#include <string_view>

#include "arkreverse/model/version.h"

int main(int argc, char **argv)
{
    const auto info = arkreverse::model::GetVersionInfo();
    const bool selfTest = argc == 2 && std::string_view(argv[1]) == "--self-test";

    std::cout << "{\"name\":\"" << info.name << "\",\"version\":\"" << info.version
              << "\",\"protocol\":\"" << info.protocolVersion << "\",\"status\":\"" << info.status
              << "\"}\n";

    if (selfTest && (info.name.empty() || info.protocolVersion.empty())) {
        return 1;
    }
    return 0;
}

