export { animationEditContext, editAnimatedProperties, rotationField } from './animated-properties.js';
export type { AnimatableProperty } from './animated-properties.js';
export { AUDIO_DUCK_GAIN, AUDIO_DUCK_RAMP_FRAMES, DEFAULT_TRUE_PEAK_CEILING } from "./audio-defaults.js";
export { lowerTimelinePatch, pastedBuses, pastedMulticams, pauseCutPatches, portableBuses, portableMulticam, previewTrimmedDuration, setMarkupAttributes, standaloneItemMarkup, storylineItemAnchor, UnsupportedPatchError, withBusNames, withMulticamNames, type CarriedBus, type CarriedMulticam } from "./timeline-patch.js";
// Browser-safe entry: pure helpers, the render projection used by the editor renderer,
// and loading/compiling a project through a caller-supplied FileHost. Reading from disk
// and native export stay behind the Node root barrel.
export { loadProject } from "./graph.js";
export { parseDocument, parseDrawing } from "./parser.js";
export { check, compile, defaultProfile, hashSource, rangeWords, refineCutBoundaries, rewordedCaptions, secondsToRational, segmentWordsAbout, transcriptWordsInRange, VmlCompileError } from "./compiler.js";
export { sha256Hex, stableHash, useSha256 } from "./hash.js";
export { buildPosterRenderGraph, isPosterOperation, posterArtifactCacheKey, posterDurationSeconds, posterFrameSize, posterThumbnailSamples, type PosterComponentFingerprint, type PosterSample } from "./posters.js";
export { renderVmlAttributeValue, renderVmlText } from "./formatter.js";
export { TEXT_CARD_COMPONENT, normalizeStoryPatches, relabelStoryPatches, storyEditPatches, storyItems, storyOrderPatches, uncutClipPatches } from "./story.js";
export { adoptedParagraphs, adoptStory, mergeStory, storyEditsToward } from "./story-merge.js";
export { buildContext, buildContextWithPlan } from "./context.js";
export { activeOperations, vmlCatalog } from "./agent.js";
export type { VmlCatalog, VmlCatalogEntry } from "./agent.js";
export { editorialDiagnostics, type Judging, type ShotFiles } from "./editorial.js";
export { hostFactsSchema } from "./schema.js";
export { classTokens, parseClassName, serializeClassName } from "./classes.js";
export type { ClassTarget, ClassToken } from "./classes.js";
export { editableCapabilities, toEditorTimeline } from "./editor.js";
export { arrangedOrders, connectedLayerPriority, isAudioOnlyConnected, packLanes } from "./lanes.js";
export type { LaneSpan } from "./lanes.js";
export { migrateProjectToV2 } from "./migration.js";
export { mediaKind } from "./media-kind.js";
export { applySourcePatch, applySourcePatches } from "./source-patch.js";
export { DRAWING_COMPONENT, DRAWING_SHORT_SIDE, MAX_DRAWING_TEXT, drawingBounds, drawingFile, drawingFit, drawingFrameAt, drawingFrom, drawingSeconds, drawnGroups, drawnShares, writeDrawing } from "./drawing.js";
export type { DrawingRect, DrawnGroup, DrawnLine } from "./drawing.js";
export { GRAIN_TURN } from "./pencil.js";
export type { GrainTile } from "./pencil.js";
export type { DrawingFrame, DrawingInk, DrawingStroke } from "./types.js";
export { easeProgress, evaluateAnimations } from "./animation.js";
export { COLOR_PARAMETERS, COLOR_PARAMETER_NAMES, colorEffect, colorGradeFromLegacyFilters, colorGradeOf, colorKeyProblem, colorParameter, correctionProblem, effectAnimations, flatEffects, heldLevels, heldValue, HUE_CURVE_CHANGES, HUE_CURVE_LIMITS, HUE_RED_DEGREES, keyHues, LEVELS_GAMMA, LOG_ENCODINGS, MAX_CURVE_POINTS, MAX_GRADE_EFFECTS, MAX_GRADE_STAGES, TONE_CHANNELS, visualEffectProblem, WHEEL_LIMIT, WHEEL_NAMES } from "./color-grade.js";
export { effectsSource, holdsNotes } from "./effects-markup.js";
export { gradeKeysProblem } from "./grade-keys.js";
export { runningStages, type RunningStage } from "./running-stages.js";
export { gradePlaces, layGrade, scopeSteps, tooMuchGrade, type GradeStep } from "./grade-stages.js";
export { compressorProblem, deEsserProblem, EQ_DEFAULT_Q, eqProblem, LOUDNESS_LIMITS, MAX_EQ_BANDS, VOICE_LIMITS } from "./voice-processors.js";
export { constantTimeMap, operationSourceAt, operationTimeMap, pointOccurrences, sourceAt, timeMapBounds, timeMapDuration, timeMapRate } from "./time-map.js";
export type { AnimationContext, SourceDocument, TimeMap, TimeMapSegment, VmlElement, VmlNode } from "./types.js";
export { animationKeyTime, keyframeCompositionTime, keyframeFrame, keyframePlacements, projectedLayerLocalTime, layerAnimationContext, operationAnimationContext, resolveVisualStyle } from "./visual-style.js";
export { componentAssets, settingAsset } from "./component-assets.js";
export { cleanedAssets, compareRenderLayers, playedOperations, playedStretches, effectLutFiles, toRenderGraph } from "./render-graph.js";
export { captionPaging, chunkCaptionGroups } from "./captions.js";
export { CAPTION_FILE_FORMATS, captionCues, exportCaptionFile, serializeSrt, serializeVtt } from "./caption-files.js";
export type { CaptionCue, CaptionFileFormat, CaptionFileOptions, CaptionFileResult } from "./caption-files.js";
export { objectPositionOffset, parseObjectPosition, type ObjectPosition, type ObjectPositionAxis } from "./object-position.js";
export { cuePhrases, findCue, speechSourceOperation, spokenWords } from "./speech.js";
export { isStoryClipOperation, joinStoryRanges, projectStory, storyKey, tellsStory } from "./story-projection.js";
export { hookNamed, ownHookNames } from "./anchors.js";
export { narrativeHost, narrativeOf, narrativeOrigin, narrativeOwner, narrativeSequences, storyConflict, type NarrativeOrigin } from "./narrative.js";
export { MarkedWordRefusal, movedWordBeats, rewordedBeatPatches } from "./anchors.js";
export { breakApartPatches } from "./break-apart.js";
export { defaultSubcompName, NestRefusal, nestFiles, type NestResult } from "./nest.js";
export { writtenOrder } from "./written-order.js";
export { narrativeOrderPatches, narrativeStoryEditPatches } from "./narrative-edits.js";
export { StoryOrderRefusal } from "./story-windows.js";
export { carryTrims, changedSequences, sequencesInFiles, subcompTrims, trimPatches, type CarriedTrim, type SubcompTrim } from "./carry-trims.js";
export type { MaterializationState, MaterializationStatus, RenderGraphOptions } from "./render-graph.js";
export {
  assetContentKey,
  clipContentKey,
  assetContentKeys,
  isVoiceCleanupKind,
  materializationLookupKey,
  MATERIALIZED_EFFECT_KINDS,
  MATERIALIZED_EFFECT_POLICIES,
  paddedRenditionRange,
  parseRenditionFileName,
  RENDITION_PIPELINE_VERSION,
  renditionCovers,
  renditionFailedMarkerName,
  renditionFileName,
  renditionPromptHash,
  usedSourceRangeMs,
  voiceCleanupKind,
  VOICE_CLEANUP_KINDS
} from "./renditions.js";
export type { MaterializedEffectKind, RenditionDescriptor, RenditionRange, RenditionTier, VoiceCleanupKind } from "./renditions.js";
export type { ResolvedVisualStyle, VisualStyleSubject } from "./visual-style.js";
export { nativeCapabilities, unsupportedEffects, unsupportedReasons, videoJsonCapabilities } from "./capabilities.js";
export type { RenderCapabilities } from "./capabilities.js";
export { exportVideoJson } from "./videojson.js";
export type { VideoJson, VideoJsonEffect, VideoJsonLayer, VideoJsonLayerType } from "./videojson.js";
export {
  add,
  cmp,
  durationOf,
  frameRateOf,
  frameTime,
  fromDecimal,
  max,
  mul,
  parseDuration,
  parseRange,
  rational,
  rangesIntersect,
  seconds,
  sub,
  toFrames,
  toNumber
} from "./rational.js";
export type {
  AnimationIntent,
  VisualEffect,
  GradeEffect,
  Correction,
  ColorKey,
  WheelName,
  WheelPush,
  HueCurveChange,
  LogEncoding,
  EqBand,
  VoiceProcessors,
  ColorCorrection,
  ColorGrade,
  ColorParameter,
  ToneChannel,
  MaskIntent,
  AssetFacts,
  FileStretch,
  VideoStreamFacts,
  AudioStreamFacts,
  AudioMix,
  AttributeValue,
  CaptionsDeclaration,
  ComponentElementOffset,
  ComponentElementOffsets,
  CompiledPlan,
  CropInsets,
  Diagnostic,
  EditableCapabilities,
  EditorItem,
  EditorTimeline,
  EditorTrack,
  InsertMarkupPatch,
  JsonValue,
  MigrationResult,
  MotionStyle,
  MoveElementPatch,
  PatchResult,
  PatchTarget,
  Keyframe,
  LayoutIntent,
  Rational,
  RegionPreset,
  RemoveElementPatch,
  RenderCaptionWord,
  RenderEffectNode,
  RenderEffectStage,
  RenderGraph,
  RenderGroup,
  RenderGroupVisual,
  RenderLayer,
  RenderMatte,
  RenderMaterialization,
  RenderMedia,
  RenderPlacement,
  RenderRect,
  RenderStageClock,
  RenderTimeline,
  RenderTrack,
  RenderTransition,
  RenderVisual,
  ReplaceTextPatch,
  SetAttributePatch,
  SetElementTextPatch,
  SetLayoutPatch,
  SetStylePatch,
  SetColorPatch,
  SetEffectsPatch,
  SetSoundPatch,
  SetVoicePatch,
  ShapeIntent,
  SourceOrigin,
  SourcePatch,
  SourceRange,
  StyleIntent,
  TrackDefinition,
  TransformIntent,
  TransitionKind,
  TransitionSpec,
  TypographyIntent,
  BackdropIntent,
  VideoProfile,
  VisualIntent
} from "./types.js";
export { TRANSITION_KINDS } from "./types.js";

export type { AudioEnvelope, AudioMixBus, AudioMixGraph } from "./types.js";
