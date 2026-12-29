// Agent board: a local page to watch and direct the Claude Code agents working on this repository.
// It listens on 127.0.0.1 only. It never merges, pushes or deploys; it starts agents, shows what they do,
// and passes the owner's answers to them.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Agents } from './lib/agents.mjs';
import { DesktopSessions } from './lib/desktop.mjs';
import { GitHub } from './lib/github.mjs';
import { Plane } from './lib/plane.mjs';
import { git, run } from './lib/util.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(HERE, 'public');
const HOST = '127.0.0.1'; // local only, on purpose; do not change to 0.0.0.0
const PORT = Number(process.env.BOARD_PORT) || 4747;

// ---------- where things are ----------
let local = {};
try {
  local = JSON.parse(fs.readFileSync(path.join(HERE, 'local.json'), 'utf8'));
} catch {}

async function findRepo() {
  if (process.env.BOARD_REPO) return path.resolve(process.env.BOARD_REPO);
  // The main checkout, even when the board itself is running from a worktree.
  const common = await git(HERE, 'rev-parse', '--path-format=absolute', '--git-common-dir');
  if (!common.ok) throw new Error('agent-board must live inside the git repository it manages (or set BOARD_REPO).');
  return path.dirname(common.out);
}

async function findClaude() {
  const candidates = [process.env.BOARD_CLAUDE_BIN, ...String(process.env.PATH || '').split(path.delimiter).map((d) => path.join(d, 'claude')), path.join(process.env.HOME || '', '.local/bin/claude'), '/opt/homebrew/bin/claude', '/usr/local/bin/claude'];
  for (const c of candidates) if (c && fs.existsSync(c)) return c;
  throw new Error('Could not find the "claude" program. Install Claude Code, or set BOARD_CLAUDE_BIN to its path.');
}

const repo = await findRepo();
const claudeBin = await findClaude();
const claudeVersion = (await run(claudeBin, ['--version'])).out.split('\n')[0];
const worktreeRoot = path.resolve(local.worktreeRoot || path.join(path.dirname(repo), `${path.basename(repo)}-worktrees`));
const dataDir = path.join(HERE, 'data');

// ---------- live updates ----------
const clients = new Set();
function send(type, data) {
  const frame = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of clients) res.write(frame);
}
let stateTimer = null;
function stateChanged() {
  if (stateTimer) return;
  stateTimer = setTimeout(() => {
    stateTimer = null;
    send('state', snapshot());
  }, 200);
}

const agents = new Agents({
  repo,
  worktreeRoot,
  dataDir,
  claudeBin,
  maxRunning: Math.max(1, Number(process.env.BOARD_MAX_RUNNING || local.maxRunning) || 3),
  onChange: stateChanged,
  onEvent: (id, event) => send('event', { id, event }),
});
const github = new GitHub({ repo });
const desktop = new DesktopSessions({
  repo,
  watchDirs: (local.watchDirs || []).map((d) => path.resolve(d)),
  ownSessionIds: () => new Set(agents.list().map((a) => a.sessionId).filter(Boolean)),
});

// Optional: Plane as the place work comes from (local.json "plane"; see README).
const plane = local.plane ? new Plane({ config: local.plane, agents, cardOf: (a) => boardCard(a), dataDir, boardUrl: `http://${HOST}:${PORT}` }) : null;

