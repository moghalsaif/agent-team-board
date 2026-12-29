// Plane as the front door for agents. The owner writes a work item in one Plane project and moves it to
// "Queued"; the board starts an agent for it and keeps the work item up to date: its state follows the
// board's columns, and the branch, approvals, pull request and final report arrive as comments.
// A comment the owner writes on a linked work item is passed to the agent as a message.
// Moving a work item to "Stopped" stops its agent.
//
// Approvals stay on the board page (http://127.0.0.1:4747); Plane only says that one is waiting.
// The API key is read from the PLANE_API_KEY environment variable or the macOS Keychain
// (service "agent-board-plane", account "API_KEY"). It is never written to a file or shown.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { run, clip, redact } from './util.mjs';

const MARK = '🤖 Agent board';

// The board's states in Plane. "Queued" is the only one the owner needs to use to start an agent.
export const STATES = [
  { key: 'queued', name: 'Queued', group: 'unstarted', color: '#8A8F98' },
  { key: 'working', name: 'Working', group: 'started', color: '#0B5A40' },
  { key: 'waiting', name: 'Waiting on owner', group: 'started', color: '#C27C0E' },
  { key: 'review', name: 'In review', group: 'started', color: '#3A6EA5' },
  { key: 'done', name: 'Done', group: 'completed', color: '#2E7D32' },
  { key: 'stopped', name: 'Stopped', group: 'cancelled', color: '#9E2A2B' },
];

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const html = (text) =>
  String(text)
    .trim()
    .split(/\n{2,}/)
    .map((p) => `<p>${esc(p).replace(/\n/g, '<br>')}</p>`)
    .join('');
