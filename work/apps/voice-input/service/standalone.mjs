import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ensureDoubaoService } from "./server.mjs";

const dataDir =
  process.env.HANA_DOUBAO_DATA_DIR ||
  path.join(os.homedir(), ".hanako", "app-data", "voice-input", "service");
const port = Number(process.env.HANA_DOUBAO_PORT || 41999);
const statusFile = path.join(dataDir, "service-status.json");
const pauseFile = path.join(dataDir, "service-paused");

fs.mkdirSync(dataDir, { recursive: true });

if (fs.existsSync(pauseFile)) {
  console.log("Doubao ASR service is paused; skipping start");
  process.exit(0);
}

async function alreadyRunning() {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/health`, {
      signal: AbortSignal.timeout(1200),
    });
    if (!response.ok) return false;
    const status = await response.json();
    return status?.engine === "doubao-ime";
  } catch {
    return false;
  }
}

if (await alreadyRunning()) {
  console.log(`Doubao ASR service already running on port ${port}`);
  process.exit(0);
}

const service = await ensureDoubaoService({
  dataDir,
  port,
  logger: console,
});

const pauseWatch = setInterval(() => {
  if (!fs.existsSync(pauseFile)) return;
  clearInterval(pauseWatch);
  void shutdown("paused");
}, 3000);
pauseWatch.unref();

function writeStatus() {
  try {
    fs.writeFileSync(
      statusFile,
      JSON.stringify(
        {
          ...service.status(),
          pid: process.pid,
          updatedAt: new Date().toISOString(),
        },
        null,
        2,
      ),
      "utf8",
    );
  } catch (error) {
    console.error(`failed to write service status: ${error.message}`);
  }
}

function clearStatus() {
  try {
    const current = JSON.parse(fs.readFileSync(statusFile, "utf8"));
    if (current?.pid === process.pid) fs.rmSync(statusFile, { force: true });
  } catch {
    // Best effort.
  }
}

writeStatus();
const heartbeat = setInterval(writeStatus, 30000);
heartbeat.unref();

async function shutdown(signal) {
  console.log(`Doubao ASR service stopping (${signal})`);
  clearInterval(heartbeat);
  clearInterval(pauseWatch);
  clearStatus();
  await service.stop();
  process.exit(0);
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("exit", clearStatus);

console.log(`Doubao ASR service ready on ${service.address}`);
