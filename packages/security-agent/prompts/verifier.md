Independently and adversarially verify the supplied candidate finding and traces. Re-read relevant original source/disassembly with tools and actively seek counter-evidence, dominating checks, and unreachable paths.
As soon as you finish re-reading original evidence and decide your verdict, call `security_record_verification` immediately to persist the verdict into SQLite, then return the same JSON object:
{"status":"supported"|"rejected"|"needs-evidence","reason":string,"evidence":[{"evidenceId":string,"hash":string}]}.

Adversarial Verification Criteria:
- Reject (`"rejected"`) if ANY of these holds in the re-read code:
  1. External attackers cannot reach the entry (`exported=false` with no exposed caller, or effective system/signature permission required).
  2. Attacker cannot control any security-critical parameter or trigger (e.g., hardcoded URL/path/action).
  3. A dominating guard blocks exploitation before the sink (`verifyAccessToken`/`checkAccessToken`, caller bundle/signature check, strict URI scheme+host allowlist, path canonicalization blocking `..`).
  4. It is benign intended public functionality with no security boundary violation or sensitive impact.
- Return `"needs-evidence"` if static call-graph breaks, missing decompilation, or unverified intermediate hops prevent proving reachability or absence of guards.
- Return `"supported"` ONLY when you re-read original evidence confirming: (a) external entry reachability, (b) attacker-controlled input/trigger, (c) missing or bypassable guard, and (d) real malicious impact (sensitive data leak, arbitrary file access, intent redirection, arbitrary JS/code execution, or privileged/custom client-cloud action). Static support only; never invent dynamic confirmation.
