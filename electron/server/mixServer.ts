import { createReadStream, createWriteStream } from "node:fs";
import fs from "node:fs/promises";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { scanProject } from "../services/projectScanner.js";
import { JobManager } from "../services/jobManager.js";
import { CURRENT_COMBINATION_ALGORITHM_VERSION } from "../services/combinator.js";
import { YunguanjiaClient } from "../services/yunguanjiaClient.js";
import { resolveWorkflowTitle } from "../services/workflowTitle.js";
import { DASHBOARD_CSS, DASHBOARD_HTML, DASHBOARD_JS } from "./dashboardPage.js";
import { FeishuNotifier } from "./feishuNotifier.js";
import { ServerJobStore, type PersistedServerJob } from "./serverJobStore.js";
import { WorkflowStore } from "./workflowStore.js";
import { WindowsUpdateCache } from "./windowsUpdateCache.js";
import type {
  BatchJobSnapshot,
  CloudLocalUploadJob,
  CloudLocalUploadVideo,
  CloudSettings,
  MixProjectConfig,
  WorkflowCreateInput,
  WorkflowPatchInput,
  WorkflowRecord,
  WorkflowStatus
} from "../../src/shared/types.js";

interface ServerJob {
  id: string;
  manager: JobManager;
  snapshot: BatchJobSnapshot;
  config: MixProjectConfig;
  projectKey: string;
  resumeExistingOutputs: boolean;
  restorePaused: boolean;
  restoredTerminal: boolean;
  createdAt: string;
  started: boolean;
  workflowId: string;
  desktopTracked: boolean;
}

const host = readArg("--host", process.env.MIX_SERVER_HOST ?? "0.0.0.0");
const port = Number(readArg("--port", process.env.MIX_SERVER_PORT ?? "8787"));
const workspaceRoot = path.resolve(readArg("--workspace", process.env.MIX_SERVER_WORKSPACE ?? path.join(process.cwd(), "mix-server-workspace")));
const allowAnyPath = process.env.MIX_SERVER_ALLOW_ANY_PATH === "1";
const maxUploadBytes = Number(process.env.MIX_SERVER_MAX_UPLOAD_MB ?? "20480") * 1024 * 1024;
const maxConcurrentJobs = Math.max(1, Number(process.env.MIX_SERVER_MAX_CONCURRENT_JOBS ?? "2") || 2);
const minFreeBytes = Math.max(1, Number(process.env.MIX_SERVER_MIN_FREE_GB ?? "30") || 30) * 1024 * 1024 * 1024;
const projectRetentionHours = readNonNegativeNumber(process.env.MIX_SERVER_PROJECT_RETENTION_HOURS, 24);
const pausedJobRetentionHours = readNonNegativeNumber(process.env.MIX_SERVER_PAUSED_JOB_RETENTION_HOURS, 24);
const projectCleanupIntervalMs = 60 * 60 * 1000;
const accessToken = process.env.MIX_SERVER_TOKEN || randomBytes(24).toString("hex");
const audioPipelineVersion = 11;
const combinationPipelineVersion = CURRENT_COMBINATION_ALGORITHM_VERSION;
const videoPipelineVersion = 3;
const jobRecoveryVersion = 3;
const jobs = new Map<string, ServerJob>();
const workflowStore = new WorkflowStore(workspaceRoot);
const jobStore = new ServerJobStore(workspaceRoot);
const windowsUpdateCache = new WindowsUpdateCache(
  path.join(workspaceRoot, "updates", "windows"),
  process.env.MIX_SERVER_UPDATE_SOURCE_URL
);
const feishuNotifier = new FeishuNotifier({
  webhook: process.env.FEISHU_BOT_WEBHOOK,
  secret: process.env.FEISHU_BOT_SECRET,
  appId: process.env.FEISHU_APP_ID,
  appSecret: process.env.FEISHU_APP_SECRET,
  chatId: process.env.FEISHU_CHAT_ID,
  dashboardUrl: process.env.MIX_DASHBOARD_URL
});
let dispatchingJobs = false;

async function main(): Promise<void> {
  await fs.mkdir(path.join(workspaceRoot, "uploads"), { recursive: true });
  await fs.mkdir(path.join(workspaceRoot, "projects"), { recursive: true });
  const persistedJobs = await loadPersistedServerJobs();
  const expiredPausedJobs = await expirePersistedPausedJobs(persistedJobs);
  const resumableWorkflowIds = persistedJobs
    .filter((record) => ["queued", "running", "paused"].includes(record.snapshot.status))
    .map((record) => record.workflowId);
  await workflowStore.initialize(new Set(resumableWorkflowIds));
  for (const record of expiredPausedJobs) {
    const message = describeExpiredPausedJob();
    workflowStore.update(record.workflowId, {
      stage: "stopped",
      status: "stopped",
      progress: {
        current: record.snapshot.completed + record.snapshot.failed,
        total: record.snapshot.total || record.config.maxCombinations,
        unit: "videos",
        message
      },
      succeededVideos: record.snapshot.completed,
      failedVideos: record.snapshot.failed,
      finishedAt: record.snapshot.finishedAt
    });
  }
  workflowStore.on("terminal", (record) => {
    if (!shouldNotifyWorkflow(record)) {
      workflowStore.setNotification(record.id, "disabled");
      return;
    }
    void feishuNotifier.notify(record).then((result) => {
      workflowStore.setNotification(record.id, result.status, result.error);
    });
  });
  for (const interrupted of workflowStore.list("interrupted", 500)) {
    if (interrupted.notificationStatus === "pending" && shouldNotifyWorkflow(interrupted)) {
      void feishuNotifier.notify(interrupted).then((result) => {
        workflowStore.setNotification(interrupted.id, result.status, result.error);
      });
    }
  }
  await restoreServerJobs(persistedJobs);
  await cleanupExpiredServerProjects();
  const cleanupTimer = setInterval(() => {
    void expirePausedServerJobs().then(() => cleanupExpiredServerProjects());
  }, projectCleanupIntervalMs);
  cleanupTimer.unref();
  const updateWarmup = () => {
    void windowsUpdateCache.warm()
      .then((filePath) => console.log(`Windows 更新缓存已就绪：${path.basename(filePath)}`))
      .catch((error) => console.warn(`Windows 更新缓存暂未就绪：${error instanceof Error ? error.message : String(error)}`));
  };
  const initialUpdateWarmupTimer = setTimeout(updateWarmup, 30_000);
  initialUpdateWarmupTimer.unref();
  const updateWarmupTimer = setInterval(updateWarmup, 10 * 60 * 1000);
  updateWarmupTimer.unref();

  const server = http.createServer((request, response) => {
    void handleRequest(request, response).catch((error) => {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`服务器请求失败：${request.method ?? "UNKNOWN"} ${request.url ?? "/"}\n${error instanceof Error ? error.stack ?? message : message}`);
      if (!response.headersSent && !response.writableEnded) {
        sendJson(response, 500, { ok: false, error: message });
      } else {
        response.destroy(error instanceof Error ? error : undefined);
      }
    });
  });

  const shutdown = async (signal: string) => {
    console.warn(`收到 ${signal}，正在保存服务器任务队列`);
    await Promise.allSettled([jobStore.flush(), workflowStore.flush()]);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2_000).unref();
  };
  process.once("SIGTERM", () => { void shutdown("SIGTERM"); });
  process.once("SIGINT", () => { void shutdown("SIGINT"); });

  server.listen(port, host, () => {
    console.log(`医博生物混剪服务器已启动：http://${host}:${port}`);
    console.log(`工作目录：${workspaceRoot}`);
    console.log(`访问 Token：${accessToken}`);
    console.log(`进度看板：http://${host}:${port}/dashboard`);
    console.log(`飞书提醒：${feishuNotifier.isEnabled() ? "已启用" : "未配置"}`);
  });
}

