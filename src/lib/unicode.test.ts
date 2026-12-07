import { describe, expect, test } from "bun:test";
import { codePoint, hasBidi, hasControls, splitControls } from "./unicode";

describe("unicode controls", () => {
  test("detects bidi and invisible characters", () => {
    expect(hasBidi("report\u202Egnp.exe")).toBe(true);
    expect(hasBidi("a\u200Bb")).toBe(false);
    expect(hasControls("a\u200Bb")).toBe(true);
    expect(hasControls("plain.txt")).toBe(false);
    expect(hasControls("x")).toBe(false); // stateless across calls
    // Joiners stay: emoji sequences and Persian text need them.
    expect(hasControls("\u{1F468}\u200D\u{1F469}\u200D\u{1F467}")).toBe(false);
    expect(hasControls("\u0645\u06CC\u200C\u062E\u0648\u0627\u0647\u0645")).toBe(false);
  });
  test("splits into runs keeping every character", () => {
    const parts = splitControls("report\u202Egnp.exe\u2066");
    expect(parts).toEqual([
      { text: "report", control: false },
      { text: "\u202E", control: true },
      { text: "gnp.exe", control: false },
      { text: "\u2066", control: true },
    ]);
    expect(parts.map((p) => p.text).join("")).toBe("report\u202Egnp.exe\u2066");
    expect(codePoint("\u202E")).toBe("U+202E");
    expect(codePoint("\uFEFF")).toBe("U+FEFF");
  });
});
