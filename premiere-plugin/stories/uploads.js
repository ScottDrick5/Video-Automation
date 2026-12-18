// VidAuto Upload: schedules the finished videos on YouTube, Facebook and TikTok.
// Runs on the Mac (JavaScript for Automation). It drives YouTube Studio in your signed-in Chrome; to pick the
// video file it clicks the site's "Select files" button and types the file's location into the Mac's file window,
// so Chrome must stay in front and the mouse and keyboard must be left alone while it runs.
// Run with: osascript -l JavaScript uploads.js <platform> <how many, 0 = all> <folder this file is in>

ObjC.import("Foundation");
ObjC.import("CoreGraphics");
ObjC.import("AppKit"); // the clipboard
const app = Application.currentApplication();
app.includeStandardAdditions = true;

const AITA_DIR = "/Users/drick/Documents/AITA";
const CLIPS_DIR = AITA_DIR + "/New Video Clips";
const SOURCE_DIR = AITA_DIR + "/Source Video";
const UPLOADS_FILE = AITA_DIR + "/vidauto-uploads.json"; // what has been scheduled, so nothing is posted twice
const LOG_FILE = AITA_DIR + "/vidauto-uploads-log.txt";
const YT_CHANNEL = "UCI3S3qXsupSQFBb4Qe2szpg";
const FB_ASSET = "214107491779719"; // your Facebook page in Meta Business Suite
const FB_TAGS = ["aita", "storytime", "redditstoryteller", "RelationshipDrama", "reddit"]; // the reel's Tags box
const FB_PLAYLIST = "Full Videos";
const LIMITS_FILE = AITA_DIR + "/vidauto-upload-limits.json"; // optional, e.g. { "facebook": 15 }: most uploads per day
const DEFAULT_DAILY_LIMIT = {}; // no daily limit by default; vidauto-upload-limits.json can set one per site

class AfterFilePicked extends Error {} // failed after the file was chosen: that upload already counts
class UploadLimit extends Error {} // YouTube says the daily upload limit is reached
class StopRequested extends Error {} // the panel's Stop button
const STOP_FILE = "/Users/Shared/VidAuto/stop.txt";
let stopHold = 0; // above 0 while the final Schedule click is being confirmed: Stop waits until that's done
function checkStop() {
  if (!stopHold && exists(STOP_FILE)) throw new StopRequested("Stopped by you");
}
// Every wait in this script: checks the panel's Stop button four times a second, so Stop works right away
function nap(seconds) {
  const end = Date.now() + seconds * 1000;
  for (;;) {
    checkStop();
    const left = end - Date.now();
    if (left <= 0) return;
    $.NSThread.sleepForTimeInterval(Math.min(0.25, left / 1000));
  }
}
// Run fn without stopping in the middle (the last click and its confirmation)
function noStop(fn) {
  stopHold++;
  try {
    return fn();
  } finally {
    stopHold--;
  }
}
const LIMIT_TEXT = /daily upload limit|upload limit (reached|exceeded)|reached (your|the) (daily )?(upload )?limit|can.t upload more videos/i;
const DEFAULT_PAUSE_MINUTES = 1; // short wait between folders

let U = null; // upload-rules.js
const chrome = Application("Google Chrome");
const keys = Application("System Events");

// ------------------------------------------------------------------ small helpers

function readText(path) {
  const s = $.NSString.stringWithContentsOfFileEncodingError(path, $.NSUTF8StringEncoding, null);
  return s.isNil() ? null : ObjC.unwrap(s);
}

function writeText(path, text) {
  $.NSString.alloc.initWithUTF8String(text).writeToFileAtomicallyEncodingError(path, true, $.NSUTF8StringEncoding, null);
}

function exists(path) {
  return $.NSFileManager.defaultManager.fileExistsAtPath(path);
}

function listDir(path) {
  return ObjC.deepUnwrap($.NSFileManager.defaultManager.contentsOfDirectoryAtPathError(path, null)) || [];
}

