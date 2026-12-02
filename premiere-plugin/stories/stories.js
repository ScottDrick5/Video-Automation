// VidAuto Stage 0: Reddit story -> ChatGPT script and title -> voiceover download -> date folder.
// Runs on the Mac (JavaScript for Automation) and drives Google Chrome directly (no mouse clicks), which needs
// Chrome's View > Developer > Allow JavaScript from Apple Events.
// Run with: osascript -l JavaScript stories.js <how many stories> <folder this file is in>

ObjC.import("Foundation");
const app = Application.currentApplication();
app.includeStandardAdditions = true;

const HOME = ObjC.unwrap($.NSHomeDirectory());
const AITA_DIR = "/Users/drick/Documents/AITA";
const CLIPS_DIR = AITA_DIR + "/New Video Clips";
const USED_FILE = AITA_DIR + "/vidauto-stories.json"; // stories already made, so none is used twice
const LOG_FILE = AITA_DIR + "/vidauto-stories-log.txt";
const TOPICS_FILE = AITA_DIR + "/vidauto-topics.json"; // optional: { "enabled": false } or { "words": [...], "boost": 1.3 }
const MY_PROMPT = AITA_DIR + "/chatgpt-prompt.txt"; // your own copy of the prompt, if you want to change it
const DOWNLOADS = HOME + "/Downloads";
const SUBREDDIT = "BestofRedditorUpdates";
const TITLE_QUESTION = "Can you give me a good, few-word title for this script?";
const VOICES = { female: "Juniper", male: "Ember" };
const KNOWN_VOICES = ["Juniper", "Ember", "Breeze", "Cove", "Maple", "Sol", "Spruce", "Arbor", "Vale"];

let R = null; // story-rules.js
const chrome = Application("Google Chrome");

class LimitReached extends Error {}
class StopRequested extends Error {}
class ChatGPTNotReady extends Error {} // ChatGPT's page isn't usable, so every story would fail the same way

const STOP_FILE = "/Users/Shared/VidAuto/stop.txt"; // the panel's Stop button writes this
// ChatGPT's message box (they rename it now and then, so several ways of finding it)
const EDITOR = '#prompt-textarea, textarea[name="prompt-textarea"], div.ProseMirror[contenteditable="true"], form [contenteditable="true"], main form textarea';
// Page code that finds the message box at the bottom: tries the names in order, and never picks an editable
// box inside the chat itself (ChatGPT can show the script in an editable "writing block").
const FIND_EDITOR_JS = `function findEditor() {
    const names = ${JSON.stringify(EDITOR.split(", "))};
    const inChat = (e) => e.closest('[data-message-author-role], [data-turn], article, [data-testid^="conversation-turn"], [class*="canvas" i], [class*="writing" i]');
    const seen = new Set();
    const boxes = [];
    for (const sel of names) for (const e of document.querySelectorAll(sel)) {
      if (seen.has(e) || !e.getClientRects().length) continue;
      seen.add(e);
      boxes.push(e);
    }
    // The "Ask anything" box is the lowest one on the screen; script blocks in the chat are above it
    const lowest = (list) => list.sort((x, y) => y.getBoundingClientRect().bottom - x.getBoundingClientRect().bottom)[0] || null;
    const ask = boxes.filter((e) => /ask anything|message chatgpt/i.test((e.getAttribute("aria-label") || "") + " " +
      (e.getAttribute("placeholder") || "") + " " + (e.getAttribute("data-placeholder") || "") +
      " " + ((e.querySelector("[data-placeholder]") || {}).getAttribute ? e.querySelector("[data-placeholder]").getAttribute("data-placeholder") : "")));
    return lowest(ask) || lowest(boxes.filter((e) => !inChat(e))) || lowest(boxes);
  }`;

// Like delay(), but stops the run as soon as you press Stop (checks four times a second)
function wait(seconds) {
  const end = Date.now() + seconds * 1000;
  for (;;) {
    if (exists(STOP_FILE)) throw new StopRequested("Stopped by you");
    const left = end - Date.now();
    if (left <= 0) return;
    $.NSThread.sleepForTimeInterval(Math.min(0.25, left / 1000));
  }
}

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

