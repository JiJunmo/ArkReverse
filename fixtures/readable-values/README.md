# Readable M1 value/effect fixtures

Owned source compiled with the official DevEco Studio SDK es2abc. `compiled.json` pins separate release/debug ABC 13.0.1.0 files, their hashes, the compiler hash and exact arguments. Reproduce with:

```sh
node scripts/build-readable-values-fixtures.mjs
```

Use `ARKREVERSE_ES2ABC` to override the compiler location. Use `--update` only after reviewing an intentional source/compiler change. Normal tests use the pinned bytes and do not require the compiler.

`packages/application/test/readable-values.test.ts` reads the ABC through the real native worker, creates a lightweight project, and compares both JS modes against the original owned source. It covers method snapshots/receiver identity, getter order, fresh and partially initialized literals, catch values, repeated captured mutation, Number/BigInt values, suspension and optional calls. Missing native workers produce an explicit skip. Temporary projects are removed in `finally`.

Direct AST counterexamples are in `packages/source/test/readable-values.test.ts`; they also cover constant/TDZ errors, finally and loop observations, array holes, `__proto__`, duplicate stores, escaping objects and anonymous function names.

During fixture development, captured prefix `++seed` exposed the existing `Increment ... lacks ToNumeric input` capability restriction. That diagnostic is recorded separately in the M0 baseline. This positive M1 fixture uses `seed += delta` to test captured writes without claiming the unrelated prefix-increment capability was added. The original 0.2.2 numeric conversion tests remain unchanged.