function q(s) {
  return "'" + String(s).replace(/'/g, "'\\''") + "'";
}

function sh(cmd) {
  return app.doShellScript(cmd);
}

function log(msg) {
  const line = `${new Date().toLocaleTimeString()}  ${msg}`;
  console.log(line);
  try {
    sh(`echo ${q(line)} >> ${q(LOG_FILE)}`);
  } catch (e) {
    // the log file is only a copy
  }
}

// ------------------------------------------------------------------ Chrome

function findTab(id) {
  for (const w of chrome.windows()) {
    const tabs = w.tabs();
    for (let i = 0; i < tabs.length; i++) {
      if (tabs[i].id() === id) return { w, t: tabs[i], index: i + 1 };
    }
  }
  throw new Error("The Chrome tab was closed");
}

function waitLoaded(id, seconds = 60) {
  const end = Date.now() + seconds * 1000;
  nap(1);
  while (Date.now() < end && findTab(id).t.loading()) nap(0.5);
  nap(1);
}

function openTab(url) {
  if (!chrome.windows().length) chrome.Window().make();
  const w = chrome.windows[0];
  w.tabs.push(chrome.Tab({ url }));
  const t = w.tabs[w.tabs.length - 1];
  const id = t.id();
  w.activeTabIndex = w.tabs.length;
  waitLoaded(id);
  return id;
}

function front(id) {
  const { w, index } = findTab(id);
  w.activeTabIndex = index;
  w.index = 1;
  chrome.activate();
  nap(0.6);
}

// Stop the page from asking "Leave site? Changes you made may not be saved" when its tab is closed or moved to
// another page. Only used once the work in that tab is done (uploads finished, draft scheduled), or when you
// pressed Stop. A listener that catches the "leaving" event first and stops it before the site's own ones run.
const NO_LEAVE_PROMPT_JS = `(function () {
  if (!window.__vaNoLeave) {
    window.__vaNoLeave = true;
    window.addEventListener("beforeunload", (e) => { e.stopImmediatePropagation(); }, true);
    // and if the site's own code still gets to run, its request for the box is ignored
    try {
      BeforeUnloadEvent.prototype.preventDefault = function () {};
      Object.defineProperty(BeforeUnloadEvent.prototype, "returnValue", { configurable: true, get() { return ""; }, set() {} });
    } catch (e) {
      // older browser
    }
  }
  window.onbeforeunload = null;
  return "ok";
})()`;
function noLeavePrompt(id) {
  try {
    js(id, NO_LEAVE_PROMPT_JS);
  } catch (e) {
    // the tab is gone
  }
}

function closeTab(id) {
  try {
    noLeavePrompt(id);
    findTab(id).t.close();
  } catch (e) {
    // already closed
  }
}

function js(id, code) {
  const r = findTab(id).t.execute({ javascript: code });
  return r === undefined || r === null ? "" : String(r);
}

// Page code for finding things, also inside the "shadow" parts YouTube Studio is built from
const FIND_JS = `
  function everything(root) {
    const out = [];
    const walk = (r) => { for (const e of r.querySelectorAll("*")) { out.push(e); if (e.shadowRoot) walk(e.shadowRoot); } };
    walk(root);
    return out;
  }
  function visible(e) { const b = e.getBoundingClientRect(); return b.width > 0 && b.height > 0; }
  function inDialog(e) {
    for (let n = e; n; ) {
      if (n.tagName === "YTCP-UPLOADS-DIALOG") return true;
      n = n.parentNode && n.parentNode.host ? n.parentNode.host : n.parentNode;
    }
    return false;
  }
  function deep(selector) {
    const roots = [document, ...everything(document).filter((e) => e.shadowRoot).map((e) => e.shadowRoot)];
    let first = null;
    for (const r of roots) for (const e of r.querySelectorAll(selector)) {
      if (!visible(e)) continue;
      if (inDialog(e)) return e; // a draft opens as a page with the upload window on top: use the window's own boxes
      if (!first) first = e;
    }
    return first;
  }
  function byText(text) {
    const want = text.toLowerCase();
    return everything(document).find((e) => visible(e) && e.children.length === 0 && (e.textContent || "").trim().toLowerCase() === want) || null;
  }
  function find(sel) { return sel.startsWith("text:") ? byText(sel.slice(5)) : deep(sel); }`;

// Is something on the page? (first selector that matches; "text:Label" finds by its words)
function has(id, selectors) {
  return js(id, `(function () { ${FIND_JS}
    for (const s of ${JSON.stringify(selectors)}) if (find(s)) return s;
    return "";
  })()`);
}

function waitFor(id, selectors, seconds, what) {
  const end = Date.now() + seconds * 1000;
  while (Date.now() < end) {
    const s = has(id, selectors);
    if (s) return s;
    nap(1);
  }
  throw new Error(`${what} didn't appear${dump(id)}`);
}

// JavaScript click (for buttons that don't need a real mouse)
function jsClick(id, selectors, what) {
  const r = js(id, `(function () { ${FIND_JS}
    for (const s of ${JSON.stringify(selectors)}) {
      const e = find(s);
      if (e) { (e.closest("button, [role=button], tp-yt-paper-radio-button, ytcp-button") || e).click(); return "clicked"; }
    }
    return "";
  })()`);
  if (r !== "clicked") throw new Error(`Couldn't find ${what}${dump(id)}`);
}

// A real mouse click (file pickers only open for real clicks): the element's spot on the screen
function realClick(id, selectors, what) {
  front(id);
  const r = js(id, `(function () { ${FIND_JS}
    for (const s of ${JSON.stringify(selectors)}) {
      const e = find(s);
      if (!e) continue;
      e.scrollIntoView({ block: "center" });
      const b = e.getBoundingClientRect();
      const x = window.screenX + (window.outerWidth - window.innerWidth) / 2 + b.left + b.width / 2;
      const y = window.screenY + (window.outerHeight - window.innerHeight) + b.top + b.height / 2;
      return JSON.stringify({ x, y });
    }
    return "";
  })()`);
  if (!r) throw new Error(`Couldn't find ${what}${dump(id)}`);
  const { x, y } = JSON.parse(r);
  const pt = $.CGPointMake(x, y);
  const post = (type) => $.CGEventPost(0, $.CGEventCreateMouseEvent(null, type, pt, 0));
  post(5); // move
  nap(0.4);
  post(1); // down
  nap(0.1);
  post(2); // up
}

// Put the cursor in a box on the page and type into it with the real keyboard (replacing what's there)
function typeInto(id, selectors, text, what, pressReturn) {
  front(id);
  const r = js(id, `(function () { ${FIND_JS}
    for (const s of ${JSON.stringify(selectors)}) {
      const e = find(s);
      if (e) { e.scrollIntoView({ block: "center" }); e.focus(); return "ok"; }
    }
    return "";
  })()`);
  if (r !== "ok") throw new Error(`Couldn't find ${what}${dump(id)}`);
  nap(0.3);
  keys.keystroke("a", { using: "command down" });
  nap(0.2);
  keys.keystroke(text);
  nap(0.4);
  if (pressReturn) keys.keyCode(36);
  nap(0.6);
}

// Set a text box's contents without the keyboard (for long text with line breaks)
function setText(id, selectors, text, what) {
  const r = js(id, `(function (text) { ${FIND_JS}
    for (const s of ${JSON.stringify(selectors)}) {
      const e = find(s);
      if (!e) continue;
      e.focus();
      document.execCommand("selectAll", false, null);
      document.execCommand("insertText", false, text);
      return (e.innerText || e.value || "").trim().slice(0, 200);
    }
    return "\\u0000";
  })(${JSON.stringify(text)})`);
  if (r === "\u0000") throw new Error(`Couldn't find ${what}${dump(id)}`);
  return r;
}

// What the page shows, for the log when something can't be found (so it can be fixed)
function dump(id) {
  try {
    return "\n    page shows: " + js(id, `(function () { ${FIND_JS}
      return everything(document).filter((e) => visible(e) && /^(BUTTON|YTCP-BUTTON|TP-YT-PAPER-RADIO-BUTTON|INPUT|A)$/.test(e.tagName) || (e.id && visible(e) && /button|input|textbox|radio/i.test(e.id)))
        .slice(0, 150).map((e) => (e.id ? "#" + e.id : e.tagName.toLowerCase()) + (e.textContent ? " '" + e.textContent.trim().replace(/\\s+/g, " ").slice(0, 30) + "'" : "")).join(" | ");
    })()`);
  } catch (e) {
    return "";
  }
}

// The Mac's "choose a file" window: go to the file's exact location and open it
function pickFile(path) {
  nap(2);
  keys.keystroke("g", { using: ["command down", "shift down"] });
  nap(1.2);
  keys.keystroke(path);
  nap(1);
  keys.keyCode(36); // Return: go to the file
  nap(1.5);
  keys.keyCode(36); // Return: open it
  nap(2);
}

// ------------------------------------------------------------------ YouTube

// On YouTube's details window for one video (new upload or draft): title, credit, "not made for kids", then the
// schedule. review = true stops before the final "Schedule" click and returns true (leave the tab open).
// YouTube's "Next" button: by its id, or by its visible label if the id changes
const NEXT_BUTTON = ["#next-button", "ytcp-button#next-button", "text:Next"];

function fillAndSchedule(id, item, review, limitShown) {
    // a draft opens as YouTube's editor page (with "Review and publish"); an upload opens as a window (with "Next").
    // Wait for either to show up
    const windowEnd = Date.now() + 45000;
    while (Date.now() < windowEnd && !has(id, NEXT_BUTTON) && !has(id, ["#review-and-publish"])) {
      if (limitShown()) throw new UploadLimit("YouTube says the daily upload limit is reached");
      nap(1);
    }
    nap(2);
    log(`  uploading; title: ${setText(id, ["#title-textarea #textbox", "#title-textarea [contenteditable]"], item.title, "the title box")}`);
    // keep your saved default description; change only the credit's name
    const descBox = ["#description-textarea #textbox", "#description-textarea [contenteditable]"];
    const current = js(id, `(function () { ${FIND_JS}
      for (const s of ${JSON.stringify(descBox)}) { const e = find(s); if (e) return e.innerText; }
      return "";
    })()`);
    const wanted = U.withCredit(current, item.credit, item.description);
    if (wanted.trim() !== current.trim()) setText(id, descBox, wanted, "the description box");
    log(`  description: ${wanted.split("\n")[0]}${current.trim() ? "" : " (your default description was empty, so the full one was filled in)"}`);
    try {
      jsClick(id, ['tp-yt-paper-radio-button[name="VIDEO_MADE_FOR_KIDS_NOT_MFK"]'], '"No, it\'s not made for kids"');
    } catch (e) {
      log("  (couldn't tick \"not made for kids\"; leaving your default)");
    }
    // Details -> Video elements -> Checks -> Visibility
    // the editor page: "Review and publish" opens the upload window (Details step), which has "Next"
    if (!has(id, NEXT_BUTTON) && has(id, ["#review-and-publish"])) {
      log('  pressing "Review and publish" to open the upload window');
      jsClick(id, ["#review-and-publish"], 'the "Review and publish" button');
      waitFor(id, NEXT_BUTTON, 45, 'The "Next" button (after "Review and publish")');
      nap(2);
    }
    for (let i = 0; i < 3; i++) {
      try {
        jsClick(id, NEXT_BUTTON, 'the "Next" button');
      } catch (e) {
        // YouTube hides "Next" when it refuses the upload. Only call it the daily limit when the page says so; a
        // missing button can also be a page that hasn't finished loading or a window that changed
        if (limitShown()) throw new UploadLimit("YouTube says the daily upload limit is reached");
        if (!has(id, NEXT_BUTTON)) {
          throw new Error(`The "Next" button isn't on the page (YouTube didn't say the daily limit is reached, so this is not treated as the limit)${dump(id)}`);
        }
        throw e;
      }
      nap(2);
    }
    waitFor(id, ["#second-container-expand-button", 'tp-yt-paper-radio-button[name="SCHEDULE"]', "text:Schedule"], 30, "The visibility page");
    jsClick(id, ["#second-container-expand-button", 'tp-yt-paper-radio-button[name="SCHEDULE"]', "text:Schedule"], 'the "Schedule" option');
    nap(1.5);
    const day = U.studioDate(item.when);
    const time = U.studioTime(item.when);
    // set the date and time, then read them back; try up to 3 times. If they still don't match, nothing is scheduled.
    let shown = "";
    let okWhen = false;
    for (let attempt = 1; attempt <= 3 && !okWhen; attempt++) {
      jsClick(id, ["#datepicker-trigger", "ytcp-date-picker #datepicker-trigger", "ytcp-text-dropdown-trigger#datepicker-trigger"], "the schedule date");
      nap(1);
      typeInto(id, ["ytcp-date-picker tp-yt-paper-input input", "#date-picker input", "tp-yt-paper-dialog tp-yt-paper-input input"], day, "the date box", true);
      nap(0.5);
      typeInto(id, ["#time-of-day-container input", "#time-of-day-trigger input", "ytcp-form-input-container#time-of-day-container input"], time, "the time box", true);
      nap(1);
      const w = JSON.parse(js(id, `(function () { ${FIND_JS}
        const d = deep("#datepicker-trigger"); const t = deep("#time-of-day-container input");
        return JSON.stringify({ date: ((d && d.innerText) || "").replace(/\\s+/g, " ").trim(), time: ((t && t.value) || "").trim() });
      })()`) || "{}");
      shown = `${w.date || "?"} ${w.time || "?"}`;
      okWhen = sameDay(w.date, item.when) && sameClock(w.time, item.when);
      if (!okWhen && attempt < 3) log(`  the schedule shows ${shown} instead of ${day} ${time}; setting it again...`);
    }
    log(`  schedule set to ${shown.replace(/\s+/g, " ")} (wanted ${day} ${time})`);
    if (!okWhen) {
      throw new Error(`The schedule shows ${shown} instead of ${day} ${time}, so "${item.title}" was NOT scheduled (it stays a private draft). ` +
        "Set its date and time in YouTube Studio and schedule it by hand, or run Upload again");
    }

    // wait for the upload itself to finish before scheduling
    const end = Date.now() + 45 * 60000;
    let status = "";
    while (Date.now() < end) {
      status = js(id, `(function () { ${FIND_JS}
        const p = deep("ytcp-video-upload-progress") || deep(".progress-label");
        return p ? p.innerText.replace(/\\s+/g, " ").trim() : "";
      })()`);
      if (status && !/uploading/i.test(status)) break;
      if (!status && Date.now() > end - 45 * 60000 + 15000) break; // no progress shown (e.g. a finished draft)
      nap(5);
    }
    log(`  upload status: ${status || "(not shown)"}`);
    if (review) {
      log("  TEST: everything is filled in. Check the title, description, date and time in the open YouTube tab,");
      log('  then click "Schedule" yourself (or fix anything first).');
      return true;
    }
    noStop(() => {
      jsClick(id, ["#done-button"], 'the "Schedule" button');
      // If YouTube is still checking the video it shows "We're still checking your content" with "Got it": the
      // video isn't scheduled until that's pressed. Done when YouTube says it's scheduled or the window closes.
      const detailsOpen = () => has(id, ["#title-textarea #textbox", "#title-textarea [contenteditable]", "#done-button"]);
      const until = Date.now() + 90000;
      let confirmed = false;
      let pressedGotIt = false;
      while (Date.now() < until) {
        nap(2);
        const page = js(id, "document.body.innerText.slice(0, 8000)");
        if (/still checking your content/i.test(page) && has(id, ["text:Got it"])) {
          jsClick(id, ["text:Got it"], 'the "Got it" button');
          if (!pressedGotIt) log('  YouTube is still checking the video; pressed "Got it" (the schedule stays)');
          // if the details window is still there a moment later (not scheduled yet), press Schedule once more
          if (!pressedGotIt) {
            nap(4);
            const now = js(id, "document.body.innerText.slice(0, 8000)");
            if (!/video scheduled|scheduled for|video published|video saved/i.test(now) && !/still checking your content/i.test(now) &&
                has(id, ["#done-button"])) {
              jsClick(id, ["#done-button"], 'the "Schedule" button');
            }
          }
          pressedGotIt = true;
          continue;
        }
        if (/video scheduled|scheduled for|video published|video saved/i.test(page) || !detailsOpen()) {
          confirmed = true;
          break;
        }
      }
      if (!confirmed) {
        throw new Error(`Pressed Schedule for "${item.title}", but YouTube didn't confirm it. Check it in YouTube Studio ` +
          "(if it's still a draft, the next run finishes it)");
      }
      // close YouTube's "Video scheduled" window if it shows
      try {
        jsClick(id, ["ytcp-button#close-button", "#close-button", 'ytcp-button[aria-label="Close"]'], "the close button");
      } catch (e) {
        // already closed
      }
      log(`  scheduled on YouTube for ${day} ${time}`);
      nap(2);
    });
  return false;
}

// One video on its own (used for the test). review = true: fill in everything, then stop before the final "Schedule" click and leave the tab open
// for you to check and click it yourself.
function youtube(item, review) {
  const path = `${CLIPS_DIR}/${item.folder}/${item.file}`;
  const id = openTab(`https://studio.youtube.com/channel/${YT_CHANNEL}/videos/upload?d=ud`);
  let picked = false;
  let keepOpen = false;
  try {
    const limitShown = () => LIMIT_TEXT.test(js(id, "document.body.innerText"));
    waitFor(id, ["#select-files-button", "text:Select files"], 60, 'YouTube Studio\'s "Select files" button');
    if (limitShown()) throw new UploadLimit("YouTube says the daily upload limit is reached");
    realClick(id, ["#select-files-button", "text:Select files"], 'the "Select files" button');
    pickFile(path);
    picked = true;
    // wait for the details page, watching for YouTube's upload-limit message
    const until = Date.now() + 90000;
    while (!has(id, ["#title-textarea #textbox", "#title-textarea [contenteditable]"])) {
      if (limitShown()) throw new UploadLimit("YouTube says the daily upload limit is reached");
      if (Date.now() > until) throw new Error(`The video details page didn't appear${dump(id)}`);
      nap(1);
    }
    if (fillAndSchedule(id, item, review, limitShown)) keepOpen = true;
  } catch (e) {
    if (e instanceof UploadLimit) {
      // YouTube refused it. If it got as far as the details page, a stopped draft may be left in YouTube Studio.
      if (picked) log("  (if YouTube Studio shows this video as a stopped draft, delete that draft; it will be uploaded again next run)");
      throw e;
    }
    if (picked) {
      // the video is already on YouTube (counts toward the daily limit): leave it open to finish by hand
      keepOpen = true;
      throw new AfterFilePicked(`${e.message}\n    The video is already uploading in the open YouTube tab: finish its details and schedule it by hand there.`);
    }
    throw e;
  } finally {
    if (!keepOpen) closeTab(id);
  }
}

// The Mac's "choose files" window: go to one file by its full location (that's reliable: it opens its folder
// with the file selected), then select every file in that folder and open them.
function pickAllIn(folder, firstFile) {
  nap(2);
  keys.keystroke("g", { using: ["command down", "shift down"] });
  nap(1.2);
  keys.keystroke(`${folder}/${firstFile}`);
  nap(1.2);
  keys.keyCode(36); // Return: go to the file (its folder opens with the file selected)
  nap(2);
  keys.keystroke("a", { using: "command down" }); // select all the files in that folder
  nap(1);
  keys.keyCode(36); // Return: open them
  nap(3);
}

// YouTube Studio's Content list (your uploads, newest first), where each draft has an "Edit draft" button
const YT_CONTENT = `https://studio.youtube.com/channel/${YT_CHANNEL}/videos/upload`;
// Page code: the Content list's row for a title, preferring a draft (one with "Edit draft") over a video with the
// same title that's already scheduled or published. Compared on letters and numbers only: YouTube names a new draft
// after its file but drops some punctuation ("AITA - My Sister's ..." shows as "AITA My Sister's ...").
const ROW_JS = `
  function editDraftButton(r) { return everything(r).find((e) => e.children.length === 0 && /^edit draft$/i.test((e.textContent || "").trim())) || null; }
  function squash(t) { return String(t || "").toLowerCase().replace(/[^a-z0-9]/g, ""); }
  function rowFor(title) {
    const want = squash(title);
    const rows = everything(document).filter((e) => e.tagName === "YTCP-VIDEO-ROW" && visible(e) && squash(e.innerText).includes(want));
    return rows.find((r) => editDraftButton(r)) || rows[0] || null;
  }`;

// Drafts already in YouTube Studio with these titles: { title: "ok" | "broken: <what YouTube says>" }.
// A draft whose upload was cancelled or refused can't be finished ("broken").
function draftsShown(id, titles) {
  return JSON.parse(js(id, `(function (titles) { ${FIND_JS} ${ROW_JS}
    const out = {};
    for (const t of titles) {
      const r = rowFor(t);
      if (!r) continue;
      const text = (r.innerText || "").replace(/\\s+/g, " ");
      const isDraft = !!editDraftButton(r) || /\\bdraft\\b/i.test(text);
      if (!isDraft) continue;
      const bad = text.match(/(upload (was )?(canceled|cancelled|failed|abandoned)|processing abandoned|daily upload limit|error[^.]*)/i);
      out[t] = bad ? "broken: " + bad[0] : "ok";
    }
    return JSON.stringify(out);
  })(${JSON.stringify(titles)})`) || "{}");
}

// The Content list's tabs: "Videos" and "Shorts" (the parts are vertical and short, so YouTube lists them under
// Shorts), each either filtered to drafts only (new drafts sometimes don't show in the plain list) or plain
const YT_SHORTS = `https://studio.youtube.com/channel/${YT_CHANNEL}/videos/short`;
const DRAFTS_ONLY = "?filter=" + encodeURIComponent(JSON.stringify([{ name: "VISIBILITY", value: ["DRAFT"] }]));
const isShort = (item) => /\(part \d+\)/i.test(item.title || item);
// the lists to look in for a video, most likely first
function contentLists(item) {
  const tabs = isShort(item) ? [YT_SHORTS, YT_CONTENT] : [YT_CONTENT, YT_SHORTS];
  return [tabs[0] + DRAFTS_ONLY, tabs[0], tabs[1] + DRAFTS_ONLY, tabs[1]];
}

// Open one Content list and wait until its rows show (or there are none)
function openContent(id, url) {
  noLeavePrompt(id);
  js(id, `location.href = ${JSON.stringify(url || YT_CONTENT + DRAFTS_ONLY)}; "ok"`);
  waitLoaded(id);
  const end = Date.now() + 10000; // a drafts-only list may have no rows at all
  while (Date.now() < end) {
    const n = js(id, `(function () { ${FIND_JS} return String(everything(document).filter((e) => e.tagName === "YTCP-VIDEO-ROW" && visible(e)).length); })()`);
    if (Number(n) > 0) return;
    nap(1);
  }
}

// A whole date folder at once: first looks in YouTube Studio for drafts of these videos (from an earlier run that
// stopped) and uses those instead of uploading again; uploads the rest together (they arrive as private drafts);
// then opens each draft from the Content list and fills in its credit and schedule. remember(item, note) records an
// upload. review = true (the test): fills in the first video and stops before its "Schedule" click, leaving the tab
// open. Returns how many were scheduled; throws UploadLimit when YouTube refuses more.
function youtubeFolder(group, remember, review) {
  const batch = "/Users/Shared/VidAuto/upload-batch";
  const id = openTab(YT_CONTENT); // the Content list and the drafts' details
  let up = null; // a second tab for the uploads: left alone until they've all finished (moving it away asks "Leave site?")
  const limitShown = () => LIMIT_TEXT.test(js(id, "document.body.innerText"));
  let uploaded = false;
  let uploading = false;
  let scheduled = 0;
  let keepOpen = false;
  const pending = new Set(group.map((g) => g.key));
  try {
    // drafts already there from an earlier run: finish those instead of uploading them again
    // look under Videos and Shorts, drafts-only and plain (new drafts don't always show in every list)
    const drafts = {};
    for (const url of [YT_CONTENT + DRAFTS_ONLY, YT_SHORTS + DRAFTS_ONLY, YT_CONTENT, YT_SHORTS]) {
      const unseen = group.map((g) => g.title).filter((t) => !drafts[t]);
      if (!unseen.length) break;
      // a plain list only if something is still missing after both drafts-only lists
      openContent(id, url);
      Object.assign(drafts, draftsShown(id, unseen));
    }
    const broken = Object.keys(drafts).filter((t) => drafts[t] !== "ok");
    if (broken.length) {
      throw new Error(`These drafts in YouTube Studio can't be finished (${broken.map((t) => `${t}: ${drafts[t].slice(8)}`).join("; ")}). ` +
        "Delete them in YouTube Studio's Content list, then run Upload again (they'll be uploaded fresh)");
    }
    const have = group.filter((g) => drafts[g.title] === "ok");
    if (have.length) log(`  already in YouTube Studio as drafts, so not uploaded again: ${have.map((g) => g.file).join(", ")}`);
    const todo = group.filter((g) => drafts[g.title] !== "ok" && !g.draft);
    for (const g of group) {
      if (g.draft && drafts[g.title] !== "ok") {
        // an earlier run left it as a draft, but its draft can't be seen now: it's never uploaded again, and it isn't
        // marked done either (the next run looks again)
        log(`  ${g.file}: an earlier run uploaded it, but its draft isn't showing in YouTube Studio, so it's skipped this time. ` +
          "If it's still a draft, the next run finishes it; if you scheduled it by hand, mark it as uploaded in the panel");
        pending.delete(g.key);
      }
    }
    const work = group.filter((g) => pending.has(g.key));

    if (todo.length) {
      sh(`rm -rf ${q(batch)} && mkdir -p ${q(batch)}`);
      for (const it of todo) {
        const src = `${CLIPS_DIR}/${it.folder}/${it.file}`;
        sh(`ln -f ${q(src)} ${q(batch + "/" + it.file)} 2>/dev/null || cp ${q(src)} ${q(batch + "/")}`);
      }
      up = openTab(YT_CONTENT + "?d=ud");
      waitFor(up, ["#select-files-button", "text:Select files"], 60, 'YouTube Studio\'s "Select files" button');
      if (LIMIT_TEXT.test(js(up, "document.body.innerText"))) throw new UploadLimit("YouTube says the daily upload limit is reached");
      realClick(up, ["#select-files-button", "text:Select files"], 'the "Select files" button');
      pickAllIn(batch, todo[0].file);
      uploading = true;

      // wait until YouTube has taken every file
      const until = Date.now() + 60 * 60000;
      let text = "";
      let lastNote = 0;
      let doneSince = 0;
      const started = Date.now();
      for (;;) {
        nap(5);
        text = js(up, "document.body.innerText");
        // YouTube writes progress as "Uploading 26%", "26% uploaded" or "Uploading 5 of 5"
        const pcts = text.match(/uploading\s*\d+\s*%|\b\d{1,2}\s*%\s*uploaded|uploading \d+ of \d+/gi);
        const done = /upload complete|processing|checks complete|uploads complete/i.test(text);
        if (done && !pcts) {
          // finished; YouTube may still say "Waiting" for a moment, so give that 20 seconds at most
          if (!/\bwaiting\b/i.test(text) || (doneSince && Date.now() - doneSince > 20000)) break;
          if (!doneSince) doneSince = Date.now();
        } else doneSince = 0;
        if (!uploaded && !/select files|drag and drop/i.test(text)) uploaded = true;
        if (!uploaded && Date.now() - started > 45000) {
          uploading = false;
          throw new Error("The videos weren't picked in the Mac's file window (nothing was uploaded). Close any open file window and run Upload again.");
        }
        if (Date.now() - lastNote > 60000) {
          lastNote = Date.now();
          log(`  uploading ${todo.length} video(s)${pcts ? ": " + pcts.join(", ") : "..."}`);
        }
        if (Date.now() > until) throw new Error("The uploads didn't finish within an hour");
      }
      uploaded = true;
      uploading = false;
      log(`  all ${todo.length} uploaded as drafts${LIMIT_TEXT.test(text) ? " (YouTube says the upload limit was reached for some)" : ""}`);
      // YouTube won't open a draft for editing while the upload window still holds it, so once nothing is still
      // uploading, close the upload tab (closing it any earlier would cancel the uploads)
      waitForUploads(up, 30);
      if (!STILL_UPLOADING.test(js(up, "document.body.innerText"))) {
        try {
          jsClick(up, ["#close-button", "#ytcp-uploads-dialog-close-button", 'ytcp-button[aria-label="Close"]'], "the upload window's close button");
        } catch (e) {
          // it may have closed by itself
        }
        nap(2);
        closeTab(up);
        up = null;
        log("  uploads finished; closed the upload window");
      }
      nap(3);
    }
    uploaded = true;

    for (const item of work) {
      log(`  opening the draft "${item.title}"...`);
      // new drafts can take a while to show: look in the Shorts / Videos lists (drafts-only and plain), reloading
      // them in turn every 15 seconds for up to 3 minutes
      const end = Date.now() + 3 * 60000;
      let row = "";
      let tries = 0;
      const lists = contentLists(item);
      while (Date.now() < end) {
        openContent(id, lists[tries % lists.length]);
        tries++;
        const reloadAt = Date.now() + 15000;
        while (Date.now() < reloadAt) {
          row = js(id, `(function (title) { ${FIND_JS} ${ROW_JS}
            const r = rowFor(title);
            return r ? r.innerText.replace(/\\s+/g, " ").slice(0, 300) : "";
          })(${JSON.stringify(item.title)})`);
          if (row) break;
          nap(2);
        }
        if (row) break;
        if (tries === lists.length) log("  the new draft isn't showing in the Content list yet; reloading it...");
      }
      if (!row) throw new Error(`Couldn't find the draft "${item.title}" in the Content list${dump(id)}`);
      if (LIMIT_TEXT.test(row)) {
        // YouTube refused this one: nothing usable was uploaded
        pending.delete(item.key);
        throw new UploadLimit(`YouTube refused "${item.title}" (daily upload limit). Delete its draft in YouTube Studio; it goes up on the next run.`);
      }
      log(`${item.file} -> ${U.studioDate(item.when)} ${U.studioTime(item.when)}`);
      // click "Edit draft". YouTube won't open a draft whose upload is still going (in the upload tab): then wait for
      // the uploads to finish, find the draft again and click again (up to 4 times)
      const details = ["#title-textarea #textbox", "#title-textarea [contenteditable]"];
      let isOpen = false;
      for (let attempt = 1; attempt <= 4 && !isOpen; attempt++) {
        const opened = js(id, `(function (title) { ${FIND_JS} ${ROW_JS}
          const r = rowFor(title);
          if (!r) return "no row";
          const b = editDraftButton(r);
          if (!b) return "no Edit draft button (row shows: " + (r.innerText || "").replace(/\\s+/g, " ").slice(0, 120) + ")";
          (b.closest("button, ytcp-button, [role=button]") || b).click();
          return "ok";
        })(${JSON.stringify(item.title)})`);
        if (opened === "ok") {
          const until = Date.now() + 20000;
          while (Date.now() < until && !has(id, details)) nap(1);
          if (has(id, details)) {
            isOpen = true;
            break;
          }
        }
        if (attempt === 4) break;
        log(`  the draft didn't open${opened === "ok" ? "" : ` (${opened})`}; YouTube is probably still uploading it, so waiting for the uploads to finish, then trying again...`);
        waitForUploads(up, 15);
        for (const url of lists) {
          openContent(id, url);
          if (js(id, `(function (title) { ${FIND_JS} ${ROW_JS} return rowFor(title) ? "yes" : ""; })(${JSON.stringify(item.title)})`)) break;
        }
      }
      if (!isOpen) throw new Error(`The draft "${item.title}" didn't open (its details window never appeared)${dump(id)}`);
      let filled;
      try {
        filled = fillAndSchedule(id, item, review, limitShown);
      } catch (e) {
        keepOpen = true; // leave the draft's page open so you can see what YouTube is showing
        e.message += "\n    (the YouTube tab was left open on purpose; close it when you've looked)";
        throw e;
      }
      if (filled) {
        keepOpen = true; // the test: you click Schedule
        pending.delete(item.key);
        return 0;
      }
      remember(item, "");
      pending.delete(item.key);
      scheduled++;
      nap(2);
    }
    return scheduled;
  } catch (e) {
    if (uploading && e instanceof StopRequested) {
      // stopped while the files were still going up: closing the tab cancels those uploads
      e.message += "\n    The uploads in progress were cancelled; if YouTube Studio shows those drafts as cancelled, delete them (they're uploaded again next run).";
    } else if (uploaded && pending.size) {
      // Videos left unscheduled are private drafts in YouTube Studio; the next run finds them there and finishes
      // them (they're never uploaded twice). Ones YouTube refused (upload limit) aren't usable: deleted and redone.
      const finish = [];
      const redo = [];
      for (const item of group) {
        if (!pending.has(item.key)) continue;
        let row = "";
        try {
          row = js(id, `(function (title) { ${FIND_JS} ${ROW_JS}
            const r = rowFor(title);
            return r ? r.innerText : "";
          })(${JSON.stringify(item.title)})`);
        } catch (err) {
          // page gone; treat as a usable draft
        }
        if (LIMIT_TEXT.test(row)) redo.push(item.title);
        else {
          remember(item, "draft on YouTube: finish its details by hand");
          finish.push(item.title);
        }
      }
      if (finish.length) e.message += `\n    Private drafts in YouTube Studio (the next run finishes and schedules them, or do it by hand): ${finish.join("; ")}`;
      if (redo.length) e.message += `\n    Refused by YouTube (delete these drafts; they're uploaded again next run): ${redo.join("; ")}`;
    }
    e.scheduled = scheduled;
    throw e;
  } finally {
    if (!keepOpen) closeTab(id);
    if (up !== null) closeUploadTab(up);
  }
}

// Wait (up to `minutes`) until nothing in the upload tab is still uploading. No upload tab: just wait 30 seconds.
// still uploading: "Uploading 26%", "26% uploaded" (not 100%), "Uploading 5 of 5", "Waiting", "upload starting"
const STILL_UPLOADING = /uploading\s*\d+\s*%|\b\d{1,2}\s*%\s*uploaded|uploading \d+ of \d+|\bwaiting\b|upload(ing)? (in progress|starting)/i;
function waitForUploads(up, minutes) {
  if (up === null) {
    nap(30);
    return;
  }
  const end = Date.now() + minutes * 60000;
  while (Date.now() < end) {
    let text = "";
    try {
      text = js(up, "document.body.innerText");
    } catch (e) {
      if (e instanceof StopRequested) throw e;
      return; // the tab is gone
    }
    if (!STILL_UPLOADING.test(text)) return;
    nap(5);
  }
}

// Close the upload tab once nothing in it is still uploading (closing it earlier would cancel those uploads).
// If you press Stop, it's closed right away.
function closeUploadTab(up) {
  try {
    if (STILL_UPLOADING.test(js(up, "document.body.innerText"))) {
      log("  waiting for YouTube to finish the uploads before closing their tab...");
      waitForUploads(up, 30);
    }
  } catch (e) {
    // stopped, or the tab is already gone
  }
  closeTab(up);
}

// ------------------------------------------------------------------ gameplay credit

// The creator's name for a date folder: <source video>.credit.txt if you made one, else the "Authors" info in
// the source video file (e.g. "Orbital - No Copyright Gameplay" -> "Orbital").
function creditFor(folder) {
  let source = (readText(`${CLIPS_DIR}/${folder}/source.txt`) || "").trim();
  if (!source) {
    // folders made before source.txt existed: use the newest source video
    const vids = listDir(SOURCE_DIR).filter((n) => /\.(mp4|mov|m4v)$/i.test(n));
    const newest = vids.map((n) => ({ n, t: Number(sh(`stat -f %m ${q(SOURCE_DIR + "/" + n)}`)) })).sort((a, b) => b.t - a.t)[0];
    if (!newest) return null;
    source = `${SOURCE_DIR}/${newest.n}`;
  }
  const name = source.split("/").pop();
  const own = readText(source.replace(/\.[^./]+$/, "") + ".credit.txt");
  if (own && own.trim()) return { credit: own.trim(), source: name, how: "set in the panel" };
  try {
    const c = U.creditFromAuthor(sh(`mdls -raw -name kMDItemAuthors ${q(source)}`).replace(/\s+/g, " "));
    if (c) return { credit: c, source: name, how: "from the video's file info" };
  } catch (e) {
    // no Spotlight info
  }
  return { credit: null, source: name, how: "no creator in its file info" };
}


// ------------------------------------------------------------------ Facebook (Meta Business Suite)

const FB_COMPOSER = `https://business.facebook.com/latest/composer/?asset_id=${FB_ASSET}&nav_ref=internal_nav&ref=biz_web_home_create_post&context_ref=HOME`;

// Put text on the clipboard and paste it into the box that has the cursor (keeps the blank lines)
function paste(text) {
  const pb = $.NSPasteboard.generalPasteboard;
  pb.clearContents;
  pb.setStringForType($(text), $("public.utf8-plain-text"));
  nap(0.3);
  keys.keystroke("a", { using: "command down" });
  nap(0.2);
  keys.keystroke("v", { using: "command down" });
  nap(1);
}

// Click a button by its exact words; `last` picks the lowest one on the page (e.g. the bottom "Schedule"
// button rather than the "Schedule" tab above it)
function fbButton(id, words, last) {
  return js(id, `(function () {
    const want = ${JSON.stringify(words.toLowerCase())};
    const all = [...document.querySelectorAll('button, [role="button"], [role="tab"], [role="radio"]')].filter((b) => {
      const r = b.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && (b.innerText || "").trim().toLowerCase() === want &&
        b.getAttribute("aria-disabled") !== "true" && !b.disabled;
    });
    all.sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top);
    const b = ${last ? "all[all.length - 1]" : "all[0]"};
    if (!b) return "";
    b.click();
    return "clicked";
  })()`) === "clicked";
}

// The schedule's date and time: { date, time, dateKind, timeKind, inputs } as shown. Looks in text boxes first
// ("Oct 12, 2026" or "10/12/2026"; "01:30 PM" or "13:30"), then in plain text under "Scheduling options" (a box you
// click to edit). Marks them data-vidauto="date" / "time" for clicking and typing.
const FB_WHEN_JS = `(function () {
  const vis = (e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
  // Oct 12, 2026 / Wed, Oct 12 / 10/12/2026 / 2026-10-12 / 2026/10/12 / 12 Oct 2026
  const isDate = (t) => /^([A-Z][a-z]{2,8},? )?[A-Z][a-z]{2,8}\\.? \\d{1,2}(, \\d{4})?$/.test(t) || /^\\d{1,2}\\/\\d{1,2}\\/\\d{2,4}$/.test(t) ||
    /^\\d{4}[-\\/.]\\d{1,2}[-\\/.]\\d{1,2}$/.test(t) || /^\\d{1,2} [A-Z][a-z]{2,8}\\.?,? \\d{4}$/.test(t);
  const isTime = (t) => /^\\d{1,2}:\\d{2}(\\s*[AP]M)?$/i.test(t);
  for (const e of document.querySelectorAll("[data-vidauto=date], [data-vidauto=time]")) e.removeAttribute("data-vidauto");
  const inputs = [...document.querySelectorAll("input")].filter(vis);
  const named = (e, re) => re.test((e.getAttribute("aria-label") || "") + " " + (e.placeholder || ""));
  // never the time zone box ("(GMT-5) Local Time" on TikTok): it isn't the date or the time
  const zone = (e) => /gmt|utc|time\\s*zone|local time/i.test(e.value + " " + (e.getAttribute("aria-label") || "") + " " + (e.placeholder || ""));
  let date = inputs.find((e) => isDate(e.value.trim())) || inputs.find((e) => named(e, /date/i) && !zone(e));
  let time = inputs.find((e) => isTime(e.value.trim())) || inputs.find((e) => named(e, /time/i) && !zone(e));
  let dateKind = date ? "input" : "";
  let timeKind = time ? "input" : "";
  // shown as plain text you click to change (TikTok: "Nov 11, 2026" and "17:50")
  if (!date || !time) {
    const leaves = [...document.querySelectorAll("span, div, button, [role]")].filter((e) => vis(e) && !e.children.length);
    if (!date) { date = leaves.find((e) => isDate((e.innerText || "").trim())); if (date) dateKind = "text"; }
    if (!time) { time = leaves.find((e) => isTime((e.innerText || "").trim())); if (time) timeKind = "text"; }
  }
  // last try: a text box with a year or a month name in it
  if (!date) {
    date = inputs.find((e) => (e.type === "text" || !e.type) && !/hours?|minutes?|meridiem/i.test(e.getAttribute("aria-label") || "") &&
      !e.closest('[contenteditable="true"]') && e.getAttribute("data-vidauto") !== "tags" && !zone(e) && /\\d{4}|[A-Z][a-z]{2}/.test(e.value));
    if (date) dateKind = "input";
  }
  if (date) date.setAttribute("data-vidauto", "date");
  if (time) time.setAttribute("data-vidauto", "time");
  const val = (e) => (e ? (e.value !== undefined && e.tagName === "INPUT" ? e.value : e.innerText).trim() : null);
  // Business Suite's time is three small boxes: hours, minutes and AM/PM
  const part = (re) => inputs.find((e) => re.test((e.getAttribute("aria-label") || "").trim()));
  const hours = part(/^hours?$/i);
  const minutes = part(/^minutes?$/i);
  const ampm = part(/meridiem|am.?pm/i);
  let timeText = val(time);
  if (!time && hours && minutes) {
    timeKind = "parts";
    hours.setAttribute("data-vidauto", "hours");
    minutes.setAttribute("data-vidauto", "minutes");
    if (ampm) ampm.setAttribute("data-vidauto", "ampm");
    const pv = (e) => (e ? (e.value || e.getAttribute("aria-valuetext") || e.getAttribute("aria-valuenow") || "").trim() : "");
    timeText = pv(hours) && pv(minutes) ? (pv(hours) + ":" + pv(minutes) + (ampm ? " " + pv(ampm) : "")) : "";
  }
  return JSON.stringify({ date: val(date), time: timeKind === "parts" ? timeText : timeText, dateKind, timeKind,
    inputs: inputs.map((e) => (e.type || "text") + "=" + JSON.stringify(e.value).slice(0, 30) + (e.getAttribute("aria-label") ? " (" + e.getAttribute("aria-label") + ")" : "")).join(", ") });
})()`;

function fbWhen(id) {
  return JSON.parse(js(id, FB_WHEN_JS) || "{}");
}

// Same day / same time, whatever way they're written
function sameDay(shown, ms) {
  const d = new Date(ms);
  const t = String(shown || "").trim().replace(/^[A-Z][a-z]{2,8},\s+(?=[A-Z])/, ""); // drop a weekday in front
  const MON = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
  const is = (y, mo, da) => (y === null || y === d.getFullYear()) && mo === d.getMonth() + 1 && da === d.getDate();
  const year = (y) => (y ? Number(y.length === 2 ? "20" + y : y) : null);
  let m;
  if ((m = t.match(/^(\d{4})[-\/.](\d{1,2})[-\/.](\d{1,2})$/))) return is(Number(m[1]), Number(m[2]), Number(m[3])); // 2026-11-12 (TikTok)
  if ((m = t.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/))) return is(year(m[3]), Number(m[1]), Number(m[2])); // 11/12/2026
  if ((m = t.match(/^([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2})(?:,?\s+(\d{4}))?$/))) return is(year(m[3]), MON.indexOf(m[1].toLowerCase()) + 1, Number(m[2])); // Nov 12, 2026
  if ((m = t.match(/^(\d{1,2})\s+([A-Za-z]{3})[a-z]*\.?,?\s+(\d{4})$/))) return is(year(m[3]), MON.indexOf(m[2].toLowerCase()) + 1, Number(m[1])); // 12 Nov 2026
  return false;
}
function sameClock(shown, ms) {
  const m = String(shown || "").trim().match(/^(\d{1,2}):(\d{2})\s*([AP]M)?$/i);
  if (!m) return false;
  let h = Number(m[1]) % (m[3] ? 12 : 24);
  if (m[3] && /p/i.test(m[3])) h += 12;
  const d = new Date(ms);
  return h === d.getHours() && Number(m[2]) === d.getMinutes();
}
// What to type, in the same style the box already shows
function dateLike(shown, ms) {
  const d = new Date(ms);
  return /\//.test(shown || "") ? `${d.getMonth() + 1}/${d.getDate()}/${d.getFullYear()}` : U.studioDate(ms);
}
function timeLike(shown, ms) {
  const d = new Date(ms);
  return /[AP]M/i.test(shown || "") ? fbTime(ms) : `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

// Type into the date or time: a text box directly; plain text gets a real click first (which opens its box)
function fbSetWhen(id, which, text, kind) {
  if (kind === "parts") {
    // "01:30 PM" -> hours 01, minutes 30, AM/PM "P" (each box takes typed digits / a letter)
    const m = text.match(/^(\d{1,2}):(\d{2})\s*([AP])?/i);
    const parts = [["hours", m[1].padStart(2, "0")], ["minutes", m[2]]];
    if (m[3]) parts.push(["ampm", m[3].toUpperCase()]);
    for (const [name, value] of parts) {
      if (!has(id, [`input[data-vidauto="${name}"]`])) continue;
      realClick(id, [`input[data-vidauto="${name}"]`], `the time's ${name} box`);
      nap(0.5);
      keys.keystroke(value);
      nap(0.6);
    }
    keys.keyCode(48); // Tab: leave the time boxes
    nap(0.8);
    return;
  }
  if (kind === "input") {
    typeInto(id, [`input[data-vidauto="${which}"]`], text, `the ${which} box`, true);
  } else {
    realClick(id, [`[data-vidauto="${which}"]`], `the ${which}`);
    nap(1);
    const focused = js(id, `(document.activeElement && document.activeElement.tagName) || ""`);
    if (!/INPUT|TEXTAREA/.test(focused)) throw new Error(`Clicking the ${which} didn't open a box to type in${dump(id)}`);
    keys.keystroke("a", { using: "command down" });
    nap(0.2);
    keys.keystroke(text);
    nap(0.4);
    keys.keyCode(36);
  }
  nap(0.8);
  keys.keyCode(53); // Escape: close a calendar or time list if one opened
  nap(0.8);
}

