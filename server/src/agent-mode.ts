import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { NavContext } from "./nav-memory.js";
import { AgentActivityTracker, type FrontState, lockedRefusal, readFrontState } from "./trusted.js";

export const agentModeShape = {
  mode: z.enum(["background", "foreground_trusted", "auto_idle"]).optional(),
  scope: z.enum(["social", "all"]).optional(),
  idleSeconds: z.number().int().min(5).max(3600).optional(),
  onLocked: z.enum(["refuse", "fallback"]).optional(),
  stickyCursor: z.boolean().optional(),
  stickyFocus: z.boolean().optional(),
  foregroundTabs: z.boolean().optional(),
};
const schema = z.object(agentModeShape).strict();

const MODE_RANK: Record<AgentMode, number> = { background: 0, auto_idle: 1, foreground_trusted: 2 };

/**
 * Keys in `patch` that would widen trusted input relative to `current`. A tool call may only
 * narrow: lower mode, social scope, longer idle, refuse on lock, sticky/foreground flags off.
 */
export function widenedAgentModeKeys(current: AgentModeConfig, patch: AgentModePatch): string[] {
  const p = schema.parse(patch);
  const out: string[] = [];
  if (p.mode !== undefined && MODE_RANK[p.mode] > MODE_RANK[current.mode]) out.push(`mode=${p.mode}`);
  if (p.scope === "all" && current.scope !== "all") out.push("scope=all");
  if (p.idleSeconds !== undefined && p.idleSeconds < current.idleSeconds) out.push(`idleSeconds=${p.idleSeconds}`);
  if (p.onLocked === "fallback" && current.onLocked !== "fallback") out.push("onLocked=fallback");
  for (const k of ["stickyCursor", "stickyFocus", "foregroundTabs"] as const) {
    if (p[k] === true && current[k] !== true) out.push(`${k}=true`);
  }
  return out;
}
export type AgentModeConfig = Required<z.infer<typeof schema>> & { source: string };
export type AgentMode = AgentModeConfig["mode"];
export type AgentModeScope = AgentModeConfig["scope"];
export type AgentLockedBehavior = AgentModeConfig["onLocked"];
export type AgentModePatch = Partial<Omit<AgentModeConfig, "source">>;

export function agentModeConfigPath(): string {
  const base = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
  return process.env.ZEN_MCP_AGENT_MODE_FILE || join(base, "zen-mcp", "agent-mode.json");
}

const defaultLock = (mode: AgentMode) => mode === "foreground_trusted" ? "refuse" : "fallback";
// Preserve an explicit choice even when it matches the default, without adding a public config field.
const pinned = new WeakSet<AgentModeConfig>();

export function loadAgentModeConfig(cliOverrides: AgentModePatch = {}, log: (msg: string) => void = console.warn): AgentModeConfig {
  let source = "defaults";
  const settings: AgentModePatch = {};
  function apply(input: unknown, origin: string) {
    const patch = schema.parse(input);
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined) continue;
      Object.assign(settings, { [key]: value });
      source = origin;
    }
  }
  const path = agentModeConfigPath();
  try {
    apply(JSON.parse(readFileSync(path, "utf8")), "file");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") log(`Ignoring invalid agent mode config at ${path}`);
  }
  const env = process.env;
  for (const [key, name] of Object.entries({
    mode: "ZEN_MCP_AGENT_MODE", scope: "ZEN_MCP_AGENT_SCOPE",
    idleSeconds: "ZEN_MCP_AGENT_IDLE_SECONDS", onLocked: "ZEN_MCP_AGENT_ON_LOCKED",
  })) {
    if (env[name] === undefined) continue;
    try {
      apply({ [key]: key === "idleSeconds" ? Number(env[name]) : env[name] }, "env");
    } catch {
      log(`Ignoring invalid ${name}`);
    }
  }
  apply(cliOverrides, "cli");
  const config: AgentModeConfig = {
    mode: "background", scope: "social", idleSeconds: 120, stickyCursor: true, stickyFocus: true,
    foregroundTabs: true, onLocked: defaultLock(settings.mode ?? "background"), ...settings, source,
  };
  if (settings.onLocked !== undefined) pinned.add(config);
  return config;
}

