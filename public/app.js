// Agent board, browser side. No framework: the server sends the whole board on every change
// and one line per agent event; this file draws them.
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const COLUMNS = [
  { key: 'queued', name: 'Queued', empty: 'Nothing waiting to start.' },
  { key: 'working', name: 'Working', empty: 'No agent is working.' },
  { key: 'waiting', name: 'Waiting on owner', empty: 'Nothing needs you.' },
  { key: 'review', name: 'In review', empty: 'No pull request open from an agent.' },
  { key: 'done', name: 'Done', empty: 'Nothing finished yet.' },
];
const CHECK_WORD = { pass: 'passed', fail: 'failed', running: 'running', missing: 'not run', skipped: 'skipped' };

let state = null;
let open = null; // { id, card, events, files, tab, ... }
let skew = 0; // server clock minus this browser's clock

// ---------- talking to the server ----------
async function api(method, url, body) {
  const res = await fetch(url, { method, headers: { 'content-type': 'application/json', 'x-board': '1' }, body: body ? JSON.stringify(body) : undefined });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || 'Something went wrong.'), { status: res.status, data });
  return data;
}

function toast(text) {
  const t = $('toast');
  t.textContent = text;
  t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (t.hidden = true), 4500);
}

function connect() {
  const es = new EventSource('/api/stream');
  const live = $('live');
  es.onopen = () => {
    live.className = 'live on';
    live.lastElementChild.textContent = 'Live';
  };
  es.onerror = () => {
    live.className = 'live off';
    live.lastElementChild.textContent = 'Board is not running';
  };
  es.addEventListener('state', (e) => {
    state = JSON.parse(e.data);
    skew = state.now - Date.now();
    drawBoard();
    drawPRs();
    if (open) syncOpen();
  });
  es.addEventListener('event', (e) => {
    const { id, event } = JSON.parse(e.data);
    if (open && open.id === id) addEvent(event, true);
  });
}

// ---------- time ----------
function span(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, '0')}s`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h ${String(m % 60).padStart(2, '0')}m`;
  return `${Math.floor(h / 24)}d`;
}
function ago(at) {
  const s = Math.round((Date.now() + skew - at) / 1000);
  if (s < 45) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
}
const clock = (at) => new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

function timeText(c) {
  if (c.source === 'desktop') return c.endedAt ? `active ${ago(c.endedAt)}` : 'active now';
  if (!c.startedAt) return `queued ${ago(c.createdAt)}`;
  if (!c.endedAt) return `running ${span(Date.now() + skew - c.startedAt)}`;
  return `ran ${span(c.activeMs || c.endedAt - c.startedAt)} · ${ago(c.endedAt)}`;
}
setInterval(() => {
  if (!state) return;
  for (const el of document.querySelectorAll('[data-time]')) {
    const c = state.cards.find((x) => x.id === el.dataset.time);
    if (c) el.textContent = timeText(c);
  }
}, 1000);

// ---------- board ----------
function dotClass(c) {
  if (c.status === 'failed') return 'failed';
  if (c.status === 'stopped') return 'stopped';
  if (c.column === 'working') return 'working';
  if (c.column === 'waiting') return 'waiting';
  if (c.column === 'review') return 'review';
  if (c.column === 'queued') return 'queued';
  return c.source === 'desktop' ? 'idle' : 'done';
}

function checksDots(pr) {
  if (!pr?.checks) return '';
  const label = pr.checks.map((k) => `${k.name}: ${CHECK_WORD[k.state]}`).join(', ');
  return `<span class="checks" role="img" aria-label="${esc(label)}" title="${esc(label)}">${pr.checks.map((k) => `<i class="ck ${k.state}"></i>`).join('')}</span>`;
}

