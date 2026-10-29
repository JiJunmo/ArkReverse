# OpenHarmony 7.0 Release P0 local patches

`scripts/apply-toolchain-patches.mjs` applies these narrowly scoped compatibility changes before the macOS AbcKit build.

## `disable-unsafe-dynamic-hierarchy-dump`

The dynamic adapter calls `DumpHierarchy(file)` after constructing metadata wrappers. The call is guarded as debug logging, but debug logging is enabled in the distributed build and the walker uses unchecked `std::get` access through `GetDynFunction`. A recent real merged HarmonyOS ABC reaches a valid mixed wrapper shape and throws `std::bad_variant_access` while the file is being opened.

The patch disables only this diagnostic dump. It does not change parsing, metadata construction, graph construction, the ABC format, opcodes, or the public AbcKit API.

## `use-arkts-impl-for-namespace-name`

`AssignNamespacesToParent` already verifies that every namespace belongs to an ArkTS V1 module and retrieves its ArkTS dynamic function implementation. The upstream code nevertheless obtains the namespace name first through the generic `GetDynFunction` variant helper. A valid namespace wrapper in the Wallet merged ABC makes that helper throw `std::bad_variant_access` during `openAbc`.

The patch reads the same function name directly from the checked ArkTS dynamic implementation. Parent resolution and wrapper ownership are unchanged.

## `index-method-offsets-by-name`

Dynamic graph construction receives an `offset -> method name` map from the assembler and upstream scans the entire map for every function graph. A merged ABC with 155,311 methods therefore performs O(N²) string comparisons after the emitted ABC itself has already been cached.

The patch builds an internal `method name -> offset` index once with `AbckitIrInterface` and uses it for dynamic graph lookup. It does not alter the emitted ABC or public API. The existing zero-offset failure check remains in place.
