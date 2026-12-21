# Tabs, Zen spaces and concurrent sessions

Read this before changing how tabs are listed, opened, addressed or shared. Zen's UI says "space"; the code and Zen's prefs often say "workspace". They are the same thing.

## Reaching tabs in other spaces

`browser.tabs.query({})` lists only the active space. Zen rebuilds `gBrowser.tabs` from the active strip and the WebExtension API iterates that, so no query flag (`hidden`, `populate`) changes it. Don't try to fix it with a better query.

The id map is not scoped. `tabs.get`, `scripting.executeScript`, `tabs.captureTab` and `tabs.update` reach any tab by id. `probeHiddenWorkspaceTabs` (`extension/src/handlers.ts`) uses that: ids are dense sequential integers, so it probes every id up to the highest seen, and `tabs.onCreated` keeps that horizon current. `pages.list({includeHidden})` and `pages.get` build on it, and `findTabById` (`server/src/tools.ts`) resolves a `tabId` outside the visible set, flagged `inActiveWorkspace: false`.

Selecting such a tab with `tabs.update({active: true})` makes Zen switch space natively. No keystrokes are needed.

What stays forbidden: `pageIdx` must never search other spaces, and nothing may re-resolve a lost tab by URL. Identity by id is fine; guessing by position or text is the bug this design removes. `scripts/probe-hidden.mjs` checks the live behavior and `scripts/tab-target.test.mjs` pins it offline.

`open_url` reuse only considers tabs whose `cookieStoreId` matches the routed container. It looks in the active space first, then the others, and says so when the tab was in another space. Never add a cross-container search.

## Filing a tab into its container's space

Zen exposes no space id to WebExtensions, so a plainly created tab lands in whichever space is active. Zen offers two placement mechanisms, and only one is usable:

- **`zen.workspaces.force-container-workspace` must stay off.** It files by container, but follows every move with an unconditional `changeWorkspace`, so every background tab an agent opens moves the user's view.
- **Space Routing** (`zen-space-routing.jsonlz4`) switches view only for foreground tabs, and tabs created by an extension count as background. Its rules match URLs, though, and can't see a container.

So `openTab` (`server/src/tools.ts`) creates every container tab at `about:blank#zen-space=<cookieStoreId>;` (`server/src/space-marker.ts`). One rule per container sends that marker to the container's space, and only then does the real URL load.

- Don't drop the trailing `;`. A "contains" rule for container 1 would also claim 10-19.
- Don't generate per-host rules instead. They miss every shared host, pull a `routes` host into the wrong space, and reopen the user's own link clicks as foreground tabs.
- Don't skip the close on failure in `openTab`. A failed load would strand an empty tab in a space the user isn't looking at.

Regenerate the rules with `npm run spaces:markers -- --write`, then restart Zen **before** opening the Space Routing dialog. Zen reads the file once at startup and writes its in-memory rules over it when that dialog closes. A container with no single bound space gets no rule, and its tabs land in the active space. `npm run check:spaces` reports that, a missing rule, a rule that catches a marker first, or the pref turned on.

Space data lives in `zen-sessions.jsonlz4` (mozlz4: `spaces[].containerTabId`, and each tab's `zenWorkspace`). It is rewritten every few seconds, so it tells you which space a tab is in without moving the user's view. Don't read `zen_workspaces` in `places.sqlite`: it is a one-time migration source that still lists deleted spaces and misses new ones.

## Settling a question about Zen

Read Zen's source, then test with a hand-made rule. Don't rely on memory, because this changes between Zen versions. The chrome JS is in `/Applications/Zen.app/Contents/Resources/browser/omni.ja`. Unzip it into a scratch directory (`unzip -qo`) and look at `modules/zen/ZenSpaceManager.mjs`, `modules/zen/spacerouting/` (including `ZenSpaceRoutingNavigation.sys.mjs`) and `chrome/browser/content/browser/tabbrowser/`.

- Space Routing Settings is the last item in the space's right-click menu, not in Settings.
- The dialog applies each edit to the live rules at once and writes the file on close, so a one-rule experiment needs no restart and no code.
- A routed tab keeps the container it was created with. Zen substitutes the space's container only when `userContextId` is undefined, so a marker can't change a tab's cookie jar.
- Zen discards an empty new-tab page when you leave its space, so a remembered "where the user was" tab id can be gone by the time you select it.

## Private windows

Firefox rejects a non-private `cookieStoreId` in a private window ("Illegal to set non-private cookieStoreId in a private window"), and `tabs.create` inherits focus. If a private window has focus, every container tab-open fails, and the extension can't see that window to name it. `containerWindowId` (`extension/src/handlers.ts`) picks a window the extension can see, preferring the focused one, and `PagesNew` passes it whenever a `cookieStoreId` is set. Don't go back to letting `tabs.create` choose.

## A new tab reads `about:blank` until it commits

`pendingUrls` (`server/src/tools.ts`) remembers for about 30 s what this session asked each tab to load, and `effectivePageUrl` uses it while the tab is blank. Without it, a second `open_url` right after the first opens a duplicate. For the same reason `new_page` and `open_url` report the requested URL, not the extension's `result.url`. Don't replace this with `page.url`.

## Many sessions, one browser

Every Claude session has its own MCP server on the one daemon. The multiplexing is sound: the daemon routes each response by request id, the extension handles requests concurrently, and session state (`--container` default, container-name cache, `pendingUrls`, nav-memory injection) lives in the server process. Don't move that state into the daemon.

What collides is the browser's own tab state:

- `pageIdx` re-points when any session opens or closes a tab. Address by `tabId`.
- `expectTabSet` fingerprints the whole visible set, so another session's new tab trips it. That fails safe. Don't narrow it to one tab to quiet it, or it stops protecting positional addressing.
- Snapshot uid maps are keyed by `tabId`, so two sessions snapshotting one tab overwrite each other and the loser gets `uid "N_M" not found`. That is the correct loud failure.
- `pendingUrls` knows only tabs this process drove, so two sessions opening the same host at once each open one. The next `open_url` reuses one of them.
