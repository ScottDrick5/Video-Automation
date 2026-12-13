// VidAuto panel. "Run" gets this week's stories (Reddit -> ChatGPT -> voiceover, through the helper), then makes
// the full video and the Facebook clips for every date folder that has a voiceover but no finished video yet.
// "Get stories only" and "Make videos only" run one half.
// The numbered test buttons below it run single steps, for troubleshooting.

const ppro = require("premierepro");
const uxp = require("uxp");
const fs = uxp.storage.localFileSystem;
const { findCutPoint, flattenWords, aholeTerms } = require("./lib/transcript.js");
const { foldersToDo, foldersInText, chooseSource, footageCheck, fillScale, timecodeToSeconds, videoSizeFrom, formatTime, splitBatch, resumeDecision } = require("./lib/plan.js");
const {
  MIN_CLIP, sequenceWords, loudnessFromWav, cutCandidates, planClips, fullArrowTimes, outputName, arrowColor,
} = require("./lib/clips.js");

// Your folders
const AITA_DIR = "/Users/drick/Documents/AITA";
const CLIPS_DIR = AITA_DIR + "/New Video Clips";       // one folder per posting date, e.g. 9-25-26
const SOURCE_DIR = AITA_DIR + "/Source Video";         // downloaded videos, used oldest first
const EXPORT_PRESET = AITA_DIR + "/AITA.epr";          // your export settings
const USAGE_FILE = AITA_DIR + "/vidauto-usage.json";   // how far into each source video we've used
const CONVERTED_DIR = AITA_DIR + "/Converted Source Video"; // Premiere-friendly copies of the source videos

const HELPER_DIR = "/Users/Shared/VidAuto";
const HELPER_APP = HELPER_DIR + "/VidAuto Caption Helper.app";
const HELPER_LOG = HELPER_DIR + "/helper-log.txt";
const TERMS_FILE = HELPER_DIR + "/terms.txt"; // words for the helper to replace (links lose "?..." parts)
const OVERLAY_JOB = HELPER_DIR + "/overlay-job.json"; // what the helper should draw
const OVERLAY_DIR = HELPER_DIR + "/overlays"; // title and arrow pictures, one folder per date
const VO_PATH_FILE = HELPER_DIR + "/voiceover-path.txt"; // voiceover the helper copies for loudness
const VO_WAV = HELPER_DIR + "/voiceover.wav";
const CONVERT_JOB = HELPER_DIR + "/convert-job.txt"; // source video to convert, and where to put the copy
const CONVERT_PROGRESS = HELPER_DIR + "/convert-progress.txt";
const STORIES_LOG = AITA_DIR + "/vidauto-stories-log.txt"; // Get Stories' progress
const DURATIONS_IN = HELPER_DIR + "/durations-in.txt"; // voiceovers to measure
const DURATIONS_OUT = HELPER_DIR + "/durations-out.txt";
const NOTIFY_FILE = HELPER_DIR + "/notify.txt";
const STOP_FILE = HELPER_DIR + "/stop.txt"; // the Stop button: the scripts finish their current step and stop
const STORIES_COUNT = HELPER_DIR + "/stories-count.txt"; // how many stories (0 = the rest of the week)
const UPLOADS_ARGS = HELPER_DIR + "/uploads-args.txt"; // "<platform> <how many, 0 = all>"
const RESUME_FILE = HELPER_DIR + "/resume.json"; // left for the panel when Premiere is restarted between batches
const RESTART_PROJECT_FILE = HELPER_DIR + "/restart-project.txt"; // the project to reopen after that restart
const UPLOADS_LOG = AITA_DIR + "/vidauto-uploads-log.txt";
const UPLOADS_FILE = AITA_DIR + "/vidauto-uploads.json"; // what's posted already, so the Upload step skips it
const TITLE_FILE = "title.txt";
const DONE_MARKER = "vidauto-done.txt"; // written once the full video and every clip are exported // story title, in each date folder (until Stage 0 writes it)
const TITLE_TRACK = 1; // V2
const ARROW_TRACK = 2; // V3
const ARROW_SECONDS = 5;
const CLIP_ARROW_AT = 5; // seconds into each clip
const TICKS_PER_SECOND = 254016000000;
const PLUGIN_VERSION = "0.9.7";

const state = { clip: null, transcript: null, cut: null, sequence: null };

// ------------------------------------------------------------------ UI helpers

function log(msg) {
  const box = document.getElementById("log");
  const line = `${new Date().toLocaleTimeString()}  ${msg}\n`;
  box.textContent += line;
  box.scrollTop = box.scrollHeight;
}

function setStatus(n, ok, text) {
  const el = document.getElementById("s" + n);
  el.className = "status " + (ok ? "ok" : "fail");
  el.textContent = (ok ? "OK " : "FAILED ") + (text || "");
}

async function step(n, name, fn) {
  const el = document.getElementById("s" + n);
  el.className = "status";
  el.textContent = "working...";
  log(`--- Step ${n}: ${name}`);
  try {
    const summary = await fn();
    setStatus(n, true, summary);
    log(`Step ${n} OK${summary ? ": " + summary : ""}`);
  } catch (err) {
    setStatus(n, false, err.message || String(err));
    log(`Step ${n} FAILED: ${err.message || err}`);
    if (err.stack) log(err.stack);
  }
}

function secondsOf(tickTime) {
  if (!tickTime) return null;
  // Work from the raw tick count when there is one: for very long media (a 10-hour video is ~9e15
  // ticks) the ready-made "seconds" value came out 60x too small.
  try {
    if (tickTime.ticks !== undefined && typeof BigInt === "function") {
      const t = BigInt(String(tickTime.ticks));
      const whole = t / BigInt(TICKS_PER_SECOND);
      const rest = t % BigInt(TICKS_PER_SECOND);
      return Math.round((Number(whole) + Number(rest) / TICKS_PER_SECOND) * 1000) / 1000;
    }
  } catch (e) {
    // fall back to the seconds value
  }
  return Math.round(tickTime.seconds * 1000) / 1000;
}

// TickTime for a number of seconds, built from an exact tick count (safe for hours-long videos).
function tickTimeAt(seconds) {
  if (typeof BigInt === "function") {
    const ticks = BigInt(Math.round(seconds * 1000)) * BigInt(TICKS_PER_SECOND / 1000);
    return ppro.TickTime.createWithTicks(ticks.toString());
  }
  return ppro.TickTime.createWithSeconds(seconds);
}

function need(value, message) {
  if (!value) throw new Error(message);
  return value;
}

function transaction(project, name, buildActions) {
  let ok = false;
  let inner = null; // an error thrown inside Premiere's callbacks may not reach us otherwise
  project.lockedAccess(() => {
    ok = project.executeTransaction((compound) => {
      try {
        for (const action of buildActions()) compound.addAction(action);
      } catch (err) {
        inner = err;
        throw err;
      }
    }, name);
  });
  if (inner) throw inner;
  if (!ok) throw new Error(`Premiere refused the "${name}" change`);
}

async function saveToDataFolder(name, text) {
  const folder = await fs.getDataFolder();
  const file = await folder.createFile(name, { overwrite: true });
  await file.write(text);
  return file.nativePath;
}

async function readTextFile(path) {
  try {
    const entry = await fs.getEntryWithUrl("file:" + path);
    return await entry.read();
  } catch (e) {
    return null;
  }
}

async function writeTextFile(path, text) {
  const slash = path.lastIndexOf("/");
  const folder = await fs.getEntryWithUrl("file:" + path.slice(0, slash));
  const file = await folder.createFile(path.slice(slash + 1), { overwrite: true });
  await file.write(text);
}

async function listFolder(path) {
  const folder = await fs.getEntryWithUrl("file:" + path);
  return folder.getEntries();
}

async function exists(path) {
  try {
    await fs.getEntryWithUrl("file:" + path);
    return true;
  } catch (e) {
    return false;
  }
}

async function clearHelperLog() {
  try {
    const entry = await fs.getEntryWithUrl("file:" + HELPER_LOG);
    await entry.write("\n"); // UXP refuses to write an empty string
  } catch (e) {
    // no log yet; the helper creates it
  }
}

// Same file? (Premiere may report /private/... or different letter case for the same path)
function samePath(a, b) {
  const n = (p) => String(p || "").replace(/^\/private(?=\/)/, "").toLowerCase();
  return n(a) === n(b);
}

// Every clip in the project with its file path, in one pass (asking for many paths at once is much faster
// than one at a time, which matters once the project holds hundreds of items)
async function projectClips(project) {
  const root = await project.getRootItem();
  let level = [...(await root.getItems())];
  const out = [];
  while (level.length) {
    const next = [];
    const clips = [];
    for (const item of level) {
      const folder = ppro.FolderItem.cast(item);
      if (folder) next.push(folder);
      else {
        const clip = ppro.ClipProjectItem.cast(item);
        if (clip) clips.push(clip);
      }
    }
    const paths = await Promise.all(clips.map((c) => Promise.resolve().then(() => c.getMediaFilePath()).catch(() => "")));
    clips.forEach((c, i) => out.push({ clip: c, path: paths[i] }));
    level = (await Promise.all(next.map((f) => f.getItems()))).flat();
  }
  return out;
}

const clipCache = new Map(); // path -> ClipProjectItem, for this session

