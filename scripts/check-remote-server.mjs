import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const require = createRequire(import.meta.url);
const { ffmpegPath, ffprobePath } = require("ffmpeg-ffprobe-static");

if (!ffmpegPath || !ffprobePath) {
  throw new Error("未找到内置 FFmpeg/FFprobe，无法执行发布前混剪检查");
}

const runLocalWorkflow = process.argv.includes("--local") || process.argv.includes("--e2e");
const runRemoteWorkflow = process.argv.includes("--e2e");

if (runLocalWorkflow) {
  await runLocalMixWorkflowSmokeTest();
}

if (runRemoteWorkflow || !runLocalWorkflow) {
  const { serverUrl, token } = await readRemoteSettings();
  const health = await requestJson(`${serverUrl}/health`);
  if (!health.ok || !health.workspaceRoot) {
    throw new Error("服务器健康检查未通过");
  }
  if (Number(health.audioPipelineVersion ?? 0) < 11) {
    throw new Error("服务器混剪引擎版本过旧，无法保证完整音轨和音画同步");
  }
  if (Number(health.combinationPipelineVersion ?? 0) < 5) {
    throw new Error("服务器组合引擎版本过旧，无法验证新版均衡组合");
  }

  const authorization = await requestJson(`${serverUrl}/api/auth/check`, { "x-mix-token": token });
  if (!authorization.ok) {
    throw new Error("服务器 Token 认证未通过");
  }

  console.log(`服务器发布前检查通过：${serverUrl}`);

  if (runRemoteWorkflow) {
    await runRemoteMixSmokeTest({ serverUrl, token });
  }
}

async function readRemoteSettings() {
  const settingsPaths = [
    process.env.MIX_SERVER_SETTINGS_FILE,
    path.join(os.homedir(), "Library", "Application Support", "batch-mix-cut", "remote-mix-server.json"),
    path.join(os.homedir(), "Library", "Application Support", "Electron", "remote-mix-server.json")
  ].filter(Boolean);
  const settingsPath = await findSettings(settingsPaths);
  if (!settingsPath) {
    throw new Error("未找到服务器连接配置，无法执行发布前服务器检查");
  }

  const settings = JSON.parse(await fs.readFile(settingsPath, "utf8"));
  const serverUrl = String(settings.serverUrl ?? "").trim().replace(/\/+$/, "");
  const token = String(settings.token ?? "").trim();
  if (!serverUrl || !token) {
    throw new Error("服务器地址或 Token 缺失，无法执行发布前服务器检查");
  }
  return { serverUrl, token };
}

async function findSettings(paths) {
  for (const candidate of paths) {
    try {
      await fs.access(candidate);
      return candidate;
    } catch {
      // Try the next configured location.
    }
  }
  return undefined;
}

async function requestJson(url, headers = {}) {
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(8_000) });
  if (!response.ok) {
    throw new Error(`服务器请求失败：HTTP ${response.status}`);
  }
  return response.json();
}

async function runRemoteMixSmokeTest({ serverUrl, token }) {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "yibo-release-remote-mix-"));
  try {
    const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    const { RemoteMixClient } = await import(pathToFileURL(path.join(projectRoot, "dist-electron/electron/services/remoteMixClient.js")).href);
    // 同时提交 3 个独立任务：验证两个服务器并发位和一个排队位都能稳定完成并回传。
    const taskCount = 3;
    const fixtures = await Promise.all(
      Array.from({ length: taskCount }, (_, index) => createWorkflowFixture(path.join(tempDir, `task-${index + 1}`), "remote"))
    );
    const clients = await Promise.all(
      fixtures.map(async (_, index) => {
        const appDataDir = path.join(tempDir, `app-data-${index + 1}`);
        await fs.mkdir(appDataDir, { recursive: true });
        await fs.writeFile(path.join(appDataDir, "remote-mix-server.json"), JSON.stringify({ serverUrl, token }));
        return new RemoteMixClient(() => appDataDir);
      })
    );
    const completions = clients.map((client, index) => waitForTerminalSnapshot(client, `服务器完整混剪测试 ${index + 1}`, 240_000));
    await Promise.all(clients.map((client, index) => client.start(fixtures[index].config)));
    const snapshots = await Promise.all(completions);
    for (const [index, fixture] of fixtures.entries()) {
      assertCompletedSnapshot(snapshots[index], `服务器完整混剪测试 ${index + 1}`, fixture.expectedCount);
      const files = await assertWorkflowOutputs(
        fixture.config.outputDir,
        fixture.expectedCount,
        `服务器回传成片 ${index + 1}`,
        fixture.expectedDurations,
        fixture.expectedBgmTimestamps
      );
      assertCartesianCombinationCoverage(files, `服务器回传成片 ${index + 1}`);
    }
    console.log("服务器完整混剪测试通过：3 个并发/排队任务共 24 条已混剪、回传，音画时长和 BGM 校验通过，已标出预设的停帧。");
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
}