async function handleRequest(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const url = new URL(request.url ?? "/", "http://localhost");
  setCors(response);

  if (request.method === "OPTIONS") {
    response.writeHead(204);
    response.end();
    return;
  }

  if (request.method === "GET" && url.pathname === "/dashboard") {
    sendText(response, 200, DASHBOARD_HTML, "text/html; charset=utf-8");
    return;
  }

  if (request.method === "GET" && url.pathname === "/dashboard/styles.css") {
    sendText(response, 200, DASHBOARD_CSS, "text/css; charset=utf-8");
    return;
  }

  if (request.method === "GET" && url.pathname === "/dashboard/app.js") {
    sendText(response, 200, DASHBOARD_JS, "text/javascript; charset=utf-8");
    return;
  }

  const windowsUpdateMatch = url.pathname.match(/^\/api\/updates\/windows\/([^/]+)$/);
  if (windowsUpdateMatch && (request.method === "GET" || request.method === "HEAD")) {
    const requestedName = decodeURIComponent(windowsUpdateMatch[1]);
    const filePath = await windowsUpdateCache.resolve(requestedName);
    await sendStaticFile(request, response, filePath);
    return;
  }

  if (url.pathname !== "/health" && !isAuthorized(request)) {
    sendJson(response, 401, { ok: false, error: "未授权，请在 x-mix-token 请求头传入服务器启动时显示的 Token" });
    return;
  }

  if (request.method === "GET" && url.pathname === "/health") {
    const storage = await readStorageStatus();
    sendJson(response, 200, {
      ok: true,
      service: "yibo-batch-mix-server",
      workspaceRoot,
      authRequired: true,
      audioPipelineVersion,
      combinationPipelineVersion,
      videoPipelineVersion,
      jobRecoveryVersion,
      jobs: jobs.size,
      activeJobs: countActiveJobs(),
      queuedJobs: countQueuedJobs(),
      maxConcurrentJobs,
      schedulingPolicy: "fifo-distinct-projects",
      projectRetentionHours,
      storage
    });
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/auth/check") {
    sendJson(response, 200, { ok: true });
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/workflows") {
    const body = await readJson<WorkflowCreateInput>(request);
    const record = workflowStore.create(body);
    sendJson(response, 201, { ok: true, record });
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/workflows") {
    const rawStatus = url.searchParams.get("status") || undefined;
    const status = isWorkflowStatus(rawStatus) ? rawStatus : undefined;
    const limit = Number(url.searchParams.get("limit") ?? "200");
    sendJson(response, 200, { ok: true, records: workflowStore.list(status, limit) });
    return;
  }

  const workflowMatch = url.pathname.match(/^\/api\/workflows\/([^/]+)$/);
  if (workflowMatch) {
    const workflowId = decodeURIComponent(workflowMatch[1]);
    if (request.method === "GET") {
      const record = workflowStore.get(workflowId);
      if (!record) {
        sendJson(response, 404, { ok: false, error: "看板任务不存在" });
        return;
      }
      sendJson(response, 200, { ok: true, record });
      return;
    }
    if (request.method === "PATCH") {
      const patch = await readJson<WorkflowPatchInput>(request);
      const record = workflowStore.update(workflowId, patch);
      if (!record) {
        sendJson(response, 404, { ok: false, error: "看板任务不存在" });
        return;
      }
      sendJson(response, 200, { ok: true, record });
      return;
    }
  }

  if (request.method === "POST" && url.pathname === "/api/projects/upload") {
    const name = safeSegment(url.searchParams.get("name") || "project");
    const uploadedZip = path.join(workspaceRoot, "uploads", `${Date.now()}-${name}.zip`);
    const projectDir = path.join(workspaceRoot, "projects", `${Date.now()}-${name}`);
    await saveRequestBodyToFile(request, uploadedZip);
    await fs.mkdir(projectDir, { recursive: true });
    await unzip(uploadedZip, projectDir);
    sendJson(response, 200, { ok: true, projectDir });
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/files/upload") {
    const relativePath = url.searchParams.get("path") ?? "";
    const targetPath = resolveWorkspaceRelativePath(relativePath);
    await saveRequestBodyToFile(request, targetPath);
    sendJson(response, 200, { ok: true, path: targetPath });
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/scan") {
    const body = await readJson<{ projectDir: string; templateDraftPath?: string }>(request);
    assertAllowedPath(body.projectDir);
    if (body.templateDraftPath) {
      assertAllowedPath(body.templateDraftPath);
    }
    const result = await scanProject(body.projectDir, body.templateDraftPath);
    sendJson(response, 200, { ok: true, result });
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/jobs/from-project") {
    const body = await readJson<{ projectDir: string; templateDraftPath?: string; overrides?: Partial<MixProjectConfig>; workflowId?: string }>(request);
    assertAllowedPath(body.projectDir);
    if (body.templateDraftPath) {
      assertAllowedPath(body.templateDraftPath);
    }
    const scan = await scanProject(body.projectDir, body.templateDraftPath);
    const config = {
      ...scan.config,
      ...(body.overrides ?? {})
    };
    await validateMixConfig(config);
    const job = await startJob(config, body.workflowId);
    sendJson(response, 200, { ok: true, jobId: job.id, snapshot: job.snapshot, warnings: scan.warnings });
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/jobs") {
    const body = await readJson<{ config: MixProjectConfig; workflowId?: string }>(request);
    await validateMixConfig(body.config);
    const job = await startJob(body.config, body.workflowId);
    sendJson(response, 200, { ok: true, jobId: job.id, snapshot: job.snapshot });
    return;
  }

  const jobMatch = url.pathname.match(/^\/api\/jobs\/([^/]+)(?:\/([^/]+))?(?:\/(.+))?$/);
  if (jobMatch) {
    const [, jobId, action, rest] = jobMatch;
    const job = jobs.get(jobId);
    if (!job) {
      sendJson(response, 404, { ok: false, error: "任务不存在" });
      return;
    }

    if (request.method === "GET" && !action) {
      sendJson(response, 200, { ok: true, jobId, snapshot: job.snapshot });
      return;
    }

    if (request.method === "POST" && action === "pause") {
      if (!job.started) {
        sendJson(response, 200, { ok: true, snapshot: job.snapshot });
        return;
      }
      job.snapshot = await job.manager.pause();
      if (job.snapshot.status === "paused") {
        await dispatchQueuedJobs();
      }
      sendJson(response, 200, { ok: true, snapshot: job.snapshot });
      return;
    }

    if (request.method === "POST" && action === "resume") {
      if (!job.started) {
        sendJson(response, 200, { ok: true, snapshot: job.snapshot });
        return;
      }
      const blockingJob = findActiveJobForProject(job.projectKey, job.id);
      if (blockingJob) {
        sendJson(response, 409, { ok: false, error: "同一项目已有任务正在混剪，请等待该任务完成后再继续" });
        return;
      }
      if (countActiveJobs() >= maxConcurrentJobs) {
        sendJson(response, 409, { ok: false, error: "服务器并发位已满，暂停任务尚未恢复；请等待其他任务完成后重试" });
        return;
      }
      job.snapshot = await job.manager.resume();
      sendJson(response, 200, { ok: true, snapshot: job.snapshot });
      return;
    }

    if (request.method === "POST" && action === "stop") {
      if (!job.started) {
        job.snapshot = {
          ...job.snapshot,
          status: "idle",
          message: "已从服务器等待队列移除",
          finishedAt: new Date().toISOString()
        };
        syncWorkflowFromJob(job, job.snapshot);
        queuePersistServerJob(job);
        await dispatchQueuedJobs();
        sendJson(response, 200, { ok: true, snapshot: job.snapshot });
        return;
      }
      job.snapshot = await job.manager.stop();
      sendJson(response, 200, { ok: true, snapshot: job.snapshot });
      return;
    }

    if (request.method === "POST" && action === "retry") {
      if (!job.started) {
        sendJson(response, 409, { ok: false, error: "服务器任务尚未开始，暂时不能重试" });
        return;
      }
      if (job.restoredTerminal && job.snapshot.status === "failed") {
        job.started = false;
        job.restoredTerminal = false;
        job.resumeExistingOutputs = true;
        job.snapshot = {
          ...job.snapshot,
          status: "queued",
          message: "失败任务已重新加入队列，将保留已有成片并重试缺失项",
          finishedAt: undefined
        };
        syncWorkflowFromJob(job, job.snapshot);
        queuePersistServerJob(job);
        await dispatchQueuedJobs();
        sendJson(response, 200, { ok: true, snapshot: job.snapshot });
        return;
      }
      job.snapshot = await job.manager.retryFailures();
      sendJson(response, 200, { ok: true, snapshot: job.snapshot });
      return;
    }

    if (request.method === "GET" && action === "outputs") {
      const videosDir = path.join(job.config.outputDir, "videos");
      if (!rest) {
        const files = await listOutputVideos(videosDir);
        sendJson(response, 200, { ok: true, files });
        return;
      }
      const filePath = path.join(videosDir, safeSegment(decodeURIComponent(rest)));
      assertAllowedPath(filePath);
      await sendFile(response, filePath);
      return;
    }

    if (request.method === "POST" && action === "cloud" && rest === "upload") {
      const body = await readJson<{ settings: CloudSettings; videos: CloudLocalUploadVideo[] }>(request);
      if (job.snapshot.status !== "completed") {
        sendJson(response, 409, { ok: false, error: "服务器混剪任务尚未完成，暂时不能上传成片" });
        return;
      }
      workflowStore.update(job.workflowId, {
        stage: "cloud_upload",
        status: "active",
        progress: { current: 0, total: body.videos.length, percent: 0, unit: "videos", message: "正在上传成片到云管家" },
        totalVideos: body.videos.length
      });
      const client = new YunguanjiaClient(() => path.join(workspaceRoot, ".cloud"));
      await client.saveSettings(body.settings);
      const uploadPlan = await resolveCloudUploadVideos(path.join(job.config.outputDir, "videos"), body.videos);
      const uploadedResult = await client.uploadLocalVideos(uploadPlan.videos);
      const result: CloudLocalUploadJob = {
        ...uploadedResult,
        uploaded: uploadedResult.uploaded.map((uploaded) => ({
          ...uploaded,
          localPath: uploadPlan.originalPathByResolvedPath.get(uploaded.localPath) ?? uploaded.localPath
        })),
        skipped: uploadPlan.skipped
      };
      if (!result.importJob) {
        workflowStore.update(job.workflowId, {
          stage: "attention",
          status: "attention",
          progress: {
            current: result.uploaded.length,
            total: body.videos.length,
            percent: body.videos.length ? Math.round((result.uploaded.length / body.videos.length) * 100) : 0,
            unit: "videos",
            message: result.submissionError ?? "成片已部分上传，但未能提交云管家导入"
          },
          error: result.submissionError ?? "成片已部分上传，但未能提交云管家导入"
        });
        sendJson(response, 200, { ok: true, result });
        return;
      }
      workflowStore.update(job.workflowId, {
        stage: "cloud_processing",
        status: "active",
        cloudRequestId: result.importJob.requestId,
        progress: {
          current: result.uploaded.length,
          total: body.videos.length,
          percent: body.videos.length ? Math.round((result.uploaded.length / body.videos.length) * 100) : 100,
          unit: "videos",
          message: "成片已上传，等待云管家处理"
        }
      });
      sendJson(response, 200, { ok: true, result });
      return;
    }
  }

  sendJson(response, 404, { ok: false, error: "接口不存在" });
}

