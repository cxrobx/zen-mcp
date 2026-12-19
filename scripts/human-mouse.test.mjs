import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { WebSocket } from "ws";
import { planMousePath } from "@zen-mcp/shared";

const from = { x: 10, y: 50 }, to = { x: 510, y: 50 };
const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

test("seeded path bows, starts near the origin and lands exactly on time", () => {
  const opts = { seed: 0, durationMs: 411, steps: 40 };
  const path = planMousePath(from, to, opts);
  assert.deepEqual(path, planMousePath(from, to, opts));
  assert.notDeepEqual(path, planMousePath(from, to, { ...opts, seed: 1 }));
  assert.equal(path.length, 40);
  assert.ok(distance(path[0], from) < 5);
  assert.ok(path.some(p => Math.abs(p.y - from.y) > 10));
  assert.equal(distance(path.at(-1), to), 0);
  assert.ok(path.every(p => p.delayMs >= 0));
  assert.equal(path.reduce((sum, p) => sum + p.delayMs, 0), 411);
});

test("long moves overshoot and correct unless disabled", () => {
  for (const overshoot of [undefined, true, false]) {
    const path = planMousePath(from, to, { seed: 42, overshoot });
    assert.equal(path.some(p => p.x > to.x), overshoot !== false);
    assert.equal(distance(path.at(-1), to), 0);
  }
});

test("mid-flight speed exceeds both endpoint speeds", () => {
  const path = planMousePath(from, to, { seed: 13, steps: 40, durationMs: 400 });
  const speed = i => distance(path[i], path[i - 1] ?? from) / path[i].delayMs;
  assert.ok(speed(19) > 3 * Math.max(speed(0), speed(39)));
});

test("tiny and stationary moves stay finite and local", () => {
  for (const x of [10, 10.01]) {
    const target = { x, y: 50 };
    const path = planMousePath(from, target, { seed: 1 });
    assert.ok(path.every(p => distance(p, from) < 0.02 && p.delayMs >= 0));
    assert.equal(distance(path.at(-1), target), 0);
  }
});

test("MAIN bundle preserves cursor and dispatches transitions across shadow roots", async () => {
  const events = [];
  class Event {
    constructor(type, init) { Object.assign(this, init, { type }); }
  }
  const element = name => ({
    tagName: name, getRootNode: () => ({}),
    dispatchEvent: event => events.push([name, event]),
  });
  const host = element("HOST"), child = element("BUTTON"), other = element("DIV");
  host.shadowRoot = { host, elementFromPoint: () => child, querySelectorAll: () => [child] };
  child.getRootNode = () => host.shadowRoot;
  const document = {
    elementFromPoint: x => x < 50 ? host : other,
    querySelectorAll: selector => selector === "host" ? [host] : [host, other],
  };
  const window = {};
  runInNewContext(await readFile("extension/dist/human/inject.js", "utf8"), {
    window, document, innerWidth: 100, innerHeight: 100, performance, setTimeout,
    PointerEvent: Event, MouseEvent: Event,
  });
  const api = window.__zenExtMcpHuman;
  assert.equal(api.deepQueryAll("host >>> button")[0], child);
  await assert.rejects(api.moveMouse({ selector: "div" }), /ambiguous/);
  const opts = { steps: 1, durationMs: 0, y: 20 };
  await api.moveMouse({ ...opts, x: 25 });
  events.length = 0;
  const result = await api.moveMouse({ ...opts, x: 80 });
  assert.equal(result.from.x, 25);
  assert.deepEqual(events.map(([name, e]) => name + "." + e.type), [
    "BUTTON.pointerout", "BUTTON.mouseout", "BUTTON.pointerleave", "BUTTON.mouseleave",
    "HOST.pointerleave", "HOST.mouseleave", "DIV.pointerover", "DIV.mouseover",
    "DIV.pointerenter", "DIV.mouseenter", "DIV.pointermove", "DIV.mousemove",
  ]);
  assert.equal(events.at(-1)[1].movementX, 55);
  assert.equal(events.at(-2)[1].pointerType, "mouse");
});

