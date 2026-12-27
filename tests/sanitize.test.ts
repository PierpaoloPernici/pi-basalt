import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { collectSecrets, normalizeSecrets, redactSecrets, sanitizeText } from "../src/sanitize.ts";

function hasLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

describe("sanitizeText", () => {
  it("maps non-strings and blank input to an empty string", () => {
    assert.equal(sanitizeText(undefined), "");
    assert.equal(sanitizeText(null), "");
    assert.equal(sanitizeText(42), "");
    assert.equal(sanitizeText(true), "");
    assert.equal(sanitizeText({}), "");
    assert.equal(sanitizeText([]), "");
    assert.equal(sanitizeText(""), "");
    assert.equal(sanitizeText("   "), "");
    assert.equal(sanitizeText("\u0000\u009b\n"), "");
  });

  it("collapses C0 control runs including newlines and tabs to one space", () => {
    assert.equal(sanitizeText("a\nb"), "a b");
    assert.equal(sanitizeText("a\r\n\tb"), "a b");
    assert.equal(sanitizeText("\u0000x\u001fy"), "x y");
    // A whole run collapses to a SINGLE space, whatever its length.
    assert.equal(sanitizeText("a\u0000\u0000\u0000b"), "a b");
    // Ordinary spaces are NOT collapsed: only control runs become spaces
    // (2 + 1 from the newline + 2 = 5 spaces).
    assert.equal(sanitizeText("a  \n  b"), "a     b");
    // Surrounding control runs are trimmed away.
    assert.equal(sanitizeText("  \u001b  "), "");
  });

  it("collapses DEL and C1 controls", () => {
    assert.equal(sanitizeText("a\u007fb"), "a b");
    assert.equal(sanitizeText("x\u009by"), "x y");
    assert.equal(sanitizeText("\u0085loaded\u009d"), "loaded");
    assert.equal(sanitizeText("esc\u009b[31mred"), "esc [31mred");
  });

  it("keeps normal single-line text byte-identical", () => {
    assert.equal(sanitizeText("qwen3-8b"), "qwen3-8b");
    assert.equal(sanitizeText("low,medium,high"), "low,medium,high");
    assert.equal(sanitizeText("CUDA out of memory"), "CUDA out of memory");
    assert.equal(sanitizeText("https://gpu.example:8080/v1"), "https://gpu.example:8080/v1");
  });

  it("caps at maxLength without splitting surrogate pairs", () => {
    assert.equal(sanitizeText("abcdef", 3), "abc");
    assert.equal(sanitizeText("ab", 5), "ab");
    assert.equal(sanitizeText("abcdef", 6), "abcdef");
    // A cut between the halves of an emoji drops the dangling high surrogate.
    const capped = sanitizeText("x\ud83e\udd16", 2);
    assert.equal(capped, "x");
    assert.equal(hasLoneSurrogate(capped), false);
    // An emoji fully inside the budget survives intact.
    const whole = sanitizeText("\ud83e\udd16ok", 2);
    assert.equal(whole, "\ud83e\udd16");
    assert.equal(hasLoneSurrogate(whole), false);
  });

  it("trims after dropping a dangling surrogate at the cap", () => {
    // The cut lands between "a " and the emoji halves: after dropping the
    // dangling high surrogate, the trailing space is trimmed away.
    const capped = sanitizeText("a \ud83e\udd16", 3);
    assert.equal(capped, "a");
    assert.equal(hasLoneSurrogate(capped), false);
  });
});

describe("normalizeSecrets", () => {
  it("trims, drops empties, dedupes and sorts longest-first", () => {
    assert.deepEqual(
      normalizeSecrets([
        "  short  ",
        undefined,
        "",
        "   ",
        "short",
        "a-very-long-secret",
        "long",
      ]),
      ["a-very-long-secret", "short", "long"],
    );
  });

  it("handles empty and undefined-only inputs", () => {
    assert.deepEqual(normalizeSecrets([]), []);
    assert.deepEqual(normalizeSecrets([undefined, "", "  "]), []);
  });
});

describe("redactSecrets", () => {
  it("replaces every occurrence of every normalized secret", () => {
    assert.equal(
      redactSecrets("key sk-123 and sk-123 again", ["sk-123"]),
      "key [REDACTED] and [REDACTED] again",
    );
    // Untrimmed secret candidates match the trimmed value too.
    assert.equal(redactSecrets("value sk-123", [" sk-123 "]), "value [REDACTED]");
  });

  it("leaves the text untouched for empty or undefined secret lists", () => {
    assert.equal(redactSecrets("plain text", undefined), "plain text");
    assert.equal(redactSecrets("plain text", []), "plain text");
    assert.equal(redactSecrets("plain text", ["", "  "]), "plain text");
  });

  it("replaces longest-first so a short secret cannot corrupt a long one", () => {
    const text = "token abcdef and abcdefgh";
    assert.equal(
      redactSecrets(text, ["abcdef", "abcdefgh"]),
      "token [REDACTED] and [REDACTED]",
    );
    // Reversed input order produces the same result: sorting is internal.
    assert.equal(
      redactSecrets(text, ["abcdefgh", "abcdef"]),
      "token [REDACTED] and [REDACTED]",
    );
  });
});

describe("collectSecrets", () => {
  it("collects the API key and header values, normalized longest-first", () => {
    assert.deepEqual(
      collectSecrets(" key-value ", {
        "X-Token": "hdr-token",
        "X-Empty": "   ",
      }),
      ["key-value", "hdr-token"],
    );
  });

  it("drops empty inputs entirely", () => {
    assert.deepEqual(collectSecrets(), []);
    assert.deepEqual(collectSecrets(undefined, undefined), []);
    assert.deepEqual(collectSecrets("", { "X-Empty": "  " }), []);
  });
});