// Chrome can take a moment to list a new window or tab (right after the last story's tab closed, asking for it too
// soon fails with "Invalid index" / "Can't get object"), so wait a little and try again before giving up.
function openTab(url) {
  let last = null;
  for (let attempt = 1; attempt <= 6; attempt++) {
    try {
      if (!chrome.windows().length) {
        chrome.Window().make();
        wait(1.5);
      }
      const w = chrome.windows[0];
      w.tabs.push(chrome.Tab({ url }));
      wait(0.5);
      const t = w.tabs[w.tabs.length - 1];
      const id = t.id();
      w.activeTabIndex = w.tabs.length; // keep it the visible tab: some pages only work when shown
      waitLoaded(id);
      return id;
    } catch (e) {
      if (e instanceof StopRequested) throw e;
      last = e;
      wait(2);
    }
  }
  throw last;
}

function showTab(id) {
  const { w, index } = findTab(id);
  w.activeTabIndex = index;
}

function closeTab(id) {
  try {
    findTab(id).t.close();
  } catch (e) {
    // already closed
  }
}

function waitLoaded(id, seconds = 60) {
  const end = Date.now() + seconds * 1000;
  wait(1);
  while (Date.now() < end && findTab(id).t.loading()) wait(0.5);
  wait(1);
}

// Run JavaScript in the tab; the code's value comes back as a string.
function js(id, code) {
  const r = findTab(id).t.execute({ javascript: code });
  return r === undefined || r === null ? "" : String(r);
}

// Run a promise-returning function in the page and wait for its JSON result.
function jsAsync(id, fnSource, seconds = 60) {
  js(id, `window.__vaR = ""; Promise.resolve().then(${fnSource}).then(
    (v) => { window.__vaR = JSON.stringify({ ok: v }); },
    (e) => { window.__vaR = JSON.stringify({ err: String(e) }); }); "started"`);
  const end = Date.now() + seconds * 1000;
  while (Date.now() < end) {
    wait(1);
    const r = js(id, "window.__vaR || ''");
    if (r) {
      const o = JSON.parse(r);
      if (o.err) throw new Error(o.err);
      return o.ok;
    }
  }
  throw new Error("timed out waiting for the page");
}

// ------------------------------------------------------------------ Reddit

function redditPosts() {
  const id = openTab(`https://www.reddit.com/r/${SUBREDDIT}/`);
  try {
    return jsAsync(id, `() => fetch("/r/${SUBREDDIT}/top.json?t=week&limit=100&raw_json=1", { credentials: "include" })
      .then((r) => r.json())
      .then((j) => j.data.children.map((c) => c.data).map((d) => ({
        id: d.id, title: d.title, score: d.score, created: d.created_utc, over18: d.over_18,
        stickied: d.stickied, distinguished: d.distinguished, flair: d.link_flair_text,
        text: d.selftext, url: "https://www.reddit.com" + d.permalink })))`, 90);
  } finally {
    closeTab(id);
  }
}

// ------------------------------------------------------------------ ChatGPT

// ChatGPT's messages (they rename these now and then, so several ways of finding them)
const TURNS_JS = `function turns(role) {
    for (const sel of ['[data-message-author-role="' + role + '"]', '[data-turn="' + role + '"]',
      'article[data-testid^="conversation-turn"] [data-message-author-role="' + role + '"]']) {
      const found = [...document.querySelectorAll(sel)];
      if (found.length) return found;
    }
    if (role === "assistant") return [...document.querySelectorAll(".agent-turn, .markdown.prose")];
    return [];
  }`;

