Independently verify this candidate vulnerability finding from original tool evidence.
1. You MUST re-read original evidence using `security_read_evidence` or host source/disassembly tools (`arkreverse_get_function`, `arkreverse_get_disassembly`, `arkreverse_get_source_file`) before reaching a verdict.
2. Check strictly:
   - Is the component genuinely externally reachable by the claimed attacker? For WebView JSBridge findings, verify concrete static evidence that the hosting WebView can load attacker-controlled web content (NOT just a local `$rawfile`/`resource://` page or strictly pinned domain with `onLoadIntercept` blocking external navigation). If external WebView content control is unproven or disproved, return `rejected` or `needs-evidence`.
   - Does attacker-controlled input actually flow to the sink without an effective guard/allowlist/permission check?
   - Does the cited bytecode location (`artifactId`, `functionEntityKey`, `pc`) match the claimed operation?
   - Does this form a **complete, externally exploitable attack chain** (triggered by a crafted third-party app, malicious webpage/link, malicious file, or network MITM) that causes concrete **sensitive information disclosure** or **high-risk privileged action execution**? Strictly reject isolated single-point secure-coding issues, defensive hardening nits, harmless/low-impact terminal operations (e.g. warmup, public UI refresh), or normal expected application behavior that do not violate a real security boundary.
3. Call `security_record_verification` with:
   - `status`: `"supported-static"` (all checks confirmed by re-read evidence), `"rejected"` (disproved by guard, dead path, or expected behavior), or `"needs-evidence"` (evidence incomplete or contradictory).
   - `reason`: concise factual justification citing concrete code/checks.
   - `evidence`: at least one valid `{ evidenceId, hash }` you read during this verification.
