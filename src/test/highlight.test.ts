import { describe, expect, it } from "vitest";
import { highlightSegments } from "@/lib/highlight";

describe("highlightSegments", () => {
  it("splits text around a case-insensitive match, keeping original casing", () => {
    expect(highlightSegments("Vivo Y05 and vivo Y05e", "vivo")).toEqual([
      { text: "Vivo", match: true },
      { text: " Y05 and ", match: false },
      { text: "vivo", match: true },
      { text: " Y05e", match: false },
    ]);
  });

  it("returns the whole text as one non-matching segment for an empty query", () => {
    expect(highlightSegments("Samsung A15", "")).toEqual([{ text: "Samsung A15", match: false }]);
  });

  it("returns the whole text as one non-matching segment when there is no match", () => {
    expect(highlightSegments("Samsung A15", "oppo")).toEqual([
      { text: "Samsung A15", match: false },
    ]);
  });

  it("treats regex special characters in the query as literal text", () => {
    expect(highlightSegments("Price C++ model (new) costs $5.", "C++")).toEqual([
      { text: "Price ", match: false },
      { text: "C++", match: true },
      { text: " model (new) costs $5.", match: false },
    ]);
    expect(highlightSegments("a.b aab", "a.b")).toEqual([
      { text: "a.b", match: true },
      { text: " aab", match: false },
    ]);
    // A bare ".*" must not match everything.
    expect(highlightSegments("abc", ".*")).toEqual([{ text: "abc", match: false }]);
  });

  it("treats markup-looking queries as literal text, never as HTML", () => {
    const query = "<img src=x onerror=alert(1)>";
    expect(highlightSegments(`found ${query} here`, query)).toEqual([
      { text: "found ", match: false },
      { text: query, match: true },
      { text: " here", match: false },
    ]);
  });

  it("returns no segments for empty text", () => {
    expect(highlightSegments("", "vivo")).toEqual([]);
  });
});
