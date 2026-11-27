# Pattern: HarmonyOS Stage Ability / Want / DeepLink Entry

## Match
Exported `UIAbility` receiving attacker-controlled `want.uri`, `want.parameters`, `want.action`, or `want.entities` in `onCreate` / `onNewWant` / `onWindowStageCreate`, or hosting a browser/WebView container reachable by user navigation or DeepLink.

## Focus
- Trace `want.uri` and `want.parameters` through dispatchers, routers (`router.pushUrl`, `NavPathStack`), `AppStorage`, and `startAbility` / `startAbilityForResult`.
- Check scheme/host/path allowlists, caller validation (`want.parameters['ohos.aafwk.param.callerBundleName']` / token/permission checks), and nested Want / intent-redirection to non-exported internal abilities.
- **Cross-boundary continuation rule**: Do NOT stop at a component boundary or mark `expected-behavior` when attacker-controlled input enters a downstream Ability, shared Router, or WebView container that loads external web content. Immediately call `security_propose_followup` (`chain_correlation` or `shared_handler`) citing the exact `continuationTargets` and relevant `globalSharedHandlers` — enqueue **one separate follow-up per distinct JSBridge module** (never bundle multiple unrelated JSBridge modules into a single mega task).

## Reject / Prune
- Strict allowlist/signature/permission guard blocks untrusted callers/URIs before reaching any sensitive sink.
- Normal navigation to a plain external web URL with no privileged JSBridge, no file/local-resource exposure, and no internal component hijacking (ONLY after confirming any JSBridges mounted on that WebView have been queued or audited).
