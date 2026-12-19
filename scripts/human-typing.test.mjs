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
import { applyTypingActions, planTypingSequence, QWERTY_NEIGHBORS, splitTypingChunks } from "@zen-mcp/shared";

test("typing round-trips across seeds, including delayed corrections and Unicode", () => {
  let typos = 0, doubles = 0;
  for (let seed = 0; seed < 150; seed++) {
    for (const text of ["", "a", "Z", "1234567890", "Quick, BROWN fox!\n", "e\u0301文👩🏽‍💻 🌍a🤖", "Ab9 ".repeat(40)]) {
      const { actions, totalDelayMs, typos: count } = planTypingSequence(text, { seed, typoRate: 0.25 });
      assert.equal(applyTypingActions(actions, "🌏"), "🌏" + text);
      assert.equal(totalDelayMs, actions.reduce((sum, a) => sum + a.delayMs, 0));
      assert.equal(count, actions.filter(a => a.isTypo).length);
      const chars = Array.from(text);
      let index = 0;
      for (const [i, a] of actions.entries()) {
        if (a.isTypo) {
          const intended = chars[index];
          assert.ok(QWERTY_NEIGHBORS[intended.toLowerCase()].includes(a.ch.toLowerCase()));
          assert.equal(a.ch, /[A-Z]/.test(intended) ? a.ch.toUpperCase() : a.ch.toLowerCase());
          const extra = actions[i + 1].kind === "char";
          if (extra) {
            assert.equal(actions[i + 1].ch, chars[index + 1]);
            assert.equal(actions[i + 2].kind, "backspace");
            doubles++;
          }
          assert.equal(actions[i + (extra ? 3 : 1)].kind, "backspace");
          assert.equal(actions[i + (extra ? 4 : 2)].ch, intended);
          typos++;
        }
        index += a.kind === "char" ? 1 : -1;
      }
    }
  }
  assert.ok(typos > doubles && doubles > 0);
});

test("seeded cadence, no-error mode and bounded replay", () => {
  const text = "This is a test. ".repeat(100);
  const opts = { seed: 17, typoRate: 0 };
  const plan = planTypingSequence(text, opts);
  assert.deepEqual(planTypingSequence(text, opts), plan);
  assert.equal(plan.typos, 0);
  assert.ok(plan.actions.every(a => a.kind === "char" && a.delayMs > 0));
  assert.ok(new Set(plan.actions.map(a => a.delayMs)).size > 100);
  assert.ok(Math.abs(plan.totalDelayMs / text.length - 195) < 40);
  assert.ok(planTypingSequence(text, { ...opts, wpm: 100 }).totalDelayMs < plan.totalDelayMs);
  const { actions } = planTypingSequence(text, { seed: 3 });
  const chunks = splitTypingChunks(actions);
  assert.deepEqual(chunks.flat(), actions);
  assert.ok(chunks.length > 1 && chunks.every(c => c.reduce((ms, a) => ms + a.delayMs, 0) <= 8000));
  assert.equal(chunks.reduce((value, c) => applyTypingActions(c, value), ""), text);
});

test("injected typing uses the native setter, corrects Unicode and only finalizes once", async () => {
  const events = [];
  class Event { constructor(type, init) { Object.assign(this, init, { type }); } }
  class HTMLInputElement {
    tagName = "INPUT";
    isConnected = true;
    get value() { return this.current; }
    set value(v) { this.current = v; }
    focus() {}
    scrollIntoView() {}
    getBoundingClientRect() { return { left: 5, top: 5, right: 40, bottom: 20 }; }
    dispatchEvent(e) { events.push(e); return true; }
  }
  const el = new HTMLInputElement();
  el.value = "old";
  Object.defineProperty(el, "value", { get: () => el.current, set() { assert.fail(); } });
  const window = {}, document = { querySelectorAll: () => [el] };
  runInNewContext(await readFile("extension/dist/human/inject.js", "utf8"), {
    window, document, innerWidth: 100, innerHeight: 100, performance, setTimeout,
    HTMLElement: HTMLInputElement, HTMLInputElement, HTMLTextAreaElement: class {},
    getComputedStyle: () => ({}), Event, KeyboardEvent: Event, InputEvent: Event,
  });
  const type = window.__zenExtMcpHuman.humanType;
  await type({ selector: "#field", clearFirst: true, finalize: false,
    actions: [{ kind: "char", ch: "😀", delayMs: 0 }] });
  assert.equal(el.value, "😀");
  assert.ok(!events.some(e => e.type === "change"));
  await type({ selector: "#field", actions: [{ kind: "backspace", delayMs: 0 }, { kind: "char", ch: "A", delayMs: 0 }] });
  assert.equal(el.value, "A");
  assert.equal(events.filter(e => e.type === "change").length, 1);
  assert.equal(events.find(e => e.key === "Backspace").code, "Backspace");
  assert.deepEqual(events.slice(-8).map(e => e.type),
    ["keydown", "input", "keyup", "keydown", "keypress", "input", "keyup", "change"]);
  document.querySelectorAll = () => [el, el];
  await assert.rejects(type({ selector: "#field", text: "" }), /ambiguous/);
});

