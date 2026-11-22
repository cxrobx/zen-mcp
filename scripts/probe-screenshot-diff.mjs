#!/usr/bin/env node
// Live screenshot_page({diff: true}) against real Zen: a local fixture with three colour
// swatches and a button that recolours only the middle one (no text changes, so only the
// pixels can tell). Asserts the baseline, an unchanged re-capture returning no image, and the
// recolour reported with a box over the middle swatch and a cropped image. Real
// tabs.captureTab output, so it also proves the decoder reads what Firefox writes.
// Opens one background tab in --container and closes it. Nav memory off. Diff is hidden by
// default since its benchmark (docs/feature-benchmark.md), so this sets ZEN_MCP_ENABLE.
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
const PORT = Number.parseInt(arg("port", "8794"), 10);

const FIXTURE = `<!doctype html><html><head><meta charset="utf-8"><title>diff fixture</title>
<style>body{margin:0;background:#fff;font:16px sans-serif} .row{display:flex;gap:40px;padding:40px}
.sw{width:120px;height:120px} #a{background:#c33} #b{background:#3a3} #c{background:#33c}</style></head>
<body><div class="row"><div class="sw" id="a"></div><div class="sw" id="b"></div><div class="sw" id="c"></div></div>
<button id="go" onclick="document.getElementById('b').style.background='#fa0'">Shuffle</button></body></html>`;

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
    const content = r.result?.content ?? [];
    return { text: content.find((c) => c.type === "text")?.text ?? "", image: content.find((c) => c.type === "image") ?? null, isError: r.result?.isError === true };
  }
}

function pngSize(b64) {
  const b = Buffer.from(b64, "base64");
  return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
}

const http = createServer((_req, res) => { res.writeHead(200, { "content-type": "text/html; charset=utf-8" }); res.end(FIXTURE); });
await new Promise((r) => http.listen(PORT, "127.0.0.1", r));
const url = `http://127.0.0.1:${PORT}/fixture`;

const server = spawn("node", [resolve(root, "server/dist/index.js")], { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, ZEN_MCP_NAV_MEMORY: "0", ZEN_MCP_ENABLE: "screenshot_diff" } });
server.stderr.on("data", (c) => process.stderr.write(`[mcp] ${c}`));
await sleep(500);
const mcp = new McpClient(server);
await mcp.send("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "probe-screenshot-diff", version: "1" } });
mcp.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");

let tabId = null, failures = 0;
const check = (name, ok, detail) => { console.log(`${ok ? "  ok  " : "  FAIL"} ${name}${ok ? "" : ` - ${detail}`}`); if (!ok) failures++; };

try {
  const opened = await mcp.tool("new_page_in_container", { name: container, url });
  if (opened.isError) throw new Error(`could not open the probe tab: ${opened.text}`);
  tabId = Number.parseInt(opened.text.match(/tabId=(\d+)/)?.[1] ?? "", 10);
  await mcp.tool("wait_for", { tabId, condition: "stable", stableMs: 500, timeout: 15_000 });

  const base = await mcp.tool("screenshot_page", { tabId, diff: true });
  console.log(`  > ${base.text}`);
  check("baseline capture", !base.isError && /baseline stored/.test(base.text) && base.image, base.text);
  const full = base.image ? pngSize(base.image.data) : null;

  const same = await mcp.tool("screenshot_page", { tabId, diff: true });
  console.log(`  > ${same.text}`);
  check("unchanged page: no image", !same.isError && /no visible change/.test(same.text) && !same.image, same.text);

  await mcp.tool("click", { tabId, selector: "#go" });
  await sleep(300);
  const changed = await mcp.tool("screenshot_page", { tabId, diff: true });
  console.log(`  > ${changed.text}`);
  const m = changed.text.match(/box x=(\d+) y=(\d+) (\d+)x(\d+)/);
  check("recolour detected", !changed.isError && !!m, changed.text);
  if (m && full) {
    // The middle swatch is at CSS x 200..320, y 40..160; device pixels scale by the capture ratio.
    const [x, y, w, h] = m.slice(1).map(Number);
    const dpr = full.width / (await mcp.tool("evaluate_script", { tabId, code: "return window.innerWidth" })).text.match(/\d+/g).map(Number).pop();
    const near = (a, b) => Math.abs(a - b) <= 3 * dpr;
    check("box sits on the middle swatch", near(x, 200 * dpr) && near(y, 40 * dpr) && near(w, 120 * dpr) && near(h, 120 * dpr), `box ${x},${y} ${w}x${h} at dpr ${dpr}`);
    const crop = changed.image ? pngSize(changed.image.data) : null;
    check("image is the cropped region, not the whole view", crop && crop.width < full.width && crop.height < full.height, JSON.stringify({ crop, full }));
  }
} finally {
  if (tabId) { try { await mcp.tool("close_page", { tabId }); } catch {} }
  server.kill();
  http.close();
}

console.log(failures === 0 ? "\nPASS - screenshot diff on a real capture" : `\nFAIL - ${failures} check(s)`);
process.exit(failures === 0 ? 0 : 1);
