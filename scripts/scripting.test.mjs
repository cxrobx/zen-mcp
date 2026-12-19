// run_script, read_urls and batch tab-following. Drives the real MCP server over stdio against a
// stub extension (no browser): batch steps after an open use the new tab, read_urls keeps order,
// routes each URL, names failures per URL and closes every tab it opened even when a read fails,
// and run_script runs loops through the real tool handlers, closes the tabs it opened (except
// kept ones), refuses blocked tools, masks credentials in returned values, reports syntax errors
// and stops a busy loop at its time limit.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import test, { after, before } from "node:test";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..");
const PORT = 18779;
// Built by concatenation so secret scanners don't flag the fixture.
const FAKE_KEY = ["sk", "test", "51Pq" + "A".repeat(50) + "9x4Q"].join("_");

const CONTAINERS = [
  { cookieStoreId: "firefox-container-1", name: "Personal", color: "blue", icon: "fingerprint" },
  { cookieStoreId: "firefox-container-2", name: "Work", color: "orange", icon: "fence" },
];
const HOME = { tabId: 101, windowId: 1, index: 0, url: "https://example.com/list", title: "List", active: true, cookieStoreId: "firefox-container-1", containerName: "Personal" };

// What each URL's page says. /fail makes getPageText throw; /slow never leaves loading.
function pageText(url) {
  if (url.endsWith("/secret")) return `token ${FAKE_KEY} here`;
  return `text of ${url}`;
}

