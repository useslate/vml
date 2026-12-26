# Timeline authoring

Edit `.vml` and `.vmlt` source. Media facts, renditions, compiled plans, and render
graphs are generated inputs or projections; changing them is not an
edit to the project. Keep existing `uid`, `id`, and story `block` identities when
changing an occurrence. A split keeps the left identity and creates a distinct
right occurrence. The source patch API preserves presentation children and
slices local animation curves when trimming, splitting, or cutting.

Timeline drag positions snap to the owning sequence frame grid. A drag includes
its release position even when intermediate pointer moves are coalesced, including
volume and fade adjustments. Reordering saves the selected insertion boundary,
so unequal clip lengths cannot change the previewed order when saved. Source endpoints
may still be fractional seconds when the original in-point lies between frames.
Motion presets preserve those exact rational durations through preview and render;
they must not round-trip timing through floating-point seconds.
Media indexing fills missing source durations so trims can recover footage beyond
the authored range, while preserving an existing validated duration.

## Sequence clocks and canvases

```tsx
<Sequence id="main" fps="30000/1001" size="1920x1080"
          sampleRate={48000} audioChannels={2}>
  <Storyline>
    <Clip ref="camera" range="2s..6s" />
  </Storyline>
</Sequence>
```

`fps` accepts a positive numeric rate or a rational rate. `size` is positive
`widthxheight`. Missing video fields inherit the output profile. Audio defaults
to 48 kHz stereo; `audioChannels={1}` selects mono. Source media keeps its own
sample grid, presentation timestamps, time base, stream metadata, and canvas
metadata in host facts. A sequence's frame grid does not redefine source time.
Time strings ending in `f` use the owning sequence's frame rate; seconds remain
seconds.

An imported `.vml` sequence is placed using its imported name:

```tsx
import Intro from "./intro.vml"

<Sequence id="main" fps="30" size="1920x1080">
  <Storyline>
    <Intro range="1s..5s" speed="2" />
  </Storyline>
</Sequence>
```

The range is in child-sequence seconds. Nested sequences support a source range
and constant forward speed, and share their parent's frame rate and canvas. They
do not accept a `playback` mode. `region` and `fit` place the layers inside them.

A placement is drawn as one picture, a group. Its `opacity`, `blend`,
`<Transform>`, `<Animate>` keyframes and `<Mask>` apply once to everything inside
it, footage and graphics together; the layers inside blend among themselves first.
Its `<Effects>` (and `lut=`) grade each clip inside it, after the clip's own chain
and the chains of nested sequences inside it, on the placement's own clock:

```tsx
<Intro opacity={0.8}>
  <Transform x={0.05} scale={0.9} />
  <Effects><Color exposure={0.2} /><Lut file="./luts/warm.cube" intensity={0.6} /></Effects>
  <Mask shape="rectangle" x={0} y={0} width={1920} height={900} feather={40} />
</Intro>
```

Grading each clip is exact for `Color` and `Lut`. `Blur` and `Sharpen` differ from
blurring the finished picture at picture-in-picture edges, during crossfades, and at
the edge of a clip's own mask. Effects never reach graphics, so a placement with
effects may hold footage only: text, titles, components or shapes inside it, at any
depth, fail with `VML_GROUP_EFFECT_GRAPHICS`. Captions belong to the rendered
sequence and always draw above every placement, never faded, masked or graded.

## Adjustment layers

An `<Adjustment>` is a connected item that draws nothing. While it plays, its
`<Effects>` process the footage beneath it:

```tsx
<Adjustment on="to-desk" offset="0.5s" duration="4s" opacity={0.6}>
  <Effects><Color saturation={0} /><Blur radius={6} /></Effects>
  <Mask shape="rectangle" x={0} y={0} width={960} height={1080} feather={40} />
  <Animate property="opacity"><Keyframe at="0s" value={0} /><Keyframe at="1s" value={0.6} /></Animate>
</Adjustment>
```

- It takes `on`, `offset` and `duration` like any connected item, plus `opacity`,
  `lut=`, `<Effects>`, `<Mask>` and `<Animate>`. It takes no `region`, `fit`, `blend`
  or `<Transform>`, and cannot sit on the storyline.
- Beneath means lower in its own sequence's stack: the storyline, connected rows
  below the adjustment's own, and the footage inside subcomps placed there. Connected
  rows pack footage first, then adjustments, then graphics, so an adjustment sits above
  the footage it overlaps and below the graphics it overlaps.
- It processes clips and stills only, after their own effects and after the subcomps
  they sit in; a higher adjustment processes a lower one's result. Text, titles,
  components, shapes and captions are never processed, above it or below it. An
  adjustment inside a subcomp reaches only that subcomp's footage.
- Its `<Mask>` says where the effect applies, in canvas pixels; it never cuts footage.
  Its `opacity` mixes the processed picture over the unprocessed one (`0.5` lands the
  effect halfway); it never fades footage. Both default to everywhere and `1`.
- Keyframes on its opacity, effects and mask run on its own clock (`local`, the
  default, or `sequence`); `source` is an error, since it plays no media.
