// Firefox/Zen's password manager fills a login form on its own schedule: after the load, after
// the field appears, after a multi-step form (Google) swaps the password step in, or only when the
// field is focused. An agent that checks once, ~4 s after clicking Next, sees an empty field and
// tells Chris there is no saved login, while the manager fills it moments later (2026-12-02,
// accounts.google.com re-auth). So an evaluate_script that reads an empty password field gets a
// note saying that one look proves nothing yet, and pointing at use_saved_login, which opens the
// browser's saved-login dropdown that a sibling-subdomain login only ever appears in.

export const AUTOFILL_PENDING_HINT =
  "note: a password field is empty, but Zen's password manager fills on its own schedule " +
  "(after the load, after a multi-step form shows its password step, or on focus), so this one " +
  "look does not mean there is no saved login. Before handing the login back: wait_for a few " +
  "seconds and recheck, then run use_saved_login on this tab. A login saved for a sibling " +
  "subdomain is never autofilled and shows ONLY in the browser's own dropdown on the focused " +
  "field, which no snapshot, script or screenshot_page can see; use_saved_login opens and reads it.";

// A script counts as a login check only when it selects or tests a password field, not when it
// merely contains the word. The old /password|:autofill|autocomplete/ fired on scripts that filter
// password fields OUT (`i.type!=='password'`), read a page's text that says "Enter your password",
// or set an autocomplete attribute, so the note showed up on Gmail and Squarespace work that had
// nothing to do with a login (2026-12-18).
const LOGIN_CHECK_PATTERNS: RegExp[] = [
  /:autofill\b/, // i.matches(':autofill')
  /\[\s*type\s*=\s*["']?password["']?\s*\]/i, // input[type=password], [type="password"]
  /\.type\s*===?\s*["']password["']/, // i.type === 'password' (a positive test, not !==)
  /["']password["']\s*===?\s*[\w$.\[\]]+\.type\b/, // 'password' === i.type
  /getAttribute\(\s*["']type["']\s*\)\s*===?\s*["']password["']/,
  /\[\s*autocomplete\s*[*^$|~]?=\s*["']?(?:current|new)-password/i, // [autocomplete=current-password]
];

function looksLikeLoginCheck(code: string): boolean {
  return LOGIN_CHECK_PATTERNS.some((re) => re.test(code));
}

/** True when `v` describes a password input that has no value. */
function isEmptyPasswordEntry(v: unknown): boolean {
  if (Array.isArray(v)) {
    // The documented check: [type, hasValue, isAutofilled]
    return v[0] === "password" && v[1] === false;
  }
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    if (o.type !== "password") return false;
    return (
      o.value === "" ||
      o.filled === false ||
      o.hasValue === false ||
      o.length === 0 ||
      o.valueLength === 0
    );
  }
  return false;
}

function containsEmptyPassword(v: unknown, depth = 0): boolean {
  if (depth > 4) return false;
  if (isEmptyPasswordEntry(v)) return true;
  if (Array.isArray(v)) return v.some((x) => containsEmptyPassword(x, depth + 1));
  if (v && typeof v === "object") {
    return Object.values(v as Record<string, unknown>).some((x) => containsEmptyPassword(x, depth + 1));
  }
  return false;
}

/**
 * The hint to append to an evaluate_script result, or "" when none applies. Only fires when the
 * code itself was looking at login fields, so an unrelated script that happens to return
 * `type: "password"` metadata stays quiet.
 */
export function autofillPendingHint(code: string, result: unknown): string {
  if (!looksLikeLoginCheck(code)) return "";
  return containsEmptyPassword(asParsed(result)) ? AUTOFILL_PENDING_HINT : "";
}

/** A check that returned JSON.stringify(...) is read as the value it encodes. */
function asParsed(result: unknown): unknown {
  if (typeof result !== "string") return result;
  const t = result.trim();
  if (!(t.startsWith("{") || t.startsWith("["))) return result;
  try {
    return JSON.parse(t) as unknown;
  } catch {
    return result;
  }
}

// ---------------------------------------------------------------------------------------------
// Background tabs: Firefox never autofills a hidden document.
//
// Firefox's LoginManagerChild queues every login-form event (DOMFormHasPassword,
// DOMInputPasswordAdded, DOMPossibleUsernameInputAdded) in #handleEventOnceReady until
// `document.visibilityState == "visible"` (and the page has painted), unless a primary password is
// set. A tab opened with open_url's default active:false is hidden, so its password field stays
// empty however long an agent waits, and fills the moment the tab is selected. Agents kept reading
// that empty field as "no saved login" and handing the login to Chris (2026-12-18, Google admin
// sign-in in tab 244: empty twice in the background, filled right after select_page; the same
// background-tab miss shows in sessions from 2026-12-01 onward). The shape-based hint above did
// not even fire that day, because the check returned a JSON string with no `type` key.
//
// So a login check no longer depends on the shape the agent chose: zen-mcp probes the page itself
// (counts and booleans only, never a value), and when a password field is empty in a hidden tab it
// brings the tab to the front, waits for the fill and re-runs the agent's script.

/** Counts and booleans only. Numbers and booleans pass the extension's string scrubber intact. */
export const LOGIN_STATE_PROBE =
  "var ps=document.querySelectorAll('input[type=password]');var f=0,a=0;" +
  "for(var i=0;i<ps.length;i++){if(ps[i].value.length>0)f++;" +
  "try{if(ps[i].matches(':autofill'))a++;}catch(e){}}" +
  "return {zenLoginProbe:true,visible:document.visibilityState==='visible',passwords:ps.length,filled:f,autofilled:a};";

export interface LoginState {
  visible: boolean;
  passwords: number;
  filled: number;
  autofilled: number;
}

export function parseLoginState(v: unknown): LoginState | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  if (o.zenLoginProbe !== true || typeof o.visible !== "boolean") return null;
  const n = (x: unknown) => (typeof x === "number" && Number.isFinite(x) && x >= 0 ? x : null);
  const passwords = n(o.passwords);
  const filled = n(o.filled);
  const autofilled = n(o.autofilled);
  if (passwords === null || filled === null || autofilled === null) return null;
  return { visible: o.visible, passwords, filled, autofilled };
}

export function isLoginCheck(code: string): boolean {
  return looksLikeLoginCheck(code);
}

export interface LoginCheckDeps {
  /** Run LOGIN_STATE_PROBE in the tab; null when it could not be read. */
  probe: () => Promise<LoginState | null>;
  /** Bring the tab to the front (select_page). */
  foreground: () => Promise<void>;
  /** Re-run the caller's script and return its result. */
  rerun: () => Promise<unknown>;
  sleep: (ms: number) => Promise<void>;
  tabId: number;
}

export const FOREGROUND_POLL_MS = 500;
export const FOREGROUND_WAIT_MS = 4_000;

const BACKGROUND_WHY =
  "Firefox's password manager never fills a login form in a background tab: it queues the fill " +
  "until the tab is visible, so waiting in the background never helps";

/**
 * Review an evaluate_script login check. Returns the result to show (re-run after foregrounding
 * when that happened) and a note to append ("" for none).
 */
export async function reviewLoginCheck(
  code: string,
  result: unknown,
  deps: LoginCheckDeps,
): Promise<{ result: unknown; note: string }> {
  if (!isLoginCheck(code)) return { result, note: "" };
  let state: LoginState | null = null;
  try {
    state = await deps.probe();
  } catch {
    state = null;
  }
  // Probe unreadable (old extension, page gone): fall back to reading the caller's result.
  if (!state) return { result, note: autofillPendingHint(code, result) };
  if (state.passwords > 0 && state.filled > 0) return { result, note: "" };

  if (state.visible) {
    return { result, note: state.passwords > 0 ? AUTOFILL_PENDING_HINT : "" };
  }

  if (state.passwords === 0) {
    return {
      result,
      note:
        `note: tabId=${deps.tabId} is in the background. ${BACKGROUND_WHY}. An empty field here proves ` +
        "nothing; select_page this tab before the next login check.",
    };
  }

  // Hidden tab, empty password field: foreground it, wait for the queued fill, re-run.
  try {
    await deps.foreground();
  } catch (err) {
    return {
      result,
      note:
        `note: tabId=${deps.tabId} is in the background and its password field is empty, but that is not ` +
        `evidence of no saved login: ${BACKGROUND_WHY}. Bringing it to the front failed ` +
        `(${err instanceof Error ? err.message : String(err)}); select_page it and recheck before handing the login back.`,
    };
  }
  let after: LoginState | null = null;
  for (let waited = 0; waited < FOREGROUND_WAIT_MS; waited += FOREGROUND_POLL_MS) {
    await deps.sleep(FOREGROUND_POLL_MS);
    try {
      after = await deps.probe();
    } catch {
      after = null;
    }
    if (after && after.passwords > 0 && after.filled > 0) break;
  }
  let shown = result;
  let rerunNote = "re-ran your script after foregrounding: the result above is the new one.";
  try {
    shown = await deps.rerun();
  } catch (err) {
    rerunNote = `re-running your script failed (${err instanceof Error ? err.message : String(err)}), so the result above is still the background one.`;
  }
  const lead =
    `note: tabId=${deps.tabId} was in the background with an empty password field. ${BACKGROUND_WHY}. ` +
    `zen-mcp brought it to the front (select_page; Zen came forward) and ${rerunNote} `;
  if (after && after.passwords > 0 && after.filled > 0) {
    return {
      result: shown,
      note:
        lead +
        "The password field is now FILLED (checked by length only): Zen's password manager autofilled it, so " +
        "submit the form (click Sign in / Next / Log in). Do not hand this login back to Chris.",
    };
  }
  if (after && !after.visible) {
    return {
      result: shown,
      note:
        lead +
        "The tab still reports hidden after that (the screen is probably locked, or Zen's window is minimized " +
        "or covered), so Firefox still has not filled it. That is NOT evidence of no saved login: recheck once " +
        "the screen is unlocked and Zen is on screen, then run use_saved_login if it is still empty.",
    };
  }
  return {
    result: shown,
    note: lead + `The tab is visible now and the field is still empty after ~${FOREGROUND_WAIT_MS / 1000} s. ` + AUTOFILL_PENDING_HINT,
  };
}
