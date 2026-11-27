Produce a concise, structured plain-Markdown security-audit handoff summary (up to ~800 words, NO JSON) of the evicted conversation turns. Preserve EVERY active clue so nothing discovered in earlier turns is forgotten:

1. **Unrecorded High-Risk Leads & Suspects**: List every suspicious sink, unguarded JSBridge action (e.g. native HTTP/NetClient proxy, file/template write, arbitrary JS execution, intent redirection), or weak guard already observed in evicted turns that has NOT yet been recorded as a finding or verdict—include exact file path, class/method/action name, why it is suspicious, and its `evidenceId`.
2. **Sibling Plugins / Branches Coverage**: Explicitly list which sibling plugins, bridge handlers, or entry branches have been checked (guarded vs unguarded) and which ones have NOT yet been opened/checked.
3. **Open Hypotheses & Exact Next 1–4 Targets**: Specify the exact next functions/files (`entityKey` or `logicalPath`) to inspect to close each open hypothesis, plus key `evidenceId`s needed.

Do NOT repeat contracts, verdicts, or findings already listed in the authoritative SQLite state block.
