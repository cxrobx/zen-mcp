import test from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import { withRequiredFields, missingTargetHint } from "../server/dist/tools.js";

test("discovery exposes current required fields without optional defaults", () => {
  const def = withRequiredFields({ inputSchema: { keys: z.string(), tabId: z.number().optional(), wait: z.number().default(1) } });
  assert.equal(def.description.trim(), "Required fields: keys.");
});
test("missing targets never echo the locator or form content", () => {
  for (const msg of ['uid "private" not found in snapshot for tabId=2', "element not found: private", "No element matched private"]) {
    const hint = missingTargetHint(new Error(msg));
    assert.match(hint, /take_snapshot/);
    assert.doesNotMatch(hint, /private/);
  }
  assert.equal(missingTargetHint(new Error("network timeout")), undefined);
});
