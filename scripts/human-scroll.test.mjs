import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { WebSocket } from "ws";
import { netScrollDelta, planHumanScroll } from "@zen-mcp/shared";

test("seeded bursts and their ticks preserve both axes across speeds", () => {
  for (const speed of ["slow", "normal", "fast"]) {
    for (let seed = 0; seed < 50; seed++) {
      for (const [dx, dy] of [[0, 0], [1, -1], [0.5, 0.25], [-1200, 0], [300, -800], [-45, 120], [90, 2200]]) {
        const opts = { speed, seed, backtrack: true };
        const plan = planHumanScroll(dx, dy, opts);
        assert.deepEqual(plan, planHumanScroll(dx, dy, opts));
        assert.deepEqual(netScrollDelta(plan), { dx, dy });
        assert.equal(plan.backtracks, dy >= 120 ? 1 : 0);
        for (const step of plan.steps) {
          if (step.kind !== "burst") continue;
          for (const axis of ["dx", "dy"]) {
            assert.equal(step.ticks.reduce((n, tick) => n + tick[axis], 0), step[axis]);
          }
          if (step.isBacktrack) assert.ok(step.dy <= -60 && step.dy >= -280);
          assert.ok(step.ticks.every(t => t.delayMs >= 16 && t.delayMs <= 50));
        }
      }
    }
  }
  assert.deepEqual(planHumanScroll(0, 0).steps, []);
});

test("skim and reading speeds vary, pauses and reversals honor options", () => {
  const opts = { seed: 42, readPauses: true, pauseMinMs: 5, pauseMaxMs: 10, backtrack: true };
  const plan = planHumanScroll(0, 1600, opts);
  const bursts = plan.steps.filter(s => s.kind === "burst");
  const pauses = plan.steps.filter(s => s.kind === "pause");
  assert.equal(pauses.length, bursts.length - 1);
  assert.ok(pauses.length > 1 && pauses.every(s => s.ms >= 5 && s.ms <= 10));
  assert.equal(plan.totalPauseMs, pauses.reduce((n, s) => n + s.ms, 0));
  assert.ok(new Set(bursts.map(s => s.dy / s.ticks.reduce((n, t) => n + t.delayMs, 0))).size > 2);
  const ticks = bursts[0].ticks;
  assert.ok(new Set(ticks.map(t => t.dy)).size > 1);
  assert.ok(new Set(ticks.map(t => t.delayMs)).size > 1);
  const duration = speed => planHumanScroll(0, 1600, { ...opts, speed }).steps
    .flatMap(s => s.ticks ?? []).reduce((n, t) => n + t.delayMs, 0);
  assert.ok(duration("slow") > duration("normal") && duration("normal") > duration("fast"));
  assert.equal(planHumanScroll(0, 1600, { ...opts, readPauses: false }).pauses, 0);
  assert.equal(planHumanScroll(0, 1600, { ...opts, backtrack: false }).backtracks, 0);
  assert.equal(planHumanScroll(0, 1600, { ...opts, backtrackChance: 0 }).backtracks, 0);
});