async function findClipByPath(project, path) {
  for (const { clip, path: p } of await projectClips(project)) {
    if (p) clipCache.set(p, clip);
  }
  for (const [p, clip] of clipCache) if (samePath(p, path)) return clip;
  return null;
}

// Import files that aren't in the project yet (all in one go) and return their clips, in order.
async function importPaths(project, paths) {
  const cached = (p) => [...clipCache].find(([k]) => samePath(k, p));
  let missing = paths.filter((p) => !cached(p));
  if (missing.length) {
    await findClipByPath(project, missing[0]); // refresh the cache
    missing = paths.filter((p) => !cached(p));
  }
  if (missing.length) {
    const ok = await project.importFiles(missing, true, null, false);
    if (!ok) throw new Error(`Premiere refused to import ${missing.join(", ")}`);
    // Premiere can take a moment to list new items
    for (let i = 0; i < 15 && missing.some((p) => !cached(p)); i++) {
      if (i) await new Promise((r) => setTimeout(r, 2000));
      await findClipByPath(project, missing[0]);
    }
    const lost = missing.filter((p) => !cached(p));
    if (lost.length) throw new Error(`Imported ${lost.join(", ")}, but could not find it in the project`);
  }
  const found = paths.map((p) => cached(p)[1]);
  // a clip remembered from earlier may no longer be valid (Premiere replaces some objects after changes)
  try {
    await Promise.all(found.map((c) => c.getMediaFilePath()));
    return found;
  } catch (err) {
    clipCache.clear();
    await findClipByPath(project, paths[0]);
    return paths.map((p) => need(cached(p), `Could not find ${p} in the project`)[1]);
  }
}

async function importPath(project, path) {
  return (await importPaths(project, [path]))[0];
}

async function activeProject() {
  return need(await ppro.Project.getActiveProject(), "No project is open in Premiere");
}

// ------------------------------------------------------------------ steps

async function checkSetup() {
  log(`VidAuto Test plugin ${PLUGIN_VERSION}, Premiere ${uxp.host.version}`);
  const project = await activeProject();
  log(`Project: ${project.name}`);
  const seq = await project.getActiveSequence();
  log(`Active sequence: ${seq ? seq.name : "(none)"}`);
  const apis = {
    "Transcript.transcribeClipProjectItem": ppro.Transcript && ppro.Transcript.transcribeClipProjectItem,
    "Transcript.exportToJSON": ppro.Transcript && ppro.Transcript.exportToJSON,
    "Transcript.createImportTextSegmentsAction": ppro.Transcript && ppro.Transcript.createImportTextSegmentsAction,
    "EncoderManager.exportSequence": ppro.EncoderManager && ppro.EncoderManager.getManager().exportSequence,
    "shell.openPath": uxp.shell && uxp.shell.openPath,
  };
  const missing = Object.keys(apis).filter((k) => typeof apis[k] !== "function");
  Object.keys(apis).forEach((k) => log(`  ${missing.includes(k) ? "MISSING" : "found  "} ${k}`));
  const helperThere = (await readTextFile(HELPER_APP + "/Contents/Info.plist")) !== null;
  log(`Caption helper app: ${helperThere ? "found" : "NOT found at " + HELPER_APP}`);
  if (missing.length) throw new Error(`${missing.length} API(s) missing`);
  return `Premiere ${uxp.host.version}` + (helperThere ? "" : " (helper not built yet)");
}

async function importVoiceover() {
  const project = await activeProject();
  const file = need(await fs.getFileForOpening({ types: ["mp3", "wav", "m4a", "aac", "mp4"] }), "No file picked");
  const path = file.nativePath;
  log(`Picked: ${path}`);
  const clip = await importPath(project, path);
  state.clip = clip;
  state.transcript = state.cut = null;
  return clip.name;
}

// Premiere usually transcribes new clips on import. If it hasn't after a few seconds, put the voiceover on a
// timeline of its own and open it: Premiere transcribes what's on the open timeline. That timeline is
// deleted again by dropTranscribeSequence() once the transcript is complete.
async function getTranscript(clip, maxSeconds = 600) {
  const read = async () => {
    try {
      const json = await ppro.Transcript.exportToJSON(clip);
      return json && json.includes("segments") ? json : null;
    } catch (e) {
      return null;
    }
  };
  let json = await read();
  const t0 = Date.now();
  let onTimeline = false;
  let told = false;
  while (!json && Date.now() - t0 < maxSeconds * 1000) {
    if (!onTimeline && Date.now() - t0 > 8000) {
      onTimeline = true;
      log("  no transcript yet: putting the voiceover on a timeline so Premiere transcribes it...");
      try {
        const project = await activeProject();
        const tmp = need(await project.createSequenceFromMedia("VidAuto transcribing", [clip]), "no sequence");
        state.transcribeSeq = tmp;
        await project.setActiveSequence(tmp);
        await project.openSequence(tmp);
      } catch (err) {
        log(`  making the transcribing timeline: ${err.message || err}`);
      }
      if (typeof ppro.Transcript.transcribeClipProjectItem === "function") {
        try {
          await ppro.Transcript.transcribeClipProjectItem(clip);
        } catch (err) {
          log(`  transcribe request: ${err.message || err}`);
        }
      }
    }
    if (!told && Date.now() - t0 > 90000) {
      told = true;
      const msg = "WAITING: Premiere hasn't transcribed the voiceover. In the Text panel's Transcript tab click " +
        "Transcribe; the run continues by itself once it's done.";
      log(msg);
      const status = document.getElementById("runStatus");
      if (status) status.textContent = msg;
    }
    await new Promise((r) => setTimeout(r, 3000));
    json = await read();
  }
  need(json, "No transcript after waiting");
  log(`  transcript ready after ${Math.round((Date.now() - t0) / 1000)}s`);
  return JSON.parse(json);
}

async function dropTranscribeSequence(project) {
  if (!state.transcribeSeq) return;
  try {
    await project.deleteSequence(state.transcribeSeq);
    log("  removed the transcribing timeline");
  } catch (err) {
    log(`  removing the transcribing timeline: ${err.message || err}`);
  }
  state.transcribeSeq = null;
}

async function transcribe() {
  const clip = need(state.clip, "Run step 1 first");
  state.transcript = await getTranscript(clip);
  const saved = await saveToDataFolder("transcript-original.json", JSON.stringify(state.transcript));
  const words = flattenWords(state.transcript);
  log(`Saved transcript to ${saved}`);
  log(`First words: ${words.slice(0, 25).map((w) => w.text).join(" ")}`);
  return `${words.length} words`;
}

async function findCut() {
  const transcript = need(state.transcript, "Run step 2 first");
  const cut = findCutPoint(transcript);
  if (!cut) throw new Error('"Am I the ahole" (any spelling) not found in the transcript');
  state.cut = cut;
  log(`Cut at ${cut.seconds}s`);
  log(`  deleted part ends with: ...${cut.before}`);
  log(`  video will start with:  ${cut.after}...`);
  return `cut at ${cut.seconds.toFixed(2)}s`;
}

async function audioItemInfo(seq) {
  const track = await seq.getAudioTrack(0);
  const items = track.getTrackItems(ppro.Constants.TrackItemType.CLIP, false);
  if (!items.length) return null;
  const it = items[0];
  return {
    item: it,
    start: secondsOf(await it.getStartTime()),
    end: secondsOf(await it.getEndTime()),
    in: secondsOf(await it.getInPoint()),
  };
}

async function trimOnTimeline(project, seq, cutTime) {
  const before = need(await audioItemInfo(seq), "The new sequence has no voiceover on A1");
  log(`  timeline clip before: starts ${before.start}s, ends ${before.end}s, source in ${before.in}s`);
  const it = before.item;
  const ways = [
    ["timeline in point", () => [it.createSetInPointAction(cutTime)]],
    ["timeline start", () => [it.createSetStartAction(cutTime)]],
  ];
  let trimmed = false;
  for (const [wayName, makeActions] of ways) {
    try {
      transaction(project, "VidAuto: trim voiceover", makeActions);
      const now = await audioItemInfo(seq);
      log(`  ${wayName}: worked -> starts ${now.start}s, ends ${now.end}s, source in ${now.in}s`);
      if (now.in >= cutTime.seconds - 0.05) {
        trimmed = true;
        break;
      }
      log(`  ${wayName}: did not cut the start off, trying the next way`);
    } catch (err) {
      log(`  ${wayName}: failed: ${err.message || err}`);
    }
  }
  if (!trimmed) throw new Error("None of the ways to cut the start of the voiceover worked");

  // Slide the trimmed voiceover back to 0:00 if it isn't there.
  const now = await audioItemInfo(seq);
  if (now.start > 0.01) {
    try {
      transaction(project, "VidAuto: move voiceover to 0:00", () => [
        now.item.createMoveAction(ppro.TickTime.createWithSeconds(-now.start)),
      ]);
      const moved = await audioItemInfo(seq);
      log(`  moved to 0:00 -> starts ${moved.start}s, ends ${moved.end}s`);
    } catch (err) {
      throw new Error(`Cut worked but moving to 0:00 failed: ${err.message || err}`);
    }
  }
}

async function buildSequence() {
  const project = await activeProject();
  return makeSequence(project, need(state.clip, "Run step 1 first"), need(state.cut, "Run step 3 first"),
    "VidAuto test " + new Date().toLocaleTimeString());
}

