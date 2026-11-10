# Readable exceptions and numeric updates

`source.js` is the owned behavior oracle. `compiled.json` records separate DevEco SDK release and debug ABC 13.0.1.0 outputs, including the source and compiler digests. Verify them with `node scripts/build-readable-regions-fixtures.mjs --exceptions`.

The application regression compares both source views against the original program for protected loop snapshots, nested catch, simple cleanup, loop transfers, iterator closing and numeric coercion. It also checks return and throw precedence across synchronous and asynchronous cleanup. For the return-with-cleanup example, the compiled protection range includes the first inlined cleanup call. A throw there enters the second cleanup path in both recovered views. That trace is checked separately from the source oracle.
