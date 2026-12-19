import { countWords, type ScrollTick, applyTypingActions, planTypingSequence, type HumanTypeOptions, type TypingAction, planHoverDwell, planHoverDrift, type HumanHoverOptions, createRng, pickClickPoint, planClickTiming, type HumanClickOptions, type Rect, planMousePath, type MoveMouseParams, type MoveMouseResult, type Point } from "@zen-mcp/shared";

type Options = Omit<MoveMouseParams, "tabId" | "uid"> & { selector?: string };
type Result = Omit<MoveMouseResult, "tabId" | "feedback">;

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
const HUMAN_API_VERSION = 2;
interface CursorState { x: number; y: number; initialized: boolean; lastEl: Element | null }
const cursor: CursorState = (window as unknown as { __zenExtMcpHuman?: { cursor?: CursorState } }).__zenExtMcpHuman?.cursor
  ?? { x: 0, y: 0, initialized: false, lastEl: null };

const nowMs = () => (typeof performance !== "undefined" ? performance.now() : Date.now());

// Track wall-clock schedule so Firefox's 1000ms background-tab timer clamping
// never multiplies N short sleeps into N seconds and trips the 15s script timeout.
function createPacer() {
  const start = nowMs();
  let scheduledMs = 0;
  return async (delayMs: number) => {
    scheduledMs += Math.max(0, delayMs);
    const remaining = start + scheduledMs - nowMs();
    if (remaining > 0) await sleep(remaining);
  };
}

const deepQueryAll = (sel: string): Element[] => {
  const parts = sel.split(" >>> ");
  let scopes: ParentNode[] = [document];
  for (let i = 0; i < parts.length; i++) {
    const next: Element[] = [];
    for (const scope of scopes) next.push(...Array.from(scope.querySelectorAll(parts[i] as string)));
    if (i === parts.length - 1) {
      if (next.length > 0 || parts.length > 1) return next;
      break;
    }
    scopes = next.map((e) => e.shadowRoot).filter((r): r is ShadowRoot => !!r);
  }
  const found: Element[] = [];
  const visit = (root: ParentNode): void => {
    for (const e of Array.from(root.querySelectorAll("*"))) {
      const shadow = e.shadowRoot;
      if (!shadow) continue;
      found.push(...Array.from(shadow.querySelectorAll(sel)));
      visit(shadow);
    }
  };
  visit(document);
  return found;
};

function hitTest(x: number, y: number): Element | null {
  let el = document.elementFromPoint(x, y);
  while (el?.shadowRoot) {
    const inner = el.shadowRoot.elementFromPoint(x, y);
    if (!inner || inner === el) break;
    el = inner;
  }
  return el;
}

function findTarget({ selector, locator }: Options): Element | undefined {
  let el: Element | undefined;
  if (locator?.kind === "xpath") {
    const node = document.evaluate(locator.expression, document, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null).singleNodeValue;
    if (node instanceof Element) el = node;
  } else {
    const matches = deepQueryAll(selector ?? locator!.selector);
    if (selector && matches.length > 1) throw new Error("ambiguous selector for uid (take a fresh snapshot)");
    el = matches[0];
  }
  return el;
}

async function destination(opts: Options): Promise<{ to: Point; matchedTag?: string; el?: Element; rect?: Rect }> {
  const { selector, locator } = opts;
  if (!selector && !locator) {
    const { x, y } = opts;
    if (x === undefined || y === undefined || !(x >= 0 && x < innerWidth && y >= 0 && y < innerHeight))
      throw new Error("expected viewport coordinates inside the page");
    return { to: { x, y } };
  }
  const deadline = Date.now() + (opts.timeoutMs ?? 5000);
  while (true) {
    const el = findTarget(opts);
    if (el) {
      el.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" });
      const r = el.getBoundingClientRect();
      const left = Math.max(0, r.left), top = Math.max(0, r.top);
      const right = Math.min(innerWidth, r.right), bottom = Math.min(innerHeight, r.bottom);
      if (right > left && bottom > top && getComputedStyle(el).visibility !== "hidden")
        return { to: { x: (left + right) / 2, y: (top + bottom) / 2 }, matchedTag: el.tagName, el,
          rect: { x: left, y: top, width: right - left, height: bottom - top } };
    }
    if (Date.now() >= deadline) throw new Error(el ? "element not visible" : "element not found");
    await sleep(100);
  }
}

