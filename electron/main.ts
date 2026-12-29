import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  net,
  protocol,
  shell,
  type IpcMainInvokeEvent,
  type OpenDialogOptions,
  type WebContents
} from "electron";
import electronUpdater from "electron-updater";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { scanProject } from "./services/projectScanner.js";
import { JobManager } from "./services/jobManager.js";
import { createCombinations, CURRENT_COMBINATION_ALGORITHM_VERSION } from "./services/combinator.js";
import { probeAsset } from "./services/mediaProbe.js";
import { YunguanjiaClient } from "./services/yunguanjiaClient.js";
import { CloudPublishProfileStore } from "./services/cloudPublishProfiles.js";
import { CloudUploadLedgerStore } from "./services/cloudUploadLedger.js";
import { CloudUploadQueue } from "./services/cloudUploadQueue.js";
import { CloudUploadPauseGate } from "./services/cloudUploadPauseGate.js";
import { RemoteMixClient } from "./services/remoteMixClient.js";
import { WorkflowMonitorClient } from "./services/workflowMonitorClient.js";
import { CloudRunMonitor, monitorCloudImport } from "./services/cloudImportMonitor.js";
import { UpdateManager } from "./services/updateManager.js";
import { assetId, isVideoFile, naturalCompare } from "./utils/path.js";
import type {
  AssetKind,
  AssetInfo,
  BatchJobSnapshot,
  CloudImportVideo,
  CloudImportJob,
  CloudLocalUploadVideo,
  CloudUploadProgress,
  CloudUploadTaskInput,
  CloudPublishProfileInput,
  CloudPublishRun,
  CloudSettings,
  CloudSettingsView,
  CloudVideoListQuery,
  MixProjectConfig,
  RemoteMixSettings,
  WorkflowVideoResult
} from "../src/shared/types.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const { autoUpdater } = electronUpdater;
const cloudClient = new YunguanjiaClient(() => app.getPath("userData"));
const cloudPublishProfileStore = new CloudPublishProfileStore(() => app.getPath("userData"));
const legacyLedger = new CloudUploadLedgerStore();
const accountLedgers = new Map<string, CloudUploadLedgerStore>();
function uploadLedger(account: string) {
  if (!account) throw new Error("请先登录云管家");
  let ledger = accountLedgers.get(account);
  if (!ledger) {
    ledger = new CloudUploadLedgerStore(account);
    accountLedgers.set(account, ledger);
  }
  return ledger;
}
const uploadQueue = new CloudUploadQueue(() => app.getPath("userData"));
const updateManager = new UpdateManager(app.getVersion(), {
  platform: process.platform,
  isPackaged: app.isPackaged,
  updater: autoUpdater
});
const DEFAULT_CLOUD_LOGIN_URL = "https://sucaiwang.zhishangsoft.com/#/classification";
const DEFAULT_CLOUD_UPLOAD_BASE_URL = "https://sucaiwang-api-elb.zhishangsoft.com";
const PREVIEW_PROTOCOL = "batchmix-preview";
const windowCloseSmoke = process.env.BATCH_MIX_WINDOW_CLOSE_SMOKE === "1";

if (windowCloseSmoke) {
  process.on("uncaughtException", (error) => {
    console.error(error);
    app.exit(1);
  });
}

let mainWindow: BrowserWindow | undefined;
interface TaskRuntime {
  jobManager: JobManager;
  remoteMixClient: RemoteMixClient;
  monitorClient: WorkflowMonitorClient;
  cloudRun?: CloudRunMonitor;
  currentConfig?: MixProjectConfig;
}

const taskRuntimes = new Map<string, TaskRuntime>();
const cloudUploadPauseGates = new Map<string, CloudUploadPauseGate>();

protocol.registerSchemesAsPrivileged([
  {
    scheme: PREVIEW_PROTOCOL,
    privileges: {
      standard: true,
      secure: true,
      stream: true,
      supportFetchAPI: true
    }
  }
]);

function createWindow(): BrowserWindow {
  // 开发版不能依赖 process.cwd()：macOS 用系统 open 启动时工作目录可能不是项目根目录。
  const appRoot = app.isPackaged ? app.getAppPath() : path.resolve(__dirname, "../..");
  const preloadPath = path.join(appRoot, "electron", "preload.cjs");
  const windowIconPath = app.isPackaged
    ? path.join(process.resourcesPath, "icon.png")
    : path.join(appRoot, "build", "icon.png");
  const window = new BrowserWindow({
    width: 1320,
    height: 860,
    minWidth: 760,
    minHeight: 560,
    title: "医博生物混剪工具",
    backgroundColor: "#f5f9ff",
    icon: windowIconPath,
    show: false,
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false
    }
  });
  const webContentsId = window.webContents.id;

  if (!mainWindow) {
    mainWindow = window;
  }
  if (process.env.VITE_DEV_SERVER_URL) {
    void window.loadURL(process.env.VITE_DEV_SERVER_URL);
  } else {
    void window.loadFile(path.join(__dirname, "../../dist/index.html"));
  }

  window.once("ready-to-show", () => {
    if (windowCloseSmoke) {
      window.destroy();
      return;
    }
    window.show();
    window.focus();
    if (process.platform === "darwin") {
      app.focus({ steal: true });
    }
  });
  window.on("closed", () => {
    const runtimePrefix = `${webContentsId}:`;
    for (const runtimeKey of taskRuntimes.keys()) {
      if (runtimeKey.startsWith(runtimePrefix)) {
        uploadQueue.release(runtimeKey);
        taskRuntimes.delete(runtimeKey);
      }
    }
    for (const [runtimeKey, gate] of cloudUploadPauseGates) {
      if (runtimeKey.startsWith(runtimePrefix)) {
        gate.resume();
        cloudUploadPauseGates.delete(runtimeKey);
      }
    }
    if (mainWindow === window) {
      mainWindow = BrowserWindow.getAllWindows().find((candidate) => candidate !== window);
    }
    if (windowCloseSmoke) {
      console.log("主窗口关闭回归通过：窗口销毁后未访问失效的 webContents");
      app.exit(0);
    }
  });
  return window;
}

