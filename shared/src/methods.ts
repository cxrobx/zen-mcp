import type { ScrollTick, HumanTypeOptions, TypingAction, HumanClickOptions, HumanHoverOptions, MousePathOptions, Point, Rect } from "./human.js";
import type { ActionNetwork } from "./network.js";

export const Methods = {
  ContainersList: "containers.list",
  PagesList: "pages.list",
  PagesGet: "pages.get",
  PagesNew: "pages.new",
  PagesNavigate: "pages.navigate",
  PagesSelect: "pages.select",
  PagesClose: "pages.close",
  PagesNavigateHistory: "pages.navigateHistory",
  PagesScreenshot: "pages.screenshot",
  DomTakeSnapshot: "dom.takeSnapshot",
  DomClearSnapshot: "dom.clearSnapshot",
  DomClick: "dom.click",
  DomMoveMouse: "dom.moveMouse",
  DomHover: "dom.hover",
  DomResolveLink: "dom.resolveLink",
  DomFill: "dom.fill",
  DomFillForm: "dom.fillForm",
  DomDrag: "dom.drag",
  DomResolveUidToSelector: "dom.resolveUidToSelector",
  DomEvaluate: "dom.evaluate",
  DomGetPageText: "dom.getPageText",
  DomReadPage: "dom.readPage",
  DomClickByLocator: "dom.clickByLocator",
  DomHoverByLocator: "dom.hoverByLocator",
  DomFillByLocator: "dom.fillByLocator",
  DomTypeByLocator: "dom.typeByLocator",
  DomDragByLocator: "dom.dragByLocator",
  DomSelectOptionByLocator: "dom.selectOptionByLocator",
  DomPressKey: "dom.pressKey",
  DomViewportReadingStats: "dom.viewportReadingStats",
  DomScroll: "dom.scroll",
  DomTrustedPoint: "dom.trustedPoint",
  NetworkList: "network.list",
  CookiesGet: "cookies.get",
  CookiesSet: "cookies.set",
  CookiesClear: "cookies.clear",
  StorageGet: "storage.get",
  StorageSet: "storage.set",
  StorageClear: "storage.clear",
  InfoGet: "info.get",
  NavMemoryQuery: "navMemory.query",
  NavMemoryRecordEvents: "navMemory.recordEvents",
  NavMemoryStats: "navMemory.stats",
  NavMemoryForget: "navMemory.forget",
  NavMemoryFeedback: "navMemory.feedback",
  NavMemoryEtlNow: "navMemory.etlNow",
} as const;

export type MethodName = (typeof Methods)[keyof typeof Methods];

export interface FirefoxContainer {
  cookieStoreId: string;
  name: string;
  color: string;
  icon: string;
}

export interface ContainersListResult {
  containers: FirefoxContainer[];
}

export interface PageInfo {
  tabId: number;
  windowId: number;
  index: number;
  url: string;
  title: string;
  active: boolean;
  cookieStoreId: string;
  containerName: string | null;
  /**
   * False when the tab lives in a Zen workspace other than the active one. Such a tab is
   * absent from browser.tabs.query() but still reachable by tabId (tabs.get, scripting,
   * captureTab, tabs.update all resolve ids without a workspace filter). Absent means true:
   * an older extension only ever reports the active workspace.
   */
  inActiveWorkspace?: boolean;
  /** True when the tab is unloaded (discarded); DOM tools need a navigate/select first. */
  discarded?: boolean;
}

export interface PagesListParams {
  /**
   * Also enumerate tabs in other Zen workspaces. They are found by probing tab ids, not by
   * query, and come back flagged inActiveWorkspace: false with a stale index.
   */
  includeHidden?: boolean;
}

export interface PagesListResult {
  pages: PageInfo[];
}

export interface GetPageParams {
  tabId: number;
}

/** page is null when no tab with that id exists in any workspace. */
export interface GetPageResult {
  page: PageInfo | null;
}

export interface NewPageParams {
  url: string;
  cookieStoreId?: string;
  active?: boolean;
}

export interface NewPageResult {
  tabId: number;
  windowId: number;
  url: string;
  cookieStoreId: string;
  containerName: string | null;
}

export interface NavigatePageParams {
  tabId: number;
  url: string;
}

export interface SelectPageParams {
  tabId: number;
}

export interface ClosePageParams {
  tabId: number;
}

export type NavigateHistoryDirection = "back" | "forward";

export interface NavigateHistoryParams {
  tabId: number;
  direction: NavigateHistoryDirection;
}

export interface TabIdResult {
  tabId: number;
}

export interface SnapshotUidEntry {
  uid: string;
  css: string;
  xpath?: string;
  frameId?: number;
  /**
   * Fingerprint of the element the snapshot saw (tag, role, name, row text). Every uid
   * action recomputes it in the page and refuses when it differs: a positional selector
   * that now names another row is the wrong-row click this exists to stop.
   */
  fp?: string;
}

