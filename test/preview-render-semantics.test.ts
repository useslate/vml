import { describe, expect, test } from "vitest";
import { check, compile, loadProject, rational, toRenderGraph, type HostFacts } from "../src/index.js";
import { sliceAnimations } from "../src/animation.js";
import { evaluateAnimations, resolveVisualStyle } from "../src/browser.js";
import { MOTION_PRESETS } from "../src/motion-presets.js";
import type { AnimationIntent, RenderEffectNode, RenderLayer, RenderVisual, VideoProfile } from "../src/types.js";
import { memoryHost, projectFile } from "./helpers.js";

const root = "/project";
const profile: VideoProfile = { frameRate: rational(30), width: 1920, height: 1080 };

async function loadSource(files: Record<string, string>, entryName = "main.vml") {
  const entry = projectFile(root, entryName);
  return loadProject(entry, memoryHost(files, root));
}

function renderLayer(input: {
  durationInFrames?: number;
  visual?: RenderVisual;
  effects?: RenderEffectNode[];
}): RenderLayer {
  const layer = {
    id: "layer",
    sourceOperationId: "main:0",
    kind: "title" as const,
    sequenceId: "main",
    timeline: {
      startFrame: 0,
      lane: 0,
      durationInFrames: input.durationInFrames ?? 60,
      trackId: "graphics",
      zIndex: 0
    },
    effects: input.effects ?? []
  };
  return input.visual ? { ...layer, visual: input.visual } : layer;
}

function visual(input: Partial<RenderVisual>): RenderVisual {
  return {
    objectFit: "cover",
    opacity: 1,
    blendMode: "normal",
    ...input
  };
}

describe("evaluateAnimations", () => {
  test("clamps before-first and after-last frames to boundary keyframes", () => {
    const animations: AnimationIntent[] = [
      {
        property: "opacity",
        domain: "local",
        keys: [
          { at: "start", value: 0 },
          { at: "end", value: 1, easing: "linear" }
        ]
      }
    ];

    expect(evaluateAnimations(animations, -4, 60, profile).opacity).toBe(0);
    expect(evaluateAnimations(animations, 0, 60, profile).opacity).toBe(0);
    expect(evaluateAnimations(animations, 30, 60, profile).opacity).toBe(0.5);
    expect(evaluateAnimations(animations, 60, 60, profile).opacity).toBe(1);
    expect(evaluateAnimations(animations, 90, 60, profile).opacity).toBe(1);
  });

  test("resolves duration strings and frame strings against the profile", () => {
    const animations: AnimationIntent[] = [
      {
        property: "transform.scale",
        domain: "local",
        keys: [
          { at: "0s", value: 1 },
          { at: "15f", value: 2, easing: "linear" }
        ]
      }
    ];

    expect(evaluateAnimations(animations, 7.5, 60, profile)["transform.scale"]).toBe(1.5);
  });

  test.each([
    ["step", 0],
    ["linear", 0.25],
    ["easeIn", 0.015625],
    ["easeOut", 0.578125],
    ["easeInOut", 0.0625]
  ])("evaluates %s easing", (easing, expected) => {
    const animations: AnimationIntent[] = [
      {
        property: "opacity",
        domain: "local",
        keys: [
          { at: "start", value: 0 },
          { at: "end", value: 1, easing }
        ]
      }
    ];

    expect(evaluateAnimations(animations, 7.5, 30, profile).opacity).toBeCloseTo(expected);
  });

  test("interpolates numbers and vectors while strings and colors hold", () => {
    const animations: AnimationIntent[] = [
      {
        property: "transform.position",
        domain: "local",
        keys: [
          { at: "start", value: [0, 10] },
          { at: "end", value: [10, 20], easing: "linear" }
        ]
      },
      {
        property: "transform.anchor",
        domain: "local",
        keys: [
          { at: "start", value: { x: 0, y: 0.25 } },
          { at: "end", value: { x: 1, y: 0.75 }, easing: "linear" }
        ]
      },
      {
        property: "style.background",
        domain: "local",
        keys: [
          { at: "start", value: "#000000" },
          { at: "end", value: "#ffffff", easing: "linear" }
        ]
      }
    ];

    const middle = evaluateAnimations(animations, 30, 60, profile);
    expect(middle["transform.position"]).toEqual([5, 15]);
    expect(middle["transform.anchor"]).toEqual({ x: 0.5, y: 0.5 });
    expect(middle["style.background"]).toBe("#000000");
    expect(evaluateAnimations(animations, 60, 60, profile)["style.background"]).toBe("#ffffff");
  });

  test("uses the later track when multiple animations target one property", () => {
    const animations: AnimationIntent[] = [
      {
        property: "opacity",
        domain: "local",
        keys: [
          { at: "start", value: 0 },
          { at: "end", value: 1, easing: "linear" }
        ]
      },
      {
        property: "opacity",
        domain: "local",
        keys: [
          { at: "start", value: 1 },
          { at: "end", value: 2, easing: "linear" }
        ]
      }
    ];

    expect(evaluateAnimations(animations, 30, 60, profile).opacity).toBe(1.5);
  });

  test("rejects unknown keyframe easing instead of degrading the curve", () => {
    const animations: AnimationIntent[] = [
      {
        property: "opacity",
        domain: "local",
        interpolation: "hold",
        keys: [
          { at: "start", value: 0 },
          { at: "end", value: 1, easing: "wiggle" }
        ]
      }
    ];

    expect(() => evaluateAnimations(animations, 30, 60, profile)).toThrow(/Unsupported animation easing/);
  });

  test("accepts sequence domain and diagnoses unknown easing as an error", async () => {
    const entry = projectFile(root, "main.vml");
    const graph = await loadSource({
      [entry]: [
        `<Sequence id="main">`,
        `  <Storyline>`,
        `    <Title duration="1s">`,
        `      Test`,
        `      <Animate property="opacity" domain="sequence">`,
        `        <Keyframe at="start" value={0} />`,
        `        <Keyframe at="end" value={1} easing="wiggle" />`,
        `      </Animate>`,
        `    </Title>`,
        `  </Storyline>`,
        `</Sequence>`
      ].join("\n")
    });
    const diagnostics = check(graph);

    expect(diagnostics).not.toContainEqual(expect.objectContaining({ code: "VML_ANIMATION_DOMAIN" }));
    expect(diagnostics).toContainEqual(expect.objectContaining({ code: "VML_ANIMATION_EASING", severity: "error" }));
  });
});

