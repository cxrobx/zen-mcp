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
import { planHoverDwell, planHoverDrift } from "@zen-mcp/shared";

test("dwell and drift are seeded, bounded and preserve all wait time", () => {
  const anchor = { x: 10, y: 18 };
  const rect = { x: 9, y: 11, width: 50, height: 8 };
  assert.equal(planHoverDwell({ dwellMs: -10 }), 0);
  assert.equal(planHoverDwell({ dwellMs: 924 }), 924);
  assert.deepEqual(planHoverDrift(anchor, rect, 0), []);
  const wait = [{ ...anchor, delayMs: 400 }];
  assert.deepEqual(planHoverDrift(anchor, rect, 400, { drift: false }), wait);
  assert.deepEqual(planHoverDrift(anchor, { ...rect, width: 7 }, 400), wait);
  assert.deepEqual(planHoverDrift(anchor, rect, 159), [{ ...anchor, delayMs: 159 }]);
  const lengths = new Set();
  for (let seed = 0; seed < 200; seed++) {
    const ms = planHoverDwell({ seed });
    assert.equal(ms, planHoverDwell({ seed }));
    assert.ok(ms >= 180 && ms <= 650);
    const path = planHoverDrift(anchor, rect, ms, { seed });
    assert.deepEqual(path, planHoverDrift(anchor, rect, ms, { seed }));
    assert.equal(path.reduce((sum, p) => sum + p.delayMs, 0), ms);
    lengths.add(path.length);
    for (const p of path) {
      assert.ok(p.x >= 11 && p.x <= 57 && p.y >= 13 && p.y <= 17);
      assert.ok(Math.hypot(p.x - anchor.x, p.y - anchor.y) < 3);
    }
  }
  assert.deepEqual(lengths, new Set([1, 2, 3]));
});

test("MAIN hover selection honors cancellation, focus, coverage, new tabs and UID ambiguity", async () => {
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
  const overlay = { dispatchEvent() {}, tagName: "DIV", id: "overlay", getAttribute: () => null, getRootNode: () => document };
  const document = { querySelectorAll: () => ambiguous ? [el, el] : [el], elementFromPoint: () => covered ? overlay : el };
  const window = {};
  runInNewContext(await readFile("extension/dist/human/inject.js", "utf8"), {
    window, document, innerWidth: 100, innerHeight: 100, performance, setTimeout,
    getComputedStyle: () => ({}), PointerEvent: Event, MouseEvent: Event,
  });
  const hover = window.__zenExtMcpHuman.humanHover;
  const opts = { selector: "#save", seed: 7, durationMs: 0, dwellMs: 160, holdMs: 0 };
  const result = await hover(opts);
  assert.equal(result.dwellMs, 160);
  assert.equal(result.selected, undefined);
  assert.ok(events.includes("pointerenter") && events.includes("mouseover"));
  assert.ok(events.filter(event => event === "mousemove").length > 8);
  assert.ok(!events.includes("click"));
  events.length = 0;
  cancel = "pointerdown";
  const selected = await hover({ ...opts, select: true });
  assert.equal(selected.selected, true);
  assert.equal(selected.opensNewTab, link.href);
  assert.deepEqual(selected.hoverPoint, selected.clickPoint);
  assert.deepEqual(events.slice(-3), ["pointerdown", "pointerup", "click"]);
  assert.ok(!events.includes("focus"));
  covered = true;
  const blocked = await hover({ ...opts, select: true, move: false, dwellMs: 0 });
  assert.match(blocked.occludedBy, /overlay/);
  ambiguous = true;
  await assert.rejects(hover(opts), /ambiguous/);
});

