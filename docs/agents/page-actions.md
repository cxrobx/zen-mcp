# Snapshots, uids and page actions

Read this before changing the snapshot walk, selectors, uid resolvers, clicks, fills, trusted input or `evaluate_script`. Most of it is in `extension/src/handlers.ts` and `extension/src/snapshot/`.

## Snapshot

- **An element id is author-controlled text, never a selector.** One id containing a quote, interpolated into `label[for="…"]`, once made `querySelector` throw and emptied the snapshot of a page with 922 controls. Use `CSS.escape`, keep the `try/catch` backstop (ids can hold newlines and lone surrogates), and return `snapshotError` instead of an empty tree, because an empty snapshot looks the same as a page with no controls. Run `scripts/probe-snapshot-ids.mjs` after any change to the walk.
- **"Visible" is style-only.** `isVisible` checks display, visibility and opacity, not geometry. `collectInteractive` caps at 254 controls, so it sorts on `computed.inViewport` first. Keep that a stable sort, never a filter: `navigate_goal` can't scroll, so a dropped control would be unreachable. Elements with no viewport data sort with the on-screen group, so an older extension keeps DOM order.
- **Open shadow roots are walked**, and a selector crosses each one with ` >>> ` (`host >>> inner`). `deepQueryAll` splits on it, and is duplicated in each injected function because those are serialized. A new resolver that uses plain `querySelector` misses every shadow-DOM control.
- **Uid maps** are kept in memory and in `browser.storage.session`. Keep writes small and keyed by `tabId`, and clear both when navigation invalidates them.

## Uids must hit exactly the element that was seen

No element reference survives between `executeScript` calls, so each uid action queries its stored selector again. Two checks guard that:

1. **The selector matches exactly one element.** `localCssSelector` (`selectorGenerator.ts`) indexes any attribute step a sibling also matches, verifies the result with `selectsOnly`, and otherwise returns a positional path. `findBySelector`, `locateForTrustedInput` and `runScrollCommand` refuse a uid selector that matches more than one. Before this, every row sharing a `data-testid` shared a selector, and a fill meant for City went into Street 1. Locator (`css:` …) callers keep first-match; only uids carry the one-element promise.
2. **It is still the same element.** A positional selector stays unique when a row is inserted above it, but names the neighbouring row. The walk stores a fingerprint (`fp`, `snapshot/fingerprint.ts`: tag, role, name, row text), and `lookupUidForAction` rechecks it in the uid's frame before acting. Use it in any handler that changes the page; `lookupUidEntry` is for reads only.

Don't put input values, or anything that changes when the agent itself types, into the fingerprint. Don't turn a refusal into "take the first match" or "use the old selector". Run `probe-uid-selectors.mjs` after changing `selectorGenerator.ts` or a uid resolver, and `probe-uid-identity.mjs` after changing `fingerprint.ts`, the walk or a uid action handler.

## Clicks

- **A click is dispatched on the element, not at coordinates**, so an overlay doesn't intercept it. The page may still ignore it while in a modal state, so the result carries `occludedBy`, a description of what is painted over the click point. That is a diagnosis: don't turn it into a refusal, which would break legitimate clicks under transparent layers. `navigate_goal` stops only when the control is covered **and** nothing changed.
- **`pointerClick` honours a cancelled press.** A cancelled `pointerdown` skips `mousedown`, `mouseup` and focus; a cancelled `mousedown` skips focus; `click` always fires. Forcing focus opens and instantly closes Radix-style menus. `probe-interact.mjs` pins it.
- **All of it is untrusted.** Pages see `isTrusted: false` and the browser grants no user activation. A click that opens a tab is popup-blocked (the result names the URL to `open_url`), clipboard, fullscreen, file pickers and audible autoplay are unreachable, `hover` never sets CSS `:hover`, and `press_key` fires only the page's listeners. The user-facing list is *Input is synthetic* in `docs/limitations.md`; keep the two in step. Don't describe this MCP as interacting "like a person".

## Trusted input

`trusted: true` (`server/src/trusted.ts`, helper in `native/`) posts a real macOS click or key at the element's screen point, so it brings the tab forward and moves the cursor.

- It stays opt-in. The one exception is the user's own setting (`~/.config/zen-mcp/agent-mode.json`, env or CLI), which can make it the default for matching sites. A `set_agent_mode` call can narrow that setting, never widen it (`widenedAgentModeKeys`, `server/src/agent-mode.ts`).
- When the target is not visible, covered or moved, or Zen isn't frontmost, it clicks nothing. Don't soften those refusals.
- `native/build.sh` signs the helper with a Developer ID so its Accessibility grant survives rebuilds.

## Fills in rich editors

Firefox gates editing `execCommand`s on `document.hasFocus()`, which is false in a background tab, and on Lexical, ProseMirror or Slate it returns `true` while inserting nothing. So `richInsert` uses `execCommand` only with focus, otherwise sends a synthetic `beforeinput` with an explicit Range, and **verifies by reading the DOM back**. Fire `input` yourself only when the editor did not `preventDefault` the `beforeinput`, or the text inserts twice. If the readback fails, `runFillLike` focuses the window and retries. Don't simplify this to `textContent = value` or trust `execCommand`'s return value.

## Screenshots

`screenshot_page` uses `tabs.captureTab(tabId)`, which shoots a background tab without activating it. `captureVisibleTab` needed activation and failed in Zen even with `<all_urls>`. `scripts/probe-focus.mjs` checks that focus doesn't change. `captureTab` needs "Access your data for all websites", which the user turns on in `about:addons`; declaring `<all_urls>` in the manifest is not enough. `scripting.executeScript` works without it.

Credentials are masked in the page before the capture (`extension/src/mask/inject.ts`, isolated world, all frames) and restored in a `finally`. The page stays masked until the last of several overlapping captures finishes, with a 15 s failsafe restore. If the mask pass errors on a web page, nothing is captured.

## `evaluate_script`

The bundled Babel transpiles the body to ES5 and eval5 interprets it, with no `eval()` or `Function()`, so a strict page CSP doesn't block it. The body is synchronous, uses `return`, and must return a JSON-serializable value, not a DOM node.