const STATE_JS = `(function (sentEnd) {
  ${TURNS_JS}
  ${FIND_EDITOR_JS}
  const msgs = turns("assistant");
  const last = msgs[msgs.length - 1];
  let text = last ? last.innerText : "";
  let n = msgs.length;
  let how = "reply boxes";
  let seen = false;
  // Fallback when ChatGPT's reply boxes can't be found: the page text after the end of what we sent.
  // Matched on letters and digits only, since ChatGPT can show your message with different spaces and line breaks.
  if (!n && sentEnd) {
    const main = (document.querySelector("main") || document.body).innerText;
    const squash = (s) => {
      let out = "";
      const at = [];
      for (let i = 0; i < s.length; i++) if (/[\\p{L}\\p{N}]/u.test(s[i])) { out += s[i].toLowerCase(); at.push(i); }
      return { out, at };
    };
    const key = squash(sentEnd).out.slice(-40);
    const page = squash(main);
    const k = key ? page.out.lastIndexOf(key) : -1;
    if (k < 0) {
      // a long message is shown cut short with "Show more": open it so its end can be found (it may appear late)
      for (const b of document.querySelectorAll("main button")) if (/^show (more|full)/i.test(b.innerText.trim())) b.click();
    } else {
      const after = page.at[k + key.length - 1] + 1;
      text = main.slice(after).replace(/^[^\\n]*/, "").replace(/^\\s*(ChatGPT said:?|Thought for[^\\n]*)\\s*\\n/gi, "")
        .replace(/\\n[^\\n]*(ChatGPT can make mistakes|Ask anything|Message ChatGPT)[\\s\\S]*$/i, "").trim();
      n = text.length > 20 ? 1 : 0;
      how = "page text";
    }
    seen = k >= 0;
  }
  const stop = !!document.querySelector('[data-testid="stop-button"], button[aria-label="Stop streaming"], button[aria-label="Stop generating"]');
  return JSON.stringify({ n, how, seen, users: turns("user").length, stop, text,
    editor: !!findEditor(), url: location.href, body: document.body.innerText.slice(-1500) });
})`;

// What the page is made of, saved to a file when the reply can't be found (so the next fix isn't a guess)
const PAGE_INFO_JS = `(function () {
  const out = [];
  for (const a of ["data-message-author-role", "data-turn", "data-testid", "data-message-id"]) {
    const vals = [...new Set([...document.querySelectorAll("[" + a + "]")].map((e) => e.getAttribute(a)))].slice(0, 40);
    out.push(a + ": " + vals.join(" | "));
  }
  const big = [...document.querySelectorAll("main div, main article, main section")]
    .filter((e) => e.innerText && e.innerText.length > 400 && e.children.length < 40).slice(-8)
    .map((e) => e.tagName + " class=" + String(e.className).slice(0, 120) + " attrs=" +
      [...e.attributes].map((x) => x.name).join(",") + " text=" + e.innerText.slice(0, 80).replace(/\\n/g, " "));
  return out.join("\\n") + "\\n--- big blocks:\\n" + big.join("\\n") + "\\n--- page ends with:\\n" + document.body.innerText.slice(-1500);
})()`;

function chatState(id, sentEnd = "") {
  return JSON.parse(js(id, `${STATE_JS}(${JSON.stringify(sentEnd)})`) || "{}");
}

function savePageInfo(id) {
  const file = AITA_DIR + "/vidauto-chatgpt-page.txt";
  try {
    writeText(file, js(id, PAGE_INFO_JS) || "(nothing)");
    log(`  saved what ChatGPT's page looks like in ${file}; please send that file`);
  } catch (e) {
    // only a help for fixing things
  }
}

function waitForEditor(id) {
  const end = Date.now() + 60000;
  let st = {};
  while (Date.now() < end) {
    st = chatState(id);
    if (st.editor) return;
    wait(1);
  }
  const page = String(st.body || "").replace(/\s+/g, " ").trim().slice(0, 300);
  throw new ChatGPTNotReady(`ChatGPT's message box didn't appear (page: ${st.url || "?"}; it shows: "${page}"). ` +
    "Check that you're signed in to chatgpt.com in Chrome and that no pop-up is covering the page");
}

