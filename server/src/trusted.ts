// Opt-in trusted input (T299): one real OS-level click, for controls that ignore synthetic
// (isTrusted:false) events — Material dropdowns, buttons that open a popup window.
//
// Costs, which is why nothing reaches here without `trusted: true`: the tab and its window are
// brought to the front, the real cursor moves for a moment (and is put back), and the helper
// needs macOS Accessibility. The flow:
//   1. remember the frontmost app (to hand focus back afterwards)
//   2. extension: focus the window, activate the tab, scroll the element in, report its point
//   3. extension again, no scroll: the same element must still be painted at the same point,
//      the tab still active and its window focused
//   4. helper: frontmost app must be Zen and the window under the point Zen's, then click
// Any miss refuses with the reason and clicks nothing.

import { setTimeout as sleep } from "node:timers/promises";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  planHumanScroll, createRng, scrollPlanDurationMs, splitTypingChunks, HUMAN_MAX_CALL_MS, type HumanScrollOptions, type ScrollParams, type ScrollResult, type ScrollStep,
  type GetPageResult,
  type LocatorSpec,
  Methods,
  planTypingSequence, type HumanTypeOptions, type TypingAction,
  planMousePath, pickClickPoint, planClickTiming, planHoverDwell, type HumanHoverOptions,
  type HumanClickOptions, type InteractionResult,
  type MousePathOptions,
  type MoveMouseResult,
  type Point,
  type PageInfo,
  type PagesListResult,
  type TrustedPointResult,
} from "@zen-mcp/shared";
import type { DaemonClient } from "./daemon-client.js";
import { ZenToolError } from "./errors.js";

export const ZEN_BUNDLE_ID = "app.zen-browser.zen";
const HELPER_TIMEOUT_MS = 10_000;
// Two reads of the point a few hundred ms apart may differ by sub-pixel layout; anything
// more means the page moved, and the click would land somewhere else.
const MAX_DRIFT_PX = 2;

export function helperPath(): string {
  return (
    process.env.ZEN_MCP_INPUT_HELPER ??
    fileURLToPath(new URL("../../native/build/zen-mcp-input", import.meta.url))
  );
}

export function runHelper(args: string[], verify?: () => Promise<void>, actions?: TypingAction[]): Promise<Record<string, unknown>> {
  const bin = helperPath();
  if (!existsSync(bin)) {
    throw new ZenToolError(
      "BAD_PERMS",
      `trusted input helper not built (${bin})`,
      "Run native/build.sh in the zen-mcp repo, then grant it Accessibility when macOS asks.",
    );
  }
  return new Promise((resolve, reject) => {
    const timeout = actions ? HELPER_TIMEOUT_MS + actions.reduce((ms, a) => ms + a.delayMs + 5, 0)
      : verify ? 15000 : HELPER_TIMEOUT_MS;
    const child = execFile(bin, args, { timeout }, (err, stdout, stderr) => {
      if (actions && err) {
        reject(new ZenToolError("UPSTREAM", "trusted typing helper failed"));
        return;
      }
      if (err) {
        reject(new ZenToolError("UPSTREAM", `trusted input helper failed: ${stderr || err.message}`));
        return;
      }
      try {
        resolve(JSON.parse(stdout.trim()) as Record<string, unknown>);
      } catch {
        reject(new ZenToolError("UPSTREAM", `trusted input helper printed non-JSON: ${actions ? "[omitted]" : stdout}`));
      }
    });
    if (actions) {
      child.stdin?.on("error", () => reject(new ZenToolError("UPSTREAM", "typing helper closed stdin")));
      child.stdin?.end(JSON.stringify(actions));
    }
    if (verify) {
      let pending = "";
      child.stdin?.on("error", reject);
      child.stderr?.on("data", chunk => {
        pending += chunk;
        if (!pending.split("\n").includes("verify")) return;
        pending = "sent";
        void verify().then(() => child.stdin?.end("ok\n"), error => {
          child.stdin?.end("cancel\n");
          reject(error);
        });
      });
    }
  });
}

export interface FrontState {
  bundleId: string;
  pid: number;
  locked: boolean;
  idleSeconds: number;
  cursor?: Point;
  cursorScale?: number;
}

function cursorPoint(value: unknown): Point | undefined {
  if (!value || typeof value !== "object" || !("x" in value) || !("y" in value)) return;
  const { x, y } = value;
  if (typeof x === "number" && typeof y === "number" && Number.isFinite(x) && Number.isFinite(y))
    return { x, y };
}

