import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

const projectRoot = process.cwd();
const serverEntry = process.argv[2] || path.join(projectRoot, "dist-electron/electron/server/mixServer.js");
const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "yibo-server-isolation-"));
const token = `e2e-${randomUUID()}`;
const port = 18787;
let server;

try {
  const projectA = await createProject("project-a");
  const projectB = await createProject("project-b");
  server = spawn(process.execPath, [serverEntry, "--", "--host", "127.0.0.1", "--port", String(port), "--workspace", workspace], {
    env: {
      ...process.env,
      MIX_SERVER_TOKEN: token,
      MIX_SERVER_MAX_CONCURRENT_JOBS: "2",
      MIX_FFMPEG_THREADS: "1",
      MIX_SERVER_PROJECT_RETENTION_HOURS: "0"
    },
    stdio: ["ignore", "pipe", "pipe"]
  });
  let serverLog = "";
  server.stdout.on("data", (chunk) => { serverLog += chunk.toString(); });
  server.stderr.on("data", (chunk) => { serverLog += chunk.toString(); });
  await waitForServer();

  const jobA1 = await startJob(makeConfig(projectA, "outputs-a1", "A1"));
  const jobA2 = await startJob(makeConfig(projectA, "outputs-a2", "A2"));
  const jobB = await startJob(makeConfig(projectB, "outputs-b", "B"));

  const [snapshotA1, snapshotA2, snapshotB, health] = await Promise.all([
    readJob(jobA1.jobId),
    readJob(jobA2.jobId),
    readJob(jobB.jobId),
    fetch(`http://127.0.0.1:${port}/health`).then(assertJson)
  ]);
  assert(snapshotA1.status === "running", `项目 A 第一个任务应占用槽位，实际 ${snapshotA1.status}`);
  assert(snapshotA2.status === "queued", `同项目 A 第二个任务必须排队，实际 ${snapshotA2.status}`);
  assert(snapshotB.status === "running", `不同项目 B 应占用第二个槽位，实际 ${snapshotB.status}`);
  assert(health.activeJobs === 2 && health.queuedJobs === 1, `应为 2 个运行、1 个排队，实际 ${health.activeJobs}/${health.queuedJobs}`);
  assert(snapshotA2.message.includes("排队第 1/1 位"), `排队位置不正确：${snapshotA2.message}`);

  await Promise.all([jobA1, jobB].map(job => api(`/api/jobs/${job.jobId}/pause`, { method: "POST" })));
  await waitFor(async () => {
    const states = await Promise.all([jobA1, jobB].map(job => readJob(job.jobId)));
    return states.every(snapshot => snapshot.status === "paused");
  }, 10_000, "当前成片完成后未进入暂停状态");
  const paused = await fetch(`http://127.0.0.1:${port}/health`).then(assertJson);
  assert(paused.activeJobs === 0 && paused.queuedJobs === 1, "暂停后应释放并发位并保留同项目排队任务");
  assert((await readJob(jobA2.jobId)).status === "queued", "暂停期间同项目第二个任务不能抢占输出目录");

  await Promise.all([jobA1.jobId, jobA2.jobId, jobB.jobId].map((jobId) => api(`/api/jobs/${jobId}/stop`, { method: "POST" })));
  await waitFor(async () => {
    const snapshots = await Promise.all([jobA1.jobId, jobA2.jobId, jobB.jobId].map(readJob));
    return snapshots.every((snapshot) => ["idle", "completed", "failed"].includes(snapshot.status));
  }, 10_000, "临时验收任务停止超时");
  console.log("服务器项目隔离验收通过：两个不同项目并发，暂停释放并发位，同项目重复任务保持排队。");
} finally {
  if (server?.exitCode === null) {
    server.kill("SIGTERM");
    await waitForExit(server);
  }
  await fs.rm(workspace, { recursive: true, force: true });
}

async function createProject(name) {
  const root = path.join(workspace, "projects", name);
  const sourceDir = path.join(root, "segments");
  await fs.mkdir(sourceDir, { recursive: true });
  const source = path.join(sourceDir, "source.mp4");
  await run("ffmpeg", [
    "-y", "-f", "lavfi", "-i", "testsrc2=size=320x568:rate=30:duration=2",
    "-f", "lavfi", "-i", "sine=frequency=660:sample_rate=44100:duration=2",
    "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", "-shortest", source
  ]);
  const assets = [];
  for (let index = 1; index <= 8; index += 1) {
    const target = path.join(sourceDir, `source-${index}.mp4`);
    await fs.link(source, target);
    assets.push({ id: `${name}-${index}`, path: target, name: path.basename(target), kind: "video", durationSeconds: 2, width: 320, height: 568, hasAudio: true });
  }
  return { root, assets };
}

function makeConfig(project, outputFolder, title) {
  return {
    projectDir: project.root,
    outputDir: path.join(project.root, outputFolder),
    workflowTitle: `隔离验收-${title}`,
    slots: [{ name: "开头", assets: project.assets, sortOrder: 0 }],
    bgmAssets: [],
    bgmRange: { fadeInSeconds: 0, fadeOutSeconds: 0 },
    bgmTracks: [],
    maxCombinations: 8,
    outputNamePattern: `${title}_{index}`,
    exportMode: "video",
    sourceVolume: 1,
    bgmVolume: 0,
    videoProfile: { codec: "h264", audioCodec: "aac", preset: "slow", crf: 23, canvasMode: "original" },
    exportTarget: "local",
    draftSlots: []
  };
}

async function startJob(config) {
  return api("/api/jobs", { method: "POST", body: JSON.stringify({ config }) });
}

async function readJob(jobId) {
  const result = await api(`/api/jobs/${jobId}`);
  return result.snapshot;
}

async function api(endpoint, init = {}) {
  return fetch(`http://127.0.0.1:${port}${endpoint}`, {
    ...init,
    headers: { "content-type": "application/json", "x-mix-token": token, ...(init.headers || {}) }
  }).then(assertJson);
}

async function assertJson(response) {
  const body = await response.json();
  if (!response.ok) throw new Error(body.error || `HTTP ${response.status}`);
  return body;
}

async function waitForServer() {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      const health = await fetch(`http://127.0.0.1:${port}/health`).then(assertJson);
      if (health.ok) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("临时验收服务器启动超时");
}

async function waitFor(check, timeoutMs, errorMessage) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(errorMessage);
}

function waitForExit(child) {
  if (child.exitCode !== null) return Promise.resolve();
  return new Promise((resolve) => child.once("exit", resolve));
}

function run(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
    child.on("error", reject);
    child.on("close", (code) => code === 0 ? resolve() : reject(new Error(stderr || `${command} 退出码 ${code}`)));
  });
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}
