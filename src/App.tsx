import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ChevronLeft,
  ChevronRight,
  CheckCircle2,
  Cloud,
  Download,
  Eye,
  FileText,
  FolderOpen,
  ListPlus,
  LogIn,
  LogOut,
  Music,
  Pause,
  Play,
  Plus,
  RotateCcw,
  Save,
  Shuffle,
  ShieldCheck,
  Search,
  Square,
  Trash2,
  UploadCloud,
  Video,
  Zap,
  X
} from "lucide-react";
import type {
  AssetInfo,
  BatchJobSnapshot,
  BgmTrack,
  CloudImportJob,
  CloudImportResult,
  CloudImportVideo,
  CloudLocalUploadJob,
  CloudUploadLedgerEntry,
  CloudNameMode,
  CloudLocalUploadVideo,
  CloudPublishMode,
  CloudPublishRun,
  CloudPublishProfile,
  CloudPublishProfileInput,
  CloudQueueRow,
  CloudUploadTask,
  CloudUploadTaskSummary,
  CloudSettingsView,
  CloudVideo,
  CloudVideoLabel,
  CloudVideoListQuery,
  CloudVideoRotation,
  CloudVideoType,
  CloudUploadProgress,
  CloudUploadPauseState,
  ExportTarget,
  ExportMode,
  JobStatus,
  MixExecutionTarget,
  MixCombination,
  MixProjectConfig,
  RemoteMixSettingsView,
  SegmentSlot,
  UpdateReleaseNotes,
  UpdateSnapshot
} from "./shared/types";
import {
  findRejectedCloudLabelIds,
  flattenSelectableCloudLabels,
  parseCloudLabelIds,
  reconcileCloudLabelIds
} from "./shared/cloudLabels";
import { splitCloudBatches } from "./shared/cloudBatches";

const emptyJob: BatchJobSnapshot = {
  id: "idle",
  status: "idle",
  total: 0,
  completed: 0,
  failed: 0,
  message: "等待开始",
  failures: []
};

const emptyCloudSettings: CloudSettingsView = {
  baseUrl: "",
  companyKey: "",
  hasCompanySecret: false,
  accountKey: "",
  accountName: "",
  accountLogin: "",
  uploadBaseUrl: "",
  hasUploadToken: false
};

const emptyUpdate: UpdateSnapshot = {
  status: "idle",
  message: "等待检查更新",
  currentVersion: "0.0.0"
};

const emptyRemoteMixSettings: RemoteMixSettingsView = {
  serverUrl: "http://10.0.0.133:8787",
  hasToken: false
};

