import path from "node:path";
import { describe, expect, test } from "vitest";
import {
  buildContext,
  check,
  compile,
  exportPlan,
  format,
  fromDecimal,
  loadProject,
  max,
  parseDocument,
  parseDuration,
  parseRange,
  peek,
  rational,
  rangesIntersect,
  seconds,
  toRenderGraph,
  type HostFacts,
  VmlCompileError
} from "../src/index.js";
import { memoryHost, projectFile } from "./helpers.js";

const root = "/project";

describe("time math", () => {
  test("parses supported durations and ranges", () => {
    const profile = { frameRate: rational(24), width: 1280, height: 720 };

    expect(parseDuration("250ms")).toEqual({ num: 1, den: 4 });
    expect(parseDuration("1.5m")).toEqual({ num: 90, den: 1 });
    expect(parseDuration("12f", profile)).toEqual({ num: 1, den: 2 });
    expect(parseRange("1s..2.5s")).toEqual({ start: { num: 1, den: 1 }, end: { num: 5, den: 2 } });
    expect(seconds(fromDecimal(1.25))).toBe("1.25s");
    expect(max(rational(1), rational(2))).toEqual({ num: 2, den: 1 });
    expect(rangesIntersect(parseRange("0s..1s"), parseRange("1s..2s"))).toBe(false);
  });

  test("rejects invalid rational and time values", () => {
    expect(() => rational(1, 0)).toThrow("Invalid rational");
    expect(() => fromDecimal(Number.NaN)).toThrow("Invalid decimal");
    expect(() => parseDuration("12f")).toThrow("requires a video profile");
    expect(() => parseDuration("soon")).toThrow("Invalid duration");
    expect(() => parseRange("2s..1s")).toThrow("Range must end after it starts");
    expect(() => parseRange("1s..2s..3s")).toThrow('Invalid range "1s..2s..3s": write start..end with units, like 76s..78s');
    for (const range of ["76,78", "76-78", "00:01:16-00:01:18", "[76,78]", "00:01:16..00:01:18"]) {
      expect(() => parseRange(range)).toThrow(`Invalid range "${range}": write start..end with units, like 76s..78s`);
    }
  });
});

describe("parser diagnostics", () => {
  test("rejects unsupported syntax inside otherwise valid markup", () => {
    expect(parseDocument("/project/main.vml", `<Asset {...props} />`).diagnostics.map((item) => item.code)).toContain("VML_SPREAD_ATTR");
    expect(parseDocument("/project/main.vml", `<Asset id />`).diagnostics.map((item) => item.code)).toContain("VML_ATTR_VALUE");
    expect(parseDocument("/project/main.vml", `<Asset data:id="a" />`).diagnostics.map((item) => item.code)).toContain("VML_ATTR_NAME");
    expect(parseDocument("/project/main.vml", `<Title>{"hidden expression"}</Title>`).diagnostics.map((item) => item.code)).toContain("VML_EXECUTABLE_SYNTAX");
    expect(parseDocument("/project/main.vml", `const x = 1`).diagnostics.map((item) => item.code)).toContain("VML_EXECUTABLE_SYNTAX");
  });

  test("keeps source ranges aligned after imports", () => {
    const text = [
      `import T from "./transcript.vmlt"`,
      `<Sequence id="main">`,
      `  <Storyline><Transcript ref={T} /></Storyline>`,
      `  <Clip ref="0ef4275d-0a47-4c4d-84ea-8fad0e162ab8" range="0s..1s" on="first" />`,
      `</Sequence>`
    ].join("\n");
    const doc = parseDocument("/project/main.vml", text);
    const sequence = doc.nodes.find((node) => node.kind === "element" && node.name === "Sequence");
    const clip = sequence?.kind === "element" ? sequence.children.find((node) => node.kind === "element" && node.name === "Clip") : undefined;

    expect(clip?.kind).toBe("element");
    if (clip?.kind !== "element") return;
    expect(text.slice(clip.range.start.offset, clip.range.end.offset)).toBe(`<Clip ref="0ef4275d-0a47-4c4d-84ea-8fad0e162ab8" range="0s..1s" on="first" />`);
    expect(clip.attrs.map((attr) => text.slice(attr.range.start.offset, attr.range.end.offset))).toEqual([
      `ref="0ef4275d-0a47-4c4d-84ea-8fad0e162ab8"`,
      `range="0s..1s"`,
      `on="first"`
    ]);
  });

  test("formats graph and transcript documents", async () => {
    const entry = projectFile(root, "main.vml");
    const transcript = projectFile(root, "interview.vmlt");
    const graph = await loadProject(entry, memoryHost({
      [entry]: `import Interview from "./interview.vmlt"\n<Sequence id="main"><Storyline><Transcript ref={Interview} /></Storyline></Sequence>`,
      [transcript]: `Before <Segment id="hook">hello world</Segment> after`
    }, root));

    const transcriptDoc = graph.documents.get(transcript);
    expect(transcriptDoc ? format(transcriptDoc) : "").toContain("<Segment id=\"hook\">hello world</Segment>");
    expect(format(graph)).toContain("// /project/main.vml");
  });
});

