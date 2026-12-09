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

const MENTIONS_LOGIN = /password|:autofill|autocomplete/i;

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
  if (!MENTIONS_LOGIN.test(code)) return "";
  return containsEmptyPassword(result) ? AUTOFILL_PENDING_HINT : "";
}
