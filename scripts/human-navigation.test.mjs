import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { WebSocket } from "ws";
import { planNavPause } from "@zen-mcp/shared";
import { SessionNavTracker } from "../server/dist/nav-session.js";

test("navigation pauses are repeatable, varied and clamped", () => {
  const values = new Set();
  for (let seed = 0; seed < 100; seed++) {
    const ms = planNavPause({ seed });
    assert.equal(ms, planNavPause({ seed }));
    assert.ok(ms >= 250 && ms <= 1200);
    values.add(ms);
  }
  assert.ok(values.size > 20);
  assert.equal(planNavPause({ minMs: 10, maxMs: 5 }), 10);
  assert.equal(planNavPause({ minMs: 0, maxMs: 0 }), 0);
});

test("tab stacks branch, deduplicate and retain sanitized recent visits after closure", () => {
  const nav = new SessionNavTracker();
  const visit = (path, tabId = 1) => nav.recordVisit({ tabId, url: "https://example.com/" + path, source: "test" });
  visit("a"); visit("a/"); visit("b"); visit("c");
  assert.equal(nav.findVisits().length, 3);
  assert.equal(nav.stepsBackTo(1, "/A").steps, 2);
  nav.recordHistoryMove(1, "back", 2);
  assert.equal(nav.stepsBackTo(1), null);
  nav.recordHistoryMove(1, "forward", 1);
  visit("d?token=private-value");
  nav.recordHistoryMove(1, "forward", 10);
  assert.equal(nav.stepsBackTo(1).entry.url, "https://example.com/b");
  assert.equal(nav.stepsBackTo(1, "/c"), null);
  visit("other", 2);
  nav.recordTabSelected(1);
  assert.equal(nav.previousTabId(1), 2);
  nav.recordTabClosed(1);
  assert.equal(nav.previousTabId(2), undefined);
  assert.equal(nav.stepsBackTo(1), null);
  assert.ok(nav.findVisits({ url: "/D?", tabId: 1 }).length);
  assert.doesNotMatch(nav.formatHistory(), /private-value/);
  assert.match(nav.formatHistory(), /closed.*token=…/);
  for (let i = 0; i < 250; i++) visit(String(i), 2);
  assert.equal(nav.findVisits().length, 200);
  assert.equal(nav.stepsBackTo(2, "/150").steps, 99);
  assert.equal(nav.stepsBackTo(2, "/149"), null);
});

test("injected resolver waits, hovers without clicking, and rejects ambiguous or unsafe links", async () => {
  const window = {}, events = [];
  class Event { constructor(type) { this.type = type; } }
  let link = { tagName: "A", href: "https://example.com/path", textContent: " Read   more " };
  const el = { closest: () => link, tagName: "SPAN", scrollIntoView() {},
    getBoundingClientRect: () => ({ left: 10, right: 60, top: 10, bottom: 40 }),
    getRootNode: () => document, dispatchEvent(e) { events.push(e.type); return true; } };
  let matches = [];
  const document = { querySelectorAll: () => matches, elementFromPoint: () => el };
  runInNewContext(await readFile("extension/dist/human/inject.js", "utf8"), {
    window, document, innerWidth: 100, innerHeight: 100, performance, setTimeout,
    getComputedStyle: () => ({}), PointerEvent: Event, MouseEvent: Event,
  });
  const resolve = window.__zenExtMcpHuman.resolveLink;
  setTimeout(() => { matches = [el]; }, 10);
  const result = await resolve({ locator: { kind: "css", selector: "span" }, timeoutMs: 500,
    human: { dwellMs: 0, durationMs: 0, select: true } });
  assert.equal(result.text, "Read more");
  assert.equal(result.matchedTag, "A");
  assert.ok(result.hoverPoint && events.includes("mousemove") && !events.includes("click"));
  matches = [el, el];
  await assert.rejects(resolve({ selector: "span" }), /ambiguous/);
  matches = [el];
  link.href = "mailto:you@example.com";
  await assert.rejects(resolve({ selector: "span" }), /HTTP/);
  link = null;
  await assert.rejects(resolve({ selector: "span" }), /not a link/);
});

