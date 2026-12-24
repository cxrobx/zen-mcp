// use_saved_login (server/src/saved-login.ts): reading Firefox's saved-login dropdown from OCR
// lines, choosing a row, and refusing before anything moves. A login saved for a sibling
// subdomain is offered only in that native dropdown, so an agent that never opened it handed a
// login back as "no saved password" (2026-12-09). Pure + a fake helper; no browser, no daemon.
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

// A fake trusted-input helper, chosen per test through ZEN_MCP_INPUT_HELPER (read at call time).
const dir = mkdtempSync(join(tmpdir(), "zen-saved-login-test-"));
function fakeHelper(name, frontJson, log) {
  const path = join(dir, name);
  writeFileSync(
    path,
    `#!/bin/sh\necho "$@" >> ${JSON.stringify(log)}\nif [ "$1" = front ]; then echo '${frontJson}'; else echo '{"ok":false,"reason":"wrong_frontmost_app","frontmost":"com.example.other"}'; fi\n`,
  );
  chmodSync(path, 0o755);
  return path;
}

const {
  chooseRow,
  describeRows,
  parseDropdown,
  parseLengths,
  useSavedLogin,
  usernameKey,
} = await import("../server/dist/saved-login.js");

const line = (text, top, left = 0.1) => ({ text, top, left });

// What Firefox shows for two logins saved on sibling subdomains, plus the footer.
const TWO_SIBLINGS = [
  line("you@example.com", 0.1),
  line("From auth.example.com", 0.16),
  line("other@example.com", 0.26),
  line("From apps.example.com", 0.32),
  line("Manage Passwords", 0.45),
];

test("sibling-subdomain rows: usernames in order, each with its host", () => {
  const d = parseDropdown(TWO_SIBLINGS);
  assert.equal(d.seen, true);
  assert.deepEqual(
    d.rows.map((r) => [r.index, r.kind, r.username, r.host]),
    [
      [0, "login", "you@example.com", "auth.example.com"],
      [1, "login", "other@example.com", "apps.example.com"],
    ],
  );
  assert.match(describeRows(d.rows), /1\. you@example\.com {2}\(saved for auth\.example\.com\)/);
});

test("OCR order does not matter, only position", () => {
  const d = parseDropdown([...TWO_SIBLINGS].reverse());
  assert.deepEqual(d.rows.map((r) => r.username), ["you@example.com", "other@example.com"]);
});

test("page text with no dropdown anchor is never read as saved logins", () => {
  const d = parseDropdown([line("Email", 0.1), line("someone", 0.2), line("Forgot password?", 0.3)]);
  assert.equal(d.seen, false);
  assert.deepEqual(d.rows, []);
  assert.equal(chooseRow(d).kind, "ask");
});

test("text beside the dropdown, multi-word copy, and anything under the footer are dropped", () => {
  const d = parseDropdown([
    line("you@example.com", 0.1, 0.1),
    line("From auth.example.com", 0.16, 0.1),
    line("Sidebar", 0.12, 0.7),
    line("Sign in to your account", 0.2, 0.1),
    line("Manage Passwords", 0.3, 0.1),
    line("below", 0.5, 0.1),
  ]);
  assert.deepEqual(d.rows.map((r) => r.username), ["you@example.com"]);
});

test("a generated-password row counts toward the ArrowDown position but is never picked", () => {
  const d = parseDropdown([
    line("Use a Securely Generated Password", 0.05),
    line("you@example.com", 0.15),
    line("From auth.example.com", 0.2),
    line("Manage Passwords", 0.3),
  ]);
  assert.deepEqual(d.rows.map((r) => r.kind), ["other", "login"]);
  const c = chooseRow(d);
  assert.equal(c.kind, "pick");
  assert.equal(c.row.index, 1);
});

test("No username is a login row with an empty username", () => {
  const d = parseDropdown([line("No username", 0.1), line("From auth.example.com", 0.15)]);
  assert.equal(d.rows[0].username, "");
  assert.match(describeRows(d.rows), /\(no username\)/);
});

test("one distinct username is picked without account, even saved for two hosts", () => {
  const d = parseDropdown([
    line("you@example.com", 0.1),
    line("From auth.example.com", 0.15),
    line("you@example.com", 0.25),
    line("From apps.example.com", 0.3),
  ]);
  const c = chooseRow(d);
  assert.equal(c.kind, "pick");
  assert.equal(c.row.index, 0);
});

