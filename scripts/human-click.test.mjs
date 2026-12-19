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
import { pickClickPoint, planClickTiming } from "@zen-mcp/shared";

test("click samples stay inside inset, vary and repeat with seed", () => {
  for (const width of [1, 4, 100]) {
    const rect = { x: -25, y: 50, width, height: Math.min(width, 30) };
    const xs = new Set();
    for (let i = 0; i < 200; i++) {
      const { x, y } = pickClickPoint(rect, { margin: 0.2 });
      assert.ok(x > rect.x + width * 0.2 && x < rect.x + width * 0.8);
      assert.ok(y > rect.y + rect.height * 0.2 && y < rect.y + rect.height * 0.8);
      xs.add(x);
    }
    assert.ok(xs.size > 190);
    assert.deepEqual(pickClickPoint(rect, { seed: 0 }), pickClickPoint(rect, { seed: 0 }));
  }
});

test("timing ranges and overrides", () => {
  for (let seed = 0; seed < 200; seed++) {
    const t = planClickTiming({ seed });
    assert.deepEqual(t, planClickTiming({ seed }));
    assert.ok(t.preDwellMs >= 40 && t.preDwellMs <= 180 && t.holdMs >= 45 && t.holdMs <= 135);
  }
  const opts = { preDwellMs: 0, holdMs: 23 };
  assert.deepEqual(planClickTiming(opts), opts);
});

test("MAIN click honors cancellation, focus, coverage, new tabs and UID ambiguity", async () => {
  const events = [];
  class Event {
    constructor(type, init) { Object.assign(this, init, { type }); }
  }
  let cancel, covered = false, ambiguous = false;
  const link = { protocol: "https:", href: "https://example.com/", hasAttribute: k => k === "target",
    getAttribute: () => "_blank" };
  const el = { tagName: "BUTTON", scrollIntoView() {}, closest: () => link,
    getBoundingClientRect: () => ({ left: -20, right: 80, top: 10, bottom: 40 }),
    getRootNode: () => document, focus: () => events.push("focus"),
    dispatchEvent(e) { events.push(e.type); return e.type !== cancel; } };
  const overlay = { tagName: "DIV", id: "overlay", getAttribute: () => null, getRootNode: () => document };
  const document = { querySelectorAll: () => ambiguous ? [el, el] : [el], elementFromPoint: () => covered ? overlay : el };
  const window = {};
  runInNewContext(await readFile("extension/dist/human/inject.js", "utf8"), {
    window, document, innerWidth: 100, innerHeight: 100, performance, setTimeout,
    getComputedStyle: () => ({}), PointerEvent: Event, MouseEvent: Event,
  });
  const click = (move = false) => window.__zenExtMcpHuman.humanClick({
    selector: "#save", seed: 7, move, durationMs: 0, preDwellMs: 0, holdMs: 0,
  });
  const result = await click(true);
  assert.equal(result.opensNewTab, link.href);
  assert.equal(result.clickPoint.relX, result.clickPoint.x / 80);
  assert.ok(events.includes("mousemove"));
  assert.deepEqual(events.splice(-6), ["pointerdown", "mousedown", "focus", "pointerup", "mouseup", "click"]);
  events.length = 0;
  cancel = "pointerdown";
  await click();
  assert.deepEqual(events.splice(0), ["pointerdown", "pointerup", "click"]);
  cancel = "mousedown";
  await click();
  assert.deepEqual(events.splice(0), ["pointerdown", "mousedown", "pointerup", "mouseup", "click"]);
  cancel = "click";
  covered = true;
  const blocked = await click();
  assert.match(blocked.occludedBy, /overlay/);
  assert.equal(blocked.clickPoint.relX, 0.5);
  assert.equal(blocked.opensNewTab, undefined);
  ambiguous = true;
  await assert.rejects(click(), /ambiguous/);
});

