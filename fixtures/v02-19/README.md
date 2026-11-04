# V02-19 controlled semantics

`source.js` is repository-owned source. `compiled.json` stores two tiny official DevEco Studio SDK es2abc outputs, release and debug, as base64 with source/compiler/output SHA-256 and exact arguments. Both are ABC 13.0.1.0; this is evidence for two compiler shapes, not independent verification of every ABC epoch.

Reproduce with `node scripts/build-v02-19-fixtures.mjs`. Set `ARKREVERSE_ES2ABC` for the same compiler at another installation path. The default command checks the recorded bytes; `--update` explicitly records reviewed compiler/source changes. The fixture test does not need the compiler installed.

The application integration test imports each pinned ABC through the real native reader, generates low-level and readable JS, initializes the recovered module and resolves exports by decoded module-cell indexes. It checks operators, coercion order/throws, a shared comparison, logical merges, independent mutable closures, and default derived constructors forwarding zero/missing/extra arguments. The debug fixture uses named lexical environments; release uses ordinary lexical environments. Both use the runtime all-argument super call.

Primary instruction evidence is the profile-locked OpenHarmony runtime commit `8435c34f27dc77fdead2c7974ed6950fe9b81208`:

- [interpreter_assembly.cpp](https://github.com/openharmony/arkcompiler_ets_runtime/blob/8435c34f27dc77fdead2c7974ed6950fe9b81208/ecmascript/interpreter/interpreter_assembly.cpp): named/wide named environment handlers, signed and unsigned shifts, restricted zero-branch semantics.
- [runtime_stubs.cpp](https://github.com/openharmony/arkcompiler_ets_runtime/blob/8435c34f27dc77fdead2c7974ed6950fe9b81208/ecmascript/stubs/runtime_stubs.cpp): `SuperCallForwardAllArgs` obtains the supplied constructor's prototype, current new target and actual arguments.
- [slow_runtime_stub.cpp](https://github.com/openharmony/arkcompiler_ets_runtime/blob/8435c34f27dc77fdead2c7974ed6950fe9b81208/ecmascript/interpreter/slow_runtime_stub.cpp): runtime entry points for the named environment and argument forwarding.

JavaScript execution is checked against the owned source and targeted counterexamples using Node's isolated VM. An original Ark VM execution comparison is not claimed. The wide named-environment opcode is covered by catalog normalization/arity/effects checks; this small pair does not exercise a >255-slot environment. No proprietary app bytes or full reverse-engineering output are committed.
