// evaluate_script appends a "wait and recheck" note when a login check finds an empty password
// field (server/src/autofill-hint.ts). Zen's password manager fills late, so one empty look is not
// evidence of no saved login (2026-12-02, a Google re-auth handed back to the user ~4 s too early).
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  AUTOFILL_PENDING_HINT,
  autofillPendingHint,
  LOGIN_STATE_PROBE,
  parseLoginState,
  reviewLoginCheck,
} from "../server/dist/autofill-hint.js";

const CHECK = "return [...document.querySelectorAll('input')].map(i => [i.type, i.value.length > 0, i.matches(':autofill')]);";

test("documented check, empty password -> hint", () => {
  assert.equal(autofillPendingHint(CHECK, [["email", true, true], ["password", false, false]]), AUTOFILL_PENDING_HINT);
});

test("documented check, filled password -> no hint", () => {
  assert.equal(autofillPendingHint(CHECK, [["hidden", true, false], ["password", true, true]]), "");
});

test("object shapes with an empty password -> hint", () => {
  const code = "return {pw: document.querySelector('input[type=password]')}";
  assert.equal(autofillPendingHint(code, { pw: { type: "password", filled: false } }), AUTOFILL_PENDING_HINT);
  assert.equal(autofillPendingHint(code, [{ type: "password", value: "" }]), AUTOFILL_PENDING_HINT);
  assert.equal(autofillPendingHint(code, { fields: [{ type: "password", hasValue: false }] }), AUTOFILL_PENDING_HINT);
  assert.equal(autofillPendingHint(code, { type: "password", valueLength: 0 }), AUTOFILL_PENDING_HINT);
});

test("object shape with a filled password -> no hint", () => {
  assert.equal(autofillPendingHint("return password state", { type: "password", filled: true }), "");
});

test("no password field in the result -> no hint", () => {
  assert.equal(autofillPendingHint(CHECK, [["email", false, false], ["submit", true, false]]), "");
  assert.equal(autofillPendingHint(CHECK, []), "");
  assert.equal(autofillPendingHint(CHECK, null), "");
  assert.equal(autofillPendingHint(CHECK, "password"), "");
});

test("code not about login fields -> no hint even if the shape matches", () => {
  assert.equal(autofillPendingHint("return document.title", [["password", false, false]]), "");
});

test("a JSON-string check with an empty password -> hint", () => {
  assert.equal(
    autofillPendingHint("return JSON.stringify([...document.querySelectorAll('[type=password]')].map(p => [p.type, p.value.length > 0]))", JSON.stringify([["password", false, false]])),
    AUTOFILL_PENDING_HINT,
  );
});

test("scripts that only mention passwords are not login checks", () => {
  const empty = [["password", false, false]];
  // filters password fields OUT, as a form read-back does
  assert.equal(autofillPendingHint("return [...document.querySelectorAll('input')].filter(i => i.type!=='password').map(i => i.name)", empty), "");
  // reads page text that happens to say "password"
  assert.equal(autofillPendingHint("return document.body.innerText.includes('Enter your password')", empty), "");
  // sets an unrelated autocomplete attribute
  assert.equal(autofillPendingHint("document.querySelector('#q').setAttribute('autocomplete','off'); return 1", empty), "");
});

test("each real login-check form is recognised", () => {
  const empty = [["password", false, false]];
  for (const code of [
    "return [...document.querySelectorAll('input')].map(i => [i.type, i.value.length>0, i.matches(':autofill')])",
    "return document.querySelector('input[type=password]').value.length",
    'return document.querySelector(\'[type="password"]\').value.length',
    "return [...document.querySelectorAll('input')].filter(i => i.type === 'password').map(i => [i.type, i.value.length>0])",
    "return [...document.querySelectorAll('input')].filter(i => 'password' == i.type).length",
    "return [...document.querySelectorAll('input')].filter(i => i.getAttribute('type')==='password').length",
    "return document.querySelector('[autocomplete=current-password]').value.length",
  ]) {
    assert.equal(autofillPendingHint(code, empty), AUTOFILL_PENDING_HINT, code);
  }
});

// --- background tabs (2026-12-18: Google sign-in empty in a background tab, filled once selected)

const TODAY = "const p=document.querySelector('input[type=password]'); return JSON.stringify({autofilled: p.matches(':autofill'), hasValue: p.value.length>0});";
const state = (visible, passwords, filled) => ({ visible, passwords, filled, autofilled: filled });

function fakeTab({ states, rerunResult = '{"autofilled":true,"hasValue":true}', failForeground = false }) {
  const calls = [];
  let i = 0;
  return {
    calls,
    deps: {
      tabId: 244,
      probe: async () => {
        calls.push("probe");
        const s = states[Math.min(i, states.length - 1)];
        i++;
        return s;
      },
      foreground: async () => {
        calls.push("foreground");
        if (failForeground) throw new Error("no such tab");
      },
      rerun: async () => {
        calls.push("rerun");
        return rerunResult;
      },
      sleep: async () => {},
    },
  };
}

