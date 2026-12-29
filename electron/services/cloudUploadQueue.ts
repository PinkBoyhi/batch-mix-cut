import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type {
  CloudImportJob, CloudImportVideo, CloudLocalUploadVideo, CloudLocalUploadJob, CloudQueueRow, CloudUploadTask,
  CloudUploadTaskInput, CloudUploadTaskSummary, WorkflowVideoResult
} from "../../src/shared/types.js";
import { readFingerprint } from "./cloudUploadLedger.js";

interface StoredTask extends CloudUploadTask {
  fingerprints: Record<string, string>;
}

type Item = CloudImportVideo | CloudLocalUploadVideo;

async function fingerprint(file: string): Promise<string> {
  const value = await readFingerprint(file).catch(() => undefined);
  return value ? [value.size, value.modifiedAtMs, value.contentHash].join(":") : "";
}

function view({ fingerprints: _, ...task }: StoredTask): CloudUploadTask {
  return task;
}

// One manifest per publish task. The output-folder ledger remains available for
// manual imports, but is not the source of truth when reopening a specific run.
export class CloudUploadQueue {
  private owners = new Map<string, string>();
  private writing = new Map<string, Promise<unknown>>();

  constructor(private readonly userData: () => string) {}

  private directory(account: string) {
    if (!account) throw new Error("请先登录云管家");
    const scope = createHash("sha256").update(account).digest("hex");
    return path.join(this.userData(), "upload-tasks", scope);
  }

  private file(account: string, id: string) {
    if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error("上传任务编号无效");
    return path.join(this.directory(account), id + ".json");
  }

  private async transaction<T>(id: string, action: () => Promise<T>): Promise<T> {
    const next = (this.writing.get(id) ?? Promise.resolve()).then(action, action);
    this.writing.set(id, next);
    try { return await next; }
    finally { if (this.writing.get(id) === next) this.writing.delete(id); }
  }

  private async read(account: string, id: string): Promise<StoredTask> {
    const task = JSON.parse(await fs.readFile(this.file(account, id), "utf8")) as StoredTask;
    if (task.id !== id || !Array.isArray(task.rows) || !task.fingerprints || !task.profile) {
      throw new Error("任务记录不完整，已停止恢复");
    }
    return task;
  }

  private async write(account: string, task: StoredTask) {
    const target = this.file(account, task.id);
    const temp = target + "." + randomUUID() + ".tmp";
    task.updatedAt = new Date().toISOString();
    await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    try {
      await fs.writeFile(temp, JSON.stringify(task), { mode: 0o600 });
      await fs.rename(temp, target);
    } finally {
      await fs.unlink(temp).catch(() => undefined);
    }
  }

