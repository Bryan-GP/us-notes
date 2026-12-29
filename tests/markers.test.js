/* Two people, three devices, made-up notes. Run: node --test tests/markers.test.js
 * A small stand-in for Obsidian: each device has its own vault, and sync()
 * copies files from one to another the way a sync plugin would. */
const test = require("node:test");
const assert = require("node:assert");
const Module = require("node:module");

let now = 1_000_000;
Date.now = () => now;
const timers = new Map();
let timerId = 0;

class TFile { constructor(path) { this.path = path; } get basename() { return this.name.replace(/\.\w+$/, ""); } get name() { return this.path.split("/").pop(); } get extension() { return this.name.split(".").pop(); } }
class TFolder { constructor(path) { this.path = path; } }
class MarkdownView {}
class Plugin {
  constructor(app) { this.app = app; }
  async loadData() { return this.app.data; }
  async saveData() {}
  addSettingTab() {} addRibbonIcon() {} addCommand() {} registerEvent() {}
  registerDomEvent(_el, type, fn) { this.app.dom[type] = fn; }
}
class FuzzySuggestModal { setPlaceholder() {} open() {} }
const obsidian = {
  Plugin, TFile, TFolder, MarkdownView, FuzzySuggestModal, Modal: class {}, Setting: class {}, Menu: class {},
  PluginSettingTab: class {}, Notice: class {}, Platform: { isMobile: false },
  normalizePath: (p) => p, moment: () => ({ format: () => "01 Jan 2026, 12:00" }),
};
const load = Module._load;
Module._load = (id, ...rest) => (id === "obsidian" ? obsidian : load(id, ...rest));
global.window = {
  setTimeout: (fn, ms) => { timers.set(++timerId, { fn, at: now + ms }); return timerId; },
  clearTimeout: (id) => timers.delete(id),
};
global.document = { hidden: false, head: { createEl: () => ({ remove() {} }) }, querySelectorAll: () => [] };
const UsPlugin = require("../main.js");

