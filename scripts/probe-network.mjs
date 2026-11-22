#!/usr/bin/env node
// Live network capture against real Zen (needs extension >= 0.0.28): a local fixture whose
// Save button POSTs to /api/save (201, or 500 with ?fail), whose Noop button sends nothing,
// and whose Search button GETs /api/search?q=..&access_token=.. after a 600ms server delay.
// Asserts each click's result lists exactly what it sent with the right status, the noop says
// none started, the token never appears, and get_network_requests finds them by match.
// One background tab in --container, closed after. Nav memory off.
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { dirname, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
};
const container = arg("container", "Personal");
const PORT = Number.parseInt(arg("port", "8795"), 10);
const TOKEN = "probe" + "tok" + "en9876543210";

const FIXTURE = `<!doctype html><html><head><meta charset="utf-8"><title>network fixture</title></head><body>
<button id="save" onclick="fetch('/api/save',{method:'POST',body:'x'})">Save</button>
<button id="savefail" onclick="fetch('/api/save?fail=1',{method:'POST',body:'x'})">Save (fails)</button>
<button id="noop" onclick="document.title='noop clicked'">Noop</button>
<button id="search" onclick="fetch('/api/search?q=lamp&access_token=${TOKEN}')">Search</button>
</body></html>`;

class McpClient {
  constructor(child) {
    this.child = child; this.nextId = 1; this.buf = ""; this.pending = new Map();
    child.stdout.on("data", (chunk) => {
      this.buf += chunk.toString("utf8");
      const lines = this.buf.split("\n"); this.buf = lines.pop() ?? "";
      for (const line of lines) {
        let p; try { p = JSON.parse(line); } catch { continue; }
        const done = this.pending.get(p.id);
        if (done) { this.pending.delete(p.id); done(p); }
      }
    });
  }
  send(method, params, timeoutMs = 60_000) {
    const id = this.nextId++;
    return new Promise((res, rej) => {
      const t = setTimeout(() => { this.pending.delete(id); rej(new Error(`timeout: ${method}`)); }, timeoutMs);
      this.pending.set(id, (m) => { clearTimeout(t); res(m); });
      this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }
  async tool(name, args, timeoutMs) {
    const r = await this.send("tools/call", { name, arguments: args }, timeoutMs);
    if (r.error) throw new Error(`${name}: ${r.error.message}`);
    return { text: r.result?.content?.find((c) => c.type === "text")?.text ?? "", isError: r.result?.isError === true };
  }
}

const http = createServer(async (req, res) => {
  if (req.url.startsWith("/api/save")) {
    const fail = req.url.includes("fail");
    res.writeHead(fail ? 500 : 201, { "content-type": "application/json" });
    return res.end(fail ? '{"error":"boom"}' : '{"ok":true}');
  }
  if (req.url.startsWith("/api/search")) {
    await sleep(600);
    res.writeHead(200, { "content-type": "application/json" });
    return res.end('{"results":[1,2,3]}');
  }
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  res.end(FIXTURE);
});
await new Promise((r) => http.listen(PORT, "127.0.0.1", r));
const url = `http://127.0.0.1:${PORT}/fixture`;

const server = spawn("node", [resolve(root, "server/dist/index.js")], { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, ZEN_MCP_NAV_MEMORY: "0" } });
server.stderr.on("data", (c) => process.stderr.write(`[mcp] ${c}`));
await sleep(500);
const mcp = new McpClient(server);
await mcp.send("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "probe-network", version: "1" } });
mcp.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");

let tabId = null, failures = 0;
const check = (name, ok, detail) => { console.log(`${ok ? "  ok  " : "  FAIL"} ${name}${ok ? "" : ` - ${detail}`}`); if (!ok) failures++; };
const show = (r) => console.log(r.text.split("\n").map((l) => `  > ${l}`).join("\n"));

try {
  const opened = await mcp.tool("new_page_in_container", { name: container, url });
  if (opened.isError) throw new Error(`could not open the probe tab: ${opened.text}`);
  tabId = Number.parseInt(opened.text.match(/tabId=(\d+)/)?.[1] ?? "", 10);
  await mcp.tool("wait_for", { tabId, condition: "stable", stableMs: 500, timeout: 15_000 });

  const save = await mcp.tool("click", { tabId, selector: "#save" });
  show(save);
  check("save click lists POST /api/save -> 201", /POST \/api\/save -> 201/.test(save.text), save.text);
  check("no speculative 'load may not show' note", !/url unchanged so far/.test(save.text), save.text);

  const bad = await mcp.tool("click", { tabId, selector: "#savefail" });
  show(bad);
  check("failing save shows 500", /POST \/api\/save\?fail=1 -> 500/.test(bad.text), bad.text);

  const noop = await mcp.tool("click", { tabId, selector: "#noop" });
  show(noop);
  check("noop says none started", /requests: none started/.test(noop.text), noop.text);

  const t0 = Date.now();
  const search = await mcp.tool("click", { tabId, selector: "#search" });
  const took = Date.now() - t0;
  show(search);
  check("slow search waited for its 600ms response", /GET \/api\/search\?q=lamp&access_token=… -> 200/.test(search.text), search.text);
  check("click returned inside the 3s cap", took < 3_500, `${took}ms`);
  check("token never in a click result", ![save, bad, noop, search].some((r) => r.text.includes(TOKEN)), "token leaked");

  const list = await mcp.tool("get_network_requests", { tabId, match: "/api/" });
  show(list);
  check("get_network_requests finds the three API calls", (list.text.match(/\/api\//g) ?? []).length >= 3, list.text);
  check("token never in the list", !list.text.includes(TOKEN), "token leaked");
  const seq = Number.parseInt(list.text.match(/seq now (\d+)/)?.[1] ?? "-1", 10);
  const since = await mcp.tool("get_network_requests", { tabId, sinceSeq: seq });
  check("sinceSeq=now returns nothing new", /^0 of 0 matching/.test(since.text), since.text);
} finally {
  if (tabId) { try { await mcp.tool("close_page", { tabId }); } catch {} }
  server.kill();
  http.close();
}

console.log(failures === 0 ? "\nPASS - network capture on real Zen" : `\nFAIL - ${failures} check(s)`);
process.exit(failures === 0 ? 0 : 1);