test("navigation tools over MCP and the daemon", { timeout: 20000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), "zen-navigation-"));
  const tokenFile = join(dir, "auth.token");
  const port = "18937";
  const args = ["--port", port, "--token-file", tokenFile];
  const daemon = spawn(process.execPath, ["daemon/dist/index.js", ...args, "--nav-db", join(dir, "nav")]);
  let ws, client;
  t.after(async () => {
    await client?.close();
    ws?.terminate();
    if (daemon.kill()) await once(daemon, "exit");
    await rm(dir, { recursive: true, force: true });
  });
  let token;
  for (let i = 0; !token && i < 50; i++) {
    await sleep(100);
    token = await readFile(tokenFile, "utf8").catch(() => "");
  }
  assert.ok(token);
  ws = new WebSocket(`ws://127.0.0.1:${port}`);
  await once(ws, "open");
  ws.send(JSON.stringify({ type: "hello", protocolVersion: 1, role: "extension", token: token.trim() }));
  assert.equal(JSON.parse((await once(ws, "message"))[0]).type, "welcome");
  const calls = [];
  const store = "firefox-container-7";
  const base = "https://example.com/";
  const pages = [{ tabId: 1, windowId: 1, index: 0, url: base, title: "Example", active: true,
    cookieStoreId: store, containerName: "Example" }];
  // A tab in another Zen workspace: listed only with includeHidden, and never to be selected.
  const hiddenTab = { tabId: 90, windowId: 1, index: 0, url: base + "elsewhere-space", title: "Hidden",
    active: false, cookieStoreId: store, containerName: "Example", inActiveWorkspace: false };
  const containers = [{ cookieStoreId: store, name: "Example", color: "blue", icon: "circle" },
    { cookieStoreId: "firefox-container-9", name: "Routed", color: "red", icon: "circle" }];
  const routeFile = join(dir, "containers.json");
  await writeFile(routeFile, JSON.stringify({ routes: { Routed: ["routed.example"] } }));
  let nextId = 2;
  const stacks = new Map([[1, [base]]]);
  ws.on("message", data => {
    const { type, method, params, id } = JSON.parse(data);
    if (type !== "request") return;
    calls.push({ method, ...params });
    const page = pages.find(p => p.tabId === params?.tabId);
    let result = { tabId: params?.tabId };
    if (method === "pages.list") result = { pages: params?.includeHidden ? [...pages, hiddenTab] : pages };
    if (method === "pages.get") result = { page: pages.find(p => p.tabId === params.tabId) ?? null };
    if (method === "containers.list") result = { containers };
    if (method === "pages.new") {
      result = { ...pages[0], ...params, active: !!params.active, tabId: nextId++, index: pages.length };
      pages.push(result);
      stacks.set(result.tabId, []);
    }
    if (method === "pages.navigate") {
      page.url = params.url;
      stacks.get(page.tabId).push(page.url);
    }
    if (method === "pages.navigateHistory" && params.direction === "back") {
      const stack = stacks.get(page.tabId);
      if (stack.length > 1) stack.pop();
      page.url = stack.at(-1) ?? page.url;
    }
    if (method === "pages.select") pages.forEach(p => { p.active = p === page; });
    if (method === "pages.close") pages.splice(pages.indexOf(page), 1);
    if (method === "dom.clickByLocator") {
      page.url = base + "clicked";
      stacks.get(page.tabId).push(page.url);
      result.feedback = { url: page.url, title: "Clicked", navigated: true };
    }
    if (method === "dom.resolveLink") result.href = params.locator?.selector === "#routed" ? "https://routed.example/x"
      : base + (params.uid ? "uid" : "article?token=private-value");
    ws.send(JSON.stringify({ type: "response", id, result }));
  });
  client = new Client({ name: "navigation-test", version: "1" });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: ["server/dist/index.js", ...args],
    env: { ZEN_MCP_NAV_MEMORY: "0", ZEN_MCP_ROUTES: routeFile },
  }));
  const call = async (name, args, error = false) => {
    const r = await client.callTool({ name, arguments: args });
    assert.equal(!!r.isError, error, r.content[0].text);
    return r.content[0].text;
  };
  const target = { tabId: 1 };
  const navigate = path => call("navigate_page", { ...target, url: base + path });
  const revisit = (args, error) => call("revisit_page", args, error);
  await call("click", { ...target, selector: "#next" });
  assert.match(await revisit({ list: true }), /interaction.*clicked/);
  assert.match(await revisit({ ...target, mode: "back" }), /back steps=1.*example.com/);
  calls.length = 0;
  await navigate("a"); await navigate("b");
  const start = performance.now();
  await call("navigate_history", { ...target, direction: "back", steps: 2, human: true,
    humanOptions: { minMs: 5, maxMs: 10, seed: 7 } });
  assert.ok(performance.now() - start >= 5);
  assert.deepEqual(calls.filter(c => c.method === "pages.navigateHistory").map(c => c.direction), ["back", "back"]);
  await navigate("a"); await navigate("b"); await navigate("c");
  assert.match(await revisit({ ...target, mode: "auto", url: "/a" }), /back steps=2.*example.com\/a/);
  assert.match(await revisit({ ...target, mode: "back" }), /back steps=1/);
  assert.equal(await call("navigate_history", { ...target, direction: "back" }), "tabId=1 back");
  assert.match(await revisit({ ...target, mode: "back" }), /back steps=1/);
  const open = args => call("open_link_in_tab", { ...target, ...args });
  assert.match(await open({ selector: "#link", human: true }), /tabId=2/);
  const resolved = calls.find(c => c.method === "dom.resolveLink");
  assert.equal(resolved.human, true);
  assert.deepEqual(resolved.locator, { kind: "css", selector: "#link" });
  const created = calls.find(c => c.method === "pages.new");
  assert.equal(created.cookieStoreId, store);
  assert.equal(created.url, "about:blank#zen-space=" + store + ";");
  assert.match(await open({ uid: "1_2" }), /tabId=3/);
  assert.equal(calls.findLast(c => c.method === "dom.resolveLink").uid, "1_2");
  for (const args of [{}, { selector: "a", uid: "1_2" }])
    assert.match(await call("open_link_in_tab", { ...target, ...args }, true), /exactly one/);
  assert.doesNotMatch(await revisit({ list: true }), /private-value/);
  assert.match(await revisit({ ...target, mode: "auto", url: "article" }), /selected tabId=2/);
  assert.match(await revisit({ tabId: 2, mode: "tab" }), /selected tabId=3/);
  await call("close_page", { tabId: 2 });
  assert.match(await revisit({ ...target, mode: "auto", url: "article" }), /reopened tabId=4/);
  assert.equal(pages.at(-1).url, base + "article?token=private-value");
  assert.equal(calls.findLast(c => c.method === "pages.new").cookieStoreId, store);
  assert.match(await revisit({ ...target, mode: "reopen", url: "/uid", inCurrentTab: true }), /reopened tabId=1/);
  assert.equal(pages[0].url, base + "uid");
  assert.match(await call("revisit_page", { url: "missing" }, true), /NOT_FOUND/);

  // A host rule decides the jar for a link, even from a tab in another container.
  assert.match(await open({ selector: "#routed" }), /Routed/);
  assert.equal(calls.findLast(c => c.method === "pages.new").cookieStoreId, "firefox-container-9");

  // Tab mode never reaches into another workspace, and active:false never selects a tab.
  assert.match(await revisit({ ...target, mode: "tab", url: "elsewhere-space" }, true), /No matching open tab/);
  assert.ok(!calls.some(c => c.method === "pages.select" && c.tabId === 90));
  assert.match(await revisit({ ...target, mode: "tab", active: false }, true), /active: false/);
  calls.length = 0;
  assert.match(await revisit({ ...target, mode: "auto", url: "article", active: false }), /reopened/);
  assert.ok(!calls.some(c => c.method === "pages.select"));
  assert.equal(calls.findLast(c => c.method === "pages.new").active, false);

  // History made outside the tools: recorded step counts are not trusted.
  await navigate("p"); await navigate("q");
  pages[0].url = base + "typed-by-hand";
  stacks.get(1).push(pages[0].url);
  assert.match(await revisit({ ...target, mode: "back", url: "/p" }, true), /navigated outside/);
  calls.length = 0;
  assert.doesNotMatch(await revisit({ ...target, mode: "auto", url: "/p" }), /back steps/);
  assert.ok(!calls.some(c => c.method === "pages.navigateHistory"));
});