const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(setImmediate); };
async function wait(ms) {
  await settle();
  const end = now + ms;
  for (;;) {
    const due = [...timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
    if (!due) break;
    timers.delete(due[0]); now = due[1].at; due[1].fn(); await settle();
  }
  now = end;
}

function frontmatter(text) {
  const m = /^---\n([\s\S]*?)\n---/.exec(text);
  if (!m) return {};
  return Object.fromEntries(m[1].split("\n").map((l) => { const i = l.indexOf(": "); return [l.slice(0, i), JSON.parse(l.slice(i + 2))]; }));
}

async function device(name, files = {}) {
  const on = {}, listen = (group) => (type, fn) => { (on[group + type] ||= []).push(fn); };
  const fire = (type, ...args) => (on[type] || []).forEach((fn) => fn(...args));
  const store = {}, texts = new Map(), nodes = new Map();
  const view = Object.assign(new MarkdownView(), { containerEl: { contains: (t) => t === "note", querySelector: () => null }, save: async () => { if (app.unsaved) { const text = app.unsaved; app.unsaved = null; await write(app.active, text); } } });
  const folder = (path) => { const f = new TFolder(path); Object.defineProperty(f, "children", { get: () => kids(path) }); return f; };
  const kids = (path) => {
    const pre = path ? path + "/" : "", names = new Set();
    for (const p of texts.keys()) if (p.startsWith(pre)) names.add(p.slice(pre.length).split("/")[0]);
    return [...names].map((n) => nodes.get(pre + n) || Object.assign(folder(pre + n), { name: n }));
  };
  const write = async (path, text) => {
    const isNew = !texts.has(path);
    texts.set(path, text);
    if (isNew) nodes.set(path, new TFile(path));
    const f = nodes.get(path);
    fire(isNew ? "v:create" : "v:modify", f);
    if (f.extension === "md") fire("m:changed", f, text, { frontmatter: frontmatter(text) });
    return f;
  };
  const app = {
    data: { myName: name, partnerName: "Partner" }, dom: {}, active: null, unsaved: null,
    loadLocalStorage: (k) => (k in store ? JSON.parse(store[k]) : null),
    saveLocalStorage: (k, v) => { store[k] = JSON.stringify(v); },
    fileManager: {
      renameFile: async (f, to) => d.rename(f.path, to),
      processFrontMatter: async (f, fn) => {
        const text = texts.get(f.path), fm = frontmatter(text);
        fn(fm);
        const lines = Object.entries(fm).map(([k, v]) => `${k}: ${JSON.stringify(v)}`);
        await write(f.path, `---\n${lines.join("\n")}\n---${text.replace(/^---\n[\s\S]*?\n---/, "")}`);
      },
    },
    metadataCache: { on: listen("m:"), getFileCache: (f) => ({ frontmatter: frontmatter(texts.get(f.path) || "") }) },
    workspace: {
      on: listen("w:"), onLayoutReady: () => {}, iterateAllLeaves: (fn) => { view.file = nodes.get(app.active); fn({ view }); },
      getLeaf: () => ({ openFile: async () => {} }), getActiveFile: () => nodes.get(app.active) || null, getActiveViewOfType: () => view,
    },
    vault: {
      on: listen("v:"), getRoot: () => folder(""), getFiles: () => [...nodes.values()],
      getAbstractFileByPath: (p) => nodes.get(p) || ([...texts.keys()].some((k) => k.startsWith(p + "/")) ? folder(p) : null),
      read: async (f) => texts.get(f.path), cachedRead: async (f) => texts.get(f.path),
      createFolder: async () => {}, create: write, modify: (f, t) => write(f.path, t),
    },
  };
  for (const [p, t] of Object.entries(files)) await write(p, t);
  const d = {
    app, texts, write, plugin: null,
    async start() { d.plugin = new UsPlugin(app); d.plugin.drawBanner = () => {}; /* needs a real page */ await d.plugin.onload(); await d.plugin.startMarkers(); return d; },
    async restart() { for (const k of Object.keys(on)) delete on[k]; app.active = null; return d.start(); },
    async open(p) { app.dom.pointerdown({ target: "file list" }); app.active = p; fire("w:file-open"); await wait(8000); },
    async type(p, t) { app.dom.keydown({ target: "note", key: "x" }); await wait(2000); await write(p, t); await wait(8000); },
    rename(a, b) { const f = nodes.get(a); texts.set(b, texts.get(a)); texts.delete(a); nodes.delete(a); f.path = b; nodes.set(b, f); fire("v:rename", f, a); },
    remove(p) { const f = nodes.get(p); texts.delete(p); nodes.delete(p); fire("v:delete", f); },
    labels: () => d.plugin.inbox().map((i) => `${i.label} ${i.path.split("/").pop()}`),
    why: () => d.plugin.inbox()[0]?.why,
    who: (p) => d.plugin.editorOf(p),
    turn: (p) => d.plugin.notes.get(p).turn,
  };
  return d.start();
}
async function sync(from, to) {
  for (const [p, t] of from.texts) if (to.texts.get(p) !== t) await to.write(p, t);
  await settle();
}

const A = "Us/Date ideas/a.md", B = "Us/Date ideas/b.md", W = "Us/Worries/w.md";
const start = { [A]: "one", [B]: "two" };
const worry = (status, body = "", extra = "") => `---\nauthor: "Sam"\nstatus: "${status}"${extra}\n---\n> [!worry] Sam · x\n> hm\n\n## Replies\n${body}`;
const reply = (name) => `\n> [!reply] ${name} · x\n> ok\n`;

test("the first run starts empty; later changes are marked for the other person only", async () => {
  const alex = await device("Alex", start), sam = await device("Sam", start);
  assert.deepEqual(alex.labels(), []);
  await sam.open(A);
  await sam.type(A, "one, edited");
  await sam.write("Us/Date ideas/c.md", "three");
  await sync(sam, alex);
  assert.deepEqual(alex.labels().sort(), ["New c.md", "Updated a.md"]);
  assert.ok(!sam.labels().includes("Updated a.md"));
  await alex.open(A);
  assert.deepEqual(alex.labels(), ["New c.md"]);
});

test("a sync that rewrites the same text is not an update", async () => {
  const alex = await device("Alex", start);
  await alex.write(A, "one\r\n\n");
  assert.deepEqual(alex.labels(), []);
});

test("reading on one of your devices clears your other one, not your partner's", async () => {
  const mac = await device("Alex", start), phone = await device("Alex", start), sam = await device("Sam", start);
  for (const d of [mac, phone, sam]) await d.write(A, "one, new text");
  await mac.open(A);
  assert.deepEqual(phone.labels(), ["Updated a.md"]);
  await sync(mac, phone); await sync(mac, sam);
  assert.deepEqual(phone.labels(), []);
  assert.deepEqual(sam.labels(), ["Updated a.md"]);
});

test("your own edit on one device is not news on your other one", async () => {
  const mac = await device("Alex", start), phone = await device("Alex", start);
  await mac.open(A);
  await mac.type(A, "one, my edit");
  await sync(mac, phone);
  assert.deepEqual(phone.labels(), []);
});

test("a sync into a note left open is still marked, until you touch the note", async () => {
  const alex = await device("Alex", start);
  await alex.open(A);
  await wait(60000);
  await alex.write(A, "one, from sync");
  await wait(60000);
  assert.deepEqual(alex.labels(), ["Updated a.md"]);
  alex.app.dom.pointerdown({ target: "note" });
  await wait(2000);
  assert.deepEqual(alex.labels(), []);
});

test("renaming here or on another device does not mark a note", async () => {
  const alex = await device("Alex", start);
  alex.rename(A, "Us/Date ideas/a2.md");
  alex.remove(B);
  await alex.write("Us/Date ideas/b2.md", "two");
  assert.deepEqual(alex.labels(), []);
});

test("markers survive a restart, and changes made while closed are found", async () => {
  const alex = await device("Alex", start);
  await alex.write(A, "one, new");
  await wait(10000);
  await alex.restart();
  assert.deepEqual(alex.labels(), ["Updated a.md"]);
});

test("adding your own line keeps an unseen marker, and does not create one", async () => {
  const alex = await device("Alex", start);
  const file = alex.app.vault.getAbstractFileByPath(A);
  await alex.plugin.ownWrite(file, () => alex.write(A, "one, mine"));
  assert.deepEqual(alex.labels(), []);
  await alex.write(A, "one, mine, theirs");
  await alex.plugin.ownWrite(file, () => alex.write(A, "one, mine, theirs, mine"));
  assert.deepEqual(alex.labels(), ["Updated a.md"]);
});

test("worries: whose turn it is, and why", async () => {
  const alex = await device("Alex", { [W]: worry("open") }), sam = await device("Sam", { [W]: worry("open") });
  assert.match(alex.why(), /Sam shared a worry/);
  assert.equal(sam.why(), undefined);
  assert.deepEqual(sam.turn(W), { mine: false, why: "Partner has not replied to your worry yet" });
  await alex.open(W); // reading is not replying
  assert.deepEqual(alex.labels(), ["Reply w.md"]);
  for (const d of [alex, sam]) {
    await d.write(W, worry("answered", reply("Alex")));
    assert.equal(d.turn(W), null);
  }
  await alex.write(W, worry("answered", reply("Alex") + reply("Sam")));
  assert.match(alex.why(), /Sam wrote again/);
  await sam.write(W, worry("answered", reply("Alex") + reply("Sam")));
  assert.equal(sam.turn(W).mine, false);
  await alex.write(W, worry("answered", reply("Alex") + reply("Sam"), "\nconcluded: true"));
  assert.equal(alex.why(), undefined);
});

test("asking for a reply shows the reason to the other person only", async () => {
  const text = `---\nadded_by: "Alex"\nreply_asked_by: "Sam"\nreply_why: "Does Saturday work?"\n---\n# x`;
  const alex = await device("Alex", { [A]: text }), sam = await device("Sam", { [A]: text });
  assert.equal(alex.why(), "Sam asked: Does Saturday work?");
  assert.equal(sam.why(), undefined);
  assert.deepEqual(sam.turn(A), { mine: false, why: "You asked: Does Saturday work?" });
});

test("the title colour goes by who updated the note last, on every device", async () => {
  const mac = await device("Alex", start), phone = await device("Alex", start), sam = await device("Sam", start);
  const all = async (from) => { for (const d of [mac, phone, sam]) if (d !== from) await sync(from, d); };
  assert.equal(mac.who(A), null); // older note that names nobody
  await sam.open(A);
  await sam.type(A, "one, Sam");
  await all(sam);
  assert.deepEqual([sam, mac, phone].map((d) => d.who(A)), ["me", "them", "them"]);
  await mac.open(A); // looking does not change who wrote it
  await all(mac);
  assert.deepEqual([sam, mac, phone].map((d) => d.who(A)), ["me", "them", "them"]);
  await mac.type(A, "one, Sam, Alex");
  await all(mac);
  assert.deepEqual([sam, mac, phone].map((d) => d.who(A)), ["them", "me", "me"]);
});

test("your partner's update keeps their colour after you look, even without their seen file", async () => {
  const alex = await device("Alex", { [A]: `---\nadded_by: "Alex"\n---\none` });
  assert.equal(alex.who(A), "me");
  await alex.write(A, `---\nadded_by: "Alex"\n---\none, Sam`);
  assert.equal(alex.who(A), "them");
  await alex.open(A);
  assert.deepEqual(alex.labels(), []);
  assert.equal(alex.who(A), "them");
});

test("replying in the note and ticking passes the turn back and forth", async () => {
  const alex = await device("Alex", { [W]: worry("open") }), sam = await device("Sam", { [W]: worry("open") });
  await sync(alex, sam); await sync(sam, alex);
  const file = (d) => d.app.vault.getAbstractFileByPath(W);
  assert.equal(alex.turn(W).mine, true);
  await alex.open(W);
  await alex.type(W, worry("open", "\nTyped straight into the note.\n"));
  assert.equal(alex.turn(W).mine, true); // typing alone does not count as a finished reply
  await alex.plugin.setReplied(file(alex), true);
  assert.deepEqual(alex.turn(W), { mine: false, why: "Alex has replied", ticked: true });
  assert.match(alex.texts.get(W), /status: "answered"[\s\S]*Typed straight into the note/);
  assert.deepEqual(alex.labels(), []);
  await sync(alex, sam);
  assert.deepEqual(sam.turn(W), { mine: true, why: "Alex has replied", ticked: false });
  await sam.plugin.setReplied(file(sam), true);
  await sync(sam, alex);
  assert.equal(alex.why(), "Sam has replied");
  await alex.plugin.setReplied(file(alex), true);
  await alex.plugin.setReplied(file(alex), false); // ticked by mistake
  assert.equal(alex.turn(W).mine, true);
});

test("the tick uses the name your partner set on their own device", async () => {
  const alex = await device("Alex", { [W]: worry("open") }), sam = await device("Sam", { [W]: worry("open") });
  await sam.open(W); await sam.type(W, worry("open", "x"));
  await sync(sam, alex);
  await alex.plugin.setReplied(alex.app.vault.getAbstractFileByPath(W), true);
  assert.match(alex.texts.get(W), /reply_from: "Sam"/); // the setting on Alex's device says "Partner"
});

test("nobody's turn hides the marker, and an ask shows its reason", async () => {
  const note = (extra) => `---\nadded_by: "Alex"\n${extra}\n---\n# x`;
  const alex = await device("Alex", { [A]: note('reply_asked_by: "Sam"\nreply_why: "Saturday?"\nreply_from: "Alex"') });
  assert.equal(alex.why(), "Sam asked: Saturday?");
  await alex.write(A, note('reply_asked_by: "Sam"\nreply_why: "Saturday?"\nreply_from: "Nobody"'));
  assert.equal(alex.turn(A), null);
});

test("choosing whose turn it is, in the note", async () => {
  const alex = await device("Alex", { [W]: worry("open") }), sam = await device("Sam", { [W]: worry("open") });
  const file = alex.app.vault.getAbstractFileByPath(W);
  await alex.plugin.setTurn(file, "Sam");
  await sync(alex, sam);
  assert.deepEqual([alex.turn(W).mine, sam.turn(W).mine], [false, true]);
  await alex.plugin.setTurn(file, "Nobody");
  await sync(alex, sam);
  assert.deepEqual([alex.turn(W), sam.turn(W)], [null, null]);
});

test("the tick still works when the two devices spell a name differently", async () => {
  const note = `---\nadded_by: "Alex"\n---\n# x`;
  const alex = await device("Alex", { [A]: note }), sam = await device("Sam", { [A]: note });
  await alex.plugin.setReplied(alex.app.vault.getAbstractFileByPath(A), true); // knows them only as "Partner"
  await sam.write(A, alex.texts.get(A));
  assert.equal(sam.turn(A).mine, true);
  assert.equal(alex.turn(A).mine, false);
});

test("ticking straight after typing keeps the text that was not saved yet", async () => {
  const alex = await device("Alex", { [W]: worry("open") });
  await alex.open(W);
  alex.app.dom.keydown({ target: "note", key: "x" });
  alex.app.unsaved = worry("open", "\nJust typed.\n");
  await alex.plugin.setReplied(alex.app.vault.getAbstractFileByPath(W), true);
  assert.match(alex.texts.get(W), /reply_from: "Sam"[\s\S]*Just typed\./);
  assert.deepEqual(alex.labels(), []);
});

test("new notes are named without the date, and never share a name", async () => {
  const alex = await device("Alex", { "Archive/Date ideas/Picnic.md": "old" });
  const add = async (title) => (await alex.plugin.newNote("date", title, `# ${title}`)).path;
  assert.equal(await add("Pottery"), "Us/Date ideas/Pottery.md");
  assert.equal(await add("pottery"), "Us/Date ideas/pottery 2.md");
  assert.equal(await add("Picnic"), "Us/Date ideas/Picnic 2.md"); // an archived one has that name
  assert.deepEqual(alex.labels(), []);
});

test("archiving: a different note with the same name moves too, the same note is not doubled", async () => {
  const note = (created) => `---\ncreated: "${created}"\nconcluded: true\n---\n# x`;
  const other = await device("Alex", { "Archive/Date ideas/a.md": note("Monday") });
  await other.write(A, note("Tuesday")); await wait(100);
  assert.deepEqual([...other.texts.keys()].filter((p) => p.endsWith(".md")).sort(), ["Archive/Date ideas/a 2.md", "Archive/Date ideas/a.md"]);
  const again = await device("Alex", { "Archive/Date ideas/a.md": note("Monday") });
  await again.write(A, note("Monday")); await wait(100);
  assert.deepEqual([...again.texts.keys()].filter((p) => p.endsWith(".md")).sort(), ["Archive/Date ideas/a.md", A]);
});

test("taking the dates off existing names: only dated ones, no clashes, no new markers, and undo", async () => {
  const D = "Us/Date ideas/", note = (x) => `---\ncreated: "15 Dec 2026, 10:00"\n---\n# ${x}`;
  const files = {
    [`${D}15-12-2026 Pottery.md`]: note(1), [`${D}16-12-2026 Pottery.md`]: note(2),
    [`${D}15-12-2026 Film Wed 30 Dec.md`]: note(3), [`${D}15-12-2026 No date inside.md`]: "x",
    [`${D}15-12-2026.md`]: note(4), [`${D}Picnic.md`]: note(5), "Us/15-12-2026 Not an item.md": note(6),
  };
  const alex = await device("Alex", files), sam = await device("Sam", files);
  const names = (d) => [...d.texts.keys()].filter((p) => p.endsWith(".md")).map((p) => p.split("/").pop()).sort();
  const before = names(alex);
  const { plan, skipped } = alex.plugin.datesOffPlan();
  assert.deepEqual(names(alex), before); // looking at the plan changes nothing
  assert.deepEqual(skipped.sort(), ["15-12-2026 No date inside.md", "15-12-2026.md"]);
  await alex.plugin.renameAll(plan, true);
  assert.deepEqual(names(alex), ["15-12-2026 No date inside.md", "15-12-2026 Not an item.md", "15-12-2026.md", "Film Wed 30 Dec.md", "Picnic.md", "Pottery 2.md", "Pottery.md"]);
  assert.deepEqual(alex.labels(), []);
  for (const { from } of plan) sam.remove(from); // how a rename arrives by sync
  await sync(alex, sam);
  assert.deepEqual(sam.labels(), []);
  const back = alex.plugin.settings.datesTakenOff.map(({ from, to }) => ({ from: to, to: from }));
  await alex.plugin.renameAll(back, false);
  assert.deepEqual(names(alex), before);
  assert.deepEqual(alex.plugin.settings.datesTakenOff, []);
});