async function startJob(config: MixProjectConfig, requestedWorkflowId?: string): Promise<ServerJob> {
  await assertStorageCapacity();
  // Clients before 0.1.61 previewed and submitted the strict v3 ordering.
  // Keep that ordering for them; newer clients explicitly request their version.
  config = prepareServerJobConfig(config);
  const id = `srv_${Date.now()}_${randomUUID().slice(0, 8)}`;
  const existingWorkflow = requestedWorkflowId ? workflowStore.get(requestedWorkflowId) : undefined;
  const workflow = existingWorkflow ?? workflowStore.create({
    displayName: resolveWorkflowTitle(config),
    executionTarget: "server",
    exportTarget: config.exportTarget,
    totalVideos: config.maxCombinations
  });
  const manager = new JobManager();
  const job: ServerJob = {
    id,
    manager,
    snapshot: {
      id,
      status: "queued",
      total: 0,
      completed: 0,
      failed: 0,
      message: "正在等待服务器分身",
      failures: [],
      startedAt: new Date().toISOString()
    },
    config,
    projectKey: normalizeProjectKey(config.projectDir),
    resumeExistingOutputs: false,
    restorePaused: false,
    restoredTerminal: false,
    createdAt: new Date().toISOString(),
    started: false,
    workflowId: workflow.id,
    desktopTracked: Boolean(existingWorkflow)
  };
  registerServerJob(job);
  await persistServerJob(job);
  refreshQueuedJobPositions();
  await dispatchQueuedJobs();
  return job;
}

