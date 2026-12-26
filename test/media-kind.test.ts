import { expect, it } from "vitest";
import { mediaKind } from "../src/index.js";

it("knows every sound file a song can be added as", () => {
  for (const file of ["song.wav", "song.mp3", "song.m4a", "song.aac", "song.aif", "song.aiff", "Song.CAF", "song.flac"]) {
    expect(mediaKind(`./media/${file}`), file).toBe("audio");
  }
  expect(mediaKind("./media/take.mov")).toBe("video");
  expect(mediaKind("./media/tower.heic.jpg")).toBe("image");
});
