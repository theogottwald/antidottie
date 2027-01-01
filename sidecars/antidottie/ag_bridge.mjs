// Bridge to the running Antigravity (AG) language server.
// Uses ONLY the documented interfaces:
//   - ConversationService (Connect HTTP+JSON) with ANTIGRAVITY_LS_ADDRESS + ANTIGRAVITY_CSRF_TOKEN
//   - `agentapi send-message --as-user` (sidecar-only) via ANTIGRAVITY_AGENTAPI_EXE
// It never touches undocumented endpoints and cannot approve AG tool-permission prompts.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const MODEL_ALIASES = new Set(['flash_lite', 'flash', 'pro']);
const INTERNAL_HELPER_MODELS = new Set(['gemini-flash-worker-agy']);
const EFFORT_LABELS = { xhigh: 'Extra High', high: 'High', medium: 'Medium', low: 'Low', none: 'None' };
let modelCache = { at: 0, brainPath: '', list: [] };

export function isAllowedAgModel(model) {
  const s = String(model || '').trim();
  if (!s || s.length > 80) return false;
  if (/claude|anthropic/i.test(s)) return false;
  return MODEL_ALIASES.has(s) || /^gemini-[a-z0-9._-]+$/i.test(s);
}

export function formatModelLabel(id) {
  const raw = String(id || '').trim();
  if (!raw) return '';
  if (raw === 'pro') return 'Auto: Strongest Gemini ("pro")';
  if (raw === 'flash') return 'Auto: Fast Gemini ("flash")';
  if (raw === 'flash_lite') return 'Auto: Light Gemini ("flash_lite")';
  if (raw === 'gemini-pro-orchestrator-neon') return 'Orchestrator (Gemini Neon)';
  const parts = raw.replace(/^gemini-/i, '').split('-').filter(Boolean);
  let effort = '';
  if (parts.length > 1 && EFFORT_LABELS[parts[parts.length - 1].toLowerCase()]) {
    effort = EFFORT_LABELS[parts.pop().toLowerCase()];
  }
  const hasTier = parts.some((p) => ['neon', 'hydrogen', 'carbon', 'orchestrator', 'flash', 'pro'].includes(p.toLowerCase()));
  const body = parts.map((p) => {
    const low = p.toLowerCase();
    if (/^\d+(\.\d+)?$/.test(low)) return low;
    if (low === 'lite') return 'Lite';
    if (low === 'tiered') return 'Tiered';
    return low.charAt(0).toUpperCase() + low.slice(1);
  }).join(' ');
  const prefix = parts[0]?.toLowerCase() === 'orchestrator' ? '' : (hasTier ? 'Gemini ' : 'Gemini ');
  const base = parts[0]?.toLowerCase() === 'orchestrator' ? body : `${prefix}${body}`;
  return effort ? `${base} (${effort})` : base;
}

function modelSortRank(id) {
  const s = String(id || '').toLowerCase();
  const fam = s.includes('orchestrator') ? 0
    : s.includes('neon') ? 1
    : s.includes('hydrogen') ? 2
    : s.includes('carbon') ? 3
    : s.includes('3.5') || s.includes('flash') ? 4
    : 5;
  const eff = s.endsWith('-xhigh') ? 0
    : s.endsWith('-high') ? 1
    : s.endsWith('-medium') ? 2
    : s.endsWith('-low') ? 3
    : 4;
  return [fam, eff, s];
}

export function discoverAvailableModels(taskIds = [], { force = false } = {}) {
  const bDir = brainDir();
  if (!force && modelCache.brainPath === bDir && (Date.now() - modelCache.at) < 60000 && modelCache.list.length) {
    return modelCache.list;
  }
  const found = new Set();
  for (const tid of Array.isArray(taskIds) ? taskIds : []) {
    try {
      const m = readContextUsage(tid)?.model;
      if (m) found.add(m);
    } catch { /* ignore */ }
  }
  try {
    if (fs.existsSync(bDir)) {
      const candidates = [];
      for (const name of fs.readdirSync(bDir)) {
        const tp = path.join(bDir, name, '.system_generated', 'logs', 'transcript.jsonl');
        try {
          const st = fs.statSync(tp);
          if (st.isFile() && st.size > 0) candidates.push({ tp, mtimeMs: st.mtimeMs, size: st.size });
        } catch { /* skip */ }
      }
      candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
      for (const c of candidates.slice(0, 60)) {
        let fd = null;
        try {
          const len = Math.min(c.size, 16384);
          const buf = Buffer.alloc(len);
          fd = fs.openSync(c.tp, 'r');
          fs.readSync(fd, buf, 0, len, c.size - len);
          const txt = buf.toString('utf8');
          const re = /"model"\s*:\s*"([^"]+)"/g;
          let m;
          while ((m = re.exec(txt)) !== null) {
            if (m[1]) found.add(m[1]);
          }
        } catch { /* ignore */ } finally {
          if (fd !== null) try { fs.closeSync(fd); } catch {}
        }
      }
    }
  } catch { /* ignore */ }

  const filtered = [...found]
    .filter((id) => !MODEL_ALIASES.has(id) && !INTERNAL_HELPER_MODELS.has(id) && isAllowedAgModel(id))
    .sort((a, b) => {
      const ra = modelSortRank(a);
      const rb = modelSortRank(b);
      if (ra[0] !== rb[0]) return ra[0] - rb[0];
      if (ra[1] !== rb[1]) return ra[1] - rb[1];
      return ra[2].localeCompare(rb[2]);
    })
    .map((id) => ({ id, label: formatModelLabel(id) }));

  modelCache = { at: Date.now(), brainPath: bDir, list: filtered };
  return filtered;
}

export function bridgeAvailability() {
  const addr = process.env.ANTIGRAVITY_LS_ADDRESS;
  const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
  if (!addr || !csrf) {
    return {
      available: false,
      reason: 'Keine Verbindung zu Antigravity (ANTIGRAVITY_LS_ADDRESS/CSRF fehlen). AntiDottie muss als Antigravity-Sidecar laufen.',
    };
  }
  return { available: true, reason: '' };
}

function connectCall(method, body, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const addr = process.env.ANTIGRAVITY_LS_ADDRESS;
    const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
    if (!addr || !csrf) {
      reject(new Error(bridgeAvailability().reason));
      return;
    }
    const [host, portStr] = addr.split(':');
    const payload = JSON.stringify(body || {});
    const req = http.request(
      {
        host: host || 'localhost',
        port: parseInt(portStr, 10),
        path: `/product.v1.ConversationService/${method}`,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-antigravity-csrf-token': csrf,
          'Content-Length': Buffer.byteLength(payload),
        },
        timeout: timeoutMs,
      },
      (res) => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { raw += c; });
        res.on('end', () => {
          let data = {};
          try { data = raw ? JSON.parse(raw) : {}; } catch { /* keep empty */ }
          if (res.statusCode !== 200) {
            reject(new Error(`Antigravity ${method}: HTTP ${res.statusCode} ${data?.message || raw.slice(0, 160)}`));
            return;
          }
          resolve(data);
        });
      }
    );
    req.on('timeout', () => { req.destroy(new Error(`Antigravity ${method}: Zeitueberschreitung.`)); });
    req.on('error', (err) => reject(err));
    req.write(payload);
    req.end();
  });
}

export function normalizeConversation(c) {
  const runState = String(c?.state?.runState || 'RUN_STATE_UNSPECIFIED').replace('RUN_STATE_', '').toLowerCase();
  return {
    id: c?.id,
    title: c?.annotations?.title || c?.state?.summary || '(ohne Titel)',
    summary: c?.state?.summary || '',
    runState, // idle | running | cancelling | unspecified
    updateTime: c?.state?.updateTime || c?.metadata?.createTime || null,
    createTime: c?.metadata?.createTime || null,
    projectId: c?.metadata?.projectId || '',
    environmentId: c?.metadata?.environmentId || '',
    parentId: c?.metadata?.parentConversationId || '',
    tags: c?.metadata?.tags || [],
    annotationTags: Array.isArray(c?.annotations?.tags) ? c.annotations.tags : [],
    groupId: c?.annotations?.conversationGroupId || '',
    archived: Boolean(c?.annotations?.archived),
    pinned: Boolean(c?.annotations?.pinned),
    starred: Boolean(c?.annotations?.starred),
  };
}

export async function listConversations({ maxItems = 200, includeArchived = false } = {}) {
  const out = [];
  let pageToken = '';
  for (let page = 0; page < 5 && out.length < maxItems; page += 1) {
    const body = { pageSize: Math.min(100, maxItems - out.length), includeArchived };
    if (pageToken) body.pageToken = pageToken;
    const res = await connectCall('ListConversations', body, 120000);
    for (const c of res.conversations || []) out.push({ ...normalizeConversation(c), sidebarIndex: out.length });
    pageToken = res.nextPageToken || '';
    if (!pageToken) break;
  }
  return out;
}

export async function getConversation(id, timeoutMs = 15000) {
  const res = await connectCall('GetConversation', { conversationId: id }, timeoutMs);
  return normalizeConversation(res.conversation || res);
}

export async function createConversation({ title, prompt, model = 'flash', tags = [], projectId = '', environmentId = '' }) {
  const body = {};
  if (title) body.title = String(title).slice(0, 200);
  if (tags.length) body.tags = tags;
  body.model = isAllowedAgModel(model) ? String(model).trim() : 'flash';
  const cleanProject = projectId && projectId !== 'outside-of-project' ? String(projectId).trim() : '';
  if (cleanProject) {
    body.projectId = cleanProject;
    const cleanEnv = String(environmentId || '').trim();
    if (cleanEnv) body.environmentId = cleanEnv;
  }
  if (prompt) body.prompt = [{ text: String(prompt) }];
  const res = await connectCall('CreateConversation', body, 30000);
  return normalizeConversation(res.conversation || res);
}

export async function archiveConversation(id) {
  await connectCall('UpdateConversation', { conversationId: id, annotations: { archived: true } });
  return true;
}

export async function renameConversation(id, title) {
  const clean = String(title || '').trim().slice(0, 200);
  if (!clean) throw new Error('Neuer Titel darf nicht leer sein.');
  const res = await connectCall('UpdateConversation', { conversationId: id, annotations: { title: clean } });
  return normalizeConversation(res.conversation || res);
}

export async function updateConversation(id, annotations = {}) {
  const res = await connectCall('UpdateConversation', { conversationId: id, annotations });
  return normalizeConversation(res.conversation || res);
}

export async function deleteConversation(id) {
  await connectCall('DeleteConversation', { conversationId: id });
  return true;
}

