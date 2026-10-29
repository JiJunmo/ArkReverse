#include "arkreverse/model/version.h"

namespace arkreverse::model {

static_assert(GetVersionInfo().protocolVersion == "1.0");

}  // namespace arkreverse::model

