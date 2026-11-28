import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";

const json = process.argv.includes("--json");
const rendererArgIndex = process.argv.indexOf("--renderer");
const explicitRenderer =
  rendererArgIndex >= 0 ? process.argv[rendererArgIndex + 1] : null;
const hanaHome = process.env.HANA_HOME
  ? path.resolve(process.env.HANA_HOME)
  : path.join(os.homedir(), ".hanako");
const rendererRoot = path.join(hanaHome, "artifacts", "renderer");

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
    version: path.basename(path.dirname(assets)),
    card: path.join(assets, card),
    plan: path.join(assets, plan),
    modified: fs.statSync(path.join(assets, card)).mtimeMs,
  };
}

function detectRenderer() {
  if (explicitRenderer) return findInAssets(path.resolve(explicitRenderer));
  if (!fs.existsSync(rendererRoot)) return null;
  const candidates = [];
  for (const entry of fs.readdirSync(rendererRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const candidate = findInAssets(path.join(rendererRoot, entry.name, "assets"));
    if (candidate) candidates.push(candidate);
  }
  return candidates.sort((left, right) => right.modified - left.modified)[0] || null;
}

const candidate = detectRenderer();
if (!candidate) {
  console.error("No Hana renderer candidate found.");
  process.exit(1);
}

const cardMarkers = [
  ["native-voice-toggle", "__hnaOn"],
  ["native-voice-load", "__hnaLoad"],
  ["recording-card", "audio-recording-card"],
  ["getUserMedia", "getUserMedia({audio:"],
  ["audio-processor", "onaudioprocess"],
  ["live-sink", "__hnaLive"],
  ["live-picker", "__hnaPickMic"],
  ["finalize-anchor", "const et=Sc({discard:F});"],
  ["record-start-anchor", "vc(!0),kc(null);"],
];

const planMarkers = [
  ["send-button", "function fe({isStreaming"],
  ["voice-mode", "voiceAvailable"],
  ["recording-mode", "recordingBusy"],
  ["recording-timer", "__hnaRecElapsed"],
  ["stop-label", "input.stopRecording"],
];

function inspect(file, markers) {
  const source = read(file);
  return markers.map(([name, marker]) => ({
    name,
    marker,
    ok: source.includes(marker),
  }));
}

const result = {
  version: candidate.version,
  assets: candidate.assets,
  card: path.basename(candidate.card),
  plan: path.basename(candidate.plan),
  cardMarkers: inspect(candidate.card, cardMarkers),
  planMarkers: inspect(candidate.plan, planMarkers),
};

if (json) {
  console.log(JSON.stringify(result, null, 2));
} else {
  console.log(`Hana renderer: ${result.version}`);
  console.log(`card:          ${result.card}`);
  console.log(`plan:          ${result.plan}`);
  for (const marker of result.cardMarkers) {
    console.log(`${marker.ok ? "[ok]     " : "[missing]"} ${marker.name}  (${marker.marker})`);
  }
  for (const marker of result.planMarkers) {
    console.log(`${marker.ok ? "[ok]     " : "[missing]"} ${marker.name}  (${marker.marker})`);
  }
  const missing = [...result.cardMarkers, ...result.planMarkers].filter((marker) => !marker.ok);
  if (missing.length) {
    console.log(`\n${missing.length} marker(s) missing. This version needs anchor adaptation.`);
    console.log("Send this report and the Hana version to the maintainer.");
  } else {
    console.log("\nAll known anchors are present.");
  }
}
