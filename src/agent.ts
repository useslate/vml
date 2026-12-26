import { add, cmp, parseDuration, toNumber } from "./rational.js";
import { classTokens, type ClassToken } from "./classes.js";
import type { CompiledPlan, EditingContext, PlanOperation, ProjectGraph, Rational } from "./types.js";

export interface VmlCatalogEntry {
  name: string;
  location: string;
  attributes: string[];
  description: string;
}

export interface VmlCatalog {
  version: "vml/catalog@2";
  authoredFiles: string[];
  generatedFiles: string[];
  constructs: VmlCatalogEntry[];
  classTokens: ClassToken[];
  commands: Array<{ name: string; description: string }>;
  renderSupport: {
    compile: boolean;
    nativeExport: boolean;
    remotionPreview: boolean;
    videoJsonExport: boolean;
    localRender: string;
  };
}

export function vmlCatalog(): VmlCatalog {
  return {
    version: "vml/catalog@2",
    authoredFiles: ["main.vml", "*.vml", "*.vmlt", ".vml/project.json"],
    generatedFiles: ["main.vml.json", ".vml/cache/**", "compiled plans", "probe frames", "native editor exports"],
    constructs: [
      {
        name: "Project",
        location: "top-level .vml",
        attributes: ["id", "uid", "name", "description", "defaultOutput"],
        description: "Declares package-level identity and default delivery intent for generated V2 artifacts."
      },
      {
        name: "Output",
        location: "top-level .vml",
        attributes: ["profile", "background"],
        description: "Declares delivery intent. profile names a target (landscape-1080p30, vertical-1080p30, portrait-4x5-1080p30, portrait-3x4-1080p30, square-1080p30); background is a hex color. At most one per project."
      },
      {
        name: "Asset",
        location: "top-level .vml",
        attributes: ["id", "file", "transcript", "note", "prompt", "duration", "aspect"],
        description: "Declares source media available to the timeline. transcript binds a .vmlt take to this asset. prompt marks generated media; duration and aspect are the generation request."
      },
      {
        name: "Multicam",
        location: "top-level .vml",
        attributes: ["id", "sync", "audio"],
        description: "Declares Angle sources on a shared clock. sync is manual or timecode; audio selects an angle id or off. A Clip ref names the group and angle selects picture independently of linked audio."
      },
      {
        name: "Angle",
        location: "inside Multicam",
        attributes: ["id", "ref", "offset", "timecodeFps"],
        description: "Binds an angle to an asset. Signed offset locates its recording start on the group clock: source equals group time minus offset. Timecode sync needs recording timecode with a known or explicitly overridden timecode frame rate. Ambiguous midnight wraps require explicit offsets."
      },
      {
        name: "Moment",
        location: "inside Asset",
        attributes: ["id", "range", "at"],
        description: "Names a source stretch (range) or instant (at) of an asset. A clip plays a stretch with moment=. An item with an id that plays the asset exposes each moment as the hook id.moment where it plays it."
      },
      {
        name: "Sound",
        location: "inside Asset",
        attributes: ["ref", "offset"],
        description: "Plays a separate sound recording (an audio asset named by ref) in place of a camera asset's own sound. offset is the second of the recording at which the asset's first frame falls: recording time = asset time + offset, negative when the recorder started after the camera (the opposite sign to Angle offset). Clips stay on the camera's clock and keep its words; a heard clip is silent where the recording was not rolling and cannot play in reverse."
      },
      {
        name: "Sequence",
        location: "top-level .vml",
        attributes: ["id", "uid", "name", "output", "fps", "size", "sampleRate", "audioChannels", "timecodeStart"],
        description: "Defines a magnetic timeline with a Storyline and connected items. fps accepts a positive rate or a rational such as 30000/1001; size is width x height. A nested sequence shares its parent's fps and size. sampleRate defaults to 48000 and audioChannels to 2 (1 is mono)."
      },
      {
        name: "Track",
        location: "inside Sequence",
        attributes: ["id", "role", "name", "enabled", "locked"],
        description: "Declares authored timeline tracks used by editor projection and render stacking."
      },
      {
        name: "Storyline",
        location: "inside Sequence",
        attributes: [],
        description: "Primary timeline spine."
      },
      {
        name: "Transcript",
        location: "inside Storyline",
        attributes: ["ref"],
        description: "Shorthand for all transcript segments in .vmlt order; structural edits materialize flat Clip segment cuts."
      },
      {
        name: "Segment",
        location: ".vmlt",
        attributes: ["id", "uid", "class", "words", "hook", "captions", "region", "fit", "opacity", "blend"],
        description: "A prose transcript span that Clip segment= can cut and expose as a hook unless hook=\"false\". captions=\"on|off\" overrides the sequence's <Captions default> for this span."
      },
      {
        name: "Clip",
        location: "inside Storyline or connected to a hook",
        attributes: ["ref", "segment", "range", "words", "block", "moment", "on", "offset", "class", "captions", "audio", "speed", "playback", "region", "fit", "opacity", "blend", "lut", "lutIntensity", "channels", "gain", "pan", "mute", "bus", "angle", "audioAngle"],
        description: "Places source media in the timeline. range keeps a span of the source, written start..end in the source's own time with units, like range=\"76s..78.5s\"; on a transcript-bound asset it carries the words recorded inside it, and words= corrects their wording. segment cuts by a .vmlt Segment instead; range wins when both are present. block names the story paragraph a storyline clip records; clips that share one are one paragraph. A connected clip (B-roll) is silent unless audio=\"on\"; a storyline clip plays its audio unless audio=\"off\"."
      },
      {
        name: "Draft",
        location: "inside Storyline",
        attributes: ["block", "text", "duration"],
        description: "A story paragraph as written, with its words in braces: text={\"…\"}. It holds its place on the storyline for as long as its words take to say (or duration=) and plays as those words on black. Once storyline clips carry its block it takes no time and stays as what was written. Its block id is a hook either way: on=\"<block>\" hangs a connected item on the paragraph wherever it plays."
      },
      {
        name: "Heading",
        location: "inside Storyline",
        attributes: ["block", "level", "text"],
        description: "A story heading, level 1–3, with its words in braces: text={\"…\"}. It marks a place on the storyline and takes no time."
      },
      {
        name: "Image",
        location: "inside Storyline or connected to a hook",
        attributes: ["ref", "range", "duration", "on", "offset", "class", "region", "fit", "opacity", "blend", "lut", "lutIntensity"],
        description: "Places a still image asset in the timeline. LUTs use a project-relative .cube path and optional 0..1 intensity."
      },
      {
        name: "Gap",
        location: "inside Storyline",
        attributes: ["duration"],
        description: "Adds intentional empty timeline duration."
      },
      {
        name: "Transition",
        location: "inside Storyline, between two visual items",
        attributes: ["kind", "duration", "easing", "params…"],
        description: "Adds a non-rippling boundary transition such as crossfade, slide, wipe, iris, clock-wipe, push-cut, focus-pull, whip-pan, or push-through."
      },
      {
        name: "Title",
        location: "inside Storyline or connected to a hook",
        attributes: ["duration", "on", "offset", "class", "region", "fit", "opacity", "blend", "stackOrder"],
        description: "Adds authored text to the timeline, on a card of its own unless it has a Backdrop."
      },
      {
        name: "Text",
        location: "inside Storyline or connected to a hook",
        attributes: ["uid", "duration", "on", "offset", "track", "stackOrder"],
        description: "Adds generic editable text with Transform, Layout, Style, Typography, Backdrop, and Animate children."
      },
      {
        name: "Backdrop",
        location: "inside Text or Title",
        attributes: ["kind", "color", "corners", "spacing"],
        description: "Draws a color behind the words. kind=\"highlight\" is a box behind each line, as wide as that line; kind=\"card\" is one box round all of them. color is a hex color, with two more digits to see through it (#0c0a09cc). corners and spacing are shares of the font size: how round it is, and its room beside the words, which grows in step above and under them (highlight 0.16 and 0.22, card 0.3 and 0.46 when absent). A Title has it in place of its own card. The words of a Text wrap as they do without it, and have no shadow unless their Typography names one. A highlight's lines stand at least 1.2 apart."
      },
      {
        name: "Shape",
        location: "inside Storyline or connected to a hook",
        attributes: ["uid", "kind", "duration", "on", "offset", "track"],
        description: "Adds editable vector shapes such as rectangles, ellipses, polygons, and stars."
      },
      {
        name: "Component",
        location: "inside Storyline or connected to a hook",
        attributes: ["name", "duration", "on", "offset", "region", "fit", "opacity", "blend", "stackOrder", "props…"],
        description: "Places a live, project-local Remotion component (from ./components) on the timeline; any extra attribute is passed as a prop (string or JSON literal like count={3}). Connected text, titles, shapes and components that play at the same time stack in the order they start; stackOrder={-1} on one draws it behind the others and stackOrder={1} in front, whole numbers from back to front, 0 when absent."
      },
      {
        name: "Captions",
        location: "inside Sequence (at most one)",
        attributes: ["component", "wordsPerChunk", "maxChars", "pauseBreak", "default", "captionsOffsetY", "props…"],
        description:
          "Turns on transcript captions for the sequence and renders each caption chunk with a project-local Remotion component (from ./components); captions page by the speech: a page holds at most wordsPerChunk words (default 1) and maxChars characters (default 32), and closes early at the end of a sentence or at a pause of pauseBreak (default \"0.5s\", \"off\" never) — a cut always closes a page; \"phrases\" after it or alone (pauseBreak=\"0.4s phrases\") shares a sentence out over its pages, breaking after a comma rather than inside a phrase, so no word or two is left alone (without it each page is filled first); default=\"off\" captions only segments marked captions=\"on\" (default \"on\" captions all but captions=\"off\"); only storyline speech is captioned; captionsOffsetY=\"-12%\" moves every caption up from where the component puts it, a positive one down; any other attribute is passed to the component as a prop. Nested sequences follow the rendered sequence's declaration."
      },
      {
        name: "Beat",
        location: "inside Sequence",
        attributes: ["id", "at", "after", "on", "word", "occurrence", "export", "offset"],
        description: "Declares a named anchor that connected items target with on=. Use exactly one of at= (a time from sequence start), after= (the end of another hook) or on= (another hook's span; with word= the span of that phrase spoken during it, occurrence= picking which saying). offset shifts it. export={true} lends the beat to a parent that places this sequence on its storyline."
      },
      {
        name: "Adjustment",
        location: "connected to a hook, or inside Sequence with no on to span the whole sequence",
        attributes: ["id", "uid", "on", "offset", "duration", "opacity", "lut", "lutIntensity", "track", "enabled", "locked"],
        description: "Processes the footage beneath it while it plays, drawing nothing itself. With no on (and no duration) it runs from its offset to the end of its sequence's storyline and follows the cut as it changes: one Adjustment grades a whole subcomp. Its Effects run on every clip or still below it in its own sequence (the storyline, lower connected rows, and subcomps placed there), and on that sequence's cut-outs (class=\"remove-background\"), which stand in front of graphics but are graded as footage, after their own effects. Its Mask limits where the effect applies (canvas pixels) and never cuts footage; its opacity mixes the processed picture over the unprocessed one (default 1) and never fades footage. Graphics, captions and footage above it are untouched. Animate opacity, its effects and its mask on the local or sequence clock. Takes no region, fit, blend or Transform."
      },
      {
        name: "Nested sequence",
        location: "an imported .vml tag inside Storyline or connected to a hook",
        attributes: ["id", "range", "speed", "on", "offset", "uid", "region", "fit", "opacity", "blend", "lut", "lutIntensity"],
        description: "Import a sequence module and place its imported tag. range trims child-sequence seconds; speed is a constant forward rate (no playback presets). The child shares its parent's frame rate and canvas. The placement is drawn as one picture: opacity, blend, Transform, Animate and Mask children act on everything inside it at once, graphics included. Its Effects (and lut) grade each clip inside it, after the clips' own effects, so a placement with effects may hold footage only: text, titles, components or shapes inside it, at any depth, are an error. Captions always draw above it, ungraded. On the storyline it lends the parent its paragraphs, segment hooks and exported beats where it plays them, also as id.name when the placement has an id (needed when two placements lend one name)."
      },
      {
        name: "Animate",
        location: "inside a visual item (a nested sequence placement or an Adjustment included), Bus, effect, or Mask",
        attributes: ["property", "domain", "interpolation"],
        description: "Animates a typed property with Keyframe children. domain is local (default), sequence, or source. Source animation needs real media timing; its clock follows speed and reverse."
      },
      {
        name: "Keyframe",
        location: "inside Animate",
        attributes: ["at", "value", "easing", "controls", "easingRange"],
        description: "at is a time or start/end on the chosen animation clock. value is JSON. Linear, hold/step, named cubic easings and cubic-bezier are supported; controls stores two normalized time controls and two absolute JSON control values for exact edited curves."
      },
      {
        name: "Bus",
        location: "inside Sequence",
        attributes: ["id", "route", "gain", "pan", "mute", "under", "limiter", "release"],
        description: "Names an audio sum and routes it to another bus or the master. Routing must be acyclic. gain accepts linear or dB; pan is -1..1. under ducks beneath another bus's authored activity; only master accepts limiter ceiling and release time."
      },
      {
        name: "Effects",
        location: "inside Clip, Image, Adjustment or a nested sequence placement",
        attributes: [],
        description: "An ordered Color/Levels/Curves/Lut/Blur/Sharpen chain applied to the item's composed image. Existing LUT/filter aliases precede the explicit chain. On a nested sequence placement the chain grades each clip inside it, on the placement's clock: exact for Color, Levels, Curves and Lut; Blur and Sharpen differ from blurring the finished picture at picture-in-picture edges and during crossfades."
      },
      {
        name: "Color",
        location: "inside Effects",
        attributes: ["exposure", "temperature", "tint", "shadows", "highlights", "whites", "blacks", "contrast", "pivot", "saturation", "vibrance"],
        description: "Color correction in linear light, applied in this order: exposure in stops (default 0, -32..32); white balance, temperature -1..1 (positive warms) and tint -1..1 (positive greens); shadows and highlights -1..1 (up to a stop brighter or darker on the dark or bright tones); blacks and whites -1..1 (the ends of the range: positive lifts, negative deepens); contrast (default 1, nonnegative) bending around pivot (linear light, default 0.18 = mid-grey) as in log space, so black stays black and a gentle 1.05-1.1 adds punch without darkening the shot; saturation (default 1, nonnegative); vibrance -1..1 (raises muted colors more than vivid ones; negative desaturates). Every attribute is optional and may be keyframed by name."
      },
      {
        name: "Levels",
        location: "inside Effects",
        attributes: ["channel", "blackPoint", "whitePoint", "gamma", "outputBlack", "outputWhite"],
        description: "Levels on display-encoded values: blackPoint..whitePoint (0..1, black below white) map through a midtone gamma (0.01..10, default 1; above 1 brightens) onto outputBlack..outputWhite (0..1). channel is rgb (default), red, green or blue; stack several for per-channel levels. Numeric attributes may be keyframed."
      },
      {
        name: "Curves",
        location: "inside Effects",
        attributes: ["channel", "points", "interpolation", "amount"],
        description: "A tone curve on display-encoded values through points, a JSON array of 2 to 32 [input, output] pairs within 0..1 with increasing inputs, such as points={[[0,0],[0.25,0.2],[0.75,0.82],[1,1]]}. interpolation is smooth (default, monotone: never overshoots between points) or linear; amount 0..1 (default 1) blends it in and may be keyframed. channel is rgb (default), red, green or blue; stack several for per-channel curves."
      },
      {
        name: "Lut",
        location: "inside Effects",
        attributes: ["file", "intensity"],
        description: "Project-relative .cube LUT evaluated in decoded SDR color; intensity is 0..1, default 1."
      },
      {
        name: "Blur",
        location: "inside Effects",
        attributes: ["radius"],
        description: "Gaussian blur with nonnegative sigma in canvas pixels; default 0."
      },
      {
        name: "Sharpen",
        location: "inside Effects",
        attributes: ["amount"],
        description: "Nonnegative unsharp amount using a 1-pixel Gaussian reference; default 0."
      },
      {
        name: "Mask",
        location: "inside Clip, Image, Adjustment or a nested sequence placement",
        attributes: ["shape", "x", "y", "width", "height", "points", "feather", "invert"],
        description: "Rectangle, ellipse, or polygon alpha mask. Geometry and feather use canvas pixels; invert defaults false. Masks multiply existing alpha, including generated mattes, and may animate their typed numeric geometry. On an Adjustment a mask limits where its effects apply instead."
      },
      {
        name: "Audio",
        location: "inside Sequence",
        attributes: ["id", "ref", "role", "on", "offset", "range", "gain", "autoLevel", "under", "fadeIn", "fadeOut", "channels", "pan", "mute", "bus", "enabled"],
        description: "Adds an authored audio track. role=\"bed\" spans the sequence as music; role=\"sfx\" anchors a one-shot on a hook. With an id it exposes each Moment of its asset as the hook id.moment where it plays it. gain={number} or gain=\"-6dB\" sets its nonnegative linear volume (default 0.1 music, 0.2 sfx); autoLevel={0..1} evens out its loud and quiet passages (0.9 suits music beds); under=\"dialogue\" ducks it."
      }
    ],
    classTokens,
    commands: [
      { name: "check", description: "Validate authored VML files." },
      { name: "context", description: "Summarize files, assets, hooks, usage, and agent edit guidance." },
      { name: "compile", description: "Compile VML into a generated deterministic plan." },
      { name: "ops", description: "List active compiled operations at a local sequence time." },
      { name: "peek", description: "Inspect host observations for one asset time range." },
      { name: "explain", description: "Explain a hook or source id from the editing context." },
      { name: "export", description: "Export VML to native editor artifacts." },
      { name: "import premiere", description: "Read a finished Premiere project's edit as a VML editing reference." }
    ],
    renderSupport: {
      compile: true,
      nativeExport: true,
      remotionPreview: false,
      videoJsonExport: true,
      localRender: "not included"
    }
  };
}

