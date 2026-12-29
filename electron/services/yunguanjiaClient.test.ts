import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createYunguanjiaSign, YunguanjiaClient } from "./yunguanjiaClient.js";
import { CloudUploadPauseGate } from "./cloudUploadPauseGate.js";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

describe("createYunguanjiaSign", () => {
  it("sorts params, excludes sign, appends company secret and uppercases md5", () => {
    const sign = createYunguanjiaSign(
      {
        sign: "ignored",
        timestamp: 213123123123,
        pageSize: 20,
        company_key: "aaa",
        access_token: "aaa",
        nonce: "aaaaaa",
        account_key: "aaa",
        pageNo: 1
      },
      "aaa"
    );

    expect(sign).toBe("CE8A75A60C38CB6F18B167D3C2E022AA");
  });

  it("uses uppercase URL encoding for non-ascii values", () => {
    const sign = createYunguanjiaSign({ name: "测试" }, "secret");

    expect(sign).toBe("17DE6B604A762828E8C10ADECC6A1475");
    expect(sign).not.toBe("238AA0F48A1C1796C91F9771E0BD3765");
  });
});

describe("YunguanjiaClient", () => {
  it("stores selected account display fields without exposing connection settings in the view", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "yunguanjia-test-"));
    const client = new YunguanjiaClient(() => dir);

    const view = await client.saveSettings({
      baseUrl: "https://api.example.com/",
      companyKey: "company",
      companySecret: "secret",
      accountKey: "account-key",
      accountName: "张三",
      accountLogin: "13900000000"
    });

    expect(view).toMatchObject({
      baseUrl: "",
      companyKey: "",
      hasCompanySecret: true,
      accountKey: "account-key",
      accountName: "张三",
      accountLogin: "13900000000"
    });
  });

  it("logs out by clearing the selected account and every reusable token", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "yunguanjia-test-"));
    const configPath = path.join(dir, "yunguanjia-cloud.json");
    const client = new YunguanjiaClient(() => dir);
    await fs.writeFile(configPath, JSON.stringify({
      baseUrl: "https://api.example.com",
      companyKey: "company",
      companySecret: "secret",
      accountKey: "old-account",
      accountName: "旧剪辑",
      accountLogin: "13900000000",
      uploadBaseUrl: "https://upload.example.com",
      uploadToken: "web-token",
      accessToken: "openapi-token",
      accessTokenExpiresAt: Date.now() + 60_000
    }), "utf8");

    const view = await client.logout();
    const stored = JSON.parse(await fs.readFile(configPath, "utf8")) as Record<string, unknown>;

    expect(view).toMatchObject({
      accountKey: "",
      accountName: "",
      accountLogin: "",
      hasUploadToken: false
    });
    expect(stored).toMatchObject({
      baseUrl: "https://api.example.com",
      companyKey: "company",
      companySecret: "secret",
      accountKey: "",
      uploadToken: ""
    });
    expect(stored).not.toHaveProperty("accessToken");
    expect(stored).not.toHaveProperty("accessTokenExpiresAt");
  });

  it("does not pretend local videos can be uploaded with only an openapi token", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "yunguanjia-test-"));
    const client = new YunguanjiaClient(() => dir);
    await client.saveSettings({
      baseUrl: "https://api.example.com/",
      companyKey: "company",
      companySecret: "secret",
      accountKey: "account-key"
    });

    await expect(
      client.uploadLocalVideos([
        {
          localPath: "/tmp/output.mp4",
          videoName: "成片_001",
          videoType: 0,
          twoLevelTypeId: 12,
          labelIds: "1",
          videoRight: 0
        }
      ])
    ).rejects.toThrow("本地成片直传需要云管家上传授权");
  });

  it("keeps uploading the remaining files when one local file fails", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "yunguanjia-test-"));
    const client = new YunguanjiaClient(() => dir);
    await client.saveSettings({
      baseUrl: "https://api.example.com/",
      companyKey: "company",
      companySecret: "secret",
      accountKey: "account-key",
      uploadToken: "web-upload-token"
    });
    const internalClient = client as unknown as {
      uploadLocalFileByWebApi: (_settings: unknown, localPath: string) => Promise<string>;
    };
    const upload = vi.spyOn(internalClient, "uploadLocalFileByWebApi").mockImplementation(async (_settings, localPath) => {
      if (localPath.endsWith("broken.mp4")) {
        throw new Error("本地视频不存在：broken.mp4");
      }
      return `https://cdn.example.com/${path.basename(localPath)}`;
    });
    const submit = vi.spyOn(client, "importVideos").mockResolvedValue({ requestId: "request-1", errorList: [] });
    const progress: string[] = [];

    const result = await client.uploadLocalVideos([
      { localPath: "/tmp/first.mp4", videoName: "first", videoType: 0, twoLevelTypeId: 1, labelIds: "2", videoRight: 0 },
      { localPath: "/tmp/broken.mp4", videoName: "broken", videoType: 0, twoLevelTypeId: 1, labelIds: "2", videoRight: 0 },
      { localPath: "/tmp/last.mp4", videoName: "last", videoType: 0, twoLevelTypeId: 1, labelIds: "2", videoRight: 0 }
    ], (event) => progress.push(`${event.videoName}:${event.phase}`));

    expect(upload).toHaveBeenCalledTimes(3);
    expect(result.uploaded.map((item) => item.videoName)).toEqual(["first", "last"]);
    expect(result.skipped).toEqual([{ localPath: "/tmp/broken.mp4", videoName: "broken", reason: "本地视频不存在：broken.mp4" }]);
    expect(submit).toHaveBeenCalledWith(expect.arrayContaining([
      expect.objectContaining({ videoName: "first" }),
      expect.objectContaining({ videoName: "last" })
    ]), "account-key");
    expect(progress).toContain("broken:failed");
  });

  it("keeps uploaded URLs when cloud import cannot be submitted", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "yunguanjia-test-"));
    const client = new YunguanjiaClient(() => dir);
    await client.saveSettings({
      baseUrl: "https://api.example.com/",
      companyKey: "company",
      companySecret: "secret",
      accountKey: "account-key",
      uploadToken: "web-upload-token"
    });
    const internalClient = client as unknown as {
      uploadLocalFileByWebApi: (_settings: unknown, localPath: string) => Promise<string>;
    };
    vi.spyOn(internalClient, "uploadLocalFileByWebApi").mockResolvedValue("https://cdn.example.com/output.mp4");
    vi.spyOn(client, "importVideos").mockRejectedValue(new Error("云管家导入请求超时"));

    const result = await client.uploadLocalVideos([
      { localPath: "/tmp/output.mp4", videoName: "output", videoType: 0, twoLevelTypeId: 1, labelIds: "2", videoRight: 0 }
    ]);

    expect(result.uploaded).toEqual([{ localPath: "/tmp/output.mp4", videoName: "output", url: "https://cdn.example.com/output.mp4" }]);
    expect(result.importJob).toBeUndefined();
    expect(result.submissionError).toBe("云管家导入请求超时");
  });

  it("pauses before the next video and continues without uploading the completed video twice", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "yunguanjia-test-"));
    const client = new YunguanjiaClient(() => dir);
    await client.saveSettings({
      baseUrl: "https://api.example.com/",
      companyKey: "company",
      companySecret: "secret",
      accountKey: "account-key",
      uploadToken: "web-upload-token"
    });
    const internalClient = client as unknown as {
      uploadLocalFileByWebApi: (_settings: unknown, localPath: string) => Promise<string>;
    };
    const upload = vi.spyOn(internalClient, "uploadLocalFileByWebApi").mockImplementation(async (_settings, localPath) =>
      `https://cdn.example.com/${path.basename(localPath)}`
    );
    const submit = vi.spyOn(client, "importVideos").mockResolvedValue({ requestId: "request-paused", errorList: [] });
    const gate = new CloudUploadPauseGate();
    const savedPaths: string[] = [];
    const phases: string[] = [];

    const resultPromise = client.uploadLocalVideos([
      { localPath: "/tmp/first.mp4", videoName: "first", videoType: 0, twoLevelTypeId: 1, labelIds: "2", videoRight: 0 },
      { localPath: "/tmp/second.mp4", videoName: "second", videoType: 0, twoLevelTypeId: 1, labelIds: "2", videoRight: 0 }
    ], (event) => phases.push(event.phase), {
      isPauseRequested: () => gate.isPauseRequested(),
      waitUntilResumed: () => gate.waitUntilResumed(),
      onUploaded: async (video) => {
        savedPaths.push(video.localPath);
        if (video.videoName === "first") gate.requestPause();
      }
    });

    await vi.waitFor(() => expect(gate.getState()).toBe("paused"));
    expect(upload).toHaveBeenCalledTimes(1);
    expect(savedPaths).toEqual(["/tmp/first.mp4"]);
    expect(submit).not.toHaveBeenCalled();
    expect(phases).toContain("paused");

    gate.resume();
    const result = await resultPromise;

    expect(upload).toHaveBeenCalledTimes(2);
    expect(savedPaths).toEqual(["/tmp/first.mp4", "/tmp/second.mp4"]);
    expect(result.uploaded.map((item) => item.videoName)).toEqual(["first", "second"]);
    expect(submit).toHaveBeenCalledTimes(1);
    expect(phases).toContain("resumed");
  });

  it("keeps the captured web api host internally without exposing it to the renderer", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "yunguanjia-test-"));
    const configPath = path.join(dir, "yunguanjia-cloud.json");
    await fs.writeFile(
      configPath,
      JSON.stringify({
        baseUrl: "https://api.example.com",
        companyKey: "company",
        companySecret: "secret",
        accountKey: "account",
        uploadBaseUrl: "https://sucaiwang-api-tx.sucaicloud.com"
      }),
      "utf8"
    );
    const client = new YunguanjiaClient(() => dir);

    const view = await client.getSettingsView();

    expect(view.uploadBaseUrl).toBe("");
  });

  it("reuses a cached token while it is safely valid", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "yunguanjia-test-"));
    const client = new YunguanjiaClient(() => dir);
    await client.saveSettings({
      baseUrl: "https://api.example.com/",
      companyKey: "company",
      companySecret: "secret",
      accountKey: "account"
    });

    const calls: string[] = [];
    globalThis.fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url);
      calls.push(target);
      if (target.endsWith("/openapi/auth/access_token")) {
        return jsonResponse({ code: 1, data: { accessToken: "token" }, info: "ok", success: true });
      }
      return jsonResponse({
        code: 1,
        data: { list: [], pageNo: 1, pageSize: 20, total: 0, totalPage: 0 },
        info: "ok",
        success: true
      });
    }) as typeof fetch;

    await client.listVideos({ pageNo: 1, pageSize: 20, isInner: 0 });
    await client.listVideos({ pageNo: 1, pageSize: 20, isInner: 0 });

    expect(calls.filter((item) => item.endsWith("/openapi/auth/access_token"))).toHaveLength(1);
  });

  it("refreshes a cached token before it expires", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "yunguanjia-test-"));
    const configPath = path.join(dir, "yunguanjia-cloud.json");
    await fs.writeFile(
      configPath,
      JSON.stringify({
        baseUrl: "https://api.example.com",
        companyKey: "company",
        companySecret: "secret",
        accountKey: "account",
        accessToken: "nearly-expired-token",
        accessTokenExpiresAt: Date.now() + 5 * 60 * 1000
      }),
      "utf8"
    );
    const client = new YunguanjiaClient(() => dir);
    const calls: string[] = [];
    globalThis.fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url);
      calls.push(target);
      if (target.endsWith("/openapi/auth/access_token")) {
        return jsonResponse({ code: 1, data: { accessToken: "fresh-token" }, info: "ok", success: true });
      }
      return jsonResponse({
        code: 1,
        data: { list: [], pageNo: 1, pageSize: 20, total: 0, totalPage: 0 },
        info: "ok",
        success: true
      });
    }) as typeof fetch;

    await client.listVideos({ pageNo: 1, pageSize: 20, isInner: 0 });

    expect(calls.filter((item) => item.endsWith("/openapi/auth/access_token"))).toHaveLength(1);
  });

  it("refreshes an expired token response once and retries the request", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "yunguanjia-test-"));
    const client = new YunguanjiaClient(() => dir);
    await client.saveSettings({
      baseUrl: "https://api.example.com/",
      companyKey: "company",
      companySecret: "secret",
      accountKey: "account"
    });

    const calls: string[] = [];
    globalThis.fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url);
      calls.push(target);
      if (target.endsWith("/openapi/auth/access_token")) {
        return jsonResponse({ code: 1, data: { accessToken: `token-${calls.length}` }, info: "ok", success: true });
      }
      if (calls.filter((item) => item.endsWith("/openapi/video/list")).length === 1) {
        return jsonResponse({ code: 20013, info: "accessToken已过期", success: false });
      }
      return jsonResponse({
        code: 1,
        data: { list: [], pageNo: 1, pageSize: 20, total: 0, totalPage: 0 },
        info: "ok",
        success: true
      });
    }) as typeof fetch;

    const result = await client.listVideos({ pageNo: 1, pageSize: 20, isInner: 0 });

    expect(result.total).toBe(0);
    expect(calls.filter((item) => item.endsWith("/openapi/auth/access_token"))).toHaveLength(2);
    expect(calls.filter((item) => item.endsWith("/openapi/video/list"))).toHaveLength(2);
  });

  it("verifies a phone number and stores the matched openapi accountKey", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "yunguanjia-test-"));
    const client = new YunguanjiaClient(() => dir);
    await client.saveSettings({
      baseUrl: "https://openapi.example.com/",
      companyKey: "company",
      companySecret: "secret",
      accountKey: ""
    });

    globalThis.fetch = vi.fn(async (url: string | URL | Request) => {
      const target = String(url);
      if (target.endsWith("/openapi/auth/access_token")) {
        return jsonResponse({ code: 1, data: { accessToken: "open-token" }, info: "ok", success: true });
      }
      if (target.endsWith("/openapi/account/list")) {
        return jsonResponse({
          code: 1,
          data: {
            list: [{ account: "13900000000", accountKey: "matched-key", name: "张三" }],
            pageNo: 1,
            pageSize: 100,
            total: 1,
            totalPage: 1
          },
          info: "ok",
          success: true
        });
      }
      throw new Error(`Unexpected request: ${target}`);
    }) as typeof fetch;

    const view = await client.verifyPhone("13900000000");
    const saved = await fs.readFile(path.join(dir, "yunguanjia-cloud.json"), "utf8");

    expect(view).toMatchObject({
      accountKey: "matched-key",
      accountName: "张三",
      accountLogin: "13900000000"
    });
    expect(saved).toContain("matched-key");
  });

  it("keeps scanning account pages until the phone is matched", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "yunguanjia-test-"));
    const client = new YunguanjiaClient(() => dir);
    await client.saveSettings({
      baseUrl: "https://openapi.example.com/",
      companyKey: "company",
      companySecret: "secret",
      accountKey: ""
    });

    globalThis.fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url);
      if (target.endsWith("/openapi/auth/access_token")) {
        return jsonResponse({ code: 1, data: { accessToken: "open-token" }, info: "ok", success: true });
      }
      if (target.endsWith("/openapi/account/list")) {
        const body = init?.body ? JSON.parse(String(init.body)) : { pageNo: 1 };
        const pageNo = typeof body.pageNo === "number" ? body.pageNo : 1;
        return jsonResponse({
          code: 1,
          data: {
            list: pageNo === 2 ? [{ account: "13900000000", accountKey: "phone-key", name: "李四" }] : [],
            pageNo,
            pageSize: 100,
            total: 1,
            totalPage: 2
          },
          info: "ok",
          success: true
        });
      }
      throw new Error(`Unexpected request: ${target}`);
    }) as typeof fetch;

    const view = await client.verifyPhone("13900000000");

    expect(view).toMatchObject({
      accountKey: "phone-key",
      accountName: "李四",
      accountLogin: "13900000000"
    });
  });
});

function jsonResponse(payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { "Content-Type": "application/json" }
  });
}
