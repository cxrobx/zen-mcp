import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Methods } from "@zen-mcp/shared";
import { AgentModeController, agentModeConfigPath, loadAgentModeConfig } from "../server/dist/agent-mode.js";
import { CarefulHosts } from "../server/dist/careful-hosts.js";
import { parseArgs } from "../server/dist/cli.js";
import { NavContext } from "../server/dist/nav-memory.js";
import { registerTools } from "../server/dist/tools.js";
import { ZEN_BUNDLE_ID } from "../server/dist/trusted.js";

const nav = new NavContext({}, false, "test", new CarefulHosts(["x.com"]));
const social = { url: "https://x.com/home", nav, action: "click" };
const other = { ...social, url: "https://example.com/" };
const front = { bundleId: ZEN_BUNDLE_ID, pid: 42, locked: false, idleSeconds: 120,
  cursor: { x: 80, y: 120 }, cursorScale: 2 };
const defaults = { mode: "background", scope: "social", idleSeconds: 120, onLocked: "fallback",
  stickyFocus: true, stickyCursor: true, foregroundTabs: true, source: "defaults" };

async function sandbox(t) {
  const dir = await mkdtemp(join(tmpdir(), "zen-agent-mode-"));
  const old = process.env;
  process.env = { ...old, XDG_CONFIG_HOME: dir, ZEN_MCP_ROUTES: join(dir, "routes.json") };
  for (const name of Object.keys(process.env)) if (name.startsWith("ZEN_MCP_AGENT_")) delete process.env[name];
  t.after(async () => {
    process.env = old;
    await rm(dir, { recursive: true, force: true });
  });
  return dir;
}

test("config precedence, malformed file, pinned lock policy and CLI validation", async t => {
  const dir = await sandbox(t);
  assert.equal(agentModeConfigPath(), join(dir, "zen-mcp", "agent-mode.json"));
  assert.deepEqual(loadAgentModeConfig(), defaults);
  const file = process.env.ZEN_MCP_AGENT_MODE_FILE = join(dir, "mode.json");
  for (const invalid of ["{", '{"idleSeconds":1,"mode":"foreground_trusted"}']) {
    await writeFile(file, invalid);
    const warnings = [];
    assert.deepEqual(loadAgentModeConfig({}, msg => warnings.push(msg)), defaults);
    assert.equal(warnings.length, 1);
  }
  await writeFile(file, JSON.stringify({ mode: "foreground_trusted", stickyCursor: false }));
  assert.deepEqual(loadAgentModeConfig(), { ...defaults, mode: "foreground_trusted", stickyCursor: false,
    onLocked: "refuse", source: "file" });
  Object.assign(process.env, { ZEN_MCP_AGENT_MODE: "auto_idle", ZEN_MCP_AGENT_SCOPE: "all",
    ZEN_MCP_AGENT_IDLE_SECONDS: "30", ZEN_MCP_AGENT_ON_LOCKED: "fallback" });
  const env = loadAgentModeConfig();
  assert.deepEqual(env, { ...defaults, mode: "auto_idle", scope: "all", idleSeconds: 30, stickyCursor: false, source: "env" });
  assert.equal(new AgentModeController(env).update({ mode: "foreground_trusted" }).onLocked, "fallback");
  const cli = parseArgs(["--agent-mode", "foreground_trusted", "--agent-scope", "social",
    "--agent-idle-seconds", "180", "--agent-on-locked", "refuse"]).agentMode;
  assert.deepEqual(loadAgentModeConfig(cli), { ...defaults, mode: "foreground_trusted", idleSeconds: 180,
    onLocked: "refuse", stickyCursor: false, source: "cli" });
  for (const flag of ["--agent-mode", "--agent-scope", "--agent-idle-seconds", "--agent-on-locked"])
    for (const args of [[flag], [flag, "invalid"]]) assert.throws(() => parseArgs(args), new RegExp(flag));
});

test("scope, explicit choices, sticky state and tab defaults", async () => {
  let reads = 0;
  const mode = new AgentModeController(defaults, async () => { reads++; return front; });
  const single = { useTrusted: false, keepCursor: false, keepFront: false, tracker: mode.tracker };
  assert.deepEqual(await mode.resolveInteraction(social), single);
  assert.deepEqual(await mode.resolveInteraction({ ...social, explicitTrusted: true }), { ...single, useTrusted: true });
  assert.equal(await mode.resolveTabActive(social), false);
  assert.equal(await mode.resolveTabActive({ ...social, explicitActive: true }), true);
  assert.equal(mode.update({ mode: "foreground_trusted" }).onLocked, "refuse");
  assert.deepEqual(await mode.resolveInteraction(other), single);
  assert.equal(await mode.resolveTabActive(other), false);
  assert.deepEqual(await mode.resolveInteraction({ ...social, explicitTrusted: false }), single);
  assert.equal(await mode.resolveTabActive({ ...social, explicitActive: false }), false);
  assert.equal(reads, 0);
  for (const explicitTrusted of [undefined, true])
    assert.deepEqual(await mode.resolveInteraction({ ...social, explicitTrusted }),
      { useTrusted: true, keepCursor: true, keepFront: true, tracker: mode.tracker });
  assert.equal(await mode.resolveTabActive(social), true);
  mode.update({ scope: "all", foregroundTabs: false });
  assert.equal((await mode.resolveInteraction(other)).useTrusted, true);
  assert.equal(await mode.resolveTabActive(other), false);
  for (const patch of [{ stickyFocus: false }, { stickyCursor: false }, { mode: "background" }]) {
    mode.tracker.noteAgentAction({});
    mode.update(patch);
    assert.equal(mode.tracker.lastAgentEventAt, null);
  }
  assert.equal(mode.getConfig().onLocked, "fallback");
});