// Send a message and return ChatGPT's complete reply.
// ready(reply) says whether the reply is the real answer (not "Thinking..."); ask keeps waiting until it is.
function ask(id, text, ready) {
  showTab(id);
  const before = chatState(id).n || 0;
  const typed = Number(js(id, `(function (text) {
    ${FIND_EDITOR_JS}
    const ed = findEditor();
    if (!ed) return "-1";
    ed.focus();
    if (ed.tagName === "TEXTAREA") {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(ed, text);
      ed.dispatchEvent(new Event("input", { bubbles: true }));
    } else {
      document.execCommand("selectAll", false, null);
      document.execCommand("insertText", false, text);
    }
    const r = ed.getBoundingClientRect();
    window.__vaBox = ed.tagName.toLowerCase() + (ed.id ? "#" + ed.id : "") + " at " + Math.round(r.top) + "-" + Math.round(r.bottom) +
      " of " + window.innerHeight;
    return String((ed.value || ed.innerText || "").length);
  })(${JSON.stringify(text)})`));
  log(`  typed into: ${js(id, "window.__vaBox || ''")}`);
  if (typed < text.length * 0.8) {
    // fall back to pasting
    js(id, `(function (text) {
      ${FIND_EDITOR_JS}
    const ed = findEditor();
      ed.focus();
      const dt = new DataTransfer();
      dt.setData("text/plain", text);
      ed.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
    })(${JSON.stringify(text)})`);
  }
  wait(1.5);
  // Press the send button; ChatGPT renames it now and then, so look for any button that says "send". If there
  // isn't one, press Enter in the message box. Sent = your message shows up in the chat.
  const userCount = () => chatState(id).users || 0;
  const usersBefore = userCount();
  let sent = "";
  for (let i = 0; i < 10 && sent !== "sent"; i++) {
    sent = js(id, `(function () {
      const all = [...document.querySelectorAll("button")];
      const say = (b) => ((b.getAttribute("data-testid") || "") + " " + (b.getAttribute("aria-label") || "") + " " + (b.id || "")).toLowerCase();
      const b = document.querySelector('[data-testid="send-button"], #composer-submit-button, button[aria-label="Send prompt"]') ||
        all.find((x) => /send|submit/.test(say(x)) && !/voice|dictat|feedback/.test(say(x)));
      if (!b) return "no button";
      if (b.disabled) return "disabled";
      b.click();
      return "sent";
    })()`);
    if (sent === "no button" && i >= 2) {
      js(id, `(function () {
        ${FIND_EDITOR_JS}
    const ed = findEditor();
        if (!ed) return;
        ed.focus();
        for (const type of ["keydown", "keypress", "keyup"]) {
          ed.dispatchEvent(new KeyboardEvent(type, { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true }));
        }
      })()`);
      wait(2);
      if (userCount() > usersBefore) sent = "sent";
    }
    if (sent !== "sent") wait(1);
  }
  if (sent !== "sent") {
    const info = js(id, `(function () {
      ${FIND_EDITOR_JS}
    const ed = findEditor();
      const labels = [...document.querySelectorAll("form button, footer button, [class*=composer] button")]
        .map((b) => b.getAttribute("data-testid") || b.getAttribute("aria-label") || b.innerText.trim()).filter(Boolean).slice(0, 15);
      return "message box: " + (ed ? ed.tagName.toLowerCase() + (ed.id ? "#" + ed.id : "") + " with " + (ed.value || ed.innerText || "").length +
        " characters typed" : "none") + "; buttons near it: " + (labels.join(", ") || "none");
    })()`);
    throw new ChatGPTNotReady(`Couldn't press ChatGPT's send button (${sent}; ${info})`);
  }

  // Make sure ChatGPT really took the message: its box empties when it does. If the text is still sitting there
  // (the click didn't land, e.g. ChatGPT was still busy or a banner was in the way), press send again, then Return.
  const leftInBox = () => Number(js(id, `(function () {
    ${FIND_EDITOR_JS}
    const ed = findEditor();
    return String(ed ? (ed.value || ed.innerText || "").trim().length : 0);
  })()`)) || 0;
  const stillThere = () => leftInBox() > Math.min(20, text.length * 0.5);
  const tookIt = () => {
    for (let i = 0; i < 6; i++) {
      wait(1);
      if (!stillThere()) return true;
    }
    return false;
  };
  if (!tookIt()) {
    log("  the message is still in ChatGPT's box; pressing send again...");
    js(id, `(function () {
      const b = document.querySelector('[data-testid="send-button"], #composer-submit-button, button[aria-label="Send prompt"]');
      if (b && !b.disabled) b.click();
    })()`);
    if (!tookIt()) {
      log("  still not sent; pressing Return in the box...");
      showTab(id);
      js(id, `(function () { ${FIND_EDITOR_JS} const ed = findEditor(); if (ed) ed.focus(); })()`);
      wait(0.5);
      Application("System Events").keyCode(36); // Return, with the real keyboard
      if (!tookIt()) {
        throw new ChatGPTNotReady("The message was typed into ChatGPT's box but wouldn't send (it's still in the box). " +
          "Check the ChatGPT tab for a pop-up or banner in the way");
      }
    }
  }

  // wait for the reply to start...
  log("  sent; waiting for ChatGPT's reply...");
  const sentEnd = text.trim().slice(-200);
  const started = (st) => (st.how === "page text" ? st.n > 0 : st.n > before);
  let end = Date.now() + 120000;
  let s = chatState(id, sentEnd);
  let note = Date.now() + 30000;
  const infoAt = Date.now() + 45000;
  let infoSaved = false;
  while (!started(s) && Date.now() < end) {
    if (R.isLimitMessage(s.body)) throw new LimitReached("ChatGPT says the message limit was reached");
    wait(2);
    s = chatState(id, sentEnd);
    if (!infoSaved && Date.now() > infoAt) {
      savePageInfo(id);
      infoSaved = true;
    }
    if (Date.now() > note) {
      log(`  still waiting for the reply to show (replies found: ${s.n}, your messages: ${s.users}, ` +
        `end of your message on the page: ${s.seen ? "yes" : "no"}, ChatGPT writing: ${s.stop ? "yes" : "no"})`);
      note = Date.now() + 30000;
    }
  }
  if (!started(s)) {
    if (R.isLimitMessage(s.body)) throw new LimitReached("ChatGPT says the message limit was reached");
    if (!infoSaved) savePageInfo(id);
    const page = String(s.body || "").replace(/\s+/g, " ").trim().slice(-300);
    throw new ChatGPTNotReady(`Couldn't see ChatGPT's reply within 2 minutes (replies found: ${s.n}, your messages: ${s.users}; ` +
      `the page ends with: "${page}")`);
  }
  // ...and to finish (not writing any more: text unchanged for 6 seconds, or 20 seconds if a Stop button still shows)
  end = Date.now() + 10 * 60000;
  let lastText = "";
  let steady = 0;
  let nextNote = Date.now() + 30000;
  if (s.how === "page text") log("  (reading the reply from the page text)");
  while (Date.now() < end) {
    wait(2);
    s = chatState(id, sentEnd);
    if (s.text && s.text === lastText) steady++;
    else steady = 0;
    lastText = s.text;
    if (steady >= (s.stop ? 10 : 3) && (!ready || ready(lastText) || steady >= 60)) break;
    if (Date.now() > nextNote) {
      log(`  ChatGPT is writing... (${lastText.length} characters so far)`);
      nextNote = Date.now() + 30000;
    }
  }
  if (R.isLimitMessage(lastText)) throw new LimitReached("ChatGPT says the message limit was reached");
  if (!lastText) throw new Error("ChatGPT's reply was empty");
  if (ready && !ready(lastText)) {
    throw new Error(`ChatGPT's reply doesn't look finished: "${lastText.replace(/\s+/g, " ").slice(0, 150)}"`);
  }
  return lastText;
}