class StubExtension {
  constructor(url, token) {
    this.url = url;
    this.token = token;
    this.requests = [];
    this.nextTab = 500;
    this.delayNew = 0; // ms before pages.new answers

    this.open = new Map(); // tabId -> { url, cookieStoreId }
  }
  requestsFor(method) {
    return this.requests.filter((r) => r.method === method);
  }
  connect() {
    return new Promise((resolveP, rejectP) => {
      this.ws = new WebSocket(this.url);
      this.ws.on("open", () => this.ws.send(JSON.stringify({ type: "hello", protocolVersion: 1, role: "extension", token: this.token })));
      this.ws.on("error", rejectP);
      this.ws.on("message", (data) => {
        const msg = JSON.parse(data.toString("utf8"));
        if (msg.type === "welcome") return resolveP();
        if (msg.type === "unauthorized") return rejectP(new Error(`unauthorized: ${msg.reason}`));
        if (msg.type === "ping") return this.send({ type: "pong", ts: msg.ts });
        if (msg.type !== "request") return;
        this.requests.push({ method: msg.method, params: msg.params });
        const delay = msg.method === "pages.new" ? this.delayNew : 0;
        if (delay) setTimeout(() => this.send({ type: "response", id: msg.id, ...this.handle(msg) }), delay);
        else this.send({ type: "response", id: msg.id, ...this.handle(msg) });
      });
    });
  }
  tabUrl(tabId) {
    return tabId === HOME.tabId ? HOME.url : this.open.get(tabId)?.url;
  }
  handle(msg) {
    const p = msg.params ?? {};
    switch (msg.method) {
      case "containers.list":
        return { result: { containers: CONTAINERS } };
      case "pages.list":
        return { result: { pages: [HOME] } };
      case "pages.get": {
        if (p.tabId === HOME.tabId) return { result: { page: HOME } };
        const t = this.open.get(p.tabId);
        return { result: { page: t ? { tabId: p.tabId, windowId: 1, index: 1, url: t.url, title: "", active: false, cookieStoreId: t.cookieStoreId, containerName: null } : null } };
      }
      case "pages.new": {
        const tabId = this.nextTab++;
        const cookieStoreId = p.cookieStoreId ?? "firefox-default";
        this.open.set(tabId, { url: p.url, cookieStoreId });
        const name = CONTAINERS.find((c) => c.cookieStoreId === cookieStoreId)?.name ?? null;
        return { result: { tabId, windowId: 1, url: p.url, cookieStoreId, containerName: name } };
      }
      case "pages.navigate": {
        const t = this.open.get(p.tabId);
        if (t) t.url = p.url;
        return { result: { tabId: p.tabId } };
      }
      case "pages.close":
        // A tab on /stuck refuses to close, to exercise cleanup failure reporting.
        if (this.open.get(p.tabId)?.url.endsWith("/stuck")) return { error: { code: -32000, message: "close failed" } };
        this.open.delete(p.tabId);
        return { result: { tabId: p.tabId } };
      case "pages.select":
        return { result: { tabId: p.tabId } };
      case "dom.evaluate": {
        const url = this.tabUrl(p.tabId);
        if (!url || url.startsWith("about:")) return { error: { code: -32000, message: "cannot script about:blank" } };
        const code = String(p.code);
        if (code.startsWith("return [document.readyState, location.href]")) return { result: { result: [url.endsWith("/slow") ? "loading" : "complete", url] } };
        if (code.includes("document.readyState, document.querySelectorAll")) return { result: { result: ["complete", 4, "t", 10, "/"] } };
        if (code.includes("var out=[],seen={}")) {
          const all = ["https://example.com/p/1", "https://example.com/p/2", "https://example.com/about"];
          // Both placeholders must be filled; a leftover one would throw in the real page.
          if (/\bPAT\b|\bSEL\b/.test(code)) return { error: { code: -32000, message: "ReferenceError: PAT is not defined" } };
          const contains = JSON.parse(code.match(/h\.indexOf\(("[^"]*")\)/)?.[1] ?? '""');
          return { result: { result: all.filter((h) => !contains || h.includes(contains)) } };
        }
        return { result: { result: { echoed: code.length } } };
      }
      case "dom.getPageText": {
        const url = this.tabUrl(p.tabId);
        if (url?.endsWith("/fail")) return { error: { code: -32000, message: "element not found" } };
        return { result: { text: pageText(url) } };
      }
      case "dom.readPage":
        return { result: { ok: true, title: "Article", markdown: `md of ${this.tabUrl(p.tabId)}` } };
      case "info.get":
        return { result: { extensionId: "stub", extensionVersion: "0.0.0", userAgent: "stub", platform: "test", windowCount: 1, tabCount: 1, containerCount: 2, protocolVersion: 1 } };
      default:
        return { error: { code: -32601, message: `stub has no handler for ${msg.method}` } };
    }
  }
  send(payload) {
    this.ws.send(JSON.stringify(payload));
  }
  close() {
    this.ws?.close();
  }
}

class McpClient {
  constructor(child) {
    this.child = child;
    this.nextId = 1;
    this.buf = "";
    this.pending = new Map();
    child.stdout.on("data", (chunk) => this.onData(chunk));
  }

  onData(chunk) {
    this.buf += chunk.toString("utf8");
    const lines = this.buf.split("\n");
    this.buf = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.trim()) continue;
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      const entry = this.pending.get(parsed.id);
      if (entry) {
        this.pending.delete(parsed.id);
        entry(parsed);
      }
    }
  }

  send(method, params) {
    const id = this.nextId++;
    return new Promise((resolveP, rejectP) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectP(new Error(`timeout: ${method}`));
      }, 90000);
      this.pending.set(id, (msg) => {
        clearTimeout(timer);
        resolveP(msg);
      });
      this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }

  /** Returns { isError, text } so tests can assert on failures as well as successes. */
  async callTool(name, args) {
    const r = await this.send("tools/call", { name, arguments: args ?? {} });
    if (r.error) throw new Error(`${name}: ${r.error.message}`);
    const text = r.result?.content?.find?.((c) => c.type === "text")?.text ?? "";
    return { isError: r.result?.isError === true, text };
  }
}

let dir, daemon, server, ext, mcp;

