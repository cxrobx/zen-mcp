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
import { countWords, planReadingPause } from "@zen-mcp/shared";

test("counts whitespace-separated tokens and models reading speeds", () => {
  assert.equal(countWords(" \t\n"), 0);
  assert.equal(countWords("  Don't\n  split-this\t twice! "), 3);
  const plan = opts => planReadingPause({ words: 20 }, { seed: 42, ...opts });
  assert.ok(plan({ mode: "careful" }).totalMs > plan({}).totalMs);
  assert.ok(plan({}).totalMs > plan({ mode: "skim" }).totalMs);
  assert.equal(plan({ wpm: 380 }).effectiveWpm, plan({ mode: "skim" }).effectiveWpm);
  assert.equal(plan({ minMs: 14000 }).totalMs, 14000);
  assert.equal(plan({ maxMs: 100 }).totalMs, 100);
  assert.deepEqual(plan({ maxMs: 0 }).segments, []);
  assert.equal(planReadingPause({ words: 500 }).totalMs, 15000);
});

test("drifts stay in clipped bounds and preserve exact timing", () => {
  const input = { words: 50, viewport: { width: 800, height: 600 },
    focusRect: { x: -100, y: 500, width: 200, height: 500 } };
  for (let seed = 0; seed < 100; seed++) {
    const plan = planReadingPause(input, { seed, idleMovement: true });
    assert.deepEqual(plan, planReadingPause(input, { seed }));
    const drifts = plan.segments.filter(s => s.kind === "drift");
    assert.ok(drifts.length >= 1 && drifts.length <= 2);
    for (const { to } of drifts) assert.ok(to.x > 0 && to.x < 100 && to.y > 500 && to.y < 600);
    assert.equal(plan.segments.reduce((n, s) => n + (s.ms ?? s.durationMs), 0), plan.totalMs);
    assert.ok(plan.segments.every((s, i) => s.kind === (i % 2 ? "drift" : "wait")));
  }
  for (const opts of [{ idleMovement: false }, { maxMs: 1199 }]) {
    const plan = planReadingPause(input, opts);
    assert.deepEqual(plan.segments, [{ kind: "wait", ms: plan.totalMs }]);
  }
});

test("injected stats omit hidden and offscreen text, clip targets and reject ambiguous UIDs", async () => {
  class Element {
    tagName = "DIV";
    getRootNode() { return document; }
    getBoundingClientRect() { return { left: -20, top: 50, right: 300, bottom: 900 }; }
  }
  const scope = new Element();
  const text = (nodeValue, top) => ({ nodeValue, top, nodeType: 3, parentNode: scope });
  const nodes = [text("visible words", 10), text("outside", 700),
    ...[{ opacity: "0" }, { display: "none" }, { visibility: "hidden" }, { tagName: "SCRIPT" }]
      .map(props => Object.assign(new Element(), props, { firstChild: text("hidden", 10), parentNode: scope }))];
  scope.firstChild = nodes[0];
  nodes.forEach((n, i) => n.nextSibling = nodes[i + 1]);
  const document = {
    body: new Element(),
    querySelectorAll: s => s === ".many" ? [scope, scope] : [scope],
    createRange: () => ({
      setStart(n) { this.top = n.top; }, setEnd() {},
      getClientRects() { return [{ left: 0, right: 50, top: this.top, bottom: this.top + 10, width: 50, height: 10 }]; },
    }),
  };
  const window = {};
  runInNewContext(await readFile("extension/dist/human/inject.js", "utf8"), {
    window, document, Element, Node: { TEXT_NODE: 3 }, innerWidth: 800, innerHeight: 600, getComputedStyle: e => e,
  });
  const stats = window.__zenExtMcpHuman.viewportReadingStats;
  await assert.rejects(stats({ selector: ".many" }), /ambiguous selector/);
  assert.deepEqual(structuredClone(await stats({ locator: { kind: "css", selector: "#one" } })), {
    words: 2, chars: 13, viewport: { width: 800, height: 600 }, focusRect: { x: 0, y: 50, width: 300, height: 550 },
  });
});

test("MCP measures content, drifts and skips unnecessary stats", { timeout: 20000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), "zen-reading-"));
  const tokenFile = join(dir, "auth.token");
  const port = "18872";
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
  ws.on("message", data => {
    const { type, method, params, id } = JSON.parse(data);
    if (type !== "request") return;
    let result = { page, pages: [page] };
    if (method === "dom.viewportReadingStats" || method === "dom.moveMouse") {
      calls.push({ method, params });
      result = { tabId: 123, words: 30, chars: 150, viewport: { width: 800, height: 600 } };
    }
    ws.send(JSON.stringify({ type: "response", id, result }));
  });
  client = new Client({ name: "reading-test", version: "1" });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: ["server/dist/index.js", ...args], env: { ZEN_MCP_NAV_MEMORY: "0" },
  }));
  const call = opts => client.callTool({ name: "reading_pause", arguments: { tabId: 123, minMs: 5, maxMs: 30, ...opts } });
  const result = await call({ selector: "#one", mode: "skim" });
  assert.match(result.content[0].text, /reading pause tabId=123 mode=skim words=30 .*planned=30ms .*drifts=0/);
  assert.deepEqual(calls.shift(), { method: "dom.viewportReadingStats",
    params: { tabId: 123, locator: { kind: "css", selector: "#one" } } });
  const start = Date.now();
  const drift = await call({ uid: "u1", maxMs: 1200, seed: 7, idleMovement: true });
  assert.match(drift.content[0].text, /planned=1200ms .*drifts=1/);
  assert.ok(Date.now() - start >= 1190);
  assert.equal(calls.shift().params.uid, "u1");
  const move = calls.shift();
  assert.equal(move.method, "dom.moveMouse");
  assert.equal(move.params.overshoot, false);
  assert.equal(move.params.seed, 7);
  assert.ok(move.params.durationMs > 0);
  assert.match((await call({ words: 0, idleMovement: false })).content[0].text, /words=0 /);
  const bad = await call({ selector: "#one", uid: "u1" });
  assert.ok(bad.isError);
  assert.match(bad.content[0].text, /selector or uid/);
  assert.deepEqual(calls, []);
});