function createTaskId(): string {
  return `task_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function isTaskInProgress(status: JobStatus): boolean {
  return ["queued", "running", "paused", "stopping"].includes(status);
}

type CloudImportRow = CloudQueueRow;

function heldForReview(row: CloudQueueRow): boolean {
  return Boolean(row.fileError || (row.reviewIssues?.length && !row.approved));
}

interface CloudBatchProgress {
  currentBatch: number;
  totalBatches: number;
  totalVideos: number;
  startIndex: number;
  endIndex: number;
}

interface VideoPreviewState {
  src: string;
  title: string;
  subtitle?: string;
}

interface TaskTab {
  id: string;
  title: string;
  status: JobStatus;
  restoreId?: string;
}

interface TaskWorkspaceProps {
  taskId: string;
  active: boolean;
  onCreateTaskTab: (restoreId?: string) => void;
  restoreId?: string;
  onTaskTitleChange: (taskId: string, title: string) => void;
  onTaskStatusChange: (taskId: string, status: JobStatus) => void;
}

export default function App() {
  const [tabs, setTabs] = useState<TaskTab[]>(() => [{ id: createTaskId(), title: "任务 1", status: "idle" }]);
  const [activeTabId, setActiveTabId] = useState(() => tabs[0].id);
  const [nextTaskNumber, setNextTaskNumber] = useState(2);

  function createTaskTab(restoreId?: string) {
    const newTab: TaskTab = {
      id: createTaskId(),
      title: `任务 ${nextTaskNumber}`,
      restoreId,
      status: "idle"
    };
    setTabs((currentTabs) => [...currentTabs, newTab]);
    setActiveTabId(newTab.id);
    setNextTaskNumber((currentNumber) => currentNumber + 1);
  }

  async function closeTaskTab(taskId: string) {
    const tabIndex = tabs.findIndex((tab) => tab.id === taskId);
    const tab = tabs[tabIndex];
    if (!tab || tabs.length === 1 || isTaskInProgress(tab.status)) {
      return;
    }
    const nextActiveTab = tabs[tabIndex - 1] ?? tabs[tabIndex + 1];
    try {
      await window.batchMix?.disposeTask(taskId);
    } catch {
      return;
    }
    setTabs((currentTabs) => currentTabs.filter((currentTab) => currentTab.id !== taskId));
    if (activeTabId === taskId && nextActiveTab) {
      setActiveTabId(nextActiveTab.id);
    }
  }

  const updateTaskTitle = useCallback((taskId: string, title: string) => {
    const nextTitle = title || "未命名任务";
    setTabs((currentTabs) => {
      const currentTab = currentTabs.find((tab) => tab.id === taskId);
      if (!currentTab || currentTab.title === nextTitle) {
        return currentTabs;
      }
      return currentTabs.map((tab) => (tab.id === taskId ? { ...tab, title: nextTitle } : tab));
    });
  }, []);

  const updateTaskStatus = useCallback((taskId: string, status: JobStatus) => {
    setTabs((currentTabs) => {
      const currentTab = currentTabs.find((tab) => tab.id === taskId);
      if (!currentTab || currentTab.status === status) {
        return currentTabs;
      }
      return currentTabs.map((tab) => (tab.id === taskId ? { ...tab, status } : tab));
    });
  }, []);

  return (
    <div className="task-tabs-shell">
      <nav className="task-tab-strip" aria-label="任务标签" role="tablist">
        <div className="task-tab-list">
          {tabs.map((tab) => {
            const isActive = tab.id === activeTabId;
            const closeDisabled = tabs.length === 1 || isTaskInProgress(tab.status);
            return (
              <div
                className={`task-tab task-tab-${tab.status}${isActive ? " active" : ""}`}
                key={tab.id}
              >
                <button
                  aria-selected={isActive}
                  className="task-tab-select"
                  onClick={() => setActiveTabId(tab.id)}
                  role="tab"
                  type="button"
                >
                  <span className="task-tab-status" />
                  <span className="task-tab-title">{tab.title}</span>
                </button>
                <button
                  className="task-tab-close"
                  disabled={closeDisabled}
                  onClick={() => void closeTaskTab(tab.id)}
                  title={isTaskInProgress(tab.status) ? "任务运行中，请先停止" : "关闭任务标签"}
                  type="button"
                >
                  <X size={15} />
                </button>
              </div>
            );
          })}
        </div>
        <button className="task-tab-add" onClick={() => createTaskTab()} title="新建任务标签" type="button">
          <Plus size={18} />
        </button>
      </nav>
      <div className="task-tab-content">
        {tabs.map((tab) => (
          <TaskWorkspace
            active={tab.id === activeTabId}
            key={tab.id}
            restoreId={tab.restoreId}
            onCreateTaskTab={createTaskTab}
            onTaskStatusChange={updateTaskStatus}
            onTaskTitleChange={updateTaskTitle}
            taskId={tab.id}
          />
        ))}
      </div>
    </div>
  );
}

function TaskWorkspace({
  taskId,
  restoreId,
  active,
  onCreateTaskTab,
  onTaskTitleChange,
  onTaskStatusChange
}: TaskWorkspaceProps) {
  const api = window.batchMix;
  const [config, setConfig] = useState<MixProjectConfig | undefined>();
  const [combinations, setCombinations] = useState<MixCombination[]>([]);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [job, setJob] = useState<BatchJobSnapshot>(emptyJob);
  const [startingJob, setStartingJob] = useState(false);
  const startLock = useRef(false);
  const configRevision = useRef(0);
  const [runCombinations, setRunCombinations] = useState<MixCombination[] | undefined>();
  const [mixExecutionTarget, setMixExecutionTarget] = useState<MixExecutionTarget>("local");
  const [activeMixExecutionTarget, setActiveMixExecutionTarget] = useState<MixExecutionTarget>("local");
  const [remoteMixSettings, setRemoteMixSettings] = useState<RemoteMixSettingsView>(emptyRemoteMixSettings);
  const [remoteServerUrl, setRemoteServerUrl] = useState(emptyRemoteMixSettings.serverUrl);
  const [remoteToken, setRemoteToken] = useState("");
  const [remoteStatus, setRemoteStatus] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [cloudSettings, setCloudSettings] = useState<CloudSettingsView>(emptyCloudSettings);
  const [cloudPhone, setCloudPhone] = useState("");
  const [cloudStatus, setCloudStatus] = useState<string | undefined>();
  const [cloudBusy, setCloudBusy] = useState(false);
  const [uploadTasks, setUploadTasks] = useState<CloudUploadTaskSummary[]>([]);
  const [queue, setQueue] = useState<{ id: string; title: string; account: string; outputDir: string }>();
  const [queueError, setQueueError] = useState("");
  const restoreStarted = useRef(false);
  const workspace = useRef<HTMLElement>(null);
  const publishLock = useRef(false);
  const lastCloudWait = useRef("");
  const [ledgerWarning, setLedgerWarning] = useState<string>();
  const [ledgerAccount, setLedgerAccount] = useState<string>();
  const [cloudUploadPauseState, setCloudUploadPauseState] = useState<CloudUploadPauseState>("idle");
  const [cloudVideos, setCloudVideos] = useState<CloudVideo[]>([]);
  const [cloudVideoTotal, setCloudVideoTotal] = useState(0);
  const [cloudVideoTypes, setCloudVideoTypes] = useState<CloudVideoType[]>([]);
  const [cloudVideoLabels, setCloudVideoLabels] = useState<CloudVideoLabel[]>([]);
  const [cloudQuery, setCloudQuery] = useState<CloudVideoListQuery>({
    pageNo: 1,
    pageSize: 20,
    isInner: 0,
    videoType: 0
  });
  const [cloudTargetSlot, setCloudTargetSlot] = useState("A");
  const [cloudImportRows, setCloudImportRows] = useState<CloudImportRow[]>([]);
  const rowPositions = useMemo(() => new Map(cloudImportRows.map((row, index) => [row.localPath, index])), [cloudImportRows]);
  const [cloudPublicUrlPrefix, setCloudPublicUrlPrefix] = useState("");
  const [cloudUrlBatch, setCloudUrlBatch] = useState("");
  const [autoCloudImportJobId, setAutoCloudImportJobId] = useState<string | undefined>();
  const [cloudSyncEnabled, setCloudSyncEnabled] = useState(true);
  const [cloudRotation, setCloudRotation] = useState<CloudVideoRotation>("none");
  const [cloudPublishMode, setCloudPublishMode] = useState<CloudPublishMode>("single");
  const [cloudNameMode, setCloudNameMode] = useState<CloudNameMode>("file");
  const [cloudCustomName, setCloudCustomName] = useState("");
  const [cloudNamePrefix, setCloudNamePrefix] = useState("");
  const [cloudImportMeta, setCloudImportMeta] = useState({
    videoType: 0,
    oneLevelTypeId: "",
    twoLevelTypeId: "",
    labelIds: "",
    videoRight: 0
  });
  const [cloudImportRequestId, setCloudImportRequestId] = useState("");
  const [cloudImportRequestIds, setCloudImportRequestIds] = useState<string[]>([]);
  const [cloudImportResults, setCloudImportResults] = useState<CloudImportResult[]>([]);
  const [cloudRowsJobId, setCloudRowsJobId] = useState<string | undefined>();
  const [cloudLedgerReadyJobId, setCloudLedgerReadyJobId] = useState<string | undefined>();
  const [cloudLedgerLoading, setCloudLedgerLoading] = useState(false);
  const [cloudBatchProgress, setCloudBatchProgress] = useState<CloudBatchProgress | undefined>();
  const [cloudPublishProfiles, setCloudPublishProfiles] = useState<CloudPublishProfile[]>([]);
  const [selectedCloudPublishProfileId, setSelectedCloudPublishProfileId] = useState("");
  const [cloudPublishProfileName, setCloudPublishProfileName] = useState("");
  const [updateSnapshot, setUpdateSnapshot] = useState<UpdateSnapshot>(emptyUpdate);
  const [releaseNotes, setReleaseNotes] = useState<UpdateReleaseNotes | undefined>();
  const [releaseNotesOpen, setReleaseNotesOpen] = useState(false);
  const [releaseNotesLoading, setReleaseNotesLoading] = useState(false);
  const [releaseNotesError, setReleaseNotesError] = useState<string | undefined>();
  const [videoPreview, setVideoPreview] = useState<VideoPreviewState | undefined>();
  const [videoPreviewError, setVideoPreviewError] = useState<string | undefined>();
  const cloudUserReady = Boolean(cloudSettings.accountKey);
  const completedRunKey = `${job.id}:${job.startedAt ?? ""}`;
  const cloudLedgerPaths = JSON.stringify(cloudImportRows.map((row) => row.localPath));
  const legacyServer = mixExecutionTarget === "server" && remoteMixSettings.combinationPipelineVersion === 4;
  const boundAccount = queue?.account || ledgerAccount;
  const queueAccountChanged = Boolean(boundAccount && boundAccount !== cloudSettings.accountKey);
  const ledgerReadKey = completedRunKey + ":" + (boundAccount || cloudSettings.accountKey);
  const taskListGeneration = useRef(0);
  const refreshTasks = useCallback(async () => {
    const generation = ++taskListGeneration.current;
    if (!api || !cloudSettings.accountKey) { setUploadTasks([]); return; }
    try {
      const tasks = await api.listUploadTasks(taskId);
      if (generation === taskListGeneration.current) setUploadTasks(tasks);
    } catch (err) {
      if (generation === taskListGeneration.current) setQueueError(toMessage(err));
    }
  }, [api, cloudSettings.accountKey, taskId]);

  useEffect(() => {
    if (active) void refreshTasks();
    return () => { taskListGeneration.current++; };
  }, [active, refreshTasks]);

  useEffect(() => {
    if (restoreId && cloudUserReady && !restoreStarted.current) {
      restoreStarted.current = true;
      void restoreQueue(restoreId);
    }
  }, [restoreId, cloudUserReady]);

  useEffect(() => {
    if (!api) return;
    return api.onJobUpdate((update) => {
      if (update.taskId === taskId && update.executionTarget === activeMixExecutionTarget) {
        setJob(update.snapshot);
      }
    });
  }, [activeMixExecutionTarget, api, taskId]);

  useEffect(() => {
    if (!api) return;
    return api.onCloudProgress((update: CloudUploadProgress) => {
      if (update.taskId !== taskId) return;
      if (update.queueId && update.queueId !== queue?.id) return;
      if (update.settledRows?.length) {
        const settled = new Map(update.settledRows.map(row => [row.localPath, row]));
        setCloudImportRows(rows => rows.map(row => settled.get(row.localPath) ?? row));
        if (active && update.stage !== "processing") void refreshTasks();
      }
      if (update.requestId && !cloudImportRequestIds.includes(update.requestId)) return;
      // A previous batch can finish processing while the next one is still transferring.
      if (!update.requestId || (!publishLock.current && cloudImportRequestIds.length === 1 &&
          cloudImportRows.every((row) => row.submitted))) {
        setCloudStatus(formatCloudBatchProgress(update.message, cloudBatchProgress));
      }
      if (update.stage === "paused") {
        setCloudUploadPauseState("paused");
      } else if (update.stage === "uploading") {
        setCloudUploadPauseState((current) => current === "pause_requested" ? current : "running");
      }
      if (update.localPath && update.uploadedUrl) {
        setCloudImportRows((currentRows) => currentRows.map((row) =>
          row.localPath === update.localPath ? { ...row, url: update.uploadedUrl ?? row.url, submitted: false, uploadError: undefined } : row
        ));
      }
      if (update.videos) {
        setCloudImportResults((current) => mergeCloudImportResults(current, update.videos!.map((video) => ({
          videoId: video.videoId,
          videoName: video.videoName,
          status: video.status === "success" ? 10 : video.status === "failed" ? 20 : video.status === "processing" ? 3 : 0,
          msg: video.message
        }))));
      }
    });
  }, [api, cloudBatchProgress, cloudImportRequestIds, cloudImportRows, taskId, queue?.id, active, refreshTasks]);

  useEffect(() => {
    const status = cloudBusy
      ? cloudUploadPauseState === "paused" ? "paused" : "running"
      : startingJob ? "running" : job.status;
    onTaskStatusChange(taskId, status);
  }, [cloudBusy, cloudUploadPauseState, job.status, startingJob, onTaskStatusChange, taskId]);

  useEffect(() => {
    if (config?.outputDir) {
      onTaskTitleChange(taskId, basename(config.outputDir));
    }
  }, [config?.outputDir, onTaskTitleChange, taskId]);

  useEffect(() => {
    if (!api) return;
    void api
      .getRemoteMixSettings(taskId)
      .then(async (settings) => {
        setRemoteMixSettings(settings);
        setRemoteServerUrl(settings.serverUrl);
        if (settings.hasToken) {
          const tested = await api.testRemoteMixServer(taskId);
          setRemoteMixSettings(tested);
          setRemoteStatus(tested.ok ? "服务器连接成功" : "服务器连接失败");
        }
      })
      .catch(() => setRemoteStatus("服务器连接失败"));
  }, [api, taskId]);

  useEffect(() => {
    if (!api) return;
    void api.getUpdateStatus().then(setUpdateSnapshot).catch(() => undefined);
    return api.onUpdateStatus(setUpdateSnapshot);
  }, [api]);

  useEffect(() => {
    if (!api) return;
    void api
      .getCloudSettings()
      .then(setCloudSettings)
      .catch((err) => setCloudStatus(toMessage(err)));
    return api.onCloudSettingsUpdate((settings) => {
      setCloudSettings(settings);
      if (!settings.accountKey) {
        setCloudPhone("");
        setCloudVideos([]);
        setCloudVideoTotal(0);
        setCloudVideoTypes([]);
        setCloudVideoLabels([]);
        setCloudQuery((current) => ({ ...current, pageNo: 1, accountKeys: undefined }));
      }
    });
  }, [api]);

  useEffect(() => {
    if (!api) return;
    void api.getCloudPublishProfiles().then(setCloudPublishProfiles).catch(() => setCloudPublishProfiles([]));
  }, [api]);

  useEffect(() => {
    if (!config?.slots.some((slot) => slot.name === cloudTargetSlot)) {
      setCloudTargetSlot(config?.slots[0]?.name ?? "A");
    }
  }, [cloudTargetSlot, config?.slots]);

  useEffect(() => {
    if (
      !api ||
      !config?.outputDir ||
      job.status !== "completed" ||
      cloudRowsJobId !== completedRunKey ||
      cloudLedgerReadyJobId === ledgerReadKey || queueAccountChanged
    ) {
      return;
    }
    let cancelled = false;
    setCloudLedgerLoading(true);
    void api
      .getCloudUploadLedger(config.outputDir, JSON.parse(cloudLedgerPaths) as string[])
      .then((entries) => {
        if (!cancelled) {
          if (entries.some(entry => entry.legacy) && !window.confirm("检测到旧版上传记录，无法确认所属账号。确认来自当前账号并继续原批次吗？取消后将暂停自动发布。")) {
            entries = entries.filter(entry => !entry.legacy);
            setAutoCloudImportJobId(completedRunKey);
            setLedgerWarning("旧版记录未导入，请核对云管家后再手动发布。");
          }
          if (entries.length) setLedgerAccount(cloudSettings.accountKey);
          setCloudImportRows((rows) => applyCloudUploadLedger(rows, entries));
          setCloudLedgerReadyJobId(ledgerReadKey);
          const requestIds = [...new Set(entries.map((entry) => entry.requestId).filter((requestId): requestId is string => Boolean(requestId)))];
          if (requestIds.length > 0) {
            setCloudImportRequestIds((current) => [...new Set([...current, ...requestIds])]);
            setCloudImportRequestId((current) => current || requestIds.at(-1) || "");
          }
        }
      })
      .catch((err) => { if (!cancelled) setCloudStatus(`上传记录读取失败：${toMessage(err)}`); })
      .finally(() => {
        if (!cancelled) {
          setCloudLedgerLoading(false);
        }
      });
    return () => {
      cancelled = true;
      setCloudLedgerLoading(false);
    };
    // Loading and restored row metadata must not cancel this request.
  }, [api, cloudLedgerPaths, cloudRowsJobId, config?.outputDir, completedRunKey, job.status, ledgerReadKey, queueAccountChanged]);

  useEffect(() => {
    if (!config || startingJob || job.status !== "completed" || cloudLedgerLoading || cloudBusy) {
      return;
    }
    const failedCombinationIds = new Set(job.failures.map((failure) => failure.combinationId));
    const exportedCombinations = runCombinations ?? combinations;
    const completedCombinations = exportedCombinations.filter((combination) => !failedCombinationIds.has(combination.id));
    const skippedCombinationCount = exportedCombinations.length - completedCombinations.length;
    const skippedSummary = skippedCombinationCount > 0 ? `；已跳过 ${skippedCombinationCount} 个失败组合` : "";
    if (cloudRowsJobId !== completedRunKey) {
      const reviews = new Map(job.qualityReviews?.map(review => [review.combinationId, review.issues]));
      const generatedRows = buildCloudImportRows(completedCombinations, cloudPublicUrlPrefix).map((row, index) => ({
        ...row, reviewIssues: reviews.get(completedCombinations[index].id)
      }));
      setQueue(undefined);
      setCloudRowsJobId(completedRunKey);
      setCloudImportRows(generatedRows);
      setCloudLedgerReadyJobId(undefined);
      return;
    }
    if (cloudLedgerReadyJobId !== ledgerReadKey || queueAccountChanged) {
      return;
    }
    const rows = cloudImportRows;
    if (config.exportMode === "draft") {
      setCloudStatus(`混剪已完成，但当前只导出剪映草稿，没有可发布的 MP4${skippedSummary}`);
      return;
    }
    if (rows.length === 0) {
      setCloudStatus(`混剪已结束，但没有可发布的 MP4 成片${skippedSummary}`);
      return;
    }
    if (config.exportTarget === "local") {
      setCloudStatus(`混剪已完成${skippedSummary}；可在发布页选择上传云管家，或点击本地下载打开成片目录。`);
      return;
    }
    if (autoCloudImportJobId === completedRunKey) {
      return;
    }
    const pendingRows = rows.filter((row) => !row.submitted);
    if (pendingRows.length === 0) {
      setCloudStatus(`混剪已完成${skippedSummary}；全部成片已提交云管家，可点击“查询结果”查看处理状态。`);
      setAutoCloudImportJobId(completedRunKey);
      return;
    }
    let waitReason = "";
    if (pendingRows.every(heldForReview)) waitReason = "等待质检复核或恢复原文件";
    else if (pendingRows.some((row) => row.submissionUnconfirmed)) waitReason = "部分导入未确认，请核对云管家后手动发布";
    else if (!cloudSyncEnabled) waitReason = "云端同步已关闭";
    else if (!cloudUserReady) waitReason = "请先验证手机号匹配云管家身份";
    else if (!Number(cloudImportMeta.twoLevelTypeId)) waitReason = "请先选择云管家二级分类";
    else if (!cloudImportMeta.labelIds.trim()) waitReason = "请先选择云管家标签";
    else if (!cloudSettings.hasUploadToken && pendingRows.some((row) => !heldForReview(row) && !row.url.trim())) waitReason = "请先获取上传授权";
    if (waitReason) {
      const message = `混剪已完成，${pendingRows.length} 条待发布：${waitReason}。`;
      const key = completedRunKey + message;
      if (lastCloudWait.current !== key) {
        lastCloudWait.current = key;
        setCloudStatus(message);
        void api?.reportCloudWait(taskId, message).catch(() => undefined);
        if (cloudUserReady && cloudSyncEnabled && !queue && !publishLock.current) {
          void saveWaitingQueue();
        }
      }
      return;
    }
    void publishVideos(false, true);
  }, [
    api,
    taskId,
    startingJob,
    autoCloudImportJobId,
    cloudLedgerLoading,
    cloudBusy,
    cloudImportMeta.labelIds,
    cloudImportMeta.twoLevelTypeId,
    cloudImportMeta.videoRight,
    cloudImportMeta.videoType,
    cloudPublicUrlPrefix,
    cloudImportRows,
    cloudLedgerReadyJobId,
    ledgerReadKey,
    queueAccountChanged,
    cloudRowsJobId,
    cloudSettings.hasUploadToken,
    cloudSyncEnabled,
    cloudUserReady,
    combinations,
    runCombinations,
    config,
    completedRunKey,
    job.failures,
    job.qualityReviews,
    queue,
    job.status
  ]);

  const progress = job.total > 0 ? Math.round(((job.completed + job.failed) / job.total) * 100) : 0;
  const hasActiveTask = ["queued", "running", "paused", "stopping"].includes(job.status);
  const canResumeRemoteDownload =
    activeMixExecutionTarget === "server" && job.status === "failed" && job.recoveryAction === "resume_download";
  const requestedVersion = legacyServer ? 4 : 5;
  useEffect(() => {
    if (config && !hasActiveTask && !startingJob && !cloudBusy && config.combinationAlgorithmVersion !== requestedVersion) {
      void applyConfig({ ...config, combinationAlgorithmVersion: requestedVersion });
    }
  }, [requestedVersion, config?.combinationAlgorithmVersion, hasActiveTask, startingJob, cloudBusy]);
  const canStart =
    !!config && config.combinationAlgorithmVersion === requestedVersion &&
    combinations.length > 0 &&
    !hasActiveTask && !startingJob && !busy && !cloudBusy &&
    (mixExecutionTarget === "local" || (remoteMixSettings.ok === true && remoteMixSettings.hasToken));
  const speedModeEnabled = Boolean(config && config.videoProfile.preset === "veryfast");
  const slotSummary = useMemo(() => {
    if (!config) return "未创建项目";
    if (config.slots.length === 0) return "还没有段落";
    return config.slots.map((slot) => `${slot.name}:${slot.assets.length}`).join("  ");
  }, [config]);
  const updateMessage = updateSnapshot.error ? `${updateSnapshot.message}：${updateSnapshot.error}` : updateSnapshot.message;
  const selectedCloudAccount = cloudSettings.accountKey
    ? `${cloudSettings.accountName || cloudSettings.accountLogin || "已登录用户"} · ${cloudSettings.accountLogin || cloudSettings.accountKey}`
    : "未登录云管家";
  const oneLevelTypes = useMemo(() => cloudVideoTypes.filter((item) => item.level === 1), [cloudVideoTypes]);
  const selectedOneLevelType = oneLevelTypes.find((item) => String(item.id) === cloudImportMeta.oneLevelTypeId);
  const twoLevelTypes = selectedOneLevelType?.children ?? cloudVideoTypes.filter((item) => item.level === 2);
  const flattenedLabels = useMemo(() => flattenSelectableCloudLabels(cloudVideoLabels), [cloudVideoLabels]);
  const submittedCount = cloudImportRows.filter((row) => row.submitted).length;
  const heldCount = cloudImportRows.filter(row => !row.submitted && heldForReview(row)).length;
  const retryableCount = cloudImportRows.filter(row => row.finalStatus === "failed").length;
  const successCount = cloudImportRows.filter(row => row.finalStatus === "success").length;
  const cloudActions = (
    <>
      {retryableCount > 0 && (
        <button className="secondary-inline" type="button" disabled={cloudBusy || queueAccountChanged}
          onClick={() => void publishVideos(false, false, false, true)}>
          <RotateCcw size={15} />补交失败项 ({retryableCount})
        </button>
      )}
      {cloudUserReady && cloudImportRows.length > 0 && (
        <button className="icon-command" title="保存上传任务" type="button" disabled={cloudBusy || queueAccountChanged || hasActiveTask || cloudLedgerLoading}
          onClick={() => void saveWaitingQueue()}>
          <Save size={16} />
        </button>
      )}
    </>
  );
  const reviewRows = cloudImportRows.filter(row => row.fileError || row.reviewIssues?.length);
  const qualityPanel = (reviewRows.length > 0 || (job.status === "completed" && job.qualityReviews)) && (
    <section className="panel full quality-panel">
      <div className="queue-heading">
        <h2><ShieldCheck size={17} />成片质检</h2>
        <strong className={heldCount ? "review-count" : "ok-count"}>
          {heldCount ? `${heldCount} 条暂缓发布` : reviewRows.length ? "复核完成" : "未发现异常"}
        </strong>
      </div>
      {reviewRows.length > 0 && (
        <div className="quality-list">
          {reviewRows.map(row => (
            <div className="quality-row" key={row.localPath}>
              <button title="预览待复核成片" className="icon-command" type="button"
                disabled={Boolean(row.fileError)}
                onClick={() => openVideoPreview(row.videoName, row.localPath, row.reviewIssues?.join("、"))}>
                <Eye size={16} />
              </button>
              <span title={row.localPath}>{basename(row.localPath)}</span>
              <span>{row.fileError || row.reviewIssues?.join("、")}</span>
              {row.submitted ? <span>已提交</span> : !row.fileError &&
                <label className="review-toggle">
                  <input type="checkbox" disabled={cloudBusy || hasActiveTask || queueAccountChanged}
                    checked={Boolean(row.approved)} onChange={e => {
                      const approved = e.target.checked;
                      setAutoCloudImportJobId(completedRunKey);
                      setCloudImportRows(rows => rows.map(item => item === row ? { ...item, approved } : item));
                      setCloudStatus(approved ? "已复核，点击发布后提交放行项。" : "已撤销放行");
                    }} />
                  放行
                </label>}
            </div>
          ))}
        </div>
      )}
    </section>
  );
  const cloudFeedback = (
    <>
      {cloudImportRows.length > 0 && (
        <span className="cloud-inline-note">
          已提交 {submittedCount}/{cloudImportRows.length}，入库成功 {successCount}，待提交 {cloudImportRows.length - submittedCount - heldCount}
          {heldCount > 0 && `，暂缓 ${heldCount}`}
          {retryableCount > 0 && `，入库失败 ${retryableCount}`}
        </span>
      )}
      {cloudStatus && <p className="publish-feedback" role="status">{cloudStatus}</p>}
      {ledgerWarning && <p className="publish-feedback" role="alert">{ledgerWarning}</p>}
      {queueAccountChanged && <p className="publish-feedback" role="alert">云管家账号已变更，请切回原账号。</p>}
    </>
  );
  const authorizeUpload = !cloudSettings.hasUploadToken && (
    <button className="secondary-inline" type="button" onClick={() => void captureCloudUploadToken()} disabled={cloudBusy || !api}>
      获取上传授权
    </button>
  );
  const cloudPublishProfileControls = (
    <div className="publish-profile-controls">
      <label>
        <span>已保存配置</span>
        <select
          value={selectedCloudPublishProfileId}
          onChange={(event) => void selectCloudPublishProfile(event.target.value)}
          disabled={!api || cloudBusy}
        >
          <option value="">选择配置</option>
          {cloudPublishProfiles.map((profile) => (
            <option value={profile.id} key={profile.id}>
              {profile.name}
            </option>
          ))}
        </select>
      </label>
      <label>
        <span>配置名称</span>
        <input
          value={cloudPublishProfileName}
          placeholder="例如：清水成片"
          onChange={(event) => setCloudPublishProfileName(event.target.value)}
          disabled={!api || cloudBusy}
        />
      </label>
      <div className="publish-profile-actions">
        <button className="secondary-inline" type="button" onClick={createNewCloudPublishProfile} disabled={!api || cloudBusy}>
          <Plus size={15} />
          新建
        </button>
        <button className="inline-command" type="button" onClick={() => void saveCloudPublishProfile()} disabled={!api || cloudBusy}>
          <Save size={15} />
          保存配置
        </button>
        <button
          className="icon-command"
          type="button"
          title="删除当前配置"
          onClick={() => void deleteCloudPublishProfile()}
          disabled={!api || cloudBusy || !selectedCloudPublishProfileId}
        >
          <Trash2 size={16} />
        </button>
      </div>
    </div>
  );

  async function createProject() {
    if (hasActiveTask || startLock.current || cloudBusy) return;
    if (!api) {
      setError("当前页面没有连接到 Electron 本地能力。请使用桌面窗口操作。");
      return;
    }
    setBusy(true);
    setError(undefined);
    try {
      const outputDir = await api.selectDirectory();
      if (!outputDir) return;
      const result = await api.createManualProject(outputDir);
      if (queue) await api.releaseUploadTask(taskId);
      setQueue(undefined);
      setLedgerAccount(undefined);
      setLedgerWarning(undefined);
      setCloudRowsJobId(undefined);
      setCloudImportRows([]);
      setCloudImportRequestIds([]);
      setCloudImportRequestId("");
      setCloudImportResults([]);
      setCloudStatus(undefined);
      setRunCombinations(undefined);
      setConfig(result.config);
      setCombinations(result.combinations);
      setWarnings(result.warnings);
      setJob(config || queue ? emptyJob : await api.getJob(taskId));
    } catch (err) {
      setError(toMessage(err));
    } finally {
      setBusy(false);
    }
  }

  function createTaskTab() {
    onCreateTaskTab();
  }

  async function applyConfig(nextConfig: MixProjectConfig) {
    if (hasActiveTask || startLock.current || cloudBusy) return;
    const revision = ++configRevision.current;
    const normalizedConfig = normalizeBgmRange({ ...nextConfig, combinationAlgorithmVersion: requestedVersion });
    setConfig(normalizedConfig);
    if (!api) {
      setCombinations([]);
      return;
    }
    setBusy(true);
    try {
      const next = await api.buildCombinations(normalizedConfig);
      if (configRevision.current === revision) setCombinations(next);
    } catch (err) {
      if (configRevision.current === revision) { setError(toMessage(err)); setCombinations([]); }
    }
    finally { if (configRevision.current === revision) setBusy(false); }
  }

  async function setSegmentCount(count: number) {
    if (!config) return;
    const safeCount = Math.max(1, Math.min(12, count));
    const nextSlots: SegmentSlot[] = Array.from({ length: safeCount }, (_, index) => {
      return config.slots[index] ?? { name: indexToSlotName(index), assets: [], sortOrder: index };
    }).map((slot, index) => ({
      ...slot,
      name: indexToSlotName(index),
      sortOrder: index
    }));
    await applyConfig({ ...config, slots: nextSlots });
  }

  async function addSegment() {
    if (!config) return;
    await setSegmentCount(config.slots.length + 1);
  }

  async function removeSegment(slotName: string) {
    if (!config) return;
    const nextSlots = config.slots
      .filter((slot) => slot.name !== slotName)
      .map((slot, index) => ({ ...slot, name: indexToSlotName(index), sortOrder: index }));
    await applyConfig({ ...config, slots: nextSlots });
  }

  async function addVideoAssets(slotName: string) {
    if (!api || !config) return;
    setBusy(true);
    setError(undefined);
    try {
      const files = await api.selectFiles("video");
      if (files.length === 0) return;
      const assets = await api.probeFiles(files, "video");
      const nextSlots = config.slots.map((slot) =>
        slot.name === slotName ? { ...slot, assets: mergeAssets(slot.assets, assets) } : slot
      );
      await applyConfig({ ...config, slots: nextSlots });
    } catch (err) {
      setError(toMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function addBgmTrack() {
    if (!config) return;
    const tracks = normalizeBgmTracks(config);
    const nextIndex = tracks.length;
    await applyConfig({
      ...config,
      bgmTracks: [
        ...tracks,
        {
          id: `bgm_${Date.now()}`,
          name: `BGM ${nextIndex + 1}`,
          assets: [],
          range: defaultBgmRange(config),
          sortOrder: nextIndex
        }
      ]
    });
  }

  async function removeBgmTrack(trackId: string) {
    if (!config) return;
    const tracks = normalizeBgmTracks(config)
      .filter((track) => track.id !== trackId)
      .map((track, index) => ({ ...track, name: `BGM ${index + 1}`, sortOrder: index }));
    await applyConfig({ ...config, bgmTracks: tracks, bgmAssets: tracks[0]?.assets ?? [], bgmRange: tracks[0]?.range ?? defaultBgmRange(config) });
  }

  async function addBgmAssets(trackId: string) {
    if (!api || !config) return;
    setBusy(true);
    setError(undefined);
    try {
      const files = await api.selectFiles("audio");
      if (files.length === 0) return;
      const assets = await api.probeFiles(files, "audio");
      const tracks = normalizeBgmTracks(config).map((track) =>
        track.id === trackId ? { ...track, assets: mergeAssets(track.assets, assets) } : track
      );
      await applyConfig({ ...config, bgmTracks: tracks, bgmAssets: tracks[0]?.assets ?? [], bgmRange: tracks[0]?.range ?? defaultBgmRange(config) });
    } catch (err) {
      setError(toMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function removeAsset(slotName: string, assetId: string) {
    if (!config) return;
    const nextSlots = config.slots.map((slot) =>
      slot.name === slotName ? { ...slot, assets: slot.assets.filter((asset) => asset.id !== assetId) } : slot
    );
    await applyConfig({ ...config, slots: nextSlots });
  }

  async function removeBgm(trackId: string, assetId: string) {
    if (!config) return;
    const tracks = normalizeBgmTracks(config).map((track) =>
      track.id === trackId ? { ...track, assets: track.assets.filter((asset) => asset.id !== assetId) } : track
    );
    await applyConfig({ ...config, bgmTracks: tracks, bgmAssets: tracks[0]?.assets ?? [], bgmRange: tracks[0]?.range ?? defaultBgmRange(config) });
  }

  async function startJob() {
    if (!config || !api || !canStart || startLock.current) return;
    startLock.current = true;
    setStartingJob(true);
    setRunCombinations(structuredClone(combinations));
    setError(undefined);
    try {
      if (queue) await api.releaseUploadTask(taskId);
      setQueue(undefined);
      setLedgerAccount(undefined);
      setCloudImportRows([]);
      setCloudImportRequestId("");
      setCloudImportRequestIds([]);
      setCloudImportResults([]);
      setLedgerWarning(undefined);
      lastCloudWait.current = "";
      setCloudBatchProgress(undefined);
      setCloudRowsJobId(undefined);
      setCloudLedgerReadyJobId(undefined);
      setCloudLedgerLoading(false);
      setAutoCloudImportJobId(undefined);
      setActiveMixExecutionTarget(mixExecutionTarget);
      setJob(mixExecutionTarget === "server" ? await api.startRemoteJob(taskId, config) : await api.startJob(taskId, config));
    } catch (err) {
      setError(toMessage(err));
    } finally {
      startLock.current = false;
      setStartingJob(false);
    }
  }

  async function runAction(action: () => Promise<BatchJobSnapshot>) {
    setError(undefined);
    try {
      setJob(await action());
    } catch (err) {
      setError(toMessage(err));
    }
  }

  async function saveRemoteMixServer() {
    if (!api) return;
    setRemoteStatus(undefined);
    try {
      const settings = await api.saveRemoteMixSettings(taskId, { serverUrl: remoteServerUrl, token: remoteToken });
      setRemoteMixSettings(settings);
      setRemoteStatus(settings.ok ? "服务器连接成功" : "服务器连接失败");
      if (settings.serverUrl) {
        setRemoteServerUrl(settings.serverUrl);
      }
      setRemoteToken("");
    } catch {
      setRemoteStatus("服务器连接失败");
    }
  }

  async function testRemoteMixServer() {
    if (!api) return;
    setRemoteStatus(undefined);
    try {
      const settings = await api.testRemoteMixServer(taskId);
      setRemoteMixSettings(settings);
      setRemoteStatus(settings.ok ? "服务器连接成功" : "服务器连接失败");
    } catch {
      setRemoteStatus("服务器连接失败");
    }
  }

  function createNewCloudPublishProfile() {
    setSelectedCloudPublishProfileId("");
    setCloudPublishProfileName("");
  }

  function currentProfile(): CloudPublishProfileInput {
    return {
      id: selectedCloudPublishProfileId || undefined, name: cloudPublishProfileName.trim(),
      ...cloudImportMeta, syncEnabled: cloudSyncEnabled, rotation: cloudRotation,
      publishMode: cloudPublishMode, nameMode: cloudNameMode, customName: cloudCustomName, namePrefix: cloudNamePrefix
    };
  }

  function setQueueIdentity(task: CloudUploadTask) {
    setQueue({ id: task.id, title: task.title, account: cloudSettings.accountKey, outputDir: task.outputDir });
  }

  async function checkpoint(rows = cloudImportRows): Promise<CloudUploadTask> {
    if (!api || queueAccountChanged) throw new Error("请切回原云管家账号后继续");
    const outputDir = queue?.outputDir ?? resolveCloudUploadLedgerDirectory(config?.outputDir, cloudImportRows);
    if (!outputDir) throw new Error("找不到上传任务的本地目录");
    const saved = await api.saveUploadTask(taskId, cloudSettings.accountKey, {
      id: queue?.id, outputDir, title: queue?.title || config?.workflowTitle?.trim() || basename(outputDir),
      rows, requestIds: cloudImportRequestIds, profile: currentProfile()
    });
    setQueueIdentity(saved);
    setQueueError("");
    setCloudImportRows(saved.rows);
    return saved;
  }

  async function saveWaitingQueue() {
    if (publishLock.current) return;
    publishLock.current = true;
    setCloudBusy(true);
    try {
      await checkpoint();
      if (!config || job.status !== "completed" || config.exportTarget === "local") setCloudStatus("上传任务已保存。");
      await refreshTasks();
    } catch (err) {
      setQueueError("保存任务失败：" + toMessage(err));
    } finally {
      publishLock.current = false;
      setCloudBusy(false);
    }
  }

  async function restoreQueue(id: string) {
    if (!api || cloudBusy || hasActiveTask) return;
    setCloudBusy(true);
    setQueueError("");
    try {
      const saved = await api.restoreUploadTask(taskId, id);
      setQueueIdentity(saved);
      setCloudImportRows(saved.rows);
      setCloudImportRequestIds(saved.requestIds);
      setCloudImportRequestId(saved.requestIds.at(-1) ?? "");
      onTaskTitleChange(taskId, saved.title);
      applyProfile(saved.profile);
      const { videoType, oneLevelTypeId, twoLevelTypeId } = saved.profile;
      setCloudStatus("已恢复上传任务，尚未重新提交。");
      await refreshTasks();
      const types = await api.listCloudVideoTypes(videoType);
      setCloudVideoTypes(types);
      if (twoLevelTypeId) await loadCloudLabelsForSelection(videoType, oneLevelTypeId, twoLevelTypeId);
    } catch (err) {
      setQueueError(toMessage(err));
    } finally {
      setCloudBusy(false);
    }
  }

  async function removeQueue(id: string) {
    if (!api || !window.confirm("仅移除这条上传任务记录？本地成片和云端视频不会删除。")) return;
    try {
      await api.removeUploadTask(taskId, id);
      await refreshTasks();
    } catch (err) { setQueueError(toMessage(err)); }
  }

  async function selectCloudPublishProfile(profileId: string) {
    setSelectedCloudPublishProfileId(profileId);
    if (!profileId) {
      return;
    }
    const profile = cloudPublishProfiles.find((item) => item.id === profileId);
    if (!profile) {
      return;
    }
    applyProfile(profile);
    await loadCloudTaxonomy(profile.videoType);
    if (profile.twoLevelTypeId && !(await refreshProfileLabels(profile))) return;
    setCloudStatus(`已应用配置：${profile.name}`);
  }

  function applyProfile(profile: CloudPublishProfileInput) {
    setSelectedCloudPublishProfileId(profile.id ?? "");
    setCloudPublishProfileName(profile.name);
    setCloudImportMeta({
      videoType: profile.videoType,
      oneLevelTypeId: profile.oneLevelTypeId,
      twoLevelTypeId: profile.twoLevelTypeId,
      labelIds: profile.labelIds,
      videoRight: profile.videoRight
    });
    setCloudSyncEnabled(profile.syncEnabled);
    setCloudRotation(profile.rotation);
    setCloudPublishMode(profile.publishMode);
    setCloudNameMode(profile.nameMode);
    setCloudCustomName(profile.customName);
    setCloudNamePrefix(profile.namePrefix);
  }

  async function refreshProfileLabels(profile: CloudPublishProfileInput) {
      const labels = await loadCloudLabelsForSelection(profile.videoType, profile.oneLevelTypeId, profile.twoLevelTypeId);
      if (labels) {
        const { validLabelIds, invalidLabelIds } = reconcileCloudLabelIds(profile.labelIds, labels);
        if (invalidLabelIds.length > 0) {
          setCloudImportMeta({
            videoType: profile.videoType,
            oneLevelTypeId: profile.oneLevelTypeId,
            twoLevelTypeId: profile.twoLevelTypeId,
            labelIds: validLabelIds.join(","),
            videoRight: profile.videoRight
          });
          setCloudStatus(`配置“${profile.name}”含有当前分类不可用的标签：${invalidLabelIds.join("、")}，已移除。请重新选择标签后保存配置。`);
          return false;
        }
      }
    return Boolean(labels);
  }

  async function saveCloudPublishProfile() {
    if (!api) return;
    const name = cloudPublishProfileName.trim();
    if (!name) {
      setCloudStatus("请先填写配置名称");
      return;
    }
    setCloudBusy(true);
    try {
      const saved = await api.saveCloudPublishProfile(currentProfile());
      setCloudPublishProfiles(await api.getCloudPublishProfiles());
      setSelectedCloudPublishProfileId(saved.id);
      setCloudPublishProfileName(saved.name);
      setCloudStatus(`已保存配置：${saved.name}`);
    } catch (err) {
      setCloudStatus(toMessage(err));
    } finally {
      setCloudBusy(false);
    }
  }

  async function deleteCloudPublishProfile() {
    if (!api || !selectedCloudPublishProfileId) return;
    const profile = cloudPublishProfiles.find((item) => item.id === selectedCloudPublishProfileId);
    if (!profile || !window.confirm(`确定删除配置“${profile.name}”吗？`)) {
      return;
    }
    setCloudBusy(true);
    try {
      await api.deleteCloudPublishProfile(profile.id);
      setCloudPublishProfiles(await api.getCloudPublishProfiles());
      createNewCloudPublishProfile();
      setCloudStatus(`已删除配置：${profile.name}`);
    } catch (err) {
      setCloudStatus(toMessage(err));
    } finally {
      setCloudBusy(false);
    }
  }

  async function checkForUpdates() {
    if (!api) return;
    try {
      const snapshot = await api.checkForUpdates(taskId);
      setUpdateSnapshot(snapshot);
      if (
        snapshot.status === "available" &&
        snapshot.canAutoUpdate &&
        window.confirm(`发现新版本 ${snapshot.availableVersion}。\n\n是否现在下载？下载完成后程序会自动重启并覆盖安装。`)
      ) {
        await startAutomaticUpdate(false);
      }
    } catch (err) {
      setUpdateSnapshot((current) => ({
        ...current,
        status: "error",
        message: "更新检查失败",
        error: toMessage(err)
      }));
    }
  }

  async function startAutomaticUpdate(askFirst = true) {
    if (!api) return;
    if (askFirst && !window.confirm("更新完成后程序会自动重启。是否继续？")) return;
    try {
      setUpdateSnapshot(await api.downloadAndInstallUpdate(taskId));
    } catch (err) {
      setUpdateSnapshot((current) => ({ ...current, status: "error", message: "自动更新失败", error: toMessage(err) }));
    }
  }

  async function openReleaseNotes() {
    if (!api) return;
    setReleaseNotesOpen(true);
    setReleaseNotesLoading(true);
    setReleaseNotesError(undefined);
    try {
      setReleaseNotes(await api.getUpdateReleaseNotes());
    } catch (err) {
      setReleaseNotesError(toMessage(err));
    } finally {
      setReleaseNotesLoading(false);
    }
  }

  async function openReleasePage() {
    const url = releaseNotes?.url || updateSnapshot.url || "https://github.com/PinkBoyhi/batch-mix-cut/releases/latest";
    if (!api) return;
    try {
      await api.openExternal(url);
    } catch (err) {
      setReleaseNotesError(toMessage(err));
    }
  }

  function updateConfig(patch: Partial<MixProjectConfig>) {
    if (!config) return;
    void applyConfig({ ...config, ...patch });
  }

  function toggleSpeedMode() {
    if (!config) return;
    updateConfig({
      videoProfile: {
        ...config.videoProfile,
        preset: speedModeEnabled ? "fast" : "veryfast"
      }
    });
  }

  async function testCloudConnection() {
    if (!api) return;
    setCloudBusy(true);
    setCloudStatus(undefined);
    try {
      const saved = await persistCloudSettings();
      setCloudSettings(saved);
      await api.testCloudConnection();
      setCloudStatus(saved.hasUploadToken ? "云管家接口和上传授权验证通过。" : "云管家接口连接成功，本地直传尚未授权。");
    } catch (err) {
      setCloudStatus(toMessage(err));
    } finally {
      setCloudBusy(false);
    }
  }

  async function captureCloudUploadToken() {
    if (!api) return;
    setCloudBusy(true);
    setCloudStatus("正在打开云管家登录窗口；登录后进入视频上传页，软件会自动获取上传授权。");
    try {
      setCloudSettings(await persistCloudSettings());
      const next = await api.captureCloudUploadToken();
      setCloudSettings(next);
      setCloudStatus("上传授权验证通过。未完成的批次可点击“发布”继续。");
    } catch (err) {
      setCloudStatus(toMessage(err));
    } finally {
      setCloudBusy(false);
    }
  }

  async function verifyCloudPhone() {
    if (!api) return;
    setCloudBusy(true);
    setCloudStatus(undefined);
    try {
      setCloudSettings(await persistCloudSettings());
      const next = await api.verifyCloudPhone(cloudPhone);
      setCloudSettings(next);
      setCloudPhone(next.accountLogin || cloudPhone);
      setCloudStatus(`手机号验证成功：${next.accountName || next.accountLogin || next.accountKey}`);
    } catch (err) {
      setCloudStatus(toMessage(err));
    } finally {
      setCloudBusy(false);
    }
  }

  async function logoutCloudAccount() {
    if (!api) return;
    setCloudBusy(true);
    setCloudStatus(undefined);
    try {
      const next = await api.logoutCloudAccount();
      setCloudSettings(next);
      setCloudPhone("");
      setCloudVideos([]);
      setCloudVideoTotal(0);
      setCloudVideoTypes([]);
      setCloudVideoLabels([]);
      setCloudQuery((current) => ({ ...current, pageNo: 1, accountKeys: undefined }));
      setCloudStatus("已退出云管家账号，并清除本机保存的账号身份和上传授权。");
    } catch (err) {
      setCloudStatus(toMessage(err));
    } finally {
      setCloudBusy(false);
    }
  }

  async function persistCloudSettings(): Promise<CloudSettingsView> {
    if (!api) {
      throw new Error("当前页面没有连接到 Electron 本地能力。");
    }
    return api.getCloudSettings();
  }

  async function loadCloudTaxonomy(videoType = cloudImportMeta.videoType) {
    if (!api) return;
    setCloudBusy(true);
    setCloudStatus(undefined);
    try {
      const [types, labels] = await Promise.all([
        api.listCloudVideoTypes(videoType),
        api.listCloudVideoLabels({ videoType })
      ]);
      setCloudVideoTypes(types);
      setCloudVideoLabels(labels);
      setCloudStatus("已加载云管家分类和标签");
    } catch (err) {
      setCloudStatus(toMessage(err));
    } finally {
      setCloudBusy(false);
    }
  }

  async function loadCloudLabelsForSelection(videoType: number, oneLevelTypeId: string, twoLevelTypeId: string): Promise<CloudVideoLabel[] | undefined> {
    if (!api || !twoLevelTypeId) return undefined;
    try {
      const labels = await api.listCloudVideoLabels({
        videoType,
        oneLevelTypeId: oneLevelTypeId ? Number(oneLevelTypeId) : undefined,
        twoLevelTypeIds: twoLevelTypeId
      });
      setCloudVideoLabels(labels);
      return labels;
    } catch (err) {
      setCloudStatus(toMessage(err));
      return undefined;
    }
  }

  async function refreshCloudLabelsBeforePublish(): Promise<boolean> {
    if (!api) return false;
    const labels = await loadCloudLabelsForSelection(
      cloudImportMeta.videoType,
      cloudImportMeta.oneLevelTypeId,
      cloudImportMeta.twoLevelTypeId
    );
    if (!labels) {
      return false;
    }
    const { validLabelIds, invalidLabelIds } = reconcileCloudLabelIds(cloudImportMeta.labelIds, labels);
    if (invalidLabelIds.length === 0) {
      return true;
    }
    setCloudImportMeta({ ...cloudImportMeta, labelIds: validLabelIds.join(",") });
    setCloudStatus(`云管家标签已失效或不属于当前分类：${invalidLabelIds.join("、")}。已从当前选择移除，请重新选择标签后保存配置。`);
    return false;
  }

  function applyRejectedCloudLabelIds(importJob: CloudImportJob) {
    const rejectedLabelIds = findRejectedCloudLabelIds(importJob.errorList);
    if (rejectedLabelIds.length === 0) {
      return;
    }
    setCloudImportMeta((current) => ({
      ...current,
      labelIds: parseCloudLabelIds(current.labelIds)
        .filter((labelId) => !rejectedLabelIds.includes(labelId))
        .join(",")
    }));
  }

  function rememberCloudImportRequest(requestId: string) {
    setCloudImportRequestId(requestId);
    setCloudImportRequestIds((current) => (current.includes(requestId) ? current : [...current, requestId]));
  }

  function editCloudLabels(labelIds: string) {
    setCloudImportMeta({ ...cloudImportMeta, labelIds });
    if (job.status === "completed" && config?.exportTarget !== "local") {
      setAutoCloudImportJobId(completedRunKey);
      setCloudStatus("标签已更改，选好全部标签后点击“发布”。");
    }
  }

  async function searchCloudVideos(nextQuery: CloudVideoListQuery = cloudQuery) {
    if (!api) return;
    if (!cloudUserReady) {
      setCloudStatus("请先在云管家登录面板验证手机号");
      return;
    }
    setCloudBusy(true);
    setCloudStatus(undefined);
    try {
      const result = await api.listCloudVideos(nextQuery);
      setCloudVideos(result.list);
      setCloudVideoTotal(result.total);
      setCloudQuery({ ...nextQuery, pageNo: result.pageNo, pageSize: result.pageSize });
      setCloudStatus(`找到 ${result.total} 个云端视频`);
    } catch (err) {
      setCloudStatus(toMessage(err));
    } finally {
      setCloudBusy(false);
    }
  }

  async function addCloudVideoToSlot(video: CloudVideo, useRawUrl: boolean) {
    if (!config || !api) return;
    if (!cloudUserReady) {
      setCloudStatus("请先在云管家登录面板验证手机号");
      return;
    }
    setCloudBusy(true);
    setCloudStatus(undefined);
    try {
      let sourceUrl = useRawUrl ? await api.getCloudRawUrl(video.id, cloudQuery.isInner) : video.videoUrl;
      if (!sourceUrl) {
        throw new Error("该云端视频没有可用的视频 URL");
      }
      let probedAsset = await probeCloudVideoSource(sourceUrl, video.name || `cloud-${video.id}.mp4`);
      let switchedToRaw = false;
      if (!useRawUrl && probedAsset?.hasAudio === false) {
        const rawUrl = await api.getCloudRawUrl(video.id, cloudQuery.isInner);
        if (rawUrl && rawUrl !== sourceUrl) {
          sourceUrl = rawUrl;
          probedAsset = await probeCloudVideoSource(sourceUrl, video.name || `cloud-${video.id}.mp4`);
          switchedToRaw = true;
        }
      }
      const asset: AssetInfo = {
        id: `cloud_${video.id}_${useRawUrl ? "raw" : "video"}`,
        path: sourceUrl,
        name: video.name || `cloud-${video.id}.mp4`,
        kind: "video",
        durationSeconds: probedAsset?.durationSeconds ?? video.duration,
        width: probedAsset?.width,
        height: probedAsset?.height,
        hasAudio: probedAsset?.hasAudio
      };
      const nextSlots = config.slots.map((slot) =>
        slot.name === cloudTargetSlot ? { ...slot, assets: mergeAssets(slot.assets, [asset]) } : slot
      );
      await applyConfig({ ...config, slots: nextSlots });
      setCloudStatus(switchedToRaw ? `已加入段落 ${cloudTargetSlot}；普通地址无音轨，已自动改用原片地址` : `已加入段落 ${cloudTargetSlot}`);
    } catch (err) {
      setCloudStatus(toMessage(err));
    } finally {
      setCloudBusy(false);
    }
  }

  async function probeCloudVideoSource(sourceUrl: string, name: string): Promise<AssetInfo | undefined> {
    if (!api) return undefined;
    try {
      const [asset] = await api.probeFiles([sourceUrl], "video");
      return asset ? { ...asset, id: sourceUrl, path: sourceUrl, name, kind: "video" } : undefined;
    } catch {
      return undefined;
    }
  }

  async function selectCloudUploadVideos() {
    if (!api) return;
    setCloudBusy(true);
    setCloudStatus(undefined);
    try {
      const files = await api.selectFiles("video");
      await appendCloudUploadFiles(files);
    } catch (err) {
      setCloudStatus(toMessage(err));
    } finally {
      setCloudBusy(false);
    }
  }

  async function selectCloudUploadFolder() {
    if (!api) return;
    setCloudBusy(true);
    setCloudStatus(undefined);
    try {
      const files = await api.selectVideoFolderFiles();
      await appendCloudUploadFiles(files);
    } catch (err) {
      setCloudStatus(toMessage(err));
    } finally {
      setCloudBusy(false);
    }
  }

  async function appendCloudUploadFiles(files: string[]) {
    if (queueAccountChanged) throw new Error("请切回原云管家账号");
    if (files.length === 0) {
      setCloudStatus("没有选择视频");
      return;
    }
    const selected = new Set(cloudImportRows.map((row) => row.localPath));
    let added = buildCloudImportRowsFromPaths([...new Set(files)].filter((file) => !selected.has(file)), cloudPublicUrlPrefix);
    if (!added.length) {
      setCloudStatus("所选视频已在列表中。");
      return;
    }
    // Reopening an export folder is an explicit choice: the same file may be for a new campaign.
    if (api && !config && !cloudPublicUrlPrefix.trim()) {
      const groups = new Map<string, string[]>();
      for (const row of added) {
        const dir = dirname(row.localPath);
        const paths = groups.get(dir) ?? [];
        paths.push(row.localPath);
        groups.set(dir, paths);
      }
      const entries: CloudUploadLedgerEntry[] = [];
      for (const [dir, paths] of groups) {
        const direct = await api.getCloudUploadLedger(dir, paths);
        entries.push(...direct);
        if (basename(dir) === "videos") {
          const known = new Set(direct.map((entry) => entry.localPath));
          const missing = paths.filter((item) => !known.has(item));
          if (missing.length) entries.push(...await api.getCloudUploadLedger(dirname(dir), missing));
        }
      }
      const prompt = entries.some(entry => entry.legacy) ? "含旧版记录，请先确认属于当前账号。" : "检测到这些视频有上传记录。";
      if (entries.some((entry) => entry.url || entry.submitted) &&
          window.confirm(prompt + "继续原批次并跳过已提交项？取消将作为新批次加入。")) {
        setLedgerAccount(cloudSettings.accountKey);
        added = applyCloudUploadLedger(added, entries);
        for (const entry of entries) {
          if (entry.requestId) rememberCloudImportRequest(entry.requestId);
        }
      }
    }
    setCloudImportRows((rows) => mergeCloudImportRows(rows, added));
    setCloudStatus(`已加入 ${added.length} 条视频，其中 ${added.filter((row) => row.submitted).length} 条已提交。`);
  }

  async function uploadCloudLocalVideos(rows: CloudImportRow[], automatic: boolean, run: CloudPublishRun): Promise<boolean> {
    if (!api) return false;
    const outputDir = run.outputDir;
    if (!outputDir) {
      setCloudStatus("找不到本地成片目录，无法保存上传续传清单");
      return false;
    }
    const twoLevelTypeId = Number(cloudImportMeta.twoLevelTypeId);
    const videos: CloudLocalUploadVideo[] = rows.map((row) => ({
      localPath: row.localPath,
      videoName: resolveCloudVideoName(row, rowPositions.get(row.localPath) ?? 0),
      thirdId: row.thirdId || undefined,
      videoType: cloudImportMeta.videoType,
      twoLevelTypeId,
      labelIds: cloudImportMeta.labelIds,
      videoRight: cloudImportMeta.videoRight,
      rotation: cloudRotation
    }));
    const batches = splitCloudBatches(videos);
    const uploaded: Array<{ localPath: string; videoName: string; url: string }> = [];
    const skipped: Array<{ localPath: string; videoName: string; reason: string }> = [];
    const importJobs: CloudImportJob[] = [];
    let labelIds = cloudImportMeta.labelIds;
    let completedBatches = 0;
    let completedVideos = 0;
    try {
      for (const [batchIndex, sourceBatch] of batches.entries()) {
        const batchProgress = createCloudBatchProgress(batchIndex, batches.length, videos.length, completedVideos, sourceBatch.length);
        setCloudBatchProgress(batchProgress);
        setCloudStatus(formatCloudBatchStartStatus(batchProgress, automatic ? "混剪已完成，正在上传本地成片" : "正在上传本地成片"));
        setCloudUploadPauseState("running");

        const result = await api.uploadCloudLocalVideos(
          taskId,
          outputDir,
          sourceBatch.map((video) => ({ ...video, labelIds })),
          run
        );
        completedBatches = batchIndex + 1;
        completedVideos += sourceBatch.length;
        uploaded.push(...result.uploaded);
        skipped.push(...(result.skipped ?? []));
        if (result.ledgerWarning) setLedgerWarning(result.ledgerWarning);
        if (result.importJob?.requestId) {
          importJobs.push(result.importJob);
          rememberCloudImportRequest(result.importJob.requestId);
        }
        const rejectedUploads = rejectedCloudUploadPaths(result);
        const skippedUploads = new Map((result.skipped ?? []).map((item) => [item.localPath, item.reason]));
        setCloudImportRows((currentRows) =>
          currentRows.map((row) => {
            const uploadedItem = result.uploaded.find((item) => item.localPath === row.localPath);
            if (uploadedItem) {
              return {
                ...row,
                url: uploadedItem.url,
                requestId: result.importJob?.requestId,
                publishedName: uploadedItem.videoName,
                submitted: Boolean(result.importJob?.requestId && !rejectedUploads.has(uploadedItem.localPath)),
                submissionUnconfirmed: result.submissionUnconfirmed,
                uploadError: rejectedUploads.get(uploadedItem.localPath) ?? result.submissionError
              };
            }
            const uploadError = skippedUploads.get(row.localPath);
            return uploadError ? { ...row, submitted: false, uploadError } : row;
          })
        );

        if (!result.importJob?.requestId) {
          const advice = result.submissionUnconfirmed
            ? "未收到受理编号，请先在云管家核对是否已入库，避免重复提交。"
            : "已上传文件的地址已保留，继续发布时只补传未完成项。";
          setCloudStatus(
            `第 ${batchIndex + 1}/${batches.length} 批未完成：${result.submissionError ?? "未收到受理编号"} ${advice}`
          );
          return false;
        }

        const rejectedLabelIds = findRejectedCloudLabelIds(result.importJob.errorList);
        if (rejectedLabelIds.length > 0) {
          labelIds = parseCloudLabelIds(labelIds)
            .filter((labelId) => !rejectedLabelIds.includes(labelId))
            .join(",");
          applyRejectedCloudLabelIds(result.importJob);
          setCloudStatus(
            `${formatCloudBatchSubmissionStatus(videos.length, batches.length, uploaded.length, skipped, importJobs)}；第 ${batchIndex + 1} 批的标签已失效，剩余 ${videos.length - batchProgress.endIndex} 条未提交。已停止后续批次，请确认标签后点击发布，已上传视频会复用地址。`
          );
          return false;
        }
      }
      setCloudStatus(formatCloudBatchSubmissionStatus(videos.length, batches.length, uploaded.length, skipped, importJobs));
      return true;
    } catch (err) {
      const failedBatch = Math.min(completedBatches + 1, batches.length);
      setCloudStatus(`第 ${failedBatch}/${batches.length} 批上传失败；前面已完成 ${completedBatches} 批。${toMessage(err)}。已上传的视频会保留，重新发布时不会重复上传。`);
      return false;
    } finally {
      setCloudUploadPauseState("idle");
      setCloudBatchProgress(undefined);
    }
  }

  async function toggleCloudUploadPause() {
    if (!api || cloudUploadPauseState === "idle") return;
    try {
      if (cloudUploadPauseState === "running") {
        const state = await api.pauseCloudUpload(taskId);
        setCloudUploadPauseState(state);
        setCloudStatus(state === "idle"
          ? "当前没有可暂停的云管家上传"
          : "已请求暂停；当前视频会先完整上传，然后暂停后续队列。");
        return;
      }
      const state = await api.resumeCloudUpload(taskId);
      setCloudUploadPauseState(state);
      setCloudStatus(state === "idle" ? "上传任务已结束" : "已继续上传，将从下一条待上传视频继续。");
    } catch (err) {
      setCloudStatus(toMessage(err));
    }
  }

  async function importCloudVideos() {
    await publishVideos(false, false, true);
  }

  async function publishVideos(keepConfigForNext = false, automatic = false, urlsOnly = false, failedOnly = false) {
    if (hasActiveTask || startingJob || cloudBusy || cloudLedgerLoading || publishLock.current) return;
    if (queueAccountChanged) return;
    const target = config?.exportTarget ?? "cloud";
    if (target === "local" && !urlsOnly) {
      await openLocalExports();
      return;
    }
    if (!cloudSyncEnabled) {
      setCloudStatus("云端同步已关闭，请先打开“是否同步到云端”。");
      return;
    }
    if (!cloudImportRows.length) {
      setCloudStatus("请先选择待发布视频。");
      return;
    }
    if (!cloudUserReady) {
      setCloudStatus("请先验证手机号匹配云管家身份。");
      return;
    }
    const typeId = Number(cloudImportMeta.twoLevelTypeId);
    if (!Number.isFinite(typeId) || typeId <= 0 || !cloudImportMeta.labelIds.trim()) {
      setCloudStatus("请先选择云管家二级分类和标签。");
      return;
    }
    const retryPaths = new Set(cloudImportRows.filter(row => row.finalStatus === "failed").map(row => row.localPath));
    if (failedOnly && (!retryPaths.size || !window.confirm(`仅补交云管家已明确拒绝的 ${retryPaths.size} 条视频？`))) return;
    publishLock.current = true;
    setCloudBusy(true);
    if (job.status === "completed") setAutoCloudImportJobId(completedRunKey);
    try {
      setCloudStatus("正在保存上传任务…");
      const saved = await checkpoint(failedOnly ? cloudImportRows.map(row => retryPaths.has(row.localPath)
        ? { ...row, submitted: false, finalStatus: undefined, uploadError: undefined } : row) : cloudImportRows);
      const pending = saved.rows.filter(row => !row.submitted && !heldForReview(row) && (!failedOnly || retryPaths.has(row.localPath)));
      const publicUrlRows = pending.filter(row => row.url.trim());
      const localUploadRows = pending.filter(row => !row.url.trim());
      if (urlsOnly && localUploadRows.length) {
        setCloudStatus("部分视频缺少公网 URL，请补全地址或使用发布。");
        return;
      }
      if (localUploadRows.length && !cloudSettings.hasUploadToken) {
        setCloudStatus("上传任务已保存，请先获取上传授权。");
        return;
      }
      if (!pending.length) {
        setCloudStatus(saved.rows.some(heldForReview) ? "其余成片等待质检复核或恢复原文件。" : "所有视频都已提交云管家；可点击“查询结果”查看处理状态。");
        return;
      }
      const uncertain = pending.filter(row => row.submissionUnconfirmed).length;
      if (uncertain && (automatic || !window.confirm(`${uncertain} 条导入未收到回执，可能已经入库。请先核对云管家，确认未入库后再提交。继续吗？`))) {
        setCloudStatus("存在未确认的回执，请先核对云管家。");
        return;
      }
      const held = saved.rows.filter(row => !row.submitted && heldForReview(row)).length;
      const run: CloudPublishRun = {
        id: `${taskId}:${Date.now()}`, total: pending.length + held, held, queueId: saved.id, outputDir: saved.outputDir,
        accountKey: cloudSettings.accountKey, confirmedRetry: uncertain > 0
      };
      setCloudStatus("正在核对云管家分类和标签…");
      if (!(await refreshCloudLabelsBeforePublish())) {
        void api?.reportCloudWait(taskId, "云管家标签校验未通过，请核对网络、分类和标签后重新发布").catch(() => undefined);
        return;
      }
      if (publicUrlRows.length > 0 && !(await submitCloudImport(publicUrlRows, automatic, run))) return;
      if (localUploadRows.length > 0 && !(await uploadCloudLocalVideos(localUploadRows, automatic, run))) return;
      if (keepConfigForNext) {
        setCloudStatus((current) => `${current ?? "发布已提交"}；可继续选择下一批视频。`);
      }
    } catch (err) {
      setCloudStatus("发布已暂停：" + toMessage(err));
    } finally {
      void refreshTasks();
      publishLock.current = false;
      setCloudBusy(false);
    }
  }

  async function openLocalExports() {
    if (!api) return;
    const firstPath = cloudImportRows[0]?.localPath;
    const targetPath = firstPath ? dirname(firstPath) : config ? `${config.outputDir.replace(/[\\/]+$/, "")}/videos` : "";
    if (!targetPath) {
      setCloudStatus("请先混剪生成成片，或先选择待发布视频");
      return;
    }
    try {
      await api.revealPath(targetPath);
      setCloudStatus("已打开本地成片目录");
    } catch (err) {
      setCloudStatus(toMessage(err));
    }
  }

  function openVideoPreview(title: string, source: string, subtitle?: string) {
    const src = buildVideoPreviewUrl(source);
    if (!src) {
      setCloudStatus("没有可预览的视频地址");
      return;
    }
    setVideoPreview({ src, title, subtitle });
    setVideoPreviewError(undefined);
  }

  async function submitCloudImport(rows: CloudImportRow[], automatic: boolean, run: CloudPublishRun): Promise<boolean> {
    if (!api) return false;
    const outputDir = run.outputDir;
    if (!outputDir) {
      setCloudStatus("找不到本地成片目录，无法保存上传续传清单");
      return false;
    }
    const twoLevelTypeId = Number(cloudImportMeta.twoLevelTypeId);
    const videos: CloudImportVideo[] = rows.map((row) => ({
      localPath: row.localPath,
      videoName: resolveCloudVideoName(row, rowPositions.get(row.localPath) ?? 0),
      videoType: cloudImportMeta.videoType,
      twoLevelTypeId,
      labelIds: cloudImportMeta.labelIds,
      videoRight: cloudImportMeta.videoRight,
      url: row.url,
      thirdId: row.thirdId || undefined
    }));
    const batches = splitCloudBatches(videos);
    const importJobs: CloudImportJob[] = [];
    let labelIds = cloudImportMeta.labelIds;
    let completedBatches = 0;
    let completedVideos = 0;
    try {
      for (const [batchIndex, sourceBatch] of batches.entries()) {
        const batchProgress = createCloudBatchProgress(batchIndex, batches.length, videos.length, completedVideos, sourceBatch.length);
        setCloudBatchProgress(batchProgress);
        setCloudStatus(formatCloudBatchStartStatus(batchProgress, automatic ? "混剪已完成，正在提交公网视频" : "正在提交公网视频"));

        const result = await api.importCloudVideos(
          taskId,
          outputDir,
          sourceBatch.map((video) => ({ ...video, labelIds })),
          run
        );
        if (result.ledgerWarning) setLedgerWarning(result.ledgerWarning);
        if (!result.requestId) throw new Error("未收到受理编号，请先核对云管家入库情况");
        completedBatches = batchIndex + 1;
        completedVideos += sourceBatch.length;
        importJobs.push(result);
        rememberCloudImportRequest(result.requestId);
        const rejectedRows = rejectedCloudImportPaths(sourceBatch, result);
        setCloudImportRows((currentRows) => currentRows.map((row) => {
          if (!sourceBatch.some((video) => video.localPath === row.localPath)) return row;
          return {
            ...row,
            submitted: !rejectedRows.has(row.localPath),
            requestId: result.requestId,
            publishedName: sourceBatch.find(video => video.localPath === row.localPath)?.videoName,
            submissionUnconfirmed: false,
            uploadError: rejectedRows.get(row.localPath)
          };
        }));

        const rejectedLabelIds = findRejectedCloudLabelIds(result.errorList);
        if (rejectedLabelIds.length > 0) {
          labelIds = parseCloudLabelIds(labelIds)
            .filter((labelId) => !rejectedLabelIds.includes(labelId))
            .join(",");
          applyRejectedCloudLabelIds(result);
          setCloudStatus(
            `${formatCloudBatchSubmissionStatus(videos.length, batches.length, undefined, undefined, importJobs)}；第 ${batchIndex + 1} 批的标签已失效，剩余 ${videos.length - batchProgress.endIndex} 条未提交。已停止后续批次，请确认标签后点击发布。`
          );
          return false;
        }
      }
      setCloudStatus(formatCloudBatchSubmissionStatus(videos.length, batches.length, undefined, undefined, importJobs));
      return true;
    } catch (err) {
      const failedBatch = Math.min(completedBatches + 1, batches.length);
      const uncertain = new Set(batches[failedBatch - 1].map((video) => video.localPath));
      setCloudImportRows((current) => current.map((row) =>
        uncertain.has(row.localPath) ? { ...row, submissionUnconfirmed: true } : row));
      setCloudStatus(`第 ${failedBatch}/${batches.length} 批未确认受理，前面已提交 ${completedBatches} 批。${toMessage(err)}。重试前请核对云管家入库情况。`);
      return false;
    } finally {
      setCloudBatchProgress(undefined);
    }
  }

  async function queryCloudImportResult() {
    if (!api) return;
    const requestIds = cloudImportRequestIds.length > 0
      ? cloudImportRequestIds
      : cloudImportRequestId.trim()
        ? [cloudImportRequestId.trim()]
        : [];
    if (requestIds.length === 0) return;
    setCloudBusy(true);
    setCloudStatus(undefined);
    try {
      if (queueAccountChanged) throw new Error("请切回原云管家账号");
      const results = await Promise.allSettled(requestIds.map((requestId) => api.queryCloudImportResult(requestId, 1, 50, queue?.id)));
      const importedVideos = results.flatMap((result) => result.status === "fulfilled" ? result.value.list : []);
      const failed = results.filter((result) => result.status === "rejected").length;
      if (importedVideos.length) setCloudImportResults(importedVideos);
      let succeeded = importedVideos.filter((video) => video.status === 10).length;
      let rejected = importedVideos.filter((video) => video.status === 20).length;
      let unresolved = importedVideos.length - succeeded - rejected;
      if (queue) {
        const saved = await api.restoreUploadTask(taskId, queue.id);
        // Historical attempts may contain the same video more than once.
        succeeded = saved.rows.filter(row => row.finalStatus === "success").length;
        rejected = saved.rows.filter(row => row.finalStatus === "failed").length;
        unresolved = saved.rows.filter(row => row.submitted && !row.finalStatus).length;
        const updated = new Map(saved.rows.map(row => [row.localPath, row]));
        setCloudImportRows(rows => rows.map(row => {
          const entry = updated.get(row.localPath);
          return entry?.submitted ? entry : row;
        }));
        void refreshTasks();
      }
      setCloudStatus(`已查询 ${requestIds.length - failed}/${requestIds.length} 批，入库成功 ${succeeded} 条，失败 ${rejected} 条，待确认 ${unresolved} 条${failed ? `，${failed} 批查询失败，请稍后重查` : ""}。`);
    } catch (err) {
      setCloudStatus(toMessage(err));
    } finally {
      setCloudBusy(false);
    }
  }

  function patchCloudImportRow(index: number, patch: Partial<CloudImportRow>) {
    if (cloudBusy || cloudImportRows[index]?.submitted || cloudImportRows[index]?.submissionUnconfirmed) return;
    setCloudImportRows((rows) => rows.map((row, rowIndex) => (
      rowIndex === index ? { ...row, ...patch, submitted: false, uploadError: undefined } : row
    )));
  }

  function fillCloudUrlsFromPrefix() {
    if (queueAccountChanged) return;
    setCloudImportRows((rows) => buildCloudImportRowsFromRows(rows, cloudPublicUrlPrefix));
    setCloudStatus(cloudPublicUrlPrefix.trim() ? "已按前缀生成备用公网导入 URL" : "请先填写备用 URL 前缀");
  }

  function applyCloudUrlBatch() {
    if (queueAccountChanged) return;
    const urls = cloudUrlBatch
      .split(/[\n,，]+/)
      .map((item) => item.trim())
      .filter(Boolean);
    if (urls.length === 0) {
      setCloudStatus("请先粘贴公网 URL");
      return;
    }
    const editable = (row: CloudImportRow, index: number) => Boolean(urls[index] && !row.submitted && !row.submissionUnconfirmed);
    setCloudImportRows((rows) => rows.map((row, index) => (
      editable(row, index) ? { ...row, url: urls[index], uploadError: undefined } : row
    )));
    setCloudStatus(`已填入 ${cloudImportRows.filter(editable).length} 个公网 URL`);
  }

  function resolveCloudVideoName(row: CloudImportRow, index: number): string {
    if ((row.submitted || row.submissionUnconfirmed) && row.publishedName) return row.publishedName;
    if (cloudNameMode === "custom") {
      const base = cloudCustomName.trim() || "成片";
      return `${base}_${String(index + 1).padStart(3, "0")}`;
    }
    if (cloudNameMode === "prefix") {
      const prefix = cloudNamePrefix.trim();
      return `${prefix}${prefix ? "_" : ""}${row.videoName}`;
    }
    return row.videoName;
  }

  return (
    <div aria-hidden={!active} className={active ? "task-tab-workspace active" : "task-tab-workspace"}>
      <main className="app-shell">
      <aside className="sidebar">
        <div className="brand">
          <div className="brand-mark">
            <img src="./logo.png" alt="医博生物" />
          </div>
          <div>
            <h1>医博生物混剪工具</h1>
            <p>{slotSummary}</p>
          </div>
        </div>

        <button className="primary-action" type="button" onClick={createProject} disabled={busy || hasActiveTask || startingJob || cloudBusy}>
          <FolderOpen size={18} />
          <span>{busy ? "处理中" : "选择输出目录"}</span>
        </button>
        <button className="secondary-action" type="button" onClick={createTaskTab}>
          <Plus size={18} />
          <span>新建任务标签</span>
        </button>

        {config && (
          <fieldset disabled={hasActiveTask || startingJob || cloudBusy} className="panel">
            <h2>段落设置</h2>
            <label className="field">
              <span>段落数</span>
              <input
                type="number"
                min="1"
                max="12"
                value={Math.max(1, config.slots.length)}
                onChange={(event) => void setSegmentCount(Number(event.target.value))}
              />
            </label>
            <button className="inline-command" type="button" onClick={addSegment}>
              <ListPlus size={16} />
              <span>添加段落</span>
            </button>
          </fieldset>
        )}

        {config && (
          <fieldset disabled={hasActiveTask || startingJob || cloudBusy} className="panel">
            <h2>导出设置</h2>
            <label className="field">
              <span>混剪位置</span>
              <select value={mixExecutionTarget} onChange={(event) => setMixExecutionTarget(event.target.value as MixExecutionTarget)}>
                <option value="local">本机混剪</option>
                <option value="server">服务器混剪</option>
              </select>
            </label>

            {mixExecutionTarget === "server" && (
              <div className="remote-mix-card">
                <div className="remote-mix-header">
                  <strong>{remoteMixSettings.ok ? "服务器连接成功" : "服务器连接失败"}</strong>
                </div>
                <label className="field">
                  <span>服务器地址</span>
                  <input value={remoteServerUrl} onChange={(event) => setRemoteServerUrl(event.target.value)} />
                </label>
                <label className="field">
                  <span>Token</span>
                  <input
                    type="password"
                    value={remoteToken}
                    placeholder={remoteMixSettings.hasToken ? "已保存，留空不修改" : "填写服务器 Token"}
                    onChange={(event) => setRemoteToken(event.target.value)}
                  />
                </label>
                <div className="remote-mix-actions">
                  <button className="secondary-inline" type="button" onClick={saveRemoteMixServer} disabled={!api}>
                    保存服务器
                  </button>
                  <button className="secondary-inline" type="button" onClick={testRemoteMixServer} disabled={!api || !remoteMixSettings.hasToken}>
                    测试连接
                  </button>
                </div>
                {remoteStatus && <p className="hint-text">{remoteStatus}</p>}
              </div>
            )}

            <label className="field">
              <span>输出模式</span>
              <select
                value={config.exportMode}
                onChange={(event) => updateConfig({ exportMode: event.target.value as ExportMode })}
              >
                <option value="video">只导出视频</option>
              </select>
            </label>

            <label className="field">
              <span>目标</span>
              <select
                value={config.exportTarget ?? "local"}
                onChange={(event) => updateConfig({ exportTarget: event.target.value as ExportTarget })}
              >
                <option value="local">导出到本地</option>
                <option value="cloud">导出到云管家</option>
                <option value="both">本地 + 云管家</option>
              </select>
            </label>

            <label className="field">
              <span>尺寸</span>
              <select
                value={config.videoProfile.canvasMode}
                onChange={(event) =>
                  updateConfig({
                    videoProfile: {
                      ...config.videoProfile,
                      canvasMode: event.target.value as MixProjectConfig["videoProfile"]["canvasMode"]
                    }
                  })
                }
              >
                <option value="original">原来尺寸</option>
                <option value="vertical_9_16">9:16 竖屏</option>
                <option value="horizontal_16_9">16:9 横屏</option>
              </select>
            </label>

            <label className="field">
              <span>帧率</span>
              <select
                value={config.videoProfile.frameRate ?? 30}
                onChange={(event) =>
                  updateConfig({
                    videoProfile: {
                      ...config.videoProfile,
                      frameRate: Number(event.target.value) === 60 ? 60 : 30
                    }
                  })
                }
              >
                <option value={30}>30 FPS（默认）</option>
                <option value={60}>60 FPS（更流畅，导出更慢）</option>
              </select>
            </label>

            <label className="field">
              <span>最大数</span>
              <input
                type="number"
                min="1"
                max="100000"
                step="1"
                value={config.maxCombinations}
                onChange={(event) =>
                  updateConfig({
                    maxCombinations: Math.min(100000, Math.max(1, Math.floor(Number(event.target.value) || 1)))
                  })
                }
              />
            </label>

            <label className="field">
              <span>组合策略</span>
              <select disabled={legacyServer} value={legacyServer ? "legacy" : config.combinationMode ?? "balanced"}
                onChange={e => updateConfig({ combinationMode: e.target.value as MixProjectConfig["combinationMode"] })}>
                {legacyServer && <option value="legacy">服务器兼容轮换</option>}
                <option value="balanced">均衡铺量</option>
                <option value="opening">测开头（固定后段）</option>
              </select>
            </label>
            <label className="field">
              <span>成片质检</span>
              <input type="checkbox" checked={config.qualityCheck ?? false}
                onChange={e => updateConfig({ qualityCheck: e.target.checked })} />
            </label>

            <label className="field">
              <span>任务标题</span>
              <input
                value={config.workflowTitle ?? ""}
                placeholder="例如：术后护理脚本"
                onChange={(event) => updateConfig({ workflowTitle: event.target.value })}
              />
            </label>

            <label className="field">
              <span>成片名称</span>
              <input
                value={config.outputNamePattern ?? ""}
                placeholder="成品"
                onChange={(event) => updateConfig({ outputNamePattern: event.target.value })}
              />
            </label>

            <label className="field">
              <span>原声</span>
              <input
                type="range"
                min="0"
                max="1"
                step="0.05"
                value={config.sourceVolume}
                onChange={(event) => updateConfig({ sourceVolume: Number(event.target.value) })}
              />
              <strong>{Math.round(config.sourceVolume * 100)}%</strong>
            </label>

            <label className="field">
              <span>BGM</span>
              <input
                type="range"
                min="0"
                max="1"
                step="0.05"
                value={config.bgmVolume}
                onChange={(event) => updateConfig({ bgmVolume: Number(event.target.value) })}
              />
              <strong>{Math.round(config.bgmVolume * 100)}%</strong>
            </label>

            <button
              className={speedModeEnabled ? "inline-command speed-mode-button" : "secondary-inline speed-mode-button"}
              type="button"
              onClick={toggleSpeedMode}
              aria-pressed={speedModeEnabled}
            >
              <Zap size={16} />
              <span>{speedModeEnabled ? "恢复标准" : "极速模式"}</span>
            </button>

            <div className="path-line">
              <span>输出</span>
              <button type="button" onClick={() => void api?.revealPath(config.outputDir)} disabled={!api}>
                {config.outputDir}
              </button>
            </div>
          </fieldset>
        )}

        <section className="panel">
          <h2>任务</h2>
          <div className="progress-meta">
            <span>{job.message}</span>
            <strong>{progress}%</strong>
          </div>
          <div className="progress-bar">
            <div style={{ width: `${progress}%` }} />
          </div>
          <div className="stats-grid">
            <Stat label="组合" value={combinations.length} />
            <Stat label="完成" value={job.completed} />
            <Stat label="失败" value={job.failed} />
          </div>
          <div className={`toolbar${canResumeRemoteDownload ? " has-resume-download" : ""}`}>
            <button type="button" onClick={startJob} disabled={!canStart} title="开始">
              <Play size={17} />
            </button>
            <button
              type="button"
              onClick={() =>
                void (api ? runAction(() => (activeMixExecutionTarget === "server" ? api.pauseRemoteJob(taskId) : api.pauseJob(taskId))) : undefined)
              }
              disabled={job.status !== "running"}
              title="暂停"
            >
              <Pause size={17} />
            </button>
            <button
              type="button"
              onClick={() =>
                void (api ? runAction(() => (activeMixExecutionTarget === "server" ? api.resumeRemoteJob(taskId) : api.resumeJob(taskId))) : undefined)
              }
              disabled={job.status !== "paused"}
              title="继续"
            >
              <RotateCcw size={17} />
            </button>
            <button
              type="button"
              onClick={() =>
                void (api ? runAction(() => (activeMixExecutionTarget === "server" ? api.stopRemoteJob(taskId) : api.stopJob(taskId))) : undefined)
              }
              disabled={job.status !== "queued" && job.status !== "running" && job.status !== "paused"}
              title="停止"
            >
              <Square size={17} />
            </button>
            <button
              className={canResumeRemoteDownload ? "resume-download-button" : undefined}
              type="button"
              onClick={() =>
                void (api
                  ? runAction(() => canResumeRemoteDownload
                    ? api.resumeRemoteDownload(taskId, config?.outputDir)
                    : activeMixExecutionTarget === "server"
                      ? api.retryRemoteFailures(taskId)
                      : api.retryFailures(taskId))
                  : undefined)
              }
              disabled={(!canResumeRemoteDownload && job.failures.length === 0) || hasActiveTask || startingJob}
              title={canResumeRemoteDownload ? "继续下载" : "重试失败"}
            >
              {canResumeRemoteDownload ? <Download size={17} /> : <RotateCcw size={17} />}
              {canResumeRemoteDownload && <span>继续下载</span>}
            </button>
          </div>
        </section>

        <section className="panel queue-panel">
          <div className="queue-heading">
            <h2><UploadCloud size={17} />上传任务</h2>
            <button className="icon-command" title="刷新上传任务" type="button" onClick={() => void refreshTasks()} disabled={!cloudUserReady}>
              <RotateCcw size={15} />
            </button>
          </div>
          {queueError && <p className="review-count" role="alert">{queueError}</p>}
          {!cloudUserReady && !config && <div className="queue-login">
            <input value={cloudPhone} placeholder="云管家手机号" onChange={e => setCloudPhone(e.target.value)} />
            <button type="button" className="secondary-inline" onClick={verifyCloudPhone} disabled={cloudBusy || !api}>验证</button>
          </div>}
          {cloudUserReady && !uploadTasks.length && <span className="hint-text">暂无上传任务</span>}
          <div className="queue-list">
            {uploadTasks.map(task => (
              <div key={task.id} className={task.id === queue?.id ? "queue-item selected" : "queue-item"}>
                <button type="button" className="queue-open" title={task.inUse ? "其他标签正在使用" : task.id === queue?.id ? "查看上传进度" : "恢复上传任务"}
                  disabled={task.inUse}
                  onClick={() => {
                    if (task.id === queue?.id) workspace.current?.querySelector(".cloud-publish-footer")?.scrollIntoView({ block: "center" });
                    else onCreateTaskTab(task.id);
                  }}>
                  <strong>{task.title}</strong>
                  <span>{formatDateTime(task.updatedAt)}</span>
                  <span>提交 {task.submitted}/{task.total} · 入库 {task.succeeded}</span>
                  {Boolean(task.held || task.uncertain || task.failed) &&
                    <span className="review-count">暂缓 {task.held} · 待核对 {task.uncertain} · 失败 {task.failed}</span>}
                </button>
                <button className="icon-command" type="button" title="移除任务记录"
                  disabled={task.inUse || task.id === queue?.id} onClick={() => void removeQueue(task.id)}>
                  <Trash2 size={14} />
                </button>
              </div>
            ))}
          </div>
        </section>

        <section className="panel">
          <h2>更新</h2>
          <div className="update-box">
            <span>当前版本 {updateSnapshot.currentVersion}</span>
            <strong>{updateMessage}</strong>
            {typeof updateSnapshot.progressPercent === "number" && (
              <div className="progress-bar">
                <div style={{ width: `${Math.round(updateSnapshot.progressPercent)}%` }} />
              </div>
            )}
          </div>
          <div className="update-actions">
            <button
              className="secondary-inline"
              type="button"
              onClick={checkForUpdates}
              disabled={!api || ["checking", "downloading", "downloaded", "installing"].includes(updateSnapshot.status)}
            >
              检查更新
            </button>
            {updateSnapshot.status === "available" && updateSnapshot.canAutoUpdate && (
              <button className="inline-command" type="button" onClick={() => void startAutomaticUpdate()} disabled={hasActiveTask || cloudBusy}>
                <Download size={16} />
                下载并安装
              </button>
            )}
            <button
              className="inline-command"
              type="button"
              onClick={() => void openReleasePage()}
              disabled={!api}
            >
              打开下载页
            </button>
            <button className="secondary-inline" type="button" onClick={openReleaseNotes} disabled={!api || releaseNotesLoading}>
              <FileText size={15} />
              更新日志
            </button>
            {updateSnapshot.downloadSource === "intranet" && <span className="update-source">下载源：公司内网</span>}
          </div>
        </section>
      </aside>

      <section className="workspace" ref={workspace}>
        {!api && (
          <div className="notice">
            <AlertTriangle size={18} />
            <span>当前是普通浏览器预览，只能看界面。请使用 Electron 桌面窗口来读取本地素材和导出视频。</span>
          </div>
        )}

        {error && (
          <div className="notice error">
            <AlertTriangle size={18} />
            <span>{error}</span>
          </div>
        )}

        {warnings.map((warning) => (
          <div className="notice" key={warning}>
            <AlertTriangle size={18} />
            <span>{warning}</span>
          </div>
        ))}

        <section className="overview-band">
          <div>
            <h2>{!config && queue ? queue.title : "手动段落混剪"}</h2>
            <p>{config?.outputDir ?? queue?.outputDir ?? "先选择输出目录，然后创建段落并添加素材"}</p>
          </div>
          <div className="count-pill">
            <Video size={18} />
            <span>{config ? `${combinations.length} 个组合` : `${cloudImportRows.length} 条视频`}</span>
          </div>
        </section>

        {qualityPanel}
        {config ? (
          <div className="content-grid">
            <fieldset disabled={hasActiveTask || startingJob || cloudBusy} className="panel full">
              <h2>段落素材</h2>
              <div className="manual-slot-list">
                {config.slots.map((slot) => (
                  <div className="manual-slot" key={slot.name}>
                    <div className="slot-head">
                      <div>
                        <strong>段落 {slot.name}</strong>
                        <span>{slot.assets.length} 个候选素材</span>
                      </div>
                      <div className="row-actions">
                        <button type="button" onClick={() => void addVideoAssets(slot.name)} title="添加视频">
                          <Plus size={16} />
                        </button>
                        <button
                          type="button"
                          onClick={() => void removeSegment(slot.name)}
                          disabled={config.slots.length <= 1}
                          title="删除段落"
                        >
                          <Trash2 size={16} />
                        </button>
                      </div>
                    </div>
                    <AssetChips
                      assets={slot.assets}
                      onPreview={(asset) => openVideoPreview(asset.name, asset.path, `段落 ${slot.name}`)}
                      onRemove={(assetId) => void removeAsset(slot.name, assetId)}
                    />
                  </div>
                ))}
              </div>
            </fieldset>

            <fieldset disabled={hasActiveTask || startingJob || cloudBusy} className="panel wide">
              <h2>BGM 素材</h2>
              <button className="inline-command" type="button" onClick={addBgmTrack}>
                <ListPlus size={16} />
                <span>添加 BGM 轨道</span>
              </button>
              <div className="bgm-track-list">
                {normalizeBgmTracks(config).map((track) => (
                  <div className="bgm-track-card" key={track.id}>
                    <div className="slot-head">
                      <div>
                        <strong>{track.name}</strong>
                        <span>{track.assets.length} 个候选音乐</span>
                      </div>
                      <div className="row-actions">
                        <button type="button" onClick={() => void addBgmAssets(track.id)} title="添加音乐">
                          <Music size={16} />
                        </button>
                        <button
                          type="button"
                          onClick={() => void removeBgmTrack(track.id)}
                          disabled={normalizeBgmTracks(config).length <= 1}
                          title="删除 BGM 轨道"
                        >
                          <Trash2 size={16} />
                        </button>
                      </div>
                    </div>
                    <AssetChips assets={track.assets} onRemove={(assetId) => void removeBgm(track.id, assetId)} />
                    <BgmRangeControls
                      config={config}
                      range={track.range}
                      onChange={(range) => {
                        const tracks = normalizeBgmTracks(config).map((currentTrack) =>
                          currentTrack.id === track.id ? { ...currentTrack, range } : currentTrack
                        );
                        updateConfig({
                          bgmTracks: tracks,
                          bgmAssets: tracks[0]?.assets ?? [],
                          bgmRange: tracks[0]?.range ?? defaultBgmRange(config)
                        });
                      }}
                    />
                  </div>
                ))}
              </div>
            </fieldset>

            <section className="panel full">
              <h2>云管家登录</h2>
              <div className="cloud-login-summary">
                <div>
                  <CheckCircle2 size={18} />
                  <strong>{cloudUserReady ? "已匹配云管家账号" : "云管家账号待验证"}</strong>
                  <span>{selectedCloudAccount}</span>
                </div>
                <div>
                  <Cloud size={18} />
                  <strong>{cloudSettings.hasUploadToken ? "已保存上传授权" : "发布功能待授权"}</strong>
                  <span>
                    {cloudSettings.hasUploadToken
                      ? "直传前会验证授权有效性。"
                      : "需要发布本地成片时，点击授权并完成网页登录。"}
                  </span>
                </div>
              </div>
              <div className="cloud-form cloud-login-form">
                <label>
                  <span>手机号</span>
                  <input
                    value={cloudPhone}
                    placeholder="输入手机号匹配云管家身份"
                    onChange={(event) => setCloudPhone(event.target.value)}
                  />
                </label>
                <label>
                  <span>登录用户</span>
                  <input value={selectedCloudAccount} readOnly />
                </label>
              </div>
              <div className="cloud-actions">
                <button className="secondary-inline" type="button" onClick={testCloudConnection} disabled={cloudBusy || !api}>
                  测试连接
                </button>
                <button className="secondary-inline" type="button" onClick={() => void captureCloudUploadToken()} disabled={cloudBusy || !api}>
                  自动获取上传授权
                </button>
                <button className="inline-command" type="button" onClick={verifyCloudPhone} disabled={cloudBusy || !api}>
                  <LogIn size={16} />
                  <span>验证手机号</span>
                </button>
                <button
                  className="secondary-inline"
                  type="button"
                  onClick={() => void logoutCloudAccount()}
                  disabled={cloudBusy || !api || (!cloudSettings.accountKey && !cloudSettings.hasUploadToken)}
                >
                  <LogOut size={16} />
                  <span>退出当前账号</span>
                </button>
              </div>
              {cloudStatus && <p className="cloud-status">{cloudStatus}</p>}
            </section>

            <section className="panel full">
              <h2>云素材选择器</h2>
              <div className="cloud-search">
                <label>
                  <span>关键词</span>
                  <input
                    value={cloudQuery.name ?? ""}
                    placeholder="视频名称或描述"
                    onChange={(event) => setCloudQuery({ ...cloudQuery, name: event.target.value || undefined, pageNo: 1 })}
                  />
                </label>
                <label>
                  <span>视频类型</span>
                  <select
                    value={cloudQuery.videoType ?? ""}
                    onChange={(event) =>
                      setCloudQuery({
                        ...cloudQuery,
                        videoType: event.target.value === "" ? undefined : Number(event.target.value),
                        pageNo: 1
                      })
                    }
                  >
                    <option value="">全部</option>
                    <option value="0">成片</option>
                    <option value="1">素材</option>
                    <option value="2">第三方</option>
                    <option value="3">图片</option>
                    <option value="4">文案</option>
                  </select>
                </label>
                <label>
                  <span>二级分类</span>
                  <input
                    value={cloudQuery.twoLevelTypeIds ?? ""}
                    placeholder="多个用英文逗号"
                    onChange={(event) =>
                      setCloudQuery({ ...cloudQuery, twoLevelTypeIds: event.target.value || undefined, pageNo: 1 })
                    }
                  />
                </label>
                <label>
                  <span>标签</span>
                  <input
                    value={cloudQuery.includeLabelIds ?? ""}
                    placeholder="多个用英文逗号"
                    onChange={(event) =>
                      setCloudQuery({ ...cloudQuery, includeLabelIds: event.target.value || undefined, pageNo: 1 })
                    }
                  />
                </label>
                <label>
                  <span>加入段落</span>
                  <select value={cloudTargetSlot} onChange={(event) => setCloudTargetSlot(event.target.value)}>
                    {config.slots.map((slot) => (
                      <option value={slot.name} key={slot.name}>
                        {slot.name}
                      </option>
                    ))}
                  </select>
                </label>
                <button
                  className="inline-command"
                  type="button"
                  onClick={() => void searchCloudVideos({ ...cloudQuery, pageNo: 1 })}
                  disabled={cloudBusy || !api}
                >
                  <Search size={16} />
                  <span>查询</span>
                </button>
              </div>
              <CloudVideoTable
                videos={cloudVideos}
                total={cloudVideoTotal}
                onPreview={(video) => openVideoPreview(video.name || `云素材 ${video.id}`, video.videoUrl ?? "", "云管家素材")}
                onAdd={(video) => void addCloudVideoToSlot(video, false)}
                onAddRaw={(video) => void addCloudVideoToSlot(video, true)}
                disabled={cloudBusy}
              />
            </section>

            <section className="panel full">
              <div className="queue-heading">
                <h2>组合预览</h2>
                {!legacyServer && <button type="button" className="secondary-inline" title="重新分配候选顺序"
                  disabled={!combinations.length || hasActiveTask || busy || cloudBusy || startingJob}
                  onClick={() => updateConfig({ combinationSeed: (config.combinationSeed ?? 0) + 1 })}>
                  <Shuffle size={15} />换一组
                </button>}
              </div>
              <CombinationCoverage config={config} combinations={combinations} />
              <CombinationTable
                combinations={combinations}
                onPreview={(combination) => openVideoPreview(combination.id, combination.targetVideoPath, basename(combination.targetVideoPath))}
              />
            </section>

            {job.failures.length > 0 && (
              <section className="panel full">
                <h2>失败日志</h2>
                <div className="failure-list">
                  {job.failures.map((failure) => (
                    <div key={`${failure.combinationId}-${failure.message}`}>
                      <AlertTriangle size={16} />
                      <span>{failure.combinationId}</span>
                      <p>{failure.message}</p>
                    </div>
                  ))}
                </div>
              </section>
            )}

            {config && (
              <section className="panel full cloud-publish-shell">
                <aside className="cloud-publish-nav">
                  <span>页面导航</span>
                  <a href="#cloud-upload-block">视频上传</a>
                  <a href="#cloud-info-block">视频信息</a>
                  <a href="#cloud-permission-block">权限设置</a>
                </aside>
                <div className="cloud-publish-main">
                  <section className="cloud-publish-card" id="cloud-upload-block">
                    <div className="cloud-publish-title">
                      <UploadCloud size={18} />
                      <h2>视频上传</h2>
                      <span>每批最多 50 条，超出后自动分批。</span>
                    </div>
                    <div className="cloud-drop-zone">
                      <div className="cloud-drop-head">
                        <Plus size={22} />
                        <strong>粘贴或拖拽至此，或点击上传按钮上传</strong>
                      </div>
                      <div className="cloud-upload-choices">
                        <button type="button" onClick={() => void selectCloudUploadVideos()} disabled={cloudBusy || !api}>
                          <Video size={22} />
                          <strong>选择视频</strong>
                          <span>支持单个或多个文件上传</span>
                        </button>
                        <button type="button" onClick={() => void selectCloudUploadFolder()} disabled={cloudBusy || !api}>
                          <FolderOpen size={22} />
                          <strong>选择文件夹</strong>
                          <span>自动扫描文件夹，仅将视频格式加入上传队列</span>
                        </button>
                      </div>
                    </div>
                    <div className="cloud-process-block">
                      <h3>视频处理</h3>
                      <label className="switch-row">
                        <span>是否同步到云端</span>
                        <input
                          type="checkbox"
                          checked={cloudSyncEnabled}
                          onChange={(event) => setCloudSyncEnabled(event.target.checked)}
                        />
                      </label>
                      <div className="radio-row">
                        <span>旋转视频</span>
                        {[
                          ["none", "不旋转"],
                          ["clockwise90", "顺时针旋转90°"],
                          ["counterClockwise90", "逆时针旋转90°"],
                          ["rotate180", "旋转180°"]
                        ].map(([value, label]) => (
                          <label key={value}>
                            <input
                              type="radio"
                              checked={cloudRotation === value}
                              onChange={() => setCloudRotation(value as CloudVideoRotation)}
                            />
                            {label}
                          </label>
                        ))}
                      </div>
                    </div>
                  </section>

                  <section className="cloud-publish-card" id="cloud-info-block">
                    <div className="cloud-publish-title">
                      <FileText size={18} />
                      <h2>视频信息</h2>
                      <span>填写视频分区、分类、发布方式、命名</span>
                    </div>
                    {cloudPublishProfileControls}
                    <div className="cloud-info-form">
                      <div className="form-line">
                        <span className="required">视频分区</span>
                        <div className="segmented-row">
                          {[
                            [0, "成片"],
                            [1, "素材"],
                            [2, "第三方"]
                          ].map(([value, label]) => (
                            <button
                              type="button"
                              className={cloudImportMeta.videoType === value ? "selected" : ""}
                              key={value}
                              onClick={() => {
                                const videoType = Number(value);
                                setCloudImportMeta({
                                  ...cloudImportMeta,
                                  videoType,
                                  oneLevelTypeId: "",
                                  twoLevelTypeId: "",
                                  labelIds: ""
                                });
                                void loadCloudTaxonomy(videoType);
                              }}
                            >
                              {label}
                            </button>
                          ))}
                        </div>
                      </div>
                      <div className="form-line">
                        <span className="required">视频分类</span>
                        <div className="classification-box">
                          <select
                            value={cloudImportMeta.oneLevelTypeId}
                            onChange={(event) =>
                              setCloudImportMeta({
                                ...cloudImportMeta,
                                oneLevelTypeId: event.target.value,
                                twoLevelTypeId: "",
                                labelIds: ""
                              })
                            }
                          >
                            <option value="">请选择一级分类</option>
                            {oneLevelTypes.map((type) => (
                              <option value={type.id} key={type.id}>
                                {type.name}
                              </option>
                            ))}
                          </select>
                          <select
                            value={cloudImportMeta.twoLevelTypeId}
                            onChange={(event) => {
                              const twoLevelTypeId = event.target.value;
                              setCloudImportMeta({ ...cloudImportMeta, twoLevelTypeId, labelIds: "" });
                              void loadCloudLabelsForSelection(cloudImportMeta.videoType, cloudImportMeta.oneLevelTypeId, twoLevelTypeId);
                            }}
                          >
                            <option value="">请选择二级分类</option>
                            {twoLevelTypes.map((type) => (
                              <option value={type.id} key={type.id}>
                                {type.name}
                              </option>
                            ))}
                          </select>
                          <div className="category-chip-board">
                            <span>主类目</span>
                            {oneLevelTypes.slice(0, 8).map((type) => (
                              <button
                                type="button"
                                className={cloudImportMeta.oneLevelTypeId === String(type.id) ? "selected" : ""}
                                key={type.id}
                                onClick={() =>
                                  setCloudImportMeta({
                                    ...cloudImportMeta,
                                    oneLevelTypeId: String(type.id),
                                    twoLevelTypeId: "",
                                    labelIds: ""
                                  })
                                }
                              >
                                {type.name}
                              </button>
                            ))}
                            <span>二级分类</span>
                            {twoLevelTypes.slice(0, 10).map((type) => (
                              <button
                                type="button"
                                className={cloudImportMeta.twoLevelTypeId === String(type.id) ? "selected" : ""}
                                key={type.id}
                                onClick={() => {
                                  const twoLevelTypeId = String(type.id);
                                  setCloudImportMeta({ ...cloudImportMeta, twoLevelTypeId, labelIds: "" });
                                  void loadCloudLabelsForSelection(cloudImportMeta.videoType, cloudImportMeta.oneLevelTypeId, twoLevelTypeId);
                                }}
                              >
                                {type.name}
                              </button>
                            ))}
                          </div>
                        </div>
                      </div>
                      <div className="form-line">
                        <span className="required">标签</span>
                        <CloudLabelPicker
                          labels={flattenedLabels}
                          value={cloudImportMeta.labelIds}
                          onChange={editCloudLabels}
                        />
                      </div>
                      <div className="form-line">
                        <span className="required">发布形式</span>
                        <div className="segmented-row wide">
                          <button
                            type="button"
                            className={cloudPublishMode === "single" ? "selected" : ""}
                            onClick={() => setCloudPublishMode("single")}
                          >
                            单个视频
                          </button>
                          <button
                            type="button"
                            className={cloudPublishMode === "collection" ? "selected" : ""}
                            onClick={() => setCloudPublishMode("collection")}
                          >
                            视频合集
                          </button>
                        </div>
                      </div>
                      <div className="form-line">
                        <span className="required">视频名称</span>
                        <div className="name-mode-grid">
                          <label>
                            <input
                              type="radio"
                              checked={cloudNameMode === "file"}
                              onChange={() => setCloudNameMode("file")}
                            />
                            使用文件名称
                          </label>
                          <label>
                            <input
                              type="radio"
                              checked={cloudNameMode === "custom"}
                              onChange={() => setCloudNameMode("custom")}
                            />
                            自定义
                          </label>
                          <label>
                            <input
                              type="radio"
                              checked={cloudNameMode === "prefix"}
                              onChange={() => setCloudNameMode("prefix")}
                            />
                            前缀+文件名称
                          </label>
                          {cloudNameMode === "custom" && (
                            <input value={cloudCustomName} placeholder="例如：医博成片" onChange={(event) => setCloudCustomName(event.target.value)} />
                          )}
                          {cloudNameMode === "prefix" && (
                            <input value={cloudNamePrefix} placeholder="例如：医博生物" onChange={(event) => setCloudNamePrefix(event.target.value)} />
                          )}
                        </div>
                      </div>
                      <div className="form-line">
                        <span>备用公网 URL</span>
                        <div className="cloud-url-tools compact-url">
                          <input
                            value={cloudPublicUrlPrefix}
                            placeholder="已有 CDN 地址时可填前缀，作为备用导入方式"
                            onChange={(event) => setCloudPublicUrlPrefix(event.target.value)}
                          />
                          <textarea
                            value={cloudUrlBatch}
                            placeholder="每行一个公网视频 URL；顺序对应下方成片清单"
                            onChange={(event) => setCloudUrlBatch(event.target.value)}
                          />
                          <div className="cloud-actions compact">
                            <button className="secondary-inline" type="button" onClick={fillCloudUrlsFromPrefix} disabled={cloudBusy}>
                              按前缀生成 URL
                            </button>
                            <button className="secondary-inline" type="button" onClick={applyCloudUrlBatch} disabled={cloudBusy}>
                              批量填入 URL
                            </button>
                          </div>
                        </div>
                      </div>
                    </div>
                  </section>

                  <section className="cloud-publish-card" id="cloud-permission-block">
                    <div className="cloud-publish-title">
                      <Cloud size={18} />
                      <h2>权限设置</h2>
                      <span>上传前确认视频分类和可见范围</span>
                    </div>
                    <div className="cloud-info-form">
                      <div className="form-line">
                        <span>可见性</span>
                        <select
                          value={cloudImportMeta.videoRight}
                          onChange={(event) => setCloudImportMeta({ ...cloudImportMeta, videoRight: Number(event.target.value) })}
                        >
                          <option value={0}>公开</option>
                          <option value={1}>团队成员</option>
                          <option value={2}>小组成员</option>
                          <option value={3}>公共资源</option>
                        </select>
                      </div>
                      <div className="cloud-actions">
                        <button
                          className="secondary-inline"
                          type="button"
                          onClick={() => void loadCloudTaxonomy()}
                          disabled={cloudBusy || !api || !cloudUserReady}
                        >
                          获取分类
                        </button>
                        <span className="cloud-inline-note">
                          {cloudSettings.hasUploadToken
                            ? "上传授权已保存，直传前验证。"
                            : "未获取上传授权，不能直传本地 mp4；可用公网 URL 导入备用。"}
                        </span>
                      </div>
                    </div>
                  </section>

                  <CloudImportTable
                    rows={cloudImportRows}
                    busy={cloudBusy || queueAccountChanged}
                    onPatch={patchCloudImportRow}
                    onPreview={(row) => openVideoPreview(row.videoName, row.localPath, "待发布本地视频")}
                    resolveName={resolveCloudVideoName}
                  />
                  <div className="cloud-publish-footer">
                    <label className="delivery-select">
                      <span>成片去向</span>
                      <select
                        value={config.exportTarget ?? "local"}
                        onChange={(event) => updateConfig({ exportTarget: event.target.value as ExportTarget })}
                      >
                        <option value="local">本地下载</option>
                        <option value="cloud">上传云管家</option>
                        <option value="both">本地 + 云管家</option>
                      </select>
                    </label>
                    <button className="secondary-inline" type="button" onClick={() => void openLocalExports()} disabled={!api}>
                      本地下载
                    </button>
                    <button
                      className="secondary-inline"
                      type="button"
                      onClick={() => void publishVideos(true)}
                      disabled={cloudBusy || !api || queueAccountChanged || cloudLedgerLoading}
                    >
                      发布后，相同配置继续上传
                    </button>
                    <button className="secondary-inline" type="button" onClick={importCloudVideos} disabled={cloudBusy || !api || queueAccountChanged || cloudLedgerLoading}>
                      公网 URL 导入
                    </button>
                    <input
                      className="request-input"
                      value={cloudImportRequestId}
                      placeholder="最后一批 requestId（多批会自动汇总）"
                      onChange={(event) => {
                        setCloudImportRequestId(event.target.value);
                        setCloudImportRequestIds([]);
                      }}
                    />
                    <button
                      className="secondary-inline"
                      type="button"
                      onClick={queryCloudImportResult}
                      disabled={cloudBusy || !api || (cloudImportRequestIds.length === 0 && !cloudImportRequestId.trim())}
                    >
                      查询结果
                    </button>
                    {cloudUploadPauseState !== "idle" && (
                      <button className="secondary-inline cloud-upload-pause" type="button" onClick={() => void toggleCloudUploadPause()}>
                        {cloudUploadPauseState === "running" ? <Pause size={16} /> : <Play size={16} />}
                        {cloudUploadPauseState === "running" ? "暂停上传" : "继续上传"}
                      </button>
                    )}
                    <button
                      className="publish-button"
                      type="button"
                      onClick={() => void publishVideos(false)}
                      disabled={cloudBusy || !api || queueAccountChanged || cloudLedgerLoading}
                    >
                      发布
                    </button>
                    {authorizeUpload}
                    {cloudActions}
                    {cloudFeedback}
                  </div>
                  {cloudImportResults.length > 0 && <CloudImportResultTable results={cloudImportResults} />}
                </div>
              </section>
            )}
          </div>
        ) : (
          <>
            {!queue && <div className="empty-state">
              <CheckCircle2 size={40} />
              <h2>先选择输出目录</h2>
              <p>之后你可以自己添加段落，并给每个段落放入候选视频素材；也可以直接使用下方云管家上传页发布视频。</p>
            </div>}
            <section className="panel full cloud-publish-shell">
              <aside className="cloud-publish-nav">
                <span>页面导航</span>
                <a href="#cloud-upload-standalone">视频上传</a>
                <a href="#cloud-info-standalone">视频信息</a>
                <a href="#cloud-permission-standalone">权限设置</a>
              </aside>
              <div className="cloud-publish-main">
                <section className="cloud-publish-card" id="cloud-upload-standalone">
                  <div className="cloud-publish-title">
                    <UploadCloud size={18} />
                    <h2>视频上传</h2>
                    <span>支持拖拽页同款流程：选择视频、选择文件夹、加入待发布列表。</span>
                  </div>
                  <div className="cloud-drop-zone">
                    <div className="cloud-drop-head">
                      <Plus size={22} />
                      <strong>粘贴或拖拽至此，或点击上传按钮上传</strong>
                    </div>
                    <div className="cloud-upload-choices">
                      <button type="button" onClick={() => void selectCloudUploadVideos()} disabled={cloudBusy || !api}>
                        <Video size={22} />
                        <strong>选择视频</strong>
                        <span>支持单个或多个文件上传</span>
                      </button>
                      <button type="button" onClick={() => void selectCloudUploadFolder()} disabled={cloudBusy || !api}>
                        <FolderOpen size={22} />
                        <strong>选择文件夹</strong>
                        <span>自动扫描文件夹，仅将视频格式加入上传队列</span>
                      </button>
                    </div>
                  </div>
                  <div className="cloud-process-block">
                    <h3>视频处理</h3>
                    <label className="switch-row">
                      <span>是否同步到云端</span>
                      <input type="checkbox" checked={cloudSyncEnabled} onChange={(event) => setCloudSyncEnabled(event.target.checked)} />
                    </label>
                    <div className="radio-row">
                      <span>旋转视频</span>
                      {[
                        ["none", "不旋转"],
                        ["clockwise90", "顺时针旋转90°"],
                        ["counterClockwise90", "逆时针旋转90°"],
                        ["rotate180", "旋转180°"]
                      ].map(([value, label]) => (
                        <label key={value}>
                          <input
                            type="radio"
                            checked={cloudRotation === value}
                            onChange={() => setCloudRotation(value as CloudVideoRotation)}
                          />
                          {label}
                        </label>
                      ))}
                    </div>
                  </div>
                </section>
                <section className="cloud-publish-card" id="cloud-info-standalone">
                  <div className="cloud-publish-title">
                    <FileText size={18} />
                    <h2>视频信息</h2>
                    <span>填写视频分区、分类、发布方式、命名。</span>
                  </div>
                  {cloudPublishProfileControls}
                  <div className="cloud-info-form">
                    <div className="form-line">
                      <span className="required">视频分区</span>
                      <div className="segmented-row">
                        {[
                          [0, "成片"],
                          [1, "素材"],
                          [2, "第三方"]
                        ].map(([value, label]) => (
                          <button
                            type="button"
                            className={cloudImportMeta.videoType === value ? "selected" : ""}
                            key={value}
                            onClick={() => {
                              const videoType = Number(value);
                              setCloudImportMeta({ ...cloudImportMeta, videoType, oneLevelTypeId: "", twoLevelTypeId: "", labelIds: "" });
                              void loadCloudTaxonomy(videoType);
                            }}
                          >
                            {label}
                          </button>
                        ))}
                      </div>
                    </div>
                    <div className="form-line">
                      <span className="required">视频分类</span>
                      <div className="classification-box">
                        <select
                          value={cloudImportMeta.oneLevelTypeId}
                          onChange={(event) =>
                            setCloudImportMeta({ ...cloudImportMeta, oneLevelTypeId: event.target.value, twoLevelTypeId: "", labelIds: "" })
                          }
                        >
                          <option value="">请选择一级分类</option>
                          {oneLevelTypes.map((type) => (
                            <option value={type.id} key={type.id}>
                              {type.name}
                            </option>
                          ))}
                        </select>
                        <select
                          value={cloudImportMeta.twoLevelTypeId}
                          onChange={(event) => {
                            const twoLevelTypeId = event.target.value;
                            setCloudImportMeta({ ...cloudImportMeta, twoLevelTypeId, labelIds: "" });
                            void loadCloudLabelsForSelection(cloudImportMeta.videoType, cloudImportMeta.oneLevelTypeId, twoLevelTypeId);
                          }}
                        >
                          <option value="">请选择二级分类</option>
                          {twoLevelTypes.map((type) => (
                            <option value={type.id} key={type.id}>
                              {type.name}
                            </option>
                          ))}
                        </select>
                      </div>
                    </div>
                    <div className="form-line">
                      <span className="required">发布形式</span>
                      <div className="segmented-row wide">
                        <button type="button" className={cloudPublishMode === "single" ? "selected" : ""} onClick={() => setCloudPublishMode("single")}>
                          单个视频
                        </button>
                        <button
                          type="button"
                          className={cloudPublishMode === "collection" ? "selected" : ""}
                          onClick={() => setCloudPublishMode("collection")}
                        >
                          视频合集
                        </button>
                      </div>
                    </div>
                    <div className="form-line">
                      <span className="required">标签</span>
                      <CloudLabelPicker
                        labels={flattenedLabels}
                        value={cloudImportMeta.labelIds}
                        onChange={editCloudLabels}
                      />
                    </div>
                    <div className="form-line">
                      <span className="required">视频名称</span>
                      <div className="name-mode-grid">
                        <label>
                          <input type="radio" checked={cloudNameMode === "file"} onChange={() => setCloudNameMode("file")} />
                          使用文件名称
                        </label>
                        <label>
                          <input type="radio" checked={cloudNameMode === "custom"} onChange={() => setCloudNameMode("custom")} />
                          自定义
                        </label>
                        <label>
                          <input type="radio" checked={cloudNameMode === "prefix"} onChange={() => setCloudNameMode("prefix")} />
                          前缀+文件名称
                        </label>
                      </div>
                    </div>
                  </div>
                </section>
                <section className="cloud-publish-card" id="cloud-permission-standalone">
                  <div className="cloud-publish-title">
                    <Cloud size={18} />
                    <h2>权限设置</h2>
                    <span>发布前确认视频分类和可见范围。</span>
                  </div>
                  <div className="cloud-info-form">
                    <div className="form-line">
                      <span>可见性</span>
                      <select
                        value={cloudImportMeta.videoRight}
                        onChange={(event) => setCloudImportMeta({ ...cloudImportMeta, videoRight: Number(event.target.value) })}
                      >
                        <option value={0}>公开</option>
                        <option value={1}>团队成员</option>
                        <option value={2}>小组成员</option>
                        <option value={3}>公共资源</option>
                      </select>
                    </div>
                    <div className="cloud-actions">
                      <button className="secondary-inline" type="button" onClick={() => void loadCloudTaxonomy()} disabled={cloudBusy || !api || !cloudUserReady}>
                        获取分类
                      </button>
                      <span className="cloud-inline-note">
                        {cloudSettings.hasUploadToken ? "上传授权已保存，直传前验证。" : "未获取上传授权，不能直传本地 mp4。"}
                      </span>
                    </div>
                  </div>
                </section>
                <CloudImportTable
                  rows={cloudImportRows}
                  busy={cloudBusy || queueAccountChanged}
                  onPatch={patchCloudImportRow}
                  onPreview={(row) => openVideoPreview(row.videoName, row.localPath, "待发布本地视频")}
                  resolveName={resolveCloudVideoName}
                />
                <div className="cloud-publish-footer">
                  <button className="secondary-inline" type="button" onClick={() => void openLocalExports()} disabled={!api}>
                    本地下载
                  </button>
                  <button className="secondary-inline" type="button" onClick={importCloudVideos} disabled={cloudBusy || !api}>
                    公网 URL 导入
                  </button>
                  {cloudUploadPauseState !== "idle" && (
                    <button className="secondary-inline cloud-upload-pause" type="button" onClick={() => void toggleCloudUploadPause()}>
                      {cloudUploadPauseState === "running" ? <Pause size={16} /> : <Play size={16} />}
                      {cloudUploadPauseState === "running" ? "暂停上传" : "继续上传"}
                    </button>
                  )}
                  <button className="publish-button" type="button" onClick={() => void publishVideos(false)} disabled={cloudBusy || !api || queueAccountChanged}>
                    {restoreId ? "继续发布" : "发布"}
                  </button>
                  {authorizeUpload}
                  {cloudActions}
                  <button className="secondary-inline" type="button" onClick={queryCloudImportResult}
                    disabled={cloudBusy || !api || !cloudImportRequestIds.length}>查询结果</button>
                  {cloudFeedback}
                </div>
                {cloudImportResults.length > 0 && <CloudImportResultTable results={cloudImportResults} />}
              </div>
            </section>
          </>
        )}
      </section>
      {releaseNotesOpen && (
        <div className="modal-backdrop" onClick={() => setReleaseNotesOpen(false)}>
          <section
            className="release-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="release-notes-title"
            onClick={(event) => event.stopPropagation()}
          >
            <header className="release-modal-head">
              <div>
                <span>更新日志</span>
                <h2 id="release-notes-title">{releaseNotes?.name ?? "正在获取最新版本"}</h2>
              </div>
              <button type="button" onClick={() => setReleaseNotesOpen(false)} title="关闭">
                <X size={18} />
              </button>
            </header>
            <div className="release-meta">
              <span>当前版本 {updateSnapshot.currentVersion}</span>
              {releaseNotes && <span>最新版本 {releaseNotes.version}</span>}
              {releaseNotes?.publishedAt && <span>{formatDateTime(releaseNotes.publishedAt)}</span>}
            </div>
            <div className="release-body">
              {releaseNotesLoading && <p className="muted">正在读取 GitHub 更新日志...</p>}
              {releaseNotesError && (
                <div className="notice error">
                  <AlertTriangle size={18} />
                  <span>{releaseNotesError}</span>
                </div>
              )}
              {!releaseNotesLoading && !releaseNotesError && <pre>{releaseNotes?.body ?? "暂时没有更新日志。"}</pre>}
            </div>
            <footer className="release-modal-actions">
              <button className="secondary-inline" type="button" onClick={openReleaseNotes} disabled={!api || releaseNotesLoading}>
                刷新日志
              </button>
              <button className="inline-command" type="button" onClick={openReleasePage} disabled={!api || !releaseNotes?.url}>
                打开发布页
              </button>
            </footer>
          </section>
        </div>
      )}
      {videoPreview && (
        <VideoPreviewWindow
          preview={videoPreview}
          error={videoPreviewError}
          onError={() => setVideoPreviewError("预览失败：请确认视频文件已生成，或视频地址可以访问。")}
          onClose={() => {
            setVideoPreview(undefined);
            setVideoPreviewError(undefined);
          }}
        />
      )}
      </main>
    </div>
  );
}

function VideoPreviewWindow({
  preview,
  error,
  onError,
  onClose
}: {
  preview: VideoPreviewState;
  error?: string;
  onError: () => void;
  onClose: () => void;
}) {
  return (
    <section className="video-preview-window" aria-label="视频预览">
      <header>
        <div>
          <strong>{preview.title}</strong>
          {preview.subtitle && <span>{preview.subtitle}</span>}
        </div>
        <button type="button" onClick={onClose} title="关闭预览">
          <X size={16} />
        </button>
      </header>
      <video key={preview.src} src={preview.src} controls playsInline onError={onError} />
      {error && <p>{error}</p>}
    </section>
  );
}

function AssetChips({
  assets,
  onPreview,
  onRemove
}: {
  assets: AssetInfo[];
  onPreview?: (asset: AssetInfo) => void;
  onRemove: (assetId: string) => void;
}) {
  if (assets.length === 0) {
    return <p className="empty-line">还没有添加素材</p>;
  }

  return (
    <div className="asset-chip-list">
      {assets.map((asset) => (
        <span className="asset-chip" key={asset.id}>
          <span>{asset.name}</span>
          {asset.kind === "video" && onPreview && (
            <button type="button" onClick={() => onPreview(asset)} title="预览">
              <Eye size={14} />
            </button>
          )}
          <button type="button" onClick={() => onRemove(asset.id)} title="移除">
            <X size={14} />
          </button>
        </span>
      ))}
    </div>
  );
}

function Stat({ label, value }: { label: string; value: number }) {
  return (
    <div className="stat">
      <span>{label}</span>
      <strong>{value}</strong>
    </div>
  );
}

function CloudLabelPicker({
  labels,
  value,
  onChange
}: {
  labels: CloudVideoLabel[];
  value: string;
  onChange: (labelIds: string) => void;
}) {
  const selectedIds = new Set(parseCloudLabelIds(value));
  const selectedLabels = labels.filter((label) => selectedIds.has(String(label.id)));

  function updateSelection(labelId: string, checked: boolean) {
    const nextIds = new Set(selectedIds);
    if (checked) {
      nextIds.add(labelId);
    } else {
      nextIds.delete(labelId);
    }
    onChange(labels.filter((label) => nextIds.has(String(label.id))).map((label) => String(label.id)).join(","));
  }

  return (
    <div className="multi-label-picker" role="group" aria-label="云管家标签">
      <div className="multi-label-picker-head">
        <div>
          <strong>{selectedLabels.length > 0 ? `已选 ${selectedLabels.length} 个标签` : "请选择标签"}</strong>
          {selectedLabels.length > 0 && (
            <span className="multi-label-selected-names">{selectedLabels.map((label) => label.name).join("、")}</span>
          )}
        </div>
        {selectedLabels.length > 0 && (
          <button className="multi-label-clear" type="button" onClick={() => onChange("")}>
            清空
          </button>
        )}
      </div>
      {labels.length > 0 ? (
        <div className="multi-label-options">
          {labels.map((label) => {
            const labelId = String(label.id);
            const checked = selectedIds.has(labelId);
            return (
              <label className={checked ? "multi-label-option selected" : "multi-label-option"} key={label.id}>
                <input type="checkbox" checked={checked} onChange={(event) => updateSelection(labelId, event.target.checked)} />
                <span>{label.name}</span>
              </label>
            );
          })}
        </div>
      ) : (
        <p className="multi-label-empty">请先选择二级分类，再勾选标签。</p>
      )}
    </div>
  );
}

function CombinationCoverage({ config, combinations }: { config: MixProjectConfig; combinations: MixCombination[] }) {
  const counts = useMemo(() => {
    if (!combinations.length) return [];
    const slots = [...config.slots].sort((a, b) => a.sortOrder - b.sortOrder);
    const result = slots.map(slot => {
      const hits = new Map(slot.assets.map(asset => [asset.id, 0]));
      for (const item of combinations) {
        const id = item.slotAssets[slot.name]?.id;
        if (hits.has(id)) hits.set(id, (hits.get(id) ?? 0) + 1);
      }
      const values = [...hits.values()];
      const min = Math.min(...values);
      const max = Math.max(...values);
      return `${slot.name} 段 ${values.filter(Boolean).length}/${values.length} · ${min === max ? min : min + " 至 " + max} 次`;
    });
    for (const track of config.bgmTracks.filter(track => track.assets.length)) {
      const pairs = new Set<string>();
      for (const item of combinations) {
        const music = item.bgmTracks?.find(t => t.id === track.id);
        const opening = item.slotAssets[slots[0]?.name];
        if (music && opening) pairs.add(JSON.stringify([opening.id, music.asset.id]));
      }
      result.push(`开头 × ${track.name} · ${pairs.size} 种搭配`);
    }
    return result;
  }, [config, combinations]);
  return <div className="coverage">{counts.map((text, i) => <span key={i}>{text}</span>)}</div>;
}

function CombinationTable({
  combinations,
  onPreview
}: {
  combinations: MixCombination[];
  onPreview: (combination: MixCombination) => void;
}) {
  const [page, setPage] = useState(0);
  const pages = Math.ceil(combinations.length / 200);
  const current = Math.max(0, Math.min(page, pages - 1));
  const table = useRef<HTMLDivElement>(null);
  function changePage(next: number) {
    setPage(next);
    table.current?.scrollTo(0, 0);
  }
  return (
    <>
    {pages > 1 && <div className="combination-pages">
      <button className="icon-command" type="button" disabled={!current} title="上一页" onClick={() => changePage(current - 1)}><ChevronLeft size={16} /></button>
      <span>{current + 1} / {pages}</span>
      <button className="icon-command" type="button" disabled={current + 1 >= pages} title="下一页" onClick={() => changePage(current + 1)}><ChevronRight size={16} /></button>
    </div>}
    <div className="table-wrap" ref={table}>
      <table>
        <thead>
          <tr>
            <th>ID</th>
            <th>片段</th>
            <th>BGM</th>
            <th>视频输出</th>
          </tr>
        </thead>
        <tbody>
          {combinations.slice(current * 200, (current + 1) * 200).map((combination) => (
            <tr key={combination.id}>
              <td>{combination.id}</td>
              <td>
                {Object.entries(combination.slotAssets)
                  .map(([slot, asset]) => `${slot}:${asset.name}`)
                  .join("  ")}
              </td>
              <td>{formatCombinationBgms(combination)}</td>
              <td>
                <div className="table-action-cell">
                  <span>{basename(combination.targetVideoPath)}</span>
                  <button type="button" onClick={() => onPreview(combination)} title="预览成片">
                    <Eye size={14} />
                  </button>
                </div>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
    </>
  );
}

function CloudVideoTable({
  videos,
  total,
  onPreview,
  onAdd,
  onAddRaw,
  disabled
}: {
  videos: CloudVideo[];
  total: number;
  onPreview: (video: CloudVideo) => void;
  onAdd: (video: CloudVideo) => void;
  onAddRaw: (video: CloudVideo) => void;
  disabled: boolean;
}) {
  if (videos.length === 0) {
    return <p className="empty-line">还没有查询云端素材</p>;
  }

  return (
    <div className="table-wrap cloud-table">
      <table>
        <thead>
          <tr>
            <th>视频</th>
            <th>作者</th>
            <th>分类</th>
            <th>时长</th>
            <th>操作</th>
          </tr>
        </thead>
        <tbody>
          {videos.map((video) => (
            <tr key={video.id}>
              <td>
                <strong>{video.name}</strong>
                <span>{video.id}</span>
              </td>
              <td>{video.accountName ?? video.accountKey ?? "-"}</td>
              <td>{video.twoLevelVideoType?.name ?? video.oneLevelVideoType?.name ?? "-"}</td>
              <td>{video.duration ? `${video.duration}s` : "-"}</td>
              <td>
                <div className="mini-actions">
                  <button className="preview-mini" type="button" onClick={() => onPreview(video)} disabled={disabled || !video.videoUrl} title="预览">
                    预览
                  </button>
                  <button type="button" onClick={() => onAdd(video)} disabled={disabled || !video.videoUrl}>
                    加入
                  </button>
                  <button type="button" onClick={() => onAddRaw(video)} disabled={disabled}>
                    原片
                  </button>
                </div>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="table-note">共 {total} 个云端视频；“原片”会增加云管家下载次数。</p>
    </div>
  );
}

function CloudImportTable({
  rows,
  busy,
  onPatch,
  onPreview,
  resolveName
}: {
  rows: CloudImportRow[];
  busy: boolean;
  onPatch: (index: number, patch: Partial<CloudImportRow>) => void;
  onPreview: (row: CloudImportRow) => void;
  resolveName: (row: CloudImportRow, index: number) => string;
}) {
  if (rows.length === 0) {
    return <p className="empty-line">混剪任务完成、选择视频或选择文件夹后，会在这里列出待发布的视频。</p>;
  }

  return (
    <div className="table-wrap cloud-table">
      <table>
        <thead>
          <tr>
            <th>本地视频</th>
            <th>队列名称</th>
            <th>最终发布名称</th>
            <th>上传/导入 URL</th>
            <th>状态</th>
            <th>第三方 ID</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row, index) => (
            <tr key={row.localPath}>
              <td>
                <div className="table-action-cell">
                  <span>{basename(row.localPath)}</span>
                  <button type="button" onClick={() => onPreview(row)} title="预览">
                    <Eye size={14} />
                  </button>
                </div>
              </td>
              <td>
                <input disabled={busy || row.submitted || row.submissionUnconfirmed} value={row.videoName} onChange={(event) => onPatch(index, { videoName: event.target.value })} />
              </td>
              <td>{resolveName(row, index)}</td>
              <td>
                <input
                  value={row.url}
                  disabled={busy || row.submitted || row.submissionUnconfirmed}
                  placeholder="直传成功后自动填入；或手动填公网 URL"
                  onChange={(event) => onPatch(index, { url: event.target.value })}
                />
              </td>
              <td title={row.fileError || row.uploadError || row.reviewIssues?.join("、")}>
                {row.finalStatus === "success" ? "已入库" : row.finalStatus === "failed" ? "入库失败" :
                  row.submitted ? "已提交" : row.submissionUnconfirmed ? "待核对" : row.fileError ? "文件异常" :
                  heldForReview(row) ? "待复核" : row.uploadError ? "待重试" : row.url ? "待导入" : "待上传"}
              </td>
              <td>
                <input disabled={busy || row.submitted || row.submissionUnconfirmed} value={row.thirdId} onChange={(event) => onPatch(index, { thirdId: event.target.value })} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="table-note">“上传本地成片”会先直传本地 mp4，再自动提交导入；“公网 URL 导入”只适合已有可访问视频 URL 的情况。</p>
    </div>
  );
}

function CloudImportResultTable({ results }: { results: CloudImportResult[] }) {
  return (
    <div className="table-wrap cloud-table">
      <table>
        <thead>
          <tr>
            <th>视频</th>
            <th>状态</th>
            <th>消息</th>
          </tr>
        </thead>
        <tbody>
          {results.map((result, index) => (
            <tr key={`${result.videoId ?? index}-${result.videoName}`}>
              <td>{result.videoName}</td>
              <td>{cloudImportStatus(result.status)}</td>
              <td>{result.msg ?? "-"}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function mergeAssets(current: AssetInfo[], next: AssetInfo[]): AssetInfo[] {
  const byPath = new Map(current.map((asset) => [asset.path, asset]));
  for (const asset of next) {
    byPath.set(asset.path, asset);
  }
  return [...byPath.values()];
}

function BgmRangeControls({
  config,
  range,
  onChange
}: {
  config: MixProjectConfig;
  range: MixProjectConfig["bgmRange"];
  onChange: (range: MixProjectConfig["bgmRange"]) => void;
}) {
  const slotOptions = config.slots.map((slot) => slot.name);
  const startSlotName = range.startSlotName ?? slotOptions[0] ?? "";
  const endSlotName = range.endSlotName ?? slotOptions.at(-1) ?? "";

  if (slotOptions.length === 0) {
    return null;
  }

  return (
    <div className="bgm-range">
      <label>
        <span>开始段落</span>
        <select
          value={startSlotName}
          onChange={(event) =>
            onChange(
              normalizeRangeValue(config, {
                ...range,
                startSlotName: event.target.value
              })
            )
          }
        >
          {slotOptions.map((slotName) => (
            <option value={slotName} key={slotName}>
              {slotName}
            </option>
          ))}
        </select>
      </label>
      <label>
        <span>结束段落</span>
        <select
          value={endSlotName}
          onChange={(event) =>
            onChange(
              normalizeRangeValue(config, {
                ...range,
                endSlotName: event.target.value
              })
            )
          }
        >
          {slotOptions.map((slotName) => (
            <option value={slotName} key={slotName}>
              {slotName}
            </option>
          ))}
        </select>
      </label>
      <label>
        <span>缓入秒数</span>
        <input
          type="number"
          min="0"
          max="10"
          step="0.5"
          value={range.fadeInSeconds ?? 0}
          onChange={(event) =>
            onChange(
              normalizeRangeValue(config, {
                ...range,
                fadeInSeconds: Math.max(0, Number(event.target.value))
              })
            )
          }
        />
      </label>
      <label>
        <span>缓出秒数</span>
        <input
          type="number"
          min="0"
          max="10"
          step="0.5"
          value={range.fadeOutSeconds ?? 2}
          onChange={(event) =>
            onChange(
              normalizeRangeValue(config, {
                ...range,
                fadeOutSeconds: Math.max(0, Number(event.target.value))
              })
            )
          }
        />
      </label>
    </div>
  );
}

function normalizeBgmRange(config: MixProjectConfig): MixProjectConfig {
  const bgmTracks = normalizeBgmTracks(config).map((track, index) => ({
    ...track,
    name: `BGM ${index + 1}`,
    sortOrder: index,
    range: normalizeRangeValue(config, track.range)
  }));
  return {
    ...config,
    bgmTracks,
    bgmAssets: bgmTracks[0]?.assets ?? [],
    bgmRange: bgmTracks[0]?.range ?? normalizeRangeValue(config, config.bgmRange ?? defaultBgmRange(config))
  };
}

function normalizeBgmTracks(config: MixProjectConfig): BgmTrack[] {
  const tracks = config.bgmTracks && config.bgmTracks.length > 0 ? config.bgmTracks : [];
  if (tracks.length > 0) {
    return tracks.map((track, index) => ({
      ...track,
      id: track.id || `bgm_${index + 1}`,
      name: track.name || `BGM ${index + 1}`,
      assets: track.assets ?? [],
      range: track.range ?? config.bgmRange ?? defaultBgmRange(config),
      sortOrder: track.sortOrder ?? index
    }));
  }
  return [
    {
      id: "bgm_1",
      name: "BGM 1",
      assets: config.bgmAssets ?? [],
      range: config.bgmRange ?? defaultBgmRange(config),
      sortOrder: 0
    }
  ];
}

function defaultBgmRange(config: MixProjectConfig): MixProjectConfig["bgmRange"] {
  return {
    startSlotName: config.slots[0]?.name,
    endSlotName: config.slots.at(-1)?.name,
    fadeInSeconds: 0,
    fadeOutSeconds: 2
  };
}

function normalizeRangeValue(config: MixProjectConfig, range: MixProjectConfig["bgmRange"]): MixProjectConfig["bgmRange"] {
  const slotNames = config.slots.map((slot) => slot.name);
  if (slotNames.length === 0) {
    return {
      fadeInSeconds: Math.max(0, range.fadeInSeconds ?? 0),
      fadeOutSeconds: Math.max(0, range.fadeOutSeconds ?? 2)
    };
  }

  const startSlotName = slotNames.includes(range.startSlotName ?? "") ? range.startSlotName : slotNames[0];
  let endSlotName = slotNames.includes(range.endSlotName ?? "") ? range.endSlotName : slotNames.at(-1);
  const startIndex = slotNames.indexOf(startSlotName ?? slotNames[0]);
  const endIndex = slotNames.indexOf(endSlotName ?? slotNames.at(-1)!);
  if (endIndex < startIndex) {
    endSlotName = startSlotName;
  }

  return {
    startSlotName,
    endSlotName,
    fadeInSeconds: Math.max(0, range.fadeInSeconds ?? 0),
    fadeOutSeconds: Math.max(0, range.fadeOutSeconds ?? 2)
  };
}

function indexToSlotName(index: number): string {
  const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
  return index < letters.length ? letters[index] : `S${index + 1}`;
}

function basename(filePath: string): string {
  return filePath.split(/[\\/]/).pop() ?? filePath;
}

function formatCombinationBgms(combination: MixCombination): string {
  if (combination.bgmTracks && combination.bgmTracks.length > 0) {
    return combination.bgmTracks.map((track) => `${track.name}:${track.asset.name}`).join("  ");
  }
  return combination.bgm?.name ?? "无";
}

function dirname(filePath: string): string {
  const normalized = filePath.replace(/[\\/]+$/, "");
  const index = Math.max(normalized.lastIndexOf("/"), normalized.lastIndexOf("\\"));
  return index > 0 ? normalized.slice(0, index) : normalized;
}

function resolveCloudUploadLedgerDirectory(configOutputDir: string | undefined, rows: CloudImportRow[]): string | undefined {
  if (configOutputDir?.trim()) return configOutputDir;
  return rows[0]?.localPath ? dirname(rows[0].localPath) : undefined;
}

function buildVideoPreviewUrl(source: string): string {
  const trimmed = source.trim();
  if (!trimmed) return "";
  if (/^(https?:|blob:|data:|batchmix-preview:)/i.test(trimmed)) {
    return trimmed;
  }
  return `batchmix-preview://local/video?path=${encodeURIComponent(trimmed)}`;
}