test("MAIN measures without moving, refuses ambiguous UIDs and emits wheel ticks", async () => {
  const events = [];
  const window = { innerWidth: 800, innerHeight: 600, scrollX: 0, scrollY: 0,
    scrollBy(dx, dy) { this.scrollX += dx; this.scrollY += dy; } };
  const el = { getBoundingClientRect: () => ({ left: 90, top: 900, width: 20, height: 40 }),
    dispatchEvent: e => events.push(e) };
  const document = { documentElement: { scrollWidth: 800, scrollHeight: 1200 },
    elementFromPoint: () => el, querySelectorAll: sel => sel === ".many" ? [el, el] : [el] };
  class WheelEvent { constructor(type, init) { Object.assign(this, init, { type }); } }
  const context = { window, document, WheelEvent, setTimeout };
  const source = await readFile("extension/dist/background.js", "utf8");
  const measure = runInNewContext("(" + source.match(/async function runScrollCommand\(raw\)[\s\S]*?\n  \}/)[0] + ")", context);
  await assert.rejects(measure({ measureOnly: true, selector: ".many" }), /ambiguous selector/);
  for (const params of [{ selector: "#one" }, { locator: { kind: "css", selector: "#one" } }]) {
    const r = await measure({ ...params, measureOnly: true });
    assert.deepEqual({ ...r.targetDelta }, { dx: -300, dy: 620 });
  }
  const r = await measure({ measureOnly: true, pages: 2, x: 15, y: 10 });
  assert.deepEqual({ ...r.targetDelta }, { dx: 15, dy: 1210 });
  assert.equal(window.scrollY, 0);
  runInNewContext(await readFile("extension/dist/human/inject.js", "utf8"), context);
  const end = await window.__zenExtMcpHuman.humanScrollBurst([{ dx: 0, dy: 600, delayMs: 1 }]);
  assert.ok(end.atBottom && end.y === 600);
  assert.deepEqual({ ...events[0] }, { type: "wheel", clientX: 400, clientY: 300, deltaMode: 0,
    deltaX: 0, deltaY: 600, bubbles: true, cancelable: true });
});

test("MCP measures once, runs bursts through daemon, and stops at edges", { timeout: 20000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), "zen-scroll-"));
  const tokenFile = join(dir, "auth.token");
  const port = "18871";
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
  let y = 0, limit = 3000;
  ws.on("message", data => {
    const { type, method, params, id } = JSON.parse(data);
    if (type !== "request") return;
    let result = { page, pages: [page] };
    if (method === "dom.scroll") {
      calls.push(params);
      if (params.ticks) y = Math.min(limit, y + params.ticks.reduce((n, tick) => n + tick.dy, 0));
      result = { tabId: 123, x: 0, y, atTop: y === 0, atBottom: y === limit, atLeft: true, atRight: true,
        ...(params.measureOnly && { targetDelta: { dx: 0, dy: (params.pages ?? 1) * 800 } }) };
    }
    ws.send(JSON.stringify({ type: "response", id, result }));
  });
  client = new Client({ name: "scroll-test", version: "1" });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: ["server/dist/index.js", ...args], env: { ZEN_MCP_NAV_MEMORY: "0" },
  }));
  const call = async opts => {
    calls.length = 0;
    const result = await client.callTool({ name: "scroll", arguments: { tabId: 123, pages: 2, ...opts } });
    assert.ok(!result.isError, result.content[0].text);
    return result.content[0].text;
  };
  for (const opts of [{}, { human: false }]) {
    assert.equal(await call(opts), "scroll tabId=123 x=0 y=0 atTop=true atBottom=false");
    assert.deepEqual(calls, [{ tabId: 123, pages: 2 }]);
  }
  const opts = { human: true, humanOptions: { pauseMinMs: 5, pauseMaxMs: 10, backtrack: true, seed: 42 } };
  assert.match(await call(opts), /y=1600 .*backtracks=1/);
  assert.deepEqual(calls.shift(), { tabId: 123, pages: 2, measureOnly: true });
  assert.ok(calls.length > 2 && calls.some(p => p.ticks.some(t => t.dy < 0)));
  assert.deepEqual(calls.map(p => p.ticks), planHumanScroll(0, 1600, opts.humanOptions).steps
    .filter(s => s.kind === "burst").map(s => s.ticks));
  y = 0;
  limit = 10;
  assert.match(await call(opts), /atBottom=true .*bursts=1 pauses=0 backtracks=0/);
  assert.equal(calls.length, 2);
  // An element target ends with a plain scroll-into-view, which also reaches nested scrollers.
  y = 0;
  limit = 3000;
  await call({ ...opts, pages: undefined, uid: "1_4" });
  assert.deepEqual(calls.at(-1), { tabId: 123, uid: "1_4" });
});