// The date. Typing into Business Suite's date box only changes what it shows (it goes back to the old date as
// soon as anything else is touched), so open its calendar and click the day with the real mouse, which does stick.
function fbSetDate(id, ms) {
  const d = new Date(ms);
  const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
  for (let tries = 0; tries < 9; tries++) { // (each month arrow press is one more go round)
    fbWhen(id); // marks the date box
    if (!has(id, ['[data-vidauto="date"]'])) throw new Error(`Couldn't find the date box${dump(id)}`);
    if (tries === 0) {
      realClick(id, ['[data-vidauto="date"]'], "the date box");
      nap(1.5);
    }
    const r = js(id, `(function () {
      const vis = (e) => { const b = e.getBoundingClientRect(); return b.width > 0 && b.height > 0; };
      const say = (e) => (e.innerText || "").trim();
      for (const e of document.querySelectorAll('[data-vidauto="day"]')) e.removeAttribute("data-vidauto");
      const month = ${JSON.stringify(MONTHS[d.getMonth()])}, year = ${JSON.stringify(String(d.getFullYear()))}, day = ${JSON.stringify(String(d.getDate()))};
      const leaves = [...document.querySelectorAll("span, div, td, button, abbr")].filter((e) => vis(e) && !e.children.length);
      // the calendar: the box around the day numbers 1 to 28
      const ones = leaves.filter((e) => say(e) === "1");
      let cal = null;
      for (const one of ones) {
        let box = one.parentElement;
        for (let i = 0; i < 8 && box; i++, box = box.parentElement) {
          const nums = new Set([...box.querySelectorAll("*")].filter((e) => !e.children.length && vis(e)).map(say).filter((t) => /^\\d{1,2}$/.test(t)));
          if (nums.size >= 28) { cal = box; break; }
        }
        if (cal) break;
      }
      if (!cal) return JSON.stringify({ r: "no calendar; numbers showing: " + leaves.map(say).filter((t) => /^\\d{1,2}$/.test(t)).slice(0, 40).join(" ") });
      // which month it shows: the heading ("November 2026"), else the words near the grid
      const MON = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
      // the heading: a piece of text that is just a month and a year, whatever element holds it (a heading, a span,
      // a bare div...); its box comes from the text itself
      const MONTH_YEAR = /^(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\\.?\\s*,?\\s*\\d{4}$/i;
      let heading = null;
      let hb = null;
      let headingText = "";
      const cb = cal.getBoundingClientRect();
      const gap = (b) => Math.abs((b.top + b.bottom) / 2 - cb.top) + Math.max(0, cb.left - b.right, b.left - cb.right) * 3;
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      let bestGap = Infinity;
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        const t = (n.data || "").replace(/\\s+/g, " ").trim();
        if (!MONTH_YEAR.test(t) || !n.parentElement || !vis(n.parentElement)) continue;
        const range = document.createRange();
        range.selectNodeContents(n);
        const b = range.getBoundingClientRect();
        // the heading that is nearest to the day grid (not some other "November 2026" on the page)
        if (b.width > 0 && b.height > 0 && gap(b) < bestGap) { bestGap = gap(b); heading = n.parentElement; hb = b; headingText = t; }
      }
      if (!heading) {
        // the month and the year in separate pieces ("November" and "2026"): the smallest element holding both
        const whole = [...document.querySelectorAll("*")].filter((e) => vis(e) && MONTH_YEAR.test((e.textContent || "").replace(/\\s+/g, " ").trim()));
        const smallest = whole.filter((e) => !whole.some((o) => o !== e && e.contains(o)))[0];
        if (smallest) { heading = smallest; hb = smallest.getBoundingClientRect(); headingText = (smallest.textContent || "").replace(/\\s+/g, " ").trim(); }
      }
      let around = cal;
      for (let i = 0; i < 4 && around.parentElement && !/\\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\\.?\\s*,?\\s*\\d{4}/i.test(around.innerText); i++) around = around.parentElement;
      const shown = heading ? headingText : (around.innerText.match(/\\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\\.?\\s*,?\\s*(\\d{4})?/i) || [""])[0];
      const sm = MON.indexOf(shown.slice(0, 3).toLowerCase());
      const sy = Number((shown.match(/\\d{4}/) || [year])[0]);
      const wantTotal = Number(year) * 12 + ${d.getMonth()};
      const haveTotal = sy * 12 + sm;
      if (shown && sm >= 0 && haveTotal !== wantTotal) {
        // a different month: the arrows sit on the heading's row, one each side of it. Take the outermost small thing
        // on the wanted side (the next arrow is on the right, the previous one on the left); the real mouse clicks it
        const dir = wantTotal > haveTotal ? 1 : -1;
        for (const e of document.querySelectorAll('[data-vidauto="nav"]')) e.removeAttribute("data-vidauto");
        if (!heading) {
          const months = [...document.querySelectorAll("*")].filter((e) => vis(e) && (e.textContent || "").length < 40 &&
            /(January|February|March|April|May|June|July|August|September|October|November|December)/.test(e.textContent || "")).slice(0, 8)
            .map((e) => e.tagName.toLowerCase() + "[" + String(e.className).slice(0, 20) + "]:" + (e.textContent || "").trim().slice(0, 25));
          return JSON.stringify({ r: "no month heading to find the arrows by; elements showing a month: " + months.join(" | "), shown, typeIt: true });
        }
        const row = (hb.top + hb.bottom) / 2;
        const small = (e, slack) => {
          if (!vis(e) || e.contains(heading)) return false;
          const b = e.getBoundingClientRect();
          return b.width <= 120 && b.height <= 90 && Math.abs((b.top + b.bottom) / 2 - row) <= slack;
        };
        const side = [...document.querySelectorAll("*")].filter((e) => small(e, Math.max(24, hb.height)) &&
          (dir > 0 ? e.getBoundingClientRect().left >= hb.right - 2 && e.getBoundingClientRect().left - hb.right < 420
            : e.getBoundingClientRect().right <= hb.left + 2 && hb.left - e.getBoundingClientRect().right < 420));
        side.sort((x, y) => dir > 0 ? y.getBoundingClientRect().right - x.getBoundingClientRect().right
          : x.getBoundingClientRect().left - y.getBoundingClientRect().left);
        const arrow = side[0];
        if (!arrow) {
          const seen = [...document.querySelectorAll("*")].filter((e) => small(e, 80)).slice(0, 14).map((e) => {
            const b = e.getBoundingClientRect();
            return e.tagName.toLowerCase() + (e.getAttribute("aria-label") ? "[" + e.getAttribute("aria-label") + "]" : "") + ":" +
              say(e).slice(0, 5) + "@" + Math.round(b.left) + "," + Math.round(b.top) + " " + Math.round(b.width) + "x" + Math.round(b.height);
          });
          const rc = (b) => Math.round(b.left) + "," + Math.round(b.top) + " " + Math.round(b.width) + "x" + Math.round(b.height);
          return JSON.stringify({ r: "no month arrow found beside the heading (heading at " + rc(hb) + ", day grid at " + rc(cb) + "); small things near it: " + seen.join(" | "), shown, typeIt: true });
        }
        arrow.setAttribute("data-vidauto", "nav");
        return JSON.stringify({ r: "nav", dir, shown });
      }
      // the day: a cell with that number that isn't greyed out (days from the next or last month)
      const cells = [...cal.querySelectorAll("*")].filter((e) => !e.children.length && vis(e) && say(e) === day);
      const ok = cells.filter((e) => {
        const c = e.closest("[aria-disabled], [aria-label], td, [role=gridcell], [role=button], button") || e;
        return c.getAttribute("aria-disabled") !== "true" && !/disabled|outside|other/i.test(String(c.className));
      });
      const pickFrom = ok.length ? ok : cells;
      // a number can show twice (this month's and a greyed one from the next/last month): small numbers like 3 are
      // this month's when first (later ones belong to next month), big ones like 29 when last
      const cell = Number(day) < 15 ? pickFrom[0] : pickFrom[pickFrom.length - 1];
      if (!cell) return JSON.stringify({ r: "no day", shown });
      (cell.closest("button, [role=button], [role=gridcell], td") || cell).setAttribute("data-vidauto", "day");
      return JSON.stringify({ r: "found", shown });
    })()`);
    const res = JSON.parse(r || '{"r":"?"}');
    if (res.r === "nav") {
      // the month arrow, with the real mouse (a script click doesn't change Business Suite's calendar)
      realClick(id, ['[data-vidauto="nav"]'], `the calendar's ${res.dir > 0 ? "next" : "previous"}-month arrow`);
      nap(1.2);
      continue;
    }
    if (res.typeIt) {
      // no arrow to press: type the date into the date box instead (month/day/year)
      const typed = `${String(d.getMonth() + 1).padStart(2, "0")}/${String(d.getDate()).padStart(2, "0")}/${d.getFullYear()}`;
      log(`  couldn't find the month arrow; typing the date ${typed} instead`);
      for (let k = 0; k < 2; k++) {
        realClick(id, ['[data-vidauto="date"]'], "the date box");
        nap(0.6);
        keys.keystroke("a", { using: "command down" });
        keys.keystroke(typed);
        nap(0.6);
        keys.keyCode(36); // Return
        nap(1.5);
        if (sameDay(fbWhen(id).date, ms)) return;
      }
    }
    if (res.r !== "found") throw new Error(`Couldn't pick ${U.studioDate(ms)} in the calendar (${res.r}${res.shown ? ", it shows " + res.shown : ""})${dump(id)}`);
    realClick(id, ['[data-vidauto="day"]'], `${U.studioDate(ms)} in the calendar`);
    nap(1.5);
    if (sameDay(fbWhen(id).date, ms)) return;
    throw new Error(`Clicked ${U.studioDate(ms)} in the calendar, but the date shows ${fbWhen(id).date}`);
  }
  throw new Error(`Couldn't get the calendar to ${MONTHS[d.getMonth()]} ${d.getFullYear()}`);
}

