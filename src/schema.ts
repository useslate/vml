import { z } from "zod";
import { LOG_ENCODINGS } from "./color-grade.js";
import type { AssetFacts, HostFacts, TranscriptFacts, TranscriptWord } from "./types.js";

const rationalSchema = z.object({
  num: z.number().int(),
  den: z.number().int().positive()
});

const observationSchema = z.object({
  range: z.string(),
  text: z.string(),
  tags: z.array(z.string()).optional()
});

const timeRangeSchema = z.object({
  start: rationalSchema,
  end: rationalSchema
});

const positiveRationalSchema = rationalSchema.extend({ num: z.number().int().positive() });

const streamFactsShape = {
  default: z.boolean().optional(),
  index: z.number().int().nonnegative(),
  id: z.string().optional(),
  timeBase: positiveRationalSchema.optional(),
  startPts: z.number().int().safe().optional(),
  startTime: rationalSchema.optional(),
  timecode: z.string().optional()
};
const videoStreamFactsSchema = z.object({
  codec: z.string().optional(),
  pixelFormat: z.string().optional(),
  ...streamFactsShape,
  frameRate: positiveRationalSchema.optional(),
  averageFrameRate: positiveRationalSchema.optional(),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  rotation: z.number().finite().optional(),
  pixelAspect: positiveRationalSchema.optional(),
  color: z.object({
    range: z.string().optional(), space: z.string().optional(), transfer: z.string().optional(),
    primaries: z.string().optional(), chromaLocation: z.string().optional()
  }).optional()
});
const audioStreamFactsSchema = z.object({
  ...streamFactsShape,
  sampleRate: z.number().int().positive().optional(),
  channels: z.number().int().positive().optional(),
  channelLayout: z.string().optional()
});

const assetFactsSchema = z.object({
  hasAudio: z.boolean().optional(),
  hasVideo: z.boolean().optional(),
  mediaStart: rationalSchema.optional(),
  stretches: z.array(z.object({ file: z.string().min(1), start: rationalSchema, end: rationalSchema })).optional(),
  timecode: z.string().optional(),
  videoStreams: z.array(videoStreamFactsSchema).optional(),
  audioStreams: z.array(audioStreamFactsSchema).optional(),
  duration: z.string().optional(),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  observations: z.array(observationSchema).optional(),
  proxy: z
    .object({
      path: z.string(),
      profile: z.string().optional()
    })
    .optional(),
  log: z.enum(LOG_ENCODINGS).optional(),
  camera: z.string().optional(),
  silences: z.array(timeRangeSchema).optional(),
  musicBeats: z.array(z.number().nonnegative()).optional(),
  soundTranscript: z.object({ file: z.string().min(1), camera: z.string().min(1).optional() }).optional(),
  declaredForSound: z.boolean().optional()
});

const transcriptWordSchema = z.object({
  id: z.string().optional(),
  text: z.string(),
  start: rationalSchema,
  end: rationalSchema
});

const transcriptFactsSchema = z.object({
  words: z.array(transcriptWordSchema)
});

const hostFactsInputSchema = z.object({
  version: z.union([z.literal("vml/facts@1"), z.literal("vml/facts@2")]).optional(),
  assets: z.record(assetFactsSchema).optional(),
  transcripts: z.record(transcriptFactsSchema).optional()
});

export const hostFactsSchema = hostFactsInputSchema.transform((value): HostFacts => {
  const facts: HostFacts = {};

  if (value.version) {
    facts.version = value.version;
  }

  if (value.assets) {
    const assets: Record<string, AssetFacts> = {};
    for (const [id, asset] of Object.entries(value.assets)) {
      const next: AssetFacts = {};
      if (asset.hasAudio !== undefined) next.hasAudio = asset.hasAudio;
      if (asset.hasVideo !== undefined) next.hasVideo = asset.hasVideo;
      if (asset.mediaStart !== undefined) next.mediaStart = asset.mediaStart;
      if (asset.stretches !== undefined) next.stretches = asset.stretches;
      if (asset.timecode !== undefined) next.timecode = asset.timecode;
      if (asset.videoStreams !== undefined) next.videoStreams = asset.videoStreams;
      if (asset.audioStreams !== undefined) next.audioStreams = asset.audioStreams;
      if (asset.duration !== undefined) {
        next.duration = asset.duration;
      }
      if (asset.width !== undefined) {
        next.width = asset.width;
      }
      if (asset.height !== undefined) {
        next.height = asset.height;
      }
      if (asset.proxy !== undefined) {
        next.proxy = asset.proxy.profile ? { path: asset.proxy.path, profile: asset.proxy.profile } : { path: asset.proxy.path };
      }
      if (asset.observations !== undefined) {
        next.observations = asset.observations.map((observation) =>
          observation.tags ? { range: observation.range, text: observation.text, tags: observation.tags } : { range: observation.range, text: observation.text }
        );
      }
      if (asset.log !== undefined) next.log = asset.log;
      if (asset.camera !== undefined) next.camera = asset.camera;
      if (asset.silences !== undefined) {
        next.silences = asset.silences.map((silence) => ({ start: silence.start, end: silence.end }));
      }
      if (asset.musicBeats !== undefined) next.musicBeats = asset.musicBeats;
      if (asset.soundTranscript !== undefined) {
        next.soundTranscript = { file: asset.soundTranscript.file, ...(asset.soundTranscript.camera !== undefined ? { camera: asset.soundTranscript.camera } : {}) };
      }
      if (asset.declaredForSound !== undefined) next.declaredForSound = asset.declaredForSound;
      assets[id] = next;
    }
    facts.assets = assets;
  }

  if (value.transcripts) {
    const transcripts: Record<string, TranscriptFacts> = {};
    for (const [id, transcript] of Object.entries(value.transcripts)) {
      transcripts[id] = {
        words: transcript.words.map((word): TranscriptWord => {
          const base = { text: word.text, start: word.start, end: word.end };
          return word.id ? { ...base, id: word.id } : base;
        })
      };
    }
    facts.transcripts = transcripts;
  }

  return facts;
});