test("hovers and peeks route synthetic and trusted input over MCP and the daemon", { timeout: 20000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), "zen-hover-"));
  const tokenFile = join(dir, "auth.token");
  const port = "18874";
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
  const calls = [];
  const page = { tabId: 123, index: 0, url: "https://example.com/", title: "Example", active: true };
  const rect = { x: 130, y: 240, width: 100, height: 40 };
  const helper = join(dir, "helper");
  let covered = false;
  ws.on("message", data => {
    const { type, method, params, id } = JSON.parse(data);
    if (type !== "request") return;
    let result = { page, pages: [page] };
    if (method === "dom.trustedPoint") {
      const { x, y } = params.screenPoint ?? { x: 180, y: 260 };
      result = covered && params.screenPoint ? { ok: false, reason: "covered" } :
        { ok: true, rect, screenX: x, screenY: y, clientX: x - 100, clientY: y - 200, devicePixelRatio: 2 };
    }
    if (/^dom\.(hover|click)/.test(method)) {
      calls.push({ method, ...params });
      result = { tabId: 123, feedback: page, ...(params.human ? {
        dwellMs: params.human.dwellMs ?? 330, selected: params.human.select,
        hoverPoint: { x: 45, y: 60, relX: 0.15, relY: 0.5 },
      } : {}) };
    }
    ws.send(JSON.stringify({ type: "response", id, result }));
  });
  await writeFile(helper, `#!/bin/sh
echo "$1" >> "$0.log"
case "$1" in
  front)
    if [ -f "$0.locked" ]; then
      echo '{"locked":true}'
    elif [ -f "$0.other" ]; then
      rm "$0.other"
      echo '{"pid":123,"bundleId":"com.example.app","locked":false}'
    else
      echo '{"pid":321,"bundleId":"app.zen-browser.zen","locked":false}'
    fi ;;
  cursor) echo '{"ok":true,"x":105,"y":215}' ;;
  move) echo "$3" > "$0.path"; echo '{"ok":true}' ;;
  restore) echo '{"ok":true,"restoredFocus":true}' ;;
  click)
    echo verify >&2
    read response
    if [ "$response" != ok ]; then echo '{"ok":false}'; exit 0; fi
    echo '{"ok":true}' ;;
  *) exit 2 ;;
esac
`, { mode: 0o700 });
  client = new Client({ name: "hover-test", version: "1" });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: ["server/dist/index.js", ...args],
    env: { ZEN_MCP_NAV_MEMORY: "0", ZEN_MCP_INPUT_HELPER: helper },
  }));
  const call = async (name, args = {}) => {
    const result = await client.callTool({ name, arguments: { tabId: 123,
      ...(name.endsWith("_by_uid") ? { uid: "1_2" } : { selector: "#save" }), ...args } });
    assert.ok(!result.isError, result.content[0].text);
    return result.content[0].text;
  };
  for (const opts of [{}, { trusted: false, human: false, select: false, peek: [] }]) {
    assert.match(await call("hover", opts), /^hovered #save/);
    assert.deepEqual(calls.pop(), { method: "dom.hoverByLocator", tabId: 123,
      locator: { kind: "css", selector: "#save" } });
    await call("hover_by_uid", opts);
    assert.deepEqual(calls.pop(), { method: "dom.hover", tabId: 123, uid: "1_2" });
  }
  assert.match(await call("hover", { human: true }), /dwell=330ms/);
  assert.equal(calls.pop().human, true);
  assert.match(await call("hover_by_uid", { human: true, select: true }), /selected/);
  const uid = calls.pop();
  assert.equal(uid.uid, "1_2");
  assert.equal(uid.human.select, true);
  assert.equal(uid.watchNetwork, true);
  assert.match(await call("hover", { peek: ["a.one", "img.hero"], select: true }), /peeked 2 items.*selected/);
  assert.deepEqual(calls.map(c => c.locator.selector), ["a.one", "img.hero", "#save"]);
  assert.deepEqual(calls.map(c => c.human.select), [undefined, undefined, true]);
  calls.length = 0;
  for (const name of ["click", "click_by_uid"]) {
    assert.match(await call(name, { human: true, peek: ["nav a"] }), /peeked 1 item/);
    assert.equal(calls[0].locator.selector, "nav a");
    assert.equal(calls[0].method, "dom.hoverByLocator");
    assert.equal(calls[1].method, name === "click" ? "dom.clickByLocator" : "dom.click");
    assert.equal(calls[1].human, true);
    calls.length = 0;
  }
  const trusted = { trusted: true, human: true, humanOptions: { dwellMs: 215, seed: 7 } };
  assert.match(await call("hover", trusted), /trusted hover.*dwell=215ms/);
  const path = JSON.parse(await readFile(helper + ".path", "utf8"));
  assert.ok(path.length > 3);
  assert.equal(path.at(-1).delayMs, 215);
  assert.notEqual(path.at(-1).x, 180);
  assert.equal(path.at(-1).x, path.at(-2).x);
  for (const name of ["hover", "click"]) {
    await writeFile(helper + ".log", "");
    await writeFile(helper + ".other", "");
    const text = await call(name, { trusted: true, human: true, peek: ["a.one"],
      ...(name === "hover" ? { select: true } : {}) });
    assert.match(text, /focus handed back/);
    const log = (await readFile(helper + ".log", "utf8")).trim().split("\n");
    assert.deepEqual(log.filter(x => !["front", "cursor"].includes(x)),
      name === "hover" ? ["move", "move", "click", "restore"] : ["move", "click", "restore"]);
  }
  covered = true;
  await writeFile(helper + ".log", "");
  await writeFile(helper + ".other", "");
  const refused = await client.callTool({ name: "hover", arguments: { tabId: 123, selector: "#save", ...trusted } });
  assert.equal(refused.isError, true);
  assert.match(refused.content[0].text, /painted over/);
  assert.doesNotMatch(await readFile(helper + ".log", "utf8"), /move|click/);
  await writeFile(helper + ".locked", "");
  await writeFile(helper + ".log", "");
  const locked = await client.callTool({ name: "hover", arguments: { tabId: 123, selector: "#save", ...trusted } });
  assert.equal(locked.isError, true);
  assert.match(locked.content[0].text, /locked/);
  assert.equal((await readFile(helper + ".log", "utf8")).trim(), "front");
});