// ------------------------------------------------------------------ AI Voice Saver player

// Page code shared by the player functions: finds the first voiceover player (under the script reply),
// looking inside extension "shadow" parts of the page too.
const PLAYER_JS = `
  const VOICES = ${JSON.stringify(KNOWN_VOICES)};
  function everything(root) {
    const out = [];
    const walk = (r) => { for (const e of r.querySelectorAll("*")) { out.push(e); if (e.shadowRoot) walk(e.shadowRoot); } };
    walk(root);
    return out;
  }
  function visible(e) { const b = e.getBoundingClientRect(); return b.width > 0 && b.height > 0; }
  function findPlayer() {
    const all = everything(document);
    for (const e of all) {
      if (e.closest && e.closest(${JSON.stringify(EDITOR)})) continue;
      let voice = null;
      if (e.tagName === "SELECT") {
        const opt = [...e.options].find((o) => VOICES.includes(o.text.trim()));
        if (opt) voice = e.options[e.selectedIndex] ? e.options[e.selectedIndex].text.trim() : opt.text.trim();
      } else if (e.children.length === 0 && VOICES.includes((e.textContent || "").trim())) {
        voice = e.textContent.trim();
      }
      if (!voice || !visible(e)) continue;
      // the player: the nearest box around the voice button that has the audio or its "0:00 / 6:10" time
      let box = null;
      let up = e;
      for (let i = 0; i < 8 && up.parentElement && !box; i++) {
        up = up.parentElement;
        if (up.querySelector("audio") || /\\d+:\\d\\d\\s*\\/\\s*\\d+:\\d\\d/.test(up.innerText || "")) box = up;
      }
      if (!box) box = (e.parentElement && e.parentElement.parentElement) || e.parentElement || e;
      return { el: e, voice, box };
    }
    return null;
  }`;

