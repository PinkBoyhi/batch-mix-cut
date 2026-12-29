import type {
  CloudImportJob,
  CloudImportResult,
  CloudPage,
  WorkflowVideoResult
} from "../../src/shared/types.js";
import { findRejectedCloudLabelIds } from "../../src/shared/cloudLabels.js";

export interface CloudImportMonitorUpdate {
  status: "processing" | "success" | "partial" | "failed" | "attention";
  message: string;
  succeeded: number;
  failed: number;
  videos: WorkflowVideoResult[];
}

// A single publish action may submit many 50-item requests. Only the entire
// action can finish the workflow or trigger a completion notification.
export class CloudRunMonitor {
  private readonly batches = new Map<string, CloudImportMonitorUpdate>();
  private readonly skipped: WorkflowVideoResult[] = [];
  private stoppedForLabels = false;

  constructor(readonly id: string, readonly total: number, private readonly held = 0) {}

  register(job: CloudImportJob, names: string[], skipped: WorkflowVideoResult[] = []): void {
    this.batches.set(job.requestId, summarizeResults(names, [], rejectedVideos(names, job)));
    this.skipped.push(...skipped);
    this.stoppedForLabels ||= findRejectedCloudLabelIds(job.errorList).length > 0;
  }

  record(requestId: string, update: CloudImportMonitorUpdate): CloudImportMonitorUpdate | undefined {
    this.batches.set(requestId, update);
    const parts = [...this.batches.values()];
    const videos = [...this.skipped, ...parts.flatMap((part) => part.videos)];
    if (!this.stoppedForLabels && videos.length + this.held < this.total) return undefined;
    const succeeded = parts.reduce((count, part) => count + part.succeeded, 0);
    const failed = this.skipped.length + parts.reduce((count, part) => count + part.failed, 0);
    const status = this.stoppedForLabels || parts.some((part) => part.status === "attention") ? "attention"
      : parts.some((part) => part.status === "processing") ? "processing"
      : this.held ? "attention"
      : failed === 0 ? "success" : succeeded ? "partial" : "failed";
    const message = this.stoppedForLabels
      ? "云管家拒绝标签，已停止后续批次，请核对标签和已提交记录"
      : `云管家共 ${this.total} 条，入库成功 ${succeeded}，失败 ${failed}，待确认 ${this.total - succeeded - failed - this.held}` +
        (this.held ? `，暂缓 ${this.held} 条，请复核` : status === "attention" ? "，请查询结果" : "");
    return { status, succeeded, failed, message, videos };
  }
}

export interface CloudImportMonitorOptions {
  requestId: string;
  videoNames: string[];
  importJob: CloudImportJob;
  query: (requestId: string, pageNo: number, pageSize: number) => Promise<CloudPage<CloudImportResult>>;
  onUpdate: (update: CloudImportMonitorUpdate) => void | Promise<void>;
  intervalMs?: number;
  timeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

export async function monitorCloudImport(options: CloudImportMonitorOptions): Promise<CloudImportMonitorUpdate> {
  const intervalMs = options.intervalMs ?? 10_000;
  const timeoutMs = options.timeoutMs ?? 30 * 60 * 1000;
  const sleep = options.sleep ?? delay;
  const startedAt = Date.now();
  const initialFailures = rejectedVideos(options.videoNames, options.importJob);
  let last = summarizeResults(options.videoNames, [], initialFailures);
  let consecutiveErrors = 0;

  while (Date.now() - startedAt < timeoutMs) {
    try {
      const page = await options.query(options.requestId, 1, 50);
      consecutiveErrors = 0;
      const update = summarizeResults(options.videoNames, page.list, initialFailures);
      last = update;
      await options.onUpdate(update);
      if (update.status !== "processing") return update;
    } catch (error) {
      consecutiveErrors += 1;
      await options.onUpdate({
        ...last, status: "processing",
        message: `云管家结果查询暂时失败，正在重试（${consecutiveErrors}）：${toMessage(error)}`,
      });
    }
    await sleep(intervalMs);
  }

  const timeout: CloudImportMonitorUpdate = {
    ...last,
    status: "attention",
    message: "云管家处理超时，请查询结果"
  };
  await options.onUpdate(timeout);
  return timeout;
}

export function summarizeResults(
  videoNames: string[],
  results: CloudImportResult[],
  initialFailures = new Map<number, string>()
): CloudImportMonitorUpdate {
  // Names are not unique. A single response row can only account for one submission.
  const resultsByName = new Map<string, CloudImportResult[]>();
  for (const result of results) {
    const group = resultsByName.get(result.videoName);
    if (group) group.push(result);
    else resultsByName.set(result.videoName, [result]);
  }
  const videos: WorkflowVideoResult[] = videoNames.map((videoName, index) => {
    const rejected = initialFailures.get(index);
    if (rejected) return { videoName, status: "failed", message: rejected };
    const result = resultsByName.get(videoName)?.shift();
    if (!result) return { videoName, status: "processing", message: "等待云管家返回结果" };
    if (result.status === 10) return { videoName, status: "success", message: result.msg, videoId: result.videoId };
    if (result.status === 20) return { videoName, status: "failed", message: result.msg || "云管家处理失败", videoId: result.videoId };
    return { videoName, status: "processing", message: result.msg || (result.status === 3 ? "文件下载中" : "待处理") };
  });
  const succeeded = videos.filter((video) => video.status === "success").length;
  const failed = videos.filter((video) => video.status === "failed").length;
  const processing = videos.length - succeeded - failed;
  if (processing > 0) {
    return { status: "processing", message: `云管家正在处理：成功 ${succeeded}，失败 ${failed}，处理中 ${processing}`, succeeded, failed, videos };
  }
  const status = failed === 0 ? "success" : succeeded === 0 ? "failed" : "partial";
  return {
    status,
    message: status === "success" ? `云管家处理完成，${succeeded} 条视频全部成功` : `云管家处理完成，成功 ${succeeded} 条，失败 ${failed} 条`,
    succeeded,
    failed,
    videos
  };
}

function rejectedVideos(videoNames: string[], importJob: CloudImportJob): Map<number, string> {
  const failures = new Map<number, string>();
  for (const error of importJob.errorList) {
    const index = error.videoName && videoNames[error.index] !== error.videoName
      ? videoNames.findIndex((name, i) => name === error.videoName && !failures.has(i))
      : error.index;
    if (!videoNames[index]) continue;
    const message = error.errors?.map((item) => item.message).filter(Boolean).join("、") || "提交导入时被云管家拒绝";
    failures.set(index, message);
  }
  return failures;
}

function toMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
