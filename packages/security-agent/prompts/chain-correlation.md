Audit this **Cross-Component Chain Correlation** task (`chain_correlation`).
Your goal is to prove or disprove a **complete, externally exploitable attack chain** triggered by an external attacker (crafted third-party app, malicious webpage/link, malicious file, or network MITM) that results in **sensitive information disclosure** or **high-risk privileged action execution** (never isolated single-point coding hygiene issues):

`external trigger -> reachability -> control -> missing/bypassable guard -> sensitive leak or high-risk sink -> concrete impact`

1. Review the upstream `entryReachability`, `continuationTargets`, `candidateSinks`, and already-persisted `reusableContracts`. Stay strictly focused on THIS task's target module/bridge—do NOT rescan unrelated parts of the app. Batch 3–5 read calls per turn, and always use SINGLE literal tokens for `arkreverse_search` (never space-separated queries or `Class.method`).
2. Verify **Stage 1 (Reachability & Control)**: Confirm that the exact attacker-controlled input (or untrusted webpage loaded in the hosting WebView) actually reaches the downstream target/bridge on a real execution path—never assume reachability from similar class names alone.
3. Verify **Stage 2 (Guard & Sink)**: Inspect every downstream guard/allowlist/origin check (`controller.getUrl()`, `getLastJavaScriptProxyCallingFrameInfo()`, URL parser, permission check, config/feature flags) and trace through plugin dispatchers to the concrete native sink (`http`/`rcp`, `fs`, `loadUrl`, `runJavaScript`, `startAbility`, etc.).
   - **Close the last mile before concluding `external-gap`**: If a guard depends on an SDK setup/config value (e.g. an `appId`, allowlist config, or host initialization flag) or a wrapper's WebView attachment, ALWAYS read the host wrapper / SDK init function body (`arkreverse_get_function` / `arkreverse_get_source_file`) and check packaged JSON/config resources (`arkreverse_list_resources` / `arkreverse_read_resource`) AND follow callers (`arkreverse_find_references`) before declaring static linkage broken!
4. Record shared guards/dispatchers via `security_record_contract`, and classify each concrete chain path via `security_record_verdict`:
   - `guarded`: verified guard blocks the chain (blocked);
   - `expected-behavior`: intended behavior with no security boundary violation (blocked/benign);
   - `external-gap`: static linkage genuinely breaks in unmodeled native/system code AFTER reading all host wrapper/init callers (inconclusive — explain exact missing evidence);
   - `exploitable`: complete connected chain from external attacker to real impact -> fetch exact disassembly PC via `arkreverse_get_disassembly`, persist `security_record_verdict(verdict="exploitable")`, AND call `security_record_finding`.
5. Call `security_finish_component` with a concise Chinese summary stating whether the chain is `connected` (exploitable), `blocked`, or `inconclusive`.