function cardHTML(c) {
  const need = c.pending[0];
  const pr = c.pr;
  return `<button type="button" class="card" data-id="${esc(c.id)}" aria-current="${open?.id === c.id}">
    <div class="card-title">${esc(c.title)}</div>
    <div class="status"><i class="dot ${dotClass(c)}"></i><span>${esc(c.label)}</span><span class="t" data-time="${esc(c.id)}">${esc(timeText(c))}</span></div>
    ${c.branch ? `<div class="card-branch">${esc(c.branch)}</div>` : ''}
    ${need ? `<div class="card-need">Asks to: ${esc(`${need.verb} ${need.what}`.slice(0, 120))}</div>` : c.last ? `<div class="card-last">${esc(c.last.text)}</div>` : c.note ? `<div class="card-last">${esc(c.note)}</div>` : ''}
    ${pr ? `<div class="card-pr"><span>#${pr.number} ${pr.state === 'open' ? `into ${esc(pr.base)}` : esc(pr.state)}</span>${checksDots(pr)}</div>` : ''}
    ${c.source === 'desktop' ? `<div class="status"><span class="tag">Claude app · watch only</span></div>` : ''}
  </button>`;
}

function drawBoard() {
  $('where').innerHTML = `<code>${esc(state.repo.slug || state.repo.path)}</code> · ${esc(state.repo.path)} · up to ${state.repo.maxRunning} agents at once${state.plane ? ` · Plane: ${state.plane.ok && !state.plane.error ? esc(state.plane.project) : `<span title="${esc(state.plane.error)}">not connected</span>`}` : ''}`;
  const order = (a, b) => (b.endedAt || b.startedAt || b.createdAt || 0) - (a.endedAt || a.startedAt || a.createdAt || 0);
  $('board').innerHTML = COLUMNS.map((col) => {
    const cards = state.cards.filter((c) => c.column === col.key).sort(col.key === 'queued' ? (a, b) => a.createdAt - b.createdAt : order);
    return `<div class="col" data-col="${col.key}">
      <div class="col-head"><h2>${col.name}</h2><span class="n">${cards.length || ''}</span></div>
      ${cards.length ? `<div class="cards">${cards.map(cardHTML).join('')}</div>` : `<p class="col-empty">${col.empty}</p>`}
    </div>`;
  }).join('');
}

$('board').addEventListener('click', (e) => {
  const card = e.target.closest('.card');
  if (card) openAgent(card.dataset.id);
});

// ---------- pull requests ----------
function pills(pr) {
  return pr.checks
    .map((k) => {
      const inner = `<i class="ck ${k.state}"></i>${esc(k.name)}<span class="small"> ${CHECK_WORD[k.state]}</span>`;
      return k.url ? `<a class="pill ${k.state}" href="${esc(k.url)}" target="_blank" rel="noopener">${inner}</a>` : `<span class="pill ${k.state}">${inner}</span>`;
    })
    .join('');
}
function prHTML(pr) {
  const flags = [pr.draft ? 'Draft' : '', pr.conflict ? 'Has conflicts' : ''].filter(Boolean);
  return `<div class="pr">
    <div class="pr-title"><a href="${esc(pr.url)}" target="_blank" rel="noopener">#${pr.number} ${esc(pr.title)}</a></div>
    <div class="pr-checks">${pills(pr)}</div>
    <div class="pr-meta"><span class="mono">${esc(pr.head)}</span><span>into <b>${esc(pr.base)}</b></span><span>${esc(pr.author)}</span><span>updated ${ago(pr.updatedAt)}</span>${flags.map((f) => `<span class="tag">${f}</span>`).join('')}</div>
  </div>`;
}
function drawPRs() {
  const p = state.prs;
  $('prs-meta').textContent = p.ok ? `Open into dev and main · read with gh${p.account ? ` as ${p.account}` : ''} · checked ${ago(p.at)}` : '';
  if (!p.ok) return ($('prs').innerHTML = `<div class="table"><p class="notice ${p.at ? 'err' : ''}">${esc(p.at ? p.error : 'Reading pull requests…')}</p></div>`);
  if (!p.open.length) return ($('prs').innerHTML = `<div class="table"><p class="notice">No open pull requests into dev or main.</p></div>`);
  const people = p.open.filter((x) => !x.bot);
  const bots = p.open.filter((x) => x.bot);
  const wasOpen = document.querySelector('.more')?.open;
  $('prs').innerHTML = `<div class="table">
    ${people.map(prHTML).join('') || `<p class="notice">No open pull requests from you or your agents.</p>`}
    ${bots.length ? `<details class="more" ${wasOpen ? 'open' : ''}><summary>${bots.length} automatic dependency update${bots.length > 1 ? 's' : ''}</summary>${bots.map(prHTML).join('')}</details>` : ''}
  </div>`;
}

// ---------- readable text ----------
function md(text) {
  // Small, safe renderer: everything is escaped first, then a few patterns are turned into tags.
  const blocks = [];
  let src = String(text).replace(/```[^\n]*\n([\s\S]*?)(```|$)/g, (_m, code) => {
    blocks.push(`<pre><code>${esc(code.replace(/\n$/, ''))}</code></pre>`);
    return `\u0000${blocks.length - 1}\u0000`;
  });
  const inline = (s) =>
    esc(s)
      .replace(/`([^`]+)`/g, '<code>$1</code>')
      .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
      .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');
  const out = [];
  let list = null;
  let table = [];
  const flush = () => {
    if (list) out.push(`<${list.tag}>${list.items.map((i) => `<li>${i}</li>`).join('')}</${list.tag}>`);
    if (table.length) out.push(`<pre>${esc(table.join('\n'))}</pre>`);
    list = null;
    table = [];
  };
  for (const line of src.split('\n')) {
    const block = line.match(/^\u0000(\d+)\u0000$/);
    const h = line.match(/^#{1,6}\s+(.*)/);
    const ul = line.match(/^\s*[-*]\s+(.*)/);
    const ol = line.match(/^\s*\d+[.)]\s+(.*)/);
    if (block) flush(), out.push(blocks[Number(block[1])]);
    else if (/^\s*\|.*\|\s*$/.test(line)) list && flush(), table.push(line);
    else if (h) flush(), out.push(`<h4>${inline(h[1])}</h4>`);
    else if (ul || ol) {
      const tag = ul ? 'ul' : 'ol';
      if (table.length || (list && list.tag !== tag)) flush();
      list ||= { tag, items: [] };
      list.items.push(inline((ul || ol)[1]));
    } else if (!line.trim()) flush();
    else flush(), out.push(`<p>${inline(line)}</p>`);
  }
  flush();
  return out.join('').replace(/\u0000(\d+)\u0000/g, (_m, i) => blocks[Number(i)]);
}

// ---------- detail drawer ----------
async function openAgent(id) {
  try {
    const d = await api('GET', `/api/agents/${encodeURIComponent(id)}`);
    open = { id, tab: open?.id === id ? open.tab : 'activity', ...d, seen: new Set() };
  } catch (e) {
    return toast(e.message);
  }
  $('drawer').hidden = false;
  $('scrim').hidden = false;
  drawDrawer();
  drawBoard();
}
function closeDrawer() {
  open = null;
  $('drawer').hidden = true;
  $('scrim').hidden = true;
  if (state) drawBoard();
}
$('scrim').addEventListener('click', closeDrawer);
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && open && !$('new-dialog').open) closeDrawer();
});

