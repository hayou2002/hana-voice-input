import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { spawnSync } from "node:child_process";

const shareRoot = path.resolve(
  path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")),
  "..",
);
const patchDir = path.join(shareRoot, "patches");
const hanaHome = process.env.HANA_HOME
  ? path.resolve(process.env.HANA_HOME)
  : path.join(os.homedir(), ".hanako");
const rendererRoot = path.join(hanaHome, "artifacts", "renderer");
const args = process.argv.slice(2);
const mode = args.includes("--check")
  ? "check"
  : args.includes("--revert")
    ? "revert"
    : "apply";
const rendererArgIndex = args.indexOf("--renderer");
const explicitRenderer =
  rendererArgIndex >= 0 ? args[rendererArgIndex + 1] : null;

function read(file) {
  return fs.readFileSync(file, "utf8");
}

function findInAssets(assets) {
  if (!fs.existsSync(assets)) return null;
  const files = fs.readdirSync(assets);
  const card = files
    .filter((file) => /^CardShell-.*\.js$/.test(file))
    .find((file) => {
      const source = read(path.join(assets, file));
      return source.includes("audio-recording-card") && source.includes("getUserMedia");
    });
  const plan = files
    .filter((file) => /^PlanModeButton-.*\.js$/.test(file))
    .find((file) => {
      const source = read(path.join(assets, file));
      return source.includes("input.stopRecording") || source.includes("onStartRecording");
    });
  if (!card || !plan) return null;
  return {
    assets,
    card: path.join(assets, card),
    plan: path.join(assets, plan),
    version: path.basename(path.dirname(assets)),
    modified: fs.statSync(path.join(assets, card)).mtimeMs,
  };
}