async function makeSequence(project, clip, cut, name) {
  const cutTime = ppro.TickTime.createWithSeconds(cut.seconds);

  // Way A: start the clip itself at "Am I the ahole" before making the sequence.
  // Some commands are listed but fail inside Premiere 26.0.x, so each one is tried and checked.
  let trimmedClip = false;
  const clipWays = [
    ["clip in point", () => clip.createSetInPointAction(cutTime)],
    ["clip in+out points", async () => {
      const out = await clip.getOutPoint(ppro.Constants.MediaType.AUDIO);
      log(`  clip out point is ${secondsOf(out)}s`);
      return clip.createSetInOutPointsAction(cutTime, out);
    }],
  ];
  for (const [wayName, makeAction] of clipWays) {
    try {
      const action = await makeAction();
      transaction(project, "VidAuto: set voiceover start", () => [action]);
      trimmedClip = true;
      log(`  ${wayName}: worked`);
      break;
    } catch (err) {
      log(`  ${wayName}: failed: ${err.message || err}`);
    }
  }

  const seq = need(await project.createSequenceFromMedia(name, [clip]), "Premiere did not create the sequence");
  state.sequence = seq;
  log(`Created sequence "${name}"`);

  // Way B: if the clip couldn't be trimmed, trim the voiceover on the timeline and slide it to 0:00.
  // Keep going on failure so the sequence still gets its size and opens, and steps 6-7 can run.
  let trimError = null;
  if (!trimmedClip) {
    try {
      await trimOnTimeline(project, seq, cutTime);
    } catch (err) {
      trimError = err;
      log(`  cutting the voiceover failed: ${err.message || err}`);
    }
  }

  try {
    const settings = await seq.getSettings();
    const rect = await settings.getVideoFrameRect();
    rect.width = 1080;
    rect.height = 1920;
    await settings.setVideoFrameRect(rect);
    transaction(project, "VidAuto: 1080x1920", () => [seq.createSetSettingsAction(settings)]);
  } catch (err) {
    log(`  changing the frame size failed: ${err.message || err}`);
  }

  const size = await seq.getFrameSize();
  const timebase = Number(await seq.getTimebase());
  const fps = timebase ? Math.round((TICKS_PER_SECOND / timebase) * 1000) / 1000 : "unknown";
  log(`Frame size now ${size.width}x${size.height}, frame rate ${fps} fps`);

  const track = await seq.getAudioTrack(0);
  const items = track.getTrackItems(ppro.Constants.TrackItemType.CLIP, false);
  if (items.length) {
    const it = items[0];
    log(`A1 clip: starts ${secondsOf(await it.getStartTime())}s, ends ${secondsOf(await it.getEndTime())}s, source in ${secondsOf(await it.getInPoint())}s`);
  } else {
    log("A1 has no clip (unexpected)");
  }
  await project.openSequence(seq);
  if (trimError) throw new Error("Sequence made, but the voiceover start was not cut: " + (trimError.message || trimError));
  if (size.width !== 1080 || size.height !== 1920) throw new Error("Frame size did not change to 1080x1920");
  return `${size.width}x${size.height} @ ${fps} fps`;
}

// Start the helper through its link (vidauto-helper://<task>). For captions, opening the app also works.
async function startHelper(task) {
  const ways = [[`link vidauto-helper://${task}`, () => uxp.shell.openExternal(`vidauto-helper://${task}`, "Start the VidAuto helper")]];
  task = task.split("?")[0];
  if (task === "captions") {
    ways.push(["opening the app", () => uxp.shell.openPath(HELPER_APP, "Open the VidAuto helper so it can press Create captions for you")]);
  }
  await clearHelperLog(); // so an old RESULT line isn't mistaken for this run's
  for (const [wayName, start] of ways) {
    try {
      const result = await start();
      if (result === "") {
        log(`  started helper with ${wayName}`);
        return;
      }
      log(`  ${wayName}: ${result}`);
    } catch (err) {
      log(`  ${wayName}: ${err.message || err}`);
    }
  }
  throw new Error("Could not start the helper (see log)");
}

// Wait until the helper writes a RESULT or ERROR line, then return its whole log.
async function waitForHelper(seconds) {
  for (let i = 0; i < seconds; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    const text = (await readTextFile(HELPER_LOG)) || "";
    if (/RESULT|ERROR/.test(text)) return text;
  }
  return (await readTextFile(HELPER_LOG)) || "(no helper log found)";
}

async function createCaptions() {
  const project = await activeProject();
  const seq = need((await project.getActiveSequence()) || state.sequence, "Open the test sequence first");
  const before = await seq.getCaptionTrackCount();
  log(`Caption tracks before: ${before}`);
  await startHelper("captions");
  log("Helper started, waiting up to 90s for captions...");
  let after = before;
  for (let i = 0; i < 90 && after <= before; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    after = await seq.getCaptionTrackCount();
  }
  log("Helper log:\n" + ((await readTextFile(HELPER_LOG)) || "(no helper log found)"));
  log(`Caption tracks after: ${after}`);
  if (after <= before) throw new Error("No caption track appeared");
  return "caption track created";
}

async function fixCaptionWords() {
  await activeProject();
  const terms = aholeTerms(need(state.transcript, "Run step 2 first"));
  if (!terms.length) return "nothing to fix";
  // Only search spellings that are really there: "Replace all" closes the Replace row, but a search with
  // no results would leave it open and throw off the next word.
  log(`Asking the helper to replace ${terms.join(", ")} with A-Hole in the Captions tab...`);
  await writeTextFile(TERMS_FILE, terms.join(","));
  await startHelper("ahole");
  const helperLog = await waitForHelper(90);
  log("Helper log:\n" + helperLog);
  if (/ERROR/.test(helperLog) || !/RESULT: replaced/.test(helperLog)) throw new Error("The helper did not finish the replacements (see log)");
  return "done - check the captions";
}

async function testExport() {
  const project = await activeProject();
  const seq = need((await project.getActiveSequence()) || state.sequence, "Open the test sequence first");
  log("Pick your saved export preset (.epr file)");
  const preset = need(await fs.getFileForOpening({ types: ["epr"] }), "No preset picked");
  log("Pick a folder for the test export");
  const folder = need(await fs.getFolder(), "No folder picked");
  await exportTo(seq, folder.nativePath + "/AITA-test.mp4", preset.nativePath);
  return "exported AITA-test.mp4";
}

// Export the whole sequence, or (whole = false) only between its in and out points.
async function exportTo(seq, out, presetPath, whole = true) {
  log(`Exporting "${seq.name}" to ${out}`);
  const t0 = Date.now();
  // Premiere's export can hang without ever answering. Watch it: Stop ends the wait at once, and an export that takes
  // far longer than any normal one (full video 8 min, a clip 5 min) is reported as stuck instead of waiting forever.
  const limit = (whole ? 8 : 5) * 60 * 1000;
  let finished = false;
  const watcher = (async () => {
    while (!finished) {
      await new Promise((r) => setTimeout(r, 1500));
      if (finished) return;
      if (state.stopRequested) throw new Error("Stopped by you (the export may still be running in Premiere: cancel it there)");
      if (Date.now() - t0 > limit) {
        throw new Error(`The export of "${seq.name}" has been running ${Math.round((Date.now() - t0) / 60000)} minutes and looks stuck. ` +
          "Cancel it in Premiere (or quit and reopen Premiere), then run Make videos again; finished videos are kept.");
      }
    }
  })();
  let ok;
  try {
    ok = await Promise.race([
      ppro.EncoderManager.getManager().exportSequence(seq, ppro.Constants.ExportType.IMMEDIATELY, out, presetPath, whole),
      watcher,
    ]);
  } finally {
    finished = true;
  }
  log(`  export finished (${ok}) after ${Math.round((Date.now() - t0) / 1000)}s`);
  if (!ok) throw new Error("Premiere reported the export failed");
}


// ------------------------------------------------------------------ Stage 2: title, arrow, clips

// The story title from title.txt in the date folder (first line that isn't empty).
async function readTitle(folderPath) {
  const text = await readTextFile(folderPath + "/" + TITLE_FILE);
  const title = (text || "").split(/\r?\n/).map((l) => l.trim()).find((l) => l);
  if (!title) throw new Error(`No story title: put a ${TITLE_FILE} with the title in ${folderPath}`);
  return title;
}

// The helper draws the title pictures (one per label) and the arrow, and copies the voiceover for loudness.
async function makeOverlays(folderName, title, labels, voPath) {
  const outDir = OVERLAY_DIR + "/" + folderName;
  const color = arrowColor(folderName);
  await writeTextFile(OVERLAY_JOB, JSON.stringify({ outDir, title, labels, color }));
  await writeTextFile(VO_PATH_FILE, voPath);
  log(`  drawing the title and arrow (arrow colour: hue ${color.hue})...`);
  await startHelper("overlays");
  const helperLog = await waitForHelper(90);
  log("Helper log:\n" + helperLog);
  if (!/RESULT: ok/.test(helperLog)) throw new Error("The helper could not draw the title and arrow (see log)");
  return outDir;
}

// Loudness of the voiceover on the sequence's clock (null if the helper couldn't copy it).
async function readLoudness(cutSeconds) {
  try {
    const entry = await fs.getEntryWithUrl("file:" + VO_WAV);
    const loud = loudnessFromWav(await entry.read({ format: uxp.storage.formats.binary }));
    if (loud) loud.offset = cutSeconds;
    return loud;
  } catch (err) {
    log(`  no loudness info (${err.message || err}); using the transcript's pauses only`);
    return null;
  }
}