function buildCloudImportRows(combinations: MixCombination[], publicUrlPrefix: string): CloudImportRow[] {
  return combinations.map((combination) => buildCloudImportRow(combination.targetVideoPath, publicUrlPrefix));
}

function applyCloudUploadLedger(rows: CloudImportRow[], entries: CloudUploadLedgerEntry[]): CloudImportRow[] {
  const entriesByPath = new Map(entries.map((entry) => [entry.localPath, entry]));
  return rows.map((row) => {
    const entry = entriesByPath.get(row.localPath);
    if (!entry) return row;
    return {
      ...row,
      url: entry.url ?? row.url,
      submitted: entry.submitted,
      requestId: entry.requestId,
      submissionUnconfirmed: entry.submissionUnconfirmed,
      uploadError: entry.error
    };
  });
}

function formatSkippedUploadSummary(skipped?: Array<{ reason: string }>): string {
  return skipped?.length ? `；有 ${skipped.length} 个文件待重试` : "";
}

function mergeCloudImportResults(current: CloudImportResult[], incoming: CloudImportResult[]): CloudImportResult[] {
  const byName = new Map(current.map((result) => [result.videoName, result]));
  for (const result of incoming) {
    byName.set(result.videoName, result);
  }
  return [...byName.values()];
}

function rejectedCloudUploadPaths(result: CloudLocalUploadJob): Map<string, string> {
  if (!result.importJob) return new Map();
  return rejectedCloudImportPaths(
    result.uploaded.map((item) => ({ localPath: item.localPath, videoName: item.videoName })),
    result.importJob
  );
}

