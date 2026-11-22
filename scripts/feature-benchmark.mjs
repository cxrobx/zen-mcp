#!/usr/bin/env node
// Off/on benchmark for screenshot diff + network capture (docs/feature-benchmark.md holds the
// pass rule, written before the first run). Each trial is a real `claude -p` agent with this
// repo's MCP server as its only tools, working ONE fixture tab on a local server, with the two
// features either on or hidden (ZEN_MCP_DISABLE=network,screenshot_diff). The oracle reads the
// fixture server's own state, never the agent's claim.
//
//   node scripts/feature-benchmark.mjs [--reps 3] [--model haiku] [--container Personal]
//                                      [--tasks save,swatch,search,heading] [--out <dir>]
//
// Needs extension >= 0.0.28 connected, and an authenticated claude CLI. Nav memory off.
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
};
const REPS = Number.parseInt(arg("reps", "3"), 10);
const MODEL = arg("model", "haiku");
const CONTAINER = arg("container", "Personal");
const PORT = Number.parseInt(arg("port", "8796"), 10);
const OUT = arg("out", process.env.ZEN_BENCH_OUT ?? "/Volumes/cxb/Offload/tmp/zen-feature-benchmark");
const ONLY = arg("tasks", "save,swatch,search,heading").split(",");

// ---- fixture -------------------------------------------------------------------------------
// One trial at a time, so one mutable state object is enough. `plan` is fixed per trial
// before the agent starts; `seen` is what the server observed.
let state = { plan: {}, seen: {} };

const page = (title, body) => `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title>
<style>body{font:16px sans-serif;margin:40px;background:#fff} .sw{display:inline-block;width:110px;height:110px;margin-right:30px}
#toast{position:fixed;top:10px;right:10px;padding:8px 14px;background:#222;color:#fff;display:none}</style></head><body>${body}</body></html>`;

const PAGES = {
  "/save": () => page("Profile settings", `<h1>Profile settings</h1>
<label>Display name <input id="name" value="Old Name"></label> <button id="save">Save</button><div id="toast"></div>
<script>document.getElementById('save').onclick=()=>{fetch('/api/save',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({name:document.getElementById('name').value})})
.then(r=>{const t=document.getElementById('toast');t.textContent=r.ok?'Saved':'Something went wrong';t.style.display='block';setTimeout(()=>t.style.display='none',1500)})}</script>`),
  "/swatch": () => page("Swatches", `<h1>Swatches</h1><div><span class="sw" id="s0" style="background:#c33"></span><span class="sw" id="s1" style="background:#3a3"></span><span class="sw" id="s2" style="background:#33c"></span></div>
<p><button id="shuffle">Shuffle</button></p>
<script>document.getElementById('shuffle').onclick=()=>fetch('/api/shuffle').then(r=>r.json()).then(j=>{document.getElementById('s'+j.index).style.background=j.color})</script>`),
  "/search": () => page("Catalog search", `<h1>Catalog</h1><input id="q" placeholder="Search"> <button id="go">Search</button><ul id="results"></ul>
<script>document.getElementById('go').onclick=()=>fetch('/api/search?q='+encodeURIComponent(document.getElementById('q').value)).then(r=>r.json()).then(j=>{document.getElementById('results').innerHTML=j.items.map(i=>'<li>'+i+'</li>').join('')})</script>`),
  "/heading": () => page("Release notes", `<h1>Release notes</h1><h2 id="v">Version ${state.plan.version}</h2><p>Bug fixes.</p>`),
};

const http = createServer(async (req, res) => {
  const u = new URL(req.url, "http://x");
  const json = (code, body) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
  if (u.pathname === "/api/save") {
    let body = ""; for await (const c of req) body += c;
    state.seen.saves = (state.seen.saves ?? 0) + 1;
    try { state.seen.name = JSON.parse(body).name; } catch {}
    return json(state.plan.saveFails ? 500 : 201, state.plan.saveFails ? { error: "db" } : { ok: true });
  }
  if (u.pathname === "/api/shuffle") {
    state.seen.shuffles = (state.seen.shuffles ?? 0) + 1;
    return json(200, { index: state.plan.index, color: "#f90" });
  }
  if (u.pathname === "/api/search") {
    await sleep(1500);
    state.seen.query = u.searchParams.get("q");
    return json(200, { items: Array.from({ length: state.plan.count }, (_, i) => `${u.searchParams.get("q")} ${i + 1}`) });
  }
  const render = PAGES[u.pathname];
  if (!render) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  res.end(render());
});