// Sends a message into an AG conversation AS THE USER (resumes an idle conversation).
export function sendAsUser(conversationId, content, { model } = {}) {
  return new Promise((resolve, reject) => {
    const exe = process.env.ANTIGRAVITY_AGENTAPI_EXE;
    if (!exe) {
      reject(new Error('ANTIGRAVITY_AGENTAPI_EXE fehlt – Senden nur aus dem Antigravity-Sidecar moeglich.'));
      return;
    }
    const args = ['agentapi', 'send-message', '--as-user'];
    if (model) args.push(`--model=${model}`);
    args.push(conversationId, String(content));
    execFile(exe, args, { env: process.env, timeout: 30000, windowsHide: true, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        reject(new Error(`send-message fehlgeschlagen: ${(stderr || err.message || '').toString().slice(0, 300)}`));
        return;
      }
      resolve({ ok: true, output: String(stdout || '').trim().slice(0, 300) });
    });
  });
}

export function brainDir() {
  const base = process.env.ANTIGRAVITY_APP_DATA_DIR || path.join(os.homedir(), '.gemini', 'antigravity');
  return path.join(base, 'brain');
}

export function transcriptPath(id) {
  return path.join(brainDir(), id, '.system_generated', 'logs', 'transcript.jsonl');
}

export function fullTranscriptPath(id) {
  return path.join(brainDir(), id, '.system_generated', 'logs', 'transcript_full.jsonl');
}

function clip(s, n) {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n - 1) + '…' : t;
}

// Reads the last steps of a conversation transcript (cheap tail read).
// When preferFull is true, reads transcript_full.jsonl if present so long
// PLANNER_RESPONSE payloads (>4KB) are never middle-truncated by compact logs.
export function readTranscriptTail(id, maxSteps = 8, { preferFull = false, maxBytes = 320 * 1024 } = {}) {
  let p = transcriptPath(id);
  if (preferFull) {
    const fullP = fullTranscriptPath(id);
    try {
      if (fs.existsSync(fullP) && fs.statSync(fullP).size > 0) p = fullP;
    } catch { /* fallback to compact transcript.jsonl */ }
  }
  if (!fs.existsSync(p)) return { found: false, steps: [] };
  const stat = fs.statSync(p);
  const size = Math.min(stat.size, Math.max(64 * 1024, Number(maxBytes) || 320 * 1024));
  const fd = fs.openSync(p, 'r');
  try {
    const buf = Buffer.alloc(size);
    fs.readSync(fd, buf, 0, size, stat.size - size);
    let lines = buf.toString('utf8').split('\n');
    if (stat.size > size) lines = lines.slice(1);
    const steps = [];
    for (const line of lines) {
      if (!line.trim()) continue;
      try { steps.push(JSON.parse(line)); } catch { /* partial line */ }
    }
    return { found: true, steps: steps.slice(-maxSteps), mtimeMs: stat.mtimeMs };
  } finally {
    fs.closeSync(fd);
  }
}

function parseTimerDurationMs(content) {
  const m = String(content || '').match(/Timer:\s*(?:(\d+)\s*h(?:r|ours?)?)?\s*(?:(\d+)\s*m(?:in(?:utes?)?)?)?\s*(?:(\d+)\s*s(?:ec(?:onds?)?)?)?/i);
  if (!m) return null;
  const h = Number(m[1] || 0);
  const min = Number(m[2] || 0);
  const sec = Number(m[3] || 0);
  const totalSec = h * 3600 + min * 60 + sec;
  return totalSec > 0 ? totalSec * 1000 : null;
}