// Page code: the section (box) that has a heading with these exact words, e.g. "Tags" or "Add to playlist"
const FB_SECTION_JS = `function section(words, inside) {
    // the heading may read "Tags · optional"; take the smallest element that says it
    const re = new RegExp("^" + words.replace(/[.*+?^$()|[\\]\\\\]/g, "\\\\$&") + "(\\\\s*[·•-][\\\\s\\\\S]*)?$", "i");
    const labels = [...document.querySelectorAll("span, div, label, h2, h3, h4")].filter((e) => {
      const r = e.getBoundingClientRect();
      return r.width > 0 && re.test((e.innerText || "").trim()) && (e.innerText || "").length < 60;
    });
    labels.sort((a, b) => a.querySelectorAll("*").length - b.querySelectorAll("*").length);
    for (const label of labels) {
      let box = label.parentElement;
      while (box && box !== document.body && !box.querySelector(inside)) box = box.parentElement;
      if (box && box !== document.body) return box;
    }
    return null;
  }`;

// Scroll Business Suite's form down a bit (sections further down only appear once they're scrolled to)
function fbScroll(id) {
  js(id, `(function () {
    for (const e of document.querySelectorAll("div")) {
      const st = getComputedStyle(e);
      if (e.scrollHeight > e.clientHeight + 50 && /(auto|scroll)/.test(st.overflowY)) e.scrollTop += 500;
    }
    window.scrollBy(0, 500);
  })()`);
  nap(1);
}

