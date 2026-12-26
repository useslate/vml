import { createReadStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import { SaxesParser } from "saxes";

/** One element of a Premiere project's XML. `text` is set only on leaves. */
export interface PremiereElement {
  tag: string;
  attrs: Record<string, string>;
  children: PremiereElement[];
  text: string;
}

/**
 * A `.prproj` is gzipped XML: a flat list of objects under `<PremiereData>`, each carrying an
 * `ObjectID` or `ObjectUID`, pointing at each other through `ObjectRef` / `ObjectURef`.
 */
export interface PremiereDocument {
  byId: Map<string, PremiereElement>;
  byUid: Map<string, PremiereElement>;
  /** Encoded payloads by `BinaryHash`: an element with a hash and no body shares another's. */
  payloads: Map<string, string>;
}

export class PremiereImportError extends Error {}

// The objects an edit is made of. Everything else at the root (bins, workspace layout,
// previews, export settings) is dropped while parsing, so a 200 MB project stays small.
const EDIT_OBJECTS = new Set([
  "Sequence",
  "VideoTrackGroup",
  "AudioTrackGroup",
  "DataTrackGroup",
  "VideoClipTrack",
  "AudioClipTrack",
  "CaptionDataClipTrack",
  "VideoClipTrackItem",
  "AudioClipTrackItem",
  "CaptionDataClipTrackItem",
  "VideoTransitionTrackItem",
  "AudioTransitionTrackItem",
  "SubClip",
  "VideoClip",
  "AudioClip",
  "RemixClip",
  "TranscriptClip",
  "MasterClip",
  "VideoMediaSource",
  "AudioMediaSource",
  "VideoSequenceSource",
  "AudioSequenceSource",
  "Media",
  "VideoComponentChain",
  "VideoFilterComponent",
  "VideoComponentParam",
  "PointComponentParam",
  "ArbVideoComponentParam",
  "Block",
  "ExternallyProvidedTranscriptDocument"
]);

// Per-object editor state (scroll positions, label colours, monitor zoom) and effect plugins'
// private blobs.
const EDITOR_STATE = new Set(["Node", "PremiereFilterPrivateData"]);

// A parameter object is mostly editor state (bounds, control types). These are its value.
const PARAMETER_OBJECTS = new Set(["VideoComponentParam", "PointComponentParam", "ArbVideoComponentParam"]);
const PARAMETER_FIELDS = new Set(["Name", "IsTimeVarying", "StartKeyframe", "StartKeyframeValue"]);

export async function readPremiereProject(file: string): Promise<PremiereDocument> {
  const byId = new Map<string, PremiereElement>();
  const byUid = new Map<string, PremiereElement>();
  const payloads = new Map<string, string>();
  const open: PremiereElement[] = [];
  let depth = 0;
  let skipFrom: number | undefined;

  // The stream pipeline reports a failure inside it as an abort, so the reason is kept here.
  let failure: PremiereImportError | undefined;
  const fail = (reason: string): never => {
    failure = new PremiereImportError(reason);
    throw failure;
  };

  const parser = new SaxesParser();
  parser.on("error", (error) => fail(`${file} is not a readable Premiere project: ${error.message}`));
  parser.on("opentag", (tag) => {
    depth += 1;
    if (skipFrom !== undefined) return;
    if (depth === 1) {
      if (tag.name !== "PremiereData" || tag.attributes.Version !== "3") {
        fail(`${file} is not a Premiere project this importer reads (root <${tag.name} Version="${tag.attributes.Version ?? ""}">).`);
      }
      return;
    }
    const root = open[0];
    const dropped =
      (depth === 2 && !EDIT_OBJECTS.has(tag.name)) ||
      EDITOR_STATE.has(tag.name) ||
      (depth === 3 && root !== undefined && PARAMETER_OBJECTS.has(root.tag) && !PARAMETER_FIELDS.has(tag.name));
    if (dropped) {
      skipFrom = depth;
      return;
    }
    const element: PremiereElement = { tag: tag.name, attrs: tag.attributes, children: [], text: "" };
    open.at(-1)?.children.push(element);
    open.push(element);
  });
  parser.on("text", (text) => {
    const element = open.at(-1);
    if (skipFrom === undefined && element) element.text += text;
  });
  parser.on("closetag", () => {
    depth -= 1;
    if (skipFrom !== undefined) {
      if (depth < skipFrom) skipFrom = undefined;
      return;
    }
    const element = open.pop();
    if (!element) return;
    element.text = element.children.length > 0 ? "" : element.text.trim();
    if (element.attrs.BinaryHash && element.text) payloads.set(element.attrs.BinaryHash, element.text);
    if (open.length > 0) return;
    // Only root objects are addressable: nested elements reuse the same id numbers.
    if (element.attrs.ObjectID) byId.set(element.attrs.ObjectID, element);
    if (element.attrs.ObjectUID) byUid.set(element.attrs.ObjectUID, element);
  });

  const decoder = new TextDecoder();
  try {
    await pipeline(createReadStream(file), createGunzip(), async (chunks: AsyncIterable<Buffer>) => {
      for await (const chunk of chunks) parser.write(decoder.decode(chunk, { stream: true }));
      parser.close();
    });
  } catch (cause) {
    if (failure) throw failure;
    throw new PremiereImportError(`${file} is not a readable Premiere project: ${cause instanceof Error ? cause.message : String(cause)}`);
  }
  return { byId, byUid, payloads };
}

/** The descendant at `path`, following the first child of each name. */
export function child(element: PremiereElement | undefined, ...path: string[]): PremiereElement | undefined {
  let current = element;
  for (const name of path) current = current?.children.find((candidate) => candidate.tag === name);
  return current;
}

export function text(element: PremiereElement | undefined, ...path: string[]): string | undefined {
  return child(element, ...path)?.text || undefined;
}

/** The root object a pointer element (`ObjectRef` or `ObjectURef`) names. */
export function target(document: PremiereDocument, pointer: PremiereElement | undefined): PremiereElement | undefined {
  if (!pointer) return undefined;
  if (pointer.attrs.ObjectRef) return document.byId.get(pointer.attrs.ObjectRef);
  if (pointer.attrs.ObjectURef) return document.byUid.get(pointer.attrs.ObjectURef);
  return undefined;
}

/** An encoded element's bytes, whether it carries them or shares them by hash. */
export function payload(document: PremiereDocument, element: PremiereElement | undefined): Buffer | undefined {
  if (!element) return undefined;
  const encoded = element.text || (element.attrs.BinaryHash ? document.payloads.get(element.attrs.BinaryHash) : undefined);
  return encoded ? Buffer.from(encoded, "base64") : undefined;
}
