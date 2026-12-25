/* Us: a small Obsidian plugin for a shared couple folder.
 * Plain JavaScript, no build step. Works on desktop and iPhone.
 * v0.4: one note per item for Worries/, Date ideas/, Future conversations/.
 * To-dos and little notes stay in one file each (To-dos.md, Little notes.md).
 * v0.8: tick "concluded" on a worry, date idea or topic → it moves into Archive/.
 * v0.9: Archive/ lives at the top of the vault, next to the shared folder.
 * v0.10: "Open heart menu" command, for the phone toolbar when the ribbon is hidden.
 * v0.11: floating ❤️ button on phones: one tap opens the heart menu.
 *       Untick it inside Archive/ → it moves back.
 */
const {
  Plugin, Modal, Setting, Notice, PluginSettingTab, TFile, TFolder, Menu, Platform,
  FuzzySuggestModal, normalizePath, moment,
} = require("obsidian");

const DEFAULTS = { myName: "", partnerName: "Partner", folder: "Us", floatingHeart: true };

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
    cmd("reply", "Reply to this worry", () => this.reply());
    cmd("open-worries", "Show open worries", () => this.showList("worry", ["open"]));
    cmd("little-note", "Leave a little note", () => this.littleNote());
    cmd("date-idea", "Add a date idea", () => this.dateIdea());
    cmd("show-dates", "Show date ideas", () => this.showList("date", ["idea", "planned"]));
    cmd("todo", "Add a shared to-do", () => this.todo());
    cmd("show-todos", "Open the to-do list", () => this.openTodos());
    cmd("future-conversation", "Add a future conversation", () => this.futureConversation());
    cmd("show-talks", "Show future conversations", () => this.showList("talk", ["to talk about", "agreed"]));
  }

  async saveSettings() { await this.saveData(this.settings); }

  /* Floating heart button (phones only): always on screen, one tap opens the menu. */
  updateFloatingHeart() {
    if (this.fab) { this.fab.remove(); this.fab = null; }
    if (!Platform.isMobile || !this.settings.floatingHeart) return;
    const btn = document.body.createEl("button", { cls: "us-fab", text: "❤️", attr: { "aria-label": "Us" } });
    btn.addEventListener("click", (evt) => this.showMenu(evt));
    this.fab = btn;
  }

  onunload() {
    if (this.fab) this.fab.remove();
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
      const target = normalizePath(`${dest}/${file.name}`);
      // Already there (e.g. the other phone moved it first): leave it, so no duplicates.
      if (this.app.vault.getAbstractFileByPath(target)) return;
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

  /* One new note per item: "<folder>/DD-MM-YYYY <first words>.md" (never overwrites). */
  async newNote(kind, title, content) {
    const folder = this.p(KINDS[kind].folder);
    await this.ensureFolder(folder);
    const base = `${folder}/${moment().format("DD-MM-YYYY")} ${safeName(title)}`;
    let path = normalizePath(`${base}.md`);
    for (let n = 2; this.app.vault.getAbstractFileByPath(path); n++) path = normalizePath(`${base} ${n}.md`);
    const file = await this.app.vault.create(path, content);
    await this.app.workspace.getLeaf(false).openFile(file);
    return file;
  }

  showMenu(evt) {
    const menu = new Menu();
    const add = (title, icon, fn) => menu.addItem((i) => i.setTitle(title).setIcon(icon).onClick(fn));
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

  reply() {
    const name = this.me(); if (!name) return;
    const file = this.app.workspace.getActiveFile();
    if (this.kindOf(file) !== "worry") {
      new Notice("Open a worry note first, then reply.");
      return;
    }
    new TextModal(this.app, "Your reply", "Write your reply…", true, async (text) => {
      const block = `> [!reply] ${name} · ${stamp()}\n${quote(text)}`;
      await this.app.vault.process(file, (data) => insertUnderHeading(data, "## Replies", `\n${block}\n`, false));
      await this.app.fileManager.processFrontMatter(file, (fm) => {
        if (fm.author !== name) fm.status = "answered";
        fm.updated = stamp();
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
      await this.app.vault.process(file, (d) => insertUnderHeading(d, "## Notes", line, true));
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
      await this.app.vault.process(file, (d) => insertUnderHeading(d, "## To do", `- [ ] ${text} (${name})`, false));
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
      }));
    new Setting(containerEl)
      .setName("Partner's name")
      .setDesc("The other person's name.")
      .addText((t) => t.setValue(this.plugin.settings.partnerName).onChange(async (v) => {
        this.plugin.settings.partnerName = v.trim() || "Partner";
        await this.plugin.saveSettings();
      }));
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
      }));
  }
}