export function detectActiveBackgroundTasks(steps, { nowMs = Date.now() } = {}) {
  const open = new Map();
  for (const s of steps || []) {
    const c = String(s?.content || '');
    const sender = String(s?.sender || '');
    if (/No background tasks are/i.test(c)) {
      open.clear();
      continue;
    }
    if (s?.source === 'SYSTEM' && s?.type === 'SYSTEM_MESSAGE' && /All your subagents and background tasks have been stopped/i.test(c)) {
      open.clear();
      continue;
    }
    const startMatch = s?.status === 'RUNNING' ? c.match(/task id:\s*([^\s\r\n"'<>]+)/i) : null;
    if (startMatch) {
      const tid = startMatch[1].trim().replace(/[.,;]+$/, '');
      if (tid) {
        const isTimer = /Timer:/i.test(c);
        const createdAtMs = s?.created_at ? Date.parse(s.created_at) : NaN;
        const durationMs = isTimer ? parseTimerDurationMs(c) : null;
        open.set(tid, {
          kind: isTimer ? 'timer' : 'bg',
          step: s.step_index ?? null,
          createdAtMs: Number.isFinite(createdAtMs) ? createdAtMs : null,
          durationMs,
        });
      }
      continue;
    }
    if (!open.size) continue;
    const isSysMsg = s?.source === 'SYSTEM' && s?.type === 'SYSTEM_MESSAGE';
    const isTermText = /(finished with result|Timer fired|killed|terminated|cancelled|canceled|stopped)/i.test(c);
    if (isSysMsg || isTermText) {
      for (const tid of [...open.keys()]) {
        if (sender.includes(tid) || c.includes(tid)) open.delete(tid);
      }
    }
  }
  // Expire stale one-shot timers whose scheduled fire time + 90s grace has already passed
  // (e.g. timers silently cancelled early by TimerCondition:'any' when another message arrived).
  for (const [tid, info] of [...open.entries()]) {
    if (info.kind === 'timer' && info.createdAtMs !== null && info.durationMs !== null) {
      if (nowMs > info.createdAtMs + info.durationMs + 90_000) {
        open.delete(tid);
      }
    }
  }
  const tasks = [...open.keys()];
  const hasActiveBgWork = tasks.length > 0;
  const hasActiveTimer = [...open.values()].some((v) => v.kind === 'timer');
  return { tasks, hasActiveBgWork, hasActiveTimer };
}

const OPEN_STEP_STATUSES = new Set(['pending', 'in_progress', 'running', 'open', 'todo', 'blocked']);

export function clipHeadTail(raw, maxChars = 4000, { headChars, tailChars } = {}) {
  const normalized = String(raw ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (!normalized || normalized.length <= maxChars) return normalized;
  const markerReserve = 52;
  const usable = Math.max(120, maxChars - markerReserve);
  let hBudget = Number.isFinite(headChars) ? Math.max(60, Math.round(headChars)) : Math.floor(usable * 0.28);
  let tBudget = Number.isFinite(tailChars) ? Math.max(60, Math.round(tailChars)) : Math.max(60, usable - hBudget);
  if (hBudget + tBudget > usable) {
    const scale = usable / (hBudget + tBudget);
    hBudget = Math.max(60, Math.floor(hBudget * scale));
    tBudget = Math.max(60, usable - hBudget);
  }
  let headEnd = Math.min(normalized.length, hBudget);
  const headSnapWindow = Math.min(120, Math.floor(hBudget * 0.25));
  const lastNl = normalized.lastIndexOf('\n', headEnd);
  if (lastNl > headEnd - headSnapWindow && lastNl > 40) headEnd = lastNl;

  let tailStart = Math.max(headEnd, normalized.length - tBudget);
  const tailSnapWindow = Math.min(120, Math.floor(tBudget * 0.25));
  const nextNl = normalized.indexOf('\n', tailStart);
  if (nextNl !== -1 && nextNl < tailStart + tailSnapWindow && nextNl < normalized.length - 40) {
    tailStart = nextNl + 1;
  }

  const omitted = Math.max(0, tailStart - headEnd);
  if (omitted <= 20) return normalized.slice(0, maxChars);
  return `${normalized.slice(0, headEnd).trimEnd()}\n\n[... middle ${omitted} chars omitted ...]\n\n${normalized.slice(tailStart).trimStart()}`;
}

export function isTruncatedStep(step) {
  if (!step) return false;
  if (Array.isArray(step.truncated_fields) && step.truncated_fields.includes('content')) return true;
  return /<truncated\s+\d+\s+bytes>/i.test(String(step.content || ''));
}

export function isAutoSupervisorMessage(raw) {
  const s = String(raw || '');
  const m = s.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
  const body = (m ? m[1] : s).trim();
  return /\n*\((?:Automatische Nachricht von AntiDottie|Automatic message from AntiDottie)[^)]*\)\s*$/i.test(body);
}

function stripCodeForSignalScan(raw) {
  return String(raw || '')
    .replace(/```[\s\S]*?```/g, '\n')
    .replace(/`((?:<=|>=|<|>|≤|≥)?\s*\d+(?:\.\d+)?\s*(?:x|%|ms|s|kb|mb|gb|tok|tokens|pts|fps)?)`/gi, '$1')
    .replace(/`[^`\n]+`/g, '');
}

const WHOLE_TASK_DONE_RE = new RegExp([
  '\\b(?:all\\s+(?:requested\\s+|planned\\s+|remaining\\s+)?(?:work|tasks?|items?|steps?|changes?|goals?|objectives?)\\s+(?:is|are)\\s+(?:now\\s+)?(?:complete|completed|done|finished)',
  'everything\\s+(?:requested\\s+|is\\s+)?(?:now\\s+)?(?:complete|completed|done|finished)',
  'nothing\\s+(?:left|remaining|else)\\s+to\\s+do',
  'no\\s+(?:remaining|open|pending|further)\\s+(?:work|items?|tasks?|steps?|targets?))\\b',
  '\\b(?:alle\\s+(?:geforderten\\s+|geplanten\\s+|offenen\\s+)?(?:aufgaben|schritte|punkte|arbeiten|ziele)\\s+(?:sind\\s+)?(?:jetzt\\s+)?(?:erledigt|abgeschlossen|fertig)',
  'nichts\\s+(?:mehr\\s+)?offen',
  'keine\\s+(?:weiteren|offenen)\\s+(?:aufgaben|punkte|schritte|arbeiten)',
  'aufgabe\\s+vollst[äa]ndig\\s+abgeschlossen)\\b',
].join('|'), 'i');

const OPTIONAL_HEADING_RE = /\b(?:optional|future|ideas?|backlog|nice[\s-]to[\s-]have|if\s+you\s+(?:want|wish|like)|wenn\s+(?:du|sie)\s+(?:m[öo]chtest|willst|w[üu]nschen)|sp[äa]tere?\s+ideen)\b/i;

const FORWARD_HEADING_RE = new RegExp([
  '\\b(?:next\\s+(?:push|steps?|phase|wave|batch|targets?|actions?|iterations?|pass(?:es)?|milestone)',
  'remaining(?:\\s+(?:work|items?|tasks?|steps?|targets?|gaps?))?',
  '(?:still\\s+)?(?:open|pending|todo|to-do|follow-up)(?:\\s+(?:work|items?|tasks?|steps?|issues?|targets?))?',
  "what(?:'s|\\s+is)\\s+(?:left|next|remaining)",
  'upcoming(?:\\s+(?:work|steps?|phase|wave|targets?))?',
  'final\\s+verification\\s*(?:&|and)\\s*next)\\b',
  '\\b(?:n[äa]chste(?:r|s|n)?\\s+(?:schritt(?:e|en)?|phase|welle|runde|push|ziele?|aufgaben?|ma[ßs]nahmen?)',
  'offene(?:\\s+(?:punkte|aufgaben|schritte|ziele|fragen))?',
  'verbleibende(?:\\s+(?:punkte|aufgaben|schritte|arbeiten|ziele))?',
  'noch\\s+(?:offen|zu\\s+tun|ausstehend)',
  'ausstehende(?:\\s+(?:punkte|aufgaben|schritte|arbeiten))?',
  'weiteres\\s+vorgehen)\\b',
].join('|'), 'i');

const EMPTY_OR_DONE_BODY_RE = /^(?:[-*•]\s*)?(?:none|nothing(?:\s+(?:left|open|remaining))?|n\/a|all\s+done|completed|no\s+(?:remaining|open|pending)\s+(?:items?|work|tasks?|steps?)|keine?|nichts(?:\s+mehr)?\s+offen|alles\s+erledigt|vollst[äa]ndig\s+abgeschlossen)(?:\s*[—–\-:,]\s*(?:all\s+done|everything(?:\s+is)?\s+(?:done|complete|completed|verified)|nothing\s+(?:left|remaining)|alles\s+(?:erledigt|fertig|abgeschlossen)|nichts\s+(?:mehr\s+)?offen|vollst[äa]ndig\s+abgeschlossen))?[\s.!—–-]*$/i;
const OPTIONAL_BODY_LEAD_RE = /^(?:if\s+you(?:'d|\s+would)?\s+like|let\s+me\s+know\s+if|feel\s+free\s+to\s+ask|optionally,|falls\s+du\s+m[öo]chtest|gib\s+(?:mir\s+)?bescheid)/i;
const HISTORICAL_TARGET_LINE_RE = /(?:✅|✓|☑|\b(?:done|reached|achieved|met|passed|goal\s+was|target\s+was|original\s+target|original\s+goal|final\s+result|before:|was:|from:|erledigt|erreicht)\b)/i;
const METRIC_TARGET_RE = /(\d+(?:\.\d+)?)\s*(x|%|ms|s|kb|mb|gb|tok|tokens|pts|fps)?\s*(?:->|→|=>)\s*(?:target\s+|ziel\s+)?(<=|>=|<|>|≤|≥)\s*(\d+(?:\.\d+)?)\s*(x|%|ms|s|kb|mb|gb|tok|tokens|pts|fps)?/gi;
const METRIC_FROM_TO_RE = /\b(?:from|von)\s+(\d+(?:\.\d+)?)\s*(x|%|ms|s|kb|mb|gb|tok|tokens|pts|fps)?\s+(?:(?:down|up|weiter|runter|hoch)\s+)?(?:to|auf)\s+(?:target\s+|ziel\s+)?(<=|>=|<|>|≤|≥)\s*(\d+(?:\.\d+)?)\s*(x|%|ms|s|kb|mb|gb|tok|tokens|pts|fps)?/gi;

const FORWARD_PHRASE_RES = [
  /\bnext\s+targets?\s*[:(\-–—]/i,
  /\bremaining\s+(?:work|items?|tasks?|targets?|steps?)\s*[:(\-–—]\s*(?!none\b|nothing\b|n\/a\b|0\b|zero\b)\S/i,
  /\b(?:still\s+need(?:s)?\s+to|still\s+to\s+do|not\s+(?:yet\s+)?(?:done|finished|complete|verified)|proceeding\s+to\s+(?:the\s+)?next|moving\s+on\s+to\s+(?:the\s+)?next|up\s+next\s*:|next\s+up\s*:|will\s+(?:now\s+)?(?:proceed|continue)\s+(?:with|to))\b/i,
  /\b(?:ready\s+(?:for|to\s+(?:start|launch|run|begin|proceed\s+(?:with|to)))|bereit\s+(?:f[üu]r|zum\s+start\s+von))\s+\*{0,2}(?:wave|phase|step|stage|part|sprint|round|pass|iteration|milestone|welle|schritt|stufe|teil|runde|durchgang)\s+\d+\b/i,
  /\b(?:close|finish|complete)\s+the\s+(?:final|remaining|last)\s+\d+(?:\.\d+)?%/i,
  /\b(?:noch\s+(?:zu\s+(?:tun|erledigen|pr[üu]fen|verifizieren|optimieren)|offen\s*[:\-–—]\s*(?!keine?\b|nichts\b)\S)|als\s+n[äa]chstes\s*[:\-–—]|noch\s+nicht\s+(?:fertig|abgeschlossen|verifiziert))\b/i,
];

function isMetricUnreached(cur, op, tgt) {
  if (!Number.isFinite(cur) || !Number.isFinite(tgt)) return false;
  if (op === '<') return !(cur < tgt);
  if (op === '<=' || op === '≤') return !(cur <= tgt);
  if (op === '>') return !(cur > tgt);
  if (op === '>=' || op === '≥') return !(cur >= tgt);
  return false;
}

export function detectIncompleteSignals(rawText, {
  checklistState = [],
  checklistStepIndex = null,
  lastHumanPromptStepIndex = null,
} = {}) {
  const openChecklistItems = (Array.isArray(checklistState) ? checklistState : [])
    .filter((st) => st && OPEN_STEP_STATUSES.has(String(st.status || '').toLowerCase()));
  const checklistPossiblyStale = checklistStepIndex !== null && lastHumanPromptStepIndex !== null && lastHumanPromptStepIndex > checklistStepIndex;

  const cleaned = stripCodeForSignalScan(rawText).replace(/\r\n/g, '\n');
  const len = cleaned.length;
  let closingStart = Math.max(0, len - 1800);
  if (closingStart > 0) {
    const prevHeading = cleaned.lastIndexOf('\n#', closingStart);
    if (prevHeading !== -1 && closingStart - prevHeading <= 200) closingStart = prevHeading + 1;
  }
  const closingText = cleaned.slice(closingStart).trim();
  const hasExplicitCompletion = WHOLE_TASK_DONE_RE.test(closingText);

  // Split into sections by Markdown or standalone bold headings
  const headingRe = /^(?:#{1,6}\s+(.+)|\*\*([^*\n]{2,80})\*\*:?)\s*$/gm;
  const sections = [];
  let m;
  while ((m = headingRe.exec(cleaned)) !== null) {
    sections.push({
      title: (m[1] || m[2] || '').trim(),
      start: m.index,
      bodyStart: m.index + m[0].length,
    });
  }
  for (let i = 0; i < sections.length; i += 1) {
    const end = i + 1 < sections.length ? sections[i + 1].start : len;
    sections[i].end = end;
    sections[i].body = cleaned.slice(sections[i].bodyStart, end).trim();
  }

  const signals = [];
  const optionalRanges = sections
    .filter((sec) => OPTIONAL_HEADING_RE.test(sec.title))
    .map((sec) => [sec.start, sec.end]);
  const inOptionalRange = (pos) => optionalRanges.some(([a, b]) => pos >= a && pos <= b);

  // 1. Forward-work heading in closing window / last 2 sections
  const recentSections = sections.filter((sec, idx) => idx >= sections.length - 2 || sec.start >= closingStart);
  for (const sec of recentSections) {
    if (OPTIONAL_HEADING_RE.test(sec.title)) continue;
    if (!FORWARD_HEADING_RE.test(sec.title)) continue;
    const body = sec.body;
    if (!body || EMPTY_OR_DONE_BODY_RE.test(body)) continue;
    const firstLine = body.split('\n').find((l) => l.trim()) || '';
    const hasBoxOrMetric = /^\s*[-*]\s+\[\s\]\s+/m.test(body)
      || METRIC_TARGET_RE.test(sec.title + '\n' + body)
      || METRIC_FROM_TO_RE.test(sec.title + '\n' + body);
    METRIC_TARGET_RE.lastIndex = 0;
    METRIC_FROM_TO_RE.lastIndex = 0;
    if (OPTIONAL_BODY_LEAD_RE.test(firstLine.trim()) && !hasBoxOrMetric) continue;
    signals.push({ kind: 'forward_heading', detail: clip(sec.title, 100) });
  }

  // 2. Unreached numeric target inequalities in closing text (ignoring code, optional headings, historical/done lines)
  const metricZoneStart = Math.max(0, len - 1600);
  const metricZone = cleaned.slice(metricZoneStart);
  const metricLines = metricZone.split('\n');
  let offset = metricZoneStart;
  const metricHits = [];
  for (const ln of metricLines) {
    const lineStart = offset;
    offset += ln.length + 1;
    if (inOptionalRange(lineStart)) continue;
    if (HISTORICAL_TARGET_LINE_RE.test(ln)) continue;
    for (const metricRe of [METRIC_TARGET_RE, METRIC_FROM_TO_RE]) {
      metricRe.lastIndex = 0;
      let mm;
      while ((mm = metricRe.exec(ln)) !== null) {
        const cur = Number(mm[1]);
        const u1 = String(mm[2] || '').toLowerCase();
        const op = mm[3];
        const tgt = Number(mm[4]);
        const u2 = String(mm[5] || '').toLowerCase();
        if (u1 && u2 && u1 !== u2) continue;
        if (isMetricUnreached(cur, op, tgt)) {
          metricHits.push(clip(mm[0], 60));
        }
      }
    }
  }

  // 3. Unchecked markdown checkboxes in closing text (outside optional ranges)
  const boxRe = /^\s*[-*]\s+\[\s\]\s+(.+)$/gm;
  let bm;
  while ((bm = boxRe.exec(closingText)) !== null) {
    if (inOptionalRange(closingStart + bm.index)) continue;
    signals.push({ kind: 'unchecked_checkbox', detail: clip(bm[1], 100) });
    if (signals.filter((x) => x.kind === 'unchecked_checkbox').length >= 3) break;
  }

  // 4. Forward-work phrases in last ~800 chars (excluding past-tense and optional ranges)
  const tail800Start = Math.max(0, len - 800);
  const tail800 = cleaned.slice(tail800Start);
  const tailLines = tail800.split('\n');
  let tOff = tail800Start;
  for (const ln of tailLines) {
    const ls = tOff;
    tOff += ln.length + 1;
    if (inOptionalRange(ls)) continue;
    if (/\b(?:was|were|had)\s+not\s+yet\b/i.test(ln)) continue;
    if (OPTIONAL_BODY_LEAD_RE.test(ln.trim())) continue;
    for (const re of FORWARD_PHRASE_RES) {
      const fm = ln.match(re);
      if (fm) {
        signals.push({ kind: 'forward_phrase', detail: clip(ln.trim(), 110) });
        break;
      }
    }
    if (signals.filter((x) => x.kind === 'forward_phrase').length >= 2) break;
  }

  // Add metric hits (if hasExplicitCompletion is true and no other text signal fired, skip lone historical echo)
  const hasOtherTextSignal = signals.length > 0;
  if (metricHits.length && (!hasExplicitCompletion || hasOtherTextSignal)) {
    for (const h of metricHits.slice(0, 3)) {
      signals.push({ kind: 'unreached_target', detail: h });
    }
  }

  // 5. Open update_steps checklist items (hard signal only when not stale and no explicit whole-task completion)
  const checklistStrong = openChecklistItems.length > 0 && !checklistPossiblyStale && !hasExplicitCompletion;
  if (checklistStrong) {
    signals.push({
      kind: 'open_checklist',
      detail: openChecklistItems.slice(0, 3).map((x) => x.title).join('; '),
    });
  }

  const strong = signals.length > 0;
  return {
    isIncomplete: strong,
    strong,
    hasExplicitCompletion,
    signals,
    openChecklistItems,
  };
}

export function resolveLastPlannerText(id, digest, { maxChars = 64 * 1024, maxBytes = 1024 * 1024 } = {}) {
  const fallback = digest?.lastFullText || digest?.lastText || '';
  if (!digest?.lastTextTruncated) return fallback;
  const fullP = fullTranscriptPath(id);
  try {
    if (!fs.existsSync(fullP) || !fs.statSync(fullP).size) return fallback;
  } catch {
    return fallback;
  }
  const tail = readTranscriptTail(id, 40, { preferFull: true, maxBytes });
  if (!tail.found || !tail.steps.length) return fallback;
  const targetIdx = digest.lastModelStepIndex;
  let match = null;
  for (let i = tail.steps.length - 1; i >= 0; i -= 1) {
    const s = tail.steps[i];
    if (s?.source === 'MODEL' && s?.type === 'PLANNER_RESPONSE' && typeof s.content === 'string' && s.content.trim()) {
      if (targetIdx !== null && targetIdx !== undefined) {
        if (s.step_index === targetIdx) { match = s; break; }
      } else {
        match = s;
        break;
      }
    }
  }
  if (!match) return fallback;
  return clipHeadTail(match.content, maxChars);
}

export function readOriginalGoal(id, { maxChars = 500, stripEnvelope = true } = {}) {
  const p = transcriptPath(id);
  let fd = null;
  try {
    const st = fs.statSync(p);
    if (!st.size) return '';
    const bytesToRead = Math.min(32768, st.size);
    const buf = Buffer.allocUnsafe(bytesToRead);
    fd = fs.openSync(p, 'r');
    const bytesRead = fs.readSync(fd, buf, 0, bytesToRead, 0);
    const lines = buf.toString('utf8', 0, bytesRead).split(/\r?\n/);
    if (bytesRead < st.size && lines.length > 1) lines.pop();
    for (const ln of lines) {
      if (!ln.trim()) continue;
      let step;
      try { step = JSON.parse(ln); } catch { continue; }
      if (step?.source === 'USER_EXPLICIT' && typeof step.content === 'string' && step.content.trim()) {
        const raw = stripEnvelope ? stripUserRequestEnvelope(step.content) : step.content;
        return clip(raw, maxChars);
      }
    }
    return '';
  } catch {
    return '';
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

const digestCache = new Map();

function emptyDigest() {
  return {
    found: false, lastText: '', lastFullText: '', lastTextTruncated: false, lastModelStepIndex: null,
    lastStatus: '', verdict: 'unknown', lines: [], priorLines: [],
    activeBgTasks: [], hasActiveTimer: false, hasActiveBgWork: false,
    checklistState: [], openChecklistItems: [], checklistStepIndex: null, checklistPossiblyStale: false,
    lastHumanPrompt: '', lastHumanPromptStepIndex: null,
    incomplete: { isIncomplete: false, strong: false, hasExplicitCompletion: false, signals: [], openChecklistItems: [] },
  };
}

// Compact digest of what the AG agent did last + a deterministic "finished or interrupted" guess.
export function digestTranscript(id) {
  const p = transcriptPath(id);
  let stat;
  try {
    stat = fs.statSync(p);
  } catch {
    digestCache.delete(id);
    return emptyDigest();
  }
  const cached = digestCache.get(id);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached.digest;
  }

  const t = readTranscriptTail(id, 160, { maxBytes: 320 * 1024 });
  if (!t.found || !t.steps.length) {
    const empty = emptyDigest();
    digestCache.set(id, { mtimeMs: stat.mtimeMs, size: stat.size, digest: empty });
    return empty;
  }
  const allSteps = t.steps;
  const steps = allSteps.slice(-60);
  const last = steps[steps.length - 1];
  const lastModelText = [...steps].reverse().find((s) => s.source === 'MODEL' && s.type === 'PLANNER_RESPONSE' && s.content);
  const lines = steps.slice(-6).map((s) => {
    const who = s.source === 'USER_EXPLICIT' ? 'USER' : s.source === 'MODEL' ? 'AGENT' : 'SYSTEM';
    const tc = Array.isArray(s.tool_calls) && s.tool_calls.length ? ` [Tools: ${s.tool_calls.map((x) => x.name).join(', ')}]` : '';
    return `${who}/${s.type}/${s.status}${tc}: ${clip(s.content || s.error || '', 400)}`;
  });
  const priorLines = steps.slice(-6)
    .filter((s) => s !== lastModelText && (lastModelText?.step_index === undefined || s.step_index !== lastModelText.step_index))
    .slice(-5)
    .map((s) => {
      const who = s.source === 'USER_EXPLICIT' ? 'USER' : s.source === 'MODEL' ? 'AGENT' : 'SYSTEM';
      const tc = Array.isArray(s.tool_calls) && s.tool_calls.length ? ` [Tools: ${s.tool_calls.map((x) => x.name).join(', ')}]` : '';
      return `${who}/${s.type}/${s.status}${tc}: ${clip(s.content || s.error || '', 220)}`;
    });

  // Extract latest update_steps checklist & latest human prompt across 160-step window
  let checklistState = [];
  let checklistStepIndex = null;
  let lastHumanPrompt = '';
  let lastHumanPromptStepIndex = null;
  for (const s of allSteps) {
    if (s?.source === 'USER_EXPLICIT' && typeof s.content === 'string' && s.content.trim()) {
      if (!isAutoSupervisorMessage(s.content)) {
        const cleaned = stripUserRequestEnvelope(s.content);
        if (cleaned && !/^\/compact\b/i.test(cleaned)) {
          lastHumanPrompt = clip(cleaned, 350);
          lastHumanPromptStepIndex = s.step_index ?? null;
        }
      }
    }
    if (Array.isArray(s?.tool_calls)) {
      for (const tc of s.tool_calls) {
        if (tc?.name === 'update_steps') {
          let args = tc.arguments;
          if (typeof args === 'string') {
            try { args = JSON.parse(args); } catch { args = null; }
          }
          if (Array.isArray(args?.steps)) {
            checklistState = args.steps
              .filter((st) => st && typeof st.title === 'string')
              .map((st) => ({ title: clip(st.title, 120), status: String(st.status || 'pending').toLowerCase() }));
            checklistStepIndex = s.step_index ?? null;
          }
        }
      }
    }
  }

  let verdict = 'interrupted';
  const lastHasTools = Array.isArray(last.tool_calls) && last.tool_calls.length > 0;
  if (last.source === 'MODEL' && last.type === 'PLANNER_RESPONSE' && !lastHasTools && last.content && last.status === 'DONE') {
    verdict = 'finished';
  }
  if (verdict === 'finished' && /\?[\s\*_`"')\]]*$/.test(String(last.content || '').trim())) verdict = 'question';
  if (last.status === 'ERROR' || last.status === 'CANCELED' || last.type === 'ERROR_MESSAGE') verdict = 'interrupted';
  const bg = detectActiveBackgroundTasks(steps);
  if (bg.hasActiveBgWork && verdict !== 'interrupted') verdict = 'waiting';

  const rawLastStep = lastModelText || last;
  const rawLastContent = String(rawLastStep?.content || '');
  const incomplete = detectIncompleteSignals(rawLastContent, {
    checklistState,
    checklistStepIndex,
    lastHumanPromptStepIndex,
  });
  const checklistPossiblyStale = checklistStepIndex !== null && lastHumanPromptStepIndex !== null && lastHumanPromptStepIndex > checklistStepIndex;

  const digest = {
    found: true,
    lastText: clip(rawLastContent, 600),
    lastFullText: clipHeadTail(rawLastContent, 4000, { headChars: 1200, tailChars: 2750 }),
    lastTextTruncated: isTruncatedStep(rawLastStep),
    lastModelStepIndex: lastModelText?.step_index ?? null,
    lastStatus: `${last.source}/${last.type}/${last.status}`,
    lastStepAt: last.created_at || null,
    verdict,
    lines,
    priorLines,
    activeBgTasks: bg.tasks,
    hasActiveTimer: bg.hasActiveTimer,
    hasActiveBgWork: bg.hasActiveBgWork,
    checklistState,
    openChecklistItems: incomplete.openChecklistItems,
    checklistStepIndex,
    checklistPossiblyStale,
    lastHumanPrompt,
    lastHumanPromptStepIndex,
    incomplete,
  };
  digestCache.set(id, { mtimeMs: stat.mtimeMs, size: stat.size, digest });
  return digest;
}

export function modelContextLimit(model, tokens = 0) {
  const m = String(model || '').toLowerCase();
  if (m.includes('claude-opus-5') || m.includes('claude-sonnet-5')) return 1000000;
  if (m.includes('claude-')) return tokens > 250000 ? 1000000 : 250000;
  return 1048576;
}

export function modelCompactionLimit(model, tokens = 0) {
  const m = String(model || '').toLowerCase();
  if (m.includes('claude-')) return tokens > 250000 ? 512000 : 160000;
  if (m.includes('flash-lite') || m.includes('flash_lite') || m.includes('gemini-2.0')) return 256000;
  return 512000;
}

function formatUsage(raw, limitMode = 'compaction') {
  const mode = limitMode === 'native' ? 'native' : 'compaction';
  const nativeLimit = raw.nativeLimit || 1048576;
  const compactionLimit = raw.compactionLimit || 512000;
  const limit = mode === 'native' ? nativeLimit : compactionLimit;
  const pct = limit > 0 ? Math.round((raw.tokens / limit) * 1000) / 10 : 0;
  const compactionPct = compactionLimit > 0 ? Math.round((raw.tokens / compactionLimit) * 1000) / 10 : 0;
  const nativePct = nativeLimit > 0 ? Math.round((raw.tokens / nativeLimit) * 1000) / 10 : 0;
  return { ...raw, limitMode: mode, limit, pct, compactionPct, nativePct };
}

const ctxCache = new Map();
const wsTextCache = new Map();

export function normalizeFsPath(raw) {
  let s = String(raw || '').trim();
  if (!s) return '';
  if (/^file:\/\//i.test(s)) {
    s = s.replace(/^file:\/\/\/?/i, '');
    try { s = decodeURIComponent(s); } catch {}
  }
  s = s.replace(/\\\\/g, '/').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  if (/^\/[a-z]:\//.test(s)) s = s.slice(1);
  return s;
}

const EMPTY_WS_SCORE = { matchedIndices: [], matchedCount: 0, primaryHits: 0, totalHits: 0, score: 0 };

function countBoundedOccurrences(text, needle, cap = 50) {
  if (!needle || needle.length < 4) return 0;
  let count = 0;
  let idx = 0;
  while (count < cap) {
    const found = text.indexOf(needle, idx);
    if (found === -1) break;
    count += 1;
    idx = found + needle.length;
  }
  return count;
}

export function scoreTaskWorkspaces(id, normWorkspaces) {
  if (!id || !Array.isArray(normWorkspaces) || !normWorkspaces.length) return { ...EMPTY_WS_SCORE };
  const p = transcriptPath(id);
  let stat;
  try {
    stat = fs.statSync(p);
  } catch {
    wsTextCache.delete(id);
    return { ...EMPTY_WS_SCORE };
  }
  let combined = '';
  const cached = wsTextCache.get(id);
  if (cached && cached.mtimeMs === stat.mtimeMs) {
    combined = cached.text;
  } else {
    const fd = fs.openSync(p, 'r');
    try {
      const headLen = Math.min(stat.size, 32 * 1024);
      const tailLen = stat.size > headLen ? Math.min(stat.size - headLen, 32 * 1024) : 0;
      const headBuf = Buffer.alloc(headLen);
      fs.readSync(fd, headBuf, 0, headLen, 0);
      let rawText = headBuf.toString('utf8');
      if (tailLen > 0) {
        const tailBuf = Buffer.alloc(tailLen);
        fs.readSync(fd, tailBuf, 0, tailLen, stat.size - tailLen);
        rawText += '\n' + tailBuf.toString('utf8');
      }
      combined = rawText.replace(/\\\\/g, '/').replace(/\\/g, '/').toLowerCase();
      wsTextCache.set(id, { mtimeMs: stat.mtimeMs, text: combined });
    } finally {
      fs.closeSync(fd);
    }
  }
  const matchedIndices = [];
  let primaryHits = 0;
  let totalHits = 0;
  for (let i = 0; i < normWorkspaces.length; i += 1) {
    const ws = normWorkspaces[i];
    const hits = countBoundedOccurrences(combined, ws, 50);
    if (hits > 0) {
      matchedIndices.push(i);
      totalHits += hits;
      if (i === 0) primaryHits = hits;
    }
  }
  if (!matchedIndices.length) return { ...EMPTY_WS_SCORE };
  const matchedCount = matchedIndices.length;
  const score = (primaryHits > 0 ? 1000 : 0) + matchedCount * 300 + primaryHits * 10 + totalHits;
  return { matchedIndices, matchedCount, primaryHits, totalHits, score };
}

export function taskMentionsWorkspace(id, normWorkspaces) {
  return scoreTaskWorkspaces(id, normWorkspaces).score > 0;
}

export function readContextUsage(id, opts = {}) {
  const limitMode = opts?.limitMode === 'native' ? 'native' : 'compaction';
  const p = transcriptPath(id);
  let stat;
  try {
    stat = fs.statSync(p);
  } catch {
    ctxCache.delete(id);
    return null;
  }
  const cached = ctxCache.get(id);
  if (cached && cached.mtimeMs === stat.mtimeMs) return formatUsage(cached.raw, limitMode);

  const t = readTranscriptTail(id, 30);
  if (!t.found || !t.steps.length) {
    const empty = { tokens: 0, nativeLimit: 1048576, compactionLimit: 512000, model: '', stepIndex: null, lastCheckpointStepIndex: null, compactedAfterLastPlanner: false, mtimeMs: stat.mtimeMs };
    ctxCache.set(id, { mtimeMs: stat.mtimeMs, raw: empty });
    return formatUsage(empty, limitMode);
  }

  let last = null;
  let lastCheckpointStepIndex = null;
  for (let i = t.steps.length - 1; i >= 0; i -= 1) {
    const s = t.steps[i];
    if (s.type === 'CHECKPOINT' && lastCheckpointStepIndex === null) {
      const ci = Number(s.step_index);
      if (Number.isFinite(ci)) lastCheckpointStepIndex = ci;
    }
    if (!last && s.type === 'PLANNER_RESPONSE') {
      const tok = (Number(s.input_tokens) || 0) + (Number(s.cache_read_tokens) || 0) + (Number(s.output_tokens) || 0);
      if (tok > 0) {
        last = s;
      }
    }
    if (last && lastCheckpointStepIndex !== null) break;
  }
  if (!last) {
    const empty = { tokens: 0, nativeLimit: 1048576, compactionLimit: 512000, model: '', stepIndex: null, lastCheckpointStepIndex, compactedAfterLastPlanner: false, mtimeMs: stat.mtimeMs };
    ctxCache.set(id, { mtimeMs: stat.mtimeMs, raw: empty });
    return formatUsage(empty, limitMode);
  }

  const tokens = (Number(last.input_tokens) || 0) + (Number(last.cache_read_tokens) || 0) + (Number(last.output_tokens) || 0);
  const nativeLimit = modelContextLimit(last.model, tokens);
  const compactionLimit = modelCompactionLimit(last.model, tokens);
  const lastStepIdx = Number(last.step_index);
  const compactedAfterLastPlanner = Number.isFinite(lastStepIdx) && lastCheckpointStepIndex !== null
    ? lastCheckpointStepIndex > lastStepIdx
    : false;

  const raw = {
    tokens,
    nativeLimit,
    compactionLimit,
    model: last.model || '',
    stepIndex: last.step_index ?? null,
    lastCheckpointStepIndex,
    compactedAfterLastPlanner,
    mtimeMs: stat.mtimeMs,
  };
  ctxCache.set(id, { mtimeMs: stat.mtimeMs, raw });
  return formatUsage(raw, limitMode);
}

function stripUserRequestEnvelope(raw) {
  const s = String(raw || '');
  const m = s.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
  const body = (m
    ? m[1]
    : s
        .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, '')
        .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '')
        .replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/gi, '')
        .replace(/<CONTEXT_SUMMARY>[\s\S]*?<\/CONTEXT_SUMMARY>/gi, '')
  ).trim();
  return body
    .replace(/\n*\((?:Automatische Nachricht von AntiDottie|Automatic message from AntiDottie)[^)]*\)\s*$/i, '')
    .trim();
}