async function itemsOn(seq, trackIndex) {
  const track = await seq.getVideoTrack(trackIndex);
  return track ? track.getTrackItems(ppro.Constants.TrackItemType.CLIP, false) : [];
}

// Put a picture on a video track from `start` to `end` (seconds), over whatever is there.
async function placePicture(project, seq, path, trackIndex, start, end) {
  const clip = await importPath(project, path);
  try {
    // a still's length on the timeline comes from its in/out points
    transaction(project, "VidAuto: picture length", () => [clip.createSetInOutPointsAction(tickTimeAt(0), tickTimeAt(end - start))]);
  } catch (err) {
    log(`  setting the picture's length first: ${err.message || err}`);
  }
  const editor = ppro.SequenceEditor.getEditor(seq);
  transaction(project, "VidAuto: add picture", () => [
    editor.createOverwriteItemAction(ppro.ProjectItem.cast(clip), tickTimeAt(start), trackIndex, 0),
  ]);
  let item = null;
  for (const it of await itemsOn(seq, trackIndex)) {
    if (Math.abs(secondsOf(await it.getStartTime()) - start) < 0.1) item = it;
  }
  need(item, `The picture did not land on V${trackIndex + 1} at ${formatTime(start)}`);
  let placedEnd = secondsOf(await item.getEndTime());
  if (Math.abs(placedEnd - end) > 0.1) {
    transaction(project, "VidAuto: picture end", () => [item.createSetEndAction(tickTimeAt(end))]);
    placedEnd = secondsOf(await item.getEndTime());
  }
  log(`  V${trackIndex + 1}: ${path.split("/").pop()} ${start.toFixed(2)}s to ${placedEnd.toFixed(2)}s`);
  if (Math.abs(placedEnd - end) > 0.2) throw new Error(`The picture on V${trackIndex + 1} ends at ${placedEnd}s instead of ${end}s`);
  return item;
}

// Take everything off a video track (switch it off if Premiere won't remove it).
async function clearTrack(project, seq, trackIndex) {
  const items = await itemsOn(seq, trackIndex);
  if (!items.length) return;
  try {
    let selection = null;
    ppro.TrackItemSelection.createEmptySelection((sel) => {
      selection = sel;
    });
    need(selection, "no selection");
    items.forEach((it) => selection.addItem(it, true));
    const editor = ppro.SequenceEditor.getEditor(seq);
    transaction(project, "VidAuto: clear track", () => [
      editor.createRemoveItemsAction(selection, false, ppro.Constants.MediaType.VIDEO),
    ]);
  } catch (err) {
    log(`  couldn't remove V${trackIndex + 1}'s pictures (${err.message || err}); switching them off instead`);
    transaction(project, "VidAuto: pictures off", () => items.map((it) => it.createSetDisabledAction(true)));
  }
}

// Where the clips go, from the transcript's pauses and the voiceover's quiet spots.
function clipCuts(total, transcript, cutSeconds, loud) {
  const words = sequenceWords(transcript, cutSeconds);
  const cuts = planClips(total, cutCandidates(words, loud));
  cuts.slice(1).forEach((end, i) => {
    const before = words.filter((w) => w.end <= end + 0.05).slice(-6).map((w) => w.text).join(" ");
    log(`  Part ${i + 1}: ${formatTime(cuts[i])} to ${formatTime(end)} (${(end - cuts[i]).toFixed(1)}s), ends "...${before}"`);
  });
  return cuts;
}

// Title and arrows, full video export, then each clip. `folderPath` is where the videos go.
async function titleArrowAndClips(project, seq, folderPath, title, voPath, total) {
  const folderName = folderPath.split("/").pop();
  const trackCount = await seq.getVideoTrackCount();
  log(`  sequence has ${trackCount} video track(s)`);
  // one title picture per possible clip; how many are used depends on where the pauses fall
  const most = Math.ceil(total / MIN_CLIP) + 1;
  const labels = ["Full Video", ...Array.from({ length: most }, (_, i) => `Part ${i + 1}`)];
  const dir = await makeOverlays(folderName, title, labels, voPath);
  const loud = await readLoudness(state.cut.seconds);
  if (loud) log(`  loudness read (${loud.rms.length} steps)`);
  const cuts = clipCuts(total, state.transcript, state.cut.seconds, loud);

  // bring in every picture needed at once (one import is much faster than many)
  const t0 = Date.now();
  await importPaths(project, [`${dir}/arrow.png`, ...Array.from({ length: cuts.length }, (_, i) => `${dir}/title-${i + 1}.png`)]);
  log(`  pictures imported in ${Math.round((Date.now() - t0) / 1000)}s`);

  // Full video: title the whole way, arrow at 1/5, 2/5, 3/5 and 4/5
  await placePicture(project, seq, `${dir}/title-1.png`, TITLE_TRACK, 0, total);
  for (const t of fullArrowTimes(total)) {
    await placePicture(project, seq, `${dir}/arrow.png`, ARROW_TRACK, t, Math.min(total, t + ARROW_SECONDS));
  }
  const fullName = outputName(title, "Full Video");
  await exportTo(seq, `${folderPath}/${fullName}`, EXPORT_PRESET, true);

  // Clips: "(Part N)" titles, arrow 5 seconds into each
  await clearTrack(project, seq, ARROW_TRACK);
  await clearTrack(project, seq, TITLE_TRACK);
  const parts = cuts.length - 1;
  for (let k = 0; k < parts; k++) {
    await placePicture(project, seq, `${dir}/title-${k + 2}.png`, TITLE_TRACK, cuts[k], cuts[k + 1]);
    const at = cuts[k] + CLIP_ARROW_AT;
    if (at + ARROW_SECONDS < cuts[k + 1]) {
      await placePicture(project, seq, `${dir}/arrow.png`, ARROW_TRACK, at, at + ARROW_SECONDS);
    }
  }
  for (let k = 0; k < parts; k++) {
    transaction(project, "VidAuto: clip in/out", () => [
      seq.createSetInPointAction(tickTimeAt(cuts[k])),
      seq.createSetOutPointAction(tickTimeAt(cuts[k + 1])),
    ]);
    log(`  in/out now ${secondsOf(await seq.getInPoint())}s to ${secondsOf(await seq.getOutPoint())}s`);
    await exportTo(seq, `${folderPath}/${outputName(title, `Part ${k + 1}`)}`, EXPORT_PRESET, false);
  }
  await writeTextFile(`${folderPath}/${DONE_MARKER}`, `full video and ${parts} clip(s) made ${new Date().toString()}\n`);
  return { fullName, parts };
}

// Test step: title, arrow and clips for the sequence made in steps 1-4 (captions optional).
async function testTitleAndClips() {
  const project = await activeProject();
  const seq = need(state.sequence, "Run steps 1-4 first");
  need(state.transcript && state.cut, "Run steps 2-3 first");
  log("Pick a folder with a title.txt in it; the test videos are saved there");
  const folder = need(await fs.getFolder(), "No folder picked");
  const title = await readTitle(folder.nativePath);
  const total = need(await audioItemInfo(seq), "The voiceover is missing from the sequence").end;
  const done = await titleArrowAndClips(project, seq, folder.nativePath, title, await state.clip.getMediaFilePath(), total);
  return `${done.fullName} + ${done.parts} clip(s)`;
}

// ------------------------------------------------------------------ full run

async function loadUsage() {
  try {
    return JSON.parse((await readTextFile(USAGE_FILE)) || "{}");
  } catch (e) {
    log(`  could not read ${USAGE_FILE}, starting fresh: ${e.message}`);
    return {};
  }
}

async function saveUsage(usage) {
  await writeTextFile(USAGE_FILE, JSON.stringify(usage, null, 2));
}

async function sourceVideos() {
  const entries = await listFolder(SOURCE_DIR);
  const videos = [];
  for (const e of entries) {
    if (!e.isFile || !/\.(mp4|mov|m4v|mkv|webm)$/i.test(e.name)) continue;
    let created = 0;
    let size = null;
    try {
      const meta = await e.getMetadata();
      created = new Date(meta.dateCreated || meta.dateModified || 0).getTime();
      size = meta.size !== undefined ? Number(meta.size) : null;
    } catch (err) {
      // fall back to name order
    }
    videos.push({ name: e.name, created, size, path: e.nativePath });
  }
  return videos;
}