app.whenReady().then(() => {
  registerPreviewProtocol();
  registerIpc();
  createWindow();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

function registerPreviewProtocol(): void {
  protocol.handle(PREVIEW_PROTOCOL, async (request) => {
    const url = new URL(request.url);
    if (url.hostname !== "local") {
      return new Response("Not found", { status: 404 });
    }
    const targetPath = url.searchParams.get("path") ?? "";
    if (!path.isAbsolute(targetPath)) {
      return new Response("Invalid path", { status: 400 });
    }
    const stat = await fs.stat(targetPath).catch(() => undefined);
    if (!stat?.isFile()) {
      return new Response("Video not found", { status: 404 });
    }
    return net.fetch(pathToFileURL(targetPath).toString());
  });
}

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});

updateManager.on("update", (snapshot) => {
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) {
      window.webContents.send("update:status", snapshot);
    }
  }
});

function getRuntimeKey(webContents: WebContents, taskId: string): string {
  return `${webContents.id}:${taskId}`;
}

function createTaskRuntime(webContents: WebContents, taskId: string): TaskRuntime {
  const jobManager = new JobManager();
  const remoteMixClient = new RemoteMixClient(() => app.getPath("userData"), taskId);
  const monitorClient = new WorkflowMonitorClient(() => app.getPath("userData"), taskId);
  const runtime: TaskRuntime = { jobManager, remoteMixClient, monitorClient };
  taskRuntimes.set(getRuntimeKey(webContents, taskId), runtime);
  jobManager.on("update", (snapshot) => {
    if (!webContents.isDestroyed()) {
      webContents.send("job:update", { taskId, executionTarget: "local", snapshot });
    }
    if (runtime.currentConfig) {
      void monitorClient.reportLocalJob(snapshot, runtime.currentConfig);
    }
  });
  remoteMixClient.on("update", (snapshot) => {
    if (!webContents.isDestroyed()) {
      webContents.send("job:update", { taskId, executionTarget: "server", snapshot });
    }
  });
  return runtime;
}

function getTaskRuntime(event: IpcMainInvokeEvent, taskId: string): TaskRuntime {
  if (!taskId || !taskId.trim()) {
    throw new Error("任务标签无效，请新建任务标签后重试");
  }
  const runtimeKey = getRuntimeKey(event.sender, taskId);
  return taskRuntimes.get(runtimeKey) ?? createTaskRuntime(event.sender, taskId);
}

function getEventWindow(event: IpcMainInvokeEvent): BrowserWindow | undefined {
  return BrowserWindow.fromWebContents(event.sender) ?? mainWindow;
}

function broadcastCloudSettings(settings: CloudSettingsView): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.webContents.isDestroyed()) {
      window.webContents.send("cloud:settings-update", settings);
    }
  }
}