function rejectedCloudImportPaths(
  videos: Array<{ localPath?: string; videoName: string }>,
  importJob: CloudImportJob
): Map<string, string> {
  const rejected = new Map<string, string>();
  for (const error of importJob.errorList) {
    const video = videos[error.index];
    if (!video?.localPath) continue;
    const message = error.errors?.map((item) => item.message).filter(Boolean).join("、") || "云管家拒绝导入";
    rejected.set(video.localPath, message);
  }
  return rejected;
}

function createCloudBatchProgress(
  batchIndex: number,
  totalBatches: number,
  totalVideos: number,
  completedVideos: number,
  batchSize: number
): CloudBatchProgress {
  return {
    currentBatch: batchIndex + 1,
    totalBatches,
    totalVideos,
    startIndex: completedVideos + 1,
    endIndex: completedVideos + batchSize
  };
}

function formatCloudBatchPrefix(progress: CloudBatchProgress): string {
  return `第 ${progress.currentBatch}/${progress.totalBatches} 批（${progress.startIndex}-${progress.endIndex}/${progress.totalVideos}）`;
}

function formatCloudBatchStartStatus(progress: CloudBatchProgress, action: string): string {
  return `${formatCloudBatchPrefix(progress)}：${action}...`;
}

function formatCloudBatchProgress(message: string, progress: CloudBatchProgress | undefined): string {
  if (!progress || message.startsWith("第 ")) {
    return message;
  }
  return `${formatCloudBatchPrefix(progress)}：${message}`;
}

