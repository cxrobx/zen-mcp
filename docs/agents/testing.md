# Probes and test suites

`*.test.mjs` files are offline suites (stub extension, no browser). Run them through their `npm run test:*` script, which builds first. `probe-*.mjs` files mostly drive live Zen; run them with `node scripts/<name>`. A script's header comment, where it has one, says what it asserts. Not every script is listed here.

Node 22 or newer, one suite at a time: see *Testing* in `CLAUDE.md`. If a shell picks up an older node, put a newer one first on `PATH`.

## No browser needed

| Script | Covers |
|---|---|
| `scripts/smoke.mjs` | Daemon + mock extension + MCP server. Use it for protocol-level changes. |
| `npm run test:tab-target` | `tabId` reached by identity across spaces, closed tabs error, `pageIdx` stays guarded |
| `npm run test:container-routes` | Host → container routing, `open_url` reuse, loud failures, `projects` |
| `npm run test:fill-secret` | The value never reaches the transcript; unbound host, unknown name and Keychain miss attempt no fill |
| `npm run test:credential-redact` | The masker's patterns, then every page-reading tool against a page carrying keys |
| `npm run test:batch` | `batch` order, stop on first failure, refusals |
| `npm run test:scripting` | `run_script`, `read_urls` and batch tab-following |
| `npm run test:careful-hosts` | Careful-site notices, matching, and the config file replacing the defaults |
| `npm run test:autofill-hint` | The recheck note on an empty password field, and foregrounding a hidden login tab |
| `npm run test:saved-login` | `use_saved_login`: reading the dropdown, choosing a row, refusals |
| `npm run test:click-feedback` | The page line after a click. It is read before a load commits, so it reports the page the click left. |
| `npm run test:network` | Network capture redaction, click request lines, feature switches |
| `npm run test:screenshot-diff` | PNG decoding and the diff report rules |
| `npm run test:jev` | The element collector and every `runGoal` stop rule |
| `npm run test:nav-memory`, `scripts/probe-navmem.mjs` | Nav memory against a scratch store, with a fake Claude executable and Ollama endpoint |

For nav-memory work run both of those plus `scripts/smoke.mjs`.

## Live Zen

Run the ones that match your change after installing the new extension.

| Script | Run it for |
|---|---|
| `probe.mjs`, `probe-info.mjs` | A quick check that the chain works (`list_containers`, `get_firefox_info`) |
| `probe-pages.mjs` | Opening, navigating, selecting and closing tabs |
| `probe-dom.mjs` | Snapshot, `evaluate_script`, uid resolution, screenshot |
| `probe-interact.mjs` | Click, hover, fill, rich editors, cancelled presses, the `_blank` new-tab note |
| `probe-tabid.mjs`, `probe-hidden.mjs` | Tab addressing, and tabs in other spaces (extension ≥ 0.0.18) |
| `probe-focus.mjs` | Background opens and screenshots don't take focus |
| `probe-snapshot-ids.mjs` | **Any** change to the snapshot walk |
| `probe-uid-selectors.mjs` | **Any** change to `selectorGenerator.ts` or a uid resolver (extension ≥ 0.0.26) |
| `probe-uid-identity.mjs` | **Any** change to `fingerprint.ts`, the walk or a uid action handler (extension ≥ 0.0.32) |
| `probe-redact.mjs` | Credential masking, screenshots included (extension ≥ 0.0.22). `--save <dir>` writes the PNG. |
| `probe-trusted.mjs` | Trusted input. Moves the real cursor and brings Zen forward. |
| `probe-network.mjs` | Network capture (extension ≥ 0.0.28) |
| `probe-screenshot-diff.mjs` | Screenshot diff; sets `ZEN_MCP_ENABLE=screenshot_diff` itself |
| `probe-scripting.mjs` | `read_urls`, `batch` and `run_script` on public pages; checks no tab is left behind |
| `probe-routes.mjs` | Routing. Reads the real table, then uses a throwaway one. |
| `probe-space-marker.mjs` | Space placement. Run it from a space other than the target's; `--active` also switches you there and back. |
| `probe-transition.mjs` | A timeline of what a page does after a click. Run it before tuning any wait constant. |
| `probe-goal.mjs` | Not runnable while `navigate_goal` is unregistered. Uses the real, metered TypeSafe API. |

`npm run check:spaces` reads the live Zen profile and needs no browser or daemon. `npm run spaces:markers` is a dry run; with `-- --write` it is the only thing in this repo that writes to the Zen profile. See `tabs-and-spaces.md`.

`npm run eval:features` runs real `claude -p` agents and costs money. The pass rule and results are in `docs/feature-benchmark.md`.