- The effect runs on each clip beneath it, so it matches processing the whole picture
  exactly for `Color` and `Lut` on one opaque clip at a time. A `Blur` or `Sharpen`
  differs at picture-in-picture edges and during crossfades. A mask lines up with the
  canvas wherever the footage is placed (region, fit, object position, padding), but a
  `<Transform>` or crop on the footage moves the mask with the footage.

## Source retiming

```tsx
<Clip ref="camera" range="2s..6s" speed="50%" />
<Clip ref="camera" range="2s..6s" playback="reverse" />
```

`speed` plays the range at a constant rate: four source seconds at `50%` occupy
eight on the timeline, and sound keeps its pitch. `playback="reverse"` plays the
range backwards, picture and sound. Players only run media forwards, so the host
prepares a reversed rendition of the range under `media/generated/`, as it does a
background matte; until it is ready the preview steps through the frames silently,
and a movie render waits for it. Splits, trims, and cuts map through the rate, so
an edit at a timeline position lands on the source moment playing there.

## Animation clocks and curves

```tsx
<Clip ref="camera" range="2s..6s">
  <Animate property="transform.scale" domain="source">
    <Keyframe at="0s" value={1} />
    <Keyframe at="10s" value={1.2} easing="cubic-bezier(0.42,0,1,1)" />
  </Animate>
</Clip>
```

`domain="local"` is the default: zero is the occurrence start. `sequence` is the
owning sequence's clock, so moving the occurrence changes the value sampled at a
sequence time. `source` follows the source time map, including speed and reverse.
It requires real source media timing.

`start` means zero on the chosen clock. `end` means occurrence duration for local,
whole owning-sequence duration for sequence, and actual asset duration for source.
An unknown source duration cannot define a symbolic source `end`. Nonlocal
numeric keys are not clamped to the occurrence's duration. Frame-based keys use
the owning sequence profile; continuous source key times are not snapped to that
profile's frame grid.

A destination key may use `linear`, `hold`/`step`, `easeIn`, `easeOut`,
`easeInOut`, or a cubic Bezier. Animation cubic y controls may overshoot; time
controls remain in `0..1`. JSON numeric values, vectors, and numeric objects
interpolate; other values hold. Exact edited curves can use
`controls={{"time":[x1,x2],"values":[v1,v2]}}`: these are two normalized time
controls and two absolute value controls, while key values remain the endpoints.
Unknown easing fails validation instead of silently becoming linear.

## Audio selection and routing

```tsx
<Sequence id="main" sampleRate={48000} audioChannels={2}>
  <Bus id="dialogue" gain="-3dB" />
  <Bus id="music" gain={0.5} under="dialogue" />
  <Bus id="master" limiter={0.9} release="50ms" />
  <Storyline>
    <Clip ref="camera" range="0s..8s"
          channels="1" bus="dialogue" pan={-0.25} />
  </Storyline>
  <Audio ref="score" role="music" range="0s..8s" bus="music"
         gain="-6dB" fadeIn="500ms" fadeOut="1s" />
</Sequence>
```

`channels="1"` or `channels="1,2"` selects one or two channels of the source's
sound using one-based indices; without it a source plays its first one or two.
A selection the source does not have fails validation.

`gain` is a nonnegative linear amplitude or a dB string such as `"-6dB"`. `pan`
is `-1..1` and uses equal-power panning. `mute` silences the input. Audio without
`on` uses a sequence-relative `offset`; audio with `on` uses a hook-relative
offset.

A bus routes to another named bus with `route`; an omitted route reaches the
master. Routing must be acyclic. `under` ducks beneath the named bus's authored
activity. Only `master` accepts a peak `limiter` ceiling in `(0,1]` and its
`release` time. Bus `Animate` children can automate gain and pan on local or
sequence clocks. The preview and offline renderer use the same PCM mix kernel
for selection, gain, pan, bus sums, mute, ducking, and limiting.

## Ordered effects and masks

```tsx
<Clip ref="camera" range="0s..4s">
  <Effects>
    <Color exposure={0.5} contrast={1.1} saturation={0.9}
           temperature={0.1} tint={0} />
    <Lut file="./luts/warm.cube" intensity={0.5} />
    <Blur radius={1} />
    <Sharpen amount={0.2} />
  </Effects>
  <Mask shape="ellipse" x={100} y={80} width={900} height={600}
        feather={24} invert={false}>
    <Animate property="x"><Keyframe at="start" value={100} />
      <Keyframe at="end" value={300} /></Animate>
  </Mask>
</Clip>
```

Effects and masks apply to clips, images, nested sequence placements and
adjustments (see above for how a placement and an adjustment apply them). Effects run in written order. Existing LUT and style-filter
aliases precede the explicit chain. Do not apply the same alias again as a CSS
filter. Source `Color` uses linear SDR color: exposure is stops, neutral `0`;
contrast and saturation are nonnegative, neutral `1`; temperature and tint are
`-1..1`, neutral `0`. Legacy brightness/contrast aliases retain their display-RGB
appearance, including brightness zero. The generated brightness multiplier is
not an additional authored `Color` attribute.