function formatCloudBatchSubmissionStatus(
  totalVideos: number,
  totalBatches: number,
  uploadedCount: number | undefined,
  skipped: Array<{ reason: string }> | undefined,
  importJobs: CloudImportJob[]
): string {
  const errorList = importJobs.flatMap((job) => job.errorList);
  const imported = uploadedCount === undefined
    ? `已分 ${totalBatches} 批提交 ${totalVideos} 个视频到云管家`
    : `已分 ${totalBatches} 批上传 ${uploadedCount} 个本地成片${formatSkippedUploadSummary(skipped)}，并提交云管家导入`;
  const validationErrors = errorList.length > 0
    ? `；云管家返回 ${errorList.length} 条校验错误：${formatImportErrors(errorList)}`
    : "";
  return `${imported}${validationErrors}；可点击“查询结果”汇总查看 ${importJobs.length} 批导入状态。`;
}

function formatCloudImportSubmissionStatus(
  uploadedCount: number | undefined,
  skipped: Array<{ reason: string }> | undefined,
  importJob: CloudImportJob
): string {
  const rejectedLabelIds = findRejectedCloudLabelIds(importJob.errorList);
  const rejectedLabelMessage =
    rejectedLabelIds.length > 0
      ? `；云管家拒绝了标签 ${rejectedLabelIds.join("、")}，已从当前选择移除。重新选择标签并保存配置后点击发布，已上传视频会直接再次导入，不会重复上传。`
      : "";
  if (importJob.errorList.length === 0) {
    return uploadedCount === undefined
      ? "已提交云管家导入"
      : `已上传 ${uploadedCount} 个本地成片${formatSkippedUploadSummary(skipped)}，并提交云管家导入`;
  }
  const prefix = uploadedCount === undefined ? "已提交" : `已上传 ${uploadedCount} 个本地成片${formatSkippedUploadSummary(skipped)}，提交导入后`;
  return `${prefix}有 ${importJob.errorList.length} 条校验错误：${formatImportErrors(importJob.errorList)}${rejectedLabelMessage}`;
}