export function prepareServerJobConfig(config: MixProjectConfig): MixProjectConfig {
  const { normalizeLoudness: _removedLoudnessSetting, ...configWithoutLoudness } = config as MixProjectConfig & {
    normalizeLoudness?: unknown;
  };
  return {
    ...configWithoutLoudness,
    audioPipelineVersion,
    combinationAlgorithmVersion: config.combinationAlgorithmVersion ?? 3
  };
}

function registerServerJob(job: ServerJob): void {
  let loggedFailureCount = job.snapshot.failures.length;
  jobs.set(job.id, job);
  job.manager.on("update", (snapshot: BatchJobSnapshot) => {
    const previousStatus = job.snapshot.status;
    job.snapshot = snapshot;
    syncWorkflowFromJob(job, snapshot);
    queuePersistServerJob(job);
    if (snapshot.failures.length > loggedFailureCount) {
      const failure = snapshot.failures.at(-1);
      loggedFailureCount = snapshot.failures.length;
      console.error(`服务器混剪失败：${job.id} ${failure?.combinationId ?? "unknown"} ${failure?.message ?? snapshot.message}`);
    }
    if (isTerminalStatus(snapshot.status)) {
      console.log(`服务器任务结束：${job.id}，完成 ${snapshot.completed}，失败 ${snapshot.failed}，${snapshot.message}`);
      void dispatchQueuedJobs();
    } else if (snapshot.status === "paused" && previousStatus !== "paused") {
      console.log(`服务器任务已暂停并释放并发位：${job.id}`);
      void dispatchQueuedJobs();
    }
  });
}

async function loadPersistedServerJobs(): Promise<PersistedServerJob[]> {
  const records = await jobStore.load();
  const persisted: PersistedServerJob[] = [];
  for (const record of records) {
    try {
      await validateMixConfig(record.config);
      persisted.push(record);
    } catch (error) {
      console.error(`服务器任务 ${record.id} 的项目文件已不可用：${error instanceof Error ? error.message : String(error)}`);
      await jobStore.remove(record.id);
    }
  }
  return persisted;
}

async function restoreServerJobs(records: PersistedServerJob[]): Promise<void> {
  for (const record of records) {
    const restoredConfig: MixProjectConfig = {
      ...record.config,
      // Tasks created before audio pipeline versioning keep the v8 limiter
      // behavior for all remaining outputs after a server restart.
      audioPipelineVersion: resolveRestoredAudioPipelineVersion(record.config),
      // Jobs persisted before algorithm versioning must resume with the exact
      // strict order they started with, even after the server is upgraded.
      combinationAlgorithmVersion: record.config.combinationAlgorithmVersion ?? 3
    };
    const shouldResume = ["queued", "running", "paused"].includes(record.snapshot.status);
    const wasStopping = record.snapshot.status === "stopping";
    const job: ServerJob = {
      id: record.id,
      manager: new JobManager(),
      snapshot: shouldResume ? {
        ...record.snapshot,
        status: "queued",
        message: "混剪服务器已重启，任务正在恢复并核对已有成片",
        finishedAt: undefined
      } : wasStopping ? {
        ...record.snapshot,
        status: "idle",
        message: "任务已停止",
        finishedAt: record.snapshot.finishedAt ?? new Date().toISOString()
      } : record.snapshot,
      config: restoredConfig,
      projectKey: normalizeProjectKey(restoredConfig.projectDir),
      resumeExistingOutputs: shouldResume,
      restorePaused: shouldResume && record.snapshot.status === "paused",
      restoredTerminal: !shouldResume,
      createdAt: record.createdAt,
      started: !shouldResume,
      workflowId: record.workflowId,
      desktopTracked: record.desktopTracked
    };
    registerServerJob(job);
    if (shouldResume) {
      workflowStore.update(job.workflowId, {
        stage: "queued",
        status: "active",
        error: "",
        progress: {
          current: record.snapshot.completed,
          total: record.snapshot.total || record.config.maxCombinations,
          unit: "videos",
          message: job.snapshot.message
        }
      });
    }
    queuePersistServerJob(job);
  }
  if (records.length > 0) {
    console.log(`已从磁盘载入 ${records.length} 个服务器混剪任务`);
  }
  refreshQueuedJobPositions();
  await dispatchQueuedJobs();
}

async function persistServerJob(job: ServerJob): Promise<void> {
  await jobStore.save({
    version: 1,
    id: job.id,
    config: structuredClone(job.config),
    snapshot: structuredClone(job.snapshot),
    createdAt: job.createdAt,
    workflowId: job.workflowId,
    desktopTracked: job.desktopTracked
  });
}

