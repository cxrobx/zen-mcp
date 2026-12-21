# Container routing: rules for the code and the table

The schema, precedence and failure modes are in [`docs/container-routing.md`](../container-routing.md). This page holds what to preserve when you change `server/src/routes.ts`, and how to add to the table.

## Keep in the code

- **A miss is an error, never a fallback.** `containerNamed` (`server/src/tools.ts`) errors when a rule names a container that doesn't exist, and `unmatchedConsoleClaim` (`server/src/routes.ts`) errors when a console URL names no configured project. The load path also keeps an absent file (no rules) distinct from a malformed one (reported error).
- The ways out of a console error are an explicit `container`, or a plain `routes` rule on the console host as its deliberate default. That rule ranks below the console tier, so property URLs still route per project.
- **Identity comes from path, query and fragment only** (`parseUrlTarget`, `containsToken`). Scanning the whole URL misroutes silently in two ways: a container owning a console's parent domain matches every URL on that console through its hostname, and `https://victim.org@console.example/` forges an identity through userinfo. Tokens match on boundaries, so `pocketbuddy.org` must not claim `notpocketbuddy.org` or `pocketbuddy.org.evil.com`.
- `domainToken` maps `*.example.com` to `.example.com`, not the apex. A config line's token must mean exactly what its host rule means.
- **A console URL's text decides its container**, so `?x=<domain>` or `#<domain>` can steer it. That is inherent to matching on the query, which is where consoles put the property. Don't narrow it further; excluding the fragment only breaks hash-routed consoles. It protects against accidents, not hostile URLs.
- **`projects`** gives a session its default container from its working directory (`matchProjectDir`, `applySessionDefault`). Keep `realpathSync.native` on both sides: plain `realpathSync` keeps a `~/projects/x` spelling that then misses a `~/Projects/x` rule. Refuse `~` and `/`, which would make it a catch-all.
- Only a fallback decision carries the hint to reopen with `container`. The server can't know which client a task is for, so the hint and the MCP `instructions` tell the agent. A routed decision has nothing to second-guess.

## Where a new entry goes

Keep one meaning per section, or the file stops recording why anything is where it is.

| Section | Means | Test |
|---|---|---|
| `containers` | Identity: strings that name the project | Would you want a Search Console URL containing this string routed here? If the question is nonsense, it doesn't belong. |
| `consoles` | Shared hosts where the wrong jar is an incident | Does every URL you'd open there carry some container's identity string? |
| `routes` | Residence: lives in a jar but names no project. Also the soft default for a console host. | `claude.ai` → Geek |
| `projects` | Session default by working directory | Is every session started here working for this container? A directory that serves several clients belongs to none of them. |

Every `containers` domain also becomes a console token (`compileTable`), so a domain filed there loosely can steer console URLs by accident.

- **Add a host on its first misroute**, one line at a time, then prove it with `container_routes({url: "<the real url>", reload: true})`. Unrouted hosts fail soft and every tab-open prints which rule decided, so waiting is cheap. Don't batch-add in advance.
- Be stricter with `consoles`. One entry turns soft fallbacks into errors for a whole host, so never add a host whose URLs don't carry a configured domain or alias (Google Analytics uses numeric property ids).
- **Never add a catch-all** (`"default"`, `"*"`). Host rules outrank the session default, so it would override `--container` and `projects` everywhere. The session default is already the catch-all layer.
- A `_readme` key at the top of the file is ignored by the loader.