export async function readFrontState(): Promise<FrontState> {
  const front = await runHelper(["front"]);
  const { bundleId, pid, idleSeconds, cursorScale } = front;
  const cursor = cursorPoint(front.cursor);
  return {
    bundleId: typeof bundleId === "string" ? bundleId : "",
    pid: typeof pid === "number" && Number.isSafeInteger(pid) && pid > 0 ? pid : 0,
    locked: front.locked === true,
    idleSeconds: typeof idleSeconds === "number" && Number.isFinite(idleSeconds) ? Math.max(0, idleSeconds) : 0,
    ...(cursor && { cursor }),
    ...(typeof cursorScale === "number" && Number.isFinite(cursorScale) && cursorScale > 0 && { cursorScale }),
  };
}

// One tracker per unattended run. Keep the last pointer across keyboard-only actions.
export class AgentActivityTracker {
  lastAgentEventAt: number | null = null;
  lastAgentCursor: Point | null = null;
  expectZenFront = false;

  noteAgentAction({ nowMs = Date.now(), cursor, keepFront, keepCursor }: {
    nowMs?: number; cursor?: Point; keepFront?: boolean; keepCursor?: boolean;
  }) {
    this.lastAgentEventAt = nowMs;
    this.expectZenFront = !!keepFront;
    this.lastAgentCursor = keepCursor ? cursor ?? this.lastAgentCursor : null;
  }

  reset() {
    this.lastAgentEventAt = this.lastAgentCursor = null;
    this.expectZenFront = false;
  }

  assessIdle(front: FrontState, idleThresholdSec: number, nowMs = Date.now()) {
    if (this.lastAgentEventAt === null) {
      const idle = front.idleSeconds >= idleThresholdSec;
      return { idle, userReturned: false,
        reason: `idle ${front.idleSeconds}s ${idle ? ">=" : "<"} ${idleThresholdSec}s` };
    }
    const returned = (reason: string) => ({ idle: false, userReturned: true, reason });
    if (this.expectZenFront && front.bundleId && front.bundleId !== ZEN_BUNDLE_ID)
      return returned("user_switched_app");
    const last = this.lastAgentCursor;
    if (last && front.cursor && Math.hypot(front.cursor.x - last.x, front.cursor.y - last.y) > 12)
      return returned("cursor_moved");
    // Our own CGEventPost also resets HID idle. Allow for helper exit latency.
    const elapsed = Math.max(0, (nowMs - this.lastAgentEventAt) / 1000);
    if (elapsed >= 1.5 && front.idleSeconds < elapsed - 0.75) return returned("new_hid_input");
    return { idle: true, userReturned: false, reason: "agent_active" };
  }
}

export interface TrustedContinuity {
  keepCursor?: boolean;
  keepFront?: boolean;
  tracker?: AgentActivityTracker;
}

function noteAction(opts: TrustedContinuity, fired: Record<string, unknown>) {
  opts.tracker?.noteAgentAction({
    cursor: cursorPoint(fired.cursor), keepFront: opts.keepFront, keepCursor: opts.keepCursor,
  });
}

// Always ask the helper: it converts the cursor with the DESTINATION display's scale, the same
// one it uses for every waypoint. Scaling by the cursor display's own factor (the old keepCursor
// shortcut) made the pointer jump when the two displays' backing scales differ.
async function pathStart(point: Point, dpr: number): Promise<Point> {
  const cursor = cursorPoint(await runHelper(["cursor", "--x", String(point.x), "--y", String(point.y),
    "--dpr", String(dpr)]));
  if (!cursor) throw new ZenToolError("STALE", "Could not determine cursor position on screen");
  return cursor;
}

export type TrustedTarget = { uid: string } | { locator: LocatorSpec };

export interface TrustedClickResult {
  clickPoint?: InteractionResult["clickPoint"];
  matchedTag?: string;
  url: string;
  title: string;
  restoredFocus: boolean;
  /** Tabs or popup windows that appeared during the click (a `window.open`, a `_blank` link). */
  opened: PageInfo[];
}

// Tab ids are dense and increasing, so whatever a click opens gets an id above the highest
// one that existed before it, in any window or Zen workspace. includeHidden is what reaches
// the other workspaces; it costs one id probe pass, acceptable for an opt-in action.
async function highestTabId(daemon: DaemonClient): Promise<number> {
  const r = await daemon.call<PagesListResult>(Methods.PagesList, { includeHidden: true });
  return r.pages.reduce((max, p) => Math.max(max, p.tabId), 0);
}

const OPENED_PROBE = 6;

async function tabsOpenedAfter(daemon: DaemonClient, above: number): Promise<PageInfo[]> {
  const found: PageInfo[] = [];
  for (let id = above + 1; id <= above + OPENED_PROBE; id++) {
    const r = await daemon.call<GetPageResult>(Methods.PagesGet, { tabId: id }).catch(() => null);
    if (r?.page) found.push(r.page);
  }
  return found;
}