function detectRenderer() {
  if (explicitRenderer) {
    const candidate = findInAssets(path.resolve(explicitRenderer));
    if (!candidate) throw new Error(`No CardShell/PlanModeButton pair in ${explicitRenderer}`);
    return candidate;
  }
  if (!fs.existsSync(rendererRoot)) {
    throw new Error(`Hana renderer directory not found: ${rendererRoot}`);
  }
  const candidates = [];
  for (const entry of fs.readdirSync(rendererRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const candidate = findInAssets(path.join(rendererRoot, entry.name, "assets"));
    if (candidate) candidates.push(candidate);
  }
  candidates.sort((left, right) => right.modified - left.modified);
  if (!candidates.length) {
    throw new Error(
      `No Hana renderer with CardShell/PlanModeButton found under ${rendererRoot}`,
    );
  }
  return candidates[0];
}

function run(script, scriptArgs, label) {
  console.log(`\n== ${label} ==`);
  const result = spawnSync(process.execPath, [path.join(patchDir, script), ...scriptArgs], {
    stdio: "inherit",
  });
  if (result.status !== 0) {
    throw new Error(`${label} failed with exit code ${result.status}`);
  }
}

function applyTo(card, plan, assets, rendererRoot = path.dirname(assets)) {
  run("patch-current-renderer.mjs", [card, "--apply"], "voice input button");
  run("patch-live-renderer.mjs", [card, "--apply"], "doubao live transcription");
  run("patch-voice-ui-v2.mjs", [assets], "recording button UI");
  run("patch-split-send.mjs", [plan], "split send button");
  run("patch-final-fixes.mjs", [card], "final fixes");
  run("patch-quick-chat.mjs", [assets], "quick chat microphone");
  run("patch-voice-input-script.mjs", [rendererRoot], "voice input shortcut");
}

function syntaxCheck(file) {
  const temp = `${file}.syntax-check-${process.pid}.mjs`;
  fs.copyFileSync(file, temp);
  try {
    const result = spawnSync(process.execPath, ["--check", temp], {
      stdio: "pipe",
      encoding: "utf8",
    });
    if (result.status !== 0) {
      throw new Error(
        `Syntax check failed for ${path.basename(file)}:\n${result.stderr || result.stdout}`,
      );
    }
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

function verifyMarkers(card, plan, assets) {
  const cardSource = read(card);
  const planSource = read(plan);
  const missing = [];
  if (!cardSource.includes("__hnaOn")) missing.push("card:__hnaOn");
  if (!cardSource.includes("__hnaLive")) missing.push("card:__hnaLive");
  if (
    !cardSource.includes("__hnaPickMic") &&
    !cardSource.includes("__hnaPickBluetoothMic")
  ) {
    missing.push("card:microphone-picker");
  }
  if (!planSource.includes("__hnaRecElapsed")) missing.push("plan:__hnaRecElapsed");
  if (missing.length) {
    throw new Error(`Patched output is missing markers: ${missing.join(", ")}`);
  }
  const shortcutScript = path.join(path.dirname(assets), "voice-input-enhance.js");
  if (!fs.existsSync(shortcutScript) || !read(shortcutScript).includes("__hnaVoiceShortcut")) {
    throw new Error("Patched output is missing voice input shortcut script");
  }
}

function latestBackup(assets, prefix) {
  const matches = fs
    .readdirSync(assets)
    .filter((file) => file.startsWith(prefix) && file.includes(".share-backup-"))
    .map((file) => ({
      file,
      path: path.join(assets, file),
      modified: fs.statSync(path.join(assets, file)).mtimeMs,
    }))
    .sort((left, right) => right.modified - left.modified);
  return matches[0]?.path || null;
}

function revert(candidate) {
  const cardBackup = latestBackup(candidate.assets, path.basename(candidate.card));
  const planBackup = latestBackup(candidate.assets, path.basename(candidate.plan));
  if (!cardBackup || !planBackup) {
    throw new Error(
      `No share-backup found next to ${candidate.card} / ${candidate.plan}`,
    );
  }
  fs.copyFileSync(cardBackup, candidate.card);
  fs.copyFileSync(planBackup, candidate.plan);
  const quickHtml = path.join(path.dirname(candidate.assets), "quick-chat.html");
  const quickBackup = `${quickHtml}.quick-chat-voice.bak`;
  if (fs.existsSync(quickBackup)) {
    fs.copyFileSync(quickBackup, quickHtml);
    console.log(`Restored:\n  ${quickBackup}`);
  }
  run(
    "patch-voice-input-script.mjs",
    [path.dirname(candidate.assets), "--revert"],
    "voice input shortcut",
  );
  console.log(`Restored:\n  ${cardBackup}\n  ${planBackup}`);
}

try {
  const candidate = detectRenderer();
  console.log(`Hana renderer: ${candidate.version}`);
  console.log(`assets:        ${candidate.assets}`);
  console.log(`card:          ${path.basename(candidate.card)}`);
  console.log(`plan:          ${path.basename(candidate.plan)}`);

  if (mode === "revert") {
    revert(candidate);
    process.exit(0);
  }

  if (mode === "check") {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), "hana-voice-check-"));
    try {
      const tempAssets = path.join(temp, "assets");
      fs.mkdirSync(tempAssets, { recursive: true });
      const card = path.join(tempAssets, path.basename(candidate.card));
      const plan = path.join(tempAssets, path.basename(candidate.plan));
      fs.copyFileSync(candidate.card, card);
      fs.copyFileSync(candidate.plan, plan);
      const indexHtml = path.join(path.dirname(candidate.assets), "index.html");
      if (fs.existsSync(indexHtml)) {
        fs.copyFileSync(indexHtml, path.join(temp, "index.html"));
      }
      const quickHtml = path.join(
        path.dirname(candidate.assets),
        "quick-chat.html",
      );
      if (fs.existsSync(quickHtml)) {
        fs.copyFileSync(quickHtml, path.join(temp, "quick-chat.html"));
      }
      applyTo(card, plan, tempAssets, temp);
      syntaxCheck(card);
      syntaxCheck(plan);
      verifyMarkers(card, plan, tempAssets);
      console.log("\nCHECK OK: patch chain applies cleanly to this Hana version.");
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
    }
    process.exit(0);
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const cardBackup = `${candidate.card}.share-backup-${stamp}`;
  const planBackup = `${candidate.plan}.share-backup-${stamp}`;
  fs.copyFileSync(candidate.card, cardBackup);
  fs.copyFileSync(candidate.plan, planBackup);

  try {
    applyTo(candidate.card, candidate.plan, candidate.assets, path.dirname(candidate.assets));
    syntaxCheck(candidate.card);
    syntaxCheck(candidate.plan);
    verifyMarkers(candidate.card, candidate.plan, candidate.assets);
  } catch (error) {
    console.error(`\nPatch failed: ${error.message}`);
    console.error("Restoring pre-patch renderer files...");
    fs.copyFileSync(cardBackup, candidate.card);
    fs.copyFileSync(planBackup, candidate.plan);
    process.exit(1);
  }

  console.log(`\nAPPLIED:
  ${candidate.card}
  ${candidate.plan}

Backups:
  ${cardBackup}
  ${planBackup}

Restart Hana, then open Settings -> voice input.`);
} catch (error) {
  console.error(`\n${error.message}`);
  console.error("\nThis Hana version may need anchor adaptation. See docs/MACOS.md.");
  process.exit(1);
}