describe("layout crop contract", () => {
  test("accepts normalized left/top/right/bottom crop insets", async () => {
    const entry = projectFile(root, "main.vml");
    const graph = await loadSource({
      [entry]: [
        `<Asset id="a" file="./a.mp4" />`,
        `<Sequence id="main">`,
        `  <Storyline>`,
        `    <Clip ref="a" range="0s..1s">`,
        `      <Layout crop={{"left":0.1,"top":0.2,"right":0.3,"bottom":0.4}} />`,
        `    </Clip>`,
        `  </Storyline>`,
        `</Sequence>`
      ].join("\n")
    });
    const facts: HostFacts = { assets: { a: { duration: "2s" } } };

    expect(check(graph, facts)).toEqual([]);
    const layer = toRenderGraph(compile(graph, facts)).layers.find((candidate) => candidate.kind === "video");
    expect(layer?.visual?.layout?.crop).toEqual({ left: 0.1, top: 0.2, right: 0.3, bottom: 0.4 });
  });

  test("rejects crop values that are not normalized inset objects", async () => {
    const entry = projectFile(root, "main.vml");
    const graph = await loadSource({
      [entry]: [
        `<Sequence id="main">`,
        `  <Storyline>`,
        `    <Title duration="1s"><Layout crop={{"left":0,"top":0,"right":0}} />Missing bottom</Title>`,
        `    <Title duration="1s"><Layout crop={{"left":0,"top":0,"right":0,"bottom":1.1}} />Too far</Title>`,
        `    <Title duration="1s"><Layout crop={["left",0]} />Wrong shape</Title>`,
        `  </Storyline>`,
        `</Sequence>`
      ].join("\n")
    });

    expect(check(graph).filter((diagnostic) => diagnostic.code === "VML_LAYOUT_CROP")).toHaveLength(3);
  });
});

