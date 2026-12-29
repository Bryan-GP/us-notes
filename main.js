/* Us: a small Obsidian plugin for a shared couple folder.
 * Plain JavaScript, no build step. Works on desktop and iPhone.
 * v0.4: one note per item for Worries/, Date ideas/, Future conversations/.
 * To-dos and little notes stay in one file each (To-dos.md, Little notes.md).
 * v0.8: tick "concluded" on a worry, date idea or topic → it moves into Archive/.
 * v0.9: Archive/ lives at the top of the vault, next to the shared folder.
 * v0.10: "Open heart menu" command, for the phone toolbar when the ribbon is hidden.
 *       Untick it inside Archive/ → it moves back.
 * v0.11: floating ❤️ button on phones: one tap opens the heart menu.
 * v0.12: markers. A note's title takes the colour of whoever updated it last.
 *       "New" / "Updated" until you have looked at it. "Reply" when it is your
 *       turn and "Waiting" when it is your partner's, both with the reason.
 * v0.13: write your reply in the note, then tick "<your name> has replied" in
 *       the bar at the top. It becomes the other person's turn. The bar can
 *       also set whose turn it is.
 * v0.14: new notes are named by their title only. The date is in "created".
 *       "Take the dates off note names" does the same for older notes.
 */
const {
  Plugin, Modal, Setting, Notice, PluginSettingTab, TFile, TFolder, Menu, Platform,
  FuzzySuggestModal, MarkdownView, normalizePath, moment,
} = require("obsidian");

const DEFAULTS = { myName: "", partnerName: "Partner", folder: "Us", floatingHeart: true, myColour: "#0d74ce", partnerColour: "#8e4ec6" };

/* Each kind of item: its folder and the statuses it can have (first = new). */
const KINDS = {
  worry: { folder: "Worries", statuses: ["open", "answered"] },
  date: { folder: "Date ideas", statuses: ["idea", "planned", "done"] },
  talk: { folder: "Future conversations", statuses: ["to talk about", "agreed", "not now"] },
};

/* ---------- small helpers ---------- */

function stamp() {
  return moment().format("DD MMM YYYY, HH:mm");
}

function safeName(text) {
  return text
    .replace(/[^\p{L}\p{N} \-]/gu, "")
    .trim()
    .split(/\s+/)
    .slice(0, 6)
    .join(" ") || "note";
}

/* Names match even after renaming with emojis: "📅 Date ideas" = "Date ideas". */
function plain(name) {
  return name.replace(/\.md$/i, "").replace(/[^\p{L}\p{N}]+/gu, " ").trim().toLowerCase();
}

function yaml(obj) {
  const lines = Object.entries(obj).map(([k, v]) => {
    if (typeof v === "boolean") return `${k}: ${v}`;
    if (Array.isArray(v)) return `${k}: ${JSON.stringify(v)}`;
    return `${k}: ${JSON.stringify(String(v))}`;
  });
  return ["---", ...lines, "---"].join("\n");
}

function quote(text) {
  return text.split("\n").map((l) => `> ${l}`).join("\n");
}

/* Put `line` inside the section that starts with `heading`.
 * top=true puts it straight under the heading (newest first). */
function insertUnderHeading(text, heading, line, top) {
  const lines = text.split("\n");
  const start = lines.findIndex((l) => l.trim() === heading);
  if (start === -1) {
    return text.replace(/\s*$/, "") + `\n\n${heading}\n${line}\n`;
  }
  if (top) {
    lines.splice(start + 1, 0, line);
    return lines.join("\n");
  }
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^#{1,2} /.test(lines[i])) { end = i; break; }
  }
  let at = end;
  while (at > start + 1 && lines[at - 1].trim() === "") at--;
  lines.splice(at, 0, line);
  return lines.join("\n");
}

/* ---------- markers: pure helpers ---------- */

const same = (a, b) => String(a ?? "").trim().toLowerCase() === String(b ?? "").trim().toLowerCase();

/* Short fingerprint of a note's text (cyrb53). Line endings and trailing blank
 * space are ignored, so a sync that rewrites the same text is not an update. */