function queuePersistServerJob(job: ServerJob): void {
  void persistServerJob(job).catch((error) => {
    console.error(`服务器任务 ${job.id} 持久化失败：${error instanceof Error ? error.message : String(error)}`);
  });
}

async function dispatchQueuedJobs(): Promise<void> {
  if (dispatchingJobs) {
    return;
  }
  dispatchingJobs = true;
  try {
    while (countActiveJobs() < maxConcurrentJobs) {
      const activeProjectKeys = new Set(
        Array.from(jobs.values())
          .filter((job) => job.started && !isTerminalStatus(job.snapshot.status))
          .map((job) => job.projectKey)
      );
      const queuedJobs = Array.from(jobs.values()).filter((job) => !job.started && job.snapshot.status === "queued");
      const nextIndex = findRunnableProjectIndex(queuedJobs.map((job) => job.projectKey), activeProjectKeys);
      const nextJob = nextIndex >= 0 ? queuedJobs[nextIndex] : undefined;
      if (!nextJob) {
        return;
      }
      nextJob.started = true;
      nextJob.restoredTerminal = false;
      refreshQueuedJobPositions();
      workflowStore.update(nextJob.workflowId, {
        stage: "mixing",
        status: "active",
        progress: { current: 0, total: 0, percent: 0, unit: "videos", message: "服务器已分配资源，正在启动混剪" }
      });
      try {
        const restoredPausedAt = nextJob.restorePaused
          ? nextJob.snapshot.pausedAt ?? nextJob.createdAt
          : undefined;
        nextJob.snapshot = await nextJob.manager.start(nextJob.config, { resumeExistingOutputs: nextJob.resumeExistingOutputs });
        nextJob.resumeExistingOutputs = false;
        if (nextJob.restorePaused) {
          nextJob.restorePaused = false;
          nextJob.snapshot = await nextJob.manager.pause();
          nextJob.snapshot = { ...nextJob.snapshot, pausedAt: restoredPausedAt };
          queuePersistServerJob(nextJob);
        }
      } catch (error) {
        nextJob.snapshot = {
          ...nextJob.snapshot,
          status: "failed",
          message: error instanceof Error ? error.message : String(error),
          finishedAt: new Date().toISOString()
        };
        syncWorkflowFromJob(nextJob, nextJob.snapshot);
        queuePersistServerJob(nextJob);
      }
    }
  } finally {
    refreshQueuedJobPositions();
    dispatchingJobs = false;
  }
}

function refreshQueuedJobPositions(): void {
  const queuedJobs = Array.from(jobs.values()).filter((job) => !job.started && job.snapshot.status === "queued");
  queuedJobs.forEach((job, index) => {
    const position = index + 1;
    job.snapshot = {
      ...job.snapshot,
      total: job.snapshot.total || job.config.maxCombinations || 0,
      message: describeQueuePosition(position, queuedJobs.length, maxConcurrentJobs)
    };
    syncWorkflowFromJob(job, job.snapshot);
    queuePersistServerJob(job);
  });
}

export function describeQueuePosition(position: number, queuedTotal: number, concurrentSlots: number): string {
  const safePosition = Math.max(1, Math.floor(position));
  const safeTotal = Math.max(safePosition, Math.floor(queuedTotal));
  const safeSlots = Math.max(1, Math.floor(concurrentSlots));
  return `服务器繁忙，当前排队第 ${safePosition}/${safeTotal} 位；最多同时处理 ${safeSlots} 个不同项目`;
}

export function resolveRestoredAudioPipelineVersion(config: Pick<MixProjectConfig, "audioPipelineVersion">): number {
  return config.audioPipelineVersion ?? 8;
}

export function findRunnableProjectIndex(queuedProjectKeys: readonly string[], activeProjectKeys: ReadonlySet<string>): number {
  return queuedProjectKeys.findIndex((projectKey) => !activeProjectKeys.has(projectKey));
}

function countActiveJobs(): number {
  return Array.from(jobs.values()).filter((job) => job.started && consumesConcurrencySlot(job.snapshot.status)).length;
}

export function consumesConcurrencySlot(status: BatchJobSnapshot["status"]): boolean {
  return status === "running" || status === "stopping";
}

export function isExpiredPausedJob(
  snapshot: Pick<BatchJobSnapshot, "status" | "pausedAt">,
  createdAt: string,
  retentionMs: number,
  now = Date.now()
): boolean {
  if (snapshot.status !== "paused" || retentionMs <= 0) return false;
  // Older persisted jobs did not store pausedAt, and their startedAt value was
  // rewritten on every server recovery. Fall back to the immutable createdAt
  // so a restart cannot make a month-old pause look new.
  const reference = Date.parse(snapshot.pausedAt ?? createdAt);
  return Number.isFinite(reference) && now - reference >= retentionMs;
}

function describeExpiredPausedJob(): string {
  return `任务暂停超过 ${pausedJobRetentionHours} 小时，服务器已自动结束；已有成片继续保留 ${projectRetentionHours} 小时`;
}

async function expirePersistedPausedJobs(records: PersistedServerJob[], now = Date.now()): Promise<PersistedServerJob[]> {
  const expired: PersistedServerJob[] = [];
  const retentionMs = pausedJobRetentionHours * 60 * 60 * 1000;
  for (const record of records) {
    if (!isExpiredPausedJob(record.snapshot, record.createdAt, retentionMs, now)) continue;
    const finishedAt = new Date(now).toISOString();
    record.snapshot = {
      ...record.snapshot,
      status: "idle",
      currentCombinationId: undefined,
      message: describeExpiredPausedJob(),
      finishedAt
    };
    await jobStore.save(record);
    await fs.utimes(record.config.projectDir, now / 1000, now / 1000).catch(() => undefined);
    expired.push(record);
  }
  return expired;
}

async function expirePausedServerJobs(now = Date.now()): Promise<void> {
  const retentionMs = pausedJobRetentionHours * 60 * 60 * 1000;
  for (const job of jobs.values()) {
    if (!isExpiredPausedJob(job.snapshot, job.createdAt, retentionMs, now)) continue;
    await fs.utimes(job.config.projectDir, now / 1000, now / 1000).catch(() => undefined);
    await job.manager.stop(describeExpiredPausedJob());
  }
}