function registerIpc(): void {
  ipcMain.handle("dialog:select-directory", async (event) => {
    const owner = getEventWindow(event);
    const result = owner ? await dialog.showOpenDialog(owner, {
      properties: ["openDirectory", "createDirectory"]
    }) : await dialog.showOpenDialog({ properties: ["openDirectory", "createDirectory"] });
    return result.canceled ? undefined : result.filePaths[0];
  });

  ipcMain.handle("dialog:select-files", async (event, kind: AssetKind) => {
    const options: OpenDialogOptions = {
      properties: ["openFile", "multiSelections"],
      filters:
        kind === "audio"
          ? [{ name: "音频素材", extensions: ["mp3", "m4a", "aac", "wav", "flac", "ogg", "opus", "wma", "aiff", "aif", "caf"] }]
          : [{ name: "视频素材", extensions: ["mp4", "mov", "m4v", "mkv", "avi", "webm", "ts", "mts", "m2ts", "mpg", "mpeg", "m2v", "vob", "3gp", "3g2", "flv", "f4v", "wmv", "asf", "mxf", "ogv", "rm", "rmvb", "divx", "dv", "qt", "mod", "tod"] }]
    };
    const owner = getEventWindow(event);
    const result = owner ? await dialog.showOpenDialog(owner, options) : await dialog.showOpenDialog(options);
    return result.canceled ? [] : result.filePaths;
  });

  ipcMain.handle("dialog:select-video-folder-files", async (event) => {
    const options: OpenDialogOptions = {
      properties: ["openDirectory"]
    };
    const owner = getEventWindow(event);
    const result = owner ? await dialog.showOpenDialog(owner, options) : await dialog.showOpenDialog(options);
    if (result.canceled || !result.filePaths[0]) {
      return [];
    }
    return scanVideoFiles(result.filePaths[0]);
  });

  ipcMain.handle("assets:probe-files", async (_event, filePaths: string[], kind: AssetKind) => {
    const assets: AssetInfo[] = filePaths.map((filePath) => ({
      id: assetId(filePath),
      path: filePath,
      name: path.basename(filePath),
      kind
    }));
    return Promise.all(assets.map((asset) => probeAsset(asset)));
  });

  ipcMain.handle("project:create-manual", async (_event, outputDir: string) => {
    const config: MixProjectConfig = {
      projectDir: outputDir,
      outputDir,
      combinationAlgorithmVersion: CURRENT_COMBINATION_ALGORITHM_VERSION,
      qualityCheck: true,
      workflowTitle: path.basename(outputDir),
      slots: [],
      bgmAssets: [],
      bgmRange: {
        fadeInSeconds: 0,
        fadeOutSeconds: 2
      },
      bgmTracks: [
        {
          id: "bgm_1",
          name: "BGM 1",
          assets: [],
          range: {
            fadeInSeconds: 0,
            fadeOutSeconds: 2
          },
          sortOrder: 0
        }
      ],
      maxCombinations: 100,
      outputNamePattern: "成品",
      exportMode: "video",
      sourceVolume: 1,
      bgmVolume: 1,
      videoProfile: {
        codec: "h264",
        audioCodec: "aac",
        preset: "fast",
        crf: 20,
        canvasMode: "original",
        frameRate: 30
      },
      exportTarget: "local",
      draftSlots: []
    };
    return { config, combinations: [], warnings: [] };
  });

  ipcMain.handle("project:build-combinations", async (_event, config: MixProjectConfig) => {
    return createCombinations(
      config.slots,
      config.bgmAssets,
      config.outputDir,
      config.maxCombinations ?? 100,
      config.outputNamePattern,
      config.bgmTracks,
      config.combinationAlgorithmVersion,
      config
    );
  });

  ipcMain.handle("project:scan", async (_event, projectDir: string, templateDraftPath?: string) => {
    return scanProject(projectDir, templateDraftPath);
  });

  ipcMain.handle("job:start", async (event, taskId: string, config: MixProjectConfig) => {
    const runtime = getTaskRuntime(event, taskId);
    if (isActiveMixSnapshot(runtime.remoteMixClient.getSnapshot())) {
      throw new Error("当前标签正在服务器混剪，请完成或停止后再切换到本地混剪。");
    }
    runtime.cloudRun = undefined;
    runtime.currentConfig = config;
    const monitorStart = getCurrentWorkflowUploader().then((uploader) => runtime.monitorClient.start(taskId, config, "local", uploader));
    const snapshot = await runtime.jobManager.start(config);
    void monitorStart.then(() => runtime.monitorClient.reportLocalJob(runtime.jobManager.getSnapshot(), config));
    return snapshot;
  });

  ipcMain.handle("remote:get-settings", async (event, taskId: string) => getTaskRuntime(event, taskId).remoteMixClient.getSettingsView());
  ipcMain.handle("remote:save-settings", async (event, taskId: string, settings: RemoteMixSettings) => getTaskRuntime(event, taskId).remoteMixClient.saveSettings(settings));
  ipcMain.handle("remote:test-server", async (event, taskId: string) => getTaskRuntime(event, taskId).remoteMixClient.testConnection());
  ipcMain.handle("remote:start", async (event, taskId: string, config: MixProjectConfig) => {
    const runtime = getTaskRuntime(event, taskId);
    if (isActiveMixSnapshot(runtime.jobManager.getSnapshot())) {
      throw new Error("当前标签正在本地混剪，请完成或停止后再切换到服务器混剪。");
    }
    runtime.cloudRun = undefined;
    runtime.currentConfig = config;
    await runtime.monitorClient.start(taskId, config, "server", await getCurrentWorkflowUploader());
    try {
      return await runtime.remoteMixClient.start(config, runtime.monitorClient);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await runtime.monitorClient.update({
        stage: "failed",
        status: "failed",
        error: message,
        progress: { message },
        finishedAt: new Date().toISOString()
      });
      throw error;
    }
  });
  ipcMain.handle("remote:pause", async (event, taskId: string) => getTaskRuntime(event, taskId).remoteMixClient.pause());
  ipcMain.handle("remote:resume", async (event, taskId: string) => getTaskRuntime(event, taskId).remoteMixClient.resume());
  ipcMain.handle("remote:stop", async (event, taskId: string) => getTaskRuntime(event, taskId).remoteMixClient.stop());
  ipcMain.handle("remote:retry", async (event, taskId: string) => getTaskRuntime(event, taskId).remoteMixClient.retryFailures());
  ipcMain.handle("remote:resume-download", async (event, taskId: string, outputDir?: string) =>
    getTaskRuntime(event, taskId).remoteMixClient.resumeDownload(outputDir));
  ipcMain.handle("remote:get", async (event, taskId: string) => getTaskRuntime(event, taskId).remoteMixClient.getSnapshot());
  ipcMain.handle("job:pause", async (event, taskId: string) => getTaskRuntime(event, taskId).jobManager.pause());
  ipcMain.handle("job:resume", async (event, taskId: string) => getTaskRuntime(event, taskId).jobManager.resume());
  ipcMain.handle("job:stop", async (event, taskId: string) => getTaskRuntime(event, taskId).jobManager.stop());
  ipcMain.handle("job:retry-failures", async (event, taskId: string) => getTaskRuntime(event, taskId).jobManager.retryFailures());
  ipcMain.handle("job:get", async (event, taskId: string) => getTaskRuntime(event, taskId).jobManager.getSnapshot());
  ipcMain.handle("task:dispose", async (event, taskId: string) => {
    const runtimeKey = getRuntimeKey(event.sender, taskId);
    const runtime = taskRuntimes.get(runtimeKey);
    if (!runtime) return;
    if (cloudUploadPauseGates.has(runtimeKey)) {
      throw new Error("云管家上传仍在进行，请等待上传完成后再关闭任务标签");
    }
    if (isActiveMixSnapshot(runtime.jobManager.getSnapshot()) || isActiveMixSnapshot(runtime.remoteMixClient.getSnapshot())) {
      throw new Error("任务仍在运行，不能关闭任务标签");
    }
    uploadQueue.release(runtimeKey);
    taskRuntimes.delete(runtimeKey);
  });

  ipcMain.handle("shell:reveal-path", async (_event, targetPath: string) => {
    await shell.openPath(targetPath);
  });

  ipcMain.handle("shell:open-external", async (_event, url: string) => {
    if (!/^https:\/\/github\.com\/PinkBoyhi\/batch-mix-cut\/releases\/?/i.test(url)) {
      throw new Error("只允许打开本项目的 GitHub 发布页面");
    }
    await shell.openExternal(url);
  });

  ipcMain.handle("update:check", async (event, taskId: string) => {
    const source = await getTaskRuntime(event, taskId).remoteMixClient.getUpdateSource();
    return updateManager.check(source);
  });
  ipcMain.handle("update:download-and-install", async (event, taskId: string) => {
    if (hasActiveDesktopWork()) {
      throw new Error("还有混剪、传输或云管家上传任务在进行，请等待完成或停止后再更新");
    }
    const source = await getTaskRuntime(event, taskId).remoteMixClient.getUpdateSource();
    return updateManager.downloadAndInstall(source);
  });
  ipcMain.handle("update:get-status", async () => updateManager.getSnapshot());
  ipcMain.handle("update:get-release-notes", async () => updateManager.getReleaseNotes());

  ipcMain.handle("cloud:get-settings", async () => cloudClient.getSettingsView());
  ipcMain.handle("cloud:save-settings", async (_event, settings: CloudSettings) => {
    const next = await cloudClient.saveSettings(settings);
    broadcastCloudSettings(next);
    return next;
  });
  ipcMain.handle("cloud:logout", async () => {
    const next = await cloudClient.logout();
    broadcastCloudSettings(next);
    return next;
  });
  ipcMain.handle("cloud:publish-profiles", async () => cloudPublishProfileStore.list());
  ipcMain.handle("cloud:save-publish-profile", async (_event, profile: CloudPublishProfileInput) => cloudPublishProfileStore.save(profile));
  ipcMain.handle("cloud:delete-publish-profile", async (_event, profileId: string) => cloudPublishProfileStore.delete(profileId));
  ipcMain.handle("cloud:test-connection", async () => {
    try {
      return await cloudClient.testConnection();
    } finally {
      broadcastCloudSettings(await cloudClient.getSettingsView());
    }
  });
  ipcMain.handle("cloud:capture-upload-token", async (event, loginUrl?: string) => {
    await captureCloudUploadToken(loginUrl, getEventWindow(event));
    try {
      await cloudClient.checkUploadConnection();
      return await cloudClient.getSettingsView();
    } finally {
      broadcastCloudSettings(await cloudClient.getSettingsView());
    }
  });
  ipcMain.handle("cloud:verify-phone", async (_event, phone: string) => {
    const next = await cloudClient.verifyPhone(phone);
    broadcastCloudSettings(next);
    return next;
  });
  ipcMain.handle("cloud:list-videos", async (_event, query: CloudVideoListQuery) => cloudClient.listVideos(query));
  ipcMain.handle("cloud:list-video-types", async (_event, videoType?: number) => cloudClient.listVideoTypes(videoType));
  ipcMain.handle("cloud:list-video-labels", async (_event, query?: { oneLevelTypeId?: number; twoLevelTypeIds?: string; videoType?: number }) => {
    return cloudClient.listVideoLabels(query);
  });
  ipcMain.handle("cloud:get-raw-url", async (_event, videoId: number, isInner: 0 | 1) => {
    return cloudClient.getRawUrl(videoId, isInner);
  });
  ipcMain.handle("cloud:get-upload-ledger", async (_event, outputDir: string, localPaths: string[]) => {
    const account = (await cloudClient.getSettingsView()).accountKey;
    if (!account) return [];
    const records = await uploadLedger(account).load(outputDir, localPaths);
    const found = new Set(records.map(entry => entry.localPath));
    const missing = localPaths.filter(file => !found.has(file));
    if (!missing.length) return records;
    const legacy = await legacyLedger.load(outputDir, missing);
    return [...records, ...legacy.map(entry => ({ ...entry, legacy: true }))];
  });
  ipcMain.handle("cloud:queue-list", async (event, taskId: string) =>
    uploadQueue.list((await cloudClient.getSettingsView()).accountKey, getRuntimeKey(event.sender, taskId)));
  ipcMain.handle("cloud:queue-save", async (event, taskId: string, account: string, draft: CloudUploadTaskInput) => {
    if (!account || account !== (await cloudClient.getSettingsView()).accountKey) throw new Error("请切回原云管家账号");
    getTaskRuntime(event, taskId);
    const owner = getRuntimeKey(event.sender, taskId);
    const saved = await uploadQueue.save(account, owner, draft);
    if (event.sender.isDestroyed() || !taskRuntimes.has(owner)) uploadQueue.release(owner);
    return saved;
  });
  ipcMain.handle("cloud:queue-restore", async (event, taskId: string, id: string) => {
    getTaskRuntime(event, taskId);
    const owner = getRuntimeKey(event.sender, taskId);
    const restored = await uploadQueue.restore((await cloudClient.getSettingsView()).accountKey, id, owner);
    if (event.sender.isDestroyed() || !taskRuntimes.has(owner)) uploadQueue.release(owner);
    return restored;
  });
  ipcMain.handle("cloud:queue-remove", async (event, taskId: string, id: string) =>
    uploadQueue.remove((await cloudClient.getSettingsView()).accountKey, id, getRuntimeKey(event.sender, taskId)));
  ipcMain.handle("cloud:queue-release", (event, taskId: string) =>
    uploadQueue.release(getRuntimeKey(event.sender, taskId)));
  ipcMain.handle("cloud:report-wait", async (event, taskId: string, message: string) => {
    const runtime = taskRuntimes.get(getRuntimeKey(event.sender, taskId));
    if (!runtime?.monitorClient.id || !message?.trim()) return;
    await runtime.monitorClient.update({
      stage: "cloud_upload", status: "active", succeededVideos: 0,
      progress: { message: message.slice(0, 160), current: 0, percent: 0, unit: "videos" }
    });
  });
  ipcMain.handle("cloud:import-videos", async (event, taskId: string, outputDir: string, videos: CloudImportVideo[], run: CloudPublishRun) => {
    const runtime = getTaskRuntime(event, taskId);
    const monitor = await ensureCloudWorkflow(runtime, taskId, run);
    const cloudUploadLedgerStore = uploadLedger(run.accountKey);
    await runtime.monitorClient.update({
      stage: "cloud_processing",
      status: "active",
      totalVideos: run.total,
      progress: { current: 0, total: run.total, percent: 0, unit: "videos", message: "正在提交云管家处理" }
    });
    try {
      await uploadQueue.beforeBatch(run.accountKey, run.queueId, getRuntimeKey(event.sender, taskId), videos, run.confirmedRetry);
      await uploadQueue.pending(run.accountKey, run.queueId, videos);
      await cloudUploadLedgerStore.recordPendingImport(outputDir, videos);
      const importJob = await cloudClient.importVideos(videos, run.accountKey);
      await uploadQueue.receipt(run.accountKey, run.queueId, videos, importJob);
      await cloudUploadLedgerStore.recordImportSubmission(outputDir, videos, importJob).catch(() => {
        importJob.ledgerWarning = "上传记录保存失败，重新打开前请核对云管家入库情况。";
      });
      startCloudResultMonitor(event.sender, taskId, runtime, monitor, run, videos.map((video) => video.videoName), importJob);
      return importJob;
    } catch (error) {
      await reportCloudFailure(event.sender, taskId, runtime, error);
      throw error;
    }
  });
  ipcMain.handle("cloud:upload-local-videos", async (event, taskId: string, outputDir: string, videos: CloudLocalUploadVideo[], run: CloudPublishRun) => {
    const runtime = getTaskRuntime(event, taskId);
    const runtimeKey = getRuntimeKey(event.sender, taskId);
    if (cloudUploadPauseGates.has(runtimeKey)) {
      throw new Error("当前任务已有云管家上传正在进行");
    }
    const pauseGate = new CloudUploadPauseGate();
    cloudUploadPauseGates.set(runtimeKey, pauseGate);
    const videoNames = videos.map((video) => video.videoName);
    const videoStates: WorkflowVideoResult[] = videoNames.map((videoName) => ({ videoName, status: "pending" }));
    let ledgerWarning: string | undefined;
    const warnAboutLedger = () => {
      ledgerWarning = "上传记录保存失败，重新打开前请核对云管家入库情况。";
    };
    try {
      const monitor = await ensureCloudWorkflow(runtime, taskId, run);
      const cloudUploadLedgerStore = uploadLedger(run.accountKey);
      await uploadQueue.beforeBatch(run.accountKey, run.queueId, runtimeKey, videos, run.confirmedRetry);
      const result = await cloudClient.uploadLocalVideos(videos, (progress) => {
        const currentVideo = videoStates[progress.index];
        if (currentVideo && progress.phase !== "paused" && progress.phase !== "resumed") {
          currentVideo.status = progress.phase === "uploaded"
            ? "processing"
            : progress.phase === "failed"
              ? "failed"
              : "uploading";
          currentVideo.message = progress.message ?? (progress.phase === "preparing"
            ? "正在准备上传"
            : progress.phase === "uploaded"
              ? "上传完成，等待提交"
              : progress.phase === "failed"
                ? "上传失败，等待重试"
                : "正在上传");
          currentVideo.bytesUploaded = progress.bytesUploaded;
          currentVideo.bytesTotal = progress.bytesTotal;
        }
        const completed = ["uploaded", "failed"].includes(progress.phase) ? progress.index + 1 : progress.index;
        const update: CloudUploadProgress = {
          taskId,
          queueId: run.queueId,
          stage: progress.phase === "submitting" ? "processing" : progress.phase === "paused" ? "paused" : "uploading",
          current: completed,
          total: progress.total,
          message: progress.message ?? (progress.phase === "submitting"
            ? "成片上传完成，正在提交云管家处理"
            : `正在上传 ${Math.min(progress.index + 1, progress.total)}/${progress.total}：${progress.videoName}`),
          bytesUploaded: progress.bytesUploaded,
          bytesTotal: progress.bytesTotal,
          localPath: progress.localPath,
          uploadedUrl: progress.uploadedUrl,
          videos: structuredClone(videoStates)
        };
        if (!event.sender.isDestroyed()) event.sender.send("cloud:progress", update);
        void runtime.monitorClient.update({
          stage: progress.phase === "submitting" ? "cloud_processing" : "cloud_upload",
          status: "active",
          totalVideos: run.total,
          progress: progress.bytesTotal
            ? { current: progress.bytesUploaded ?? 0, total: progress.bytesTotal, unit: "bytes", message: update.message }
            : { current: completed, total: progress.total, unit: "videos", message: update.message },
          videos: update.videos
        }, progress.phase === "uploading");
      }, {
        accountKey: run.accountKey,
        isPauseRequested: () => pauseGate.isPauseRequested(),
        waitUntilResumed: () => pauseGate.waitUntilResumed(),
        isStopped: () => event.sender.isDestroyed(),
        beforeSubmit: async (payload) => {
          await uploadQueue.beforeBatch(run.accountKey, run.queueId, runtimeKey, payload);
          await uploadQueue.pending(run.accountKey, run.queueId, payload);
          await cloudUploadLedgerStore.recordPendingImport(outputDir, payload);
        },
        onUploaded: async (video, uploaded) => {
          await uploadQueue.uploaded(run.accountKey, run.queueId, video.localPath, uploaded.url);
          await cloudUploadLedgerStore.recordLocalUpload(outputDir, [video], { uploaded: [uploaded] }).catch(warnAboutLedger);
        }
      });
      if (result.requiresUploadAuthorization) broadcastCloudSettings(await cloudClient.getSettingsView());
      if (result.importJob) {
        await uploadQueue.receipt(run.accountKey, run.queueId, result.uploaded, result.importJob);
      }
      await uploadQueue.recordSkipped(run.accountKey, run.queueId, result.skipped);
      await cloudUploadLedgerStore.recordLocalUpload(outputDir, videos, result).catch(warnAboutLedger);
      if (ledgerWarning) result.ledgerWarning = ledgerWarning;
      if (result.importJob) {
        startCloudResultMonitor(event.sender, taskId, runtime, monitor, run,
          result.uploaded.map((video) => video.videoName), result.importJob,
          result.skipped?.map((item) => ({ videoName: item.videoName, status: "failed", message: "文件未上传" })));
      } else {
        runtime.cloudRun = undefined;
        const message = result.submissionError ?? "成片已上传，但未能提交云管家导入";
        await runtime.monitorClient.update({
          stage: "attention",
          status: "attention",
          error: message,
          progress: { current: result.uploaded.length, total: videos.length, unit: "videos", message },
          totalVideos: run.total,
          succeededVideos: 0,
          failedVideos: result.skipped?.length ?? 0,
          videos: structuredClone(videoStates)
        });
      }
      return result;
    } catch (error) {
      await reportCloudFailure(event.sender, taskId, runtime, error, videoStates);
      throw error;
    } finally {
      if (cloudUploadPauseGates.get(runtimeKey) === pauseGate) {
        cloudUploadPauseGates.delete(runtimeKey);
      }
      pauseGate.resume();
    }
  });
  ipcMain.handle("cloud:pause-upload", (event, taskId: string) => {
    const gate = cloudUploadPauseGates.get(getRuntimeKey(event.sender, taskId));
    return gate?.requestPause() ?? "idle";
  });
  ipcMain.handle("cloud:resume-upload", (event, taskId: string) => {
    const gate = cloudUploadPauseGates.get(getRuntimeKey(event.sender, taskId));
    return gate?.resume() ?? "idle";
  });
  ipcMain.handle("cloud:query-import-result", async (_event, requestId: string, pageNo = 1, pageSize = 20, queueId?: string) => {
    const account = (await cloudClient.getSettingsView()).accountKey;
    const page = await cloudClient.queryImportResult(requestId, pageNo, pageSize, account);
    if (queueId) {
      await uploadQueue.settle(account, queueId, requestId, page.list.map(row => ({
        videoName: row.videoName, message: row.msg, status: row.status === 10 ? "success" : row.status === 20 ? "failed" : "processing"
      })));
    }
    return page;
  });
}

