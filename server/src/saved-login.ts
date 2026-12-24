// use_saved_login: pick a login Zen's password manager has SAVED but will not autofill.
//
// Firefox autofills only an exact-origin match. A login saved for a sibling subdomain
// (auth.example.com when the site now signs in at login.example.com) is offered only in the native
// autocomplete dropdown that opens on the focused field. That dropdown is browser chrome, not
// DOM: evaluate_script, snapshots and screenshot_page (tab viewport) never see it, and
// WebExtensions have no password-manager API. So an agent saw an empty form and handed a login
// back to Chris as "no saved password" when one was a keypress away (2026-12-09).
//
// The flow, all with real OS input (server/src/trusted.ts) while Zen stays in front:
//   1. trusted click on the login field (the given selector, else a username/email input,
//      else the password input)
//   2. if the click did not open the dropdown, a trusted ArrowDown does
//   3. a native screen capture of the region under the field, plus Vision OCR of it: the
//      dropdown shows usernames and hosts, never passwords
//   4. pick a row (the named account, or the only username), ArrowDown to it, trusted Enter
//   5. verify by value LENGTH only, then hand focus back
//
// No credential value is ever typed, read back, returned or logged here. Field values are
// only measured in the page (`.value.length`), and the image is of the dropdown, taken
// before anything is filled.

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type EvaluateScriptResult, type LocatorSpec, Methods, type TrustedPointResult } from "@zen-mcp/shared";
import type { DaemonClient } from "./daemon-client.js";
import { ZenToolError } from "./errors.js";
import { lockedRefusal, runHelper, trustedClick, ZEN_BUNDLE_ID } from "./trusted.js";

// ---------------------------------------------------------------------------------------------
// Reading the dropdown (pure; unit-tested in scripts/saved-login.test.mjs)

export interface OcrLine {
  text: string;
  /** 0..1 from the top of the captured image */
  top: number;
  /** 0..1 from the left of the captured image */
  left: number;
}

export interface DropdownRow {
  /** 0-based position among the dropdown's selectable rows, which is the ArrowDown count - 1 */
  index: number;
  kind: "login" | "other";
  /** login rows: the username as shown ("" for Firefox's "No username") */
  username?: string;
  /** login rows on a sibling origin: the host after "From" */
  host?: string;
  /** what the row says, for "other" rows and for display */
  label: string;
}

export interface Dropdown {
  /** true when the capture shows a password-manager dropdown at all */
  seen: boolean;
  rows: DropdownRow[];
}

const FOOTER = /^(manage passwords|manage logins|view saved logins)\b/i;
const FROM = /^from\s+(\S+)/i;
const OTHER_ROW = /securely generated password|suggest (a )?strong password|email mask|firefox relay/i;
const NO_USERNAME = /^no username$/i;
// How far (fraction of the capture width) a row's text may sit from the dropdown's own anchor
// text and still count as part of it. Page text beside the dropdown sits further off.
const COLUMN_SLACK = 0.12;

/**
 * Turn OCR lines of the capture into the dropdown's rows, in order. The dropdown is recognised
 * by its own text: a "From <host>" line under a login, or the "Manage Passwords" footer. With
 * neither, nothing is claimed, because page text alone must never read as saved logins.
 */
export function parseDropdown(lines: OcrLine[]): Dropdown {
  const sorted = lines
    .map((l) => ({ ...l, text: l.text.trim() }))
    .filter((l) => l.text.length > 0)
    .sort((a, b) => a.top - b.top || a.left - b.left);
  const anchors = sorted.filter((l) => FOOTER.test(l.text) || FROM.test(l.text));
  if (anchors.length === 0) return { seen: false, rows: [] };
  const column = Math.min(...anchors.map((l) => l.left));
  const footerTop = Math.min(...sorted.filter((l) => FOOTER.test(l.text)).map((l) => l.top), Infinity);
  const rows: DropdownRow[] = [];
  for (const l of sorted) {
    if (l.top >= footerTop) break;
    if (Math.abs(l.left - column) > COLUMN_SLACK) continue;
    const from = FROM.exec(l.text);
    if (from) {
      const last = rows[rows.length - 1];
      if (last && last.kind === "login" && last.host === undefined) last.host = from[1];
      continue;
    }
    if (OTHER_ROW.test(l.text)) {
      rows.push({ index: rows.length, kind: "other", label: l.text });
      continue;
    }
    if (NO_USERNAME.test(l.text)) {
      rows.push({ index: rows.length, kind: "login", username: "", label: l.text });
      continue;
    }
    // A username is one token. Multi-word text in the column is page copy, not a row.
    if (/\s/.test(l.text)) continue;
    rows.push({ index: rows.length, kind: "login", username: l.text, label: l.text });
  }
  return { seen: true, rows };
}