const stripHtml = (h) =>
  String(h || '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
const hash = (s) => createHash('sha1').update(String(s)).digest('hex').slice(0, 12);

export class Plane {
  /**
   * @param {object} o
   * @param {{url:string, workspace:string, project:string, boardUrl?:string}} o.config  from local.json "plane"
   * @param {import('./agents.mjs').Agents} o.agents
   * @param {(a:object)=>{column:string,pr:any,pending:any[]}} o.cardOf  the board's card for an agent
   * @param {string} o.dataDir
   */
  constructor({ config, agents, cardOf, dataDir, boardUrl }) {
    this.cfg = { ...config, url: String(config.url || '').replace(/\/+$/, '') };
    this.agents = agents;
    this.cardOf = cardOf;
    this.boardUrl = boardUrl;
    this.file = path.join(dataDir, 'plane.json');
    this.links = {}; // issueId -> link
    try {
      this.links = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch {}
    this.state = { ok: false, error: 'Not connected yet.', project: '', at: 0 };
    this.queue = Promise.resolve();
    this.lastCall = 0;
    this.syncing = false;
  }

  #save() {
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.links, null, 1));
    fs.renameSync(tmp, this.file);
  }

  // ---------- API ----------
  async #key() {
    if (process.env.PLANE_API_KEY) return process.env.PLANE_API_KEY;
    const r = await run('security', ['find-generic-password', '-s', 'agent-board-plane', '-a', 'API_KEY', '-w']);
    if (r.ok && r.out) return r.out.trim();
    throw new Error('No Plane API key. Add it with: security add-generic-password -s agent-board-plane -a API_KEY -w');
  }

  // Plane allows 60 API calls a minute per key; calls go out one at a time, at least 1.1 s apart.
  #api(method, p, body) {
    const call = async () => {
      const wait = this.lastCall + 1100 - Date.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      this.lastCall = Date.now();
      const res = await fetch(`${this.cfg.url}/api/v1/workspaces/${encodeURIComponent(this.cfg.workspace)}${p}`, {
        method,
        headers: { 'x-api-key': this.apiKey, 'content-type': 'application/json', accept: 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(20_000),
      });
      const text = await res.text();
      let data = null;
      try {
        data = text ? JSON.parse(text) : null;
      } catch {}
      if (!res.ok) {
        const err = new Error(`Plane ${method} ${p.split('?')[0]}: ${res.status} ${clip(redact(data?.error || data?.detail || text || res.statusText), 200)}`);
        err.status = res.status;
        throw err;
      }
      return data;
    };
    const next = this.queue.then(call, call);
    this.queue = next.catch(() => {});
    return next;
  }

  async #all(p) {
    const out = [];
    let cursor = '';
    for (let i = 0; i < 20; i++) {
      const sep = p.includes('?') ? '&' : '?';
      const page = await this.#api('GET', `${p}${sep}per_page=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
      if (Array.isArray(page)) return page;
      out.push(...(page?.results || []));
      if (!page?.next_page_results || !page.next_cursor) break;
      cursor = page.next_cursor;
    }
    return out;
  }

  // ---------- setup ----------
  async init() {
    try {
      if (!this.cfg.url || !this.cfg.workspace || !this.cfg.project) throw new Error('Set plane.url, plane.workspace and plane.project in local.json.');
      this.apiKey = await this.#key();
      const projects = await this.#all('/projects/');
      const want = String(this.cfg.project).toLowerCase();
      const proj = projects.find((x) => [x.id, x.identifier, x.name].some((v) => String(v || '').toLowerCase() === want));
      if (!proj) throw new Error(`No Plane project "${this.cfg.project}" in workspace "${this.cfg.workspace}". Projects: ${projects.map((x) => x.identifier).join(', ') || 'none'}.`);
      this.project = proj;
      this.base = `/projects/${proj.id}`;
      // Newer Plane calls them work items; older versions only have /issues/.
      this.items = '/work-items';
      try {
        await this.#api('GET', `${this.base}/work-items/?per_page=1`);
      } catch (e) {
        if (e.status !== 404) throw e;
        this.items = '/issues';
      }
      await this.#ensureStates();
      this.state = { ok: true, error: '', project: `${proj.identifier} · ${proj.name}`, at: Date.now() };
    } catch (e) {
      this.state = { ok: false, error: String(e.message || e), project: '', at: Date.now() };
    }
    return this.state.ok;
  }

  async #ensureStates() {
    const have = await this.#all(`${this.base}/states/`);
    this.stateIds = {};
    this.stateKeyById = {};
    for (const s of STATES) {
      let found = have.find((x) => x.name.toLowerCase() === s.name.toLowerCase());
      if (!found) found = await this.#api('POST', `${this.base}/states/`, { name: s.name, group: s.group, color: s.color });
      this.stateIds[s.key] = found.id;
      this.stateKeyById[found.id] = s.key;
    }
  }

  #itemUrl(issue) {
    return `${this.cfg.url}/${this.cfg.workspace}/projects/${this.project.id}/issues/${issue.id}`;
  }

  async #comment(link, text) {
    const c = await this.#api('POST', `${this.base}${this.items}/${link.issueId}/comments/`, { comment_html: `<p><strong>${esc(MARK)}</strong></p>${html(text)}` });
    if (c?.id) link.ours.push(c.id);
  }

  async #setState(link, key) {
    if (link.stateKey === key) return;
    await this.#api('PATCH', `${this.base}${this.items}/${link.issueId}/`, { state: this.stateIds[key] });
    link.stateKey = key;
  }

  // ---------- one sync pass ----------
  async sync() {
    if (this.syncing) return;
    this.syncing = true;
    try {
      if (!this.state.ok && !(await this.init())) return;
      const issues = await this.#all(`${this.base}${this.items}/`);
      for (const issue of issues) await this.#syncIssue(issue);
      this.state.at = Date.now();
      this.state.error = '';
    } catch (e) {
      this.state.error = String(e.message || e);
      if (e.status === 401 || e.status === 403) this.state.ok = false;
    } finally {
      this.#save();
      this.syncing = false;
    }
  }

  async #syncIssue(issue) {
    const key = this.stateKeyById[issue.state];
    let link = this.links[issue.id];

    // New work in "Queued": start an agent.
    if (!link) {
      if (key !== 'queued') return;
      const ref = `${this.project.identifier}-${issue.sequence_id}`;
      const desc = issue.description_stripped || stripHtml(issue.description_html);
      const brief = [desc || `Do what the title says: ${issue.name}`, '', `This task comes from Plane work item ${ref} (${this.#itemUrl(issue)}). The owner follows progress there.`].join('\n');
      link = this.links[issue.id] = { issueId: issue.id, ref, ours: [], seen: [], sentReqs: [], stateKey: key, linkedAt: Date.now() };
      try {
        const a = this.agents.create({ title: `${ref} ${issue.name}`, brief });
        link.agentId = a.id;
        await this.#comment(link, `Picked up. Branch ${a.branch}, cut from origin/dev.\nFollow it live and answer approvals on the board: ${this.boardUrl}`);
      } catch (e) {
        await this.#comment(link, `Could not start an agent: ${e.message}`);
        await this.#setState(link, 'stopped');
      }
      link.updatedAt = issue.updated_at;
      return;
    }

    const a = link.agentId && this.agents.get(link.agentId);
    if (!a) return; // removed from the board; leave the work item alone

    // The owner moved it to "Stopped": stop the agent.
    if (key === 'stopped' && link.stateKey !== 'stopped') {
      link.stateKey = 'stopped';
      if (this.agents.live.has(a.id) || a.status === 'queued') await this.agents.stop(a.id).catch(() => {});
    }

    // Owner comments become messages. Checked while the agent is active, or when the item changed.
    const active = ['queued', 'starting', 'working', 'waiting'].includes(a.status);
    if (active || issue.updated_at !== link.updatedAt) {
      const comments = await this.#all(`${this.base}${this.items}/${issue.id}/comments/`);
      for (const c of comments.sort((x, y) => String(x.created_at).localeCompare(String(y.created_at)))) {
        if (link.ours.includes(c.id) || link.seen.includes(c.id)) continue;
        link.seen.push(c.id);
        const text = c.comment_stripped || stripHtml(c.comment_html);
        if (!text || text.startsWith(MARK) || Date.parse(c.created_at) < link.linkedAt) continue;
        try {
          this.agents.message(a.id, text);
        } catch (e) {
          await this.#comment(link, `Could not pass that comment to the agent: ${e.message}`);
        }
      }
      link.updatedAt = issue.updated_at;
    }

    await this.#push(link, a);
  }

  // Board -> Plane: state, approvals, pull request and report.
  async #push(link, a) {
    const card = this.cardOf(a);
    const target = a.status === 'stopped' || a.status === 'failed' ? 'stopped' : card.column;
    if (!(link.stateKey === 'stopped' && target !== 'working' && target !== 'waiting')) await this.#setState(link, target);

    const fresh = (card.pending || []).filter((p) => !link.sentReqs.includes(p.reqId));
    if (fresh.length) {
      link.sentReqs.push(...fresh.map((p) => p.reqId));
      await this.#comment(link, `Waiting for your approval:\n${fresh.map((p) => `• ${p.verb} ${p.what}${p.risk ? ` (${p.risk})` : ''}`).join('\n')}\n\nAllow or decline on the board: ${this.boardUrl}`);
    }

    if (card.pr?.url && link.pr !== card.pr.url) {
      link.pr = card.pr.url;
      await this.#comment(link, `Pull request: ${card.pr.url}`);
    }

    const ended = ['finished', 'failed', 'stopped'].includes(a.status) || (a.status === 'waiting' && a.waitingFor === 'reply');
    if (ended) {
      const body = [a.note, a.report].filter(Boolean).join('\n\n') || 'Ended without a report.';
      const h = hash(body);
      if (link.reportHash !== h) {
        link.reportHash = h;
        const head = { finished: 'Finished.', failed: 'Failed.', stopped: 'Stopped.', waiting: 'Asked you a question. Reply with a comment here.' }[a.status];
        await this.#comment(link, `${head}\n\n${clip(body, 15_000)}`);
      }
    }
  }
}
