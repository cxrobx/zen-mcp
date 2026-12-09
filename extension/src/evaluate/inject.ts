import { transform } from "@babel/standalone";
import { Interpreter } from "eval5";

declare global {
  interface Window {
    __zenExtMcpEvaluate?: (code: string) => unknown;
  }
}

const EVALUATION_TIMEOUT_MS = 10_000;

// Input values echoed back by a script are masked, but only ones that could be something a
// person typed: a short or boolean-like value ("on", "0", "yes") also appears all over normal
// page text, and masking it corrupted every result on an ASP.NET form (2026-12-09).
const MIN_MASKED_LENGTH = 6;
const NON_TEXT_INPUT = new Set(["checkbox", "radio", "submit", "button", "reset", "image", "range", "color"]);
const TRIVIAL_VALUES = new Set(["true", "false", "on", "off", "yes", "no", "null", "undefined"]);

function worthMasking(value: string): boolean {
  const v = value.trim();
  return v.length >= MIN_MASKED_LENGTH && !TRIVIAL_VALUES.has(v.toLowerCase());
}

/**
 * Evaluate an MCP function body without eval() or Function().
 *
 * Firefox applies the page CSP to dynamic compilation in MAIN world, so sites
 * without unsafe-eval reject the old `new Function(code)` implementation. Babel
 * lowers current JavaScript syntax to ES5 and eval5 executes the resulting AST
 * against the real page window without asking Firefox to compile a string.
 */
function evaluate(code: string): unknown {
  const wrapped = `(function () {\n${code}\n}).call(window);`;
  const transpiled = transform(wrapped, {
    presets: [["env", { modules: false, targets: { ie: "11" }, useBuiltIns: false }]],
    sourceType: "script",
    comments: false,
    compact: true,
  }).code;
  if (!transpiled) throw new Error("script transpilation produced no code");

  const interpreter = new Interpreter(window, {
    timeout: EVALUATION_TIMEOUT_MS,
    globalContextInFunction: window,
  });
  // Input type is not a reliable credential signal after a visibility toggle.
  // Capture both sides of evaluation, including scripts that clear/remove a field.
  const values = new Set<string>();
  const collect = (root: Document | ShadowRoot): void => {
    root.querySelectorAll("input, textarea").forEach((el) => {
      const input = el as HTMLInputElement;
      // A checkbox/radio/button value is a fixed form token ("on", "0", "Submit"), never typed
      // input, and masking it scrubbed those strings out of every result on the page.
      if (NON_TEXT_INPUT.has((input.type || "").toLowerCase())) return;
      if (worthMasking(input.value)) values.add(input.value);
      const initial = input.getAttribute("value");
      if (initial && worthMasking(initial)) values.add(initial);
    });
    root.querySelectorAll("*").forEach((el) => { if (el.shadowRoot) collect(el.shadowRoot); });
  };
  collect(document);
  const scrub = (text: string): string => {
    for (const value of [...values].sort((a, b) => b.length - a.length)) {
      text = text.split(value).join("[redacted input]");
    }
    return text;
  };
  try {
    const result = interpreter.evaluate(transpiled);
    collect(document);
    // Scrub the STRINGS of the result (keys included) before crossing the extension boundary.
    // Never the serialized JSON: replacing a value like "0" in that text broke every number and
    // made the result unparseable (an ASP.NET form, 2026-12-09).
    const plain = JSON.parse(JSON.stringify(result === undefined ? null : result)) as unknown;
    const walk = (v: unknown): unknown => {
      if (typeof v === "string") return scrub(v);
      if (Array.isArray(v)) return v.map(walk);
      if (v && typeof v === "object") {
        const out: Record<string, unknown> = {};
        for (const [k, x] of Object.entries(v as Record<string, unknown>)) out[scrub(k)] = walk(x);
        return out;
      }
      return v;
    };
    return walk(plain);
  } catch (error) {
    collect(document);
    throw new Error(scrub(error instanceof Error ? error.message : String(error)));
  }
}

window.__zenExtMcpEvaluate = evaluate;
