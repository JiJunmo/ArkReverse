# Pattern: HarmonyOS ExtensionAbility / IPC Boundary

## Match
Exported `UIExtensionAbility`, `ServiceExtensionAbility`, `DataShareExtensionAbility`, `FormExtensionAbility`, or RPC/Stub handlers (`onConnect`, `onRemoteMessageRequest`, `onRequest`, `query`/`insert`/`update`/`delete`/`call`).

## Focus
- Verify caller identity checks (`rpc.IPCSkeleton.getCallingUid()`, `getCallingTokenId()`, `abilityAccessCtrl.verifyAccessTokenSync`, signature/bundle allowlists) on every exposed command/method.
- Check whether attacker-supplied bundleName/UID strings in parameters are mistakenly trusted instead of kernel-provided IPC caller identity.
- Trace IPC arguments to sensitive sinks: SQL/RDB queries, file read/write (`fs.open`, `fileIo`), privileged `startAbility`, account/token/cookie disclosure, or WebView URL loading.
- If the extension delegates to a shared handler or downstream Ability/WebView, call `security_propose_followup`.

## Reject / Prune
- Kernel-verified caller permission/signature/allowlist guard reliably blocks untrusted third-party callers before any sensitive operation.
- Extension only serves intentionally public read-only metadata with no sensitive data or privileged side effects.