function headHTML() {
  const c = open.card;
  const pr = c.pr;
  const mode = { default: 'asks before commands and edits', acceptEdits: 'edits freely, asks before commands', plan: 'plan only' }[c.mode];
  return `<div class="d-top"><h2>${esc(c.title)}</h2><button type="button" class="x" data-act="close" aria-label="Close">×</button></div>
    <div class="d-meta">
      <span class="status"><i class="dot ${dotClass(c)}"></i>${esc(c.label)}</span>
      <span data-time="${esc(c.id)}">${esc(timeText(c))}</span>
      ${c.branch ? `<span class="mono">${esc(c.branch)}</span>` : ''}
      ${c.source === 'desktop' ? `<span class="tag">Claude app · watch only</span>` : ''}
      ${mode ? `<span>${mode}</span>` : ''}
      ${c.model ? `<span>${esc(c.model)}</span>` : ''}
    </div>
    ${c.note ? `<p class="d-note">${esc(c.note)}</p>` : ''}
    ${c.source === 'desktop' ? `<p class="d-note">Started outside the board${c.folder ? ` in <code>${esc(c.folder.replace(/^\/Users\/[^/]+/, '~'))}</code>` : ''}. Its state is inferred from how recently it wrote. Stop or message it in the Claude app.</p>` : ''}
    ${pr?.checks ? `<div class="d-pr"><div class="pr-title"><a href="${esc(pr.url)}" target="_blank" rel="noopener">#${pr.number} ${esc(pr.title)}</a> <span class="muted small">into ${esc(pr.base)}</span></div><div class="pr-checks">${pills(pr)}</div></div>` : pr ? `<p class="d-note"><a href="${esc(pr.url)}" target="_blank" rel="noopener">Pull request #${pr.number}</a> ${esc(pr.state)}.</p>` : ''}
    ${
      c.source === 'board'
        ? `<div class="d-actions">
        ${c.canStop ? `<button type="button" class="btn danger sm" data-act="stop">${c.status === 'queued' ? 'Remove from queue' : 'Stop agent'}</button>` : ''}
        ${c.status === 'waiting' && !c.pending.length ? `<button type="button" class="btn ghost sm" data-act="done">Mark done</button>` : ''}
        ${c.canRemove ? `<button type="button" class="btn ghost sm" data-act="remove">Remove agent and folder</button>` : ''}
      </div>`
        : ''
    }`;
}

function asksHTML() {
  const p = open.card.pending;
  if (!p.length) return '';
  return p
    .map(
      (a) => `<div class="ask" data-req="${esc(a.reqId)}">
      <h3>Needs your approval</h3>
      <div class="ask-what">${esc(a.verb)} <span class="mono">${esc(a.what)}</span></div>
      ${a.note ? `<div class="small muted">${esc(a.note)}</div>` : ''}
      ${a.risk ? `<span class="ask-risk">${esc(a.risk)}</span>` : ''}
      ${a.detail && a.detail !== a.what ? `<pre>${esc(a.detail)}</pre>` : ''}
      <div class="ask-row">
        <button type="button" class="btn primary sm" data-act="allow">Allow</button>
        <button type="button" class="btn ghost sm" data-act="deny">Decline</button>
        <input type="text" placeholder="Optional: tell it why, or what to do instead" aria-label="Reason for declining">
      </div>
    </div>`,
    )
    .join('');
}

function drawDrawer() {
  const c = open.card;
  const files = open.files;
  $('drawer').innerHTML = `
    <div class="d-head" id="d-head">${headHTML()}</div>
    <div class="asks" id="asks" ${c.pending.length ? '' : 'hidden'}>${asksHTML()}</div>
    <div class="tabs" role="tablist">
      <button type="button" class="tab" role="tab" data-tab="activity" aria-selected="${open.tab === 'activity'}">Activity</button>
      ${files ? `<button type="button" class="tab" role="tab" data-tab="files" aria-selected="${open.tab === 'files'}">Files changed<span class="n" id="files-n">${files.length || ''}</span></button>` : ''}
      ${c.source === 'board' ? `<button type="button" class="tab" role="tab" data-tab="brief" aria-selected="${open.tab === 'brief'}">Brief and report</button>` : ''}
    </div>
    <div class="d-body" id="d-body"></div>
    ${
      c.source === 'board'
        ? `<div class="compose"><form id="compose"><textarea name="text" rows="1" placeholder="${c.canMessage ? 'Message this agent' : 'It has not started yet'}" ${c.canMessage ? '' : 'disabled'} aria-label="Message this agent"></textarea><button class="btn primary" type="submit" ${c.canMessage ? '' : 'disabled'}>Send</button></form><p class="hint" id="compose-hint"></p></div>`
        : ''
    }`;
  drawTab();
  hint();
}

function hint() {
  const el = $('compose-hint');
  if (!el) return;
  const c = open.card;
  el.textContent = c.pending.length
    ? 'It is waiting for your approval above. A message is read after that.'
    : ['working', 'starting'].includes(c.status)
      ? 'It is working; your message is read at its next step.'
      : c.canMessage
        ? 'Sending a message continues this agent in the same folder with what it already knows.'
        : '';
}

function nowLine() {
  const c = open.card;
  if (c.pending.length) return '';
  if (c.column === 'working') return `<div class="now" id="now">Now: ${esc(c.last?.text || 'starting up')}</div>`;
  return `<div class="now quiet" id="now">${esc(c.label)}${c.endedAt ? ` · ${ago(c.endedAt)}` : ''}</div>`;
}

function eventHTML(e) {
  const t = `<span class="ev-time">${clock(e.at)}</span>`;
  const h = e.helper ? ' helper' : '';
  if (e.kind === 'system') return `<div class="ev sys">${esc(e.text)}${t}</div>`;
  if (e.kind === 'ask') return `<div class="ev ask">${esc(e.text)}${e.risk ? ` (${esc(e.risk)})` : ''}${t}</div>`;
  if (e.kind === 'owner') return `<div class="ev owner${h}"><div class="who">${e.helper ? 'Agent, to its helper' : 'You'}${t}</div><div class="plain">${esc(e.text)}</div></div>`;
  if (e.kind === 'say') return `<div class="ev say${h}"><div class="who">${e.helper ? 'Helper' : 'Agent'}${t}</div><div class="md">${md(e.text)}</div></div>`;
  if (e.kind === 'tool') return `<div class="ev tool${h}" data-tool="${esc(e.toolId)}"><div class="line"><span class="verb">${esc(e.verb)}</span><span class="what">${esc(e.what)}</span>${t}</div></div>`;
  if (e.kind === 'result' && e.ok && e.text && e.text === open.lastSay)
    return `<div class="ev sys">Turn finished${e.seconds ? ` in ${span(e.seconds * 1000)}` : ''}. The message above is its report.${t}</div>`;
  if (e.kind === 'result')
    return `<div class="ev report ${e.ok ? '' : 'bad'}"><div class="who">${e.ok ? 'Final report' : 'Ended with an error'}${t}</div><div class="md">${md(e.text || (e.ok ? 'No report text.' : e.reason || ''))}</div>${e.denied?.length ? `<p class="small muted">Declined along the way: ${esc(e.denied.join('; '))}</p>` : ''}</div>`;
  return '';
}

function attachResult(root, e) {
  const row = root.querySelector(`[data-tool="${CSS.escape(e.toolId)}"]`);
  if (!row) return;
  if (!e.ok) row.querySelector('.line').insertAdjacentHTML('beforeend', '<span class="fail">failed</span>');
  if (e.text) row.insertAdjacentHTML('beforeend', `<details ${e.ok ? '' : 'open'}><summary>Output</summary><pre>${esc(e.text)}</pre></details>`);
}

function addEvent(e, live) {
  if (live) open.events.push(e);
  if (open.tab !== 'activity') return;
  const body = $('d-body');
  const list = $('events');
  if (!list) return;
  const pinned = body.scrollHeight - body.scrollTop - body.clientHeight < 80;
  if (e.kind === 'say' && !e.helper) open.lastSay = e.text;
  if (e.kind === 'tool_result') attachResult(list, e);
  else list.insertAdjacentHTML('beforeend', eventHTML(e));
  if (live && pinned) body.scrollTop = body.scrollHeight;
}

function drawTab() {
  const body = $('d-body');
  const c = open.card;
  if (open.tab === 'activity') {
    body.innerHTML = `${nowLine()}<div id="events"></div>${open.events.length ? '' : '<p class="muted">Nothing yet.</p>'}`;
    for (const e of open.events) addEvent(e, false);
    body.scrollTop = body.scrollHeight;
  } else if (open.tab === 'files') {
    const f = open.files || [];
    body.innerHTML = f.length
      ? `<p class="muted small">Compared with origin/dev, in <code>${esc(open.folder || '')}</code>.</p><div class="files" id="file-list">${f.map((x) => `<div class="file"><span class="mono">${esc(x.path)}</span><span class="chg">${esc(x.change)}${x.committed ? ' · committed' : ''}</span></div>`).join('')}</div>`
      : `<p class="muted">No files changed in <code>${esc(open.folder || 'its folder')}</code>.</p>`;
  } else {
    body.innerHTML = `<div class="kv">
      <div><h3>Brief</h3><div class="plain">${esc(open.brief || '')}</div></div>
      ${open.area ? `<div><h3>Files or area</h3><div class="mono">${esc(open.area)}</div></div>` : ''}
      <div><h3>Working folder</h3><div class="mono">${esc(open.folder || '')}</div></div>
      <div><h3>Final report</h3>${open.report ? `<div class="md">${md(open.report)}</div>` : `<p class="muted">${c.column === 'working' || c.column === 'queued' ? 'Not finished yet.' : 'No report.'}</p>`}</div>
    </div>`;
  }
}

// Called on every board update while a drawer is open.
let refetching = 0;
async function syncOpen() {
  const card = state.cards.find((c) => c.id === open.id);
  if (!card) return closeDrawer(), toast('That agent is no longer on the board.');
  const before = JSON.stringify([open.card.status, open.card.pending.map((p) => p.reqId), open.card.pr?.number, open.card.pr?.checks, open.card.canMessage]);
  const changed = before !== JSON.stringify([card.status, card.pending.map((p) => p.reqId), card.pr?.number, card.pr?.checks, card.canMessage]);
  const desktopMoved = card.source === 'desktop' && card.endedAt !== open.card.endedAt;
  open.card = card;
  if (changed) {
    // Keep what the owner is typing while the header and approvals are redrawn.
    $('d-head').innerHTML = headHTML();
    const typed = Object.fromEntries([...document.querySelectorAll('#asks .ask')].map((el) => [el.dataset.req, el.querySelector('input').value]));
    $('asks').innerHTML = asksHTML();
    $('asks').hidden = !card.pending.length;
    for (const el of document.querySelectorAll('#asks .ask')) if (typed[el.dataset.req]) el.querySelector('input').value = typed[el.dataset.req];
    const ta = document.querySelector('#compose textarea');
    if (ta) (ta.disabled = !card.canMessage), (ta.nextElementSibling.disabled = !card.canMessage), (ta.placeholder = card.canMessage ? 'Message this agent' : 'It has not started yet');
    hint();
  }
  const now = $('now');
  if (now && open.tab === 'activity') now.outerHTML = nowLine() || '<div id="now" hidden></div>';
  // Files and the report come from the server; refresh them when the agent moves, at most one request at a time.
  if ((changed || desktopMoved || (card.column === 'working' && Date.now() - refetching > 6000)) && refetching !== -1) {
    const id = open.id;
    refetching = -1;
    try {
      const d = await api('GET', `/api/agents/${encodeURIComponent(id)}`);
      if (open?.id === id) {
        open.files = d.files;
        open.report = d.report;
        open.leftovers = d.leftovers;
        const n = $('files-n');
        if (n) n.textContent = d.files?.length || '';
        if (card.source === 'desktop' && d.events.length !== open.events.length) (open.events = d.events), open.tab === 'activity' && drawTab();
        if (open.tab !== 'activity') drawTab();
      }
    } catch {}
    refetching = Date.now();
  }
}

$('drawer').addEventListener('click', async (e) => {
  const tab = e.target.closest('[data-tab]');
  if (tab) {
    open.tab = tab.dataset.tab;
    for (const t of document.querySelectorAll('.tab')) t.setAttribute('aria-selected', String(t === tab));
    return drawTab();
  }
  const btn = e.target.closest('[data-act]');
  if (!btn) return;
  const act = btn.dataset.act;
  const id = open.id;
  if (act === 'close') return closeDrawer();
  try {
    btn.disabled = true;
    if (act === 'allow' || act === 'deny') {
      const box = btn.closest('.ask');
      await api('POST', `/api/agents/${id}/approval`, { reqId: box.dataset.req, allow: act === 'allow', message: box.querySelector('input').value });
    } else if (act === 'stop') {
      await api('POST', `/api/agents/${id}/stop`);
      toast('Stopping. Its folder and branch are kept.');
    } else if (act === 'done') {
      await api('POST', `/api/agents/${id}/done`);
    } else if (act === 'remove') {
      await removeAgent(id);
    }
  } catch (err) {
    toast(err.message);
  } finally {
    btn.disabled = false;
  }
});

async function removeAgent(id) {
  const title = open.card.title;
  if (!confirm(`Remove "${title}" from the board and delete its working folder and local branch?\n\nNothing on GitHub is touched.`)) return;
  try {
    await api('DELETE', `/api/agents/${id}`, {});
  } catch (err) {
    if (err.status !== 409) throw err;
    const l = err.data.left;
    const what = [l.dirty ? `${l.dirty} uncommitted file${l.dirty > 1 ? 's' : ''}` : '', l.commits ? `${l.commits} commit${l.commits > 1 ? 's' : ''} not in dev` : ''].filter(Boolean).join(' and ');
    if (!confirm(`This agent's folder still holds ${what}. Removing it discards that work on this Mac for good (anything already pushed to GitHub stays there).\n\nDiscard and remove?`)) return;
    await api('DELETE', `/api/agents/${id}`, { force: true });
  }
  closeDrawer();
  toast('Agent removed.');
}

