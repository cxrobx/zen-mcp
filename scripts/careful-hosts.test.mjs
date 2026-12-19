// Careful hosts (server/src/careful-hosts.ts): signed-in social sites whose terms ban automated
// access. Nothing is blocked; the agent gets the read-only rule the first time it touches such a
// site in a session, then a counted one-line reminder on every page load or scroll. These pin
// the matching, the once-then-remind cadence, the config file's replace-not-merge meaning, the
// fall-back on a malformed file, the off switch, and that the NavContext wrapper prepends it
// even with nav memory disabled.
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { CarefulHosts, DEFAULT_CAREFUL_DOMAINS, HEAVY_SESSION_THRESHOLD } from "../server/dist/careful-hosts.js";
import { NavContext } from "../server/dist/nav-memory.js";

const FULL = /^\[careful-site\] x\.com: this browser is signed in to the user's real account/;

test("first touch of a careful site gets the full rule, naming read-only, pace and the stop signals", () => {
  const c = new CarefulHosts(DEFAULT_CAREFUL_DOMAINS);
  const text = c.notice("open_url", "x.com");
  assert.match(text, FULL);
  assert.match(text, /Read only\. Never like, follow, reply, post/);
  assert.match(text, /no scroll loops/);
  assert.match(text, /rate limit, a captcha, "this request looks like it might be automated"/);
  assert.match(text, /Careful-site list: built-in defaults/);
});

test("after the first touch, reads stay quiet and loads/scrolls get a counted reminder", () => {
  const c = new CarefulHosts(["x.com"]);
  assert.match(c.notice("open_url", "x.com"), FULL);
  assert.equal(c.notice("get_page_text", "x.com"), null);
  assert.equal(c.notice("take_snapshot", "x.com"), null);
  assert.equal(
    c.notice("navigate_page", "x.com"),
    '[careful-site] 2 page loads, 0 scrolls on x.com this session. Read only, person\'s pace; stop at any rate-limit or "automated" warning.',
  );
  assert.match(c.notice("scroll", "x.com"), /2 page loads, 1 scroll on x\.com/);
});

test("past the heavy threshold the reminder says to finish and stop", () => {
  const c = new CarefulHosts(["x.com"]);
  for (let i = 0; i < HEAVY_SESSION_THRESHOLD; i++) c.notice("scroll", "x.com");
  assert.match(c.notice("scroll", "x.com"), /more than a person browses; finish with what you have and stop/);
});

test("subdomains match their registrable domain; www and case are ignored; other sites never match", () => {
  const c = new CarefulHosts(["x.com", "WWW.LinkedIn.com"]);
  assert.equal(c.match("mobile.x.com"), "x.com");
  assert.equal(c.match("www.linkedin.com"), "linkedin.com");
  assert.equal(c.match("X.COM"), "x.com");
  assert.equal(c.match("notx.com"), null);
  assert.equal(c.match("x.com.example.com"), null);
  assert.equal(c.match("example.com"), null);
});

test("an entry can scope to one subdomain without claiming the whole site", () => {
  const c = new CarefulHosts(["old.reddit.com"]);
  assert.equal(c.match("old.reddit.com"), "old.reddit.com");
  assert.equal(c.match("www.reddit.com"), null);
});

test("each careful site is counted on its own", () => {
  const c = new CarefulHosts(["x.com", "linkedin.com"]);
  c.notice("open_url", "x.com");
  assert.match(c.notice("open_url", "linkedin.com"), /^\[careful-site\] linkedin\.com: this browser/);
  assert.match(c.notice("open_url", "x.com"), /2 page loads, 0 scrolls on x\.com/);
});

function withEnv(vars, fn) {
  const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  Object.assign(process.env, vars);
  try { return fn(); } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
}

test("the config file replaces the defaults, a missing one means defaults, a malformed one falls back loudly", () => {
  const dir = mkdtempSync(join(tmpdir(), "careful-"));
  const file = join(dir, "careful-hosts.json");

  withEnv({ ZEN_MCP_CAREFUL_HOSTS_FILE: file }, () => {
    const missing = CarefulHosts.load();
    assert.equal(missing.match("x.com"), "x.com");
    assert.equal(missing.source, "built-in defaults");

    writeFileSync(file, JSON.stringify({ domains: ["example.org"] }));
    const custom = CarefulHosts.load();
    assert.equal(custom.match("example.org"), "example.org");
    assert.equal(custom.match("x.com"), null, "the file replaces, it does not merge");
    assert.equal(custom.source, file);

    writeFileSync(file, '{"domains": "x.com"}');
    const logs = [];
    const bad = CarefulHosts.load((m) => logs.push(m));
    assert.equal(bad.match("x.com"), "x.com");
    assert.equal(logs.length, 1);
    assert.match(logs[0], /malformed/);
  });
});