// Your Premiere can't report a clip's length or size directly, so make a throwaway sequence from the
// whole video and read them off it; if that doesn't work, read Premiere's Project panel columns.
async function measureVideo(project, vclip) {
  try {
    transaction(project, "VidAuto: clear video in/out", () => [vclip.createClearInOutPointsAction()]);
  } catch (err) {
    log(`  clearing the video's in/out: ${err.message || err}`);
  }
  let duration = null;
  let size = null;
  let sawPicture = false;
  try {
    const tmp = need(await project.createSequenceFromMedia("VidAuto measuring", [vclip]), "no sequence");
    for (let attempt = 1; attempt <= 5 && !sawPicture; attempt++) {
      await new Promise((r) => setTimeout(r, 1000));
      for (const [kind, getTrack] of [["V1", () => tmp.getVideoTrack(0)], ["A1", () => tmp.getAudioTrack(0)]]) {
        const track = await getTrack();
        const items = track ? track.getTrackItems(ppro.Constants.TrackItemType.CLIP, false) : [];
        const endTime = items.length ? await items[0].getEndTime() : null;
        const end = secondsOf(endTime);
        log(`  measuring (try ${attempt}): ${kind} has ${items.length} clip(s), end ${end}s` +
          (endTime ? ` (ticks ${endTime.ticks}, seconds value ${endTime.seconds})` : ""));
        if (kind === "V1" && end > 0) {
          sawPicture = true;
          duration = end;
        }
        if (kind === "A1" && end > 0 && !duration) duration = end;
      }
    }
    // The sequence only takes the video's size if the picture actually came in.
    const fs_ = await tmp.getFrameSize();
    if (sawPicture && fs_ && fs_.width > 0) size = { width: fs_.width, height: fs_.height };
    await project.deleteSequence(tmp);
  } catch (err) {
    log(`  measuring with a sequence: ${err.message || err}`);
  }
  let cols = "";
  try {
    cols = String(await ppro.Metadata.getProjectColumnsMetadata(ppro.ProjectItem.cast(vclip)));
    log(`  Project panel columns: ${cols.slice(0, 800)}`);
  } catch (err) {
    log(`  reading the Project panel columns: ${err.message || err}`);
  }
  if (!size) {
    const vi = cols.match(/Video Info[^0-9]*([0-9][^"]*)/);
    if (vi) size = videoSizeFrom(vi[1]);
  }
  const tc = cols.match(/Media Duration[^0-9]*(\d+[:;]\d+[:;]\d+[:;]\d+)/);
  const columnDuration = tc ? timecodeToSeconds(tc[1]) : null;
  if (columnDuration) log(`  Media Duration column: ${tc[1]} (${formatTime(columnDuration)})`);
  if (columnDuration && (!duration || Math.abs(columnDuration - duration) / columnDuration > 0.02)) {
    if (duration) log(`  WARNING: sequence said ${formatTime(duration)}, column says ${formatTime(columnDuration)}; using the column`);
    duration = columnDuration;
  }
  if (!sawPicture && !size) {
    throw new Error(`Premiere only sees sound in ${vclip.name}, no picture. It's probably in a format Premiere can't read ` +
      "(YouTube downloads are often AV1 or VP9). Download it as H.264 MP4, or convert it, and try again.");
  }
  need(duration, "Could not read the video's length (see log)");
  need(size, "Could not read the video's size (see log)");
  log(`  measured ${vclip.name}: ${formatTime(duration)}, ${size.width}x${size.height}`);
  return { duration, width: size.width, height: size.height, measured: 3 };
}

// Take the source video's own sound off the timeline (A2), so it's silent and can't end up in the
// captions. If Premiere won't remove it, mute A2 and switch its clips off instead.
async function removeVideoSound(project, seq) {
  const a2 = await seq.getAudioTrack(1);
  if (!a2) return;
  const items = a2.getTrackItems(ppro.Constants.TrackItemType.CLIP, false);
  if (!items.length) return;
  try {
    let selection = null;
    ppro.TrackItemSelection.createEmptySelection((sel) => {
      selection = sel;
    });
    need(selection, "no selection");
    items.forEach((it) => selection.addItem(it, true));
    const editor = ppro.SequenceEditor.getEditor(seq);
    transaction(project, "VidAuto: remove video sound", () => [
      editor.createRemoveItemsAction(selection, false, ppro.Constants.MediaType.AUDIO),
    ]);
    log("  removed the video's own sound");
  } catch (err) {
    log(`  couldn't remove the video's sound (${err.message || err}); muting it instead`);
    await a2.setMute(true);
    transaction(project, "VidAuto: video sound off", () => items.map((it) => it.createSetDisabledAction(true)));
  }
}

async function setScale(project, item, percent) {
  const chain = await item.getComponentChain();
  let scale = null;
  for (let i = 0; i < chain.getComponentCount() && !scale; i++) {
    const comp = chain.getComponentAtIndex(i);
    if (!/motion/i.test(await comp.getMatchName())) continue;
    for (let j = 0; j < comp.getParamCount(); j++) {
      const p = comp.getParam(j);
      if (p.displayName === "Scale") scale = p;
    }
  }
  need(scale, "Could not find the video's Scale setting");
  transaction(project, "VidAuto: scale not animated", () => [scale.createSetTimeVaryingAction(false)]);
  const key = scale.createKeyframe(percent);
  transaction(project, "VidAuto: fill frame", () => [scale.createSetValueAction(key, true)]);
}

// A copy of the source video made with the Mac's own converter (standard 8-bit H.264, same size), which
// Premiere plays and exports quickly whatever the download's encoding. Made once per source video
// (a few minutes for 20 minutes of 4K) and reused. If converting fails, the original is used.
async function editablePath(v) {
  if (v.editPath) return v.editPath;
  const base = v.name.replace(/\.[^.]+$/, "");
  const out = `${CONVERTED_DIR}/${base} (${v.size || 0}).mp4`;
  if (await exists(out)) {
    v.editPath = out;
    return out;
  }
  // A copy made earlier under another size in its name (the size reading can differ, e.g. 0 when the Mac didn't
  // report it): reuse it rather than converting again
  try {
    const esc = base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const earlier = (await listFolder(CONVERTED_DIR)).map((e) => e.name)
      .filter((n) => new RegExp(`^${esc} \\(\\d+\\)\\.mp4$`).test(n));
    if (earlier.length) {
      const pick = earlier.sort().pop();
      log(`  using the copy converted earlier: ${pick}` + (pick === out.split("/").pop() ? "" : ` (this file reads as ${v.size || "an unknown"} bytes now)`));
      v.editPath = `${CONVERTED_DIR}/${pick}`;
      return v.editPath;
    }
  } catch (e) {
    // no converted folder yet
  }
  log(`  converting ${v.name} into a Premiere-friendly copy (once per video; a few minutes)...`);
  const status = document.getElementById("runStatus");
  await writeTextFile(CONVERT_JOB, `${v.path}\n${out}\n`);
  await writeTextFile(CONVERT_PROGRESS, "\n");
  await startHelper("convert");
  const t0 = Date.now();
  let helperLog = "";
  let lastShown = 0;
  while (Date.now() - t0 < 3 * 3600 * 1000) {
    await new Promise((r) => setTimeout(r, 5000));
    helperLog = (await readTextFile(HELPER_LOG)) || "";
    if (/RESULT|ERROR/.test(helperLog)) break;
    if (Date.now() - lastShown > 30000) {
      lastShown = Date.now();
      const tail = ((await readTextFile(CONVERT_PROGRESS)) || "").trim().split(/[\r\n]+/).pop() || "";
      const pct = tail.match(/(\d+(?:\.\d+)?)\s*%/);
      const shown = pct ? `${Math.round(Number(pct[1]))}%` : tail.slice(-40);
      log(`  still converting (${Math.round((Date.now() - t0) / 60000)} min)${shown ? ": " + shown : ""}`);
      if (status) status.textContent = `converting ${v.name}${pct ? " " + shown : ""}... keep hands off the mouse`;
    }
  }
  log("Helper log:\n" + helperLog);
  if (/RESULT: converted/.test(helperLog) && (await exists(out))) {
    log(`  converted in ${Math.round((Date.now() - t0) / 1000)}s: ${out}`);
    v.editPath = out;
    return out;
  }
  log(`  WARNING: couldn't convert ${v.name}; using the original (exports may be slow)`);
  v.editPath = v.path;
  return v.path;
}

// Put the next unused part of the source video on V1: muted, filling the 1080x1920 frame, same length
// as the voiceover. Returns what was used so the usage record can be updated after export.
async function addVideo(project, seq, needed, usage) {
  const videos = await sourceVideos();
  if (!videos.length) throw new Error(`No videos in ${SOURCE_DIR}`);
  // measurements from before 0.3.3 could be wrong (sound-only, or 60x too short), so measure again.
  // A file replaced by a different video under the same name (its size changed) is a new video:
  // measure it again and start from 0:00. Videos measured before sizes were kept are measured once more.
  const changed = new Set();
  for (const v of videos) {
    const u = usage[v.name];
    if (!u) continue;
    const replaced = u.fileSize !== undefined && v.size !== null && u.fileSize !== v.size;
    if (replaced) {
      log(`  ${v.name} is a different file than before (size changed): measuring it again, starting at 0:00`);
      u.usedUpTo = 0;
    }
    if (u.duration !== undefined && (u.measured !== 3 || replaced || (u.fileSize === undefined && v.size !== null))) {
      delete u.duration;
      delete u.exhausted;
      changed.add(v.name);
    }
  }
  let pick = chooseSource(videos, usage, needed);
  while (pick.needsMeasuring) {
    const v = videos.find((x) => x.name === pick.name);
    const vclip = await importPath(project, await editablePath(v));
    if (changed.has(v.name)) {
      // Premiere may still describe the old file that had this name
      try {
        await vclip.refreshMedia();
      } catch (err) {
        log(`  refreshing ${v.name} in Premiere: ${err.message || err}`);
      }
    }
    usage[v.name] = { ...(usage[v.name] || {}), ...(await measureVideo(project, vclip)), fileSize: v.size === null ? undefined : v.size };
    await saveUsage(usage);
    pick = chooseSource(videos, usage, needed);
  }
  for (const s of pick.skipped || []) {
    usage[s.name].exhausted = true; // too little left for this voiceover: move on for good
    log(`  ${s.name} has only ${formatTime(s.left)} left, moving to the next video`);
  }
  if (pick.skipped && pick.skipped.length) await saveUsage(usage);
  if (pick.error) throw new Error(pick.error);

  const v = videos.find((x) => x.name === pick.name);
  const vclip = await importPath(project, await editablePath(v));
  const info = usage[v.name];
  log(`  video: ${v.name} from ${formatTime(pick.start)} to ${formatTime(pick.start + needed)}`);
  transaction(project, "VidAuto: video in/out", () => [
    vclip.createSetInOutPointsAction(tickTimeAt(pick.start), tickTimeAt(pick.start + needed)),
  ]);
  await placeOnV1(project, seq, vclip);

  const vItems = (await seq.getVideoTrack(0)).getTrackItems(ppro.Constants.TrackItemType.CLIP, false);
  const vItem = need(vItems[0], "The video did not land on V1");
  log(`  V1: ${secondsOf(await vItem.getStartTime())}s to ${secondsOf(await vItem.getEndTime())}s`);

  await removeVideoSound(project, seq);

  const scale = fillScale(info.width, info.height);
  await setScale(project, vItem, scale);
  log(`  scaled to ${scale}% to fill the frame`);
  return { name: v.name, start: pick.start, end: pick.start + needed, remainingAfter: pick.remainingAfter };
}

// Video on V1, its own sound on A2 (the voiceover stays on A1). Adobe's sample passes a plain
// ProjectItem, and Premiere 26.0.2 rejected a ClipProjectItem, so try the forms it may accept.
async function placeOnV1(project, seq, vclip) {
  const editor = ppro.SequenceEditor.getEditor(seq);
  const asProjectItem = ppro.ProjectItem.cast(vclip);
  const zero = ppro.TickTime.TIME_ZERO;
  const ways = [
    ["overwrite (project item)", () => editor.createOverwriteItemAction(asProjectItem, zero, 0, 1)],
    ["overwrite (clip)", () => editor.createOverwriteItemAction(vclip, zero, 0, 1)],
    ["insert (project item)", () => editor.createInsertProjectItemAction(asProjectItem, zero, 0, 1, true)],
  ];
  for (const [name, make] of ways) {
    try {
      transaction(project, "VidAuto: add video", () => [make()]);
      const items = (await seq.getVideoTrack(0)).getTrackItems(ppro.Constants.TrackItemType.CLIP, false);
      log(`  ${name}: worked, V1 has ${items.length} clip(s)`);
      if (items.length) return;
    } catch (err) {
      log(`  ${name}: ${err.message || err}`);
    }
  }
  throw new Error("Could not put the video on V1 (see log)");
}

async function makeVideo(project, folderPath, voiceoverName, usage) {
  const vo = folderPath + "/" + voiceoverName;
  const title = await readTitle(folderPath); // check first, before any work
  log(`  title: ${title}`);
  state.clip = await importPath(project, vo);
  log(`  voiceover: ${voiceoverName}`);
  state.transcript = await getTranscript(state.clip);
  // Premiere may still be writing the transcript: wait until it has the phrase and stops growing.
  let words = flattenWords(state.transcript).length;
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 5000));
    const again = await getTranscript(state.clip, 30);
    const n = flattenWords(again).length;
    state.transcript = again;
    if (n === words && n > 0 && findCutPoint(again)) break;
    log(`  transcript still growing (${n} words)...`);
    words = n;
  }
  await dropTranscribeSequence(project);
  state.cut = need(findCutPoint(state.transcript), '"Am I the ahole" (any spelling) not found in the voiceover');
  log(`  cut at ${state.cut.seconds.toFixed(2)}s -> starts "${state.cut.after}..."`);

  await makeSequence(project, state.clip, state.cut, folderPath.split("/").pop());
  const seq = state.sequence;
  const needed = need(await audioItemInfo(seq), "The voiceover is missing from the sequence").end;
  log(`  voiceover length ${formatTime(needed)}`);

  const used = await addVideo(project, seq, needed, usage);
  // which source video this story used (the Upload step reads the gameplay creator's name from it)
  await writeTextFile(folderPath + "/source.txt", `${SOURCE_DIR}/${used.name}\n`);
  await project.setActiveSequence(seq);
  await project.openSequence(seq);

  await createCaptions();
  await fixCaptionWords();
  // the footage counts as used once the full video is being made
  usage[used.name] = { ...usage[used.name], usedUpTo: used.end };
  await saveUsage(usage);
  const done = await titleArrowAndClips(project, seq, folderPath, title, vo, needed);
  return { ...used, ...done };
}