// ---------- cards ----------
function boardCard(a) {
  const pr = github.forBranch(a.branch);
  let column;
  if (a.status === 'queued') column = 'queued';
  else if (a.status === 'starting' || a.status === 'working') column = 'working';
  else if (a.status === 'waiting') column = 'waiting';
  else column = pr?.state === 'open' ? 'review' : 'done';
  const label = {
    queued: 'Queued',
    starting: 'Preparing folder',
    working: 'Working',
    waiting: a.waitingFor === 'approval' ? 'Needs your approval' : 'Asked you a question',
    finished: pr?.state === 'open' ? 'Pull request open' : pr?.state === 'merged' ? 'Merged' : 'Finished',
    stopped: 'Stopped',
    failed: 'Failed',
  }[a.status];
  const running = ['starting', 'working', 'waiting'].includes(a.status) && a.waitingFor !== 'reply';
  return {
    id: a.id,
    source: 'board',
    title: a.title,
    branch: a.branch,
    column,
    status: a.status,
    label,
    note: a.note || '',
    mode: a.mode,
    model: a.modelUsed || a.model || '',
    createdAt: a.createdAt,
    startedAt: (running && a.turnStartedAt) || a.startedAt || null,
    endedAt: running ? null : a.endedAt || null,
    activeMs: a.activeMs || 0,
    last: a.last || null,
    pending: a.pending || [],
    pr,
    canStop: running || a.status === 'queued',
    canMessage: Boolean(a.sessionId) && a.status !== 'starting',
    canRemove: !running,
  };
}

function desktopCard(c) {
  const pr = github.forBranch(c.branch);
  const events = desktop.events(c.sessionId);
  const lastEvent = events[events.length - 1];
  let column = 'done';
  let label = 'Idle';
  if (c.status === 'working') {
    column = 'working';
    label = 'Working';
  } else if (lastEvent?.kind === 'tool') {
    // Quiet with a step still open: most often a permission prompt in the app, sometimes a long command.
    column = 'waiting';
    label = 'Probably waiting for you in the app';
  } else if (lastEvent?.kind === 'say' && /\?\s*[)"'*_`]*\s*$/.test(lastEvent.text.trim())) {
    column = 'waiting';
    label = 'Asked you a question';
  } else if (pr?.state === 'open') {
    column = 'review';
    label = 'Pull request open';
  }
  return {
    id: c.id,
    source: 'desktop',
    title: c.title,
    branch: c.branch,
    folder: c.folder,
    column,
    status: c.status,
    label,
    note: c.unread,
    startedAt: c.createdAt,
    endedAt: c.status === 'working' ? null : c.lastModified,
    last: c.last,
    pending: [],
    pr,
    canStop: false,
    canMessage: false,
    canRemove: false,
  };
}

function snapshot() {
  const cards = [...agents.list().map(boardCard), ...desktop.cards.map(desktopCard)];
  const claimed = new Set(cards.map((c) => c.pr?.number).filter(Boolean));
  return {
    repo: { path: repo.replace(process.env.HOME || '\0', '~'), slug: github.state.slug, claude: claudeVersion, maxRunning: agents.maxRunning, watching: desktop.dirs.length },
    cards,
    plane: plane ? { ...plane.state, url: plane.cfg.url } : null,
    prs: { ok: github.state.ok, error: github.state.error, account: github.state.account, at: github.state.at, open: github.state.open.map((p) => ({ ...p, onBoard: claimed.has(p.number) })) },
    now: Date.now(),
  };
}

async function detail(id) {
  if (id.startsWith('desk-')) {
    const c = desktop.cards.find((x) => x.id === id);
    if (!c) return null;
    return { card: desktopCard(c), events: desktop.events(c.sessionId), files: null, brief: '' };
  }
  const a = agents.get(id);
  if (!a) return null;
  return { card: boardCard(a), events: agents.events(id), files: await agents.files(id), brief: a.brief, area: a.area, report: a.report || '', folder: a.worktree.replace(process.env.HOME || '\0', '~'), leftovers: await agents.leftovers(a) };
}

// ---------- http ----------
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png' };
const CSP = "default-src 'self'; style-src 'self' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

