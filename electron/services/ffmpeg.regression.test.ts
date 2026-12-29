import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import http from "node:http";
import { beforeEach, afterEach, describe, expect, it } from "vitest";
import type { AssetInfo, MixProjectConfig } from "../../src/shared/types.js";
import { buildFinalAudioFilterChain, exportVideo, resolveOutputFrameRate } from "./ffmpeg.js";
import { getFfmpegPath, getFfprobePath } from "./ffmpegBinaries.js";
import { probeAsset } from "./mediaProbe.js";
import { createCombinations } from "./combinator.js";
import { inspectOutput } from "./outputQuality.js";

const exec = promisify(execFile);
let dir: string;
beforeEach(async () => { dir = await fs.mkdtemp(path.join(os.tmpdir(), "mix-regression-")); });
afterEach(async () => { await fs.rm(dir, { recursive: true, force: true }); });
const asset = (filePath: string): AssetInfo => ({ id: filePath, path: filePath, name: path.basename(filePath), kind: "video" });
const audioAsset = (filePath: string): AssetInfo => ({
  id: filePath,
  path: filePath,
  name: path.basename(filePath),
  kind: "audio",
  hasAudio: true,
  durationSeconds: 1
});
async function makeVideo(filePath: string, duration = 1) {
  await exec(getFfmpegPath(), ["-y", "-f", "lavfi", "-i", `testsrc2=size=160x90:rate=30:duration=${duration}`,
    "-f", "lavfi", "-i", `sine=frequency=440:sample_rate=44100:duration=${duration}`,
    "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", filePath]);
}
async function makeAudio(filePath: string, duration = 1) {
  await exec(getFfmpegPath(), ["-y", "-f", "lavfi", "-i", `sine=frequency=880:sample_rate=44100:duration=${duration}`,
    "-c:a", "aac", filePath]);
}
async function makeStereoAudio(filePath: string, duration = 1) {
  await exec(getFfmpegPath(), ["-y", "-f", "lavfi", "-i", `sine=frequency=880:sample_rate=44100:duration=${duration}`,
    "-af", "pan=stereo|c0=c0|c1=c0", "-c:a", "aac", filePath]);
}
function config(source: AssetInfo, name = "result"): MixProjectConfig {
  return { projectDir: dir, outputDir: dir, slots: [{ name: "A", assets: [source], sortOrder: 0 }], bgmAssets: [], bgmTracks: [],
    bgmRange: { fadeInSeconds: 0, fadeOutSeconds: 0 }, maxCombinations: 1, outputNamePattern: name, exportMode: "video", exportTarget: "local",
    sourceVolume: 1, bgmVolume: 0, videoProfile: { codec: "h264", audioCodec: "aac", preset: "veryfast", crf: 28, canvasMode: "original" }, draftSlots: [] };
}
function combination(c: MixProjectConfig) {
  return createCombinations(c.slots, c.bgmAssets, dir, 1, c.outputNamePattern, c.bgmTracks)[0];
}
async function exportConfig(c: MixProjectConfig) { const out = combination(c); await exportVideo(c, out).promise; return out.targetVideoPath; }
async function volume(filePath: string) {
  const { stderr } = await exec(getFfmpegPath(), ["-i", filePath, "-vn", "-af", "volumedetect", "-f", "null", "-"]);
  return Number(stderr.match(/mean_volume:\s*(-?[\d.]+)/)?.[1]);
}