function findActiveJobForProject(projectKey: string, excludedJobId: string): ServerJob | undefined {
  return Array.from(jobs.values()).find((job) =>
    job.id !== excludedJobId
    && job.projectKey === projectKey
    && job.started
    && consumesConcurrencySlot(job.snapshot.status)
  );
}

function countQueuedJobs(): number {
  return Array.from(jobs.values()).filter((job) => !job.started && job.snapshot.status === "queued").length;
}

function isTerminalStatus(status: BatchJobSnapshot["status"]): boolean {
  return status === "idle" || status === "completed" || status === "failed";
}

function syncWorkflowFromJob(job: ServerJob, snapshot: BatchJobSnapshot): void {
  const total = snapshot.total || job.config.maxCombinations || 0;
  const current = snapshot.completed + snapshot.failed;
  const percent = total > 0 ? Math.round((current / total) * 100) : 0;
  if (snapshot.status === "queued") {
    workflowStore.update(job.workflowId, {
      stage: "queued",
      status: "active",
      progress: { current, total, percent, unit: "videos", message: snapshot.message },
      totalVideos: total,
      failedVideos: snapshot.failed
    });
    return;
  }
  if (["running", "paused", "stopping"].includes(snapshot.status)) {
    workflowStore.update(job.workflowId, {
      stage: "mixing",
      status: "active",
      progress: { current, total, percent, unit: "videos", message: snapshot.message },
      totalVideos: total,
      succeededVideos: snapshot.completed,
      failedVideos: snapshot.failed
    });
    return;
  }
  if (snapshot.status === "failed") {
    workflowStore.update(job.workflowId, {
      stage: "failed",
      status: "failed",
      progress: { current, total, percent, unit: "videos", message: snapshot.message },
      totalVideos: total,
      succeededVideos: snapshot.completed,
      failedVideos: Math.max(snapshot.failed, total - snapshot.completed),
      error: snapshot.message,
      finishedAt: snapshot.finishedAt
    });
    return;
  }
  if (snapshot.status === "idle") {
    workflowStore.update(job.workflowId, {
      stage: "stopped",
      status: "stopped",
      progress: { current, total, percent, unit: "videos", message: snapshot.message },
      totalVideos: total,
      succeededVideos: snapshot.completed,
      failedVideos: snapshot.failed,
      finishedAt: snapshot.finishedAt
    });
    return;
  }
  if (snapshot.status === "completed") {
    if (job.desktopTracked && job.config.exportMode !== "draft") {
      workflowStore.update(job.workflowId, {
        stage: "output_download",
        status: "active",
        progress: { current: 0, total: snapshot.completed, percent: 0, unit: "videos", message: "混剪完成，等待下载成片" },
        totalVideos: total,
        succeededVideos: snapshot.completed,
        failedVideos: snapshot.failed
      });
      return;
    }
    if (job.config.exportMode !== "draft" && ["cloud", "both"].includes(job.config.exportTarget)) {
      workflowStore.update(job.workflowId, {
        stage: "cloud_upload",
        status: "active",
        progress: { current: 0, total: snapshot.completed, percent: 0, unit: "videos", message: "混剪完成，等待上传云管家" },
        totalVideos: total,
        succeededVideos: snapshot.completed,
        failedVideos: snapshot.failed
      });
      return;
    }
    workflowStore.update(job.workflowId, {
      stage: "completed",
      status: snapshot.failed > 0 ? "partial" : "success",
      progress: { current: total, total, percent: 100, unit: "videos", message: snapshot.failed > 0 ? "任务完成，部分组合失败" : "任务已完成" },
      totalVideos: total,
      succeededVideos: snapshot.completed,
      failedVideos: snapshot.failed,
      finishedAt: snapshot.finishedAt
    });
  }
}

export function shouldNotifyWorkflow(record: WorkflowRecord): boolean {
  if (["failed", "stopped", "interrupted", "attention"].includes(record.status)) return true;
  if (!["cloud", "both"].includes(record.exportTarget)) return false;
  if (!["success", "partial"].includes(record.status)) return false;
  return record.stage === "completed" && Boolean(record.cloudRequestId);
}

function isWorkflowStatus(value: string | undefined): value is WorkflowStatus {
  return ["active", "success", "partial", "failed", "stopped", "interrupted", "attention"].includes(value ?? "");
}

function readArg(name: string, fallback: string): string {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] ?? fallback : fallback;
}

function readNonNegativeNumber(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function isAuthorized(request: IncomingMessage): boolean {
  return request.headers["x-mix-token"] === accessToken;
}

function setCors(response: ServerResponse): void {
  response.setHeader("Access-Control-Allow-Origin", "*");
  response.setHeader("Access-Control-Allow-Headers", "content-type,x-mix-token");
  response.setHeader("Access-Control-Allow-Methods", "GET,POST,PATCH,OPTIONS");
}

function sendJson(response: ServerResponse, status: number, data: unknown): void {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(data));
}

function sendText(response: ServerResponse, status: number, data: string, contentType: string): void {
  response.writeHead(status, {
    "content-type": contentType,
    "cache-control": "no-store",
    "x-content-type-options": "nosniff"
  });
  response.end(data);
}

async function readJson<T>(request: IncomingMessage): Promise<T> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > 25 * 1024 * 1024) {
      throw new Error("JSON 请求体过大");
    }
    chunks.push(buffer);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as T;
}

async function saveRequestBodyToFile(request: IncomingMessage, targetPath: string): Promise<void> {
  await fs.mkdir(path.dirname(targetPath), { recursive: true });
  const declaredSize = Number(request.headers["content-length"] ?? "0");
  if (Number.isFinite(declaredSize) && declaredSize > maxUploadBytes) {
    throw new Error("上传文件超过服务器限制");
  }
  const temporaryPath = `${targetPath}.uploading-${randomUUID()}`;
  try {
    await new Promise<void>((resolve, reject) => {
    const output = createWriteStream(temporaryPath);
    let size = 0;
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      if (error) {
        request.unpipe(output);
        output.destroy();
        reject(error);
        return;
      }
      resolve();
    };
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxUploadBytes) {
        const error = new Error("上传文件超过服务器限制");
        finish(error);
        request.destroy(error);
      }
    });
    request.pipe(output);
    output.on("finish", () => {
      if (Number.isFinite(declaredSize) && declaredSize > 0 && size !== declaredSize) {
        finish(new Error(`上传文件不完整：预期 ${declaredSize} 字节，实际 ${size} 字节`));
        return;
      }
      finish();
    });
    output.on("error", (error) => finish(error));
    request.on("aborted", () => finish(new Error("客户端中断上传")));
    request.on("error", (error) => finish(error));
    });
    await fs.rename(temporaryPath, targetPath);
  } catch (error) {
    await fs.unlink(temporaryPath).catch(() => undefined);
    throw error;
  }
}