async function dateFolders() {
  const folders = [];
  for (const e of await listFolder(CLIPS_DIR)) {
    if (e.isFolder) folders.push({ name: e.name, files: (await e.getEntries()).map((f) => f.name) });
  }
  return folders;
}

function setRunStatus(cls, text) {
  const status = document.getElementById("runStatus");
  status.className = "status" + (cls ? " " + cls : "");
  status.textContent = text;
}

// The Stop button: tells the helper's scripts (stories, uploads) and the video loop to stop at the next safe point
async function requestStop() {
  state.stopRequested = true;
  await writeTextFile(STOP_FILE, "stop\n");
  setRunStatus("", "stopping...");
  log("STOP requested: Get Stories and Upload stop right away; making a video stops at its next step (an export in progress can be cancelled in Premiere).");
}

async function clearStop() {
  state.stopRequested = false;
  try {
    const entry = await fs.getEntryWithUrl("file:" + STOP_FILE);
    await entry.delete();
  } catch (e) {
    // no stop file
  }
}

function checkStop() {
  if (state.stopRequested) throw new Error("Stopped by you");
}

// Mac notification with a sound (through the helper)
async function notify(ok, message) {
  try {
    await writeTextFile(NOTIFY_FILE, `${ok ? "Glass" : "Basso"}\n${message}\n`);
    await startHelper("notify");
  } catch (err) {
    log(`  (notification: ${err.message || err})`);
  }
}

// Stage 0: the helper runs Get Stories (this week's missing dates). Its progress is copied into this log.
async function getStories(count = 0) {
  await writeTextFile(STORIES_COUNT, `${count}\n`);
  let seen = ((await readTextFile(STORIES_LOG)) || "").length;
  const made = [];
  const copyNewLines = async () => {
    const text = (await readTextFile(STORIES_LOG)) || "";
    if (text.length < seen) seen = 0; // log was replaced
    const fresh = text.slice(seen).trim();
    seen = text.length;
    if (fresh) {
      fresh.split(/\n/).forEach((l) => {
        log("  " + l.replace(/^\S+\s+(AM|PM)?\s*/, ""));
        const m = l.match(/saved \S+ and title\.txt in (\S+)\s*$/);
        if (m) made.push(m[1]);
      });
      const lastStory = fresh.match(/Story for (\S+)/g);
      if (lastStory) setRunStatus("", `getting stories: ${lastStory.pop().replace("Story for ", "")}... keep hands off the mouse and Chrome`);
    }
  };
  log("--- Getting this week's stories (Chrome)");
  setRunStatus("", "getting stories... keep hands off the mouse and Chrome");
  await startHelper("stories");
  const t0 = Date.now();
  let helperLog = "";
  let stopAt = 0;
  while (Date.now() - t0 < 5 * 3600 * 1000) {
    await new Promise((r) => setTimeout(r, 5000));
    await copyNewLines();
    helperLog = (await readTextFile(HELPER_LOG)) || "";
    if (/RESULT|ERROR/.test(helperLog)) break;
    // after Stop, give Get Stories a minute to finish its step; don't wait for it longer than that
    if (state.stopRequested && !stopAt) stopAt = Date.now();
    if (stopAt && Date.now() - stopAt > 60000) {
      helperLog = "RESULT: Stopped by you";
      break;
    }
  }
  await copyNewLines();
  const result = (helperLog.match(/(RESULT|ERROR)[^\n]*/) || ["no result from the helper"])[0];
  log(`  stories: ${result}`);
  return { text: result.replace(/^RESULT:\s*/, ""), folders: made };
}

// Upload: the helper schedules the finished videos on each platform ticked under "Upload to" (one after the
// other). Its progress is copied into this log.
async function uploadVideos(testOne) {
  const platforms = [["youtube", "upYoutube"], ["facebook", "upFacebook"], ["tiktok", "upTiktok"]]
    .filter(([, box]) => document.getElementById(box).checked).map(([p]) => p);
  if (!platforms.length) {
    log("--- Upload: no platform ticked under \"Upload to\"");
    return "no platform ticked";
  }
  const results = [];
  for (const platform of platforms) {
    checkStop();
    results.push(`${platform}: ${await uploadTo(platform, testOne)}`);
  }
  return results.join("; ");
}

