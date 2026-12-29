const { contextBridge, ipcRenderer } = require("electron");

const api = {
  selectDirectory: () => ipcRenderer.invoke("dialog:select-directory"),
  selectFiles: (kind) => ipcRenderer.invoke("dialog:select-files", kind),
  selectVideoFolderFiles: () => ipcRenderer.invoke("dialog:select-video-folder-files"),
  probeFiles: (filePaths, kind) => ipcRenderer.invoke("assets:probe-files", filePaths, kind),
  createManualProject: (outputDir) => ipcRenderer.invoke("project:create-manual", outputDir),
  buildCombinations: (config) => ipcRenderer.invoke("project:build-combinations", config),
  scanProject: (projectDir, templateDraftPath) => ipcRenderer.invoke("project:scan", projectDir, templateDraftPath),
  startJob: (taskId, config) => ipcRenderer.invoke("job:start", taskId, config),
  startRemoteJob: (taskId, config) => ipcRenderer.invoke("remote:start", taskId, config),
  pauseRemoteJob: (taskId) => ipcRenderer.invoke("remote:pause", taskId),
  resumeRemoteJob: (taskId) => ipcRenderer.invoke("remote:resume", taskId),
  stopRemoteJob: (taskId) => ipcRenderer.invoke("remote:stop", taskId),
  retryRemoteFailures: (taskId) => ipcRenderer.invoke("remote:retry", taskId),
  resumeRemoteDownload: (taskId, outputDir) => ipcRenderer.invoke("remote:resume-download", taskId, outputDir),
  getRemoteJob: (taskId) => ipcRenderer.invoke("remote:get", taskId),
  getRemoteMixSettings: (taskId) => ipcRenderer.invoke("remote:get-settings", taskId),
  saveRemoteMixSettings: (taskId, settings) => ipcRenderer.invoke("remote:save-settings", taskId, settings),
  testRemoteMixServer: (taskId) => ipcRenderer.invoke("remote:test-server", taskId),
  pauseJob: (taskId) => ipcRenderer.invoke("job:pause", taskId),
  resumeJob: (taskId) => ipcRenderer.invoke("job:resume", taskId),
  stopJob: (taskId) => ipcRenderer.invoke("job:stop", taskId),
  retryFailures: (taskId) => ipcRenderer.invoke("job:retry-failures", taskId),
  getJob: (taskId) => ipcRenderer.invoke("job:get", taskId),
  disposeTask: (taskId) => ipcRenderer.invoke("task:dispose", taskId),
  revealPath: (targetPath) => ipcRenderer.invoke("shell:reveal-path", targetPath),
  openExternal: (url) => ipcRenderer.invoke("shell:open-external", url),
  checkForUpdates: (taskId) => ipcRenderer.invoke("update:check", taskId),
  downloadAndInstallUpdate: (taskId) => ipcRenderer.invoke("update:download-and-install", taskId),
  getUpdateStatus: () => ipcRenderer.invoke("update:get-status"),
  getUpdateReleaseNotes: () => ipcRenderer.invoke("update:get-release-notes"),
  onUpdateStatus: (callback) => {
    const listener = (_event, snapshot) => callback(snapshot);
    ipcRenderer.on("update:status", listener);
    return () => ipcRenderer.removeListener("update:status", listener);
  },
  getCloudSettings: () => ipcRenderer.invoke("cloud:get-settings"),
  saveCloudSettings: (settings) => ipcRenderer.invoke("cloud:save-settings", settings),
  logoutCloudAccount: () => ipcRenderer.invoke("cloud:logout"),
  onCloudSettingsUpdate: (callback) => {
    const listener = (_event, settings) => callback(settings);
    ipcRenderer.on("cloud:settings-update", listener);
    return () => ipcRenderer.removeListener("cloud:settings-update", listener);
  },
  getCloudPublishProfiles: () => ipcRenderer.invoke("cloud:publish-profiles"),
  saveCloudPublishProfile: (profile) => ipcRenderer.invoke("cloud:save-publish-profile", profile),
  deleteCloudPublishProfile: (profileId) => ipcRenderer.invoke("cloud:delete-publish-profile", profileId),
  testCloudConnection: () => ipcRenderer.invoke("cloud:test-connection"),
  captureCloudUploadToken: (loginUrl) => ipcRenderer.invoke("cloud:capture-upload-token", loginUrl),
  verifyCloudPhone: (phone) => ipcRenderer.invoke("cloud:verify-phone", phone),
  listCloudVideos: (query) => ipcRenderer.invoke("cloud:list-videos", query),
  listCloudVideoTypes: (videoType) => ipcRenderer.invoke("cloud:list-video-types", videoType),
  listCloudVideoLabels: (query) => ipcRenderer.invoke("cloud:list-video-labels", query),
  getCloudRawUrl: (videoId, isInner) => ipcRenderer.invoke("cloud:get-raw-url", videoId, isInner),
  getCloudUploadLedger: (outputDir, localPaths) => ipcRenderer.invoke("cloud:get-upload-ledger", outputDir, localPaths),
  listUploadTasks: (taskId) => ipcRenderer.invoke("cloud:queue-list", taskId),
  saveUploadTask: (taskId, account, draft) => ipcRenderer.invoke("cloud:queue-save", taskId, account, draft),
  restoreUploadTask: (taskId, id) => ipcRenderer.invoke("cloud:queue-restore", taskId, id),
  removeUploadTask: (taskId, id) => ipcRenderer.invoke("cloud:queue-remove", taskId, id),
  releaseUploadTask: (taskId) => ipcRenderer.invoke("cloud:queue-release", taskId),
  reportCloudWait: (taskId, message) => ipcRenderer.invoke("cloud:report-wait", taskId, message),
  importCloudVideos: (taskId, outputDir, videos, run) => ipcRenderer.invoke("cloud:import-videos", taskId, outputDir, videos, run),
  uploadCloudLocalVideos: (taskId, outputDir, videos, run) => ipcRenderer.invoke("cloud:upload-local-videos", taskId, outputDir, videos, run),
  pauseCloudUpload: (taskId) => ipcRenderer.invoke("cloud:pause-upload", taskId),
  resumeCloudUpload: (taskId) => ipcRenderer.invoke("cloud:resume-upload", taskId),
  queryCloudImportResult: (requestId, pageNo, pageSize, queueId) =>
    ipcRenderer.invoke("cloud:query-import-result", requestId, pageNo, pageSize, queueId),
  onJobUpdate: (callback) => {
    const listener = (_event, snapshot) => callback(snapshot);
    ipcRenderer.on("job:update", listener);
    return () => ipcRenderer.removeListener("job:update", listener);
  },
  onCloudProgress: (callback) => {
    const listener = (_event, update) => callback(update);
    ipcRenderer.on("cloud:progress", listener);
    return () => ipcRenderer.removeListener("cloud:progress", listener);
  }
};

contextBridge.exposeInMainWorld("batchMix", api);