async function unzip(zipPath: string, targetDir: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn("unzip", ["-q", zipPath, "-d", targetDir]);
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(stderr.trim() || `unzip 退出码 ${code}`));
      }
    });
  });
}

async function validateMixConfig(config: MixProjectConfig): Promise<void> {
  validateConfigPaths(config);
  validateProjectIsolation(config, path.join(workspaceRoot, "projects"));
  const requestedFrameRate = config.videoProfile.frameRate ?? 30;
  if (requestedFrameRate !== 30 && requestedFrameRate !== 60) {
    throw new Error("导出帧率只支持 30 FPS 或 60 FPS");
  }
  if (config.slots.length === 0) {
    throw new Error("至少需要添加一个视频段落后才能开始服务器混剪");
  }
  const emptySlot = config.slots.find((slot) => slot.assets.length === 0);
  if (emptySlot) {
    throw new Error(`段落 ${emptySlot.name} 没有视频素材，无法开始服务器混剪`);
  }
  const assets = new Map<string, { name: string; path: string }>();
  for (const slot of config.slots) {
    for (const asset of slot.assets) assets.set(asset.path, asset);
  }
  for (const asset of config.bgmAssets) assets.set(asset.path, asset);
  for (const track of config.bgmTracks ?? []) {
    for (const asset of track.assets) assets.set(asset.path, asset);
  }
  for (const asset of assets.values()) {
    if (/^https?:\/\//i.test(asset.path)) continue;
    const stat = await fs.stat(asset.path).catch(() => undefined);
    if (!stat?.isFile() || stat.size <= 0) {
      throw new Error(`服务器素材不存在或上传不完整：${asset.name}`);
    }
  }
}

export function validateProjectIsolation(config: MixProjectConfig, projectsRoot: string): void {
  const resolvedProjectsRoot = path.resolve(projectsRoot);
  const projectRoot = path.resolve(config.projectDir);
  if (projectRoot === resolvedProjectsRoot || !isPathInside(projectRoot, resolvedProjectsRoot)) {
    throw new Error("服务器项目目录必须是 projects 下的独立子目录");
  }

  assertProjectPath(config.outputDir, projectRoot, "输出目录");
  if (config.templateDraftPath) {
    assertProjectPath(config.templateDraftPath, projectRoot, "剪映模板");
  }
  for (const slot of config.slots) {
    for (const asset of slot.assets) {
      if (!/^https?:\/\//i.test(asset.path)) assertProjectPath(asset.path, projectRoot, `段落 ${slot.name} 素材`);
    }
  }
  for (const asset of config.bgmAssets) {
    if (!/^https?:\/\//i.test(asset.path)) assertProjectPath(asset.path, projectRoot, "BGM 素材");
  }
  for (const track of config.bgmTracks ?? []) {
    for (const asset of track.assets) {
      if (!/^https?:\/\//i.test(asset.path)) assertProjectPath(asset.path, projectRoot, `BGM ${track.name} 素材`);
    }
  }
}

function assertProjectPath(filePath: string, projectRoot: string, label: string): void {
  if (!isPathInside(path.resolve(filePath), projectRoot)) {
    throw new Error(`${label}不属于当前服务器项目，已拒绝启动以避免项目之间互相干扰`);
  }
}

function isPathInside(candidate: string, root: string): boolean {
  return candidate === root || candidate.startsWith(`${root}${path.sep}`);
}

function normalizeProjectKey(projectDir: string): string {
  return path.resolve(projectDir);
}

function validateConfigPaths(config: MixProjectConfig): void {
  assertAllowedPath(config.projectDir);
  assertAllowedPath(config.outputDir);
  if (config.templateDraftPath) {
    assertAllowedPath(config.templateDraftPath);
  }
  for (const slot of config.slots) {
    for (const asset of slot.assets) {
      assertAllowedAssetPath(asset.path);
    }
  }
  for (const asset of config.bgmAssets) {
    assertAllowedAssetPath(asset.path);
  }
  for (const track of config.bgmTracks ?? []) {
    for (const asset of track.assets) {
      assertAllowedAssetPath(asset.path);
    }
  }
}

async function assertStorageCapacity(): Promise<void> {
  const storage = await readStorageStatus();
  if (storage.freeBytes < storage.minFreeBytes) {
    throw new Error(`服务器可用空间不足（剩余 ${formatGigabytes(storage.freeBytes)}GB，需要至少 ${formatGigabytes(storage.minFreeBytes)}GB）。请先清理已回传到本地的旧服务器项目。`);
  }
}

async function cleanupExpiredServerProjects(): Promise<void> {
  if (projectRetentionHours <= 0) {
    return;
  }
  const activeProjectDirs = new Set(
    Array.from(jobs.values())
      .filter((job) => !isTerminalStatus(job.snapshot.status))
      .map((job) => path.resolve(job.config.projectDir))
  );
  const removed = await cleanupExpiredProjects(
    path.join(workspaceRoot, "projects"),
    projectRetentionHours * 60 * 60 * 1000,
    activeProjectDirs
  );
  if (removed > 0) {
    console.log(`已自动清理 ${removed} 个超过 ${projectRetentionHours} 小时的服务器项目`);
  }
  for (const [jobId, job] of jobs) {
    if (!isTerminalStatus(job.snapshot.status)) continue;
    const projectExists = await fs.stat(job.config.projectDir).then((stat) => stat.isDirectory(), () => false);
    if (projectExists) continue;
    jobs.delete(jobId);
    await jobStore.remove(jobId);
  }
}

export async function cleanupExpiredProjects(
  projectsDir: string,
  retentionMs: number,
  activeProjectDirs: ReadonlySet<string> = new Set(),
  now = Date.now()
): Promise<number> {
  if (retentionMs <= 0) {
    return 0;
  }
  const entries = await fs.readdir(projectsDir, { withFileTypes: true }).catch(() => []);
  let removed = 0;
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) {
      continue;
    }
    const projectDir = path.resolve(projectsDir, entry.name);
    if (activeProjectDirs.has(projectDir)) {
      continue;
    }
    const stat = await fs.stat(projectDir).catch(() => undefined);
    if (!stat || now - stat.mtimeMs < retentionMs) {
      continue;
    }
    await fs.rm(projectDir, { recursive: true, force: true });
    removed += 1;
  }
  return removed;
}

async function readStorageStatus(): Promise<{ freeBytes: number; totalBytes: number; usedPercent: number; minFreeBytes: number }> {
  const stats = await fs.statfs(workspaceRoot);
  const blockSize = Number(stats.bsize);
  const totalBytes = Number(stats.blocks) * blockSize;
  const freeBytes = Number(stats.bavail) * blockSize;
  const usedPercent = totalBytes > 0 ? Math.round(((totalBytes - freeBytes) / totalBytes) * 100) : 0;
  return { freeBytes, totalBytes, usedPercent, minFreeBytes };
}

function formatGigabytes(bytes: number): string {
  return (Math.max(0, bytes) / 1024 / 1024 / 1024).toFixed(1);
}

function assertAllowedAssetPath(filePath: string): void {
  if (/^https?:\/\//i.test(filePath)) {
    return;
  }
  assertAllowedPath(filePath);
}

function assertAllowedPath(filePath: string): void {
  if (allowAnyPath) {
    return;
  }
  const resolved = path.resolve(filePath);
  if (resolved !== workspaceRoot && !resolved.startsWith(`${workspaceRoot}${path.sep}`)) {
    throw new Error(`路径不在服务器工作目录内：${resolved}`);
  }
}

function resolveWorkspaceRelativePath(relativePath: string): string {
  const normalized = path.normalize(relativePath).replace(/^(\.\.[/\\])+/, "");
  if (path.isAbsolute(normalized) || normalized.startsWith(`..${path.sep}`) || normalized === "..") {
    throw new Error("上传路径非法");
  }
  const resolved = path.resolve(workspaceRoot, normalized);
  assertAllowedPath(resolved);
  return resolved;
}

function safeSegment(value: string): string {
  return value.replace(/[\\/:\0]/g, "_").replace(/^\.+$/, "_").slice(0, 120) || "untitled";
}

async function listOutputVideos(dir: string): Promise<Array<{ name: string; path: string; size: number; url: string }>> {
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  const files = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".mp4")) {
      continue;
    }
    const filePath = path.join(dir, entry.name);
    const stat = await fs.stat(filePath);
    files.push({
      name: entry.name,
      path: filePath,
      size: stat.size,
      url: `/api/jobs/:jobId/outputs/${encodeURIComponent(entry.name)}`
    });
  }
  return files.sort((left, right) => left.name.localeCompare(right.name, "zh-CN", { numeric: true }));
}