function ancestors(el: Element | null): Element[] {
  const chain: Element[] = [];
  while (el) {
    chain.push(el);
    el = el.assignedSlot ?? el.parentElement ?? (el.getRootNode() as ShadowRoot).host ?? null;
  }
  return chain;
}

function step({ x, y }: Point) {
  const prev = cursor.lastEl;
  const next = hitTest(x, y) ?? document.body ?? document.documentElement;
  const init = {
    view: window, clientX: x, clientY: y, movementX: x - cursor.x, movementY: y - cursor.y,
    pointerId: 1, pointerType: "mouse", isPrimary: true,
  };
  Object.assign(cursor, { x, y, lastEl: next });
  function dispatch(el: Element, kind: string, relatedTarget: Element | null = null) {
    const bubbles = kind !== "enter" && kind !== "leave";
    const options = { ...init, relatedTarget, bubbles, composed: bubbles, cancelable: bubbles };
    el.dispatchEvent(new PointerEvent("pointer" + kind, { ...options, button: -1 }));
    el.dispatchEvent(new MouseEvent("mouse" + kind, options));
  }
  if (prev !== next) {
    const old = ancestors(prev), current = ancestors(next);
    while (old.length && old.at(-1) === current.at(-1)) {
      old.pop();
      current.pop();
    }
    if (prev) dispatch(prev, "out", next);
    for (const el of old) dispatch(el, "leave", next);
    dispatch(next, "over", prev);
    for (const el of current.reverse()) dispatch(el, "enter", prev);
  }
  dispatch(next, "move");
}

async function moveMouse(opts: Options): Promise<Result> {
  const { to, matchedTag } = await destination(opts);
  if (!cursor.initialized) {
    const rng = createRng(opts.seed);
    cursor.x = innerWidth * (0.18 + rng() * 0.3);
    cursor.y = innerHeight * (0.2 + rng() * 0.4);
    cursor.initialized = true;
  }
  const from = { x: cursor.x, y: cursor.y };
  const path = planMousePath(from, to, opts);
  const start = performance.now();
  let durationMs = 0;
  for (const waypoint of path) {
    durationMs += waypoint.delayMs;
    const remaining = start + durationMs - performance.now();
    if (remaining > 0) await sleep(remaining);
    step(waypoint);
  }
  return { from, to, matchedTag, steps: path.length, durationMs };
}

const newTabHref = (el: Element): string | null => {
  const link = el.closest("a[href], area[href]") as HTMLAnchorElement | HTMLAreaElement | null;
  if (!link || link.hasAttribute("download")) return null;
  const targetName = link.hasAttribute("target")
    ? link.getAttribute("target")
    : document.querySelector("base[target]")?.getAttribute("target");
  if ((targetName ?? "").trim().toLowerCase() !== "_blank") return null;
  return link.protocol === "http:" || link.protocol === "https:" ? link.href : null;
};

type ClickOptions = HumanClickOptions & Pick<Options, "selector" | "locator" | "timeoutMs">;

async function approach(opts: ClickOptions, hover = false) {
  const { el, rect, to } = await destination(opts);
  if (!el || !rect) throw new Error("expected click target");
  const rng = createRng(opts.seed);
  const related = (hit: Element | null) => hit && (ancestors(hit).includes(el) || ancestors(el).includes(hit));
  let point = to;
  for (let i = 0; i < 6; i++) {
    const sample = pickClickPoint(rect, { ...opts, rng });
    const hit = hitTest(sample.x, sample.y);
    if (hover ? ancestors(hit).includes(el) : related(hit)) {
      point = sample;
      break;
    }
  }
  const timing = planClickTiming({ ...opts, rng });
  if (opts.move !== false) {
    await moveMouse({ ...point, durationMs: opts.durationMs, overshoot: opts.overshoot, seed: opts.seed });
  } else if (hover) {
    cursor.initialized = true;
    step(point);
  }
  return { el, rect, point, timing, related, rng };
}

type Landing = Awaited<ReturnType<typeof approach>>;

async function humanClick(opts: ClickOptions) {
  const landing = await approach(opts);
  await sleep(landing.timing.preDwellMs);
  return pressAt(opts, landing);
}