function fingerprint(text) {
  const t = text.replace(/\r\n/g, "\n").trimEnd();
  let a = 0xdeadbeef, b = 0x41c6ce57;
  for (let i = 0; i < t.length; i++) {
    const c = t.charCodeAt(i);
    a = Math.imul(a ^ c, 2654435761);
    b = Math.imul(b ^ c, 1597334677);
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  return (4294967296 * (2097151 & b) + (a >>> 0)).toString(36);
}

const NOBODY = "Nobody";

/* Whose turn it is to reply, and why: { mine, why }, or null if nobody's. */
function replyTurn(kind, fm, text, me, partner) {
  if (!kind || !me || fm.concluded === true) return null;
  // Set by the bar at the top of the note, or by hand in its properties.
  if (fm.reply_from) {
    if (same(fm.reply_from, NOBODY)) return null;
    // If this device spells your partner's name differently, go by who acted last.
    const actor = fm.replied_by || fm.reply_asked_by;
    const known = same(fm.reply_from, me) || same(fm.reply_from, partner);
    const mine = known || !actor ? same(fm.reply_from, me) : !same(actor, me);
    if (fm.replied_by) return { mine, why: `${fm.replied_by} has replied`, ticked: !mine && same(fm.replied_by, me) };
    const asked = fm.reply_asked_by && !same(fm.reply_asked_by, fm.reply_from) && fm.reply_why;
    return { mine, why: asked ? `${mine ? fm.reply_asked_by : "You"} asked: ${fm.reply_why}` : `it is ${mine ? "your" : `${fm.reply_from}'s`} turn` };
  }
  if (fm.reply_asked_by) {
    const mine = !same(fm.reply_asked_by, me);
    const who = mine ? fm.reply_asked_by : "You";
    return { mine, why: fm.reply_why ? `${who} asked: ${fm.reply_why}` : `${who} asked for a reply` };
  }
  if (kind !== "worry" || !fm.author) return null;
  const mine = !same(fm.author, me);
  // Names of everyone who replied, oldest first.
  const replies = [...text.matchAll(/^> \[!reply\][+-]? *(.+?) · /gm)].map((m) => m[1]);
  if (!replies.some((n) => !same(n, fm.author))) {
    if (fm.status !== "open") return null;
    return { mine, why: mine ? `${fm.author} shared a worry and you have not replied yet` : `${partner} has not replied to your worry yet` };
  }
  if (!same(replies[replies.length - 1], fm.author)) return null;
  return { mine, why: mine ? `${fm.author} wrote again after your reply` : `you wrote again after ${partner}'s reply` };
}

/* Who a note itself names as the last writer: the last reply, else its author. */
function namedWriter(fm, text) {
  const replies = [...text.matchAll(/^> \[!reply\][+-]? *(.+?) · /gm)];
  return replies.length ? replies[replies.length - 1][1] : fm.author || fm.added_by || fm.raised_by || null;
}

/* Colours: the red, green and blue parts of "#rrggbb"; a paler version for dark
 * mode; and black or white text, whichever is easier to read on it. */
const rgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
const paler = (hex) => `rgb(${rgb(hex).map((c) => Math.round(c + (255 - c) * 0.45)).join(",")})`;
const ink = (hex) => { const [x, y, z] = rgb(hex); return x * 0.299 + y * 0.587 + z * 0.114 > 150 ? "#000" : "#fff"; };

/* Text made safe inside a double-quoted CSS string. */
function cssString(text) {
  return `"${text.replace(/[\\"]/g, "\\$&").replace(/\n/g, "\\a ")}"`;
}

/* ---------- input box ---------- */

class TextModal extends Modal {
  constructor(app, title, placeholder, multiline, onSubmit) {
    super(app);
    this.titleText = title;
    this.placeholder = placeholder;
    this.multiline = multiline;
    this.onSubmit = onSubmit;
  }
  onOpen() {
    const { contentEl } = this;
    contentEl.createEl("h3", { text: this.titleText });
    const input = this.multiline
      ? contentEl.createEl("textarea", { cls: "us-input", attr: { rows: 6, placeholder: this.placeholder } })
      : contentEl.createEl("input", { type: "text", cls: "us-input", attr: { placeholder: this.placeholder } });
    const save = () => {
      const value = input.value.trim();
      if (!value) { new Notice("Nothing written yet."); return; }
      this.close();
      this.onSubmit(value);
    };
    if (!this.multiline) {
      input.addEventListener("keydown", (e) => { if (e.key === "Enter") save(); });
    }
    new Setting(contentEl).addButton((b) => b.setButtonText("Save").setCta().onClick(save));
    window.setTimeout(() => input.focus(), 50);
  }
  onClose() { this.contentEl.empty(); }
}

/* ---------- pick from a list ---------- */

class PickModal extends FuzzySuggestModal {
  constructor(app, items, label, onPick, placeholder) {
    super(app);
    this.items = items;
    this.label = label;
    this.onPick = onPick;
    this.setPlaceholder(placeholder);
  }
  getItems() { return this.items; }
  getItemText(item) { return this.label(item); }
  onChooseItem(item) { this.onPick(item); }
}

/* ---------- show the renames, then ask ---------- */

class RenameModal extends Modal {
  constructor(app, title, plan, skipped, onYes) {
    super(app);
    Object.assign(this, { titleLine: title, plan, skipped, onYes });
  }
  onOpen() {
    const { contentEl } = this;
    const name = (path) => path.split("/").pop().replace(/\.md$/, "");
    contentEl.createEl("h3", { text: this.titleLine });
    contentEl.createEl("p", { text: "Only the names change. Do this on one device: the new names sync to the others." });
    const list = contentEl.createEl("ul", { cls: "us-renames" });
    for (const { from, to } of this.plan) list.createEl("li", { text: `${name(from)} → ${name(to)}` });
    if (this.skipped.length) {
      contentEl.createEl("p", { text: "These stay as they are, because they have no title after the date or no date inside:" });
      const kept = contentEl.createEl("ul", { cls: "us-renames" });
      for (const s of this.skipped) kept.createEl("li", { text: name(s) });
    }
    new Setting(contentEl)
      .addButton((b) => b.setButtonText(`Rename ${this.plan.length}`).setCta().onClick(() => { this.close(); this.onYes(); }))
      .addButton((b) => b.setButtonText("Cancel").onClick(() => this.close()));
  }
  onClose() { this.contentEl.empty(); }
}

/* ---------- the plugin ---------- */

module.exports = class UsPlugin extends Plugin {
  async onload() {
    this.settings = Object.assign({}, DEFAULTS, await this.loadData());
    this.addSettingTab(new UsSettingTab(this.app, this));

    this.addRibbonIcon("heart", "Us", (evt) => this.showMenu(evt));

    // "concluded" shows as a tick box in each note's properties.
    try { this.app.metadataTypeManager?.setType?.("concluded", "checkbox"); } catch (e) { /* older Obsidian */ }
    this.moving = new Set();
    this.registerEvent(this.app.metadataCache.on("changed", (file, _data, cache) => this.onConcluded(file, cache)));

    const cmd = (id, name, fn) => this.addCommand({ id, name, icon: "heart", callback: fn });
    // Opens the heart menu without the ribbon (pin it to the phone toolbar or swipe-down action).
    cmd("open-menu", "Open heart menu", () => this.showMenu(null));
    this.app.workspace.onLayoutReady(() => this.updateFloatingHeart());
    cmd("new-worry", "New worry", () => this.newWorry());
    cmd("reply", "Reply to this note", () => this.reply());
    cmd("open-worries", "Show open worries", () => this.showList("worry", ["open"]));
    cmd("little-note", "Leave a little note", () => this.littleNote());
    cmd("date-idea", "Add a date idea", () => this.dateIdea());
    cmd("show-dates", "Show date ideas", () => this.showList("date", ["idea", "planned"]));
    cmd("todo", "Add a shared to-do", () => this.todo());
    cmd("show-todos", "Open the to-do list", () => this.openTodos());
    cmd("future-conversation", "Add a future conversation", () => this.futureConversation());
    cmd("show-talks", "Show future conversations", () => this.showList("talk", ["to talk about", "agreed"]));
    cmd("whats-new", "What's new", () => this.showInbox());
    cmd("dates-off", "Take the dates off note names", () => this.datesOff());
    cmd("dates-back", "Put the dates back on note names", () => this.datesBack());
    cmd("ask-reply", "Ask for a reply on this note", () => this.askForReply());
    cmd("mark-all-read", "Mark all as read", () => this.markAllRead());
    this.app.workspace.onLayoutReady(() => this.startMarkers());
  }

  async saveSettings() { await this.saveData(this.settings); }

  /* Floating heart button (phones only): always on screen, one tap opens the menu. */
  updateFloatingHeart() {
    if (this.fab) { this.fab.remove(); this.fab = null; }
    if (!Platform.isMobile || !this.settings.floatingHeart) return;
    const btn = document.body.createEl("button", { cls: "us-fab", text: "❤️", attr: { "aria-label": "Us" } });
    btn.addEventListener("click", (evt) => this.showMenu(evt));
    this.fab = btn;
    this.drawMarkers();
  }

  onunload() {
    if (this.fab) this.fab.remove();
    this.stopMarkers();
  }

  /* ---------- markers ----------
   * "Seen" is a map of note path → fingerprint of the text you last looked at.
   * Each device keeps its own map, and also writes it to its own small file,
   * <folder>/us-seen-<device id>.json, with your name inside. Only that device
   * writes that file, so two devices never edit the same one. A note counts as
   * seen if any device with YOUR name has seen this exact text: reading or
   * editing on the Mac clears the iPhone too, and never touches your partner.
   * Each entry is { h, t, own, them }: the text last seen, when, the text you
   * last wrote yourself, and the text you know your partner wrote. */

  async startMarkers() {
    this.notes = new Map();     // path → { hash, item, turn, named, changedAt }
    this.otherSeen = new Map(); // seen file path → { name, seen }, from other devices
    this.lastTouch = 0;         // last tap or key press inside the open note
    this.lastInput = 0;         // last tap or key press anywhere
    this.lastEdit = 0;          // last typing or ticking inside the open note
    this.styleEl = document.head.createEl("style");

    this.device = this.app.loadLocalStorage("us-device");
    if (!this.device) {
      this.device = Math.random().toString(36).slice(2, 10);
      this.app.saveLocalStorage("us-device", this.device);
    }
    this.seen = this.app.loadLocalStorage("us-seen") || null;

    const { vault, metadataCache, workspace } = this.app;
    this.registerEvent(metadataCache.on("changed", (file, data) => this.onNoteText(file, data)));
    this.registerEvent(vault.on("create", (f) => this.onSeenFile(f)));
    this.registerEvent(vault.on("modify", (f) => this.onSeenFile(f)));
    this.registerEvent(vault.on("delete", (f) => { this.notes.delete(f.path); this.otherSeen.delete(f.path); this.drawMarkers(); }));
    this.registerEvent(vault.on("rename", (f, old) => this.onRenamed(f, old)));
    this.registerEvent(workspace.on("file-open", () => {
      // Opened on purpose (just after a tap), not restored when the app started.
      if (Date.now() - this.lastInput < 3000) this.lastTouch = Date.now();
      this.lookSoon();
      this.drawMarkers();
    }));
    const listen = (type, isEdit) => this.registerDomEvent(document, type, (evt) => this.onInput(evt, isEdit(evt)), { capture: true, passive: true });
    listen("pointerdown", () => false);
    listen("keydown", (evt) => evt.key?.length === 1 || ["Enter", "Backspace", "Delete", "Tab"].includes(evt.key));
    listen("input", () => true);
    listen("change", () => true);
    // Phones can close the app at any time: save as soon as it goes to the background.
    this.registerDomEvent(document, "visibilitychange", () => { if (document.hidden) this.writeSeenFile(); });

    await this.rereadNotes();
  }

  /* Read every note again: at start, and when your name or the folder changes. */
  async rereadNotes() {
    if (!this.notes) return;
    this.notes.clear();
    this.otherSeen.clear();
    for (const file of this.app.vault.getFiles()) {
      if (this.isSeenFile(file)) await this.onSeenFile(file);
      else if (this.isTracked(file)) this.readNote(file, await this.app.vault.cachedRead(file));
    }
    this.markersReady = true;
    this.firstRun();
    this.drawMarkers();
  }

  stopMarkers() {
    window.clearTimeout(this.lookTimer);
    if (this.saveTimer) this.writeSeenFile();
    this.styleEl?.remove();
    document.querySelectorAll(".us-banner").forEach((el) => el.remove());
  }

  /* First time with markers: everything already here counts as seen, so the
   * list starts empty. Skipped if another of your devices has already started. */
  firstRun() {
    if (!this.markersReady || this.seen || !this.settings.myName) return;
    const started = this.mySeenMaps().length > 0;
    this.seen = {};
    if (!started) {
      for (const [path, n] of this.notes) this.seen[path] = { h: n.hash, t: Date.now() };
    }
    this.saveSeen();
  }

  isTracked(file) {
    return file instanceof TFile && file.extension === "md" && file.path.startsWith(this.real(this.settings.folder) + "/");
  }
  isSeenFile(file) {
    return file instanceof TFile && /^us-seen-\w+\.json$/.test(file.name) && file.path.startsWith(this.real(this.settings.folder) + "/");
  }

  readNote(file, text) {
    const old = this.notes.get(file.path);
    const hash = fingerprint(text);
    this.notes.set(file.path, {
      hash,
      item: !!this.kindOf(file) && this.fm(file).concluded !== true, // can have a turn
      turn: replyTurn(this.kindOf(file), this.fm(file), text, this.settings.myName, this.partner()),
      named: namedWriter(this.fm(file), text),
      changedAt: old && old.hash === hash ? old.changedAt : (this.markersReady ? Date.now() : 0),
    });
  }

  onNoteText(file, text) {
    if (!this.isTracked(file)) return;
    const { path } = file;
    const before = this.notes.get(path)?.hash;
    const news = this.newsFor(path);
    this.readNote(file, text);
    // Your own typing. Obsidian saves up to about 2 s after it, so allow 4 s.
    const typed = this.lastEdit && Date.now() - this.lastEdit < 4000 && this.app.workspace.getActiveFile()?.path === path;
    if (typed && before && before !== this.notes.get(path).hash) this.wroteOwn(path, !news);
    this.lookSoon();
    this.drawMarkers();
  }

  async onSeenFile(file) {
    if (!this.isSeenFile(file) || file.name === `us-seen-${this.device}.json`) return;
    try {
      const data = JSON.parse(await this.app.vault.read(file));
      if (data && data.seen) this.otherSeen.set(file.path, data);
    } catch (e) { /* half-synced file: keep the last good copy */ }
    this.drawMarkers();
  }

  onRenamed(file, oldPath) {
    // A renamed folder reports itself and each note inside it.
    const note = this.notes.get(oldPath);
    this.notes.delete(oldPath);
    if (this.isTracked(file)) {
      if (note) this.notes.set(file.path, note);
      else this.app.vault.cachedRead(file).then((text) => this.onNoteText(file, text)); // back from the Archive
    }
    if (this.seen?.[oldPath]) {
      this.seen[file.path] = this.seen[oldPath];
      delete this.seen[oldPath];
      this.saveSeen();
    }
    this.drawMarkers();
  }

  mySeenMaps() {
    const mine = [...this.otherSeen.values()].filter((d) => same(d.name, this.settings.myName)).map((d) => d.seen);
    return this.seen ? [this.seen, ...mine] : mine;
  }

  /* "New", "Updated", or null when you have seen the current text. The text is
   * matched on its own, so a note renamed on another device stays seen. */
  newsFor(path) {
    const note = this.notes?.get(path);
    if (!note || !this.seen || !this.settings.myName) return null;
    const maps = this.mySeenMaps();
    if (maps.some((m) => m[path]?.h === note.hash)) return null;
    if (maps.some((m) => Object.values(m).some((s) => s.h === note.hash))) return null;
    return maps.some((m) => m[path]?.h) ? "Updated" : "New";
  }

  /* Who updated the note last: "me", "them", or null if nobody knows. */
  editorOf(path) {
    const note = this.notes.get(path);
    if (!note) return null;
    const wrote = (seen, key) => seen[path]?.[key] === note.hash || Object.values(seen).some((s) => s[key] === note.hash);
    const mine = this.mySeenMaps();
    if (mine.some((m) => wrote(m, "own"))) return "me";
    const theirs = [...this.otherSeen.values()].filter((d) => !same(d.name, this.settings.myName));
    if (theirs.some((d) => wrote(d.seen, "own")) || mine.some((m) => wrote(m, "them"))) return "them";
    // Not written by you and not seen by you: with two people, it was the other one.
    if (this.newsFor(path)) return "them";
    // From before the markers existed: go by the name in the note.
    return note.named ? (same(note.named, this.settings.myName) ? "me" : "them") : null;
  }

  markSeen(paths) {
    if (!this.seen) return;
    for (const path of paths) {
      const note = this.notes.get(path);
      if (!note) continue;
      const theirs = this.newsFor(path) && this.editorOf(path) === "them";
      this.seen[path] = { ...this.seen[path], h: note.hash, t: Date.now(), ...(theirs ? { them: note.hash } : {}) };
    }
    this.saveSeen();
    this.drawMarkers();
  }

  /* You wrote the current text. `seen` is false if it also holds unseen news. */
  wroteOwn(path, seen) {
    if (!this.seen) return;
    this.seen[path] = { ...this.seen[path], own: this.notes.get(path).hash, t: Date.now() };
    if (seen) this.markSeen([path]);
    else { this.saveSeen(); this.drawMarkers(); }
  }

  markAllRead() {
    if (!this.me() || !this.notes) return;
    this.markSeen([...this.notes.keys()]);
    new Notice("All marked as read. Notes that need a reply stay on the list.");
  }

  saveSeen() {
    // Forget notes that have been gone for 60 days.
    for (const [path, s] of Object.entries(this.seen)) {
      if (!this.notes.has(path) && Date.now() - s.t > 60 * 864e5) delete this.seen[path];
    }
    this.app.saveLocalStorage("us-seen", this.seen);
    window.clearTimeout(this.saveTimer);
    this.saveTimer = window.setTimeout(() => this.writeSeenFile(), 5000);
  }

  async writeSeenFile() {
    if (!this.saveTimer) return;
    window.clearTimeout(this.saveTimer);
    this.saveTimer = null;
    const folder = this.real(this.settings.folder);
    if (!this.seen || !this.settings.myName || !this.app.vault.getAbstractFileByPath(folder)) return;
    const path = `${folder}/us-seen-${this.device}.json`;
    const text = JSON.stringify({ name: this.settings.myName, seen: this.seen });
    try {
      const file = this.app.vault.getAbstractFileByPath(path);
      if (file instanceof TFile) await this.app.vault.modify(file, text);
      else await this.app.vault.create(path, text);
    } catch (e) { console.error("Us: could not save the seen list", e); }
  }

  /* Looking at a note marks it as seen: it must be on screen, and you must have
   * opened, tapped or typed in it. A sync into a note left open does not count. */
  onInput(evt, isEdit) {
    this.lastInput = Date.now();
    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (view && view.containerEl.contains(evt.target)) {
      this.lastTouch = this.lastInput;
      if (isEdit) this.lastEdit = this.lastInput;
      this.lookSoon();
    }
  }
  lookSoon() {
    window.clearTimeout(this.lookTimer);
    this.lookTimer = window.setTimeout(() => this.look(), 1500);
  }
  look() {
    const path = this.app.workspace.getActiveFile()?.path;
    if (document.hidden || !this.lastTouch || !this.newsFor(path)) return;
    // Obsidian saves up to about 2 s after typing, so allow 4 s.
    if (this.lastTouch < this.notes.get(path).changedAt - 4000) return;
    this.markSeen([path]);
  }

  /* Run one of your own writes. If the note had nothing unseen before, it still
   * has nothing unseen after. If it did, the marker stays. */
  async ownWrite(file, write) {
    const news = write && this.newsFor(file.path); // no `write`: you have just created the note
    if (write) {
      // Save what was just typed first, so ticking straight after typing cannot lose it.
      const views = [];
      this.app.workspace.iterateAllLeaves((leaf) => { if (leaf.view instanceof MarkdownView && leaf.view.file?.path === file.path) views.push(leaf.view); });
      for (const view of views) await view.save();
      await write();
    }
    if (!this.markersReady || !this.isTracked(file)) return;
    this.readNote(file, await this.app.vault.read(file));
    this.wroteOwn(file.path, !news);
  }

  /* Everything waiting for you: replies first, then news. */
  inbox() {
    if (!this.settings.myName) return [];
    const items = [];
    for (const [path, note] of this.notes || []) {
      const news = this.newsFor(path);
      const why = note.turn?.mine ? note.turn.why : null;
      if (why || news) items.push({ path, label: why ? "Reply" : news, why, changedAt: note.changedAt });
    }
    return items.sort((a, b) => !!b.why - !!a.why || b.changedAt - a.changedAt);
  }

  showInbox() {
    if (!this.me()) return;
    const items = this.inbox();
    if (!items.length) { new Notice("Nothing new, and no replies needed. 💚"); return; }
    if (items.some((i) => this.newsFor(i.path))) items.push({ all: true });
    const title = (path) => path.split("/").pop().replace(/\.md$/, "");
    new PickModal(this.app, items,
      (i) => (i.all ? "✓ Mark all as read" : `${i.label} · ${title(i.path)}${i.why ? ` · ${i.why}` : ""}`),
      (i) => {
        if (i.all) { this.markAllRead(); return; }
        const file = this.app.vault.getAbstractFileByPath(i.path);
        if (file instanceof TFile) this.app.workspace.getLeaf(false).openFile(file);
      }, "What's new: pick one to open").open();
  }

  /* Show the markers. In the file list, the title takes the colour of whoever
   * updated the note last. A dot and a word mark news; a word marks whose turn
   * it is. A closed folder and the floating heart show a count. File names
   * never change: the list is styled by path. */
  drawMarkers() {
    if (!this.markersReady) return;
    const items = this.inbox();
    const folders = {};
    for (const i of items) {
      const parts = i.path.split("/");
      for (let n = 1; n < parts.length; n++) {
        const folder = parts.slice(0, n).join("/");
        folders[folder] = (folders[folder] || 0) + 1;
      }
    }
    const { myColour, partnerColour } = this.settings;
    const rules = [
      `body{--us-me:${myColour};--us-them:${partnerColour};--us-me-ink:${ink(myColour)};--us-them-ink:${ink(partnerColour)};--us-me-text:${myColour};--us-them-text:${partnerColour}}`,
      `body.theme-dark{--us-me-text:${paler(myColour)};--us-them-text:${paler(partnerColour)}}`,
    ];
    for (const [path, note] of this.settings.myName ? this.notes : []) {
      const row = `.nav-file-title[data-path=${cssString(path)}]`;
      const news = this.newsFor(path);
      const who = this.editorOf(path);
      if (who) rules.push(`${row}{color:var(--us-${who}-text)!important}`);
      if (news) rules.push(`${row}{font-weight:700}`, `${row}::before{content:"";background:var(--us-${who})}`);
      if (note.turn) rules.push(`${row}::after{content:"${note.turn.mine ? "Reply" : "Waiting"}";${note.turn.mine ? "background:var(--us-reply);color:#fff" : ""}}`);
      else if (news) rules.push(`${row}::after{content:"${news}";background:var(--us-${who});color:var(--us-${who}-ink)}`);
    }
    for (const [folder, count] of Object.entries(folders)) {
      rules.push(`.nav-folder.is-collapsed>.nav-folder-title[data-path=${cssString(folder)}]::after{content:"${count}"}`);
    }
    this.styleEl.textContent = rules.join("\n");
    if (this.fab) {
      if (items.length) this.fab.setAttribute("data-count", String(items.length));
      else this.fab.removeAttribute("data-count");
    }
    this.app.workspace.iterateAllLeaves((leaf) => {
      if (leaf.view instanceof MarkdownView) this.drawBanner(leaf.view);
    });
  }

  /* The bar at the top of an open note: whose turn it is and why, the tick, and
   * a list to choose whose turn it is. */
  drawBanner(view) {
    const file = view.file;
    const note = (file && this.settings.myName && this.notes.get(file.path)) || null;
    const name = this.settings.myName;
    const partner = this.partner();
    const turn = note?.turn || null;
    const key = note?.item ? JSON.stringify([file.path, name, partner, turn]) : "";
    const old = view.containerEl.querySelector(".us-banner");
    if ((old?.dataset.key || "") === key) return;
    old?.remove();
    if (!key) return;
    const bar = view.containerEl.createDiv({ cls: `us-banner ${turn ? (turn.mine ? "us-mine" : "us-theirs") : ""}` });
    bar.dataset.key = key;
    let text = "Nobody needs to reply";
    if (turn) text = turn.mine ? `Your turn to reply: ${turn.why}` : `Waiting for ${partner}${turn.ticked ? "" : `: ${turn.why}`}`;
    bar.createSpan({ text });
    const save = async (write) => {
      try { await write(); }
      catch (e) {
        console.error("Us: could not save whose turn it is", e);
        new Notice("Us: that did not save. Try again.");
        bar.dataset.key = "stale"; // draw the bar again as it was
        this.drawBanner(view);
      }
    };
    if (!turn || turn.mine || turn.ticked) {
      const label = bar.createEl("label");
      const box = label.createEl("input", { type: "checkbox" });
      box.checked = !!turn?.ticked;
      label.createSpan({ text: `${name} has replied` });
      box.addEventListener("change", () => save(() => this.setReplied(file, box.checked)));
    }
    const label = bar.createEl("label", { text: "Turn" });
    const list = label.createEl("select", { cls: "dropdown" });
    for (const who of [name, partner, NOBODY]) list.createEl("option", { text: who, value: who });
    list.value = turn ? (turn.mine ? name : partner) : NOBODY;
    list.addEventListener("change", () => save(() => this.setTurn(file, list.value)));
    view.containerEl.insertBefore(bar, view.contentEl);
  }

  /* Your partner's name as they typed it on their own device: from their seen
   * file, else from a note they wrote, else from your settings. */
  partner() {
    const me = this.settings.myName;
    for (const d of this.otherSeen?.values() || []) if (d.name && !same(d.name, me)) return d.name;
    for (const n of this.notes?.values() || []) if (n.named && !same(n.named, me)) return n.named;
    return this.settings.partnerName;
  }

  /* Ticked: you have replied, so it is your partner's turn. Unticked: yours again. */
  async setReplied(file, replied) {
    const name = this.me(); if (!name) return;
    await this.ownWrite(file, () => this.app.fileManager.processFrontMatter(file, (fm) => this.turnOver(file, fm, replied)));
  }
  turnOver(file, fm, replied) {
    const name = this.settings.myName;
    fm.reply_from = replied ? this.partner() : name;
    if (replied) fm.replied_by = name;
    else delete fm.replied_by;
    if (this.kindOf(file) === "worry" && !same(fm.author, name)) fm.status = replied ? "answered" : "open";
  }

  /* Choose who should reply next: a name, or NOBODY. */
  async setTurn(file, who) {
    await this.ownWrite(file, () => this.app.fileManager.processFrontMatter(file, (fm) => {
      fm.reply_from = who;
      delete fm.replied_by;
      // An old question no longer explains whose turn it is.
      delete fm.reply_asked_by;
      delete fm.reply_why;
    }));
  }

  /* Ask your partner for a reply on any worry, date idea or conversation. */
  askForReply() {
    const name = this.me(); if (!name) return;
    const file = this.app.workspace.getActiveFile();
    if (!this.kindOf(file)) {
      new Notice("Open a worry, date idea or future conversation first.");
      return;
    }
    if (this.notes?.get(file.path)?.turn?.mine) {
      new Notice(`It is your turn on this note. Reply and tick "${name} has replied" first, then ask.`);
      return;
    }
    new TextModal(this.app, `What do you need from ${this.settings.partnerName}?`, "e.g. Does Saturday work for you?", false, async (why) => {
      await this.ownWrite(file, () => this.app.fileManager.processFrontMatter(file, (fm) => {
        fm.reply_asked_by = name;
        fm.reply_why = why;
        fm.reply_from = this.partner();
        delete fm.replied_by;
      }));
      new Notice(`${this.settings.partnerName} will see "Reply" on this note after the next sync.`);
    }).open();
  }

  /* paths and names */
  p(sub) { return this.real(`${this.settings.folder}/${sub}`); }

  /* Find the real path, allowing for renamed folders/files (emojis etc.).
   * Each part is matched by its plain name; unknown parts keep the default name. */
  real(path) {
    const parts = normalizePath(path).split("/");
    let folder = this.app.vault.getRoot();
    const out = [];
    for (const part of parts) {
      const kids = folder instanceof TFolder ? folder.children : [];
      const hit = kids.find((c) => c.name === part) || kids.find((c) => plain(c.name) === plain(part));
      if (hit) { out.push(hit.name); folder = hit; }
      else { out.push(part); folder = null; }
    }
    return normalizePath(out.join("/"));
  }
  me() {
    if (!this.settings.myName) {
      new Notice("Us: set your name in Settings → Us first.");
      return null;
    }
    return this.settings.myName;
  }
  kindOf(file) {
    if (!file) return null;
    for (const [k, v] of Object.entries(KINDS)) {
      if (file.path.startsWith(this.p(v.folder) + "/")) return k;
    }
    return null;
  }
  fm(file) { return this.app.metadataCache.getFileCache(file)?.frontmatter || {}; }

  async ensureFolder(path) {
    if (!this.app.vault.getAbstractFileByPath(path)) await this.app.vault.createFolder(path);
  }

  async ensureFolderDeep(path) {
    let acc = "";
    for (const part of path.split("/")) {
      acc = acc ? `${acc}/${part}` : part;
      if (!this.app.vault.getAbstractFileByPath(acc)) await this.app.vault.createFolder(acc);
    }
  }

  /* "concluded" tick box: ticked in a normal folder → move to Archive/<folder>/.
   * Unticked inside Archive/ → move back. Nothing is ever deleted. */
  async onConcluded(file, cache) {
    if (!(file instanceof TFile) || this.moving.has(file.path)) return;
    const fm = cache?.frontmatter;
    if (!fm || typeof fm.concluded !== "boolean") return;
    for (const [k, v] of Object.entries(KINDS)) {
      const live = this.p(v.folder);
      const arch = this.real(`Archive/${v.folder}`); // Archive sits next to the shared folder, at the vault's top level
      let dest = null;
      if (fm.concluded && file.path.startsWith(live + "/")) dest = arch;
      else if (!fm.concluded && file.path.startsWith(arch + "/")) dest = live;
      if (!dest) continue;
      let target = normalizePath(`${dest}/${file.name}`);
      const there = this.app.vault.getAbstractFileByPath(target);
      if (there) {
        // The same note (e.g. the other phone moved it first): leave it, so no duplicates.
        if (!fm.created || this.fm(there).created === fm.created) return;
        // A different note with the same name: move this one under a free name.
        target = this.freePath(dest, file.basename);
      }
      this.moving.add(file.path);
      try {
        await this.ensureFolderDeep(dest);
        await this.app.fileManager.renameFile(file, target);
        new Notice(fm.concluded ? "Concluded. 📦 Moved to the Archive." : "Brought back from the Archive.");
      } finally {
        this.moving.delete(file.path);
      }
      return;
    }
  }

  async getOrCreate(path, initial) {
    const found = this.app.vault.getAbstractFileByPath(path);
    if (found instanceof TFile) return found;
    const parent = path.split("/").slice(0, -1).join("/");
    if (parent) await this.ensureFolder(parent);
    return this.app.vault.create(path, initial);
  }

  /* A free path for "<name>.md" in `folder`, adding 2, 3… if the name is taken there
   * or in `alsoFreeIn`. Capitals are ignored, because Macs and iPhones ignore them. */
  freePath(folder, name, alsoFreeIn, reserved) {
    const taken = new Set(reserved);
    for (const dir of [folder, alsoFreeIn]) {
      const found = dir && this.app.vault.getAbstractFileByPath(dir);
      if (found instanceof TFolder) for (const c of found.children) taken.add(c.name.toLowerCase());
    }
    let free = `${name}.md`;
    for (let n = 2; taken.has(free.toLowerCase()); n++) free = `${name} ${n}.md`;
    return normalizePath(`${folder}/${free}`);
  }

  /* What "Take the dates off" would do: only names that start with a date, and
   * only when the note also has its date in "created". Nothing is changed here. */
  datesOffPlan() {
    const plan = [], skipped = [], reserved = {};
    for (const { folder: sub } of Object.values(KINDS)) {
      for (const dir of [this.p(sub), this.real(`Archive/${sub}`)]) {
        const folder = this.app.vault.getAbstractFileByPath(dir);
        if (!(folder instanceof TFolder)) continue;
        for (const file of [...folder.children].sort((a, b) => (a.name < b.name ? -1 : 1))) {
          if (!(file instanceof TFile) || file.extension !== "md") continue;
          const dated = /^(?:\d{2}-\d{2}-\d{4}|\d{4}-\d{2}-\d{2})(?![\d-])[ _]*(.*)$/.exec(file.basename);
          if (!dated) continue;
          if (!dated[1] || !/\d{4}/.test(String(this.fm(file).created ?? ""))) { skipped.push(file.name); continue; }
          const to = this.freePath(dir, dated[1], null, (reserved[dir] ||= new Set()));
          reserved[dir].add(to.split("/").pop().toLowerCase());
          plan.push({ from: file.path, to });
        }
      }
    }
    return { plan, skipped };
  }

  datesOff() {
    const { plan, skipped } = this.datesOffPlan();
    if (!plan.length) {
      new Notice(skipped.length ? `Nothing renamed. ${skipped.length} left as they are: no title or no date inside.` : "No note names start with a date.");
      return;
    }
    new RenameModal(this.app, "Take the dates off note names?", plan, skipped, () => this.renameAll(plan, true)).open();
  }

  datesBack() {
    const plan = (this.settings.datesTakenOff || []).map(({ from, to }) => ({ from: to, to: from }));
    if (!plan.length) { new Notice("No dates to put back. This works only on the device that took them off."); return; }
    new RenameModal(this.app, "Put the dates back on note names?", plan, [], () => this.renameAll(plan, false)).open();
  }

  /* Rename through Obsidian, so links between notes keep working. Each rename is
   * saved in this device's settings at once, so it can be undone. */
  async renameAll(plan, off) {
    let done = 0;
    for (const { from, to } of plan) {
      const file = this.app.vault.getAbstractFileByPath(from);
      if (!(file instanceof TFile) || this.app.vault.getAbstractFileByPath(to)) continue;
      try { await this.app.fileManager.renameFile(file, to); }
      catch (e) { console.error("Us: could not rename", e); continue; }
      done++;
      const log = this.settings.datesTakenOff || [];
      this.settings.datesTakenOff = off ? [...log, { from, to }] : log.filter((l) => l.to !== from);
      await this.saveSettings();
    }
    const missed = plan.length - done;
    new Notice(`${done} renamed.${missed ? ` ${missed} could not be renamed and stay as they are.` : ""}`);
  }

  /* One new note per item: "<folder>/<first words>.md" (never overwrites). */
  async newNote(kind, title, content) {
    const folder = this.p(KINDS[kind].folder);
    await this.ensureFolder(folder);
    const path = this.freePath(folder, safeName(title), this.real(`Archive/${KINDS[kind].folder}`));
    const file = await this.app.vault.create(path, content);
    await this.ownWrite(file, null);
    await this.app.workspace.getLeaf(false).openFile(file);
    return file;
  }

  showMenu(evt) {
    const menu = new Menu();
    const add = (title, icon, fn) => menu.addItem((i) => i.setTitle(title).setIcon(icon).onClick(fn));
    const waiting = this.inbox().length;
    add(waiting ? `What's new (${waiting})` : "What's new", "bell", () => this.showInbox());
    if (this.kindOf(this.app.workspace.getActiveFile())) {
      add("Ask for a reply on this note", "help-circle", () => this.askForReply());
    }
    menu.addSeparator();
    add("New worry", "cloud-rain", () => this.newWorry());
    add("Show open worries", "list", () => this.showList("worry", ["open"]));
    menu.addSeparator();
    add("Leave a little note", "mail", () => this.littleNote());
    menu.addSeparator();
    add("Add a date idea", "map-pin", () => this.dateIdea());
    add("Show date ideas", "map", () => this.showList("date", ["idea", "planned"]));
    menu.addSeparator();
    add("Add a shared to-do", "check-square", () => this.todo());
    add("Open the to-do list", "list-checks", () => this.openTodos());
    menu.addSeparator();
    add("Add a future conversation", "message-circle", () => this.futureConversation());
    add("Show future conversations", "messages-square", () => this.showList("talk", ["to talk about", "agreed"]));
    if (evt) menu.showAtMouseEvent(evt);
    else menu.showAtPosition({ x: Math.round(window.innerWidth / 2), y: Math.round(window.innerHeight / 3) });
  }

  /* A list of notes of one kind, filtered by status. */
  showList(kind, statuses) {
    const prefix = this.p(KINDS[kind].folder) + "/";
    const order = KINDS[kind].statuses;
    const files = this.app.vault.getMarkdownFiles()
      .filter((f) => f.path.startsWith(prefix) && statuses.includes(this.fm(f).status))
      .sort((a, b) => order.indexOf(this.fm(a).status) - order.indexOf(this.fm(b).status) || b.stat.ctime - a.stat.ctime);
    if (!files.length) { new Notice(`Nothing in ${KINDS[kind].folder} right now. 💚`); return; }
    new PickModal(this.app, files, (f) => `${this.fm(f).status} · ${f.basename}`,
      (f) => this.app.workspace.getLeaf(false).openFile(f), `${KINDS[kind].folder}: pick one to open`).open();
  }


  /* 1. Worries */
  newWorry() {
    const name = this.me(); if (!name) return;
    new TextModal(this.app, "What's on your mind?", "Write it how it feels…", true, async (text) => {
      const body = [
        yaml({ type: "worry", author: name, status: "open", created: stamp(), concluded: false }),
        `> [!worry] ${name} · ${stamp()}`,
        quote(text),
        "",
        "## Replies",
        "",
      ].join("\n");
      await this.newNote("worry", text, body);
      new Notice("Worry saved. It shows as open until it gets a reply.");
    }).open();
  }

  /* Reply on a worry, date idea or future conversation. */
  reply() {
    const name = this.me(); if (!name) return;
    const file = this.app.workspace.getActiveFile();
    if (!this.kindOf(file)) {
      new Notice("Open a worry, date idea or future conversation first, then reply.");
      return;
    }
    new TextModal(this.app, "Your reply", "Write your reply…", true, async (text) => {
      const block = `> [!reply] ${name} · ${stamp()}\n${quote(text)}`;
      await this.ownWrite(file, async () => {
        await this.app.vault.process(file, (data) => insertUnderHeading(data, "## Replies", `\n${block}\n`, false));
        await this.app.fileManager.processFrontMatter(file, (fm) => {
          this.turnOver(file, fm, true);
          fm.updated = stamp();
        });
      });
      new Notice("Reply added.");
    }).open();
  }

  /* 2. Little notes (one running file, newest at the top) */
  littleNote() {
    const name = this.me(); if (!name) return;
    new TextModal(this.app, "Leave a little note", "Short and sweet…", true, async (text) => {
      const file = await this.getOrCreate(this.p("Little notes.md"), "# Little notes\n\n## Notes\n");
      const line = `- **${name}** · ${stamp()}: ${text.replace(/\n+/g, " ")}`;
      await this.ownWrite(file, () => this.app.vault.process(file, (d) => insertUnderHeading(d, "## Notes", line, true)));
      new Notice("Note left.");
    }).open();
  }

  /* 3. Date ideas: one note each */
  dateIdea() {
    const name = this.me(); if (!name) return;
    new TextModal(this.app, "Add a date idea", "e.g. Sky Garden at sunset", false, async (text) => {
      const body = [
        yaml({ type: "date-idea", status: "idea", added_by: name, created: stamp(), when: "", concluded: false }),
        `# ${text}`,
        "",
        "## Notes",
        "",
      ].join("\n");
      await this.newNote("date", text, body);
      new Notice("Date idea added.");
    }).open();
  }

  /* 4. Shared to-dos: one checklist file */
  todoFile() {
    return this.getOrCreate(this.p("To-dos.md"), "# Shared to-dos\n\n## To do\n\n## Done\n");
  }

  todo() {
    const name = this.me(); if (!name) return;
    new TextModal(this.app, "Add a shared to-do", "e.g. Book restaurant for Saturday", false, async (text) => {
      const file = await this.todoFile();
      await this.ownWrite(file, () => this.app.vault.process(file, (d) => insertUnderHeading(d, "## To do", `- [ ] ${text} (${name})`, false)));
      new Notice("To-do added.");
    }).open();
  }

  async openTodos() {
    const file = await this.todoFile();
    await this.app.workspace.getLeaf(false).openFile(file);
  }

  /* 5. Future conversations: one note each, agreed only when both agree */
  futureConversation() {
    const name = this.me(); if (!name) return;
    new TextModal(this.app, "What would you like to talk about?", "e.g. Saving for a trip together", false, (topic) => {
      new TextModal(this.app, "Why does it matter to you?", "One or two lines…", true, async (why) => {
        const body = [
          yaml({ type: "future-conversation", status: "to talk about", raised_by: name, created: stamp(), agreed_by: [], talk_in_person: false, concluded: false }),
          `# ${topic}`,
          "",
          `## Why it matters to ${name}`,
          quote(why),
          "",
          "## Notes",
          "",
        ].join("\n");
        await this.newNote("talk", topic, body);
        new Notice("Added. It's not agreed until you both agree.");
      }).open();
    }).open();
  }

};

/* ---------- settings ---------- */

class UsSettingTab extends PluginSettingTab {
  constructor(app, plugin) { super(app, plugin); this.plugin = plugin; }
  display() {
    const { containerEl } = this;
    containerEl.empty();
    new Setting(containerEl)
      .setName("Your name")
      .setDesc("Shown on everything you add. Each person sets their own.")
      .addText((t) => t.setValue(this.plugin.settings.myName).onChange(async (v) => {
        this.plugin.settings.myName = v.trim();
        await this.plugin.saveSettings();
        await this.plugin.rereadNotes();
      }));
    new Setting(containerEl)
      .setName("Partner's name")
      .setDesc("The other person's name.")
      .addText((t) => t.setValue(this.plugin.settings.partnerName).onChange(async (v) => {
        this.plugin.settings.partnerName = v.trim() || "Partner";
        await this.plugin.saveSettings();
        await this.plugin.rereadNotes();
      }));
    const colour = (name, key) => new Setting(containerEl)
      .setName(name)
      .setDesc("Notes this person updated last show in this colour in the file list, on this device.")
      .addColorPicker((c) => c.setValue(this.plugin.settings[key]).onChange(async (v) => {
        this.plugin.settings[key] = v;
        await this.plugin.saveSettings();
        this.plugin.drawMarkers();
      }));
    colour("Your colour", "myColour");
    colour("Partner's colour", "partnerColour");
    new Setting(containerEl)
      .setName("Floating heart button")
      .setDesc("Phones only: a ❤️ button on screen that opens the heart menu.")
      .addToggle((t) => t.setValue(this.plugin.settings.floatingHeart).onChange(async (v) => {
        this.plugin.settings.floatingHeart = v;
        await this.plugin.saveSettings();
        this.plugin.updateFloatingHeart();
      }));
    new Setting(containerEl)
      .setName("Shared folder")
      .setDesc("The folder you share. Default: Us")
      .addText((t) => t.setValue(this.plugin.settings.folder).onChange(async (v) => {
        this.plugin.settings.folder = v.trim() || "Us";
        await this.plugin.saveSettings();
        await this.plugin.rereadNotes();
      }));
  }
}
