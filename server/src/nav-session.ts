import { redactUrl } from "@zen-mcp/shared";

export interface SessionVisit {
  tabId: number;
  url: string;
  title?: string;
  cookieStoreId?: string;
  containerName?: string | null;
  source: string;
}

/**
 * Two URLs name the same page for reuse purposes. Deliberately conservative: only a
 * trailing-slash difference on an empty path is normalized away, because query and fragment
 * carry real state on app routes (mail.google.com/#inbox is not the inbox root).
 */
export function canonicalUrl(url: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.pathname === "/" && !parsed.search && !parsed.hash) {
      return `${parsed.protocol}//${parsed.host}`;
    }
    return parsed.href.replace(/\/$/, "");
  } catch {
    return url.replace(/\/$/, "");
  }
}

function matches(entry: SessionVisit, url?: string): boolean {
  return !url || entry.url.toLowerCase().includes(url.toLowerCase());
}

export class SessionNavTracker {
  private stacks = new Map<number, { entries: SessionVisit[]; index: number }>();
  private recent: SessionVisit[] = [];
  private tabRecency: number[] = [];

  private touch(tabId: number) {
    this.tabRecency = [tabId, ...this.tabRecency.filter(id => id !== tabId)];
  }

  private remember(entry: SessionVisit) {
    this.recent.unshift(entry);
    if (this.recent.length > 200) this.recent.pop();
  }

  recordVisit(visit: SessionVisit) {
    const { tabId } = visit;
    this.touch(tabId);
    const stack = this.stacks.get(tabId) ?? { entries: [], index: -1 };
    const prior = stack.entries[stack.index];
    if (prior && canonicalUrl(prior.url) === canonicalUrl(visit.url)) return;
    const entry = { cookieStoreId: prior?.cookieStoreId, containerName: prior?.containerName, ...visit };
    stack.entries.splice(stack.index + 1, Infinity, entry);
    if (stack.entries.length > 100) stack.entries.shift();
    stack.index = stack.entries.length - 1;
    this.stacks.set(tabId, stack);
    this.remember(entry);
  }

  recordHistoryMove(tabId: number, direction: "back" | "forward", steps: number, currentUrl?: string, title?: string) {
    const stack = this.stacks.get(tabId);
    if (!stack) return this.recordTabSelected(tabId, currentUrl, title);
    this.touch(tabId);
    stack.index = Math.max(0, Math.min(stack.entries.length - 1, stack.index + (direction === "back" ? -steps : steps)));
    const prior = stack.entries[stack.index]!;
    const entry = { ...prior, url: currentUrl ?? prior.url, title: title ?? prior.title, source: direction };
    stack.entries[stack.index] = entry;
    this.remember(entry);
  }

  recordTabSelected(tabId: number, url?: string, title?: string, container?: Pick<SessionVisit, "cookieStoreId" | "containerName">) {
    this.touch(tabId);
    if (!this.stacks.has(tabId) && url) this.recordVisit({ tabId, url, title, ...container, source: "select" });
  }

  recordTabClosed(tabId: number) {
    this.tabRecency = this.tabRecency.filter(id => id !== tabId);
    this.stacks.delete(tabId);
  }

  /** Where the tracker believes this tab is, or undefined for a tab it never saw. */
  currentEntry(tabId: number): SessionVisit | undefined {
    const stack = this.stacks.get(tabId);
    return stack?.entries[stack.index];
  }

  stepsBackTo(tabId: number, url?: string) {
    const stack = this.stacks.get(tabId);
    if (stack) {
      for (let i = stack.index - 1; i >= 0; i--) {
        const entry = stack.entries[i]!;
        if (matches(entry, url)) return { steps: stack.index - i, entry };
      }
    }
    return null;
  }

  findVisits({ url, limit = 200, tabId }: { url?: string; limit?: number; tabId?: number } = {}) {
    return this.recent.filter(v => (tabId === undefined || v.tabId === tabId) && matches(v, url)).slice(0, limit);
  }

  previousTabId(excludeTabId?: number) {
    return this.tabRecency.find(id => id !== excludeTabId);
  }

  formatHistory({ tabId, limit = 20 }: { tabId?: number; limit?: number } = {}) {
    const visits = this.findVisits({ tabId, limit });
    if (!visits.length) return "No matching visits in session history.";
    return visits.map(v => {
      const stack = this.stacks.get(v.tabId);
      const position = stack ? "stack " + (stack.index + 1) + "/" + stack.entries.length : "closed";
      return `tabId=${v.tabId} [${position}] ${v.source} ${redactUrl(v.url)}`;
    }).join("\n");
  }
}