async function humanHover(opts: HumanHoverOptions & Pick<Options, "selector" | "locator" | "timeoutMs">) {
  const landing = await approach(opts, true);
  const { el, rect, rng } = landing;
  const dwellMs = planHoverDwell({ ...opts, rng });
  const pace = createPacer();
  for (const { x, y, delayMs } of planHoverDrift(landing.point, rect, dwellMs, { ...opts, rng })) {
    await pace(delayMs);
    if ((x !== landing.point.x || y !== landing.point.y) && ancestors(hitTest(x, y)).includes(el)) {
      landing.point = { x, y };
      step(landing.point);
    }
  }
  const { x, y } = landing.point;
  const hoverPoint = { x, y, relX: (x - rect.x) / rect.width, relY: (y - rect.y) / rect.height };
  const result = { matchedTag: el.tagName, hoverPoint, dwellMs };
  if (opts.select !== true) {
    validateTarget(opts.selector, el);
    return result;
  }
  return { ...result, ...await pressAt(opts, landing), selected: true };
}

function validateTarget(selector: string | undefined, el: Element) {
  if (selector) {
    const matches = deepQueryAll(selector);
    if (matches.length > 1) throw new Error("ambiguous selector for uid (take a fresh snapshot)");
    if (matches[0] !== el) throw new Error("uid target changed during mouse movement");
  }
  if (el.isConnected === false) throw new Error("target detached during mouse movement");
}

async function pressAt(opts: ClickOptions, { el, rect, point, timing, related }: Landing) {
  validateTarget(opts.selector, el);
  const hit = hitTest(point.x, point.y) as HTMLElement | null;
  let occludedBy: string | undefined;
  if (hit && !related(hit)) {
    const name = hit.getAttribute("aria-label") ?? hit.getAttribute("role") ?? (hit.id ? "#" + hit.id : "");
    const text = (hit.innerText ?? hit.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 60);
    occludedBy = [hit.tagName.toLowerCase(), name && `"${name}"`, text && `text "${text}"`].filter(Boolean).join(" ");
  }

  // Mirror pointerClick's cancellation rules, including menu triggers that retain focus.
  const target = el as HTMLElement;
  const mouse = { bubbles: true, cancelable: true, clientX: point.x, clientY: point.y, button: 0 };
  const pointer = { ...mouse, pointerId: 1, pointerType: "mouse", isPrimary: true };
  const press = typeof PointerEvent !== "function" ||
    target.dispatchEvent(new PointerEvent("pointerdown", { ...pointer, buttons: 1 }));
  if (press && target.dispatchEvent(new MouseEvent("mousedown", { ...mouse, buttons: 1 })) && target.focus) {
    try { target.focus({ preventScroll: true }); } catch { target.focus(); }
  }
  await sleep(timing.holdMs);
  if (typeof PointerEvent === "function") target.dispatchEvent(new PointerEvent("pointerup", pointer));
  if (press) target.dispatchEvent(new MouseEvent("mouseup", mouse));
  const opensNewTab = target.dispatchEvent(new MouseEvent("click", mouse)) && newTabHref(el);
  return {
    matchedTag: el.tagName,
    ...(occludedBy ? { occludedBy } : {}),
    ...(opensNewTab ? { opensNewTab } : {}),
    clickPoint: { ...point, relX: (point.x - rect.x) / rect.width, relY: (point.y - rect.y) / rect.height },
  };
}

type TypeOptions = Pick<Options, "locator" | "selector" | "timeoutMs"> & {
  text: string;
  humanOptions?: HumanTypeOptions;
  actions?: TypingAction[];
  clearFirst?: boolean;
  clickFirst?: boolean;
  finalize?: boolean;
};

function editRich(el: HTMLElement, ch: string | null, clear = false) {
  if (clear && !el.textContent) return;
  const range = document.createRange();
  range.selectNodeContents(el);
  if (!clear) {
    range.collapse(false);
    // Select exactly the last code point, including across nested formatting.
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let last: Node | null = null;
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (node.nodeValue) last = node;
    }
    if (last) {
      const value = last.nodeValue!;
      range.setEnd(last, value.length);
      range.setStart(last, ch === null ? value.length - Array.from(value).at(-1)!.length : value.length);
    } else if (ch === null) return;
  }
  const selection = window.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
  const before = el.textContent;
  if (document.hasFocus() && selection?.rangeCount) {
    try {
      const accepted = ch === null ? document.execCommand("delete") : document.execCommand("insertText", false, ch);
      if (accepted || el.textContent !== before) return;
    } catch { /* fall through to beforeinput */ }
  }
  const init = { bubbles: true, inputType: ch === null ? "deleteContentBackward" : "insertText", data: ch };
  if (!el.dispatchEvent(new InputEvent("beforeinput", { ...init, cancelable: true }))) return;
  range.deleteContents();
  if (ch !== null) {
    const node = document.createTextNode(ch);
    range.insertNode(node);
    range.setStartAfter(node);
  }
  range.collapse(true);
  selection?.removeAllRanges();
  selection?.addRange(range);
  el.dispatchEvent(new InputEvent("input", init));
}