// Wait (scrolling down) until a section shows; true if found
function fbFindSection(id, words, inside) {
  for (let i = 0; i < 20; i++) {
    checkStop();
    const found = js(id, `(function () { ${FB_SECTION_JS}
      const box = section(${JSON.stringify(words)}, ${JSON.stringify(inside)});
      if (!box) return "";
      box.scrollIntoView({ block: "center" });
      return "ok";
    })()`);
    if (found === "ok") return true;
    fbScroll(id);
  }
  return false;
}

// The reel's Tags: add any of FB_TAGS that aren't there yet (type each one and press Return)
function fbTags(id) {
  const have = () => JSON.parse(js(id, `(function () { ${FB_SECTION_JS}
    const box = section("Tags", "input");
    if (!box) return "null";
    box.querySelector("input").setAttribute("data-vidauto", "tags");
    return JSON.stringify(box.innerText.split(/\\n/).map((t) => t.trim().toLowerCase()).filter(Boolean));
  })()`) || "null");
  if (!fbFindSection(id, "Tags", "input")) throw new Error(`Couldn't find the reel's Tags box${dump(id)}`);
  nap(0.5);
  let now = have();
  if (!now) throw new Error(`Couldn't find the reel's Tags box${dump(id)}`);
  const box = () => js(id, `(function () {
    const e = document.querySelector('input[data-vidauto="tags"]');
    if (!e) return "-";
    e.scrollIntoView({ block: "center" });
    e.focus();
    return e.value;
  })()`);
  for (const tag of FB_TAGS) {
    if (now.includes(tag.toLowerCase())) continue;
    front(id);
    if (box() === "-") throw new Error(`Couldn't find the reel's Tags box${dump(id)}`);
    if (box()) {
      // leftover text in the box: clear it first
      keys.keystroke("a", { using: "command down" });
      keys.keyCode(51); // Delete
      nap(0.3);
    }
    keys.keystroke(tag);
    nap(1.5); // let its suggestion list appear before pressing Return
    // press Return until the tag shows as added (a slow suggestion list can swallow the first one)
    for (let i = 0; i < 3; i++) {
      keys.keyCode(36);
      nap(1.2);
      now = have() || now;
      if (now.includes(tag.toLowerCase())) break;
      box();
    }
    if (!now.includes(tag.toLowerCase())) {
      keys.keystroke(","); // some tag boxes add the tag on a comma instead
      nap(1.2);
      now = have() || now;
    }
    if (!now.includes(tag.toLowerCase())) throw new Error(`Couldn't add the tag ${tag} (Tags shows: ${now.join(", ")})`);
  }
  const missing = FB_TAGS.filter((t) => !now.includes(t.toLowerCase()));
  if (missing.length) throw new Error(`Couldn't add the tag(s) ${missing.join(", ")} (Tags shows: ${now.join(", ")})`);
  log(`  tags: ${FB_TAGS.join(", ")}`);
}