function playerInfo(id) {
  return JSON.parse(js(id, `(function () { ${PLAYER_JS}
    const p = findPlayer();
    if (!p) return JSON.stringify(null);
    const m = (p.box.innerText || "").match(/\\/\\s*(\\d+):(\\d\\d)/);
    return JSON.stringify({ voice: p.voice, seconds: m ? Number(m[1]) * 60 + Number(m[2]) : 0 });
  })()`) || "null");
}

function waitForPlayer(id, voice, seconds) {
  const end = Date.now() + seconds * 1000;
  let p = null;
  while (Date.now() < end) {
    p = playerInfo(id);
    if (p && (!voice || p.voice === voice)) return p;
    wait(2);
  }
  return p;
}

// Switch the player to the wanted voice, then reload so the extension makes that voiceover.
function chooseVoice(id, voice) {
  let p = waitForPlayer(id, null, 60);
  if (!p) throw new Error("The AI Voice Saver player didn't appear under the reply");
  if (p.voice === voice) return;
  log(`  switching the voice from ${p.voice} to ${voice}`);
  const first = js(id, `(function (want) { ${PLAYER_JS}
    const p = findPlayer();
    if (!p) return "no player";
    if (p.el.tagName === "SELECT") {
      const opt = [...p.el.options].find((o) => o.text.trim() === want);
      if (!opt) return "no option";
      p.el.value = opt.value;
      p.el.dispatchEvent(new Event("input", { bubbles: true }));
      p.el.dispatchEvent(new Event("change", { bubbles: true }));
      return "set";
    }
    (p.el.closest("button, [role=button]") || p.el).click();
    return "opened";
  })(${JSON.stringify(voice)})`);
  if (first === "opened") {
    wait(1);
    const picked = js(id, `(function (want) { ${PLAYER_JS}
      const p = findPlayer();
      const choice = everything(document).find((e) => e !== (p && p.el) && e.children.length === 0 &&
        (e.textContent || "").trim() === want && visible(e));
      if (!choice) return "not in the list";
      (choice.closest("button, [role=option], [role=menuitem], li") || choice).click();
      return "set";
    })(${JSON.stringify(voice)})`);
    if (picked !== "set") throw new Error(`Couldn't choose ${voice} in the voice list (${picked})`);
  } else if (first !== "set") {
    throw new Error(`Couldn't change the voice (${first})`);
  }
  wait(1);
  js(id, "location.reload(); 'ok'");
  waitLoaded(id);
  p = waitForPlayer(id, voice, 120);
  if (!p || p.voice !== voice) throw new Error(`After reloading, the player shows ${p ? p.voice : "nothing"} instead of ${voice}`);
}

function clickDownload(id) {
  const r = js(id, `(function () { ${PLAYER_JS}
    const p = findPlayer();
    if (!p) return "no player";
    const btns = everything(p.box).filter((e) => /^(BUTTON|A)$/.test(e.tagName) || e.getAttribute("role") === "button");
    const byName = btns.find((b) => b.hasAttribute("download") ||
      /download|save/i.test((b.getAttribute("aria-label") || "") + " " + (b.getAttribute("title") || "") + " " + (b.textContent || "")));
    const b = byName || btns[btns.length - 1];
    if (!b) return "no button";
    b.click();
    return "clicked";
  })()`);
  if (r !== "clicked") throw new Error(`Couldn't click the download button (${r})`);
}

// ------------------------------------------------------------------ Downloads

function voiceoverFiles() {
  const out = sh(`stat -f '%m|%z|%N' ${q(DOWNLOADS)}/chatgpt-* 2>/dev/null || true`);
  return out.split(/\r?\n/).filter((l) => l).map((l) => {
    const [m, z, ...rest] = l.split("|");
    const path = rest.join("|");
    return { mtime: Number(m), size: Number(z), path, name: path.split("/").pop() };
  }).filter((f) => R.isVoiceoverFile(f.name));
}

