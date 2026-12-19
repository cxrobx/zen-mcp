// run_script: an agent's loop over this server's own tools, in one MCP call.
//
// The script runs in a worker thread, inside a fresh node:vm context that holds only `zen`,
// `console` and the language built-ins: no require, process, fs or network. Every zen.* call is
// posted to the main thread and runs through the tool's registered handler (schema, routing,
// careful hosts, agent mode, nav capture, credential redaction), exactly as a direct call or a
// batch step would. The worker is what makes the time limit real: terminate() stops even a busy
// synchronous loop, which a vm timeout cannot do once the script has awaited anything.
//
// This is isolation for clean failure, not a security sandbox: node:vm is not one, and the code
// comes from the agent, which already holds every tool it could reach. The guard that matters is
// SCRIPT_BLOCKED below, enforced on the main thread where the script cannot touch it.
import { AsyncLocalStorage } from "node:async_hooks";
import { Worker } from "node:worker_threads";

/** A tool's machine-readable result, for scripts and for batch's tab following. */
export const TOOL_VALUE = Symbol("zen.toolValue");

export function withValue<T extends object>(response: T, value: unknown): T {
  Object.defineProperty(response, TOOL_VALUE, { value, enumerable: false, configurable: true });
  return response;
}

export function toolValue(response: unknown): unknown {
  if (!response || typeof response !== "object") return undefined;
  return (response as Record<symbol, unknown>)[TOOL_VALUE];
}

const MASK_MAX_DEPTH = 20;

