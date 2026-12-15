/* Us: a small Obsidian plugin for a shared couple folder.
 * Plain JavaScript, no build step. Works on desktop and iPhone.
 * Phase 1: worries with replies, little notes, date ideas, to-dos.
 */
const {
  Plugin, Modal, Setting, Notice, PluginSettingTab, TFile, Menu,
  FuzzySuggestModal, normalizePath, moment,
} = require("obsidian");

const DEFAULTS = { myName: "", partnerName: "Partner", folder: "Us" };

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

/* ---------- list of open worries ---------- */

class OpenWorriesModal extends FuzzySuggestModal {
  constructor(app, files) {
    super(app);
    this.files = files;
    this.setPlaceholder("Open worries (waiting for a reply)");
  }
  getItems() { return this.files; }
  getItemText(file) { return file.basename; }
  onChooseItem(file) { this.app.workspace.getLeaf(false).openFile(file); }
}

/* ---------- the plugin ---------- */

module.exports = class UsPlugin extends Plugin {
  async onload() {
    this.settings = Object.assign({}, DEFAULTS, await this.loadData());
    this.addSettingTab(new UsSettingTab(this.app, this));

    this.addRibbonIcon("heart", "Us", (evt) => this.showMenu(evt));

    this.addCommand({ id: "new-worry", name: "New worry", callback: () => this.newWorry() });
    this.addCommand({ id: "reply", name: "Reply to this worry", callback: () => this.reply() });
    this.addCommand({ id: "open-worries", name: "Show open worries", callback: () => this.openWorries() });
    this.addCommand({ id: "little-note", name: "Leave a little note", callback: () => this.littleNote() });
    this.addCommand({ id: "date-idea", name: "Add a date idea", callback: () => this.dateIdea() });
    this.addCommand({ id: "todo", name: "Add a shared to-do", callback: () => this.todo() });
    this.addCommand({ id: "future-conversation", name: "Add a future conversation", callback: () => this.futureConversation() });
  }

  async saveSettings() { await this.saveData(this.settings); }

  /* paths */
  p(sub) { return normalizePath(`${this.settings.folder}/${sub}`); }
  me() {
    if (!this.settings.myName) {
      new Notice("Us: set your name in Settings → Us first.");
      return null;
    }
    return this.settings.myName;
  }

  async ensureFolder(path) {
    if (!this.app.vault.getAbstractFileByPath(path)) await this.app.vault.createFolder(path);
  }

  async getOrCreate(path, initial) {
    const found = this.app.vault.getAbstractFileByPath(path);
    if (found instanceof TFile) return found;
    const parent = path.split("/").slice(0, -1).join("/");
    if (parent) await this.ensureFolder(parent);
    return this.app.vault.create(path, initial);
  }

  showMenu(evt) {
    const menu = new Menu();
    const add = (title, icon, fn) => menu.addItem((i) => i.setTitle(title).setIcon(icon).onClick(fn));
    add("New worry", "cloud-rain", () => this.newWorry());
    add("Reply to this worry", "heart", () => this.reply());
    add("Show open worries", "list", () => this.openWorries());
    add("Leave a little note", "mail", () => this.littleNote());
    add("Add a date idea", "map-pin", () => this.dateIdea());
    add("Add a shared to-do", "check-square", () => this.todo());
    add("Add a future conversation", "message-circle", () => this.futureConversation());
    menu.showAtMouseEvent(evt);
  }

  /* 1. Worries */
  newWorry() {
    const name = this.me(); if (!name) return;
    new TextModal(this.app, "What's on your mind?", "Write it how it feels…", true, async (text) => {
      const date = moment().format("DD-MM-YYYY");
      const base = `Worries/${date} ${safeName(text)}`;
      let path = this.p(`${base}.md`);
      for (let n = 2; this.app.vault.getAbstractFileByPath(path); n++) path = this.p(`${base} ${n}.md`);
      const quoted = text.split("\n").map((l) => `> ${l}`).join("\n");
      const body = [
        "---",
        `author: ${name}`,
        "status: open",
        `created: ${stamp()}`,
        "---",
        `> [!worry] ${name} · ${stamp()}`,
        quoted,
        "",
        "## Replies",
        "",
      ].join("\n");
      const file = await this.getOrCreate(path, body);
      await this.app.workspace.getLeaf(false).openFile(file);
      new Notice("Worry saved. It will show as open until it gets a reply.");
    }).open();
  }

  reply() {
    const name = this.me(); if (!name) return;
    const file = this.app.workspace.getActiveFile();
    if (!file || !file.path.startsWith(this.p("Worries/"))) {
      new Notice("Open a worry note first, then reply.");
      return;
    }
    new TextModal(this.app, "Your reply", "Write your reply…", true, async (text) => {
      const quoted = text.split("\n").map((l) => `> ${l}`).join("\n");
      const block = `> [!reply] ${name} · ${stamp()}\n${quoted}`;
      await this.app.vault.process(file, (data) => insertUnderHeading(data, "## Replies", `\n${block}\n`, false));
      await this.app.fileManager.processFrontMatter(file, (fm) => {
        if (fm.author !== name) fm.status = "answered";
        fm.updated = stamp();
      });
      new Notice("Reply added.");
    }).open();
  }

  openWorries() {
    const prefix = this.p("Worries/");
    const open = this.app.vault.getMarkdownFiles().filter((f) => {
      if (!f.path.startsWith(prefix)) return false;
      const fm = this.app.metadataCache.getFileCache(f)?.frontmatter;
      return fm && fm.status === "open";
    });
    if (!open.length) { new Notice("No open worries. 💚"); return; }
    new OpenWorriesModal(this.app, open).open();
  }

  /* 2. Little notes (newest at the top) */
  littleNote() {
    const name = this.me(); if (!name) return;
    new TextModal(this.app, "Leave a little note", "Short and sweet…", true, async (text) => {
      const file = await this.getOrCreate(this.p("Little notes.md"), "# Little notes\n\n## Notes\n");
      const line = `- **${name}** · ${stamp()}: ${text.replace(/\n+/g, " ")}`;
      await this.app.vault.process(file, (d) => insertUnderHeading(d, "## Notes", line, true));
      new Notice("Note left.");
    }).open();
  }

  /* 3. Date ideas */
  dateIdea() {
    const name = this.me(); if (!name) return;
    new TextModal(this.app, "Add a date idea", "e.g. Sky Garden at sunset", false, async (text) => {
      const file = await this.getOrCreate(this.p("Date ideas.md"), "# Date ideas\n\n## Ideas\n\n## Planned\n\n## Done\n");
      await this.app.vault.process(file, (d) => insertUnderHeading(d, "## Ideas", `- [ ] ${text} (${name})`, false));
      new Notice("Date idea added.");
    }).open();
  }

  /* 4. Shared to-dos */
  todo() {
    const name = this.me(); if (!name) return;
    new TextModal(this.app, "Add a shared to-do", "e.g. Book restaurant for Saturday", false, async (text) => {
      const file = await this.getOrCreate(this.p("To-dos.md"), "# Shared to-dos\n\n## To do\n\n## Done\n");
      await this.app.vault.process(file, (d) => insertUnderHeading(d, "## To do", `- [ ] ${text} (${name})`, false));
      new Notice("To-do added.");
    }).open();
  }

  /* 5. Future conversations (both must tick to agree) */
  futureConversation() {
    const name = this.me(); if (!name) return;
    const partner = this.settings.partnerName || "Partner";
    new TextModal(this.app, "What would you like to talk about?", "e.g. Saving for a trip together", false, (topic) => {
      new TextModal(this.app, "Why does it matter to you?", "One or two lines…", true, async (why) => {
        const file = await this.getOrCreate(this.p("Future conversations.md"),
          "# Future conversations 💬\n\n> Nothing here is agreed yet. A topic moves to ✅ Agreed only when both of us tick it.\n\n## 💭 To talk about\n\n## ✅ Agreed\n\n## ⏸ Not now\n");
        const block = [
          "",
          `### ${topic}`,
          `- Raised by: ${name} · ${moment().format("DD MMM YYYY")}`,
          `- Why it matters to me: ${why.replace(/\n+/g, " ")}`,
          `- [ ] ${name} agrees`,
          `- [ ] ${partner} agrees`,
          "- [ ] Rather talk in person",
        ].join("\n");
        await this.app.vault.process(file, (d) => insertUnderHeading(d, "## 💭 To talk about", block, false));
        new Notice("Added. It's not agreed until you both tick it.");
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
      .setDesc("Shown on your worries, replies and notes. Each person sets their own.")
      .addText((t) => t.setValue(this.plugin.settings.myName).onChange(async (v) => {
        this.plugin.settings.myName = v.trim();
        await this.plugin.saveSettings();
      }));
    new Setting(containerEl)
      .setName("Partner's name")
      .setDesc("Used for the 'agrees' tick boxes in Future conversations.")
      .addText((t) => t.setValue(this.plugin.settings.partnerName).onChange(async (v) => {
        this.plugin.settings.partnerName = v.trim() || "Partner";
        await this.plugin.saveSettings();
      }));
    new Setting(containerEl)
      .setName("Shared folder")
      .setDesc("The folder you share with Relay. Default: Us")
      .addText((t) => t.setValue(this.plugin.settings.folder).onChange(async (v) => {
        this.plugin.settings.folder = v.trim() || "Us";
        await this.plugin.saveSettings();
      }));
  }
}