test("ZEN_MCP_CAREFUL_HOSTS=0 turns it off", () => {
  withEnv({ ZEN_MCP_CAREFUL_HOSTS: "0" }, () => assert.equal(CarefulHosts.load(), null));
});

const unusedDaemon = { call() { throw new Error("nav memory is off; the daemon must not be called"); } };
const text = (t) => ({ content: [{ type: "text", text: t }] });

test("the wrapper prepends the rule with nav memory OFF, and leaves other sites untouched", async () => {
  const nav = new NavContext(unusedDaemon, false, "k".repeat(64), new CarefulHosts(["x.com"]));
  const open = nav.wrap("open_url", async () => text("opened tab 7"));
  const onX = await open({ url: "https://x.com/search?q=example" });
  assert.match(onX.content[0].text, FULL);
  assert.match(onX.content[0].text, /\n\nopened tab 7$/);

  const elsewhere = await open({ url: "https://example.com/" });
  assert.equal(elsewhere.content[0].text, "opened tab 7");

  const again = await open({ url: "https://x.com/home" });
  assert.match(again.content[0].text, /^\[careful-site\] 2 page loads, 0 scrolls on x\.com this session\./);
});

test("location-free tools and a wrapper with no careful list never add anything", async () => {
  const nav = new NavContext(unusedDaemon, false, "k".repeat(64), new CarefulHosts(["x.com"]));
  const listed = await nav.wrap("list_pages", async () => text("tabs"))({ url: "https://x.com/" });
  assert.equal(listed.content[0].text, "tabs");

  const plain = new NavContext(unusedDaemon, false, "k".repeat(64));
  const r = await plain.wrap("open_url", async () => text("ok"))({ url: "https://x.com/" });
  assert.equal(r.content[0].text, "ok");
});

test("default tab reuse preserves existing careful-site tabs", () => {
  const nav = new NavContext({}, false, "test", new CarefulHosts(["social.example.com"]));
  assert.equal(nav.defaultTabReuse("m.social.example.com"), "never");
  assert.equal(nav.defaultTabReuse("example.com"), "host");
  assert.equal(new NavContext({}, false).defaultTabReuse("social.example.com"), "host");
});

test("defaultHuman turns on human-like interaction automatically on social/careful sites only", () => {
  const nav = new NavContext({}, false, "test", new CarefulHosts(DEFAULT_CAREFUL_DOMAINS));
  for (const url of [
    "https://x.com/home",
    "https://mobile.twitter.com/explore",
    "https://www.linkedin.com/feed/",
    "https://www.instagram.com/",
    "https://www.reddit.com/r/programming",
    "https://bsky.app/profile/example.bsky.social",
    "https://www.pinterest.com/ideas/",
    "https://www.tumblr.com/dashboard",
  ]) {
    assert.equal(nav.defaultHuman(url), true, `expected defaultHuman=true for ${url}`);
  }
  assert.equal(nav.defaultHuman("https://example.com/"), false);
  assert.equal(new NavContext({}, false).defaultHuman("https://x.com/home"), false);
});

