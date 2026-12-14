// Worktrunk worktree dialog: { space, action: "switch" | "remove" }.
//
// Adapted from Herdr's shipped worktree mod, but every change goes through
// `wt`, so the hooks in worktrunk's config (per-worktree databases, .env,
// teardown) run, as they do in the herdr TUI's worktrunk plugin.
//
// switch: pick a branch (local or remote) or type a new name; the worktree
// opens as its own space, which the sidebar nests under the repo.
// remove: closes the space, then runs `wt remove --foreground`.

import { View, div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, Scrollbar } from "gpui-base";
import { run, props, closeOverlay, theme, spaces, panes, terminals, exec, home, notify, checking } from "herdr";

const WT_TIMEOUT = 600_000;

// Where a space is now: its first terminal's live folder, else where it was made.
function place(s, all = panes()) {
  if (!s) return null;
  const tabs = new Set((s.tabs ?? []).map((c) => c.id));
  return all.find((p) => tabs.has(p.tab) && p.cwd)?.cwd || s.folder || null;
}

const tilde = (path, userHome) => (userHome && path.startsWith(userHome) ? `~${path.slice(userHome.length)}` : path);
const ago = (s) => {
  const d = Date.now() / 1000 - s;
  return d < 3600 ? `${Math.max(1, Math.round(d / 60))}m` : d < 86400 ? `${Math.round(d / 3600)}h` : d < 86400 * 60 ? `${Math.round(d / 86400)}d` : `${Math.round(d / 86400 / 30)}mo`;
};
// wt's output, without colors, cut to its last lines for the dialog.
const tail = (text, lines = 12) => text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").trim().split("\n").slice(-lines).join("\n");

async function git(cwd, args, on, timeout) {
  const r = await exec("git", args, { cwd, on, ...(timeout === undefined ? {} : { timeout }) });
  return { ok: r.code === 0, out: (r.stdout ?? "").trim(), err: (r.stderr ?? r.stdout ?? "").trim() };
}

async function wt(cwd, args, on) {
  const r = await exec("wt", args, { cwd, on, timeout: WT_TIMEOUT });
  const out = tail(`${r.stdout ?? ""}\n${r.stderr ?? ""}`);
  return { ok: r.code === 0, out: out || `wt exited with code ${r.code}.` };
}

// The repo a folder belongs to: its main checkout and name, the folder's own
// checkout and branch, and whether that checkout is a linked worktree. null outside git.
async function repoOf(folder, on) {
  const [top, common, branch] = await Promise.all([
    git(folder, ["rev-parse", "--show-toplevel"], on),
    git(folder, ["rev-parse", "--path-format=absolute", "--git-common-dir"], on),
    git(folder, ["branch", "--show-current"], on),
  ]);
  if (!top.ok) {
    if (/^fatal: not a git repository\b/i.test(top.err)) return null;
    throw new Error(top.err || "git rev-parse --show-toplevel failed.");
  }
  if (!common.ok) throw new Error(common.err || "git rev-parse --git-common-dir failed.");
  const main = common.out.endsWith("/.git") ? common.out.slice(0, -5) : common.out;
  const parts = main.split("/"), name = parts.at(-1) === ".bare" ? parts.at(-2) : parts.at(-1);
  const head = await git(main, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], on);
  const base = head.ok ? head.out.replace(/^origin\//, "") : null;
  return { top: top.out, main, name, linked: main !== top.out, branch: branch.ok ? branch.out : "", base };
}