export interface SnapshotNode {
  uid: string;
  tag: string;
  role?: string;
  name?: string;
  value?: string;
  href?: string;
  src?: string;
  text?: string;
  isIframe?: boolean;
  frameSrc?: string;
  crossOrigin?: boolean;
  aria?: Record<string, unknown>;
  computed?: Record<string, unknown>;
  children: SnapshotNode[];
}

export interface TakeSnapshotParams {
  tabId: number;
  selector?: string;
  includeAll?: boolean;
  includeIframes?: boolean;
  maxBytes?: number;
  cursor?: string;
}

export interface TakeSnapshotResult {
  tabId: number;
  snapshotId: number;
  tree: SnapshotNode | null;
  uidMap: SnapshotUidEntry[];
  truncated: boolean;
  selectorError?: string;
  /**
   * The in-page walk threw and returned nothing. An empty tree with this set is a bug to
   * report, not a page without controls.
   */
  snapshotError?: string;
}

export interface ClearSnapshotParams {
  tabId: number;
}

export interface UidActionParams {
  human?: boolean | HumanClickOptions | HumanHoverOptions;
  tabId: number;
  uid: string;
  /** dom.click only: report the requests the click set off (default true). */
  watchNetwork?: boolean;
}

export interface FillParams extends UidActionParams {
  value: string;
}

export interface FillFormParams {
  tabId: number;
  fields: Array<{ uid: string; value: string }>;
}

export interface DragParams {
  tabId: number;
  fromUid: string;
  toUid: string;
}

export interface ResolveUidResult {
  uid: string;
  css: string;
  xpath?: string;
}

export interface EvaluateScriptParams {
  tabId: number;
  code: string;
  maxBytes?: number;
  cursor?: string;
}

export interface EvaluateScriptResult {
  result: unknown;
}

export interface ScreenshotPageParams {
  tabId: number;
  format?: "jpeg" | "png";
  quality?: number;
}

export interface ScreenshotPageResult {
  tabId: number;
  dataUrl: string;
  /** Credential-shaped strings masked in the page for the capture. Absent from extensions
   *  older than 0.0.22, which captured the page as-is. */
  masked?: number;
  /** Set when the page could not be scripted (about:, PDF viewer) and was captured unmasked. */
  maskSkipped?: string;
}

export interface GetPageTextParams {
  tabId: number;
  selector?: string;
}

export interface GetPageTextResult {
  text: string;
}

export interface ReadPageParams {
  tabId: number;
}

export interface ReadPageResult {
  ok: boolean;
  reason?: string;
  message?: string;
  title?: string;
  byline?: string;
  excerpt?: string;
  siteName?: string;
  length?: number;
  markdown?: string;
}

export type LocatorSpec =
  | { kind: "css"; selector: string }
  | { kind: "xpath"; expression: string };

export interface LocatorParams {
  human?: boolean | HumanClickOptions | HumanHoverOptions;
  tabId: number;
  locator: LocatorSpec;
  timeoutMs?: number;
  /** dom.clickByLocator only: report the requests the click set off (default true). */
  watchNetwork?: boolean;
}

export interface LocatorActionResult {
  tabId: number;
  matchedTag?: string;
}

export interface ActionFeedback {
  url: string;
  title: string;
  activeElement?: {
    tag: string;
    name?: string;
  };
  navigated: boolean;
}

export interface InteractionResult extends TabIdResult {
  typing?: { chars: number; keystrokes: number; typos: number; durationMs: number };
  hoverPoint?: Point & { relX: number; relY: number };
  dwellMs?: number;
  selected?: boolean;
  clickPoint?: Point & { relX: number; relY: number };
  matchedTag?: string;
  /**
   * Set when something else was painted over the click point: a short description of it.
   * The click still went to the intended element (events are dispatched on the element,
   * not at coordinates), so this explains a click that "worked" and changed nothing -
   * typically a consent or cookie modal holding the app in a modal state.
   */
  occludedBy?: string;
  /**
   * Set when the clicked element is (inside) a `target="_blank"` http(s) link whose click the
   * page did not cancel: the absolute URL it opens. A synthetic click carries no user
   * activation, so the popup blocker usually stops the new tab; open_url this URL instead.
   */
  opensNewTab?: string;
  feedback?: ActionFeedback;
  /** Requests the click set off (extension >= 0.0.28, clicks only, unless watchNetwork: false). */
  network?: ActionNetwork;
}

export interface MoveMouseParams extends MousePathOptions {
  tabId: number;
  uid?: string;
  locator?: LocatorSpec;
  x?: number;
  y?: number;
  timeoutMs?: number;
}

export interface MoveMouseResult {
  tabId: number;
  from: Point;
  to: Point;
  steps: number;
  durationMs: number;
  matchedTag?: string;
  feedback?: ActionFeedback;
}

/**
 * Opt-in trusted input: where on screen to post a real OS click for one element. The
 * extension brings the tab's window to the front (activate=true), scrolls the element into
 * view, and reports the visible centre in screen CSS px. Called twice per trusted click:
 * once to prepare, once (activate=false, scroll=false) as the last check before firing.
 */
export interface TrustedPointParams {
  requireEditableFocus?: boolean;
  screenPoint?: Point;
  x?: number;
  y?: number;
  tabId: number;
  uid?: string;
  locator?: LocatorSpec;
  activate: boolean;
  scroll: boolean;
  timeoutMs?: number;
}

