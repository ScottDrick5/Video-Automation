// The title wrapping and placement in helper/overlays.js: its pure part (between the BEGIN / END markers), tested
// with a pretend text width (35 px a letter, about Zilla Slab Bold at 70 px).
const test = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");

const src = fs.readFileSync(path.join(__dirname, "..", "helper", "overlays.js"), "utf8");
const code = src.slice(src.indexOf("// BEGIN pure title layout"), src.indexOf("// END pure title layout"));
const { wrapTitle, titleLayout } = new Function(`${code}; return { wrapTitle, titleLayout };`)();
const width = (t) => t.length * 35;

test("a title that fits stays on one line", () => {
  assert.deepStrictEqual(wrapTitle("I Ruined Her Graduation", width, 880), ["I Ruined Her Graduation"]);
  assert.deepStrictEqual(wrapTitle("Pregnancy", width, 880), ["Pregnancy"]);
});

test("a long title wraps into even lines, none wider than the limit", () => {
  assert.deepStrictEqual(wrapTitle("The Diagnosis Everyone Missed", width, 880), ["The Diagnosis", "Everyone Missed"]);
  const long = wrapTitle("Unmarried and Unwelcome because it's short", width, 880);
  assert.deepStrictEqual(long, ["Unmarried and Unwelcome", "because it's short"]);
  const three = wrapTitle("My Sister Secretly Invited My Biological Father To My Wedding", width, 880);
  assert.ok(three.length >= 2 && three.every((l) => width(l) <= 880), three.join(" | "));
  assert.strictEqual(three.join(" "), "My Sister Secretly Invited My Biological Father To My Wedding");
});

test("a word too wide to wrap stays alone on its line", () => {
  const lines = wrapTitle("Supercalifragilisticexpialidocious Day", width, 880);
  assert.deepStrictEqual(lines, ["Supercalifragilisticexpialidocious", "Day"]);
});

test("the title block stays centred, but moves up before it reaches the captions", () => {
  const pitch = 81.2;
  const three = titleLayout(3, pitch, 530, 700); // AITA, a one-line title, the part: as before
  assert.deepStrictEqual(three.map((y) => Math.round(y)), [449, 530, 611]);
  const four = titleLayout(4, pitch, 530, 700);
  assert.ok(Math.abs((four[0] + four[3]) / 2 - 530) < 0.01);
  const five = titleLayout(5, pitch, 530, 700);
  assert.ok(five[4] + pitch / 2 <= 700.001, "the bottom stays above the captions");
  const six = titleLayout(6, pitch, 530, 700);
  assert.ok(six[5] + pitch / 2 <= 700.001);
});
