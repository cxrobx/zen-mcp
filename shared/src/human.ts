export interface Point { x: number; y: number }
export interface Rect extends Point { width: number; height: number }
export interface MouseWaypoint extends Point { /** Wait before moving. */ delayMs: number }
export interface MousePathOptions {
  durationMs?: number;
  steps?: number;
  /** Control point displacement as a fraction of travel distance. */
  curvature?: number;
  /** Standard deviation in CSS pixels. */
  jitter?: number;
  overshoot?: boolean;
  seed?: number;
}

export function createRng(seed?: number): () => number {
  if (seed === undefined) return Math.random;
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), state | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function gaussianRandom(rng: () => number, mean = 0, stdDev = 1): number {
  return mean + stdDev * Math.sqrt(-2 * Math.log(1 - rng())) * Math.cos(2 * Math.PI * rng());
}

export function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

export function planMousePath(from: Point, to: Point, opts: MousePathOptions = {}): MouseWaypoint[] {
  const rng = createRng(opts.seed);
  const dx = to.x - from.x, dy = to.y - from.y;
  const distance = Math.hypot(dx, dy);
  if (!distance) return [{ x: to.x, y: to.y, delayMs: Math.max(0, opts.durationMs ?? 0) }];
  const duration = Math.max(0, opts.durationMs ?? Math.round(clamp(
    140 + 95 * Math.log2(1 + distance / 32) + gaussianRandom(rng, 0, 18), 150, 750,
  )));
  const steps = clamp(Math.round(opts.steps ?? Math.max(8, duration / 12)), 1, 512);
  const hook = distance > 120 && opts.overshoot !== false && steps >= 5 ? Math.ceil(steps * 0.16) : 0;
  const extra = hook ? Math.min(12, distance * (0.015 + rng() * 0.025)) : 0;
  const bow = distance * (opts.curvature ?? 0.13) * (rng() < 0.5 ? -1 : 1);
  const a = bow * (0.6 + rng() * 0.8), b = bow * (0.6 + rng() * 0.8);
  const jitter = Math.min(distance / 40, opts.jitter ?? 0.45);
  const path: MouseWaypoint[] = [];
  let elapsed = 0;
  for (let i = 1; i <= steps; i++) {
    const time = i === steps ? duration : Math.floor(duration * i / steps);
    const delayMs = time - elapsed;
    elapsed = time;
    if (i === steps) {
      path.push({ x: to.x, y: to.y, delayMs });
      break;
    }
    // Smoothstep is the cubic Bezier with controls 0 and 1. Sample it at
    // uniform times, then evaluate the spatial cubic in travel coordinates.
    const correcting = i > steps - hook;
    const t = correcting ? (i - steps + hook) / hook : i / (steps - hook);
    const u = t * t * (3 - 2 * t);
    const along = correcting ? distance + extra * (1 - u) : (distance + extra) * u;
    const across = 3 * u * (1 - u) * (
      (correcting ? -extra * 0.25 : (1 - u) * a + u * b) + gaussianRandom(rng, 0, jitter)
    );
    path.push({
      x: from.x + (along * dx - across * dy) / distance,
      y: from.y + (along * dy + across * dx) / distance,
      delayMs,
    });
  }
  return path;
}

export interface HumanClickOptions extends Pick<MousePathOptions, "durationMs" | "overshoot" | "seed"> {
  spread?: number;
  margin?: number;
  preDwellMs?: number;
  holdMs?: number;
  move?: boolean;
}

type SamplingOptions = { seed?: number; rng?: () => number };

