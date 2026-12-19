// Pins the two limits on human-mode input: trusted typing re-checks focus between chunks and
// stops when it is lost, and a call planned past HUMAN_MAX_CALL_MS is refused before any input.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { HUMAN_MAX_CALL_MS, Methods, planHumanScroll, scrollPlanDurationMs } from "@zen-mcp/shared";
import { ZEN_BUNDLE_ID, trustedScroll, trustedType } from "../server/dist/trusted.js";

const front = { bundleId: ZEN_BUNDLE_ID, pid: 42, locked: false, idleSeconds: 0, cursor: { x: 80, y: 120 }, cursorScale: 2 };

test("scrollPlanDurationMs adds pauses and every tick delay", () => {
  assert.equal(scrollPlanDurationMs([]), 0);
  assert.equal(scrollPlanDurationMs([
    { kind: "burst", dx: 0, dy: 30, ticks: [{ dx: 0, dy: 10, delayMs: 16 }, { dx: 0, dy: 20, delayMs: 20 }] },
    { kind: "pause", ms: 700 },
  ]), 736);
});

function stubDaemon({ focusLostAt = Infinity, delta = { dx: 0, dy: 20 } } = {}) {
  let focusChecks = 0;
  return {
    get focusChecks() { return focusChecks; },
    async call(method, params) {
      switch (method) {
        case Methods.PagesList: return { pages: [] };
        case Methods.PagesGet: return {};
        case Methods.DomTrustedPoint: {
          if (params.requireEditableFocus && ++focusChecks >= focusLostAt)
            return { ok: false, reason: "field_not_focused", tabActive: false };
          return { ok: true, screenX: 300, screenY: 240, clientX: 300, clientY: 240, devicePixelRatio: 1,
            rect: { x: 280, y: 220, width: 40, height: 40 } };
        }
        case Methods.DomEvaluate: return { result: { sx: 0, sy: 0, w: 600, h: 480, dpr: 1 } };
        case Methods.DomScroll: return { x: 0, y: 0, targetDelta: delta };
        default: assert.fail(method);
      }
    },
  };
}

test("trusted input limits", async t => {
  const dir = await mkdtemp(join(tmpdir(), "zen-limits-"));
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
const args = process.argv.slice(2);
const input = args[0] === "type" ? fs.readFileSync(0, "utf8") : "";
fs.appendFileSync(process.argv[1] + ".log", JSON.stringify({ args, input }) + "\\n");
console.log(JSON.stringify(args[0] === "front" ? ${JSON.stringify(front)} : args[0] === "cursor" ? { x: 10, y: 20 } : { ok: true }));
`, { mode: 0o700 });
  const calls = async () => (await readFile(helper + ".log", "utf8").catch(() => "")).trim().split("\n").filter(Boolean).map(JSON.parse);
  const reset = () => rm(helper + ".log", { force: true });
  const opts = { keepFront: true, keepCursor: true, delayMs: 100, clearFirst: true };

  await t.test("typing is sent in chunks, clearing only before the first", async () => {
    await reset();
    const r = await trustedType(stubDaemon(), 1, { uid: "f" }, "x".repeat(40), opts);
    const types = (await calls()).filter(c => c.args[0] === "type");
    assert.equal(types.length, 3);
    assert.deepEqual(types.map(c => c.args.includes("--clear-first")), [true, false, false]);
    assert.equal(types.map(c => JSON.parse(c.input).length).reduce((a, b) => a + b), 40);
    assert.equal(r.typing.keystrokes, 40);
  });

  await t.test("losing focus mid-typing stops before the next chunk and says how far it got", async () => {
    await reset();
    // Check 1 is the pre-typing check; check 2 precedes the second chunk.
    const daemon = stubDaemon({ focusLostAt: 2 });
    await assert.rejects(trustedType(daemon, 1, { uid: "f" }, "x".repeat(40), opts),
      e => e.code === "STALE" && /focus left the field/.test(e.message) && /15 of 40 characters/.test(e.message));
    assert.equal((await calls()).filter(c => c.args[0] === "type").length, 1);
  });

  await t.test("empty text still clears the field", async () => {
    await reset();
    await trustedType(stubDaemon(), 1, { uid: "f" }, "", opts);
    const types = (await calls()).filter(c => c.args[0] === "type");
    assert.equal(types.length, 1);
    assert.ok(types[0].args.includes("--clear-first"));
  });

  await t.test("typing planned past the cap is refused before any input", async () => {
    await reset();
    const delayMs = Math.ceil(HUMAN_MAX_CALL_MS / 40) + 10;
    await assert.rejects(trustedType(stubDaemon(), 1, { uid: "f" }, "x".repeat(40), { ...opts, delayMs }),
      e => e.code === "BAD_INPUT" && /Nothing was sent/.test(e.message));
    assert.deepEqual(await calls(), []);
  });

  await t.test("a trusted scroll planned past the cap is refused before any wheel event", async () => {
    await reset();
    const delta = { dx: 0, dy: 60000 };
    const humanOptions = { seed: 1, speed: "slow", pauseMinMs: 10000, pauseMaxMs: 10000 };
    assert.ok(scrollPlanDurationMs(planHumanScroll(delta.dx, delta.dy, humanOptions).steps) > HUMAN_MAX_CALL_MS);
    await assert.rejects(trustedScroll(stubDaemon({ delta }), 1, { y: 60000, human: true, humanOptions, keepFront: true, keepCursor: true }),
      e => e.code === "BAD_INPUT");
    assert.ok(!(await calls()).some(c => c.args[0] === "scroll"));
  });
});
