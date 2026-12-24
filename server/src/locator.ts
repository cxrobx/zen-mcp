import { ZenToolError } from "./errors.js";

export type ParsedLocator =
  | { kind: "css"; selector: string }
  | { kind: "xpath"; expression: string };

export function parseLocator(spec: string): ParsedLocator {
  if (typeof spec !== "string" || spec.length === 0) {
    throw new ZenToolError("BAD_SELECTOR", "Locator must be a non-empty string");
  }
  const trimmed = spec.trim();

  if (trimmed.startsWith("xpath:")) {
    return { kind: "xpath", expression: trimmed.slice(6) };
  }
  if (trimmed.startsWith("css:")) {
    return cssLocator(trimmed.slice(4));
  }
  if (trimmed.startsWith("text:")) {
    const text = trimmed.slice(5);
    const lit = xpathStringLiteral(text.toLowerCase());
    const normalized = asciiLower("normalize-space(.)");
    return {
      kind: "xpath",
      expression: `//*[${normalized}=${lit} and not(.//*[${normalized}=${lit}])]`,
    };
  }
  if (trimmed.startsWith("text*:")) {
    const text = trimmed.slice(6);
    const lit = xpathStringLiteral(text.toLowerCase());
    const normalized = asciiLower("normalize-space(.)");
    return {
      kind: "xpath",
      expression: `//*[contains(${normalized}, ${lit}) and not(.//*[contains(${normalized}, ${lit})])]`,
    };
  }
  if (trimmed.startsWith("role:")) {
    return parseRoleLocator(trimmed.slice(5));
  }
  return cssLocator(trimmed);
}

// Playwright's `css:[role=dialog] >> text:Save` is not in this grammar. Passed through, it is an
// invalid CSS selector, and the page call then died as "result is non-structured-clonable data"
// (2026-12-21). ` >>> ` is ours (it crosses a shadow root), and `>>` inside a quoted string is text.
function cssLocator(selector: string): ParsedLocator {
  const unquoted = selector.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, "");
  if (/(?<!>)>>(?!>)/.test(unquoted)) {
    throw new ZenToolError(
      "BAD_SELECTOR",
      "`>>` can't chain locators here, so nothing was done",
      `Use one locator that covers both parts, e.g. xpath://*[@role='dialog']//button[normalize-space(.)='Save'], or take_snapshot and act by uid.`,
    );
  }
  return { kind: "css", selector };
}

function parseRoleLocator(spec: string): ParsedLocator {
  const match = spec.match(/^([a-zA-Z]+)(?:\[name=(?:"([^"]*)"|'([^']*)')\])?$/);
  if (!match) {
    throw new ZenToolError(
      "BAD_SELECTOR",
      `Invalid role locator: ${spec}`,
      'Expected: role:button or role:button[name="Submit"]',
    );
  }
  const role = match[1] as string;
  const name: string | undefined = match[2] ?? match[3];
  const roleLit = xpathStringLiteral(role.toLowerCase());
  let xpath = `//*[${asciiLower("@role")}=${roleLit}`;
  if (name) {
    const nameLit = xpathStringLiteral(name.toLowerCase());
    xpath += ` and (${asciiLower("@aria-label")}=${nameLit} or ${asciiLower("normalize-space(.)")}=${nameLit})`;
  }
  xpath += "]";
  return { kind: "xpath", expression: xpath };
}

function asciiLower(expression: string): string {
  return `translate(${expression}, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz')`;
}

function xpathStringLiteral(value: string): string {
  if (!value.includes("'")) return `'${value}'`;
  if (!value.includes('"')) return `"${value}"`;
  const parts = value.split("'");
  const literals = parts.map((part, idx) => (idx > 0 ? `"'", '${part}'` : `'${part}'`));
  return `concat(${literals.join(", ")})`;
}