function isActiveMixSnapshot(snapshot: BatchJobSnapshot): boolean {
  return ["queued", "running", "paused", "stopping"].includes(snapshot.status);
}

function hasActiveDesktopWork(): boolean {
  if (cloudUploadPauseGates.size > 0) return true;
  for (const runtime of taskRuntimes.values()) {
    if (isActiveMixSnapshot(runtime.jobManager.getSnapshot()) || isActiveMixSnapshot(runtime.remoteMixClient.getSnapshot())) return true;
  }
  return false;
}

async function ensureCloudWorkflow(runtime: TaskRuntime, taskId: string, run: CloudPublishRun): Promise<CloudRunMonitor> {
  const settings = await cloudClient.getSettingsView();
  if (!run.accountKey || run.accountKey !== settings.accountKey) {
    throw new Error("云管家账号已变更，请核对后继续发布。");
  }
  if (runtime.cloudRun?.id === run.id) return runtime.cloudRun;
  const monitor = new CloudRunMonitor(run.id, run.total, run.held);
  runtime.cloudRun = monitor;
  const uploader = await getCurrentWorkflowUploader();
  if (!runtime.monitorClient.id) {
    const displayName = runtime.currentConfig
      ? path.basename(runtime.currentConfig.outputDir) || "云管家发布任务"
      : `云管家上传 ${new Date().toLocaleString("zh-CN", { hour12: false })}`;
    await runtime.monitorClient.startCloudOnly(taskId, displayName, run.total, uploader);
  } else {
    await runtime.monitorClient.update({ ...uploader, succeededVideos: 0, failedVideos: 0, error: "", cloudRequestId: "" });
  }
  return monitor;
}