function maskEach(value: unknown, mask: (s: string) => string, depth: number): unknown {
  if (typeof value === "string") return mask(value);
  if (value === null || typeof value !== "object") return value;
  // Fail closed: a structure deeper than this is dropped, not passed through unmasked.
  if (depth >= MASK_MAX_DEPTH) return "(value nested too deep to check; omitted)";
  if (Array.isArray(value)) return value.map((v) => maskEach(v, mask, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) out[mask(k)] = maskEach(v, mask, depth + 1);
  return out;
}

/**
 * A value masked the way tool text is (credential-redact): every string and key, then the whole
 * thing once more as JSON, because a key split across two fields is only recognisable in context.
 * When that second pass finds something the first missed, the masked JSON text is returned
 * instead of the structure.
 */
export function maskValue(value: unknown, mask: (s: string) => string): unknown {
  const each = maskEach(value, mask, 0);
  let json: string | undefined;
  try {
    json = JSON.stringify(each);
  } catch {
    return "(value is not JSON-serializable; omitted)";
  }
  if (json === undefined) return each;
  const whole = mask(json);
  if (whole === json) return each;
  try {
    return JSON.parse(whole);
  } catch {
    return whole;
  }
}

/**
 * One run_script execution, carried through every async call it makes (AsyncLocalStorage), so
 * that every tab opened on its behalf is owned by it, whichever tool opened it, and so that
 * once it is closing no further tab opens.
 */
export interface ScriptRunContext {
  opened: Set<number>;
  closing: boolean;
  opens: number;
}

export const scriptRun = new AsyncLocalStorage<ScriptRunContext>();

export const SCRIPT_MAX_TAB_OPENS = 60;
export const SCRIPT_MAX_CONCURRENT_CALLS = 4;
export const SCRIPT_MAX_CONCURRENT_RUNS = 2;
/** Longer than a daemon request's own timeout, so a call in flight at the end can land. */
export const SCRIPT_DRAIN_MS = 35_000;

/**
 * Tools a script may not call. Credentials and session state stay single-call, where the
 * agent sees each one happen; so do the switches that change how every later call behaves.
 */
export const SCRIPT_BLOCKED: ReadonlyMap<string, string> = new Map([
  ["fill_secret", "credentials stay single-call"],
  ["use_saved_login", "credentials stay single-call"],
  ["get_cookies", "session state stays single-call"],
  ["set_cookies", "session state stays single-call"],
  ["clear_cookies", "session state stays single-call"],
  ["get_storage", "session state stays single-call"],
  ["set_storage", "session state stays single-call"],
  ["clear_storage", "session state stays single-call"],
  ["set_default_container", "changes every later call in this session"],
  ["set_agent_mode", "changes every later call in this session"],
  ["nav_memory_forget", "deletes navigation memory"],
  ["batch", "a script is already one call; call the tools directly"],
  ["run_script", "scripts cannot nest"],
]);

/** Tools that open a tab and report it as { tabId, url, opened }. */
export const OPENS_TAB: ReadonlySet<string> = new Set([
  "open_url",
  "new_page",
  "new_page_in_container",
  "open_link_in_tab",
]);

export const SCRIPT_DEFAULT_TIMEOUT_MS = 120_000;
export const SCRIPT_MAX_TIMEOUT_MS = 300_000;
export const SCRIPT_MAX_CALLS = 200;
export const SCRIPT_MAX_OUTPUT = 60_000;

export interface ScriptCallResult {
  isError: boolean;
  text: string;
  value?: unknown;
}

export interface ScriptRun {
  ok: boolean;
  result?: unknown;
  error?: string;
  logs: string[];
  calls: number;
  elapsedMs: number;
  timedOut: boolean;
}

// The worker. Plain CommonJS source (eval: true). It owns the vm context and forwards each
// zen.* call to the main thread; the API itself is defined inside the context, so a script
// sees ordinary functions and plain data.
const WORKER_SOURCE = String.raw`
const { parentPort, workerData } = require("node:worker_threads");
const vm = require("node:vm");
let seq = 0;
const pending = new Map();
parentPort.on("message", (m) => {
  if (m.type !== "reply") return;
  const p = pending.get(m.id);
  if (!p) return;
  pending.delete(m.id);
  if (m.ok) p.resolve(m.value);
  else p.reject(new Error(m.error));
});
function hostCall(tool, args) {
  return new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    let clean;
    try { clean = JSON.parse(JSON.stringify(args === undefined ? {} : args)); }
    catch (e) { pending.delete(id); reject(new Error("arguments must be plain JSON: " + e.message)); return; }
    parentPort.postMessage({ type: "call", id, tool: String(tool), args: clean });
  });
}
// Caps enforced here, before anything crosses to the server's thread.
let logChars = 0, logLines = 0, logDropped = false;
function hostLog(line) {
  const text = String(line).slice(0, 4000);
  if (logDropped) return;
  logChars += text.length + 1;
  logLines += 1;
  if (logChars > workerData.maxOutput || logLines > 500) {
    logDropped = true;
    parentPort.postMessage({ type: "log", line: "(further console output dropped: over the output cap)" });
    return;
  }
  parentPort.postMessage({ type: "log", line: text });
}
const context = vm.createContext({ __call: hostCall, __log: hostLog }, {
  name: "run_script",
  codeGeneration: { strings: false, wasm: false },
});
vm.runInContext(workerData.prelude, context, { filename: "zen-prelude.js" });
let script = null;
try {
  script = new vm.Script("(async () => {\n" + workerData.code + "\n})()", { filename: "run_script.js", lineOffset: -1 });
} catch (e) {
  parentPort.postMessage({ type: "done", ok: false, error: "SyntaxError: " + e.message });
}
if (script) Promise.resolve()
  .then(() => script.runInContext(context))
  .then((result) => {
    let json;
    try { json = result === undefined ? undefined : JSON.stringify(result); }
    catch (e) { parentPort.postMessage({ type: "done", ok: false, error: "result is not JSON-serializable: " + e.message }); return; }
    if (json !== undefined && json.length > workerData.maxResult) {
      parentPort.postMessage({ type: "done", ok: false, error: "result is " + json.length + " chars, over the " + workerData.maxResult + " cap; return less (slice text, pick fields)" });
      return;
    }
    parentPort.postMessage({ type: "done", ok: true, result: json === undefined ? undefined : JSON.parse(json) });
  })
  .catch((e) => {
    const msg = e && e.stack ? String(e.stack).split("\n").filter((l) => !/node:|zen-prelude/.test(l)).slice(0, 4).join("\n") : String(e);
    parentPort.postMessage({ type: "done", ok: false, error: msg });
  });
`;

// The API a script sees. Runs inside the vm context; __call / __log are the only host hooks.
const PRELUDE = String.raw`
"use strict";
const __fmt = (v) => typeof v === "string" ? v : (() => { try { return JSON.stringify(v); } catch (e) { return String(v); } })();
globalThis.console = Object.freeze({
  log: (...a) => __log(a.map(__fmt).join(" ")),
  warn: (...a) => __log("warn: " + a.map(__fmt).join(" ")),
  error: (...a) => __log("error: " + a.map(__fmt).join(" ")),
});
const __tab = (t) => (typeof t === "number" ? { tabId: t } : t && typeof t.tabId === "number" ? { tabId: t.tabId } : {});
const __need = (v) => { if (v === undefined) throw new Error("no value"); return v; };
const __LINKS = "var out=[],seen={};var as=document.querySelectorAll(SEL);for(var i=0;i<as.length;i++){var h=as[i].href;if(!h||seen[h])continue;if(PAT&&h.indexOf(PAT)<0)continue;seen[h]=1;out.push(h);}return out;";
globalThis.zen = Object.freeze({
  /** Any allowed tool by name. Resolves to its value (or its text), rejects on a tool error. */
  call: (tool, args) => __call(tool, args || {}),
  /** New background tab (never reuses one of the user's). Closed when the script ends unless keep(). */
  open: async (url, opts) => {
    const o = opts || {};
    // Only these options: a new background tab, never one of the user's, never focused.
    const tab = await __call("open_url", Object.assign(o.container ? { container: String(o.container) } : {}, { url: String(url), reuse: "never", active: false }));
    if (o.keep && tab && typeof tab.tabId === "number") await __call("__keep", { tabId: tab.tabId });
    return tab;
  },
  /** Visible text of a tab, or of a selector inside it. */
  text: (tab, selector) => __call("get_page_text", Object.assign(__tab(tab), selector ? { selector } : {})),
  /** Main article of a tab as Markdown. */
  markdown: (tab) => __call("read_page", Object.assign(__tab(tab), { includeMetadata: false })),
  /** Many URLs at once: [{ url, container, text, error }]. Tabs open and close by themselves. */
  read: (urls, opts) => __call("read_urls", Object.assign({}, opts || {}, { urls: Array.isArray(urls) ? urls : [urls] })),
  /** Absolute link URLs in a tab, optionally only those containing a substring. */
  links: (tab, contains, selector) =>
    __call("evaluate_script", Object.assign(__tab(tab), {
      code: __LINKS.split("SEL").join(JSON.stringify(selector || "a[href]")).split("PAT").join(JSON.stringify(contains || "")),
    })),
  /** Run synchronous ES5 in the page (evaluate_script rules: no await). Resolves to its return value. */
  eval: (tab, code) => __call("evaluate_script", Object.assign(__tab(tab), { code })),
  click: (tab, selector, opts) => __call("click", Object.assign(__tab(tab), opts || {}, { selector })),
  fill: (tab, selector, value, opts) => __call("fill", Object.assign(__tab(tab), opts || {}, { selector, value: String(value) })),
  select: (tab, selector, value, opts) => __call("select_option", Object.assign({ by: "label" }, __tab(tab), opts || {}, { selector, value: String(value) })),
  press: (tab, key, opts) => __call("press_key", Object.assign(__tab(tab), opts || {}, { key })),
  /** wait_for: zen.wait(tab, { condition: "text", text: "Saved" }). */
  wait: (tab, opts) => __call("wait_for", Object.assign(__tab(tab), opts || {})),
  snapshot: (tab, opts) => __call("take_snapshot", Object.assign(__tab(tab), opts || {})),
  close: (tab) => __call("close_page", __tab(tab)),
  /** Leave a tab this script opened open after it ends. */
  keep: (tab) => __call("__keep", __tab(tab)),
  sleep: (ms) => __call("wait_for", { condition: "time", ms: Math.max(0, Math.min(Number(ms) || 0, 30000)) }),
});
`;

/**
 * Run `code` (the body of an async function) and resolve with what it returned. `onCall` runs
 * each zen.* call on this thread; the run stops at the time limit or when the script finishes.
 */
export function runScriptInWorker(
  code: string,
  opts: {
    timeoutMs: number;
    maxCalls: number;
    onCall: (tool: string, args: Record<string, unknown>) => Promise<unknown>;
  },
): Promise<ScriptRun & { inFlight: Promise<unknown>[] }> {
  const start = Date.now();
  const logs: string[] = [];
  let logBytes = 0;
  let calls = 0;
  const inFlight: Promise<unknown>[] = [];
  // At most SCRIPT_MAX_CONCURRENT_CALLS tool calls run at once; the rest wait their turn, and
  // none starts once the run has ended.
  let active = 0;
  const queue: Array<() => void> = [];
  const acquire = () => new Promise<void>((go) => (active < SCRIPT_MAX_CONCURRENT_CALLS ? (active++, go()) : queue.push(go)));
  const release = () => {
    const next = queue.shift();
    if (next) next();
    else active--;
  };
  return new Promise((resolve) => {
    let settled = false;
    const worker = new Worker(WORKER_SOURCE, {
      eval: true,
      workerData: { code, prelude: PRELUDE, maxOutput: SCRIPT_MAX_OUTPUT, maxResult: SCRIPT_MAX_OUTPUT * 4 },
      resourceLimits: { maxOldGenerationSizeMb: 256, stackSizeMb: 8 },
      stdout: true,
      stderr: true,
    });
    const finish = (r: Omit<ScriptRun, "logs" | "calls" | "elapsedMs">) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      void worker.terminate();
      resolve({ ...r, logs, calls, elapsedMs: Date.now() - start, inFlight });
    };
    const timer = setTimeout(
      () => finish({ ok: false, timedOut: true, error: `stopped after ${opts.timeoutMs} ms (timeoutMs)` }),
      opts.timeoutMs,
    );
    worker.on("message", (m: { type: string; [k: string]: unknown }) => {
      if (settled) return;
      if (m.type === "log") {
        const line = String(m.line);
        logBytes += line.length;
        if (logBytes <= SCRIPT_MAX_OUTPUT) logs.push(line);
        return;
      }
      if (m.type === "done") {
        finish(m.ok ? { ok: true, timedOut: false, result: m.result } : { ok: false, timedOut: false, error: String(m.error) });
        return;
      }
      if (m.type !== "call") return;
      const id = m.id as number;
      calls++;
      if (calls > opts.maxCalls) {
        worker.postMessage({ type: "reply", id, ok: false, error: `call limit reached (${opts.maxCalls} zen calls per script)` });
        return;
      }
      const p = acquire()
        .then(async () => {
          try {
            if (settled) throw new Error("the script has ended");
            return await opts.onCall(String(m.tool), (m.args ?? {}) as Record<string, unknown>);
          } finally {
            release();
          }
        })
        .then(
          (value) => ({ ok: true, value }),
          (err: unknown) => ({ ok: false, error: err instanceof Error ? err.message : String(err) }),
        )
        .then((reply) => {
          if (settled) return;
          let value = (reply as { value?: unknown }).value;
          try {
            value = value === undefined ? undefined : JSON.parse(JSON.stringify(value));
          } catch {
            value = String(value);
          }
          worker.postMessage({ type: "reply", id, ...reply, value });
        });
      inFlight.push(p);
    });
    worker.on("error", (err) => finish({ ok: false, timedOut: false, error: `script crashed: ${err.message}` }));
    worker.on("exit", (exitCode) => finish({ ok: false, timedOut: false, error: `script worker exited (code ${exitCode})` }));
  });
}