export function pickClickPoint(rect: Rect, opts: SamplingOptions & Pick<HumanClickOptions, "spread" | "margin"> = {}): Point {
  const rng = opts.rng ?? createRng(opts.seed);
  const margin = clamp(opts.margin ?? 0.15, 0, 0.5);
  const sigma = (1 - 2 * margin) * (opts.spread ?? 0.22);
  function fraction() {
    // Rejection sampling avoids a pile-up at the edges. Bound retries for custom RNGs.
    for (let i = 0; i < 32; i++) {
      const value = gaussianRandom(rng, 0.5, sigma);
      if (value > margin && value < 1 - margin) return value;
    }
    return 0.5;
  }
  return { x: rect.x + rect.width * fraction(), y: rect.y + rect.height * fraction() };
}

export function planClickTiming(opts: SamplingOptions & Pick<HumanClickOptions, "preDwellMs" | "holdMs"> = {}) {
  const rng = opts.rng ?? createRng(opts.seed);
  return {
    preDwellMs: opts.preDwellMs ?? Math.round(clamp(gaussianRandom(rng, 105, 30), 40, 180)),
    holdMs: opts.holdMs ?? Math.round(clamp(gaussianRandom(rng, 85, 19), 45, 135)),
  };
}

export interface HumanHoverOptions extends Omit<HumanClickOptions, "preDwellMs"> {
  dwellMs?: number;
  drift?: boolean;
  select?: boolean;
}

export function planHoverDwell(opts: SamplingOptions & { dwellMs?: number } = {}): number {
  return Math.max(0, opts.dwellMs ?? Math.round(clamp(
    gaussianRandom(opts.rng ?? createRng(opts.seed), 375, 100), 180, 650,
  )));
}

export function planHoverDrift(
  anchor: Point, rect: Rect, dwellMs: number, opts: SamplingOptions & { drift?: boolean } = {},
): MouseWaypoint[] {
  if (dwellMs <= 0) return [];
  if (opts.drift === false || dwellMs < 160 || rect.width < 8 || rect.height < 8)
    return [{ x: anchor.x, y: anchor.y, delayMs: dwellMs }];
  const rng = opts.rng ?? createRng(opts.seed);
  const count = 1 + Math.floor(rng() * Math.min(3, Math.floor(dwellMs / 140)));
  const path: MouseWaypoint[] = [];
  let elapsed = 0;
  for (let i = 1; i <= count; i++) {
    const time = i === count ? dwellMs : Math.floor(dwellMs * i / count);
    path.push({
      x: clamp(anchor.x + (rng() - 0.5) * 4, rect.x + 2, rect.x + rect.width - 2),
      y: clamp(anchor.y + (rng() - 0.5) * 4, rect.y + 2, rect.y + rect.height - 2),
      delayMs: time - elapsed,
    });
    elapsed = time;
  }
  return path;
}

export const QWERTY_NEIGHBORS: Record<string, string> = {
  "1": "2q", "2": "13qw", "3": "24we", "4": "35er", "5": "46rt",
  "6": "57ty", "7": "68yu", "8": "79ui", "9": "80io", "0": "9op",
  q: "12wa", w: "23qeas", e: "34wrsd", r: "45etdf", t: "56ryfg",
  y: "67tugh", u: "78yihj", i: "89uojk", o: "90ipkl", p: "0ol",
  a: "qwsz", s: "weadzx", d: "ersfxc", f: "rtdgcv", g: "tyfhvb",
  h: "yugjbn", j: "uihknm", k: "iojlm", l: "opk",
  z: "asx", x: "sdzc", c: "dfxv", v: "fgcb", b: "ghvn", n: "hjbm", m: "jkn",
};

export interface HumanTypeOptions {
  wpm?: number;
  typoRate?: number;
  pauseRate?: number;
  clickFirst?: boolean;
  seed?: number;
}

export type TypingAction =
  | { kind: "char"; ch: string; delayMs: number; isTypo?: boolean }
  | { kind: "backspace"; delayMs: number };
export interface TypingPlan { actions: TypingAction[]; typos: number; totalDelayMs: number }

export function applyTypingActions(actions: TypingAction[], initial = ""): string {
  const chars = Array.from(initial);
  for (const action of actions) {
    if (action.kind === "char") chars.push(action.ch);
    else chars.pop();
  }
  return chars.join("");
}

