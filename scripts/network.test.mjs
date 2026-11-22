// Network capture, offline: URL redaction (what leaves the browser), the one-line format, the
// request lines on a click result and how they replace the "a load may not show yet" note,
// and ZEN_MCP_DISABLE hiding both features from the tool list (the benchmark's off condition).
// The live check against real Zen is scripts/probe-network.mjs.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import test, { after, before } from "node:test";
import { fileURLToPath } from "node:url";
import { formatNetEntry, isSensitiveKey, redactUrl } from "../shared/dist/network.js";
import { feedbackLine } from "../server/dist/feedback.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

test("redactUrl masks credential-named query values, drops fragment and userinfo", () => {
  const tok = "abc" + "123secretvalue";
  const out = redactUrl(`https://user:pw@api.example.com/v1/items?page=2&access_token=${tok}&api_key=${tok}&q=shoes#frag`);
  assert.equal(out.includes(tok), false);
  assert.equal(out.includes("user:pw"), false);
  assert.equal(out.includes("#frag"), false);
  assert.match(out, /page=2/);
  assert.match(out, /q=shoes/);
  assert.match(out, /access_token=…/);
  assert.match(out, /api_key=…/);
  // No sensitive keys: untouched apart from the fragment.
  assert.equal(redactUrl("https://example.com/a?b=1&c=2"), "https://example.com/a?b=1&c=2");
  assert.equal(redactUrl("not a url#x"), "not a url");
});

test("sensitive keys are whole words, not substrings", () => {
  for (const k of ["access_token", "accessToken", "api_key", "apiKey", "X-Amz-Signature", "sid", "code", "client_secret", "id_token", "sessionId"]) assert.ok(isSensitiveKey(k), k);
  for (const k of ["keyword", "side", "inside", "passenger", "page", "q", "sort", "monkey", "zipcode2"]) assert.ok(!isSensitiveKey(k), k);
});

test("formatNetEntry: same-origin path, cross-origin host, outcomes", () => {
  const page = "https://app.example.com/settings";
  const base = { seq: 1, method: "POST", type: "xmlhttprequest", startedAt: 1000 };
  assert.equal(formatNetEntry({ ...base, url: "https://app.example.com/api/save", status: 201, endedAt: 1120 }, page), "POST /api/save -> 201 (120ms)");
  assert.equal(formatNetEntry({ ...base, url: "https://cdn.example.net/x", method: "GET", status: 200, endedAt: 1005, fromCache: true }, page), "GET cdn.example.net/x -> 200 (5ms, cache)");
  assert.match(formatNetEntry({ ...base, url: "https://app.example.com/api/save", error: "NS_ERROR_NET_RESET", endedAt: 1300 }, page), /failed \(NS_ERROR_NET_RESET\)/);
  assert.match(formatNetEntry({ ...base, url: "https://app.example.com/api/save" }, page, 1500), /-> pending \(500ms\)/);
  // The mask survives formatting as "…", not re-encoded by the URL getters.
  const masked = redactUrl("https://app.example.com/api/search?q=lamp&access_token=" + "abc" + "def123");
  assert.equal(formatNetEntry({ ...base, method: "GET", url: masked, status: 200, endedAt: 1010 }, page), "GET /api/search?q=lamp&access_token=… -> 200 (10ms)");
  assert.match(formatNetEntry({ ...base, method: "GET", type: "main_frame", url: "https://app.example.com/next", status: 302, redirectedTo: "https://app.example.com/login", endedAt: 1010 }, page), /302 redirect \(10ms\) \[main_frame\]/);
});

const fb = { url: "https://app.example.com/settings", title: "Settings", navigated: false };

test("click without network data keeps the old 'load may not show yet' note", () => {
  const line = feedbackLine({ tabId: 1, feedback: fb }, { click: true });
  assert.match(line, /url unchanged so far/);
  assert.doesNotMatch(line, /requests/);
});

test("click that sent a save: requests listed, the speculative note gone", () => {
  const r = { tabId: 1, feedback: fb, network: { requests: [{ seq: 5, method: "POST", url: "https://app.example.com/api/save", type: "xmlhttprequest", startedAt: 0, endedAt: 90, status: 500 }], pending: 0, more: 0 } };
  const line = feedbackLine(r, { click: true });
  assert.match(line, /requests this click sent:\n {2}POST \/api\/save -> 500 \(90ms\)/);
  assert.doesNotMatch(line, /url unchanged so far/);
});

test("click that started a page load says to wait for it", () => {
  const r = { tabId: 1, feedback: fb, network: { requests: [{ seq: 6, method: "GET", url: "https://app.example.com/next", type: "main_frame", startedAt: 0 }], pending: 1, more: 0 } };
  const line = feedbackLine(r, { click: true });
  assert.match(line, /a page load started/);
  assert.match(line, /1 still pending after 3s/);
});

test("click that sent nothing says so, once", () => {
  const line = feedbackLine({ tabId: 1, feedback: fb, network: { requests: [], pending: 0, more: 0 } }, { click: true });
  assert.match(line, /requests: none started within 250ms/);
  assert.doesNotMatch(line, /url unchanged so far/);
});

const PORT = 18799;
let dir, daemon, tokenPath;
before(async () => {
  dir = await mkdtemp(join(tmpdir(), "zen-network-"));
  tokenPath = join(dir, "auth.token");
  daemon = spawn("node", [resolve(root, "daemon/dist/index.js"), "--port", String(PORT), "--token-file", tokenPath, "--nav-db", join(dir, "nav-memory")], { stdio: ["ignore", "ignore", "pipe"] });
  for (let i = 0; i < 50; i++) {
    try { if ((await readFile(tokenPath, "utf8")).trim()) break; } catch {}
    await sleep(100);
  }
});
after(async () => {
  daemon?.kill();
  if (dir) await rm(dir, { recursive: true, force: true });
});

async function listTools(env) {
  const child = spawn("node", [resolve(root, "server/dist/index.js"), "--port", String(PORT), "--token-file", tokenPath], { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, ZEN_MCP_NAV_MEMORY: "0", ...env } });
  let buf = "";
  const got = new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error("tools/list timeout")), 10_000);
    child.stdout.on("data", (c) => {
      buf += c;
      for (const line of buf.split("\n")) {
        try {
          const m = JSON.parse(line);
          if (m.id === 2) { clearTimeout(t); res(m.result.tools); }
        } catch {}
      }
    });
  });
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "t", version: "1" } } }) + "\n");
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) + "\n");
  try { return await got; } finally { child.kill(); }
}

test("network on by default, diff hidden unless enabled, both hidden by ZEN_MCP_DISABLE", async () => {
  const dflt = await listTools({ ZEN_MCP_DISABLE: "", ZEN_MCP_ENABLE: "" });
  assert.ok(dflt.some((t) => t.name === "get_network_requests"));
  assert.ok(!("diff" in dflt.find((t) => t.name === "screenshot_page").inputSchema.properties));
  const enabled = await listTools({ ZEN_MCP_DISABLE: "", ZEN_MCP_ENABLE: "screenshot_diff" });
  assert.ok("diff" in enabled.find((t) => t.name === "screenshot_page").inputSchema.properties);
  const off = await listTools({ ZEN_MCP_DISABLE: "network,screenshot_diff", ZEN_MCP_ENABLE: "screenshot_diff" });
  assert.ok(!off.some((t) => t.name === "get_network_requests"));
  assert.ok(!("diff" in off.find((t) => t.name === "screenshot_page").inputSchema.properties));
});