// The new voiceover in Downloads, once it has finished downloading.
function waitForDownload(sinceSeconds, seconds = 300) {
  const end = Date.now() + seconds * 1000;
  let last = null;
  let steady = 0;
  while (Date.now() < end) {
    wait(2);
    const fresh = voiceoverFiles().filter((f) => f.mtime >= sinceSeconds - 5).sort((a, b) => b.mtime - a.mtime)[0];
    if (!fresh || fresh.size === 0) continue;
    if (last && last.path === fresh.path && last.size === fresh.size) steady++;
    else steady = 0;
    last = fresh;
    if (steady >= 2) return fresh;
  }
  throw new Error("No voiceover showed up in Downloads within 5 minutes");
}

// ------------------------------------------------------------------ one story

function makeStory(post, folder, prompt) {
  log(`Story for ${folder}: "${post.title}" (${post.score} upvotes)`);
  log(`  ${post.url}`);
  const story = R.cleanPostText(post.text);
  const id = openTab("https://chatgpt.com/");
  try {
    waitForEditor(id);
    log(`  sending your prompt with the story (${R.wordCount(story)} words)...`);
    const script = ask(id, `${prompt}\n\n${post.title}\n\n${story}`, (t) => !!R.perspectiveOf(t));
    const who = R.perspectiveOf(script);
    if (!who) throw new Error('ChatGPT\'s reply has no "Perspective: Male/Female" line');
    const voice = VOICES[who];
    log(`  script written; perspective ${who}, so the voice is ${voice}`);

    log("  asking for a title...");
    const title = R.favoriteTitle(ask(id, TITLE_QUESTION, (t) => !!R.favoriteTitle(t)));
    if (!title) throw new Error("Couldn't read a title from ChatGPT's answer");
    log(`  title: ${title}`);
    const flagged = R.flaggedTitleWord(title);
    if (flagged) log(`  CHECK TITLE: "${title}" has the word "${flagged}", which may get the video held back from recommendations. Change title.txt in ${folder} before making the video if you want.`);

    chooseVoice(id, voice);
    const ready = waitForPlayer(id, voice, 180);
    if (ready && ready.seconds) log(`  voiceover ready (${Math.floor(ready.seconds / 60)}:${String(ready.seconds % 60).padStart(2, "0")})`);
    const since = Math.floor(Date.now() / 1000);
    log("  downloading the voiceover...");
    clickDownload(id);
    const file = waitForDownload(since);
    const got = R.voiceOfFile(file.name);
    if (got && got !== voice.toLowerCase()) log(`  WARNING: the file says ${got}, expected ${voice}`);

    const dir = `${CLIPS_DIR}/${folder}`;
    sh(`mkdir -p ${q(dir)} && mv -n ${q(file.path)} ${q(dir + "/")}`);
    writeText(`${dir}/title.txt`, title + "\n");
    log(`  saved ${file.name} and title.txt in ${folder}`);
    return { title, voice, file: file.name, flagged };
  } finally {
    closeTab(id);
  }
}

// ------------------------------------------------------------------ main