function json(res, code, body) {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > 256 * 1024) {
        reject(new Error('Too large.'));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {});
      } catch {
        reject(new Error('Bad request.'));
      }
    });
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  // Only this Mac's browser, talking to this address. Blocks other sites from driving the board.
  const allowedHosts = new Set([`${HOST}:${PORT}`, `localhost:${PORT}`]);
  if (!allowedHosts.has(req.headers.host || '')) return json(res, 403, { error: 'Open the board at http://127.0.0.1:' + PORT });
  const url = new URL(req.url, `http://${req.headers.host}`);
  const parts = url.pathname.split('/').filter(Boolean);

  try {
    if (parts[0] !== 'api') {
      if (req.method !== 'GET') return json(res, 405, { error: 'Not allowed.' });
      const file = path.normalize(path.join(PUBLIC, url.pathname === '/' ? 'index.html' : url.pathname));
      if (!file.startsWith(PUBLIC + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) return json(res, 404, { error: 'Not found.' });
      res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-store', 'content-security-policy': CSP, 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' });
      return fs.createReadStream(file).pipe(res);
    }

    if (req.method !== 'GET') {
      const origin = req.headers.origin;
      if (req.headers['x-board'] !== '1' || (origin && !allowedHosts.has(origin.replace(/^https?:\/\//, '')))) return json(res, 403, { error: 'Not allowed.' });
    }
    const [, a, b, c] = parts;

    if (req.method === 'GET' && a === 'stream') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
      res.write(`event: state\ndata: ${JSON.stringify(snapshot())}\n\n`);
      clients.add(res);
      req.on('close', () => clients.delete(res));
      return;
    }
    if (req.method === 'GET' && a === 'state') return json(res, 200, snapshot());
    if (req.method === 'POST' && a === 'refresh') {
      await Promise.all([github.refresh(), desktop.refresh()]);
      return json(res, 200, snapshot());
    }
    if (a === 'agents') {
      if (req.method === 'POST' && !b) {
        const body = await readBody(req);
        const made = agents.create(body);
        return json(res, 201, { id: made.id });
      }
      if (req.method === 'GET' && b && !c) {
        const d = await detail(b);
        return d ? json(res, 200, d) : json(res, 404, { error: 'That agent is no longer on the board.' });
      }
      if (b && b.startsWith('desk-')) return json(res, 400, { error: 'Sessions started in the Claude app can only be watched here. Steer them in the app.' });
      if (req.method === 'POST' && c === 'message') {
        agents.message(b, (await readBody(req)).text);
        return json(res, 200, { ok: true });
      }
      if (req.method === 'POST' && c === 'approval') {
        const body = await readBody(req);
        agents.answer(b, String(body.reqId || ''), body.allow === true, body.message);
        return json(res, 200, { ok: true });
      }
      if (req.method === 'POST' && c === 'stop') {
        await agents.stop(b);
        return json(res, 200, { ok: true });
      }
      if (req.method === 'POST' && c === 'done') {
        agents.markDone(b);
        return json(res, 200, { ok: true });
      }
      if (req.method === 'DELETE' && b && !c) {
        const body = await readBody(req);
        try {
          return json(res, 200, await agents.remove(b, body.force === true));
        } catch (e) {
          if (e.code === 'HAS_WORK') return json(res, 409, { error: e.message, left: e.left });
          throw e;
        }
      }
    }
    return json(res, 404, { error: 'Not found.' });
  } catch (e) {
    return json(res, 400, { error: String(e?.message || e) });
  }
});

// ---------- background refresh ----------
async function tick(fn, every) {
  try {
    await fn();
    stateChanged();
  } catch {}
  setTimeout(() => tick(fn, every), every).unref();
}

await github.init();
server.listen(PORT, HOST, () => {
  console.log(`Agent board: http://${HOST}:${PORT}`);
  console.log(`Repository: ${repo}   Agent folders: ${worktreeRoot}   ${claudeVersion}`);
  tick(() => github.refresh(), 45_000);
  tick(() => desktop.refresh(), 8_000);
  if (plane) tick(() => plane.sync(), 15_000);
  setInterval(() => send('ping', {}), 25_000).unref();
});
server.on('error', (e) => {
  console.error(e.code === 'EADDRINUSE' ? `Port ${PORT} is in use. The board may already be running at http://${HOST}:${PORT}, or set BOARD_PORT.` : e.message);
  process.exit(1);
});

// Stop agents cleanly when the board is closed; they can be continued later with a message.
let closing = false;
async function shutdown() {
  if (closing) return;
  closing = true;
  await Promise.allSettled(agents.list().filter((a) => agents.live.has(a.id)).map((a) => agents.stop(a.id)));
  setTimeout(() => process.exit(0), 1_500);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