async function uploadTo(platform, testOne) {
  let seen = ((await readTextFile(UPLOADS_LOG)) || "").length;
  const copyNewLines = async () => {
    const text = (await readTextFile(UPLOADS_LOG)) || "";
    if (text.length < seen) seen = 0;
    const fresh = text.slice(seen).trim();
    seen = text.length;
    if (fresh) {
      wrote = true;
      fresh.split(/\n/).forEach((l) => log("  " + l.replace(/^\S+\s+(AM|PM)?\s*/, "")));
    }
  };
  let wrote = false;
  log(`--- Scheduling uploads on ${platform} (Chrome; hands off the mouse and keyboard)`);
  setRunStatus("", `scheduling uploads on ${platform}... hands off the mouse and keyboard`);
  // test: one video, filled in but not scheduled, so you can check it and click Schedule yourself
  await writeTextFile(UPLOADS_ARGS, testOne ? `${platform} 1 review\n` : `${platform} 0\n`);
  await startHelper("uploads");
  const t0 = Date.now();
  let helperLog = "";
  while (Date.now() - t0 < 10 * 3600 * 1000) {
    await new Promise((r) => setTimeout(r, 5000));
    await copyNewLines();
    helperLog = (await readTextFile(HELPER_LOG)) || "";
    if (/RESULT|ERROR/.test(helperLog)) break;
  }
  await copyNewLines();
  let result = (helperLog.match(/(RESULT|ERROR)[^\n]*/) || ["no result from the helper"])[0].replace(/^RESULT:\s*/, "");
  // the script wrote nothing at all: it stopped before its first line (a broken or half-copied script)
  if (!wrote && /^finished/.test(result)) result = "the upload script didn't start (nothing in its log). Update the scripts again; if it keeps happening, send this to Claude";
  log(`  uploads: ${result}`);
  return result;
}

// Voiceover lengths in seconds (through the helper's afinfo), keyed by path
async function voiceoverLengths(paths) {
  await writeTextFile(DURATIONS_IN, paths.join("\n") + "\n");
  await writeTextFile(DURATIONS_OUT, "\n");
  await startHelper("durations");
  const helperLog = await waitForHelper(60);
  const out = {};
  for (const line of ((await readTextFile(DURATIONS_OUT)) || "").split(/\n/)) {
    const [path, sec] = line.split("|");
    if (path && Number(sec) > 0) out[path] = Number(sec);
  }
  if (!Object.keys(out).length) log("  couldn't measure the voiceovers:\n" + helperLog);
  return out;
}

// Before making a batch: stop early if there isn't enough footage for all of it.
async function checkFootage(todo) {
  const paths = todo.map((f) => `${CLIPS_DIR}/${f.name}/${f.voiceover}`);
  const lengths = await voiceoverLengths(paths);
  if (Object.keys(lengths).length < paths.length) {
    log("  footage check skipped: not every voiceover could be measured");
    return;
  }
  // the part before "Am I the ahole" is cut off (usually 15-25 s); count 10 s of it to stay on the safe side
  const needs = paths.map((p) => Math.max(1, lengths[p] - 10));
  const total = needs.reduce((a, b) => a + b, 0);
  const check = footageCheck(await sourceVideos(), await loadUsage(), needs);
  if (check.ok === false) {
    throw new Error(`Not enough footage for ${todo.length} videos (about ${formatTime(total)} needed). ${check.error}`);
  }
  log(`  footage check: about ${formatTime(total)} needed for ${todo.length} video(s)` +
    (check.ok ? ", enough footage" : ` (${check.note})`));
}

// Stages 1-2 for every date folder with a voiceover and no full video. Returns { videos, clips, last } .
async function makeVideos(project, withFootageCheck, onlyFolders = null, limit = 0, batch = 0) {
  for (const [path, what] of [[CLIPS_DIR, "date folders"], [SOURCE_DIR, "source videos"], [EXPORT_PRESET, "export preset"]]) {
    if (!(await exists(path))) throw new Error(`Can't find the ${what}: ${path}`);
  }
  let todo = foldersToDo(await dateFolders());
  if (onlyFolders && onlyFolders.length) todo = todo.filter((f) => onlyFolders.includes(f.name));
  if (limit) todo = todo.slice(0, limit);
  if (!todo.length) {
    log("Nothing to do: every date folder with a voiceover already has its full video");
    return { videos: 0, clips: 0, last: null, remaining: 0 };
  }
  // a batch: make the first few now (a long Premiere session slows down), the rest in the next batch
  const split = splitBatch(todo, batch);
  todo = split.now;
  if (split.remaining) log(`Batch of ${todo.length}: ${split.remaining} more video(s) wait for the next batch`);
  log(`Videos to make: ${todo.map((f) => f.name).join(", ")}`);
  if (withFootageCheck) await checkFootage(todo);
  const usage = await loadUsage();
  let last = null;
  let clips = 0;
  for (const [i, f] of todo.entries()) {
    checkStop();
    log(`--- ${f.name} (${i + 1} of ${todo.length})`);
    setRunStatus("", `making video ${f.name} (${i + 1} of ${todo.length})... keep hands off the mouse`);
    last = await makeVideo(project, CLIPS_DIR + "/" + f.name, f.voiceover, usage);
    clips += last.parts;
    log(`  done: ${f.name}: ${last.fullName} and ${last.parts} clip(s). ${last.name} has ${formatTime(last.remainingAfter)} left`);
  }
  return { videos: todo.length, clips, last, remaining: split.remaining };
}

// The three buttons: everything, stories only, videos only
async function deleteFile(path) {
  try {
    const entry = await fs.getEntryWithUrl("file:" + path);
    await entry.delete();
  } catch (e) {
    // not there
  }
}

// Between batches: the helper saves the project, quits Premiere and opens the project again; the panel, loading in
// the new Premiere, finds RESUME_FILE and starts the next batch (resumeAfterRestart). This only returns when the
// restart didn't happen (this panel is gone when it did).
async function restartPremiere(project, batch, uploadAfter, runs) {
  const projectPath = typeof project.path === "string" ? project.path : "";
  if (!projectPath) {
    log("  can't restart Premiere by itself: its project's file location isn't available to the panel");
    return false;
  }
  const platforms = ["upYoutube", "upFacebook", "upTiktok"].filter((id) => document.getElementById(id).checked);
  await writeTextFile(RESTART_PROJECT_FILE, projectPath + "\n");
  await writeTextFile(RESUME_FILE, JSON.stringify({ at: Date.now(), batch, uploadAfter, platforms, runs: runs + 1, project: projectPath }));
  await writeTextFile(UPLOADS_ARGS, "restart 0\n");
  log("--- Restarting Premiere: it saves the project, quits and opens it again, then the next batch starts by itself");
  setRunStatus("", "restarting Premiere... hands off the mouse and keyboard");
  await startHelper("uploads");
  const text = await waitForHelper(240);
  // still here: the restart didn't happen
  await deleteFile(RESUME_FILE);
  log("  restart: " + ((text.match(/(RESULT|ERROR)[^\n]*/) || ["no answer from the helper"])[0].replace(/^RESULT:\s*/, "")));
  setRunStatus("fail", "Premiere wasn't restarted");
  return false;
}

// Loading in a freshly restarted Premiere: carry on with the next batch if the run before left a note
async function resumeAfterRestart() {
  let note = null;
  try {
    note = JSON.parse((await readTextFile(RESUME_FILE)) || "null");
  } catch (e) {
    note = null;
  }
  const decision = resumeDecision(note, Date.now());
  if (decision === "none") return;
  await deleteFile(RESUME_FILE); // used once, so it can never loop
  if (decision === "old") return log("(a note from an old Premiere restart was ignored)");
  if (decision === "too many") return log("Stopped carrying on after restarts: too many in a row. Click Make videos to continue.");
  log(`=== Premiere restarted: the next batch starts once the project is open`);
  setRunStatus("", "waiting for the project to open...");
  let project = null;
  const end = Date.now() + 5 * 60000;
  while (Date.now() < end && !project) {
    try {
      project = await ppro.Project.getActiveProject();
    } catch (e) {
      project = null;
    }
    if (!project) await new Promise((r) => setTimeout(r, 3000));
  }
  if (!project) {
    log("The project didn't open within 5 minutes, so the next batch wasn't started. Open it and click Make videos.");
    return setRunStatus("fail", "the project didn't open; click Make videos to continue");
  }
  await new Promise((r) => setTimeout(r, 20000)); // let Premiere settle
  for (const id of ["upYoutube", "upFacebook", "upTiktok"]) document.getElementById(id).checked = (note.platforms || []).includes(id);
  await runButton("videos", { runs: note.runs, uploadAfter: !!note.uploadAfter });
}