test("MCP tools auto-enable human mode on social sites and honor explicit human=false", async () => {
  const { registerTools } = await import("../server/dist/tools.js");
  const { AgentModeController } = await import("../server/dist/agent-mode.js");
  const { Methods } = await import("../shared/dist/index.js");
  const registered = new Map();
  const fakeMcp = {
    registerTool(name, _config, handler) {
      registered.set(name, handler);
    },
  };
  const calls = [];
  const pages = [
    { tabId: 11, windowId: 1, index: 0, url: "https://x.com/home", title: "Home / X", active: true, cookieStoreId: "firefox-default", containerName: null },
    { tabId: 12, windowId: 1, index: 1, url: "https://example.com/", title: "Example", active: false, cookieStoreId: "firefox-default", containerName: null },
  ];
  const fakeDaemon = {
    async call(method, params) {
      calls.push({ method, params });
      if (method === Methods.PagesList) return { pages };
      if (method === Methods.DomClickByLocator || method === Methods.DomHoverByLocator) {
        return { tabId: params.tabId, matchedTag: "BUTTON", feedback: { url: pages.find(p => p.tabId === params.tabId).url, title: "T", navigated: false } };
      }
      if (method === Methods.DomTypeByLocator) {
        return {
          tabId: params.tabId, matchedTag: "INPUT",
          typing: { chars: 2, keystrokes: (params.actions ?? []).length, typos: 0, durationMs: 5 },
          feedback: { url: pages.find(p => p.tabId === params.tabId).url, title: "T", navigated: false },
        };
      }
      if (method === Methods.DomFillByLocator) {
        return { tabId: params.tabId, matchedTag: "INPUT", feedback: { url: pages.find(p => p.tabId === params.tabId).url, title: "T", navigated: false } };
      }
      if (method === Methods.DomScroll) {
        if (params.measureOnly) {
          return { tabId: params.tabId, x: 0, y: 0, atTop: true, atBottom: false, atLeft: true, atRight: true, targetDelta: { dx: 0, dy: 0 } };
        }
        return { tabId: params.tabId, x: 0, y: 100, atTop: false, atBottom: false, atLeft: true, atRight: true };
      }
      if (method === Methods.DomResolveLink) {
        return { tabId: params.tabId, href: "https://x.com/post/1", matchedTag: "A" };
      }
      if (method === Methods.PagesNew) {
        return { tabId: 13, windowId: 1, url: params.url, cookieStoreId: "firefox-default", containerName: null };
      }
      throw new Error(`unexpected rpc ${method}`);
    },
  };
  const nav = new NavContext(fakeDaemon, false, "k".repeat(64), new CarefulHosts(["x.com"]));
  const bgMode = new AgentModeController({ mode: "background", scope: "social", idleSeconds: 120, onLocked: "fallback", stickyCursor: true, stickyFocus: true, foregroundTabs: true, source: "test" });
  registerTools(fakeMcp, fakeDaemon, { current: null }, { name: "test", version: "0.0.0", daemonUrl: "ws://127.0.0.1:0" }, nav, bgMode);

  // On x.com: click, hover, type, fill, scroll, open_link_in_tab all default to human=true
  await registered.get("click")({ tabId: 11, selector: "button" });
  assert.equal(calls.at(-1).params.human, true, "click on x.com should auto-enable human");

  await registered.get("hover")({ tabId: 11, selector: "a" });
  assert.equal(calls.at(-1).params.human, true, "hover on x.com should auto-enable human");

  await registered.get("type")({ tabId: 11, selector: "input", text: "hi" });
  assert.equal(calls.at(-1).method, Methods.DomTypeByLocator);
  assert.ok(Array.isArray(calls.at(-1).params.actions), "type on x.com should send human typing actions");

  await registered.get("fill")({ tabId: 11, selector: "input", value: "hi" });
  assert.equal(calls.at(-1).method, Methods.DomTypeByLocator, "fill on x.com should route through human typing");
  assert.ok(Array.isArray(calls.at(-1).params.actions));

  await registered.get("scroll")({ tabId: 11, y: 0 });
  assert.equal(calls.at(-1).params.measureOnly, true, "scroll on x.com should run human measure+burst flow");

  calls.length = 0;
  await registered.get("open_link_in_tab")({ tabId: 11, selector: "a" });
  const resolveCall = calls.find(c => c.method === Methods.DomResolveLink);
  assert.equal(resolveCall.params.human, true, "open_link_in_tab on x.com should hover first by default");

  // Explicit human=false overrides the social-site default
  await registered.get("click")({ tabId: 11, selector: "button", human: false });
  assert.equal(calls.at(-1).params.human, undefined, "explicit human=false must disable human mode on x.com");

  await registered.get("fill")({ tabId: 11, selector: "input", value: "hi", human: false });
  assert.equal(calls.at(-1).method, Methods.DomFillByLocator, "explicit human=false on fill must use instant fill");

  // Non-social site (example.com) stays fast/non-human by default
  await registered.get("click")({ tabId: 12, selector: "button" });
  assert.equal(calls.at(-1).params.human, undefined, "click on example.com must stay non-human by default");

  await registered.get("fill")({ tabId: 12, selector: "input", value: "hi" });
  assert.equal(calls.at(-1).method, Methods.DomFillByLocator, "fill on example.com must stay instant by default");
});
