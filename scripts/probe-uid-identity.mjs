#!/usr/bin/env node
// Regression probe for the "positional selector -> wrong-row action" class.
//
//   node scripts/probe-uid-identity.mjs [--container CXVentures] [--port 8795]
//
// A uid's selector is re-queried when the uid is acted on, and where an element has no stable
// id it is positional (`li:nth-of-type(3) > button`). If a new row arrives or the list re-sorts
// between take_snapshot and click_by_uid, that selector still matches exactly ONE element, so
// T315's ambiguity check passes, but it is the wrong row: an Archive meant for one message lands
// on another. Since extension 0.0.32 the snapshot records a fingerprint of each element (tag,
// role, name, row text; extension/src/snapshot/fingerprint.ts) and every uid action refuses
// when the element under the selector no longer matches it.
//
// The fixture is a mail-like list with no ids: each <li> holds a sender, a subject, an
// identical "Archive" button and a note input. Once in the top frame and once in a same-origin
// iframe. Asserts that
//   1. an unchanged page acts normally (no false alarm), and filling the same input twice works
//      (a typed value is not part of the identity);
//   2. after a row is inserted above, click_by_uid on the old uid is refused and nothing is
//      archived, in both frames;
//   3. after a row is removed above, the same;
//   4. after a fresh snapshot the new uid acts on the intended row.
// Needs live Zen + the daemon. Nav memory off: fixture traffic must never reach the real store.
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
const container = arg("container", "CXVentures");
const PORT = Number.parseInt(arg("port", "8795"), 10);
const ROWS = 5;

const list = (prefix) => `<!doctype html><html><head><meta charset="utf-8"><title>${prefix}</title></head><body>
<ul class="mail">
${Array.from({ length: ROWS }, (_, i) => `<li><span>Sender ${i + 1}</span> <span>Subject ${i + 1}</span>
  <button type="button" aria-label="Archive ${prefix}">Archive</button>
  <input type="text" aria-label="Note ${prefix}"></li>`).join("\n")}
</ul>
<script>
  window.__archived = [];
  document.querySelector("ul.mail").addEventListener("click", (e) => {
    const b = e.target.closest("button");
    if (b) window.__archived.push(b.closest("li").querySelector("span").textContent);
  });
</script>
${prefix === "top" ? `<iframe id="screenIframe" src="/frame" style="width:600px;height:300px"></iframe>` : ""}
</body></html>`;

const PAGES = { "/fixture": list("top"), "/frame": list("frame") };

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

const http = createServer((req, res) => {
  const body = PAGES[req.url ?? ""];
  res.writeHead(body ? 200 : 404, { "content-type": "text/html; charset=utf-8" });
  res.end(body ?? "not found");
});
await new Promise((r) => http.listen(PORT, "127.0.0.1", r));
const url = `http://127.0.0.1:${PORT}/fixture`;
console.log(`fixture serving on ${url}`);