$('drawer').addEventListener('submit', async (e) => {
  if (e.target.id !== 'compose') return;
  e.preventDefault();
  const ta = e.target.elements.text;
  const text = ta.value.trim();
  if (!text) return;
  try {
    await api('POST', `/api/agents/${open.id}/message`, { text });
    ta.value = '';
  } catch (err) {
    toast(err.message);
  }
});
$('drawer').addEventListener('keydown', (e) => {
  if (e.target.matches('#compose textarea') && e.key === 'Enter' && (e.metaKey || e.ctrlKey)) e.target.form.requestSubmit();
});

// ---------- new agent ----------
const dialog = $('new-dialog');
$('new').addEventListener('click', () => {
  $('new-error').hidden = true;
  dialog.showModal();
});
$('new-cancel').addEventListener('click', () => dialog.close());
$('new-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target.elements;
  const submit = $('new-submit');
  submit.disabled = true;
  try {
    const { id } = await api('POST', '/api/agents', { title: f.title.value, brief: f.brief.value, area: f.area.value, mode: f.mode.value, model: f.model.value });
    e.target.reset();
    dialog.close();
    openAgent(id);
  } catch (err) {
    $('new-error').textContent = err.message;
    $('new-error').hidden = false;
  } finally {
    submit.disabled = false;
  }
});

$('refresh').addEventListener('click', async (e) => {
  e.target.disabled = true;
  try {
    await api('POST', '/api/refresh');
  } catch (err) {
    toast(err.message);
  }
  e.target.disabled = false;
});

connect();