/** OCR-tolerant comparison key: case, spaces and the usual l/I/1 and O/0 confusions. */
export function usernameKey(s: string): string {
  return s.toLowerCase().replace(/\s+/g, "").replace(/[il|]/g, "1").replace(/o/g, "0");
}

export type RowChoice =
  | { kind: "pick"; row: DropdownRow }
  | { kind: "ask"; reason: string };

/**
 * Which row to take. With `account`, the login row whose username matches it (first one, when
 * the same username is saved for two hosts). Without, only when there is exactly ONE distinct
 * username; anything else goes back to the caller to ask, never a guess.
 */
export function chooseRow(dropdown: Dropdown, account?: string): RowChoice {
  const logins = dropdown.rows.filter((r) => r.kind === "login");
  if (!dropdown.seen) return { kind: "ask", reason: "no saved-login dropdown appeared" };
  if (logins.length === 0) return { kind: "ask", reason: "the dropdown shows no saved login rows" };
  if (account !== undefined && account.trim() !== "") {
    const want = account.trim().toLowerCase();
    const exact = logins.find((r) => (r.username ?? "").toLowerCase() === want);
    if (exact) return { kind: "pick", row: exact };
    const key = usernameKey(account);
    const loose = logins.filter((r) => usernameKey(r.username ?? "") === key);
    const distinct = new Set(loose.map((r) => r.username));
    if (loose.length > 0 && distinct.size === 1) return { kind: "pick", row: loose[0] as DropdownRow };
    return { kind: "ask", reason: `no row matches account "${account}"` };
  }
  const distinct = new Set(logins.map((r) => r.username));
  if (distinct.size === 1) return { kind: "pick", row: logins[0] as DropdownRow };
  return { kind: "ask", reason: `${distinct.size} different saved usernames; say which with account` };
}

export function describeRows(rows: DropdownRow[]): string {
  if (rows.length === 0) return "  (no rows read)";
  return rows
    .map((r) =>
      r.kind === "login"
        ? `  ${r.index + 1}. ${r.username === "" ? "(no username)" : r.username}${r.host ? `  (saved for ${r.host})` : ""}`
        : `  ${r.index + 1}. [${r.label}]`,
    )
    .join("\n");
}

// ---------------------------------------------------------------------------------------------
// Finding the field and measuring it

// Visible username/email inputs first; the password input only when there is none.
export const USERNAME_FIELD_CSS = [
  "input[autocomplete~=username]",
  "input[autocomplete~=email]",
  "input[type=email]",
  "input[name*=user i]:not([type=hidden]):not([type=password])",
  "input[name*=email i]:not([type=hidden]):not([type=password])",
  "input[name*=login i]:not([type=hidden]):not([type=password])",
  "input[id*=user i]:not([type=hidden]):not([type=password])",
  "input[id*=email i]:not([type=hidden]):not([type=password])",
  "input[id*=login i]:not([type=hidden]):not([type=password])",
].join(", ");
export const PASSWORD_FIELD_CSS = "input[type=password]";

// The point read is fine as a presence test: a match that is painted and on screen comes back
// ok (or refused only because the tab is not in front yet, which the click fixes).
const PRESENT = new Set(["tab_not_active", "window_not_focused"]);

async function locateField(daemon: DaemonClient, tabId: number, selector?: LocatorSpec): Promise<LocatorSpec> {
  const candidates: LocatorSpec[] = selector
    ? [selector]
    : [
        { kind: "css", selector: USERNAME_FIELD_CSS },
        { kind: "css", selector: PASSWORD_FIELD_CSS },
      ];
  for (const locator of candidates) {
    const r = await daemon.call<TrustedPointResult>(Methods.DomTrustedPoint, {
      tabId,
      locator,
      activate: false,
      scroll: false,
      timeoutMs: selector ? 2_000 : 300,
    });
    if (r.ok || PRESENT.has(r.reason ?? "")) return locator;
    // Present but scrolled out of view: the trusted click scrolls it in.
    if (r.reason === "not_visible" && selector) return locator;
  }
  throw new ZenToolError(
    "NOT_FOUND",
    selector
      ? "use_saved_login: the given selector matched no visible field. Nothing was clicked."
      : "use_saved_login: no visible username, email or password field on this page. Nothing was clicked.",
    "If the form is inside an iframe or a later step, open that step first, or pass selector.",
  );
}