describe("motion presets", () => {
  test("keeps the exact canonical preset table, including framing", () => {
    expect(MOTION_PRESETS).toEqual([
      {
        token: "enter-fade",
        effect: { kind: "enter", style: "fade" },
        window: "start",
        durationSeconds: 0.5,
        tracks: [{ property: "opacity", keys: [{ at: 0, value: 0 }, { at: 1, value: 1, easing: "easeOut" }] }]
      },
      {
        token: "enter-slide-up",
        effect: { kind: "enter", style: "slide-up" },
        window: "start",
        durationSeconds: 0.5,
        tracks: [
          { property: "transform.y", keys: [{ at: 0, value: 0.04 }, { at: 1, value: 0, easing: "easeOut" }] },
          { property: "opacity", keys: [{ at: 0, value: 0 }, { at: 1, value: 1, easing: "easeOut" }] }
        ]
      },
      {
        token: "enter-pop",
        effect: { kind: "enter", style: "pop" },
        window: "start",
        durationSeconds: 0.35,
        tracks: [
          { property: "transform.scale", keys: [{ at: 0, value: 0.92 }, { at: 1, value: 1, easing: "easeOut" }] },
          { property: "opacity", keys: [{ at: 0, value: 0 }, { at: 1, value: 1, easing: "easeOut" }] }
        ]
      },
      {
        token: "exit-fade",
        effect: { kind: "exit", style: "fade" },
        window: "end",
        durationSeconds: 0.5,
        tracks: [{ property: "opacity", keys: [{ at: 0, value: 1 }, { at: 1, value: 0, easing: "easeIn" }] }]
      },
      {
        token: "exit-slide-down",
        effect: { kind: "exit", style: "slide-down" },
        window: "end",
        durationSeconds: 0.5,
        tracks: [
          { property: "transform.y", keys: [{ at: 0, value: 0 }, { at: 1, value: 0.04, easing: "easeIn" }] },
          { property: "opacity", keys: [{ at: 0, value: 1 }, { at: 1, value: 0, easing: "easeIn" }] }
        ]
      },
      {
        token: "push-in",
        effect: { kind: "motion", style: "push-in" },
        window: "full",
        tracks: [{ property: "transform.scale", keys: [{ at: 0, value: 1 }, { at: 1, value: 1.06, easing: "linear" }] }]
      },
      {
        token: "push-out",
        effect: { kind: "motion", style: "push-out" },
        window: "full",
        tracks: [{ property: "transform.scale", keys: [{ at: 0, value: 1.06 }, { at: 1, value: 1, easing: "linear" }] }]
      },
      {
        token: "emphasis-punch",
        effect: { kind: "emphasis", style: "punch" },
        window: "start",
        durationSeconds: 0.4,
        tracks: [
          {
            property: "transform.scale",
            keys: [{ at: 0, value: 1 }, { at: 0.5, value: 1.12, easing: "easeInOut" }, { at: 1, value: 1, easing: "easeInOut" }]
          }
        ]
      },
      {
        token: "zoom-to-face",
        effect: { kind: "framing" },
        window: "full",
        tracks: [{ property: "transform.scale", keys: [{ at: 0, value: 1.08 }, { at: 1, value: 1.08, easing: "step" }] }]
      }
    ]);
  });
});

