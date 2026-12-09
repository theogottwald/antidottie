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
    parentId: c?.metadata?.parentConversationId || '',
    tags: c?.metadata?.tags || [],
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

export async function getConversation(id) {
  const res = await connectCall('GetConversation', { conversationId: id });
  return normalizeConversation(res.conversation || res);
}

export async function createConversation({ title, prompt, model = 'flash', tags = [], projectId = '' }) {
  const body = {};
  if (title) body.title = String(title).slice(0, 200);
  if (tags.length) body.tags = tags;
  body.model = isAllowedAgModel(model) ? String(model).trim() : 'flash';
  if (projectId) body.projectId = projectId;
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

function clip(s, n) {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n - 1) + '…' : t;
}

// Reads the last steps of a conversation transcript (cheap tail read).
export function readTranscriptTail(id, maxSteps = 8) {
  const p = transcriptPath(id);
  if (!fs.existsSync(p)) return { found: false, steps: [] };
  const stat = fs.statSync(p);
  const size = Math.min(stat.size, 320 * 1024);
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

export function detectActiveBackgroundTasks(steps) {
  const open = new Map();
  for (const s of steps || []) {
    const c = String(s?.content || '');
    const sender = String(s?.sender || '');
    if (/No background tasks are/i.test(c)) {
      open.clear();
      continue;
    }
    const startMatch = s?.status === 'RUNNING' ? c.match(/task id:\s*([^\s\r\n"'<>]+)/i) : null;
    if (startMatch) {
      const tid = startMatch[1].trim().replace(/[.,;]+$/, '');
      if (tid) open.set(tid, { kind: /Timer:/i.test(c) ? 'timer' : 'bg', step: s.step_index ?? null });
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
  const tasks = [...open.keys()];
  const hasActiveBgWork = tasks.length > 0;
  const hasActiveTimer = [...open.values()].some((v) => v.kind === 'timer');
  return { tasks, hasActiveBgWork, hasActiveTimer };
}

export function readOriginalGoal(id) {
  const p = transcriptPath(id);
  let fd = null;
  try {
    const st = fs.statSync(p);
    if (!st.size) return '';
    const bytesToRead = Math.min(24576, st.size);
    const buf = Buffer.allocUnsafe(bytesToRead);
    fd = fs.openSync(p, 'r');
    const bytesRead = fs.readSync(fd, buf, 0, bytesToRead, 0);
    const lines = buf.toString('utf8', 0, bytesRead).split(/\r?\n/);
    for (const ln of lines) {
      if (!ln.trim()) continue;
      let step;
      try { step = JSON.parse(ln); } catch { continue; }
      if (step?.source === 'USER_EXPLICIT' && typeof step.content === 'string' && step.content.trim()) {
        return clip(step.content, 500);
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

// Compact digest of what the AG agent did last + a deterministic "finished or interrupted" guess.
export function digestTranscript(id) {
  const p = transcriptPath(id);
  let stat;
  try {
    stat = fs.statSync(p);
  } catch {
    digestCache.delete(id);
    return {
      found: false, lastText: '', lastStatus: '', verdict: 'unknown', lines: [],
      activeBgTasks: [], hasActiveTimer: false, hasActiveBgWork: false,
    };
  }
  const cached = digestCache.get(id);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached.digest;
  }

  const t = readTranscriptTail(id, 60);
  if (!t.found || !t.steps.length) {
    const empty = {
      found: false, lastText: '', lastStatus: '', verdict: 'unknown', lines: [],
      activeBgTasks: [], hasActiveTimer: false, hasActiveBgWork: false,
    };
    digestCache.set(id, { mtimeMs: stat.mtimeMs, size: stat.size, digest: empty });
    return empty;
  }
  const steps = t.steps;
  const last = steps[steps.length - 1];
  const lastModelText = [...steps].reverse().find((s) => s.source === 'MODEL' && s.type === 'PLANNER_RESPONSE' && s.content);
  const lines = steps.slice(-6).map((s) => {
    const who = s.source === 'USER_EXPLICIT' ? 'USER' : s.source === 'MODEL' ? 'AGENT' : 'SYSTEM';
    const tc = Array.isArray(s.tool_calls) && s.tool_calls.length ? ` [Tools: ${s.tool_calls.map((x) => x.name).join(', ')}]` : '';
    return `${who}/${s.type}/${s.status}${tc}: ${clip(s.content || s.error || '', 400)}`;
  });
  let verdict = 'interrupted';
  const lastHasTools = Array.isArray(last.tool_calls) && last.tool_calls.length > 0;
  if (last.source === 'MODEL' && last.type === 'PLANNER_RESPONSE' && !lastHasTools && last.content && last.status === 'DONE') {
    verdict = 'finished';
  }
  if (verdict === 'finished' && /\?[\s\*_`"')\]]*$/.test(String(last.content || '').trim())) verdict = 'question';
  if (last.status === 'ERROR' || last.status === 'CANCELED' || last.type === 'ERROR_MESSAGE') verdict = 'interrupted';
  const bg = detectActiveBackgroundTasks(steps);
  if (bg.hasActiveBgWork && verdict !== 'interrupted') verdict = 'waiting';
  const digest = {
    found: true,
    lastText: clip(lastModelText?.content || last.content || '', 600),
    lastStatus: `${last.source}/${last.type}/${last.status}`,
    lastStepAt: last.created_at || null,
    verdict,
    lines,
    activeBgTasks: bg.tasks,
    hasActiveTimer: bg.hasActiveTimer,
    hasActiveBgWork: bg.hasActiveBgWork,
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