describe("graph and model diagnostics", () => {
  test("surfaces read failures, required attrs, duplicate ids, and bad refs", async () => {
    const missing = await loadProject(projectFile(root, "missing.vml"), memoryHost({}, root));
    expect(missing.diagnostics.map((item) => item.code)).toContain("VML_READ_FILE");

    const entry = projectFile(root, "main.vml");
    const graph = await loadProject(entry, memoryHost({
      [entry]: [
        `<Asset id="a" file="./a.mov" />`,
        `<Asset id="a" file="./b.mov" />`,
        `<Asset id={Imported} file="./bad.mov" />`,
        `<Sequence id="main"><Storyline><Transcript ref="not-imported" /><Clip ref="missing" /></Storyline></Sequence>`
      ].join("\n")
    }, root));

    const codes = check(graph).map((item) => item.code);
    expect(codes).toContain("VML_DUPLICATE_ASSET");
    expect(codes).toContain("VML_STRING_ATTR");
    expect(codes).toContain("VML_TRANSCRIPT_REF");
    expect(codes).toContain("VML_UNKNOWN_ASSET");
  });

  test("surfaces duplicate segment ids, duplicate hooks, and nested segment children", async () => {
    const entry = projectFile(root, "main.vml");
    const transcript = projectFile(root, "interview.vmlt");
    const graph = await loadProject(entry, memoryHost({
      [entry]: `import Interview from "./interview.vmlt"\n<Sequence id="main"><Storyline><Transcript ref={Interview} /></Storyline></Sequence>`,
      [transcript]: `<Segment id="hook"><b>bad</b></Segment><Segment id="hook">again</Segment>`
    }, root));

    const codes = check(graph).map((item) => item.code);
    expect(codes).toContain("VMLT_SEGMENT_CHILDREN");
    expect(codes).toContain("VML_DUPLICATE_SEGMENT");
    expect(codes).toContain("VML_DUPLICATE_HOOK");
  });

  test("rejects unsupported transcript tags during semantic checking", async () => {
    const entry = projectFile(root, "main.vml");
    const transcript = projectFile(root, "interview.vmlt");
    const graph = await loadProject(entry, memoryHost({
      [entry]: `import Interview from "./interview.vmlt"\n<Sequence id="main"><Storyline><Transcript ref={Interview} /></Storyline></Sequence>`,
      [transcript]: `<SegmentGroup id="old"><Segment id="hook">hello</Segment></SegmentGroup>`
    }, root));

    expect(check(graph).map((item) => item.code)).toContain("VMLT_TAG");
  });
});