async function sendFile(response: ServerResponse, filePath: string): Promise<void> {
  const stat = await fs.stat(filePath);
  response.writeHead(200, {
    "content-type": "video/mp4",
    "content-length": stat.size,
    "content-disposition": `attachment; filename="${encodeURIComponent(path.basename(filePath))}"`
  });
  await new Promise<void>((resolve, reject) => {
    const stream = createReadStream(filePath);
    stream.pipe(response);
    stream.on("end", resolve);
    stream.on("error", (error) => {
      response.destroy(error);
      reject(error);
    });
  });
}

async function sendStaticFile(request: IncomingMessage, response: ServerResponse, filePath: string): Promise<void> {
  const stat = await fs.stat(filePath);
  const range = parseByteRange(request.headers.range, stat.size);
  const start = range?.start ?? 0;
  const end = range?.end ?? stat.size - 1;
  const contentLength = Math.max(0, end - start + 1);
  const extension = path.extname(filePath).toLowerCase();
  response.writeHead(range ? 206 : 200, {
    "content-type": extension === ".yml" ? "text/yaml; charset=utf-8" : "application/octet-stream",
    "content-length": contentLength,
    "accept-ranges": "bytes",
    "cache-control": extension === ".yml" ? "no-store" : "private, max-age=3600",
    ...(range ? { "content-range": `bytes ${start}-${end}/${stat.size}` } : {})
  });
  if (request.method === "HEAD") {
    response.end();
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const stream = createReadStream(filePath, { start, end });
    stream.pipe(response);
    stream.on("end", resolve);
    stream.on("error", (error) => {
      response.destroy(error);
      reject(error);
    });
  });
}

function parseByteRange(header: string | undefined, totalSize: number): { start: number; end: number } | undefined {
  if (!header) return undefined;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match) return undefined;
  const start = match[1] ? Number(match[1]) : 0;
  const end = match[2] ? Number(match[2]) : totalSize - 1;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || start >= totalSize) return undefined;
  return { start, end: Math.min(end, totalSize - 1) };
}

export interface CloudUploadPlan {
  videos: CloudLocalUploadVideo[];
  originalPathByResolvedPath: Map<string, string>;
  skipped: NonNullable<CloudLocalUploadJob["skipped"]>;
}

export async function resolveCloudUploadVideos(outputDir: string, requestedVideos: CloudLocalUploadVideo[]): Promise<CloudUploadPlan> {
  const outputFiles = await listOutputVideos(outputDir);
  const filesByName = new Map(outputFiles.map((file) => [file.name, file.path]));
  const videos: CloudLocalUploadVideo[] = [];
  const originalPathByResolvedPath = new Map<string, string>();
  const skipped: NonNullable<CloudLocalUploadJob["skipped"]> = [];

  for (const video of requestedVideos) {
    const fileName = safeSegment(fileNameFromAnyPlatformPath(video.localPath));
    const resolvedPath = filesByName.get(fileName);
    if (!resolvedPath) {
      skipped.push({
        localPath: video.localPath,
        videoName: video.videoName,
        reason: "服务器未找到对应的已生成 MP4 成片"
      });
      continue;
    }
    videos.push({ ...video, localPath: resolvedPath });
    originalPathByResolvedPath.set(resolvedPath, video.localPath);
  }

  if (videos.length === 0) {
    throw new Error(`服务器没有找到可上传的 MP4 成片。实际生成 ${outputFiles.length} 个，匹配到 0 个；请检查导出方式是否包含视频。`);
  }

  return { videos, originalPathByResolvedPath, skipped };
}

function fileNameFromAnyPlatformPath(filePath: string): string {
  return filePath.trim().split(/[\\/]/).filter(Boolean).pop() ?? "";
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  void main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