test("locked screen refuses automatic input or reports fallback, tabs fail closed", async () => {
  const mode = new AgentModeController(defaults, async () => ({ ...front, locked: true }));
  mode.update({ mode: "foreground_trusted" });
  assert.equal(await mode.resolveTabActive(social), false);
  for (const action of ["click", "type", "scroll"])
    await assert.rejects(mode.resolveInteraction({ ...social, action }), { code: "BAD_PERMS", message: /locked/ });
  mode.update({ onLocked: "fallback" });
  const result = await mode.resolveInteraction(social);
  assert.equal(result.useTrusted, false);
  assert.match(result.note, /screen locked/);
  const explicit = await mode.resolveInteraction({ ...social, explicitTrusted: true });
  assert.ok(explicit.useTrusted && !explicit.keepFront && !explicit.keepCursor);
  const unavailable = new AgentModeController(mode.getConfig(), async () => { throw Error("missing"); });
  assert.equal(await unavailable.resolveTabActive(social), false);
});

test("auto_idle distinguishes agent events from user input", async () => {
  let state = { ...front, idleSeconds: 119 };
  const mode = new AgentModeController(defaults, async () => state);
  mode.update({ mode: "auto_idle" });
  assert.equal(await mode.resolveTabActive(social), false);
  assert.match((await mode.resolveInteraction(social)).note, /user active/);
  const once = await mode.resolveInteraction({ ...social, explicitTrusted: true });
  assert.ok(once.useTrusted && !once.keepFront && !once.keepCursor);
  once.tracker.noteAgentAction({});
  assert.equal((await mode.resolveInteraction(social)).useTrusted, false);
  for (const [reason, change] of [["cursor_moved", { cursor: { x: 300, y: 200 } }],
    ["user_switched_app", { bundleId: "com.example.other" }], ["new_hid_input", {}]]) {
    state = front;
    assert.equal(await mode.resolveTabActive(social), true);
    assert.ok((await mode.resolveInteraction(social)).useTrusted);
    mode.tracker.noteAgentAction({ keepCursor: true, keepFront: true, cursor: front.cursor });
    state = { ...front, idleSeconds: 0 };
    assert.ok((await mode.resolveInteraction(social)).useTrusted);
    if (reason === "new_hid_input") mode.tracker.lastAgentEventAt -= 3000;
    state = { ...state, ...change };
    assert.equal(await mode.resolveTabActive(social), false);
    const result = await mode.resolveInteraction(social);
    assert.equal(result.useTrusted, false);
    assert.match(result.note, new RegExp(reason));
    assert.equal(mode.tracker.lastAgentEventAt, null);
  }
});