describe("compiler and context edge cases", () => {
  test("compiles asset-duration clips, titles, l-cuts, connected title defaults, and exporter adapters", async () => {
    const entry = projectFile(root, "main.vml");
    const transcript = projectFile(root, "interview.vmlt");
    const graph = await loadProject(entry, memoryHost({
      [entry]: [
        `import Interview from "./interview.vmlt"`,
        `<Asset id="a" file="./a.mov" transcript="./interview.vmlt" note="A useful clip." />`,
        `<Sequence id="main">`,
        `  <Storyline>`,
        `    <Title duration="2s">Cold open</Title>`,
        `    <Clip ref="a" />`,
        `    <Transcript ref={Interview} />`,
        `  </Storyline>`,
        `  <Title on="hook">Overlay</Title>`,
        `</Sequence>`
      ].join("\n"),
      [transcript]: `<Segment id="hook" class="lcut-0.5">hello world</Segment>`
    }, root));
    const facts: HostFacts = {
      assets: {
        a: {
          duration: "4s",
          observations: [
            { range: "bad", text: "ignored malformed host observation" },
            { range: "0s..1s", text: "valid observation" }
          ]
        }
      },
      transcripts: {
        interview: {
          words: [
            { text: "hello", start: { num: 0, den: 1 }, end: { num: 1, den: 2 } },
            { text: "world", start: { num: 1, den: 2 }, end: { num: 1, den: 1 } }
          ]
        }
      }
    };

    expect(check(graph, facts)).toEqual([]);
    const plan = compile(graph, facts);
    const main = plan.sequences[0];
    expect(main?.operations.map((op) => op.kind)).toEqual(["title", "clip", "clip", "title"]);
    expect(main?.operations[1]?.duration).toEqual({ num: 4, den: 1 });
    expect(main?.operations[2]?.effects.map((effect) => effect.kind)).toEqual(["lcut"]);
    expect(main?.operations[2]?.media?.audio.end).toEqual({ num: 3, den: 2 });
    expect(main?.operations[3]?.duration).toEqual({ num: 1, den: 1 });

    const context = buildContext(graph, facts);
    expect(context.diagnostics).toEqual([]);
    expect(peekResultTexts(context, "a", "0s..1s")).toEqual(["valid observation"]);
    expect(exportPlan(plan, { format: "ids", export: (compiled) => compiled.sequences.map((sequence) => sequence.id) })).toEqual(["main"]);
  });

  test("uses Segment words as corrected caption text without changing source timing", async () => {
    const entry = projectFile(root, "main.vml");
    const transcript = projectFile(root, "interview.vmlt");
    const graph = await loadProject(entry, memoryHost({
      [entry]: `import Interview from "./interview.vmlt"\n<Sequence id="main"><Storyline><Transcript ref={Interview} /></Storyline></Sequence>`,
      [transcript]: `<Segment id="hook" words="these are the correct words">this are the in correct worlds</Segment>`
    }, root));
    const plan = compile(graph, {
      transcripts: {
        interview: {
          words: [
            { text: "this", start: { num: 0, den: 1 }, end: { num: 1, den: 5 } },
            { text: "are", start: { num: 1, den: 5 }, end: { num: 2, den: 5 } },
            { text: "the", start: { num: 2, den: 5 }, end: { num: 3, den: 5 } },
            { text: "in", start: { num: 3, den: 5 }, end: { num: 4, den: 5 } },
            { text: "correct", start: { num: 4, den: 5 }, end: { num: 1, den: 1 } },
            { text: "worlds", start: { num: 1, den: 1 }, end: { num: 6, den: 5 } }
          ]
        }
      }
    });

    const operation = plan.sequences[0]?.operations[0];
    expect(operation?.duration).toEqual({ num: 6, den: 5 });
    expect(operation?.text).toBe("these are the correct words");
    expect(operation?.captions?.map((caption) => caption.text).join(" ")).toBe("these are the correct words");
  });

  test("maps one-to-one corrected words onto source word timing", async () => {
    const entry = projectFile(root, "main.vml");
    const transcript = projectFile(root, "interview.vmlt");
    const graph = await loadProject(entry, memoryHost({
      [entry]: `import Interview from "./interview.vmlt"\n<Sequence id="main"><Storyline><Transcript ref={Interview} /></Storyline></Sequence>`,
      [transcript]: `<Segment id="hook" words="hello words">hello worlds</Segment>`
    }, root));
    const plan = compile(graph, {
      transcripts: {
        interview: {
          words: [
            { text: "hello", start: { num: 0, den: 1 }, end: { num: 1, den: 1 } },
            { text: "worlds", start: { num: 1, den: 1 }, end: { num: 3, den: 1 } }
          ]
        }
      }
    });

    expect(plan.sequences[0]?.operations[0]?.captions).toEqual([
      { text: "hello", start: { num: 0, den: 1 }, duration: { num: 1, den: 1 }, sourceMap: expect.any(Object) },
      { text: "words", start: { num: 1, den: 1 }, duration: { num: 2, den: 1 }, sourceMap: expect.any(Object) }
    ]);
  });

  test("distributes many-to-one corrections across the source island", async () => {
    const entry = projectFile(root, "main.vml");
    const transcript = projectFile(root, "interview.vmlt");
    const graph = await loadProject(entry, memoryHost({
      [entry]: `import Interview from "./interview.vmlt"\n<Sequence id="main"><Storyline><Transcript ref={Interview} /></Storyline></Sequence>`,
      [transcript]: `<Segment id="hook" words="that is incorrect">that is in correct</Segment>`
    }, root));
    const plan = compile(graph, {
      transcripts: {
        interview: {
          words: [
            { text: "that", start: { num: 0, den: 1 }, end: { num: 1, den: 1 } },
            { text: "is", start: { num: 1, den: 1 }, end: { num: 2, den: 1 } },
            { text: "in", start: { num: 2, den: 1 }, end: { num: 3, den: 1 } },
            { text: "correct", start: { num: 3, den: 1 }, end: { num: 5, den: 1 } }
          ]
        }
      }
    });

    expect(plan.sequences[0]?.operations[0]?.captions).toEqual([
      { text: "that", start: { num: 0, den: 1 }, duration: { num: 1, den: 1 }, sourceMap: expect.any(Object) },
      { text: "is", start: { num: 1, den: 1 }, duration: { num: 1, den: 1 }, sourceMap: expect.any(Object) },
      { text: "incorrect", start: { num: 2, den: 1 }, duration: { num: 3, den: 1 }, sourceMap: expect.any(Object), corrected: true }
    ]);
  });

  test("distributes one-to-many corrections across the source word", async () => {
    const entry = projectFile(root, "main.vml");
    const transcript = projectFile(root, "interview.vmlt");
    const graph = await loadProject(entry, memoryHost({
      [entry]: `import Interview from "./interview.vmlt"\n<Sequence id="main"><Storyline><Transcript ref={Interview} /></Storyline></Sequence>`,
      [transcript]: `<Segment id="hook" words="kind of works">kinda works</Segment>`
    }, root));
    const plan = compile(graph, {
      transcripts: {
        interview: {
          words: [
            { text: "kinda", start: { num: 0, den: 1 }, end: { num: 2, den: 1 } },
            { text: "works", start: { num: 2, den: 1 }, end: { num: 3, den: 1 } }
          ]
        }
      }
    });

    expect(plan.sequences[0]?.operations[0]?.captions).toEqual([
      { text: "kind", start: { num: 0, den: 1 }, duration: { num: 1, den: 1 }, sourceMap: expect.any(Object), corrected: true },
      { text: "of", start: { num: 1, den: 1 }, duration: { num: 1, den: 1 }, sourceMap: expect.any(Object), corrected: true },
      { text: "works", start: { num: 2, den: 1 }, duration: { num: 1, den: 1 }, sourceMap: expect.any(Object) }
    ]);
  });

  test("keeps words a correction adds between recorded ones in the order they are written", async () => {
    const entry = projectFile(root, "main.vml");
    const transcript = projectFile(root, "interview.vmlt");
    const graph = await loadProject(entry, memoryHost({
      [entry]: `import Interview from "./interview.vmlt"\n<Sequence id="main"><Storyline><Transcript ref={Interview} /></Storyline></Sequence>`,
      [transcript]: `<Segment id="hook" words="so I deleted almost every app today">I deleted every app</Segment>`
    }, root));
    const plan = compile(graph, {
      transcripts: {
        interview: {
          words: [
            { text: "I", start: { num: 0, den: 1 }, end: { num: 1, den: 1 } },
            { text: "deleted", start: { num: 1, den: 1 }, end: { num: 3, den: 1 } },
            { text: "every", start: { num: 3, den: 1 }, end: { num: 4, den: 1 } },
            { text: "app", start: { num: 4, den: 1 }, end: { num: 5, den: 1 } }
          ]
        }
      }
    });

    // Each goes with the recorded word before it, the first with the one after: those keep the time they start at or
    // end at, and stay the words recorded there.
    expect(plan.sequences[0]?.operations[0]?.captions).toEqual([
      { text: "so", start: { num: 0, den: 1 }, duration: { num: 1, den: 2 }, sourceMap: expect.any(Object), corrected: true },
      { text: "I", start: { num: 1, den: 2 }, duration: { num: 1, den: 2 }, sourceMap: expect.any(Object) },
      { text: "deleted", start: { num: 1, den: 1 }, duration: { num: 1, den: 1 }, sourceMap: expect.any(Object) },
      { text: "almost", start: { num: 2, den: 1 }, duration: { num: 1, den: 1 }, sourceMap: expect.any(Object), corrected: true },
      { text: "every", start: { num: 3, den: 1 }, duration: { num: 1, den: 1 }, sourceMap: expect.any(Object) },
      { text: "app", start: { num: 4, den: 1 }, duration: { num: 1, den: 2 }, sourceMap: expect.any(Object) },
      { text: "today", start: { num: 9, den: 2 }, duration: { num: 1, den: 2 }, sourceMap: expect.any(Object), corrected: true }
    ]);
  });

  test("keeps a correction's words in order where the recorded ones overlap", async () => {
    const entry = projectFile(root, "main.vml");
    const transcript = projectFile(root, "interview.vmlt");
    const shown = async (words: string, beta = [3, 7]) => {
      const graph = await loadProject(entry, memoryHost({
        [entry]: `import Interview from "./interview.vmlt"\n<Sequence id="main"><Storyline><Transcript ref={Interview} /></Storyline></Sequence>`,
        [transcript]: `<Segment id="hook" words="${words}">alpha beta gamma</Segment>`
      }, root));
      const plan = compile(graph, { transcripts: { interview: { words: [
        { text: "alpha", start: { num: 0, den: 1 }, end: { num: 1, den: 1 } },
        { text: "beta", start: { num: beta[0]!, den: 5 }, end: { num: beta[1]!, den: 5 } },
        { text: "gamma", start: { num: 1, den: 1 }, end: { num: 2, den: 1 } }
      ] } } });
      return plan.sequences[0]?.operations[0]?.captions?.map((word) => word.text).join(" ");
    };
    for (const words of ["alpha new words beta gamma", "all new words here beta gamma", "one two three four alpha beta gamma", "alpha beta and then some gamma"]) {
      expect(await shown(words)).toBe(words);
      // Said at the very same time.
      expect(await shown(words, [0, 5])).toBe(words);
      // Starting together, one going on past the other, and one within the other.
      expect(await shown(words, [0, 10])).toBe(words);
      expect(await shown(words, [3, 4])).toBe(words);
    }
  });

  test("a correction leaves the time of a word recorded within another alone", async () => {
    const entry = projectFile(root, "main.vml");
    const transcript = projectFile(root, "interview.vmlt");
    const graph = await loadProject(entry, memoryHost({
      [entry]: `import Interview from "./interview.vmlt"\n<Sequence id="main"><Storyline><Transcript ref={Interview} /></Storyline></Sequence>`,
      [transcript]: `<Segment id="hook" words="alpha beta gamma today">alpha beta gamma</Segment>`
    }, root));
    const plan = compile(graph, { transcripts: { interview: { words: [
      { text: "alpha", start: { num: 0, den: 1 }, end: { num: 3, den: 1 } },
      { text: "beta", start: { num: 17, den: 10 }, end: { num: 23, den: 10 } },
      { text: "gamma", start: { num: 4, den: 1 }, end: { num: 5, den: 1 } }
    ] } } });
    const captions = plan.sequences[0]?.operations[0]?.captions ?? [];
    expect(captions.map((word) => word.text)).toEqual(["alpha", "beta", "gamma", "today"]);
    expect(captions[1]).toMatchObject({ start: { num: 17, den: 10 }, duration: { num: 3, den: 5 } });
  });

  test("distributes corrected captions across the full segment when no words match", async () => {
    const entry = projectFile(root, "main.vml");
    const transcript = projectFile(root, "interview.vmlt");
    const graph = await loadProject(entry, memoryHost({
      [entry]: `import Interview from "./interview.vmlt"\n<Sequence id="main"><Storyline><Transcript ref={Interview} /></Storyline></Sequence>`,
      [transcript]: `<Segment id="hook" words="totally different words">alpha beta gamma</Segment>`
    }, root));
    const plan = compile(graph, {
      transcripts: {
        interview: {
          words: [
            { text: "alpha", start: { num: 0, den: 1 }, end: { num: 1, den: 1 } },
            { text: "beta", start: { num: 1, den: 1 }, end: { num: 3, den: 1 } },
            { text: "gamma", start: { num: 3, den: 1 }, end: { num: 6, den: 1 } }
          ]
        }
      }
    });

    expect(plan.sequences[0]?.operations[0]?.captions).toEqual([
      { text: "totally", start: { num: 0, den: 1 }, duration: { num: 2, den: 1 }, sourceMap: expect.any(Object), corrected: true },
      { text: "different", start: { num: 2, den: 1 }, duration: { num: 2, den: 1 }, sourceMap: expect.any(Object), corrected: true },
      { text: "words", start: { num: 4, den: 1 }, duration: { num: 2, den: 1 }, sourceMap: expect.any(Object), corrected: true }
    ]);
  });

  test("uses child transcript text as captions when Segment words is omitted", async () => {
    const entry = projectFile(root, "main.vml");
    const transcript = projectFile(root, "interview.vmlt");
    const graph = await loadProject(entry, memoryHost({
      [entry]: `import Interview from "./interview.vmlt"\n<Sequence id="main"><Storyline><Transcript ref={Interview} /></Storyline></Sequence>`,
      [transcript]: `<Segment id="repeat">hello world</Segment>\nhello world`
    }, root));
    const plan = compile(graph, {
      transcripts: {
        interview: {
          words: [
            { id: "w001", text: "hello", start: { num: 0, den: 1 }, end: { num: 1, den: 1 } },
            { id: "w002", text: "world", start: { num: 1, den: 1 }, end: { num: 2, den: 1 } },
            { id: "w003", text: "hello", start: { num: 2, den: 1 }, end: { num: 3, den: 1 } },
            { id: "w004", text: "world", start: { num: 3, den: 1 }, end: { num: 4, den: 1 } }
          ]
        }
      }
    });

    expect(plan.sequences[0]?.operations[0]?.duration).toEqual({ num: 2, den: 1 });
    expect(plan.sequences[0]?.operations[0]?.text).toBe("hello world");
    expect(plan.sequences[0]?.operations[0]?.captions?.map((caption) => caption.text)).toEqual(["hello", "world"]);
    expect(plan.sequences[0]?.hooks[0]?.range).toEqual({ start: { num: 0, den: 1 }, end: { num: 2, den: 1 } });
  });

  test("rejects a transcript that drops recorded words", async () => {
    const entry = projectFile(root, "main.vml");
    const transcript = projectFile(root, "interview.vmlt");
    const graph = await loadProject(entry, memoryHost({
      [entry]: `import Interview from "./interview.vmlt"\n<Sequence id="main"><Storyline><Transcript ref={Interview} /></Storyline></Sequence>`,
      [transcript]: `<Segment id="keep">hello world</Segment>`
    }, root));
    expect(() =>
      compile(graph, {
        transcripts: {
          interview: {
            words: [
              { text: "hello", start: { num: 0, den: 1 }, end: { num: 1, den: 1 } },
              { text: "world", start: { num: 1, den: 1 }, end: { num: 2, den: 1 } },
              { text: "goodbye", start: { num: 2, den: 1 }, end: { num: 3, den: 1 } }
            ]
          }
        }
      })
    ).toThrow(/every recorded word/);
  });

  test("compiles a full-coverage transcript with context words around a kept segment", async () => {
    const entry = projectFile(root, "main.vml");
    const transcript = projectFile(root, "interview.vmlt");
    const graph = await loadProject(entry, memoryHost({
      [entry]: `import Interview from "./interview.vmlt"\n<Sequence id="main"><Storyline><Transcript ref={Interview} /></Storyline></Sequence>`,
      [transcript]: `hello\n<Segment id="keep">world goodbye</Segment>`
    }, root));
    const plan = compile(graph, {
      transcripts: {
        interview: {
          words: [
            { text: "hello", start: { num: 0, den: 1 }, end: { num: 1, den: 1 } },
            { text: "world", start: { num: 1, den: 1 }, end: { num: 2, den: 1 } },
            { text: "goodbye", start: { num: 2, den: 1 }, end: { num: 3, den: 1 } }
          ]
        }
      }
    });
    // "hello" stays context; only "world goodbye" is kept → one clip over 1s..3s.
    expect(plan.sequences[0]?.operations).toHaveLength(1);
    expect(plan.sequences[0]?.operations[0]?.text).toBe("world goodbye");
  });

  test("projects Transcript source asset onto segment clip operations", async () => {
    const entry = projectFile(root, "main.vml");
    const transcript = projectFile(root, "interview.vmlt");
    const graph = await loadProject(entry, memoryHost({
      [entry]: `import Interview from "./interview.vmlt"\n<Asset id="aroll" file="./media/aroll.mp4" transcript="./interview.vmlt" /><Sequence id="main"><Storyline><Transcript ref={Interview} /></Storyline></Sequence>`,
      [transcript]: `<Segment id="hook">hello world</Segment>`
    }, root));
    const plan = compile(graph, {
      transcripts: {
        interview: {
          words: [
            { text: "hello", start: { num: 2, den: 1 }, end: { num: 3, den: 1 } },
            { text: "world", start: { num: 3, den: 1 }, end: { num: 4, den: 1 } }
          ]
        }
      }
    });

    const operation = plan.sequences[0]?.operations[0];
    expect(operation?.source).toEqual({
      assetId: "aroll",
      file: "./media/aroll.mp4",
      range: { start: { num: 2, den: 1 }, end: { num: 4, den: 1 } }
    });
  });

  test("fails loudly for missing transcript facts, missing asset duration, and unknown render sequence", async () => {
    const entry = projectFile(root, "main.vml");
    const transcript = projectFile(root, "interview.vmlt");
    const graph = await loadProject(entry, memoryHost({
      [entry]: `import Interview from "./interview.vmlt"\n<Asset id="a" file="./a.mov" /><Sequence id="main"><Storyline><Clip ref="a" /><Transcript ref={Interview} /></Storyline></Sequence>`,
      [transcript]: `<Segment id="hook">hello</Segment>`
    }, root));

    expect(() => compile(graph, { assets: { a: { duration: "1s" } } })).toThrow(VmlCompileError);
    expect(() => compile(graph, { transcripts: { interview: { words: [{ text: "hello", start: { num: 0, den: 1 }, end: { num: 1, den: 1 } }] } } })).toThrow(VmlCompileError);

    const validPlan = compile(graph, {
      assets: { a: { duration: "1s" } },
      transcripts: { interview: { words: [{ text: "hello", start: { num: 0, den: 1 }, end: { num: 1, den: 1 } }] } }
    });
    expect(() => toRenderGraph(validPlan, { sequenceId: "missing" })).toThrow("Unknown sequence");
  });
});

function peekResultTexts(context: ReturnType<typeof buildContext>, assetId: string, range: string): string[] {
  return peek(context, assetId, range).observations.map((observation) => observation.text);
}