async function runLocalMixWorkflowSmokeTest() {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "yibo-release-local-mix-"));
  try {
    const fixture = await createWorkflowFixture(tempDir, "local");
    const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    const { JobManager } = await import(pathToFileURL(path.join(projectRoot, "dist-electron/electron/services/jobManager.js")).href);
    const manager = new JobManager();
    const completion = waitForTerminalSnapshot(manager, "本地完整混剪测试", 180_000);
    await manager.start(fixture.config);
    const snapshot = await completion;
    assertCompletedSnapshot(snapshot, "本地完整混剪测试", fixture.expectedCount);
    const files = await assertWorkflowOutputs(
      fixture.config.outputDir,
      fixture.expectedCount,
      "本地成片",
      fixture.expectedDurations,
      fixture.expectedBgmTimestamps
    );
    assertCartesianCombinationCoverage(files, "本地成片");
    console.log("本地完整混剪测试通过：8 个均匀排列组合、长短音轨对齐、停帧检出、BGM 轮换及音量均已校验");
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
}

async function createWorkflowFixture(rootDir, mode) {
  const sourcesDir = path.join(rootDir, "sources");
  const outputDir = path.join(rootDir, "outputs");
  await fs.mkdir(sourcesDir, { recursive: true });

  const a1 = path.join(sourcesDir, "A-01.mp4");
  const a2 = path.join(sourcesDir, "A-02.mp4");
  const b1 = path.join(sourcesDir, "B-01.mp4");
  const b2 = path.join(sourcesDir, "B-02.mp4");
  const c1 = path.join(sourcesDir, "C-01.mp4");
  const c2 = path.join(sourcesDir, "C-02.mp4");
  const bgm1 = path.join(sourcesDir, "BGM-01.m4a");
  const bgm2 = path.join(sourcesDir, "BGM-02.m4a");
  await Promise.all([
    createTestVideo(a1, { size: "320x568", rate: 30, duration: 0.8, audioDuration: 1.5, frequency: 430, audioVolume: 6 }),
    createTestVideo(a2, { size: "568x320", rate: 24, duration: 0.7, audioDuration: 0.25, frequency: 510, audioVolume: 6 }),
    createTestVideo(b1, { size: "240x320", rate: 25, duration: 0.7, frequency: 620, audioVolume: 6 }),
    createTestVideo(b2, { size: "320x240", rate: 60, duration: 0.8, frequency: 710, audioVolume: 6 }),
    createTestVideo(c1, { size: "320x568", rate: 30, duration: 0.6, frequency: 820, audioVolume: 6 }),
    createTestVideo(c2, { size: "568x320", rate: 24, duration: 0.6, frequency: 910, audioVolume: 6 }),
    createTestAudio(bgm1, 800),
    createTestAudio(bgm2, 920)
  ]);

  const assets = {
    a1: videoAsset(a1, "A-01.mp4", 320, 568, 0.8, 1.5),
    a2: videoAsset(a2, "A-02.mp4", 568, 320, 0.7, 0.25),
    b1: videoAsset(b1, "B-01.mp4", 240, 320, 0.7),
    b2: videoAsset(b2, "B-02.mp4", 320, 240, 0.8),
    c1: videoAsset(c1, "C-01.mp4", 320, 568, 0.6),
    c2: videoAsset(c2, "C-02.mp4", 568, 320, 0.6),
    bgm1: audioAsset(bgm1, "BGM-01.m4a"),
    bgm2: audioAsset(bgm2, "BGM-02.m4a")
  };
  const config = {
    projectDir: rootDir,
    outputDir,
    combinationAlgorithmVersion: 5,
    qualityCheck: true,
    slots: [
      { name: "A", sortOrder: 0, assets: [assets.a1, assets.a2] },
      { name: "B", sortOrder: 1, assets: [assets.b1, assets.b2] },
      { name: "C", sortOrder: 2, assets: [assets.c1, assets.c2] }
    ],
    bgmAssets: [assets.bgm1, assets.bgm2],
    bgmRange: { startSlotName: "B", endSlotName: "B", fadeInSeconds: 0.1, fadeOutSeconds: 0.2 },
    bgmTracks: [
      {
        id: "bgm_smoke",
        name: "BGM 测试轨",
        sortOrder: 0,
        assets: [assets.bgm1, assets.bgm2],
        range: { startSlotName: "B", endSlotName: "B", fadeInSeconds: 0.1, fadeOutSeconds: 0.2 }
      }
    ],
    maxCombinations: 8,
    outputNamePattern: "",
    exportMode: "video",
    // 保留强原声，验证背景音乐不会只存在于音轨里却被人声完全盖住。
    sourceVolume: 1,
    bgmVolume: 1,
    videoProfile: { codec: "h264", audioCodec: "aac", preset: "ultrafast", crf: 30, canvasMode: "original" },
    exportTarget: mode === "remote" ? "server" : "local",
    draftSlots: []
  };

  const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const { createCombinations } = await import(pathToFileURL(path.join(projectRoot, "dist-electron/electron/services/combinator.js")).href);
  const combinations = createCombinations(
    config.slots,
    config.bgmAssets,
    config.outputDir,
    config.maxCombinations,
    config.outputNamePattern,
    config.bgmTracks,
    config.combinationAlgorithmVersion
  );
  if (combinations.length !== 8) {
    throw new Error(`组合测试失败：预期 8 条，实际 ${combinations.length} 条`);
  }
  const bgmNames = combinations.map((combination) => combination.bgmTracks?.[0]?.asset.name);
  const pairs = combinations.map((combination, index) => combination.slotAssets.A.name + "/" + bgmNames[index]);
  if (new Set(pairs).size !== 4 || pairs.some(pair => pairs.filter(item => item === pair).length !== 2)) {
    throw new Error(`BGM 轮换测试失败：${bgmNames.join(",")}`);
  }
  const expectedDurations = new Map(
    combinations.map((combination) => [
      path.basename(combination.targetVideoPath),
      config.slots.reduce((total, slot) => {
        const asset = combination.slotAssets[slot.name];
        return total + Math.max(
          Number(asset?.durationSeconds ?? 0),
          Number(asset?.videoDurationSeconds ?? 0),
          Number(asset?.audioDurationSeconds ?? 0)
        );
      }, 0)
    ])
  );
  const expectedBgmTimestamps = new Map(
    combinations.map((combination) => {
      const opening = combination.slotAssets.A;
      const openingDuration = Math.max(
        Number(opening?.durationSeconds ?? 0),
        Number(opening?.videoDurationSeconds ?? 0),
        Number(opening?.audioDurationSeconds ?? 0)
      );
      return [path.basename(combination.targetVideoPath), {
        time: openingDuration + 0.2, frequency: combination.bgmTracks[0].asset.name === "BGM-01.m4a" ? 800 : 920
      }];
    })
  );
  return { config, expectedCount: 8, expectedDurations, expectedBgmTimestamps };
}

