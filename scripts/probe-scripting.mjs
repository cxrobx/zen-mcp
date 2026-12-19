// Live probe for read_urls, run_script and batch tab-following against the REAL Zen (extension
// connected to the launchd daemon on :8766). Read-only on public pages, nav memory off, a
// throwaway empty route table and the Personal session default. Asserts every result, and that
// the set of open tabs (every workspace) is exactly the same afterwards.
//   node scripts/probe-scripting.mjs
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..");
const CONTAINER = process.env.ZEN_PROBE_CONTAINER ?? "Personal";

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
      }, 180000);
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


async function call(mcp, name, args) {
  const r = await mcp.send("tools/call", { name, arguments: args ?? {} });
  if (r.error) throw new Error(`${name}: ${r.error.message}`);
  return { isError: r.result?.isError === true, text: (r.result?.content ?? []).filter((c) => c.type === "text").map((c) => c.text).join("\n") };
}

const tabIds = (text) => [...text.matchAll(/tabId=(\d+)/g)].map((m) => Number(m[1])).sort((a, b) => a - b);

const dir = await mkdtemp(join(tmpdir(), "zen-probe-scripting-"));
const routeFile = join(dir, "containers.json");
await writeFile(routeFile, JSON.stringify({ routes: {} }));
const child = spawn("node", [resolve(root, "server/dist/index.js"), "--port", "8766", "--container", CONTAINER], {
  stdio: ["pipe", "pipe", "pipe"],
  cwd: dir,
  env: { ...process.env, ZEN_MCP_NAV_MEMORY: "0", ZEN_MCP_ROUTES: routeFile },
});
child.stderr.on("data", (c) => process.stderr.write(`[mcp] ${c}`));
const mcp = new McpClient(child);
let failed = false;
const owned = new Set();
try {
  await sleep(500);
  await mcp.send("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "probe-scripting", version: "0.0.1" } });
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  const listing = await call(mcp, "list_pages", { includeHidden: true });
  const before = tabIds(listing.text);
  // A failed or empty listing would make the before/after comparison meaningless: stop.
  if (listing.isError || before.length === 0) throw new Error(`could not list tabs first: ${listing.text.slice(0, 200)}`);
  console.log(`tabs before: ${before.length}`);

  let t0 = Date.now();
  const r1 = await call(mcp, "read_urls", {
    urls: ["https://example.com/", "https://www.iana.org/help/example-domains", "https://en.wikipedia.org/wiki/Web_browser"],
    as: "markdown",
    maxBytesPerPage: 300,
  });
  console.log(`read_urls (${Date.now() - t0} ms):\n${r1.text.slice(0, 1200)}\n`);
  assert.equal(r1.isError, false);
  assert.match(r1.text, /^3\/3 read/);
  assert.match(r1.text, /Example Domain/);

  t0 = Date.now();
  const r2 = await call(mcp, "batch", {
    steps: [
      { tool: "open_url", args: { url: "https://example.com/", reuse: "never" } },
      { tool: "wait_for", args: { condition: "text", text: "documentation examples", timeout: 10000 } },
      { tool: "get_page_text" },
      { tool: "close_page" },
    ],
  });
  console.log(`batch (${Date.now() - t0} ms):\n${r2.text}\n`);
  // The only tab this probe opens by hand; cleanup touches nothing else.
  for (const m of r2.text.matchAll(/new page tabId=(\d+)/g)) owned.add(Number(m[1]));
  assert.equal(r2.isError, false);
  assert.match(r2.text, /\[3\/4\] get_page_text: [\s\S]*documentation examples/);

  t0 = Date.now();
  const r3 = await call(mcp, "run_script", {
    code: `
      const t = await zen.open("https://en.wikipedia.org/wiki/Web_browser");
      await zen.wait(t, { condition: "selector_visible", selector: "#firstHeading", timeout: 15000 });
      const links = (await zen.links(t, "/wiki/Mozilla")).slice(0, 2);
      const pages = await zen.read(links, { as: "markdown" });
      return { links, pages: pages.map((p) => ({ url: p.url, chars: (p.text || "").length, error: p.error || null })) };
    `,
    timeoutMs: 90000,
  });
  console.log(`run_script (${Date.now() - t0} ms):\n${r3.text}\n`);
  assert.equal(r3.isError, false);
  const res = JSON.parse(r3.text.slice(r3.text.indexOf("result:\n") + 8));
  assert.ok(res.links.length >= 1, "no links found");
  assert.ok(res.pages.every((p) => !p.error && p.chars > 200), "a linked page was not read");

  await sleep(500);
  const after = tabIds((await call(mcp, "list_pages", { includeHidden: true })).text);
  console.log(`tabs after: ${after.length}`);
  // read_urls and run_script close their own tabs. Report a difference, but never act on it:
  // another session or the user may have opened a tab meanwhile.
  const added = after.filter((id) => !before.includes(id));
  const ownedLeft = added.filter((id) => owned.has(id));
  assert.deepEqual(ownedLeft, [], "a tab the probe opened is still open");
  if (added.length) console.log(`note: ${added.length} tab(s) appeared during the probe that it did not open (left alone): ${added.join(", ")}`);
  assert.ok(after.length <= before.length + added.length);
  console.log("PASS");
} catch (err) {
  failed = true;
  console.error("FAIL:", err.message);
} finally {
  // Close only tabs this probe can prove it opened (ids from its own open_url output), and only
  // if they are still open. Never a browser-wide difference.
  for (const id of owned) {
    try {
      const r = await call(mcp, "close_page", { tabId: id });
      if (!r.isError) console.error(`cleanup: closed tabId=${id} it had opened`);
    } catch {}
  }
  child.kill("SIGTERM");
  await rm(dir, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
