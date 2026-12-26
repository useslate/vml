import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { gunzipSync } from "node:zlib";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { describe, expect, test } from "vitest";
import { fixtureEntry } from "./helpers.js";

const exec = promisify(execFile);

describe("CLI", () => {
  test("catalog lists authored files", async () => {
    const catalog = await exec(process.execPath, ["dist/cli.js", "catalog"], { cwd: process.cwd() });
    expect(JSON.parse(catalog.stdout).authoredFiles).toContain("main.vml");
  });

  test("check accepts the fixture", async () => {
    const check = await exec(process.execPath, ["dist/cli.js", "check", fixtureEntry], { cwd: process.cwd() });
    expect(JSON.parse(check.stdout).diagnostics).toEqual([]);
  });

  test("check warns of a clip that runs past its recording without failing", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "vml-"));
    try {
      const entry = path.join(dir, "main.vml");
      await writeFile(entry, '<Asset id="cam" file="./cam.mp4"><Sound ref="rec" offset="-3s"/></Asset><Asset id="rec" file="./rec.m4a"/><Sequence id="main"><Storyline><Clip ref="cam" range="2s..6s"/></Storyline></Sequence>');
      await writeFile(`${entry}.json`, JSON.stringify({ version: "vml/facts@1", assets: { cam: { duration: "20s" }, rec: { duration: "40s" } } }));
      // A non-zero exit rejects.
      const check = await exec(process.execPath, ["dist/cli.js", "check", entry], { cwd: process.cwd() });
      const { diagnostics } = JSON.parse(check.stdout) as { diagnostics: Array<{ code: string; severity: string }> };
      expect(diagnostics.map((diagnostic) => [diagnostic.code, diagnostic.severity])).toEqual([["VML_SOUND_RANGE", "warning"]]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("check warns of a planned shot in the sequence the project names, and still takes a picture cut in frames", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "vml-"));
    try {
      const entry = path.join(dir, "main.vml");
      await writeFile(path.join(dir, "child.vml"), '<Asset id="a" file="./a.mp4"/><Asset id="desk" file="./desk.mp4" prompt="the desk at night" duration="2s"/><Sequence id="child"><Storyline><Clip id="talk" ref="a" range="0s..4s"/></Storyline><Clip ref="desk" on="talk" offset="1s"/></Sequence>');
      await writeFile(entry, 'import Child from "./child.vml"\n<Asset id="b" file="./b.mp4"/><Asset id="still" file="./still.png"/><Sequence id="main"><Storyline><Clip id="intro" ref="b" range="0s..3s"/></Storyline><Image ref="still" on="intro" range="0f..24f"/></Sequence>');
      const shots = async () => {
        const { stdout } = await exec(process.execPath, ["dist/cli.js", "check", entry], { cwd: process.cwd() });
        return (JSON.parse(stdout) as { diagnostics: Array<{ code: string; message: string }> }).diagnostics.filter((diagnostic) => diagnostic.code === "VML_SHOT_NOT_FILMED");
      };
      expect(await shots()).toEqual([]);
      await mkdir(path.join(dir, ".vml"));
      await writeFile(path.join(dir, ".vml", "project.json"), JSON.stringify({ entry: "main.vml", sequenceId: "child" }));
      const [shot, ...others] = await shots();
      expect(others).toEqual([]);
      expect(shot?.message).toContain("plays at 1.00s");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("check draws the project as the render does: its own frame rate, and its main cut when it names no sequence", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "vml-"));
    try {
      const entry = path.join(dir, "main.vml");
      await writeFile(entry, '<Asset id="a" file="./a.mp4"/><Asset id="desk" file="./desk.mp4" prompt="the desk at night" duration="2s"/><Sequence id="main"><Storyline><Clip id="talk" ref="a" range="0s..1s"/></Storyline><Clip ref="desk" on="talk" offset="0.98s"/></Sequence>');
      await mkdir(path.join(dir, ".vml"));
      const codes = async (project: unknown) => {
        await writeFile(path.join(dir, ".vml", "project.json"), JSON.stringify(project));
        const { stdout } = await exec(process.execPath, ["dist/cli.js", "check", entry], { cwd: process.cwd() });
        return (JSON.parse(stdout) as { diagnostics: Array<{ code: string }> }).diagnostics.map((diagnostic) => diagnostic.code);
      };
      // At 30 frames a second the shot would start on the frame after the last; at 60 it is on screen.
      expect(await codes(null)).not.toContain("VML_SHOT_NOT_FILMED");
      expect(await codes({ sequenceId: "", profile: { width: 1920, height: 1080, frameRate: { num: 60, den: 1 } } })).toContain("VML_SHOT_NOT_FILMED");
      // A range counted in frames is this project's frames: 30 of them are half a second here.
      await writeFile(entry, '<Asset id="a" file="./a.mp4"/><Sequence id="main"><Storyline><Clip ref="a" range="30f..0.75s"/></Storyline></Sequence>');
      expect(await codes({ profile: { width: 1920, height: 1080, frameRate: { num: 60, den: 1 } } })).toEqual([]);
      await writeFile(entry, '<Asset id="a" file="./a.mp4"/><Sequence id="main"><Storyline><Clip ref="a" range="0.75s..30f"/></Storyline></Sequence>');
      await expect(codes({ profile: { width: 1920, height: 1080, frameRate: { num: 60, den: 1 } } })).rejects.toMatchObject({ stdout: expect.stringContaining("VML_RANGE") });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 20_000);

  test("context lists the fixture assets", async () => {
    const context = await exec(process.execPath, ["dist/cli.js", "context", fixtureEntry], { cwd: process.cwd() });
    expect(JSON.parse(context.stdout).assets.some((asset: { id: string }) => asset.id === "phone-drawer")).toBe(true);
  });

  test("markdown context describes source editing", async () => {
    const contextMarkdown = await exec(process.execPath, ["dist/cli.js", "context", fixtureEntry, "--format", "md"], { cwd: process.cwd() });
    expect(contextMarkdown.stdout).toContain("Edit `.vml` and `.vmlt` source files directly.");
  });

  test("ops lists active operations at the requested time", async () => {
    const ops = await exec(process.execPath, ["dist/cli.js", "ops", fixtureEntry, "--at", "1s"], { cwd: process.cwd() });
    expect(JSON.parse(ops.stdout).ops.length).toBeGreaterThan(0);
  });

  test("peek returns the observation in the requested range", async () => {
    const peek = await exec(process.execPath, ["dist/cli.js", "peek", fixtureEntry, "phone-drawer", "6s..8s"], { cwd: process.cwd() });
    expect(JSON.parse(peek.stdout).observations).toHaveLength(1);
  });

  test("compile writes the fixture plan", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "vml-"));
    try {
      const out = path.join(dir, "plan.json");
      await exec(process.execPath, ["dist/cli.js", "compile", fixtureEntry, "--out", out], { cwd: process.cwd() });
      const plan = JSON.parse(await readFile(out, "utf8")) as { version: string };
      expect(plan.version).toBe("vml/plan@3");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test.each(["fcpxml", "premiere-xml"])("a %s export names the creator's own files, not the links and lighter copies the project plays", async (target) => {
    const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), "vml-export-media-")));
    try {
      const editor = path.join(dir, ".slate", "editor");
      const proxies = path.join(dir, ".slate", "proxies");
      await Promise.all([path.join(editor, "media"), proxies, path.join(dir, "Footage")].map((folder) => mkdir(folder, { recursive: true })));
      const film = (file: string, size: string) => exec("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", `color=s=${size}:r=30:d=1`, "-pix_fmt", "yuv420p", file]);
      await film(path.join(dir, "Footage", "take 1.mov"), "3840x2160");
      await film(path.join(dir, "Footage", "take 2.mov"), "1920x1080");
      // One plays through a copy of the original, one is the original, one is a copy whose original is gone.
      await film(path.join(proxies, "take-1.mp4"), "1920x1080");
      await writeFile(path.join(proxies, "take-1.mp4.json"), JSON.stringify({ source: { path: path.join(dir, "Footage", "take 1.mov") } }));
      await film(path.join(proxies, "take-3.mp4"), "1920x1080");
      await writeFile(path.join(proxies, "take-3.mp4.json"), JSON.stringify({ source: { path: path.join(dir, "Footage", "take 3.mov") } }));
      // A record that was cut off while it was written stops nothing.
      await film(path.join(proxies, "take-5.mp4"), "1920x1080");
      await writeFile(path.join(proxies, "take-5.mp4.json"), `{"source":`);
      await symlink("../../proxies/take-5.mp4", path.join(editor, "media", "five.mp4"));
      await symlink("../../proxies/take-1.mp4", path.join(editor, "media", "one.mp4"));
      await symlink("../../../Footage/take 2.mov", path.join(editor, "media", "two.mov"));
      await symlink("../../proxies/take-3.mp4", path.join(editor, "media", "three.mp4"));
      const entry = path.join(editor, "main.vml");
      await writeFile(entry, [
        `<Asset id="one" file="media/one.mp4" />`, `<Asset id="two" file="./media/two.mov" />`,
        `<Asset id="three" file="media/three.mp4" />`, `<Asset id="four" file="media/four.mp4" />`,
        `<Asset id="five" file="media/five.mp4" />`,
        `<Sequence id="main">`, `  <Storyline>`,
        ...["one", "two", "three", "four", "five"].map((id) => `    <Clip ref="${id}" range="0s..1s" />`),
        `  </Storyline>`, `</Sequence>`
      ].join("\n"));

      const { stdout, stderr } = await exec(process.execPath, ["dist/cli.js", "export", entry, "--target", target], { cwd: process.cwd() });

      expect(stdout).toContain(pathToFileURL(path.join(dir, "Footage", "take 1.mov")).href);
      expect(stdout).toContain(pathToFileURL(path.join(dir, "Footage", "take 2.mov")).href);
      expect(stdout).toContain(pathToFileURL(path.join(proxies, "take-3.mp4")).href);
      expect(stderr).toContain("three is exported as its lighter copy: its original is not on this Mac.");
      expect(stderr).toContain("four has no media path.");
      expect(stdout).toContain(pathToFileURL(path.join(proxies, "take-5.mp4")).href);
      expect(stderr).toContain("five is exported as its lighter copy: its original is not on this Mac.");
      expect(stderr).not.toMatch(/(one|two) (has|is|could)/);
      // The 4K original fills the 1080p timeline as its 1080p copy did.
      expect(stdout.match(/<value>[\d.]+<\/value>/g) ?? []).toEqual(target === "premiere-xml" ? ["<value>50</value>"] : []);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 20_000);

  test("exports native editor artifacts from the CLI", async () => {
    const fcpxml = await exec(process.execPath, ["dist/cli.js", "export", fixtureEntry, "--target", "fcpxml", "--media-root", "/Volumes/Media"], {
      cwd: process.cwd()
    });
    expect(fcpxml.stdout).toContain("<!DOCTYPE fcpxml>");
    expect(fcpxml.stdout).toContain("vml:id=");

    const premiereXml = await exec(process.execPath, ["dist/cli.js", "export", fixtureEntry, "--target", "premiere-xml", "--media-root", "/Volumes/Media"], {
      cwd: process.cwd()
    });
    expect(premiereXml.stdout).toContain("<!DOCTYPE xmeml>");
    expect(premiereXml.stdout).toContain("<marker>");

    const dir = await mkdtemp(path.join(os.tmpdir(), "vml-export-"));
    try {
      const out = path.join(dir, "project.prproj");
      await exec(process.execPath, ["dist/cli.js", "export", fixtureEntry, "--target", "premiere-project", "--media-root", "/Volumes/Media", "--out", out], {
        cwd: process.cwd()
      });
      const raw = gunzipSync(await readFile(out)).toString("utf8");
      expect(raw).toContain("<premiere");
      expect(raw).toContain("vml:id=");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 20_000);

  test("exports with an explicit frame rate", async () => {
    const fcpxml = await exec(
      process.execPath,
      ["dist/cli.js", "export", fixtureEntry, "--target", "fcpxml", "--media-root", "/Volumes/Media", "--frame-rate", "24000/1001"],
      { cwd: process.cwd() }
    );

    expect(fcpxml.stdout).toContain('frameDuration="1001/24000s"');
  });

  test("exports a vertical 9:16 profile via --vertical", async () => {
    const fcpxml = await exec(
      process.execPath,
      ["dist/cli.js", "export", fixtureEntry, "--target", "fcpxml", "--media-root", "/Volumes/Media", "--vertical"],
      { cwd: process.cwd() }
    );

    expect(fcpxml.stdout).toContain('width="1080" height="1920"');
    expect(fcpxml.stdout).toContain('<format id="r0" frameDuration="1/30s" width="1080" height="1920" colorSpace="1-1-1 (Rec. 709)"/>');
    expect(fcpxml.stdout).not.toContain('name="FFVideoFormat1080x1920"');
  });

  test("--format short_form selects the vertical profile", async () => {
    const fcpxml = await exec(
      process.execPath,
      ["dist/cli.js", "export", fixtureEntry, "--target", "fcpxml", "--media-root", "/Volumes/Media", "--format", "short_form"],
      { cwd: process.cwd() }
    );

    expect(fcpxml.stdout).toContain('width="1080" height="1920"');
  });

  test("--format long_form keeps the landscape profile", async () => {
    const fcpxml = await exec(
      process.execPath,
      ["dist/cli.js", "export", fixtureEntry, "--target", "fcpxml", "--media-root", "/Volumes/Media", "--format", "long_form"],
      { cwd: process.cwd() }
    );

    expect(fcpxml.stdout).toContain('width="1920" height="1080"');
  });

  test("rejects an unknown --format value", async () => {
    await expect(
      exec(process.execPath, ["dist/cli.js", "export", fixtureEntry, "--format", "portrait"], { cwd: process.cwd() })
    ).rejects.toMatchObject({
      stderr: expect.stringContaining("--format requires short_form, long_form, json, md, or markdown.")
    });
  });

  test("rejects unknown export targets", async () => {
    await expect(exec(process.execPath, ["dist/cli.js", "export", fixtureEntry, "--target", "avid"], { cwd: process.cwd() })).rejects.toMatchObject({
      stderr: expect.stringContaining("--target requires fcpxml, premiere-xml, premiere-project, srt, or vtt.")
    });
  });
});
