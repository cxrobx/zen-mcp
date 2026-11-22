// Network capture: a per-tab ring of request METADATA from webRequest (observe-only, no
// blocking, no headers, no bodies). It answers two questions an agent otherwise answers by
// hand-rolling performance.getEntries() in evaluate_script or by re-reading the page:
// "what did that click send, and did it succeed?" (watchAfter, attached to click results) and
// "what has this page been calling?" (network.list).
import { type ActionNetwork, type NetEntry, type NetworkListParams, type NetworkListResult, redactUrl } from "@zen-mcp/shared";

const PER_TAB = 150;
// Resource types worth an agent's attention. Images, scripts, styles, fonts and media are the
// page assembling itself; they would bury the one POST that matters.
const TYPES: browser.webRequest.ResourceType[] = ["xmlhttprequest", "main_frame", "sub_frame", "beacon", "ping", "websocket"];

let seq = 0;
const byTab = new Map<number, { entries: NetEntry[]; dropped: number }>();
// webRequest reuses one requestId across redirect hops; this points at the live hop's entry.
const live = new Map<string, NetEntry>();

function push(tabId: number, entry: NetEntry): void {
  let ring = byTab.get(tabId);
  if (!ring) {
    ring = { entries: [], dropped: 0 };
    byTab.set(tabId, ring);
  }
  ring.entries.push(entry);
  if (ring.entries.length > PER_TAB) {
    ring.entries.shift();
    ring.dropped++;
  }
}

function finish(requestId: string, patch: Partial<NetEntry>, keepLive = false): void {
  const e = live.get(requestId);
  if (!e) return;
  Object.assign(e, patch, { endedAt: e.endedAt ?? Date.now() });
  if (!keepLive) live.delete(requestId);
}

let started = false;

export function startNetworkCapture(): void {
  if (started || !browser.webRequest) return;
  started = true;
  const filter: browser.webRequest.RequestFilter = { urls: ["<all_urls>"], types: TYPES };
  browser.webRequest.onBeforeRequest.addListener((d) => {
    if (d.tabId < 0) return;
    const entry: NetEntry = { seq: ++seq, method: d.method, url: redactUrl(d.url), type: d.type, startedAt: Math.round(d.timeStamp) || Date.now() };
    live.set(d.requestId, entry);
    push(d.tabId, entry);
  }, filter);
  browser.webRequest.onBeforeRedirect.addListener((d) => {
    finish(d.requestId, { status: d.statusCode, redirectedTo: redactUrl(d.redirectUrl), endedAt: Math.round(d.timeStamp) });
  }, filter);
  browser.webRequest.onCompleted.addListener((d) => {
    finish(d.requestId, { status: d.statusCode, fromCache: d.fromCache || undefined, endedAt: Math.round(d.timeStamp) });
  }, filter);
  browser.webRequest.onErrorOccurred.addListener((d) => {
    finish(d.requestId, { error: d.error, endedAt: Math.round(d.timeStamp) });
  }, filter);
  browser.tabs.onRemoved.addListener((tabId) => {
    byTab.delete(tabId);
  });
}

export function currentSeq(): number {
  return seq;
}

export function listNetwork(p: NetworkListParams): NetworkListResult {
  const ring = byTab.get(p.tabId);
  const limit = Math.max(1, Math.min(100, p.limit ?? 20));
  const needle = p.match?.toLowerCase();
  const all = (ring?.entries ?? []).filter((e) => (p.sinceSeq === undefined || e.seq > p.sinceSeq) && (!needle || e.url.toLowerCase().includes(needle)));
  return { tabId: p.tabId, entries: all.slice(-limit).map((e) => ({ ...e })), matched: all.length, seq, dropped: ring?.dropped ?? 0 };
}

// After a click: give the page a moment to start a request, then wait for what it started to
// finish, capped, so "did the save work?" is answered by the click's own result. A click that
// starts nothing costs FIRST_REQUEST_MS; most buttons that save start their fetch well inside it.
// An empty result is still returned: "watched, nothing started" is the fact that lets the
// server drop its "a load may not show yet" note.
const FIRST_REQUEST_MS = 250;
const SETTLE_CAP_MS = 3_000;
const POLL_MS = 50;
const LISTED = 8;

export async function watchAfter(tabId: number, sinceSeq: number): Promise<ActionNetwork> {
  const begin = Date.now();
  const since = () => (byTab.get(tabId)?.entries ?? []).filter((e) => e.seq > sinceSeq);
  while (since().length === 0 && Date.now() - begin < FIRST_REQUEST_MS) {
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
  if (since().length === 0) return { requests: [], pending: 0, more: 0 };
  while (since().some((e) => e.endedAt === undefined) && Date.now() - begin < SETTLE_CAP_MS) {
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
  const got = since();
  return {
    requests: got.slice(0, LISTED).map((e) => ({ ...e })),
    pending: got.filter((e) => e.endedAt === undefined).length,
    more: Math.max(0, got.length - LISTED),
  };
}