/**
 * A locked screen is not a focus problem, and must not read like one: under the lock no app
 * can be brought forward, so every trusted attempt fails as "window not focused" and invites
 * a hunt for a focus bug. Checked from the helper's `front` reply before anything moves.
 */
export function lockedRefusal(front: { locked?: unknown }, action: "click" | "key" | "scroll" = "click"): ZenToolError | null {
  if (front.locked !== true) return null;
  return new ZenToolError(
    "BAD_PERMS",
    `trusted ${action} refused: this Mac's screen is locked, so macOS keeps the lock screen in front of every app and no real ${action} can reach Zen. Nothing was ${action === "click" ? "clicked" : action === "scroll" ? "scrolled" : "pressed"}.`,
    "Synthetic input (the same tool without trusted) still works while locked. For a control that needs a real click, someone has to unlock this Mac, or run the step on the other Mac's Zen if it is awake and unlocked (from the mini: zen-laptop, see ~/.claude/docs/zen-mcp.md). Tab ids differ between the Macs, so open the page there first.",
  );
}

function refusal(where: string, r: TrustedPointResult, action: "click" | "key" | "move" = "click"): ZenToolError {
  const why =
    r.reason === "covered"
      ? `something else is painted over it (${r.coveredBy ?? "?"})`
      : r.reason === "not_visible"
        ? "it matched but nothing visible (0px or off-screen)"
        : r.reason === "not_found"
          ? "no element matched"
          : r.reason === "tab_not_active"
            ? "the tab is not the active one"
            : r.reason === "window_not_focused"
              ? "the browser window is not focused"
              : r.reason === "screen_locked"
                ? "this Mac's screen is locked (unlock it, or use the other Mac's Zen)"
              : r.reason === "ambiguous"
                ? `the uid's selector matches ${r.matches ?? "several"} elements, so the input could land on the wrong one (take a fresh snapshot)`
                : (r.reason ?? "unknown");
  return new ZenToolError(
    r.reason === "not_found" ? "NOT_FOUND" : "STALE",
    `trusted ${action} refused at ${where}: ${why}. Nothing was ${action === "click" ? "clicked" : action === "move" ? "moved" : "pressed"}.`,
  );
}

