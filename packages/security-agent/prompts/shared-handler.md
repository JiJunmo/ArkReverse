Audit this **Shared Handler** task (`shared_handler`) spawned because one or more entry components converge on this shared Router, WebView container, JSBridge, IPC dispatcher, or helper.
1. Your job is to converge the shared handler's security logic ONCE so all callers can reuse your contracts without duplicate scanning.
2. Inspect the pre-fetched `continuationTargets`, `entryReachability`, and `candidateSinks`. Batch 3–5 read calls per turn.
3. Determine:
   - Which inputs remain attacker-controlled inside this shared handler, and which are normalized/blocked;
   - Every shared guard/validator/origin check (immediately persist via `security_record_contract`);
   - Every high-impact native sink reachable through this handler (e.g. privacy/data reads such as SMS/notifications/pasteboard/RDB/DataShare, `http`/`rcp` fetch returning data to H5, `fs.open`, `startAbility`, `runJavaScript`, `loadUrl`).
   - Always paginate `nextCursor` / `offset` whenever `arkreverse_search`, `arkreverse_find_references`, or `arkreverse_list_source_files` reports truncated results before concluding all handlers/commands are guarded.
4. **Close Proven Exploitable Chains Immediately**: Only record an `exploitable` finding (`security_record_finding` with verified disassembly PCs) if BOTH `entryReachability` (how external attacker controls input into this handler/WebView) AND a missing/bypassable guard to a real sink are proven by concrete evidence. When you discover an unguarded high-risk action (such as an unguarded native HTTP proxy returning cross-origin/loopback responses to H5), verify its attachment/sink, fetch disassembly PCs, and call `security_record_finding` immediately—do NOT get sidetracked auditing other guarded sibling plugins first.
5. If this shared handler forwards controlled data into another downstream component/plugin/bridge that needs separate end-to-end linkage, call `security_propose_followup(kind="chain_correlation", ...)`.
6. Persist verdicts (`security_record_verdict`) and call `security_finish_component` with a concise Chinese summary once done.