test("MCP routes foreground actions and leaves secret and opt-out fills on the DOM path", async t => {
  const dir = await sandbox(t);
  const helper = process.env.ZEN_MCP_INPUT_HELPER = join(dir, "helper");
  await writeFile(helper, `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(process.argv[1] + ".log", JSON.stringify(args) + "\\n");
if (args.includes("--verify")) {
  console.error("verify");
  if (fs.readFileSync(0, "utf8").trim() !== "ok") process.exit(1);
}
if (args[0] === "type") fs.readFileSync(0);
console.log(JSON.stringify(args[0] === "front" ? ${JSON.stringify(front)} : args[0] === "cursor" ? { x: 10, y: 20 } : { ok: true }));
`, { mode: 0o700 });
  process.env.ZEN_MCP_SECRETS = join(dir, "bindings.json");
  await writeFile(process.env.ZEN_MCP_SECRETS, JSON.stringify({ secrets: { TEST_FIELD: ["x.com"] } }));
  process.env.ZEN_MCP_SECRET_BIN = join(dir, "stub");
  await writeFile(process.env.ZEN_MCP_SECRET_BIN, "#!/bin/sh\necho fixture\n", { mode: 0o700 });
  const page = { tabId: 11, windowId: 1, index: 0, url: social.url, title: "Test", active: true };
  const calls = [];
  const daemon = { async call(method, params) {
    calls.push({ method, params });
    switch (method) {
      case Methods.PagesList: return { pages: [page] };
      case Methods.PagesGet: return params.tabId === page.tabId ? { page } : {};
      case Methods.PagesNew: return { ...page, tabId: 12, ...params };
      case Methods.InfoGet: return { tabCount: 1 };
      case Methods.DomTrustedPoint: {
        const { x, y } = params.screenPoint ?? { x: 300, y: 240 };
        return { ok: true, screenX: x, screenY: y, clientX: x, clientY: y, devicePixelRatio: 1.25,
          rect: { x: 280, y: 220, width: 40, height: 40 } };
      }
      case Methods.DomEvaluate: return { result: { sx: 0, sy: 0, w: 600, h: 480, dpr: 1.25 } };
      case Methods.DomScroll: return { tabId: 11, x: 0, y: 0, targetDelta: { dx: 0, dy: 20 } };
      case Methods.DomClickByLocator:
      case Methods.DomFillByLocator: return { tabId: 11 };
      default: assert.fail(method);
    }
  } };
  const identity = { name: "test", version: "1" };
  const server = new McpServer(identity);
  // The user's own setting (CLI/config) turns foreground_trusted on; a tool call can't.
  const mode = new AgentModeController(loadAgentModeConfig({ mode: "background" }, () => {}));
  registerTools(server, daemon, { current: null }, { ...identity, daemonUrl: "ws://example.com" },
    new NavContext(daemon, false, "test", new CarefulHosts(["x.com"])), mode);
  const client = new Client(identity);
  const [a, b] = InMemoryTransport.createLinkedPair();
  t.after(async () => { await client.close(); await server.close(); });
  await server.connect(a);
  await client.connect(b);
  async function call(name, args = {}) {
    const r = await client.callTool({ name, arguments: args });
    const text = r.content.map(c => c.text).join("\n");
    assert.ok(!r.isError, text);
    return text;
  }
  assert.match(await call("set_agent_mode"), /background.*source=cli\nfront=.*locked=false/);
  // Widening from a tool call is refused and changes nothing (a prompt-injected page must not be
  // able to switch on the real cursor and keyboard).
  for (const widen of [{ mode: "foreground_trusted" }, { mode: "auto_idle" }, { scope: "all" }]) {
    const r = await client.callTool({ name: "set_agent_mode", arguments: widen });
    assert.ok(r.isError, JSON.stringify(widen));
    assert.match(r.content.map(c => c.text).join("\n"), /can only narrow.*Nothing changed/s);
  }
  assert.match(await call("get_firefox_info"), /mcp.agentMode: background/);
  mode.update({ mode: "foreground_trusted" }, "cli");
  assert.match(await call("set_agent_mode"), /foreground_trusted.*onLocked=refuse/);
  assert.match(await call("get_firefox_info"), /mcp.agentMode: foreground_trusted/);
  const field = { tabId: 11, selector: "input" };
  assert.match(await call("click", field), /trusted click/);
  assert.match(await call("scroll", { tabId: 11, y: 20 }), /trusted/);
  assert.match(await call("fill", { ...field, value: "abc" }), /trusted filled/);
  await call("open_url", { url: social.url });
  assert.equal(calls.filter(c => c.method === Methods.PagesNew).at(-1).params.active, true);
  const log = () => readFile(helper + ".log", "utf8");
  const before = await log();
  const events = before.trim().split("\n").map(JSON.parse);
  for (const cmd of ["click", "scroll"]) assert.ok(events.some(args => args[0] === cmd && args.includes("--keep-cursor")));
  assert.ok(events.some(args => args[0] === "type" && args.includes("--clear-first")));
  await call("open_url", { url: social.url, active: false });
  assert.equal(calls.filter(c => c.method === Methods.PagesNew).at(-1).params.active, false);
  await call("click", { ...field, trusted: false });
  assert.equal(calls.at(-1).method, Methods.DomClickByLocator);
  await call("fill", { ...field, value: "abc", human: false });
  assert.equal(calls.at(-1).method, Methods.DomFillByLocator);
  await call("fill_secret", { ...field, secret: "TEST_FIELD" });
  assert.equal(calls.at(-1).method, Methods.DomFillByLocator);
  assert.equal(await log(), before);
  // press_key and select_option stay synthetic in agent mode unless trusted:true is explicit.
  await client.callTool({ name: "press_key", arguments: { tabId: 11, keys: "Meta+w" } });
  assert.equal(calls.at(-1).method, Methods.DomPressKey);
  assert.equal(await log(), before);
  // Narrowing from a tool call is allowed.
  assert.match(await call("set_agent_mode", { mode: "background" }), /^background/);
  await rm(helper);
  assert.match(await call("set_agent_mode"), /unavailable/);
});