test("typing routes synthetic and trusted input over MCP and the daemon", { timeout: 20000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), "zen-typing-"));
  const tokenFile = join(dir, "auth.token");
  const port = "18869";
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
  for (let attempt = 0; ; attempt++) {
    ws = new WebSocket(`ws://127.0.0.1:${port}`);
    try {
      await once(ws, "open");
      break;
    } catch (error) {
      if (attempt >= 30 || error.code !== "ECONNREFUSED") throw error;
      await sleep(100);
    }
  }
  ws.send(JSON.stringify({ type: "hello", protocolVersion: 1, role: "extension", token: token.trim() }));
  assert.equal(JSON.parse((await once(ws, "message"))[0]).type, "welcome");
  const calls = [];
  let focused = true;
  const rect = { x: 130, y: 240, width: 100, height: 40 };
  const page = { tabId: 123, index: 0, url: "https://example.com/", title: "Example", active: true };

  ws.on("message", data => {
    const { type, method, params, id } = JSON.parse(data);
    if (type !== "request") return;
    let result = method === "pages.get" && params.tabId !== page.tabId ? {} : { page, pages: [page] };
    if (method === "dom.trustedPoint") {
      const { x, y } = params.screenPoint ?? { x: 180, y: 260 };
      result = params.requireEditableFocus && !focused ? { ok: false, reason: "field_not_focused" } : { ok: true, rect, screenX: x, screenY: y, clientX: x - 100, clientY: y - 200, devicePixelRatio: 2 };

    }
    if (method === "dom.typeByLocator") {
      calls.push(params);
      result = { tabId: 123, feedback: page, typing: { keystrokes: params.actions?.length } };
    }
    ws.send(JSON.stringify({ type: "response", id, result }));
  });
  const helper = join(dir, "helper");
  await writeFile(helper, `#!/bin/sh
case "$1" in
  front)
    if [ -f "$0.front" ]; then echo '{"pid":123,"bundleId":"app.zen-browser.zen","locked":false}'
    else echo '{"pid":456,"bundleId":"example.app","locked":false}'; fi ;;
  restore) echo "$@" > "$0.restore"; echo '{"ok":true,"restoredFocus":true}' ;;
  cursor) echo '{"ok":true,"x":105,"y":215}' ;;
  click)
    touch "$0.front"
    case "$*" in *--verify*)
      echo verify >&2
      read response
      if [ "$response" != ok ]; then echo '{"ok":false}'; exit 0; fi ;;
    esac
    echo '{"ok":true}' ;;
  type)
    cat >> "$0.actions"; echo >> "$0.actions"
    echo "$@" >> "$0.type"
    echo '{"ok":true}' ;;
  *) exit 2 ;;
esac
`, { mode: 0o700 });
  client = new Client({ name: "typing-test", version: "1" });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: ["server/dist/index.js", ...args],
    env: { ZEN_MCP_NAV_MEMORY: "0", ZEN_MCP_INPUT_HELPER: helper },
  }));
  const call = args => client.callTool({ name: "type", arguments: { tabId: 123, selector: "#field", ...args } });
  for (const flags of [{}, { human: false, trusted: false }]) {
    const result = await call({ text: "test", delayMs: 3, ...flags });
    assert.match(result.content[0].text, /^typed 4 chars into #field/);
    assert.deepEqual(calls.pop(), { tabId: 123, locator: { kind: "css", selector: "#field" }, text: "test", delayMs: 3 });
  }
  const humanOptions = { seed: 5, typoRate: 0.25, clickFirst: true };
  assert.ok(splitTypingChunks(planTypingSequence("longer text 🦊 ".repeat(12), humanOptions).actions).length > 1);
  for (const text of ["", "short", "longer text 🦊 ".repeat(12)]) {
    const result = await call({ text, human: true, humanOptions, clearFirst: true });
    const plan = planTypingSequence(text, humanOptions);
    assert.match(result.content[0].text, new RegExp(plan.actions.length + " keystrokes, " + plan.typos + " typos corrected"));
    assert.deepEqual(calls.flatMap(c => c.actions), plan.actions);
    assert.equal(calls.length, Math.max(1, splitTypingChunks(plan.actions).length));
    for (const [i, c] of calls.entries()) {
      assert.equal(c.clickFirst, i === 0);
      assert.equal(c.clearFirst, i === 0);
      assert.equal(c.finalize, i === calls.length - 1);
    }
    calls.length = 0;
  }
  const tooLong = await call({ text: "longer text 🦊 ".repeat(25), human: true, humanOptions });
  assert.match(tooLong.content[0].text, /BAD_INPUT.*over the 60 s limit.*Nothing was sent/);
  assert.equal(calls.length, 0);
  // The helper appends one line per trusted "type" call; trusted typing is sent in ~1.5 s chunks.
  const typed = async () => ({
    args: (await readFile(helper + ".type", "utf8")).trim().split("\n"),
    actions: (await readFile(helper + ".actions", "utf8")).trim().split("\n").flatMap(l => JSON.parse(l)),
  });
  const clearTyped = () => Promise.all([".type", ".actions"].map(x => rm(helper + x, { force: true })));
  const text = "Keyboard test!";
  const result = await call({ text, trusted: true, human: true, humanOptions, clearFirst: true });
  assert.match(result.content[0].text, /trusted typed/);
  const human = await typed();
  assert.ok(human.args.length > 1);
  assert.deepEqual(human.args.map(a => /--actions-json - .*--clear-first 1/.test(a)), human.args.map((_, i) => i === 0));
  assert.deepEqual(human.actions, planTypingSequence(text, humanOptions).actions);
  assert.equal((await readFile(helper + ".restore", "utf8")).trim(), "restore --pid 456");
  await clearTyped();
  const fixed = await call({ text: "a🌍", trusted: true, delayMs: 17 });
  assert.match(fixed.content[0].text, /2 keystrokes, 0 typos/);
  const fixedActions = Array.from("a🌍", ch => ({ kind: "char", ch, delayMs: 17 }));
  assert.deepEqual((await typed()).actions, fixedActions);
  focused = false;
  const refused = await call({ text: "stop", trusted: true });
  assert.equal(refused.isError, true);
  assert.deepEqual((await typed()).actions, fixedActions);
  assert.equal(calls.length, 0);
});
