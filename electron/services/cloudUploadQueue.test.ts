import { afterEach, beforeEach, describe, expect, it } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import type { CloudUploadTaskInput } from "../../src/shared/types.js";
import { CloudUploadQueue } from "./cloudUploadQueue.js";

let root: string;
let queue: CloudUploadQueue;
let input: CloudUploadTaskInput;
const account = "editor";
const tab = "tab-1";

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "upload-tasks-"));
  queue = new CloudUploadQueue(() => root);
  input = {
    title: "脚本", outputDir: root, requestIds: [],
    profile: { name: "成片", videoType: 0, oneLevelTypeId: "10", twoLevelTypeId: "13", labelIds: "2,7",
      rotation: "none", publishMode: "single", nameMode: "custom", customName: "产品",
      syncEnabled: true, namePrefix: "", videoRight: 1 },
    rows: ["a", "b", "c"].map(videoName => ({ localPath: path.join(root, videoName + ".mp4"), videoName, url: "", thirdId: videoName }))
  };
  for (const row of input.rows) await fs.writeFile(row.localPath, row.videoName);
});
afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); });

function payload(index: number) {
  return { ...input.rows[index], url: "https://example.invalid/" + index, videoName: "产品_" + index,
    videoType: 0, twoLevelTypeId: 13, labelIds: "2,7", videoRight: 1 };
}

describe("上传任务持久化", () => {
  it("记录批内失败原因，后续上传成功后清除旧错误", async () => {
    const { id } = await queue.save(account, tab, input);
    const file = input.rows[0].localPath;
    await queue.recordSkipped(account, id, [{localPath: file, videoName: "a", reason: "连接中断"}]);
    queue = new CloudUploadQueue(() => root);
    expect(await queue.list(account, tab)).toMatchObject([{failed: 1, submitted: 0}]);
    expect((await queue.restore(account, id, tab)).rows[0].uploadError).toBe("连接中断");
    await queue.uploaded(account, id, file, payload(0).url);
    expect((await queue.restore(account, id, tab)).rows[0].uploadError).toBeUndefined();
  });

  it("重启后保留原序号、命名、已受理、已上传和未开始项，回执不明不得自动重交", async () => {
    const { id } = await queue.save(account, tab, input);
    await queue.pending(account, id, [payload(0)]);
    await queue.receipt(account, id, [payload(0)], { requestId: "receipt", errorList: [] });
    await queue.uploaded(account, id, input.rows[1].localPath, payload(1).url);
    queue = new CloudUploadQueue(() => root);
    const task = await queue.restore(account, id, tab);
    expect(task.profile).toEqual(input.profile);
    expect(task.requestIds).toEqual(["receipt"]);
    expect(task.rows).toMatchObject([{ submitted: true, publishedName: "产品_0" }, { url: payload(1).url }, input.rows[2]]);
    await expect(queue.beforeBatch(account, id, tab, [payload(0)])).rejects.toThrow("重新打开");
    await queue.pending(account, id, [payload(1)]);
    queue = new CloudUploadQueue(() => root);
    expect((await queue.restore(account, id, tab)).rows[1].submissionUnconfirmed).toBe(true);
    await expect(queue.beforeBatch(account, id, tab, [payload(1)])).rejects.toThrow("重新打开");
    await queue.beforeBatch(account, id, tab, [payload(1)], true);
    expect(await queue.list(account, tab)).toMatchObject([{ total: 3, submitted: 1, uncertain: 1 }]);
  });

  it("不同账号和同时打开的任务标签不共用任务，移除记录不删除视频", async () => {
    const { id } = await queue.save(account, tab, input);
    expect(await queue.list("other", tab)).toEqual([]);
    await expect(queue.restore("other", id, tab)).rejects.toThrow();
    await expect(queue.restore(account, id, "tab-2")).rejects.toThrow("其他标签");
    await expect(queue.remove(account, id, "tab-2")).rejects.toThrow("其他标签");
    queue.release(tab);
    await queue.restore(account, id, "tab-2");
    await queue.remove(account, id, "tab-2");
    expect(await queue.list(account, tab)).toEqual([]);
    expect(await fs.readFile(input.rows[0].localPath, "utf8")).toBe("a");
  });

  it("文件被替换、丢失以及质检未放行时阻止上传，其他视频仍可提交", async () => {
    input.rows[1].reviewIssues = ["疑似黑屏"];
    const { id } = await queue.save(account, tab, input);
    await fs.writeFile(input.rows[0].localPath, "changed");
    await expect(queue.beforeBatch(account, id, tab, [payload(0)])).rejects.toThrow("更换或移动");
    await expect(queue.beforeBatch(account, id, tab, [payload(1)])).rejects.toThrow("重新打开");
    await queue.beforeBatch(account, id, tab, [payload(2)]);
    await fs.unlink(input.rows[2].localPath);
    const task = await queue.restore(account, id, tab);
    expect(task.rows[0].fileError).toContain("更换");
    expect(task.rows[2].fileError).toContain("移走");
    task.rows[1].approved = true;
    await queue.save(account, tab, task);
    await queue.beforeBatch(account, id, tab, [payload(1)]);
  });

  it("异步入库按受理编号隔离，失败项可单独补交，旧回执不覆盖新进度", async () => {
    const { id } = await queue.save(account, tab, input);
    const videos = [payload(0), payload(1), payload(2)];
    await queue.pending(account, id, videos);
    await queue.receipt(account, id, videos, { requestId: "r1", errorList: [{ index: 2 }] });
    const results = [{ videoName: "产品_0", status: "success" as const }, { videoName: "产品_1", status: "failed" as const }];
    await queue.settle(account, id, "r1", results);
    const task = await queue.restore(account, id, tab);
    expect(task.rows.map(row => row.finalStatus)).toEqual(["success", "failed", undefined]);
    expect(task.rows[2].submitted).toBe(false);
    task.rows[1].submitted = false;
    task.rows[1].finalStatus = undefined;
    await queue.save(account, tab, task);
    await queue.beforeBatch(account, id, tab, [payload(1)]);
    await queue.pending(account, id, [payload(1)]);
    await queue.receipt(account, id, [payload(1)], { requestId: "r2", errorList: [] });
    await queue.settle(account, id, "r1", results);
    expect((await queue.restore(account, id, tab)).rows[1].finalStatus).toBeUndefined();
    await queue.settle(account, id, "r2", [{ videoName: "产品_1", status: "success" }]);
    expect(await queue.list(account, tab)).toMatchObject([{ succeeded: 2, submitted: 2, failed: 1 }]);
  });

  it("同名结果不能唯一对应时不解锁补交；批内并发保存不丢记录", async () => {
    const { id } = await queue.save(account, tab, input);
    const videos = [payload(0), payload(1)].map(v => ({ ...v, videoName: "同名" }));
    await Promise.all(videos.map(v => queue.uploaded(account, id, v.localPath, v.url)));
    expect((await queue.restore(account, id, tab)).rows.map(v => v.url)).toEqual([videos[0].url, videos[1].url, ""]);
    await queue.pending(account, id, videos);
    await queue.receipt(account, id, videos, { requestId: "r", errorList: [] });
    await queue.settle(account, id, "r", [{ videoName: "同名", status: "failed" }, { videoName: "同名", status: "success" }]);
    expect(await queue.list(account, tab)).toMatchObject([{ succeeded: 0, failed: 0, submitted: 2 }]);
  });
});
