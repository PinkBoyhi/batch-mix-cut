// Real Electron main/preload/renderer and disk, isolated HTTP stand-in for the cloud.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import http from "node:http";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const __filename = fileURLToPath(import.meta.url);

async function run() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mix-upload-restart-"));
  const accepted = [];
  const uploads = [];
  let child;
  const api = http.createServer(async (request, response) => {
    let body = "";
    for await (const part of request) body += part;
    const ok = data => response.end(JSON.stringify({ code: 1, success: true, data }));
    switch (request.url) {
      case "/openapi/auth/access_token": return ok({ accessToken: "fixture" });
      case "/openapi/video/type/list": return ok([]);
      case "/openapi/video/label/list": return ok([{ id: 3, level: 2, name: "测试" }]);
      case "/api/company/get-sts-url": return ok(origin);
      case "/api/minio/upload": {
        const name = body.match(/fixture-(\d)/)?.[1];
        uploads.push(name);
        // File 2 is already durable. Stop DURING the next transfer, before its response.
        if (uploads.length === 3) return child.kill("SIGKILL");
        return ok({ url: origin + "/" + name });
      }
      case "/openapi/video/import": {
        const rows = JSON.parse(JSON.parse(body).videoJSON);
        accepted.push(...rows.map(row => row.videoName));
        return ok({ requestId: rows[0].videoName, errorList: [] });
      }
      case "/openapi/video/import/query":
        return ok({ list: [{ videoName: JSON.parse(body).requestId, status: 10 }] });
      default: response.writeHead(400); response.end();
    }
  });
  api.listen(0, "127.0.0.1");
  await once(api, "listening");
  const origin = "http://127.0.0.1:" + api.address().port;
  try {
    for (const phase of ["start", "recover"]) {
      child = spawn(require("electron"), [__filename, phase, root, origin], {
        env: { ...process.env, VITE_DEV_SERVER_URL: "" }, stdio: "inherit"
      });
      const timer = setTimeout(() => child.kill("SIGKILL"), 25000);
      const [code, signal] = await once(child, "exit");
      clearTimeout(timer);
      if (phase === "start") {
        assert.equal(signal, "SIGKILL");
        assert.deepEqual(uploads, ["1", "2", "3"]);
      } else assert.equal(code, 0);
    }
    assert.deepEqual(uploads, ["1", "2", "3", "3"]);
    assert.deepEqual(accepted, ["复测_001", "复测_002", "复测_003"]);
    console.log("桌面进程强制退出及恢复通过：已受理 1 条跳过、已传地址 1 条复用、未完成 1 条重新上传，3 条均核对入库。");
  } finally {
    api.closeAllConnections();
    api.close();
    await fs.rm(root, { recursive: true, force: true });
  }
}

async function launch(created) {
  const { app } = require("electron");
  const [phase, root, origin] = process.argv.slice(2);
  const [, window] = await created;
  const page = window.webContents;
  if (page.isLoading() || !page.getURL()) await once(page, "did-finish-load");
  const execute = code => page.executeJavaScript(code);
  const wait = async expression => {
    for (let attempt = 0; attempt < 120; attempt++) {
      if (await execute(expression)) return;
      await new Promise(resolve => setTimeout(resolve, 80));
    }
    throw new Error(expression + ": " + await execute("document.body.innerText.slice(-600)"));
  };
  await wait("Boolean(window.batchMix && document.querySelector('button.primary-action'))");
  if (phase === "start") {
    const rows = [];
    for (const i of [1,2,3]) {
      const localPath = path.join(root, i + ".mp4");
      await fs.writeFile(localPath, "fixture-" + i);
      rows.push({localPath, videoName: "复测_00" + i, url: "", thirdId: ""});
    }
    const profile = { name: "测试", videoType: 0, oneLevelTypeId: "1", twoLevelTypeId: "2", labelIds: "3",
      videoRight: 0, syncEnabled: true, rotation: "none", publishMode: "single", nameMode: "file", customName: "", namePrefix: "" };
    const settings = { accountKey: "fixture", baseUrl: origin, uploadBaseUrl: origin, companyKey: "fixture", companySecret: "fixture", uploadToken: "example" };
    await execute("window.batchMix.saveCloudSettings(" + JSON.stringify(settings) + ")");
    const draft = { outputDir: root, title: "恢复回归", rows, requestIds: [], profile };
    const task = await execute("window.batchMix.saveUploadTask('first','fixture'," + JSON.stringify(draft) + ")");
    const payload = rows.map(row => ({ ...row, videoType: 0, twoLevelTypeId: 2, labelIds: "3", videoRight: 0 }));
    const run = { id: "run", total: 3, outputDir: root, queueId: task.id, accountKey: "fixture" };
    const send = videos => execute("window.batchMix.uploadCloudLocalVideos(..." + JSON.stringify(["first", root, videos, run]) + ")");
    await send(payload.slice(0, 1));
    await wait("window.batchMix.listUploadTasks('first').then(list=>list[0].succeeded===1)");
    await send(payload.slice(1));
    throw new Error("未模拟到异常退出");
  }
  await wait("Boolean(document.querySelector('.queue-open:enabled'))");
  await execute("document.querySelector('.queue-open').click()");
  const panel = "document.querySelector('.task-tab-workspace.active')";
  await wait(panel + ".querySelector('.publish-button:enabled')?.innerText==='继续发布' && " + panel + ".innerText.includes('已提交 1/3')");
  await execute(panel + ".querySelector('.publish-button').click()");
  await wait(panel + ".innerText.includes('已提交 3/3') && " + panel + ".innerText.includes('入库成功 3')");
  const [summary] = await execute("window.batchMix.listUploadTasks('second')");
  assert.equal(summary.succeeded, 3);
  app.exit(0);
}

if (process.versions.electron) {
  const { app } = require("electron");
  app.setPath("userData", process.argv[3]);
  const original = global.fetch;
  global.fetch = (url, ...args) => {
    assert.equal(new URL(url).origin, process.argv[4]);
    return original(url, ...args);
  };
  const created = once(app, "browser-window-created");
  await import("../dist-electron/electron/main.js");
  launch(created).catch(error => { console.error(error); app.exit(1); });
} else {
  await run();
}