function run(argv) {
  const asked = Number(argv[0]) || 0; // 0 = this week's missing dates (Monday to Sunday)
  const here = argv[1] || ".";
  R = eval(`(function () { var module = { exports: {} }; ${readText(here + "/story-rules.js")}
    return module.exports; })()`);
  const prompt = (readText(MY_PROMPT) || readText(here + "/chatgpt-prompt.txt") || "").trim();
  if (!prompt) return "Couldn't find the ChatGPT prompt (chatgpt-prompt.txt).";

  const usedData = JSON.parse(readText(USED_FILE) || '{"stories":[]}');
  const used = new Set(usedData.stories.map((s) => s.id));
  const taken = new Set(ObjC.deepUnwrap($.NSFileManager.defaultManager.contentsOfDirectoryAtPathError(CLIPS_DIR, null)) || []);
  const dates = asked ? R.nextFreeDates(new Date(), taken, asked) : R.weekBatch(new Date(), taken);
  const count = dates.length;

  log("(Get Stories version 12-02a)");
  log(`=== Getting ${count} stor${count === 1 ? "y" : "ies"} for ${dates.join(", ")}`);
  let posts;
  try {
    posts = redditPosts();
  } catch (e) {
    return `Couldn't read Reddit: ${e.message}`;
  }
  // topic preference: titles with wedding / left-out / fairness words count a little more than their upvotes
  let topics = { words: R.TOPIC_WORDS, boost: R.TOPIC_BOOST };
  try {
    const mine = JSON.parse(readText(TOPICS_FILE) || "{}");
    if (mine.enabled === false) topics = null;
    else {
      if (Array.isArray(mine.words) && mine.words.length) topics.words = mine.words.map((w) => String(w).toLowerCase());
      if (Number(mine.boost) > 0) topics.boost = Number(mine.boost);
    }
  } catch (e) {
    log(`  (couldn't read ${TOPICS_FILE}: ${e.message}; using the usual topics)`);
  }
  const { picked, skipped } = R.pickStories(posts, used, count * 2, Date.now() / 1000, topics);
  if (topics) {
    const liked = picked.filter((p) => R.topicWord(p.title, topics.words));
    log(`  topic preference on (x${topics.boost}): ${liked.length} of ${picked.length} usable stories match${liked.length ? " (" + liked.slice(0, 5).map((p) => R.topicWord(p.title, topics.words)).join(", ") + ")" : ""}`);
  }
  log(`Reddit: ${posts.length} posts this week, ${picked.length} usable (skipped ${skipped.length})`);
  skipped.slice(0, 15).forEach((s) => log(`  skipped "${s.post.title.slice(0, 70)}": ${s.reason}`));

  // the top stories go to Friday, Saturday and Monday: fill those dates first, then the rest in order
  const order = R.bestDaysFirst(dates);
  if (order.join() !== dates.join()) log(`  the top stories go to Friday, Saturday and Monday: filling ${order.join(", ")} in that order`);

  let made = 0;
  let next = 0;
  const flaggedTitles = [];
  const checkTitles = () => (flaggedTitles.length ? ` CHECK TITLES: ${flaggedTitles.join(", ")}.` : "");
  for (const folder of order) {
    if (exists(STOP_FILE)) {
      log(`STOPPED by you after ${made} of ${count} stories.`);
      return `Stopped by you after ${made} of ${count} stories.${checkTitles()}`;
    }
    let done = false;
    let attempt = 0; // tries at the current story
    while (!done && (attempt > 0 || next < picked.length)) {
      const post = picked[attempt > 0 ? next - 1 : next++];
      attempt++;
      try {
        const r = makeStory(post, folder, prompt);
        usedData.stories.push({ id: post.id, redditTitle: post.title, url: post.url, folder, title: r.title, voice: r.voice, made: new Date().toISOString() });
        writeText(USED_FILE, JSON.stringify(usedData, null, 2));
        made++;
        if (r.flagged) flaggedTitles.push(`${folder} ("${r.title}": ${r.flagged})`);
        done = true;
      } catch (e) {
        if (e instanceof StopRequested) {
          log(`STOPPED by you after ${made} of ${count} stories.`);
          return `Stopped by you after ${made} of ${count} stories.${checkTitles()}`;
        }
        if (e instanceof ChatGPTNotReady) {
          log(`STOPPED: ${e.message}. Made ${made} of ${count}.`);
          return `Stopped: ChatGPT wasn't ready (see the log) after ${made} of ${count} stories.${checkTitles()}`;
        }
        if (e instanceof LimitReached) {
          log(`STOPPED: ${e.message}. Made ${made} of ${count}. Run again after the limit resets.`);
          return `Stopped: ChatGPT limit reached after ${made} of ${count} stories.${checkTitles()}`;
        }
        // Chrome not ready for a new tab (the story itself is fine): try this same story again, up to 3 times
        if (attempt < 3 && /invalid index|can.t get object/i.test(String(e.message))) {
          log(`  ${e.message}: Chrome wasn't ready. Trying this story again...`);
          wait(5);
          continue;
        }
        attempt = 0;
        log(`  FAILED: ${e.message}. Trying the next story.`);
      }
    }
    if (!done) {
      log("Ran out of usable stories on Reddit this week.");
      break;
    }
  }
  log(`=== Done: ${made} of ${count} stories ready.${checkTitles()}`);
  return `Done: ${made} of ${count} stories ready.${checkTitles()} Details in ${LOG_FILE}`;
}
