import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const POWERSHELL = process.env.SystemRoot
  ? path.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
  : "powershell.exe";

let current = null;

function killCurrent() {
  if (!current) return;
  try {
    current.child.kill();
  } catch {
    /* ignore */
  }
  current = null;
}

function spawnPlayer(command, args) {
  const child = spawn(command, args, {
    windowsHide: true,
    stdio: "ignore",
  });
  return child;
}

/**
 * 播放一段已经落盘的音频。
 *
 * 朗读的入口不是宿主 audio 元素：Hana 的消息按钮会先用完 30 秒工具时限，
 * 再把音频作为 data URL 交给渲染层，长回复在 Chromium 上并不可靠。
 * 这里由 App 自己播放，生成和播放解耦，Hana 升级也不会把播放链路弄丢。
 */
export async function playAudioFile(filePath) {
  if (!filePath || !fs.existsSync(filePath)) throw new Error("要播放的音频文件不存在。");
  killCurrent();
  let command;
  let args;
  if (process.platform === "win32") {
    command = POWERSHELL;
    args = [
      "-NoProfile",
      "-STA",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      path.join(HERE, "play-audio.ps1"),
      filePath,
    ];
  } else if (process.platform === "darwin") {
    command = "afplay";
    args = [filePath];
  } else {
    command = "ffplay";
    args = ["-nodisp", "-autoexit", "-loglevel", "quiet", filePath];
  }
  const child = spawnPlayer(command, args);
  const token = Symbol("playback");
  current = { child, token };
  child.once("error", () => {
    if (current?.token === token) current = null;
  });
  child.once("exit", () => {
    if (current?.token === token) current = null;
  });
  return { started: true, pid: child.pid || null };
}

export function stopPlayback() {
  killCurrent();
}

/**
 * 流式朗读：一个 WMP 进程按编号文件顺序播放，App 边合成边落盘。
 *
 * 先只合成第一段就启动播放器，第一段出声后，后面的段一边合成一边写入
 * 队列目录；播放器按文件名顺序播放，不必等整篇合成完。
 */
export function startStreamPlayback(queueDir, doneFile) {
  fs.mkdirSync(queueDir, { recursive: true });
  const POWERSHELL = process.env.SystemRoot
    ? path.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
    : "powershell.exe";
  const child = spawn(POWERSHELL, [
    "-NoProfile",
    "-STA",
    "-ExecutionPolicy",
    "Bypass",
    "-File",
    path.join(HERE, "play-audio-queue.ps1"),
    queueDir,
    doneFile,
  ], { windowsHide: true, stdio: "ignore" });
  current = { child, token: Symbol("stream-playback") };
  child.once("error", () => {
    if (current?.token?.description === "stream-playback") current = null;
  });
  child.once("exit", () => {
    if (current?.token?.description === "stream-playback") current = null;
  });
  return new Promise((resolve) => {
    child.once("exit", () => resolve({ exited: true, code: child.exitCode ?? 0 }));
  });
}
