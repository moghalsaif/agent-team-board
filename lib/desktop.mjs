// Sessions started outside the board (the Claude desktop app or a terminal). Read-only.
// They are read through the Agent SDK's listSessions / getSessionMessages, which is the supported
// way; the transcript files themselves are an internal format and are never parsed here.
import { listSessions, getSessionMessages } from '@anthropic-ai/claude-agent-sdk';
import { toEvents, clip } from './util.mjs';

const RECENT_MS = 36 * 3600_000; // sessions quiet for longer than this are left off the board
const ACTIVE_MS = 90_000; // wrote to its transcript this recently: treated as working
const TOO_BIG = 120 * 1024 * 1024; // very long sessions are listed but not read
const KEEP = 400; // messages shown in detail

export class DesktopSessions {
  constructor({ repo, watchDirs, ownSessionIds }) {
    this.repo = repo;
    this.dirs = [...new Set([repo, ...watchDirs])];
    this.ownSessionIds = ownSessionIds; // () => Set of session ids the board itself started
    this.cache = new Map(); // sessionId -> { lastModified, relevant, events, last, dir }
    this.cards = [];
  }

  async refresh() {
    const own = this.ownSessionIds();
    const cards = [];
    for (const dir of this.dirs) {
      let sessions = [];
      try {
        sessions = await listSessions({ dir, includeWorktrees: true, limit: 60 });
      } catch {
        continue;
      }
      for (const s of sessions) {
        if (own.has(s.sessionId) || s.archived) continue;
        if (Date.now() - s.lastModified > RECENT_MS) continue;
        if (cards.some((c) => c.sessionId === s.sessionId)) continue;
        const info = await this.#read(s, dir);
        if (!info.relevant) continue;
        const quiet = Date.now() - s.lastModified;
        cards.push({
          id: `desk-${s.sessionId}`,
          sessionId: s.sessionId,
          source: 'desktop',
          title: clip(s.customTitle || s.summary || s.firstPrompt || 'Untitled session', 120),
          branch: s.gitBranch && s.gitBranch !== 'HEAD' ? s.gitBranch : '',
          folder: s.cwd || dir,
          status: quiet < ACTIVE_MS ? 'working' : 'idle',
          createdAt: s.createdAt || s.lastModified,
          lastModified: s.lastModified,
          last: info.last,
          unread: info.unread || '',
        });
      }
    }
    this.cards = cards;
    return cards;
  }

  async #read(s, dir) {
    const hit = this.cache.get(s.sessionId);
    if (hit && hit.lastModified === s.lastModified) return hit;
    const inRepo = dir === this.repo || (s.cwd || '').startsWith(this.repo);
    const entry = { lastModified: s.lastModified, dir, relevant: inRepo, events: hit?.events || [], last: hit?.last || null };
    if ((s.fileSize || 0) > TOO_BIG) {
      // Too long to re-read on every change. Keep what was known; a session in a watched folder is
      // only shown if an earlier, smaller read already tied it to this repository.
      entry.relevant = inRepo || Boolean(hit?.relevant);
      entry.unread = 'This session is too long to read live. Open it in the Claude app.';
      this.cache.set(s.sessionId, entry);
      return entry;
    }
    let messages = [];
    try {
      messages = await getSessionMessages(s.sessionId, { dir });
    } catch {
      this.cache.set(s.sessionId, entry);
      return entry;
    }
    const tail = messages.slice(-KEEP);
    // A session started in another folder belongs on this board only if it has been working on this repository.
    if (!inRepo) entry.relevant = JSON.stringify(messages.slice(-150)).includes(this.repo);
    if (entry.relevant) {
      const tools = new Map();
      entry.events = tail.flatMap((m) => toEvents(m, { base: this.repo, tools }));
      const lastAct = [...entry.events].reverse().find((e) => e.kind === 'tool' || (e.kind === 'say' && !e.helper));
      entry.last = lastAct ? { at: lastAct.at, text: lastAct.kind === 'tool' ? `${lastAct.verb} ${lastAct.what}`.trim() : clip(lastAct.text.replace(/\s+/g, ' '), 160) } : null;
    } else {
      entry.events = [];
    }
    this.cache.set(s.sessionId, entry);
    return entry;
  }

  events(sessionId) {
    return this.cache.get(sessionId)?.events || [];
  }
}
