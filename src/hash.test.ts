import { createHash, randomBytes } from "node:crypto";
import { expect, test } from "vitest";
import { sha256Hex } from "./hash.js";
test("sha256Hex matches node crypto", () => {
  for (const length of [0, 1, 55, 56, 63, 64, 65, 1000, 100_000]) {
    for (let round = 0; round < 5; round += 1) {
      const text = randomBytes(length).toString("latin1") + "é😀";
      expect(sha256Hex(text)).toBe(createHash("sha256").update(text, "utf8").digest("hex"));
    }
  }
});