describe("resolveVisualStyle", () => {
  test("merges static values, animated values, then active motion window values", () => {
    const layer = renderLayer({
      visual: visual({
        opacity: 0.25,
        blendMode: "screen",
        transform: { scale: 1 },
        style: { background: "#111111" },
        animations: [
          {
            property: "opacity",
            domain: "local",
            keys: [
              { at: "start", value: 0.5 },
              { at: "end", value: 0.75, easing: "linear" }
            ]
          },
          {
            property: "transform.scale",
            domain: "local",
            keys: [
              { at: "start", value: 1.5 },
              { at: "end", value: 2, easing: "linear" }
            ]
          }
        ]
      }),
      effects: [{ kind: "enter", style: "pop" }]
    });

    expect(resolveVisualStyle(layer, 0, profile)).toMatchObject({
      opacity: 0,
      mixBlendMode: "screen",
      background: "#111111",
      transform: "scale(0.92)"
    });
  });

  test("composes transform, crop, border, background, shadow, and filters as CSS", () => {
    const layer = renderLayer({
      visual: visual({
        transform: {
          x: 0.1,
          y: "10%",
          rotation: 15,
          rotationX: 5,
          rotationY: "6deg",
          perspective: 800,
          scale: 1.2,
          anchor: { x: 0.25, y: 0.75 }
        },
        layout: { crop: { left: 0.1, top: 0, right: 0.2, bottom: 0.3 } },
        style: {
          backgroundColor: "#123456",
          borderWidth: 2,
          borderStyle: "dashed",
          borderColor: "#ffffff",
          borderRadius: 12,
          shadow: "0 2px 10px #000000",
          filterBlur: 4,
          filterBrightness: "120%",
          filterContrast: 0.8
        }
      })
    });

    expect(resolveVisualStyle(layer, 12, profile)).toMatchObject({
      transform: "translate(192px, 10%) perspective(800px) rotateX(5deg) rotateY(6deg) rotate(15deg) scale(1.2)",
      transformOrigin: "25% 75%",
      clipPath: "inset(0% 20% 30% 10%)",
      background: "#123456",
      border: "2px dashed #ffffff",
      borderRadius: "12px",
      boxShadow: "0 2px 10px #000000",
      filter: "blur(4px) brightness(120%) contrast(0.8)"
    });
  });

  test("evaluates motion token windows at layer start, middle, and end", () => {
    const layer = renderLayer({
      durationInFrames: 60,
      visual: visual({}),
      effects: [
        { kind: "enter", style: "fade" },
        { kind: "motion", style: "push-in" },
        { kind: "exit", style: "fade" }
      ]
    });

    expect(resolveVisualStyle(layer, 0, profile)).toMatchObject({ opacity: 0, transform: "scale(1)" });
    expect(resolveVisualStyle(layer, 30, profile)).toMatchObject({ opacity: 1, transform: "scale(1.03)" });
    expect(resolveVisualStyle(layer, 60, profile)).toMatchObject({ opacity: 0, transform: "scale(1.06)" });
  });

  test("applies emphasis-punch only during its 0.4s start window", () => {
    const layer = renderLayer({
      durationInFrames: 60,
      visual: visual({}),
      effects: [{ kind: "emphasis", style: "punch" }]
    });

    expect(resolveVisualStyle(layer, 0, profile).transform).toBe("scale(1)");
    expect(resolveVisualStyle(layer, 6, profile).transform).toBe("scale(1.12)");
    expect(resolveVisualStyle(layer, 30, profile).transform).toBeUndefined();
  });

  test("resolves framing as the shared scale preset", () => {
    const layer = renderLayer({
      durationInFrames: 60,
      visual: visual({}),
      effects: [{ kind: "framing" }]
    });

    expect(resolveVisualStyle(layer, 0, profile).transform).toBe("scale(1.08)");
    expect(resolveVisualStyle(layer, 30, profile).transform).toBe("scale(1.08)");
  });
});

describe("animation clocks", () => {
  test("sequence-domain key times remain absolute beyond the item duration", () => {
    const animations: AnimationIntent[] = [{ property: "opacity", domain: "sequence", keys: [{ at: "0s", value: 0 }, { at: "10s", value: 1 }] }];
    expect(evaluateAnimations(animations, 30, 60, profile, { local: rational(1), sequence: rational(6) }).opacity).toBeCloseTo(0.6);
  });

  test("visual style uses sequence start when an item moves", () => {
    const layer = renderLayer({ visual: visual({ animations: [{ property: "opacity", domain: "sequence", keys: [{ at: "0s", value: 0 }, { at: "10s", value: 1 }] }] }) });
    expect(resolveVisualStyle({ ...layer, animationContext: { sequenceStart: rational(5) } }, 30, profile).opacity).toBeCloseTo(0.6);
    expect(resolveVisualStyle({ ...layer, animationContext: { sequenceStart: rational(2) } }, 30, profile).opacity).toBeCloseTo(0.3);
  });

  test("frame-authored keys use owning profile while playhead uses output profile", () => {
    const layer = renderLayer({ visual: visual({ animations: [{ property: "opacity", domain: "local", keys: [{ at: "0f", value: 0 }, { at: "24f", value: 1 }] }] }) });
    expect(resolveVisualStyle({ ...layer, profile: { ...profile, frameRate: rational(24) }, animationContext: { sequenceStart: rational(0) } }, 15, profile).opacity).toBeCloseTo(0.5);
  });

  test("source-domain visual style follows reversed, held, and repeated source time", () => {
    const layer = renderLayer({ durationInFrames: 180, visual: visual({ animations: [{ property: "opacity", domain: "source", keys: [{ at: "0s", value: 0 }, { at: "10s", value: 1 }] }] }) });
    const mapped: RenderLayer = { ...layer, animationContext: { sequenceStart: rational(0), sourceTimeMap: { segments: [
      { start: rational(0), end: rational(2), sourceStart: rational(8), sourceEnd: rational(6) },
      { start: rational(2), end: rational(4), sourceStart: rational(6), sourceEnd: rational(6) },
      { start: rational(4), end: rational(6), sourceStart: rational(8), sourceEnd: rational(6) }
    ] } } };
    expect([30, 90, 150].map((frame) => resolveVisualStyle(mapped, frame, profile).opacity)).toEqual([0.7, 0.6, 0.7]);
  });

  test("missing source timing fails before rendering a source-domain animation", () => {
    const layer = renderLayer({ visual: visual({ animations: [{ property: "opacity", domain: "source", keys: [{ at: "0s", value: 0 }] }] }) });
    expect(() => resolveVisualStyle(layer, 0, profile)).toThrow(/source media timing/i);
  });
});