// Fresh, uncached inspection of the transcript tail to check whether the user already
// posted a message that the agent has not yet finished answering.
export function inspectUserReplyState(id, { maxSteps = 50 } = {}) {
  const empty = {
    found: false,
    humanPromptCount: 0,
    lastHumanStepKey: '',
    lastHumanStepIndex: null,
    lastHumanAt: null,
    lastHumanExcerpt: '',
    lastStepKey: '',
    hasAnyModelStepAfterHuman: false,
    hasCompletedModelReplyAfterHuman: false,
    hasUnansweredHumanPost: false,
    endedWithErrorAfterHuman: false,
    hasActiveBgWork: false,
  };
  const tail = readTranscriptTail(id, maxSteps, { maxBytes: 256 * 1024 });
  if (!tail.found || !tail.steps.length) return empty;
  const steps = tail.steps;
  let humanPromptCount = 0;
  let lastHumanArrayPos = -1;
  let lastHumanStepIndex = null;
  let lastHumanAt = null;
  let lastHumanExcerpt = '';
  let lastHumanStepKey = '';

  for (let idx = 0; idx < steps.length; idx += 1) {
    const s = steps[idx];
    if (s?.source !== 'USER_EXPLICIT' || typeof s?.content !== 'string' || !s.content.trim()) continue;
    if (isAutoSupervisorMessage(s.content)) continue;
    const cleaned = stripUserRequestEnvelope(s.content);
    if (!cleaned || /^\/compact\b/i.test(cleaned)) continue;
    humanPromptCount += 1;
    lastHumanArrayPos = idx;
    lastHumanStepIndex = s.step_index ?? idx;
    lastHumanAt = s.created_at || null;
    lastHumanExcerpt = clip(cleaned, 140);
    lastHumanStepKey = `${s.step_index ?? idx}:${s.created_at || ''}:${clip(cleaned, 48)}`;
  }

  const last = steps[steps.length - 1];
  const lastStepKey = `${last?.step_index ?? (steps.length - 1)}:${last?.source || ''}:${last?.type || ''}:${last?.status || ''}`;
  const bg = detectActiveBackgroundTasks(steps);

  if (lastHumanArrayPos < 0) {
    return {
      ...empty,
      found: true,
      lastStepKey,
      hasActiveBgWork: Boolean(bg.hasActiveBgWork),
    };
  }

  const after = steps.slice(lastHumanArrayPos + 1);
  const hasAnyModelStepAfterHuman = after.some((s) => s?.source === 'MODEL');
  const hasCompletedModelReplyAfterHuman = after.some(
    (s) => (
      s?.source === 'MODEL'
      && s?.type === 'PLANNER_RESPONSE'
      && s?.status === 'DONE'
      && String(s?.content || '').trim().length > 0
    ) || (s?.source === 'SYSTEM' && s?.type === 'CHECKPOINT')
  );
  const hasRunningStepAfterHuman = after.some((s) => s?.status === 'RUNNING');
  const endedWithErrorAfterHuman = after.length > 0 && (() => {
    const tailStep = after[after.length - 1];
    return tailStep?.status === 'ERROR' || tailStep?.status === 'CANCELED' || tailStep?.type === 'ERROR_MESSAGE';
  })();
  const hasUnansweredHumanPost = !hasCompletedModelReplyAfterHuman
    && !(hasAnyModelStepAfterHuman && endedWithErrorAfterHuman && !hasRunningStepAfterHuman && !bg.hasActiveBgWork);

  return {
    found: true,
    humanPromptCount,
    lastHumanStepKey,
    lastHumanStepIndex,
    lastHumanAt,
    lastHumanExcerpt,
    lastStepKey,
    hasAnyModelStepAfterHuman,
    hasCompletedModelReplyAfterHuman,
    hasUnansweredHumanPost,
    endedWithErrorAfterHuman,
    hasActiveBgWork: Boolean(bg.hasActiveBgWork),
  };
}