// Share step: "Add to playlist" switched on, with the FB_PLAYLIST playlist chosen
function fbPlaylist(id) {
  const state = () => JSON.parse(js(id, `(function () { ${FB_SECTION_JS}
    const box = section("Add to playlist", 'input[type="checkbox"], [role="switch"], [role="checkbox"]');
    if (!box) return "null";
    const sw = document.querySelector('input[type="checkbox"][aria-label="Add to playlist"]') ||
      box.querySelector('input[type="checkbox"], [role="switch"], [role="checkbox"]');
    sw.setAttribute("data-vidauto", "playlist-switch");
    const on = sw.checked === true || sw.getAttribute("aria-checked") === "true";
    // once switched on, a "Playlists" menu shows under it (it may be outside the switch's own box)
    const pickSel = '[role="combobox"], [aria-haspopup], select, [role="button"]';
    const list = section("Playlists", pickSel);
    const pick = (list && list.querySelector(pickSel)) || [...box.querySelectorAll(pickSel)].find((e) => e !== sw && !e.contains(sw));
    for (const e of document.querySelectorAll('[data-vidauto="playlist-pick"]')) e.removeAttribute("data-vidauto");
    if (pick) pick.setAttribute("data-vidauto", "playlist-pick");
    return JSON.stringify({ on, text: box.innerText + "\\n" + (list ? list.innerText : "") });
  })()`) || "null");
  if (!fbFindSection(id, "Add to playlist", 'input[type="checkbox"], [role="switch"], [role="checkbox"]')) {
    throw new Error(`Couldn't find "Add to playlist"${dump(id)}`);
  }
  nap(0.5);
  let st = state();
  if (!st) throw new Error(`Couldn't find "Add to playlist"${dump(id)}`);
  if (!st.on) {
    jsClick(id, ['[data-vidauto="playlist-switch"]'], 'the "Add to playlist" switch');
    nap(1.5);
    st = state() || st;
    if (!st.on) throw new Error(`Couldn't switch on "Add to playlist"${dump(id)}`);
  }
  if (!st.text.includes(FB_PLAYLIST)) {
    jsClick(id, ['[data-vidauto="playlist-pick"]'], "the Playlists menu");
    nap(1.5);
    const picked = js(id, `(function () {
      const want = ${JSON.stringify(FB_PLAYLIST.toLowerCase())};
      const opt = [...document.querySelectorAll('[role="option"], [role="menuitem"], [role="menuitemcheckbox"], [role="checkbox"], span, div')]
        .find((e) => e.getBoundingClientRect().width > 0 && (e.innerText || "").trim().toLowerCase() === want &&
          !e.closest('[data-vidauto="playlist-pick"]'));
      if (!opt) return "";
      (opt.closest('[role="option"], [role="menuitem"], [role="menuitemcheckbox"], [role="checkbox"], label') || opt).click();
      return "ok";
    })()`);
    nap(1);
    keys.keyCode(53); // Escape: close the menu if it stays open
    nap(1);
    st = state() || st;
    if (picked !== "ok" || !st.text.includes(FB_PLAYLIST)) throw new Error(`Couldn't choose the "${FB_PLAYLIST}" playlist${dump(id)}`);
  }
  log(`  playlist: ${FB_PLAYLIST}`);
}

// "Oct 2, 2026" + "01:30 PM" the way Business Suite shows them
function fbTime(ms) {
  const t = U.studioTime(ms);
  return t.length < 8 ? "0" + t : t;
}
const sameTime = (a, b) => String(a || "").replace(/^0/, "").replace(/\s+/g, " ").toUpperCase() === String(b || "").replace(/^0/, "").replace(/\s+/g, " ").toUpperCase();

// One full video as a Facebook reel. review = true fills in everything and stops before the final "Schedule"
// click (the tab stays open for you to check and click it).
function facebook(item, review) {
  const path = `${CLIPS_DIR}/${item.folder}/${item.file}`;
  const id = openTab(FB_COMPOSER);
  let keepOpen = false;
  try {
    waitFor(id, ["text:Add photo/video"], 60, 'Business Suite\'s "Add photo/video" button');
    realClick(id, ["text:Add photo/video"], 'the "Add photo/video" button');
    nap(1.5);
    if (has(id, ["text:Upload from computer"])) realClick(id, ["text:Upload from computer"], '"Upload from computer"');
    pickFile(path);
    keepOpen = true; // from here on, leave the tab open if anything goes wrong so you can see it

    // the window turns into "Create reel"; wait for the video to finish uploading (the bar reaches 100%)
    waitFor(id, ["text:Create reel", "text:Reel details"], 90, 'The "Create reel" window');
    const end = Date.now() + 45 * 60000;
    let pct = "";
    while (Date.now() < end) {
      checkStop();
      pct = js(id, `(function () {
        const m = [...document.querySelectorAll("span, div")].map((e) => (e.children.length ? "" : e.innerText || "").trim())
          .filter((t) => /^\\d{1,3}%$/.test(t));
        return m.length ? m[0] : "";
      })()`);
      if (pct === "100%") break;
      nap(3);
    }
    log(`  uploaded (${pct || "no progress bar shown"})`);

    // description: name, credit, hashtags
    const box = js(id, `(function () {
      const vis = (e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
      const eds = [...document.querySelectorAll('[contenteditable="true"], textarea')].filter(vis);
      const e = eds.find((x) => /viewers know|describe|description/i.test((x.getAttribute("aria-label") || "") + (x.getAttribute("aria-placeholder") || "") +
        (x.getAttribute("placeholder") || "") + ((x.parentElement && x.parentElement.innerText) || ""))) || eds[0];
      if (!e) return "";
      e.scrollIntoView({ block: "center" });
      e.focus();
      return "ok";
    })()`);
    if (box !== "ok") throw new Error(`Couldn't find the reel's description box${dump(id)}`);
    front(id);
    paste(item.description);
    const got = js(id, `(document.activeElement && (document.activeElement.innerText || document.activeElement.value) || "").trim()`);
    if (!got.includes(item.title) || !got.includes(item.credit)) {
      throw new Error(`The description didn't go in right (it shows: "${got.replace(/\s+/g, " ").slice(0, 150)}")`);
    }
    log(`  description: ${item.title} / Gameplay Video Credit: ${item.credit} / hashtags`);
    fbTags(id);

    // Create -> Edit -> Share
    for (const step of ["Edit", "Share"]) {
      if (!fbButton(id, "Next", true)) throw new Error(`Couldn't press "Next" to go to the ${step} step${dump(id)}`);
      nap(3);
    }
    waitFor(id, ["text:Scheduling options"], 30, 'The "Scheduling options" step');
    // back to the top of the form (it stays scrolled down from the Tags), then choose the "Schedule" option next
    // to "Share now": the "Schedule" words closest under the "Scheduling options" heading (never the
    // "Schedule" button at the bottom, which would post at whatever time is showing)
    js(id, `(function () {
      for (const e of document.querySelectorAll("div")) if (e.scrollTop > 0) e.scrollTop = 0;
      window.scrollTo(0, 0);
    })()`);
    nap(1);
    let w = fbWhen(id);
    if (w.date === null || w.time === null) {
      const r = js(id, `(function () {
        const vis = (e) => { const b = e.getBoundingClientRect(); return b.width > 0 && b.height > 0; };
        const say = (e) => (e.innerText || e.textContent || "").trim();
        const head = [...document.querySelectorAll("span, div, h2, h3")].find((e) => vis(e) && !e.children.length && say(e) === "Scheduling options");
        if (!head) return "no heading";
        const top = head.getBoundingClientRect().top;
        const opts = [...document.querySelectorAll("span, div, label, button, [role]")]
          .filter((e) => vis(e) && say(e) === "Schedule" && ![...e.children].some((c) => say(c) === "Schedule"))
          .map((e) => ({ e, dy: e.getBoundingClientRect().top - top }))
          .filter((o) => o.dy > 0 && o.dy < 250)
          .sort((a, b) => a.dy - b.dy);
        if (!opts.length) return "no option";
        const e = opts[0].e;
        const radio = e.closest("label") && e.closest("label").querySelector('input[type="radio"]');
        (radio || e.closest('[role="radio"], [role="tab"], button, [role="button"], label') || e).click();
        return "clicked";
      })()`);
      if (r !== "clicked") throw new Error(`Couldn't choose the "Schedule" option (${r})${dump(id)}`);
      nap(1.5);
      w = fbWhen(id);
    }
    const day = U.studioDate(item.when);
    const time = fbTime(item.when);
    if (w.date === null || (w.time === null && w.timeKind !== "parts")) {
      throw new Error(`Couldn't find the schedule's date and time (text boxes on the page: ${w.inputs || "none"})${dump(id)}`);
    }
    // the playlist and the time first, the date last (clicked in its calendar), then check both again
    fbPlaylist(id);
    w = fbWhen(id);
    if (!sameClock(w.time, item.when)) fbSetWhen(id, "time", w.timeKind === "parts" ? fbTime(item.when) : timeLike(w.time, item.when), w.timeKind);
    w = fbWhen(id);
    if (w.date === null) throw new Error(`Couldn't find the date box (text boxes: ${w.inputs || "none"})${dump(id)}`);
    if (!sameDay(w.date, item.when)) fbSetDate(id, item.when);
    nap(1);
    w = fbWhen(id);
    log(`  schedule set to ${w.date} ${w.time} (wanted ${day} ${time})`);
    if (!sameDay(w.date, item.when) || !sameClock(w.time, item.when)) {
      throw new Error(`The schedule shows ${w.date} ${w.time} instead of ${day} ${time}. Nothing was posted; ` +
        "fix the date and time in the open tab and click Schedule yourself, or close the tab");
    }

    if (review) {
      log("  TEST: everything is filled in. Check the description, date and time in the open Business Suite tab,");
      log('  then click "Schedule" yourself (or fix anything first).');
      return true;
    }
    let ok = false;
    noStop(() => {
      if (!fbButton(id, "Schedule", true)) throw new Error(`Couldn't press the "Schedule" button${dump(id)}`);
      // done when the reel window closes or Business Suite says it's scheduled
      const until = Date.now() + 90000;
      while (Date.now() < until) {
        nap(2);
        const page = js(id, "location.href + ' ' + document.body.innerText.slice(0, 4000)");
        if (/scheduled/i.test(page) || !/Scheduling options/.test(page)) {
          ok = true;
          break;
        }
      }
    });
    if (!ok) throw new AfterFilePicked("Pressed Schedule, but Business Suite didn't confirm it; check Planner in Business Suite (it may be scheduled)");
    log(`  scheduled on Facebook for ${day} ${time}`);
    keepOpen = false;
    return false;
  } finally {
    if (!keepOpen) closeTab(id);
  }
}

// ------------------------------------------------------------------ TikTok (TikTok Studio)

const TT_UPLOAD = "https://www.tiktok.com/tiktokstudio/upload?from=webapp";
const TT_BLOCKED = /verify to continue|drag the slider|select all images|captcha|log in to tiktok|sign up for tiktok/i;

// The schedule's time in TikTok's time picker: it opens a list per column (hours, minutes in steps of 5, and AM/PM
// when the time shows that way). Click the hour, then the minutes (then AM/PM) with the real mouse.
function tkSetTime(id, ms) {
  const d = new Date(ms);
  realClick(id, ['[data-vidauto="time"]'], "the time box");
  nap(1.2);
  const r = js(id, `(function (h24, min) {
    const vis = (e) => { const b = e.getBoundingClientRect(); return b.width > 0 && b.height > 0; };
    const say = (e) => (e.innerText || e.textContent || "").trim();
    for (const e of document.querySelectorAll("[data-vidauto^=tt-]")) e.removeAttribute("data-vidauto");
    const timeBox = document.querySelector('[data-vidauto="time"]');
    const leaves = [...document.querySelectorAll("span, div, li, button, [role=option]")]
      .filter((e) => vis(e) && ![...e.children].some(vis) && /^(\\d{1,2}|AM|PM)$/i.test(say(e)) && !(timeBox && timeBox.contains(e)));
    // group the choices into columns by where they sit across the screen
    const cols = [];
    for (const e of leaves) {
      const x = Math.round(e.getBoundingClientRect().left);
      let c = cols.find((k) => Math.abs(k.x - x) < 12);
      if (!c) cols.push((c = { x, items: [] }));
      c.items.push(e);
    }
    cols.sort((a, b) => a.x - b.x);
    const nums = (c) => c.items.map(say);
    const ampm = cols.find((c) => nums(c).some((t) => /^(AM|PM)$/i.test(t)));
    const numeric = cols.filter((c) => c !== ampm && c.items.length >= 10); // the hour and minute lists (12 or more each)
    if (numeric.length < 2) return JSON.stringify({ r: "no time list", cols: cols.map((c) => nums(c).slice(0, 6).join(",")) });
    const twelve = !!ampm || !numeric.some((c) => nums(c).some((t) => Number(t) === 23));
    const hours = numeric[0], minutes = numeric[1];
    const hourWant = twelve ? (h24 % 12 || 12) : h24;
    const pick = (col, n, tag) => {
      const e = col.items.find((x) => Number(say(x)) === n);
      if (!e) return false;
      (e.closest("li, [role=option], button") || e).setAttribute("data-vidauto", tag);
      return true;
    };
    if (!pick(hours, hourWant, "tt-hour")) return JSON.stringify({ r: "no hour " + hourWant });
    if (!pick(minutes, min, "tt-min")) return JSON.stringify({ r: "no minute " + min + " (minutes go in steps)" });
    if (ampm) {
      const e = ampm.items.find((x) => say(x).toUpperCase() === (h24 < 12 ? "AM" : "PM"));
      if (e) (e.closest("li, [role=option], button") || e).setAttribute("data-vidauto", "tt-ampm");
    }
    return JSON.stringify({ r: "found", twelve });
  })(${d.getHours()}, ${d.getMinutes()})`);
  const res = JSON.parse(r || '{"r":"?"}');
  if (res.r !== "found") throw new Error(`Couldn't pick ${U.studioTime(ms)} in TikTok's time list (${res.r}${res.cols ? "; lists: " + res.cols.join(" / ") : ""})${dump(id)}`);
  for (const tag of ["tt-hour", "tt-min", "tt-ampm"]) {
    if (!has(id, [`[data-vidauto="${tag}"]`])) continue;
    js(id, `(function () { const e = document.querySelector('[data-vidauto="${tag}"]'); if (e) e.scrollIntoView({ block: "nearest" }); })()`);
    nap(0.4);
    realClick(id, [`[data-vidauto="${tag}"]`], "a time in TikTok's list");
    nap(0.8);
  }
  keys.keyCode(53); // Escape: close the list
  nap(0.8);
}

