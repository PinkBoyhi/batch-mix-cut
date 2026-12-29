import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { getFfmpegPath } from "./ffmpegBinaries.js";

interface OutputInspection {
  issues: string[];
  maxDb?: number;
  meanDb?: number;
}

// Decode the actual final MP4. Keep only the first occurrence of each type:
// a long static shot is a review candidate, not necessarily an encoder fault.
export function inspectOutput(filePath: string, signal: AbortSignal): Promise<OutputInspection> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(getFfmpegPath(), [
      "-hide_banner", "-nostdin", "-nostats", "-xerror", "-threads", "2", "-filter_threads", "1",
      "-i", filePath, "-map", "0:v:0", "-map", "0:a:0",
      "-vf", "fps=10,scale=160:90:flags=fast_bilinear,blackdetect=d=0.4:pic_th=0.98:pix_th=0.05,freezedetect=n=-58dB:d=0.5",
      "-af", "silencedetect=n=-60dB:d=2,volumedetect", "-f", "null", "-"
    ], { signal, windowsHide: true });
    let black: string | undefined;
    let freeze: string | undefined;
    let silence: string | undefined;
    let maxDb: number | undefined;
    let meanDb: number | undefined;
    let frames = 0;
    const time = (value: string) => Number(value).toFixed(1) + " 秒";
    const lines = createInterface({ input: child.stderr, crlfDelay: Infinity });
    lines.on("line", (line) => {
      const timestamp = line.match(/(black_start|freeze_start|silence_start):\s*([\d.e+-]+)/i);
      if (timestamp?.[1] === "black_start") black ??= time(timestamp[2]);
      if (timestamp?.[1] === "freeze_start") freeze ??= time(timestamp[2]);
      if (timestamp?.[1] === "silence_start") silence ??= time(timestamp[2]);
      const volume = line.match(/(mean|max)_volume:\s*(-?[\d.]+)\s*dB/i);
      if (volume?.[1] === "max") maxDb = Number(volume[2]);
      if (volume?.[1] === "mean") meanDb = Number(volume[2]);
      const count = line.match(/frame=\s*(\d+)/);
      if (count) frames = Number(count[1]);
    });
    child.on("error", (error) => reject(error));
    child.on("close", (code) => {
      if (signal.aborted) { reject(signal.reason); return; }
      const issues: string[] = [];
      if (code !== 0 || !frames || maxDb === undefined) issues.push("音画质检未完成");
      if (black) issues.push("疑似黑屏 " + black + " 起");
      if (freeze && freeze !== black) issues.push("疑似停帧 " + freeze + " 起");
      if (silence) issues.push("连续静音 " + silence + " 起");
      if (maxDb !== undefined && maxDb <= -85) issues.push("整片静音");
      resolve({ issues, maxDb, meanDb });
    });
  });
}
