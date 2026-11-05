# 0.2.2 M2 controlled structure and context fixtures

`source.js` is owned source. `compiled.json` pins separate release/debug ABC 13.0.1.0 outputs from the official DevEco Studio SDK, including exact flags and source/compiler/output SHA-256 digests. Ordinary tests use those bytes; the compiler is required only for intentional regeneration:

```sh
node scripts/build-v022-m2-fixtures.mjs
node --test packages/application/dist/test/v022-m2-context.test.js
```

The native reader and normal project/source services recover all 16 functions per fixture. Executable comparisons check a bounded loop with nested handlers, Number/BigInt coercion and its throw site across split conversion/increment operations, nested catch/rethrow identity, cleanup order, a finally return overriding normal/exceptional completion, exceptions thrown during recovery/cleanup, synchronous exceptions and Promise/thenable rejection across await, closure identity and mutable captures, dynamic `this`, method non-constructability, getter/setter coexistence, home-object `super`, and an ordinary constructable function-valued property. Readable views use the low-level helper prelude and explicit environment in the test; they are not standalone original source.

A legacy summary with its requested-module table removed must recover by reading only the owning record from the original ABC, without changing the supplied summary. Selector errors and array/object-buffer confusion have negative checks. Unresolved method IDs, missing length tags and generator-method buffers remain unsupported.

Locked authoritative runtime commit: `8435c34f27dc77fdead2c7974ed6950fe9b81208`:

- [method.cpp](https://github.com/openharmony/arkcompiler_ets_runtime/blob/8435c34f27dc77fdead2c7974ed6950fe9b81208/ecmascript/method.cpp), `Method::FindCatchBlock`: the first containing entry in physical table order and its first catch are selected. Choosing the smallest interval is incorrect.
- [literal_data_extractor.cpp](https://github.com/openharmony/arkcompiler_ets_runtime/blob/8435c34f27dc77fdead2c7974ed6950fe9b81208/ecmascript/jspandafile/literal_data_extractor.cpp), `ExtractObjectDatas` / `DefineMethodInLiteral`: method ID, METHODAFFILIATE length, ACCESSOR placeholder and function kind.
- [runtime_stubs-inl.h](https://github.com/openharmony/arkcompiler_ets_runtime/blob/8435c34f27dc77fdead2c7974ed6950fe9b81208/ecmascript/stubs/runtime_stubs-inl.h), `RuntimeCreateObjectHavingMethod` and `RuntimeDefineGetterSetterByValue`: captured environment/home-object cloning; an undefined getter/setter argument does not erase its existing counterpart.
- [js_function.h](https://github.com/openharmony/arkcompiler_ets_runtime/blob/8435c34f27dc77fdead2c7974ed6950fe9b81208/ecmascript/js_function.h), `IsConstructorKind`: ordinary methods and constructor kinds differ.

Raw ISA exception tags omit indirect exceptions from calls/property access/coercion. Recovery refines its transient CFG using existing reviewed SIR effects; it does not rewrite the raw instruction table or original CFG. Protocol bookkeeping is kept together, while JS `await` gets its own rejection edge and a proven one-to-one continuation. Exact async rejection wrappers need no new per-call splits: the generated async function already rejects on uncaught exceptions. The optimization proves the wrapper's register flow, including a single unmodified generator register.

Only complete, catch-all, non-crossing exception ranges qualify for dispatch selection. Typed/crossing/partial evidence retains diagnostics. Complex paths use the existing block dispatcher to bound source duplication; no claim is made that every exception region becomes a compact source-level try/finally. Line-based readable simplification is disabled for dispatcher/object-buffer bodies because it cannot safely move catch bindings or captured environments across scopes.

Original Ark VM execution is not claimed. The SDK can include inlined normal-exit cleanup inside a protected interval; recovery follows that actual bytecode table instead of rewriting it to the source author's presumed intent. Cleanup-throw comparisons here cover the non-inlined shapes in the pinned source; arbitrary inlined-finally return/throw combinations need further compiler/runtime comparison. Full generators/async generators and all version epochs are not independently verified by this pair.