async function preparePoint(
  daemon: DaemonClient, tabId: number, target: TrustedTarget | Point,
  timeoutMs: number | undefined, action: "click" | "move",
): Promise<TrustedPointResult> {
  // Focus settles asynchronously (a window that just closed, a Zen space switch), so a
  // prepare refused only for focus is retried; every other refusal is final.
  let first: TrustedPointResult = { ok: false };
  for (let attempt = 0; attempt < 4; attempt++) {
    first = await daemon.call<TrustedPointResult>(Methods.DomTrustedPoint, {
      tabId,
      ...target,
      activate: true,
      scroll: attempt === 0,
      ...(typeof timeoutMs === "number" ? { timeoutMs } : {}),
    });
    if (first.ok || (first.reason !== "window_not_focused" && first.reason !== "tab_not_active")) break;
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  if (!first.ok) throw refusal("prepare", first, action);
  await new Promise((resolve) => setTimeout(resolve, 150));
  const check = await daemon.call<TrustedPointResult>(Methods.DomTrustedPoint, {
    tabId,
    ...target,
    activate: false,
    scroll: false,
    timeoutMs: 1_000,
  });
  if (!check.ok) throw refusal("final check", check, action);
  const drift = Math.hypot((check.screenX ?? 0) - (first.screenX ?? 0), (check.screenY ?? 0) - (first.screenY ?? 0));
  if (drift > MAX_DRIFT_PX) {
    throw new ZenToolError("STALE", `trusted ${action} refused: the element moved ${drift.toFixed(1)}px between checks. No input was posted.`);
  }

  return check;
}

export interface TrustedScrollResult extends Pick<ScrollResult,
  "tabId" | "x" | "y" | "atTop" | "atBottom" | "atLeft" | "atRight"> {
  bursts: number;
  pauses: number;
  backtracks: number;
  restoredFocus: boolean;
}

function smoothScroll(dx: number, dy: number): ScrollStep[] {
  if (!dx && !dy) return [];
  // Round cumulative positions so small and diagonal requests keep their totals.
  const ticks = [];
  let x = 0, y = 0;
  for (const fraction of [0.1, 0.35, 0.65, 0.9, 1]) {
    const nx = fraction === 1 ? dx : Math.round(dx * fraction);
    const ny = fraction === 1 ? dy : Math.round(dy * fraction);
    if (nx !== x || ny !== y) ticks.push({ dx: nx - x, dy: ny - y, delayMs: 16 });
    x = nx;
    y = ny;
  }
  return [{ kind: "burst", dx, dy, ticks }];
}

/**
 * The tab's viewport in screen points. Read through dom.trustedPoint, which extension 0.0.31+
 * runs in the isolated world, so the page can't steer where the wheel lands; an older
 * extension falls back to a page-world read.
 */
async function viewportGeometry(daemon: DaemonClient, tabId: number) {
  const p = await daemon.call<TrustedPointResult>(Methods.DomTrustedPoint, { tabId, x: 0, y: 0, activate: false, scroll: false });
  if (p.ok && p.viewportWidth !== undefined && p.viewportHeight !== undefined &&
      p.screenX !== undefined && p.screenY !== undefined && p.devicePixelRatio !== undefined)
    return { sx: p.screenX, sy: p.screenY, w: p.viewportWidth, h: p.viewportHeight, dpr: p.devicePixelRatio };
  const { result } = await daemon.call<{ result?: { sx: number; sy: number; w: number; h: number; dpr: number } }>(
    Methods.DomEvaluate, { tabId, code: "return { sx: window.mozInnerScreenX, sy: window.mozInnerScreenY, w: window.innerWidth, h: window.innerHeight, dpr: window.devicePixelRatio };" });
  return result;
}

export async function trustedScroll(
  daemon: DaemonClient, tabId: number,
  opts: Omit<ScrollParams, "tabId" | "ticks" | "measureOnly"> & TrustedContinuity & {
    human?: boolean; humanOptions?: HumanScrollOptions;
  },
): Promise<TrustedScrollResult> {
  const { human, humanOptions, keepFront, keepCursor, tracker, ...params } = opts;
  const before = await readFrontState();
  const locked = lockedRefusal(before, "scroll");
  if (locked) throw locked;
  const restorePid = !keepFront && before.bundleId !== ZEN_BUNDLE_ID
    ? before.pid : 0;
  let result: TrustedScrollResult | undefined;
  async function checkFocus(activate: boolean) {
    const page = await daemon.call<TrustedPointResult>(Methods.DomTrustedPoint, { tabId, activate, scroll: false });
    if (!page.ok || page.tabActive === false || page.windowFocused === false)
      throw new ZenToolError("STALE", `trusted scroll refused: ${page.reason ?? "tab or window lost focus"}`);
  }
  try {
    await checkFocus(true);
    let r = await daemon.call<ScrollResult>(Methods.DomScroll, { ...params, tabId, measureOnly: true });
    if (!r.targetDelta) throw new ZenToolError("UPSTREAM", "Trusted scrolling requires extension support for measureOnly.");
    const { dx, dy } = r.targetDelta;
    const steps = human ? planHumanScroll(dx, dy, humanOptions).steps : smoothScroll(dx, dy);
    const plannedMs = scrollPlanDurationMs(steps);
    if (plannedMs > HUMAN_MAX_CALL_MS) throw tooLongForOneCall("trusted scroll", plannedMs,
      "Scroll a shorter distance per call, use speed \"fast\", or pass readPauses: false.");
    const rng = createRng(humanOptions?.seed);
    let bursts = 0, pauses = 0, backtracks = 0;
    for (const step of steps) {
      if (step.kind === "pause") {
        await sleep(step.ms);
        pauses++;
        continue;
      }
      // A window can move or lose focus during a reading pause. Never reactivate it.
      const view = await viewportGeometry(daemon, tabId);
      if (!view || ![view.sx, view.sy, view.w, view.h, view.dpr].every(Number.isFinite) ||
          view.w <= 0 || view.h <= 0 || view.dpr <= 0)
        throw new ZenToolError("STALE", "trusted scroll refused: invalid viewport geometry");
      await checkFocus(false);
      const center = () => human ? 0.45 + rng() * 0.1 : 0.5;
      const fired = await runHelper(["scroll", "--x", String(view.sx + view.w * center()),
        "--y", String(view.sy + view.h * center()), "--dpr", String(view.dpr),
        "--ticks-json", JSON.stringify(step.ticks), "--expect-bundle", ZEN_BUNDLE_ID,
        ...(keepCursor ? ["--keep-cursor"] : [])]);
      if (fired.ok !== true) throw new ZenToolError(
        fired.reason === "accessibility_not_granted" || fired.reason === "screen_locked" ? "BAD_PERMS" : "STALE",
        `trusted scroll refused: ${fired.reason}`, typeof fired.hint === "string" ? fired.hint : undefined);
      noteAction({ keepFront, keepCursor, tracker }, fired);
      bursts++;
      if (step.isBacktrack) backtracks++;
      r = await daemon.call<ScrollResult>(Methods.DomScroll, { tabId, measureOnly: true });
      if (!step.isBacktrack && ((step.dy > 0 && r.atBottom) || (step.dy < 0 && r.atTop) ||
          (!dy && ((step.dx > 0 && r.atRight) || (step.dx < 0 && r.atLeft))))) break;
    }
    // Wheel bursts move the window; an element inside a nested scroller may still be out of view.
    if (params.uid || params.locator)
      r = await daemon.call<ScrollResult>(Methods.DomScroll, { tabId, uid: params.uid, locator: params.locator, timeoutMs: params.timeoutMs });
    const { x, y, atTop, atBottom, atLeft, atRight } = r;
    result = { tabId, x, y, atTop, atBottom, atLeft, atRight, bursts, pauses, backtracks, restoredFocus: false };
    return result;
  } finally {
    // Leave a user's intervening switch to another app alone.
    if (restorePid && (await readFrontState().catch(() => null))?.bundleId === ZEN_BUNDLE_ID) {
      const restored = await runHelper(["restore", "--pid", String(restorePid)]).catch(() => null);
      if (result) result.restoredFocus = restored?.restoredFocus === true;
    }
  }
}

export async function trustedMoveMouse(
  daemon: DaemonClient, tabId: number, target: TrustedTarget | Point,
  opts: MousePathOptions & TrustedContinuity & { timeoutMs?: number } = {},
): Promise<MoveMouseResult> {
  const before = await readFrontState();
  if (before.locked) throw new ZenToolError("BAD_PERMS", "trusted move refused: screen locked");
  const restorePid = !opts.keepFront && before.bundleId !== ZEN_BUNDLE_ID ? before.pid : 0;
  try {
    const check = await preparePoint(daemon, tabId, target, opts.timeoutMs, "move");
    const { screenX, screenY, clientX, clientY, devicePixelRatio } = check;
    if (screenX === undefined || screenY === undefined || clientX === undefined ||
        clientY === undefined || !devicePixelRatio) {
      throw new ZenToolError("STALE", "Missing mouse coordinates. Update the Zen extension.");
    }
    const dpr = String(devicePixelRatio);
    const cursor = await pathStart({ x: screenX, y: screenY }, devicePixelRatio);
    const path = planMousePath(cursor, { x: screenX, y: screenY }, opts);
    const fired = await runHelper([
      "move", "--path-json", JSON.stringify(path), "--dpr", dpr, "--expect-bundle", ZEN_BUNDLE_ID,
      ...(opts.keepCursor ? ["--keep-cursor"] : []),
      ...(restorePid ? ["--restore-pid", String(restorePid)] : []),
    ]);
    if (fired.ok !== true) throw new ZenToolError(
      fired.reason === "accessibility_not_granted" ? "BAD_PERMS" : "STALE",
      `trusted move refused: ${fired.reason}`, typeof fired.hint === "string" ? fired.hint : undefined,
    );
    noteAction(opts, fired);
    return {
      tabId, from: { x: cursor.x - screenX + clientX, y: cursor.y - screenY + clientY },
      to: { x: clientX, y: clientY }, matchedTag: check.matchedTag,
      steps: path.length, durationMs: path.reduce((sum, point) => sum + point.delayMs, 0),
    };
  } catch (error) {
    if (restorePid && (await readFrontState().catch(() => null))?.bundleId === ZEN_BUNDLE_ID)
      await runHelper(["restore", "--pid", String(restorePid)]).catch(() => null);
    throw error;
  }
}

async function verifyPoint(
  daemon: DaemonClient, tabId: number, target: TrustedTarget, check: TrustedPointResult,
  point: Point, action: "click" | "move",
) {
  const rect = check.rect;
  if (!rect) throw new ZenToolError("STALE", "Missing target bounds. Update the Zen extension.");
  const hit = await daemon.call<TrustedPointResult>(Methods.DomTrustedPoint, {
    tabId, ...target, screenPoint: point, activate: false, scroll: false, timeoutMs: 0,
  });
  if (!hit.ok) throw refusal("sampled point", hit, action);
  const box = hit.rect;
  if (!box || hit.clientX === undefined || hit.clientY === undefined ||
      hit.devicePixelRatio !== check.devicePixelRatio ||
      Math.abs((hit.screenX ?? Infinity) - point.x) > 0.001 ||
      Math.abs((hit.screenY ?? Infinity) - point.y) > 0.001 ||
      Math.hypot(box.x - rect.x + (box.width - rect.width) / 2,
                 box.y - rect.y + (box.height - rect.height) / 2) > MAX_DRIFT_PX)
    throw new ZenToolError("STALE", `Trusted ${action} refused: target moved or sampled point was not verified.`);
  return { x: hit.clientX, y: hit.clientY,
    relX: (point.x - box.x) / box.width, relY: (point.y - box.y) / box.height };
}

// A peek sequence owns focus once, including when a later preparation refuses.
export async function withTrustedFocus<T extends { restoredFocus: boolean }>(
  run: () => Promise<T>, tracker?: AgentActivityTracker,
): Promise<T> {
  const before = await readFrontState();
  if (before.locked) throw new ZenToolError("BAD_PERMS", "trusted input refused: screen locked");
  const pid = before.bundleId !== ZEN_BUNDLE_ID ? before.pid : 0;
  let result: T | undefined;
  try {
    result = await run();
    return result;
  } finally {
    if (tracker) tracker.expectZenFront = false;
    if (pid && (await readFrontState().catch(() => null))?.bundleId === ZEN_BUNDLE_ID) {
      const restored = await runHelper(["restore", "--pid", String(pid)]).catch(() => null);
      if (result) result.restoredFocus = restored?.restoredFocus === true;
    }
  }
}

export async function trustedHover(
  daemon: DaemonClient, tabId: number, target: TrustedTarget, timeoutMs?: number,
  opts: TrustedContinuity & { human?: boolean | HumanHoverOptions; select?: boolean; dwellMs?: number } = {},
): Promise<TrustedClickResult & Pick<InteractionResult, "hoverPoint" | "dwellMs" | "selected">> {
  if (!opts.keepFront) return withTrustedFocus(() =>
    trustedHover(daemon, tabId, target, timeoutMs, { ...opts, keepFront: true }), opts.tracker);
  const before = await readFrontState();
  if (before.locked)
    throw new ZenToolError("BAD_PERMS", "trusted hover refused: screen locked");
  const check = await preparePoint(daemon, tabId, target, timeoutMs, "move");
  const { rect, screenX, screenY, devicePixelRatio } = check;
  if (screenX === undefined || screenY === undefined || !devicePixelRatio)
    throw new ZenToolError("STALE", "Missing mouse coordinates. Update the Zen extension.");
  const options = typeof opts.human === "object" ? opts.human : {};
  const dwellMs = planHoverDwell({ seed: options.seed, dwellMs: opts.dwellMs ?? options.dwellMs });
  let point = { x: screenX, y: screenY };
  let hoverPoint: InteractionResult["hoverPoint"];
  const dpr = String(devicePixelRatio);
  if (opts.human) {
    if (!rect || !(rect.width > 0 && rect.height > 0))
      throw new ZenToolError("STALE", "Missing target bounds. Update the Zen extension.");
    point = pickClickPoint(rect, options);
    hoverPoint = await verifyPoint(daemon, tabId, target, check, point, "move");
  }
  let path = [{ ...point, delayMs: 0 }];
  if (opts.human && options.move !== false) {
    const cursor = await pathStart(point, devicePixelRatio);
    path = planMousePath(cursor, point, options);
  }
  // The helper waits before each waypoint including the final dwell.
  if (dwellMs) path.push({ ...point, delayMs: dwellMs });
  const fired = await runHelper(["move", "--path-json", JSON.stringify(path), "--dpr", dpr,
    "--expect-bundle", ZEN_BUNDLE_ID, ...(opts.keepCursor ? ["--keep-cursor"] : [])]);
  if (fired.ok !== true) throw new ZenToolError(
    fired.reason === "accessibility_not_granted" ? "BAD_PERMS" : "STALE",
    `trusted hover refused: ${fired.reason}`, typeof fired.hint === "string" ? fired.hint : undefined,
  );
  noteAction(opts, fired);
  if (opts.select) {
    const clicked = await trustedClick(daemon, tabId, target, timeoutMs, {
      keepFront: true, keepCursor: opts.keepCursor, tracker: opts.tracker, hoverScreenPoint: point,
      human: { move: false, preDwellMs: 0, holdMs: options.holdMs, seed: options.seed },
    });
    return { ...clicked, hoverPoint, dwellMs, selected: true };
  }
  return { hoverPoint, dwellMs, matchedTag: check.matchedTag, url: check.url ?? "",
    title: check.title ?? "", restoredFocus: false, opened: [] };
}

export async function trustedClick(
  daemon: DaemonClient,
  tabId: number,
  target: TrustedTarget,
  timeoutMs?: number,
  opts: TrustedContinuity & { human?: boolean | HumanClickOptions; hoverScreenPoint?: Point } = {},
): Promise<TrustedClickResult> {
  const before = await readFrontState();
  const locked = lockedRefusal(before, "click");
  if (locked) throw locked;
  const highestBefore = await highestTabId(daemon);
  // keepFront: a multi-step sequence (use_saved_login) needs Zen to stay in front after the
  // click, since the browser's popups close when it loses focus; the caller hands focus back.
  const restorePid = opts.keepFront || before.bundleId === ZEN_BUNDLE_ID ? 0 : before.pid;

  const check = await preparePoint(daemon, tabId, target, timeoutMs, "click");
  let { screenX, screenY } = check;
  let clickPoint: TrustedClickResult["clickPoint"];
  let verify: (() => Promise<void>) | undefined;
  const extra: string[] = [];
  if (opts.human) {
    const options = opts.human === true ? {} : opts.human;
    const { rect } = check;
    if (!rect || !check.devicePixelRatio || !(rect.width > 0 && rect.height > 0))
      throw new ZenToolError("STALE", "Missing target bounds. Update the Zen extension.");
    const point = opts.hoverScreenPoint ?? pickClickPoint(rect, options);
    screenX = point.x;
    screenY = point.y;
    verify = async () => {
      clickPoint = await verifyPoint(daemon, tabId, target, check, point, "click");
    };
    if (options.move !== false) {
      const cursor = await pathStart(point, check.devicePixelRatio);
      const path = planMousePath(cursor, point, options);
      extra.push("--path", path.map(p => [p.x, p.y, p.delayMs].join(",")).join(";"));
    }
    const timing = planClickTiming(options);
    extra.push("--hold-ms", String(timing.holdMs), "--dwell-ms", String(timing.preDwellMs), "--verify", "1");
    await verify();
  }
  const fired = await runHelper([
    "click", ...extra, ...(opts.keepCursor ? ["--keep-cursor"] : []),
    "--x", String(screenX),
    "--y", String(screenY),
    "--dpr", String(check.devicePixelRatio ?? 1),
    "--expect-bundle", ZEN_BUNDLE_ID,
    ...(restorePid ? ["--restore-pid", String(restorePid)] : []),
  ], verify);
  if (fired.ok !== true) {
    const reason = String(fired.reason ?? "unknown");
    const hint = typeof fired.hint === "string" ? fired.hint : undefined;
    const detail = fired.coveredBy ? ` (${String(fired.coveredBy)})` : fired.frontmost ? ` (frontmost: ${String(fired.frontmost)})` : "";
    throw new ZenToolError(
      reason === "accessibility_not_granted" ? "BAD_PERMS" : "STALE",
      `trusted click refused by the helper: ${reason}${detail}. Nothing was clicked.`,
      hint,
    );
  }
  noteAction(opts, fired);
  await new Promise((resolve) => setTimeout(resolve, 600));
  return {
    ...(clickPoint ? { clickPoint } : {}),
    ...(check.matchedTag ? { matchedTag: check.matchedTag } : {}),
    url: check.url ?? "",
    title: check.title ?? "",
    restoredFocus: fired.restoredFocus === true,
    opened: await tabsOpenedAfter(daemon, highestBefore),
  };
}

export interface TrustedKeyResult {
  url: string;
  title: string;
  restoredFocus: boolean;
}

/**
 * One real key press (or combo) into the tab. With a target, a trusted click on it first,
 * which is how a person focuses a field; without one, the tab is only brought to the front
 * and the key goes to whatever already has focus there. Refused combos: Cmd+Q, Cmd+Opt+Esc.
 */
export async function trustedKey(
  daemon: DaemonClient,
  tabId: number,
  key: string,
  mods: string[],
  target?: TrustedTarget,
  timeoutMs?: number,
  opts: TrustedContinuity = {},
): Promise<TrustedKeyResult> {
  const before = await readFrontState();
  const locked = lockedRefusal(before, "key");
  if (locked) throw locked;
  const restorePid = opts.keepFront || before.bundleId === ZEN_BUNDLE_ID ? 0 : before.pid;
  let page: TrustedPointResult = { ok: false };
  if (target) {
    await trustedClick(daemon, tabId, target, timeoutMs, opts);
  }
  for (let attempt = 0; attempt < 4; attempt++) {
    page = await daemon.call<TrustedPointResult>(Methods.DomTrustedPoint, {
      tabId,
      activate: true,
      scroll: false,
    });
    if (page.ok) break;
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  if (!page.ok) throw refusal("prepare", page, "key");
  const fired = await runHelper([
    "key",
    "--key", key,
    ...(mods.length ? ["--mods", mods.join(",")] : []),
    "--expect-bundle", ZEN_BUNDLE_ID,
    ...(restorePid ? ["--restore-pid", String(restorePid)] : []),
  ]);
  if (fired.ok !== true) {
    const reason = String(fired.reason ?? "unknown");
    throw new ZenToolError(
      reason === "accessibility_not_granted" ? "BAD_PERMS" : reason === "wrong_frontmost_app" ? "STALE" : "BAD_INPUT",
      `trusted key refused by the helper: ${reason}${fired.frontmost ? ` (frontmost: ${String(fired.frontmost)})` : ""}. Nothing was pressed.`,
      typeof fired.hint === "string" ? fired.hint : undefined,
    );
  }
  noteAction(opts, fired);
  await new Promise((resolve) => setTimeout(resolve, 200));
  return { url: page.url ?? "", title: page.title ?? "", restoredFocus: fired.restoredFocus === true };
}

/** XPath string literal for arbitrary text (XPath 1.0 has no escapes). */
export function xpathLiteral(s: string): string {
  if (!s.includes("'")) return `'${s}'`;
  if (!s.includes('"')) return `"${s}"`;
  return `concat(${s.split("'").map((part) => `'${part}'`).join(`, "'", `)})`;
}

const TYPE_CHUNK_MS = 1500;

export function tooLongForOneCall(what: string, plannedMs: number, hint: string): ZenToolError {
  return new ZenToolError("BAD_INPUT",
    `${what} refused: it is planned to take ${Math.round(plannedMs / 1000)} s, over the ${HUMAN_MAX_CALL_MS / 1000} s limit for one call. Nothing was sent.`, hint);
}

export async function trustedType(
  daemon: DaemonClient, tabId: number, target: TrustedTarget, text: string,
  opts: TrustedContinuity & { human?: boolean | HumanTypeOptions; delayMs?: number; clearFirst?: boolean; timeoutMs?: number } = {},
) {
  const options = typeof opts.human === "object" ? opts.human : {};
  const chars = Array.from(text);
  const plan = opts.human ? planTypingSequence(text, options) : {
    actions: chars.map(ch => ({ kind: "char" as const, ch, delayMs: opts.delayMs ?? 0 })), typos: 0,
  };
  const plannedMs = plan.actions.reduce((ms, a) => ms + a.delayMs, 0);
  if (plannedMs > HUMAN_MAX_CALL_MS) throw tooLongForOneCall("trusted typing", plannedMs,
    "Split the text across several calls, raise wpm, or lower delayMs.");
  // Re-check focus between chunks: a user switching tabs mid-typing must not receive the rest.
  const chunks = splitTypingChunks(plan.actions, plan.actions.reduce((ms, a) => Math.max(ms, a.delayMs), TYPE_CHUNK_MS));
  if (!chunks.length) chunks.push([]); // still clear an emptied field
  const type = async () => {
    const click = await trustedClick(daemon, tabId, target, opts.timeoutMs, {
      keepFront: true, keepCursor: opts.keepCursor, tracker: opts.tracker, human: opts.human ? { seed: options.seed } : false,
    });
    if (click.opened.length) throw new ZenToolError("STALE", "Typing refused because the click opened a tab.");
    const check = await daemon.call<TrustedPointResult>(Methods.DomTrustedPoint,
      { tabId, ...target, requireEditableFocus: true, activate: false, scroll: false, timeoutMs: 1000 });
    if (!check.ok) throw refusal("before typing", check, "key");
    const started = Date.now();
    let sentChars = 0, sentKeys = 0;
    const progress = () => `${sentChars} of ${chars.length} characters (${sentKeys} of ${plan.actions.length} keystrokes) were typed before it stopped`;
    for (const [i, chunk] of chunks.entries()) {
      if (i > 0) {
        const again = await daemon.call<TrustedPointResult>(Methods.DomTrustedPoint,
          { tabId, ...target, requireEditableFocus: true, activate: false, scroll: false, timeoutMs: 1000 });
        if (!again.ok || again.tabActive === false || again.windowFocused === false)
          throw new ZenToolError("STALE",
            `Trusted typing stopped: focus left the field (${again.reason ?? "tab or window lost focus"}). ${progress()}.`,
            "Check the field's contents before retrying, so the text isn't typed twice.");
      }
      const fired = await runHelper(["type", "--actions-json", "-", "--expect-bundle", ZEN_BUNDLE_ID,
        ...(opts.clearFirst && i === 0 ? ["--clear-first", "1"] : [])], undefined, chunk);
      if (fired.ok !== true) throw new ZenToolError("STALE",
        `Trusted typing interrupted. ${progress()}.`, "Check focus and field contents before retrying.");
      noteAction(opts, fired);
      sentKeys += chunk.length;
      for (const a of chunk) sentChars += a.kind === "char" ? 1 : -1;
    }
    return { ...click, typing: { chars: chars.length, keystrokes: plan.actions.length,
      typos: plan.typos, durationMs: Date.now() - started } };
  };
  return opts.keepFront ? type() : withTrustedFocus(type, opts.tracker);
}
