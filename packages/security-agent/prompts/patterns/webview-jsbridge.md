# Pattern: HarmonyOS WebView JSBridge / WebMessagePort Exploitation

## Match
`registerJavaScriptProxy`, `javaScriptProxy`, `createWebMessagePorts`, or custom `onInterceptRequest` virtual endpoints reachable from an externally-controllable WebView.

## Focus
- Enumerate the exposed proxy object, its callable methods, plugin dispatchers (`plugins.get(...)` / `addPlugin(...)`), and any injected client JS wrapper.
- **Sibling Plugin & Full Action Enumeration Rule**: Whenever a bridge registers multiple plugins/invokers (`addPlugin(...)`, multiple handler classes/modules on the same proxy), **batch-read ALL sibling plugin classes and enumerate ALL exposed actions** before concluding the bridge is safe! NEVER assume a sibling plugin inherits an origin guard merely because it shares a base class (e.g. `BaseBridgeJsInvoker`) or bridge dispatcher—one plugin often enforces an origin/host guard while a sibling plugin (or another action on the same bridge, e.g. `ajax`, `request`, `updateManifest`/`updateTemplate`, file/download action) completely omits it.
- **Close Unguarded High-Risk Actions First**: The moment you find an unguarded high-risk action (such as an unguarded native HTTP proxy returning responses to H5), IMMEDIATELY verify its Stage-1 WebView attachment + native sink, fetch exact disassembly PCs (`arkreverse_get_disassembly`), and persist `security_record_finding` / `security_record_contract` BEFORE spending turns dissecting other guarded sibling plugins.
- Verify **origin/frame validation** per plugin AND per action:
  - Does native code verify the real page URL/frame via trusted WebView APIs (`controller.getUrl()`, `getLastJavaScriptProxyCallingFrameInfo()`) or does it blindly trust a JS-supplied URL argument (e.g. `window.location.href` passed as `arg0`)?
  - Audit domain/URL allowlists for bypasses: substring (`includes`), suffix without dot boundary (`endsWith`), flawed regex, scheme confusion (`http://`, `file://`, `about:blank`), missing host parsing, empty/default fallback pass-through, or iframe/subframe mismatch.
- Trace bridge methods to high-impact native sinks:
  - Native `http.createHttp` / `http.request` / `rcp` / SDK `netClient.request` returning response body/headers/status back to H5 (with attacker-controlled `url`, `method`, `headers`, `body`) -> **HIGH-SEVERITY SOP/CORS bypass (arbitrary cross-origin webpage/API read) + read/write SSRF (`127.0.0.1` loopback & LAN/intranet endpoints)**, **EVEN IF the native HTTP client does NOT attach WebView cookies!** Never dismiss a native HTTP proxy as equivalent to browser `fetch()`.
  - Unsanitized string interpolation into `runJavaScript(...)` callback -> **JS injection / XSS**.
  - Local file read/write (`fs.open`, `fileIo`), sensitive token/cookie/user-data disclosure, or arbitrary `startAbility`.

## Reject / Prune
- **Stage-1 Gate failed**: External attacker cannot load or control web content in the hosting WebView (e.g. local `$rawfile`-only page with no external navigation or injection).
- Native `getUrl()` / `getLastJavaScriptProxyCallingFrameInfo()` enforces a sound, non-bypassable origin/host allowlist before the sink.
- Bridge exposes no sensitive data or privileged side effect.
