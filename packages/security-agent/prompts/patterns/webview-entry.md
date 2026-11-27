# Pattern: HarmonyOS WebView Content Control (Entry Gate)

## Match
Any Ability, UI page, or controller creating a `Web({ src, controller })` or calling `loadUrl` / `loadData` / `runJavaScript` / `onLoadIntercept` / `onInterceptRequest`.

## Focus
- Determine who controls the webpage loaded inside this WebView:
  1. **Arbitrary external web content**: browser main tab WebView, DeepLink/`want.uri` flowing into `loadUrl` without strict domain allowlist, or unrestricted page navigation.
  2. **Pinned first-party domain**: fixed HTTPS origin — verify whether `onLoadIntercept` blocks navigating to third-party origins, and check for open-redirect / parameter injection / `file://` / `javascript:` / SSL error bypass (`onSslErrorEventReceive` -> `handler.handleConfirm()`).
  3. **Local bundled page**: `$rawfile(...)` / `resource://` — check whether any external parameter flows into URL query/hash or `runJavaScript`.
- Whenever an externally-controllable WebView mounts JSBridges or WebMessagePorts (check `globalSharedHandlers.webviewBridges`), call `security_propose_followup(kind="chain_correlation")` to audit each relevant bridge with the proven reachability chain.

## Reject / Prune
- WebView only loads local `$rawfile` / `resource://` or a strictly pinned HTTPS first-party origin, `onLoadIntercept` blocks external navigation, SSL errors are not ignored, and no attacker-controlled parameters/JS reach the page.
