// evaluate_script appends a "wait and recheck" note when a login check finds an empty password
// field (server/src/autofill-hint.ts). Zen's password manager fills late, so one empty look is not
// evidence of no saved login (2026-12-02, a Google re-auth handed back to the user ~4 s too early).
import { test } from "node:test";
import assert from "node:assert/strict";
import { AUTOFILL_PENDING_HINT, autofillPendingHint } from "../server/dist/autofill-hint.js";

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