test("move_mouse routes exactly one target over MCP and the daemon", { timeout: 20000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), "zen-mouse-"));
  const tokenFile = join(dir, "auth.token");
  const port = "18864";
  const args = ["--port", port, "--token-file", tokenFile];
  const daemon = spawn(process.execPath, ["daemon/dist/index.js", ...args, "--nav-db", join(dir, "nav")]);
  let ws, client;
  t.after(async () => {
    await client?.close();
    ws?.terminate();
    if (daemon.kill()) await once(daemon, "exit");
    await rm(dir, { recursive: true, force: true });
  });
  let token;
  for (let i = 0; !token && i < 50; i++) {
    await sleep(100);
    token = await readFile(tokenFile, "utf8").catch(() => "");
  }
  assert.ok(token);
  ws = new WebSocket(`ws://127.0.0.1:${port}`);
  await once(ws, "open");
  ws.send(JSON.stringify({ type: "hello", protocolVersion: 1, role: "extension", token: token.trim() }));
  assert.equal(JSON.parse((await once(ws, "message"))[0]).type, "welcome");
  const moves = [];
  const checks = [];
  const page = { tabId: 123, index: 0, url: "https://example.com/", title: "Example", active: true };
  ws.on("message", data => {
    const { type, method, params, id } = JSON.parse(data);
    if (type !== "request") return;
    let result = { page, pages: [page] };
    if (method === "dom.trustedPoint") {
      checks.push(params);
      result = { ok: true, screenX: 180, screenY: 260, clientX: 80, clientY: 60, devicePixelRatio: 2 };
    }
    if (method === "dom.moveMouse") {
      moves.push(params);
      result = { tabId: 123, from, to, durationMs: 411, steps: 40 };
    }
    ws.send(JSON.stringify({ type: "response", id, result }));
  });
  // Exercise the trusted preparation and path conversion without posting OS input.
  const helper = join(dir, "helper");
  await writeFile(helper, `#!/bin/sh
case "$1" in
  front) echo '{"pid":123,"bundleId":"com.example.app","locked":false}' ;;
  cursor) echo '{"ok":true,"x":105,"y":215}' ;;
  move) printf '%s' "$3" > "$0.path"; echo '{"ok":true}' ;;
  *) exit 2 ;;
esac
`, { mode: 0o700 });
  client = new Client({ name: "mouse-test", version: "1" });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: ["server/dist/index.js", ...args],
    env: { ZEN_MCP_NAV_MEMORY: "0", ZEN_MCP_INPUT_HELPER: helper },
  }));
  const call = target => client.callTool({ name: "move_mouse", arguments: { tabId: 123, ...target } });
  const options = { steps: 40, durationMs: 411, seed: 0, overshoot: false, jitter: 0, curvature: 0.1 };
  for (const target of [{ selector: "css:#save", ...options }, { uid: "1_2" }, { x: 0, y: 25 }]) {
    const res = await call(target);
    assert.ok(!res.isError, res.content[0].text);
    assert.match(res.content[0].text, /moved mouse/);
  }
  assert.deepEqual(moves, [
    { tabId: 123, locator: { kind: "css", selector: "#save" }, ...options },
    { tabId: 123, uid: "1_2" }, { tabId: 123, x: 0, y: 25 },
  ]);
  for (const target of [{}, { x: 0 }, { y: 1, uid: "1_2" }, { uid: "1_2", selector: "a" }, { x: 1, y: 2, selector: "a" }]) {
    const res = await call(target);
    assert.equal(res.isError, true);
    assert.match(res.content[0].text, /exactly one target/);
  }
  const trusted = await call({ x: 80, y: 60, trusted: true, ...options });
  assert.ok(!trusted.isError, trusted.content[0].text);
  assert.match(trusted.content[0].text, /"from":\{"x":5,"y":15\}/);
  assert.deepEqual(checks.map(p => [p.x, p.y, p.activate, p.scroll]), [
    [80, 60, true, true], [80, 60, false, false],
  ]);
  assert.deepEqual(JSON.parse(await readFile(helper + ".path", "utf8")),
    planMousePath({ x: 105, y: 215 }, { x: 180, y: 260 }, options));
  assert.equal(moves.length, 3);
});
