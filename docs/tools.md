# Tool surface

The full per-tool reference, moved from the README.

Per-tab tools take `tabId` (durable) or `pageIdx` (positional) — see [Addressing tabs](#addressing-tabs-tabid-vs-pageidx) below before using `pageIdx`.

| Bucket | Tools |
|---|---|
| **Containers** | `list_containers`, `container_routes`, `set_default_container`, `new_page_in_container` |
| **Pages** | `open_url`, `list_pages`, `new_page`, `navigate_page`, `select_page`, `close_page`, `navigate_history`, `open_link_in_tab`, `revisit_page`, `screenshot_page` |
| **DOM read** | `take_snapshot`, `clear_snapshot`, `resolve_uid_to_selector`, `evaluate_script`, `get_page_text`, `read_page`, `find_by_text`, `wait_for` |
| **DOM actions** | `click_by_uid`, `hover_by_uid`, `fill_by_uid`, `fill_form_by_uid`, `drag_by_uid_to_uid`, `click`, `move_mouse`, `hover`, `fill`, `fill_secret`, `use_saved_login`, `type`, `drag`, `select_option`, `press_key`, `reading_pause`, `scroll` |
| **Cookies/storage** | `get_cookies`, `set_cookies`, `clear_cookies`, `get_storage`, `set_storage`, `clear_storage` |
| **Network** | `get_network_requests` (click results also list the requests a click sent) |
| **Fewer calls** | `batch` (named steps; follows a tab it opens), `read_urls` (many pages, background tabs), `run_script` (loops over the tools) |
| **Diagnostics** | `set_agent_mode`, `get_firefox_info` |
| **Navigation memory** | `get_domain_playbook`, `nav_memory_feedback`, `nav_memory_stats`, `nav_memory_forget` |

## Doing the most per call: `batch`, `read_urls`, `run_script`

Each separate tool call is a full model turn, and those turns, not the browser, are what make agent browser work slow. Three tools fold many steps into one call. The MCP instructions every session sees point at them.

| Tool | Use it when | Notes |
|---|---|---|
| `batch` | You can already name every step (open → wait_for → click → fill → get_page_text) | Up to 25 steps, stops at the first failure. A step that opens a **new** tab (`open_url`, `new_page`, `new_page_in_container`, `open_link_in_tab`) becomes the tab for later steps that name none, after waiting (up to 15 s) for it to load. A tab `open_url` reused is the user's and never becomes the default. |
| `read_urls` | Several pages to read | Up to 20 URLs. Each opens in a **new** background tab in its routed container (or `container`), waits for load and settle, is read (`as: text` or `markdown`), and is closed in a `finally`. The user's tabs are never navigated. Results keep the input order; a failure is named per URL, and a call where every URL failed is still a result. Careful sites are refused per URL (read them with `open_url`). A tab that would not close is named. |
| `run_script` | A loop, or a step that needs an earlier result | The code is the body of an async function, run in a worker thread inside a fresh `node:vm` context holding only `zen`, `console` and the built-ins (no `require`, `process`, `fetch` or `document`). Each `zen.*` call goes through the tool's registered handler (schema, routing, careful sites, agent mode, nav capture, redaction), and returned values are credential-masked like tool text. `zen.open` always opens a new background tab and waits for it to load. Every tab opened on the script's behalf, by any tool, is owned by the run (tracked in `openTab`) and closed when it ends unless `zen.keep(tab)`; an open still in flight closes itself when it lands. `zen.open` ignores every option but `container` and `keep`: always a new, unfocused tab. Limits: `timeoutMs` (default 120 s, max 300 s; `terminate()` stops even a busy loop), 200 calls, 60 tab opens, 4 calls at once, 2 scripts per session, 60 000 chars of output. **Not callable from a script:** `fill_secret`, `use_saved_login`, every cookie and storage tool, `set_default_container`, `set_agent_mode`, `nav_memory_forget`, `batch`, `run_script`, and any tool on a careful site. The vm context is isolation for clean failure, not a security sandbox: the code comes from the agent, which already holds every tool it could reach, and the block list is enforced on the main thread. |

Script API (tab = a tabId or `{tabId}`): `zen.open(url, {container})`, `zen.text(tab, selector?)`, `zen.markdown(tab)`, `zen.read(urls, {as, selector})`, `zen.links(tab, contains?, selector?)`, `zen.eval(tab, es5Code)`, `zen.click`, `zen.fill`, `zen.select`, `zen.press`, `zen.wait(tab, {condition, …})`, `zen.snapshot`, `zen.close`, `zen.keep`, `zen.sleep(ms)`, and `zen.call(tool, args)` for anything else. A tool error rejects, so wrap a step in `try/catch` to keep going.

```js
const list = await zen.open("https://example.com/products");
const rows = [];
for (const url of (await zen.links(list, "/p/")).slice(0, 10)) {
  const [page] = await zen.read([url], { selector: ".specs" });
  rows.push({ url, specs: page.text, error: page.error });
}
return rows;
```

## Addressing tabs: `tabId` vs `pageIdx`

Every per-tab tool accepts **either** `tabId` (durable) or `pageIdx` (positional) — exactly one, never both. Both come from `list_pages`, which prints `tabId=NNN` on each line and a `tabSet=` fingerprint in its header.

**Prefer `tabId`.** `pageIdx` is a position in the currently visible tab list, so it is only valid for as long as that list is unchanged.

> ⚠️ **Zen Workspaces caveat.** Zen builds the tab list from the **active workspace's** strip only, so `browser.tabs.query({})` never enumerates tabs in other workspaces — they are not hidden-but-listed, they are simply not in the list. Switching workspaces mid-session therefore re-points every `pageIdx` at a different tab, and no error is raised: the operation just lands somewhere else.
>
> A `tabId` is different: it is an identity, and Zen's id map is *not* workspace-scoped. Since extension 0.0.18 a tab in another workspace is resolved by id (`pages.get`) and every id-addressed tool reaches it **in place** — reads, DOM actions, screenshots, navigation — without switching your workspace. `list_pages({ includeHidden: true })` enumerates those tabs after the visible set, marked `[-]` (no position). Only a tab that exists in *no* workspace errors (`NOT_FOUND … the tab was closed`). Moving the browser there is still deliberate: `select_page` on such a tab, or `open_url(..., active: true)`, makes Zen switch to its workspace and says so.

Optional guard for `pageIdx` callers: pass `expectTabSet` with the fingerprint from the `list_pages` header. If the visible set changed at all (tab opened, closed, or workspace switched), the call fails with `STALE` **without acting**.

`get_firefox_info` reports `tabs.visible` and `tabs.fingerprint` for the active workspace. It reports no workspace id because **Zen exposes none to WebExtensions** — the fingerprint is the only available signal, and while it always changes on a workspace switch, it also changes on any ordinary tab open/close. The same gap is why hidden tabs are flagged "other workspace" rather than named: the workspace a tab belongs to is a Zen-internal tab attribute the API never surfaces.

## fill_secret: Keychain secrets without transcript exposure

`fill`'s `value` parameter is the only door into a form field, and everything in a tool call is conversation transcript — so filling a credential meant either exposing it or giving up on the browser. `fill_secret` closes that gap: it takes a secret **NAME**, resolves the value from the macOS login Keychain (service `cx-secret`, the secrets-kit store) **inside the server process**, and hands it straight to the fill RPC. The value transits only process memory and the token-authenticated localhost WebSocket — never the transcript. The result reports the name and character count; every outgoing string (error paths included) is scrubbed of the value.

A secret may only be filled into a host it is **explicitly bound to**, in `$XDG_CONFIG_HOME/zen-mcp/secrets.json` (fallback `~/.config/...`, override `ZEN_MCP_SECRETS`):

```json
{
  "secrets": {
    "MILLIONVERIFIER_PASSWORD": ["app.millionverifier.com"]
  }
}
```

Host match is **exact** (binding `example.com` does not cover `login.example.com` — list both if both are real fill targets), and an unbound host is an **error, never a fallback**: the binding is what stops a misread page or a prompt-injected session from steering a credential into a lookalike form, the same way a password manager binds credentials to origins. A malformed config is a reported error, never treated as empty. First use per server binary may pop a macOS Keychain access dialog — approve it once; a `TIMEOUT` error from this tool usually means that dialog is waiting on screen.

## use_saved_login: a saved login Zen did not autofill

Firefox (and so Zen) autofills a saved login only on an **exact origin** match. A login saved for a sibling subdomain (saved for `auth.example.com`, the form now on `login.example.com`) is never autofilled: it is offered **only** in the browser's native autocomplete dropdown on the focused field. That dropdown is browser chrome, not DOM, so `take_snapshot`, `evaluate_script` and `screenshot_page` (tab viewport only) never see it, and WebExtensions have no password-manager API. An empty form is therefore **not** evidence of "no saved login" (2026-12-09: a login handed back to Chris that was saved all along).

`use_saved_login({tabId, selector?, account?})`, all with [trusted input](limitations.md#trusted-input-opt-in) while Zen stays in front:

1. Trusted click on the field: `selector`, else the visible username/email input, else the password input.
2. If the click did not open the dropdown, a trusted ArrowDown does.
3. A native capture of the screen region under the field (`native/zen-mcp-input capture`, `screencapture` + Vision OCR). The dropdown shows usernames and hosts, never passwords; the image is returned with the rows read from it.
4. With `account`, the row whose username matches (case-insensitive, OCR-tolerant); without, the only username when there is exactly one. Anything else stops and returns the rows and the image so the agent can ask. Then trusted ArrowDown to the row and Enter.
5. Verification by value **length** only (username/password filled or empty, and whether the username length matches the chosen account). No value is read back, returned or logged, and nothing is submitted.

It refuses like any trusted input (screen locked, Zen not frontmost, field covered) and hands focus back to the app that was in front. The capture needs Screen Recording for the app the session runs in (the terminal, or T3 Code), because macOS attributes it to that app and not to the helper. Without the grant the tool refuses with `BAD_PERMS` before clicking anything. Code: `server/src/saved-login.ts`; tests: `scripts/saved-login.test.mjs` (`npm run test:saved-login`).

## Credential masking: no tool returns a key

A page can show a key truncated (`sk_test_51…Wx`) while the element's accessible name, text or an input's value holds all of it. Stripe's API-keys page does, and in September 2026 its full secret key came back through `take_snapshot` and through the `active=` line after a click. So every tool's text is masked on its way out of the server: a credential-shaped string keeps its prefix and last four characters, e.g. `sk_test_…9x4Q`. That covers snapshots, `active=`, page text, `read_page`, `evaluate_script` results and error messages. Masked shapes:

| Shape | Masked as |
|---|---|
| Stripe secret/restricted keys `sk_`/`rk_` + `live`/`test`, webhook secrets `whsec_` | `sk_live_…abcd` |
| GitHub `ghp_` `gho_` `ghu_` `ghs_` `ghr_` `github_pat_`, Slack `xoxa-`/`xoxb-`/`xoxp-`/`xoxr-`, AWS `AKIA…` | prefix + `…` + last 4 |
| PEM private-key blocks | `-----BEGIN … PRIVATE KEY-----…[redacted]…` |
| A 32+ character letters-and-digits run within 40 characters after `secret`, `token` or `key` on the same line | `…abcd` |
| A key split across elements (a bare prefix, then its body in the next node) | the body becomes `…abcd` |

Publishable keys (`pk_live_`/`pk_test_`) are public and are left as they are. Read_page's Markdown escapes underscores (`sk\_live\_`), and the patterns allow for that. The masker is `shared/src/credential-redact.ts`, applied by `redactResponse` in `server/src/tools.ts` and, before a budget split, in `withResponseBudget`.

`screenshot_page` can't be masked after the fact, so since extension 0.0.22 it masks the **page**: an isolated-world script (`extension/src/mask/inject.ts`) rewrites matching text nodes and input values in every frame, blurs a key split across elements, captures, then puts every node back. The result line says how many strings it masked. If the mask pass fails on a web page, the screenshot is refused and nothing is captured. A page that can't be scripted (`about:`, the PDF viewer) is captured unmasked, and the result says so. An older extension still captures, with a warning in the result.

What masking can't catch: a key drawn in a `<canvas>` or an image, a key inside a closed shadow root, a key in an unfamiliar format that isn't next to the word secret, token or key, and a PDF.

## interactive_elements and navigate_goal (unregistered)

**Unregistered 2026-10-16 (T187).** Neither tool is in the tool list any more: `navigate_goal` had 0 real uses in its 30-day review, and `evaluate_script` / `take_snapshot` usage rose rather than fell after `interactive_elements` shipped. The code (`server/src/goal.ts`, `jev.ts`, `interactive.ts`) and its unit tests stay; re-registering is restoring the `server.registerTool` block from git history.

`interactive_elements` lists a tab's controls one per line (UID, kind, label, link destination, row and region) from a fresh snapshot, so the UIDs work with `click_by_uid`. It is roughly 6× smaller than `take_snapshot` (measured on Search Console: 2,909 vs 18,764 characters). Row context tells same-label controls apart, and field values are never shown.

`wait_for({ condition: "stable" })` waits until the page's interactive-control count holds for `stableMs` (default 500). Use it after a click on an asynchronously rendering page when you don't know which text will appear.

`navigate_goal` reaches a **read-only** destination ("open the Sitemaps report") with TypeSafe's Jev model choosing each click, so the calling model isn't consulted per step. It only clicks links, buttons, tabs and menu items; it withholds fields, toggles, off-host links and action-word labels; it asks Jev whether the chosen control could change anything before clicking; and it stops on a sign-in page, low confidence, `none`, a repeated click, the page moving between observation and click, leaving the host, or `maxSteps`. It returns a per-step trace that says where every millisecond went (Jev, waiting on the page, and why). Pass `expect` (text that must appear in the final URL or visible text) to have **code** verify the finish; without it the result is marked `DONE (unverified)`, because Jev's "done" is a judgment, not evidence. After a navigating click it waits for the page's **title to change** before a short hold, not for a quiet window: on an SPA the URL flips at once and the content swaps a second or two later, and a quiet window measured "stable" on the old view.

It sends the goal, page title/path/headings, up to 2,000 characters of visible text, and control labels (all redacted for emails, tokens and ids) to `api.typesafe.ai`, so it runs **only on hosts listed** in `$XDG_CONFIG_HOME/zen-mcp/jev.json` (fallback `~/.config/...`, override `ZEN_MCP_JEV_CONFIG`):

```json
{ "hosts": ["search.google.com"] }
```

Exact hosts only. An absent file means "not enabled", a malformed one is an error, and an unlisted host sends nothing and never reads the key. **Financial sites are refused in code** (Stripe, Mercury, Plaid, PocketBuddy, Oracle Fusion, SAM.gov, banks and payment rails; see `FINANCIAL_DOMAINS` in `server/src/jev.ts`), and listing one makes the whole file an error. The key is `TYPESAFE_API_KEY` in the login Keychain (`sk TYPESAFE_API_KEY`). Design, thresholds and measurements: [`docs/jev.md`](jev.md).

Tools the Marionette-based predecessor had that have **no WebExtension equivalent**, and so are absent here by design: `list_privileged_contexts` / `select_privileged_context` / `evaluate_privileged_script`, `set_firefox_prefs` / `get_firefox_prefs`, `restart_firefox`, `upload_file_by_uid`, `install_extension` / `list_extensions` / `uninstall_extension`.

Deferred to v2 (need degraded-fidelity content-script bridges): `list_console_messages`, `clear_console_messages`, `list_network_requests`, `get_network_request`, `accept_dialog`, `dismiss_dialog`, `screenshot_by_uid`, full-page screenshot.

Fidelity gaps to know:
- `screenshot_page` captures the target tab's visible viewport in place via `tabs.captureTab(tabId)` — it does **not** activate the tab or change window focus. It defaults to JPEG quality 80; pass `format: "png"` for lossless output. Credential-shaped text is masked in the page for the capture (see *Credential masking* above).
- **Hidden by default since its benchmark (`docs/feature-benchmark.md`); set `ZEN_MCP_ENABLE=screenshot_diff` on the server to expose it.** `screenshot_page({diff: true})` answers "did that action change anything on screen?" without a whole screenshot to read. The first call stores a baseline for that tab; each later one compares against the previous diff capture (PNG, decoded in the server by `server/src/png-diff.ts`, no image dependency) and returns the changed share and bounding box in device pixels, with only the changed region (+24px) as the image, the whole capture when the change spans half the view or the size changed, and **no image at all** when nothing visibly changed. A channel must move by more than 24/255 to count, so antialiasing noise doesn't. Baselines live in the session's server process (last 6 tabs). `scripts/screenshot-diff.test.mjs` covers the codec and the rules; `scripts/probe-screenshot-diff.mjs` checks a real capture. `ZEN_MCP_DISABLE=screenshot_diff` hides the parameter, which is how the feature benchmark measures it.
- **Network capture** (extension ≥ 0.0.28, `webRequest` permission, observe-only). The extension keeps the newest 150 requests per tab of type fetch/XHR, page and frame loads, beacon, ping and websocket, as **metadata only**: method, URL, type, status or error, timing. No headers and no bodies are recorded, so cookies, Authorization and response data never enter the buffer. Fragments and userinfo are dropped and a query value is masked (`…`) when its key is a credential word (`token`, `key`, `secret`, `sig`, `session`, `code`, … matched on whole words, so `access_token`/`apiKey` mask and `keyword`/`side` don't), before the entry leaves the browser; the server's credential mask still runs on every line. A `click` / `click_by_uid` result lists the requests the click set off: the extension waits up to 250 ms for one to start, then up to 3 s for what started to finish (`POST /api/save -> 500 (90ms)`), or says none started. That replaces the old "url unchanged so far… wait_for" note whenever the extension watched, so a plain button no longer prompts a wait-and-reread round. `get_network_requests({tabId, match?, sinceSeq?, limit?})` lists the buffer for later requests. `scripts/network.test.mjs` (offline) and `scripts/probe-network.mjs` (live) cover it; `ZEN_MCP_DISABLE=network` turns it all off. Measured by `docs/feature-benchmark.md`.
- `evaluate_script` appends a "wait and recheck" note when code that looks at login fields returns an empty password input: Zen's password manager fills late (after a multi-step form shows its password step, or on focus), so one empty look is not evidence of no saved login.
- `evaluate_script` requires JSON-serializable results (the `scripting.executeScript` constraint). Returning DOM nodes or non-serializable objects fails. The function body is transpiled and interpreted without `eval()`/`Function()`, so page CSP does not block it.
- Large textual responses from `take_snapshot`, `evaluate_script`, `get_page_text`, `read_page`, `get_cookies`, and `get_storage` honor `maxBytes` + `cursor`; `interactive_elements` honors `maxBytes`.
- Locator actions (`click`, `hover`, `fill`, `type`, `drag`, `select_option`, `press_key`) auto-wait for matches with `timeoutMs` and scroll targets into view before acting.
- A uid acts only on the element the snapshot saw (extension ≥ 0.0.32). If the page changed so the uid's selector now names a different element (a row was inserted, removed or re-sorted above it), every `_by_uid` action refuses with "the page changed since the snapshot" and does nothing: take a fresh snapshot and use the new uid. Typing into a field does not count as a change.
- Open shadow roots are walked: `take_snapshot` and `find_by_text` list the controls inside them, their uids work with every `_by_uid` tool, and a CSS locator that matches nothing in the document is also tried inside open shadow roots. A uid's selector crosses each boundary with ` >>> ` (host selector, then the selector inside its shadow root). Closed shadow roots stay unreachable.
- `trusted: true` on `click`, `click_by_uid`, `hover`, `hover_by_uid`, `move_mouse`, `type`, `scroll`, `select_option` and `press_key` uses real OS input; see [limitations.md](limitations.md#trusted-input-opt-in).
- **Foreground agent mode (`set_agent_mode`)**: per-session switch between `background` (default), `foreground_trusted` (always uses real OS `trusted: true` input with sticky cursor/focus continuity and foreground tabs), and `auto_idle` (uses foreground `trusted: true` once macOS has been idle for `idleSeconds`, default 120s, and yields immediately back to background mode if you move the mouse, press a key, or switch apps). Scoped to `social` (careful sites, default) or `all` sites; configurable via `set_agent_mode`, `--agent-mode` / `ZEN_MCP_AGENT_MODE`, or `~/.config/zen-mcp/agent-mode.json`. Explicit `trusted: false` or `active: false` always overrides it, and `fill_secret` is never altered.

## Human-like synthetic browsing

On configured social media / careful sites (X, Twitter, LinkedIn, Instagram, Facebook, Threads, TikTok, Reddit, Bluesky, Pinterest, Snapchat, Tumblr by default; override via `~/.config/zen-mcp/careful-hosts.json` or disable with `ZEN_MCP_CAREFUL_HOSTS=0`), `human` defaults to **`true`** automatically across `click`, `click_by_uid`, `hover`, `hover_by_uid`, `type`, `fill`, `scroll`, `navigate_history`, `open_link_in_tab`, and `revisit_page` (pass `human: false` to override on any call). On all other sites, tools stay fast and deterministic unless you pass `human: true` (plus optional `humanOptions`, including deterministic `seed` for repeatable runs):

- **Mouse movement (`move_mouse`)**: moves the page's tracked virtual cursor (or the real macOS cursor with `trusted: true`) along a curved cubic-Bézier trajectory with micro-jitter, optional gentle overshoot, bell-curve velocity easing, and full `pointer`/`mouse` enter/leave/over/out/move boundary transitions across elements. Accepts `selector`, `uid`, or viewport `{ x, y }`.
- **Varied clicking (`click`, `click_by_uid` with `human: true`)**: samples an off-center landing point inside the target's visible box (truncated Gaussian within a safe inset, preferring unoccluded points), approaches along a curved path, dwells briefly, holds the press for a realistic duration, and preserves cancelled-press handling, `occludedBy`, and `opensNewTab`. Works with `trusted: true` too.
- **Hovering and peeking (`hover`, `hover_by_uid`, plus `peek` on `hover`/`click`)**: glides over links, images, or menus with curved movement, dwells with subtle inside-element micro-drift, optionally clicks/selects afterwards (`select: true`), and supports an ordered `peek` list of locators to hover over before moving to the final target. `hover`/`hover_by_uid` also accept `trusted: true` for real CSS `:hover` menus.
- **Typing with typos (`type` with `human: true`)**: enters characters individually with variable WPM cadence, word-boundary thinking pauses, occasional adjacent-QWERTY typos (including 1-char delayed recognition), and Backspace corrections, always reconstructing the exact target string. Long inputs are chunked safely across RPCs; `trusted: true` posts real OS keystrokes via `zen-mcp-input`, in ~1.5 s chunks with a focus re-check before each, stopping if the field, tab or window lost focus.
- **Variable scrolling (`scroll` with `human: true`)**: breaks scrolling into variable-speed eased wheel bursts (`slow`/`normal`/`fast`), pauses to read between bursts in the server process, and occasionally scrolls back up slightly (`backtrack`) before continuing, stopping cleanly at top/bottom edges.
- **60 s per call**: a human or trusted `type` or `scroll` whose planned duration is over 60 s is refused before any input is sent. Split the text, scroll a shorter distance, or speed it up.
- **Reading pauses (`reading_pause`)**: counts visible viewport words (optionally scoped to `selector` or `uid`, returning numeric counts only — never page text) to estimate realistic dwell time for `skim`, `normal`, or `careful` presets, with optional subtle idle cursor drifts during longer pauses.
- **Session navigation (`open_link_in_tab`, `revisit_page`, multi-step `navigate_history`)**: tracks per-tab history stacks and cross-tab visits in the MCP server process. `open_link_in_tab` resolves a link (with optional curved `human` hover) and opens it in a new tab in the container a host rule names (a console host claims it the same way, and fails loudly), else the source tab's container; `navigate_history` supports `steps` and `human` pacing, waiting for each hop to commit; `revisit_page` lists redacted session history (`list: true`) or revisits prior pages via `back`, open `tab`, `reopen`, or `auto`. `back` uses recorded steps only while the tab is still where zen-mcp last saw it (a tab you navigated yourself refuses a URL target rather than guessing), and `tab` only selects tabs in the active workspace (it brings the tab forward, so `active: false` skips it).

Focus behavior: automation is non-disruptive by default. `new_page` / `new_page_in_container` open tabs in the **background** (pass `active: true` to foreground), `navigate_page` and the DOM tools act on a tab by id without activating it, and `screenshot_page` captures without focus. The only tools that surface a tab to the foreground are `select_page`, `revisit_page` in `tab` mode (active workspace only) and an explicit `active: true` on `new_page` / `open_url` — and when the tab lives in another Zen workspace, those are also the only tools that make Zen switch workspaces. This means an agent can drive one container while you browse in another without your focus being stolen.

**Spaces.** A tab opened in a container is filed into the Zen space bound to that container, in the background, so it never lands in the space you happen to be in and your view doesn't move. Zen's Space Routing rules can't see a tab's container, so zen-mcp opens each container tab at a marker (`about:blank#zen-space=<container id>;`) that one rule per container sends to the right space, then loads the real URL. Install the rules with `npm run spaces:markers -- --write` and restart Zen once (it reads them at startup); `npm run check:spaces` verifies them and `scripts/probe-space-marker.mjs` proves it live. Your own browsing is untouched, since nothing you do produces a marker. Keep `zen.workspaces.force-container-workspace` off: it also files tabs by container, but switches your view to every tab it files.

## Navigation-memory outcomes

`get_domain_playbook` includes candidate, verified, suspect and obsolete observations. Automatic hints require a confirmed state outcome on the same keyed page identity; selector presence and successful action RPCs alone do not qualify.

To verify a fill result, use `nav_memory_feedback({ tabId: 101, id: "<note id>", outcome: "confirmed", check: { selector: "#field", state: "value", value: "expected result" } })`. The value is compared transiently and only a boolean is saved. Other supported states are `visible`, `enabled`, `checked` (with `present: true/false`) and `count` (with `count: N`). To retire a selector, report `obsolete` with `{ selector: "#old", present: false }`. The caller must choose a check relevant to the advice; code verifies the live assertion and scope. See [navigation memory](nav-memory.md) for privacy, promotion and evaluation details.