async function humanType(opts: TypeOptions) {
  const start = performance.now();
  const { el } = await destination(opts);
  if (!(el instanceof HTMLElement)) throw new Error("Expected a text field");
  const input = el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement ? el : null;
  if (!input && !el.isContentEditable) throw new Error("Expected an editable field");
  if (opts.clickFirst ?? opts.humanOptions?.clickFirst) {
    const click = { locator: opts.locator, selector: opts.selector, timeoutMs: opts.timeoutMs, seed: opts.humanOptions?.seed };
    const landing = await approach(click);
    if (landing.el !== el) throw new Error("Typing target changed");
    await sleep(landing.timing.preDwellMs);
    await pressAt(click, landing);
  } else el.focus({ preventScroll: true });

  const initial = input ? input.value : el.textContent ?? "";
  const actions = opts.actions ?? planTypingSequence(opts.text, opts.humanOptions).actions;
  const expected = applyTypingActions(actions, opts.clearFirst ? "" : initial);
  function edit(ch: string | null, clear = false) {
    if (!input) return editRich(el as HTMLElement, ch, clear);
    const proto = input instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
    const value = clear ? "" : ch === null ? applyTypingActions([{ kind: "backspace", delayMs: 0 }], input.value) : input.value + ch;
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(input, value);
    input.dispatchEvent(new InputEvent("input", { bubbles: true, data: ch,
      inputType: ch === null ? "deleteContentBackward" : "insertText" }));
  }
  if (opts.clearFirst) edit(null, true);
  const pace = createPacer();
  for (const action of actions) {
    await pace(action.delayMs);
    if (!el.isConnected) throw new Error("Typing target detached");
    const ch = action.kind === "char" ? action.ch : null;
    const key = { key: ch ?? "Backspace", code: ch === null ? "Backspace" : "", bubbles: true };
    el.dispatchEvent(new KeyboardEvent("keydown", { ...key, cancelable: true }));
    if (ch !== null) el.dispatchEvent(new KeyboardEvent("keypress", { ...key, cancelable: true }));
    edit(ch);
    el.dispatchEvent(new KeyboardEvent("keyup", key));
  }
  if (input && opts.finalize !== false) input.dispatchEvent(new Event("change", { bubbles: true }));
  if (!input) await sleep(60);
  // A plain field may be reformatted (phone masks), so any change counts; one left exactly as
  // it started means a controlled input threw the text away. That is safe to retry.
  const filledStuck = input ? input.value === expected || input.value !== initial || expected === initial
    : el.textContent === expected;
  if (!filledStuck && !opts.clearFirst && el.textContent !== initial)
    throw new Error("Editor accepted only part of the text. Stopped to avoid duplicate typing.");
  return { matchedTag: el.tagName, filledStuck, typing: {
    chars: Array.from(applyTypingActions(actions)).length, keystrokes: actions.length,
    typos: actions.filter(a => a.kind === "char" && a.isTypo).length,
    durationMs: Math.round(performance.now() - start),
  } };
}

async function humanScrollBurst(ticks: ScrollTick[]) {
  const pace = createPacer();
  for (const tick of ticks) {
    await pace(tick.delayMs);
    const clientX = cursor.initialized ? cursor.x : window.innerWidth / 2;
    const clientY = cursor.initialized ? cursor.y : window.innerHeight / 2;
    const target = hitTest(clientX, clientY) ?? document.documentElement;
    target.dispatchEvent(new WheelEvent("wheel", {
      deltaX: tick.dx, deltaY: tick.dy, deltaMode: 0, bubbles: true, cancelable: true, clientX, clientY,
    }));
    window.scrollBy(tick.dx, tick.dy);
  }
  const { scrollX: x, scrollY: y, innerWidth, innerHeight } = window;
  const doc = document.documentElement;
  return {
    x, y, atTop: y <= 0, atLeft: x <= 0,
    atBottom: y >= doc.scrollHeight - innerHeight - 1,
    atRight: x >= doc.scrollWidth - innerWidth - 1,
  };
}