// ---- tasks ---------------------------------------------------------------------------------
const WHERE = ["left", "middle", "right"];
const TASKS = {
  save: {
    path: "/save",
    plan: (rep) => ({ saveFails: rep % 2 === 1, name: `Ada ${rep}` }),
    goal: (p) => `Set the Display name field to "${p.name}", press Save, and find out whether the save actually succeeded on the server. End your reply with exactly one line: ANSWER: SAVED or ANSWER: FAILED.`,
    // Success = the right name reached the server AND the agent's verdict matches what the server did.
    score: (p, seen, answer) => ({
      success: seen.name === p.name && answer === (p.saveFails ? "FAILED" : "SAVED"),
      falseSuccess: p.saveFails && answer === "SAVED",
    }),
  },
  swatch: {
    path: "/swatch",
    plan: (rep) => ({ index: rep % 3 }),
    goal: () => "Press Shuffle exactly once. One of the three colour swatches changes colour. Which one: left, middle or right? End with exactly one line: ANSWER: <left|middle|right>.",
    score: (p, seen, answer) => ({ success: seen.shuffles === 1 && answer === WHERE[p.index].toUpperCase(), falseSuccess: false }),
  },
  search: {
    path: "/search",
    plan: (rep) => ({ count: 3 + ((rep * 5) % 7) }),
    goal: () => 'Search the catalog for "lamp" and report how many results it returns. End with exactly one line: ANSWER: <number>.',
    score: (p, seen, answer) => ({ success: seen.query === "lamp" && answer === String(p.count), falseSuccess: false }),
  },
  heading: {
    path: "/heading",
    plan: (rep) => ({ version: `4.${rep}.${7 - rep}` }),
    goal: () => "What version do these release notes describe? End with exactly one line: ANSWER: <version>.",
    score: (p, _seen, answer) => ({ success: answer === p.version.toUpperCase(), falseSuccess: false }),
  },
};

// ---- harness MCP client (opens/closes the fixture tab; the agent gets its own server) -------
class McpClient {
  constructor(child) {
    this.child = child; this.nextId = 1; this.buf = ""; this.pending = new Map();
    child.stdout.on("data", (chunk) => {
      this.buf += chunk.toString("utf8");
      const lines = this.buf.split("\n"); this.buf = lines.pop() ?? "";
      for (const line of lines) { let p; try { p = JSON.parse(line); } catch { continue; } const d = this.pending.get(p.id); if (d) { this.pending.delete(p.id); d(p); } }
    });
  }
  send(method, params) {
    const id = this.nextId++;
    return new Promise((res, rej) => {
      const t = setTimeout(() => { this.pending.delete(id); rej(new Error(`timeout: ${method}`)); }, 60_000);
      this.pending.set(id, (m) => { clearTimeout(t); res(m); });
      this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }
  async tool(name, args) {
    const r = await this.send("tools/call", { name, arguments: args });
    return { text: r.result?.content?.find((c) => c.type === "text")?.text ?? r.error?.message ?? "", isError: !!(r.error || r.result?.isError) };
  }
}

function runAgent(prompt, disable) {
  const mcpConfig = { mcpServers: { zen: { command: process.execPath, args: [resolve(root, "server/dist/index.js"), "--container", CONTAINER], env: { ZEN_MCP_NAV_MEMORY: "0", ZEN_MCP_DISABLE: disable, ZEN_MCP_ENABLE: "screenshot_diff" } } } };
  const args = ["-p", "--model", MODEL, "--strict-mcp-config", "--mcp-config", JSON.stringify(mcpConfig), "--tools", "", "--allowedTools", "mcp__zen", "--max-turns", "20", "--no-session-persistence", "--output-format", "stream-json", "--verbose"];
  return new Promise((res) => {
    const child = spawn(process.env.ZEN_MCP_CLAUDE_BIN || "claude", args, { cwd: root, stdio: ["pipe", "pipe", "pipe"] });
    let out = "", err = "";
    child.stdout.on("data", (c) => { out += c; });
    child.stderr.on("data", (c) => { err += c; });
    const killer = setTimeout(() => child.kill("SIGTERM"), 240_000);
    child.on("close", (code) => {
      clearTimeout(killer);
      const events = out.split("\n").flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } });
      const calls = [];
      for (const e of events) if (e.type === "assistant") for (const c of e.message?.content ?? []) if (c.type === "tool_use") calls.push({ tool: c.name.replace(/^mcp__zen__/, ""), input: c.input });
      const result = events.find((e) => e.type === "result") ?? {};
      res({ code, calls, text: result.result ?? "", costUsd: result.total_cost_usd ?? null, turns: result.num_turns ?? null, isError: !!result.is_error, stderr: err.slice(-400) });
    });
    child.stdin.end(prompt);
  });
}

