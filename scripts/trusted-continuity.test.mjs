import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Methods, planMousePath } from "@zen-mcp/shared";
import {
  AgentActivityTracker, ZEN_BUNDLE_ID, readFrontState, trustedClick, trustedHover,
  trustedKey, trustedMoveMouse, trustedScroll, trustedType,
} from "../server/dist/trusted.js";

const cursor = { x: 80, y: 120 };
const front = { bundleId: ZEN_BUNDLE_ID, pid: 42, locked: false, idleSeconds: 0, cursor, cursorScale: 2 };
const sticky = { keepCursor: true, keepFront: true };

test("fresh and reset sessions require full hardware idle", () => {
  const tracker = new AgentActivityTracker();
  for (const idleSeconds of [29, 30, 31]) {
    const result = tracker.assessIdle({ ...front, idleSeconds }, 30);
    assert.equal(result.idle, idleSeconds >= 30);
    assert.equal(result.userReturned, false);
    assert.match(result.reason, /30/);
  }
  tracker.noteAgentAction({ ...sticky, cursor, nowMs: 0 });
  tracker.reset();
  assert.equal(tracker.lastAgentEventAt, null);
  assert.equal(tracker.lastAgentCursor, null);
  assert.equal(tracker.expectZenFront, false);
  assert.equal(tracker.assessIdle(front, 30).idle, false);
});

for (const [reason, now, changes] of [
  ["agent_active", 100, {}],
  ["agent_active", 1499, { cursor: { ...cursor, x: 92 } }],
  ["agent_active", 2000, { idleSeconds: 1.25, bundleId: "" }],
  ["user_switched_app", 100, { bundleId: "com.example.other" }],
  ["cursor_moved", 100, { cursor: { x: 90, y: 130 } }],
  ["new_hid_input", 1500, { idleSeconds: 0.74 }],
]) {
  test(`after agent input at ${now}ms: ${reason}`, () => {
    const tracker = new AgentActivityTracker();
    tracker.noteAgentAction({ ...sticky, nowMs: 0, cursor });
    const idle = reason === "agent_active";
    assert.deepEqual(tracker.assessIdle({ ...front, ...changes }, 30, now), { idle, userReturned: !idle, reason });
  });
}

const daemon = {
  async call(method, params) {
    switch (method) {
      case Methods.PagesList: return { pages: [] };
      case Methods.PagesGet: return {};
      case Methods.DomTrustedPoint: {
        const { x, y } = params.screenPoint ?? { x: 300, y: 240 };
        return { ok: true, screenX: x, screenY: y, clientX: x, clientY: y, devicePixelRatio: 1.25,
          rect: { x: 280, y: 220, width: 40, height: 40 } };
      }
      case Methods.DomEvaluate: return { result: { sx: 0, sy: 0, w: 600, h: 480, dpr: 1.25 } };
      case Methods.DomScroll:
        for (const key of ["keepCursor", "keepFront", "tracker"]) assert.ok(!(key in params));
        return { x: 0, y: 0, targetDelta: { dx: 0, dy: 20 } };
      default: assert.fail(method);
    }
  },
};
const target = { uid: "item" };
const human = { seed: 42 };
const actions = {
  move: opts => trustedMoveMouse(daemon, 1, target, { ...human, ...opts }),
  click: opts => trustedClick(daemon, 1, target, undefined, { human, ...opts }),
  hover: opts => trustedHover(daemon, 1, target, undefined, { human, dwellMs: 0, ...opts }),
  scroll: opts => trustedScroll(daemon, 1, { y: 20, ...opts }),
  type: opts => trustedType(daemon, 1, target, "abc", opts),
  key: opts => trustedKey(daemon, 1, "Enter", [], target, undefined, opts),
};

test("helper cursor and focus flags, path origins and activity recording", async t => {
  const dir = await mkdtemp(join(tmpdir(), "zen-continuity-"));
  const helper = join(dir, "helper");
  const old = process.env.ZEN_MCP_INPUT_HELPER;
  t.after(async () => {
    if (old === undefined) delete process.env.ZEN_MCP_INPUT_HELPER;
    else process.env.ZEN_MCP_INPUT_HELPER = old;
    await rm(dir, { recursive: true, force: true });
  });
  process.env.ZEN_MCP_INPUT_HELPER = helper;
  await writeFile(helper, `#!/usr/bin/env node
const fs = require("node:fs");
const log = process.argv[1] + ".log";
const first = !fs.existsSync(log);
const args = process.argv.slice(2);
fs.appendFileSync(log, JSON.stringify(args) + "\\n");
if (args.includes("--verify")) {
  console.error("verify");
  if (fs.readFileSync(0, "utf8").trim() !== "ok") process.exit(1);
}
if (args[0] === "type") fs.readFileSync(0);
console.log(JSON.stringify(args[0] === "front"
  ? { ...${JSON.stringify(front)}, bundleId: first ? "com.example.other" : "${ZEN_BUNDLE_ID}" }
  : args[0] === "cursor" ? { x: 10, y: 20 }
  : { ok: true, restoredFocus: args[0] === "restore",
      cursor: ["move", "click", "scroll"].includes(args[0]) ? { x: 200, y: 160 } : undefined }));
`, { mode: 0o700 });
  assert.deepEqual(await readFrontState(), { ...front, bundleId: "com.example.other" });
  for (const [name, run] of Object.entries(actions)) {
    for (const flags of [sticky, {}, ...(name === "move" ? [{ keepCursor: true }, { keepFront: true }] : [])]) {
      await t.test(`${name} ${JSON.stringify(flags)}`, async () => {
        await rm(helper + ".log");
        const tracker = new AgentActivityTracker();
        await run({ ...flags, tracker });
        const calls = (await readFile(helper + ".log", "utf8")).trim().split("\n").map(JSON.parse);
        const pointer = calls.find(([cmd]) => ["move", "click", "scroll"].includes(cmd));
        assert.equal(pointer.includes("--keep-cursor"), !!flags.keepCursor);
        assert.equal(calls.some(args => args[0] === "restore" || args.includes("--restore-pid")), !flags.keepFront);
        assert.ok(calls.some(([cmd]) => cmd === (name === "hover" ? "move" : name)));
        assert.ok(tracker.lastAgentEventAt > 0);
        assert.deepEqual(tracker.lastAgentCursor, flags.keepCursor ? { x: 200, y: 160 } : null);
        assert.equal(tracker.expectZenFront, !!flags.keepFront);
        if (!["move", "click", "hover"].includes(name)) return;
        assert.ok(calls.some(([cmd]) => cmd === "cursor"));
        const arg = k => pointer[pointer.indexOf(k) + 1];
        const path = name === "click" ? arg("--path").split(";").map(step => {
          const [x, y, delayMs] = step.split(",").map(Number);
          return { x, y, delayMs };
        }) : JSON.parse(arg("--path-json"));
        const { x, y } = path.at(-1);
        // The helper's cursor reply is already in destination CSS pixels, even with keepCursor.
        const from = { x: 10, y: 20 };
        assert.deepEqual(path, planMousePath(from, { x, y }, human));
      });
    }
  }
});