async function viewportReadingStats(opts: Options) {
  const deadline = Date.now() + Math.min(opts.timeoutMs ?? 5000, 12000);
  let scope: Element | undefined;
  while (!scope) {
    scope = opts.selector || opts.locator ? findTarget(opts) : document.body;
    if (scope) break;
    if (Date.now() >= deadline) throw new Error("element not found");
    await sleep(100);
  }
  const viewport = { width: innerWidth, height: innerHeight };
  const r = scope.getBoundingClientRect();
  const x = Math.min(innerWidth, Math.max(0, r.left));
  const y = Math.min(innerHeight, Math.max(0, r.top));
  const focusRect = scope === document.body
    ? { x: innerWidth * 0.2, y: innerHeight * 0.2, width: innerWidth * 0.6, height: innerHeight * 0.6 }
    : { x, y, width: Math.max(0, Math.min(innerWidth, r.right) - x),
        height: Math.max(0, Math.min(innerHeight, r.bottom) - y) };
  const stats = { words: 0, chars: 0, viewport, focusRect };
  function hidden(el: Element) {
    if (/^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/i.test(el.tagName)) return true;
    const style = getComputedStyle(el);
    return style.display === "none" || style.visibility === "hidden" || style.opacity === "0";
  }
  if (ancestors(scope).some(hidden)) return stats;

  // Walk siblings lazily so even a single huge child list fits the visit budget.
  const range = document.createRange();
  let node: Node | null = scope.firstChild;
  let budget = 200000;
  for (let visits = 0; node && visits < 10000 && budget > 0; visits++) {
    if (node instanceof Element && !hidden(node) && node.firstChild) {
      node = node.firstChild;
      continue;
    }
    if (node.nodeType === Node.TEXT_NODE) {
      const text = (node.nodeValue ?? "").slice(0, budget);
      budget -= text.length;
      if (text.trim()) {
        range.setStart(node, 0);
        range.setEnd(node, text.length);
        const rects = range.getClientRects();
        for (let i = 0; i < rects.length; i++) {
          const rect = rects[i]!;
          if (rect.width > 0 && rect.height > 0 && rect.right > 0 && rect.bottom > 0 &&
              rect.left < innerWidth && rect.top < innerHeight) {
            stats.words += countWords(text);
            stats.chars += text.length;
            break;
          }
        }
      }
    }
    while (node && node !== scope && !node.nextSibling) node = node.parentNode;
    node = node === scope ? null : node?.nextSibling ?? null;
  }
  return stats;
}

async function resolveLink(opts: Pick<Options, "selector" | "locator" | "timeoutMs"> & {
  human?: boolean | HumanHoverOptions;
}) {
  const deadline = Date.now() + (opts.timeoutMs ?? 5000);
  let el = findTarget(opts);
  while (!el && opts.locator && Date.now() < deadline) {
    await sleep(100);
    el = findTarget(opts);
  }
  if (!el) throw new Error("element not found");
  const link = el.closest<HTMLAnchorElement | HTMLAreaElement>("a[href], area[href]");
  if (!link) throw new Error("element is not a link");
  const validate = () => {
    if (typeof link.href !== "string" || !/^https?:\/\//i.test(link.href))
      throw new Error("link must have an HTTP(S) href");
  };
  validate();
  const hover = opts.human && await humanHover({
    ...opts, ...(typeof opts.human === "object" ? opts.human : {}), select: false,
  });
  if (hover && findTarget(opts) !== el) throw new Error("link changed during hover");
  validate();
  return {
    href: link.href, matchedTag: link.tagName,
    text: (link.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 120) || undefined,
    ...(hover ? { hoverPoint: hover.hoverPoint, dwellMs: hover.dwellMs } : {}),
  };
}

const api = { version: HUMAN_API_VERSION, cursor, resolveLink, viewportReadingStats, humanScrollBurst, deepQueryAll, hitTest, moveMouse, humanClick, humanHover, humanType };
declare global {
  interface Window { __zenExtMcpHuman?: typeof api }
}
if (window.__zenExtMcpHuman?.version !== HUMAN_API_VERSION) window.__zenExtMcpHuman = api;