test("clicks route synthetic and trusted input over MCP and the daemon", { timeout: 20000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), "zen-click-"));
  const tokenFile = join(dir, "auth.token");
  const port = "18865";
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
  const clicks = [];
  const rect = { x: 130, y: 240, width: 100, height: 40 };
  const page = { tabId: 123, index: 0, url: "https://example.com/", title: "Example", active: true };
  let samples = 0, coverAfterMove = false;
  ws.on("message", data => {
    const { type, method, params, id } = JSON.parse(data);
    if (type !== "request") return;
    let result = { page, pages: [page] };
    if (method === "dom.trustedPoint") {
      const { x, y } = params.screenPoint ?? { x: 180, y: 260 };
      result = { ok: true, rect, screenX: x, screenY: y, clientX: x - 100, clientY: y - 200, devicePixelRatio: 2 };
      if (params.screenPoint && ++samples === 2 && coverAfterMove) result = { ok: false, reason: "covered" };
    }
    if (method === "dom.click" || method === "dom.clickByLocator") {
      clicks.push(params);
      result = { tabId: 123, feedback: page, ...(params.human ? {
        clickPoint: { x: 45, y: 60, relX: 0.15, relY: 0.5 },
      } : {}) };
    }
    ws.send(JSON.stringify({ type: "response", id, result }));
  });
  const helper = join(dir, "helper");
  await writeFile(helper, `#!/bin/sh
case "$1" in
  front) echo '{"pid":123,"bundleId":"app.zen-browser.zen","locked":false}' ;;
  cursor) echo '{"ok":true,"x":105,"y":215}' ;;
  click)
    echo verify >&2
    read response
    if [ "$response" != ok ]; then echo '{"ok":false}'; exit 0; fi
    printf '%s\\n' "$@" > "$0.args"
    echo '{"ok":true}' ;;
  *) exit 2 ;;
esac
`, { mode: 0o700 });
  client = new Client({ name: "click-test", version: "1" });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: ["server/dist/index.js", ...args],
    env: { ZEN_MCP_NAV_MEMORY: "0", ZEN_MCP_INPUT_HELPER: helper },
  }));
  const call = (args, uid = false) => client.callTool({ name: uid ? "click_by_uid" : "click",
    arguments: { tabId: 123, ...(uid ? { uid: "1_2" } : { selector: "#save" }), ...args } });
  for (const uid of [false, true]) {
    const response = await call({ human: true }, uid);
    assert.match(response.content[0].text, /at \(0.150, 0.500\)/);
    assert.equal(clicks.at(-1).human, true);
    assert.equal(clicks.at(-1).uid === "1_2", uid);
  }
  for (const opts of [{}, { human: false, humanOptions: { seed: 1 } }]) {
    const response = await call(opts);
    assert.match(response.content[0].text, /^clicked #save/);
    assert.ok(!("human" in clicks.at(-1)));
  }
  const opts = { trusted: true, human: true, humanOptions: { seed: 1, holdMs: 79 } };
  const trusted = await call(opts);
  assert.match(trusted.content[0].text, /trusted click.* at \(/);
  assert.equal(samples, 2);
  const argv = (await readFile(helper + ".args", "utf8")).trim().split("\n");
  const arg = name => argv[argv.indexOf(name) + 1];
  const point = pickClickPoint(rect, { seed: 1 });
  assert.notEqual(point.x, 180);
  assert.equal(Number(arg("--x")), point.x);
  assert.equal(Number(arg("--y")), point.y);
  assert.equal(arg("--hold-ms"), "79");
  const path = arg("--path").split(";");
  assert.ok(path.length > 2);
  assert.deepEqual(path.at(-1).split(",").slice(0, 2).map(Number), [point.x, point.y]);
  samples = 0;
  coverAfterMove = true;
  const refused = await call(opts, true);
  assert.equal(refused.isError, true);
  assert.match(refused.content[0].text, /painted over/);
});
