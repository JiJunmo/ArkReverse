# Readable control flow and class fixtures

`source.js` is a small owned test program. `compiled.json` contains independent release and debug ABC 13.0.1.0 outputs from the official DevEco SDK. It records source, compiler and bytecode hashes.

The application regression exercises both source views against the original program. It checks nested and sequential loops, header effects, early returns, shared tails, per-iteration closures, shared cells, class initialization order, derived constructor forwarding and exception identity. The release and debug files run through the production native worker and headless source entry point.

Run `node scripts/build-readable-regions-fixtures.mjs` with the recorded SDK to verify reproducibility. Set `ARKREVERSE_ES2ABC` when the compiler is installed elsewhere. Pass `--update` only when intentionally replacing the recorded compiler outputs.