// The "Post" / "Schedule" button at the bottom: { text, enabled }
function tkPostButton(id) {
  return JSON.parse(js(id, `(function () {
    const vis = (e) => { const b = e.getBoundingClientRect(); return b.width > 0 && b.height > 0; };
    for (const e of document.querySelectorAll("[data-vidauto=tt-post]")) e.removeAttribute("data-vidauto");
    const all = [...document.querySelectorAll('[data-e2e="post_video_button"], button')].filter((b) => vis(b) &&
      (b.getAttribute("data-e2e") === "post_video_button" || /^(post|schedule)$/i.test((b.innerText || "").trim())));
    all.sort((a, b) => b.getBoundingClientRect().top - a.getBoundingClientRect().top);
    const b = all[0];
    if (!b) return "{}";
    b.setAttribute("data-vidauto", "tt-post");
    const enabled = !b.disabled && b.getAttribute("aria-disabled") !== "true" && !/disabled/i.test(b.getAttribute("data-disabled") || "");
    return JSON.stringify({ text: (b.innerText || "").trim(), enabled });
  })()`) || "{}");
}

function tkCheckBlocked(id) {
  const page = js(id, "document.body.innerText.slice(0, 3000)");
  if (TT_BLOCKED.test(page)) {
    throw new Error("TikTok is asking you to sign in or to prove you're not a robot. Do that in the open TikTok tab, then run Upload again");
  }
}

// One video (full video or part) on TikTok. review = true fills in everything and stops before the final
// "Schedule" click (the tab stays open for you to check and click it).
function tiktok(item, review) {
  const path = `${CLIPS_DIR}/${item.folder}/${item.file}`;
  const id = openTab(TT_UPLOAD);
  let keepOpen = false;
  try {
    nap(2);
    tkCheckBlocked(id);
    const pickSel = ['[data-e2e="select_video_button"]', "text:Select video", "text:Select videos", "text:Select file", "text:Select files"];
    waitFor(id, pickSel, 60, 'TikTok Studio\'s "Select video" button');
    realClick(id, pickSel, 'the "Select video" button');
    pickFile(path);
    keepOpen = true; // from here on, leave the tab open if anything goes wrong so you can see it

    // the details page: wait for the caption box, then for the upload to finish (the Post button turns on)
    waitFor(id, ['.public-DraftEditor-content', '[contenteditable="true"]'], 120, "TikTok's caption box (after choosing the video)");
    const end = Date.now() + 45 * 60000;
    let btn = {};
    let note = Date.now() + 60000;
    let enabledSince = 0;
    while (Date.now() < end) {
      checkStop();
      btn = tkPostButton(id);
      const busy = js(id, `/\\buploading\\b|\\b\\d{1,2}(\\.\\d+)?%/i.test(document.body.innerText) ? "yes" : ""`);
      if (btn.enabled && !enabledSince) enabledSince = Date.now();
      if (!btn.enabled) enabledSince = 0;
      // the Post button turns on when the upload is done; give a progress bar that's still showing 3 more minutes
      if (btn.enabled && (!busy || Date.now() - enabledSince > 180000)) break;
      if (Date.now() > note) {
        log("  still uploading to TikTok...");
        note = Date.now() + 60000;
      }
      nap(3);
    }
    if (!btn.enabled) throw new Error(`The video didn't finish uploading to TikTok within 45 minutes${dump(id)}`);
    log("  uploaded");
    tkCheckBlocked(id);

    // caption: name, credit, hashtags (pasted, so the blank lines stay; replaces the file name TikTok puts in)
    const box = js(id, `(function () {
      const vis = (e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
      const e = [...document.querySelectorAll('.public-DraftEditor-content, [contenteditable="true"]')].find(vis);
      if (!e) return "";
      e.scrollIntoView({ block: "center" });
      e.focus();
      return "ok";
    })()`);
    if (box !== "ok") throw new Error(`Couldn't find TikTok's caption box${dump(id)}`);
    front(id);
    paste(item.description);
    nap(1);
    keys.keyCode(53); // Escape: close a hashtag suggestion list if one opened
    nap(0.5);
    const got = js(id, `(function () {
      const e = [...document.querySelectorAll('.public-DraftEditor-content, [contenteditable="true"]')].find((x) => x.getBoundingClientRect().width > 0);
      return e ? e.innerText.trim() : "";
    })()`);
    if (!got.includes(item.title) || !got.includes(item.credit)) {
      throw new Error(`The caption didn't go in right (it shows: "${got.replace(/\s+/g, " ").slice(0, 150)}")`);
    }
    log(`  caption: ${item.title} / Gameplay Video Credit: ${item.credit} / hashtags`);

    // "When to post": choose Schedule (not "Now"), then set the time and the date
    let w = fbWhen(id);
    if (w.date === null || w.time === null) {
      const r = js(id, `(function () {
        const vis = (e) => { const b = e.getBoundingClientRect(); return b.width > 0 && b.height > 0; };
        const say = (e) => (e.innerText || e.textContent || "").trim();
        const opts = [...document.querySelectorAll('label, span, div, [role="radio"]')]
          .filter((e) => vis(e) && say(e) === "Schedule" && ![...e.children].some((c) => say(c) === "Schedule") && !e.closest("button"));
        if (!opts.length) return "no option";
        const e = opts[0];
        const radio = (e.closest("label") && e.closest("label").querySelector('input[type="radio"]')) ||
          (e.parentElement && e.parentElement.querySelector('input[type="radio"]'));
        (radio || e.closest('[role="radio"], label') || e).click();
        return "clicked";
      })()`);
      if (r !== "clicked") throw new Error(`Couldn't choose "Schedule" under "When to post" (${r})${dump(id)}`);
      nap(2);
      // some accounts get a one-time note about scheduled posts: close it with its OK / Got it / Allow button
      for (const words of ["Got it", "OK", "Allow"]) {
        if (has(id, [`text:${words}`]) && !fbWhen(id).date) {
          jsClick(id, [`text:${words}`], `the "${words}" button`);
          nap(1.5);
        }
      }
      w = fbWhen(id);
    }
    const day = U.studioDate(item.when);
    const time = U.studioTime(item.when);
    if (w.date === null || w.time === null) {
      throw new Error(`Couldn't find the schedule's date and time (text boxes on the page: ${w.inputs || "none"})${dump(id)}`);
    }
    log(`  TikTok's schedule boxes show ${w.date} ${w.time} (text boxes: ${w.inputs})`);
    if (!sameClock(w.time, item.when)) tkSetTime(id, item.when);
    w = fbWhen(id);
    if (!sameDay(w.date, item.when)) {
      try {
        fbSetDate(id, item.when);
      } catch (e) {
        throw new Error(`${e.message}\n    date box shows "${fbWhen(id).date}"; text boxes: ${fbWhen(id).inputs}`);
      }
    }
    nap(1);
    w = fbWhen(id);
    if (!sameClock(w.time, item.when) && w.time !== null) {
      // the date can move the time to the earliest allowed; set it again
      tkSetTime(id, item.when);
      w = fbWhen(id);
    }
    log(`  schedule set to ${w.date} ${w.time} (wanted ${day} ${time})`);
    if (!sameDay(w.date, item.when) || !sameClock(w.time, item.when)) {
      throw new Error(`The schedule shows ${w.date} ${w.time} instead of ${day} ${time}. Nothing was posted; ` +
        "fix the date and time in the open tab and click Schedule yourself, or close the tab");
    }

    btn = tkPostButton(id);
    if (!/schedule/i.test(btn.text || "")) throw new Error(`The bottom button says "${btn.text || "?"}" instead of "Schedule", so it wasn't pressed${dump(id)}`);
    if (review) {
      log("  TEST: everything is filled in. Check the caption, date and time in the open TikTok tab,");
      log('  then click "Schedule" yourself (or fix anything first).');
      return true;
    }
    if (!btn.enabled) throw new Error(`TikTok's "Schedule" button is greyed out${dump(id)}`);
    let ok = false;
    noStop(() => {
      jsClick(id, ['[data-vidauto="tt-post"]'], 'the "Schedule" button');
      // done when TikTok moves on to your posts list or says it's scheduled. If TikTok is still checking the video it
      // asks "Continue to post?": with Schedule chosen and the date and time checked again, press its "Post now"
      // (that goes ahead with the scheduled post, it doesn't post right away).
      const until = Date.now() + 3 * 60000;
      let confirmed = false;
      while (Date.now() < until) {
        nap(2);
        const page = js(id, "location.href + ' ' + document.body.innerText.slice(0, 6000)");
        if (/\/tiktokstudio\/content|\/manage/i.test(page.split(" ")[0]) || /(has been|been|successfully) scheduled|manage your posts/i.test(page)) {
          ok = true;
          break;
        }
        if (TT_BLOCKED.test(page)) break;
        if (!confirmed && /continue to post\?|still checking your video/i.test(page)) {
          const w2 = fbWhen(id);
          const scheduleOn = js(id, `(function () {
            const r = document.querySelector('input[type="radio"][value="schedule"]');
            return r ? String(r.checked) : "unknown";
          })()`);
          if (scheduleOn === "false" || !sameDay(w2.date, item.when) || !sameClock(w2.time, item.when)) {
            throw new AfterFilePicked(`TikTok asks "Continue to post?" but the schedule doesn't look right (${scheduleOn === "false" ? "Schedule isn't chosen" : w2.date + " " + w2.time}), so "Post now" wasn't pressed. Check the open TikTok tab`);
          }
          const pressed = js(id, `(function () {
            const vis = (e) => { const b = e.getBoundingClientRect(); return b.width > 0 && b.height > 0; };
            // the window's "Post now" button (the only one on the page; the form's own button says "Schedule")
            const say = (x) => (x.innerText || x.textContent || "").replace(/\\s+/g, " ").trim().toLowerCase();
            const all = [...document.querySelectorAll("button, [role=button]")].filter((x) => vis(x) && say(x) === "post now");
            const b = all[all.length - 1];
            if (!b) return "";
            b.click();
            return "ok";
          })()`);
          if (pressed !== "ok") throw new AfterFilePicked(`TikTok asks "Continue to post?" and its "Post now" button couldn't be found; press it yourself in the open TikTok tab${dump(id)}`);
          confirmed = true;
          log('  TikTok was still checking the video; pressed "Post now" to go ahead with the schedule');
        }
      }
    });
    if (!ok) throw new AfterFilePicked("Pressed Schedule, but TikTok didn't confirm it; check your posts in TikTok Studio (it may be scheduled)");
    log(`  scheduled on TikTok for ${day} ${time}`);
    keepOpen = false;
    return false;
  } finally {
    if (!keepOpen) closeTab(id);
  }
}

// ------------------------------------------------------------------ restart Premiere

// "restart": between batches of videos (a long Premiere session slows down). Saves the Premiere project, quits
// Premiere and opens the project again. The project is named in restart-project.txt; the panel, loading in the new
// Premiere, finds resume.json and starts the next batch. Anything unexpected stops it with a reason, before
// anything is quit, where it can.
function restartPremiere() {
  const projectPath = (readText("/Users/Shared/VidAuto/restart-project.txt") || "").trim();
  if (!projectPath || !exists(projectPath)) return `Couldn't restart Premiere: the project file wasn't found (${projectPath || "no path given"})`;
  const name = keys.applicationProcesses.name().find((n) => /premiere/i.test(n));
  if (!name) return "Couldn't restart Premiere: it isn't running";
  const p = keys.applicationProcesses.byName(name);
  const comm = sh(`ps -p ${p.unixId()} -o comm=`).trim();
  const cut = comm.indexOf(".app/");
  if (cut < 0) return "Couldn't restart Premiere: couldn't tell where it is installed";
  const appPath = comm.slice(0, cut + 4);
  const running = () => keys.applicationProcesses.name().some((n) => n === name);
  const inFront = () => {
    p.frontmost = true;
    nap(1.5);
    return p.frontmost();
  };
  nap(5); // let the last export settle
  if (!inFront()) return "Couldn't restart Premiere: couldn't bring it to the front (nothing was changed)";
  keys.keystroke("s", { using: "command down" }); // save the project
  nap(4);
  if (!inFront()) return "Couldn't restart Premiere: it wasn't in front after saving (it was not quit)";
  keys.keystroke("q", { using: "command down" }); // quit
  for (let i = 0; i < 20 && running(); i++) nap(1);
  if (running()) {
    keys.keyCode(36); // a "save changes?" question: Return is Save
    for (let i = 0; i < 60 && running(); i++) nap(1);
  }
  if (running()) return "Couldn't restart Premiere: it didn't quit (is a question showing on screen?)";
  nap(6);
  sh(`open -a ${q(appPath)} ${q(projectPath)}`);
  return "Premiere was restarted; the next batch starts once the project is open";
}