export function planTypingSequence(text: string, opts: HumanTypeOptions = {}): TypingPlan {
  const rng = createRng(opts.seed);
  const base = 12000 / clamp(opts.wpm ?? 62, 5, 300);
  const rate = clamp(opts.typoRate ?? 0.04, 0, 0.35);
  const pause = clamp(opts.pauseRate ?? 0.08, 0, 1);
  const chars = Array.from(text);
  const actions: TypingAction[] = [];
  let typos = 0;
  function cadence(i: number) {
    const boundary = /[\s\p{P}]/u.test(chars[i]!);
    const slow = boundary || /\p{Lu}/u.test(chars[i]!) || !i || /\s/.test(chars[i - 1]!);
    const think = boundary && rng() < pause ? 250 + rng() * 600 : 0;
    return Math.round(clamp(base * gaussianRandom(rng, slow ? 1.22 : 0.85, 0.23), 35, 4000) + think);
  }
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i]!;
    const keys = QWERTY_NEIGHBORS[ch.toLowerCase()];
    if (keys && rng() < rate) {
      typos++;
      const wrong = keys[Math.floor(rng() * keys.length)]!;
      actions.push({ kind: "char", ch: /[A-Z]/.test(ch) ? wrong.toUpperCase() : wrong,
        delayMs: cadence(i), isTypo: true });
      // Avoid a native Backspace consuming a whole grapheme for a combining mark.
      const extra = i + 1 < chars.length && /^[ -~]$/.test(chars[i + 1]!) && rng() < 0.25;
      if (extra) actions.push({ kind: "char", ch: chars[i + 1]!, delayMs: cadence(i + 1) });
      const notice = 140 + rng() * 200;
      actions.push({ kind: "backspace", delayMs: Math.round(notice + 65 + rng() * 80) });
      if (extra) actions.push({ kind: "backspace", delayMs: Math.round(65 + rng() * 80) });
    }
    actions.push({ kind: "char", ch, delayMs: cadence(i) });
  }
  return { actions, typos, totalDelayMs: actions.reduce((ms, a) => ms + a.delayMs, 0) };
}

export function splitTypingChunks(actions: TypingAction[], maxChunkDurationMs = 8000): TypingAction[][] {
  const chunks: TypingAction[][] = [];
  let duration = 0;
  let chunk: TypingAction[] = [];
  for (const action of actions) {
    if (action.delayMs > maxChunkDurationMs) throw new RangeError("typing action exceeds chunk duration");
    if (duration + action.delayMs > maxChunkDurationMs) {
      chunks.push(chunk);
      chunk = [];
      duration = 0;
    }
    chunk.push(action);
    duration += action.delayMs;
  }
  if (chunk.length) chunks.push(chunk);
  return chunks;
}

/**
 * Longest a single human-mode call may run. Past this the MCP client gives up waiting while
 * the server keeps typing or scrolling in the user's real browser, and a retry repeats it,
 * so longer plans are refused before any input is sent.
 */
export const HUMAN_MAX_CALL_MS = 60_000;

/** Planned wall time of a scroll plan: reading pauses plus every wheel tick's delay. */
export function scrollPlanDurationMs(steps: ScrollStep[]): number {
  let ms = 0;
  for (const step of steps) {
    if (step.kind === "pause") ms += step.ms;
    else for (const tick of step.ticks) ms += tick.delayMs;
  }
  return ms;
}

export type HumanScrollSpeed = "slow" | "normal" | "fast";
export interface HumanScrollOptions {
  speed?: HumanScrollSpeed;
  readPauses?: boolean;
  pauseMinMs?: number;
  pauseMaxMs?: number;
  backtrack?: boolean;
  backtrackChance?: number;
  seed?: number;
}
export type ScrollTick = { dx: number; dy: number; delayMs: number };
export type ScrollStep =
  | { kind: "burst"; dx: number; dy: number; ticks: ScrollTick[]; isBacktrack?: boolean }
  | { kind: "pause"; ms: number };