type Target = { url?: string; nav: NavContext };
export type AgentAction = "click" | "key" | "scroll" | "hover" | "move" | "type";
type Resolution = {
  useTrusted: boolean; keepCursor: boolean; keepFront: boolean; tracker: AgentActivityTracker; note?: string;
};

export class AgentModeController {
  readonly tracker = new AgentActivityTracker();
  private lockPinned: boolean;

  constructor(private config: AgentModeConfig, readonly readFront: () => Promise<FrontState> = readFrontState) {
    this.lockPinned = pinned.has(config) || config.onLocked !== defaultLock(config.mode);
  }

  getConfig(): AgentModeConfig {
    const copy = { ...this.config };
    if (this.lockPinned) pinned.add(copy);
    return copy;
  }

  update(patch: AgentModePatch, source = "tool"): AgentModeConfig {
    const clean = Object.fromEntries(Object.entries(schema.parse(patch)).filter(([, v]) => v !== undefined));
    if (!Object.keys(clean).length) return this.getConfig();
    const prev = this.config;
    const next = { ...prev, ...clean, source };
    if (clean.onLocked !== undefined) this.lockPinned = true;
    if (!this.lockPinned) next.onLocked = defaultLock(next.mode);
    if (next.mode !== prev.mode || (prev.stickyCursor && !next.stickyCursor) || (prev.stickyFocus && !next.stickyFocus))
      this.tracker.reset();
    this.config = next;
    return this.getConfig();
  }

  summaryLine(): string {
    const c = this.config;
    return `${c.mode} scope=${c.scope} idleSeconds=${c.idleSeconds} onLocked=${c.onLocked} stickyCursor=${c.stickyCursor} stickyFocus=${c.stickyFocus} foregroundTabs=${c.foregroundTabs} source=${c.source}`;
  }

  private applies({ url, nav }: Target): boolean {
    return this.config.mode !== "background" && (this.config.scope === "all" || !!url && nav.defaultHuman(url));
  }

  async resolveInteraction(opts: Target & { explicitTrusted?: boolean; action: AgentAction }): Promise<Resolution> {
    const { explicitTrusted, action } = opts;
    const { config, tracker } = this;
    // An explicit one-shot while active or outside scope must not start an idle session.
    const single = {
      useTrusted: explicitTrusted === true, keepCursor: false, keepFront: false,
      tracker: explicitTrusted && config.mode === "auto_idle" ? new AgentActivityTracker() : tracker,
    };
    if (explicitTrusted === false || !this.applies(opts)) return single;
    const front = await this.readFront().catch(error => {
      if (explicitTrusted) return null;
      throw error;
    });
    if (!front) return single;
    if (front.locked) {
      tracker.reset();
      if (explicitTrusted) return single;
      if (config.onLocked === "refuse")
        throw lockedRefusal(front, action === "scroll" ? "scroll" : action === "key" || action === "type" ? "key" : "click")!;
      return { ...single, note: "screen locked — fell back to background synthetic input" };
    }
    if (explicitTrusted && config.mode === "foreground_trusted" &&
        tracker.assessIdle(front, config.idleSeconds).userReturned) {
      tracker.reset();
      return single;
    }
    if (config.mode === "auto_idle") {
      const assessment = tracker.assessIdle(front, config.idleSeconds);
      if (!assessment.idle) {
        tracker.reset();
        if (explicitTrusted) return single;
        return { ...single, note: assessment.userReturned
          ? `user activity detected (${assessment.reason}) — yielded to background mode`
          : `user active (idle ${Math.round(front.idleSeconds)}s < ${config.idleSeconds}s) — using background mode` };
      }
    }
    return { useTrusted: true, keepCursor: config.stickyCursor, keepFront: config.stickyFocus, tracker };
  }

  async resolveTabActive(opts: Target & { explicitActive?: boolean }): Promise<boolean> {
    if (opts.explicitActive !== undefined) return opts.explicitActive;
    const { config } = this;
    if (!config.foregroundTabs || !this.applies(opts)) return false;
    try {
      const front = await this.readFront();
      if (front.locked) return false;
      return config.mode !== "auto_idle" || this.tracker.assessIdle(front, config.idleSeconds).idle;
    } catch {
      return false;
    }
  }
}
