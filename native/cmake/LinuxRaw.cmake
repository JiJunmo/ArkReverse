set(ARKR_LINUX_RAW_SOURCE "${CMAKE_SOURCE_DIR}/artifacts/toolchains/linux-raw" CACHE PATH
  "Directory with the locked runtime_core, bounds, json and zlib source trees")
set(arkr_runtime "${ARKR_LINUX_RAW_SOURCE}/runtime_core")
set(arkr_bounds "${ARKR_LINUX_RAW_SOURCE}/bounds")
set(arkr_json "${ARKR_LINUX_RAW_SOURCE}/json")
set(arkr_zlib "${ARKR_LINUX_RAW_SOURCE}/zlib")
if(NOT EXISTS "${arkr_runtime}/isa/isa.yaml" OR NOT EXISTS "${arkr_bounds}/include/securec.h" OR
   NOT EXISTS "${arkr_json}/single_include/nlohmann/json.hpp" OR NOT EXISTS "${arkr_zlib}/contrib/minizip/unzip.h")
  message(FATAL_ERROR "Linux Raw sources are missing. Run node scripts/prepare-linux-raw.mjs first, or set ARKR_LINUX_RAW_SOURCE.")
endif()

string(TOLOWER "${CMAKE_SYSTEM_PROCESSOR}" arkr_processor)
if(arkr_processor MATCHES "^(x86_64|amd64)$")
  set(arkr_cpu PANDA_TARGET_AMD64)
  set(arkr_cpu_features libpandabase/arch/default/cpu_features.cpp)
elseif(arkr_processor MATCHES "^(aarch64|arm64)$")
  set(arkr_cpu PANDA_TARGET_ARM64)
  set(arkr_cpu_features libpandabase/arch/aarch64/cpu_features.cpp)
else()
  message(FATAL_ERROR "The Linux Raw backend supports x86_64 and ARM64. Found ${CMAKE_SYSTEM_PROCESSOR}.")
endif()

enable_language(C)
find_program(ARKR_RUBY_EXECUTABLE NAMES ruby REQUIRED)
find_package(Threads REQUIRED)

set(arkr_generated "${CMAKE_CURRENT_BINARY_DIR}/linux-raw")
file(MAKE_DIRECTORY "${arkr_generated}/generated")
file(CONFIGURE OUTPUT "${arkr_generated}/plugins.yaml" CONTENT "plugins: []\n")
set(arkr_generator "${arkr_runtime}/isa/gen.rb")

function(arkr_raw_header output template data requires)
  set(require_paths ${ARGN})
  add_custom_command(OUTPUT "${arkr_generated}/${output}"
    COMMAND "${ARKR_RUBY_EXECUTABLE}" "${arkr_generator}"
      --template "${arkr_runtime}/${template}" --data "${data}"
      --output "${arkr_generated}/${output}" --require "${requires}"
    DEPENDS "${arkr_generator}" "${arkr_runtime}/${template}" "${data}" ${require_paths}
    VERBATIM)
endfunction()

set(arkr_isapi "${arkr_runtime}/isa/isapi.rb")
set(arkr_file_isapi "${arkr_runtime}/libpandafile/pandafile_isapi.rb")
set(arkr_headers bytecode_instruction_enum_gen.h bytecode_instruction-inl_gen.h file_format_version.h)
foreach(header IN LISTS arkr_headers)
  arkr_raw_header("${header}" "libpandafile/templates/${header}.erb" "${arkr_runtime}/isa/isa.yaml"
    "${arkr_isapi},${arkr_file_isapi}" "${arkr_isapi}" "${arkr_file_isapi}")
endforeach()
arkr_raw_header(type.h libpandafile/templates/type.h.erb "${arkr_runtime}/libpandafile/types.yaml"
  "${arkr_runtime}/libpandafile/types.rb" "${arkr_runtime}/libpandafile/types.rb")
arkr_raw_header(source_lang_enum.h libpandafile/templates/source_lang_enum.h.erb "${arkr_generated}/plugins.yaml"
  "${arkr_runtime}/templates/plugin_options.rb" "${arkr_runtime}/templates/plugin_options.rb")
arkr_raw_header(generated/base_options.h templates/options/options.h.erb "${arkr_runtime}/libpandabase/options.yaml"
  "${arkr_runtime}/templates/common.rb" "${arkr_runtime}/templates/common.rb")
foreach(header IN ITEMS logger_enum_gen.h logger_impl_gen.inc)
  arkr_raw_header("${header}" "libpandabase/templates/${header}.erb" "${arkr_runtime}/libpandabase/templates/logger.yaml"
    "${arkr_runtime}/libpandabase/templates/logger.rb" "${arkr_runtime}/libpandabase/templates/logger.rb")
endforeach()
list(APPEND arkr_headers type.h source_lang_enum.h generated/base_options.h logger_enum_gen.h logger_impl_gen.inc)
list(TRANSFORM arkr_headers PREPEND "${arkr_generated}/")
add_custom_target(arkr-linux-raw-headers DEPENDS ${arkr_headers})

file(GLOB arkr_securec_sources CONFIGURE_DEPENDS "${arkr_bounds}/src/*.c")
add_library(arkr-linux-securec STATIC ${arkr_securec_sources})
target_include_directories(arkr-linux-securec PUBLIC "${arkr_bounds}/include")