export function listConversationArtifacts(id) {
  const dir = path.join(brainDir(), String(id || ''));
  const out = [];
  try {
    if (!fs.existsSync(dir)) return out;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      if (!/\.(md|txt|json|html)$/i.test(entry.name)) continue;
      if (/\.metadata\.json$/i.test(entry.name)) continue;
      const full = path.join(dir, entry.name);
      try {
        const st = fs.statSync(full);
        out.push({
          name: entry.name,
          uri: `file:///${full.replace(/\\/g, '/')}`,
          size: st.size,
          mtimeMs: st.mtimeMs,
        });
      } catch { /* ignore */ }
    }
    out.sort((a, b) => b.mtimeMs - a.mtimeMs);
  } catch { /* ignore */ }
  return out.slice(0, 12);
}

const activeWorkCache = new Map();
const ACTIVE_WORK_CACHE_TTL_MS = 3000;
const RUNNING_STEP_FRESH_MS = 25 * 60 * 1000;
const MIDTURN_FRESH_MS = 15 * 60 * 1000;
const SPAWN_GRACE_MS = 3 * 60 * 1000;
const RESTART_NOTICE_RE = /All your subagents and background tasks have been stopped/i;

function isSwarmWaitSleep(steps) {
  if (!Array.isArray(steps) || !steps.length) return false;
  const last = steps[steps.length - 1];
  const prev = steps.length >= 2 ? steps[steps.length - 2] : null;
  if (last?.type === 'GENERIC' && /Waiting for a message that calls on you by name/i.test(String(last.content || ''))) {
    return true;
  }
  if (
    prev?.source === 'MODEL'
    && Array.isArray(prev.tool_calls)
    && prev.tool_calls.some((t) => t?.name === 'swarm_wait')
    && last?.type === 'GENERIC'
    && last?.status === 'DONE'
  ) {
    return true;
  }
  return false;
}