describe("animation curve contract", () => {
  test("cubic Bezier uses its x-axis solution instead of parametric t", () => {
    const animation: AnimationIntent = { property: "opacity", domain: "local", keys: [{ at: "start", value: 0 }, { at: "end", value: 1, easing: "cubic-bezier(0.42,0,1,1)" }] };
    expect(evaluateAnimations([animation], 30, 60, profile).opacity).toBeCloseTo(0.3153568125, 8);
  });

  test.each(["hold", "step"])("%s remains left-valued until the exact right key", (easing) => {
    const animation: AnimationIntent = { property: "opacity", domain: "local", keys: [{ at: "start", value: 0.2 }, { at: "end", value: 0.8, easing }] };
    expect(evaluateAnimations([animation], 59, 60, profile).opacity).toBe(0.2);
    expect(evaluateAnimations([animation], 60, 60, profile).opacity).toBe(0.8);
  });

  test("symbolic endpoints use the whole owning clock duration", () => {
    const animations: AnimationIntent[] = [{ property: "opacity", domain: "source", keys: [{ at: "start", value: 0 }, { at: "end", value: 1 }] }];
    expect(evaluateAnimations(animations, 15, 30, profile, { local: rational(1, 2), sequence: rational(4), source: rational(8), sourceDuration: rational(10) }).opacity).toBeCloseTo(0.8);
    expect(() => evaluateAnimations(animations, 15, 30, profile, { local: rational(1, 2), sequence: rational(4), source: rational(8) })).toThrow(/clock duration/);
    const sequenceAnimation: AnimationIntent = { ...animations[0]!, domain: "sequence" };
    expect(evaluateAnimations([sequenceAnimation], 15, 30, profile, { local: rational(1, 2), sequence: rational(4), sequenceDuration: rational(20) }).opacity).toBeCloseTo(0.2);
  });
});

test("source clock keeps fractional key times instead of snapping them to sequence frames", () => {
  const animations: AnimationIntent[] = [{ property: "opacity", domain: "source", keys: [{ at: "0s", value: 0 }, { at: "0.05s", value: 1 }] }];
  expect(evaluateAnimations(animations, 0, 30, profile, { local: rational(0), sequence: rational(0), source: rational(1, 40) }).opacity).toBeCloseTo(0.5);
});

test("cubic curve slicing retains the original trajectory through repeated edits", () => {
  const animation: AnimationIntent = { property: "opacity", domain: "local", keys: [{ at: "start", value: 0 }, { at: "end", value: 1, easing: "cubic-bezier(0.42,0,1,1)" }] };
  const first = sliceAnimations([animation], rational(1), rational(4), rational(4), profile);
  const second = sliceAnimations(first, rational(1), rational(3), rational(3), profile);
  for (let frame = 0; frame <= 60; frame += 3) {
    const value = evaluateAnimations(second, frame, 60, profile).opacity;
    expect(value).toBeCloseTo(Number(evaluateAnimations([animation], frame + 60, 120, profile).opacity), 8);
  }
});