# The pinned Minizip fork provides unzOpenFile/CloseFile for the ArkFile reader.
set(arkr_zlib_sources adler32.c compress.c crc32.c deflate.c gzclose.c gzlib.c gzread.c gzwrite.c
  infback.c inffast.c inflate.c inftrees.c trees.c uncompr.c zutil.c
  contrib/minizip/ioapi.c contrib/minizip/unzip.c contrib/minizip/zip.c)
list(TRANSFORM arkr_zlib_sources PREPEND "${arkr_zlib}/")
add_library(arkr-linux-zlib STATIC ${arkr_zlib_sources})
target_compile_definitions(arkr-linux-zlib PRIVATE HAVE_UNISTD_H=1 _LARGEFILE64_SOURCE=1)
target_include_directories(arkr-linux-zlib SYSTEM PUBLIC "${arkr_zlib}")

# Compile the reader's pinned ArkFile sources and their Unix support code without the compiler or VM.
set(arkr_raw_sources
  ${arkr_cpu_features}
  libpandabase/mem/arena_allocator.cpp
  libpandabase/mem/base_mem_stats.cpp
  libpandabase/mem/code_allocator.cpp
  libpandabase/mem/mem_config.cpp
  libpandabase/mem/pool_manager.cpp
  libpandabase/mem/pool_map.cpp
  libpandabase/os/filesystem.cpp
  libpandabase/os/native_stack.cpp
  libpandabase/os/property.cpp
  libpandabase/os/stackGuard.cpp
  libpandabase/os/stacktrace_stub.cpp
  libpandabase/os/time.cpp
  libpandabase/trace/trace.cpp
  libpandabase/utils/json_builder.cpp
  libpandabase/utils/json_parser.cpp
  libpandabase/utils/logger.cpp
  libpandabase/utils/perfMetrics.cpp
  libpandabase/utils/time.cpp
  libpandabase/utils/timers.cpp
  libpandabase/utils/type_converter.cpp
  libpandabase/utils/utf.cpp
  libpandabase/utils/workerQueue.cpp
  libpandafile/annotation_data_accessor.cpp
  libpandafile/class_data_accessor.cpp
  libpandafile/code_data_accessor.cpp
  libpandafile/debug_data_accessor.cpp
  libpandafile/debug_info_extractor.cpp
  libpandafile/field_data_accessor.cpp
  libpandafile/file.cpp
  libpandafile/file_format_version.cpp
  libpandafile/literal_data_accessor.cpp
  libpandafile/method_data_accessor.cpp
  libpandafile/method_handle_data_accessor.cpp
  libpandafile/module_data_accessor.cpp
  libziparchive/zip_archive.cpp
  platforms/unix/libpandabase/error.cpp
  platforms/unix/libpandabase/exec.cpp
  platforms/unix/libpandabase/file.cpp
  platforms/unix/libpandabase/filesystem.cpp
  platforms/unix/libpandabase/futex/fmutex.cpp
  platforms/unix/libpandabase/futex/mutex.cpp
  platforms/unix/libpandabase/library_loader_load.cpp
  platforms/unix/libpandabase/library_loader_resolve_symbol.cpp
  platforms/unix/libpandabase/mem.cpp
  platforms/unix/libpandabase/native_stack.cpp
  platforms/unix/libpandabase/property.cpp
  platforms/unix/libpandabase/thread.cpp
  platforms/unix/libpandabase/trace.cpp
)
list(TRANSFORM arkr_raw_sources PREPEND "${arkr_runtime}/")
add_library(arkr-linux-raw-runtime STATIC ${arkr_raw_sources})
add_dependencies(arkr-linux-raw-runtime arkr-linux-raw-headers)
set_target_properties(arkr-linux-raw-runtime PROPERTIES CXX_STANDARD 17 CXX_STANDARD_REQUIRED ON CXX_EXTENSIONS OFF)
target_compile_definitions(arkr-linux-raw-runtime PUBLIC PANDA_TARGET_LINUX PANDA_TARGET_UNIX
  PANDA_TARGET_64 ${arkr_cpu} PANDA_USE_FUTEX NDEBUG)
# gettid is available in the glibc-based Linux build environment.
set_source_files_properties("${arkr_runtime}/platforms/unix/libpandabase/thread.cpp"
  PROPERTIES COMPILE_DEFINITIONS HAVE_GETTID)
target_include_directories(arkr-linux-raw-runtime SYSTEM PUBLIC
  "${arkr_runtime}"
  "${arkr_runtime}/libpandafile"
  "${arkr_runtime}/libpandabase/include"
  "${arkr_runtime}/libpandabase/include/libpandabase"
  "${arkr_runtime}/libziparchive"
  "${arkr_runtime}/platforms"
  "${arkr_generated}"
  "${arkr_json}/single_include")
target_link_libraries(arkr-linux-raw-runtime PUBLIC arkr-linux-securec arkr-linux-zlib
  Threads::Threads "${CMAKE_DL_LIBS}" atomic)

add_executable(arkr-raw-inspect src/raw-inspect/main.cpp)
add_dependencies(arkr-raw-inspect arkr-linux-raw-headers)
set_target_properties(arkr-raw-inspect PROPERTIES CXX_STANDARD 17 CXX_STANDARD_REQUIRED ON CXX_EXTENSIONS OFF)
target_include_directories(arkr-raw-inspect PRIVATE "${CMAKE_CURRENT_SOURCE_DIR}/generated")
target_link_libraries(arkr-raw-inspect PRIVATE arkr-linux-raw-runtime)
