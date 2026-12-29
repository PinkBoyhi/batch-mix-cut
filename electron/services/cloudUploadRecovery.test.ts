import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { YunguanjiaClient } from "./yunguanjiaClient.js";
import { CloudUploadLedgerStore } from "./cloudUploadLedger.js";

const cleanup: Array<() => Promise<void>> = [];
const ok = (data: unknown) => ({ success: true, code: 1, data });
const expired = { success: false, code: 0, info: "登录状态已失效，请重新登录" };
const settings = {
  companyKey: "fixture", companySecret: "fixture", accountKey: "editor",
  uploadToken: "old-session", baseUrl: "https://example.invalid"
};

afterEach(async () => {
  vi.unstubAllGlobals();
  for (const close of cleanup.splice(0)) await close();
});

async function fixture() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "cloud-recovery-"));
  cleanup.push(() => fs.rm(dir, { recursive: true, force: true }));
  const client = new YunguanjiaClient(() => dir);
  await client.saveSettings(settings);
  const videos = ["A", "B", "C"].map((videoName) => ({
    localPath: path.join(dir, videoName + ".mp4"), videoName, videoType: 0,
    twoLevelTypeId: 1, labelIds: "3", videoRight: 0, thirdId: "task-" + videoName
  }));
  for (const video of videos) await fs.writeFile(video.localPath, video.videoName);
  return { dir, client, videos };
}

describe("云管家自动上传恢复", () => {
  it("选择任务后切换账号，不向其他账号上传、提交或查询", async () => {
    const { client, videos } = await fixture();
    const request = vi.fn();
    vi.stubGlobal("fetch", request);
    await expect(client.uploadLocalVideos(videos, undefined, {
      accountKey: "other", isPauseRequested: () => false, waitUntilResumed: async () => {}
    })).rejects.toThrow("切回原账号");
    await expect(client.importVideos([{ ...videos[0], url: "https://example.invalid/a" }], "other")).rejects.toThrow("切回原账号");
    await expect(client.queryImportResult("receipt", 1, 50, "other")).rejects.toThrow("切回原账号");
    expect(request).not.toHaveBeenCalled();
    await client.saveSettings({ ...settings, uploadToken: "", accountKey: "other" });
    expect((await client.getSettingsView()).hasUploadToken).toBe(false);
  });

  it("资料接口正常、直传授权已过期时测试连接不能报成功", async () => {
    const { client } = await fixture();
    const request = vi.fn(async (url: string) => Response.json(url.endsWith("get-sts-url")
      ? expired : ok({ accessToken: "open-api-only" })));
    vi.stubGlobal("fetch", request);
    await expect(client.testConnection()).rejects.toThrow("授权已失效");
    expect(request).toHaveBeenCalledTimes(2);
    expect(await client.getSettingsView()).toMatchObject({ hasUploadToken: false, accountKey: "editor" });
  });

  it("旧请求延迟返回登录过期时不会清空新授权", async () => {
    const { client, videos } = await fixture();
    const request = vi.fn(async () => {
      await client.saveSettings({ ...settings, uploadToken: "new-session" });
      return Response.json(expired);
    });
    vi.stubGlobal("fetch", request);
    const result = await client.uploadLocalVideos(videos);
    expect(request).toHaveBeenCalledTimes(1);
    expect(result.requiresUploadAuthorization).toBe(true);
    expect(result.skipped).toHaveLength(1);
    expect((await client.getPortableUploadSettings()).uploadToken).toBe("new-session");
  });

  it("接口超时不清除授权，所有接口都有等待上限", async () => {
    const { client } = await fixture();
    const request = vi.fn(async (_url: string, init: RequestInit) => {
      expect(init.signal).toBeInstanceOf(AbortSignal);
      throw new DOMException("timeout", "TimeoutError");
    });
    vi.stubGlobal("fetch", request);
    await expect(client.checkUploadConnection()).rejects.toThrow("timeout");
    await expect(client.listVideoTypes()).rejects.toThrow("timeout");
    expect((await client.getSettingsView()).hasUploadToken).toBe(true);
  });

  it("真实 HTTP 响应中途断开后重试，批内授权过期即停止并保留第一条上传地址", async () => {
    const { dir, client, videos } = await fixture();
    let uploads = 0;
    const server = http.createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        uploads++;
        if (uploads === 1) {
          res.writeHead(200, { "content-length": 400 });
          res.write('{"data":');
          setTimeout(() => res.destroy(), 25);
        } else {
          res.end(JSON.stringify(uploads === 2 ? ok({ url: "https://example.invalid/a" }) : expired));
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanup.push(async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("无本地端口");
    const request = vi.fn(async (url: string) => {
      if (!url.endsWith("get-sts-url")) throw new Error("不应发起导入");
      return Response.json(ok("http://127.0.0.1:" + address.port));
    });
    vi.stubGlobal("fetch", request);
    const store = new CloudUploadLedgerStore();
    const messages: string[] = [];
    const result = await client.uploadLocalVideos(videos, (e) => messages.push(e.message ?? ""), {
      isPauseRequested: () => false,
      waitUntilResumed: async () => undefined,
      onUploaded: (video, uploaded) => store.recordLocalUpload(dir, [video], { uploaded: [uploaded] })
    });
    expect(uploads).toBe(3);
    expect(request).toHaveBeenCalledTimes(3);
    expect(messages.some((m) => m.includes("重试"))).toBe(true);
    expect(result.uploaded.map((v) => v.videoName)).toEqual(["A"]);
    expect(result.skipped?.map((v) => v.videoName)).toEqual(["B"]);
    expect(result.requiresUploadAuthorization).toBe(true);
    expect(result.importJob).toBeUndefined();
    expect((await client.getSettingsView()).hasUploadToken).toBe(false);
    expect(await new CloudUploadLedgerStore().load(dir, videos.map((v) => v.localPath))).toEqual([
      expect.objectContaining({ submitted: false, url: "https://example.invalid/a" })
    ]);
  });
});
