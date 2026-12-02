// Rules for Stage 0 (picking Reddit stories, reading ChatGPT's replies, naming folders). Plain JavaScript with
// no Mac or browser parts, so it can be tested with Node and loaded by stories.js on the Mac.

// Content-warning words that mean a story is skipped (violent or similar topics)
const SKIP_WARNINGS = [
  "violence", "violent", "abuse", "abusive", "assault", "death", "dying", "died", "suicide", "self harm",
  "self-harm", "murder", "kill", "rape", "sexual assault", "gore", "weapon", "gun", "stab", "shooting",
  "domestic", "strangl", "torture", "overdose",
];
// Words in a post title that mean it is skipped even without a content-warning line
const SKIP_TITLE_WORDS = ["murder", "killed", "suicide", "rape", "assault", "stabbed", "shot ", "overdose", "abuse"];

// Words in ChatGPT's title that may get a video treated as mature (fewer recommendations). The title is still
// used, but it is flagged in the log and the end-of-run message so you can change title.txt first.
const FLAG_TITLE_WORDS = [
  "abuse", "abused", "abusive", "assault", "assaulted", "rape", "raped", "molest", "kill", "killed", "killing",
  "murder", "murdered", "suicide", "dead", "death", "died", "dying", "shot", "shooting", "stab", "stabbed",
  "overdose", "beat", "beaten", "beating", "blood", "bloody", "violent", "violence", "attack", "attacked",
  "sex", "sexual", "sexy", "naked", "nude", "porn", "drugs", "drugged", "gun", "weapon", "torture", "kidnap",
  "kidnapped",
];

// The first word in a title that should be checked, or "" if none (whole words only: "skilled" isn't "kill")
function flaggedTitleWord(title) {
  const words = String(title).toLowerCase().match(/[a-z]+/g) || [];
  return FLAG_TITLE_WORDS.find((w) => words.includes(w)) || "";
}

const MIN_WORDS = 1000; // shorter posts don't make a 4-minute reel
const MAX_WORDS = 7000;