  async list(account: string, owner: string): Promise<CloudUploadTaskSummary[]> {
    if (!account) return [];
    const files = await fs.readdir(this.directory(account)).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    const result: CloudUploadTaskSummary[] = [];
    for (const name of files.filter(name => name.endsWith(".json"))) {
      const id = name.slice(0, -5);
      const task = await this.read(account, id).catch(() => undefined);
      if (!task) continue;
      result.push({
        id, title: task.title, updatedAt: task.updatedAt, total: task.rows.length,
        submitted: task.rows.filter(row => row.submitted).length,
        succeeded: task.rows.filter(row => row.finalStatus === "success").length,
        uncertain: task.rows.filter(row => row.submissionUnconfirmed).length,
        held: task.rows.filter(row => !row.submitted && (row.fileError || (row.reviewIssues?.length && !row.approved))).length,
        failed: task.rows.filter(row => row.finalStatus === "failed" || (!row.submitted && row.uploadError && !row.submissionUnconfirmed)).length,
        inUse: this.owners.has(id) && this.owners.get(id) !== owner
      });
    }
    return result.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  release(owner: string) {
    for (const [id, current] of this.owners) if (current === owner) this.owners.delete(id);
  }

  private checkOwner(id: string, owner: string) {
    if (this.owners.has(id) && this.owners.get(id) !== owner) throw new Error("上传任务已在其他标签打开");
  }

  async remove(account: string, id: string, owner: string) {
    await this.transaction(id, async () => {
      this.checkOwner(id, owner);
      await fs.unlink(this.file(account, id));
      this.owners.delete(id);
    });
  }

  async restore(account: string, id: string, owner: string): Promise<CloudUploadTask> {
    return this.transaction(id, async () => {
      this.checkOwner(id, owner);
      const task = await this.read(account, id);
      for (const row of task.rows) {
        if (row.submitted || !task.fingerprints[row.localPath]) continue;
        const current = await fingerprint(row.localPath);
        row.fileError = current === task.fingerprints[row.localPath] ? undefined
          : current ? "文件已更换，请核对原成片" : "文件已移走或无法读取";
      }
      this.release(owner);
      this.owners.set(id, owner);
      return view(task);
    });
  }

  async save(account: string, owner: string, input: CloudUploadTaskInput): Promise<CloudUploadTask> {
    const id = input.id || randomUUID();
    return this.transaction(id, async () => {
      this.checkOwner(id, owner);
      const previous = input.id ? await this.read(account, id) : undefined;
      if (!input.rows.length || !path.isAbsolute(input.outputDir)) throw new Error("缺少上传名单或输出目录");
      const task: StoredTask = {
        id, outputDir: input.outputDir, profile: input.profile, title: input.title,
        updatedAt: "", rows: [], fingerprints: previous?.fingerprints ?? {},
        requestIds: [...new Set([...(previous?.requestIds ?? []), ...input.requestIds])]
      };
      const oldRows = new Map(previous?.rows.map(row => [row.localPath, row]));
      const seen = new Set<string>();
      for (const row of input.rows) {
        const file = row.localPath;
        if (!path.isAbsolute(file) || seen.has(file)) throw new Error("上传名单包含重复或无效文件");
        seen.add(file);
        const old = oldRows.get(file);
        const retry = old?.submitted && old.finalStatus === "failed" && row.submitted === false &&
          row.requestId === old.requestId && !row.finalStatus;
        if ((old?.submitted && !retry) || old?.submissionUnconfirmed) {
          task.rows.push(old);
          continue;
        }
        if (old?.url && old.url === row.url && previous?.profile.rotation !== input.profile.rotation) {
          throw new Error("已有待导入地址，请先恢复原旋转设置或清空对应地址再重新上传。");
        }
        const next: CloudQueueRow = { ...row, fileError: undefined };
        if (!row.submitted) {
          const current = await fingerprint(file);
          const saved = task.fingerprints[file];
          if (saved && saved !== current) next.fileError = current ? "文件已更换，请核对原成片" : "文件已移走或无法读取";
          else if (!current && !row.url) next.fileError = "文件无法读取";
          else if (current) task.fingerprints[file] = current;
        }
        task.rows.push(next);
      }
      if (previous?.rows.some(row => !seen.has(row.localPath))) throw new Error("原上传名单已变化，请重新打开任务");
      await this.write(account, task);
      this.release(owner);
      this.owners.set(id, owner);
      return view(task);
    });
  }

  async beforeBatch(account: string, id: string, owner: string, videos: Item[], confirmRetry = false) {
    return this.transaction(id, async () => {
      if (this.owners.get(id) !== owner) throw new Error("请重新打开上传任务");
      const task = await this.read(account, id);
      const rows = new Map(task.rows.map(row => [row.localPath, row]));
      for (const video of videos) {
        const row = rows.get(video.localPath ?? "");
        if (!row || row.submitted || row.fileError || (row.reviewIssues?.length && !row.approved) ||
            (row.submissionUnconfirmed && !confirmRetry)) throw new Error("上传状态已变化，请重新打开任务核对");
        const saved = task.fingerprints[row.localPath];
        if (saved && saved !== await fingerprint(row.localPath)) throw new Error("成片已更换或移动：" + row.videoName);
      }
    });
  }

  private change(account: string, id: string, apply: (task: StoredTask, rows: Map<string, CloudQueueRow>) => void) {
    return this.transaction(id, async () => {
      const task = await this.read(account, id);
      apply(task, new Map(task.rows.map(row => [row.localPath, row])));
      await this.write(account, task);
    });
  }

  uploaded(account: string, id: string, file: string, url: string) {
    return this.change(account, id, (_, rows) => {
      const row = rows.get(file);
      if (row && !row.submitted) Object.assign(row, { url, uploadError: undefined });
    });
  }

  async recordSkipped(account: string, id: string, skipped: CloudLocalUploadJob["skipped"]) {
    if (!skipped?.length) return;
    await this.change(account, id, (_, rows) => {
      for (const item of skipped) {
        const row = rows.get(item.localPath);
        if (row && !row.submitted && !row.submissionUnconfirmed) row.uploadError = item.reason;
      }
    });
  }

  // A crash after a remote POST is ambiguous until a receipt has been saved.
  pending(account: string, id: string, items: CloudImportVideo[]) {
    return this.change(account, id, (_, rows) => {
      for (const item of items) {
        const row = rows.get(item.localPath ?? "");
        if (!row || row.submitted) throw new Error("该视频已受理或不在队列内");
        Object.assign(row, { submissionUnconfirmed: true, url: item.url, publishedName: item.videoName,
          finalStatus: undefined, requestId: undefined, uploadError: undefined });
      }
    });
  }

  receipt(account: string, id: string, items: Pick<CloudImportVideo, "localPath" | "videoName">[], job: CloudImportJob) {
    return this.change(account, id, (task, rows) => {
      if (!job.requestId) throw new Error("缺少云管家受理编号");
      if (!task.requestIds.includes(job.requestId)) task.requestIds.push(job.requestId);
      items.forEach((item, index) => {
        const row = rows.get(item.localPath ?? "");
        if (!row) return;
        const rejected = job.errorList.find(error => error.index === index);
        row.submitted = !rejected;
        row.submissionUnconfirmed = false;
        row.requestId = job.requestId;
        row.publishedName = item.videoName;
        row.uploadError = rejected ? rejected.errors?.map(e => e.message).join("、") || "导入被拒绝" : undefined;
      });
    });
  }

  async settle(account: string, id: string, requestId: string, results: WorkflowVideoResult[]): Promise<CloudQueueRow[]> {
    const changed: CloudQueueRow[] = [];
    await this.transaction(id, async () => {
      const task = await this.read(account, id);
      const accepted = task.rows.filter(row => row.submitted && row.requestId === requestId);
      const byName = new Map<string, WorkflowVideoResult[]>();
      for (const item of results) {
        const group = byName.get(item.videoName) ?? [];
        group.push(item);
        byName.set(item.videoName, group);
      }
      for (const row of accepted) {
        const name = row.publishedName ?? row.videoName;
        const group = byName.get(name);
        // Without a unique remote key, never assign one failure to an arbitrary duplicate.
        if (!group || group.length !== accepted.filter(r => (r.publishedName ?? r.videoName) === name).length ||
            group.some(r => r.status !== group[0].status)) continue;
        const { status, message } = group[0];
        if (status !== "success" && status !== "failed") continue;
        if (row.finalStatus === status || row.finalStatus === "success") continue;
        row.finalStatus = status;
        row.uploadError = status === "failed" ? message || "云管家处理失败" : undefined;
        changed.push(row);
      }
      if (changed.length) await this.write(account, task);
    });
    return changed;
  }
}