// Lengths only, as one string: an older extension's input masker rewrites short input values
// ("0", "on") wherever they appear in the serialized result, which corrupts bare numbers.
// A string survives as a string, and a corrupted one is reported as unverified.
const LENGTH_PROBE =
  "var shown=function(e){var r=e.getBoundingClientRect();return r.width>0&&r.height>0;};" +
  "var ins=document.querySelectorAll('input');var u=-1,p=-1;" +
  "for(var i=0;i<ins.length;i++){var e=ins[i];if(!shown(e))continue;var t=(e.type||'').toLowerCase();" +
  "if(t==='password'){if(p<0)p=e.value.length;continue;}" +
  "if(u<0&&(t==='email'||t==='text'||t==='')&&/user|mail|login|account/i.test((e.name||'')+' '+(e.id||'')+' '+(e.getAttribute('autocomplete')||'')+' '+t))u=e.value.length;}" +
  "return 'zenlen u'+u+' p'+p;";

export interface FieldLengths {
  /** -1: no such visible field; null: could not be read */
  username: number | null;
  password: number | null;
}

export function parseLengths(result: unknown): FieldLengths {
  const m = typeof result === "string" ? /^zenlen u(-?\d+) p(-?\d+)$/.exec(result) : null;
  if (!m) return { username: null, password: null };
  return { username: Number(m[1]), password: Number(m[2]) };
}

async function measureFields(daemon: DaemonClient, tabId: number): Promise<FieldLengths> {
  try {
    const r = await daemon.call<EvaluateScriptResult>(Methods.DomEvaluate, { tabId, code: LENGTH_PROBE });
    return parseLengths(r.result);
  } catch {
    return { username: null, password: null };
  }
}

function lengthWord(n: number | null): string {
  return n === null ? "unknown" : n < 0 ? "no visible field" : n > 0 ? "filled" : "EMPTY";
}

// ---------------------------------------------------------------------------------------------
// The sequence

// Region under the field, in CSS px relative to the field's centre point. The dropdown hangs
// from the field's left edge, so it is captured wide on both sides of the centre.
const CAPTURE = { dx: -280, dy: 10, w: 600, h: 360 };
const POPUP_SETTLE_MS = 450;
const MAX_ROWS = 12;

export interface SavedLoginOptions {
  selector?: LocatorSpec;
  account?: string;
}

export interface SavedLoginResult {
  status: "filled" | "ask" | "no_dropdown";
  text: string;
  /** PNG of the dropdown region, base64, when one was captured */
  image?: string;
}

/**
 * The dropdown can only be read from a screen capture, so without Screen Recording no login can
 * ever be chosen. macOS attributes the capture to the app this session runs in (Terminal,
 * T3 Code), not to the helper, so that app needs the grant. Until 2026-12-24 this came back as a
 * STALE "screencapture_failed", which invited retries that could not work.
 */
