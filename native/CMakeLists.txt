add_library(arkr-model STATIC
  src/model/version.cpp
)

target_include_directories(arkr-model
  PUBLIC
    ${CMAKE_CURRENT_SOURCE_DIR}/include
)

target_compile_features(arkr-model PUBLIC cxx_std_17)
set_target_properties(arkr-model PROPERTIES CXX_EXTENSIONS OFF)

if(MSVC)
  target_compile_options(arkr-model PRIVATE /W4 /WX)
else()
  target_compile_options(arkr-model PRIVATE -Wall -Wextra -Wpedantic -Werror)
endif()

add_executable(arkr-native-hello src/hello/main.cpp)
target_link_libraries(arkr-native-hello PRIVATE arkr-model)
if(WIN32 AND NOT MSVC)
  target_link_options(arkr-native-hello PRIVATE -static)
endif()
if(WIN32)
  add_custom_command(TARGET arkr-native-hello POST_BUILD
    COMMAND ${CMAKE_COMMAND} -E copy_if_different
      "$<TARGET_FILE:arkr-native-hello>"
      "$<TARGET_FILE_DIR:arkr-native-hello>/arkr-native-hello"
  )
endif()

set(ARKR_ABCKIT_SDK
  "${CMAKE_SOURCE_DIR}/artifacts/sdk/openharmony-7.0-release-p0/darwin-arm64"
  CACHE PATH
  "Path to the exported macOS arm64 AbcKit SDK"
)

set(ARKR_OPENHARMONY_SOURCE
  "${CMAKE_SOURCE_DIR}/artifacts/toolchains/openharmony-7.0-release-p0/src"
  CACHE PATH
  "Path to the pinned OpenHarmony source tree used by native backends"
)
set(ARKR_OPENHARMONY_OUT "${ARKR_OPENHARMONY_SOURCE}/out/mac_arm64.release")

set(ARKR_MODERN_CLANG_SUPPRESSIONS)
if(CMAKE_CXX_COMPILER_ID MATCHES "Clang")
  include(CheckCXXCompilerFlag)
  foreach(warning IN ITEMS deprecated-literal-operator unnecessary-virtual-specifier)
    string(MAKE_C_IDENTIFIER "ARKR_CLANG_HAS_${warning}" warning_supported)
    check_cxx_compiler_flag("-W${warning}" ${warning_supported})
    if(${warning_supported})
      list(APPEND ARKR_MODERN_CLANG_SUPPRESSIONS "-Wno-${warning}")
    endif()
  endforeach()
endif()

