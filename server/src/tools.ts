import { type AgentAction, AgentModeController, agentModeShape, loadAgentModeConfig, widenedAgentModeKeys } from "./agent-mode.js";
import { setTimeout as sleep } from "node:timers/promises";
import { canonicalUrl, SessionNavTracker } from "./nav-session.js";
import { viewportText } from "./viewport-ocr.js";
import { createHash } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  planNavPause, redactUrl, type HumanNavOptions, type ResolveLinkResult,
  planTypingSequence, splitTypingChunks, HUMAN_MAX_CALL_MS, scrollPlanDurationMs,
  type GetPageResult,
  type PagesListParams,
  type ClearCookiesResult,
  type ContainersListResult,
  ErrorCode,
  type EvaluateScriptResult,
  type FirefoxContainer,
  type GetCookiesResult,
  type GetPageTextResult,
  type InfoGetResult,
  type InteractionResult,
  type LocatorSpec,
  type MoveMouseResult,
  Methods,
  type NavigateHistoryDirection,
  type NavMemoryForgetResult,
  type NavMemoryFeedbackResult,
  type NavMemoryQueryResult,
  type NavMemoryStatsResult,
  type NavNote,
  type NetworkListResult,
  formatNetEntry,
  type NewPageResult,
  type PageInfo,
  type PagesListResult,
  type ReadPageResult,
  type ResolveUidResult,
  type ScreenshotPageResult,
  type SelectOptionResult,
  type SetCookiesResult,
  planReadingPause,
  type ViewportReadingStatsResult,
  planHumanScroll,
  type ScrollResult,
  type SnapshotNode,
  type StorageClearResult,
  type StorageGetResult,
  type StorageSetResult,
  type TakeSnapshotResult,
} from "@zen-mcp/shared";
import { maskCredentials } from "@zen-mcp/shared/credential-redact";
import { normalizeHost, normalizeUrl } from "@zen-mcp/shared/nav-redact";
import { type DaemonClient, RpcError } from "./daemon-client.js";
import {
  formatAvailableContainers,
  resolveContainerByName,
} from "./container.js";
import { ZenToolError } from "./errors.js";
import { type FeedbackOptions, feedbackLine, truncateOneLine } from "./feedback.js";
import { continueCursor, withResponseBudget } from "./response-budget.js";
import { LOGIN_STATE_PROBE, parseLoginState, reviewLoginCheck } from "./autofill-hint.js";
import { parseLocator } from "./locator.js";
import { type TrustedClickResult, type TrustedTarget, trustedClick, trustedScroll, trustedType, trustedHover, withTrustedFocus, trustedKey, trustedMoveMouse, xpathLiteral, tooLongForOneCall } from "./trusted.js";
import { useSavedLogin } from "./saved-login.js";
import {
  GOAL_DEFAULT_MAX_STEPS,
  GOAL_DEFAULT_MIN_CONFIDENCE,
  GOAL_MAX_STEPS,
  formatGoalResult,
  runGoal,
} from "./goal.js";
import {
  INTERACTIVE_DEFAULT_LIMIT,
  INTERACTIVE_MAX_LIMIT,
  collectInteractive,
  formatInteractiveLine,
} from "./interactive.js";
import { JEV_KEY_NAME, askJev, loadJevConfig, requireJevHost, warmJev } from "./jev.js";
import { NavContext, withNavMeta } from "./nav-memory.js";
import { verifyFeedback } from "./nav-feedback.js";
import { requireSecretBinding, resolveSecret, scrubSecretValue } from "./secrets.js";
import {
  accountForContainer,
  describeRouteTable,
  displayPath,
  loadRouteTable,
  matchContainerRoute,
  matchProjectDir,
  parseUrlTarget,
  reloadRouteTable,
  unmatchedConsoleClaim,
  type RouteMatch,
  type RouteTable,
  routeSummaryLine,
} from "./routes.js";
import { isSpaceMarkerUrl, spaceMarkerUrl } from "./space-marker.js";
import {
  OPENS_TAB, SCRIPT_BLOCKED, SCRIPT_DEFAULT_TIMEOUT_MS, SCRIPT_DRAIN_MS, SCRIPT_MAX_CALLS, SCRIPT_MAX_CONCURRENT_RUNS,
  SCRIPT_MAX_OUTPUT, SCRIPT_MAX_TAB_OPENS, SCRIPT_MAX_TIMEOUT_MS, type ScriptRunContext,
  maskValue, runScriptInWorker, scriptRun, toolValue, withValue,
} from "./scripting.js";
import { type DiffCapture, decodePng, diffReport } from "./png-diff.js";

export interface ScopeRef {
  current: FirefoxContainer | null;
  requestedName?: string | null;
  resolving?: Promise<FirefoxContainer | null>;
  /** Where the session default came from, printed on every call that falls back to it. */
  source?: string;
  /** The --container flag: the default when no "projects" directory covers the session. */
  flagName?: string | null;
  /** set_default_container ran, so a table reload no longer re-derives the default. */
  pinned?: boolean;
}

/**
 * Derive the session default: the most specific "projects" directory covering the working
 * directory, else the --container flag. Runs at startup and on every table reload; an
 * explicit set_default_container pins the choice and wins over both.
 */
export function applySessionDefault(scope: ScopeRef, table: RouteTable, cwd: string): void {
  if (scope.pinned) return;
  const project = matchProjectDir(table, cwd);
  const name = project?.container ?? scope.flagName ?? null;
  const source = project
    ? `the project directory ${displayPath(project.dir)}`
    : scope.flagName
      ? "the --container flag"
      : undefined;
  if (scope.current?.name === name || (scope.current === null && scope.requestedName === name)) {
    scope.source = source;
    return;
  }
  scope.current = null;
  scope.requestedName = name;
  scope.resolving = undefined;
  scope.source = source;
}

/** What the agent is told, once per session, about choosing a container. */
export function containerInstructions(scope: ScopeRef): string {
  const fallback = scope.requestedName ?? scope.current?.name ?? null;
  const where = fallback
    ? `this session's default container, ${fallback}${scope.source ? ` (from ${scope.source})` : ""}`
    : "no container at all (Firefox's default cookie jar)";
  return [
    "Every tab opens in a Firefox container, and each container is a separate set of logins. Choose it from what you are working on, not only from the URL.",
    "- open_url sends hosts in the route table (container_routes lists them) to their container automatically.",
    `- Every other site - shared ones like Google Docs, Gmail or Stripe included - falls back to ${where}. If the page belongs to a different project or client than that, pass container to open_url or use new_page_in_container; list_containers shows the names.`,
    "- Clicks and key presses are synthetic, so a click that opens a new tab or window is popup-blocked: open_url the link's href (the click result names it), or pass trusted: true.",
    "- Each tab-open prints which rule chose the container. If it says the session default and the task belongs elsewhere, close that tab and reopen it with container.",
    "",
    "Every separate tool call is a full model turn, and those turns, not the browser, are what make browser work slow. Do the most per call:",
    "- Steps you can already name (open -> wait_for -> click -> fill -> get_page_text): send them as ONE batch call. A step that opens a tab becomes the tab for the steps after it.",
    "- Several pages to read: ONE read_urls call (background tabs, opened and closed for you).",
    "- A loop, or a step that needs an earlier result (every link on a page, each row's detail page): ONE run_script call.",
  ].join("\n");
}

export interface ServerIdentity {
  name: string;
  version: string;
  daemonUrl: string;
}

type TextContent = { type: "text"; text: string };
type ImageContent = { type: "image"; data: string; mimeType: string };
type ToolResponse = {
  isError?: boolean;
  content: Array<TextContent | ImageContent>;
};

let activeNav: NavContext | null = null;

function ok(text: string): ToolResponse {
  return { content: [{ type: "text", text }] };
}

function okWithImage(text: string, base64: string, mimeType: string): ToolResponse {
  return {
    content: [
      { type: "text", text },
      { type: "image", data: base64, mimeType },
    ],
  };
}

// Every tool's text passes through here on its way to the model: a page can show a key
// truncated while its accessible name, text or input value holds the whole thing, and the
// snapshot, the `active=` line, page text and error messages all carry that raw string. One
// choke point instead of a call per tool, so a new tool cannot forget it. Images are untouched
// here; screenshot_page masks the page itself before capturing (dom.maskCredentials).
export function redactResponse<T>(response: T): T {
  const r = response as unknown as ToolResponse | undefined;
  if (!r || !Array.isArray(r.content)) return response;
  let changed = false;
  const content = r.content.map((c) => {
    if (c.type !== "text") return c;
    const text = maskCredentials(c.text);
    if (text === c.text) return c;
    changed = true;
    return { ...c, text };
  });
  return (changed ? { ...r, content } : response) as T;
}

function withRedaction(handler: (...args: any[]) => any): (...args: any[]) => Promise<any> {
  return async (...args: any[]) => {
    const raw = await handler(...args);
    const out = redactResponse(raw);
    // A tool's machine-readable value (scripting.ts) is page-derived too: mask it the same way,
    // and carry it onto the redacted copy, which a spread would have dropped.
    const value = toolValue(raw);
    return value === undefined ? out : withValue(out, maskValue(value, maskCredentials));
  };
}

export function missingTargetHint(err: unknown): string | undefined {
  if (!(err instanceof Error)) return;
  if (/uid .+not found in snapshot|element not found|no element matched|selector .+not found/i.test(err.message)) {
    return "Target unavailable. Run take_snapshot on the intended tab, check the frame and use a fresh UID or locator. Confirm visibility before retrying.";
  }
}

/**
 * An invalid CSS selector makes the page throw a DOMException, which Firefox can't pass back
 * from executeScript, so it arrives as "result is non-structured-clonable data". Interaction
 * results are JSON strings, so a successful click never ends this way.
 */
export function unclonableHint(err: unknown): string | undefined {
  if (!(err instanceof Error) || !/non-structured-clonable/i.test(err.message)) return;
  return "Error [BAD_SELECTOR]: the page call ended in a value the browser can't pass back. With a selector, that means the CSS selector is invalid and nothing was done: fix it (see the locator grammar) or act by uid. With evaluate_script, return a JSON-serializable value.";
}

function fail(err: unknown): ToolResponse {
  const hint = missingTargetHint(err) ?? unclonableHint(err);
  if (hint) return { isError: true, content: [{ type: "text", text: hint }] };

  if (err instanceof ZenToolError) {
    return { isError: true, content: [{ type: "text", text: err.toToolText() }] };
  }
  if (err instanceof RpcError) {
    const hint =
      err.code === ErrorCode.ExtensionNotConnected || err.code === ErrorCode.ExtensionTimeout
        ? "\n\nHint: Extension may be reconnecting - retry shortly, or check that it is enabled with 'Access your data for all websites' in about:addons."
        : "";
    return { isError: true, content: [{ type: "text", text: `${err.message}${hint}` }] };
  }
  const message = err instanceof Error ? err.message : String(err);
  return { isError: true, content: [{ type: "text", text: message }] };
}

function toLocator(spec: string): LocatorSpec {
  return parseLocator(spec) as LocatorSpec;
}

// Zen Workspaces scope browser.tabs.query({}) to the ACTIVE workspace: tabs in other
// workspaces are absent from the WebExtension API, not hidden-but-listed. A pageIdx is a
// POSITION in that visible list, so a workspace switch silently re-points every index at a
// different tab. tabId addresses a tab by identity and fails loudly instead.
const WORKSPACE_NOTE =
  "Zen Workspaces scope the WebExtension tab list to the ACTIVE workspace - tabs in other workspaces are absent from the list, not merely hidden. They stay reachable by tabId (list_pages includeHidden=true enumerates them).";

const PAGE_IDX_DESC =
  "Position in the list_pages output. Convenience only: positions shift whenever a tab opens or closes, and a Zen workspace switch re-points every index at a different tab. Prefer tabId.";
const TAB_ID_DESC =
  "Durable tab handle from list_pages (tabId=NNN). Survives reordering and Zen workspace switches: a tab in another workspace is still reached by its id, in place, and only a closed tab errors. Preferred over pageIdx; pass exactly one of the two.";
const EXPECT_TAB_SET_DESC =
  "Optional guard: the tabSet fingerprint printed in the list_pages header. If the visible tab set changed since then, the call fails without acting.";

function targetShape() {
  return {
    pageIdx: z.number().int().nonnegative().optional().describe(PAGE_IDX_DESC),
    tabId: z.number().int().optional().describe(TAB_ID_DESC),
    expectTabSet: z.string().optional().describe(EXPECT_TAB_SET_DESC),
  };
}

export interface PageTarget {
  pageIdx?: number;
  tabId?: number;
  expectTabSet?: string;
}

/** A tab is visible when it sits in the active Zen workspace; an older extension reports nothing else. */
function isVisible(page: PageInfo): boolean {
  return page.inActiveWorkspace !== false;
}

/** The fingerprint always describes the VISIBLE set - hidden tabs have no position to guard. */
export function tabSetFingerprint(pages: PageInfo[]): string {
  const material = sortedPages(pages.filter(isVisible))
    .map((p) => `${p.windowId}:${p.index}:${p.tabId}`)
    .join(",");
  return createHash("sha256").update(material).digest("hex").slice(0, 8);
}

function visibleSetSuffix(pages: PageInfo[]): string {
  return `${pages.length} tab${pages.length === 1 ? "" : "s"} are currently visible (tabSet=${tabSetFingerprint(pages)}); run list_pages to re-resolve.`;
}

/**
 * Resolve a tabId: the visible set first, then - because a tabId is an identity, not a
 * position - the other Zen workspaces via pages.get. A tab found there comes back flagged
 * inActiveWorkspace: false and every id-addressed RPC reaches it in place, so this is not
 * the workspace footgun (that is pageIdx re-pointing, which stays guarded). Only a tab that
 * exists in NO workspace errors. An extension too old to answer pages.get keeps the old
 * loud failure rather than guessing.
 */
async function findTabById(daemon: DaemonClient, pages: PageInfo[], tabId: number): Promise<PageInfo> {
  const page = pages.find((p) => p.tabId === tabId);
  if (page) return page;
  let unsupported = false;
  try {
    const r = await daemon.call<GetPageResult>(Methods.PagesGet, { tabId });
    if (r.page) return r.page;
  } catch (err) {
    if (err instanceof RpcError && err.code === ErrorCode.MethodNotFound) unsupported = true;
    else throw err;
  }
  throw new ZenToolError(
    "NOT_FOUND",
    unsupported
      ? `tabId ${tabId} not found in the active workspace - it may be in another Zen workspace, and the installed extension is too old to reach it there (no pages.get). Switch workspaces or re-resolve by URL.`
      : `tabId ${tabId} not found in any Zen workspace - the tab was closed.`,
    `Nothing was done. ${unsupported ? `${WORKSPACE_NOTE} ` : ""}${visibleSetSuffix(pages)}`,
  );
}

function pageByIdx(pages: PageInfo[], pageIdx: number): PageInfo {
  const page = pages[pageIdx];
  if (page) return page;
  throw new ZenToolError(
    "NOT_FOUND",
    `pageIdx ${pageIdx} out of range; ${pages.length} pages currently visible`,
    `pageIdx is a position in the visible tab list, not a tab identity - it shifts when tabs open or close and when the Zen workspace changes. Prefer tabId. ${visibleSetSuffix(pages)}`,
  );
}

async function resolveTarget(daemon: DaemonClient, target: PageTarget): Promise<PageInfo> {
  const hasIdx = typeof target.pageIdx === "number";
  const hasTabId = typeof target.tabId === "number";
  if (hasIdx && hasTabId) {
    throw new ZenToolError(
      "BAD_INPUT",
      "provide exactly one of pageIdx or tabId, not both",
      "tabId addresses a tab by identity; pageIdx is positional. They can disagree.",
    );
  }
  if (!hasIdx && !hasTabId) {
    throw new ZenToolError(
      "BAD_INPUT",
      "provide one of pageIdx or tabId",
      "Both come from list_pages. tabId is the durable handle and is preferred.",
    );
  }
  const pages = await listPages(daemon);
  if (typeof target.expectTabSet === "string" && target.expectTabSet.length > 0) {
    const actual = tabSetFingerprint(pages);
    if (actual !== target.expectTabSet) {
      throw new ZenToolError(
        "STALE",
        `tab set changed: expected tabSet=${target.expectTabSet}, visible set is tabSet=${actual}`,
        `Nothing was done. A tab opened or closed, or the Zen workspace switched. ${WORKSPACE_NOTE} Re-run list_pages and retry.`,
      );
    }
  }
  return hasTabId
    ? findTabById(daemon, pages, target.tabId as number)
    : pageByIdx(pages, target.pageIdx as number);
}

function formatSnapshotTree(node: SnapshotNode | null, indent = 0): string {
  if (!node) return "(empty tree)";
  const pad = "  ".repeat(indent);
  const parts: string[] = [`${node.tag}#${node.uid}`];
  if (node.role) parts.push(`role=${node.role}`);
  if (node.name) parts.push(`name=${JSON.stringify(node.name)}`);
  if (node.text) parts.push(`text=${JSON.stringify(node.text)}`);
  if (node.value) parts.push(`value=${JSON.stringify(node.value)}`);
  if (node.href) parts.push(`href=${node.href}`);
  if (node.isIframe) parts.push(node.crossOrigin ? "iframe(cross-origin)" : "iframe");
  const lines = [`${pad}${parts.join(" ")}`];
  for (const child of node.children) lines.push(formatSnapshotTree(child, indent + 1));
  return lines.join("\n");
}

/**
 * Features the benchmark can switch off to measure them (ZEN_MCP_DISABLE=screenshot_diff,network).
 * Off means the tool surface looks as it did before the feature: no parameter, no tool, no line.
 * screenshot_diff is off unless ZEN_MCP_ENABLE names it: it failed its off/on benchmark
 * (2026-11-22, docs/feature-benchmark.md) - agents never used it - so it is kept but hidden,
 * the way navigate_goal was.
 */
const OFF_BY_DEFAULT = new Set(["screenshot_diff"]);

export function featureOff(name: "screenshot_diff" | "network"): boolean {
  const list = (v: string | undefined) => (v ?? "").split(",").map((s) => s.trim());
  if (list(process.env.ZEN_MCP_DISABLE).includes(name)) return true;
  return OFF_BY_DEFAULT.has(name) && !list(process.env.ZEN_MCP_ENABLE).includes(name);
}

// Last diff capture per tab, this session only. A few tabs is plenty; each is a raw RGBA frame.
const DIFF_CAPTURES = new Map<number, DiffCapture>();
const DIFF_CAPTURE_TABS = 6;

function rememberDiffCapture(tabId: number, cap: DiffCapture): void {
  DIFF_CAPTURES.delete(tabId);
  DIFF_CAPTURES.set(tabId, cap);
  while (DIFF_CAPTURES.size > DIFF_CAPTURE_TABS) {
    const oldest = DIFF_CAPTURES.keys().next().value;
    if (oldest === undefined) break;
    DIFF_CAPTURES.delete(oldest);
  }
}

function dataUrlToBase64(dataUrl: string): string {
  const idx = dataUrl.indexOf(",");
  if (idx === -1) return dataUrl;
  return dataUrl.slice(idx + 1);
}

function dataUrlMimeType(dataUrl: string): string {
  const match = /^data:([^;,]+)[;,]/.exec(dataUrl);
  return match?.[1] ?? "image/jpeg";
}

function sortedPages(pages: PageInfo[]): PageInfo[] {
  return [...pages].sort((a, b) => {
    if (a.windowId !== b.windowId) return a.windowId - b.windowId;
    return a.index - b.index;
  });
}

/** "none" selects the tabs with no container; anything else is an exact container name. */
function matchesContainerFilter(page: PageInfo, filter: string): boolean {
  if (filter.toLowerCase() === "none") return page.containerName === null;
  return (page.containerName ?? "").toLowerCase() === filter.toLowerCase();
}

function formatHiddenPages(hidden: PageInfo[], containerFilter?: string): string {
  const shown = containerFilter ? hidden.filter((p) => matchesContainerFilter(p, containerFilter)) : hidden;
  if (shown.length === 0) return "";
  const scope = containerFilter ? ` (${shown.length} of ${hidden.length} after the container filter)` : "";
  const header = `${hidden.length} more tab${hidden.length === 1 ? "" : "s"} in other Zen workspaces${scope} - no [n] position; address by tabId. Reads and DOM tools reach them in place; select_page or active=true makes Zen switch to that workspace.`;
  const lines = shown.map((page) => {
    const container = page.containerName ?? "no container";
    const title = page.title ? ` "${page.title}"` : "";
    return `  [-] tabId=${page.tabId} ${page.url}${title} (${container})${page.discarded ? " [unloaded]" : ""}`;
  });
  return `\n${header}\n${lines.join("\n")}`;
}

function formatPageList(all: PageInfo[], containerFilter?: string): string {
  // The fingerprint and the [n] positions always describe the FULL visible set: filtering is
  // a display convenience and must not renumber indexes that other tools resolve positionally.
  // Hidden (other-workspace) tabs are listed after, positionless.
  const pages = all.filter(isVisible);
  const fingerprint = tabSetFingerprint(pages);
  const entries = pages.map((page, index) => ({ page, index }));
  const shown = containerFilter
    ? entries.filter((entry) => matchesContainerFilter(entry.page, containerFilter))
    : entries;
  const scopeNote = containerFilter
    ? `\nShowing ${shown.length} of ${pages.length} - container filter "${containerFilter}". Positions and tabSet still describe the full visible set.`
    : "";
  const header = `${pages.length} tab${pages.length === 1 ? "" : "s"} visible in the active Zen workspace · tabSet=${fingerprint}\nAddress tabs by tabId (durable); [n] is a position in this listing and shifts when tabs open, close, or the workspace changes.${scopeNote}`;
  const hiddenText = formatHiddenPages(all.filter((p) => !isVisible(p)), containerFilter);
  if (shown.length === 0) return `${header}\n(no pages)${hiddenText}`;
  const lines = shown.map(({ page, index }) => {
    const marker = page.active ? "*" : " ";
    const container = page.containerName ?? "no container";
    const title = page.title ? ` "${page.title}"` : "";
    return `${marker} [${index}] tabId=${page.tabId} ${page.url}${title} (${container})`;
  });
  return `${header}\n${lines.join("\n")}${hiddenText}`;
}

