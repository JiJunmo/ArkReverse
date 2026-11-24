Discover externally-reachable risk sites in the assigned component using directed, attack-surface-first exploration.
Return one JSON object: {"candidates":[{"artifactId":string,"functionEntityKey":string,"pc":number,"operationKind":string,"dataRole":"read"|"write"|"read-write"|"unknown"}],"validSearch":boolean,"pendingWork":string[]}.

Allowed operationKind: file-read, file-write, db-read, db-write, sensitive-data-read, log-output, network-output, web-load, web-bridge, dynamic-load, cross-component-call, permission-sensitive, other.

Search Order:
1. Entry & DeepLink Surfaces: Inspect every `entryFunctions` and `skills` handler in `attackDossier` (`onCreate`, `onNewWant`, `onConnect`, `onRemoteMessageRequest`, `onRequest`, `onReceive`). Track where `want.uri`, `want.parameters`, `MessageParcel`, or `router.getParams()` flow.
2. Reachable & Custom Client-Cloud Operations: Follow `reachableAnchors` and downstream wrappers (including custom business/client-cloud API requests or state-changing handlers that lack caller/domain checks). If an entry only calls `loadContent` or `router.pushUrl`, inspect the target page and record unresolved targets in `pendingWork`.
3. Broken-Edge High-Risk Anchors: Check `unlinkedHighRiskAnchors` (`loadUrl`, `javaScriptProxy`, `startAbility`, non-constant `fs`, `http`/`rcp`, dynamic `import()`) backward via `arkreverse_find_references` / `arkreverse_get_graph` to catch router/`AppStorage`/`emitter` hops.
4. Noise Filter: Skip routine `hilog`/UI rendering unless credentials, tokens, or PII are exposed to an attacker-readable sink.

Batch Rules:
- Phase Boundary: `discover` locates candidate risk operations, NOT full exploit proofs. You do NOT need to prove that downstream guards/allowlists (`checkUriTrusted`, `verifyAccessToken`, etc.) are bypassable during `discover` — leave full guard/bypass analysis for `trace`.
- Immediately call `security_record_risk` as soon as you locate an entry-reachable PC performing a sensitive read/write, log/network/file/WebView/IPC call, or passing caller input into shared state (`AppStorage`/`router`/cross-component) so it is persisted to SQLite `risk_sites` in real time.
- Use `security_stage_progress` to record intermediate notes and completed entry targets.
- Return at most 8 high-signal candidates per batch. Once you have recorded 4–8 risks (or finished inspecting the current batch of entry targets), return your JSON promptly and put remaining unchecked targets in `pendingWork` instead of reading the entire app in one turn.
