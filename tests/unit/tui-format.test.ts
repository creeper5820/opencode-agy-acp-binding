import { describe, expect, it } from "vitest";
import { formatBar, splitBar } from "../../src/tui/format.js";

describe("TUI progress bar formatting", () => {
  it("renders uniform-height solid square bars with exact width invariant across fractions", () => {
    expect(splitBar(0, 10)).toEqual({ filled: "", empty: "■■■■■■■■■■" });
    expect(splitBar(0.016, 10)).toEqual({ filled: "■", empty: "■■■■■■■■■" });
    expect(splitBar(0.3, 10)).toEqual({ filled: "■■■", empty: "■■■■■■■" });
    expect(splitBar(0.5, 10)).toEqual({ filled: "■■■■■", empty: "■■■■■" });
    expect(splitBar(0.62, 10)).toEqual({ filled: "■■■■■■", empty: "■■■■" });
    expect(splitBar(1, 10)).toEqual({ filled: "■■■■■■■■■■", empty: "" });

    for (const width of [8, 10, 16, 18]) {
      for (const fraction of [-1, 0, 0.001, 0.02, 0.15, 0.4, 0.5, 0.73, 0.96, 0.985, 1, 2, Number.NaN]) {
        const seg = splitBar(fraction, width);
        expect(seg.filled.length + seg.empty.length).toBe(width);
        expect(formatBar(fraction, width)).toBe(`${seg.filled}${seg.empty}`);
      }
    }
  });

  it("handles zero or invalid widths gracefully", () => {
    expect(splitBar(0.5, 0)).toEqual({ filled: "", empty: "" });
    expect(splitBar(0.5, -3)).toEqual({ filled: "", empty: "" });
    expect(splitBar(0.5, Number.NaN)).toEqual({ filled: "", empty: "" });
  });
});