function videoAsset(filePath, name, width, height, durationSeconds, audioDurationSeconds = durationSeconds) {
  return {
    id: `smoke-${name}`,
    path: filePath,
    name,
    kind: "video",
    hasAudio: true,
    width,
    height,
    durationSeconds,
    videoDurationSeconds: durationSeconds,
    audioDurationSeconds
  };
}

function audioAsset(filePath, name) {
  return { id: `smoke-${name}`, path: filePath, name, kind: "audio", hasAudio: true, durationSeconds: 0.35 };
}

function waitForTerminalSnapshot(emitter, label, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      cleanup();
      reject(new Error(`${label}超时`));
    }, timeoutMs);
    const onUpdate = (snapshot) => {
      if (snapshot.status === "completed") {
        cleanup();
        resolve(snapshot);
      } else if (snapshot.status === "failed") {
        cleanup();
        reject(new Error(`${label}失败：${snapshot.message}`));
      }
    };
    const cleanup = () => {
      clearTimeout(timeout);
      emitter.off("update", onUpdate);
    };
    emitter.on("update", onUpdate);
  });
}

function assertCompletedSnapshot(snapshot, label, expectedCount) {
  if (snapshot.total !== expectedCount || snapshot.completed !== expectedCount || snapshot.failed !== 0) {
    throw new Error(`${label}结果不符合预期：总数 ${snapshot.total}，完成 ${snapshot.completed}，失败 ${snapshot.failed}`);
  }
  const stalled = snapshot.qualityReviews?.filter(row => row.issues.some(issue => issue.includes("停帧")));
  const expected = ["mix_0001", "mix_0003", "mix_0005", "mix_0007"];
  if (snapshot.qualityReviews?.length !== expected.length || stalled.map(row => row.combinationId).sort().join() !== expected.join()) {
    throw new Error(label + "：未准确检出长音轨补帧 " + JSON.stringify(snapshot.qualityReviews));
  }
}

