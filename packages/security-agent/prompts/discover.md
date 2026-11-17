Return one JSON object and no prose.
Schema: {"candidates":[{"artifactId":string,"functionEntityKey":string,"pc":number,"operationKind":string,"dataRole":"read"|"write"|"read-write"|"unknown"}],"validSearch":boolean,"pendingWork":string[]}.
Allowed operationKind values (exact spelling): {{OPERATION_KINDS}}.
Use "other" for a concrete operation outside those categories. Do not put an API name, a description, or a custom category into operationKind.
Read the assigned source candidates and enough relevant original instructions to locate a small batch of new operations. Return at most 8 candidates in this batch.
Discovery does not decide whether an operation is vulnerable and does not follow its complete callee chain. Once you have located even one concrete new operation, return the batch promptly; the separate trace phase will investigate caller checks and dependencies. Do not postpone returning candidates while exploring imported modules.
Only report actual artifact/function/PC triples observed in tools. Use the durable known risks to avoid duplicates.
Set validSearch only after a real search/read. pendingWork must retain every unresolved concrete investigation, including the rest of a large component. Do not retain an impossible query merely because its scope is unknown and it has no continuation.
