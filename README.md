<p align="center">
  <img src="assets/hero.jpg" width="100%" alt="VML. Video edits, written as text. A mannequin types at a typewriter, and a strip of film comes out of it.">
</p>

<p align="center">
  <b>Mark the lines to keep in a transcript, and get the cut in Final Cut Pro or Premiere.</b><br>
  VML (Video Markup Language) is a text format for video edits. Claude Code or Codex can make the cut, and you can read what it changed.
</p>

<p align="center">
  <img alt="Exports to Final Cut Pro" src="https://img.shields.io/badge/Final_Cut_Pro-export-a44a26?style=for-the-badge&labelColor=1a1614">
  <img alt="Exports to Premiere Pro" src="https://img.shields.io/badge/Premiere_Pro-export-a44a26?style=for-the-badge&labelColor=1a1614">
  <img alt="Version 0.1" src="https://img.shields.io/badge/version-0.1-a44a26?style=for-the-badge&labelColor=1a1614">
  <a href="LICENSE"><img alt="MIT license" src="https://img.shields.io/badge/license-MIT-a44a26?style=for-the-badge&labelColor=1a1614"></a>
</p>

<img src="assets/cut.jpg" width="100%" alt="A transcript with two crossed-out false starts and four numbered lines that stay. Under it, a timeline with the same four numbers, and a shot of a phone in a jar over the second one.">

<p align="center"><sub>The sample in this repo. The speaker is a mannequin with a computer's voice.</sub></p>

## Let your agent cut it

You need [Node](https://nodejs.org) 22 or later, ffmpeg, and [Whisper](https://github.com/openai/whisper), which writes the transcript on your computer. On a Mac with Homebrew:

```sh
brew install ffmpeg openai-whisper
npm install -g https://github.com/useslate/vml/releases/latest/download/vml.tgz
npx skills add useslate/vml --global --agent claude-code --agent codex
```

Without Homebrew, install [ffmpeg](https://ffmpeg.org/download.html) and [Whisper](https://github.com/openai/whisper#setup) from their own pages, then run the other two lines.

Open Claude Code or Codex in the folder with your footage and ask:

> **"Cut take.mp4. Drop the false starts and keep the last try of each line. I edit in Final Cut."**

You get a timeline file to import. If you change your mind about a line, say so, and your agent moves the cut and exports again.

We use it on Macs. The tests also run on Linux. We haven't tried it on Windows.

## How it works

The transcript holds every word you said. The words inside a `<Segment>` stay in the video, and the rest is cut. This is the one in the picture:

```xml
Okay, I locked my phone in a, in a jar, sorry.
<Segment id="locked">I locked my phone in a jar for 30 days.</Segment>
<Segment id="key">My mom has the key.</Segment>
On day four I tried to break the, no, again.
<Segment id="padlock">On day four, at two in the morning,
  I tried to pick the padlock.</Segment>
<Segment id="fork">With a fork.</Segment>
```

A second file, `main.vml`, puts those lines on a timeline and the shot of the jar over the one about the key. Cut something earlier, and the shot stays on its line.

```jsx
import Take from "./transcripts/take.vmlt"

<Asset id="take" file="./take.mp4" transcript="./transcripts/take.vmlt" />
<Asset id="jar" file="./jar.mp4" />

<Sequence id="main">
  <Storyline>
    <Transcript ref={Take} source="take" expose="segments" />
  </Storyline>

  <Clip ref="jar" range="0s..1.3s" on="key" />
</Sequence>
```

You can cut this one yourself. It doesn't need Whisper, because the transcript is already there:

```sh
git clone https://github.com/useslate/vml
cd vml/examples/first-cut
vml export main.vml --target fcpxml --out cut.fcpxml
```

In Final Cut Pro, choose File > Import > XML and pick `cut.fcpxml`. For Premiere, use `--target premiere-xml --out cut.xml`, then File > Import. Then take the `<Segment>` tags off "With a fork." in `transcripts/take.vmlt`, export again, and that line is gone.

## Cut your own by hand

1. **Add your footage.** `vml-add take.mp4` writes the transcript and a `main.vml`. The first time, Whisper downloads its speech model, about 1.5 GB. For English, `vml-add take.mp4 --model base.en` uses a quicker 140 MB one that makes more mistakes. To redo a transcript, add `--again`.
2. **Put `<Segment id="...">` around the lines to keep.** Don't delete, move or correct any words, even the ones you're cutting. VML finds each line in the recording by its words, and stops with an error when they don't match. If Whisper misheard one, write the line as it should read in subtitles: `<Segment id="key" words="My mum has the key.">`.
3. **Check it.** `vml check main.vml` prints what it found. You can export with a `warning`, such as a cut in the middle of a sentence. An `error` has to be fixed first.
4. **Export it,** as in the sample. The timeline points at your footage where it is now, so don't move the files.

**To change the order,** list the lines yourself in place of `<Transcript>`:

```jsx
<Clip ref="take" segment="padlock" />
<Clip ref="take" segment="key" />
```

**To add b-roll, music or a picture,** run `vml-add jar.mp4 --no-transcript`. It prints an `<Asset>` line for you to paste into `main.vml`. Then place it below `</Storyline>`. `on` names the line it goes over:

```jsx
<Clip ref="jar" range="0s..1.3s" on="key" />
<Image ref="photo" on="padlock" duration="2s" />
<Audio ref="song" role="bed" gain={0.1} fadeOut="2s" />
```

**To set the size and frame rate,** write them on the sequence: `<Sequence id="main" size="1080x1920" fps="24">` is a vertical video at 24. Without them you get 1920x1080 at 30, whatever you filmed in.

## What goes across to your editor

| | Final Cut Pro | Premiere |
|---|---|---|
| Cuts, order and gaps | Yes | Yes |
| B-roll and pictures over a line | Yes | Yes |
| Sound that starts before or after its picture | Yes | Yes |
| Titles | The words, not the style | No |
| Music and its volume | Yes | Yes, without fades |
| Color, transitions, animation, speed changes | No | No |

When something in your edit can't go across, `vml export` tells you, except for titles in Premiere. For captions, export a subtitle file with `--target srt` or `--target vtt`.

## Before you build on it

- **There's no player here.** You watch the cut in Final Cut Pro or Premiere, and changes you make there don't come back to the text.
- **The format is at 0.1.** It can still change between versions.
- **Open an issue, not a pull request.** We make VML for our own app, [Slate](https://useslate.app), and copy each version here. Fixes are made there and arrive with the next version.

Run `vml catalog` for every tag and attribute. If you're writing code that makes or changes edits, read [Timeline authoring](docs/timeline-authoring.md) and [Source patching](docs/source-patching.md).

## Who makes it

We make [Slate](https://useslate.app), an app for planning, writing and editing YouTube videos, and VML is how it stores every edit. Its paid [command-line tool](https://github.com/useslate/slate-cli) cuts footage to a script you've written and searches your old clips. We also have six free [YouTube skills](https://github.com/useslate/youtube-skills) for ideas, titles, hooks and scripts.

## License

[MIT](LICENSE)
