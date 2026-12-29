// Agents the board starts. Each one is a Claude Code session, driven through the Claude Agent SDK,
// working in its own git worktree on its own branch cut from origin/dev.
import { query } from '@anthropic-ai/claude-agent-sdk';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { git, toEvents, describeTool, riskOf, redact, clip, endsWithQuestion, slugify } from './util.mjs';

const MODES = new Set(['default', 'acceptEdits', 'plan']); // the board never offers a mode that skips approval
const MAX_EVENTS = 4000;

class Inbox {
  // A queue the SDK reads the owner's messages from; it stays open until the turn ends.
  constructor() {
    this.items = [];
    this.wake = null;
    this.closed = false;
  }
  push(text) {
    this.items.push({ type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null });
    this.wake?.();
  }
  close() {
    this.closed = true;
    this.wake?.();
  }
  async *[Symbol.asyncIterator]() {
    for (;;) {
      while (this.items.length) yield this.items.shift();
      if (this.closed) return;
      await new Promise((r) => (this.wake = r));
      this.wake = null;
    }
  }
}

export class Agents {
  constructor({ repo, worktreeRoot, dataDir, claudeBin, maxRunning, onChange, onEvent }) {
    Object.assign(this, { repo, worktreeRoot, dataDir, claudeBin, maxRunning, onChange, onEvent });
    this.map = new Map();
    this.live = new Map(); // id -> { q, inbox, abort, tools, approvals: Map }
    fs.mkdirSync(path.join(dataDir, 'events'), { recursive: true });
    this.#load();
  }

