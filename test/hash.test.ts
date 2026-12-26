import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { stableHash, stableJson } from "../src/hash.js";

describe("stableHash", () => {
  it("matches SHA-256 over stable JSON without depending on Node crypto at runtime", () => {
    const value = { z: ["overlay", 3], a: { component: true, frame: 42 } };
    const json = stableJson(value);

    expect(stableHash(value)).toBe(`sha256:${createHash("sha256").update(json).digest("hex")}`);
  });
});
