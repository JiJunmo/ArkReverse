# Pattern: HarmonyOS ExtensionAbility / IPC Boundary

## Match
Exported `UIExtensionAbility`, `ServiceExtensionAbility`, `DataShareExtensionAbility`, `FormExtensionAbility`, or RPC/Stub handlers (`onConnect`, `onRemoteMessageRequest`, `onRequest`, `query`/`insert`/`update`/`delete`/`call`).

## Focus
- Verify kernel-provided caller identity & permission checks (`rpc.IPCSkeleton.getCallingUid()`, `getCallingTokenId()`, `abilityAccessCtrl.verifyAccessTokenSync`, signature/bundle allowlists) on **every** exposed command, module route, and handler—never assume a guard present in one module applies to sibling modules in an allowlist/router.
- Check whether attacker-supplied bundleName/UID/moduleName strings in IPC payloads are mistakenly trusted instead of kernel-provided IPC caller identity, or whether an open-module/open-command allowlist bypasses caller verification.
- Cross-check `appPermissions` and trace IPC arguments to sensitive sinks: SMS/telephony, notifications, pasteboard/clipboard, contacts/calendar/location, SQL/RDB/DataShare queries, file read/write (`fs.open`, `fileIo`), privileged `startAbility`, account/token/cookie disclosure, or WebView URL loading.
- **Multi-module dispatcher splitting**: If the extension/stub dispatches into multiple internal modules or handler families, enumerate all reachable modules (paginating `nextCursor` if search results are truncated) and call `security_propose_followup` **once per distinct reachable module/handler** (`sharedKey: "ipc-module:<moduleOrHandler>"`) instead of cramming all modules into one task.

## Reject / Prune
- Kernel-verified caller permission/signature/allowlist guard reliably blocks untrusted third-party callers before any sensitive operation.
- Extension only serves intentionally public read-only metadata with no sensitive data or privileged side effects.