export interface ScrollPlan {
  steps: ScrollStep[];
  bursts: number;
  pauses: number;
  backtracks: number;
  totalPauseMs: number;
}

export function netScrollDelta(plan: ScrollPlan): { dx: number; dy: number } {
  let dx = 0, dy = 0;
  for (const step of plan.steps) {
    if (step.kind !== "burst") continue;
    dx += step.dx;
    dy += step.dy;
  }
  return { dx, dy };
}

export function planHumanScroll(dx: number, dy: number, opts: HumanScrollOptions = {}): ScrollPlan {
  const plan: ScrollPlan = { steps: [], bursts: 0, pauses: 0, backtracks: 0, totalPauseMs: 0 };
  const distance = Math.max(Math.abs(dx), Math.abs(dy));
  if (!Number.isFinite(distance)) throw new Error("Scroll distance must be finite");
  if (!distance) return plan;
  const rng = createRng(opts.seed);
  const pace = { slow: 1.3, normal: 1, fast: 0.75 }[opts.speed ?? "normal"];
  const max = opts.pauseMaxMs ?? Math.max(opts.pauseMinMs ?? 0, Math.round(1200 * pace));
  const min = Math.min(max, opts.pauseMinMs ?? Math.round(350 * pace));
  const chance = opts.backtrack === false ? 0 : opts.backtrackChance ?? (opts.backtrack ? 1 : 0.35);
  const reverse = dy >= (opts.backtrack ? 120 : 300) && rng() < chance;
  const turn = reverse ? Math.round(dy * (0.48 + rng() * 0.28)) : 0;
  let x = 0, y = 0;
  // Round cumulative positions so integer pixel requests survive browser rounding.
  const burst = (toX: number, toY: number, skim: boolean, isBacktrack = false) => {
    if (plan.bursts && opts.readPauses !== false) {
      const reread = plan.steps.at(-1);
      const brief = reread?.kind === "burst" && reread.isBacktrack;
      const ms = Math.round(min + rng() * (max - min) * (brief ? 0.45 : 1));
      plan.steps.push({ kind: "pause", ms });
      plan.pauses++;
      plan.totalPauseMs += ms;
    }
    const bx = toX - x, by = toY - y;
    const length = Math.max(Math.abs(bx), Math.abs(by));
    const count = clamp(Math.ceil(length / (skim ? 43 : 26)), Math.min(5, Math.ceil(length)), 24);
    const ticks: ScrollTick[] = [];
    let tx = 0, ty = 0;
    for (let i = 1; i <= count; i++) {
      const t = i / count;
      const eased = t * t * (3 - 2 * t);
      const nx = i === count ? bx : Math.round(bx * eased);
      const ny = i === count ? by : Math.round(by * eased);
      const delayMs = clamp(Math.round(((skim ? 19 : 29) + rng() * 10) * pace), 16, 50);
      if (nx !== tx || ny !== ty) ticks.push({ dx: nx - tx, dy: ny - ty, delayMs });
      tx = nx;
      ty = ny;
    }
    plan.steps.push({ kind: "burst", dx: bx, dy: by, ticks, ...(isBacktrack && { isBacktrack }) });
    plan.bursts++;
    if (isBacktrack) plan.backtracks++;
    x = toX;
    y = toY;
  };
  // Bound allocation even for very large "scroll to end" requests.
  const scale = Math.max(1, distance / 100_000);
  let skim = rng() < 0.5;
  const advance = (endX: number, endY: number) => {
    while (x !== endX || y !== endY) {
      const remaining = Math.max(Math.abs(endX - x), Math.abs(endY - y));
      const size = Math.round((skim ? 340 : 160) * (0.8 + rng() * 0.6) * scale);
      if (remaining <= size + 45) burst(endX, endY, skim);
      else burst(x + Math.round((endX - x) / remaining * size),
                 y + Math.round((endY - y) / remaining * size), skim);
      skim = !skim;
    }
  };
  if (reverse) {
    advance(Math.round(dx * (turn / dy)), turn);
    burst(x, y - clamp(Math.round(Math.min(turn, 900) * (0.15 + rng() * 0.2)), 60, 280), false, true);
  }
  advance(dx, dy);
  return plan;
}