function screenRecordingRefusal(done: string): ZenToolError {
  return new ZenToolError(
    "BAD_PERMS",
    `use_saved_login: Screen Recording is not granted to the app this session runs in, so the saved-login dropdown can't be read. ${done}`,
    "Retrying won't help. Ask the user to turn on System Settings > Privacy & Security > Screen & System Audio Recording for the app that started this session (the terminal, or T3 Code) and reopen that app, or to pick the login in Zen themselves.",
  );
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function key(name: string): Promise<void> {
  const r = await runHelper(["key", "--key", name, "--expect-bundle", ZEN_BUNDLE_ID]);
  if (r.ok !== true) {
    throw new ZenToolError(
      r.reason === "accessibility_not_granted" ? "BAD_PERMS" : "STALE",
      `use_saved_login: trusted ${name} refused by the helper: ${String(r.reason ?? "unknown")}${r.frontmost ? ` (frontmost: ${String(r.frontmost)})` : ""}. Stopped; nothing was chosen.`,
      typeof r.hint === "string" ? r.hint : undefined,
    );
  }
  await sleep(120);
}

async function capture(point: TrustedPointResult, dir: string, n: number): Promise<{ dropdown: Dropdown; file: string }> {
  const file = join(dir, `dropdown-${n}.png`);
  const r = await runHelper([
    "capture",
    "--x", String(Math.round((point.screenX ?? 0) + CAPTURE.dx)),
    "--y", String(Math.round((point.screenY ?? 0) + CAPTURE.dy)),
    "--w", String(CAPTURE.w),
    "--h", String(CAPTURE.h),
    "--dpr", String(point.devicePixelRatio ?? 1),
    "--out", file,
    "--expect-bundle", ZEN_BUNDLE_ID,
  ]);
  if (r.reason === "screen_recording_not_granted") throw screenRecordingRefusal("Nothing was chosen.");
  if (r.ok !== true) {
    throw new ZenToolError(
      "STALE",
      `use_saved_login: capturing the dropdown failed: ${String(r.reason ?? "unknown")}${r.frontmost ? ` (frontmost: ${String(r.frontmost)})` : ""}. Nothing was chosen.`,
      r.reason === "wrong_frontmost_app" ? "Zen lost focus mid-sequence (another app came forward). Retry." : undefined,
    );
  }
  const lines = Array.isArray(r.lines) ? (r.lines as OcrLine[]) : [];
  return { dropdown: parseDropdown(lines), file };
}

export async function useSavedLogin(
  daemon: DaemonClient,
  tabId: number,
  opts: SavedLoginOptions,
): Promise<SavedLoginResult> {
  const before = await runHelper(["front"]);
  const locked = lockedRefusal(before, "click");
  if (locked) throw locked;
  // Checked before anything is clicked. An older helper build doesn't report it.
  if (before.screenRecording === false) throw screenRecordingRefusal("Nothing was clicked.");
  const restorePid = before.bundleId === ZEN_BUNDLE_ID ? 0 : typeof before.pid === "number" ? before.pid : 0;

  const field = await locateField(daemon, tabId, opts.selector);
  const dir = mkdtempSync(join(tmpdir(), "zen-saved-login-"));
  try {
    await trustedClick(daemon, tabId, { locator: field }, undefined, { keepFront: true });
    const point = await daemon.call<TrustedPointResult>(Methods.DomTrustedPoint, {
      tabId,
      locator: field,
      activate: false,
      scroll: false,
      timeoutMs: 1_000,
    });
    if (!point.ok) {
      throw new ZenToolError("STALE", `use_saved_login: the field could not be measured after the click (${point.reason ?? "unknown"}). Nothing was chosen.`);
    }

    // Firefox opens the dropdown on a click into a login field that has saved logins; when it
    // did not, ArrowDown on the focused field does. Either way no row is selected yet.
    await sleep(POPUP_SETTLE_MS);
    let shot = await capture(point, dir, 1);
    let openedBy = "the click";
    if (!shot.dropdown.seen) {
      await key("down");
      await sleep(POPUP_SETTLE_MS);
      shot = await capture(point, dir, 2);
      openedBy = "ArrowDown";
    }
    const image = readFileSync(shot.file).toString("base64");
    const rowsText = describeRows(shot.dropdown.rows);

    if (!shot.dropdown.seen) {
      return {
        status: "no_dropdown",
        image,
        text:
          "use_saved_login: no saved-login dropdown appeared under the field after a real click and ArrowDown. " +
          "The image is the region where it would be; check it before concluding there is no saved login " +
          "(the dropdown can open above the field near the bottom of the window). Nothing was chosen.",
      };
    }

    const choice = chooseRow(shot.dropdown, opts.account);
    if (choice.kind === "ask") {
      return {
        status: "ask",
        image,
        text:
          `use_saved_login: the saved-login dropdown is open (opened by ${openedBy}) but ${choice.reason}. Nothing was chosen.\n` +
          `rows read from the dropdown:\n${rowsText}\n` +
          "Ask Chris which account, then call again with account. Check the image too: the row text is OCR.",
      };
    }
    if (choice.row.index + 1 > MAX_ROWS) {
      throw new ZenToolError("BAD_INPUT", `use_saved_login: row ${choice.row.index + 1} is past the ${MAX_ROWS} this tool will step through. Nothing was chosen.`);
    }

    // The keys go to whatever is focused in Zen's front window: confirm it is still this tab.
    const still = await daemon.call<TrustedPointResult>(Methods.DomTrustedPoint, { tabId, activate: false, scroll: false });
    if (still.tabActive === false || still.windowFocused === false) {
      throw new ZenToolError("STALE", "use_saved_login: the tab lost focus before a row was chosen. Nothing was chosen.");
    }
    for (let i = 0; i <= choice.row.index; i++) await key("down");
    await key("enter");
    await sleep(400);

    const lengths = await measureFields(daemon, tabId);
    const want = choice.row.username ?? "";
    const userMatches =
      lengths.username !== null && lengths.username >= 0 && want !== "" ? lengths.username === want.length : null;
    const verdict =
      lengths.password !== null && lengths.password > 0
        ? "filled"
        : lengths.password === null
          ? "could not be verified (the length check failed; look at the page, without reading values)"
          : "NOT filled";
    return {
      status: "filled",
      image,
      text:
        `use_saved_login: chose row ${choice.row.index + 1} "${want || "(no username)"}"${choice.row.host ? ` (saved for ${choice.row.host})` : ""} from the dropdown (opened by ${openedBy}) with trusted ArrowDown x${choice.row.index + 1} + Enter.\n` +
        `rows read:\n${rowsText}\n` +
        `fields now (by length only, values never read): username ${lengthWord(lengths.username)}` +
        `${userMatches === null ? "" : userMatches ? " (length matches the chosen account)" : " (length does NOT match the chosen account: check the right row was taken)"}` +
        `, password ${lengthWord(lengths.password)}. Login ${verdict}. Nothing was submitted.`,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
    if (restorePid) {
      await runHelper(["restore", "--pid", String(restorePid)]).catch(() => undefined);
    }
  }
}
