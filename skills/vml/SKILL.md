---
name: vml
description: >-
  Cut and edit videos as text with VML, then export to Final Cut Pro or Premiere. Use when
  someone asks to cut, tighten, trim or reorder a recording of someone talking, take out
  false starts, put b-roll or music over it, make subtitles, or when the folder has .vml or
  .vmlt files.
---

# Editing video with VML

An edit is a few text files. You change the files, check them, and export a timeline the
person opens in Final Cut Pro or Premiere. You never change the footage.

You need three things. If one is missing, say so and ask before you install it.

```sh
npm install -g https://github.com/useslate/vml/releases/latest/download/vml.tgz   # vml and vml-add
brew install ffmpeg openai-whisper                                                # on a Mac
```

## Files

```
main.vml               the edit
main.vml.json          lengths, sizes and word times. Made by vml-add. Never edit it.
transcripts/take.vmlt  what was said in take.mp4
```

A project can have several edits of the same footage: copy `main.vml` and `main.vml.json` to
`short.vml` and `short.vml.json`, and change the copy. Both edits read the same transcripts,
so in the copy cut with `<Clip range>` or give it its own transcript file.

## Cutting someone talking

1. **Add the recording:** `vml-add take.mp4`. Whisper writes down every word with its time.
   On a new project this also writes `main.vml`. On an existing one it prints the lines to
   add. The first run downloads a speech model of about 1.5 GB, so say so first.
   `--model base.en` is a small, quicker one for English. `--language es` names the language.
   `--again` writes a transcript over, and the cuts in it go.
2. **Read the whole transcript** before you cut. Find the false starts, the repeated lines
   and the asides to camera. When a line was said more than once, the last full try is
   usually the one to keep.
3. **Wrap what stays** in `<Segment id="...">`. Give each a short id that says what it is.
4. **Check:** `vml check main.vml`. Fix every error. Read the warnings: "starts mid-sentence"
   means a word was left out of the cut.
5. **Read it back:** `vml export main.vml --target srt` prints the words that are left, in
   order and with times. It should read like something a person would say.
6. **Export:** see below.

```xml
Okay, I locked my phone in a, in a jar, sorry.
<Segment id="jar" class="p-0.1">I locked my phone in a jar for 30 days.</Segment>
<Segment id="key" class="p-0.1">My mom has the key.</Segment>
On day four I tried to break the, no, again.
<Segment id="padlock" class="p-0.1">On day four, at two in the morning, I tried to pick the padlock.</Segment>
```

Rules for a transcript:

- **Every recorded word stays in the file, in order.** Words outside a `<Segment>` are cut.
  Deleting, adding or fixing a word stops the edit with `VML_TRANSCRIPT_BINDING`. Punctuation,
  capitals and line breaks can change.
- To correct a word Whisper got wrong, put the right wording on the segment for subtitles:
  `<Segment id="key" words="My mum has the key.">My mom has the key.</Segment>`
- Choose cuts from the words, never from silence or the waveform. Cuts already land on the
  pause beside a word.
- `class="p-0.1"` keeps a tenth of a second more on both sides, so words aren't clipped.

## The edit

```jsx
import Take from "./transcripts/take.vmlt"

<Asset id="take" file="./take.mp4" transcript="./transcripts/take.vmlt" />
<Asset id="jar" file="./jar.mp4" note="A phone locked in a glass jar." />
<Asset id="song" file="./song.mp3" />

<Sequence id="main">
  <Storyline>
    <Transcript ref={Take} source="take" expose="segments" />
  </Storyline>

  <Clip ref="jar" range="0s..2s" on="key" />
  <Audio ref="song" role="bed" gain={0.1} fadeOut="2s" />
</Sequence>
```

- `<Storyline>` plays its items one after another. `<Transcript>` puts every segment of a
  transcript there, in the order they were said.
- **To change the order,** replace `<Transcript>` with one clip per segment:
  `<Clip ref="take" segment="padlock" />`, then `<Clip ref="take" segment="key" />`.
- Clips, pictures, titles and sound effects outside `<Storyline>` play over it. Each needs
  `on="<segment id>"` to say over which line, and moves with that line. `expose="segments"`
  is what lets them name one. `offset="0.5s"` starts it later.
- **B-roll:** add the file with `vml-add jar.mp4 --no-transcript`, then place it with `range`,
  in the clip's own time. It's silent unless you write `audio="on"`. Look at the footage
  before you place it (`ffmpeg -ss 1 -i jar.mp4 -frames:v 1 jar.png` saves a frame), or ask
  what it shows.
- **How long to show it:** `vml context main.vml --format md` says when each line starts and
  ends. B-roll longer than its line runs on over the next one. When it stops just short of a
  cut, `vml check main.vml --fix` makes it end there.
- **Music:** `role="bed"` plays under the whole edit. A sound effect is `role="sfx"` with an
  `on`.
- `<Image ref="logo" on="key" duration="3s" />` shows a picture. `<Title on="key"
  duration="2s">Day 4</Title>` shows words. `<Gap duration="1s" />` in the storyline is
  empty time.
- `class="jcut-0.3"` starts a line's sound 0.3 seconds before its picture, and
  `class="lcut-0.3"` lets it run on after.
- The timeline is 1920x1080 at 30 frames a second, and footage is scaled to fill it. For
  another, write `<Sequence id="main" size="1080x1920" fps="24">`. Match the footage's frame
  rate, and its shape unless they ask for a different one.
- Times are `1.5s`, `500ms` or `10f`. A range is `"2s..4.5s"`.

`vml catalog` lists every tag and attribute. `vml ops main.vml --at 12s` says what is playing
at a moment.

## Exporting

```sh
vml export main.vml --target fcpxml --out cut.fcpxml        # Final Cut Pro: File > Import > XML
vml export main.vml --target premiere-xml --out cut.xml     # Premiere: File > Import
vml export main.vml --target srt --out cut.srt              # subtitles, or vtt
```

When something can't go across, the export prints an `unsupported` list. Tell the person what
is on it. Titles in Premiere aren't on the list, so say that yourself. Cuts, order, b-roll,
pictures, music and sound that leads or trails its picture go across. Titles reach Final Cut
as plain text and don't reach Premiere. Color, transitions, animation and speed changes reach
neither, so leave them for the person to do in their editor.

The export points at the footage where it is now, so the files have to stay there.

## Before you say it's done

You can't watch the cut here, so don't say it looks or sounds right. Say how long it is, what
you took out, and which cuts to listen to first.