// Branch -> worktree path, from `git worktree list`.
async function worktrees(repo, on) {
  const list = await git(repo.main, ["-c", "core.quotePath=false", "worktree", "list", "--porcelain"], on);
  if (!list.ok) throw new Error(list.err || "git worktree list failed.");
  const out = new Map();
  for (const block of list.out.split(/\n\n+/)) {
    const lines = block.split("\n");
    const path = lines.find((l) => l.startsWith("worktree "))?.slice(9);
    const branch = lines.find((l) => l.startsWith("branch "))?.slice(7).replace(/^refs\/heads\//, "");
    if (path && branch && !lines.some((l) => l === "bare" || l.startsWith("prunable"))) out.set(branch, path);
  }
  return out;
}

// Local branches, then origin's branches with no local one: { name, at, path, remote },
// most recently committed first.
async function branches(repo, on) {
  const [trees, refs] = await Promise.all([
    worktrees(repo, on),
    git(repo.main, ["for-each-ref", "--format=%(refname)%09%(committerdate:unix)", "refs/heads", "refs/remotes/origin"], on),
  ]);
  if (!refs.ok) throw new Error(refs.err || "git for-each-ref failed.");
  const local = new Map(), remote = new Map();
  for (const [ref, at] of refs.out.split("\n").filter(Boolean).map((l) => l.split("\t"))) {
    if (ref.startsWith("refs/heads/")) local.set(ref.slice(11), Number(at) || 0);
    else if (ref !== "refs/remotes/origin/HEAD") remote.set(ref.slice(20), Number(at) || 0);
  }
  const out = [...local].map(([name, at]) => ({ name, at, path: trees.get(name) ?? null, remote: false }));
  for (const [name, at] of remote) if (!local.has(name)) out.push({ name, at, path: null, remote: true });
  return out.sort((a, b) => Boolean(b.path) - Boolean(a.path) || b.at - a.at);
}

// The space showing a checkout: its first terminal is in it, and not in a deeper checkout.
function spaceOf(path, paths, on) {
  const inside = (p, dir) => p === dir || p.startsWith(dir + "/");
  const paneList = panes();
  return spaces().find((s) => (s.machine ?? null) === (on ?? null) && (() => {
    const at = place(s, paneList);
    if (!at || !inside(at, path)) return false;
    return !paths.some((p) => p !== path && p.length > path.length && inside(at, p));
  })());
}

export default class WtWorktree extends View {
  init(_props, cx) {
    this.spaceId = this.space()?.id;
    this.on = this.space()?.machine ?? null;
    this.removing = props()?.action === "remove";
    this.text = "";
    this.list = undefined;
    this.at = 0;
    this.input = InputState.new({ value: "", placeholder: "filter branches, or type a new branch name" });
    this.input.on("change", (_e, cx) => { this.text = this.input.value(); this.error = ""; this.at = 0; cx.notify(); });
    this.input.on("submit", (_e, cx) => this.choose(this.rows()[this.at], cx));
    this.inputFocused = true;
    this.input.on("focus", (_e, cx) => { this.inputFocused = true; cx.notify(); });
    this.input.on("blur", (_e, cx) => { this.inputFocused = false; cx.notify(); });
    this.handle = cx.focus_handle();
    this.handle.focus();
    this.busy = false;
    this.error = "";
    this.repo = undefined; // undefined: looking, null: not in git
    this.dirty = false;
    if (checking()) return;
    cx.spawn(async (cx) => {
      try {
        if (this.on) {
          const r = await exec("sh", ["-c", 'printf %s "$HOME"'], { on: this.on });
          this.userHome = r.stdout.trim();
        } else {
          this.userHome = home();
        }
        this.folder = place(this.space()) || this.userHome;
        const repo = await repoOf(this.folder, this.on);
        if (repo && this.removing) {
          this.dirty = (await git(repo.top, ["--no-optional-locks", "status", "--porcelain"], this.on)).out !== "";
        }
        if (repo && !this.removing) this.list = await branches(repo, this.on);
        this.repo = repo;
        cx.notify();
        this.handle.focus();
        if (!this.removing) cx.timer.after(100, () => this.input.focus());
      } catch (error) { this.repo = null; this.error = String(error); cx.notify(); }
    });
  }

  // The space it opened for; the shown one when no space was given. Once that
  // space is closed, this is undefined, never another space.
  space() {
    const id = props()?.space;
    return id ? spaces().find((s) => s.id === id) : spaces().find((s) => s.active);
  }

  close() {
    closeOverlay(props().overlay);
  }

  // Branch rows matching the filter, then the ways to create the typed name.
  rows() {
    const f = this.text.trim();
    const lower = f.toLowerCase();
    const found = (this.list ?? []).filter((b) => !lower || b.name.toLowerCase().includes(lower)).slice(0, 200);
    if (!f || (this.list ?? []).some((b) => b.name === f)) return found;
    const r = this.repo;
    const creates = [{ create: f, base: "^", label: `from ${r?.base ?? "the default branch"}` }];
    if (r?.branch && r.branch !== r.base) creates.push({ create: f, base: "@", label: `from ${r.branch}` });
    return [...found, ...creates];
  }

  choose(row, cx) {
    if (!row || !this.repo) return;
    this.start(cx, () => this.switchTo(row));
  }

  // Enter can arrive twice (the field's submit and the dialog's key): busy is set before the task starts.
  start(cx, task) {
    if (this.busy) return;
    this.busy = true;
    cx.spawn(async (cx) => this.work(cx, task));
  }

  async work(cx, task) {
    this.error = "";
    cx.notify();
    try { this.error = await task(cx); }
    catch (error) { this.error = String(error); }
    this.busy = false;
    if (!this.error) this.close();
    cx.notify();
  }

  async switchTo(row) {
    const name = row.create ?? row.name;
    if (!row.path) {
      const args = row.create
        ? ["switch", "--create", name, "--base", row.base, "--no-cd"]
        : ["switch", name, "--no-cd"];
      const r = await wt(this.repo.top, args, this.on);
      if (!r.ok) return r.out;
    }
    const trees = await worktrees(this.repo, this.on);
    const path = trees.get(name);
    if (!path) return `wt finished, but no worktree has ${name} checked out.`;
    const s = spaceOf(path, [...trees.values()], this.on);
    // Leave spaces unnamed so they follow the checkout folder and nest under the repo.
    if (s) run("space.select", { id: s.id });
    else run("space.new", { folder: path, machine: this.on ?? "" });
    if (!row.path) notify({ title: `Worktree ${name}`, body: tilde(path, this.userHome), level: "info" });
    return "";
  }

  async remove(cx) {
    const s = spaces().find((x) => x.id === this.spaceId);
    // Close the space first: the pre-remove hook drops the databases, which
    // fails while a server or console in the space still holds a connection.
    if (s?.id) {
      const tabs = new Set(s.tabs.map((tab) => tab.id));
      this.closing ??= new Set(panes().filter((p) => p.terminal && tabs.has(p.tab)).map((p) => p.terminal));
      run("space.close", { id: s.id, confirmed: true });
    }
    const deadline = Date.now() + 10_000;
    while (this.closing?.size && terminals().some((t) => t.state === "live" && this.closing.has(t.address))) {
      if (Date.now() >= deadline) return "The space's terminals haven't stopped yet. Press Enter to check again.";
      await cx.sleep(50);
    }
    const r = await wt(this.repo.main, ["remove", "--foreground", ...(this.dirty ? ["--force"] : []), this.repo.top], this.on);
    if (!r.ok) return r.out;
    notify({ title: "Worktree removed", body: tilde(this.repo.top, this.userHome), level: "info" });
    return "";
  }

  key(e, cx) {
    if (e.key === "escape") return this.close();
    if (this.removing) {
      if (e.key === "enter" && this.repo?.linked) this.start(cx, (cx) => this.remove(cx));
      return;
    }
    const n = this.rows().length;
    if (e.key === "enter") this.choose(this.rows()[this.at], cx);
    else if ((e.key === "down" || e.key === "up") && n) this.at = (this.at + (e.key === "down" ? 1 : n - 1)) % n;
    else return;
    cx.stop_propagation();
    cx.notify();
  }

  footer(t, text) {
    return h_flex().justify_end().gap(6).text_size(11).text_color(t.dim)
      .when(this.busy, (el) => el.child(div().frames(["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"], 90)))
      .child(this.busy ? "running wt…" : text);
  }

  errorBlock(t) {
    return div().flex_none().p(8).rounded(6).bg(t.background).text_size(11.5).text_color(t.blocked).child(this.error);
  }

  renderSwitch(t) {
    const r = this.repo;
    const rows = this.rows();
    const row = (b, i) => {
      const on = i === this.at;
      const open = b.path && spaceOf(b.path, (this.list ?? []).filter((x) => x.path).map((x) => x.path), this.on);
      const tag = b.create ? b.label : open ? "open" : b.path ? "worktree" : b.remote ? "origin" : b.at ? ago(b.at) : "";
      return v_flex().id(`wt-${i}`).flex_none().h(b.path ? 44 : 32).px(10).justify_center().rounded(7).cursor_pointer()
        .when(on, (el) => el.bg(t.selected))
        .when(!on, (el) => el.hover((s) => s.bg(t.hover)))
        .on_click((_e, cx) => this.choose(b, cx))
        .child(h_flex().gap(8).items_center()
          .child(div().flex_1().min_w(0).truncate().text_color(b.create ? t.accent : t.foreground)
            .child(b.create ? `Create ${b.create}` : b.name))
          .child(div().flex_none().text_size(11).text_color(open ? t.accent : t.dim).child(tag)))
        .when(Boolean(b.path), (el) => el.child(div().truncate().text_size(11.5).text_color(t.dim).child(tilde(b.path, this.userHome))));
    };
    return v_flex().id("wt-worktree").track_focus(this.handle).on_key_down((e, cx) => this.key(e, cx))
      .size_full().p(16).gap(10).bg(t.popover).text_size(13)
      .child(div().font_semibold().text_color(t.foreground).child(`Worktree${r ? ` of ${r.name}` : ""}`))
      .when(r === undefined, (el) => el.child(div().text_color(t.muted).child("…")))
      .when(r === null && !this.error, (el) => el.child(div().text_color(t.muted).child(`${tilde(this.folder ?? "This folder", this.userHome)} is not in a git repository.`)))
      .when(Boolean(r && this.list), (el) => el
        .child(Input.new(this.input).h(32).px(10).items_center().rounded(6).border(1)
          .border_color(this.inputFocused ? t.accent : t.input).bg(t.background).text_color(t.foreground))
        .child(div().relative().flex_1().min_h(0)
          .child(v_flex().id("wt-list").size_full().overflow_y_scroll().children(rows.map(row))
            .when(rows.length === 0, (el) => el.child(div().p(10).text_color(t.dim).child("No branches."))))
          .child(Scrollbar.vertical("wt-list").absolute().inset_0())))
      .when(Boolean(this.error), (el) => el.child(this.errorBlock(t)))
      .child(this.footer(t, "↑↓ choose · ↵ switch or create · esc close"));
  }

  renderRemove(t) {
    const r = this.repo;
    const s = this.space();
    const detail = r === undefined ? "…"
      : r === null ? `${tilde(this.folder ?? "This folder", this.userHome)} is not in a git repository.`
        : !r.linked ? "This is the repository's main checkout, not a worktree."
          : `Closes the space, then runs wt remove on ${tilde(r.top, this.userHome)}: the pre-remove hooks drop its databases, and the branch is deleted if it is merged.`;
    const blocked = !r?.linked;
    return v_flex().id("wt-worktree").track_focus(this.handle).on_key_down((e, cx) => this.key(e, cx))
      .size_full().p(16).gap(10).bg(t.popover).text_size(13)
      .child(div().font_semibold().text_color(t.foreground).child(`Remove worktree ${r?.branch || s?.name || ""}?`))
      .when(!this.error || r, (el) => el.child(div().text_color(t.muted).child(detail)))
      .when(this.dirty, (el) => el.child(div().text_color(t.blocked).child("It has uncommitted changes: they will be lost.")))
      .when(Boolean(this.error), (el) => el.child(this.errorBlock(t)))
      .child(div().flex_1())
      .child(this.footer(t, blocked ? "esc close" : "↵ remove · esc cancel"));
  }

  render() {
    const t = theme();
    return this.removing ? this.renderRemove(t) : this.renderSwitch(t);
  }
}