if(APPLE AND EXISTS "${ARKR_ABCKIT_SDK}/include/libabckit/c/abckit.h" AND
   EXISTS "${ARKR_OPENHARMONY_SOURCE}/arkcompiler/runtime_core/static_core/compiler/optimizer/ir/inst.h")
  add_library(arkr-abckit-pc-bridge OBJECT
    src/abckit-inspect/pc_bridge.cpp
  )
  target_compile_features(arkr-abckit-pc-bridge PRIVATE cxx_std_17)
  set_target_properties(arkr-abckit-pc-bridge PROPERTIES CXX_EXTENSIONS OFF)
  target_compile_definitions(arkr-abckit-pc-bridge PRIVATE
    PANDA_TARGET_UNIX PANDA_TARGET_MACOS PANDA_TARGET_ARM64 PANDA_TARGET_64
    PANDA_WITH_ETS PANDA_WITH_COMPILER PANDA_WITH_BYTECODE_OPTIMIZER
    PANDA_32_BIT_MANAGED_POINTER NDEBUG
  )
  target_include_directories(arkr-abckit-pc-bridge PRIVATE
    "${ARKR_ABCKIT_SDK}/include"
    "${ARKR_OPENHARMONY_SOURCE}/arkcompiler/runtime_core/static_core/assembler"
    "${ARKR_OPENHARMONY_OUT}/gen/arkcompiler/runtime_core/static_core/assembler"
    "${ARKR_OPENHARMONY_SOURCE}/arkcompiler/runtime_core/static_core"
    "${ARKR_OPENHARMONY_SOURCE}/arkcompiler/runtime_core/static_core/compiler"
    "${ARKR_OPENHARMONY_SOURCE}/arkcompiler/runtime_core/static_core/runtime"
    "${ARKR_OPENHARMONY_SOURCE}/arkcompiler/runtime_core/static_core/libarkbase"
    "${ARKR_OPENHARMONY_SOURCE}/arkcompiler/runtime_core/static_core/libarkfile"
    "${ARKR_OPENHARMONY_SOURCE}/arkcompiler/runtime_core/arkplatform"
    "${ARKR_OPENHARMONY_SOURCE}/arkcompiler/runtime_core"
    "${ARKR_OPENHARMONY_SOURCE}/arkcompiler/runtime_core/libpandabase"
    "${ARKR_OPENHARMONY_SOURCE}/arkcompiler/runtime_core/libpandabase/include"
    "${ARKR_OPENHARMONY_SOURCE}/arkcompiler/runtime_core/libpandabase/include/libpandabase"
    "${ARKR_OPENHARMONY_SOURCE}/arkcompiler/runtime_core/libpandafile"
    "${ARKR_OPENHARMONY_SOURCE}/arkcompiler/runtime_core/platforms"
    "${ARKR_OPENHARMONY_SOURCE}/third_party/bounds_checking_function/include"
    "${ARKR_OPENHARMONY_OUT}/gen"
    "${ARKR_OPENHARMONY_OUT}/gen/arkcompiler/runtime_core/libpandabase/include"
    "${ARKR_OPENHARMONY_OUT}/gen/arkcompiler/runtime_core/libpandabase"
    "${ARKR_OPENHARMONY_OUT}/gen/arkcompiler/runtime_core/libpandafile"
    "${ARKR_OPENHARMONY_OUT}/gen/arkcompiler/runtime_core/libpandafile/include"
    "${ARKR_OPENHARMONY_OUT}/gen/arkcompiler/runtime_core/static_core/compiler/generated"
    "${ARKR_OPENHARMONY_OUT}/gen/arkcompiler/runtime_core/static_core/cross_values"
    "${ARKR_OPENHARMONY_OUT}/gen/arkcompiler/runtime_core/static_core/libarkbase/generated"
    "${ARKR_OPENHARMONY_OUT}/gen/arkcompiler/runtime_core/static_core/libarkbase/include"
    "${ARKR_OPENHARMONY_OUT}/gen/arkcompiler/runtime_core/static_core/libarkbase"
    "${ARKR_OPENHARMONY_OUT}/gen/arkcompiler/runtime_core/static_core"
    "${ARKR_OPENHARMONY_OUT}/gen/arkcompiler/runtime_core/static_core/runtime"
    "${ARKR_OPENHARMONY_OUT}/gen/arkcompiler/runtime_core/static_core/runtime/generated"
    "${ARKR_OPENHARMONY_OUT}/gen/arkcompiler/runtime_core/static_core/runtime/include"
    "${ARKR_OPENHARMONY_OUT}/gen/arkcompiler/runtime_core/static_core/runtime/asm_defines/generated"
    "${ARKR_OPENHARMONY_SOURCE}"
  )
  target_compile_options(arkr-abckit-pc-bridge PRIVATE
    -Wall -Wextra -Wpedantic -Werror
    -Wno-unused-parameter -Wno-invalid-offsetof ${ARKR_MODERN_CLANG_SUPPRESSIONS}
  )

  add_executable(arkr-abckit-inspect
    src/abckit-inspect/main.cpp
    src/abckit-inspect/function_bridge.cpp
    $<TARGET_OBJECTS:arkr-abckit-pc-bridge>
  )
  target_compile_features(arkr-abckit-inspect PRIVATE cxx_std_17)
  set_target_properties(arkr-abckit-inspect PROPERTIES
    CXX_EXTENSIONS OFF
    BUILD_RPATH "@loader_path/../lib"
  )
  target_include_directories(arkr-abckit-inspect PRIVATE
    "${ARKR_ABCKIT_SDK}/include"
    "${ARKR_OPENHARMONY_SOURCE}"
    "${ARKR_OPENHARMONY_SOURCE}/arkcompiler/runtime_core"
    "${ARKR_OPENHARMONY_SOURCE}/arkcompiler/runtime_core/assembler"
    "${ARKR_OPENHARMONY_SOURCE}/arkcompiler/runtime_core/static_core"
    "${ARKR_OPENHARMONY_SOURCE}/arkcompiler/runtime_core/static_core/compiler"
    "${ARKR_OPENHARMONY_SOURCE}/arkcompiler/runtime_core/static_core/runtime"
    "${ARKR_OPENHARMONY_SOURCE}/arkcompiler/runtime_core/libpandabase"
    "${ARKR_OPENHARMONY_SOURCE}/arkcompiler/runtime_core/libpandabase/include"
    "${ARKR_OPENHARMONY_SOURCE}/arkcompiler/runtime_core/libpandabase/include/libpandabase"
    "${ARKR_OPENHARMONY_SOURCE}/arkcompiler/runtime_core/libpandafile"
    "${ARKR_OPENHARMONY_SOURCE}/arkcompiler/runtime_core/platforms"
    "${ARKR_OPENHARMONY_SOURCE}/third_party/bounds_checking_function/include"
    "${ARKR_OPENHARMONY_OUT}/gen"
    "${ARKR_OPENHARMONY_OUT}/gen/arkcompiler/runtime_core/libpandabase/include"
    "${ARKR_OPENHARMONY_OUT}/gen/arkcompiler/runtime_core/libpandabase"
    "${ARKR_OPENHARMONY_OUT}/gen/arkcompiler/runtime_core/libpandafile"
    "${ARKR_OPENHARMONY_OUT}/gen/arkcompiler/runtime_core/libpandafile/include"
    "${ARKR_OPENHARMONY_OUT}/gen/arkcompiler/runtime_core/assembler"
    "${ARKR_OPENHARMONY_OUT}/gen/arkcompiler/runtime_core/static_core/compiler/generated"
    "${ARKR_OPENHARMONY_OUT}/gen/arkcompiler/runtime_core/static_core"
    "${ARKR_OPENHARMONY_OUT}/gen/arkcompiler/runtime_core/static_core/runtime"
    "${CMAKE_CURRENT_SOURCE_DIR}/generated"
  )
  target_link_libraries(arkr-abckit-inspect PRIVATE "${ARKR_ABCKIT_SDK}/lib/libabckit.so")
  target_compile_definitions(arkr-abckit-inspect PRIVATE
    PANDA_TARGET_UNIX PANDA_TARGET_MACOS PANDA_TARGET_ARM64 PANDA_TARGET_64 NDEBUG
  )
  target_compile_options(arkr-abckit-inspect PRIVATE
    -Wall -Wextra -Wpedantic -Werror -Wno-unused-parameter ${ARKR_MODERN_CLANG_SUPPRESSIONS}
  )
  add_custom_command(TARGET arkr-abckit-inspect POST_BUILD
    COMMAND ${CMAKE_COMMAND} -E copy_directory
      "${ARKR_ABCKIT_SDK}/lib"
      "$<TARGET_FILE_DIR:arkr-abckit-inspect>/../lib"
  )