test("several usernames and no account: stop and ask, never guess", () => {
  const c = chooseRow(parseDropdown(TWO_SIBLINGS));
  assert.equal(c.kind, "ask");
  assert.match(c.reason, /2 different saved usernames/);
});

test("account picks its row, case-insensitively and through OCR confusions", () => {
  const d = parseDropdown(TWO_SIBLINGS);
  assert.equal(chooseRow(d, "OTHER@example.com").row.index, 1);
  const ocr = parseDropdown([line("lan@example.com", 0.1), line("From auth.example.com", 0.15)]);
  assert.equal(chooseRow(ocr, "Ian@example.com").kind, "pick");
  assert.equal(usernameKey("Bob0"), usernameKey("bobO"));
});

test("an account that matches no row stops", () => {
  const c = chooseRow(parseDropdown(TWO_SIBLINGS), "nobody@example.com");
  assert.equal(c.kind, "ask");
  assert.match(c.reason, /no row matches/);
});

test("a dropdown with no login rows stops", () => {
  const d = parseDropdown([line("Manage Passwords", 0.1)]);
  assert.equal(d.seen, true);
  assert.equal(chooseRow(d).kind, "ask");
});

test("lengths come back as one string; a masked or odd result is unknown, never a guess", () => {
  assert.deepEqual(parseLengths("zenlen u15 p12"), { username: 15, password: 12 });
  assert.deepEqual(parseLengths("zenlen u-1 p0"), { username: -1, password: 0 });
  assert.deepEqual(parseLengths("zenlen u1[redacted input] p12"), { username: null, password: null });
  assert.deepEqual(parseLengths({ u: 1 }), { username: null, password: null });
});

function recordingDaemon() {
  const calls = [];
  return { calls, call: async (method, params) => { calls.push([method, params]); return { ok: true, pages: [] }; } };
}

test("a locked screen refuses before any browser call", async () => {
  const log = join(dir, "locked.log");
  process.env.ZEN_MCP_INPUT_HELPER = fakeHelper("locked", '{"bundleId":"com.example.other","pid":1,"locked":true}', log);
  const daemon = recordingDaemon();
  await assert.rejects(useSavedLogin(daemon, 7, {}), (err) => {
    assert.match(err.message, /screen is locked/);
    assert.match(err.message, /Nothing was clicked/);
    return true;
  });
  assert.deepEqual(daemon.calls, []);
});

test("no Screen Recording: refused as a permission before any browser call, never as STALE", async () => {
  const log = join(dir, "perms.log");
  process.env.ZEN_MCP_INPUT_HELPER = fakeHelper("perms", '{"bundleId":"com.example.other","pid":1,"locked":false,"screenRecording":false}', log);
  const daemon = recordingDaemon();
  await assert.rejects(useSavedLogin(daemon, 7, {}), (err) => {
    assert.equal(err.code, "BAD_PERMS");
    assert.match(err.message, /Screen Recording is not granted/);
    assert.match(err.message, /Nothing was clicked/);
    return true;
  });
  assert.deepEqual(daemon.calls, []);
});

test("Zen not frontmost: the trusted click is refused and nothing is chosen", async () => {
  const log = join(dir, "front.log");
  process.env.ZEN_MCP_INPUT_HELPER = fakeHelper("front", '{"bundleId":"com.example.other","pid":4242,"locked":false}', log);
  const daemon = {
    calls: [],
    call: async (method, params) => {
      daemon.calls.push(method);
      if (method === "pages.list") return { pages: [] };
      return { ok: true, screenX: 100, screenY: 100, devicePixelRatio: 1, tabActive: true, windowFocused: true };
    },
  };
  await assert.rejects(useSavedLogin(daemon, 7, {}), /trusted click refused by the helper: wrong_frontmost_app/);
  const { readFileSync } = await import("node:fs");
  const helperCalls = readFileSync(log, "utf8").trim().split("\n");
  assert.ok(!helperCalls.some((l) => l.startsWith("key")), "no key pressed");
  assert.ok(!helperCalls.some((l) => l.startsWith("capture")), "nothing captured");
  // Focus goes back to the app that was in front, even on the refusal path.
  assert.equal(helperCalls.at(-1), "restore --pid 4242");
});