function sliceAfterRestartNotice(steps) {
  if (!Array.isArray(steps) || !steps.length) return [];
  let restartIdx = -1;
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const s = steps[i];
    if (s?.source === 'SYSTEM' && s?.type === 'SYSTEM_MESSAGE' && RESTART_NOTICE_RE.test(String(s.content || ''))) {
      restartIdx = i;
      break;
    }
  }
  return restartIdx >= 0 ? steps.slice(restartIdx + 1) : steps;
}

function inspectChildActivity(childId, { spawnMtimeMs = 0, nowMs = Date.now() } = {}) {
  const cid = String(childId || '').trim();
  if (!cid) return { active: false, reason: 'missing_id' };
  const tail = readTranscriptTail(cid, 16, { maxBytes: 128 * 1024 });
  if (!tail.found || !tail.steps.length) {
    const freshSpawn = spawnMtimeMs > 0 && (nowMs - spawnMtimeMs) < SPAWN_GRACE_MS;
    return { active: freshSpawn, reason: freshSpawn ? 'spawning' : 'no_transcript' };
  }
  const ageMs = Math.max(0, nowMs - (tail.mtimeMs || 0));
  const postSteps = sliceAfterRestartNotice(tail.steps);
  if (!postSteps.length) return { active: false, reason: 'restarted' };
  if (isSwarmWaitSleep(postSteps)) return { active: false, reason: 'swarm_wait' };

  const last = postSteps[postSteps.length - 1];
  if (last?.status === 'RUNNING' && ageMs < RUNNING_STEP_FRESH_MS) {
    return { active: true, reason: 'step_running' };
  }

  const bg = detectActiveBackgroundTasks(postSteps, { nowMs });
  if (bg.hasActiveBgWork && (bg.hasActiveTimer || ageMs < 60 * 60 * 1000)) {
    return { active: true, reason: bg.hasActiveTimer ? 'child_timer' : 'child_bg' };
  }

  const isFinalIdleReply = last?.source === 'MODEL'
    && last?.type === 'PLANNER_RESPONSE'
    && last?.status === 'DONE'
    && !(Array.isArray(last.tool_calls) && last.tool_calls.length > 0);
  const isErr = last?.status === 'ERROR' || last?.status === 'CANCELED' || last?.type === 'ERROR_MESSAGE';
  if (!isFinalIdleReply && !isErr && ageMs < MIDTURN_FRESH_MS) {
    return { active: true, reason: 'midturn' };
  }
  return { active: false, reason: 'idle' };
}

function finalizeActiveWorkResult({
  ownWorking = false,
  ownReason = '',
  hasActiveBgWork = false,
  hasActiveTimer = false,
  activeBgTasks = [],
  swarmWorkers = [],
  subagents = [],
  candidateChildren = [],
} = {}) {
  const active = Boolean(
    swarmWorkers.length > 0
    || subagents.length > 0
    || ownWorking
    || hasActiveBgWork
    || hasActiveTimer
  );
  const kind = swarmWorkers.length > 0
    ? 'swarm'
    : subagents.length > 0
      ? 'subagents'
      : ownWorking
        ? 'working'
        : hasActiveTimer
          ? 'timer'
          : hasActiveBgWork
            ? 'bg'
            : '';
  const count = swarmWorkers.length > 0
    ? swarmWorkers.length
    : subagents.length > 0
      ? subagents.length
      : activeBgTasks.length > 0
        ? activeBgTasks.length
        : (ownWorking ? 1 : 0);
  const labels = (
    swarmWorkers.length > 0
      ? swarmWorkers.map((w) => w.name || w.id)
      : subagents.length > 0
        ? subagents.map((s) => s.name || s.id)
        : activeBgTasks
  ).slice(0, 5);
  return {
    active,
    kind,
    ownWorking: Boolean(ownWorking),
    ownReason: ownReason || '',
    hasActiveBgWork: Boolean(hasActiveBgWork),
    hasActiveTimer: Boolean(hasActiveTimer),
    activeBgTasks: [...activeBgTasks],
    swarmWorkers,
    subagents,
    count,
    labels,
    candidateChildren: candidateChildren.slice(0, 12),
  };
}

export function inspectActiveWork(id, {
  nowMs = Date.now(),
  knownConversations = [],
  digest = null,
  useCache = true,
} = {}) {
  const cid = String(id || '').trim();
  if (!cid) return finalizeActiveWorkResult();

  if (useCache) {
    const cached = activeWorkCache.get(cid);
    if (cached && (nowMs - cached.at) < ACTIVE_WORK_CACHE_TTL_MS) {
      return cached.result;
    }
  }

  const knownById = new Map();
  for (const c of Array.isArray(knownConversations) ? knownConversations : []) {
    if (c?.id) knownById.set(String(c.id).toLowerCase(), c);
  }

  // Source 1: Parent transcript BG tasks / timers & own mid-turn activity
  let tail = null;
  let bg = null;
  if (digest && Array.isArray(digest.activeBgTasks)) {
    bg = {
      tasks: digest.activeBgTasks,
      hasActiveBgWork: Boolean(digest.hasActiveBgWork),
      hasActiveTimer: Boolean(digest.hasActiveTimer),
    };
  }
  tail = readTranscriptTail(cid, 24, { maxBytes: 128 * 1024 });
  if (!bg) {
    bg = detectActiveBackgroundTasks(tail.steps || [], { nowMs });
  }

  let ownWorking = false;
  let ownReason = '';
  if (tail.found && tail.steps.length) {
    const postSteps = sliceAfterRestartNotice(tail.steps);
    const ageMs = Math.max(0, nowMs - (tail.mtimeMs || 0));
    if (postSteps.length && !isSwarmWaitSleep(postSteps)) {
      const last = postSteps[postSteps.length - 1];
      if (last?.status === 'RUNNING' && ageMs < RUNNING_STEP_FRESH_MS) {
        ownWorking = true;
        ownReason = 'step_running';
      }
    }
  }

  const bDir = path.join(brainDir(), cid);
  const sgDir = path.join(bDir, '.system_generated');
  const swarmMemberIds = new Set();
  const swarmWorkers = [];
  const subagents = [];
  const candidateChildren = [];

  // Source 2: Native /swarm workers (.system_generated/swarm/members.json)
  const membersPath = path.join(sgDir, 'swarm', 'members.json');
  try {
    if (fs.existsSync(membersPath)) {
      const mStat = fs.statSync(membersPath);
      const mj = JSON.parse(fs.readFileSync(membersPath, 'utf8'));
      for (const [name, m] of Object.entries(mj?.members || {})) {
        const childCid = String(m?.conversation_id || '').trim();
        if (!childCid) continue;
        const childKey = childCid.toLowerCase();
        if (childKey === cid.toLowerCase()) continue;
        swarmMemberIds.add(childKey);
        if (m.killed || m.phase === 'KILLED' || m.desired_state === 'KILLED' || m.role === 'coordinator') continue;

        const known = knownById.get(childKey);
        if (known?.runState === 'running') {
          swarmWorkers.push({ id: childCid, name, reason: 'conv_running' });
          continue;
        }
        const childAct = inspectChildActivity(childCid, {
          spawnMtimeMs: m.wake_mode === 'working' ? mStat.mtimeMs : 0,
          nowMs,
        });
        if (childAct.active) {
          swarmWorkers.push({ id: childCid, name, reason: childAct.reason });
        } else if (m.wake_mode === 'working' && (nowMs - mStat.mtimeMs) < 30 * 60 * 1000) {
          candidateChildren.push({ id: childCid, name, kind: 'swarm' });
        }
      }
    }
  } catch { /* ignore unreadable/partial members.json */ }

  // Source 3: Child subagents (.system_generated/subagents/*.json + knownConversations parentId links)
  const seenSubIds = new Set();
  const subDir = path.join(sgDir, 'subagents');
  try {
    if (fs.existsSync(subDir)) {
      for (const fname of fs.readdirSync(subDir)) {
        if (!fname.endsWith('.json')) continue;
        const fp = path.join(subDir, fname);
        try {
          const st = fs.statSync(fp);
          const j = JSON.parse(fs.readFileSync(fp, 'utf8'));
          const subId = String(j?.conversationId || '').trim();
          if (!subId) continue;
          const subKey = subId.toLowerCase();
          if (subKey === cid.toLowerCase() || swarmMemberIds.has(subKey) || seenSubIds.has(subKey)) continue;
          seenSubIds.add(subKey);
          if (j.state === 'SUBAGENT_STATE_KILLED') continue;

          const label = String(j.subagentDescriptor?.role || j.subagentDescriptor?.typeName || subId.slice(0, 8)).trim();
          const known = knownById.get(subKey);
          if (known?.runState === 'running') {
            subagents.push({ id: subId, name: label, reason: 'conv_running' });
            continue;
          }
          const childAct = inspectChildActivity(subId, { spawnMtimeMs: st.mtimeMs, nowMs });
          if (childAct.active) {
            subagents.push({ id: subId, name: label, reason: childAct.reason });
          } else if ((nowMs - st.mtimeMs) < 30 * 60 * 1000) {
            candidateChildren.push({ id: subId, name: label, kind: 'subagent' });
          }
        } catch { /* ignore partial subagent file */ }
      }
    }
  } catch { /* ignore */ }

  for (const c of knownById.values()) {
    const cKey = String(c?.id || '').toLowerCase();
    if (!cKey || cKey === cid.toLowerCase() || swarmMemberIds.has(cKey) || seenSubIds.has(cKey)) continue;
    if (String(c.parentId || '').toLowerCase() === cid.toLowerCase() && c.runState === 'running') {
      seenSubIds.add(cKey);
      subagents.push({ id: c.id, name: clip(c.title || c.id.slice(0, 8), 40), reason: 'conv_running' });
    }
  }

  const result = finalizeActiveWorkResult({
    ownWorking,
    ownReason,
    hasActiveBgWork: bg.hasActiveBgWork,
    hasActiveTimer: bg.hasActiveTimer,
    activeBgTasks: bg.tasks,
    swarmWorkers,
    subagents,
    candidateChildren,
  });

  if (useCache) {
    activeWorkCache.set(cid, { at: nowMs, result });
  }
  return result;
}

