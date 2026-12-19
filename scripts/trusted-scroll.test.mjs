import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { WebSocket } from "ws";
test("trusted MCP scroll checks focus, posts wheel bursts and restores the prior app", { timeout: 20000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), "zen-trusted-scroll-"));
  const tokenFile = join(dir, "auth.token");
  const port = "18877";
  const args = ["--port", port, "--token-file", tokenFile];
  const daemon = spawn(process.execPath, ["daemon/dist/index.js", ...args, "--nav-db", join(dir, "nav")]);
  let ws, client;
  t.after(async () => {
    await client?.close();
    ws?.terminate();
    if (daemon.kill()) await once(daemon, "exit");
    await rm(dir, { recursive: true, force: true });
  });
  // The token can exist before the daemon finishes opening its socket.
  for (let attempt = 0; ; attempt++) {
    await sleep(50);
    ws = new WebSocket(`ws://127.0.0.1:${port}`);
    try {
      await once(ws, "open");
      break;
    } catch (err) {
      if (err.code !== "ECONNREFUSED" || attempt >= 99) throw err;
    }
  }
  const token = await readFile(tokenFile, "utf8");
  ws.send(JSON.stringify({ type: "hello", protocolVersion: 1, role: "extension", token: token.trim() }));
  assert.equal(JSON.parse((await once(ws, "message"))[0]).type, "welcome");
  const calls = [];
  const page = { tabId: 123, index: 0, url: "https://example.com/", title: "Example", active: true };
  const helper = join(dir, "helper");
  const config = join(dir, "hosts.json");
  await writeFile(config, JSON.stringify({ domains: ["example.com"] }));
  await writeFile(helper, `#!/usr/bin/env node
const fs = require("node:fs");
const file = process.argv[1];
const args = process.argv.slice(2);
const log = file + ".log";
const first = !fs.existsSync(log);
fs.appendFileSync(log, JSON.stringify({ args, time: Date.now() }) + "\\n");
console.log(JSON.stringify(args[0] === "front"
  ? { locked: fs.existsSync(file + ".locked"), pid: 42, bundleId: first ? "com.example.app" : "app.zen-browser.zen" }
  : { ok: true, restoredFocus: args[0] === "restore" }));
`, { mode: 0o700 });
  let reads, refuse;
  ws.on("message", data => {
    const { type, method, params, id } = JSON.parse(data);
    if (type !== "request") return;
    let result = { page, pages: [page] };
    if (method.startsWith("dom.")) calls.push({ method, params, time: Date.now() });
    if (method === "dom.trustedPoint") {
      assert.equal(params.scroll, false);
      result = !params.activate && refuse ? { ok: false, reason: refuse }
        : params.x === 0 ? { ok: true, screenX: 100, screenY: 200, viewportWidth: 800, viewportHeight: 600, devicePixelRatio: 2 }
        : { ok: true };
    }
    if (method === "dom.evaluate") result = { result: { sx: 100, sy: 200, w: 800, h: 600, dpr: 2 } };
    if (method === "dom.scroll") {
      assert.equal(params.measureOnly, true);
      assert.equal(params.ticks, undefined);
      result = { tabId: 123, x: 0, y: reads * 100, atTop: reads === 0, atBottom: reads === 2,
        atLeft: true, atRight: false, targetDelta: { dx: params.x ?? 0, dy: params.y ?? 0 } };
      reads++;
    }
    ws.send(JSON.stringify({ type: "response", id, result }));
  });
  client = new Client({ name: "trusted-scroll-test", version: "1" });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: ["server/dist/index.js", ...args],
    // Point agent mode at a file that doesn't exist, so the user's own ~/.config/zen-mcp/agent-mode.json
    // (auto_idle adds a front/idle read before each trusted action) can't change what this test sees.
    env: { ZEN_MCP_NAV_MEMORY: "0", ZEN_MCP_INPUT_HELPER: helper, ZEN_MCP_CAREFUL_HOSTS_FILE: config,
      ZEN_MCP_AGENT_MODE_FILE: join(dir, "agent-mode.json") },
  }));
  async function scroll(options, error = false) {
    await rm(helper + ".log", { force: true });
    reads = calls.length = 0;
    const reply = await client.callTool({ name: "scroll", arguments: { tabId: 123, trusted: true, ...options } });
    const text = reply.content.map(c => c.text).join("\n");
    assert.equal(!!reply.isError, error, text);
    const log = (await readFile(helper + ".log", "utf8")).trim().split("\n").map(line => JSON.parse(line));
    return { text, log, bursts: log.filter(entry => entry.args[0] === "scroll") };
  }
  function ticks({ args }) {
    assert.ok(!args.includes("--keep-cursor"));
    assert.equal(args[args.indexOf("--expect-bundle") + 1], "app.zen-browser.zen");
    const ticks = JSON.parse(args[args.indexOf("--ticks-json") + 1]);
    assert.ok(ticks.length > 0 && ticks.length <= 200);
    return ticks;
  }

  await writeFile(helper + ".locked", "");
  const locked = await scroll({ y: 500 }, true);
  assert.match(locked.text, /BAD_PERMS.*screen is locked/s);
  assert.deepEqual(locked.log.map(e => e.args), [["front"]]);
  assert.equal(calls.length, 0);
  await rm(helper + ".locked");

  // The configured careful site turns human scrolling on without an explicit human flag.
  const human = await scroll({ y: 3000, humanOptions: {
    seed: 42, pauseMinMs: 100, pauseMaxMs: 100, backtrack: false,
  } });
  assert.match(human.text, /atBottom=true.*trusted human bursts=2 pauses=1 backtracks=0 restoredFocus=true/);
  assert.equal(human.bursts.length, 2);
  human.bursts.forEach(ticks);
  assert.equal(reads, 3);
  const measurements = calls.filter(c => c.method === "dom.scroll");
  const views = calls.filter(c => c.method === "dom.trustedPoint" && c.params.x === 0);
  assert.ok(views[1].time - measurements[1].time >= 95);
  // Focus checks (no point given); the x/y calls read the viewport geometry before each burst.
  assert.deepEqual(calls.filter(c => c.method === "dom.trustedPoint" && c.params.x === undefined).map(c => c.params.activate), [true, false, false]);
  assert.equal(calls.filter(c => c.method === "dom.trustedPoint" && c.params.x === 0).length, 2);
  // Geometry came from the isolated-world point read, not a page-world evaluate.
  assert.ok(!calls.some(c => c.method === "dom.evaluate"));
  assert.deepEqual(human.log.at(-1).args, ["restore", "--pid", "42"]);

  const plain = await scroll({ human: false, x: -37, y: 421, keepFront: true });
  assert.equal(plain.bursts.length, 1);
  assert.deepEqual(plain.bursts[0].args.slice(1, 7), ["--x", "500", "--y", "500", "--dpr", "2"]);
  const burst = ticks(plain.bursts[0]);
  assert.equal(burst.reduce((n, t) => n + t.dx, 0), -37);
  assert.equal(burst.reduce((n, t) => n + t.dy, 0), 421);
  assert.ok(!plain.log.some(e => e.args[0] === "restore"));
  for (refuse of ["tab_not_active", "window_not_focused"]) {
    const failed = await scroll({ y: 200 }, true);
    assert.match(failed.text, new RegExp(refuse));
    assert.equal(failed.bursts.length, 0);
    assert.deepEqual(failed.log.at(-1).args, ["restore", "--pid", "42"]);
  }
});
