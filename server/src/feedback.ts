import { formatNetEntry, type InteractionResult } from "@zen-mcp/shared";
import { maskCredentials } from "@zen-mcp/shared/credential-redact";

// Masks before cutting, so a key keeps its real last four instead of the four characters that
// happened to sit at the cut. The response-level mask in tools.ts would still catch the cut
// version; this only makes the visible tail the true one.
export function truncateOneLine(value: string | undefined, maxLen: number): string {
  if (!value) return "";
  const oneLine = maskCredentials(value).replace(/\s+/g, " ").trim();
  if (oneLine.length <= maxLen) return oneLine;
  return oneLine.slice(0, maxLen - 3) + "...";
}

export interface FeedbackOptions {
  /** The action was a click, so it may have started a page load that has not committed yet. */
  click?: boolean;
}

// The extension reads the tab the instant the action returns (`collectFeedback`), which is
// before a full page load commits: a click on a real link reports the page it LEFT, with
// navigated=false. Printed as a bare `page:` line that reads as "the click did nothing", and a
// model that believes it clicks again - on a write surface, a double submit. So a click's line
// says when it was read, and an unchanged one says why that proves nothing yet. The note is
// conditional on purpose: most clicks are buttons that never navigate, and an unconditional
// "wait_for" after each of them would buy a model turn per click for nothing.
export function feedbackLine(r: InteractionResult, opts: FeedbackOptions = {}): string {
  const fb = r.feedback;
  // The click still reached the element, so this is a note, not a failure - but it is the
  // explanation for a click that appears to do nothing.
  const covered = r.occludedBy
    ? `\ncovered by ${truncateOneLine(r.occludedBy, 80)} - the element got the click, but a page in a modal state may ignore it; dismiss the overlay if nothing happened`
    : "";
  // Not truncated: a cut URL is useless, and the caller's next step is to open this one.
  const newTab = r.opensNewTab
    ? `\nopens in a new tab: ${r.opensNewTab} - a synthetic click is usually stopped by the popup blocker, so if list_pages shows no new tab, open_url that address`
    : "";
  if (!fb) return `${covered}${newTab}`;
  const active = fb.activeElement
    ? ` active=${fb.activeElement.tag}${fb.activeElement.name ? ` name="${truncateOneLine(fb.activeElement.name, 60)}"` : ""}`
    : "";
  const label = opts.click ? "page right after the click" : "page";
  const net = r.network;
  const loadStarted = net?.requests.some((e) => e.type === "main_frame") ?? false;
  let pending = "";
  if (opts.click && !fb.navigated) {
    if (!net) {
      pending = "\nurl unchanged so far - if this click should load a new page, that load would not show here yet, so wait_for its url or text before concluding it did nothing";
    } else if (loadStarted) {
      pending = "\na page load started (below) - wait_for its url or text before reading the page";
    }
  }
  return `\n${label}: ${fb.title ? `"${truncateOneLine(fb.title, 80)}" ` : ""}${fb.url}${fb.navigated ? " navigated" : ""}${active}${pending}${networkLines(r, fb.url)}${covered}${newTab}`;
}

// What the click sent and how it ended, so "did the save work?" is in the click's own answer
// instead of a wait_for / get_page_text / evaluate_script(performance...) round after it.
export function networkLines(r: InteractionResult, pageUrl: string): string {
  const net = r.network;
  if (!net) return "";
  if (net.requests.length === 0) return "\nrequests: none started within 250ms of the click";
  const lines = net.requests.map((e) => `\n  ${formatNetEntry(e, pageUrl)}`).join("");
  const tail = [
    net.pending ? `${net.pending} still pending after 3s (get_network_requests to check again)` : "",
    net.more ? `${net.more} more not listed (get_network_requests)` : "",
  ].filter(Boolean).join("; ");
  return `\nrequests this click sent:${lines}${tail ? `\n  ${tail}` : ""}`;
}
