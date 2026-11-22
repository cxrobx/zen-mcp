/**
 * Network capture: what a tab's page asked the network for, as metadata only. The extension
 * records it from webRequest (method, URL, type, status, timing) and never headers or bodies,
 * so cookies, Authorization and response data are not captured at all. Query values whose
 * key names a credential are masked before the entry leaves the browser.
 */

export interface NetEntry {
  /** Monotonic across the extension's life; "since an action" means seq > the action's start. */
  seq: number;
  method: string;
  /** Redacted (sensitive query values masked, fragment dropped). */
  url: string;
  /** webRequest resource type: xmlhttprequest (fetch and XHR), main_frame, sub_frame, beacon, ping, websocket. */
  type: string;
  startedAt: number;
  endedAt?: number;
  status?: number;
  /** Set when the request failed outright (DNS, CORS, aborted, blocked). */
  error?: string;
  /** Set when this hop was a redirect; the next hop is its own entry. */
  redirectedTo?: string;
  fromCache?: boolean;
}

export interface NetworkListParams {
  tabId: number;
  /** Only entries with seq greater than this. */
  sinceSeq?: number;
  /** Case-insensitive substring of the URL. */
  match?: string;
  /** Newest N after filtering (default 20, max 100). */
  limit?: number;
}

export interface NetworkListResult {
  tabId: number;
  entries: NetEntry[];
  /** Entries matched before `limit` cut them. */
  matched: number;
  /** The highest seq handed out so far, so a caller can ask "since now" next time. */
  seq: number;
  /** Entries this tab's buffer has already dropped (it keeps the newest 150). */
  dropped: number;
}

/** What a click reports about the requests it set off (InteractionResult.network). */
export interface ActionNetwork {
  requests: NetEntry[];
  /** Started but not finished when the click returned. */
  pending: number;
  /** Requests beyond the ones listed. */
  more: number;
}

// A query key that names a credential or one-time secret, matched on whole words of the key
// (split on _ - . and camelCase), so access_token, apiKey and X-Amz-Signature mask while
// keyword, side and passenger don't. The value is masked whatever it looks like;
// maskCredentials in the server still runs on every line too.
const SENSITIVE_WORDS = new Set([
  "token", "key", "apikey", "secret", "password", "passwd", "pass", "pwd", "sig", "signature",
  "auth", "authorization", "session", "sessionid", "sid", "jwt", "code", "otp", "nonce",
  "credential", "credentials", "ticket", "hash",
]);

export function isSensitiveKey(key: string): boolean {
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[\s_\-.]+/)
    .some((w) => SENSITIVE_WORDS.has(w.toLowerCase()));
}

export function redactUrl(raw: string): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return raw.split("#")[0] ?? raw;
  }
  u.hash = "";
  if (u.username || u.password) {
    u.username = "";
    u.password = "";
  }
  const params = [...u.searchParams.keys()];
  if (params.some(isSensitiveKey)) {
    const next = new URLSearchParams();
    for (const [k, v] of u.searchParams) next.append(k, isSensitiveKey(k) && v ? "…" : v);
    // Built by hand: assigning u.search would percent-encode the mask back into %E2%80%A6.
    return `${u.origin}${u.pathname}?${next.toString().replace(/%E2%80%A6/g, "…")}`;
  }
  return u.toString();
}

/** One line per entry, shared by click feedback and get_network_requests. */
export function formatNetEntry(e: NetEntry, pageUrl?: string, now = Date.now()): string {
  let shown = e.url;
  try {
    const u = new URL(e.url);
    const page = pageUrl ? new URL(pageUrl) : null;
    shown = page && page.origin === u.origin ? `${u.pathname}${u.search}` : `${u.host}${u.pathname}${u.search}`;
  } catch {
    // keep the raw redacted string
  }
  // URL getters percent-encode the redaction mask; show it as the … it is.
  shown = shown.replace(/%E2%80%A6/gi, "…");
  if (shown.length > 160) shown = `${shown.slice(0, 157)}...`;
  const outcome = e.error
    ? `failed (${e.error})`
    : e.redirectedTo
      ? `${e.status ?? "3xx"} redirect`
      : typeof e.status === "number"
        ? String(e.status)
        : "pending";
  const ms = (e.endedAt ?? now) - e.startedAt;
  const kind = e.type === "xmlhttprequest" ? "" : ` [${e.type}]`;
  return `${e.method} ${shown} -> ${outcome} (${ms}ms${e.fromCache ? ", cache" : ""})${kind}`;
}
