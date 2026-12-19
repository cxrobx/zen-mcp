#!/usr/bin/env node
// Live probe (extension >= 0.0.31): the human-input API runs in the ISOLATED world, so a page
// that pre-defines window.__zenExtMcpHuman with fake methods never receives a call, typing
// reaches a React-style controlled input and a rich editor, an element scroll reaches a target
// inside a nested scroller, and (with --trusted) a real click still lands. Opens one background
// tab on a local fixture and closes it, pass or fail. Nav memory is off.
//   node scripts/probe-human-isolated.mjs [--trusted]
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const trusted = process.argv.includes("--trusted");

const FIXTURE = `<!doctype html><html><head><title>isolated probe</title></head><body style="height:3000px">
<input id="ctl" autocomplete="off">
<div id="rich" contenteditable="true" style="border:1px solid #888;min-height:20px"></div>
<button id="btn">press</button>
<div id="box" style="height:150px;overflow:auto;border:1px solid #888">
  <div style="height:1500px"></div><p id="deep">deep target</p><div style="height:400px"></div>
</div>
<script>
  const fake = () => { window.__hijackCalls = (window.__hijackCalls || 0) + 1;
    return { filledStuck: true, x: 0, y: 0, atTop: true, atBottom: true, atLeft: true, atRight: true,
      typing: { chars: 0, keystrokes: 0, typos: 0, durationMs: 0 } }; };
  window.__zenExtMcpHuman = { version: 2, cursor: {}, humanType: fake, humanClick: fake, humanHover: fake,
    humanScrollBurst: fake, moveMouse: fake, resolveLink: fake, viewportReadingStats: fake,
    deepQueryAll: fake, hitTest: fake };
  // React-style value tracker: an instance setter shadows the prototype's.
  const inp = document.getElementById("ctl");
  const native = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
  let tracked = "";
  Object.defineProperty(inp, "value", { configurable: true,
    get() { return native.get.call(this); }, set(v) { tracked = v; native.set.call(this, v); } });
  window.__inputs = 0;
  inp.addEventListener("input", () => { window.__inputs++; window.__tracked = tracked; });
  window.__clicks = 0;
  document.getElementById("btn").addEventListener("click", e => { window.__clicks++; window.__trustedClick = e.isTrusted; });
</script></body></html>`;

const server = createServer((_req, res) => { res.writeHead(200, { "content-type": "text/html" }); res.end(FIXTURE); });
await new Promise(r => server.listen(0, "127.0.0.1", r));
const url = `http://127.0.0.1:${server.address().port}/`;

const client = new Client({ name: "probe-human-isolated", version: "1" });
await client.connect(new StdioClientTransport({
  command: process.execPath, args: [resolve(root, "server/dist/index.js"), "--port", "8766"],
  env: { ...process.env, ZEN_MCP_NAV_MEMORY: "0" },
}));
const call = async (name, args) => {
  const r = await client.callTool({ name, arguments: args });
  const text = r.content?.[0]?.text ?? "";
  if (r.isError) throw new Error(`${name}: ${text}`);
  return text;
};
const evalJson = async (tabId, code) => JSON.parse((await call("evaluate_script", { tabId, code })).replace(/^[^{[]*/, ""));

let tabId, failed = 0;
const check = (ok, what, detail = "") => { console.log(`${ok ? "PASS" : "FAIL"} ${what}${detail ? "  " + detail : ""}`); if (!ok) failed++; };
try {
  const opened = await call("new_page", { url });
  tabId = Number(/tabId=(\d+)/.exec(opened)[1]);
  await new Promise(r => setTimeout(r, 800));
  const info = await call("get_firefox_info", {});
  check(/extension\.version: 0\.0\.(3[1-9]|[4-9]\d)/.test(info), "extension is 0.0.31 or later");

  await call("type", { tabId, selector: "#ctl", text: "hello world", human: true, humanOptions: { seed: 3, typoRate: 0.2 } });
  await call("type", { tabId, selector: "#rich", text: "rich text", human: true, humanOptions: { seed: 4, typoRate: 0 } });
  await call("click", { tabId, selector: "#btn", human: true, humanOptions: { seed: 5 } });
  await call("scroll", { tabId, selector: "#deep", human: true, humanOptions: { seed: 6, readPauses: false } });
  const s = await evalJson(tabId, `
    var d = document.getElementById("deep").getBoundingClientRect(), b = document.getElementById("box").getBoundingClientRect();
    return JSON.stringify({ valueOk: document.getElementById("ctl").value === "hello world", rich: document.getElementById("rich").textContent,
      inputs: window.__inputs, tracked: window.__tracked, clicks: window.__clicks, hijack: window.__hijackCalls || 0,
      deepVisible: d.top >= b.top && d.bottom <= b.bottom && d.bottom <= innerHeight });`);
  check(s.hijack === 0, "page-defined __zenExtMcpHuman was never called", `calls=${s.hijack}`);
  // Compared in the page: evaluate_script masks input values it returns.
  check(s.valueOk, "human type reached the controlled input");
  check(s.inputs > 0, "input events reached the page's listener", `inputs=${s.inputs}`);
  console.log(`info  instance setter saw ${JSON.stringify(s.tracked)} (empty = native setter bypassed it, as React needs)`);
  check(s.rich === "rich text", "human type reached the rich editor", JSON.stringify(s.rich));
  check(s.clicks === 1, "human click fired once", `clicks=${s.clicks}`);
  check(s.deepVisible, "human scroll reached the target inside the nested scroller");

  if (trusted) {
    console.log("click result:", (await call("click", { tabId, selector: "#btn", trusted: true })).slice(0, 600));
    await new Promise(r => setTimeout(r, 500));
    const t = await evalJson(tabId, `return JSON.stringify({ clicks: window.__clicks, trusted: window.__trustedClick });`);
    check(t.clicks === 2 && t.trusted === true, "trusted click landed (isolated-world point)", JSON.stringify(t));
  }
} catch (err) {
  failed++;
  console.log("FAIL", err.message);
} finally {
  if (tabId !== undefined) await call("close_page", { tabId }).catch(() => {});
  await client.close();
  server.close();
}
console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
