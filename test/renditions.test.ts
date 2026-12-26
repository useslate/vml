import { describe, expect, test } from "vitest";
import {
  assetContentKey,
  materializationLookupKey,
  paddedRenditionRange,
  parseRenditionFileName,
  RENDITION_PIPELINE_VERSION,
  renditionCovers,
  renditionFailedMarkerName,
  renditionFileName,
  renditionPromptHash,
  usedSourceRangeMs,
  type PlanOperation,
  type RenditionDescriptor
} from "../src/index.js";
import { rational } from "../src/rational.js";

function op(input: Pick<PlanOperation, "duration"> & Partial<Pick<PlanOperation, "media" | "source" | "effects">>): Pick<PlanOperation, "media" | "source" | "duration" | "effects"> {
  return { effects: [], ...input };
}

describe("renditions", () => {
  test("asset content keys are deterministic 16-character hex strings", () => {
    const stat = { size: 12345, mtimeMs: 98765.4321 };
    const key = assetContentKey(stat);

    expect(key).toBe(assetContentKey(stat));
    expect(key).toMatch(/^[a-f0-9]{16}$/);
    expect(key).not.toBe(assetContentKey({ ...stat, size: stat.size + 1 }));
    expect(key).not.toBe(assetContentKey({ ...stat, mtimeMs: stat.mtimeMs + 1 }));
  });

  test("a reversed clip's used range also covers the sound a J or L cut runs past the picture", () => {
    const media = { video: { start: rational(2), end: rational(4) }, audio: { start: rational(3, 2), end: rational(9, 2) } };
    const source = { assetId: "a", file: "./a.mp4" };
    expect(usedSourceRangeMs(op({ duration: rational(2), source, media, effects: [{ kind: "reverse" }] }))).toEqual({ startMs: 1500, endMs: 4500 });
    expect(usedSourceRangeMs(op({ duration: rational(2), source, media }))).toEqual({ startMs: 2000, endMs: 4000 });
  });

  test("used source ranges prefer media video, then source range, then duration", () => {
    expect(
      usedSourceRangeMs(
        op({
          duration: rational(4),
          source: { assetId: "a", file: "./a.mp4", range: { start: rational(1), end: rational(3) } },
          media: { video: { start: rational(333, 1000), end: rational(5, 3) } }
        })
      )
    ).toEqual({ startMs: 333, endMs: 1667 });
    expect(
      usedSourceRangeMs(
        op({
          duration: rational(4),
          source: { assetId: "a", file: "./a.mp4", range: { start: rational(3, 2), end: rational(11, 4) } }
        })
      )
    ).toEqual({ startMs: 1500, endMs: 2750 });
    expect(usedSourceRangeMs(op({ duration: rational(1, 3) }))).toEqual({ startMs: 0, endMs: 333 });
    expect(usedSourceRangeMs(op({ duration: rational(0) }))).toEqual({ startMs: 0, endMs: 1 });
  });

  test("materialization lookup keys include asset, kind, and used range", () => {
    expect(materializationLookupKey("talking", "background-removal", { startMs: 1500, endMs: 2750 })).toBe("talking:background-removal:1500-2750");
    expect(materializationLookupKey("talking", "edit", { startMs: 1500, endMs: 2750 }, "a1b2c3d4")).toBe("talking:edit:a1b2c3d4:1500-2750");
  });

  test("prompt hashes trim input and produce 8-character hex keys", () => {
    expect(renditionPromptHash("  remove the mug  ")).toBe(renditionPromptHash("remove the mug"));
    expect(renditionPromptHash("remove the mug")).toMatch(/^[a-f0-9]{8}$/);
  });

  test("padded ranges clamp and snap outward to whole-second grid", () => {
    expect(paddedRenditionRange({ startMs: 0, endMs: 250 })).toEqual({ startMs: 0, endMs: 2000 });
    expect(paddedRenditionRange({ startMs: 1200, endMs: 1300 })).toEqual({ startMs: 0, endMs: 3000 });
    expect(paddedRenditionRange({ startMs: 2501, endMs: 3999 })).toEqual({ startMs: 1000, endMs: 5000 });
  });

  test("rendition filenames round-trip for tiers and failed markers", () => {
    const descriptors: RenditionDescriptor[] = [
      {
        contentKey: "0123456789abcdef",
        kind: "background-removal",
        tier: "draft",
        range: { startMs: 0, endMs: 2000 },
        pipelineVersion: RENDITION_PIPELINE_VERSION
      },
      {
        contentKey: "fedcba9876543210",
        kind: "background-removal",
        tier: "final",
        range: { startMs: 1000, endMs: 5000 },
        pipelineVersion: 12
      }
    ];

    for (const descriptor of descriptors) {
      expect(parseRenditionFileName(renditionFileName(descriptor))).toEqual({ ...descriptor, marker: false });
      expect(parseRenditionFileName(renditionFailedMarkerName(descriptor))).toEqual({ ...descriptor, marker: true });
    }
    expect(renditionFileName(descriptors[0]!)).toBe("0123456789abcdef.background-removal.draft.0-2000.v5.mp4");
  });

  test("edit rendition filenames round-trip with prompt hashes", () => {
    const descriptor: RenditionDescriptor = {
      contentKey: "0123456789abcdef",
      kind: "edit",
      promptHash: "a1b2c3d4",
      tier: "final",
      range: { startMs: 0, endMs: 2000 },
      pipelineVersion: RENDITION_PIPELINE_VERSION
    };

    expect(renditionFileName(descriptor)).toBe("0123456789abcdef.edit.a1b2c3d4.final.0-2000.v5.mp4");
    expect(parseRenditionFileName(renditionFileName(descriptor))).toEqual({ ...descriptor, marker: false });
    expect(parseRenditionFileName(renditionFailedMarkerName(descriptor))).toEqual({ ...descriptor, marker: true });
  });

  test("foreign and near-miss rendition filenames are ignored", () => {
    expect(parseRenditionFileName("92cde35b5bc37655.webm")).toBeUndefined();
    expect(parseRenditionFileName("bg-demo-color-plate.png")).toBeUndefined();
    expect(parseRenditionFileName("c1437-bg-demo-alpha.mov")).toBeUndefined();
    expect(parseRenditionFileName("0123456789abcdef.background-removal.preview.0-1000.v4.mp4")).toBeUndefined();
    expect(parseRenditionFileName("0123456789abcdef.background-removal.final.1000-1000.v4.mp4")).toBeUndefined();
    expect(parseRenditionFileName("0123456789abcdef.background-removal.final.0-1000.v0.mp4")).toBeUndefined();
    expect(parseRenditionFileName("0123456789abcdeg.background-removal.final.0-1000.v4.mp4")).toBeUndefined();
    expect(parseRenditionFileName("0123456789abcdef.background-removal.final.0-1000.v4.webm")).toBeUndefined();
    expect(parseRenditionFileName("0123456789abcdef.edit.final.0-1000.v5.mp4")).toBeUndefined();
    expect(parseRenditionFileName("0123456789abcdef.deadbeef.final.0-1000.v5.mp4")).toBeUndefined();
    expect(parseRenditionFileName("0123456789abcdef.edit.a1b2c3.final.0-1000.v5.mp4")).toBeUndefined();
    expect(parseRenditionFileName("0123456789abcdef.background-removal.a1b2c3d4.final.0-1000.v5.mp4")).toBeUndefined();
  });

  test("rendition coverage is inclusive at the boundary", () => {
    expect(renditionCovers({ startMs: 0, endMs: 2000 }, { startMs: 0, endMs: 2000 })).toBe(true);
    expect(renditionCovers({ startMs: 0, endMs: 2000 }, { startMs: 1, endMs: 1999 })).toBe(true);
    expect(renditionCovers({ startMs: 1, endMs: 2000 }, { startMs: 0, endMs: 2000 })).toBe(false);
    expect(renditionCovers({ startMs: 0, endMs: 1950 }, { startMs: 0, endMs: 2000 })).toBe(false);
  });

  test("a rendition that ends on the source's last frame still covers the source's end", () => {
    // The helper reports its last frame's start (81373) for a range requested to 81390.
    expect(renditionCovers({ startMs: 69630, endMs: 81373 }, { startMs: 69630, endMs: 81390 })).toBe(true);
    expect(renditionCovers({ startMs: 0, endMs: 1999 }, { startMs: 0, endMs: 2000 })).toBe(true);
  });
});