  // ---------- storage ----------
  #file() {
    return path.join(this.dataDir, 'agents.json');
  }
  #eventsFile(id) {
    return path.join(this.dataDir, 'events', `${id}.jsonl`);
  }
  #load() {
    let saved = [];
    try {
      saved = JSON.parse(fs.readFileSync(this.#file(), 'utf8'));
    } catch {}
    for (const a of saved) {
      a.pending = [];
      // Agents cannot outlive the board process; anything that was mid-turn is now stopped.
      if (['queued', 'starting', 'working', 'waiting'].includes(a.status) && !(a.status === 'waiting' && a.waitingFor === 'reply')) {
        a.status = 'stopped';
        a.note = 'The board was restarted while this agent was running. Send a message to continue it.';
        a.endedAt = a.endedAt || Date.now();
      }
      this.map.set(a.id, a);
    }
  }
  #save() {
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      const tmp = `${this.#file()}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify([...this.map.values()], null, 1));
      fs.renameSync(tmp, this.#file());
    }, 150);
  }
  #changed(a) {
    this.#save();
    this.onChange?.(a);
  }
  #emit(a, events) {
    if (!events.length) return;
    fs.appendFile(this.#eventsFile(a.id), events.map((e) => JSON.stringify(e)).join('\n') + '\n', () => {});
    for (const e of events) {
      if (e.kind === 'tool') a.last = { at: e.at, text: `${e.verb} ${e.what}`.trim() };
      else if (e.kind === 'say' && !e.helper) a.last = { at: e.at, text: clip(e.text.replace(/\s+/g, ' '), 160).split('\n')[0] };
      this.onEvent?.(a.id, e);
    }
  }
  events(id) {
    try {
      const lines = fs.readFileSync(this.#eventsFile(id), 'utf8').split('\n').filter(Boolean);
      return lines.slice(-MAX_EVENTS).map((l) => JSON.parse(l));
    } catch {
      return [];
    }
  }

  list() {
    return [...this.map.values()];
  }
  get(id) {
    return this.map.get(id);
  }

  // ---------- create and queue ----------
  create({ title, brief, area, mode, model }) {
    title = String(title || '').trim().slice(0, 120);
    brief = String(brief || '').trim().slice(0, 20_000);
    area = String(area || '').trim().slice(0, 1_000);
    if (!title) throw new Error('Give the task a title.');
    if (!brief) throw new Error('Write a brief: what should the agent do, and what does done look like?');
    const id = randomBytes(4).toString('hex');
    const slug = `${slugify(title)}-${id.slice(0, 4)}`;
    const a = {
      id,
      title,
      brief,
      area,
      mode: MODES.has(mode) ? mode : 'default',
      model: /^[a-z0-9.-]{2,40}$/i.test(model || '') ? model : '',
      branch: `agent/${slug}`,
      worktree: path.join(this.worktreeRoot, slug),
      status: 'queued',
      createdAt: Date.now(),
      pending: [],
    };
    this.map.set(id, a);
    this.#emit(a, [{ kind: 'system', at: Date.now(), text: 'Queued.' }]);
    this.#changed(a);
    this.#pump();
    return a;
  }

  #runningCount() {
    return this.list().filter((a) => ['starting', 'working', 'waiting'].includes(a.status) && this.live.has(a.id)).length + this.startingCount;
  }
  startingCount = 0;
  #pump() {
    for (const a of this.list().sort((x, y) => x.createdAt - y.createdAt)) {
      if (a.status !== 'queued') continue;
      if (this.#runningCount() >= this.maxRunning) return;
      this.#start(a);
    }
  }

  async #start(a) {
    a.status = 'starting';
    a.startedAt = Date.now();
    this.startingCount++;
    this.#changed(a);
    try {
      const fetched = await git(this.repo, 'fetch', 'origin', 'dev');
      if (!fetched.ok) this.#emit(a, [{ kind: 'system', at: Date.now(), text: 'Could not reach GitHub to refresh dev; using the copy of origin/dev already on this Mac.' }]);
      fs.mkdirSync(this.worktreeRoot, { recursive: true });
      // --no-track: the branch must not treat dev as the place a plain "git push" goes.
      const made = await git(this.repo, 'worktree', 'add', '--no-track', '-b', a.branch, a.worktree, 'origin/dev');
      if (!made.ok) throw new Error(`Could not create the working folder: ${made.err}`);
      const base = await git(a.worktree, 'rev-parse', '--short', 'HEAD');
      a.base = base.out;
      this.#emit(a, [{ kind: 'system', at: Date.now(), text: `Working folder ready on branch ${a.branch}, cut from origin/dev at ${a.base}.` }]);
    } catch (e) {
      this.startingCount--;
      return this.#fail(a, e.message);
    }
    this.startingCount--;
    this.#turn(a, this.#firstPrompt(a));
  }

  #rules(a) {
    let repoRules = '';
    try {
      repoRules = fs.readFileSync(path.join(a.worktree, 'CLAUDE.md'), 'utf8');
    } catch {}
    return [
      'You were started from the Agent board by the owner of this repository.',
      `You work only in your own git worktree at ${a.worktree}, on branch ${a.branch}, cut from origin/dev. Other agents and the owner have their own folders; never edit, stash, reset or switch branches anywhere else, including ${this.repo}.`,
      'Rules that always apply:',
      '- Work goes on your branch and reaches the project through a pull request into `dev`. Never push to `main` or `dev`, never merge a pull request, never deploy.',
      '- Commit or push only when the owner asks for it in a message. Otherwise leave your changes uncommitted and say so in your report.',
      '- Never type, print or write passwords, sign-in codes, tokens or other secrets, and do not read `.env` files or print environment values.',
      '- One task per session. If you find unrelated problems, list them in your report instead of fixing them.',
      '- The owner reads results, not process. End with a short report: what you did, what you checked, what is not done, and any decision you need from them.',
      repoRules ? `\nThe repository's own rules (CLAUDE.md), which you must follow:\n\n${repoRules}` : '',
    ].join('\n');
  }

  #firstPrompt(a) {
    return [`Task: ${a.title}`, '', a.brief, a.area ? `\nFiles or area to work in: ${a.area}` : ''].join('\n').trim();
  }

  // ---------- one turn ----------
  async #turn(a, text) {
    const inbox = new Inbox();
    const abort = new AbortController();
    const live = { inbox, abort, tools: new Map(), approvals: new Map(), q: null };
    this.live.set(a.id, live);
    a.status = 'working';
    a.waitingFor = '';
    a.note = '';
    a.endedAt = null;
    a.turnStartedAt = Date.now();
    this.#emit(a, [{ kind: 'owner', at: Date.now(), text: clip(redact(text), 6_000) }]);
    this.#changed(a);
    inbox.push(text);

    let result = null;
    try {
      const q = query({
        prompt: inbox,
        options: {
          cwd: a.worktree,
          pathToClaudeCodeExecutable: this.claudeBin,
          permissionMode: a.mode,
          settingSources: ['user', 'project', 'local'],
          systemPrompt: { type: 'preset', preset: 'claude_code', append: this.#rules(a) },
          canUseTool: (name, input, o) => this.#ask(a, live, name, input, o),
          abortController: abort,
          ...(a.sessionId ? { resume: a.sessionId } : { title: a.title }),
          ...(a.model ? { model: a.model } : {}),
        },
      });
      live.q = q;
      for await (const msg of q) {
        if (msg.session_id && !a.sessionId) {
          a.sessionId = msg.session_id;
          this.#changed(a);
        }
        if (msg.type === 'system' && msg.subtype === 'init') {
          a.modelUsed = msg.model;
          continue;
        }
        if (msg.type === 'result') {
          result = msg;
          inbox.close();
        }
        const events = toEvents(msg, { base: a.worktree, tools: live.tools });
        if (events.length) {
          this.#emit(a, events);
          this.#changed(a);
        }
      }
    } catch (e) {
      if (!live.stopping) {
        this.live.delete(a.id);
        return this.#fail(a, String(e?.message || e));
      }
    }
    this.live.delete(a.id);
    a.pending = [];
    a.endedAt = Date.now();
    a.activeMs = (a.activeMs || 0) + (a.endedAt - a.turnStartedAt);

    if (live.stopping) {
      a.status = 'stopped';
      a.note = 'Stopped from the board.';
      this.#emit(a, [{ kind: 'system', at: Date.now(), text: 'Stopped from the board.' }]);
    } else if (!result) {
      a.status = 'failed';
      a.note = 'The agent ended without a report.';
    } else if (result.subtype !== 'success' || result.is_error) {
      a.status = 'failed';
      a.note = result.subtype === 'error_max_turns' ? 'Stopped: reached the turn limit.' : `Ended with an error (${result.subtype}).`;
      a.report = clip(redact(result.result || ''), 20_000);
    } else {
      a.report = clip(redact(result.result || ''), 20_000);
      a.turns = (a.turns || 0) + (result.num_turns || 0);
      // A finished turn that ends on a question is waiting for the owner; anything else is done.
      if (endsWithQuestion(a.report)) {
        a.status = 'waiting';
        a.waitingFor = 'reply';
      } else {
        a.status = 'finished';
      }
    }
    this.#changed(a);
    this.#pump();
  }

  #fail(a, message) {
    a.status = 'failed';
    a.note = clip(redact(message), 600);
    a.endedAt = Date.now();
    a.pending = [];
    this.#emit(a, [{ kind: 'system', at: Date.now(), text: `Failed: ${a.note}` }]);
    this.#changed(a);
    this.#pump();
  }

  // ---------- approvals ----------
  #ask(a, live, name, input, { signal, decisionReason } = {}) {
    return new Promise((resolve) => {
      const reqId = randomBytes(6).toString('hex');
      const d = describeTool(name, input, a.worktree);
      const item = {
        reqId,
        at: Date.now(),
        name,
        verb: d.verb,
        what: d.what,
        note: d.note || '',
        risk: riskOf(name, input),
        reason: clip(redact(decisionReason || ''), 300),
        detail: clip(redact(name === 'Bash' ? String(input.command || '') : JSON.stringify(input, null, 1)), 4_000),
      };
      const settle = (answer, label) => {
        if (!live.approvals.delete(reqId)) return;
        a.pending = a.pending.filter((p) => p.reqId !== reqId);
        if (!a.pending.length && a.status === 'waiting' && a.waitingFor === 'approval') {
          a.status = 'working';
          a.waitingFor = '';
        }
        if (label) this.#emit(a, [{ kind: 'system', at: Date.now(), text: `${label}: ${d.verb} ${d.what}`.trim() }]);
        this.#changed(a);
        resolve(answer);
      };
      live.approvals.set(reqId, { input, settle });
      signal?.addEventListener('abort', () => settle({ behavior: 'deny', message: 'Cancelled.' }, ''));
      a.pending.push(item);
      a.status = 'waiting';
      a.waitingFor = 'approval';
      this.#emit(a, [{ kind: 'ask', at: item.at, text: `Asks to: ${d.verb} ${d.what}`.trim(), risk: item.risk }]);
      this.#changed(a);
    });
  }

  answer(id, reqId, allow, message) {
    const live = this.live.get(id);
    const entry = live?.approvals.get(reqId);
    if (!entry) throw new Error('That request is no longer waiting.');
    if (allow) entry.settle({ behavior: 'allow', updatedInput: entry.input }, 'Owner allowed');
    else {
      const why = String(message || '').trim().slice(0, 2_000);
      entry.settle({ behavior: 'deny', message: why ? `The owner declined this and said: ${why}` : 'The owner declined this action. Do not retry it; continue without it or explain what you need.' }, 'Owner declined');
    }
  }

  // ---------- owner actions ----------
  message(id, text) {
    const a = this.get(id);
    text = String(text || '').trim().slice(0, 20_000);
    if (!a) throw new Error('No such agent.');
    if (!text) throw new Error('Write a message first.');
    const live = this.live.get(id);
    if (live && !live.inbox.closed) {
      // Mid-turn: the agent reads it at its next step.
      this.#emit(a, [{ kind: 'owner', at: Date.now(), text: clip(redact(text), 6_000) }]);
      live.inbox.push(text);
      return;
    }
    if (!a.sessionId) throw new Error('This agent never started, so there is nothing to continue. Remove it and create a new one.');
    if (!fs.existsSync(a.worktree)) throw new Error('Its working folder is gone, so it cannot continue.');
    a.markedDone = false;
    this.#turn(a, text);
  }

  async stop(id) {
    const a = this.get(id);
    if (!a) throw new Error('No such agent.');
    if (a.status === 'queued') {
      a.status = 'stopped';
      a.note = 'Removed from the queue before it started.';
      a.endedAt = Date.now();
      return this.#changed(a);
    }
    const live = this.live.get(id);
    if (!live) throw new Error('This agent is not running.');
    live.stopping = true;
    for (const { settle } of [...live.approvals.values()]) settle({ behavior: 'deny', message: 'The owner stopped this agent.', interrupt: true }, '');
    try {
      await Promise.race([live.q?.interrupt(), new Promise((r) => setTimeout(r, 4_000))]);
    } catch {}
    live.inbox.close();
    setTimeout(() => {
      if (this.live.get(id) === live) {
        try {
          live.q?.close();
        } catch {}
        live.abort.abort();
      }
    }, 3_000);
  }

  markDone(id) {
    const a = this.get(id);
    if (!a) throw new Error('No such agent.');
    if (this.live.has(id)) throw new Error('Stop the agent first.');
    a.markedDone = true;
    if (a.status === 'waiting') a.status = 'finished';
    this.#changed(a);
  }

  /** What would be lost if this agent's folder and branch were removed. */
  async leftovers(a) {
    if (!fs.existsSync(a.worktree)) return { exists: false, dirty: 0, commits: 0 };
    const [st, ahead] = await Promise.all([git(a.worktree, 'status', '--porcelain'), git(a.worktree, 'rev-list', '--count', 'origin/dev..HEAD')]);
    return { exists: true, dirty: st.out ? st.out.split('\n').length : 0, commits: Number(ahead.out) || 0 };
  }

  async remove(id, force) {
    const a = this.get(id);
    if (!a) throw new Error('No such agent.');
    if (this.live.has(id) || a.status === 'starting') throw new Error('Stop the agent first.');
    const left = await this.leftovers(a);
    if ((left.dirty || left.commits) && !force) {
      const err = new Error('This agent has work that is only in its folder.');
      err.code = 'HAS_WORK';
      err.left = left;
      throw err;
    }
    if (left.exists) {
      const rm = await git(this.repo, 'worktree', 'remove', ...(force ? ['--force'] : []), a.worktree);
      if (!rm.ok) throw new Error(`Could not remove the working folder: ${rm.err}`);
    }
    await git(this.repo, 'worktree', 'prune');
    // Local branch only; nothing on GitHub is touched.
    const br = await git(this.repo, 'branch', force ? '-D' : '-d', a.branch);
    this.map.delete(id);
    fs.rm(this.#eventsFile(id), { force: true }, () => {});
    this.#save();
    this.onChange?.(null);
    return { branchRemoved: br.ok };
  }

  async files(id) {
    const a = this.get(id);
    if (!a || !fs.existsSync(a.worktree)) return [];
    const [committed, working] = await Promise.all([git(a.worktree, 'diff', '--name-status', 'origin/dev...HEAD'), git(a.worktree, 'status', '--porcelain', '-uall')]);
    const seen = new Map();
    const label = { A: 'added', M: 'changed', D: 'deleted', R: 'renamed', '?': 'new' };
    for (const line of committed.out.split('\n').filter(Boolean)) {
      const [s, ...p] = line.split('\t');
      seen.set(p[p.length - 1], { path: p[p.length - 1], change: label[s[0]] || 'changed', committed: true });
    }
    for (const line of working.out.split('\n').filter(Boolean)) {
      const p = line.slice(3).replace(/^.* -> /, '');
      const s = line.slice(0, 2).trim()[0] || 'M';
      seen.set(p, { path: p, change: label[s] || 'changed', committed: false });
    }
    return [...seen.values()].slice(0, 300);
  }
}