endif()

set(ARKR_RAW_RUNTIME_INCLUDE "${ARKR_ABCKIT_SDK}/raw/include")
set(ARKR_RAW_RUNTIME_LIBRARY "${ARKR_ABCKIT_SDK}/lib/libarkr_raw_runtime.a")
set(ARKR_RAW_SECUREC_LIBRARY "${ARKR_ABCKIT_SDK}/lib/libarkr_securec.a")

if(APPLE AND CMAKE_SYSTEM_PROCESSOR MATCHES "^(arm64|aarch64)$" AND
   EXISTS "${ARKR_RAW_RUNTIME_LIBRARY}" AND EXISTS "${ARKR_RAW_SECUREC_LIBRARY}")
  add_executable(arkr-raw-inspect src/raw-inspect/main.cpp)
  target_compile_features(arkr-raw-inspect PRIVATE cxx_std_17)
  set_target_properties(arkr-raw-inspect PROPERTIES
    CXX_EXTENSIONS OFF
    BUILD_RPATH "@loader_path/../lib"
  )
  target_compile_definitions(arkr-raw-inspect PRIVATE
    PANDA_TARGET_UNIX PANDA_TARGET_MACOS PANDA_TARGET_ARM64 PANDA_TARGET_64 NDEBUG
  )
  target_include_directories(arkr-raw-inspect PRIVATE
    "${ARKR_RAW_RUNTIME_INCLUDE}/runtime_core"
    "${ARKR_RAW_RUNTIME_INCLUDE}/runtime_core/libpandafile"
    "${ARKR_RAW_RUNTIME_INCLUDE}/runtime_core/libpandabase/include"
    "${ARKR_RAW_RUNTIME_INCLUDE}/runtime_core/libpandabase/include/libpandabase"
    "${ARKR_RAW_RUNTIME_INCLUDE}/runtime_core/platforms"
    "${ARKR_RAW_RUNTIME_INCLUDE}/generated"
    "${ARKR_RAW_RUNTIME_INCLUDE}/bounds/include"
    "${ARKR_RAW_RUNTIME_INCLUDE}/json/single_include"
    "${CMAKE_CURRENT_SOURCE_DIR}/generated"
  )
  target_link_libraries(arkr-raw-inspect PRIVATE
    "${ARKR_RAW_RUNTIME_LIBRARY}"
    "${ARKR_RAW_SECUREC_LIBRARY}"
    "${ARKR_ABCKIT_SDK}/lib/libshared_libz.dylib"
  )
  target_compile_options(arkr-raw-inspect PRIVATE
    -Wall -Wextra -Wpedantic -Werror
    -Wno-unused-parameter ${ARKR_MODERN_CLANG_SUPPRESSIONS}
  )
  add_custom_command(TARGET arkr-raw-inspect POST_BUILD
    COMMAND ${CMAKE_COMMAND} -E make_directory "$<TARGET_FILE_DIR:arkr-raw-inspect>/../lib"
    COMMAND ${CMAKE_COMMAND} -E copy_if_different
      "${ARKR_ABCKIT_SDK}/lib/libshared_libz.dylib"
      "$<TARGET_FILE_DIR:arkr-raw-inspect>/../lib/libshared_libz.dylib"
  )