// ------------------------------------------------------------------ main

function run(argv) {
  const platform = (argv[0] || "youtube").toLowerCase();
  const limit = Number(argv[1]) || 0;
  const review = argv.length > 3 && argv[2] === "review"; // test: stop before the final click
  const here = argv[argv.length - 1] || ".";
  U = eval(`(function () { var module = { exports: {} }; ${readText(here + "/upload-rules.js")}
    return module.exports; })()`);
  if (argv[0] === "restart") return restartPremiere();
  // "forget <platform> <date folder> [words,words]": take those videos out of the upload record, so the next run
  // uploads them again (e.g. ones recorded as uploaded that never made it to the site)
  if (argv[0] === "forget") {
    const [, plat, folder, words] = argv;
    const want = String(words || "").split(",").map((w) => w.trim().toLowerCase()).filter(Boolean);
    const rec = JSON.parse(readText(UPLOADS_FILE) || '{"uploads":[]}');
    const gone = rec.uploads.filter((x) => x.key.startsWith(`${plat}|${folder}|`) &&
      (!want.length || want.some((w) => x.key.toLowerCase().includes(w))));
    rec.uploads = rec.uploads.filter((x) => !gone.includes(x));
    writeText(UPLOADS_FILE, JSON.stringify(rec, null, 2));
    const names = [...new Set(gone.map((x) => x.key.split("|")[2]))];
    return `Forgot ${names.length} video(s) on ${plat} in ${folder}${names.length ? ": " + names.join(", ") : ""}. The next run uploads them again.`;
  }
  log(`(Upload version 12-18f, rules ${U.RULES_VERSION || "old"})`);
  if (!["youtube", "facebook", "tiktok"].includes(platform)) return `Uploading to ${platform} isn't built yet.`;

  const record = JSON.parse(readText(UPLOADS_FILE) || '{"uploads":[]}');
  // the last note for each video; YouTube videos an earlier run left as drafts aren't done: the run finishes them
  const lastNote = {};
  for (const x of record.uploads) lastNote[x.key] = x.note || "";
  // ("draft finished by hand" was written by version 11-12a-d when it couldn't see a draft: those are looked for again)
  const leftAsDraft = (k) => platform === "youtube" && /^draft (on YouTube|finished by hand)/i.test(lastNote[k] || "");
  const uploaded = new Set(Object.keys(lastNote).filter((k) => !leftAsDraft(k)));
  // finished folders from today on. A folder with videos but no vidauto-done.txt wasn't finished (an export was
  // cancelled or failed partway: some parts missing, one possibly cut short), so none of it is uploaded
  const unfinished = [];
  const folders = listDir(CLIPS_DIR)
    .filter((n) => U.folderDay(n))
    .map((n) => ({ name: n, files: listDir(`${CLIPS_DIR}/${n}`) }))
    .filter((f) => U.folderDay(f.name) >= new Date(new Date().setHours(0, 0, 0, 0)))
    .filter((f) => {
      if (f.files.some((x) => /^vidauto-done\.txt$/i.test(x))) return true;
      if (f.files.some((x) => /\(full video\)\.mp4$/i.test(x)) && f.files.some((x) => /\(part 1\)\.mp4$/i.test(x))) unfinished.push(f.name);
      return false;
    });
  // when today's folder was made (its finished-marker, else the full video): made in the last 24 hours, or no slot
  // of today having passed yet, means it hasn't been posted by hand; otherwise it's assumed it was
  const todayStart = new Date(new Date().setHours(0, 0, 0, 0));
  for (const f of folders) {
    if (U.folderDay(f.name).getTime() !== todayStart.getTime()) continue;
    const marker = f.files.find((x) => /^vidauto-done\.txt$/i.test(x)) || f.files.find((x) => /\(full video\)\.mp4$/i.test(x));
    let made = 0;
    try {
      made = marker ? Number(sh(`stat -f %m ${q(`${CLIPS_DIR}/${f.name}/${marker}`)}`)) || 0 : 0;
    } catch (e) {
      // no file info: treated as not made today
    }
    f.madeAt = made * 1000;
    const hoursAgo = Math.round((Date.now() - f.madeAt) / 3600000);
    if (made && hoursAgo < 24) log(`  ${f.name}: made ${hoursAgo} hour(s) ago, so today's slots that are still ahead are scheduled`);
  }
  const missing = new Set();
  for (const f of folders) {
    const c = creditFor(f.name);
    f.credit = c ? c.credit : null;
    f.creditNote = c ? `${c.source}, ${c.how}` : "no source video found";
    if (!f.credit && c) missing.add(c.source);
  }

  const plan = U.uploadPlan(platform, folders, uploaded, new Date());
  for (const it of plan.items) if (leftAsDraft(it.key)) it.draft = true;
  let items = limit ? plan.items.slice(0, limit) : plan.items;
  // never go over the daily upload limit (counting what was already uploaded today)
  const limits = Object.assign({}, DEFAULT_DAILY_LIMIT, JSON.parse(readText(LIMITS_FILE) || "{}"));
  const today = new Date().toDateString();
  // real uploads today only: videos you marked as already uploaded (posted by hand) don't count
  const doneToday = record.uploads.filter((x) => x.key.startsWith(platform + "|") && new Date(x.at).toDateString() === today &&
    !/marked as already uploaded/i.test(x.note || "")).length;
  // no daily limit unless vidauto-upload-limits.json sets one (if YouTube itself says its limit is reached, the run
  // still stops for the day)
  const limited = limits[platform] > 0;
  const room = limited ? Math.max(0, limits[platform] - doneToday) : Infinity;
  if (items.length > room) {
    log(`  daily limit: ${limits[platform]} a day, ${doneToday} already today, so ${room} now; the other ${items.length - room} wait for the next run`);
    items = items.slice(0, room);
  }
  log(`=== Upload to ${platform}: ${items.length} video(s) to schedule`);
  folders.forEach((f) => log(`  ${f.name}: gameplay credit "${f.credit || "?"}" (${f.creditNote})`));
  missing.forEach((m) => log(`  NO CREDIT for ${m}: in the VidAuto panel type the creator's name next to "Gameplay credit" and click Set, then run Upload again.`));
  plan.skipped.forEach((s) => log(`  skipped: ${s}`));
  unfinished.forEach((n) => log(`  skipped: ${n}: its videos weren't all finished (no vidauto-done.txt: an export was probably cancelled or ` +
    "failed), so none of it is uploaded. Finish or remake it; or, to upload what's there anyway, create that file (Terminal: touch it)"));
  if (!items.length) {
    // say why, so "nothing to upload" doesn't look like the upload did nothing
    const why = [];
    if (missing.size) why.push(`set the gameplay credit for ${[...missing].join(", ")} in the panel`);
    if (plan.skipped.some((x) => /too soon|already past/.test(x))) why.push("some videos are due too soon to schedule (post those by hand)");
    if (plan.items.length && !room) why.push(`the daily limit of ${limits[platform]} is used up`);
    return `Nothing to upload${why.length ? ": " + why.join("; ") : " (everything is already scheduled)"}.`;
  }

  // YouTube already said "limit reached" today: don't try again until tomorrow
  if (record.limitSeen && record.limitSeen[platform] === today && items.length) {
    log(`YouTube's daily upload limit was reached earlier today; the ${items.length} waiting video(s) go up on the next run tomorrow.`);
    return `YouTube's daily limit was already reached today; ${items.length} video(s) wait for tomorrow.`;
  }
  const pause = Number(limits.pauseMinutes === undefined ? DEFAULT_PAUSE_MINUTES : limits.pauseMinutes);

  let done = 0;
  const remember = (item, note) => {
    record.uploads.push({ key: item.key, when: new Date(item.when).toISOString(), at: new Date().toISOString(), ...(note ? { note } : {}) });
    writeText(UPLOADS_FILE, JSON.stringify(record, null, 2));
  };
  const limitStop = (left) => {
    record.limitSeen = { ...(record.limitSeen || {}), [platform]: today };
    writeText(UPLOADS_FILE, JSON.stringify(record, null, 2));
    log(`YouTube's daily upload limit reached after ${done} upload(s) this run; ${left} waiting video(s) go up on the next run (tomorrow).`);
    return `YouTube's daily limit reached after ${done}; ${left} video(s) wait for tomorrow.`;
  };

  if (review) {
    // test: one video, filled in, you click Schedule
    const item = items[0];
    log(`${item.file} -> ${U.studioDate(item.when)} ${U.studioTime(item.when)}`);
    const site = { facebook: "Business Suite", tiktok: "TikTok Studio", youtube: "YouTube" }[platform];
    try {
      if (platform === "facebook") facebook(item, true);
      else if (platform === "tiktok") tiktok(item, true);
      else youtubeFolder([item], remember, true); // the same way as a full run, stopping before "Schedule"
      remember(item, "test: you click Schedule");
      log(`=== TEST done: waiting for you to click Schedule in the open ${site} tab.`);
      return `Test: everything is filled in on ${site}; check it and click Schedule in the open tab.`;
    } catch (e) {
      if (e instanceof UploadLimit) return limitStop(items.length);
      if (e instanceof AfterFilePicked) remember(item, "failed partway: finish by hand");
      log(`  FAILED: ${e.message}`);
      return `Stopped: ${e.message.split("\n")[0]}`;
    }
  }

  // Facebook and TikTok: one video at a time
  if (platform === "facebook" || platform === "tiktok") {
    const name = platform === "facebook" ? "Facebook" : "TikTok";
    const where = platform === "facebook" ? "The Business Suite tab is left open; check Planner" : "The TikTok tab is left open; check your posts in TikTok Studio";
    for (const item of items) {
      if (exists(STOP_FILE)) {
        log(`STOPPED by you after ${done} of ${items.length}.`);
        return `Stopped by you after ${done} of ${items.length}.`;
      }
      log(`--- ${item.folder}: ${item.file} -> ${U.studioDate(item.when)} ${fbTime(item.when)}`);
      try {
        if (platform === "facebook") facebook(item, false);
        else tiktok(item, false);
        remember(item);
        done++;
      } catch (e) {
        if (e instanceof StopRequested) {
          log(`STOPPED by you after ${done} of ${items.length}.`);
          return `Stopped by you after ${done} of ${items.length}.`;
        }
        if (e instanceof AfterFilePicked) remember(item, `pressed Schedule but not confirmed: check ${name}`);
        log(`  FAILED: ${e.message}`);
        log(`STOPPED so nothing gets posted twice or at the wrong time. ${where}, then run again.`);
        return `Stopped after ${done} of ${items.length}: ${e.message.split("\n")[0]}`;
      }
    }
    log(`=== Done: ${done} of ${items.length} scheduled on ${platform}`);
    return `Done: ${done} of ${items.length} scheduled on ${name}.`;
  }

  // one date folder at a time: upload its videos together, then fill in and schedule each
  const groups = [];
  for (const item of items) {
    const g = groups[groups.length - 1];
    if (g && g[0].folder === item.folder) g.push(item);
    else groups.push([item]);
  }
  for (const [n, group] of groups.entries()) {
    if (n > 0 && pause > 0) {
      log(`  waiting ${pause} minute(s) before the next folder...`);
      nap(pause * 60);
    }
    if (exists(STOP_FILE)) {
      log(`STOPPED by you after ${done} of ${items.length}.`);
      return `Stopped by you after ${done} of ${items.length}.`;
    }
    log(`--- ${group[0].folder}: uploading ${group.length} video(s) together`);
    try {
      done += youtubeFolder(group, remember);
    } catch (e) {
      done += e.scheduled || 0;
      if (e instanceof UploadLimit) {
        log(`  ${e.message}`);
        return limitStop(items.length - done);
      }
      if (e instanceof StopRequested) {
        log(`STOPPED by you after ${done} of ${items.length}.${e.message.replace(/^Stopped by you/, "")}`);
        return `Stopped by you after ${done} of ${items.length}.`;
      }
      log(`  FAILED: ${e.message}`);
      log("STOPPED so nothing gets posted twice or at the wrong time. Check YouTube Studio, then run again.");
      return `Stopped after ${done} of ${items.length}: ${e.message.split("\n")[0]}`;
    }
  }
  const extra = plan.skipped.length ? ` (${plan.skipped.length} skipped, see the log)` : "";
  log(`=== Done: ${done} of ${items.length} scheduled on ${platform}${extra}`);
  return `Done: ${done} of ${items.length} scheduled on ${platform}${extra}.`;
}