function buildCloudImportRowsFromPaths(filePaths: string[], publicUrlPrefix: string): CloudImportRow[] {
  return filePaths.map((filePath) => buildCloudImportRow(filePath, publicUrlPrefix));
}

function buildCloudImportRow(filePath: string, publicUrlPrefix: string): CloudImportRow {
  const fileName = basename(filePath);
  return {
    localPath: filePath,
    videoName: fileName.replace(/\.[^.]+$/, ""),
    url: publicUrlPrefix.trim() ? joinPublicUrl(publicUrlPrefix, fileName) : "",
    thirdId: ""
  };
}

function mergeCloudImportRows(currentRows: CloudImportRow[], incomingRows: CloudImportRow[]): CloudImportRow[] {
  const existing = new Set(currentRows.map((row) => row.localPath));
  return [...currentRows, ...incomingRows.filter((row) => !existing.has(row.localPath))];
}

function buildCloudImportRowsFromRows(rows: CloudImportRow[], publicUrlPrefix: string): CloudImportRow[] {
  if (!publicUrlPrefix.trim()) return rows;
  return rows.map((row) => row.submitted || row.submissionUnconfirmed ? row : ({
    ...row,
    url: joinPublicUrl(publicUrlPrefix, basename(row.localPath)),
    uploadError: undefined
  }));
}

function joinPublicUrl(prefix: string, fileName: string): string {
  const trimmedPrefix = prefix.trim().replace(/\/+$/, "");
  return `${trimmedPrefix}/${encodeURIComponent(fileName)}`;
}

function formatDateTime(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit"
  });
}

function cloudImportStatus(status: number): string {
  switch (status) {
    case 0:
      return "待处理";
    case 3:
      return "文件下载中";
    case 10:
      return "成功";
    case 20:
      return "失败";
    default:
      return String(status);
  }
}

function formatImportErrors(errorList: CloudImportJob["errorList"]): string {
  return errorList
    .slice(0, 3)
    .map((item, index) => {
      const rowIndex = Number.isFinite(item.index) ? item.index + 1 : index + 1;
      const errors = item.errors?.map((error) => error.message).filter(Boolean).join("、");
      return `第 ${rowIndex} 条${item.videoName ? ` ${item.videoName}` : ""}${errors ? `：${errors}` : ""}`;
    })
    .join("；");
}

function toMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