async function getCurrentWorkflowUploader(): Promise<{ uploaderName?: string; uploaderLogin?: string }> {
  const settings = await cloudClient.getSettingsView().catch(() => undefined);
  return {
    uploaderName: settings?.accountName || undefined,
    uploaderLogin: settings?.accountLogin || undefined
  };
}

function startCloudResultMonitor(
  webContents: WebContents,
  taskId: string,
  runtime: TaskRuntime,
  monitor: CloudRunMonitor,
  run: CloudPublishRun,
  videoNames: string[],
  importJob: CloudImportJob,
  skipped?: WorkflowVideoResult[]
): void {
  monitor.register(importJob, videoNames, skipped);
  void runtime.monitorClient.update({
    stage: "cloud_processing",
    status: "active",
    cloudRequestId: importJob.requestId,
    totalVideos: monitor.total,
    progress: { current: 0, total: monitor.total, percent: 0, unit: "videos", message: "云管家正在处理成片" }
  });
  void monitorCloudImport({
    requestId: importJob.requestId,
    videoNames,
    importJob,
    query: async (requestId, pageNo, pageSize) => {
      return cloudClient.queryImportResult(requestId, pageNo, pageSize, run.accountKey);
    },
    onUpdate: async (batch) => {
      const settledRows = batch.succeeded || batch.failed
        ? await uploadQueue.settle(run.accountKey, run.queueId, importJob.requestId, batch.videos).catch(() => [])
        : [];
      if (!webContents.isDestroyed()) {
        webContents.send("cloud:progress", {
          taskId,
          queueId: run.queueId,
          settledRows,
          requestId: importJob.requestId,
          stage: batch.status === "processing" ? "processing" : batch.status === "attention" ? "attention" : batch.status === "failed" ? "failed" : "completed",
          current: batch.succeeded + batch.failed,
          total: videoNames.length,
          message: batch.message,
          videos: batch.videos
        } satisfies CloudUploadProgress);
      }
      if (runtime.cloudRun !== monitor) return;
      const update = monitor.record(importJob.requestId, batch);
      if (!update) return;
      const terminal = update.status !== "processing";
      const workflowStatus = update.status === "processing" ? "active" : update.status;
      const workflowStage = update.status === "processing"
        ? "cloud_processing"
        : update.status === "attention"
          ? "attention"
          : update.status === "failed"
            ? "failed"
            : "completed";
      await runtime.monitorClient.update({
        stage: workflowStage,
        status: workflowStatus,
        cloudRequestId: importJob.requestId,
        progress: {
          current: update.succeeded + update.failed,
          total: monitor.total,
          percent: terminal && update.status !== "attention" ? 100 : undefined,
          unit: "videos",
          message: update.message
        },
        totalVideos: monitor.total,
        succeededVideos: update.succeeded,
        failedVideos: update.failed,
        error: ["failed", "attention"].includes(update.status) ? update.message : undefined,
        finishedAt: terminal ? new Date().toISOString() : undefined,
        videos: update.videos.slice(0, 50)
      });
      if (terminal && runtime.cloudRun === monitor) {
        runtime.cloudRun = undefined;
        runtime.monitorClient.reset();
      }
    }
  }).catch((error) => {
    if (runtime.cloudRun === monitor) return reportCloudFailure(webContents, taskId, runtime, error);
  });
}