A LUT is a project-relative 3D `.cube`, with intensity `0..1`, default `1`.
LUT sampling retains decoded SDR semantics. Blur radius is Gaussian sigma in
owning-canvas pixels; sharpen is a nonnegative unsharp amount with a 1-pixel
Gaussian reference. Both default to zero. Filtering uses linear premultiplied
RGBA to keep invisible colors from bleeding through transparent edges.

Masks are `rectangle`, `ellipse`, or `polygon`. Rectangle/ellipse coordinates and
polygon `points={[[x,y],...]}` use owning-canvas pixels; a polygon needs at least
three finite points. An omitted rectangle covers the canvas. `feather` is a
nonnegative pixel distance; `invert` defaults to false. Multiple masks intersect
existing alpha, including generated mattes. Numeric geometry, feather, boolean
invert, and polygon points can animate using the same clock contract.

This chain operates on decoded sRGB/Rec709 SDR and returns SDR. Dedicated grading
panels, HDR grading, automatic mask tracking, and native interchange for these
effects are separate capabilities. Native exports report unsupported intent
rather than silently dropping it.

## Separate sound recordings

```tsx
<Asset id="cam" file="./media/cam.mp4" transcript="./transcripts/cam.vmlt">
  <Sound ref="rec" offset="12.3456s" />
</Asset>
<Asset id="rec" file="./media/rec.m4a" />
```

A camera asset synced with a sound recorder names the recording in a `<Sound>`.
`ref` is an audio asset. `offset` is the second of the recording at which the
camera's first frame falls, so recording time = camera time + offset; it is
negative when the recorder started after the camera. This is the opposite sign
to `<Angle offset>` in a `<Multicam>`, where source time = group time − offset.

A `<Clip ref="cam">` stays on the camera's clock: its ranges, moments, segments,
words and captions are the camera's. While the clip is heard, the camera gives
only its picture and the sound is the recording at camera time + offset, as
dialogue; `gain`, fades, ducking, routing and J/L cuts apply to it. A muted clip,
or B-roll without `audio="on"`, plays neither. Where a clip runs past either end
of the recording it plays the overlap, is silent elsewhere, and `vml check` warns;
gain automation stays on the clip's clock, and fades run across the sound the clip
is cut to, J and L cuts included, whatever the recording holds of it. A heard clip
cannot play in reverse. Final Cut export connects the recording under the camera clip, whose own
sound is off; Premiere XML links the two. Both write only the part the recording
covers, and report it when that is less than a frame. Neither retimes it: a
speed-changed synced clip is reported rather than kept in sync.

An asset holds at most one `<Sound>`, and a recording cannot have one of its own.
`<Audio ref="cam">` and a `<Multicam>` angle on a synced camera play the camera's
own sound.

## Multicam picture and audio

```tsx
<Multicam id="interview" sync="manual" audio="recorder">
  <Angle id="a" ref="camera-a" offset="0s" />
  <Angle id="b" ref="camera-b" offset="0.1s" />
  <Angle id="recorder" ref="sound-recorder" offset="0.05s" />
</Multicam>

<Sequence id="main">
  <Storyline>
    <Clip ref="interview" angle="b" range="1s..4s" />
    <Clip ref="interview" angle="a" range="4s..7s" />
  </Storyline>
</Sequence>
```

Declare each source as an `Asset` separately. `audio` names an **angle id**, not
an asset id; it can point at an audio-only recorder angle. `audio="off"` disables
the designated audio. A clip may override it with `audioAngle="a"` or `off`
without changing picture selection. Ranges are on the group clock. Each angle's
signed offset locates its recording start: source time equals group time minus
offset. Selecting a picture angle preserves shared timing, speech, and the
independently designated audio. Trims and splits regenerate the linked streams
from the same source occurrence.

`sync="timecode"` aligns recording timecodes from media facts relative to the
earliest recording. A known video frame rate supplies timecode FPS; use an
angle's explicit `timecodeFps="30000/1001"` when that clock differs or an
audio-only recorder has no video FPS. Explicit angle offsets remain manual
alignment overrides. Missing rates are not guessed. `HH:MM:SS:FF` uses
non-drop frame counting; `HH:MM:SS;FF` supports legal 29.97/59.94 drop-frame
labels. Mixed clock rates are aligned by rational elapsed time. Duplicate
angles, missing selected angles, out-of-recording ranges, and ambiguous
24-hour wraps fail validation; use explicit offsets to resolve a midnight wrap.

Editor operations write exact rational seconds such as `1001/24000s` when a boundary has no finite decimal representation. All duration and range fields accept these fractions, including signed placement offsets. Fractional frame durations such as `0.5f` use the owning sequence's rational frame rate. Source-domain `end` keys require source duration facts before compilation; they never resolve to the trimmed item's end.

Span-based ducking uses the authored activity of the referenced bus before its mute/gain processing. Muting a routed dialogue bus keeps its editing spans as the ducking reference; muting an individual item excludes that item from the reference.

J/L source extensions use the clip's constant rate and direction; reversed playback takes its leading sound from the high source endpoint.

The numerical effect/mask reference uses a 1/255 channel tolerance.