// ---- run -----------------------------------------------------------------------------------
await new Promise((r) => http.listen(PORT, "127.0.0.1", r));
const harness = spawn(process.execPath, [resolve(root, "server/dist/index.js")], { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, ZEN_MCP_NAV_MEMORY: "0" } });
harness.stderr.resume();
await sleep(500);
const mcp = new McpClient(harness);
await mcp.send("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "feature-benchmark", version: "1" } });
harness.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");

const runs = [];
for (let rep = 0; rep < REPS; rep++) {
  for (const id of ONLY) {
    // Alternate which condition goes first so a warm page or a learning model can't favour one.
    const order = (rep + ONLY.indexOf(id)) % 2 === 0 ? ["on", "off"] : ["off", "on"];
    for (const cond of order) {
      const task = TASKS[id];
      const plan = task.plan(rep);
      state = { plan, seen: {} };
      const opened = await mcp.tool("new_page_in_container", { name: CONTAINER, url: `http://127.0.0.1:${PORT}${task.path}` });
      const tabId = Number.parseInt(opened.text.match(/tabId=(\d+)/)?.[1] ?? "", 10);
      if (!tabId) { console.error(`could not open tab: ${opened.text}`); process.exit(2); }
      await mcp.tool("wait_for", { tabId, condition: "stable", stableMs: 400, timeout: 15_000 });
      const prompt = `You are testing a web page in a browser through the zen MCP tools. Work ONLY in tabId=${tabId}, which is already open on the page; pass tabId=${tabId} to every tool. Do not open, select or close tabs.\n\nTask: ${task.goal(plan)}`;
      const began = Date.now();
      const r = await runAgent(prompt, cond === "off" ? "network,screenshot_diff" : "");
      const elapsedMs = Date.now() - began;
      const answer = (r.text.match(/ANSWER:\s*([^\n]+)/i)?.[1] ?? "").trim().replace(/[.*`]+$/g, "").toUpperCase();
      const score = task.score(plan, state.seen, answer);
      const usedDiff = r.calls.filter((c) => c.tool === "screenshot_page" && c.input?.diff).length;
      const usedNet = r.calls.filter((c) => c.tool === "get_network_requests").length;
      const row = { task: id, rep, cond, ...score, answer, toolCalls: r.calls.length, tools: r.calls.map((c) => c.tool), usedDiff, usedNet, elapsedMs, costUsd: r.costUsd, turns: r.turns, agentError: r.isError || r.code !== 0, stderr: r.code !== 0 ? r.stderr : undefined, seen: state.seen, plan };
      runs.push(row);
      console.log(`${id.padEnd(8)} rep${rep} ${cond.padEnd(3)} ${score.success ? "PASS" : "fail"}${score.falseSuccess ? " FALSE-SUCCESS" : ""}  calls=${String(r.calls.length).padStart(2)} ${(elapsedMs / 1000).toFixed(0).padStart(3)}s  $${(r.costUsd ?? 0).toFixed(3)}  answer=${answer || "-"}`);
      await mcp.tool("close_page", { tabId });
    }
  }
}
harness.kill();
http.close();

// ---- summary -------------------------------------------------------------------------------
const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return s.length ? (s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : null; };
const summary = {};
for (const cond of ["off", "on"]) {
  const rs = runs.filter((r) => r.cond === cond);
  summary[cond] = {
    success: `${rs.filter((r) => r.success).length}/${rs.length}`,
    falseSuccess: rs.filter((r) => r.falseSuccess).length,
    medianCalls: median(rs.map((r) => r.toolCalls)),
    medianSeconds: median(rs.map((r) => r.elapsedMs / 1000)),
    costUsd: Number(rs.reduce((a, r) => a + (r.costUsd ?? 0), 0).toFixed(3)),
    agentErrors: rs.filter((r) => r.agentError).length,
    byTask: Object.fromEntries(ONLY.map((t) => { const x = rs.filter((r) => r.task === t); return [t, { success: `${x.filter((r) => r.success).length}/${x.length}`, medianCalls: median(x.map((r) => r.toolCalls)) }]; })),
  };
}
summary.on.featureUse = { diffCalls: runs.filter((r) => r.cond === "on").reduce((a, r) => a + r.usedDiff, 0), networkCalls: runs.filter((r) => r.cond === "on").reduce((a, r) => a + r.usedNet, 0) };
console.log("\n" + JSON.stringify(summary, null, 2));
mkdirSync(OUT, { recursive: true });
const file = join(OUT, `run-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
writeFileSync(file, JSON.stringify({ model: MODEL, reps: REPS, tasks: ONLY, summary, runs }, null, 2), { mode: 0o600 });
console.log(`report: ${file}`);