async function runButton(which, opts = {}) {
  const buttons = ["run", "runStories", "runVideos", "runUploads"].map((id) => document.getElementById(id));
  buttons.forEach((b) => b.setAttribute("disabled", ""));
  document.getElementById("stop").removeAttribute("disabled");
  await clearStop();
  const testOne = document.getElementById("testOne").checked;
  const names = { all: "Run (stories, then videos)", stories: "Get stories only", videos: "Make videos only", uploads: "Upload" };
  const uploadAfter = opts.uploadAfter !== undefined ? !!opts.uploadAfter
    : which === "uploads" || (which === "all" && document.getElementById("uploadAfter").checked);
  const batch = testOne ? 0 : Math.max(0, Math.floor(Number(document.getElementById("batchSize").value)) || 0);
  log(`=== ${names[which]}${which === "all" && uploadAfter ? " + upload" : ""}` +
    (testOne ? " - TEST: one only" : ""));
  let stories = "";
  try {
    let project = null;
    if (which === "all" || which === "videos") {
      project = await activeProject();
      log(`Project: ${project.name}`);
    }
    let fresh = [];
    if (which === "all" || which === "stories") {
      const got = await getStories(testOne ? 1 : 0);
      stories = got.text;
      fresh = got.folders; // in a test Run, make the video for the story just made (if there is one)
    }
    if (which === "all" && testOne) {
      log(fresh.length ? `  test: making the video for ${fresh[0]}` : "  test: no new story was made; making the oldest waiting video instead");
    }
    let made = { videos: 0, clips: 0, last: null };
    checkStop();
    if (which === "all" || which === "videos") made = await makeVideos(project, true, which === "all" && testOne ? fresh : null, testOne ? 1 : 0, batch);
    const more = made.remaining || 0;
    let uploads = "";
    if (uploadAfter && more) {
      log("  (uploads wait until the last batch)");
    } else if (uploadAfter) {
      checkStop();
      uploads = await uploadVideos(testOne);
    }
    const parts = [];
    if (which === "all" || which === "stories") parts.push(`Stories: ${stories}`);
    if (which === "all" || which === "videos") parts.push(`${made.videos} full video(s), ${made.clips} clip(s)` +
      (made.last ? `. ${made.last.name} has ${formatTime(made.last.remainingAfter)} of footage left.` : "."));
    if (uploadAfter && !more) parts.push(`Uploads: ${uploads}`);
    if (more) parts.push(`${more} more video(s) wait for the next batch.`);
    const summary = (more ? "Batch done. " : "Done. ") + parts.join(" ");
    setRunStatus("ok", summary);
    log(summary);
    await showSourceStatus();
    if (more && made.videos > 0 && document.getElementById("restartBetween").checked) {
      await restartPremiere(project, batch, uploadAfter, opts.runs || 0); // only comes back if the restart didn't happen
    }
    await notify(true, more ? summary + " Quit and reopen Premiere, then click Make videos again for the rest." : summary);
  } catch (err) {
    const msg = "STOPPED: " + (err.message || err);
    setRunStatus("fail", msg);
    log(msg);
    if (err.stack) log(err.stack);
    await notify(false, (stories ? `Stories: ${stories} ` : "") + msg);
  } finally {
    buttons.forEach((b) => b.removeAttribute("disabled"));
    document.getElementById("stop").setAttribute("disabled", "");
    await clearStop();
  }
}

// Shows the current source video and lets you set where it's used up to (e.g. 00;07;45;01).
async function showSourceStatus() {
  const el = document.getElementById("sourceStatus");
  try {
    const videos = (await sourceVideos()).sort((a, b) => a.created - b.created || a.name.localeCompare(b.name));
    const usage = await loadUsage();
    let current = videos.find((v) => !(usage[v.name] || {}).exhausted);
    if (!current && videos.length) {
      // everything is marked used up: still show the newest so its start can be reset
      current = videos[videos.length - 1];
      el.textContent = `Source video: ${current.name} is marked used up. Set a start below to reuse it, or add a new video.`;
      state.currentSource = current.name;
      return;
    }
    if (!current) {
      el.textContent = "No usable source video. Download one into Source Video.";
      return;
    }
    const u = usage[current.name] || {};
    const left = u.duration !== undefined ? ` (${formatTime(u.duration - (u.usedUpTo || 0))} left)` : "";
    const credit = ((await readTextFile(creditFile(current.name))) || "").trim();
    el.textContent = `Source video: ${current.name}, used up to ${formatTime(u.usedUpTo || 0)}${left}. ` +
      `Gameplay credit: ${credit || "not set (read from the video's info if it has one)"}`;
    state.currentSource = current.name;
  } catch (err) {
    el.textContent = `Source video: can't read ${SOURCE_DIR} (${err.message || err})`;
  }
}

// The gameplay creator's name for a source video, used in upload descriptions
function creditFile(videoName) {
  return `${SOURCE_DIR}/${videoName.replace(/\.[^.]+$/, "")}.credit.txt`;
}

async function setCredit() {
  const name = document.getElementById("creditBox").value.trim();
  if (!state.currentSource) {
    log(`Couldn't set the credit: no source video found in ${SOURCE_DIR}`);
    return;
  }
  if (!name) {
    log("Type the gameplay creator's name first (e.g. Orbital)");
    return;
  }
  await writeTextFile(creditFile(state.currentSource), name + "\n");
  log(`${state.currentSource}: gameplay credit set to "${name}"`);
  await showSourceStatus();
}

// "Already uploaded": record videos you posted yourself, so Upload never posts them again
async function markUploaded() {
  const text = document.getElementById("uploadedBox").value.trim();
  const platforms = ["youtube", "tiktok", "facebook"].filter((p) => document.getElementById("mark-" + p).checked);
  if (!text) return log('Type the date folders you uploaded yourself, e.g. "10-06-26, 10-07-26" or "10-06-26 to 10-09-26"');
  if (!platforms.length) return log("Tick at least one platform (YouTube, TikTok, Facebook)");
  const names = (await listFolder(CLIPS_DIR)).filter((e) => e.isFolder).map((e) => e.name);
  const folders = foldersInText(text, names);
  if (folders === null) return log(`Couldn't read "${text}". Type dates like 10-06-26, separated by commas, or a range like 10-06-26 to 10-09-26.`);
  if (!folders.length) return log(`No date folders match "${text}"`);
  let record = { uploads: [] };
  try {
    record = JSON.parse((await readTextFile(UPLOADS_FILE)) || '{"uploads":[]}');
  } catch (e) {
    return log(`Couldn't read ${UPLOADS_FILE} (${e.message}); nothing changed`);
  }
  const have = new Set(record.uploads.map((u) => u.key));
  let added = 0;
  for (const f of folders) {
    const files = (await (await fs.getEntryWithUrl("file:" + CLIPS_DIR + "/" + f)).getEntries()).map((e) => e.name);
    for (const file of files.filter((n) => /^AITA - .+ \((Full Video|Part \d+)\)\.mp4$/i.test(n))) {
      for (const p of platforms) {
        const key = `${p}|${f}|${file}`;
        if (have.has(key)) continue;
        record.uploads.push({ key, at: new Date().toISOString(), note: "marked as already uploaded (panel)" });
        have.add(key);
        added++;
      }
    }
  }
  await writeTextFile(UPLOADS_FILE, JSON.stringify(record, null, 2));
  log(`Marked ${added} video(s) as already uploaded on ${platforms.join(", ")}: ${folders.join(", ")}. Upload will skip them.`);
  document.getElementById("uploadedBox").value = "";
}

async function setUsedUpTo() {
  const tc = document.getElementById("usedUpTo").value;
  const seconds = timecodeToSeconds(tc);
  if (!state.currentSource) {
    log(`Couldn't set the start: no source video found in ${SOURCE_DIR}`);
    return;
  }
  if (seconds === null) {
    log(`Couldn't read "${tc}" as a timecode. Type it like 1:54:18 (hours:minutes:seconds) or 01;54;18;00`);
    return;
  }
  const usage = await loadUsage();
  usage[state.currentSource] = { ...(usage[state.currentSource] || {}), usedUpTo: seconds };
  delete usage[state.currentSource].exhausted; // setting a start means "use this video again from here"
  await saveUsage(usage);
  log(`${state.currentSource}: next video starts at ${tc} (${formatTime(seconds)})`);
  await showSourceStatus();
}

// ------------------------------------------------------------------ wiring

const STEPS = [
  ["Check setup", checkSetup],
  ["Import voiceover", importVoiceover],
  ["Transcribe", transcribe],
  ["Find cut point", findCut],
  ["Build sequence", buildSequence],
  ["Create captions", createCaptions],
  ["Fix A-Hole in captions", fixCaptionWords],
  ["Test export", testExport],
  ["Title, arrow & clips", testTitleAndClips],
];

STEPS.forEach(([name, fn], n) => {
  document.getElementById("b" + n).addEventListener("click", () => step(n, name, fn));
});

// The batch settings are kept for when Premiere restarts
function loadSetting(key) {
  try {
    return localStorage.getItem("vidauto." + key);
  } catch (e) {
    return null;
  }
}
function saveSetting(key, value) {
  try {
    localStorage.setItem("vidauto." + key, String(value));
  } catch (e) {
    // can't be kept; it just starts blank next time
  }
}
const batchBox = document.getElementById("batchSize");
const restartBox = document.getElementById("restartBetween");
batchBox.value = loadSetting("batch") || "";
restartBox.checked = loadSetting("restart") === "1";
batchBox.addEventListener("input", () => saveSetting("batch", batchBox.value));
restartBox.addEventListener("change", () => saveSetting("restart", restartBox.checked ? "1" : "0"));

document.getElementById("run").addEventListener("click", () => runButton("all"));
document.getElementById("runStories").addEventListener("click", () => runButton("stories"));
document.getElementById("runVideos").addEventListener("click", () => runButton("videos"));
document.getElementById("runUploads").addEventListener("click", () => runButton("uploads"));
document.getElementById("stop").addEventListener("click", requestStop);
document.getElementById("setUsed").addEventListener("click", setUsedUpTo);
document.getElementById("setCredit").addEventListener("click", setCredit);
document.getElementById("markUploaded").addEventListener("click", markUploaded);
showSourceStatus();
resumeAfterRestart();

document.getElementById("copy").addEventListener("click", async () => {
  await navigator.clipboard.setContent({ "text/plain": document.getElementById("log").textContent });
  log("(log copied to clipboard)");
});