test("probe parses only its own counts-and-booleans shape", () => {
  assert.deepEqual(parseLoginState({ zenLoginProbe: true, visible: false, passwords: 1, filled: 0, autofilled: 0 }), state(false, 1, 0));
  assert.equal(parseLoginState({ visible: false, passwords: 1, filled: 0, autofilled: 0 }), null);
  assert.equal(parseLoginState("zenLoginProbe"), null);
  assert.equal(parseLoginState(null), null);
  assert.equal(parseLoginState({ zenLoginProbe: true, visible: true, passwords: "1", filled: 0, autofilled: 0 }), null);
  // the probe never reads a value back, only its length
  assert.match(LOGIN_STATE_PROBE, /value\.length>0/);
  assert.doesNotMatch(LOGIN_STATE_PROBE, /return[^;]*\.value[^.]/);
});

test("hidden tab, empty password -> foreground, wait for the fill, re-run, say submit", async () => {
  const t = fakeTab({ states: [state(false, 1, 0), state(false, 1, 0), state(true, 1, 1)] });
  const r = await reviewLoginCheck(TODAY, '{"autofilled":false,"hasValue":false}', t.deps);
  assert.deepEqual(t.calls, ["probe", "foreground", "probe", "probe", "rerun"]);
  assert.equal(r.result, '{"autofilled":true,"hasValue":true}');
  assert.match(r.note, /was in the background/);
  assert.match(r.note, /FILLED/);
  assert.match(r.note, /Do not hand this login back/);
});

test("hidden tab that stays hidden (locked screen) -> not evidence of no saved login", async () => {
  const t = fakeTab({ states: [state(false, 1, 0)], rerunResult: "still empty" });
  const r = await reviewLoginCheck(TODAY, "x", t.deps);
  assert.equal(t.calls.filter((c) => c === "foreground").length, 1);
  assert.equal(r.result, "still empty");
  assert.match(r.note, /still reports hidden/);
  assert.match(r.note, /NOT evidence of no saved login/);
});

test("foregrounded and visible but still empty -> pending hint with use_saved_login", async () => {
  const t = fakeTab({ states: [state(false, 1, 0), state(true, 1, 0)] });
  const r = await reviewLoginCheck(TODAY, "x", t.deps);
  assert.ok(r.note.endsWith(AUTOFILL_PENDING_HINT));
  assert.match(r.note, /use_saved_login/);
});

test("foreground failure keeps the original result and says select_page", async () => {
  const t = fakeTab({ states: [state(false, 1, 0)], failForeground: true });
  const r = await reviewLoginCheck(TODAY, "orig", t.deps);
  assert.equal(r.result, "orig");
  assert.deepEqual(t.calls, ["probe", "foreground"]);
  assert.match(r.note, /select_page it and recheck/);
});

test("visible tab, empty password -> the wait-and-recheck hint, no foreground", async () => {
  const t = fakeTab({ states: [state(true, 1, 0)] });
  const r = await reviewLoginCheck(TODAY, "orig", t.deps);
  assert.deepEqual(t.calls, ["probe"]);
  assert.equal(r.result, "orig");
  assert.equal(r.note, AUTOFILL_PENDING_HINT);
});

test("password already filled -> silent, nothing moved", async () => {
  for (const visible of [true, false]) {
    const t = fakeTab({ states: [state(visible, 1, 1)] });
    const r = await reviewLoginCheck(TODAY, "orig", t.deps);
    assert.deepEqual(t.calls, ["probe"]);
    assert.equal(r.note, "");
    assert.equal(r.result, "orig");
  }
});

test("hidden tab with no password field yet -> background note, no foreground", async () => {
  const t = fakeTab({ states: [state(false, 0, 0)] });
  const r = await reviewLoginCheck(TODAY, "orig", t.deps);
  assert.deepEqual(t.calls, ["probe"]);
  assert.match(r.note, /in the background/);
});

test("code not about login fields -> no probe at all", async () => {
  const t = fakeTab({ states: [state(false, 1, 0)] });
  const r = await reviewLoginCheck("return document.title", "t", t.deps);
  assert.deepEqual(t.calls, []);
  assert.equal(r.note, "");
});

test("probe unreadable (old extension) -> falls back to the shape hint", async () => {
  const deps = { ...fakeTab({ states: [null] }).deps };
  const r = await reviewLoginCheck(CHECK, [["password", false, false]], deps);
  assert.equal(r.note, AUTOFILL_PENDING_HINT);
});