export type ReadingMode = "skim" | "normal" | "careful";
export interface ReadingPauseOptions {
  mode?: ReadingMode;
  wpm?: number;
  words?: number;
  minMs?: number;
  maxMs?: number;
  idleMovement?: boolean;
  seed?: number;
}
export type ReadingPauseSegment =
  | { kind: "wait"; ms: number }
  | { kind: "drift"; to: Point; durationMs: number };
export interface ReadingPausePlan {
  totalMs: number;
  words: number;
  effectiveWpm: number;
  mode: ReadingMode;
  segments: ReadingPauseSegment[];
}

export function countWords(text: string): number {
  return text.match(/\S+/gu)?.length ?? 0;
}

export function planReadingPause(
  input: { words: number; viewport?: { width: number; height: number }; focusRect?: Rect },
  opts: ReadingPauseOptions = {},
): ReadingPausePlan {
  const rng = createRng(opts.seed);
  const mode = opts.mode ?? "normal";
  const base = opts.wpm ?? { skim: 380, normal: 230, careful: 150 }[mode];
  const effectiveWpm = Math.round(clamp(base * clamp(gaussianRandom(rng, 1, 0.18), 0.5, 1.5), 1, 2000));
  const words = Math.max(0, Math.floor(opts.words ?? input.words));
  const max = Math.max(0, opts.maxMs ?? 15000);
  const min = clamp(opts.minMs ?? 800, 0, max);
  const totalMs = Math.round(clamp(450 + rng() * 400 + words * 60000 / effectiveWpm, min, max));
  const segments: ReadingPauseSegment[] = [];
  const plan = { totalMs, words, effectiveWpm, mode, segments };
  const { viewport, focusRect } = input;
  const area = focusRect ?? (viewport && {
    x: viewport.width * 0.2, y: viewport.height * 0.2,
    width: viewport.width * 0.6, height: viewport.height * 0.6,
  });
  if (area && opts.idleMovement !== false && totalMs >= 1200) {
    const x = Math.max(0, area.x), y = Math.max(0, area.y);
    const width = Math.min(viewport?.width ?? Infinity, area.x + area.width) - x;
    const height = Math.min(viewport?.height ?? Infinity, area.y + area.height) - y;
    if (width >= 2 && height >= 2) {
      const count = totalMs >= 3500 && rng() < 0.55 ? 2 : 1;
      let remaining = totalMs;
      for (let i = 0; i < count; i++) {
        const ms = Math.round(remaining * (0.8 + rng() * 0.3) / (count - i + 1));
        const durationMs = Math.round(180 + rng() * 140);
        const to = {
          x: x + width / 2 + (rng() - 0.5) * Math.min(60, width * 0.6),
          y: y + height / 2 + (rng() - 0.5) * Math.min(40, height * 0.6),
        };
        segments.push({ kind: "wait", ms }, { kind: "drift", to, durationMs });
        remaining -= ms + durationMs;
      }
      segments.push({ kind: "wait", ms: remaining });
      return plan;
    }
  }
  if (totalMs) segments.push({ kind: "wait", ms: totalMs });
  return plan;
}

export type HumanNavOptions = { minMs?: number; maxMs?: number; seed?: number };

export function planNavPause(opts: HumanNavOptions = {}): number {
  const min = Math.max(0, opts.minMs ?? 250);
  const max = Math.max(min, opts.maxMs ?? 1200);
  return Math.round(clamp(gaussianRandom(createRng(opts.seed), 650, 150), min, max));
}