describe("export integrity and user controls", () => {
  it("checks encoded video for black, frozen and silent intervals without flagging a moving clip", async () => {
    for (const [name, image, sound, expected] of [
      ["motion", "testsrc2", "sine", ""],
      ["black", "color=black", "sine", "疑似黑屏"],
      ["still", "color=red", "sine", "疑似停帧"],
      ["quiet", "testsrc2", "anullsrc", "连续静音"]
    ]) {
      const file = path.join(dir, name + ".mp4");
      await exec(getFfmpegPath(), ["-y", "-f", "lavfi", "-i", image, "-f", "lavfi", "-i", sound,
        "-t", "2.2", "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", file]);
      const { issues } = await inspectOutput(file, new AbortController().signal);
      if (expected) expect(issues.join()).toContain(expected);
      else expect(issues).toEqual([]);
    }
  }, 30000);

  it("flags the frozen tail of a longer spoken audio track but keeps the full MP4 for review", async () => {
    const first = path.join(dir, "tail.mp4");
    const second = path.join(dir, "next.mp4");
    await exec(getFfmpegPath(), ["-y", "-f", "lavfi", "-i", "testsrc2=size=320x240:rate=30:duration=1",
      "-f", "lavfi", "-i", "sine=duration=1.6", "-c:v", "libx264", "-c:a", "aac", first]);
    await makeVideo(second);
    const project = config(asset(first));
    project.slots.push({ name: "B", sortOrder: 1, assets: [asset(second)] });
    project.qualityCheck = true;
    const clip = combination(project);
    const issues: string[] = [];
    await exportVideo(project, clip, found => issues.push(...found)).promise;
    expect(issues.join()).toContain("疑似停帧");
    expect((await probeAsset(asset(clip.targetVideoPath))).audioDurationSeconds).toBeGreaterThan(2.5);
  }, 30000);
  it("defaults old projects to 30 FPS and exports a requested 60 FPS video", async () => {
    expect(resolveOutputFrameRate(undefined)).toBe(30);
    expect(resolveOutputFrameRate(30)).toBe(30);
    expect(resolveOutputFrameRate(60)).toBe(60);
    expect(resolveOutputFrameRate(120)).toBe(30);

    const source = path.join(dir, "source.mp4");
    await makeVideo(source);
    const sixtyFpsConfig = config(asset(source), "sixty-fps");
    sixtyFpsConfig.videoProfile.frameRate = 60;
    const output = await exportConfig(sixtyFpsConfig);
    const { stdout } = await exec(getFfprobePath(), [
      "-v", "error",
      "-select_streams", "v:0",
      "-show_entries", "stream=avg_frame_rate",
      "-of", "default=noprint_wrappers=1:nokey=1",
      output
    ]);
    expect(stdout.trim()).toBe("60/1");
  }, 30000);

  it("writes closed, frequent-keyframe H.264 output for short-video platforms", async () => {
    const source = path.join(dir, "motion-source.mp4");
    await makeVideo(source, 5);
    const output = await exportConfig(config(asset(source), "platform-safe"));
    const { stdout: streamInfo } = await exec(getFfprobePath(), [
      "-v", "error",
      "-select_streams", "v:0",
      "-show_entries", "stream=codec_name,profile,level,pix_fmt,avg_frame_rate,codec_tag_string",
      "-of", "json",
      output
    ]);
    const stream = JSON.parse(streamInfo).streams?.[0];
    expect(stream).toEqual(expect.objectContaining({
      codec_name: "h264",
      profile: "High",
      level: 41,
      pix_fmt: "yuv420p",
      avg_frame_rate: "30/1",
      codec_tag_string: "avc1"
    }));

    const { stdout: frames } = await exec(getFfprobePath(), [
      "-v", "error",
      "-select_streams", "v:0",
      "-skip_frame", "nokey",
      "-show_entries", "frame=best_effort_timestamp_time",
      "-of", "default=noprint_wrappers=1:nokey=1",
      output
    ]);
    const keyframeTimes = frames.trim().split(/\s+/).map(Number).filter(Number.isFinite);
    expect(keyframeTimes.length).toBeGreaterThanOrEqual(3);
    for (let index = 1; index < keyframeTimes.length; index += 1) {
      expect(keyframeTimes[index] - keyframeTimes[index - 1]).toBeLessThanOrEqual(2.1);
    }
  }, 30000);

  it("re-probes a replaced source even if its path is unchanged", async () => {
    const source = path.join(dir, "same.mp4"); await makeVideo(source);
    await exportConfig(config(await probeAsset(asset(source)), "first"));
    await makeVideo(source, 3);
    const output = await exportConfig(config(await probeAsset(asset(source)), "second"));
    expect((await probeAsset(asset(output))).videoDurationSeconds).toBeCloseTo(3, 1);
  });
  it("preserves the requested 5 percent volume", async () => {
    const source = path.join(dir, "source.mp4"); await makeVideo(source);
    const c = config(asset(source), "full");
    const full = await volume(await exportConfig(c));
    const quiet = await volume(await exportConfig({ ...c, sourceVolume: 0.05, outputNamePattern: "quiet" }));
    expect(full - quiet).toBeGreaterThan(24);
    expect(full - quiet).toBeLessThan(28);
  });
  it("does not lower the original voice when BGM is added", async () => {
    const source = path.join(dir, "source.mp4");
    const bgm = path.join(dir, "background.m4a");
    await Promise.all([makeVideo(source), makeAudio(bgm)]);

    const sourceOnly = await volume(await exportConfig(config(asset(source), "source-only")));
    const mixedConfig = {
      ...config(asset(source), "with-bgm"),
      bgmAssets: [audioAsset(bgm)],
      bgmVolume: 0.001,
      bgmRange: { startSlotName: "A", endSlotName: "A", fadeInSeconds: 0, fadeOutSeconds: 0 }
    };
    const mixed = await volume(await exportConfig(mixedConfig));

    expect(Math.abs(sourceOnly - mixed)).toBeLessThan(1);
  });
  it("does not apply an automatic limiter to new local audio", async () => {
    const bgm = path.join(dir, "background.m4a");
    const processed = path.join(dir, "processed.wav");
    await makeStereoAudio(bgm, 10);

    const inputBgm = await volume(bgm);
    await exec(getFfmpegPath(), ["-y", "-i", bgm, "-af", buildFinalAudioFilterChain(), "-c:a", "pcm_s16le", processed]);
    const output = await volume(processed);

    expect(output - inputBgm).toBeLessThanOrEqual(0.2);
    expect(output - inputBgm).toBeGreaterThan(-0.5);
    expect(buildFinalAudioFilterChain()).not.toContain("alimiter");
  });
  it("keeps the matching legacy limiter for persisted v8-v10 server tasks", () => {
    expect(buildFinalAudioFilterChain(8)).toContain("alimiter=limit=0.95,");
    expect(buildFinalAudioFilterChain(8)).not.toContain("level=false");
    expect(buildFinalAudioFilterChain(10)).toContain("alimiter=limit=0.95:level=false");
    expect(buildFinalAudioFilterChain(11)).not.toContain("alimiter");
  });
  it("keeps an existing output intact", async () => {
    const source = path.join(dir, "source.mp4"); await makeVideo(source);
    const c = config(asset(source)); const out = combination(c);
    await fs.mkdir(path.dirname(out.targetVideoPath), { recursive: true });
    await fs.writeFile(out.targetVideoPath, "original-content");
    await expect(exportVideo(c, out).promise).rejects.toThrow("不会覆盖");
    expect(await fs.readFile(out.targetVideoPath, "utf8")).toBe("original-content");
  });
  it("allows only one concurrent writer for a target", async () => {
    const source = path.join(dir, "source.mp4"); await makeVideo(source);
    const c = config(asset(source)); const out = combination(c);
    const results = await Promise.allSettled([exportVideo(c, out).promise, exportVideo(c, out).promise]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect((await probeAsset(asset(out.targetVideoPath))).videoDurationSeconds).toBeCloseTo(1, 1);
    expect((await fs.readdir(path.dirname(out.targetVideoPath))).filter((p) => p.includes("partial"))).toHaveLength(0);
  });
  it("cancels before preparation without creating an output", async () => {
    const source = path.join(dir, "source.mp4"); await makeVideo(source);
    const c = config(asset(source)); const out = combination(c); const handle = exportVideo(c, out); handle.cancel();
    await expect(handle.promise).rejects.toThrow("任务已停止");
    await expect(fs.stat(out.targetVideoPath)).rejects.toMatchObject({ code: "ENOENT" });
  });
  it("aborts a stalled cloud download and removes the partial cache", async () => {
    let received!: () => void; const started = new Promise<void>((r) => { received = r; });
    const server = http.createServer((_request, response) => { response.writeHead(200); response.write("prefix"); received(); });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const address = server.address() as { port: number };
      const c = config(asset(`http://127.0.0.1:${address.port}/cloud.mp4`)); const handle = exportVideo(c, combination(c));
      const result = expect(handle.promise).rejects.toThrow("任务已停止");
      await started; handle.cancel(); await result;
      expect(await fs.readdir(path.join(dir, ".cloud-cache"))).toEqual([]);
    } finally { server.closeAllConnections(); await new Promise<void>((r) => server.close(() => r())); }
  });
  it("uses display dimensions for rotated portrait footage", async () => {
    const source = path.join(dir, "landscape.mp4"), rotated = path.join(dir, "portrait.mp4"); await makeVideo(source);
    await exec(getFfmpegPath(), ["-y", "-display_rotation:v:0", "90", "-i", source, "-c", "copy", rotated]);
    const info = await probeAsset(asset(rotated)); expect([info.width, info.height]).toEqual([90, 160]);
    const output = await probeAsset(asset(await exportConfig(config(info))));
    expect([output.width, output.height]).toEqual([90, 160]);
  });
});
