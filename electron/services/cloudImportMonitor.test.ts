import { describe, expect, it, vi } from "vitest";
import { CloudRunMonitor, monitorCloudImport, summarizeResults } from "./cloudImportMonitor.js";

describe("cloudImportMonitor", () => {
  it("已发布部分全部入库后，暂缓复核的成片不能被算成成功或失败", () => {
    const monitor = new CloudRunMonitor("run", 3, 1);
    monitor.register({ requestId: "first", errorList: [] }, ["a", "b"]);
    const update = monitor.record("first", summarizeResults(["a", "b"], ["a", "b"].map(videoName => ({videoName, status: 10}))));
    expect(update).toMatchObject({status: "attention", succeeded: 2, failed: 0});
    expect(update?.message).toContain("暂缓 1 条");
  });

  it("第一批返回成功时仍有待上传项，不可提前结束看板任务", () => {
    const monitor = new CloudRunMonitor("run", 3);
    monitor.register({ requestId: "first", errorList: [] }, ["a"]);
    expect(monitor.record("first", summarizeResults(["a"], [{ videoName: "a", status: 10 }]))).toBeUndefined();
    monitor.register({ requestId: "last", errorList: [] }, ["c"], [{ videoName: "b", status: "failed" }]);
    expect(monitor.record("last", summarizeResults(["c"], [{ videoName: "c", status: 10 }])))
      .toMatchObject({ status: "partial", succeeded: 2, failed: 1 });
  });

  it("后批先完成时仍等待前批，全部确认后才报成功", () => {
    const monitor = new CloudRunMonitor("run", 2);
    monitor.register({ requestId: "first", errorList: [] }, ["a"]);
    monitor.register({ requestId: "last", errorList: [] }, ["b"]);
    expect(monitor.record("last", summarizeResults(["b"], [{ videoName: "b", status: 10 }])))
      .toMatchObject({ status: "processing", succeeded: 1 });
    expect(monitor.record("first", summarizeResults(["a"], [{ videoName: "a", status: 10 }])))
      .toMatchObject({ status: "success", succeeded: 2 });
  });

  it("查询临时失败时保留最后一次已经确认的入库结果", async () => {
    const query = vi.fn()
      .mockResolvedValueOnce({ list: [{ videoName: "a", status: 10 }] })
      .mockRejectedValueOnce(new Error("连接断开"))
      .mockResolvedValueOnce({ list: [{ videoName: "a", status: 10 }, { videoName: "b", status: 20 }] });
    const counts: number[] = [];
    await monitorCloudImport({
      requestId: "request", videoNames: ["a", "b"], importJob: { requestId: "request", errorList: [] },
      query, sleep: async () => undefined, onUpdate: (update) => { counts.push(update.succeeded); }
    });
    expect(counts).toEqual([1, 1, 1]);
  });

  it("识别待处理、下载中、成功和失败状态", () => {
    const summary = summarizeResults(["a.mp4", "b.mp4", "c.mp4"], [
      { videoName: "a.mp4", status: 10, videoId: 1 },
      { videoName: "b.mp4", status: 20, msg: "格式错误" },
      { videoName: "c.mp4", status: 3 }
    ]);
    expect(summary.status).toBe("processing");
    expect(summary.succeeded).toBe(1);
    expect(summary.failed).toBe(1);
    expect(summary.videos[2].status).toBe("processing");
  });

  it("轮询直到全部视频进入终态", async () => {
    const query = vi.fn()
      .mockResolvedValueOnce({ list: [{ videoName: "a.mp4", status: 3 }], pageNo: 1, pageSize: 50, total: 1, totalPage: 1 })
      .mockResolvedValueOnce({ list: [{ videoName: "a.mp4", status: 10 }], pageNo: 1, pageSize: 50, total: 1, totalPage: 1 });
    const updates: string[] = [];
    const result = await monitorCloudImport({
      requestId: "request-1",
      videoNames: ["a.mp4"],
      importJob: { requestId: "request-1", errorList: [] },
      query,
      intervalMs: 0,
      timeoutMs: 1000,
      sleep: async () => undefined,
      onUpdate: (update) => { updates.push(update.status); }
    });
    expect(result.status).toBe("success");
    expect(updates).toEqual(["processing", "success"]);
  });

  it("同名视频不能复用同一条成功回执", () => {
    const names = ["成片", "成片"];
    const first = { videoName: "成片", status: 10, videoId: 1 };
    expect(summarizeResults(names, [first])).toMatchObject({ status: "processing", succeeded: 1 });
    expect(summarizeResults(names, [first, { videoName: "成片", status: 20 }]))
      .toMatchObject({ status: "partial", succeeded: 1, failed: 1 });
  });

  it("同名视频只有被即时拒绝的一条计入失败", async () => {
    const result = await monitorCloudImport({
      requestId: "batch", videoNames: ["同名", "同名"],
      importJob: { requestId: "batch", errorList: [{ index: 0, videoName: "同名" }] },
      query: async () => ({ list: [{ videoName: "同名", status: 10 }], pageNo: 1, pageSize: 50, total: 1, totalPage: 1 }),
      onUpdate: () => undefined
    });
    expect(result).toMatchObject({ status: "partial", succeeded: 1, failed: 1 });
  });

  it("即时拒绝项会计入最终失败", () => {
    const result = summarizeResults(
      ["a.mp4", "b.mp4"],
      [{ videoName: "a.mp4", status: 10 }],
      new Map([[1, "标签无效"]])
    );
    expect(result.status).toBe("partial");
    expect(result.failed).toBe(1);
  });
});