export function activeOperations(plan: CompiledPlan, sequenceId: string, at: string): PlanOperation[] {
  const sequence = plan.sequences.find((candidate) => candidate.id === sequenceId);
  if (!sequence) {
    throw new Error(`Unknown sequence "${sequenceId}".`);
  }

  const timestamp = parseDuration(at, sequence.profile ?? plan.profile);
  return sequence.operations
    .filter((operation) => cmp(operation.start, timestamp) <= 0 && cmp(timestamp, add(operation.start, operation.duration)) < 0)
    .sort((left, right) => left.lane - right.lane || left.id.localeCompare(right.id));
}

function secondsLabel(value: Rational): string {
  return `${Number(toNumber(value).toFixed(2))}s`;
}

export function agentContextMarkdown(graph: ProjectGraph, context: EditingContext, catalog: VmlCatalog = vmlCatalog()): string {
  const files = [...graph.documents.values()].filter((document) => document.kind !== "drawing").map((document) => document.path).sort();
  const diagnostics = [...context.diagnostics, ...context.warnings];
  const lines = [
    "# VML edit context",
    "",
    "Authored source files:",
    ...files.map((file) => `- ${file}`),
    "",
    "Editing loop:",
    "- Edit `.vml` and `.vmlt` source files directly.",
    "- Run `vml check <entry.vml>` after each meaningful batch.",
    "- Run `vml ops <entry.vml> --at <time>` to inspect the compiled timeline at a moment.",
    "- Run `vml compile <entry.vml>` before handing changes to render or export.",
    "",
    "Supported authored files:",
    ...catalog.authoredFiles.map((file) => `- ${file}`),
    "",
    "Constructs:",
    ...catalog.constructs.map((entry) => `- ${entry.name}: ${entry.description}`)
  ];

  if (context.assets.length > 0) {
    lines.push("", "Assets:", ...context.assets.map((asset) => `- ${asset.id}: ${asset.file}`));
  }

  if (context.hooks.length > 0) {
    // Timeline positions let an agent place connected items (on= + offset=) and check
    // B-roll edges against cuts without compiling the plan itself.
    lines.push(
      "",
      "Hooks (timeline start–end):",
      ...context.hooks.map((hook) => `- ${hook.id} (${secondsLabel(hook.range.start)}–${secondsLabel(hook.range.end)}): ${hook.text}`)
    );
  }

  if (diagnostics.length > 0) {
    lines.push("", "Diagnostics:", ...diagnostics.map((diagnostic) => `- ${diagnostic.severity}: ${diagnostic.message}`));
  }

  return `${lines.join("\n")}\n`;
}