test("explicit cubic controls preserve a curve even when its endpoints have equal values", () => {
  const animation: AnimationIntent = { property: "opacity", domain: "local", keys: [{ at: "start", value: 0 }, { at: "end", value: 0, controls: { time: [1 / 3, 2 / 3], values: [1, -1] } }] };
  expect(evaluateAnimations([animation], 30, 120, profile).opacity).toBeCloseTo(0.28125);
  const sliced = sliceAnimations([animation], rational(0), rational(2), rational(4), profile);
  const repeated = sliceAnimations(sliced, rational(1, 2), rational(2), rational(2), profile);
  for (let frame = 0; frame <= 45; frame += 3) {
    expect(evaluateAnimations(repeated, frame, 45, profile).opacity).toBeCloseTo(Number(evaluateAnimations([animation], frame + 15, 120, profile).opacity), 8);
  }
});

test.each(["easeInOut", "cubic-bezier(0.3333333333333333,2,0.6666666666666666,-1)"])("%s slices preserve both sides of an inflection", (easing) => {
  const animation: AnimationIntent = { property: "opacity", domain: "local", keys: [{ at: "start", value: 0 }, { at: "end", value: 1, easing }] };
  const sliced = sliceAnimations([animation], rational(1), rational(3), rational(4), profile);
  for (let frame = 0; frame <= 60; frame += 3) {
    expect(evaluateAnimations(sliced, frame, 60, profile).opacity).toBeCloseTo(Number(evaluateAnimations([animation], frame + 30, 120, profile).opacity), 8);
  }
});

test("nested trimming and speed preserve authored local and source animation clocks", () => {
  const layer = renderLayer({ durationInFrames: 30, visual: visual({ animations: [
    { property: "opacity", domain: "local", keys: [{ at: "start", value: 0 }, { at: "end", value: 1 }] },
    { property: "transform.scale", domain: "source", keys: [{ at: "0s", value: 0 }, { at: "10s", value: 10 }] }
  ] }) });
  const nested: RenderLayer = { ...layer, animationContext: {
    sequenceStart: rational(5), localDuration: rational(4),
    localTimeMap: { segments: [{ start: rational(0), end: rational(1), sourceStart: rational(1), sourceEnd: rational(3) }] },
    sourceTimeMap: { segments: [{ start: rational(0), end: rational(1), sourceStart: rational(8), sourceEnd: rational(6) }] }
  } };
  expect(resolveVisualStyle(nested, 15, profile)).toMatchObject({ opacity: 0.5, transform: "scale(7)" });
});

test("polygon point animation interpolates nested numeric vectors and rejects changed topology", () => {
  const animation: AnimationIntent = { property: "points", domain: "local", keys: [{ at: "start", value: [[0, 0], [10, 0], [0, 10]] }, { at: "end", value: [[2, 4], [12, 4], [2, 14]] }] };
  expect(evaluateAnimations([animation], 30, 60, profile).points).toEqual([[1, 2], [11, 2], [1, 12]]);
  const sliced = sliceAnimations([animation], rational(1, 2), rational(2), rational(2), profile);
  expect(evaluateAnimations(sliced, 15, 45, profile).points).toEqual([[expect.closeTo(1,8), expect.closeTo(2,8)], [expect.closeTo(11,8), expect.closeTo(2,8)], [expect.closeTo(1,8), expect.closeTo(12,8)]]);
  const invalid: AnimationIntent = { ...animation, keys: [{ at: "start", value: [[0, 0], [1, 1]] }, { at: "end", value: [[2, 2]] }] };
  expect(() => evaluateAnimations([invalid], 30, 60, profile)).toThrow(/matching shapes/);
});

test("source validation rejects changed polygon key and cubic control topology before rendering", async () => {
  const entry = projectFile(root,"main.vml");
  for (const end of ['value={[[0,0],[10,0],[0,10],[10,10]]}', 'value={[[2,2],[12,2],[2,12]]} controls={{"time":[0.3,0.7],"values":[[[0,0]],[[2,2]]]}}']) {
    const graph = await loadSource({[entry]: `<Asset id="a" file="a.mov"/><Sequence id="main"><Storyline><Clip ref="a" range="0s..2s"><Mask shape="polygon" points={[[0,0],[10,0],[0,10]]}><Animate property="points"><Keyframe at="start" value={[[0,0],[10,0],[0,10]]}/><Keyframe at="end" ${end}/></Animate></Mask></Clip></Storyline></Sequence>`});
    expect(check(graph).map((diagnostic)=>diagnostic.code)).toContain("VML_ANIMATION_VALUE_SHAPE");
  }
});