export async function inspectActiveWorkAsync(id, {
  nowMs = Date.now(),
  knownConversations = [],
  digest = null,
} = {}) {
  const res = inspectActiveWork(id, { nowMs, knownConversations, digest, useCache: false });
  if (res.active || !res.candidateChildren.length || !bridgeAvailability().available) {
    return res;
  }
  const checks = await Promise.all(
    res.candidateChildren.map(async (ch) => {
      try {
        const conv = await getConversation(ch.id, 3000);
        return conv?.runState === 'running' ? ch : null;
      } catch {
        return null;
      }
    })
  );
  const swarmWorkers = [...res.swarmWorkers];
  const subagents = [...res.subagents];
  for (const hit of checks) {
    if (!hit) continue;
    if (hit.kind === 'swarm') swarmWorkers.push({ id: hit.id, name: hit.name, reason: 'conv_running_async' });
    else subagents.push({ id: hit.id, name: hit.name, reason: 'conv_running_async' });
  }
  if (swarmWorkers.length === res.swarmWorkers.length && subagents.length === res.subagents.length) {
    return res;
  }
  return finalizeActiveWorkResult({
    ownWorking: res.ownWorking,
    ownReason: res.ownReason,
    hasActiveBgWork: res.hasActiveBgWork,
    hasActiveTimer: res.hasActiveTimer,
    activeBgTasks: res.activeBgTasks,
    swarmWorkers,
    subagents,
    candidateChildren: [],
  });
}