elseif(APPLE AND CMAKE_SYSTEM_PROCESSOR MATCHES "^(arm64|aarch64)$" AND
   EXISTS "${ARKR_OPENHARMONY_OUT}/obj/arkcompiler/runtime_core/libpandafile/libarkfile_frontend_set_static/file.o")
  file(GLOB_RECURSE ARKR_RAW_OBJECTS CONFIGURE_DEPENDS
    "${ARKR_OPENHARMONY_OUT}/obj/arkcompiler/runtime_core/libpandafile/*.o"
    "${ARKR_OPENHARMONY_OUT}/obj/arkcompiler/runtime_core/libpandabase/*.o"
    "${ARKR_OPENHARMONY_OUT}/obj/arkcompiler/runtime_core/platforms/unix/libpandabase/*.o"
    "${ARKR_OPENHARMONY_OUT}/obj/arkcompiler/runtime_core/libziparchive/*.o"
  )
  list(FILTER ARKR_RAW_OBJECTS INCLUDE REGEX "_frontend_set_static/[^/]+\\.o$")
  add_executable(arkr-raw-inspect src/raw-inspect/main.cpp ${ARKR_RAW_OBJECTS})
  target_compile_features(arkr-raw-inspect PRIVATE cxx_std_17)
  set_target_properties(arkr-raw-inspect PROPERTIES CXX_EXTENSIONS OFF)
  target_compile_definitions(arkr-raw-inspect PRIVATE
    PANDA_TARGET_UNIX PANDA_TARGET_MACOS PANDA_TARGET_ARM64 PANDA_TARGET_64 NDEBUG
  )
  target_include_directories(arkr-raw-inspect PRIVATE
    "${ARKR_OPENHARMONY_SOURCE}"
    "${ARKR_OPENHARMONY_SOURCE}/arkcompiler/runtime_core"
    "${ARKR_OPENHARMONY_SOURCE}/arkcompiler/runtime_core/libpandabase/include"
    "${ARKR_OPENHARMONY_SOURCE}/arkcompiler/runtime_core/libpandabase/include/libpandabase"
    "${ARKR_OPENHARMONY_SOURCE}/arkcompiler/runtime_core/libpandabase"
    "${ARKR_OPENHARMONY_SOURCE}/arkcompiler/runtime_core/platforms"
    "${ARKR_OPENHARMONY_SOURCE}/arkcompiler/runtime_core/libpandafile"
    "${ARKR_OPENHARMONY_SOURCE}/arkcompiler/runtime_core/libziparchive"
    "${ARKR_OPENHARMONY_SOURCE}/third_party/bounds_checking_function/include"
    "${ARKR_OPENHARMONY_SOURCE}/third_party/json/include"
    "${ARKR_OPENHARMONY_OUT}/gen"
    "${ARKR_OPENHARMONY_OUT}/gen/arkcompiler/runtime_core/libpandabase/include"
    "${ARKR_OPENHARMONY_OUT}/gen/arkcompiler/runtime_core/libpandabase"
    "${ARKR_OPENHARMONY_OUT}/gen/arkcompiler/runtime_core/libpandafile"
    "${ARKR_OPENHARMONY_OUT}/gen/arkcompiler/runtime_core/libpandafile/include"
    "${CMAKE_CURRENT_SOURCE_DIR}/generated"
  )
  target_link_libraries(arkr-raw-inspect PRIVATE
    "${ARKR_OPENHARMONY_OUT}/obj/build/third_party_gn/bounds_checking_function/libsec_static.a"
    "${ARKR_OPENHARMONY_OUT}/obj/build/third_party_gn/zlib/libz.a"
  )
  target_compile_options(arkr-raw-inspect PRIVATE
    -Wall -Wextra -Wpedantic -Werror
    -Wno-unused-parameter ${ARKR_MODERN_CLANG_SUPPRESSIONS}
  )