function decodeEntities(text) {
  return String(text || "")
    .replace(/&amp;#x200B;|&#x200B;|​/g, "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&");
}

// Reddit markdown -> plain story text: links become their words, formatting marks go.
function cleanPostText(markdown) {
  return decodeEntities(markdown)
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "") // images
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1") // [words](link) -> words
    .replace(/^[ \t]{0,3}#{1,6}[ \t]*/gm, "") // headings
    .replace(/(\*\*|__)(.*?)\1/g, "$2") // bold
    .replace(/(^|\s)[*_]([^*_\n]+)[*_](?=\s|$|[.,!?])/g, "$1$2") // italics
    .replace(/^[ \t]*>[ \t]?/gm, "") // quotes
    .replace(/\^\(([^)]*)\)/g, "$1")
    .replace(/\^/g, "")
    .replace(/~~(.*?)~~/g, "$1")
    .replace(/^[ \t]*[-*]{3,}[ \t]*$/gm, "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function wordCount(text) {
  return (String(text).match(/\S+/g) || []).length;
}

// The post's "Content warnings: ..." / "Trigger warning: ..." line, lower-cased ("" if none)
function contentWarnings(text) {
  const m = String(text).match(/(?:content|trigger)\s*warnings?\s*[:\-–]\s*([^\n]*)/i) || String(text).match(/\b(?:CW|TW)\s*[:\-–]\s*([^\n]*)/);
  return m ? m[1].toLowerCase() : "";
}

// Why a post can't be used, or "" if it can.
// post: { id, title, score, created (seconds), over18, stickied, distinguished, text }
function skipReason(post, used, nowSeconds) {
  if (used.has(post.id)) return "already used";
  if (post.over18) return "NSFW";
  if (post.stickied || post.distinguished) return "moderator post";
  if (nowSeconds - post.created > 7 * 24 * 3600) return "older than a week";
  const cw = contentWarnings(post.text);
  const hit = SKIP_WARNINGS.find((w) => cw.includes(w));
  if (hit) return `content warning: ${hit}`;
  const t = String(post.title).toLowerCase() + " ";
  const tHit = SKIP_TITLE_WORDS.find((w) => t.includes(w));
  if (tHit) return `title mentions "${tHit.trim()}"`;
  const words = wordCount(cleanPostText(post.text));
  if (words < MIN_WORDS) return `too short (${words} words)`;
  if (words > MAX_WORDS) return `too long (${words} words)`;
  return "";
}

// Topics that did well on TikTok (most followers per view): weddings, being left out, fairness fights, family secrets.
// A post whose title has one of these words counts as TOPIC_BOOST times its upvotes when stories are ranked
const TOPIC_WORDS = ["wedding", "bride", "groom", "bridesmaid", "exclud", "invit", "vacation", "trip", "betray", "secret", "baby", "pregnan", "birthday", "sister", "rent", "deserve"];
const TOPIC_BOOST = 1.3;

// The topic word a title has, or "" (matched at the start of a word, so "rent" doesn't match "parent")
function topicWord(title, words) {
  const t = " " + String(title).toLowerCase().replace(/[^a-z0-9' ]+/g, " ");
  return (words || TOPIC_WORDS).find((w) => t.includes(" " + w)) || "";
}

// The best usable posts, most upvoted first (topic words give a mild boost; topics = { words, boost } or null for none).
// Returns { picked: [...], skipped: [{post, reason}] }
function pickStories(posts, used, count, nowSeconds, topics) {
  const picked = [];
  const skipped = [];
  const rank = (p) => p.score * (topics && topicWord(p.title, topics.words) ? topics.boost || TOPIC_BOOST : 1);
  for (const p of [...posts].sort((a, b) => rank(b) - rank(a))) {
    if (picked.length >= count) break;
    const reason = skipReason(p, used, nowSeconds);
    if (reason) skipped.push({ post: p, reason });
    else picked.push(p);
  }
  return { picked, skipped };
}

// "Perspective: Male" / "Perspective: Female" at the start of ChatGPT's reply -> "male" / "female" / null
function perspectiveOf(reply) {
  const m = String(reply).match(/perspective\s*[:\-–]?\s*\**\s*(male|female|man|woman)/i);
  if (!m) return null;
  return /^(female|woman)$/i.test(m[1]) ? "female" : "male";
}

// The page's own labels around a reply ("ChatGPT said:", "You said:", "Thought for 5s"), which aren't ChatGPT's words
const PAGE_LABEL = /^(chatgpt|you)\s+said\s*:?$|^thought for\b.{0,30}$/i;
function withoutPageLabels(text) {
  return String(text).split(/\n/).filter((l) => !PAGE_LABEL.test(l.trim())).join("\n");
}

// ChatGPT sometimes adds its own notes to a title: "(best overall)", a star or arrow, or why it likes it ("... because
// it's short"). They aren't part of the title.
const NOTE_WORDS = /\b(best|favou?rite|pick|top|strongest|recommended|winner|choice|overall|catchy|catchiest|shortest|punchy|punchiest|hook|keeper)\b/i;
function stripNotes(text) {
  let t = String(text);
  // an arrow points at a note: drop it and everything after it
  t = t.replace(/\s*(?:\u2190|\u2192|<-+|-+>|\u2B05|\u27A1|\u{1F448}|\u{1F449})[\s\S]*$/u, "");
  // stars, ticks and other marker symbols
  t = t.replace(/[\u2B50\u{1F31F}\u2705\u2714\u2611\u{1F525}\u{1F4A5}\u{1F3C6}\uFE0F]/gu, " ");
  // notes in brackets at the end: "(best overall)", "[my pick]"
  for (let i = 0; i < 3; i++) {
    const next = t.replace(/\s*[(\[][^()\[\]]*[)\]]\s*$/, (m) => (NOTE_WORDS.test(m) ? "" : m));
    if (next === t) break;
    t = next;
  }
  // a reason after the title: "... because it's short", "... - my favorite", "... \u2014 because it hooks" (only when what's
  // left is still a title of at least two words)
  const cut = t.match(/\s+(?:because|since|as)\s+(?:it|it's|it\u2019s|this|that|the|they|its)\b|\s+[\u2014\u2013-]+\s+(?=[\s\S]*\b(?:because|best|favou?rite|pick|strongest|short|catchy)\b)/i);
  if (cut && cut.index > 0 && wordCount(t.slice(0, cut.index)) >= 2) t = t.slice(0, cut.index);
  return t.replace(/\s+/g, " ").replace(/[\s,\u2013\u2014-]+$/, "").trim(); // (a trailing ":" stays: it marks a heading)
}

// A title from ChatGPT's answer: first real line, without quotes, numbering, "Title:" or markdown.
// Lines ending in ":" are headings ("Here are a few options:"), not titles.
function cleanTitle(reply) {
  const lines = withoutPageLabels(reply).split(/\n/).map((l) => l.trim()).filter((l) => l);
  for (let line of lines) {
    line = line
      .replace(/\*\*|__|`/g, "")
      .replace(/^(\d+[.)]|[-*•])\s*/, "")
      .replace(/^(best\s+)?title\s*[:\-–]\s*/i, "")
      .replace(/^["“'‘]+|["”'’]+$/g, "")
      .trim();
    line = stripNotes(line).replace(/^["“'‘]+|["”'’]+$/g, "").trim();
    if (line && !/:$/.test(line) && wordCount(line) <= 12) return line;
  }
  return null;
}

// The title in ChatGPT's "My top pick would be I Couldn't Marry Him. It's short, ..." sentence (also "my
// favorite is ...", "I'd go with ...", in quotes or bold or not), or null
function topPick(text) {
  const lead = /\b(?:my\s+)?(?:top|personal|favou?rite|best|strongest)\s+(?:pick|choice|option|title)\s*(?:would\s+be|is|:)\s*:?\s*|\bI(?:'|’)d\s+(?:go|choose|pick)\s+(?:with\s+)?|\bmy\s+(?:pick|favou?rite)\s+(?:would\s+be|is)\s*:?\s*/i;
  const m = String(text).match(lead);
  if (!m) return null;
  let rest = String(text).slice(m.index + m[0].length).replace(/^[*_\s]+/, "");
  const quoted = rest.match(/^["“'‘]([^"”\n]{2,100}?)["”'’]/);
  let title = quoted && quoted[1];
  if (!title) {
    // up to the end of the sentence: ". ", a "?" or "!" (kept, it's part of the title), " — ", ", " or the line's end
    const m2 = rest.match(/^(.+?)(?:[*_]*\.(?:\s|$)|([?!])[*_]*(?:\s|$)|[*_]*\s+[—–-]\s|[*_]*,\s|[*_]*\n|$)/);
    title = m2 ? m2[1] + (m2[2] || "") : null;
  }
  if (!title) return null;
  title = title.replace(/[*_]+/g, "").replace(/[.]+$/, "").trim();
  return title && wordCount(title) <= 12 ? cleanTitle(title) : null;
}

// ChatGPT's favourite from its list of titles: the one in its "My top pick would be ..." sentence, else the one
// marked with a star or "(my favorite)", else the one it calls the strongest/best in quotes, else the first one
// in the list.
function favoriteTitle(reply) {
  const text = withoutPageLabels(reply);
  const pick = topPick(text);
  if (pick) return pick;
  const lines = text.split(/\n/).map((l) => l.trim()).filter((l) => l);
  const marked = lines.find((l) => /⭐|★|\(my favou?rite\)/i.test(l));
  const tidy = (l) => cleanTitle(l.replace(/⭐|★|🌟|\uFE0F/g, "").replace(/\*?\(my favou?rite\)\*?/i, "").replace(/[_*]+\s*$/, ""));
  if (marked) return tidy(marked);
  const praised = text.match(/["“]([^"”\n]{2,80})["”][^.\n]{0,40}\b(strongest|best|favou?rite|top pick)\b/i);
  if (praised) return cleanTitle(praised[1]);
  const first = lines.find((l) => /^(\d+[.)]|[-*•])\s+/.test(l));
  return first ? tidy(first) : cleanTitle(text);
}

// Date folder name like yours: month without a leading zero, two-digit day, two-digit year: 9-28-26, 10-02-26
function pad2(n) {
  return String(n).padStart(2, "0");
}

function folderName(date) {
  return `${date.getMonth() + 1}-${pad2(date.getDate())}-${String(date.getFullYear()).slice(-2)}`;
}

// "9-28-26" and "09-28-26" are the same date
function sameDateKey(name) {
  const m = String(name).match(/^(\d{1,2})-(\d{1,2})-(\d{2}|\d{4})$/);
  return m ? `${Number(m[1])}-${Number(m[2])}-${m[3].slice(-2)}` : String(name);
}

// The next `count` dates from `start` (today) that have no folder yet. taken: existing folder names.
function nextFreeDates(start, taken, count) {
  const have = new Set([...taken].map(sameDateKey));
  const out = [];
  const d = new Date(start.getFullYear(), start.getMonth(), start.getDate());
  for (let i = 0; out.length < count && i < 400; i++) {
    const name = folderName(d);
    if (!have.has(sameDateKey(name))) out.push(name);
    d.setDate(d.getDate() + 1);
  }
  return out;
}

// This week's batch: from the next date without a folder through that week's Sunday (weeks run Monday to
// Sunday), skipping dates that already have a folder. If a whole week is missing, that's 7 dates.
function weekBatch(start, taken) {
  const have = new Set([...taken].map(sameDateKey));
  const d = new Date(start.getFullYear(), start.getMonth(), start.getDate());
  for (let i = 0; i < 400 && have.has(sameDateKey(folderName(d))); i++) d.setDate(d.getDate() + 1);
  const out = [];
  const daysToSunday = (7 - d.getDay()) % 7; // getDay: Sunday 0, Monday 1 ... Saturday 6
  for (let i = 0; i <= daysToSunday; i++) {
    const name = folderName(d);
    if (!have.has(sameDateKey(name))) out.push(name);
    d.setDate(d.getDate() + 1);
  }
  return out;
}

// The order to fill a batch's dates in, so the most upvoted stories land on the busiest days: Friday first (it gets
// the week's top story), then Saturday (the second), then Monday (the third), then the other dates in calendar order.
const BEST_DAYS = [5, 6, 1]; // getDay(): Friday 5, Saturday 6, Monday 1
function bestDaysFirst(dates) {
  const day = (name) => {
    const m = String(name).match(/^(\d{1,2})-(\d{1,2})-(\d{2}|\d{4})$/);
    return m ? new Date(Number(m[3].length === 2 ? "20" + m[3] : m[3]), Number(m[1]) - 1, Number(m[2])).getDay() : -1;
  };
  const rank = (name) => {
    const i = BEST_DAYS.indexOf(day(name));
    return i < 0 ? BEST_DAYS.length : i;
  };
  return dates.map((d, i) => ({ d, i })).sort((a, b) => rank(a.d) - rank(b.d) || a.i - b.i).map((x) => x.d);
}

// A voiceover download from the AI Voice Saver extension: chatgpt-<voice>-<date>.<ext>
function isVoiceoverFile(name) {
  return /^chatgpt-[a-z]+-.*\.(aac|mp3|wav|m4a|opus|ogg)$/i.test(name);
}

function voiceOfFile(name) {
  const m = String(name).match(/^chatgpt-([a-z]+)-/i);
  return m ? m[1].toLowerCase() : null;
}

// ChatGPT's "you've hit the limit" messages
function isLimitMessage(text) {
  return /(you['’]ve|you have)\s+(hit|reached)\s+(the|your|our)\b[^.]{0,40}\blimit|usage (limit|cap)|limit resets|try again (later|after)/i.test(String(text));
}

if (typeof module !== "undefined") {
  module.exports = {
    bestDaysFirst, topicWord, TOPIC_WORDS, TOPIC_BOOST,
    SKIP_WARNINGS, MIN_WORDS, MAX_WORDS, cleanPostText, wordCount, contentWarnings, skipReason, pickStories,
    FLAG_TITLE_WORDS, flaggedTitleWord, perspectiveOf, cleanTitle, topPick, favoriteTitle, folderName, nextFreeDates, weekBatch, isVoiceoverFile, voiceOfFile, isLimitMessage,
  };
}