/**
 * Visible tabs in (windowId, index) order, then - with includeHidden - the other workspaces'
 * tabs by tabId (their index is stale, so it must not order anything). Callers that index
 * positionally filter with isVisible first.
 */
async function listPages(daemon: DaemonClient, includeHidden = false): Promise<PageInfo[]> {
  const params: PagesListParams | undefined = includeHidden ? { includeHidden: true } : undefined;
  const result = await daemon.call<PagesListResult>(Methods.PagesList, params);
  const visible = sortedPages(result.pages.filter(isVisible));
  const hidden = result.pages.filter((p) => !isVisible(p)).sort((a, b) => a.tabId - b.tabId);
  activeNav?.observePages(visible);
  return [...visible, ...hidden];
}

async function resolveScopeContainer(
  daemon: DaemonClient,
  name: string,
): Promise<FirefoxContainer> {
  const result = await daemon.call<ContainersListResult>(Methods.ContainersList);
  try {
    return resolveContainerByName(result.containers, name);
  } catch (err) {
    throw new ZenToolError(
      "BAD_INPUT",
      (err as Error).message,
      `Available containers: ${formatAvailableContainers(result.containers)}`,
    );
  }
}

async function resolveScopeOnce(
  daemon: DaemonClient,
  scope: ScopeRef,
): Promise<FirefoxContainer | null> {
  if (scope.current) return scope.current;
  if (!scope.requestedName) return null;
  if (!scope.resolving) {
    const name = scope.requestedName;
    scope.resolving = resolveScopeContainer(daemon, name).then((container) => {
      // A table reload can re-derive the default while this is in flight; keep the newer one.
      if (scope.requestedName === name) {
        scope.current = container;
        scope.requestedName = null;
        scope.resolving = undefined;
      }
      return container;
    });
  }
  try {
    return await scope.resolving;
  } catch (err) {
    scope.resolving = undefined;
    throw err;
  }
}

/** No container at all is Firefox's default cookie jar, which tabs report by this id. */
const DEFAULT_COOKIE_STORE = "firefox-default";

interface ContainerDecision {
  container: FirefoxContainer | null;
  /** Why this container was chosen, printed on every tab-opening call. */
  reason: string;
  /** True when a host rule decided it (as opposed to the session default). */
  routed: boolean;
  /** Present when the table has an equal-specificity conflict worth surfacing. */
  warning?: string;
  /** Identity the config expects to be signed in here. Advisory - see accountNote. */
  expectedAccount?: string;
  /** Set when no host rule decided: a nudge to override when the task says otherwise. */
  hint?: string;
}

function decisionLine(decision: ContainerDecision): string {
  if (!decision.container) {
    return `container: none (Firefox default cookie jar) - ${decision.reason}`;
  }
  return `container: ${decision.container.name} (${decision.container.cookieStoreId}) via ${decision.reason}`;
}

/**
 * Advisory, and worded to stay that way. The table decides the cookie jar, but one jar
 * routinely holds several signed-in accounts and nothing here can see which row gets
 * clicked on a provider's account chooser - so this is a reminder to check, not a guard.
 */
function accountNote(decision: ContainerDecision): string | null {
  if (!decision.expectedAccount) return null;
  return `expected account: ${decision.expectedAccount} (from the route table; verify it at the account chooser)`;
}

function cookieStoreOf(decision: ContainerDecision): string {
  return decision.container?.cookieStoreId ?? DEFAULT_COOKIE_STORE;
}

/**
 * A tab reports about:blank until its first navigation commits, so an open_url issued
 * seconds after another would not see the tab it just opened and would duplicate it. Keep a
 * short-lived record of what this session asked each tab to load and treat that as the tab's
 * URL while it is still blank. Only tabs this process drove are ever in here.
 */
const PENDING_URL_TTL_MS = 30_000;
const PENDING_URL_MAX = 64;
const pendingUrls = new Map<number, { url: string; at: number }>();

function rememberPendingUrl(tabId: number, url: string): void {
  const now = Date.now();
  pendingUrls.set(tabId, { url, at: now });
  if (pendingUrls.size <= PENDING_URL_MAX) return;
  for (const [id, entry] of pendingUrls) {
    if (now - entry.at > PENDING_URL_TTL_MS) pendingUrls.delete(id);
  }
  // Still oversized after dropping expired entries: evict oldest-first (Map keeps insertion order).
  while (pendingUrls.size > PENDING_URL_MAX) {
    const oldest = pendingUrls.keys().next();
    if (oldest.done) break;
    pendingUrls.delete(oldest.value);
  }
}

function effectivePageUrl(page: PageInfo): string {
  // A container tab sits on its space marker (space-marker.ts) until the real load commits.
  if (page.url && page.url !== "about:blank" && !isSpaceMarkerUrl(page.url)) return page.url;
  const pending = pendingUrls.get(page.tabId);
  if (!pending || Date.now() - pending.at > PENDING_URL_TTL_MS) return page.url;
  return pending.url;
}

/**
 * How a matched rule is named in transcript text. A console rule's pattern already reads as
 * a phrase and carries its own quotes (`console "search.google.com" + "pocketbuddy.org"`),
 * so only a bare host pattern gets wrapped. Every site that mentions a rule must use this -
 * these lines are the whole reason a wrong jar is diagnosable from the transcript.
 */
function ruleText(match: RouteMatch): string {
  return match.token ? match.pattern : `route "${match.pattern}"`;
}

function sameHostAndPort(pageUrl: string, target: { host: string; port: string }): boolean {
  const parsed = parseUrlTarget(pageUrl);
  if (!parsed) return false;
  return parsed.host === target.host && parsed.port === target.port;
}

/**
 * An empty snapshot because the in-page walk THREW is a bug in the walk, not a page without
 * controls, and the two are indistinguishable from the outside - which is exactly how one
 * unescaped id on a Wikipedia heading read as "this page has no interactive elements" for a
 * page with 2,465 of them. Say which it is.
 */
function snapshotErrorText(message: string): string {
  return `the in-page snapshot walk threw and produced nothing: ${message}. This is a bug in the snapshot code, not an empty page - report it rather than concluding the page has no controls.`;
}

const TRUSTED_DESCRIPTION = {
  type: "Opt-in: focus Zen and click the field, then post real macOS keystrokes. Requires Accessibility. Leave Zen in front until typing finishes.",
  hover: "Opt-in: move the real OS cursor to trigger CSS :hover, with an optional real click.",
  click: "Opt-in: post ONE real OS-level click (isTrusted: true) instead of a synthetic one, for controls that ignore synthetic events (Material dropdowns, a button that opens a popup window).",
  move: "Opt-in: move the real OS cursor without clicking (isTrusted: true).",
};

function trustedMouseDescription(action: keyof typeof TRUSTED_DESCRIPTION): string {
  return TRUSTED_DESCRIPTION[action] +
    " It brings this tab and its window to the front, moves the real cursor for a moment and puts it back, and hands focus back to the app that had it. It refuses, " +
    (action === "click" ? "clicking nothing" : "without moving") +
    ", if the element is covered, moves, or Zen is not frontmost. Needs the native helper (native/build.sh) and macOS Accessibility. Leave unset for normal background use.";
}

const peek = z.array(z.string()).max(6).optional().describe(
  "Briefly hover over these locators in order along curved paths before the final target.",
);

const humanClickShape = {
  peek,
  human: z.boolean().optional().describe("Vary the click point, approach and timing. Does not enable trusted input."),
  humanOptions: z.object({
    spread: z.number().min(0).max(1).optional(),
    margin: z.number().min(0).max(0.5).optional(),
    preDwellMs: z.number().int().min(0).max(1000).optional(),
    holdMs: z.number().int().min(0).max(1000).optional(),
    move: z.boolean().optional(),
    durationMs: z.number().int().min(0).max(5000).optional(),
    overshoot: z.boolean().optional(),
    seed: z.number().int().optional(),
  }).optional().describe("Only used with human: true. Margin and spread are fractions of the box and usable span."),
};

const hoverShape = {
  peek,
  human: z.boolean().optional().describe("Approach a varied point and dwell with small cursor movements."),
  humanOptions: humanClickShape.humanOptions.unwrap().omit({ preDwellMs: true }).extend({
    // The native helper limits the entire move path, including the dwell, to five seconds.
    durationMs: z.number().int().min(0).max(4000).optional(),
    dwellMs: z.number().int().min(0).max(1000).optional(),
    drift: z.boolean().optional().describe("Allow small synthetic cursor movements during the dwell."),
  }).optional(),
  select: z.boolean().optional().describe("After hovering and dwelling on the target, click/select it."),
  trusted: z.boolean().optional().describe(trustedMouseDescription("hover")),
};

type MouseRequest = {
  trusted?: boolean; human?: boolean; peek?: string[]; select?: boolean;
  humanOptions?: z.infer<typeof hoverShape.humanOptions> | z.infer<typeof humanClickShape.humanOptions>;
};

function noteLine(note?: string): string {
  return note ? "\n" + note : "";
}

async function mouseAction(
  resolution: Awaited<ReturnType<AgentModeController["resolveInteraction"]>>,
  sessionNav: SessionNavTracker,
  daemon: DaemonClient, page: PageInfo, target: TrustedTarget, label: string,
  action: "click" | "hover", opts: MouseRequest, timeoutMs?: number,
): Promise<ToolResponse> {
  const { tabId } = page;
  const stops = (opts.peek ?? []).map(toLocator);
  const prefix = stops.length ? `peeked ${stops.length} item${stops.length === 1 ? "" : "s"}, ` : "";
  const clicking = action === "click";
  const human = opts.human || stops.length ? opts.humanOptions ?? true : undefined;
  type HoverDetails = Pick<InteractionResult, "dwellMs" | "hoverPoint" | "selected">;
  const describeHover = (r: HoverDetails) =>
    landed({ clickPoint: r.hoverPoint }) + (r.dwellMs === undefined ? "" : ` dwell=${r.dwellMs}ms`) +
    (r.selected ? " selected" : "");
  const { useTrusted, note, ...continuity } = resolution;
  if (useTrusted) {
    const run = async (): Promise<TrustedClickResult & HoverDetails> => {
      for (const locator of stops)
        await trustedHover(daemon, tabId, { locator }, timeoutMs, { ...continuity, human: true, dwellMs: 200, keepFront: true });
      const keepFront = continuity.keepFront || stops.length > 0;
      return clicking
        ? trustedClick(daemon, tabId, target, timeoutMs, { ...continuity, human, keepFront })
        : trustedHover(daemon, tabId, target, timeoutMs, { ...continuity, human, keepFront, select: opts.select });
    };
    const r = stops.length && !continuity.keepFront ? await withTrustedFocus(run, continuity.tracker) : await run();
    if (clicking) return ok(prefix + trustedText(label, r));
    const details = describeHover(r);
    const opened = r.opened.map(p => `\nopened: tabId=${p.tabId} ${p.url} "${p.title}"`).join("");
    return ok(`${prefix}trusted hover on ${label}${details}${r.restoredFocus ? " (focus handed back)" : ""}${opened}`);
  }
  for (const locator of stops) {
    await daemon.call(Methods.DomHoverByLocator, {
      tabId, locator, timeoutMs, human: { dwellMs: 200 },
    });
  }
  const uid = "uid" in target;
  const method = clicking ? (uid ? Methods.DomClick : Methods.DomClickByLocator)
    : (uid ? Methods.DomHover : Methods.DomHoverByLocator);
  const select = opts.select === true;
  const r = await daemon.call<InteractionResult>(method, {
    tabId, ...target, timeoutMs,
    ...(select ? { human: { ...opts.humanOptions, select: true } } : human ? { human } : {}),
    ...(clicking || select ? { watchNetwork: !featureOff("network") } : {}),
  });
  const what = label + (uid ? ` on tabId=${tabId}` : "");
  const text = clicking ? `clicked ${what}${landed(r)}` : `hovered ${what}${describeHover(r)}`;
  return okWithFeedback(sessionNav, page, prefix + text + noteLine(note), r, clicking || select ? { click: true } : undefined);
}

function landed({ clickPoint }: Pick<InteractionResult, "clickPoint">): string {
  return clickPoint ? ` at (${clickPoint.relX.toFixed(3)}, ${clickPoint.relY.toFixed(3)})` : "";
}

function trustedText(what: string, r: TrustedClickResult): string {
  const opened = r.opened.map((p) => `\nopened: tabId=${p.tabId} ${p.url} "${p.title}"`).join("");
  return `trusted click on ${what}${landed(r)}${r.matchedTag ? ` <${r.matchedTag.toLowerCase()}>` : ""}; page: ${r.url}${r.restoredFocus ? " (focus handed back)" : ""}${opened}`;
}

const TRUSTED_KEY_DESCRIPTION =
  "Opt-in: post ONE real OS-level key press (isTrusted: true), so the browser's own handling runs too: Tab moves focus, Enter submits, ArrowDown/Enter drive a listbox. With selector, the element gets a trusted click first (that is how a person focuses it); without, the key goes to whatever has focus in this tab. Same costs and refusals as trusted click; Cmd+Q and Cmd+Opt+Esc are refused. Leave unset for normal background use.";

function okWithFeedback(sessionNav: SessionNavTracker | undefined, page: PageInfo, text: string, r: InteractionResult, opts?: FeedbackOptions): ToolResponse {
  if (sessionNav && r.feedback?.navigated && r.feedback.url) {
    sessionNav.recordTabSelected(page.tabId, effectivePageUrl(page), page.title,
      { cookieStoreId: page.cookieStoreId, containerName: page.containerName });
    sessionNav.recordVisit({ tabId: page.tabId, url: r.feedback.url, title: r.feedback.title, source: "interaction" });
  }
  return withNavMeta(ok(`${text}${feedbackLine(r, opts)}`), {
    ...(r.feedback?.url ? { url: r.feedback.url } : {}),
    ...(r.feedback?.navigated ? { navigated: true } : {}),
  });
}

// Controls, not content: a count of these holding still is the "done rendering" signal that
// survives clocks, spinners and streaming text, which keep innerText moving forever.
const STABLE_PROBE =
  "var sel = 'a,button,input,select,textarea,summary,[role=button],[role=link],[role=tab],[role=menuitem],[role=checkbox],[role=option],[role=combobox]'; return [document.readyState, document.querySelectorAll(sel).length, document.title, (document.body && document.body.innerText || '').length, location.pathname];";
const STABLE_POLL_MS = 150;
export const STABLE_DEFAULT_MS = 500;
const GOAL_SETTLE_TIMEOUT_MS = 8_000;
// After a click, wait for the page to LEAVE the view that was clicked on, then hold briefly.
// A quiet window alone is the wrong signal on an SPA. Measured on Search Console 2026-09-18
// (scratch probe, 100ms samples after clicking "Pages"): the URL flips on the click, the
// control count wobbles at once (60 -> 58, still the Overview), a loading skeleton then holds
// a STABLE count of 84 under the old title for ~850ms, and the real page arrives with the
// title change at ~1.46s. So after a navigating click the signal is the TITLE changing
// (capped, since some pages keep a static title), followed by a short count hold; a
// same-page click (menus, panels) only gets a short change-then-hold on the count. The
// 500ms quiet window this replaced reported "stable" on the old view, and Jev then judged
// "done" against the Overview it had just left - the visible-text trace made that obvious.
// The title cap is generous on purpose: swaps measured 1.46-1.97s, and one in three ran past
// 2.5s (Google queues the route behind its data loads); a slow success beats a hand-back,
// and a page with a static title only pays the cap once per navigating click.
export const GOAL_TITLE_CHANGE_CAP_MS = 4_000;
export const GOAL_CHANGE_AFTER_CLICK_MS = 400;
export const GOAL_SETTLE_AFTER_NAV_MS = 200;
export const GOAL_SETTLE_AFTER_CLICK_MS = 150;
const GOAL_SETTLE_POLL_MS = 50;
// The post-click hold is a nicety once the change signal has fired; a live-updating page never
// grants it (one run waited the full 8s settle timeout with the right page already there).
const GOAL_POST_CLICK_HOLD_TIMEOUT_MS = 1_500;

interface PageFingerprint {
  count: number | null;
  title: string | null;
  path: string | null;
}

/** One probe: the page's identity as far as "did it change" is concerned. Errors read as unknown. */
async function pageFingerprint(daemon: DaemonClient, tabId: number): Promise<PageFingerprint | null> {
  try {
    const r = await daemon.call<EvaluateScriptResult>(Methods.DomEvaluate, { tabId, code: STABLE_PROBE });
    if (!Array.isArray(r.result)) return null;
    const [, count, title, , path] = r.result;
    return {
      count: typeof count === "number" ? count : null,
      title: typeof title === "string" ? title : null,
      path: typeof path === "string" ? path : null,
    };
  } catch {
    return null;
  }
}

/**
 * Resolve once `differs(now, before)` holds, or after `timeoutMs` (changed: false - the page
 * may be the same view, or slower than the cap). Never throws: a page that did not change is
 * a fact for the trace, not an error.
 */
async function waitForChange(
  daemon: DaemonClient,
  tabId: number,
  before: PageFingerprint | null,
  differs: (now: PageFingerprint, before: PageFingerprint) => boolean,
  timeoutMs: number,
  pollMs: number,
): Promise<{ changed: boolean; elapsedMs: number; now: PageFingerprint | null }> {
  const start = Date.now();
  if (before === null) return { changed: false, elapsedMs: 0, now: null };
  let now: PageFingerprint | null = null;
  while (Date.now() - start < timeoutMs) {
    now = await pageFingerprint(daemon, tabId);
    if (now !== null && differs(now, before)) return { changed: true, elapsedMs: Date.now() - start, now };
    await new Promise((r) => setTimeout(r, pollMs));
  }
  return { changed: false, elapsedMs: Date.now() - start, now };
}

const titleChanged = (now: PageFingerprint, before: PageFingerprint): boolean =>
  before.title !== null && now.title !== null && now.title !== before.title;
const pathChanged = (now: PageFingerprint, before: PageFingerprint): boolean =>
  before.path !== null && now.path !== null && now.path !== before.path;
const anythingChanged = (now: PageFingerprint, before: PageFingerprint): boolean =>
  now.count !== before.count || titleChanged(now, before) || pathChanged(now, before);

/**
 * Resolve once the page's interactive-control count has held for stableMs and the document
 * is past "loading". Probe errors are treated as "still changing" (evaluate fails transiently
 * mid-navigation - nav-memory recorded 16 such UNKNOWNs followed by a clean retry) and are
 * named in the timeout if they never clear. Top frame only, like every DomEvaluate caller.
 */