async function reportCloudFailure(
  webContents: WebContents,
  taskId: string,
  runtime: TaskRuntime,
  error: unknown,
  videos?: WorkflowVideoResult[]
): Promise<void> {
  runtime.cloudRun = undefined;
  const message = error instanceof Error ? error.message : String(error);
  await runtime.monitorClient.update({
    stage: "failed",
    status: "failed",
    error: message,
    progress: { message },
    finishedAt: new Date().toISOString(),
    videos
  });
  if (!webContents.isDestroyed()) {
    webContents.send("cloud:progress", {
      taskId,
      stage: "failed",
      current: 0,
      total: videos?.length ?? 0,
      message,
      videos
    } satisfies CloudUploadProgress);
  }
  runtime.monitorClient.reset();
}

async function captureCloudUploadToken(loginUrl?: string, parentWindow?: BrowserWindow): Promise<CloudSettingsView> {
  const settings = await cloudClient.getSettingsView();
  const startUrl = normalizeLoginUrl(loginUrl || DEFAULT_CLOUD_LOGIN_URL);

  return new Promise<CloudSettingsView>((resolve, reject) => {
    const captureWindow = new BrowserWindow({
      width: 1180,
      height: 820,
      title: "登录云管家以自动获取上传授权",
      parent: parentWindow ?? mainWindow,
      modal: false,
      show: true,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        partition: `persist:yunguanjia-token-${Date.now()}`
      }
    });

    let settled = false;
    const session = captureWindow.webContents.session;
    const timeout = setTimeout(() => {
      finish(undefined, new Error("自动获取上传授权超时：请在弹出的云管家窗口登录后进入视频上传页。"));
    }, 5 * 60 * 1000);

    const finish = (token?: string, error?: Error, requestUrl?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      session.webRequest.onBeforeSendHeaders(null);
      if (!captureWindow.isDestroyed()) {
        captureWindow.close();
      }
      if (error) {
        reject(error);
        return;
      }
      const uploadBaseUrl = requestUrl ? new URL(requestUrl).origin : settings.uploadBaseUrl || DEFAULT_CLOUD_UPLOAD_BASE_URL;
      cloudClient
        .saveSettings({
          baseUrl: settings.baseUrl,
          companyKey: settings.companyKey,
          accountKey: settings.accountKey,
          accountName: settings.accountName,
          accountLogin: settings.accountLogin,
          uploadBaseUrl,
          uploadToken: token
        })
        .then(resolve, reject);
    };

    session.webRequest.onBeforeSendHeaders(
      {
        urls: ["https://*.sucaicloud.com/*", "https://*.zhishangsoft.com/*"]
      },
      (details, callback) => {
        const token = findHeader(details.requestHeaders, "token");
        if (token && token.length > 10 && isUsefulCloudRequest(details.url)) {
          finish(token, undefined, details.url);
        }
        callback({ requestHeaders: details.requestHeaders });
      }
    );

    captureWindow.on("closed", () => {
      finish(undefined, new Error("已关闭云管家登录窗口，未获取到上传授权。"));
    });
    void captureWindow.loadURL(startUrl).catch((error) => finish(undefined, error));
  });
}

function findHeader(headers: Record<string, string | string[] | undefined>, headerName: string): string | undefined {
  const matchedKey = Object.keys(headers).find((key) => key.toLowerCase() === headerName.toLowerCase());
  const value = matchedKey ? headers[matchedKey] : undefined;
  return Array.isArray(value) ? value[0] : value;
}

function isUsefulCloudRequest(urlString: string): boolean {
  try {
    const url = new URL(urlString);
    return (
      /sucaicloud\.com$/i.test(url.hostname) ||
      /zhishangsoft\.com$/i.test(url.hostname)
    ) && !url.pathname.includes("/openapi/");
  } catch {
    return false;
  }
}

function normalizeLoginUrl(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return DEFAULT_CLOUD_LOGIN_URL;
  return /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
}

async function scanVideoFiles(dir: string): Promise<string[]> {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries.sort((left, right) => naturalCompare(left.name, right.name))) {
    const filePath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await scanVideoFiles(filePath)));
    } else if (entry.isFile() && isVideoFile(filePath)) {
      files.push(filePath);
    }
  }
  return files;
}
