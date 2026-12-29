// Pull requests and their checks, read through the gh CLI. Read-only: this file never merges,
// pushes, comments or changes anything on GitHub.
import { run, git } from './util.mjs';

// The checks that must pass before a pull request can merge. Use your CI job names.
export const REQUIRED_CHECKS = [
  { key: 'tests', name: 'Tests', short: 'Tests' },
  { key: 'build', name: 'Build', short: 'Build' },
  { key: 'secrets', name: 'Leaked secrets scan', short: 'Secrets scan' },
];

function stateOf(check) {
  if (!check) return 'missing';
  if (check.__typename === 'StatusContext') {
    return { SUCCESS: 'pass', FAILURE: 'fail', ERROR: 'fail', PENDING: 'running', EXPECTED: 'running' }[check.state] || 'running';
  }
  if (check.status !== 'COMPLETED') return 'running';
  return { SUCCESS: 'pass', NEUTRAL: 'pass', SKIPPED: 'skipped', FAILURE: 'fail', TIMED_OUT: 'fail', CANCELLED: 'fail', ACTION_REQUIRED: 'fail', STARTUP_FAILURE: 'fail' }[check.conclusion] || 'fail';
}

export class GitHub {
  constructor({ repo }) {
    this.repo = repo;
    this.slug = '';
    this.env = { ...process.env };
    this.state = { ok: false, error: 'Not loaded yet.', account: '', slug: '', open: [], closed: [], at: 0 };
  }

  async init() {
    const url = (await git(this.repo, 'remote', 'get-url', 'origin')).out;
    const m = url.match(/github\.com[:/]([^/]+)\/([^/.\s]+)/);
    if (!m) return (this.state.error = 'This repository has no GitHub remote named origin.');
    this.slug = `${m[1]}/${m[2]}`;
    this.state.slug = this.slug;
    // Use the repository owner's gh sign-in for these calls only, without changing which gh account
    // is active for the rest of the Mac. The token stays in this process and is never shown or stored.
    const tok = await run('gh', ['auth', 'token', '--user', m[1]]);
    if (tok.ok && tok.out) {
      this.env.GH_TOKEN = tok.out;
      this.state.account = m[1];
    }
  }

  async refresh() {
    if (!this.slug) return this.state;
    const fields = 'number,title,headRefName,baseRefName,url,isDraft,author,updatedAt,statusCheckRollup,mergeable,reviewDecision';
    const [open, closed] = await Promise.all([
      run('gh', ['pr', 'list', '--repo', this.slug, '--state', 'open', '--limit', '50', '--json', fields], { env: this.env }),
      run('gh', ['pr', 'list', '--repo', this.slug, '--state', 'closed', '--limit', '30', '--json', 'number,headRefName,baseRefName,url,state,mergedAt,closedAt,title'], { env: this.env }),
    ]);
    if (!open.ok) {
      this.state = { ...this.state, ok: false, error: /auth|logged|401|403/i.test(open.err) ? `gh is not signed in as an account that can read ${this.slug}. Run "gh auth login" in a terminal.` : `Could not read pull requests: ${open.err.split('\n')[0]}`, at: Date.now() };
      return this.state;
    }
    const shape = (pr) => {
      const rollup = pr.statusCheckRollup || [];
      // A check can run more than once; keep the latest run of each name.
      const latest = new Map();
      for (const c of rollup) {
        const name = c.name || c.context;
        const prev = latest.get(name);
        if (!prev || String(c.startedAt || '') >= String(prev.startedAt || '')) latest.set(name, c);
      }
      const checks = REQUIRED_CHECKS.map((r) => {
        const c = latest.get(r.name);
        return { key: r.key, name: r.short, state: stateOf(c), url: c?.detailsUrl || c?.targetUrl || '' };
      });
      const others = [...latest.entries()].filter(([n]) => !REQUIRED_CHECKS.some((r) => r.name === n)).map(([n, c]) => ({ name: n, state: stateOf(c), url: c?.detailsUrl || c?.targetUrl || '' }));
      const states = checks.map((c) => c.state);
      const overall = states.includes('fail') ? 'fail' : states.includes('running') ? 'running' : states.every((s) => s === 'pass' || s === 'skipped') ? 'pass' : 'missing';
      return {
        number: pr.number,
        title: pr.title,
        head: pr.headRefName,
        base: pr.baseRefName,
        url: pr.url,
        draft: pr.isDraft,
        author: pr.author?.login || '',
        bot: Boolean(pr.author?.is_bot) || /\[bot\]$|^app\//.test(pr.author?.login || ''),
        updatedAt: Date.parse(pr.updatedAt) || 0,
        conflict: pr.mergeable === 'CONFLICTING',
        checks,
        others,
        overall,
      };
    };
    let openList = [];
    let closedList = [];
    try {
      openList = JSON.parse(open.out).filter((p) => ['dev', 'main'].includes(p.baseRefName)).map(shape);
      closedList = closed.ok ? JSON.parse(closed.out).map((p) => ({ number: p.number, head: p.headRefName, base: p.baseRefName, url: p.url, merged: Boolean(p.mergedAt), title: p.title })) : [];
    } catch {
      this.state = { ...this.state, ok: false, error: 'gh returned something unreadable.', at: Date.now() };
      return this.state;
    }
    openList.sort((a, b) => Number(a.bot) - Number(b.bot) || b.updatedAt - a.updatedAt);
    this.state = { ok: true, error: '', account: this.state.account, slug: this.slug, open: openList, closed: closedList, at: Date.now() };
    return this.state;
  }

  forBranch(branch) {
    if (!branch) return null;
    const open = this.state.open.find((p) => p.head === branch);
    if (open) return { ...open, state: 'open' };
    const done = this.state.closed.find((p) => p.head === branch);
    return done ? { number: done.number, url: done.url, base: done.base, title: done.title, state: done.merged ? 'merged' : 'closed' } : null;
  }
}