// Detects whether a conversation owns live in-place bindings (active BG tasks/timers,
// active native /swarm session, or running child subagents) that require staying on the
// same conversationId rather than rolling over to a new conversation.
export function detectInPlaceBindings(id, knownConversations = []) {
  const cid = String(id || '').trim();
  if (!cid) {
    return { bound: false, reasons: [], hasActiveBgWork: false, hasActiveTimer: false, hasActiveNativeSwarm: false, activeChildIds: [] };
  }
  const tail = readTranscriptTail(cid, 80);
  const steps = tail.steps || [];
  const bg = detectActiveBackgroundTasks(steps);
  const aw = inspectActiveWork(cid, { knownConversations, useCache: false });
  const reasons = [];
  if (bg.hasActiveTimer) reasons.push('active_timer');
  else if (bg.hasActiveBgWork) reasons.push('active_bg_task');

  let hasActiveNativeSwarm = aw.swarmWorkers.length > 0;
  let lastSwarmActionStep = -1;
  let sawSwarmAllKilled = false;
  const referencedChildIds = new Set();
  const uuidGlobal = /\b([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/gi;

  for (const s of steps) {
    const idx = Number(s?.step_index ?? 0);
    const content = String(s?.content || '');
    const tcs = Array.isArray(s?.tool_calls) ? s.tool_calls : [];
    for (const tc of tcs) {
      const name = String(tc?.name || '');
      if (name === 'swarm' || name.startsWith('swarm_')) {
        lastSwarmActionStep = idx;
      }
      if (name === 'invoke_subagent' || name === 'swarm') {
        const argStr = typeof tc?.arguments === 'string' ? tc.arguments : JSON.stringify(tc?.arguments || {});
        let m;
        while ((m = uuidGlobal.exec(argStr)) !== null) {
          if (m[1].toLowerCase() !== cid.toLowerCase()) referencedChildIds.add(m[1].toLowerCase());
        }
      }
    }
    if (/sidecar:\/\/swarm\/swarm_board|\[swarm\]\s+swarm_wait|"role"\s*:\s*"Swarm Worker/i.test(content)) {
      lastSwarmActionStep = Math.max(lastSwarmActionStep, idx);
    }
    if (s?.type === 'CHECKPOINT' && /"role"\s*:\s*"Swarm Worker/i.test(content)) {
      lastSwarmActionStep = Math.max(lastSwarmActionStep, idx);
    }
    if (/conversationId"\s*:\s*"([0-9a-f-]{36})"/i.test(content)) {
      let m;
      const re = /conversationId"\s*:\s*"([0-9a-f-]{36})"/gi;
      while ((m = re.exec(content)) !== null) {
        if (m[1].toLowerCase() !== cid.toLowerCase()) referencedChildIds.add(m[1].toLowerCase());
      }
    }
  }

  if (hasActiveNativeSwarm || (lastSwarmActionStep >= 0 && !sawSwarmAllKilled)) {
    hasActiveNativeSwarm = true;
    reasons.push('active_native_swarm');
  }

  const activeChildIds = new Set(aw.subagents.map((s) => String(s.id || '').toLowerCase()).filter(Boolean));
  const byId = new Map();
  for (const c of Array.isArray(knownConversations) ? knownConversations : []) {
    if (!c?.id) continue;
    byId.set(String(c.id).toLowerCase(), c);
    if (String(c.parentId || '').toLowerCase() === cid.toLowerCase()) {
      referencedChildIds.add(String(c.id).toLowerCase());
    }
  }

  for (const childId of referencedChildIds) {
    if (activeChildIds.has(childId)) continue;
    const known = byId.get(childId);
    if (known?.runState === 'running') {
      activeChildIds.add(childId);
      continue;
    }
    const childTail = readTranscriptTail(childId, 12);
    if (childTail.found && childTail.steps.length) {
      const childBg = detectActiveBackgroundTasks(childTail.steps);
      const lastStep = childTail.steps[childTail.steps.length - 1];
      const ageMs = childTail.mtimeMs ? (Date.now() - childTail.mtimeMs) : Infinity;
      if (childBg.hasActiveBgWork || (lastStep?.status === 'RUNNING' && ageMs < 10 * 60 * 1000)) {
        activeChildIds.add(childId);
      }
    }
  }
  const activeChildList = [...activeChildIds];
  if (activeChildList.length) reasons.push('active_subagents');

  return {
    bound: reasons.length > 0,
    reasons,
    hasActiveBgWork: bg.hasActiveBgWork,
    hasActiveTimer: bg.hasActiveTimer,
    hasActiveNativeSwarm,
    activeChildIds: activeChildList,
  };
}

export function isPlausibleFsPath(raw) {
  const clean = String(raw || '').trim().replace(/\\/g, '/');
  if (!clean || clean.length < 3 || clean.length > 360) return false;
  if (clean.includes('.system_generated')) return false;
  // Reject JS/shell template interpolations, regex fragments, and code snippets
  if (/\$\{|\$\(|\{\{|\}\}|`|"|'|<|>|\||\*|\?|;|,|[\r\n\t]/.test(clean)) return false;
  if (/\.replace\(|=>|\/\/g\b/.test(clean)) return false;
  // Require an absolute Windows drive path (C:/...) or POSIX root path (/foo...)
  return /^[a-zA-Z]:\/[^/]/.test(clean) || /^\/[a-zA-Z0-9._-]/.test(clean);
}

// Extracts a rich, deterministic trajectory snapshot for Smart Checkpoint Rollover.
export function extractContinuationSnapshot(id) {
  const cid = String(id || '').trim();
  const p = transcriptPath(cid);
  const scratchDir = path.join(brainDir(), cid, 'scratch');
  let scratchDirUri = '';
  const scratchFiles = [];
  try {
    if (fs.existsSync(scratchDir)) {
      const entries = fs.readdirSync(scratchDir, { withFileTypes: true })
        .filter((e) => e.isFile())
        .map((e) => e.name)
        .slice(0, 8);
      if (entries.length) {
        scratchDirUri = `file:///${scratchDir.replace(/\\/g, '/')}`;
        scratchFiles.push(...entries);
      }
    }
  } catch { /* ignore */ }

  const artifacts = listConversationArtifacts(cid);
  const artifactExcerpts = [];
  for (const a of artifacts) {
    if (artifactExcerpts.length >= 3) break;
    if (!/\.md$/i.test(a.name)) continue;
    try {
      const fullPath = path.join(brainDir(), cid, a.name);
      const raw = fs.readFileSync(fullPath, 'utf8').trim();
      if (raw) {
        artifactExcerpts.push({
          name: a.name,
          uri: a.uri,
          excerpt: raw.length > 1500 ? `${raw.slice(0, 1499).trim()}…` : raw,
        });
      }
    } catch { /* ignore */ }
  }

  const out = {
    found: false,
    transcriptUri: `file:///${p.replace(/\\/g, '/')}`,
    originalGoal: '',
    recentUserPrompts: [],
    latestCheckpointSummary: '',
    touchedFiles: [],
    editedFiles: [],
    keyCommands: [],
    openErrors: [],
    checklistState: [],
    artifactExcerpts,
    recentAgentResponses: [],
    recentTimeline: [],
    lastAgentResponse: '',
    artifacts,
    latestModel: '',
    workingDirs: [],
    settingsChanges: [],
    planModeActive: false,
    scratchDirUri,
    scratchFiles,
  };
  if (!fs.existsSync(p)) return out;

  let stat;
  try { stat = fs.statSync(p); } catch { return out; }
  if (!stat.size) return out;

  out.found = true;
  out.originalGoal = stripUserRequestEnvelope(readOriginalGoal(cid));

  // Read up to 96 KB from head (early user prompts) + up to 768 KB from tail (latest checkpoint & active turns)
  const headSize = Math.min(stat.size, 96 * 1024);
  const tailSize = Math.min(stat.size, 768 * 1024);
  const fd = fs.openSync(p, 'r');
  let headLines = [];
  let tailLines = [];
  try {
    const headBuf = Buffer.alloc(headSize);
    fs.readSync(fd, headBuf, 0, headSize, 0);
    headLines = headBuf.toString('utf8').split(/\r?\n/);
    if (stat.size > headSize) headLines.pop();

    const tailOffset = Math.max(0, stat.size - tailSize);
    const tailBuf = Buffer.alloc(tailSize);
    fs.readSync(fd, tailBuf, 0, tailSize, tailOffset);
    tailLines = tailBuf.toString('utf8').split(/\r?\n/);
    if (tailOffset > 0) tailLines = tailLines.slice(1);
  } finally {
    fs.closeSync(fd);
  }

  const parseSteps = (lines) => {
    const arr = [];
    for (const ln of lines) {
      if (!ln || !ln.trim()) continue;
      try { arr.push(JSON.parse(ln)); } catch { /* ignore partial */ }
    }
    return arr;
  };

  const headSteps = parseSteps(headLines);
  const tailSteps = parseSteps(tailLines);

  // Scan tail from end for the latest valid model (handles >30 trailing tool/system steps)
  for (let i = tailSteps.length - 1; i >= 0; i -= 1) {
    const m = tailSteps[i]?.model;
    if (m && isAllowedAgModel(m)) {
      out.latestModel = String(m).trim();
      break;
    }
  }

  const seenStepIdx = new Set();
  const userPrompts = [];
  const settingsMap = new Map();
  let planModeActive = false;
  let latestChecklist = [];
  const settingLineRe = /The user changed setting `([^`]+)` from ([^.\n]+?) to ([^.\n]+)\./g;

  for (const s of [...headSteps, ...tailSteps]) {
    const idx = s?.step_index;
    if (idx !== undefined && seenStepIdx.has(idx)) continue;
    if (idx !== undefined) seenStepIdx.add(idx);

    const rawContent = typeof s?.content === 'string' ? s.content : '';
    if (rawContent.includes('<USER_SETTINGS_CHANGE>')) {
      const blocks = rawContent.match(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi) || [];
      for (const blk of blocks) {
        let sm;
        settingLineRe.lastIndex = 0;
        while ((sm = settingLineRe.exec(blk)) !== null) {
          const name = sm[1].trim();
          const fromVal = sm[2].trim();
          const toVal = sm[3].trim();
          settingsMap.set(name, `${fromVal} -> ${toVal}`);
          if (/plan\s*mode/i.test(name)) {
            planModeActive = /^(on|true|enabled)$/i.test(toVal);
          }
        }
      }
    }

    if (s?.source === 'USER_EXPLICIT' && rawContent) {
      const cleaned = stripUserRequestEnvelope(rawContent);
      if (cleaned && /^\/plan\b/i.test(cleaned)) {
        planModeActive = true;
      }
      if (!cleaned || /^\/compact\b/i.test(cleaned)) continue;
      userPrompts.push(clip(cleaned, 650));
    }

    if (Array.isArray(s?.tool_calls)) {
      for (const tc of s.tool_calls) {
        if (tc?.name === 'enter_plan_mode') planModeActive = true;
        if (tc?.name === 'exit_plan_mode') planModeActive = false;
        if (tc?.name === 'update_steps' && Array.isArray(tc?.arguments?.steps)) {
          latestChecklist = tc.arguments.steps
            .filter((st) => st && typeof st.title === 'string')
            .map((st) => ({ title: clip(st.title, 120), status: String(st.status || 'pending') }));
        }
      }
    }
  }
  if (!out.originalGoal && userPrompts.length) out.originalGoal = userPrompts[0];
  out.recentUserPrompts = userPrompts.slice(-12);
  out.settingsChanges = [...settingsMap.entries()].map(([name, detail]) => ({ name, detail }));
  out.planModeActive = planModeActive;
  out.checklistState = latestChecklist;

  // Latest CHECKPOINT summary if present in tail
  for (let i = tailSteps.length - 1; i >= 0; i -= 1) {
    const s = tailSteps[i];
    if (s?.type === 'CHECKPOINT' && typeof s.content === 'string' && s.content.trim()) {
      const rawCp = s.content;
      const sumMatch = rawCp.match(/<summary>\s*([\s\S]*?)\s*<\/summary>/i);
      out.latestCheckpointSummary = clip(sumMatch ? sumMatch[1] : rawCp, 4500);
      break;
    }
  }

  // Extract touched/edited files, commands, open errors, working directories & recent timeline
  const fileSet = new Set();
  const editedSet = new Set();
  const keyCommands = [];
  const openErrors = [];
  const explicitCwdCounts = new Map();
  const derivedDirCounts = new Map();
  const fileUriRe = /file:\/\/\/([a-zA-Z]:\/[^\s)"'`<>,;]+|\/[a-zA-Z0-9._-][^\s)"'`<>,;]*)/g;
  const pathArgKeys = ['Path', 'TargetFile', 'DirectoryPath', 'SearchPath'];
  const cwdArgKeys = ['Cwd', 'cwd', 'DirectoryPath', 'SearchPath'];
  const editToolNames = new Set([
    'edit_file', 'write_file', 'replace_file_content',
    'multi_replace_file_content', 'write_to_file', 'apply_patch',
  ]);

  const normDir = (rawDir) => {
    const clean = String(rawDir || '').trim().replace(/\\/g, '/').replace(/\/+$/, '');
    if (!clean || clean.includes('/.gemini/antigravity/brain/')) return '';
    if (!isPlausibleFsPath(clean)) return '';
    return clean;
  };
  const bumpDir = (map, rawDir) => {
    const d = normDir(rawDir);
    if (!d) return;
    const key = d.toLowerCase();
    const prev = map.get(key);
    map.set(key, { dir: prev ? prev.dir : d, count: (prev?.count || 0) + 1 });
  };

  for (let ti = 0; ti < tailSteps.length; ti += 1) {
    const s = tailSteps[ti];
    if (Array.isArray(s?.tool_calls)) {
      for (const tc of s.tool_calls) {
        const name = String(tc?.name || '');
        const args = tc?.arguments && typeof tc.arguments === 'object' ? tc.arguments : {};
        if (editToolNames.has(name)) {
          const target = args.Path || args.TargetFile || args.path || args.filePath || '';
          const normTarget = typeof target === 'string' ? target.trim().replace(/\\/g, '/') : '';
          if (isPlausibleFsPath(normTarget)) {
            editedSet.add(normTarget);
          }
        }
        if (name === 'run_command' && typeof args.CommandLine === 'string' && args.CommandLine.trim()) {
          const next = tailSteps[ti + 1];
          const exitCode = typeof s?.exit_code === 'number'
            ? s.exit_code
            : (typeof next?.exit_code === 'number' ? next.exit_code : null);
          const errSrc = (exitCode !== null && exitCode !== 0)
            ? (next?.error || next?.content || s?.error || '')
            : '';
          keyCommands.push({
            command: clip(args.CommandLine, 220),
            cwd: typeof args.Cwd === 'string' ? args.Cwd.trim().replace(/\\/g, '/') : '',
            exitCode,
            errorSnippet: errSrc ? clip(errSrc, 200) : '',
          });
        }
      }
    }
  }
  out.editedFiles = [...editedSet].slice(-25);
  out.keyCommands = keyCommands.slice(-12);

  const recentErrorSlice = tailSteps.slice(-40);
  for (const s of recentErrorSlice) {
    if (s?.error) {
      openErrors.push(clip(String(s.error), 260));
    } else if (s?.status === 'ERROR' && s?.content) {
      openErrors.push(clip(String(s.content), 260));
    } else if (typeof s?.exit_code === 'number' && s.exit_code !== 0) {
      openErrors.push(`exit ${s.exit_code}: ${clip(String(s.content || ''), 240)}`);
    }
  }
  out.openErrors = [...new Set(openErrors)].slice(-6);

  const recentSlice = tailSteps.slice(-45);
  for (const s of recentSlice) {
    const content = String(s?.content || '');
    let m;
    while ((m = fileUriRe.exec(content)) !== null) {
      try {
        const decoded = decodeURIComponent(m[1]).replace(/#L\d+.*$/, '').replace(/[.,;:!?]+$/, '');
        if (isPlausibleFsPath(decoded)) fileSet.add(decoded);
      } catch { /* ignore */ }
    }
    if (Array.isArray(s?.tool_calls)) {
      for (const tc of s.tool_calls) {
        const args = tc?.arguments && typeof tc.arguments === 'object' ? tc.arguments : {};
        for (const k of pathArgKeys) {
          const normVal = typeof args[k] === 'string' ? args[k].trim().replace(/\\/g, '/') : '';
          if (isPlausibleFsPath(normVal)) {
            fileSet.add(normVal);
          }
        }
        for (const k of cwdArgKeys) {
          if (typeof args[k] === 'string' && args[k].trim()) {
            bumpDir(explicitCwdCounts, args[k]);
          }
        }
      }
    }
  }
  out.touchedFiles = [...fileSet].slice(-20);

  for (const fp of [...out.editedFiles, ...out.touchedFiles]) {
    const norm = fp.replace(/\\/g, '/');
    const idx = norm.lastIndexOf('/');
    if (idx > 2) bumpDir(derivedDirCounts, norm.slice(0, idx));
  }

  const orderedWorkingDirs = [];
  const seenWd = new Set();
  for (const map of [explicitCwdCounts, derivedDirCounts]) {
    const sorted = [...map.entries()].sort((a, b) => b[1].count - a[1].count);
    for (const [key, entry] of sorted) {
      if (seenWd.has(key)) continue;
      seenWd.add(key);
      orderedWorkingDirs.push(entry.dir);
      if (orderedWorkingDirs.length >= 6) break;
    }
    if (orderedWorkingDirs.length >= 6) break;
  }
  out.workingDirs = orderedWorkingDirs;

  const plannerResponses = [];
  for (let i = tailSteps.length - 1; i >= 0; i -= 1) {
    const s = tailSteps[i];
    if (s?.source === 'MODEL' && s?.type === 'PLANNER_RESPONSE' && typeof s.content === 'string' && s.content.trim()) {
      if (!out.lastAgentResponse) out.lastAgentResponse = clip(s.content, 2400);
      plannerResponses.push(clip(s.content, 1600));
      if (plannerResponses.length >= 3) break;
    }
  }
  out.recentAgentResponses = plannerResponses.reverse();

  out.recentTimeline = tailSteps.slice(-24).map((s) => {
    const who = s.source === 'USER_EXPLICIT' ? 'USER' : s.source === 'MODEL' ? 'AGENT' : 'SYSTEM';
    const tcs = Array.isArray(s.tool_calls) && s.tool_calls.length
      ? ` [${s.tool_calls.map((x) => x.name).join(', ')}]`
      : '';
    const body = s.source === 'USER_EXPLICIT' ? stripUserRequestEnvelope(s.content) : (s.content || s.error || '');
    return `${who}/${s.type}${tcs}: ${clip(body, 320)}`;
  });

  return out;
}

export function readLatestPlannerResponse(id, afterStepIndex = -1) {
  const tail = readTranscriptTail(id, 20, { preferFull: true, maxBytes: 768 * 1024 });
  if (!tail.found || !tail.steps.length) return null;
  for (let i = tail.steps.length - 1; i >= 0; i -= 1) {
    const s = tail.steps[i];
    const idx = Number(s?.step_index ?? 0);
    if (
      s?.source === 'MODEL' &&
      s?.type === 'PLANNER_RESPONSE' &&
      typeof s.content === 'string' &&
      s.content.trim() &&
      idx > afterStepIndex
    ) {
      return {
        stepIndex: idx,
        content: s.content.trim(),
        model: s.model || '',
      };
    }
  }
  return null;
}