const server = spawn("node", [resolve(root, "server/dist/index.js")], {
  stdio: ["pipe", "pipe", "pipe"],
  env: { ...process.env, ZEN_MCP_NAV_MEMORY: "0" },
});
server.stderr.on("data", (c) => process.stderr.write(`[mcp] ${c}`));
await sleep(500);
const mcp = new McpClient(server);
await mcp.send("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "probe-uid-identity", version: "1" } });
mcp.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");

let tabId = null;
let failures = 0;
const check = (name, condition, detail) => {
  console.log(`${condition ? "  ok  " : "  FAIL"} ${name}${condition ? "" : ` - ${detail}`}`);
  if (!condition) failures += 1;
};

const win = (frame) => (frame === "frame" ? `document.getElementById("screenIframe").contentWindow` : "window");
const evalJson = async (code) => {
  const r = await mcp.tool("evaluate_script", { tabId, code });
  if (r.isError) throw new Error(`evaluate_script: ${r.text}`);
  const m = r.text.match(/[[{][\s\S]*[\]}]/);
  return JSON.parse(m ? m[0] : r.text);
};
const archived = (frame) => evalJson(`return ${win(frame)}.__archived.slice();`);
const resetArchived = () => evalJson(`${win("top")}.__archived = []; ${win("frame")}.__archived = []; return [];`);
const reload = async () => {
  await mcp.tool("navigate_page", { tabId, url });
  await mcp.tool("wait_for", { tabId, condition: "stable", stableMs: 500, timeout: 15_000 });
};
// Rows are listed in DOM order; the iframe's subtree comes after the top frame's.
const snapshot = async () => {
  const snap = await mcp.tool("take_snapshot", { tabId });
  if (snap.isError) throw new Error(`take_snapshot: ${snap.text}`);
  const all = (re) => Array.from(snap.text.matchAll(re), (m) => m[1]);
  return {
    archive: {
      top: all(/button#(\S+)[^\n]*name="Archive top"/g),
      frame: all(/button#(\S+)[^\n]*name="Archive frame"/g),
    },
    note: {
      top: all(/input#(\S+)[^\n]*name="Note top"/g),
      frame: all(/input#(\S+)[^\n]*name="Note frame"/g),
    },
    text: snap.text,
  };
};
const mutate = (frame, js) =>
  evalJson(`const d = ${win(frame)}.document; const ul = d.querySelector("ul.mail"); ${js}; return [];`);

try {
  const opened = await mcp.tool("new_page_in_container", { name: container, url });
  if (opened.isError) throw new Error(`could not open the probe tab: ${opened.text}`);
  tabId = Number.parseInt(opened.text.match(/tabId=(\d+)/)?.[1] ?? "", 10);
  await mcp.tool("wait_for", { tabId, condition: "stable", stableMs: 500, timeout: 15_000 });

  let s = await snapshot();
  const counts = ["top", "frame"].map((f) => `${f} ${s.archive[f].length}/${s.note[f].length}`);
  check(`snapshot lists ${ROWS} Archive buttons and notes per frame`,
    ["top", "frame"].every((f) => s.archive[f].length === ROWS && s.note[f].length === ROWS),
    `${counts.join(", ")}\n${s.text.slice(0, 1500)}`);
  if (failures) throw new Error("cannot continue without uids");

  // 1. No change: acts normally, and a typed value does not invalidate its own uid.
  for (const frame of ["top", "frame"]) {
    const r = await mcp.tool("click_by_uid", { tabId, uid: s.archive[frame][2] });
    check(`${frame}: unchanged page, click_by_uid on row 3 succeeds`, !r.isError, r.text);
    const got = await archived(frame);
    check(`${frame}: it archived Sender 3`, JSON.stringify(got) === '["Sender 3"]', JSON.stringify(got));
    const a = await mcp.tool("fill_by_uid", { tabId, uid: s.note[frame][1], value: "first" });
    const b = await mcp.tool("fill_by_uid", { tabId, uid: s.note[frame][1], value: "second" });
    check(`${frame}: filling the same input twice works`, !a.isError && !b.isError, `${a.text}\n${b.text}`);
  }

  // 2. A row inserted above: the old uid now points one row up and must be refused.
  await resetArchived();
  s = await snapshot();
  for (const frame of ["top", "frame"]) {
    await mutate(frame, `const li = ul.children[0].cloneNode(true);
      li.querySelector("span").textContent = "Sender NEW"; li.children[1].textContent = "Subject NEW"; ul.prepend(li)`);
    const r = await mcp.tool("click_by_uid", { tabId, uid: s.archive[frame][2] });
    check(`${frame}: after a row is inserted, click_by_uid on the old uid is refused`,
      r.isError && /page changed since the snapshot/.test(r.text), r.text);
    const got = await archived(frame);
    check(`${frame}: nothing was archived`, got.length === 0, JSON.stringify(got));
  }

  // 3. A row removed above: same.
  await reload();
  s = await snapshot();
  for (const frame of ["top", "frame"]) {
    await mutate(frame, `ul.children[0].remove()`);
    const r = await mcp.tool("click_by_uid", { tabId, uid: s.archive[frame][2] });
    check(`${frame}: after a row is removed, click_by_uid on the old uid is refused`,
      r.isError && /page changed since the snapshot/.test(r.text), r.text);
    const h = await mcp.tool("hover_by_uid", { tabId, uid: s.archive[frame][2] });
    check(`${frame}: hover_by_uid on the old uid is refused too`, h.isError && /page changed/.test(h.text), h.text);
    const got = await archived(frame);
    check(`${frame}: nothing was archived`, got.length === 0, JSON.stringify(got));
  }

  // 4. A fresh snapshot gives a uid that acts on the intended row.
  s = await snapshot();
  for (const frame of ["top", "frame"]) {
    // Row 3 is gone from the top; Sender 3 is now the 2nd row.
    const r = await mcp.tool("click_by_uid", { tabId, uid: s.archive[frame][1] });
    check(`${frame}: after a fresh snapshot, the new uid clicks`, !r.isError, r.text);
    const got = await archived(frame);
    check(`${frame}: it archived Sender 3`, JSON.stringify(got) === '["Sender 3"]', JSON.stringify(got));
  }
} finally {
  if (tabId) { try { await mcp.tool("close_page", { tabId }); } catch {} }
  server.kill();
  http.close();
}

console.log(failures === 0 ? "\nPASS - a uid acts only on the element its snapshot saw" : `\nFAIL - ${failures} check(s)`);
process.exit(failures === 0 ? 0 : 1);
