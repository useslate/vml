import { describe, expect, test } from "vitest";
import { parseClassName, rational, serializeClassName } from "../src/index.js";

describe("class intent mapping", () => {
  test("round-trips traditional editor controls through canonical VML class tokens", () => {
    const parsed = parseClassName("Clip", "zoom-to-face remove-background p-1.5 jcut-0.8 lcut-0.25");

    expect(parsed.diagnostics).toEqual([]);
    expect(parsed.effects).toEqual([
      { kind: "framing" },
      { kind: "background-removal" },
      { kind: "padding", value: rational(3, 2) },
      { kind: "jcut", value: rational(4, 5) },
      { kind: "lcut", value: rational(1, 4) }
    ]);
    expect(serializeClassName(parsed.effects)).toBe("zoom-to-face remove-background p-1.5 jcut-0.8 lcut-0.25");
  });

  test("round-trips background removal on segment class tokens", () => {
    const parsed = parseClassName("Segment", "remove-background");

    expect(parsed.diagnostics).toEqual([]);
    expect(parsed.effects).toEqual([{ kind: "background-removal" }]);
    expect(serializeClassName(parsed.effects)).toBe("remove-background");
  });

  test("drops edit materialization effects because they have no class token", () => {
    expect(serializeClassName([{ kind: "edit", prompt: "remove the mug" }, { kind: "background-removal" }])).toBe("remove-background");
  });

  test("keeps invalid class tokens on the compiler diagnostic path", () => {
    const parsed = parseClassName("Gap", "p-1 cinematic");

    expect(parsed.effects).toEqual([]);
    expect(parsed.diagnostics.map((diagnostic) => diagnostic.code)).toEqual(["VML_CLASS_TARGET", "VML_CLASS_UNKNOWN"]);
  });

  test("rejects background removal on invalid targets", () => {
    const parsed = parseClassName("Title", "remove-background");

    expect(parsed.effects).toEqual([]);
    expect(parsed.diagnostics.map((diagnostic) => diagnostic.code)).toEqual(["VML_CLASS_TARGET"]);
  });
});