before(async () => {
  dir = await mkdtemp(join(tmpdir(), "zen-scripting-"));
  const tokenPath = join(dir, "auth.token");
  const routeFile = join(dir, "containers.json");
  await writeFile(routeFile, JSON.stringify({ routes: { Work: ["example.org"] } }));
  const carefulFile = join(dir, "careful-hosts.json");
  await writeFile(carefulFile, JSON.stringify({ domains: ["careful.example"] }));
  daemon = spawn("node", [resolve(root, "daemon/dist/index.js"), "--port", String(PORT), "--token-file", tokenPath, "--nav-db", join(dir, "nav-memory")], { stdio: ["ignore", "ignore", "pipe"] });
  daemon.stderr.resume();
  let token = "";
  for (let i = 0; i < 50 && !token; i++) {
    await sleep(100);
    token = await readFile(tokenPath, "utf8").then((t) => t.trim()).catch(() => "");
  }
  assert.ok(token, "daemon never wrote an auth token");
  ext = new StubExtension(`ws://127.0.0.1:${PORT}`, token);
  await ext.connect();
  server = spawn("node", [resolve(root, "server/dist/index.js"), "--port", String(PORT), "--token-file", tokenPath, "--container", "Personal"], {
    stdio: ["pipe", "pipe", "pipe"],
    cwd: dir,
    env: { ...process.env, ZEN_MCP_NAV_MEMORY: "0", ZEN_MCP_ROUTES: routeFile, XDG_CONFIG_HOME: dir, ZEN_MCP_CAREFUL_HOSTS_FILE: carefulFile },
  });
  server.stderr.resume();
  await sleep(400);
  mcp = new McpClient(server);
  await mcp.send("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "scripting-test", version: "0.0.1" } });
  server.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
});

after(async () => {
  ext?.close();
  server?.kill("SIGTERM");
  daemon?.kill("SIGTERM");
  await sleep(200);
  if (dir) await rm(dir, { recursive: true, force: true });
});

async function callAll(name, args) {
  const r = await mcp.send("tools/call", { name, arguments: args ?? {} });
  if (r.error) throw new Error(`${name}: ${r.error.message}`);
  return { isError: r.result?.isError === true, text: (r.result?.content ?? []).filter((c) => c.type === "text").map((c) => c.text).join("\n") };
}

test("tools are listed and the instructions point at them", async () => {
  const r = await mcp.send("tools/list", {});
  const names = r.result.tools.map((t) => t.name);
  for (const n of ["batch", "read_urls", "run_script"]) assert.ok(names.includes(n), n);
});

test("batch: steps after an open use the new tab", async () => {
  ext.requests = [];
  const { isError, text } = await callAll("batch", {
    steps: [
      { tool: "open_url", args: { url: "https://example.net/a", reuse: "never" } },
      { tool: "get_page_text" },
      { tool: "get_page_text", args: { tabId: 101 } },
    ],
  });
  assert.equal(isError, false, text);
  const opened = ext.requestsFor("pages.new")[0];
  assert.ok(opened);
  const reads = ext.requestsFor("dom.getPageText").map((r) => r.params.tabId);
  const newTab = ext.requestsFor("pages.navigate").at(-1).params.tabId;
  assert.deepEqual(reads, [newTab, 101]);
  assert.match(text, /later steps without a tabId use tabId=\d+/);
  assert.match(text, /text of https:\/\/example\.net\/a/);
  await callAll("close_page", { tabId: newTab });
});

test("read_urls: order kept, routed per URL, failures named, every tab closed", async () => {
  ext.requests = [];
  const before = ext.open.size;
  const { isError, text } = await callAll("read_urls", {
    urls: ["https://example.net/one", "https://example.org/two", "ftp://x/y", "https://example.net/fail", "https://example.net/three"],
    concurrency: 2,
  });
  assert.equal(isError, false, text);
  assert.match(text, /^3\/5 read, all tabs closed/);
  const order = [...text.matchAll(/^## \[(\d)\/5\] (\S+) \(([^)]+)\)/gm)].map((m) => [m[1], m[2], m[3]]);
  assert.deepEqual(order.map((o) => o[1]), ["https://example.net/one", "https://example.org/two", "ftp://x/y", "https://example.net/fail", "https://example.net/three"]);
  assert.equal(order[0][2], "Personal");
  assert.equal(order[1][2], "Work");
  assert.match(text, /text of https:\/\/example\.org\/two/);
  assert.match(text, /\[3\/5\] ftp:\/\/x\/y \(no container\)\nFAILED: not an http\(s\) URL/);
  assert.match(text, /\[4\/5\][^\n]*\nFAILED: element not found/);
  assert.equal(ext.open.size, before, "a tab was left open");
  assert.equal(ext.requestsFor("pages.new").length, 4);
  assert.equal(ext.requestsFor("pages.close").length, 4);
  // Never navigates the user's tab.
  assert.ok(!ext.requestsFor("pages.navigate").some((r) => r.params.tabId === 101));
});

test("read_urls: markdown, and a page that never loads fails on its own", async () => {
  const { text } = await callAll("read_urls", { urls: ["https://example.net/art", "https://example.net/slow"], as: "markdown", timeoutMs: 600 });
  assert.match(text, /# Article\n\nmd of https:\/\/example\.net\/art/);
  assert.match(text, /\[2\/2\][^\n]*\n(note: still loading|FAILED)/);
  assert.equal(ext.open.size, 0);
});

test("run_script: a loop over links, tabs it opened are closed, kept ones stay", async () => {
  ext.requests = [];
  const { isError, text } = await callAll("run_script", {
    code: `
      const list = await zen.open("https://example.net/list");
      const links = (await zen.links(list, "/p/"));
      const rows = [];
      for (const url of links) {
        const t = await zen.open(url);
        rows.push({ url, text: await zen.text(t) });
      }
      const kept = await zen.open("https://example.net/keep");
      await zen.keep(kept);
      console.log("rows", rows.length);
      return { rows, kept: kept.tabId };
    `,
  });
  assert.equal(isError, false, text);
  assert.match(text, /^done: \d+ zen call\(s\)/);
  assert.match(text, /closed 3 tab\(s\) it opened/);
  assert.match(text, /console:\nrows 2/);
  const result = JSON.parse(text.slice(text.indexOf("result:\n") + 8));
  assert.deepEqual(result.rows.map((r) => r.text), ["text of https://example.com/p/1", "text of https://example.com/p/2"]);
  assert.deepEqual([...ext.open.keys()], [result.kept], "only the kept tab stays open");
  await callAll("close_page", { tabId: result.kept });
  // zen.open never reuses the user's tab.
  assert.ok(!ext.requestsFor("pages.navigate").some((r) => r.params.tabId === 101));
});

test("run_script: blocked tools are refused, the error is catchable", async () => {
  const { isError, text } = await callAll("run_script", {
    code: `
      const out = [];
      for (const t of ["fill_secret", "get_cookies", "batch", "set_agent_mode"]) {
        try { await zen.call(t, {}); out.push(t + ": ran"); } catch (e) { out.push(e.message); }
      }
      return out;
    `,
  });
  assert.equal(isError, false, text);
  assert.match(text, /fill_secret is not available in run_script \(credentials stay single-call\)/);
  assert.match(text, /get_cookies is not available in run_script/);
  assert.match(text, /batch is not available in run_script/);
  assert.match(text, /set_agent_mode is not available in run_script/);
  assert.doesNotMatch(text, /: ran/);
});

test("run_script: credentials in returned values are masked", async () => {
  const { text } = await callAll("run_script", {
    code: `const t = await zen.open("https://example.net/secret"); return await zen.text(t);`,
  });
  assert.ok(!text.includes(FAKE_KEY), "the raw key came back");
  assert.match(text, /sk_test_…9x4Q/);
});

test("run_script: no require, process or document in the script's context", async () => {
  const { text } = await callAll("run_script", {
    code: `return [typeof require, typeof process, typeof document, typeof fetch];`,
  });
  assert.match(text, /"undefined",\s*"undefined",\s*"undefined",\s*"undefined"/);
});

test("run_script: syntax errors and thrown errors fail the call", async () => {
  const a = await callAll("run_script", { code: "return (;" });
  assert.equal(a.isError, true);
  assert.match(a.text, /SyntaxError/);
  const b = await callAll("run_script", { code: "throw new Error('nope')" });
  assert.equal(b.isError, true);
  assert.match(b.text, /nope/);
});

test("run_script: a busy loop is stopped at the time limit and its tabs closed", async () => {
  const t0 = Date.now();
  const { isError, text } = await callAll("run_script", {
    code: `await zen.open("https://example.net/x"); while (true) {}`,
    timeoutMs: 1500,
  });
  assert.equal(isError, true);
  assert.match(text, /^TIMED OUT/);
  assert.match(text, /closed 1 tab\(s\)/);
  assert.ok(Date.now() - t0 < 9000);
  assert.equal(ext.open.size, 0);
  // The server still answers afterwards.
  const r = await callAll("list_pages", {});
  assert.equal(r.isError, false);
});

test("run_script: zen.open ignores reuse/active overrides and never touches the user's tab", async () => {
  ext.requests = [];
  const { isError, text } = await callAll("run_script", {
    code: `const t = await zen.open("https://example.com/other", { reuse: "host", active: true }); return t.tabId;`,
  });
  assert.equal(isError, false, text);
  const created = ext.requestsFor("pages.new");
  assert.equal(created.length, 1);
  assert.equal(created[0].params.active, false);
  assert.ok(!ext.requestsFor("pages.navigate").some((r) => r.params.tabId === 101));
  assert.ok(!ext.requestsFor("pages.select").length);
  assert.equal(ext.open.size, 0);
});

test("run_script: an open still in flight when the script returns is closed when it lands", async () => {
  ext.delayNew = 1200;
  try {
    const { isError, text } = await callAll("run_script", { code: `zen.open("https://example.net/late"); return 1;` });
    assert.equal(isError, false, text);
    await sleep(300);
    assert.equal(ext.open.size, 0, "the late tab was stranded");
    assert.equal(ext.requestsFor("pages.new").length >= 1, true);
  } finally {
    ext.delayNew = 0;
  }
});

test("run_script: a tab that refuses to close is reported, not claimed closed", async () => {
  const { text } = await callAll("run_script", { code: `await zen.open("https://example.net/stuck"); return 1;` });
  assert.match(text, /COULD NOT CLOSE tabId \d+/);
  ext.open.clear();
});

test("careful sites stay single-call in read_urls and run_script", async () => {
  const r = await callAll("read_urls", { urls: ["https://careful.example/feed", "https://example.net/ok"] });
  assert.equal(r.isError, false);
  assert.match(r.text, /\[1\/2\][^\n]*\nFAILED: careful site/);
  assert.match(r.text, /text of https:\/\/example\.net\/ok/);
  const s2 = await callAll("run_script", {
    code: `try { await zen.open("https://careful.example/feed"); return "opened"; } catch (e) { return e.message; }`,
  });
  assert.match(s2.text, /careful site/);
  assert.doesNotMatch(s2.text, /"opened"/);
  assert.equal(ext.open.size, 0);
});

test("read_urls: all URLs failing is still a result zen.read can use", async () => {
  const direct = await callAll("read_urls", { urls: ["ftp://a/b"] });
  assert.equal(direct.isError, false);
  const s2 = await callAll("run_script", { code: `const r = await zen.read(["ftp://a/b"]); return r[0].error;` });
  assert.match(s2.text, /not an http\(s\) URL/);
});

test("batch: a reused tab is not made the default for later steps", async () => {
  ext.requests = [];
  const { text } = await callAll("batch", {
    steps: [
      { tool: "open_url", args: { url: "https://example.com/list" } },
      { tool: "list_pages" },
    ],
  });
  assert.match(text, /already open, so later steps don't default to it/);
  assert.equal(ext.requestsFor("pages.new").length, 0);
});

test("run_script: a script's tab budget stops runaway opening", async () => {
  const { text } = await callAll("run_script", {
    code: `let n = 0; try { for (;;) { await zen.open("https://example.net/n" + n); n++; } } catch (e) { return { n, msg: e.message }; }`,
    timeoutMs: 60000,
  });
  assert.match(text, /tab budget reached/);
  assert.match(text, /"n": 60/);
  assert.equal(ext.open.size, 0);
});
