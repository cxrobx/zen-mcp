import test from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import { parseLocator } from "../server/dist/locator.js";
import { withRequiredFields, missingTargetHint, unclonableHint } from "../server/dist/tools.js";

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

test("a >> chain is refused as a bad selector instead of reaching the page as invalid CSS", () => {
  for (const spec of ["css:[role=dialog] >> text:private", "[role=dialog]>>button", "css:a >> css:b"]) {
    assert.throws(() => parseLocator(spec), (err) => {
      assert.equal(err.code, "BAD_SELECTOR");
      assert.match(err.toToolText(), /nothing was done/);
      assert.doesNotMatch(err.toToolText(), /private/);
      return true;
    });
  }
});
test("shadow piercing, child combinators and quoted or literal >> still parse", () => {
  for (const spec of ["css:my-host >>> button", "css:ul > li", 'css:a[title="x >> y"]', "css:a[title='x >> y']"]) {
    assert.deepEqual(parseLocator(spec), { kind: "css", selector: spec.slice(4) });
  }
  assert.equal(parseLocator("text:Home >> Settings").kind, "xpath");
});
test("the browser's unclonable-result error is explained as an invalid selector", () => {
  const hint = unclonableHint(new Error("Script '<anonymous code>' result is non-structured-clonable data"));
  assert.match(hint, /BAD_SELECTOR/);
  assert.match(hint, /nothing was done/);
  assert.equal(unclonableHint(new Error("network timeout")), undefined);
});