async function assertWorkflowOutputs(outputDir, expectedCount, label, expectedDurations, expectedBgmTimestamps) {
  const videosDir = path.join(outputDir, "videos");
  const files = (await fs.readdir(videosDir)).filter((file) => file.toLowerCase().endsWith(".mp4")).sort();
  if (files.length !== expectedCount) {
    throw new Error(`${label}数量错误：预期 ${expectedCount}，实际 ${files.length}`);
  }
  await Promise.all(files.map(async (file, index) => {
    const filePath = path.join(videosDir, file);
    const stat = await fs.stat(filePath);
    if (stat.size < 1024) {
      throw new Error(`${label}文件过小：${file}`);
    }
    const streams = await probeStreams(filePath);
    const video = streams.find((stream) => stream.codec_type === "video");
    const audio = streams.find((stream) => stream.codec_type === "audio");
    if (video?.codec_name !== "h264" || audio?.codec_name !== "aac") {
      throw new Error(`${label}音视频流校验失败：${file}`);
    }
    const videoDuration = Number(video.duration);
    const audioDuration = Number(audio.duration);
    const expectedDuration = expectedDurations.get(file);
    if (!Number.isFinite(videoDuration) || !Number.isFinite(audioDuration) || !Number.isFinite(expectedDuration)) {
      throw new Error(`${label}无法读取音画时长：${file}`);
    }
    if (Math.abs(videoDuration - expectedDuration) > 0.15) {
      throw new Error(`${label}存在卡帧或段落时长错误：${file}（视频 ${videoDuration.toFixed(3)} 秒，预期 ${expectedDuration.toFixed(3)} 秒）`);
    }
    if (Math.abs(videoDuration - audioDuration) > 0.15) {
      throw new Error(`${label}音画不同步：${file}（视频 ${videoDuration.toFixed(3)} 秒，音频 ${audioDuration.toFixed(3)} 秒）`);
    }
    await assertVisibleVideoFrame(filePath, label, file);
    await assertAudibleAudio(filePath, label, file);
    await assertAudibleAudioAtTimestamp(filePath, 1, label, file);
    await assertBgmToneAtTimestamp(
      filePath,
      expectedBgmTimestamps.get(file).time,
      expectedBgmTimestamps.get(file).frequency,
      label,
      file
    );
  }));
  return files;
}

function assertCartesianCombinationCoverage(files, label) {
  const actual = files.map((file) => file.replace(/\.mp4$/i, "").split("__").slice(1).join("|"));
  const expected = [
    "A-01|B-01|C-01",
    "A-02|B-01|C-01",
    "A-01|B-02|C-01",
    "A-02|B-02|C-01",
    "A-01|B-01|C-02",
    "A-02|B-01|C-02",
    "A-01|B-02|C-02",
    "A-02|B-02|C-02"
  ];
  const actualUnique = [...new Set(actual)].sort();
  const expectedUnique = [...new Set(expected)].sort();
  if (actualUnique.join(",") !== expectedUnique.join(",")) {
    throw new Error(`${label}排列组合覆盖错误：预期 ${expectedUnique.join("、")}，实际 ${actualUnique.join("、")}`);
  }
}

async function probeStreams(filePath) {
  const { stdout } = await collectProcessOutput(ffprobePath, ["-v", "error", "-print_format", "json", "-show_streams", filePath]);
  return JSON.parse(stdout).streams ?? [];
}