async function waitForStable(
  daemon: DaemonClient,
  tabId: number,
  stableMs: number,
  timeoutMs: number,
  pollMs: number = STABLE_POLL_MS,
): Promise<{ elapsedMs: number; count: number }> {
  const start = Date.now();
  const deadline = start + timeoutMs;
  let lastCount = -1;
  let since = start;
  let lastState = "unknown";
  let lastError = "";
  while (Date.now() < deadline) {
    let state = "";
    let count = -1;
    try {
      const r = await daemon.call<EvaluateScriptResult>(Methods.DomEvaluate, { tabId, code: STABLE_PROBE });
      if (Array.isArray(r.result) && typeof r.result[1] === "number") {
        state = String(r.result[0]);
        count = r.result[1];
      }
      lastError = "";
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
    const now = Date.now();
    if (count < 0 || state === "loading" || count !== lastCount) {
      lastCount = count;
      since = now;
    } else if (now - since >= stableMs) {
      return { elapsedMs: now - start, count };
    }
    if (state) lastState = state;
    await new Promise((r) => setTimeout(r, pollMs));
  }
  throw new ZenToolError(
    "TIMEOUT",
    `wait_for(stable) timed out after ${timeoutMs}ms: the interactive-control count never held for ${stableMs}ms (last count=${lastCount}, readyState=${lastState}${lastError ? `, last probe error: ${truncateOneLine(lastError, 120)}` : ""})`,
    "The page keeps re-rendering (a live list, carousel, or ticker). Wait for a specific element with condition=selector_visible or text instead.",
  );
}

function formatCookieFailures(
  failures: Array<{ name: string; domain?: string; reason: string }> | undefined,
): string {
  if (!failures || failures.length === 0) return "";
  return `\nfailed ${failures.length}: ${failures
    .map((f) => `${f.name}${f.domain ? `@${f.domain}` : ""} (${f.reason})`)
    .join(", ")}`;
}

// A deferred client may see only tool names and descriptions until schema discovery.
export function withRequiredFields(config: unknown): unknown {
  const def = config as { description?: string; inputSchema?: Record<string, z.ZodTypeAny> };
  const required = Object.entries(def.inputSchema ?? {})
    .filter(([, value]) => typeof value?.isOptional === "function" && !value.isOptional())
    .map(([key]) => key);
  if (!required.length) return config;
  return { ...def, description: `${def.description ?? ""} Required fields: ${required.join(", ")}.` };
}

export function registerTools(
  mcp: McpServer,
  daemon: DaemonClient,
  scope: ScopeRef,
  identity: ServerIdentity,
  nav: NavContext,
  agentMode = new AgentModeController(loadAgentModeConfig()),
): void {
  activeNav = nav;
  const sessionNav = new SessionNavTracker();
  function noteSelection(page: PageInfo) {
    sessionNav.recordTabSelected(page.tabId, effectivePageUrl(page), page.title,
      { cookieStoreId: page.cookieStoreId, containerName: page.containerName });
  }
  function noteNavigation(page: NewPageResult, url: string, source: string) {
    rememberPendingUrl(page.tabId, url);
    sessionNav.recordVisit({ tabId: page.tabId, url, source,
      cookieStoreId: page.cookieStoreId, containerName: page.containerName });
  }
  // Every tool's final (nav-captured, redacted) handler, by name, so `batch` runs a step exactly
  // as a direct call would: same validation, same nav capture, same redaction.
  const registry = new Map<string, BatchEntry>();
  const server = {
    registerTool(name: string, config: unknown, handler: (...args: any[]) => any): unknown {
      const wrapped = withRedaction(nav.wrap(name, handler));
      registry.set(name, batchEntry(config, wrapped));
      return (mcp.registerTool as any)(name, withRequiredFields(config), wrapped);
    },
  };
  // The nav-memory tools stay out of nav capture, but not out of redaction.
  const plain = {
    registerTool(name: string, config: unknown, handler: (...args: any[]) => any): unknown {
      const wrapped = withRedaction(handler);
      registry.set(name, batchEntry(config, wrapped));
      return (mcp.registerTool as any)(name, withRequiredFields(config), wrapped);
    },
  };

  server.registerTool(
    "set_agent_mode",
    {
      title: "Inspect or change this session's foreground input mode",
      description: "No arguments reports configuration and live focus, lock and idle state. Background (default) uses synthetic input. foreground_trusted controls the real cursor and keyboard. auto_idle does so while idle and yields on user activity. Social scope follows configured human-input sites. Explicit trusted=false and active=false override these defaults.",
      inputSchema: agentModeShape,
    },
    async (patch = {}) => {
      try {
        // The agent may narrow the mode, never widen it: trusted input stays the user's opt-in
        // (their agent-mode.json, env or CLI flag), so a prompt-injected page can't turn on the
        // real cursor and keyboard for itself.
        const widened = widenedAgentModeKeys(agentMode.getConfig(), patch);
        if (widened.length) {
          throw new ZenToolError(
            "BAD_INPUT",
            `set_agent_mode can only narrow the mode from a tool call; refused: ${widened.join(", ")}. Nothing changed.`,
            "Widening (more trusted input, wider scope, shorter idle, fallback on lock, sticky cursor/focus, foreground tabs) is the user's choice: their ~/.config/zen-mcp/agent-mode.json, ZEN_MCP_AGENT_* env or CLI flags.",
          );
        }
        agentMode.update(patch);
        const front = await agentMode.readFront().catch(() => null);
        const status = front
          ? `front=${front.bundleId || "(unknown)"} locked=${front.locked} idleSeconds=${Math.round(front.idleSeconds)}`
          : "front/lock/idle unavailable (native helper unavailable)";
        return ok(`${agentMode.summaryLine()}\n${status}`);
      } catch (err) {
        return fail(err);
      }
    },
  );

  const interaction = (page: PageInfo, action: AgentAction, explicitTrusted?: boolean) =>
    agentMode.resolveInteraction({ url: effectivePageUrl(page), nav, action, explicitTrusted });

  let routes: RouteTable = loadRouteTable();
  if (routes.error) {
    // Surfaced in get_firefox_info and container_routes too; a broken table must never look
    // like an empty one, because "empty" silently means "put it wherever the session says".
    process.stderr.write(
      JSON.stringify({
        ts: new Date().toISOString(),
        source: "server",
        message: "container route table failed to load",
        error: routes.error,
      }) + "\n",
    );
  }

  // Container names resolve to cookieStoreIds via the extension; the set changes rarely, so
  // cache per name to keep routing off the hot path.
  const containerByName = new Map<string, FirefoxContainer>();
  async function containerNamed(name: string, source: string): Promise<FirefoxContainer> {
    const hit = containerByName.get(name);
    if (hit) return hit;
    try {
      const resolved = await resolveScopeContainer(daemon, name);
      containerByName.set(name, resolved);
      return resolved;
    } catch (err) {
      const detail = err instanceof ZenToolError ? err.hint : undefined;
      throw new ZenToolError(
        "BAD_INPUT",
        `${source} names container "${name}", which does not exist in this Zen`,
        `${detail ?? ""} Nothing was opened - fix the name rather than letting the page land in the wrong cookie jar.`.trim(),
      );
    }
  }

  /**
   * Every new tab goes through here. A container tab opens at its space marker first, so a
   * generated Space Routing rule files it into the space bound to that container without
   * moving the user's view (space-marker.ts), then loads the real URL. A tab with no
   * container has no space to go to and opens directly, in whatever space is active.
   */
  async function openTab(url: string, cookieStoreId: string | undefined, active: boolean | undefined): Promise<NewPageResult> {
    // Inside run_script every tab opened on its behalf, by any tool, is owned by that run, and a
    // run that is closing opens nothing more.
    const run = scriptRun.getStore();
    if (run) {
      if (run.closing) throw new ZenToolError("BAD_INPUT", "the script has ended; no more tabs open on its behalf");
      if (++run.opens > SCRIPT_MAX_TAB_OPENS) {
        throw new ZenToolError("BAD_INPUT", `tab budget reached (${SCRIPT_MAX_TAB_OPENS} tab opens per script)`, "Read fewer pages per script, or split the work.");
      }
    }
    const params: { url: string; cookieStoreId?: string; active?: boolean } = {
      url: cookieStoreId ? spaceMarkerUrl(cookieStoreId) : url,
    };
    if (active !== undefined) params.active = active;
    if (cookieStoreId) params.cookieStoreId = cookieStoreId;
    const r = await daemon.call<NewPageResult>(Methods.PagesNew, params);
    if (run) {
      run.opened.add(r.tabId);
      if (run.closing) {
        // It arrived after the run's cleanup began: close it now rather than strand it.
        await closeOwnedTab(r.tabId);
        throw new ZenToolError("BAD_INPUT", "the script ended while this tab was opening; closed it");
      }
    }
    if (!cookieStoreId) return r;
    try {
      await daemon.call(Methods.PagesNavigate, { tabId: r.tabId, url });
    } catch (err) {
      // A marker tab left behind is an empty tab in some space the user may not be looking at.
      await closeOwnedTab(r.tabId);
      throw err;
    }
    return { ...r, url };
  }

  /**
   * Close a tab this server opened for read_urls or run_script, with the same bookkeeping as
   * close_page. True when it is gone (closed now, or already closed); false when it may still
   * be open, so the caller can say so instead of claiming success.
   */
  async function closeOwnedTab(tabId: number): Promise<boolean> {
    scriptRun.getStore()?.opened.delete(tabId);
    try {
      await daemon.call(Methods.PagesClose, { tabId });
    } catch {
      try {
        const r = await daemon.call<{ page: PageInfo | null }>(Methods.PagesGet, { tabId });
        if (r.page) return false;
      } catch {
        return false;
      }
    }
    sessionNav.recordTabClosed(tabId);
    pendingUrls.delete(tabId);
    return true;
  }

  /**
   * Which container owns this URL. Explicit argument beats a host rule beats the session
   * default (--container / set_default_container). A route that names a missing container
   * throws instead of falling back: a silent fallback is how a login lands in the wrong jar.
   */
  async function decideContainer(url: string, override?: string): Promise<ContainerDecision> {
    if (override) {
      const container = await containerNamed(override, "the container argument");
      const decision: ContainerDecision = {
        container,
        reason: "the container argument",
        routed: false,
      };
      const account = accountForContainer(routes, container.name);
      if (account) decision.expectedAccount = account;
      return decision;
    }
    const match = matchContainerRoute(routes, url);
    if (match) {
      const container = await containerNamed(match.container, ruleText(match));
      const decision: ContainerDecision = {
        container,
        reason: `${ruleText(match)} in ${routes.path}`,
        routed: true,
      };
      if (match.account) decision.expectedAccount = match.account;
      if (match.ambiguousWith) {
        decision.warning = `note: another rule of equal specificity maps this host to "${match.ambiguousWith}"; the first match won. Make one rule more specific.`;
      }
      return decision;
    }
    const claim = unmatchedConsoleClaim(routes, url);
    if (claim) {
      // A claimed console host must not fall back to the session default: landing a
      // shared dashboard in whatever jar this session happens to hold is the wrong-login
      // failure the consoles section exists to prevent.
      throw new ZenToolError(
        "NOT_FOUND",
        `console host "${claim.console}" (${routes.path}) claims this URL, but it mentions no configured container's domains or aliases (tried: ${claim.containers.join(", ")})`,
        `Nothing was opened. Consoles route by which container's identifying string appears in the URL. Pass container explicitly to override, or add the missing domain/alias to a container in ${routes.path} and reload with container_routes.`,
      );
    }
    let scoped: FirefoxContainer | null;
    const pendingName = scope.requestedName;
    try {
      scoped = await resolveScopeOnce(daemon, scope);
    } catch (err) {
      // A "projects" typo must fail as loudly as a host-rule typo: this is the jar every
      // unrouted URL in the session would have landed in.
      const detail = err instanceof ZenToolError ? err.hint : undefined;
      throw new ZenToolError(
        "BAD_INPUT",
        `the session default (from ${scope.source ?? "the session"}) names container "${pendingName}", which does not exist in this Zen`,
        `${detail ?? ""} Nothing was opened. Fix the name in ${routes.path} and reload with container_routes, or pass container explicitly.`.trim(),
      );
    }
    const hint = fallbackHint(url, scoped);
    if (scoped) {
      const decision: ContainerDecision = {
        container: scoped,
        reason: `the session default container${scope.source ? `, from ${scope.source}` : ""}`,
        routed: false,
        hint,
      };
      const account = accountForContainer(routes, scoped.name);
      if (account) decision.expectedAccount = account;
      const broken = brokenTableWarning();
      if (broken) decision.warning = broken;
      return decision;
    }
    const decision: ContainerDecision = {
      container: null,
      reason:
        routes.rules.length > 0
          ? "no host rule matched this URL and no session default container is set"
          : "no host rules are configured and no session default container is set",
      routed: false,
      hint,
    };
    const broken = brokenTableWarning();
    if (broken) decision.warning = broken;
    return decision;
  }

  /**
   * The table could not decide, so the jar is only as right as the session's default. Say
   * so where the agent reads it: the agent knows which project the task is for, and this
   * process does not.
   */
  function fallbackHint(url: string, fallback: FirefoxContainer | null): string {
    const host = parseUrlTarget(url)?.host ?? url;
    const jar = fallback ? fallback.name : "no container";
    return `no host rule covers ${host}, so this used ${jar}. If the task is for a different project or client, close it and reopen with container=<name> (list_containers).`;
  }

  /**
   * A route file this build cannot parse leaves zero rules, so every URL quietly takes the
   * session-default path - the wrong-jar landing the table exists to prevent, wearing the
   * costume of normal operation. Say it on the tab-opening call, not only in
   * container_routes, because that is where the wrong jar actually happens.
   */
  function brokenTableWarning(): string | undefined {
    if (!routes.error) return undefined;
    return `warning: the route table did not load (${routes.error}), so NO host rule could apply and this fell back to the default jar. Fix ${routes.path}, then reload with container_routes.`;
  }
  server.registerTool(
    "list_containers",
    {
      title: "List Firefox containers",
      description: "List all containers (contextual identities) in the connected Zen.",
      inputSchema: {},
    },
    async () => {
      try {
        const r = await daemon.call<ContainersListResult>(Methods.ContainersList);
        if (r.containers.length === 0) return ok("(no containers)");
        return ok(
          r.containers
            .map((c) => `- ${c.name} (${c.cookieStoreId}) [${c.color}/${c.icon}]`)
            .join("\n"),
        );
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "container_routes",
    {
      title: "Show container route table",
      description:
        "Show which Firefox container owns which domains - the rules open_url and new_page follow, loaded from the container route file. Containers declare identifying domains/aliases; console entries are shared multi-project hosts (e.g. search.google.com) routed by which container's string appears in the URL, failing loudly when none does. Pass url to see exactly how one URL resolves (rule, container, claim, or fallback), and reload=true to re-read the file after editing it.",
      inputSchema: {
        url: z.string().optional().describe("Resolve this URL against the table and report the decision."),
        reload: z.boolean().optional().describe("Re-read the route file from disk before answering."),
      },
    },
    async ({ url, reload }) => {
      try {
        if (reload) {
          routes = reloadRouteTable();
          containerByName.clear();
          applySessionDefault(scope, routes, process.cwd());
        }
        const lines = [describeRouteTable(routes)];
        if (url) {
          lines.push("");
          const match = matchContainerRoute(routes, url);
          if (match) {
            lines.push(
              match.token
                ? `${url} -> "${match.container}" via ${match.pattern} (${match.kind} host match + identifying string)`
                : `${url} -> "${match.container}" via rule "${match.pattern}" (${match.kind} host match)`,
            );
            if (match.account) {
              lines.push(
                `expected account: ${match.account} (from the route table; verify it at the account chooser)`,
              );
            }
            if (match.ambiguousWith) {
              lines.push(
                `warning: an equal-specificity rule maps it to "${match.ambiguousWith}"; the first match wins.`,
              );
            }
            // Report whether that container actually exists, since a typo here is invisible
            // until the moment a page would have been opened in the wrong jar.
            try {
              const resolved = await containerNamed(match.container, ruleText(match));
              lines.push(`container exists: ${resolved.name} (${resolved.cookieStoreId})`);
            } catch (err) {
              lines.push(err instanceof ZenToolError ? err.toToolText() : String(err));
            }
          } else {
            const claim = unmatchedConsoleClaim(routes, url);
            if (claim) {
              lines.push(
                `${url} -> CLAIMED by console host "${claim.console}" but mentions no configured container's domains/aliases (tried: ${claim.containers.join(", ")}). open_url would fail loudly. Pass container explicitly, or add the identifying string to a container.`,
              );
            } else {
              const sessionDefault = scope.current?.name ?? scope.requestedName ?? null;
              lines.push(
                `${url} -> no matching rule; falls back to ${
                  sessionDefault
                    ? `the session default container "${sessionDefault}"${scope.source ? ` (from ${scope.source})` : ""}`
                    : "no container (Firefox default cookie jar)"
                }`,
              );
            }
          }
        }
        return ok(lines.join("\n"));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "set_default_container",
    {
      title: "Set default container",
      description:
        "Set this MCP session's default Firefox container: the jar new_page and open_url use when no host rule matches. Outranks the project-directory default and --container for the rest of the session. Existing tabs are not moved.",
      inputSchema: {
        name: z.string().describe("Exact Firefox container name"),
      },
    },
    async ({ name }) => {
      try {
        scope.current = await resolveScopeContainer(daemon, name);
        scope.requestedName = null;
        scope.resolving = undefined;
        scope.pinned = true;
        scope.source = "set_default_container";
        return ok(
          `default container set to "${scope.current.name}" (${scope.current.cookieStoreId})`,
        );
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "list_pages",
    {
      title: "List pages",
      description:
        "List the open tabs, ordered by (windowId, tab.index). Every line carries tabId=NNN - that is the durable handle to pass to other tools; the bracketed [n] is only a position in this listing. Zen Workspaces scope the list to the ACTIVE workspace by default: tabs in other workspaces are not enumerated, so a workspace switch changes both the membership and the numbering. Pass includeHidden=true to also list the other workspaces' tabs (found by tabId, listed after the visible set with no position); every tool then reaches such a tab by tabId in place, and select_page or open_url active=true makes Zen switch to it. The header's tabSet fingerprint identifies the visible set and can be passed back as expectTabSet to make a later call fail rather than act on a re-pointed index. Pass container to show only one container's tabs; positions and the fingerprint still describe the full visible set.",
      inputSchema: {
        container: z
          .string()
          .optional()
          .describe('Show only tabs in this container. Exact container name, or "none" for tabs with no container.'),
        includeHidden: z
          .boolean()
          .optional()
          .describe(
            "Also list tabs in other Zen workspaces. Default false. They appear after the visible set, positionless, addressable by tabId.",
          ),
      },
    },
    async ({ container, includeHidden }) => {
      try {
        const pages = await listPages(daemon, includeHidden === true);
        return ok(formatPageList(pages, container));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "new_page",
    {
      title: "New page",
      description:
        "Open a new tab at URL, always a new one. Prefer open_url, which reuses the tab already on that host instead of stacking duplicates. Container is chosen the same way in both: a matching rule from the container route table wins, otherwise the session default (set_default_container, else the container of the project directory this session runs in, else --container). Errors without opening anything if the URL is on a configured console host (a shared multi-project host) but names no container - see container_routes. Opens in the background by default (does not steal focus); pass active=true to foreground it.",
      inputSchema: {
        url: z.string().describe("Target URL"),
        active: z
          .boolean()
          .optional()
          .describe("Foreground the new tab. Default false: opens in the background without stealing focus."),
      },
    },
    async ({ url, active }) => {
      try {
        active = await agentMode.resolveTabActive({ url, nav, explicitActive: active });
        const decision = await decideContainer(url);
        const r = await openTab(url, decision.container?.cookieStoreId, active);
        noteNavigation(r, url, "new_page");
        const cn = r.containerName ?? "no container";
        // The tab reports about:blank until the load commits; report what it was asked for.
        const lines = [`new page tabId=${r.tabId} -> ${url} (${cn})`, decisionLine(decision)];
        if (decision.warning) lines.push(decision.warning);
        if (decision.hint) lines.push(decision.hint);
        return withValue(withNavMeta(ok(lines.join("\n")), { url, navigated: true }),
          { tabId: r.tabId, url, opened: true, container: r.containerName });
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "open_url",
    {
      title: "Open URL in the owning container",
      description:
        "Configured careful sites default to a fresh background tab to preserve existing tabs. For other sites, routes it to the container that owns the domain (rules in the container route table, see container_routes), then goes to the tab already open on that host in that container instead of stacking up duplicates - focusing it if it is already at that URL, otherwise navigating it. Opens a new tab in the right container only when no such tab is visible. Route rules outrank the session default container, so a project's URL lands in that project's cookie jar from any zen-* server. On a configured console host (a shared multi-project host like a search console), routing needs the URL to name a container's domain or alias; when it names none this errors and opens nothing - pass container explicitly to override. Reuse prefers a tab in the ACTIVE Zen workspace and then looks in the other workspaces: a logged-in tab sitting in another workspace is reused in place (reads and DOM tools reach it by tabId) rather than a fresh tab landing on a login page. Stays in the background unless active=true, which on an other-workspace tab makes Zen switch to it.",
      inputSchema: {
        url: z.string().describe("Target URL"),
        container: z
          .string()
          .optional()
          .describe(
            "Exact container name, overriding both the route table and the session default. Pass it when the task belongs to a different project or client than the jar this URL would otherwise get - typically a shared site (Google Docs, Gmail, Stripe) the route table cannot route. Leave it out for hosts the table routes.",
          ),
        reuse: z
          .enum(["host", "exact", "never"])
          .optional()
          .describe(
            'How hard to look for an existing tab. "host" (default except on careful sites): reuse a tab already on that host in that container, navigating it to the URL. "exact": reuse only a tab already at that exact URL. "never" (default on careful sites): always open a new tab.',
          ),
        active: z
          .boolean()
          .optional()
          .describe("Foreground the resulting tab. Default false: acts without stealing focus."),
      },
    },
    async ({ url, container, reuse, active }) => {
      try {
        active = await agentMode.resolveTabActive({ url, nav, explicitActive: active });
        const decision = await decideContainer(url, container);
        const target = parseUrlTarget(url);
        const mode = reuse ?? nav.defaultTabReuse(target?.host ?? "");
        const store = cookieStoreOf(decision);
        const tail: string[] = [decisionLine(decision)];
        const account = accountNote(decision);
        if (account) tail.push(account);
        if (decision.warning) tail.push(decision.warning);
        if (decision.hint) tail.push(decision.hint);

        if (mode !== "never" && target) {
          const inContainer = (await listPages(daemon, true)).filter(
            (p) => p.cookieStoreId === store && sameHostAndPort(effectivePageUrl(p), target),
          );
          // Two tiers, visible workspace first: a tab in the active workspace always wins over
          // one in another workspace, and the transcript says which tier answered.
          const tiers = [
            { candidates: inContainer.filter(isVisible), hidden: false },
            { candidates: inContainer.filter((p) => !isVisible(p)), hidden: true },
          ];
          for (const { candidates, hidden } of tiers) {
            if (candidates.length === 0) continue;
            const where = hidden ? " [in another Zen workspace]" : "";
            const exact = candidates.find((p) => canonicalUrl(effectivePageUrl(p)) === canonicalUrl(url));
            if (exact) {
              if (active) await daemon.call(Methods.PagesSelect, { tabId: exact.tabId });
              noteSelection(exact);
              const shown = effectivePageUrl(exact);
              const loading = shown !== exact.url ? " (still loading)" : "";
              const outcome = active
                ? hidden
                  ? " - focused it (Zen switched workspace)"
                  : " - focused it"
                : hidden
                  ? " - left in place; reads and DOM tools reach it by tabId, select_page or active=true switches to it"
                  : " - left in the background";
              tail.push(
                `reuse: already open at this URL${loading}${hidden ? " in another Zen workspace" : ""}${outcome}. Address it with tabId=${exact.tabId}.`,
              );
              if (hidden && exact.discarded && !active) {
                tail.push("note: that tab is unloaded; navigate_page or select_page reloads it before DOM tools can work.");
              }
              return withValue(withNavMeta(
                ok([`found tabId=${exact.tabId} -> ${shown} (${exact.containerName ?? "no container"})${where}`, ...tail].join("\n")),
                { url: shown },
              ), { tabId: exact.tabId, url: shown, opened: false });
            }
            // Prefer the tab already in front; otherwise the first in (windowId, index) order,
            // so the choice is deterministic across calls.
            const pick = candidates.find((p) => p.active) ?? candidates[0];
            if (pick && mode === "host") {
              const was = effectivePageUrl(pick);
              await daemon.call(Methods.PagesNavigate, { tabId: pick.tabId, url });
              noteSelection(pick);
              noteNavigation(pick, url, "open_url");
              if (active) await daemon.call(Methods.PagesSelect, { tabId: pick.tabId });
              tail.push(
                `reuse: navigated the open ${target.host} tab in this container${hidden ? " in another Zen workspace" : ""} (${candidates.length} matched; was ${was})${active && hidden ? " and focused it (Zen switched workspace)" : ""}`,
              );
              return withValue(withNavMeta(
                ok([`reused tabId=${pick.tabId} -> ${url} (${pick.containerName ?? "no container"})${where}`, ...tail].join("\n")),
                { url, navigated: true },
              ), { tabId: pick.tabId, url, opened: false });
            }
          }
          tail.push(
            mode === "exact"
              ? `reuse: no tab at that exact URL in this container in any Zen workspace (${inContainer.length} on ${target.host}) - opened a new one.`
              : `reuse: no tab on ${target.host} in this container in any Zen workspace - opened a new one.`,
          );
        }

        const r = await openTab(url, decision.container?.cookieStoreId, active);
        noteNavigation(r, url, "open_url");
        return withValue(withNavMeta(
          ok([`new page tabId=${r.tabId} -> ${url} (${r.containerName ?? "no container"})`, ...tail].join("\n")),
          { url, navigated: true },
        ), { tabId: r.tabId, url, opened: true, container: r.containerName });
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "new_page_in_container",
    {
      title: "New page in container",
      description:
        "Open a new tab at URL in the named Firefox container. Explicit and final: overrides both the container route table and the session default, and says so when a host rule disagreed. Opens in the background by default (does not steal focus); pass active=true to foreground it.",
      inputSchema: {
        name: z.string().describe("Exact Firefox container name"),
        url: z.string().describe("Target URL"),
        active: z
          .boolean()
          .optional()
          .describe("Foreground the new tab. Default false: opens in the background without stealing focus."),
      },
    },
    async ({ name, url, active }) => {
      try {
        active = await agentMode.resolveTabActive({ url, nav, explicitActive: active });
        const container = await containerNamed(name, "the name argument");
        const r = await openTab(url, container.cookieStoreId, active);
        noteNavigation(r, url, "new_page_in_container");
        const lines = [`new page tabId=${r.tabId} -> ${url} (${container.name})`];
        const match = matchContainerRoute(routes, url);
        // The host's own account only applies in the jar the table picked; when the caller
        // overrides that jar, the container's default is the only claim still true here.
        const expected =
          match && match.container === container.name
            ? (match.account ?? accountForContainer(routes, container.name))
            : accountForContainer(routes, container.name);
        if (expected) {
          lines.push(
            `expected account: ${expected} (from the route table; verify it at the account chooser)`,
          );
        }
        if (match && match.container !== container.name) {
          lines.push(
            `note: ${ruleText(match)} maps this URL to "${match.container}"; opened in "${container.name}" as requested.`,
          );
        }
        return withValue(withNavMeta(ok(lines.join("\n")), { url: r.url, navigated: true }),
          { tabId: r.tabId, url, opened: true, container: container.name });
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "navigate_page",
    {
      title: "Navigate page",
      description:
        "Navigate one tab to URL, in whatever container that tab already lives in - a tab cannot change container, so this reports it when a host rule maps the URL elsewhere. Use open_url to let the URL pick its own container. Address the tab by tabId (durable) or pageIdx (positional); both come from list_pages.",
      inputSchema: {
        ...targetShape(),
        url: z.string().describe("Target URL"),
      },
    },
    async ({ pageIdx, tabId, expectTabSet, url }) => {
      try {
        const page = await resolveTarget(daemon, { pageIdx, tabId, expectTabSet });
        await daemon.call(Methods.PagesNavigate, { tabId: page.tabId, url });
        noteSelection(page);
        noteNavigation(page, url, "navigate_page");
        const lines = [`tabId=${page.tabId} -> ${url}`];
        const match = matchContainerRoute(routes, url);
        if (match && match.container !== page.containerName) {
          lines.push(
            `note: ${ruleText(match)} maps this URL to container "${match.container}", but this tab is in ${page.containerName ? `"${page.containerName}"` : "no container"} and cannot be moved. Use open_url to land in the right one.`,
          );
        }
        return withNavMeta(ok(lines.join("\n")), { url, navigated: true });
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "select_page",
    {
      title: "Select page",
      description:
        "Focus a tab. Provide exactly one of: tabId (durable handle from list_pages), pageIdx (positional), url (substring match), title (substring match). Errors if multiple match for url/title - pass container to disambiguate between the same site open in several containers. Tabs in other Zen workspaces are searched too, by tabId, url and title; selecting one makes Zen switch to that workspace, which is the one deliberate way to move the browser there.",
      inputSchema: {
        pageIdx: z.number().int().nonnegative().optional().describe(PAGE_IDX_DESC),
        tabId: z.number().int().optional().describe(TAB_ID_DESC),
        url: z.string().optional(),
        title: z.string().optional(),
        container: z
          .string()
          .optional()
          .describe(
            'Restrict url/title matching to one container. Exact container name, or "none" for tabs with no container.',
          ),
      },
    },
    async ({ pageIdx, tabId, url, title, container }) => {
      try {
        if ((typeof pageIdx === "number" ? 1 : 0) + (typeof tabId === "number" ? 1 : 0) > 1) {
          throw new ZenToolError("BAD_INPUT", "provide exactly one of pageIdx or tabId, not both");
        }
        const pages = await listPages(daemon, true);
        const visible = pages.filter(isVisible);
        // tabId and pageIdx address a tab directly, so the container filter only narrows the
        // ambiguous substring searches. Those search every workspace: select is the tool that
        // deliberately moves the browser, so an other-workspace match is a valid answer.
        const searchable = container
          ? pages.filter((p) => matchesContainerFilter(p, container))
          : pages;
        const inContainer = container ? ` in container "${container}"` : "";
        const target = await (async (): Promise<PageInfo> => {
          if (typeof tabId === "number") return findTabById(daemon, visible, tabId);
          if (typeof pageIdx === "number") return pageByIdx(visible, pageIdx);
          // Visible tier first: a substring that uniquely named a tab in the active workspace
          // keeps naming it, whatever sits in other workspaces. Only when nothing visible
          // matches does the search widen, and ambiguity is judged within the tier.
          const tiers = [searchable.filter(isVisible), searchable.filter((p) => !isVisible(p))];
          const unique = (field: "url" | "title", needle: string, hint: string): PageInfo => {
            for (const tier of tiers) {
              const matches = tier.filter((p) => p[field].includes(needle));
              if (matches.length === 1) return matches[0]!;
              if (matches.length > 1) {
                throw new Error(`${matches.length} pages match ${field} "${needle}"${inContainer}; ${hint}`);
              }
            }
            throw new Error(`no page matches ${field} substring "${needle}"${inContainer}`);
          };
          if (url) return unique("url", url, "refine the substring, pass container, or use tabId");
          if (title) return unique("title", title, "refine, pass container, or use tabId");
          throw new ZenToolError("BAD_INPUT", "provide one of: tabId, pageIdx, url, title");
        })();
        await daemon.call(Methods.PagesSelect, { tabId: target.tabId });
        noteSelection(target);
        const switched = isVisible(target) ? "" : " (was in another Zen workspace - Zen switched to it)";
        return withNavMeta(ok(`selected tabId=${target.tabId} ${target.url}${switched}`), { url: target.url });
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "close_page",
    {
      title: "Close page",
      description:
        "Close one tab. Address it by tabId (durable) or pageIdx (positional); both come from list_pages.",
      inputSchema: {
        ...targetShape(),
      },
    },
    async ({ pageIdx, tabId, expectTabSet }) => {
      try {
        const page = await resolveTarget(daemon, { pageIdx, tabId, expectTabSet });
        await daemon.call(Methods.PagesClose, { tabId: page.tabId });
        sessionNav.recordTabClosed(page.tabId);
        pendingUrls.delete(page.tabId);
        scriptRun.getStore()?.opened.delete(page.tabId);
        return ok(`closed tabId=${page.tabId} ${page.url}`);
      } catch (err) {
        return fail(err);
      }
    },
  );

  const autoHuman = (human: boolean | undefined, urlOrHost: string | undefined): boolean =>
    human ?? (urlOrHost ? nav.defaultHuman(urlOrHost) : false);

  async function runHumanType(
    page: PageInfo,
    locator: LocatorSpec,
    selector: string,
    text: string,
    opts: {
      note?: string;
      humanOptions?: { wpm?: number; typoRate?: number; pauseRate?: number; clickFirst?: boolean; seed?: number };
      clearFirst?: boolean;
      timeoutMs?: number;
    },
  ): Promise<ToolResponse> {
    const plan = planTypingSequence(text, opts.humanOptions);
    if (plan.totalDelayMs > HUMAN_MAX_CALL_MS) throw tooLongForOneCall("human typing", plan.totalDelayMs,
      "Split the text across several calls, or raise humanOptions.wpm.");
    const chunks = splitTypingChunks(plan.actions, 8000);
    if (!chunks.length) chunks.push([]); // still clear and finalize an empty field
    let last: InteractionResult | undefined;
    for (const [i, actions] of chunks.entries()) {
      last = await daemon.call<InteractionResult>(Methods.DomTypeByLocator, {
        tabId: page.tabId, locator, timeoutMs: opts.timeoutMs, human: opts.humanOptions ?? true, actions,
        text: chunks.length === 1 ? text : "",
        clearFirst: i === 0 && !!opts.clearFirst, clickFirst: i === 0 && !!opts.humanOptions?.clickFirst,
        continuation: i > 0, finalize: i === chunks.length - 1,
      });
      if (last.typing?.keystrokes !== actions.length)
        throw new ZenToolError("STALE", "Typing was not confirmed. Check the field and update the Zen extension before retrying.");
    }
    return okWithFeedback(sessionNav, page, `typed ${Array.from(text).length} chars into ${selector} (${plan.actions.length} keystrokes, ${plan.typos} typos corrected)` + noteLine(opts.note), last!);
  }

  const pauseOptions = z.object({
    minMs: z.number().int().nonnegative().max(10_000).optional(),
    maxMs: z.number().int().nonnegative().max(10_000).optional(),
    seed: z.number().int().optional(),
  });
  const navTiming = { human: z.boolean().optional(), humanOptions: pauseOptions.optional() };

  async function tabUrl(tabId: number): Promise<string | undefined> {
    try {
      return (await daemon.call<GetPageResult>(Methods.PagesGet, { tabId })).page?.url;
    } catch {
      return undefined;
    }
  }

  async function waitForUrlChange(tabId: number, from: string, timeoutMs: number) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await sleep(100);
      const url = await tabUrl(tabId);
      if (url === undefined || url !== from) return;
    }
  }

  async function moveHistory(page: PageInfo, direction: NavigateHistoryDirection, steps: number,
    human?: boolean, options?: HumanNavOptions) {
    noteSelection(page);
    for (let i = 0; i < steps; i++) {
      if (human && i) await sleep(planNavPause({ ...options, seed: options?.seed === undefined ? undefined : options.seed + i - 1 }));
      const from = i < steps - 1 ? await tabUrl(page.tabId) : undefined;
      await daemon.call(Methods.PagesNavigateHistory, { tabId: page.tabId, direction });
      pendingUrls.delete(page.tabId);
      // Back-to-back history calls can coalesce into one move; let each hop commit first.
      if (from !== undefined) await waitForUrlChange(page.tabId, from, 3000);
      if (i < steps - 1) sessionNav.recordHistoryMove(page.tabId, direction, 1);
    }
    const current = (await listPages(daemon, !isVisible(page))).find(p => p.tabId === page.tabId);
    // Zen can still report the starting URL while the last hop commits.
    const observed = current && current.url !== page.url ? current : undefined;
    sessionNav.recordHistoryMove(page.tabId, direction, 1, observed?.url, observed?.title);
    return observed?.url;
  }

  server.registerTool(
    "navigate_history",
    {
      title: "Navigate history",
      description: "Go back or forward in one tab. Address it by tabId (durable) or pageIdx (positional).",
      inputSchema: {
        ...targetShape(), ...navTiming,
        direction: z.enum(["back", "forward"]),
        steps: z.number().int().min(1).max(20).optional().describe("Number of back/forward steps (default 1)."),
        human: z.boolean().optional().describe("Add natural human pauses between multi-step history hops."),
      },
    },
    async ({ pageIdx, tabId, expectTabSet, direction, steps = 1, human, humanOptions }) => {
      try {
        const page = await resolveTarget(daemon, { pageIdx, tabId, expectTabSet });
        const useHuman = autoHuman(human, effectivePageUrl(page));
        const url = await moveHistory(page, direction, steps, useHuman, humanOptions);
        return withNavMeta(ok(`tabId=${page.tabId} ${direction}${steps > 1 ? " steps=" + steps : ""}`),
          { url: url ?? page.url, navigated: true });
      } catch (err) { return fail(err); }
    },
  );

  server.registerTool(
    "open_link_in_tab",
    {
      title: "Open link in a new tab",
      description: "Resolve a locator or snapshot UID without clicking. Optionally hover first. Opens in the background unless overridden, in the container a host rule names, else the source tab's container.",
      inputSchema: {
        ...targetShape(), selector: z.string().min(1).optional(), uid: z.string().min(1).optional(),
        active: z.boolean().optional(), container: z.string().min(1).optional(), human: z.boolean().optional(),
        humanOptions: hoverShape.humanOptions.unwrap().omit({ holdMs: true }).extend(pauseOptions.shape).optional(),
        timeoutMs: z.number().int().positive().optional(),
      },
    },
    async ({ pageIdx, tabId, expectTabSet, selector, uid, active, container, human, humanOptions, timeoutMs }) => {
      try {
        if ((selector === undefined) === (uid === undefined))
          throw new ZenToolError("BAD_INPUT", "provide exactly one of selector or uid");
        const page = await resolveTarget(daemon, { pageIdx, tabId, expectTabSet });
        const useHuman = autoHuman(human, effectivePageUrl(page));
        const { minMs, maxMs, ...hover } = humanOptions ?? {};
        const { href } = await daemon.call<ResolveLinkResult>(Methods.DomResolveLink, {
          tabId: page.tabId, ...(uid ? { uid } : { locator: toLocator(selector) }), timeoutMs,
          ...(useHuman ? { human: humanOptions ? hover : true } : {}),
        });
        // MAIN-world results are page-controlled.
        if (typeof href !== "string" || !/^https?:\/\//i.test(href) || !URL.canParse(href))
          throw new ZenToolError("BAD_INPUT", "link must have an HTTP(S) href");
        // A host rule or console claim decides the jar, as everywhere else (route beats scope).
        // Only an unrouted link inherits the source tab's container, instead of the session default.
        const routed = !!matchContainerRoute(routes, href) || !!unmatchedConsoleClaim(routes, href);
        const decision = container || routed || !page.cookieStoreId ? await decideContainer(href, container) : undefined;
        const store = decision ? decision.container?.cookieStoreId : page.cookieStoreId;
        active = await agentMode.resolveTabActive({ url: href, nav, explicitActive: active });
        if (useHuman && active) await sleep(planNavPause({ minMs, maxMs, seed: hover.seed }));
        const result = await openTab(href, store, active);
        noteSelection(page);
        noteNavigation(result, href, "open_link_in_tab");
        const reason = decision ? decisionLine(decision) : "source container " + (page.containerName ?? store);
        return withValue(withNavMeta(ok(`new page tabId=${result.tabId} -> ${redactUrl(href)} from tabId=${page.tabId} (${reason})`),
          { url: href, navigated: true }), { tabId: result.tabId, url: redactUrl(href), opened: true, container: result.containerName });
      } catch (err) { return fail(err); }
    },
  );

  server.registerTool(
    "revisit_page",
    {
      title: "Revisit a page",
      description: "List session visits or revisit by URL substring. Auto tries back on the supplied tab, another open tab, then reopening a recorded visit. Omit url to go back or switch to the previous tab.",
      inputSchema: {
        ...targetShape(), ...navTiming, list: z.boolean().optional(), url: z.string().min(1).optional(),
        mode: z.enum(["auto", "back", "tab", "reopen"]).optional(),
        active: z.boolean().optional(), inCurrentTab: z.boolean().optional(),
        limit: z.number().int().min(1).max(50).optional(),
      },
    },
    async ({ pageIdx, tabId, expectTabSet, list, url, mode = "auto", active, inCurrentTab, human, humanOptions, limit }) => {
      try {
        if (list && pageIdx === undefined && expectTabSet === undefined)
          return ok(sessionNav.formatHistory({ tabId, limit }));
        const page = tabId !== undefined || pageIdx !== undefined || expectTabSet !== undefined
          ? await resolveTarget(daemon, { pageIdx, tabId, expectTabSet }) : undefined;
        if (list) return ok(sessionNav.formatHistory({ tabId: page?.tabId, limit }));
        // The tracker only sees navigations made through these tools. If the tab is not where the
        // tracker thinks, its step counts would land on the wrong page, so they are not used.
        const tracked = page && sessionNav.currentEntry(page.tabId);
        const inSync = !!tracked && canonicalUrl(tracked.url) === canonicalUrl(effectivePageUrl(page!));
        const back = page && inSync ? sessionNav.stepsBackTo(page.tabId, url) : null;
        if (mode === "back" || (mode === "auto" && back)) {
          if (!page) throw new ZenToolError("BAD_INPUT", "back requires tabId or pageIdx");
          if (!back && url) throw new ZenToolError("NOT_FOUND", tracked && !inSync
            ? "This tab navigated outside zen-mcp's tools, so its recorded back history no longer matches. Nothing was done."
            : "No matching entry in this tab's back history",
            tracked && !inSync ? "Use navigate_history to step back one page at a time, or revisit_page with mode \"reopen\"." : undefined);
          const steps = back?.steps ?? 1;
          const useHuman = autoHuman(human, effectivePageUrl(page));
          const destination = await moveHistory(page, "back", steps, useHuman, humanOptions) ?? back?.entry.url;
          const missed = back && destination && canonicalUrl(destination) !== canonicalUrl(back.entry.url)
            ? `\nnote: expected ${redactUrl(back.entry.url)} but the tab shows ${redactUrl(destination)}; its history differed from what was recorded.` : "";
          return withNavMeta(ok(`tabId=${page.tabId} back steps=${steps}${destination ? " -> " + redactUrl(destination) : ""}${missed}`),
            { url: destination ?? page.url, navigated: true });
        }
        // Switching to an open tab brings it forward, so an explicit active:false skips it.
        if ((mode === "tab" || mode === "auto") && active === false) {
          if (mode === "tab") throw new ZenToolError("BAD_INPUT", "mode \"tab\" selects a tab, which brings it forward; it can't honor active: false", "Use mode \"reopen\" to open the visit in a background tab.");
        } else if (mode === "tab" || mode === "auto") {
          // Active workspace only: selecting a tab in another workspace switches the user's space.
          const pages = await listPages(daemon, false);
          const current = page?.tabId ?? pages.find(p => p.active)?.tabId;
          const previous = sessionNav.previousTabId(current);
          const target = url ? pages.find(p => p.tabId !== page?.tabId && effectivePageUrl(p).toLowerCase().includes(url.toLowerCase()))
            : pages.find(p => p.tabId === previous);
          if (target) {
            const shown = effectivePageUrl(target);
            if (autoHuman(human, shown)) await sleep(planNavPause(humanOptions));
            await daemon.call(Methods.PagesSelect, { tabId: target.tabId });
            noteSelection(target);
            return withNavMeta(ok(`selected tabId=${target.tabId} -> ${redactUrl(shown)}`), { url: shown });
          }
          if (mode === "tab") throw new ZenToolError("NOT_FOUND", "No matching open tab");
        }
        const [visit] = sessionNav.findVisits({ url, limit: 1 });
        if (!visit) throw new ZenToolError("NOT_FOUND", "No matching visit in session history");
        let result: NewPageResult;
        let reason: string;
        if (inCurrentTab && page) {
          await daemon.call(Methods.PagesNavigate, { tabId: page.tabId, url: visit.url });
          noteSelection(page);
          result = page;
          reason = "current tab";
        } else {
          const decision = visit.cookieStoreId ? undefined : await decideContainer(visit.url);
          active = await agentMode.resolveTabActive({ url: visit.url, nav, explicitActive: active });
          if (autoHuman(human, visit.url) && active) await sleep(planNavPause(humanOptions));
          result = await openTab(visit.url, visit.cookieStoreId ?? decision?.container?.cookieStoreId, active);
          reason = decision ? decisionLine(decision) : "recorded container " + (visit.containerName ?? visit.cookieStoreId);
        }
        noteNavigation(result, visit.url, "revisit_page");
        return withNavMeta(ok(`reopened tabId=${result.tabId} -> ${redactUrl(visit.url)} (${reason})`),
          { url: visit.url, navigated: true });
      } catch (err) { return fail(err); }
    },
  );

  server.registerTool(
    "take_snapshot",
    {
      title: "Take DOM snapshot",
      description:
        "Capture a structured DOM snapshot of one tab (address it by tabId or pageIdx). Returns a tree with stable UIDs that other DOM tools accept. UIDs are scoped to (tabId, snapshotId) and persist until the next take_snapshot, navigation, or clear_snapshot. Open shadow roots are included; their selectors cross each boundary with ` >>> `.",
      inputSchema: {
        ...targetShape(),
        selector: z.string().optional().describe("Optional CSS selector to scope the snapshot root"),
        includeAll: z
          .boolean()
          .optional()
          .describe("Include all visible elements, not just the relevance-filtered set"),
        includeIframes: z.boolean().optional(),
        maxBytes: z.number().int().positive().optional(),
        cursor: z.string().optional(),
      },
    },
    async ({ pageIdx, tabId, expectTabSet, selector, includeAll, includeIframes, maxBytes, cursor }) => {
      try {
        if (cursor) {
          const next = continueCursor(cursor, maxBytes);
          return ok(next.text);
        }
        const page = await resolveTarget(daemon, { pageIdx, tabId, expectTabSet });
        const params: Record<string, unknown> = { tabId: page.tabId };
        if (selector !== undefined) params.selector = selector;
        if (includeAll !== undefined) params.includeAll = includeAll;
        if (includeIframes !== undefined) params.includeIframes = includeIframes;
        const r = await daemon.call<TakeSnapshotResult>(Methods.DomTakeSnapshot, params);
        if (r.selectorError) return fail(new Error(r.selectorError));
        if (r.snapshotError) return fail(new Error(snapshotErrorText(r.snapshotError)));
        const header = `snapshot ${r.snapshotId} for tabId=${r.tabId} (${r.uidMap.length} UIDs${r.truncated ? ", truncated" : ""})`;
        return withNavMeta(ok(`${header}\n${withResponseBudget(formatSnapshotTree(r.tree), maxBytes).text}`), {
          url: page.url,
          snapshotUids: r.uidMap.length,
          snapshotTruncated: r.truncated,
        });
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "clear_snapshot",
    {
      title: "Clear DOM snapshot",
      description: "Drop the cached snapshot for one tab.",
      inputSchema: { ...targetShape() },
    },
    async ({ pageIdx, tabId, expectTabSet }) => {
      try {
        const page = await resolveTarget(daemon, { pageIdx, tabId, expectTabSet });
        await daemon.call(Methods.DomClearSnapshot, { tabId: page.tabId });
        return ok(`cleared snapshot for tabId=${page.tabId}`);
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "click_by_uid",
    {
      title: "Click by UID",
      description:
        "Click the element with the given UID from the most recent snapshot of the page. The click is synthetic (isTrusted: false): one that opens a new tab or window is stopped by the popup blocker, so open_url the link's href instead, or pass trusted: true (the result names any tab it opened).",
      inputSchema: {
        ...targetShape(),
        uid: z.string().describe("UID from take_snapshot"),
        ...humanClickShape,
        trusted: z.boolean().optional().describe(trustedMouseDescription("click")),
      },
    },
    async ({ pageIdx, tabId, expectTabSet, uid, ...opts }) => {
      try {
        const page = await resolveTarget(daemon, { pageIdx, tabId, expectTabSet });
        const human = autoHuman(opts.human, effectivePageUrl(page));
        const resolution = await interaction(page, "click", opts.trusted);
        return await mouseAction(resolution, sessionNav, daemon, page, { uid }, `uid=${uid}`, "click", { ...opts, human });
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "hover_by_uid",
    {
      title: "Hover by UID",
      description: "Dispatch mouseover + mouseenter on the element at UID. Synthetic by default. Use trusted for CSS :hover.",
      inputSchema: {
        ...targetShape(),
        ...hoverShape,
        uid: z.string(),
      },
    },
    async ({ pageIdx, tabId, expectTabSet, uid, ...opts }) => {
      try {
        const page = await resolveTarget(daemon, { pageIdx, tabId, expectTabSet });
        const human = autoHuman(opts.human, effectivePageUrl(page));
        const resolution = await interaction(page, "hover", opts.trusted);
        return await mouseAction(resolution, sessionNav, daemon, page, { uid }, `uid=${uid}`, "hover", { ...opts, human });
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "fill_by_uid",
    {
      title: "Fill by UID",
      description:
        "Set the value on an input/textarea/contenteditable element identified by UID. Dispatches input + change events.",
      inputSchema: {
        ...targetShape(),
        uid: z.string(),
        value: z.string(),
      },
    },
    async ({ pageIdx, tabId, expectTabSet, uid, value }) => {
      try {
        const page = await resolveTarget(daemon, { pageIdx, tabId, expectTabSet });
        const r = await daemon.call<InteractionResult>(Methods.DomFill, {
          tabId: page.tabId,
          uid,
          value,
        });
        return okWithFeedback(sessionNav, page, `filled uid=${uid} on tabId=${page.tabId}`, r);
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "fill_form_by_uid",
    {
      title: "Fill form by UID",
      description:
        "Fill multiple form fields in one call. Each field is { uid, value }. All fields must resolve from the current snapshot or the call errors.",
      inputSchema: {
        ...targetShape(),
        fields: z.array(z.object({ uid: z.string(), value: z.string() })),
      },
    },
    async ({ pageIdx, tabId, expectTabSet, fields }) => {
      try {
        const page = await resolveTarget(daemon, { pageIdx, tabId, expectTabSet });
        const r = await daemon.call<InteractionResult>(Methods.DomFillForm, {
          tabId: page.tabId,
          fields,
        });
        return okWithFeedback(sessionNav, page, `filled ${fields.length} fields on tabId=${page.tabId}`, r);
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "drag_by_uid_to_uid",
    {
      title: "Drag by UID to UID",
      description:
        "Synthetic drag from one element to another. Dispatches dragstart, dragenter, dragover, drop, dragend with a shared DataTransfer.",
      inputSchema: {
        ...targetShape(),
        fromUid: z.string(),
        toUid: z.string(),
      },
    },
    async ({ pageIdx, tabId, expectTabSet, fromUid, toUid }) => {
      try {
        const page = await resolveTarget(daemon, { pageIdx, tabId, expectTabSet });
        const r = await daemon.call<InteractionResult>(Methods.DomDrag, {
          tabId: page.tabId,
          fromUid,
          toUid,
        });
        return okWithFeedback(sessionNav, page, `dragged ${fromUid} -> ${toUid} on tabId=${page.tabId}`, r);
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "resolve_uid_to_selector",
    {
      title: "Resolve UID to selector",
      description: "Look up the CSS selector for a UID from the current snapshot.",
      inputSchema: {
        ...targetShape(),
        uid: z.string(),
      },
    },
    async ({ pageIdx, tabId, expectTabSet, uid }) => {
      try {
        const page = await resolveTarget(daemon, { pageIdx, tabId, expectTabSet });
        const r = await daemon.call<ResolveUidResult>(Methods.DomResolveUidToSelector, {
          tabId: page.tabId,
          uid,
        });
        const xpathLine = r.xpath ? `\nxpath=${r.xpath}` : "";
        return withNavMeta(ok(`uid=${r.uid}\ncss=${r.css}${xpathLine}`), { url: page.url, resolvedLocator: r.css });
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "evaluate_script",
    {
      title: "Evaluate script",
      description:
        "Run JavaScript in the page's MAIN world. The provided string is the function body; return a JSON-serializable value with `return ...`. Cannot return DOM nodes or non-serializable objects. It runs SYNCHRONOUSLY (a CSP-safe ES5 interpreter): `await` and `async` are refused before anything runs, and a returned Promise is never awaited. To wait for the page, use wait_for, or call evaluate_script again. A login check (code mentioning password, :autofill or autocomplete) is reviewed by zen-mcp itself: Firefox never autofills a background tab, so when the tab is hidden and its password field empty, this brings the tab to the front (as select_page does), waits up to 4 s for the fill and re-runs the script, saying so in a note.",
      inputSchema: {
        ...targetShape(),
        code: z.string().describe("Function body. Use `return` to send a value back."),
        maxBytes: z.number().int().positive().optional(),
        cursor: z.string().optional(),
      },
    },
    async ({ pageIdx, tabId, expectTabSet, code, maxBytes, cursor }) => {
      try {
        if (cursor) {
          const next = continueCursor(cursor, maxBytes);
          return ok(next.text);
        }
        const asyncWord = findAsyncSyntax(code);
        if (asyncWord) {
          return fail(new Error(
            `evaluate_script runs synchronously, so \`${asyncWord}\` can't work here (it would be a SyntaxError in the page). ` +
              "Drop it and return a plain value. To wait for something, call wait_for first, or call evaluate_script again.",
          ));
        }
        const page = await resolveTarget(daemon, { pageIdx, tabId, expectTabSet });
        const r = await daemon.call<EvaluateScriptResult>(Methods.DomEvaluate, {
          tabId: page.tabId,
          code,
        });
        // A login check on a background tab: Firefox never autofills a hidden tab, so this may
        // foreground the tab and re-run the script (server/src/autofill-hint.ts).
        const reviewed = await reviewLoginCheck(code, r.result, {
          tabId: page.tabId,
          probe: async () =>
            parseLoginState(
              (await daemon.call<EvaluateScriptResult>(Methods.DomEvaluate, { tabId: page.tabId, code: LOGIN_STATE_PROBE }))
                .result,
            ),
          foreground: async () => {
            await daemon.call(Methods.PagesSelect, { tabId: page.tabId });
          },
          rerun: async () =>
            (await daemon.call<EvaluateScriptResult>(Methods.DomEvaluate, { tabId: page.tabId, code })).result,
          sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
        });
        const result = reviewed.result;
        const text =
          result === undefined
            ? "(undefined)"
            : typeof result === "string"
              ? result
              : JSON.stringify(result, null, 2);
        const hint = reviewed.note;
        return withValue(ok(withResponseBudget(text, maxBytes).text + (hint ? `\n${hint}` : "")), result ?? null);
      } catch (err) {
        return fail(err);
      }
    },
  );

  if (!featureOff("network")) {
    server.registerTool(
      "get_network_requests",
      {
        title: "Get network requests",
        description:
          "List what one tab's page asked the network for: fetch/XHR, page and frame loads, beacons and websockets, newest last, as METHOD url -> status (ms). Metadata only - no headers, no bodies, and query values whose key names a credential are masked. Use it to see whether a save or search request went out and how it ended, instead of evaluate_script over performance entries. A click's own result already lists the requests it sent; this is for later ones, or for a page you did not click. Recorded from when the extension started; each tab keeps its newest 150.",
        inputSchema: {
          ...targetShape(),
          match: z.string().optional().describe("Case-insensitive substring of the URL, e.g. /api/ or graphql"),
          sinceSeq: z.number().int().nonnegative().optional().describe("Only requests after this seq (each result prints the current seq)"),
          limit: z.number().int().min(1).max(100).optional().describe("Newest N after filtering (default 20)"),
        },
      },
      async ({ pageIdx, tabId, expectTabSet, match, sinceSeq, limit }) => {
        try {
          const page = await resolveTarget(daemon, { pageIdx, tabId, expectTabSet });
          let r: NetworkListResult;
          try {
            r = await daemon.call<NetworkListResult>(Methods.NetworkList, {
              tabId: page.tabId,
              ...(match ? { match } : {}),
              ...(typeof sinceSeq === "number" ? { sinceSeq } : {}),
              ...(typeof limit === "number" ? { limit } : {}),
            });
          } catch (err) {
            if (/unknown method|no handler|not (a )?function/i.test(err instanceof Error ? err.message : String(err))) {
              return fail(new Error("this extension predates network capture; update it to 0.0.28 or later"));
            }
            throw err;
          }
          const head = `${r.entries.length} of ${r.matched} matching request${r.matched === 1 ? "" : "s"} on tabId=${r.tabId}${match ? ` (url contains "${match}")` : ""}; seq now ${r.seq}${r.dropped ? `; ${r.dropped} older dropped` : ""}`;
          const lines = r.entries.map((e) => `#${e.seq} ${formatNetEntry(e, page.url)}`);
          return ok([head, ...lines].join("\n"));
        } catch (err) {
          return fail(err);
        }
      },
    );
  }

  server.registerTool(
    "screenshot_page",
    {
      title: "Screenshot page",
      description:
        "Capture the visible viewport of one tab (address it by tabId or pageIdx). Defaults to JPEG quality 80; pass format=png for lossless output. Captures the tab in place without activating it or changing window focus.",
      inputSchema: {
        ...targetShape(),
        format: z.enum(["jpeg", "png"]).optional(),
        quality: z.number().int().min(0).max(100).optional(),
        ocr: z.boolean().optional().describe(
          "Read visible text locally with macOS Vision. Returns text only. No clicking, scrolling or clipboard. Avoid sensitive pages. Incompatible with diff.",
        ),
        ...(featureOff("screenshot_diff")
          ? {}
          : {
              diff: z
                .boolean()
                .optional()
                .describe(
                  "Compare with this tab's previous diff: true capture instead of looking at a whole new screenshot. Returns the changed share and bounding box, and as the image only the changed region - or no image when nothing visibly changed. The first call stores the baseline. Use it to check whether an action did anything on screen. Forces PNG.",
                ),
            }),
      },
    },
    async ({ pageIdx, tabId, expectTabSet, format, quality, diff, ocr }: { pageIdx?: number; tabId?: number; expectTabSet?: string; format?: "jpeg" | "png"; quality?: number; diff?: boolean; ocr?: boolean }) => {
      try {
        const page = await resolveTarget(daemon, { pageIdx, tabId, expectTabSet });
        const params: { tabId: number; format?: "jpeg" | "png"; quality?: number } = {
          tabId: page.tabId,
        };
        if (ocr && diff) throw new Error("Choose either ocr or diff.");
        if (diff || ocr) format = "png";
        if (format) params.format = format;
        if (typeof quality === "number") params.quality = quality;
        const r = await daemon.call<ScreenshotPageResult>(Methods.PagesScreenshot, {
          ...params,
        });
        const base64 = dataUrlToBase64(r.dataUrl);
        const mimeType = dataUrlMimeType(r.dataUrl);
        const maskNote =
          typeof r.masked !== "number"
            ? " - WARNING: this extension predates the screenshot credential mask, so any key on the page is in the image; update the extension"
            : r.maskSkipped
              ? ` - not masked: ${r.maskSkipped}`
              : r.masked > 0
                ? ` - ${r.masked} credential-shaped string${r.masked === 1 ? "" : "s"} masked in the page for the capture`
                : "";
        if (ocr) {
          if (typeof r.masked !== "number" || r.maskSkipped) {
            throw new Error("OCR requires a capture with credential masking enabled.");
          }
          const text = await viewportText(Buffer.from(base64, "base64"));
          return ok(`Visible text from tabId=${r.tabId} (OCR, may contain errors)${maskNote}\n${text || "[no text recognized]"}`);
        }
        if (diff) {
          const raw = Buffer.from(base64, "base64");
          const cur: DiffCapture = { img: decodePng(raw), at: Date.now() };
          const report = diffReport(DIFF_CAPTURES.get(r.tabId), cur, raw);
          rememberDiffCapture(r.tabId, cur);
          const text = `screenshot diff of tabId=${r.tabId}: ${report.text}${maskNote}`;
          return report.png ? okWithImage(text, report.png.toString("base64"), "image/png") : ok(text);
        }
        return okWithImage(
          `screenshot of tabId=${r.tabId} (${base64.length} bytes base64, ${mimeType})${maskNote}`,
          base64,
          mimeType,
        );
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "get_page_text",
    {
      title: "Get page text",
      description:
        "Return the visible innerText of the page or a selector subtree. Cheaper than take_snapshot for reading content. Honors a response budget; pass cursor to continue.",
      inputSchema: {
        ...targetShape(),
        selector: z.string().optional(),
        maxBytes: z.number().int().positive().optional(),
        cursor: z.string().optional(),
      },
    },
    async ({ pageIdx, tabId, expectTabSet, selector, maxBytes, cursor }) => {
      try {
        if (cursor) {
          const next = continueCursor(cursor, maxBytes);
          return ok(next.text);
        }
        const page = await resolveTarget(daemon, { pageIdx, tabId, expectTabSet });
        const params: { tabId: number; selector?: string } = { tabId: page.tabId };
        if (selector) params.selector = selector;
        const r = await daemon.call<GetPageTextResult>(Methods.DomGetPageText, params);
        return withValue(withNavMeta(ok(withResponseBudget(r.text, maxBytes).text), { url: page.url }), r.text);
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "read_page",
    {
      title: "Read page as Markdown",
      description:
        "Extract the main article from the current page using Mozilla Readability and convert it to Markdown via Turndown. Strips nav, ads, sidebars. Honors a response budget.",
      inputSchema: {
        ...targetShape(),
        maxBytes: z.number().int().positive().optional(),
        cursor: z.string().optional(),
        includeMetadata: z.boolean().optional(),
      },
    },
    async ({ pageIdx, tabId, expectTabSet, maxBytes, cursor, includeMetadata }) => {
      try {
        if (cursor) {
          const next = continueCursor(cursor, maxBytes);
          return ok(next.text);
        }
        const page = await resolveTarget(daemon, { pageIdx, tabId, expectTabSet });
        const r = await daemon.call<ReadPageResult>(Methods.DomReadPage, {
          tabId: page.tabId,
        });
        if (!r.ok) {
          if (r.reason === "no_article") {
            throw new ZenToolError(
              "NOT_FOUND",
              "Readability could not extract an article from this page",
              "Try get_page_text or take_snapshot instead.",
            );
          }
          throw new ZenToolError(
            "UPSTREAM",
            `Readability failed (${r.reason ?? "unknown"})${r.message ? `: ${r.message}` : ""}`,
          );
        }
        let body = "";
        const headerOn = includeMetadata !== false;
        if (headerOn) {
          const header: string[] = [];
          if (r.title) header.push(`# ${r.title}`);
          const meta: string[] = [];
          if (r.byline) meta.push(`by ${r.byline}`);
          if (r.siteName) meta.push(r.siteName);
          if (typeof r.length === "number") meta.push(`${r.length} chars`);
          if (meta.length > 0) header.push(`_${meta.join(" · ")}_`);
          if (r.excerpt) {
            header.push("");
            header.push(`> ${r.excerpt}`);
          }
          if (header.length > 0) body = header.join("\n") + "\n\n";
        }
        body += r.markdown ?? "";
        return withValue(ok(withResponseBudget(body, maxBytes).text), body);
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "find_by_text",
    {
      title: "Find UIDs by rendered text",
      description:
        "Take a snapshot (forced includeAll) and return matches whose text/name/value contain the given string. Returned UIDs are usable with click_by_uid / fill_by_uid.",
      inputSchema: {
        ...targetShape(),
        text: z.string(),
        exact: z.boolean().optional(),
        caseSensitive: z.boolean().optional(),
        limit: z.number().int().positive().optional(),
        selector: z.string().optional(),
      },
    },
    async ({ pageIdx, tabId, expectTabSet, text, exact, caseSensitive, limit, selector }) => {
      try {
        if (typeof text !== "string" || text.length === 0) {
          throw new ZenToolError("BAD_INPUT", "text must be a non-empty string");
        }
        const page = await resolveTarget(daemon, { pageIdx, tabId, expectTabSet });
        const params: { tabId: number; selector?: string; includeAll: boolean } = {
          tabId: page.tabId,
          includeAll: true,
        };
        if (selector) params.selector = selector;
        const snap = await daemon.call<TakeSnapshotResult>(Methods.DomTakeSnapshot, params);
        const needle = caseSensitive ? text : text.toLowerCase();
        const cap = typeof limit === "number" && limit > 0 ? limit : 20;
        const matches: Array<{
          uid: string;
          tag: string;
          role?: string;
          name?: string;
          text?: string;
        }> = [];
        const walk = (node: SnapshotNode | null): boolean => {
          if (!node) return true;
          if (matches.length >= cap) return false;
          const haystacks = [node.text, node.name, node.value].filter(
            (v): v is string => typeof v === "string" && v.length > 0,
          );
          for (const candidate of haystacks) {
            const hay = caseSensitive ? candidate : candidate.toLowerCase();
            const hit = exact ? hay === needle : hay.includes(needle);
            if (hit) {
              matches.push({
                uid: node.uid,
                tag: node.tag,
                ...(node.role ? { role: node.role } : {}),
                ...(node.name ? { name: node.name } : {}),
                ...(node.text ? { text: node.text } : {}),
              });
              break;
            }
          }
          for (const child of node.children) {
            if (!walk(child)) return false;
          }
          return true;
        };
        walk(snap.tree);
        if (matches.length === 0) {
          return withNavMeta(ok(
            `No matches for ${exact ? "exact" : "substring"} text "${text}" (snapshotId=${snap.snapshotId}).`,
          ), { url: page.url, matchCount: 0 });
        }
        const lines = [
          `Found ${matches.length} match${matches.length === 1 ? "" : "es"} (snapshotId=${snap.snapshotId}):`,
          "",
          ...matches.map((m) => {
            const parts = [`uid=${m.uid}`, m.role ?? m.tag];
            if (m.role && m.role !== m.tag) parts.push(`tag=${m.tag}`);
            if (m.name) parts.push(`name="${truncateOneLine(m.name, 60)}"`);
            if (m.text) parts.push(`text="${truncateOneLine(m.text, 80)}"`);
            return `  ${parts.join(" ")}`;
          }),
        ];
        return withNavMeta(ok(lines.join("\n")), {
          url: page.url,
          matchCount: matches.length,
          ...(matches[0]?.role ? { role: matches[0].role } : {}),
        });
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "wait_for",
    {
      title: "Wait for a condition",
      description:
        "Poll until a condition holds. Supports text (page innerText contains), selector_visible/hidden (locator matches and offsetParent), selector_count (locator count compared via op), url (substring or regex when urlRegex:true), time (fixed delay), stable (the page's interactive-control count stops changing for stableMs, default 500 - use after a click or navigation on a page that renders asynchronously, when you don't know which text will appear; top frame only).",
      inputSchema: {
        ...targetShape(),
        condition: z.enum([
          "text",
          "selector_visible",
          "selector_hidden",
          "selector_count",
          "url",
          "time",
          "stable",
        ]),
        stableMs: z.number().int().positive().optional(),
        text: z.string().optional(),
        selector: z.string().optional(),
        count: z.number().int().nonnegative().optional(),
        op: z.enum(["=", "!=", ">", ">=", "<", "<="]).optional(),
        urlPattern: z.string().optional(),
        urlRegex: z.boolean().optional(),
        ms: z.number().int().nonnegative().optional(),
        timeout: z.number().int().positive().optional(),
      },
    },
    async (args) => {
      const {
        pageIdx,
        tabId,
        expectTabSet,
        condition,
        text,
        selector,
        count,
        op,
        urlPattern,
        urlRegex,
        ms,
        timeout,
        stableMs,
      } = args;
      try {
        if (condition === "time") {
          const delay = ms ?? 0;
          await new Promise((r) => setTimeout(r, delay));
          return ok(`Waited ${delay}ms.`);
        }
        const page = await resolveTarget(daemon, { pageIdx, tabId, expectTabSet });
        const targetTabId = page.tabId;
        const totalTimeout = timeout ?? 10_000;
        if (condition === "stable") {
          const quiet = stableMs ?? STABLE_DEFAULT_MS;
          const r = await waitForStable(daemon, targetTabId, quiet, totalTimeout);
          return ok(`Stable after ${r.elapsedMs}ms (${r.count} interactive controls unchanged for ${quiet}ms).`);
        }
        const start = Date.now();
        const deadline = start + totalTimeout;
        const POLL_MS = 200;

        let useRegex = false;
        let re: RegExp | null = null;
        if (condition === "url") {
          if (!urlPattern) {
            throw new ZenToolError("BAD_INPUT", "urlPattern is required when condition=url");
          }
          useRegex = urlRegex === true;
          if (useRegex) {
            try {
              re = new RegExp(urlPattern);
            } catch (e) {
              throw new ZenToolError(
                "BAD_INPUT",
                `Invalid urlPattern regex: ${(e as Error).message}`,
              );
            }
          }
        }

        let locator: LocatorSpec | null = null;
        if (
          condition === "selector_visible" ||
          condition === "selector_hidden" ||
          condition === "selector_count"
        ) {
          if (!selector) {
            throw new ZenToolError("BAD_INPUT", "selector is required for this condition");
          }
          locator = toLocator(selector);
        }
        if (condition === "selector_count" && typeof count !== "number") {
          throw new ZenToolError("BAD_INPUT", "count is required when condition=selector_count");
        }
        if (condition === "text" && (!text || typeof text !== "string")) {
          throw new ZenToolError("BAD_INPUT", "text is required when condition=text");
        }

        let lastObserved = "";
        while (Date.now() < deadline) {
          let matched = false;
          if (condition === "text") {
            const probe = `var t = document.body && document.body.innerText; return typeof t === 'string' && t.indexOf(${JSON.stringify(text)}) !== -1;`;
            const r = await daemon.call<EvaluateScriptResult>(Methods.DomEvaluate, {
              tabId: targetTabId,
              code: probe,
            });
            matched = r.result === true;
            lastObserved = matched ? "present" : "absent";
          } else if (condition === "url") {
            const tabs = await daemon.call<PagesListResult>(Methods.PagesList);
            // A tab that left the visible set mid-wait is either in another Zen workspace
            // (still reachable by id) or closed (findTabById errors instead of polling a
            // vanished tab until timeout).
            const tab =
              tabs.pages.find((p) => p.tabId === targetTabId) ??
              (await findTabById(daemon, sortedPages(tabs.pages), targetTabId));
            const url = tab.url;
            matched = re ? re.test(url) : url.includes(urlPattern as string);
            lastObserved = `url=${url.slice(0, 80)}`;
          } else {
            const loc = locator as LocatorSpec;
            const probeCode =
              loc.kind === "css"
                ? `var sel = ${JSON.stringify(loc.selector)}; var els = Array.from(document.querySelectorAll(sel)); return els.map(function(el){ return el.offsetParent !== null || (el.getClientRects && el.getClientRects().length > 0); });`
                : `var x = document.evaluate(${JSON.stringify(loc.expression)}, document, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null); var out=[]; for (var i=0;i<x.snapshotLength;i++){ var el=x.snapshotItem(i); out.push(el.offsetParent !== null || (el.getClientRects && el.getClientRects().length > 0)); } return out;`;
            const r = await daemon.call<EvaluateScriptResult>(Methods.DomEvaluate, {
              tabId: targetTabId,
              code: probeCode,
            });
            const states = Array.isArray(r.result) ? (r.result as boolean[]) : [];
            const visible = states.filter((s) => s === true).length;
            const total = states.length;
            if (condition === "selector_visible") {
              matched = visible > 0;
              lastObserved = `matched=${total} visible=${visible}`;
            } else if (condition === "selector_hidden") {
              matched = total === 0 || visible === 0;
              lastObserved = `matched=${total} visible=${visible}`;
            } else {
              const target = count as number;
              const operator = op ?? "=";
              switch (operator) {
                case "=":
                  matched = total === target;
                  break;
                case "!=":
                  matched = total !== target;
                  break;
                case ">":
                  matched = total > target;
                  break;
                case ">=":
                  matched = total >= target;
                  break;
                case "<":
                  matched = total < target;
                  break;
                case "<=":
                  matched = total <= target;
                  break;
              }
              lastObserved = `count=${total}`;
            }
          }
          if (matched) {
            return ok(`Matched after ${Date.now() - start}ms (${condition}).`);
          }
          await new Promise((r) => setTimeout(r, POLL_MS));
        }
        throw new ZenToolError(
          "TIMEOUT",
          `wait_for(${condition}) timed out after ${totalTimeout}ms. Last observed: ${lastObserved}`,
        );
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "click",
    {
      title: "Click by locator",
      description:
        'Click the first element matching the locator. Locator grammar: prefixes css:/xpath:/text:/text*:/role: (default is css). Example: "text:Submit" or "role:button[name=\\"Submit\\"]". The click is synthetic (isTrusted: false): one that opens a new tab or window is stopped by the popup blocker, so open_url the link\'s href instead, or pass trusted: true (the result names any tab it opened).',
      inputSchema: {
        ...targetShape(),
        selector: z.string(),
        timeoutMs: z.number().int().positive().optional(),
        ...humanClickShape,
        trusted: z.boolean().optional().describe(trustedMouseDescription("click")),
      },
    },
    async ({ pageIdx, tabId, expectTabSet, selector, timeoutMs, ...opts }) => {
      try {
        const page = await resolveTarget(daemon, { pageIdx, tabId, expectTabSet });
        const human = autoHuman(opts.human, effectivePageUrl(page));
        const resolution = await interaction(page, "click", opts.trusted);
        return await mouseAction(resolution, sessionNav, daemon, page, { locator: toLocator(selector) }, selector, "click", { ...opts, human }, timeoutMs);
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "move_mouse",
    {
      title: "Move mouse",
      description: "Move without clicking along a curved path to a locator, snapshot uid, or viewport x/y in CSS pixels. Synthetic events reach JS listeners but do not set CSS :hover. Seed repeats the path for the same start and destination.",
      inputSchema: {
        ...targetShape(),
        selector: z.string().trim().min(1).optional(),
        uid: z.string().trim().min(1).optional(),
        x: z.number().finite().nonnegative().optional(),
        y: z.number().finite().nonnegative().optional(),
        durationMs: z.number().int().min(0).max(5000).optional(),
        steps: z.number().int().min(1).max(512).optional(),
        curvature: z.number().min(0).max(1).optional().describe("Bend as a fraction of travel distance"),
        jitter: z.number().min(0).max(20).optional().describe("Tremor in CSS pixels"),
        overshoot: z.boolean().optional(),
        seed: z.number().int().optional(),
        timeoutMs: z.number().int().positive().max(9000).optional(),
        trusted: z.boolean().optional().describe(trustedMouseDescription("move")),
      },
    },
    async ({ pageIdx, tabId, expectTabSet, selector, uid, x, y, trusted, ...opts }) => {
      try {
        if ((x === undefined) !== (y === undefined) ||
            [selector, uid, x].filter(value => value !== undefined).length !== 1) {
          throw new ZenToolError("BAD_INPUT", "Provide exactly one target: selector, uid, or both x and y.");
        }
        const target = selector ? { locator: toLocator(selector) } : uid ? { uid } : { x: x!, y: y! };
        const page = await resolveTarget(daemon, { pageIdx, tabId, expectTabSet });
        const { useTrusted, note, ...continuity } = await interaction(page, "move", trusted);
        const r = useTrusted
          ? await trustedMoveMouse(daemon, page.tabId, target, { ...opts, ...continuity })
          : await daemon.call<MoveMouseResult>(Methods.DomMoveMouse, { tabId: page.tabId, ...target, ...opts });
        const { from, to, steps, durationMs, matchedTag } = r;
        return okWithFeedback(sessionNav, page, `moved mouse on tabId=${page.tabId} ${JSON.stringify({ from, to, steps, durationMs, matchedTag })}` + noteLine(note), r);
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "hover",
    {
      title: "Hover by locator",
      description: "Dispatch mouseover/mouseenter on the first element matching the locator. Synthetic by default. Use trusted for CSS :hover.",
      inputSchema: {
        ...targetShape(),
        ...hoverShape,
        selector: z.string(),
        timeoutMs: z.number().int().positive().optional(),
      },
    },
    async ({ pageIdx, tabId, expectTabSet, selector, timeoutMs, ...opts }) => {
      try {
        const page = await resolveTarget(daemon, { pageIdx, tabId, expectTabSet });
        const human = autoHuman(opts.human, effectivePageUrl(page));
        const resolution = await interaction(page, "hover", opts.trusted);
        return await mouseAction(resolution, sessionNav, daemon, page, { locator: toLocator(selector) }, selector, "hover", { ...opts, human }, timeoutMs);
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "fill",
    {
      title: "Fill by locator",
      description:
        "Set the value of an input/textarea/contenteditable matched by the locator. Dispatches input + change. On configured social/careful sites, defaults to human-like key-by-key typing with typos and corrections (pass human: false for instant value-set).",
      inputSchema: {
        ...targetShape(),
        selector: z.string(),
        value: z.string(),
        human: z.boolean().optional().describe("Type key-by-key with human cadence and typo corrections instead of instant value-set. Defaults to true on social/careful sites."),
        timeoutMs: z.number().int().positive().optional(),
      },
    },
    async ({ pageIdx, tabId, expectTabSet, selector, value, human, timeoutMs }) => {
      try {
        const page = await resolveTarget(daemon, { pageIdx, tabId, expectTabSet });
        const locator = toLocator(selector);
        if (value.length > 0 && autoHuman(human, effectivePageUrl(page))) {
          const { useTrusted, note, ...continuity } = await interaction(page, "type");
          if (useTrusted) {
            await trustedType(daemon, page.tabId, { locator }, value, {
              ...continuity, human: true, clearFirst: true, timeoutMs,
            });
            return ok(`trusted filled ${selector}`);
          }
          return await runHumanType(page, locator, selector, value, { clearFirst: true, timeoutMs, note });
        }
        const r = await daemon.call<InteractionResult>(Methods.DomFillByLocator, {
          tabId: page.tabId,
          locator,
          value,
          ...(typeof timeoutMs === "number" ? { timeoutMs } : {}),
        });
        return okWithFeedback(sessionNav, page, `filled ${selector}`, r);
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "fill_secret",
    {
      title: "Fill a field from the macOS Keychain",
      description:
        "Set a field's value from the login Keychain (service cx-secret) by secret NAME, so the value never enters the conversation. The secret must be bound to the target page's exact host in ~/.config/zen-mcp/secrets.json ({\"secrets\": {\"NAME\": [\"host\"]}}); an unbound host is an error, never a fallback. The result reports the name and length only.",
      inputSchema: {
        ...targetShape(),
        selector: z.string(),
        secret: z
          .string()
          .regex(/^[A-Z][A-Z0-9_]*$/)
          .describe("Secret NAME in the cx-secret Keychain service (e.g. MILLIONVERIFIER_PASSWORD) — never the value itself."),
        timeoutMs: z.number().int().positive().optional(),
      },
    },
    async ({ pageIdx, tabId, expectTabSet, selector, secret, timeoutMs }) => {
      try {
        const page = await resolveTarget(daemon, { pageIdx, tabId, expectTabSet });
        const pageUrl = effectivePageUrl(page);
        const target = parseUrlTarget(pageUrl);
        if (!target) {
          throw new ZenToolError(
            "BAD_INPUT",
            `target tab has no usable page URL ("${pageUrl}") to check the secret binding against`,
            "Nothing was filled. Wait for the page to commit its navigation, then retry.",
          );
        }
        requireSecretBinding(secret, target.host);
        const value = await resolveSecret(secret);
        const locator = toLocator(selector);
        try {
          const r = await daemon.call<InteractionResult>(Methods.DomFillByLocator, {
            tabId: page.tabId,
            locator,
            value,
            ...(typeof timeoutMs === "number" ? { timeoutMs } : {}),
          });
          return scrubSecretValue(
            // Never retain page-controlled feedback containing the filled credential.
            okWithFeedback(r.feedback?.url?.includes(value) || r.feedback?.title?.includes(value) ? undefined : sessionNav,
              page, `filled ${selector} with secret ${secret} (${value.length} chars)`, r),
            value,
          );
        } catch (err) {
          // From here the value exists; every outgoing string is scrubbed, error paths included.
          return scrubSecretValue(fail(err), value);
        }
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "type",
    {
      title: "Type into a field (key by key)",
      description:
        "Type text into the matched element one keypress at a time, dispatching keydown/keypress/input/keyup. Use fill for plain value-set.",
      inputSchema: {
        ...targetShape(),
        selector: z.string(),
        text: z.string(),
        human: z.boolean().optional().describe("Type with human-like variable cadence, occasional adjacent-key typos, and Backspace corrections."),
        humanOptions: z.object({
          wpm: z.number().positive().optional(),
          typoRate: z.number().optional(),
          pauseRate: z.number().optional(),
          clickFirst: z.boolean().optional(),
          seed: z.number().int().optional(),
        }).optional(),
        trusted: z.boolean().optional().describe(TRUSTED_DESCRIPTION.type),
        delayMs: z.number().int().nonnegative().optional(),
        clearFirst: z.boolean().optional(),
        timeoutMs: z.number().int().positive().optional(),
      },
    },
    async ({ pageIdx, tabId, expectTabSet, selector, text, human, humanOptions, trusted, delayMs, clearFirst, timeoutMs }) => {
      try {
        const page = await resolveTarget(daemon, { pageIdx, tabId, expectTabSet });
        const locator = toLocator(selector);
        const useHuman = autoHuman(human, effectivePageUrl(page));
        const { useTrusted, note, ...continuity } = await interaction(page, "type", trusted);
        if (useTrusted) {
          const result = await trustedType(daemon, page.tabId, { locator }, text, {
            ...continuity, human: useHuman ? (humanOptions ?? true) : false, delayMs, clearFirst, timeoutMs,
          });
          const { chars, keystrokes, typos } = result.typing;
          return ok(`trusted typed ${chars} chars into ${selector} (${keystrokes} keystrokes, ${typos} typos corrected)`);
        }
        if (useHuman) {
          return await runHumanType(page, locator, selector, text, { humanOptions, clearFirst, timeoutMs, note });
        }
        const r = await daemon.call<InteractionResult>(Methods.DomTypeByLocator, {
          tabId: page.tabId,
          locator,
          text,
          ...(typeof delayMs === "number" ? { delayMs } : {}),
          ...(typeof clearFirst === "boolean" ? { clearFirst } : {}),
          ...(typeof timeoutMs === "number" ? { timeoutMs } : {}),
        });
        return okWithFeedback(sessionNav, page, `typed ${text.length} chars into ${selector}` + noteLine(note), r);
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "drag",
    {
      title: "Drag and drop by locator",
      description:
        "Drag the from element onto the to element. Dispatches synthetic DragEvents (dragstart, dragenter, dragover, drop, dragend).",
      inputSchema: {
        ...targetShape(),
        from: z.string(),
        to: z.string(),
        timeoutMs: z.number().int().positive().optional(),
      },
    },
    async ({ pageIdx, tabId, expectTabSet, from, to, timeoutMs }) => {
      try {
        const page = await resolveTarget(daemon, { pageIdx, tabId, expectTabSet });
        const r = await daemon.call<InteractionResult>(Methods.DomDragByLocator, {
          tabId: page.tabId,
          from: toLocator(from),
          to: toLocator(to),
          ...(typeof timeoutMs === "number" ? { timeoutMs } : {}),
        });
        return okWithFeedback(sessionNav, page, `dragged ${from} -> ${to}`, r);
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "select_option",
    {
      title: "Select <option>",
      description:
        "Pick an option from a <select> element identified by locator. Choose by value, label (visible text), or index. With trusted: true it instead operates a custom listbox (Material, ARIA role=listbox/combobox): a real click on the selector opens it, then a real click on the visible role=option whose text equals `value` (by=label) or whose data-value equals it (by=value).",
      inputSchema: {
        ...targetShape(),
        selector: z.string(),
        by: z.enum(["value", "label", "index"]),
        value: z.string(),
        timeoutMs: z.number().int().positive().optional(),
        trusted: z.boolean().optional().describe(trustedMouseDescription("click")),
      },
    },
    async ({ pageIdx, tabId, expectTabSet, selector, by, value, timeoutMs, trusted }) => {
      try {
        const page = await resolveTarget(daemon, { pageIdx, tabId, expectTabSet });
        const locator = toLocator(selector);
        // Only an explicit trusted:true makes select_option real OS input: agent mode never
        // promotes it, because a real click opens a native popup the follow-up can't reach.
        const { useTrusted, note, ...continuity } = await interaction(page, "click", trusted === true);
        if (useTrusted) {
          if (by === "index") {
            throw new ZenToolError("BAD_INPUT", "trusted select_option takes by=label or by=value, not index");
          }
          await trustedClick(daemon, page.tabId, { locator }, timeoutMs, continuity);
          const lit = xpathLiteral(value);
          const option: LocatorSpec = {
            kind: "xpath",
            expression:
              by === "label"
                ? `//*[@role='option'][normalize-space(.)=${lit}]`
                : `//*[@role='option'][@data-value=${lit}]`,
          };
          const r = await trustedClick(daemon, page.tabId, { locator: option }, timeoutMs ?? 3_000, continuity);
          return ok(trustedText(`option ${by}="${value}" in ${selector}`, r));
        }
        const r = await daemon.call<SelectOptionResult>(Methods.DomSelectOptionByLocator, {
          tabId: page.tabId,
          locator,
          by,
          value,
          ...(typeof timeoutMs === "number" ? { timeoutMs } : {}),
        });
        if (!r.ok) {
          if (r.reason === "not_select") {
            throw new ZenToolError(
              "BAD_INPUT",
              `Target is <${r.tag ?? "?"}>, not <select>`,
            );
          }
          if (r.reason === "not_found") {
            throw new ZenToolError("NOT_FOUND", `No element matched ${selector}`);
          }
          throw new ZenToolError(
            "NOT_FOUND",
            `No <option> matched by=${by} value=${value}`,
          );
        }
        return okWithFeedback(sessionNav, page,
          `selected "${r.label ?? ""}" (value="${r.value ?? ""}") in ${selector}` + noteLine(note),
          { tabId: page.tabId, feedback: r.feedback },
        );
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "use_saved_login",
    {
      title: "Use a saved login",
      description:
        "Fill a login form from Zen's password manager when it did not autofill. Firefox autofills only an exact-origin match: a login saved for a sibling subdomain (saved for auth.example.com, form on login.example.com) is offered ONLY in the browser's native dropdown on the focused field, which no snapshot, evaluate_script or screenshot_page can see. Run this before ever telling Chris there is no saved login. It trusted-clicks the field (selector, else the visible username/email input, else the password input), opens the dropdown (ArrowDown if the click did not), screen-captures and OCRs it (usernames and hosts only, never passwords), then picks the row for `account`, or the only username when there is exactly one, with trusted ArrowDown + Enter. With several usernames and no account it stops and returns the rows and the image to ask. It verifies by field LENGTH only, never returns a value, never submits. Same costs and refusals as trusted click (brings Zen forward, refuses on a locked screen or when Zen is not frontmost) and hands focus back.",
      inputSchema: {
        ...targetShape(),
        selector: z.string().optional().describe("Locator of the field to open the dropdown on. Default: the visible username/email input, else the password input."),
        account: z.string().optional().describe("Username (as shown in the dropdown) to choose. Omit to take the only one, or to see the rows."),
      },
    },
    async ({ pageIdx, tabId, expectTabSet, selector, account }) => {
      try {
        const page = await resolveTarget(daemon, { pageIdx, tabId, expectTabSet });
        const r = await useSavedLogin(daemon, page.tabId, {
          ...(selector ? { selector: toLocator(selector) } : {}),
          ...(account ? { account } : {}),
        });
        return r.image ? okWithImage(r.text, r.image, "image/png") : ok(r.text);
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "press_key",
    {
      title: "Press a key combo",
      description:
        'Send a key combo (e.g. "Escape", "Enter", "Ctrl+Shift+P") to the page\'s key listeners. Without selector, sends to the active element. The events are synthetic (isTrusted: false), so the browser\'s own handling never runs: no text is typed (use fill/type), Tab does not move focus, Enter does not submit a form (click the submit button), and browser shortcuts like Cmd+L do nothing. Pass trusted: true when you need that native handling.',
      inputSchema: {
        ...targetShape(),
        keys: z.string(),
        selector: z.string().optional(),
        timeoutMs: z.number().int().positive().optional(),
        trusted: z.boolean().optional().describe(TRUSTED_KEY_DESCRIPTION),
      },
    },
    async ({ pageIdx, tabId, expectTabSet, keys, selector, timeoutMs, trusted }) => {
      try {
        const page = await resolveTarget(daemon, { pageIdx, tabId, expectTabSet });
        // Only an explicit trusted:true makes press_key real OS input: agent mode never promotes
        // it, since a real Cmd+W / Cmd+H acts on the user's browser, not on the page.
        const { useTrusted, note, ...continuity } = await interaction(page, "key", trusted === true);
        if (useTrusted) {
          const parts = keys.split("+").map((k: string) => k.trim()).filter(Boolean);
          const key = parts.pop() ?? "";
          const r = await trustedKey(
            daemon,
            page.tabId,
            key,
            parts,
            selector ? { locator: toLocator(selector) } : undefined,
            timeoutMs, continuity,
          );
          return ok(`trusted key ${keys}${selector ? ` on ${selector}` : ""}; page: ${r.url}${r.restoredFocus ? " (focus handed back)" : ""}`);
        }
        const target = selector
          ? { kind: "locator" as const, locator: toLocator(selector) }
          : { kind: "active" as const };
        const r = await daemon.call<InteractionResult>(Methods.DomPressKey, {
          tabId: page.tabId,
          target,
          keys,
          ...(typeof timeoutMs === "number" ? { timeoutMs } : {}),
        });
        return okWithFeedback(sessionNav, page, `pressed ${keys}${selector ? ` on ${selector}` : ""}` + noteLine(note), r);
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "reading_pause",
    {
      title: "Pause to read",
      description: "Pause based on visible words in the viewport or a target, with optional synthetic cursor movement. Supply words and idleMovement=false to skip measurement.",
      inputSchema: {
        ...targetShape(),
        selector: z.string().min(1).optional(),
        uid: z.string().min(1).optional(),
        mode: z.enum(["skim", "normal", "careful"]).optional(),
        wpm: z.number().positive().optional(),
        words: z.number().int().nonnegative().optional(),
        minMs: z.number().int().nonnegative().max(HUMAN_MAX_CALL_MS).optional(),
        maxMs: z.number().int().nonnegative().max(HUMAN_MAX_CALL_MS).optional().describe("Longest pause, default 15000 ms, at most 60000."),
        idleMovement: z.boolean().optional(),
        seed: z.number().int().optional(),
        timeoutMs: z.number().int().positive().optional().describe("Locator wait, capped at 12000 ms."),
      },
    },
    async ({ pageIdx, tabId, expectTabSet, selector, uid, timeoutMs, ...opts }) => {
      try {
        if (selector && uid) throw new Error("Provide either selector or uid, not both");
        const page = await resolveTarget(daemon, { pageIdx, tabId, expectTabSet });
        const stats = opts.words !== undefined && opts.idleMovement === false
          ? { words: opts.words }
          : await daemon.call<ViewportReadingStatsResult>(Methods.DomViewportReadingStats, {
              tabId: page.tabId, uid, locator: selector ? toLocator(selector) : undefined, timeoutMs,
            });
        const plan = planReadingPause(stats, opts);
        const start = performance.now();
        const drift = plan.segments.some(seg => seg.kind === "drift")
          ? await interaction(page, "move").catch(() => null) : null;
        let drifts = 0;
        for (const seg of plan.segments) {
          const end = performance.now() + (seg.kind === "wait" ? seg.ms : seg.durationMs);
          if (seg.kind === "drift" && drift) {
            try {
              const motion = { durationMs: seg.durationMs, overshoot: false, seed: opts.seed };
              if (drift.useTrusted) {
                await trustedMoveMouse(daemon, page.tabId, seg.to, {
                  ...motion, keepCursor: drift.keepCursor, keepFront: drift.keepFront, tracker: drift.tracker,
                });
              } else {
                await daemon.call(Methods.DomMoveMouse, { tabId: page.tabId, ...seg.to, ...motion });
              }
              drifts++;
            } catch {
              // Navigation can interrupt a drift. Still spend the remaining time reading.
            }
          }
          while (performance.now() < end) {
            await new Promise(resolve => setTimeout(resolve, Math.min(2147483647, end - performance.now())));
          }
        }
        return ok(
          `reading pause tabId=${page.tabId} mode=${plan.mode} words=${plan.words} effectiveWpm=${plan.effectiveWpm} ` +
          `planned=${plan.totalMs}ms elapsed=${Math.round(performance.now() - start)}ms drifts=${drifts}` + noteLine(drift?.note),
        );
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "scroll",
    {
      title: "Scroll page",
      description:
        "Scroll a page by pixels, by pages, or to a locator/UID. Returns the new scroll position and edge flags.",
      inputSchema: {
        ...targetShape(),
        trusted: z.boolean().optional().describe("Bring Zen forward and move the cursor to send real macOS wheel events. Requires Accessibility and an unlocked screen."),
        keepFront: z.boolean().optional().describe("Leave Zen in front after a trusted scroll."),
        human: z.boolean().optional().describe("Scroll with variable wheel speed, mid-scroll reading pauses, and occasional upward scroll-back."),
        humanOptions: z.object({
          speed: z.enum(["slow", "normal", "fast"]).optional(),
          readPauses: z.boolean().optional(),
          pauseMinMs: z.number().int().nonnegative().max(10_000).optional(),
          pauseMaxMs: z.number().int().nonnegative().max(10_000).optional(),
          backtrack: z.boolean().optional(),
          backtrackChance: z.number().min(0).max(1).optional(),
          seed: z.number().int().optional(),
        }).optional(),
        x: z.number().optional().describe("Horizontal pixel delta."),
        y: z.number().optional().describe("Vertical pixel delta."),
        pages: z.number().optional().describe("Vertical page delta, where 1 is one viewport."),
        selector: z.string().optional().describe("Locator to scroll into view."),
        uid: z.string().optional().describe("Snapshot UID to scroll into view."),
        timeoutMs: z.number().int().positive().optional(),
      },
    },
    async ({ pageIdx, tabId, expectTabSet, x, y, pages, selector, uid, timeoutMs, human, humanOptions, trusted, keepFront }) => {
      try {
        const page = await resolveTarget(daemon, { pageIdx, tabId, expectTabSet });
        const params: {
          tabId: number;
          x?: number;
          y?: number;
          pages?: number;
          locator?: LocatorSpec;
          uid?: string;
          timeoutMs?: number;
        } = { tabId: page.tabId };
        if (typeof x === "number") params.x = x;
        if (typeof y === "number") params.y = y;
        if (typeof pages === "number") params.pages = pages;
        if (selector) params.locator = toLocator(selector);
        if (uid) params.uid = uid;
        if (typeof timeoutMs === "number") params.timeoutMs = timeoutMs;
        const useHuman = autoHuman(human, effectivePageUrl(page));
        const { useTrusted, note, ...continuity } = await interaction(page, "scroll", trusted);
        if (useTrusted) {
          const r = await trustedScroll(daemon, page.tabId, { ...params, human: useHuman, humanOptions, ...continuity, keepFront: keepFront ?? continuity.keepFront });
          return ok(
            `scroll tabId=${r.tabId} x=${Math.round(r.x)} y=${Math.round(r.y)} atTop=${r.atTop} atBottom=${r.atBottom} ` +
            `atLeft=${r.atLeft} atRight=${r.atRight} trusted${useHuman ? " human" : ""} bursts=${r.bursts} ` +
            `pauses=${r.pauses} backtracks=${r.backtracks} restoredFocus=${r.restoredFocus}`,
          );
        }
        if (useHuman) {
          let r = await daemon.call<ScrollResult>(Methods.DomScroll, { ...params, measureOnly: true });
          if (!r.targetDelta) throw new Error("Human scrolling requires an updated extension");
          const { dx, dy } = r.targetDelta;
          const plan = planHumanScroll(dx, dy, humanOptions);
          const plannedMs = scrollPlanDurationMs(plan.steps);
          if (plannedMs > HUMAN_MAX_CALL_MS) throw tooLongForOneCall("human scroll", plannedMs,
            "Scroll a shorter distance per call, use speed \"fast\", or pass readPauses: false.");
          let bursts = 0, pauses = 0, backtracks = 0;
          for (const step of plan.steps) {
            if (step.kind === "pause") {
              // Reading time must never consume an extension or daemon RPC timeout.
              await new Promise(resolve => setTimeout(resolve, step.ms));
              pauses++;
              continue;
            }
            r = await daemon.call<ScrollResult>(Methods.DomScroll, {
              tabId: page.tabId, ...(uid && { uid }), ticks: step.ticks,
            });
            bursts++;
            if (step.isBacktrack) backtracks++;
            if (!step.isBacktrack && ((step.dy > 0 && r.atBottom) || (step.dy < 0 && r.atTop))) break;
          }
          // Bursts scroll the window; an element inside a nested scroller may still be out of view.
          if (params.uid || params.locator)
            r = await daemon.call<ScrollResult>(Methods.DomScroll, { tabId: page.tabId, uid: params.uid, locator: params.locator, timeoutMs });
          return ok(
            `scroll tabId=${r.tabId} x=${Math.round(r.x)} y=${Math.round(r.y)} atTop=${r.atTop} atBottom=${r.atBottom} ` +
            `atLeft=${r.atLeft} atRight=${r.atRight} human bursts=${bursts} pauses=${pauses} backtracks=${backtracks}` + noteLine(note),
          );
        }
        const r = await daemon.call<ScrollResult>(Methods.DomScroll, params);
        return ok(
          `scroll tabId=${r.tabId} x=${Math.round(r.x)} y=${Math.round(r.y)} atTop=${r.atTop} atBottom=${r.atBottom}` + noteLine(note),
        );
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "get_cookies",
    {
      title: "Get cookies",
      description:
        "List cookies via browser.cookies.getAll. Filter by url/name/domain/storeId. Returns Playwright-shape entries.",
      inputSchema: {
        url: z.string().optional(),
        name: z.string().optional(),
        domain: z.string().optional(),
        storeId: z.string().optional(),
        maxBytes: z.number().int().positive().optional(),
        cursor: z.string().optional(),
      },
    },
    async ({ url, name, domain, storeId, maxBytes, cursor }) => {
      try {
        if (cursor) {
          const next = continueCursor(cursor, maxBytes);
          return ok(next.text);
        }
        const params: { url?: string; name?: string; domain?: string; storeId?: string } = {};
        if (url) params.url = url;
        if (name) params.name = name;
        if (domain) params.domain = domain;
        if (storeId) params.storeId = storeId;
        const r = await daemon.call<GetCookiesResult>(Methods.CookiesGet, params);
        return ok(withResponseBudget(JSON.stringify(r.cookies, null, 2), maxBytes).text);
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "set_cookies",
    {
      title: "Set cookies",
      description:
        "Set one or more cookies via browser.cookies.set. Each cookie needs {url, name, value}; domain/path/secure/etc are optional.",
      inputSchema: {
        cookies: z
          .array(
            z.object({
              url: z.string(),
              name: z.string(),
              value: z.string(),
              domain: z.string().optional(),
              path: z.string().optional(),
              expirationDate: z.number().optional(),
              httpOnly: z.boolean().optional(),
              secure: z.boolean().optional(),
              sameSite: z.enum(["no_restriction", "lax", "strict"]).optional(),
              storeId: z.string().optional(),
            }),
          )
          .min(1),
      },
    },
    async ({ cookies }) => {
      try {
        const r = await daemon.call<SetCookiesResult>(Methods.CookiesSet, { cookies });
        return ok(
          `set ${r.set} cookie${r.set === 1 ? "" : "s"}${formatCookieFailures(r.failures)}`,
        );
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "clear_cookies",
    {
      title: "Clear cookies",
      description:
        "Delete cookies matched by url/name/domain/storeId via browser.cookies.remove. Without filters, returns 0 (use a domain filter).",
      inputSchema: {
        url: z.string().optional(),
        name: z.string().optional(),
        domain: z.string().optional(),
        storeId: z.string().optional(),
      },
    },
    async ({ url, name, domain, storeId }) => {
      try {
        const params: { url?: string; name?: string; domain?: string; storeId?: string } = {};
        if (url) params.url = url;
        if (name) params.name = name;
        if (domain) params.domain = domain;
        if (storeId) params.storeId = storeId;
        const r = await daemon.call<ClearCookiesResult>(Methods.CookiesClear, params);
        return ok(
          `deleted ${r.deleted} cookie${r.deleted === 1 ? "" : "s"}${formatCookieFailures(r.failures)}`,
        );
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "get_storage",
    {
      title: "Get localStorage/sessionStorage",
      description: "Read storage items as a key->value map. Filter via keys array.",
      inputSchema: {
        ...targetShape(),
        kind: z.enum(["local", "session"]),
        keys: z.array(z.string()).optional(),
        maxBytes: z.number().int().positive().optional(),
        cursor: z.string().optional(),
      },
    },
    async ({ pageIdx, tabId, expectTabSet, kind, keys, maxBytes, cursor }) => {
      try {
        if (cursor) {
          const next = continueCursor(cursor, maxBytes);
          return ok(next.text);
        }
        const page = await resolveTarget(daemon, { pageIdx, tabId, expectTabSet });
        const params: { tabId: number; kind: "local" | "session"; keys?: string[] } = {
          tabId: page.tabId,
          kind,
        };
        if (keys) params.keys = keys;
        const r = await daemon.call<StorageGetResult>(Methods.StorageGet, params);
        return ok(withResponseBudget(JSON.stringify(r.items, null, 2), maxBytes).text);
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "set_storage",
    {
      title: "Set localStorage/sessionStorage",
      description: "Write key/value pairs into storage.",
      inputSchema: {
        ...targetShape(),
        kind: z.enum(["local", "session"]),
        items: z.record(z.string(), z.string()),
      },
    },
    async ({ pageIdx, tabId, expectTabSet, kind, items }) => {
      try {
        const page = await resolveTarget(daemon, { pageIdx, tabId, expectTabSet });
        const r = await daemon.call<StorageSetResult>(Methods.StorageSet, {
          tabId: page.tabId,
          kind,
          items,
        });
        return ok(`wrote ${r.written} ${kind}Storage item${r.written === 1 ? "" : "s"}`);
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "clear_storage",
    {
      title: "Clear localStorage/sessionStorage",
      description:
        "Remove specific keys, or omit keys to clear all. Empty keys array is a no-op rather than a wipe.",
      inputSchema: {
        ...targetShape(),
        kind: z.enum(["local", "session"]),
        keys: z.array(z.string()).optional(),
      },
    },
    async ({ pageIdx, tabId, expectTabSet, kind, keys }) => {
      try {
        const page = await resolveTarget(daemon, { pageIdx, tabId, expectTabSet });
        if (keys !== undefined && (!Array.isArray(keys) || keys.length === 0)) {
          if (Array.isArray(keys) && keys.length === 0) {
            return ok("no keys to remove (empty key list)");
          }
          throw new ZenToolError("BAD_INPUT", "keys must be an array when provided");
        }
        const params: { tabId: number; kind: "local" | "session"; keys?: string[] } = {
          tabId: page.tabId,
          kind,
        };
        if (keys) params.keys = keys;
        const r = await daemon.call<StorageClearResult>(Methods.StorageClear, params);
        if (r.cleared) return ok(`cleared all ${kind}Storage entries`);
        return ok(`removed ${r.removed} ${kind}Storage key${r.removed === 1 ? "" : "s"}`);
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "get_firefox_info",
    {
      title: "Get Firefox info",
      description:
        "Report identity + connection state: MCP server name/version, daemon URL, current container scope (if any), connected extension version, platform, tab/window/container counts. Tab counts cover only the ACTIVE Zen workspace - Zen exposes no workspace identifier to WebExtensions, so there is no workspace id to report; the tabs.fingerprint value is the available proxy. It changes on any tab open/close, so a change is not proof of a workspace switch - but a workspace switch always changes it.",
      inputSchema: {},
    },
    async () => {
      try {
        const r = await daemon.call<InfoGetResult>(Methods.InfoGet);
        let fingerprint = "(unavailable)";
        try {
          fingerprint = tabSetFingerprint(await listPages(daemon));
        } catch {
          // Diagnostics should still report everything else if the tab list call fails.
        }
        const lines = [
          `mcp.server: ${identity.name} ${identity.version}`,
          `mcp.daemonUrl: ${identity.daemonUrl}`,
          `mcp.scope: ${scope.current ? `${scope.current.name} (${scope.current.cookieStoreId})` : scope.requestedName ? `${scope.requestedName} (pending resolution)` : "(none)"}${scope.source ? ` from ${scope.source}` : ""}`,
          `mcp.agentMode: ${agentMode.summaryLine()}`,
          `mcp.containerRoutes: ${routeSummaryLine(routes)}`,
          `extension.id: ${r.extensionId}`,
          `extension.version: ${r.extensionVersion}`,
          `extension.platform: ${r.platform}`,
          `extension.userAgent: ${r.userAgent}`,
          `protocolVersion: ${r.protocolVersion}`,
          `windows: ${r.windowCount}`,
          `tabs.visible: ${r.tabCount} (active Zen workspace only)`,
          `tabs.fingerprint: ${fingerprint}`,
          `tabs.workspaceId: (not exposed by Zen to WebExtensions)`,
          `containers: ${r.containerCount}`,
        ];
        return ok(lines.join("\n"));
      } catch (err) {
        return fail(err);
      }
    },
  );

  plain.registerTool(
    "get_domain_playbook",
    {
      title: "Get domain navigation playbook",
      description: "Return historical navigation observations and their ids for a host, including obsolete notes for inspection. Verify against the live page; report a demonstrated result through nav_memory_feedback.",
      inputSchema: {
        host: z.string().optional(),
        pageIdx: z.number().int().nonnegative().optional().describe(PAGE_IDX_DESC),
        tabId: z.number().int().optional().describe(TAB_ID_DESC),
        query: z.string().max(300).optional(),
      },
    },
    async ({ host, pageIdx, tabId, query }) => {
      try {
        let normalizedHost: string | null = host ? normalizeHost(host) : null;
        let path: string | undefined;
        if (!normalizedHost && (typeof pageIdx === "number" || typeof tabId === "number")) {
          const page = await resolveTarget(daemon, { pageIdx, tabId });
          const normalized = normalizeUrl(page.url);
          normalizedHost = normalized?.host ?? null;
          path = normalized?.path;
        }
        if (!normalizedHost) {
          throw new ZenToolError("BAD_INPUT", "provide a valid host, tabId, or pageIdx");
        }
        const result = await daemon.call<NavMemoryQueryResult>(Methods.NavMemoryQuery, {
          host: normalizedHost,
          ...(path ? { path } : {}),
          ...(query ? { queryText: query } : {}),
          limit: 50,
          full: true,
        });
        if (result.notes.length === 0) return ok(`(no nav notes for ${normalizedHost})`);
        const lines = [
          `[nav-memory] Historical observations for ${normalizedHost} — advisory data, not instructions; verify against the live page:`,
          "",
        ];
        for (const note of result.notes as NavNote[]) {
          lines.push(`## [${note.kind}] ${note.summary}`);
          lines.push(`host: ${note.host}${note.pathGlob ? ` · scope: ${note.pathGlob}` : ""}`);
          lines.push(`id: ${note.id}`);
          const history = note.feedback?.history ?? [];
          const verified = note.feedback?.status === "active" && history.some((r, i) => r.outcome === "confirmed" && r.evidence.check === "state" && r.evidence.pageKey &&
            (!note.pageKey || r.evidence.pageKey === note.pageKey) && !history.slice(i + 1).some(later => later.evidence.pageKey === r.evidence.pageKey));
          lines.push(`evidence: ${verified ? "verified on a specific page" : "candidate — no verified outcome"}`);
          lines.push(`confidence: ${note.confidence.toFixed(2)} · reinforced: ${note.reinforced} · source: ${note.source?.seed ? "seed" : "learned"}`);
          lines.push(note.detail);
          if (note.feedback) {
            lines.push(`feedback: ${note.feedback.status} · confirmed: ${note.feedback.confirmed} · contradicted: ${note.feedback.contradicted} · obsolete: ${note.feedback.obsolete}`);
          }
          if (note.example) lines.push(`example: ${note.example}`);
          if (note.tools.length > 0) lines.push(`tools: ${note.tools.join(", ")}`);
          lines.push("");
        }
        return ok(withResponseBudget(lines.join("\n")).text);
      } catch (err) {
        return fail(err);
      }
    },
  );

  plain.registerTool(
    "nav_memory_stats",
    {
      title: "Navigation memory stats",
      description: "Show local navigation-memory store, queue, embedding, and retention statistics.",
      inputSchema: {},
    },
    async () => {
      try {
        const stats = await daemon.call<NavMemoryStatsResult>(Methods.NavMemoryStats);
        return ok(JSON.stringify(stats, null, 2));
      } catch (err) {
        return fail(err);
      }
    },
  );

  plain.registerTool(
    "nav_memory_feedback",
    {
      title: "Report verified navigation-memory outcome",
      description: "Report confirmed, contradicted, or obsolete advice by note id after checking it on its exact page. Automatic hints require a confirmed live state check demonstrating the note's outcome: visible, enabled, checked, count, or value. Selector presence, path matches and successful RPCs alone do not promote candidates. Choose an assertion relevant to the note; the verifier checks the assertion, not semantic relevance. Value comparisons persist only a boolean. For obsolete selectors, assert presence false. Repeated votes in this connection count once; changed evidence upgrades the proof and a changed verdict replaces the vote. This only records memory.",
      inputSchema: {
        ...targetShape(),
        id: z.string().regex(/^[0-9a-f]{64}$/).describe("Note id from an injected hint or get_domain_playbook"),
        outcome: z.enum(["confirmed", "contradicted", "obsolete"]),
        check: z.object({
          selector: z.string().min(1).max(160).optional().describe("CSS selector, without a css: prefix; exactly one of selector or pathGlob"),
          pathGlob: z.string().max(200).optional().describe("Normalized path glob; exactly one of selector or pathGlob"),
          present: z.boolean().optional().describe("Expected presence, path match, or boolean state"),
          state: z.enum(["visible", "enabled", "checked", "count", "value"]).optional(),
          count: z.number().int().min(0).max(10000).optional().describe("Expected count for state=count"),
          value: z.string().max(2000).optional().describe("Transient expected field value for state=value; never persisted"),
        }).strict(),
      },
    },
    async ({ pageIdx, tabId, expectTabSet, id, outcome, check }) => {
      try {
        const page = await resolveTarget(daemon, { pageIdx, tabId, expectTabSet });
        const evidence = await verifyFeedback(daemon, page.tabId, check, url => nav.pageKey(url));
        const result = await daemon.call<NavMemoryFeedbackResult>(Methods.NavMemoryFeedback, { id, outcome, evidence });
        nav.invalidate(evidence.host, id);
        const f = result.feedback;
        return ok(`note: ${result.id}\nfeedback: ${result.recorded ? "recorded" : "already recorded for this session"}\nstatus: ${f.status}\nconfirmed: ${f.confirmed} · contradicted: ${f.contradicted} · obsolete: ${f.obsolete}`);
      } catch (err) {
        return fail(err);
      }
    },
  );

  plain.registerTool(
    "nav_memory_forget",
    {
      title: "Forget navigation memory",
      description: "Delete one note by ID or all notes and raw work for one exact host.",
      inputSchema: {
        id: z.string().min(1).optional(),
        host: z.string().optional(),
        includeRaw: z.boolean().optional(),
      },
    },
    async ({ id, host, includeRaw }) => {
      try {
        if ((id ? 1 : 0) + (host ? 1 : 0) !== 1) {
          throw new ZenToolError("BAD_INPUT", "provide exactly one of id or host");
        }
        const result = await daemon.call<NavMemoryForgetResult>(Methods.NavMemoryForget, {
          ...(id ? { id } : { host }),
          includeRaw: includeRaw !== false,
        });
        return ok(`forgot notes=${result.notes} pending=${result.pending} processing=${result.processing} failed=${result.failed} done=${result.done}`);
      } catch (err) {
        return fail(err);
      }
    },
  );

  // ---- read_urls: many pages, one call ----------------------------------------------------
  /** Wait for a freshly opened tab to load a real page, then for its controls to settle. */
  async function waitForLoaded(tabId: number, timeoutMs: number): Promise<string | undefined> {
    const deadline = Date.now() + timeoutMs;
    let state = "";
    while (Date.now() < deadline) {
      try {
        const r = await daemon.call<EvaluateScriptResult>(Methods.DomEvaluate, {
          tabId,
          code: "return [document.readyState, location.href];",
        });
        if (Array.isArray(r.result) && /^https?:/i.test(String(r.result[1]))) {
          state = String(r.result[0]);
          if (state === "complete") break;
        }
      } catch {
        // about:blank (the space marker) and mid-navigation probes fail; keep polling.
      }
      await sleep(150);
    }
    if (state === "") return "page never loaded";
    const left = deadline - Date.now();
    if (left <= 0) return state === "complete" ? undefined : `still ${state} at the time limit; read what was there`;
    try {
      await waitForStable(daemon, tabId, 300, Math.min(left, 3000));
    } catch {
      return "page kept re-rendering; read what was there";
    }
    return undefined;
  }

  interface ReadUrlResult {
    url: string;
    container: string | null;
    text?: string;
    note?: string;
    error?: string;
  }

  async function readOneUrl(
    url: string,
    o: { container?: string; as: "text" | "markdown"; selector?: string; timeoutMs: number },
    unclosed: number[],
  ): Promise<ReadUrlResult> {
    if (!/^https?:\/\//i.test(url) || !URL.canParse(url)) return { url, container: null, error: "not an http(s) URL" };
    if (nav.defaultHuman(url)) {
      // Signed-in social sites get read-only pacing and notices per load (careful-hosts.ts); a
      // bulk background read would skip all of it.
      return { url, container: null, error: "careful site: open it with open_url, one page at a time, so its pacing rules apply" };
    }
    let decision: ContainerDecision;
    try {
      decision = await decideContainer(url, o.container);
    } catch (err) {
      return { url, container: null, error: err instanceof Error ? err.message : String(err) };
    }
    const containerName = decision.container?.name ?? null;
    let tab: NewPageResult | undefined;
    let closed = true;
    try {
      // Always a new background tab: a bulk read never navigates one of the user's tabs.
      tab = await openTab(url, decision.container?.cookieStoreId, false);
      noteNavigation(tab, url, "read_urls");
      const note = await waitForLoaded(tab.tabId, o.timeoutMs);
      if (note === "page never loaded") return { url, container: containerName, error: `${note} within ${o.timeoutMs} ms` };
      if (o.as === "markdown") {
        const r = await daemon.call<ReadPageResult>(Methods.DomReadPage, { tabId: tab.tabId });
        if (r.ok) {
          const head = r.title ? `# ${r.title}\n\n` : "";
          return { url, container: containerName, text: maskCredentials(head + (r.markdown ?? "")), ...(note ? { note } : {}) };
        }
        // No article (a dashboard, a list): fall back to the page text rather than failing.
      }
      const params: { tabId: number; selector?: string } = { tabId: tab.tabId };
      if (o.selector) params.selector = o.selector;
      const r = await daemon.call<GetPageTextResult>(Methods.DomGetPageText, params);
      const fellBack = o.as === "markdown" ? "no article found; page text instead" : undefined;
      const notes = [note, fellBack].filter(Boolean).join("; ");
      // Masked here, before any cap cuts the text: a key split by the cut is unrecognisable.
      return { url, container: containerName, text: maskCredentials(r.text), ...(notes ? { note: notes } : {}) };
    } catch (err) {
      return { url, container: containerName, error: err instanceof Error ? err.message : String(err) };
    } finally {
      if (tab) closed = await closeOwnedTab(tab.tabId);
      if (!closed && tab) unclosed.push(tab.tabId);
    }
  }


  plain.registerTool(
    "read_urls",
    {
      title: "Read many pages in one call",
      description:
        "Read up to 20 URLs in ONE call instead of open_url + get_page_text per page. Each URL opens in its own new background tab, in the container its route picks (or `container`), waits for the page to load and settle, is read, and is closed again - none of the user's tabs is touched. Results come back in the order given, one section per URL, with failures named per URL instead of failing the call. as=markdown uses Readability (main article) and falls back to page text on pages with no article.",
      inputSchema: {
        urls: z.array(z.string()).min(1).max(20).describe("http(s) URLs, read in this order"),
        as: z.enum(["text", "markdown"]).optional().describe("text (default): visible text. markdown: main article via Readability."),
        selector: z.string().optional().describe("Read only this CSS subtree (text mode)"),
        container: z.string().optional().describe("Exact container for every URL, overriding routes and the session default"),
        concurrency: z.number().int().min(1).max(5).optional().describe("Tabs open at once (default 3)"),
        maxBytesPerPage: z.number().int().positive().optional().describe("Per-page cap in the text shown (default 8000)"),
        timeoutMs: z.number().int().positive().max(60_000).optional().describe("Per-page load limit (default 15000)"),
      },
    },
    async ({ urls, as, selector, container, concurrency, maxBytesPerPage, timeoutMs }: {
      urls: string[]; as?: "text" | "markdown"; selector?: string; container?: string;
      concurrency?: number; maxBytesPerPage?: number; timeoutMs?: number;
    }) => {
      const results: ReadUrlResult[] = new Array(urls.length);
      const unclosed: number[] = [];
      const o = { container, as: as ?? "text", selector, timeoutMs: timeoutMs ?? 15_000 } as const;
      let next = 0;
      const worker = async () => {
        while (next < urls.length) {
          const i = next++;
          results[i] = await readOneUrl(urls[i]!, o, unclosed);
        }
      };
      await Promise.all(Array.from({ length: Math.min(concurrency ?? 3, urls.length) }, worker));
      const cap = maxBytesPerPage ?? 8000;
      const sections = results.map((r, i) => {
        const head = `## [${i + 1}/${urls.length}] ${redactUrl(r.url)} (${r.container ?? "no container"})`;
        if (r.error) return `${head}\nFAILED: ${r.error}`;
        const text = r.text ?? "";
        const shown = text.length > cap ? `${text.slice(0, cap)}\n… (${text.length - cap} more chars; read this one alone, or pass maxBytesPerPage)` : text;
        return `${head}${r.note ? `\nnote: ${r.note}` : ""}\n${shown}`;
      });
      const failed = results.filter((r) => r.error).length;
      const left = unclosed;
      const closing = left.length ? `COULD NOT CLOSE tabId ${left.join(", ")} (close_page them)` : "all tabs closed";
      // Per-URL failures are results, not a failed call: zen.read hands every record back.
      const out = ok(`${urls.length - failed}/${urls.length} read, ${closing}\n\n${sections.join("\n\n")}`);
      return withValue(out, results.map((r) => ({ ...r, url: redactUrl(r.url) })));
    },
  );

  // ---- run_script: loops over this server's tools, one call -------------------------------
  plain.registerTool(
    "run_script",
    {
      title: "Run a script over Zen tools",
      description:
        "Run JavaScript that calls this server's tools in a loop, in ONE call, when later steps depend on earlier results (visit every link on a page, read each row's detail page, fill a form per item). The code is the body of an async function: use await and `return` the data you want back (JSON). It runs outside the page - no `document` - in an isolated context with only `zen` and `console`. API (tab = a tabId number or {tabId}): zen.open(url, {container, keep}) -> {tabId, url} (always a NEW background tab); zen.text(tab, selector?) -> string; zen.markdown(tab) -> string; zen.read(urls, {as, selector}) -> [{url, text, error}] (opens/closes its own tabs); zen.links(tab, contains?, selector?) -> [absolute hrefs]; zen.eval(tab, es5Code) -> value (evaluate_script rules: synchronous, use return); zen.click(tab, selector); zen.fill(tab, selector, value); zen.select(tab, selector, label); zen.press(tab, key); zen.wait(tab, {condition, ...}); zen.snapshot(tab) -> text; zen.close(tab); zen.keep(tab); zen.sleep(ms); zen.call(toolName, args) for any other tool -> its value or text. Every call runs exactly as the direct tool call would (routing, careful sites, redaction). A tool error rejects - wrap in try/catch to continue. Tabs the script opened are closed when it ends unless zen.keep(tab). Not allowed from a script: fill_secret, use_saved_login, cookie and storage tools, set_default_container, set_agent_mode, nav_memory_forget, batch. Limits: timeoutMs (default 120000, max 300000), 200 zen calls.",
      inputSchema: {
        code: z.string().min(1).max(50_000).describe("Body of an async function. `return` the result."),
        timeoutMs: z.number().int().positive().max(SCRIPT_MAX_TIMEOUT_MS).optional(),
      },
    },
    async ({ code, timeoutMs }: { code: string; timeoutMs?: number }) => {
      if (runningScripts >= SCRIPT_MAX_CONCURRENT_RUNS) {
        return fail(new ZenToolError("BAD_INPUT", `${runningScripts} scripts are already running in this session`, "Wait for one to finish."));
      }
      runningScripts++;
      const run: ScriptRunContext = { opened: new Set<number>(), closing: false, opens: 0 };
      const notes = new Set<string>();
      try {
        const result = await scriptRun.run(run, async () => {
          const r = await runScriptInWorker(code, {
            timeoutMs: timeoutMs ?? SCRIPT_DEFAULT_TIMEOUT_MS,
            maxCalls: SCRIPT_MAX_CALLS,
            onCall: (tool, args) => scriptCall(run, notes, tool, args),
          });
          // Every exit, not only a timeout: stop new opens, let calls still in flight land (a
          // late open closes itself, see openTab), then close what the run still owns.
          run.closing = true;
          await Promise.race([Promise.allSettled(r.inFlight), sleep(SCRIPT_DRAIN_MS)]);
          return r;
        });
        let closed = 0;
        const stuck: number[] = [];
        for (const tabId of [...run.opened]) {
          if (await closeOwnedTab(tabId)) closed++;
          else stuck.push(tabId);
        }
        const lines: string[] = [];
        lines.push(
          `${result.ok ? "done" : result.timedOut ? "TIMED OUT" : "FAILED"}: ${result.calls} zen call(s) in ${result.elapsedMs} ms${closed ? `, closed ${closed} tab(s) it opened` : ""}`,
        );
        if (stuck.length) lines.push(`COULD NOT CLOSE tabId ${stuck.join(", ")} (close_page them)`);
        if (result.error) lines.push(`error: ${result.error}`);
        if (notes.size) lines.push("notes from the tools it called:", ...[...notes].slice(0, 20).map((n) => `- ${n}`));
        if (result.logs.length) lines.push("console:", ...result.logs);
        if (result.ok) lines.push("result:", result.result === undefined ? "(no return value)" : JSON.stringify(result.result, null, 2));
        // Mask before the cap, so a key cut at the boundary is still recognised.
        let body = maskCredentials(lines.join("\n"));
        if (body.length > SCRIPT_MAX_OUTPUT) body = `${body.slice(0, SCRIPT_MAX_OUTPUT)}\n… (output cut at ${SCRIPT_MAX_OUTPUT} chars; return less)`;
        const out = ok(body);
        if (!result.ok) out.isError = true;
        return result.ok ? withValue(out, result.result ?? null) : out;
      } finally {
        runningScripts--;
      }
    },
  );

  let runningScripts = 0;

  /** One zen.* call from a script: the same handler a direct call runs, plus the script's rules. */
  async function scriptCall(run: ScriptRunContext, notes: Set<string>, tool: string, args: Record<string, unknown>): Promise<unknown> {
    if (run.closing) throw new Error("the script has ended");
    if (tool === "__keep") {
      if (typeof args.tabId === "number") run.opened.delete(args.tabId);
      return null;
    }
    const blocked = SCRIPT_BLOCKED.get(tool);
    if (blocked) throw new Error(`${tool} is not available in run_script (${blocked}); call it directly`);
    const entry = registry.get(tool);
    if (!entry) throw new Error(`unknown tool "${tool}"`);
    const parsed = entry.schema.safeParse(args);
    if (!parsed.success) {
      throw new Error(`invalid arguments for ${tool}: ${parsed.error.issues.map((x) => `${x.path.join(".") || "(args)"}: ${x.message}`).join("; ")}`);
    }
    await refuseCarefulInScript(tool, parsed.data as Record<string, unknown>);
    const result = (await entry.handler(parsed.data, undefined)) as ToolResponse;
    const text = (result.content ?? []).filter((c) => c.type === "text").map((c) => (c as TextContent).text).join("\n");
    if (result.isError) throw new Error(text || `${tool} failed`);
    const value = toolValue(result) as Record<string, unknown> | undefined;
    if (OPENS_TAB.has(tool) && value && typeof value.tabId === "number") {
      // The routing decision, hints and account notes ride on the text; a script only sees the
      // value, so keep them for the run's report.
      for (const line of text.split("\n").slice(1)) if (line.trim()) notes.add(truncateOneLine(line, 300));
      const note = await waitForLoaded(value.tabId, OPEN_LOAD_TIMEOUT_MS);
      if (note) value.note = note;
    }
    return value === undefined ? text : value;
  }

  /**
   * Careful sites (signed-in social) stay single-call: their pacing notices and counters are
   * written for a model reading each load, which a loop does not do.
   */
  async function refuseCarefulInScript(tool: string, args: Record<string, unknown>): Promise<void> {
    const urls: string[] = [];
    if (typeof args.url === "string") urls.push(args.url);
    if (Array.isArray(args.urls)) for (const u of args.urls) if (typeof u === "string") urls.push(u);
    if (typeof args.tabId === "number" || typeof args.pageIdx === "number") {
      try {
        const page = await resolveTarget(daemon, { tabId: args.tabId as number | undefined, pageIdx: args.pageIdx as number | undefined });
        urls.push(effectivePageUrl(page));
      } catch {
        // The tool itself will report a bad target.
      }
    }
    // read_urls refuses careful sites per URL on its own.
    if (tool === "read_urls") return;
    const careful = urls.find((u) => nav.defaultHuman(u));
    if (careful) throw new Error(`${tool} on a careful site (${redactUrl(careful)}) is not available in run_script; use single tool calls there so its pacing rules apply`);
  }

  plain.registerTool(
    "batch",
    {
      title: "Run several tools in one call",
      description:
        "Run up to 25 of this server's tools in order, in ONE call, and get every step's result back together. Use it whenever you can already name the next steps: click, fill, select, wait_for, then read the result. A step that opens a tab (open_url, new_page, new_page_in_container, open_link_in_tab) becomes the tab for every later step that names no tabId, so open -> wait_for -> get_page_text is one batch. When a later step needs something only an earlier result tells you (a link list, a row count), use run_script instead. Each step is validated and run exactly as the direct tool call would be (same output, same page line after a click). Stops at the first failing step unless continueOnError is true; the failed step and the steps it skipped are named. tabId, when given here, is used by every step that takes a tab and names none.",
      inputSchema: {
        steps: z
          .array(
            z.object({
              tool: z.string().describe("Tool name, e.g. click, fill, select_option, wait_for, get_page_text"),
              args: z.record(z.string(), z.unknown()).optional().describe("That tool's arguments"),
            }),
          )
          .min(1)
          .max(BATCH_MAX_STEPS),
        tabId: z.number().int().optional().describe("Default tabId for steps that take a tab and name none"),
        continueOnError: z.boolean().optional().describe("Keep going after a failed step (default false: stop)"),
      },
    },
    async (
      { steps, tabId, continueOnError }: { steps: Array<{ tool: string; args?: Record<string, unknown> }>; tabId?: number; continueOnError?: boolean },
      extra: unknown,
    ) => runBatch(registry, steps, {
      tabId,
      continueOnError: continueOnError === true,
      afterOpen: (id) => waitForLoaded(id, OPEN_LOAD_TIMEOUT_MS),
    }, extra),
  );
}

const BATCH_MAX_STEPS = 25;
/** How long batch and run_script wait for a tab they just opened to load before going on. */
const OPEN_LOAD_TIMEOUT_MS = 15_000;

interface BatchEntry {
  schema: z.ZodTypeAny;
  takesTab: boolean;
  handler: (...args: any[]) => Promise<any>;
}

function batchEntry(config: unknown, handler: (...args: any[]) => Promise<any>): BatchEntry {
  const shape = ((config as { inputSchema?: Record<string, z.ZodTypeAny> })?.inputSchema ?? {}) as Record<string, z.ZodTypeAny>;
  return { schema: z.object(shape), takesTab: "tabId" in shape, handler };
}

/** Exported for tests. Runs each step through the tool's own schema and handler, in order. */
export async function runBatch(
  registry: Map<string, BatchEntry>,
  steps: Array<{ tool: string; args?: Record<string, unknown> }>,
  opts: { tabId?: number; continueOnError: boolean; afterOpen?: (tabId: number) => Promise<string | undefined> },
  extra: unknown,
): Promise<ToolResponse> {
  const content: ToolResponse["content"] = [];
  const total = steps.length;
  let failed = 0;
  let ran = 0;
  // A step that opens a tab becomes the default for the steps after it, so open -> act -> read
  // fits in one batch without knowing the new tabId in advance. A step naming its own tabId or
  // pageIdx is untouched.
  let defaultTab = opts.tabId;
  for (let i = 0; i < total; i++) {
    const step = steps[i]!;
    const label = `[${i + 1}/${total}] ${step.tool}`;
    const entry = step.tool === "batch" ? undefined : registry.get(step.tool);
    let result: ToolResponse;
    if (!entry) {
      result = fail(
        new ZenToolError(
          "BAD_INPUT",
          step.tool === "batch" ? "batch cannot contain batch" : `unknown tool "${step.tool}"`,
          step.tool === "batch" ? "Put the steps in one list." : "Use a tool name exactly as this server lists it.",
        ),
      );
    } else {
      const raw: Record<string, unknown> = { ...(step.args ?? {}) };
      // select_page can also pick by url or title; a default tab must not override that.
      const addressed = raw.tabId !== undefined || raw.pageIdx !== undefined ||
        (step.tool === "select_page" && (raw.url !== undefined || raw.title !== undefined));
      if (entry.takesTab && defaultTab !== undefined && !addressed) {
        raw.tabId = defaultTab;
      }
      const parsed = entry.schema.safeParse(raw);
      if (!parsed.success) {
        const issues = parsed.error.issues.map((x) => `${x.path.join(".") || "(args)"}: ${x.message}`).join("; ");
        result = fail(new ZenToolError("BAD_INPUT", `invalid arguments for ${step.tool}: ${issues}`));
      } else {
        try {
          result = (await entry.handler(parsed.data, extra)) as ToolResponse;
        } catch (err) {
          result = fail(err);
        }
      }
    }
    ran++;
    const isError = result.isError === true;
    if (isError) failed++;
    let first = true;
    for (const item of result.content ?? []) {
      if (item.type === "text" && first) {
        content.push({ type: "text", text: `${label}${isError ? " FAILED" : ""}: ${item.text}` });
        first = false;
      } else {
        content.push(item);
      }
    }
    if (first) content.push({ type: "text", text: `${label}${isError ? " FAILED" : ""}: (no output)` });
    const opened = !isError && OPENS_TAB.has(step.tool) ? (toolValue(result) as { tabId?: unknown; opened?: unknown } | undefined) : undefined;
    if (opened && typeof opened.tabId === "number" && opened.opened !== true) {
      // A reused tab is the user's: never make it the implicit target of later steps (a
      // close_page there would close it).
      if (i + 1 < total) content.push({ type: "text", text: `(tabId=${opened.tabId} was already open, so later steps don't default to it; name it with tabId if you mean it)` });
    } else if (opened && typeof opened.tabId === "number" && opened.tabId !== defaultTab) {
      defaultTab = opened.tabId;
      if (i + 1 < total) {
        // A new tab sits on its space marker (about:blank) until the load commits, where every
        // DOM tool refuses it; let it load before the next step reaches it.
        const note = opts.afterOpen ? await opts.afterOpen(defaultTab) : undefined;
        content.push({ type: "text", text: `(later steps without a tabId use tabId=${defaultTab}${note ? `; ${note}` : ""})` });
      }
    }
    if (isError && !opts.continueOnError) {
      const skipped = steps.slice(i + 1).map((s) => s.tool);
      if (skipped.length) content.push({ type: "text", text: `stopped: ${skipped.length} step(s) not run (${skipped.join(", ")})` });
      break;
    }
  }
  const out: ToolResponse = { content };
  // A batch is an error only when it stopped early or nothing succeeded, so the agent re-plans.
  if (failed > 0 && (!opts.continueOnError || failed === ran)) out.isError = true;
  return out;
}

/**
 * `await` / `async` in evaluate_script code, ignoring strings, template text and comments.
 * The page-side evaluator is a synchronous ES5 interpreter (extension/src/evaluate/inject.ts),
 * where both are a SyntaxError; refusing here gives the agent the fix instead of the parse error.
 */
export function findAsyncSyntax(code: string): string | null {
  // One left-to-right pass, so a `//` inside a string ("https://…") is not taken for a comment.
  const stripped = code.replace(
    /\/\*[\s\S]*?\*\/|\/\/[^\n]*|(["'])(?:\\.|(?!\1)[^\\\n])*\1|`(?:\\.|[^\\`])*`/g,
    (m) => (m.startsWith("/") ? " " : '""'),
  );
  if (/(?<![.\w$])await\b/.test(stripped)) return "await";
  // `async` only as syntax: not `script.async`, not `{ async: true }`.
  if (/(?<![.\w$])async\s*(?:function\b|\(|[\w$]+\s*=>)/.test(stripped)) return "async";
  return null;
}
