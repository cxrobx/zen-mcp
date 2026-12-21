/**
 * Element identity for uid actions (runs in browser context, inside the snapshot bundle).
 *
 * A uid's snapshot selector is re-queried when the uid is acted on. Where an element has no
 * stable id the selector is positional (`:nth-of-type`), so when a list re-sorts or a new
 * row arrives between take_snapshot and click_by_uid, the same selector names a DIFFERENT
 * element that is still unique, and T315's ambiguity check passes. On a mail list or an
 * admin table that is an archive, delete or refund on the wrong row.
 *
 * So the snapshot also records a fingerprint of what the agent saw: tag, role, name, and
 * the text of the row-like ancestor it sits in. The row text is what tells one row's
 * "Archive" button from the next row's. Before an action the extension recomputes it and
 * refuses on any difference. A false alarm costs a re-snapshot; a miss costs a wrong click.
 *
 * Input values are never part of it (textContent excludes them), so typing into a field
 * does not invalidate its own uid.
 */

import { getElementName } from './attributeCollector.js';

const ROW_LIKE =
  'tr, li, article, [role="row"], [role="listitem"], [role="option"], [role="treeitem"], ' +
  '[role="article"], [role="menuitem"], [role="tab"], [role="gridcell"]';

const MAX_CONTEXT_CHARS = 2000;

function normalize(text: string | null | undefined): string {
  return (text ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_CONTEXT_CHARS);
}

/** FNV-1a, 32-bit, hex. Identity only, not security: the page can rewrite itself anyway. */
function hash(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

export function elementFingerprint(el: Element): string {
  let row: Element | null = null;
  try {
    row = el.closest(ROW_LIKE);
  } catch {
    row = null;
  }
  const parts = [
    el.tagName.toLowerCase(),
    el.getAttribute('role') ?? '',
    normalize(getElementName(el)),
    row ? normalize(row.textContent) : '',
  ];
  return hash(parts.join('\u241f'));
}

/**
 * Resolves a snapshot selector across open shadow roots, exactly as the action paths in
 * handlers.ts do (parts split on ' >>> '; a plain selector that matches nothing in the
 * document is also tried inside every open shadow root). Keep it identical to those copies.
 */
export function deepQueryAll(sel: string): Element[] {
  const parts = sel.split(' >>> ');
  let scopes: ParentNode[] = [document];
  for (let i = 0; i < parts.length; i++) {
    const next: Element[] = [];
    for (const scope of scopes) next.push(...Array.from(scope.querySelectorAll(parts[i] as string)));
    if (i === parts.length - 1) {
      if (next.length > 0 || parts.length > 1) return next;
      break;
    }
    scopes = next.map((e) => e.shadowRoot).filter((r): r is ShadowRoot => !!r);
  }
  const found: Element[] = [];
  const visit = (root: ParentNode): void => {
    for (const e of Array.from(root.querySelectorAll('*'))) {
      const shadow = e.shadowRoot;
      if (!shadow) continue;
      found.push(...Array.from(shadow.querySelectorAll(sel)));
      visit(shadow);
    }
  };
  visit(document);
  return found;
}

export type UidCheckResult =
  | { ok: true }
  | { ok: false; reason: 'changed' | 'not_found' | 'ambiguous' | 'invalid'; matches?: number };

/** Is the element this selector names now still the one the snapshot recorded? */
export function checkUid(selector: string, fingerprint: string): UidCheckResult {
  let matches: Element[];
  try {
    matches = deepQueryAll(selector);
  } catch {
    return { ok: false, reason: 'invalid' };
  }
  if (matches.length === 0) return { ok: false, reason: 'not_found' };
  if (matches.length > 1) return { ok: false, reason: 'ambiguous', matches: matches.length };
  const el = matches[0] as Element;
  return elementFingerprint(el) === fingerprint ? { ok: true } : { ok: false, reason: 'changed' };
}