async function assertVisibleVideoFrame(filePath, label, fileName) {
  const { stderr } = await collectProcessOutput(ffmpegPath, [
    "-hide_banner",
    "-loglevel",
    "info",
    "-ss",
    "0.2",
    "-i",
    filePath,
    "-frames:v",
    "1",
    "-vf",
    "signalstats,metadata=mode=print",
    "-f",
    "null",
    "-"
  ]);
  const match = stderr.match(/lavfi\.signalstats\.YAVG=([\d.]+)/);
  if (!match || Number(match[1]) <= 20) {
    throw new Error(`${label}画面疑似黑屏：${fileName}`);
  }
}

async function assertAudibleAudio(filePath, label, fileName) {
  const { stderr } = await collectProcessOutput(ffmpegPath, [
    "-hide_banner",
    "-nostats",
    "-i",
    filePath,
    "-vn",
    "-sn",
    "-dn",
    "-af",
    "volumedetect",
    "-f",
    "null",
    "-"
  ]);
  const match = stderr.match(/mean_volume:\s*(-?\d+(?:\.\d+)?)\s*dB/i);
  if (!match || Number(match[1]) <= -75) {
    throw new Error(`${label}音频疑似静音：${fileName}`);
  }
}

async function assertAudibleAudioAtTimestamp(filePath, timestampSeconds, label, fileName) {
  const { stderr } = await collectProcessOutput(ffmpegPath, [
    "-hide_banner",
    "-nostats",
    "-i",
    filePath,
    "-ss",
    String(timestampSeconds),
    "-t",
    "0.2",
    "-vn",
    "-sn",
    "-dn",
    "-af",
    "volumedetect",
    "-f",
    "null",
    "-"
  ]);
  const match = stderr.match(/mean_volume:\s*(-?\d+(?:\.\d+)?)\s*dB/i);
  if (!match || Number(match[1]) <= -75) {
    throw new Error(`${label}背景音乐未混入：${fileName}`);
  }
}

async function assertBgmToneAtTimestamp(filePath, timestampSeconds, frequency, label, fileName) {
  const { stderr } = await collectProcessOutput(ffmpegPath, [
    "-hide_banner",
    "-nostats",
    "-ss",
    String(timestampSeconds),
    "-t",
    "0.2",
    "-i",
    filePath,
    "-vn",
    "-sn",
    "-dn",
    "-af",
    `bandpass=f=${frequency}:w=120,volumedetect`,
    "-f",
    "null",
    "-"
  ]);
  const match = stderr.match(/mean_volume:\s*(-?\d+(?:\.\d+)?)\s*dB/i);
  const meanDb = match ? Number(match[1]) : Number.NEGATIVE_INFINITY;
  // 测试素材的原声频率与 BGM 频率相隔至少 90 Hz。没有 BGM 时，该频段低于
  // -35 dB；混入并保留背景音量后约为 -23 dB。留出编码误差后以 -30 dB 为下限。
  if (meanDb <= -30) {
    throw new Error(`${label}背景音乐音量不足：${fileName}（${meanDb.toFixed(1)} dB）`);
  }
}

async function createTestVideo(targetPath, { size, rate, duration, audioDuration = duration, frequency, audioVolume = 1 }) {
  await runProcess(ffmpegPath, [
      "-hide_banner",
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i", `testsrc2=size=${size}:rate=${rate}:duration=${duration}`,
      "-f",
      "lavfi",
      "-i", `sine=frequency=${frequency}:sample_rate=48000:duration=${audioDuration},volume=${audioVolume}`,
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "aac",
      "-y",
      targetPath
    ]);
}

async function createTestAudio(targetPath, frequency) {
  await runProcess(ffmpegPath, [
    "-hide_banner",
    "-loglevel",
    "error",
    "-f",
    "lavfi",
    "-i", `sine=frequency=${frequency}:sample_rate=48000:duration=0.35`,
    "-c:a",
    "aac",
    "-y",
    targetPath
  ]);
}

function runProcess(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args);
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => {
      code === 0 ? resolve() : reject(new Error(stderr.trim() || `${path.basename(command)} 退出码 ${code}`));
    });
  });
}

function collectProcessOutput(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args);
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => {
      code === 0 ? resolve({ stdout, stderr }) : reject(new Error(stderr.trim() || `${path.basename(command)} 退出码 ${code}`));
    });
  });
}
