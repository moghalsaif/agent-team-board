// Shared helpers: running git/gh, hiding secrets, and turning Claude messages into readable events.
import { execFile } from 'node:child_process';
import path from 'node:path';

/** Run a program without a shell. Resolves { ok, out, err } and never throws. */
export function run(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, { maxBuffer: 16 * 1024 * 1024, timeout: 60_000, ...opts }, (error, stdout, stderr) => {
      resolve({ ok: !error, out: String(stdout || '').trim(), err: String(stderr || error?.message || '').trim() });
    });
  });
}

export const git = (cwd, ...args) => run('git', args, { cwd });

// ---------- secrets ----------
// The board shows what agents read and run, so anything shaped like a secret is hidden before it is
// stored or sent to the browser. This is a safety net, not a guarantee.
const TOKEN_SHAPES = new RegExp(
  [
    'sk-ant-[\\w-]{10,}',
    'sk-[A-Za-z0-9]{20,}',
    'gh[pousr]_[A-Za-z0-9]{20,}',
    'github_pat_\\w{20,}',
    'AKIA[0-9A-Z]{16}',
    'ASIA[0-9A-Z]{16}',
    'xox[baprs]-[\\w-]{10,}',
    'AIza[0-9A-Za-z_-]{30,}',
    'eyJ[\\w-]{10,}\\.[\\w-]{10,}\\.[\\w-]{6,}',
    '-----BEGIN [A-Z ]*PRIVATE KEY-----[\\s\\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)',
  ].join('|'),
  'g',
);
const ASSIGNMENTS =
  /\b([A-Za-z0-9_.-]*(?:secret|token|passw(?:or)?d|api[_-]?key|private[_-]?key|database_url|credential|auth)[A-Za-z0-9_.-]*)(["']?\s*[=:]\s*)("[^"\n]*"|'[^'\n]*'|[^\s,;]+)/gi;
const URL_CREDENTIALS = /(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/:@]+:[^\s/@]+@/gi;

export function redact(text) {
  if (typeof text !== 'string' || !text) return text;
  return text
    .replace(TOKEN_SHAPES, '[hidden]')
    .replace(URL_CREDENTIALS, '$1[hidden]@')
    .replace(ASSIGNMENTS, (_m, key, sep) => `${key}${sep}[hidden]`);
}

const SENSITIVE_PATH = /(^|\/)\.env(\.|$)|\.pem$|\.key$|\.p12$|\.jks$|\.keystore$|\.tfvars$|\.tfstate|credentials|secrets?\.(json|ya?ml|txt)|id_rsa|id_ed25519|\.npmrc$|\.netrc$/i;
const SENSITIVE_COMMAND = /(^|[\s;&|(])(env|printenv|set)(\s*$|\s*[|;&>])|\bexport\s+-p\b|security\s+find-|gh\s+auth\s+token|aws\s+configure\s+(get|export)|secretsmanager\s+get-secret-value|ssm\s+get-parameter/;

/** True when a tool call's output should not be shown at all (it reads a secrets file or prints the environment). */
export function hidesOutput(name, input) {
  if (!input || typeof input !== 'object') return false;
  const p = input.file_path || input.path || input.notebook_path;
  if (typeof p === 'string' && SENSITIVE_PATH.test(p)) return true;
  if (name === 'Bash' && typeof input.command === 'string') {
    if (SENSITIVE_COMMAND.test(input.command)) return true;
    if (/\b(cat|less|more|head|tail|bat|grep|rg|awk|sed|strings|open)\b/.test(input.command) && SENSITIVE_PATH.test(input.command)) return true;
  }
  return false;
}

export function clip(text, max) {
  if (typeof text !== 'string') return '';
  return text.length > max ? `${text.slice(0, max)}\n… (${text.length - max} more characters)` : text;
}

// ---------- readable events ----------
function rel(p, base) {
  if (typeof p !== 'string') return '';
  if (base && p.startsWith(base + path.sep)) return p.slice(base.length + 1);
  return p.replace(/^\/Users\/[^/]+\//, '~/');
}

/** One short line describing a tool call. */
export function describeTool(name, input = {}, base = '') {
  const s = (v, n = 160) => clip(redact(String(v ?? '')).replace(/\s+/g, ' '), n).split('\n')[0];
  switch (name) {
    case 'Bash':
      return { verb: 'Runs', what: s(input.command, 220), note: s(input.description, 120) };
    case 'Read':
      return { verb: 'Reads', what: rel(input.file_path, base) };
    case 'Edit':
    case 'MultiEdit':
      return { verb: 'Edits', what: rel(input.file_path, base) };
    case 'Write':
      return { verb: 'Writes', what: rel(input.file_path, base) };
    case 'NotebookEdit':
      return { verb: 'Edits', what: rel(input.notebook_path, base) };
    case 'Grep':
      return { verb: 'Searches for', what: s(input.pattern, 100), note: input.path ? `in ${rel(input.path, base)}` : '' };
    case 'Glob':
      return { verb: 'Lists files', what: s(input.pattern, 100), note: input.path ? `in ${rel(input.path, base)}` : '' };
    case 'Agent':
    case 'Task':
      return { verb: 'Starts a helper', what: s(input.description || input.prompt, 140) };
    case 'WebFetch':
      return { verb: 'Opens', what: s(input.url, 160) };
    case 'WebSearch':
      return { verb: 'Searches the web for', what: s(input.query, 140) };
    case 'TodoWrite':
      return { verb: 'Updates its task list', what: '' };
    case 'Skill':
      return { verb: 'Uses skill', what: s(input.skill, 80) };
    default: {
      const first = Object.values(input).find((v) => typeof v === 'string');
      return { verb: `Uses ${name.replace(/^mcp__/, '').replace(/__/g, ' · ')}`, what: s(first, 140) };
    }
  }
}

/** Flags actions the owner should look at twice before approving. */
export function riskOf(name, input = {}) {
  if (name !== 'Bash' || typeof input.command !== 'string') return '';
  const c = input.command;
  if (/\bgit\s+push\b/.test(c)) return /\b(main|dev)\b/.test(c) ? 'Pushes to main or dev' : 'Pushes to GitHub';
  if (/\bgh\s+pr\s+merge\b/.test(c)) return 'Merges a pull request';
  if (/\bgh\s+pr\s+create\b/.test(c)) return 'Opens a pull request';
  if (/\bgit\s+commit\b/.test(c)) return 'Makes a commit';
  if (/\b(tofu|terraform)\s+(apply|destroy)\b/.test(c)) return 'Changes live infrastructure';
  if (/ship-live|build-android|eas\s+(build|submit)|\bdeploy\b/.test(c)) return 'Deploys or builds a release';
  if (/\brm\s+-[a-z]*r|git\s+(reset\s+--hard|clean\s+-|checkout\s+--|stash)/.test(c)) return 'Deletes or discards files';
  return '';
}

function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((b) => (b?.type === 'text' ? b.text : b?.type === 'image' ? '[image]' : '')).filter(Boolean).join('\n');
}

// Text the app injects around a person's message; not something the owner typed.
const INJECTED = /<(system-reminder|tools-used-before-summary|command-name|local-command-stdout|task-notification|side-sessions-event|ci-monitor-event)[\s\S]*?(<\/\1>|$)/g;

/**
 * Turn one Claude message (from the live stream or from a stored session) into readable events.
 * `tools` is a Map the caller keeps, so a tool's result can be matched to the call that asked for it.
 */
export function toEvents(msg, { base = '', tools = new Map() } = {}) {
  const at = msg.timestamp ? Date.parse(msg.timestamp) || Date.now() : Date.now();
  const helper = Boolean(msg.parent_tool_use_id);
  const out = [];
  const content = msg.message?.content;

  if (msg.type === 'assistant' && Array.isArray(content)) {
    for (const block of content) {
      if (block.type === 'text' && block.text?.trim()) {
        out.push({ kind: 'say', at, helper, text: clip(redact(block.text.trim()), 12_000) });
      } else if (block.type === 'tool_use') {
        tools.set(block.id, { name: block.name, input: block.input });
        const d = describeTool(block.name, block.input, base);
        out.push({ kind: 'tool', at, helper, toolId: block.id, name: block.name, ...d, risk: riskOf(block.name, block.input) });
      }
    }
  } else if (msg.type === 'user') {
    if (typeof content === 'string' || (Array.isArray(content) && !content.some((b) => b?.type === 'tool_result'))) {
      const text = textOf(content).replace(INJECTED, '').trim();
      if (text && !msg.isSynthetic) out.push({ kind: 'owner', at, helper, text: clip(redact(text), 6_000) });
    } else if (Array.isArray(content)) {
      for (const block of content) {
        if (block.type !== 'tool_result') continue;
        const call = tools.get(block.tool_use_id);
        const hidden = call ? hidesOutput(call.name, call.input) : false;
        const raw = textOf(block.content).replace(INJECTED, '').trim();
        out.push({
          kind: 'tool_result',
          at,
          helper,
          toolId: block.tool_use_id,
          ok: !block.is_error,
          text: hidden ? '[output hidden: this step reads secrets or environment values]' : clip(redact(raw), 1_500),
        });
      }
    }
  } else if (msg.type === 'result') {
    out.push({
      kind: 'result',
      at,
      ok: msg.subtype === 'success' && !msg.is_error,
      reason: msg.subtype,
      text: clip(redact(msg.result || ''), 20_000),
      turns: msg.num_turns,
      seconds: Math.round((msg.duration_ms || 0) / 1000),
      denied: (msg.permission_denials || []).map((d) => describeTool(d.tool_name, d.tool_input, base)).map((d) => `${d.verb} ${d.what}`.trim()),
    });
  }
  return out;
}

/** True when the last paragraph of a report asks something: used to guess that the agent is waiting for an answer. */
export function endsWithQuestion(text) {
  if (!text) return false;
  const tail = text.trim().split(/\n\s*\n/).pop() || '';
  return /\?(\s|[)"'*_`]|$)/.test(tail.replace(/`[^`]*`/g, ''));
}

export function slugify(title) {
  return (
    String(title)
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40)
      .replace(/-+$/, '') || 'task'
  );
}
