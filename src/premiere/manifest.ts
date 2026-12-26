import { z } from "zod";
import { AUDIO_ROLES } from "../model.js";
import type { PremiereItem, PremiereTimeline, PremiereTrack } from "./timeline.js";

/** Where a source file is today, and whether it was found there. */
export interface ResolvedMedia {
  file: string;
  found: boolean;
}

export interface ReferenceAsset extends ResolvedMedia {
  id: string;
  title: string;
}

/** One Premiere sequence as written out: the timeline read from the project, and its file. */
export interface ReferenceSequence {
  file: string;
  timeline: PremiereTimeline;
  /**
   * What plays as the storyline: the bottom picture at each moment. That is the lowest video
   * track, plus the clips higher tracks hold where it is empty.
   */
  storyline: Array<{ item: PremiereItem; track: PremiereTrack }>;
}

export interface ReferenceManifest {
  project: string;
  sequence: { uid: string; name: string; duration: number };
  /** The footage in the edit, each file with where to look at it. */
  shots: ReferenceShot[];
  /** The audio files placed on their own, with how each is used. */
  sounds: ReferenceSound[];
  /** Items in the edit the project cannot describe: a comp, a graphic, an effect layer. */
  moments: ReferenceMoment[];
}

/** A stretch of the edit, in seconds on its clock: where to look in the finished video. */
export interface ReferenceMoment {
  /** The item's id in the reference. */
  id: string;
  from: number;
  to: number;
}

export interface ReferenceShot {
  id: string;
  name: string;
  file: string;
  found: boolean;
  /** What is said during its longest stretch on screen, when the edit records it. */
  said?: string;
  /**
   * Seconds into the file to read a frame at: the middle of its longest stretch on screen.
   * Only for a file that is on this computer and holds a picture.
   */
  frame?: number;
  /**
   * Where the finished video shows it, for a file no frame can be read from: its longest
   * stretch in the edit itself with no other footage laid over it. Footage that is not on
   * this computer is watched for the `shot` alone. A motion graphics template plays over
   * other footage, so it is watched for the whole `screen`.
   */
  watch?: { from: number; to: number; subject: "shot" | "screen" };
}

export interface ReferenceSound {
  id: string;
  name: string;
  placements: number;
  longestSeconds: number;
  track: string;
}

/**
 * What a reader of the project file cannot work out and something that looks at the footage
 * can: kept beside the reference and folded into it whenever it is written.
 */
export const annotationsSchema = z.object({
  /** What each source file shows, by asset id. */
  notes: z.record(z.string()).optional(),
  /** What each audio file is used as, by asset id. */
  roles: z.record(z.enum(AUDIO_ROLES)).optional(),
  /** How the edit is built: each habit with the items that show it. */
  habits: z.array(z.object({ habit: z.string(), evidence: z.array(z.string()) })).optional(),
  /** What is on screen during an item, by item id. */
  items: z.record(z.string()).optional(),
  /** The published video those were read from. */
  video: z.string().optional()
});
export type ReferenceAnnotations = z.infer<typeof annotationsSchema>;

export type AudioRole = (typeof AUDIO_ROLES)[number];
