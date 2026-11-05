# 0.2.2 M1 controlled instruction families

`source.js` is owned source. `compiled.json` pins release/debug outputs from the official DevEco Studio SDK es2abc (ABC 13.0.1.0), source/compiler/output digests and exact flags. Run `node scripts/build-v022-m1-fixtures.mjs` to check byte-for-byte reproduction; `--update` intentionally records changed fixtures. Set `ARKREVERSE_ES2ABC` to use the same compiler at another path. Tests decode the pinned bytes, so the full compiler is unnecessary during normal testing.

The integration test imports each ABC through the actual native reader and the normal project/source services. It initializes the recovered module with an explicit namespace object, resolves exports by decoded module cells and checks:

- Missing/undefined/extra arguments, fresh rest-array identity, and the actual wide rest opcode with 260 preceding formals.
- Spread superclass construction, replacement object, thrown error, new.target, custom iterator and prototype lookup order.
- Requested-module index versus namespace-import ordinal: a side-effect import deliberately precedes the namespace import.
- Namespace object identity/live properties, asynchronous import conversion and rejection, owner module identity and missing loader diagnostics.
- Both JS views; readable output is evaluated with its low-level helper prelude, not claimed to be standalone source.

The current compiler pair does not emit DEFINEFIELDBYNAME. Its own-property descriptor, inherited-setter bypass, proxy/nonextensible failures and undefined accumulator result are checked at the SIR/printer boundary, backed by the official runtime and one real-app recovery. Do not describe this as a compiler-pair execution proof of that opcode.

Authoritative evidence uses the project-locked runtime commit `8435c34f27dc77fdead2c7974ed6950fe9b81208`:

- [interpreter_assembly.cpp](https://github.com/openharmony/arkcompiler_ets_runtime/blob/8435c34f27dc77fdead2c7974ed6950fe9b81208/ecmascript/interpreter/interpreter_assembly.cpp): rest arguments/current frame, super spread operands, module request indexes, dynamic import.
- [runtime_stubs-inl.h](https://github.com/openharmony/arkcompiler_ets_runtime/blob/8435c34f27dc77fdead2c7974ed6950fe9b81208/ecmascript/stubs/runtime_stubs-inl.h): RuntimeCopyRestArgs, RuntimeSuperCallSpread, RuntimeStArraySpread, RuntimeDynamicImport and RuntimeDefineField.
- [interpreter_stub.cpp](https://github.com/openharmony/arkcompiler_ets_runtime/blob/8435c34f27dc77fdead2c7974ed6950fe9b81208/ecmascript/compiler/interpreter_stub.cpp): DEFINE_BY_NAME and field accumulator behavior.
- [module_value_accessor.cpp](https://github.com/openharmony/arkcompiler_ets_runtime/blob/8435c34f27dc77fdead2c7974ed6950fe9b81208/ecmascript/module/module_value_accessor.cpp): requested-module table lookup and runtime namespaces.

Runtime adapters are explicit: dynamic loading uses `globalThis.__ark_importModule(request, owner)`; known namespace objects are registered under `__ark_moduleNamespaces[owner][request]`. No loader silently resolves paths relative to this host JS file. This is pseudocode recovery infrastructure, not an implementation of the HarmonyOS module loader. Original Ark VM comparison is not claimed.

STARRAYSPREAD is supported only for the proven fresh-rest-array → fresh-empty-array/index-zero copy without intervening observable writes/calls. Arbitrary iterables, string spread and general iteration remain unsupported. Deprecated string-key namespace lookup is kept opaque. Width mappings do not imply independent execution verification of every ABC epoch.