elseif(CMAKE_SYSTEM_NAME STREQUAL "Linux")
  include(cmake/LinuxRaw.cmake)
elseif(WIN32)
  set(ARKR_WIN32_RAW_SDK
    "${CMAKE_SOURCE_DIR}/artifacts/sdk/openharmony-7.0-release-p0/win32-x64"
    CACHE PATH
    "Path to the exported Windows x64 Raw runtime SDK"
  )
  set(ARKR_WIN32_RAW_INCLUDE "${ARKR_WIN32_RAW_SDK}/raw/include")
  set(ARKR_WIN32_RAW_RUNTIME_LIBRARY "${ARKR_WIN32_RAW_SDK}/lib/libarkr_raw_runtime.a")
  set(ARKR_WIN32_RAW_SECUREC_LIBRARY "${ARKR_WIN32_RAW_SDK}/lib/libarkr_securec.a")
  set(ARKR_WIN32_RAW_ZLIB_LIBRARY "${ARKR_WIN32_RAW_SDK}/lib/libz.a")

  if(EXISTS "${ARKR_WIN32_RAW_RUNTIME_LIBRARY}" AND
     EXISTS "${ARKR_WIN32_RAW_SECUREC_LIBRARY}" AND
     EXISTS "${ARKR_WIN32_RAW_ZLIB_LIBRARY}")
    add_executable(arkr-raw-inspect src/raw-inspect/main.cpp)
    target_compile_features(arkr-raw-inspect PRIVATE cxx_std_17)
    set_target_properties(arkr-raw-inspect PROPERTIES CXX_EXTENSIONS OFF)
    target_compile_definitions(arkr-raw-inspect PRIVATE
      PANDA_TARGET_WINDOWS PANDA_TARGET_64 PANDA_TARGET_AMD64 PANDA_USE_32_BIT_POINTER NDEBUG
    )
    target_include_directories(arkr-raw-inspect PRIVATE
      "${ARKR_WIN32_RAW_INCLUDE}/runtime_core"
      "${ARKR_WIN32_RAW_INCLUDE}/runtime_core/libpandafile"
      "${ARKR_WIN32_RAW_INCLUDE}/runtime_core/libpandabase"
      "${ARKR_WIN32_RAW_INCLUDE}/runtime_core/libpandabase/include"
      "${ARKR_WIN32_RAW_INCLUDE}/runtime_core/libpandabase/include/libpandabase"
      "${ARKR_WIN32_RAW_INCLUDE}/runtime_core/platforms"
      "${ARKR_WIN32_RAW_INCLUDE}/runtime_core/libziparchive"
      "${ARKR_WIN32_RAW_INCLUDE}/generated"
      "${ARKR_WIN32_RAW_INCLUDE}/generated/include"
      "${ARKR_WIN32_RAW_INCLUDE}/bounds/include"
      "${ARKR_WIN32_RAW_INCLUDE}/json/single_include"
      "${CMAKE_CURRENT_SOURCE_DIR}/generated"
    )
    target_link_libraries(arkr-raw-inspect PRIVATE
      "${ARKR_WIN32_RAW_RUNTIME_LIBRARY}"
      "${ARKR_WIN32_RAW_SECUREC_LIBRARY}"
      "${ARKR_WIN32_RAW_ZLIB_LIBRARY}"
      pthread
    )
    if(NOT MSVC)
      target_compile_options(arkr-raw-inspect PRIVATE
        -Wall -Wextra -Wpedantic -Werror
        -Wno-unused-parameter -Wno-invalid-offsetof -Wno-deprecated-literal-operator -Wno-inconsistent-dllimport
      )
      target_link_options(arkr-raw-inspect PRIVATE -static)
    endif()
    add_custom_command(TARGET arkr-raw-inspect POST_BUILD
      COMMAND ${CMAKE_COMMAND} -E copy_if_different
        "$<TARGET_FILE:arkr-raw-inspect>"
        "$<TARGET_FILE_DIR:arkr-raw-inspect>/arkr-raw-inspect"
    )
  endif()
endif()

if(BUILD_TESTING)
  add_executable(arkr-model-test tests/version_test.cpp)
  target_link_libraries(arkr-model-test PRIVATE arkr-model)
  add_test(NAME arkr-model-version COMMAND arkr-model-test)
  add_test(NAME arkr-native-hello-output COMMAND arkr-native-hello --self-test)
  if(TARGET arkr-abckit-inspect)
    add_test(NAME arkr-abckit-api-ready COMMAND arkr-abckit-inspect --api-check)
  endif()
  if(TARGET arkr-raw-inspect)
    add_test(NAME arkr-raw-api-ready COMMAND arkr-raw-inspect --api-check)
    add_test(NAME arkr-raw-inspect-usage COMMAND arkr-raw-inspect)
    set_tests_properties(arkr-raw-inspect-usage PROPERTIES WILL_FAIL TRUE)
  endif()
endif()