export interface TrustedPointResult {
  rect?: Rect;
  ok: boolean;
  /** not_found | not_visible | covered | ambiguous | tab_not_active | window_not_focused */
  reason?: string;
  coveredBy?: string;
  /** With reason "ambiguous": how many elements a uid's snapshot selector matched. */
  matches?: number;
  clientX?: number;
  clientY?: number;
  screenX?: number;
  screenY?: number;
  devicePixelRatio?: number;
  /** With an x/y point (extension 0.0.31+): the viewport size in CSS pixels. */
  viewportWidth?: number;
  viewportHeight?: number;
  matchedTag?: string;
  /** Whether the tab is active and its window focused, read by the extension. */
  tabActive?: boolean;
  windowFocused?: boolean;
  url?: string;
  title?: string;
}

export interface FillByLocatorParams extends LocatorParams {
  value: string;
}

export interface TypeByLocatorParams extends Omit<LocatorParams, "human"> {
  human?: boolean | HumanTypeOptions;
  actions?: TypingAction[];
  finalize?: boolean;
  clickFirst?: boolean;
  continuation?: boolean;
  text: string;
  delayMs?: number;
  clearFirst?: boolean;
}

export interface DragByLocatorParams {
  tabId: number;
  from: LocatorSpec;
  to: LocatorSpec;
  timeoutMs?: number;
}

export type SelectOptionBy = "value" | "label" | "index";

export interface SelectOptionByLocatorParams extends LocatorParams {
  by: SelectOptionBy;
  value: string;
}

export interface SelectOptionResult {
  ok: boolean;
  reason?: string;
  tag?: string;
  value?: string;
  label?: string;
  feedback?: ActionFeedback;
}

export type PressKeyTarget =
  | { kind: "locator"; locator: LocatorSpec }
  | { kind: "active" };

export interface PressKeyParams {
  tabId: number;
  target: PressKeyTarget;
  keys: string;
  timeoutMs?: number;
}

export interface ViewportReadingStatsParams {
  tabId: number;
  uid?: string;
  locator?: LocatorSpec;
  timeoutMs?: number;
}
export interface ViewportReadingStatsResult {
  tabId: number;
  words: number;
  chars: number;
  viewport: { width: number; height: number };
  focusRect?: Rect;
}

export interface ScrollParams {
  measureOnly?: boolean;
  ticks?: ScrollTick[];
  tabId: number;
  x?: number;
  y?: number;
  pages?: number;
  locator?: LocatorSpec;
  uid?: string;
  timeoutMs?: number;
}

export interface ScrollResult {
  viewportWidth?: number;
  viewportHeight?: number;
  targetDelta?: { dx: number; dy: number };
  tabId: number;
  x: number;
  y: number;
  atTop: boolean;
  atBottom: boolean;
  atLeft: boolean;
  atRight: boolean;
}

export interface CookieEntry {
  name: string;
  value: string;
  domain?: string;
  path?: string;
  expirationDate?: number;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: "no_restriction" | "lax" | "strict";
  storeId?: string;
}

export interface GetCookiesParams {
  url?: string;
  name?: string;
  domain?: string;
  storeId?: string;
  maxBytes?: number;
  cursor?: string;
}

export interface GetCookiesResult {
  cookies: CookieEntry[];
}

export interface SetCookiesParams {
  cookies: Array<CookieEntry & { url: string }>;
}

export interface SetCookiesResult {
  set: number;
  failures?: Array<{ name: string; domain?: string; reason: string }>;
}

export interface ClearCookiesParams {
  url?: string;
  name?: string;
  domain?: string;
  storeId?: string;
}

export interface ClearCookiesResult {
  deleted: number;
  failures?: Array<{ name: string; domain?: string; reason: string }>;
}

export type StorageKind = "local" | "session";

export interface StorageGetParams {
  tabId: number;
  kind: StorageKind;
  keys?: string[];
  maxBytes?: number;
  cursor?: string;
}

export interface StorageGetResult {
  items: Record<string, string | null>;
}

export interface StorageSetParams {
  tabId: number;
  kind: StorageKind;
  items: Record<string, string>;
}

export interface StorageSetResult {
  written: number;
}

export interface StorageClearParams {
  tabId: number;
  kind: StorageKind;
  keys?: string[];
}

export interface StorageClearResult {
  removed: number;
  cleared: boolean;
}

export interface InfoGetResult {
  extensionId: string;
  extensionVersion: string;
  userAgent: string;
  platform: string;
  windowCount: number;
  tabCount: number;
  containerCount: number;
  protocolVersion: number;
}

export interface ResolveLinkParams {
  tabId: number;
  uid?: string;
  locator?: LocatorSpec;
  timeoutMs?: number;
  human?: boolean | HumanHoverOptions;
}

export interface ResolveLinkResult {
  tabId: number;
  href: string;
  text?: string;
  matchedTag?: string;
  hoverPoint?: Point & { relX: number; relY: number };
  dwellMs?: number;
}
