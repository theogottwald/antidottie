// AntiDottie supervisor: watches Antigravity (AG) conversations that the user marked,
// keeps them running when they stop, and answers with user-provided instructions.
// Single gateway to AG. Python/MCP tools talk to it through files in <dataDir>:
//   ag_snapshot.json  (read-only view for tools)      ag_outbox/*.json (commands from tools)
import fs from 'node:fs';
import path from 'node:path';
import * as ag from './ag_bridge.mjs';
import { chatLocal, extractJson, probeLocalModel } from './local_model.mjs';
import * as swarm from './swarm_orchestrator.mjs';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ADVISOR_MODELS = new Set(['flash_lite', 'flash', 'pro']);
const MAX_EVENTS = 300;
const FOOTER = {
  de: '\n\n(Automatische Nachricht von AntiDottie â€“ Projektmanager)',
  en: '\n\n(Automatic message from AntiDottie â€“ Project Manager)',
};

function detectOsLang() {
  try {
    const loc = String(process.env.ANTIDOTTIE_LANG || process.env.LANG || Intl.DateTimeFormat().resolvedOptions().locale || 'en').toLowerCase();
    return loc.startsWith('de') ? 'de' : 'en';
  } catch {
    return 'en';
  }
}

const DEFAULT_SETTINGS = {
  enabled: true,        // master switch: supervisor active
  mode: 'steer',        // 'observe' = observe only, 'steer' = may send messages / start tasks
  lang: 'auto',         // 'auto' | 'de' | 'en'
  intervalSec: 20,      // poll interval
  graceSec: 30,         // wait this long after a task went idle before reacting
  cooldownSec: 120,     // minimum time between two automatic messages to the same task
  maxNudges: 5,         // max automatic messages without visible progress
  compactUnit: 'percent', // 'percent' | 'tokens'
  compactValue: 70,     // % or token threshold for autocompact
  compactCooldownSec: 300,
  continueAfterCompact: true, // automatically send continue after compaction if task was active
  archiveAfterCompact: true,  // archive superseded chat after Smart Checkpoint Rollover
  compactorEngine: 'gemini',  // 'gemini' (temporary Gemini compactor task + archive) | 'local' | 'auto'
  compactorModel: 'pro',      // Gemini tier/model for temporary compactor tasks (Gemini only)
  compactMaxRefineRounds: 2,  // max refinement/review rounds after initial proposal
  contextLimitMode: 'compaction', // 'compaction' (Antigravity 512K ceiling) | 'native' (full model window)
  advisorModel: 'pro',  // Gemini tier only: 'flash_lite' | 'flash' | 'pro'
  advisorCooldownSec: 600,
  maxAdvisorsPerTask: 2,
  autoWatchRunning: false,
  deferIfUserReplied: true,
  protectWorkingTasks: true,
  autoArchiveAdvisors: false,
  finishedReviewAutoArchive: false,
  finishedReviewProtectPinned: true,
  finishedReviewAskTask: true,
  commCheckEnabled: false,
  commCheckIntervalSec: 600,
  globalInstructions: '',
};

const activeLang = () => (state?.settings?.lang === 'de' || state?.settings?.lang === 'en' ? state.settings.lang : detectOsLang());
const L = (de, en) => (activeLang() === 'en' ? en : de);

let ctx = null;          // { dataDir, getModelEndpoint }
let state = null;
let listCache = { at: 0, items: [], error: '', ok: false };
let listInFlight = null;
let ticking = false;
let tickPromise = null;
let timers = [];
let lastTickAt = null;
let lastCommCheckAt = null;
let lastCommCheckMs = 0;
const manualReleaseUntil = new Map();
const compactedRedirectMap = new Map();
const compactInFlight = new Set();
const activeTempCompactorIds = new Set();

const COMPACTOR_TITLE_RE = /^(?:\[(?:AntiDottie\s+)?(?:Compactor|Komprimierer)\]|(?:AntiDottie\s+)?(?:Compactor|Komprimierer)(?:\s*(?:[:\-]|(?:Draft|Review|Refine|Proposer|Reviewer|Stage\s*\d+|Entwurf|Pr[Ã¼u]fung)\b)))/i;
const isTempCompactor = (c) => {
  const tags = [
    ...(Array.isArray(c?.tags) ? c.tags : []),
    ...(Array.isArray(c?.annotationTags) ? c.annotationTags : []),
  ];
  if (tags.includes('ad-compactor')) return true;
  return COMPACTOR_TITLE_RE.test(String(c?.title || ''));
};

const nowIso = () => new Date().toISOString();
const clip = (s, n) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n - 1) + 'â€¦' : t;
};

/* ---------------- persistence ---------------- */
const paths = () => ({
  state: path.join(ctx.dataDir, 'supervisor.json'),
  snapshot: path.join(ctx.dataDir, 'ag_snapshot.json'),
  outbox: path.join(ctx.dataDir, 'ag_outbox'),
});

function atomicWrite(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, 'utf8');
  fs.renameSync(tmp, file);
}

function defaultAttentionAction(kind) {
  switch (kind) {
    case 'compact_unsupported':
      return L(
        'Ã–ffne den Chat (â€žâ†— Chat Ã¶ffnenâ€œ) und fÃ¼hre einmal direkt â€ž/compactâ€œ aus â€“ oder deaktiviere â€žAutocompactâ€œ fÃ¼r diesen Task und klicke â€žâœ“ Quittierenâ€œ.',
        'Open the chat ("â†— Open chat") and run "/compact" directly once â€” or disable "Autocompact" for this task and click "âœ“ Acknowledge".'
      );
    case 'compact_failed':
    case 'compact_resume_failed':
      return L(
        'Ã–ffne den Chat (â€žâ†— Chat Ã¶ffnenâ€œ) und prÃ¼fe, ob er noch aktiv ist. FÃ¼hre â€ž/compactâ€œ dort bei Bedarf manuell aus oder klicke â€žâœ“ Quittierenâ€œ.',
        'Open the chat ("â†— Open chat") to verify it is active, run "/compact" manually if needed, or click "âœ“ Acknowledge".'
      );
    case 'max_nudges':
      return L(
        'Ã–ffne den Chat (â€žâ†— Chat Ã¶ffnenâ€œ) und prÃ¼fe, wo der Agent hÃ¤ngt â€“ oder klicke â€žðŸ¤ Berater lÃ¶sen lassenâ€œ, hinterlege genauere â€žDetail-Anweisungenâ€œ (z. B. Berechtigungen) oder klicke â€žâœ“ Quittierenâ€œ.',
        'Open the chat ("â†— Open chat") to inspect where the agent is stuck â€” or click "ðŸ¤ Let advisor solve", add clearer "Detail instructions" (e.g. permissions), or click "âœ“ Acknowledge".'
      );
    case 'asks':
      return L(
        'Ã–ffne den Chat (â€žâ†— Chat Ã¶ffnenâ€œ) und beantworte die RÃ¼ckfrage â€“ oder hake â€žAm Laufen haltenâ€œ / â€žBerater-Task startenâ€œ mit passenden Anweisungen an, damit AntiDottie selbst weitermacht.',
        'Open the chat ("â†— Open chat") to reply â€” or enable "Keep running" / "Spawn advisor" with instructions so AntiDottie handles it automatically.'
      );
    case 'send_failed':
    case 'ask_failed':
    case 'advisor_failed':
      return L(
        'PrÃ¼fe Ã¼ber â€žâ†— Chat Ã¶ffnenâ€œ, ob Antigravity und dieser Chat noch erreichbar (nicht archiviert) sind. Klicke danach â€žâœ“ Quittierenâ€œ oder gib den Task frei.',
        'Check via "â†— Open chat" that Antigravity and this chat are still reachable (not archived), then click "âœ“ Acknowledge" or release the task.'
      );
    case 'blocked':
    default:
      return L(
        'Ã–ffne den Chat (â€žâ†— Chat Ã¶ffnenâ€œ) und beantworte die offene Frage bzw. bestÃ¤tige die Berechtigung â€“ oder ergÃ¤nze passende â€žDetail-Anweisungenâ€œ (z. B. Vorlage â€žBerechtigungen erteilenâ€œ) und klicke â€žâœ“ Quittierenâ€œ.',
        'Open the chat ("â†— Open chat") and answer the open question or approve the permission â€” or add matching "Detail instructions" (e.g. "Grant permissions" preset) and click "âœ“ Acknowledge".'
      );
  }
}

function clearAttention(task) {
  if (!task) return;
  task.needsAttention = false;
  task.attentionKind = '';
  task.attentionReason = '';
  task.attentionAction = '';
}

function markNeedsAttention(task, { kind = 'blocked', reason = '', action = '', status = 'attention', eventKind = 'attention', upd = null } = {}) {
  if (!task) return;
  task.status = status;
  task.needsAttention = true;
  task.attentionKind = kind || 'blocked';
  task.attentionReason = clip(reason || task.note || '', 320);
  task.attentionAction = clip(action || defaultAttentionAction(task.attentionKind), 360);
  task.note = task.attentionReason || task.note || '';
  if (upd) task.judgedUpdateTime = upd;
  addEvent(eventKind, task.id, task.title, `${task.attentionReason} â†’ ${task.attentionAction}`);
}

function isOrphanTask(t) {
  if (!t) return true;
  return !t.watch && !t.keepAlive && !t.autoCompact && !t.askOnStop && !t.spawnAdvisor &&
    !t.compactPending && !t.awaitingCompactResume && !String(t.instructions || '').trim() && !(t.advisorModel || '');
}

function loadState() {
  let s = {};
  try { s = JSON.parse(fs.readFileSync(paths().state, 'utf8')); } catch { /* fresh */ }
  state = {
    version: 1,
    settings: { ...DEFAULT_SETTINGS, ...(s.settings || {}) },
    tasks: s.tasks && typeof s.tasks === 'object' ? s.tasks : {},
    audits: s.audits && typeof s.audits === 'object' ? s.audits : {},
    events: Array.isArray(s.events) ? s.events : [],
  };
  for (const [id, t] of Object.entries(state.tasks)) {
    if (!t || typeof t !== 'object') { delete state.tasks[id]; continue; }
    if (t.compactUnsupported) {
      t.compactUnsupported = false;
      if (t.attentionKind === 'compact_unsupported') {
        clearAttention(t);
        if (t.status === 'attention') t.status = '';
        t.note = '';
      }
    }
    if (t.needsAttention && (t.status === 'finished' || (!String(t.note || '').trim() && !String(t.attentionReason || '').trim() && !String(t.attentionAction || '').trim()))) {
      clearAttention(t);
    } else if (t.needsAttention && !String(t.attentionAction || '').trim()) {
      t.attentionKind = t.attentionKind || 'blocked';
      t.attentionReason = t.attentionReason || t.note || '';
      t.attentionAction = defaultAttentionAction(t.attentionKind);
    }
    if (t.status === 'finished' && !t.watch && !t.keepAlive && !t.autoCompact && !t.askOnStop && !t.spawnAdvisor && !t.compactPending && !String(t.instructions || '').trim() && !(t.advisorModel || '')) {
      t.awaitingCompactResume = false;
      delete state.tasks[id];
    }
  }
}

function saveState() {
  atomicWrite(paths().state, JSON.stringify(state, null, 2) + '\n');
}

function addEvent(kind, id, title, text) {
  state.events.unshift({ t: nowIso(), kind, id: id || '', title: title || '', text: clip(text, 500) });
  if (state.events.length > MAX_EVENTS) state.events.length = MAX_EVENTS;
}

/* ---------------- views ---------------- */
function superviseFields(t) {
  const defResume = Boolean(state?.settings?.continueAfterCompact ?? true);
  return t
    ? {
        watch: Boolean(t.watch),
        keepAlive: Boolean(t.keepAlive),
        autoCompact: Boolean(t.autoCompact),
        askOnStop: Boolean(t.askOnStop),
        spawnAdvisor: Boolean(t.spawnAdvisor),
        compactUnit: t.compactUnit || '',
        compactValue: t.compactValue || null,
        compacts: t.compacts || 0,
        lastCompactAt: t.lastCompactAt || null,
        compactPending: Boolean(t.compactPending),
        compactResumeAfter: t.compactResumeAfter !== undefined ? Boolean(t.compactResumeAfter) : defResume,
        awaitingCompactResume: Boolean(t.awaitingCompactResume),
        compactMode: t.compactMode || '',
        compactedFromId: t.compactedFromId || '',
        compactedToId: t.compactedToId || '',
        diagState: t.diagState || '',
        advisorId: t.advisorId || '',
        advisorIds: Array.isArray(t.advisorIds) ? t.advisorIds : (t.advisorId ? [t.advisorId] : []),
        advisorTargetId: t.advisorTargetId || '',
        advisorModel: t.advisorModel || '',
        compactUnsupported: Boolean(t.compactUnsupported),
        lastAdvisorAt: t.lastAdvisorAt || null,
        advisorsSpawned: t.advisorsSpawned || 0,
        instructions: t.instructions || '',
        status: t.status || '',
        note: t.note || '',
        needsAttention: Boolean(t.needsAttention),
        attentionKind: t.attentionKind || '',
        attentionReason: t.attentionReason || '',
        attentionAction: t.attentionAction || '',
        nudges: t.nudges || 0,
        lastNudgeAt: t.lastNudgeAt || null,
        lastExcerpt: t.lastExcerpt || '',
        managed: Boolean(t.watch || t.keepAlive || t.autoCompact || t.askOnStop || t.spawnAdvisor || t.compactPending || t.awaitingCompactResume),
      }
    : {
        watch: false, keepAlive: false, autoCompact: false, askOnStop: false, spawnAdvisor: false,
        compactUnit: '', compactValue: null, compacts: 0, lastCompactAt: null,
        compactPending: false, compactResumeAfter: defResume, awaitingCompactResume: false,
        compactMode: '', compactedFromId: '', compactedToId: '',
        diagState: '', advisorId: '', advisorIds: [], advisorTargetId: '', advisorModel: '', compactUnsupported: false, lastAdvisorAt: null, advisorsSpawned: 0,
        instructions: '', status: '', note: '', needsAttention: false, attentionKind: '', attentionReason: '', attentionAction: '', nudges: 0, lastNudgeAt: null, lastExcerpt: '', managed: false,
      };
}

const readCtx = (id) => ag.readContextUsage(id, { limitMode: state?.settings?.contextLimitMode || 'compaction' });

function mergeManagedSwarmActiveWork(id, aw) {
  let activeSwarms = [];
  try { activeSwarms = swarm.getSwarmsView()?.swarms || []; } catch { activeSwarms = []; }
  const managedMatch = activeSwarms.find((sw) => sw && sw.mainTaskId === id && ['initializing', 'running_wave'].includes(sw.status));
  if (!managedMatch) return aw;
  const lastWave = Array.isArray(managedMatch.waves) && managedMatch.waves.length ? managedMatch.waves[managedMatch.waves.length - 1] : null;
  const runningWorkers = (lastWave?.workers || []).filter((w) => !['done', 'error', 'stopped'].includes(w?.status));
  if (!runningWorkers.length && managedMatch.status !== 'initializing') return aw;
  const seen = new Set((aw.swarmWorkers || []).map((w) => String(w.id || '').toLowerCase()));
  const mergedWorkers = [...(aw.swarmWorkers || [])];
  for (const w of runningWorkers) {
    const wid = String(w?.id || '').trim();
    if (!wid || seen.has(wid.toLowerCase())) continue;
    seen.add(wid.toLowerCase());
    mergedWorkers.push({ id: wid, name: clip(w.title || wid.slice(0, 8), 32), reason: 'managed_swarm' });
  }
  if (mergedWorkers.length === (aw.swarmWorkers || []).length && aw.active) return aw;
  const workersFinal = mergedWorkers.length ? mergedWorkers : [{ id: managedMatch.id, name: clip(managedMatch.title || 'Swarm', 32), reason: 'managed_swarm' }];
  const subagents = aw.subagents || [];
  return {
    ...aw,
    active: true,
    kind: 'swarm',
    swarmWorkers: workersFinal,
    count: workersFinal.length,
    labels: workersFinal.map((w) => w.name || w.id).slice(0, 5),
  };
}

export function getActiveWorkForTask(id, { digest = null, knownConversations = null, useCache = true } = {}) {
  const known = Array.isArray(knownConversations) ? knownConversations : listCache.items;
  const aw = ag.inspectActiveWork(id, { knownConversations: known, digest, useCache });
  return mergeManagedSwarmActiveWork(id, aw);
}

export async function getActiveWorkForTaskAsync(id, { digest = null, knownConversations = null } = {}) {
  const known = Array.isArray(knownConversations) ? knownConversations : listCache.items;
  const aw = await ag.inspectActiveWorkAsync(id, { knownConversations: known, digest });
  return mergeManagedSwarmActiveWork(id, aw);
}

function activeWorkStatus(aw) {
  if (!aw?.active) return 'waiting';
  if (aw.kind === 'swarm') return 'waiting-swarm';
  if (aw.kind === 'subagents') return 'waiting-subagents';
  return 'waiting';
}

function formatActiveWorkNote(aw) {
  if (!aw?.active) return '';
  const sample = (aw.labels || []).slice(0, 3).join(', ') + ((aw.labels || []).length > 3 ? ', â€¦' : '');
  if (aw.kind === 'swarm') {
    return L(
      `Swarm arbeitet aktiv (${aw.count} Worker${sample ? `: ${sample}` : ''}) â€“ wird nicht unterbrochen.`,
      `Swarm is actively working (${aw.count} worker(s)${sample ? `: ${sample}` : ''}) â€” will not interrupt.`
    );
  }
  if (aw.kind === 'subagents') {
    return L(
      `Wartet auf ${aw.count} aktive(n) Subagent(en)${sample ? ` (${sample})` : ''} â€“ wird nicht unterbrochen.`,
      `Waiting on ${aw.count} active subagent(s)${sample ? ` (${sample})` : ''} â€” will not interrupt.`
    );
  }
  if (aw.kind === 'working') {
    return L(
      'Task verarbeitet gerade aktiv (Schritt/Tool lÃ¤uft) â€“ wird nicht unterbrochen.',
      'Task is actively mid-turn (step/tool working) â€” will not interrupt.'
    );
  }
  if (aw.kind === 'timer') {
    return L('Wartet aktiv auf laufenden Timerâ€¦', 'Actively waiting on a scheduled timerâ€¦');
  }
  return L('Wartet aktiv auf Hintergrund-Task(s)â€¦', 'Actively waiting on background task(s)â€¦');
}

const lastHumanCache = new Map();
const RECENT_USER_WINDOW_MS = 12 * 3600 * 1000;
const PEER_POST_RE = /Berater via AntiDottie|Peer-Reviewer|Advisor via AntiDottie|peer[- ]review(?:er)? via AntiDottie|\((?:Automatische Nachricht von AntiDottie|Automatic message from AntiDottie)/i;
// True only for messages that Master himself typed (not AntiDottie auto posts, advisor/peer posts or /compact).
export function isHumanMasterMessage(content) {
  const raw = String(content || '');
  if (!raw.trim()) return false;
  if (ag.isAutoSupervisorMessage(raw)) return false;
  const m = raw.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
  const body = (m ? m[1] : raw).trim();
  if (!body || /^\/compact\b/i.test(body)) return false;
  if (PEER_POST_RE.test(body.slice(0, 600)) || PEER_POST_RE.test(body.slice(-300))) return false;
  return true;
}
// Cheap incremental, size/mtime-cached scan: when did Master last write into this task?
function lastHumanAtMs(id) {
  try {
    const fp = ag.transcriptPath(id);
    const st = fs.statSync(fp);
    const hit = lastHumanCache.get(id);
    if (hit && hit.size === st.size && hit.mtimeMs === st.mtimeMs) return hit.at;
    const MAX = 4 * 1024 * 1024;
    let start = 0;
    let at = 0;
    if (hit && st.size > hit.size) { start = hit.size; at = hit.at; }
    else start = Math.max(0, st.size - MAX);
    if (st.size - start > MAX) start = st.size - MAX;
    const len = st.size - start;
    const buf = Buffer.alloc(len);
    const fd = fs.openSync(fp, 'r');
    try { fs.readSync(fd, buf, 0, len, start); } finally { fs.closeSync(fd); }
    let text = buf.toString('utf8');
    if (start > 0) {
      // skip a possibly partial first line unless we resumed exactly at a line boundary
      const prevIsNewline = hit && start === hit.size && hit.endsWithNewline;
      if (!prevIsNewline) { const nl = text.indexOf('\n'); text = nl >= 0 ? text.slice(nl + 1) : ''; }
    }
    for (const line of text.split('\n')) {
      if (!line || line.indexOf('USER_EXPLICIT') < 0) continue;
      let o; try { o = JSON.parse(line); } catch { continue; }
      if (o?.source !== 'USER_EXPLICIT' || typeof o.content !== 'string') continue;
      if (!isHumanMasterMessage(o.content)) continue;
      const ts = Date.parse(o.created_at || '') || 0;
      if (ts > at) at = ts;
    }
    lastHumanCache.set(id, { size: st.size, mtimeMs: st.mtimeMs, at, endsWithNewline: text.endsWith('\n') || buf[len - 1] === 10 });
    return at;
  } catch { return 0; }
}
export function getView(activeId = '', workspaceUris = []) {
  const avail = ag.bridgeAvailability();
  const visibleItems = listCache.items.filter((c) => !isTempCompactor(c));
  const byId = new Map(visibleItems.map((c) => [c.id, c]));
  const tasks = visibleItems.map((c, idx) => {
    const st = state.tasks[c.id];
    const stTimeMs = Date.parse(st?.lastUpdateTime || 0) || 0;
    const cTimeMs = Date.parse(c?.updateTime || 0) || 0;
    const useStFresh = Boolean(st && st.lastRunState && (!c.runState || stTimeMs >= cTimeMs));
    const fresh = useStFresh ? { runState: st.lastRunState, updateTime: st.lastUpdateTime || c.updateTime } : {};
    const dg = ag.digestTranscript(c.id);
    const activeWork = getActiveWorkForTask(c.id, { digest: dg, knownConversations: visibleItems, useCache: true });
    const effRunState = fresh.runState || c.runState;
    const isWaitingWork = Boolean(activeWork.active);
    const isFinished = effRunState === 'idle' && !isWaitingWork && !dg.incomplete?.strong && (
      (st && st.status === 'finished') ||
      (!st && dg.verdict === 'finished') ||
      (st && !st.needsAttention && !['waiting', 'waiting-swarm', 'waiting-subagents', 'asks', 'nudged', 'stopped', 'discussing'].includes(st.status) && dg.verdict === 'finished')
    );
    const sup = superviseFields(st);
    const rawAudit = state.audits?.[c.id];
    const effUpd = fresh.updateTime || c.updateTime || '';
    const audit = rawAudit && (!rawAudit.updateTime || !effUpd || rawAudit.updateTime === effUpd) ? rawAudit : null;
    return {
      ...c,
      ...fresh,
      ...sup,
      sidebarIndex: typeof c.sidebarIndex === 'number' ? c.sidebarIndex : idx,
      groupId: c.groupId || '',
      transcriptVerdict: dg.verdict || 'unknown',
      hasActiveBgWork: Boolean(dg.hasActiveBgWork || isWaitingWork),
      hasActiveDelegatedWork: Boolean(activeWork.swarmWorkers.length || activeWork.subagents.length),
      activeWork: {
        active: activeWork.active,
        kind: activeWork.kind,
        count: activeWork.count,
        labels: activeWork.labels,
      },
      isFinished,
      audit,
      lastExcerpt: sup.lastExcerpt || dg.lastText || '',
      context: readCtx(c.id),
    };
  });
  // supervised tasks that are not in the recent list (older / not yet pruned)
  for (const [id, t] of Object.entries(state.tasks)) {
    if (!byId.has(id)) {
      if (t.status === 'missing') continue;
      tasks.push({
        id, title: t.title || id, summary: '', runState: t.lastRunState || 'unknown', updateTime: t.lastUpdateTime || null,
        createTime: null, projectId: '', parentId: '', tags: [], groupId: '', archived: false, pinned: false, starred: false,
        sidebarIndex: 1e9,
        ...superviseFields(t),
        transcriptVerdict: 'unknown',
        hasActiveBgWork: false,
        hasActiveDelegatedWork: false,
        activeWork: { active: false, kind: '', count: 0, labels: [] },
        isFinished: t.status === 'finished',
        context: readCtx(id),
      });
    }
  }
  const taskFreshMs = (t) => t?.context?.mtimeMs || Date.parse(t?.updateTime || 0) || 0;
  const byFreshness = (a, b) => taskFreshMs(b) - taskFreshMs(a);
  const pickBest = (pool) => pool.find((t) => t.runState === 'running') || [...pool].sort(byFreshness)[0] || null;
  const normWs = Array.isArray(workspaceUris) ? workspaceUris.map(ag.normalizeFsPath).filter(Boolean) : [];
  const cleanActive = UUID_RE.test(String(activeId || '')) ? String(activeId) : '';
  let resolvedActiveId = cleanActive && tasks.some((t) => t.id === cleanActive) ? cleanActive : '';
  let activeMatchReason = resolvedActiveId ? 'pinned' : '';

  if (!resolvedActiveId && tasks.length) {
    const nowMs = Date.now();
    let bestRecent = null;
    for (const t of tasks) {
      if (t.status === 'missing' || t.archived) continue;
      const fresh = taskFreshMs(t);
      if (fresh && nowMs - fresh > RECENT_USER_WINDOW_MS) continue;
      const at = lastHumanAtMs(t.id);
      if (at && nowMs - at <= RECENT_USER_WINDOW_MS && (!bestRecent || at > bestRecent.at)) bestRecent = { task: t, at };
    }
    if (bestRecent) {
      resolvedActiveId = bestRecent.task.id;
      activeMatchReason = 'recent-user';
    }
  }

  if (!resolvedActiveId && tasks.length && normWs.length) {
    const scoreMap = new Map(tasks.map((t) => [t.id, ag.scoreTaskWorkspaces(t.id, normWs)]));
    const byProject = new Map();
    for (const t of tasks) {
      if (!t.projectId) continue;
      if (!byProject.has(t.projectId)) byProject.set(t.projectId, []);
      byProject.get(t.projectId).push(t);
    }

    let bestProj = null;
    for (const [projId, projTasks] of byProject.entries()) {
      const matchedTasks = projTasks.filter((t) => (scoreMap.get(t.id)?.score || 0) > 0);
      if (!matchedTasks.length) continue;
      const unionWs = new Set();
      let tasksWithPrimary = 0;
      let totalPrimaryHits = 0;
      for (const t of projTasks) {
        const sc = scoreMap.get(t.id);
        for (const idx of sc?.matchedIndices || []) unionWs.add(idx);
        if ((sc?.primaryHits || 0) > 0) {
          tasksWithPrimary += 1;
          totalPrimaryHits += sc.primaryHits;
        }
      }
      const recentTop = [...projTasks].sort(byFreshness).slice(0, 3);
      const recentHasPrimary = recentTop.some((t) => (scoreMap.get(t.id)?.primaryHits || 0) > 0);
      const primaryRatio = tasksWithPrimary / Math.max(1, projTasks.length);
      const projectScore = unionWs.size * 10000 + (recentHasPrimary ? 5000 : 0) + Math.round(primaryRatio * 3000) + Math.min(totalPrimaryHits, 200) * 10;
      const topTask = pickBest(projTasks);
      const freshMs = taskFreshMs(topTask);
      if (!bestProj || projectScore > bestProj.projectScore || (projectScore === bestProj.projectScore && freshMs > bestProj.freshMs)) {
        bestProj = { id: projId, projectScore, freshMs };
      }
    }

    let hit = null;
    if (bestProj) {
      hit = pickBest(byProject.get(bestProj.id));
    } else {
      const matched = tasks.filter((t) => (scoreMap.get(t.id)?.score || 0) > 0);
      if (matched.length) {
        const hasPrimary = matched.some((t) => (scoreMap.get(t.id)?.primaryHits || 0) > 0);
        const tier = hasPrimary ? matched.filter((t) => (scoreMap.get(t.id)?.primaryHits || 0) > 0) : matched;
        const maxCnt = Math.max(...tier.map((t) => scoreMap.get(t.id)?.matchedCount || 0));
        hit = pickBest(tier.filter((t) => (scoreMap.get(t.id)?.matchedCount || 0) === maxCnt));
      }
    }
    if (hit) {
      resolvedActiveId = hit.id;
      activeMatchReason = 'workspace';
    }
  }

  if (!resolvedActiveId && tasks.length) {
    const hit = pickBest(tasks);
    if (hit) {
      resolvedActiveId = hit.id;
      activeMatchReason = hit.runState === 'running' ? 'running' : 'recent';
    }
  }
  const visibleTasks = tasks.filter((t) => t.status !== 'missing');
  const activeManaged = visibleTasks.filter((t) => t.managed);
  return {
    available: avail.available,
    reason: avail.reason,
    listError: listCache.error,
    listing: Boolean(listInFlight),
    listedAt: listCache.at ? new Date(listCache.at).toISOString() : null,
    lastTickAt,
    lastCommCheckAt,
    resolvedLang: activeLang(),
    activeTaskId: resolvedActiveId,
    finishedReview: getFinishedReviewStatus(),
    activeMatchReason,
    settings: state.settings,
    counts: {
      total: visibleTasks.length,
      managed: activeManaged.length,
      watching: activeManaged.filter((t) => t.watch).length,
      keepAlive: activeManaged.filter((t) => t.keepAlive).length,
      autoCompact: activeManaged.filter((t) => t.autoCompact).length,
      askOnStop: activeManaged.filter((t) => t.askOnStop).length,
      spawnAdvisor: activeManaged.filter((t) => t.spawnAdvisor).length,
      running: visibleTasks.filter((t) => t.runState === 'running').length,
      workingDelegated: visibleTasks.filter((t) => t.runState !== 'running' && Boolean(t.activeWork?.active)).length,
      idle: visibleTasks.filter((t) => t.runState === 'idle' && !t.pinned).length,
      attention: activeManaged.filter((t) => t.needsAttention).length,
      finished: visibleTasks.filter((t) => t.isFinished && !t.pinned).length,
      auditCounts: {
        verifiedDone: visibleTasks.filter((t) => t.audit?.verdict === 'verified_done').length,
        incomplete: visibleTasks.filter((t) => t.audit?.verdict === 'incomplete').length,
        unclear: visibleTasks.filter((t) => t.audit?.verdict === 'unclear').length,
        unauditedIdle: visibleTasks.filter((t) => !t.pinned && !t.archived && t.runState !== 'running' && !t.audit).length,
      },
    },
    tasks: visibleTasks,
    availableModels: ag.discoverAvailableModels(tasks.map((t) => t.id)),
    swarms: swarm.getSwarmsView(),
    events: state.events.slice(0, 60),
  };
}

function writeSnapshot() {
  try {
    const v = getView();
    atomicWrite(paths().snapshot, JSON.stringify({
      updatedAt: nowIso(),
      available: v.available,
      reason: v.reason,
      lastCommCheckAt: v.lastCommCheckAt,
      settings: v.settings,
      counts: v.counts,
      tasks: v.tasks.slice(0, 120).map((t) => ({
        id: t.id, title: t.title, runState: t.runState, updateTime: t.updateTime, tags: t.tags,
        pinned: Boolean(t.pinned), starred: Boolean(t.starred), sidebarIndex: t.sidebarIndex,
        isFinished: Boolean(t.isFinished), hasActiveBgWork: Boolean(t.hasActiveBgWork),
        hasActiveDelegatedWork: Boolean(t.hasActiveDelegatedWork), activeWork: t.activeWork || { active: false, kind: '', count: 0, labels: [] },
        watch: t.watch, keepAlive: t.keepAlive, autoCompact: t.autoCompact,
        askOnStop: t.askOnStop, spawnAdvisor: t.spawnAdvisor, diagState: t.diagState, advisorId: t.advisorId,
        compactUnit: t.compactUnit, compactValue: t.compactValue,
        compactPending: t.compactPending, compactResumeAfter: t.compactResumeAfter, awaitingCompactResume: t.awaitingCompactResume,
        compactMode: t.compactMode || '', compactedFromId: t.compactedFromId || '', compactedToId: t.compactedToId || '',
        context: t.context ? {
          tokens: t.context.tokens, limit: t.context.limit, pct: t.context.pct,
          limitMode: t.context.limitMode, compactionLimit: t.context.compactionLimit, nativeLimit: t.context.nativeLimit,
          model: t.context.model, lastCheckpointStepIndex: t.context.lastCheckpointStepIndex ?? null,
        } : null,
        instructions: t.instructions, status: t.status,
        note: t.note, needsAttention: t.needsAttention,
        attentionKind: t.attentionKind || '', attentionReason: t.attentionReason || '', attentionAction: t.attentionAction || '',
        lastExcerpt: t.lastExcerpt,
      })),
      events: state.events.slice(0, 40),
      availableModels: v.availableModels || [],
      swarms: swarm.getSwarmsView(),
    }, null, 2) + '\n');
  } catch { /* non-fatal */ }
}

/* ---------------- settings & per-task assignment ---------------- */
export function updateSettings(patch = {}) {
  const s = state.settings;
  if (typeof patch.enabled === 'boolean') s.enabled = patch.enabled;
  if (patch.mode === 'observe' || patch.mode === 'steer') s.mode = patch.mode;
  if (patch.lang === 'auto' || patch.lang === 'de' || patch.lang === 'en') s.lang = patch.lang;
  const num = (v, lo, hi, d) => { const n = Number(v); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.round(n))) : d; };
  if (patch.intervalSec !== undefined) s.intervalSec = num(patch.intervalSec, 10, 600, s.intervalSec);
  if (patch.graceSec !== undefined) s.graceSec = num(patch.graceSec, 5, 3600, s.graceSec);
  if (patch.cooldownSec !== undefined) s.cooldownSec = num(patch.cooldownSec, 30, 7200, s.cooldownSec);
  if (patch.maxNudges !== undefined) s.maxNudges = num(patch.maxNudges, 1, 50, s.maxNudges);
  if (patch.compactUnit === 'percent' || patch.compactUnit === 'tokens') s.compactUnit = patch.compactUnit;
  if (patch.compactValue !== undefined) {
    s.compactValue = s.compactUnit === 'tokens'
      ? num(patch.compactValue, 10000, 2000000, 400000)
      : num(patch.compactValue, 10, 99, 70);
  }
  if (patch.compactCooldownSec !== undefined) s.compactCooldownSec = num(patch.compactCooldownSec, 60, 7200, s.compactCooldownSec);
  if (typeof patch.continueAfterCompact === 'boolean') s.continueAfterCompact = patch.continueAfterCompact;
  if (typeof patch.archiveAfterCompact === 'boolean') s.archiveAfterCompact = patch.archiveAfterCompact;
  if (patch.compactorEngine === 'gemini' || patch.compactorEngine === 'local' || patch.compactorEngine === 'auto') {
    s.compactorEngine = patch.compactorEngine;
  }
  if (patch.compactorModel !== undefined && ag.isAllowedAgModel(patch.compactorModel)) {
    s.compactorModel = String(patch.compactorModel).trim();
  }
  if (patch.compactMaxRefineRounds !== undefined) {
    s.compactMaxRefineRounds = num(patch.compactMaxRefineRounds, 1, 3, s.compactMaxRefineRounds);
  }
  if (patch.contextLimitMode === 'compaction' || patch.contextLimitMode === 'native') s.contextLimitMode = patch.contextLimitMode;
  if (ag.isAllowedAgModel(patch.advisorModel)) s.advisorModel = String(patch.advisorModel).trim();
  if (patch.advisorCooldownSec !== undefined) s.advisorCooldownSec = num(patch.advisorCooldownSec, 60, 7200, s.advisorCooldownSec);
  if (patch.maxAdvisorsPerTask !== undefined) s.maxAdvisorsPerTask = num(patch.maxAdvisorsPerTask, 0, 10, s.maxAdvisorsPerTask);
  if (typeof patch.autoWatchRunning === 'boolean') s.autoWatchRunning = patch.autoWatchRunning;
  if (typeof patch.deferIfUserReplied === 'boolean') s.deferIfUserReplied = patch.deferIfUserReplied;
  if (typeof patch.protectWorkingTasks === 'boolean') s.protectWorkingTasks = patch.protectWorkingTasks;
  const turnedOnAdvisorArchive = typeof patch.autoArchiveAdvisors === 'boolean' && patch.autoArchiveAdvisors && !s.autoArchiveAdvisors;
  if (typeof patch.autoArchiveAdvisors === 'boolean') s.autoArchiveAdvisors = patch.autoArchiveAdvisors;
  if (typeof patch.finishedReviewAutoArchive === 'boolean') s.finishedReviewAutoArchive = patch.finishedReviewAutoArchive;
  if (typeof patch.finishedReviewProtectPinned === 'boolean') s.finishedReviewProtectPinned = patch.finishedReviewProtectPinned;
  if (typeof patch.finishedReviewAskTask === 'boolean') s.finishedReviewAskTask = patch.finishedReviewAskTask;
  if (typeof patch.commCheckEnabled === 'boolean') s.commCheckEnabled = patch.commCheckEnabled;
  if (patch.commCheckIntervalSec !== undefined) s.commCheckIntervalSec = num(patch.commCheckIntervalSec, 60, 3600, s.commCheckIntervalSec);
  if (typeof patch.globalInstructions === 'string') s.globalInstructions = patch.globalInstructions.slice(0, 4000);
  addEvent('settings', '', '', L(
    `Einstellungen: ${s.enabled ? 'aktiv' : 'pausiert'}, Modus ${s.mode === 'steer' ? 'Steuern' : 'Nur beobachten'}`,
    `Settings: ${s.enabled ? 'active' : 'paused'}, mode ${s.mode === 'steer' ? 'Steer' : 'Observe only'}`
  ));
  saveState();
  restartTimers();
  writeSnapshot();
  if (turnedOnAdvisorArchive && s.enabled) {
    setTimeout(() => { tick({ force: true }).catch(() => {}); }, 50);
  }
  return state.settings;
}

export function setTask(id, patch = {}, titleHint = '') {
  if (!UUID_RE.test(String(id))) throw new Error(L('Ungueltige Task-ID.', 'Invalid task ID.'));
  const cached = listCache.items.find((c) => c.id === id);
  const prev = state.tasks[id];
  const t = prev || {
    id, title: titleHint || cached?.title || id, watch: false, keepAlive: false, autoCompact: false,
    askOnStop: false, spawnAdvisor: false,
    compactUnit: '', compactValue: null, compacts: 0, lastCompactAt: null,
    compactPending: false, compactQueuedBy: '', compactResumeAfter: Boolean(state.settings.continueAfterCompact), awaitingCompactResume: false, resumedCheckpointIndex: null, lastCompactCheckpointIndex: null, compactUnsupported: false,
    diagState: '', diagAskedUpdateTime: null, advisorId: '', advisorIds: [], advisorTargetId: '', advisorModel: '', lastAdvisorAt: null, advisorForUpdateTime: null, advisorsSpawned: 0,
    instructions: '', addedAt: nowIso(), status: '', note: '', nudges: 0, needsAttention: false,
    lastRunState: cached?.runState || '', lastUpdateTime: cached?.updateTime || null,
  };
  if (titleHint && (!t.title || t.title === id)) t.title = titleHint;
  const wasKeep = t.keepAlive;
  const wasCompact = Boolean(t.autoCompact);
  const wasAsk = Boolean(t.askOnStop);
  const wasAdv = Boolean(t.spawnAdvisor);
  if (typeof patch.watch === 'boolean') t.watch = patch.watch;
  if (typeof patch.keepAlive === 'boolean') t.keepAlive = patch.keepAlive;
  if (typeof patch.autoCompact === 'boolean') t.autoCompact = patch.autoCompact;
  if (typeof patch.askOnStop === 'boolean') t.askOnStop = patch.askOnStop;
  if (typeof patch.spawnAdvisor === 'boolean') t.spawnAdvisor = patch.spawnAdvisor;
  if (typeof patch.compactResumeAfter === 'boolean') t.compactResumeAfter = patch.compactResumeAfter;
  if (typeof patch.compactPending === 'boolean') {
    t.compactPending = patch.compactPending;
    t.compactQueuedBy = patch.compactPending ? (t.compactQueuedBy || 'manual') : '';
  }
  if (patch.compactUnit === '' || patch.compactUnit === 'percent' || patch.compactUnit === 'tokens') t.compactUnit = patch.compactUnit;
  if (patch.compactValue === null || patch.compactValue === '') t.compactValue = null;
  else if (patch.compactValue !== undefined) {
    const effUnit = t.compactUnit || state.settings.compactUnit || 'percent';
    const n = Number(patch.compactValue);
    if (Number.isFinite(n)) {
      t.compactValue = effUnit === 'tokens' ? Math.min(2000000, Math.max(10000, Math.round(n))) : Math.min(99, Math.max(10, Math.round(n)));
    }
  }
  if (patch.advisorModel === '' || patch.advisorModel === null) t.advisorModel = '';
  else if (patch.advisorModel !== undefined && ag.isAllowedAgModel(patch.advisorModel)) t.advisorModel = String(patch.advisorModel).trim();
  if (typeof patch.instructions === 'string') t.instructions = patch.instructions.slice(0, 4000);
  if ((t.keepAlive || t.autoCompact || t.askOnStop || t.spawnAdvisor) && !t.watch) t.watch = true;
  if ((t.keepAlive && !wasKeep) || (t.askOnStop && !wasAsk) || (t.spawnAdvisor && !wasAdv)) {
    t.nudges = 0; clearAttention(t); t.judgedUpdateTime = null;
  }
  if (!t.watch && !t.keepAlive && !t.autoCompact && !t.askOnStop && !t.spawnAdvisor && !t.compactPending && !t.awaitingCompactResume && !t.instructions.trim() && !(t.advisorModel || '')) {
    manualReleaseUntil.set(id, Date.now() + 30 * 60 * 1000);
    if (prev) { delete state.tasks[id]; addEvent('unassigned', id, t.title, L('Task wird nicht mehr verwaltet.', 'Task released from supervision.')); }
  } else {
    manualReleaseUntil.delete(id);
    state.tasks[id] = t;
    if (!prev || wasKeep !== t.keepAlive || wasCompact !== t.autoCompact || wasAsk !== t.askOnStop || wasAdv !== t.spawnAdvisor || (typeof patch.watch === 'boolean')) {
      const parts = [];
      if (t.watch) parts.push(L('Beobachten', 'Watch'));
      if (t.keepAlive) parts.push(L('Am Laufen halten', 'Keep running'));
      if (t.autoCompact) parts.push('Autocompact');
      if (t.askOnStop) parts.push(L('Bei Stopp nachfragen', 'Ask on stop'));
      if (t.spawnAdvisor) parts.push(L('Berater-Task starten', 'Spawn advisor'));
      const instrLbl = t.instructions.trim() ? L(' Â· mit Anweisungen', ' Â· with instructions') : '';
      addEvent('assigned', id, t.title, (parts.join(' + ') + instrLbl).trim() || L('Nur Anweisungen gespeichert', 'Instructions saved'));
    }
  }
  saveState();
  writeSnapshot();
  return superviseFields(state.tasks[id]);
}

export function bulkSet(ids, patch) {
  const out = [];
  for (const id of ids || []) {
    try { setTask(id, patch); out.push(id); } catch { /* skip invalid */ }
  }
  return out;
}

export function resetTask(id) {
  const t = state.tasks[id];
  if (!t) return false;
  t.nudges = 0; t.sendFailures = 0; clearAttention(t); t.note = ''; t.judgedUpdateTime = null; t.status = '';
  t.diagState = ''; t.diagAskedUpdateTime = null; t.advisorForUpdateTime = null;
  t.advisorsSpawned = 0; t.advisorIds = []; t.compactUnsupported = false; t.lastCompactCheckpointIndex = null;
  t.compactPending = false; t.compactQueuedBy = ''; t.awaitingCompactResume = false; t.compactMode = ''; t.compactFocusInstructions = ''; t.compactForceRollover = false;
  addEvent('reset', id, t.title, L('ZÃ¤hler und Aufmerksamkeits-Flag zurÃ¼ckgesetzt.', 'Counter and attention flag reset.'));
  saveState(); writeSnapshot();
  return true;
}

export async function renameTask(id, title) {
  if (!UUID_RE.test(String(id))) throw new Error(L('Ungueltige Task-ID.', 'Invalid task ID.'));
  const cleanTitle = String(title || '').trim().slice(0, 200);
  if (!cleanTitle) throw new Error(L('Neuer Titel darf nicht leer sein.', 'New title cannot be empty.'));
  await ag.renameConversation(id, cleanTitle);
  const c = listCache.items.find((x) => x.id === id);
  if (c) c.title = cleanTitle;
  if (state.tasks[id]) state.tasks[id].title = cleanTitle;
  addEvent('rename', id, cleanTitle, L(`Task umbenannt in â€ž${cleanTitle}â€œ.`, `Renamed task to "${cleanTitle}".`));
  saveState(); writeSnapshot();
  return { id, title: cleanTitle };
}

function isNotFoundError(err) {
  const msg = String(err?.message || err || '');
  return /\bHTTP\s*404\b|not_found|not found in any store|file does not exist/i.test(msg);
}

function purgeTaskState(id) {
  listCache.items = listCache.items.filter((x) => x.id !== id);
  if (state.tasks[id]) delete state.tasks[id];
  if (state.audits?.[id]) delete state.audits[id];
  manualReleaseUntil.delete(id);
  for (const t of Object.values(state.tasks || {})) {
    if (t && t.advisorId === id) {
      t.advisorId = '';
    }
  }
}

export async function archiveTasks(ids = []) {
  const unique = [...new Set((ids || []).map((x) => String(x || '').trim()).filter((x) => UUID_RE.test(x)))];
  const archived = [];
  const failed = [];
  for (const id of unique) {
    try {
      await ag.archiveConversation(id);
    } catch (err) {
      if (!isNotFoundError(err)) {
        failed.push({ id, error: String(err?.message || err) });
        continue;
      }
    }
    purgeTaskState(id);
    archived.push(id);
  }
  if (archived.length) {
    addEvent('archive', archived[0], '', L(
      `${archived.length} Task(s) aus der Seitenleiste archiviert.`,
      `Archived ${archived.length} task(s) from sidebar.`
    ));
    saveState(); writeSnapshot();
  }
  return { archived, failed };
}

export async function deleteTasks(ids = []) {
  const unique = [...new Set((ids || []).map((x) => String(x || '').trim()).filter((x) => UUID_RE.test(x)))];
  const deleted = [];
  const failed = [];
  for (const id of unique) {
    try {
      await ag.deleteConversation(id);
    } catch (err) {
      if (!isNotFoundError(err)) {
        failed.push({ id, error: String(err?.message || err) });
        continue;
      }
    }
    purgeTaskState(id);
    deleted.push(id);
  }
  if (deleted.length) {
    addEvent('delete', deleted[0], '', L(
      `${deleted.length} Task(s) endgÃ¼ltig gelÃ¶scht.`,
      `Permanently deleted ${deleted.length} task(s).`
    ));
    saveState(); writeSnapshot();
  }
  return { deleted, failed };
}

export async function auditTasksWithLocalAi(ids = [], { source = 'ui', maxBatch = 15, force = false } = {}) {
  const ep = ctx?.getModelEndpoint ? ctx.getModelEndpoint() : { host: '127.0.0.1', port: 8080, cloudFallback: null };
  const modelStatus = await probeLocalModel(ep.host, ep.port, 2500, ep.cloudFallback, { localEnabled: ep.localEnabled !== false });
  if (!modelStatus?.enabled) {
    throw new Error(L(
      `Kein lokales Modell auf Port ${ep.port} aktiv â€“ bitte zuerst lokales Modell starten.`,
      `No local model active on Port ${ep.port} â€” please start your local model first.`
    ));
  }
  if (!listCache.items.length) {
    await refreshListBg(true);
  }
  if (!state.audits || typeof state.audits !== 'object') state.audits = {};

  const requested = [...new Set((ids || []).map((x) => String(x || '').trim()).filter((x) => UUID_RE.test(x)))];
  const byId = new Map(listCache.items.map((c) => [c.id, c]));
  const limit = Math.max(1, Math.min(Number(maxBatch) || 15, 30));

  let candidates = [];
  let remaining = 0;
  if (requested.length) {
    candidates = requested
      .map((id) => byId.get(id))
      .filter((c) => c && !c.archived && !isTempCompactor(c) && c.runState !== 'running');
  } else {
    const pool = listCache.items.filter((c) => c && !c.archived && !c.pinned && !isTempCompactor(c) && c.runState !== 'running');
    const needAudit = pool.filter((c) => {
      if (force) return true;
      const a = state.audits[c.id];
      return !a || (a.updateTime && c.updateTime && a.updateTime !== c.updateTime);
    });
    candidates = needAudit.slice(0, limit);
    remaining = Math.max(0, needAudit.length - candidates.length);
  }

  const results = [];
  const counts = { verified_done: 0, incomplete: 0, unclear: 0 };
  const verifiedIds = [];
  const langKey = activeLang();
  const sysPrompt = langKey === 'en'
    ? 'You strictly audit completed AI chat transcripts. Compare the user\'s original goal with the final agent output and return ONLY valid JSON.'
    : 'Du pruefst sachlich abgeschlossene KI-Chat-Transkripte. Vergleiche das urspruengliche Benutzerziel mit dem letzten Stand und gib NUR gueltiges JSON zurueck.';

  let cursor = 0;
  async function worker() {
    while (cursor < candidates.length) {
      const idx = cursor++;
      const c = candidates[idx];
      const dg = ag.digestTranscript(c.id);
      const activeWork = getActiveWorkForTask(c.id, { digest: dg, knownConversations: listCache.items, useCache: true });
      const goal = ag.readOriginalGoal(c.id, { maxChars: 500, stripEnvelope: true });
      const rawFullLast = ag.resolveLastPlannerText(c.id, dg);
      const incomplete = dg.lastTextTruncated
        ? ag.detectIncompleteSignals(rawFullLast, {
            checklistState: dg.checklistState,
            checklistStepIndex: dg.checklistStepIndex,
            lastHumanPromptStepIndex: dg.lastHumanPromptStepIndex,
          })
        : (dg.incomplete || ag.detectIncompleteSignals(rawFullLast, {
            checklistState: dg.checklistState,
            checklistStepIndex: dg.checklistStepIndex,
            lastHumanPromptStepIndex: dg.lastHumanPromptStepIndex,
          }));

      let verdict = 'unclear';
      let recommend = 'keep';
      let reason = L('Zu wenig Transkript-Daten fuer ein klares Urteil.', 'Not enough transcript data for a clear verdict.');

      if (activeWork.active || dg.hasActiveBgWork || dg.hasActiveTimer) {
        verdict = 'incomplete';
        recommend = 'keep';
        reason = clip(activeWork.active ? formatActiveWorkNote(activeWork) : L('Aktiver Timer oder Hintergrund-Task erkannt.', 'Active timer or background task detected.'), 160);
      } else if (!dg.found && !goal) {
      } else {
        const replyExcerpt = ag.clipHeadTail(rawFullLast, 2400, { headChars: 600, tailChars: 1750 });
        const userMsg = [
          `Title: ${clip(c.title, 180)}`,
          `RunState: ${c.runState}, DeterministicTranscriptVerdict: ${dg.verdict}, ActiveBgWork: ${Boolean(dg.hasActiveBgWork)}`,
          `OriginalUserGoal: ${goal || '(unknown)'}`,
          incomplete.openChecklistItems?.length ? `OpenChecklist: ${incomplete.openChecklistItems.slice(0, 5).map((x) => `[${x.status}] ${x.title}`).join('; ')}` : '',
          `PriorSteps:\n${(dg.priorLines || []).slice(0, 4).join('\n') || '(none)'}`,
          `LastAgentReply:\n${replyExcerpt || '(none)'}`,
          '',
          `Return ONLY JSON: {"verdict":"verified_done"|"incomplete"|"unclear","recommend":"archive"|"continue"|"keep","reason":"<max 140 chars in ${langKey === 'en' ? 'English' : 'German'}>"}`,
          'Rules: Use verified_done ONLY if the original goal appears genuinely fulfilled with NO open blockers, errors, open checklist items, or "Next Push / Next Steps / Remaining / Next Targets" sections. An intermediate wave/milestone report listing next steps is incomplete.',
        ].filter(Boolean).join('\n');
        try {
          const raw = await chatLocal(
            modelStatus,
            [{ role: 'system', content: sysPrompt }, { role: 'user', content: userMsg }],
            { maxTokens: 32768, temperature: 0.1, timeoutMs: 90000 }
          );
          const parsed = extractJson(raw);
          if (parsed && typeof parsed === 'object') {
            if (['verified_done', 'incomplete', 'unclear'].includes(parsed.verdict)) verdict = parsed.verdict;
            if (['archive', 'continue', 'keep'].includes(parsed.recommend)) recommend = parsed.recommend;
            if (typeof parsed.reason === 'string' && parsed.reason.trim()) reason = clip(parsed.reason, 160);
          }
        } catch (err) {
          verdict = 'unclear';
          recommend = 'keep';
          reason = clip(String(err?.message || err), 160);
        }
      }

      if (dg.hasActiveBgWork || dg.hasActiveTimer) verdict = 'incomplete';
      if (verdict === 'verified_done' && incomplete.strong) {
        const sigText = incomplete.signals.slice(0, 2).map((x) => x.detail).join('; ');
        verdict = 'incomplete';
        recommend = 'continue';
        reason = clip(L(`Noch offene Schritte erkannt: ${sigText}`, `Remaining work detected: ${sigText}`), 160);
      }
      counts[verdict] += 1;
      if (verdict === 'verified_done' && !c.pinned && c.runState !== 'running') {
        verifiedIds.push(c.id);
      }

      const record = {
        verdict,
        recommend,
        reason,
        by: modelStatus.model_id,
        at: nowIso(),
        updateTime: c.updateTime || '',
      };
      state.audits[c.id] = record;
      results[idx] = { id: c.id, title: c.title, ...record };
    }
  }

  const concurrency = Math.min(3, Math.max(1, candidates.length));
  await Promise.all(Array.from({ length: concurrency }, () => worker()));

  if (candidates.length) {
    addEvent('audit', '', '', L(
      `KI-Abschlusspruefung (${modelStatus.model_id}, ${source}): ${counts.verified_done} sicher fertig, ${counts.incomplete} noch offen, ${counts.unclear} unklar.`,
      `Local AI audit (${modelStatus.model_id}, ${source}): ${counts.verified_done} verified done, ${counts.incomplete} incomplete, ${counts.unclear} unclear.`
    ));
    saveState();
    writeSnapshot();
  }

  return {
    ok: true,
    model: modelStatus.model_id,
    audited: results.length,
    remaining,
    counts,
    verifiedIds,
    results,
  };
}

/* ---------------- Finished-task review (read transcript first, ask the task only when unsure) ---------------- */
function emptyFinishedReview() {
  return { running: false, phase: '', startedAt: null, finishedAt: null, total: 0, done: 0, asked: 0, answered: 0, results: [], archived: [], skippedPinned: [], error: '', summary: '' };
}
let finishedReview = emptyFinishedReview();
export function getFinishedReviewStatus() {
  return { ...finishedReview, results: finishedReview.results.map((r) => ({ ...r })), archived: [...finishedReview.archived], skippedPinned: [...finishedReview.skippedPinned] };
}

function finishedReviewQuestion() {
  return L(
    'Kurze Statusfrage von AntiDottie (bitte NICHT weiterarbeiten, nur antworten): Ist in diesem Task noch etwas offen? Antworte in der ersten Zeile exakt mit `AD_OPEN_STATUS: NOTHING_OPEN` oder `AD_OPEN_STATUS: OPEN` und liste bei OPEN darunter die offenen Punkte als Stichpunkte.',
    'Short status question from AntiDottie (please do NOT continue working, just answer): Is anything still open in this task? Answer in the first line with exactly `AD_OPEN_STATUS: NOTHING_OPEN` or `AD_OPEN_STATUS: OPEN` and, if OPEN, list the open points as bullets below.'
  );
}

function parseFinishedReviewAnswer(text) {
  const s = String(text || '');
  if (/AD_OPEN_STATUS:\s*NOTHING_OPEN/i.test(s)) return { open: false, points: [] };
  const m = s.match(/AD_OPEN_STATUS:\s*OPEN/i);
  if (m) {
    const after = s.slice(m.index + m[0].length);
    const points = after.split(/\r?\n/).filter((ln) => /^\s*(?:[-*•]|\d+\.)\s+\S/.test(ln)).map((ln) => clip(ln.replace(/^\s*(?:[-*•]|\d+\.)\s+/, '').trim(), 160)).slice(0, 10);
    return { open: true, points };
  }
  return null;
}

async function classifyFinishedAnswerWithAi(text) {
  try {
    const ep = ctx?.getModelEndpoint ? ctx.getModelEndpoint() : { host: '127.0.0.1', port: 8080, cloudFallback: null };
    const ms = await probeLocalModel(ep.host, ep.port, 2500, ep.cloudFallback, { localEnabled: ep.localEnabled !== false });
    if (!ms?.enabled) return null;
    const raw = await chatLocal(ms, [
      { role: 'system', content: 'Decide from the agent answer whether any work is still open. Return ONLY JSON {"open":true|false,"points":["..."]}.' },
      { role: 'user', content: clip(String(text || ''), 6000) },
    ], { maxTokens: 32768, temperature: 0.1, timeoutMs: 90000 });
    const j = extractJson(raw);
    if (j && typeof j.open === 'boolean') return { open: j.open, points: (Array.isArray(j.points) ? j.points : []).map((x) => clip(String(x), 160)).slice(0, 10) };
  } catch { /* keep unclear */ }
  return null;
}

export function startFinishedReview(opts = {}) {
  if (finishedReview.running) return getFinishedReviewStatus();
  finishedReview = { ...emptyFinishedReview(), running: true, phase: 'reading', startedAt: nowIso() };
  runFinishedReview(opts).catch((err) => {
    finishedReview.error = String(err?.message || err);
  }).finally(() => {
    finishedReview.running = false;
    finishedReview.phase = 'done';
    finishedReview.finishedAt = nowIso();
    try { saveState(); writeSnapshot(); } catch { /* non-fatal */ }
  });
  return getFinishedReviewStatus();
}

async function runFinishedReview({ autoArchive = false, protectPinned = true, askTask = true, pollMs = 10000, askTimeoutMs = 600000, maxAsk = 10 } = {}) {
  if (!listCache.items.length) await refreshListBg(true);
  const byId = new Map(listCache.items.map((c) => [c.id, c]));
  const candidates = listCache.items.filter((c) => c && !c.archived && !isTempCompactor(c) && c.runState !== 'running'
    && !getActiveWorkForTask(c.id, { knownConversations: listCache.items, useCache: true }).active);
  finishedReview.total = candidates.length;
  const results = finishedReview.results;
  const find = (id) => results.find((r) => r.id === id);

  // Phase 1: the local AI reads each transcript and decides
  for (let i = 0; i < candidates.length; i += 10) {
    const chunk = candidates.slice(i, i + 10).map((c) => c.id);
    const res = await auditTasksWithLocalAi(chunk, { source: 'finished-review', force: true });
    for (const r of res.results || []) {
      if (!r) continue;
      results.push({ id: r.id, title: r.title, verdict: r.verdict, reason: r.reason || '', source: 'transcript', openPoints: [], askState: '', archived: false, pinnedProtected: false, pinned: Boolean(byId.get(r.id)?.pinned) });
    }
    finishedReview.done = Math.min(candidates.length, i + chunk.length);
  }

  // Phase 2: only when unsure, ask the task itself
  const askedAtMs = new Map();
  if (askTask) {
    finishedReview.phase = 'asking';
    const pending = new Map();
    const unsure = results.filter((r) => r.verdict === 'unclear');
    for (const [n, r] of unsure.entries()) {
      if (n >= maxAsk) { r.askState = 'skipped-limit'; continue; }
      try {
        try { await refreshListBg(false); } catch { /* use cache */ }
        const c = listCache.items.find((x) => x.id === r.id) || byId.get(r.id);
        const aw = getActiveWorkForTask(r.id, { knownConversations: listCache.items, useCache: false });
        if (!c || c.runState === 'running' || aw.active) { r.askState = 'skipped'; continue; }
        const guard = await shouldDeferAutoPostForUserReply(r.id, state.tasks[r.id]);
        if (guard.defer) { r.askState = 'skipped'; r.reason = clip(String(guard.reason || r.reason), 160); continue; }
        const tail = ag.readTranscriptTail(r.id, 1);
        const last = tail?.steps?.[tail.steps.length - 1];
        const afterIdx = Number(last?.step_index ?? -1);
        await ag.sendAsUser(r.id, safeMessage(finishedReviewQuestion() + FOOTER[activeLang()]));
        askedAtMs.set(r.id, Date.now());
        pending.set(r.id, afterIdx);
        r.askState = 'asked';
        finishedReview.asked += 1;
        addEvent('discuss', r.id, r.title, L('Abschluss-Review: Task gefragt, ob noch etwas offen ist.', 'Finished review: asked the task whether anything is still open.'));
      } catch (err) {
        r.askState = 'skipped';
        r.reason = clip(String(err?.message || err), 160);
      }
    }
    const deadline = Date.now() + askTimeoutMs;
    while (pending.size && Date.now() < deadline) {
      await sleepMs(pollMs);
      for (const [id, afterIdx] of [...pending.entries()]) {
        let conv = null;
        try { conv = await ag.getConversation(id); } catch { /* retry */ }
        const reply = ag.readLatestPlannerResponse(id, afterIdx);
        if (!(conv?.runState === 'idle' && reply?.content)) continue;
        pending.delete(id);
        const r = find(id);
        let parsed = parseFinishedReviewAnswer(reply.content);
        if (!parsed) parsed = await classifyFinishedAnswerWithAi(reply.content);
        if (!parsed) { r.askState = 'answered-unclear'; r.reason = clip(reply.content, 160); continue; }
        finishedReview.answered += 1;
        r.askState = 'answered';
        r.source = 'task';
        r.verdict = parsed.open ? 'incomplete' : 'verified_done';
        r.openPoints = parsed.points;
        r.reason = parsed.open ? clip(parsed.points.slice(0, 3).join(' Â· ') || L('Task meldet offene Punkte.', 'Task reports open points.'), 160) : L('Task bestÃ¤tigt: nichts offen.', 'Task confirms: nothing open.');
        if (!state.audits || typeof state.audits !== 'object') state.audits = {};
        state.audits[id] = { verdict: r.verdict, recommend: parsed.open ? 'continue' : 'archive', reason: r.reason, by: 'task-answer', at: nowIso(), updateTime: byId.get(id)?.updateTime || '' };
      }
    }
    for (const id of pending.keys()) find(id).askState = 'timeout';
  }

  // Phase 3: optional archiving
  if (autoArchive) {
    finishedReview.phase = 'archiving';
    const ids = [];
    for (const r of results) {
      if (r.verdict !== 'verified_done') continue;
      const c = listCache.items.find((x) => x.id === r.id) || byId.get(r.id);
      if (!c || c.archived || c.runState === 'running') continue;
      if (getActiveWorkForTask(r.id, { knownConversations: listCache.items, useCache: false }).active) continue;
      if (r.source === 'task') {
        const at = askedAtMs.get(r.id) || 0;
        const lh = ag.inspectUserReplyState(r.id, { maxSteps: 60 });
        if (lh?.lastHumanAt && Date.parse(lh.lastHumanAt) > at) continue;
      }
      if (protectPinned && (r.pinned || c.pinned)) { r.pinnedProtected = true; finishedReview.skippedPinned.push(r.id); continue; }
      ids.push(r.id);
    }
    if (ids.length) {
      const out = await archiveTasks(ids);
      for (const id of out.archived || []) { const r = find(id); if (r) r.archived = true; finishedReview.archived.push(id); }
    }
  }

  const cnt = (v) => results.filter((r) => r.verdict === v).length;
  finishedReview.summary = L(
    `${results.length} geprÃ¼ft Â· ${cnt('incomplete')} offen Â· ${cnt('unclear')} unklar Â· ${finishedReview.asked} gefragt/${finishedReview.answered} beantwortet Â· ${finishedReview.archived.length} archiviert Â· ${finishedReview.skippedPinned.length} angepinnt geschÃ¼tzt`,
    `${results.length} reviewed Â· ${cnt('incomplete')} open Â· ${cnt('unclear')} unclear Â· ${finishedReview.asked} asked/${finishedReview.answered} answered Â· ${finishedReview.archived.length} archived Â· ${finishedReview.skippedPinned.length} pinned protected`
  );
  addEvent('audit', '', '', finishedReview.summary);
}
/* ---------------- AG actions ---------------- */
function safeMessage(text) {
  const m = String(text ?? '').trim();
  return m.startsWith('-') ? `â€º ${m}` : m;
}

export async function sendMessage(id, message, { source = 'ui', model = '' } = {}) {
  if (!UUID_RE.test(String(id))) throw new Error(L('Ungueltige Task-ID.', 'Invalid task ID.'));
  const msg = String(message || '').trim();
  if (!msg) throw new Error(L('Nachricht ist leer.', 'Message is empty.'));
  if (source !== 'ui' && state.settings.mode !== 'steer') throw new Error(L('Modus â€žNur beobachtenâ€œ: Senden ist gesperrt.', 'Observe-only mode: sending messages is disabled.'));
  // Never pass literal "/compact" through agentapi send-message (Antigravity only parses slash commands in the UI composer).
  // Intercept and route directly through AntiDottie's Smart Compaction engine.
  const slashCompact = msg.match(/^\/compact(?:\s+([\s\S]*))?$/i);
  if (slashCompact) {
    const focus = String(slashCompact[1] || '').trim();
    return compactTask(id, {
      source,
      continueAfter: focus ? true : null,
      focusInstructions: focus,
    });
  }
  const sendOpts = model && ag.isAllowedAgModel(model) ? { model: String(model).trim() } : {};
  const res = await ag.sendAsUser(id, safeMessage(msg), sendOpts);
  const t = state.tasks[id];
  const title = t?.title || listCache.items.find((c) => c.id === id)?.title || id;
  addEvent('message', id, title, L(`Nachricht gesendet (${source}): ${clip(msg, 300)}`, `Message sent (${source}): ${clip(msg, 300)}`));
  saveState(); writeSnapshot();
  return res;
}

export function exceedsCompactLimit(task, ctxUsage) {
  if (!ctxUsage || !ctxUsage.tokens || ctxUsage.compactedAfterLastPlanner) return { exceeded: false };
  const unit = task?.compactUnit || state?.settings?.compactUnit || 'percent';
  const rawVal = task?.compactValue || state?.settings?.compactValue;
  const value = Number(rawVal || (unit === 'tokens' ? 400000 : 70));
  const exceeded = unit === 'tokens' ? ctxUsage.tokens >= value : ctxUsage.pct >= value;
  return { exceeded, unit, value };
}

export function continueAfterCompactMessage(task, focusInstructions = '') {
  const parts = [L(
    'Der Kontext wurde komprimiert. Bitte fahre nahtlos mit deiner aktuellen Aufgabe dort fort, wo du aufgehÃ¶rt hast.',
    'Context has been compacted. Please continue seamlessly with your current task where you left off.'
  )];
  if (String(focusInstructions || '').trim()) {
    parts.push(`${L('Fokus fÃ¼r die Fortsetzung', 'Continuation focus')}:\n${String(focusInstructions).trim()}`);
  }
  if (task?.instructions?.trim()) parts.push(`${L('Vorgaben des Benutzers', 'User instructions')}:\n${task.instructions.trim()}`);
  if (state?.settings?.globalInstructions?.trim()) parts.push(`${L('Allgemeine Vorgaben', 'Global instructions')}:\n${state.settings.globalInstructions.trim()}`);
  return parts.join('\n\n');
}

export function shouldContinueAfterCompact(task, conv, explicitFlag = null) {
  if (typeof explicitFlag === 'boolean') return explicitFlag;
  const pref = typeof task?.compactResumeAfter === 'boolean'
    ? task.compactResumeAfter
    : Boolean(state?.settings?.continueAfterCompact ?? true);
  if (!pref) return false;
  if (conv?.runState === 'running' || Boolean(task?.keepAlive)) return true;
  const digest = ag.digestTranscript(task?.id || conv?.id);
  return digest.verdict !== 'finished' || Boolean(digest.incomplete?.strong);
}

export function nextRolloverTitle(rawTitle) {
  const clean = String(rawTitle || '').trim() || 'Task';
  const partMatch = clean.match(/^(.*?)\s*(?:\[Part\s+(\d+)\]|\(Part\s+(\d+)\)|\[Teil\s+(\d+)\]|\(Teil\s+(\d+)\))\s*$/i);
  const nextNum = partMatch
    ? (Number(partMatch[2] || partMatch[3] || partMatch[4] || partMatch[5] || 1) + 1)
    : 2;
  const base = (partMatch ? partMatch[1] : clean).trim();
  const suffix = ` [Part ${nextNum}]`;
  const maxBase = Math.max(20, 200 - suffix.length);
  const trimmedBase = base.length > maxBase ? `${base.slice(0, maxBase - 1).trim()}â€¦` : base;
  return `${trimmedBase}${suffix}`;
}

function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function extractTaggedBlock(text, tagName) {
  const raw = String(text || '');
  const re = new RegExp(`<${tagName}>\\s*([\\s\\S]*?)\\s*<\\/${tagName}>`, 'i');
  const m = raw.match(re);
  return m ? m[1].trim() : '';
}

export function buildEvidenceDossier(id, conv, task, snap, ctxUsage, { chosenModel = '', focusInstructions = '' } = {}) {
  const title = task?.title || conv?.title || id;
  const rawProj = String(conv?.projectId || '').trim();
  const effProject = rawProj && rawProj !== 'outside-of-project' ? rawProj : 'outside-of-project';
  const effEnv = effProject !== 'outside-of-project' ? String(conv?.environmentId || '').trim() : '';
  const effModel = chosenModel || ctxUsage?.model || snap?.latestModel || 'default';
  const supMode = state?.settings?.mode === 'steer' ? 'steer' : 'observe';
  const flags = [
    task?.keepAlive ? 'keepAlive' : '',
    task?.autoCompact ? 'autoCompact' : '',
    task?.askOnStop ? 'askOnStop' : '',
    task?.spawnAdvisor ? 'spawnAdvisor' : '',
  ].filter(Boolean);

  const parts = [
    `# Ground-Truth Session Evidence Dossier`,
    `- Task Title: ${title}`,
    `- Original Conversation ID: ${id}`,
    `- Project: ${effProject}${effEnv ? ` | Environment: ${effEnv}` : ''}`,
    `- Model: ${effModel}`,
    `- Supervision Mode: ${supMode}${flags.length ? ` | Flags: ${flags.join(', ')}` : ''}`,
    `- Plan Mode Active: ${snap?.planModeActive ? 'YES' : 'NO'}`,
    snap?.workingDirs?.length ? `- Working Folders: ${snap.workingDirs.join(', ')}` : '',
    snap?.settingsChanges?.length ? `- Recorded Settings Changes: ${snap.settingsChanges.map((x) => `${x.name} (${x.detail})`).join('; ')}` : '',
    focusInstructions ? `- Compaction Focus: ${focusInstructions}` : '',
    '',
    `## Original Goal`,
    snap?.originalGoal || '(see recent user requests)',
  ];

  if (snap?.recentUserPrompts?.length) {
    parts.push('', '## Chronological User Requests');
    snap.recentUserPrompts.forEach((p, i) => parts.push(`${i + 1}. ${p}`));
  }
  if (snap?.checklistState?.length) {
    parts.push('', '## Live Checklist State');
    for (const st of snap.checklistState) {
      parts.push(`- [${st.status}] ${st.title}`);
    }
  }
  if (snap?.editedFiles?.length) {
    parts.push('', '## Edited / Created Files');
    for (const f of snap.editedFiles) parts.push(`- ${f}`);
  }
  if (snap?.touchedFiles?.length) {
    parts.push('', '## Referenced / Read Files');
    for (const f of snap.touchedFiles.slice(-15)) parts.push(`- ${f}`);
  }
  if (snap?.keyCommands?.length) {
    parts.push('', '## Recent Shell Commands & Results');
    for (const c of snap.keyCommands) {
      const codeStr = c.exitCode !== null && c.exitCode !== undefined ? ` [exit ${c.exitCode}]` : '';
      const cwdStr = c.cwd ? ` (cwd: ${c.cwd})` : '';
      const errStr = c.errorSnippet ? ` -> ERROR: ${c.errorSnippet}` : '';
      parts.push(`- \`${c.command}\`${cwdStr}${codeStr}${errStr}`);
    }
  }
  if (snap?.openErrors?.length) {
    parts.push('', '## Recent / Open Errors');
    for (const e of snap.openErrors) parts.push(`- ${e}`);
  }
  if (snap?.artifactExcerpts?.length) {
    parts.push('', '## Artifact Excerpts');
    for (const a of snap.artifactExcerpts) {
      parts.push(`### ${a.name} (${a.uri})`, a.excerpt);
    }
  }
  if (snap?.scratchFiles?.length) {
    parts.push('', `## Scratch Files (${snap.scratchDirUri})`, snap.scratchFiles.join(', '));
  }
  if (snap?.latestCheckpointSummary) {
    parts.push('', '## Prior Compaction Summary', clip(snap.latestCheckpointSummary, 2500));
  }
  if (snap?.recentAgentResponses?.length) {
    parts.push('', '## Recent Agent Responses (Chronological)');
    snap.recentAgentResponses.forEach((r, i) => parts.push(`### Response ${i + 1}`, r));
  }
  if (snap?.recentTimeline?.length) {
    parts.push('', '## Recent Trajectory Timeline');
    for (const ln of snap.recentTimeline) parts.push(`- ${ln}`);
  }
  const standing = [
    task?.instructions?.trim() ? `Task Instructions:\n${task.instructions.trim()}` : '',
    state?.settings?.globalInstructions?.trim() ? `Global Instructions:\n${state.settings.globalInstructions.trim()}` : '',
  ].filter(Boolean);
  if (standing.length) {
    parts.push('', '## Standing User Instructions', standing.join('\n\n'));
  }

  const joined = parts.filter((x) => x !== undefined && x !== null).join('\n');
  return joined.length > 34000 ? `${joined.slice(0, 33999)}\nâ€¦` : joined;
}

export function auditHandoffDeterministic(draft, snap, task, focusInstructions = '') {
  const gaps = [];
  const text = String(draft || '').trim();
  if (text.length < 220) {
    gaps.push('Draft is empty or too short (< 220 chars)');
    return gaps;
  }
  if (/<truncated\s+\d+\s+bytes>/i.test(text)) {
    gaps.push('Draft contains Antigravity compact-transcript truncation marker (<truncated ... bytes>)');
  }
  // Truncation check: ends with a letter or hyphen without sentence punctuation or closing markdown
  if (/[A-Za-z0-9Ã„Ã–ÃœÃ¤Ã¶Ã¼ÃŸ-]$/.test(text) && !/(```|`|\]|\)|\.|\!|\?|\*|_)$/.test(text)) {
    const lastLine = text.split(/\r?\n/).pop() || '';
    if (lastLine.length > 40 && !/^#{1,6}\s|^[-*]\s/.test(lastLine)) {
      gaps.push('Draft appears truncated mid-sentence');
    }
  }
  const low = text.toLowerCase();
  const recentEdited = (snap?.editedFiles || []).slice(-4);
  for (const fp of recentEdited) {
    const base = path.basename(String(fp || '').replace(/\\/g, '/')).trim();
    if (base && base.length >= 3 && !low.includes(base.toLowerCase())) {
      gaps.push(`Missing edited file reference: \`${base}\``);
    }
  }
  const openItems = (snap?.checklistState || []).filter((st) => st.status === 'in_progress' || st.status === 'pending');
  for (const item of openItems.slice(0, 4)) {
    const words = String(item.title || '')
      .toLowerCase()
      .split(/[^a-z0-9Ã¤Ã¶Ã¼ÃŸ_.-]+/i)
      .filter((w) => w.length >= 4 && !['step', 'task', 'with', 'from', 'that', 'this', 'into', 'then', 'after', 'before'].includes(w));
    if (words.length && !words.some((w) => low.includes(w))) {
      gaps.push(`Missing open checklist item: "${item.title}"`);
    }
  }
  if (focusInstructions && String(focusInstructions).trim()) {
    const focusWords = String(focusInstructions)
      .toLowerCase()
      .split(/[^a-z0-9Ã¤Ã¶Ã¼ÃŸ_.-]+/i)
      .filter((w) => w.length >= 5);
    if (focusWords.length && !focusWords.some((w) => low.includes(w))) {
      gaps.push('Compaction focus instructions not reflected');
    }
  }
  return gaps;
}

async function cleanupTempCompactor(tempId) {
  if (!tempId) return;
  activeTempCompactorIds.delete(tempId);
  listCache.items = listCache.items.filter((x) => x.id !== tempId);
  if (state?.tasks?.[tempId]) delete state.tasks[tempId];
  if (state?.audits?.[tempId]) delete state.audits[tempId];
  manualReleaseUntil.delete(tempId);
  try {
    await ag.archiveConversation(tempId);
  } catch { /* non-fatal */ }
}

async function runTempGeminiTurn({
  title,
  prompt,
  model = 'pro',
  tempId = '',
  afterStepIndex = -1,
  timeoutMs = 90000,
} = {}) {
  const pollMs = Math.max(10, Number(process.env.ANTIDOTTIE_COMPACT_POLL_MS) || 1200);
  let cid = tempId;
  if (!cid) {
    const created = await ag.createConversation({
      title: String(title || 'AntiDottie Compactor').slice(0, 180),
      prompt,
      model,
      tags: ['ad-compactor'],
    });
    cid = created.id;
    if (cid) activeTempCompactorIds.add(cid);
  } else {
    activeTempCompactorIds.add(cid);
    await ag.sendAsUser(cid, prompt);
  }

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await sleepMs(pollMs);
    let convState = null;
    try {
      convState = await ag.getConversation(cid);
    } catch { /* retry until deadline */ }
    const reply = ag.readLatestPlannerResponse(cid, afterStepIndex);
    if (convState?.runState === 'idle' && reply && reply.content) {
      return {
        tempId: cid,
        text: reply.content,
        stepIndex: reply.stepIndex,
        model: reply.model || model,
      };
    }
  }
  throw new Error(`Temporary Gemini compactor timed out after ${Math.round(timeoutMs / 1000)}s`);
}

function buildProposerPrompt(dossier, isEn) {
  return [
    isEn
      ? 'You are Stage 1 (Deep Analyst & Proposal Architect) of AntiDottie\'s Multi-Stage Context Compaction pipeline.'
      : 'Du bist Stufe 1 (Tiefenanalyse & Entwurfs-Architekt) der mehrstufigen AntiDottie-Kontext-Komprimierung.',
    '',
    'CRITICAL RULES:',
    '- DO NOT call any tools, DO NOT read external files, DO NOT run shell commands, and DO NOT edit any files.',
    '- Synthesize ONLY from the Ground-Truth Session Evidence Dossier below.',
    '- NEVER drop negative constraints ("do not...", user rules, safety restrictions), exact file paths, or open bugs/tests.',
    '- Output your complete continuation handoff wrapped strictly inside `<COMPACTED_HANDOFF>` and `</COMPACTED_HANDOFF>` tags.',
    '- Include these exact 5 Markdown sections inside `<COMPACTED_HANDOFF>`:',
    '  1. `### Mission & Current Status`',
    '  2. `### Confirmed Decisions, Constraints & Safety Rules`',
    '  3. `### Completed Work & Exact File Changes`',
    '  4. `### Open Work, Errors & Verification Remaining`',
    '  5. `### Immediate Next Action Plan`',
    '',
    dossier,
  ].join('\n');
}

function buildReviewerPrompt(dossier, draft, detGaps, isEn) {
  return [
    isEn
      ? 'You are Stage 2 (Independent Fresh-Eyes Auditor & Optimizer) of AntiDottie\'s Multi-Stage Context Compaction pipeline.'
      : 'Du bist Stufe 2 (UnabhÃ¤ngiger Reviewer & Optimierer) der mehrstufigen AntiDottie-Kontext-Komprimierung.',
    '',
    'CRITICAL RULES:',
    '- DO NOT call any tools, DO NOT read external files, DO NOT run shell commands, and DO NOT edit any files.',
    '- Audit the Draft Handoff strictly against the Ground-Truth Session Evidence Dossier below.',
    '- Check for ANY omitted edited files, dropped negative constraints/safety rules, missed open checklist items, unresolved errors, vague next steps, or truncation.',
    '- First output a JSON review verdict wrapped inside `<REVIEW_JSON>` and `</REVIEW_JSON>`:',
    '  `{"approved": true|false, "score": 1-10, "missingDetails": [...], "inaccuracies": [...], "ambiguities": [...], "optimizationNotes": "..."}`',
    '- Approve (`"approved": true`, `"score": >= 8`) ONLY if the handoff is complete, accurate, concise, and lets a fresh agent resume without losing any important detail.',
    '- Second, output an optimized, review-passing version wrapped inside `<COMPACTED_HANDOFF>` and `</COMPACTED_HANDOFF>` fixing every gap you identified (keep all 5 mandatory sections).',
    detGaps.length ? `\nAutomated Deterministic Audit Findings to resolve:\n${detGaps.map((g) => `- ${g}`).join('\n')}` : '',
    '',
    '---',
    '## DRAFT HANDOFF TO REVIEW',
    draft,
    '',
    '---',
    dossier,
  ].join('\n');
}

function buildRefinePrompt(draft, review, detGaps, isEn) {
  const issues = [
    ...(Array.isArray(review?.missingDetails) ? review.missingDetails.map((x) => `Missing: ${x}`) : []),
    ...(Array.isArray(review?.inaccuracies) ? review.inaccuracies.map((x) => `Inaccuracy: ${x}`) : []),
    ...(Array.isArray(review?.ambiguities) ? review.ambiguities.map((x) => `Ambiguity: ${x}`) : []),
    ...detGaps.map((x) => `Audit gap: ${x}`),
  ];
  return [
    isEn
      ? 'Refine and optimize the `<COMPACTED_HANDOFF>` so it passes a strict final review. DO NOT call any tools.'
      : 'Ãœberarbeite und optimiere den `<COMPACTED_HANDOFF>`, sodass er das finale Review besteht. Rufe KEINE Tools auf.',
    '',
    'Issues to fix completely:',
    ...(issues.length ? issues.map((x) => `- ${x}`) : ['- Sharpen precision and ensure zero details are omitted.']),
    review?.optimizationNotes ? `\nOptimization notes: ${review.optimizationNotes}` : '',
    '',
    'Output BOTH:',
    '1. Updated `<REVIEW_JSON>{"approved":true|false,"score":1-10,"missingDetails":[],"inaccuracies":[],"ambiguities":[],"optimizationNotes":""}</REVIEW_JSON>` verifying the new version.',
    '2. Complete final `<COMPACTED_HANDOFF>...</COMPACTED_HANDOFF>` with all 5 mandatory sections.',
    '',
    'Previous draft:',
    draft,
  ].join('\n');
}

function parseReviewPayload(rawText, fallbackDraft) {
  const reviewRaw = extractTaggedBlock(rawText, 'REVIEW_JSON') || rawText;
  const parsed = extractJson(reviewRaw) || {};
  const nextHandoff = extractTaggedBlock(rawText, 'COMPACTED_HANDOFF') || '';
  const scoreNum = Number(parsed?.score);
  return {
    approved: Boolean(parsed?.approved),
    score: Number.isFinite(scoreNum) ? Math.max(0, Math.min(10, Math.round(scoreNum))) : 0,
    missingDetails: Array.isArray(parsed?.missingDetails) ? parsed.missingDetails.map((x) => String(x)) : [],
    inaccuracies: Array.isArray(parsed?.inaccuracies) ? parsed.inaccuracies.map((x) => String(x)) : [],
    ambiguities: Array.isArray(parsed?.ambiguities) ? parsed.ambiguities.map((x) => String(x)) : [],
    optimizationNotes: String(parsed?.optimizationNotes || '').trim(),
    refinedHandoff: nextHandoff || fallbackDraft,
  };
}

export async function generateReviewedCompactionHandoff(id, conv, task, snap, ctxUsage, {
  chosenModel = '',
  focusInstructions = '',
  onStageProgress = null,
} = {}) {
  const isEn = activeLang() === 'en';
  const title = task?.title || conv?.title || id;
  const dossier = buildEvidenceDossier(id, conv, task, snap, ctxUsage, { chosenModel, focusInstructions });
  const maxRefineRounds = Math.max(1, Math.min(3, Number(state?.settings?.compactMaxRefineRounds) || 2));
  const enginePref = state?.settings?.compactorEngine || 'gemini';
  const notify = (de, en) => { if (typeof onStageProgress === 'function') onStageProgress(L(de, en)); };

  // Tier 1: Temporary Gemini Compactor Tasks (Proposer -> Fresh-Eyes Reviewer/Optimizer -> Archive Temp Tasks)
  if ((enginePref === 'gemini' || enginePref === 'auto') && ag.bridgeAvailability().available) {
    const compactorModel = [state?.settings?.compactorModel, 'pro', 'flash'].find((m) => ag.isAllowedAgModel(m)) || 'flash';
    let proposerId = '';
    let reviewerId = '';
    const compactorTaskIds = [];
    let stagesRun = 0;
    let rounds = 0;
    let bestDraft = '';
    let lastReview = { approved: false, score: 0, missingDetails: [] };
    let lastDetGaps = [];
    let usedModel = compactorModel;

    try {
      notify(
        `Komprimierung (Stufe 1/2): Gemini (${compactorModel}) analysiert Transkript & erstellt Entwurfâ€¦`,
        `Compacting (Stage 1/2): Gemini (${compactorModel}) analyzing transcript & drafting handoffâ€¦`
      );
      const s1 = await runTempGeminiTurn({
        title: `Compactor Draft: ${clip(title, 60)}`,
        prompt: buildProposerPrompt(dossier, isEn),
        model: compactorModel,
      });
      proposerId = s1.tempId;
      compactorTaskIds.push(proposerId);
      usedModel = s1.model || compactorModel;
      stagesRun += 1;
      bestDraft = extractTaggedBlock(s1.text, 'COMPACTED_HANDOFF') || s1.text.trim();
      lastDetGaps = auditHandoffDeterministic(bestDraft, snap, task, focusInstructions);

      notify(
        `Komprimierung (Stufe 2/2): Gemini prÃ¼ft & optimiert den Fortsetzungs-Promptâ€¦`,
        `Compacting (Stage 2/2): Gemini reviewing & optimizing continuation handoffâ€¦`
      );
      const s2 = await runTempGeminiTurn({
        title: `Compactor Review: ${clip(title, 60)}`,
        prompt: buildReviewerPrompt(dossier, bestDraft, lastDetGaps, isEn),
        model: compactorModel,
      });
      reviewerId = s2.tempId;
      compactorTaskIds.push(reviewerId);
      stagesRun += 1;
      let revStepIdx = s2.stepIndex;
      const rev2 = parseReviewPayload(s2.text, bestDraft);
      if (rev2.refinedHandoff) bestDraft = rev2.refinedHandoff;
      lastDetGaps = auditHandoffDeterministic(bestDraft, snap, task, focusInstructions);
      lastReview = {
        approved: rev2.approved && rev2.score >= 8 && lastDetGaps.length === 0,
        score: rev2.score,
        missingDetails: [...rev2.missingDetails, ...lastDetGaps],
        inaccuracies: rev2.inaccuracies,
        ambiguities: rev2.ambiguities,
        optimizationNotes: rev2.optimizationNotes,
      };

      while (!lastReview.approved && rounds < maxRefineRounds) {
        rounds += 1;
        notify(
          `Komprimierung (Stufe ${stagesRun + 1}): Gemini verfeinert & prÃ¼ft erneut (Runde ${rounds}/${maxRefineRounds})â€¦`,
          `Compacting (Stage ${stagesRun + 1}): Gemini refining & re-reviewing (round ${rounds}/${maxRefineRounds})â€¦`
        );
        const sRef = await runTempGeminiTurn({
          tempId: reviewerId,
          afterStepIndex: revStepIdx,
          prompt: buildRefinePrompt(bestDraft, lastReview, lastDetGaps, isEn),
          model: compactorModel,
        });
        revStepIdx = sRef.stepIndex;
        stagesRun += 1;
        const revN = parseReviewPayload(sRef.text, bestDraft);
        if (revN.refinedHandoff) bestDraft = revN.refinedHandoff;
        lastDetGaps = auditHandoffDeterministic(bestDraft, snap, task, focusInstructions);
        lastReview = {
          approved: revN.approved && revN.score >= 8 && lastDetGaps.length === 0,
          score: revN.score,
          missingDetails: [...revN.missingDetails, ...lastDetGaps],
          inaccuracies: revN.inaccuracies,
          ambiguities: revN.ambiguities,
          optimizationNotes: revN.optimizationNotes,
        };
      }

      if (bestDraft) {
        return {
          handoffMarkdown: bestDraft,
          review: {
            engine: 'gemini',
            model: usedModel,
            stagesRun,
            rounds,
            approved: lastReview.approved,
            score: lastReview.score,
            missingDetails: lastReview.missingDetails || [],
            deterministicGaps: lastDetGaps,
            compactorTaskIds,
          },
        };
      }
    } catch {
      // Fall through cleanly to Tier 2 (local AI) or Tier 3 (deterministic)
    } finally {
      await cleanupTempCompactor(proposerId);
      await cleanupTempCompactor(reviewerId);
    }
  }

  // Tier 2: Local Port-8080 / Cloud-Fallback Multi-Stage AI Pipeline
  if (ctx?.getModelEndpoint) {
    try {
      const ep = ctx.getModelEndpoint();
      const modelStatus = await probeLocalModel(ep.host, ep.port, 2000, ep.cloudFallback || null, { localEnabled: ep.localEnabled !== false });
      if (modelStatus?.enabled) {
        const sys = isEn
          ? 'You are a meticulous software engineering compaction specialist. Follow formatting tags strictly.'
          : 'Du bist ein prÃ¤ziser Software-Engineering-Komprimierungs-Spezialist. Halte dich exakt an die geforderten Tags.';
        let stagesRun = 0;
        let rounds = 0;

        notify(
          `Komprimierung (Stufe 1/2): Lokale KI (${modelStatus.model_id}) erstellt Entwurfâ€¦`,
          `Compacting (Stage 1/2): Local AI (${modelStatus.model_id}) drafting handoffâ€¦`
        );
        const s1Raw = await chatLocal(
          modelStatus,
          [{ role: 'system', content: sys }, { role: 'user', content: buildProposerPrompt(dossier, isEn) }],
          { maxTokens: 32768, temperature: 0.15, timeoutMs: 120000 }
        );
        stagesRun += 1;
        let bestDraft = extractTaggedBlock(s1Raw, 'COMPACTED_HANDOFF') || String(s1Raw || '').trim();
        let lastDetGaps = auditHandoffDeterministic(bestDraft, snap, task, focusInstructions);

        notify(
          `Komprimierung (Stufe 2/2): Lokale KI prÃ¼ft & bewertet Entwurfâ€¦`,
          `Compacting (Stage 2/2): Local AI reviewing draftâ€¦`
        );
        const s2Raw = await chatLocal(
          modelStatus,
          [{ role: 'system', content: sys }, { role: 'user', content: buildReviewerPrompt(dossier, bestDraft, lastDetGaps, isEn) }],
          { maxTokens: 32768, temperature: 0.05, timeoutMs: 120000 }
        );
        stagesRun += 1;
        let rev = parseReviewPayload(s2Raw, bestDraft);
        if (rev.refinedHandoff && rev.refinedHandoff !== bestDraft) bestDraft = rev.refinedHandoff;
        lastDetGaps = auditHandoffDeterministic(bestDraft, snap, task, focusInstructions);
        let approved = rev.approved && rev.score >= 8 && lastDetGaps.length === 0;

        while (!approved && rounds < maxRefineRounds) {
          rounds += 1;
          notify(
            `Komprimierung (Stufe ${stagesRun + 1}): Lokale KI verfeinert Entwurf (Runde ${rounds}/${maxRefineRounds})â€¦`,
            `Compacting (Stage ${stagesRun + 1}): Local AI refining draft (round ${rounds}/${maxRefineRounds})â€¦`
          );
          const sRefRaw = await chatLocal(
            modelStatus,
            [{ role: 'system', content: sys }, { role: 'user', content: buildRefinePrompt(bestDraft, rev, lastDetGaps, isEn) }],
            { maxTokens: 32768, temperature: 0.1, timeoutMs: 120000 }
          );
          stagesRun += 1;
          const refined = extractTaggedBlock(sRefRaw, 'COMPACTED_HANDOFF') || String(sRefRaw || '').trim();
          if (refined) bestDraft = refined;
          lastDetGaps = auditHandoffDeterministic(bestDraft, snap, task, focusInstructions);

          const sRevRaw = await chatLocal(
            modelStatus,
            [{ role: 'system', content: sys }, { role: 'user', content: buildReviewerPrompt(dossier, bestDraft, lastDetGaps, isEn) }],
            { maxTokens: 32768, temperature: 0.05, timeoutMs: 120000 }
          );
          stagesRun += 1;
          rev = parseReviewPayload(sRevRaw, bestDraft);
          if (rev.refinedHandoff && rev.refinedHandoff !== bestDraft) bestDraft = rev.refinedHandoff;
          lastDetGaps = auditHandoffDeterministic(bestDraft, snap, task, focusInstructions);
          approved = rev.approved && rev.score >= 8 && lastDetGaps.length === 0;
        }

        if (bestDraft) {
          return {
            handoffMarkdown: bestDraft,
            review: {
              engine: 'local',
              model: modelStatus.model_id || 'local',
              stagesRun,
              rounds,
              approved,
              score: rev.score,
              missingDetails: [...rev.missingDetails, ...lastDetGaps],
              deterministicGaps: lastDetGaps,
              compactorTaskIds: [],
            },
          };
        }
      }
    } catch { /* fall through to deterministic */ }
  }

  // Tier 3: Deterministic fallback (always succeeds even offline)
  return {
    handoffMarkdown: '',
    review: {
      engine: 'deterministic',
      model: 'deterministic',
      stagesRun: 0,
      rounds: 0,
      approved: false,
      score: 0,
      missingDetails: [],
      deterministicGaps: [],
      compactorTaskIds: [],
    },
  };
}

export async function buildRolloverCheckpointPrompt(id, conv, task, ctxUsage, {
  shouldContinue = true,
  focusInstructions = '',
  snap = null,
  chosenModel = '',
  handoffResult = null,
} = {}) {
  const isEn = activeLang() === 'en';
  const title = task?.title || conv?.title || id;
  const s = snap || ag.extractContinuationSnapshot(id);
  const handoff = handoffResult || await generateReviewedCompactionHandoff(id, conv, task, s, ctxUsage, {
    chosenModel,
    focusInstructions,
  });
  const aiSummary = handoff?.handoffMarkdown || '';
  const rev = handoff?.review || { engine: 'deterministic', model: 'deterministic', stagesRun: 0, approved: false, score: 0 };
  const tokInfo = ctxUsage?.tokens ? `${Math.round(ctxUsage.tokens / 1000)}K tokens (${ctxUsage.pct}%)` : 'high context usage';
  const lines = [];

  lines.push('# Resuming from AntiDottie Smart Compaction');
  lines.push('');
  lines.push(isEn
    ? `This conversation continues [${title}](conversation://${id}) after automatic context compaction (reduced from ${tokInfo} to a clean working window).`
    : `Diese Konversation setzt [${title}](conversation://${id}) nach einer automatischen Kontext-Komprimierung fort (reduziert von ${tokInfo} auf ein frisches Arbeitsfenster).`);
  lines.push(`- **Previous Conversation Transcript:** [transcript.jsonl](${s.transcriptUri})`);

  if (rev.engine !== 'deterministic' && rev.stagesRun > 0) {
    const compLinks = Array.isArray(rev.compactorTaskIds) && rev.compactorTaskIds.length
      ? ` Â· archived compactor(s): ${rev.compactorTaskIds.map((cid, i) => `[Stage ${i + 1}](conversation://${cid})`).join(', ')}`
      : '';
    lines.push(`- **Handoff Verification:** Multi-stage ${rev.engine} review ${rev.approved ? 'passed' : 'completed'} (score ${rev.score}/10, ${rev.stagesRun} stages via \`${rev.model}\`)${compLinks}`);
  }
  if (s.artifacts.length) {
    lines.push('- **Preserved Previous Artifacts:** ' + s.artifacts.map((a) => `[${a.name}](${a.uri})`).join(', '));
  }
  if (s.scratchFiles?.length && s.scratchDirUri) {
    lines.push(`- **Previous Scratch Files:** [scratch/](${s.scratchDirUri}) (${s.scratchFiles.map((f) => `\`${f}\``).join(', ')})`);
  }
  lines.push('');

  // Carried-over session parameters (project/environment, working folders, model, safety & supervision policy)
  const rawProj = String(conv?.projectId || '').trim();
  const effProject = rawProj && rawProj !== 'outside-of-project' ? rawProj : 'outside-of-project';
  const effEnv = effProject !== 'outside-of-project' ? String(conv?.environmentId || '').trim() : '';
  const effModel = chosenModel || ctxUsage?.model || s.latestModel || 'default';
  const supMode = state?.settings?.mode === 'steer' ? 'steer' : 'observe';
  const activeFlags = [
    task?.keepAlive ? 'keepAlive' : '',
    task?.autoCompact ? 'autoCompact' : '',
    task?.askOnStop ? 'askOnStop' : '',
    task?.spawnAdvisor ? 'spawnAdvisor' : '',
  ].filter(Boolean);

  lines.push('## Carried-Over Session Parameters');
  lines.push(`- **Project & Environment:** \`${effProject}\`${effEnv ? ` Â· environment \`${effEnv}\`` : ''}`);
  if (s.workingDirs?.length) {
    lines.push(`- **Working Folder(s):** ${s.workingDirs.map((d) => `\`${d}\``).join(', ')}`);
  } else {
    lines.push(isEn
      ? '- **Working Folder(s):** Inherited from the attached Antigravity project workspace.'
      : '- **Working Folder(s):** Aus dem verknÃ¼pften Antigravity-Projekt-Workspace Ã¼bernommen.');
  }
  lines.push(`- **Model:** \`${effModel}\``);
  lines.push(isEn
    ? `- **Safety & Execution Policy:** Antigravity's active project/workspace safety & tool-approval policy applies in this environment. AntiDottie supervision mode: \`${supMode}\`${activeFlags.length ? ` (flags: ${activeFlags.map((f) => `\`${f}\``).join(', ')})` : ''}.`
    : `- **Safety & Execution Policy:** Die aktive Antigravity-Projekt-/Workspace-Sicherheits- und Freigabepolicy gilt unverÃ¤ndert weiter. AntiDottie-Aufsichtsmodus: \`${supMode}\`${activeFlags.length ? ` (Flags: ${activeFlags.map((f) => `\`${f}\``).join(', ')})` : ''}.`);
  if (s.planModeActive) {
    lines.push(isEn
      ? '- **Plan Mode:** The previous session was in **Plan Mode** â€” stay read-only and finish planning before editing unless the user already approved execution.'
      : '- **Plan-Modus:** Die vorherige Sitzung war im **Plan-Modus** â€“ bleibe schreibgeschÃ¼tzt und schlieÃŸe die Planung vor Ã„nderungen ab, sofern keine Freigabe vorliegt.');
  }
  if (s.settingsChanges?.length) {
    lines.push(`- **Recorded Session Settings:** ${s.settingsChanges.map((x) => `${x.name} (${x.detail})`).join('; ')}`);
  }
  lines.push('');

  if (aiSummary) {
    lines.push('## Verified Continuation Handoff');
    lines.push(aiSummary);
    lines.push('');
  } else {
    if (s.originalGoal) {
      lines.push('## Original Task Goal');
      lines.push(s.originalGoal);
      lines.push('');
    }
    if (s.latestCheckpointSummary) {
      lines.push('## Prior Compaction Summary');
      lines.push(s.latestCheckpointSummary);
      lines.push('');
    }
  }

  if (s.checklistState?.length) {
    lines.push('## Live Checklist State');
    for (const st of s.checklistState) {
      lines.push(`- [${st.status}] ${st.title}`);
    }
    lines.push('');
  }

  if (s.editedFiles?.length) {
    lines.push('## Edited / Modified Files');
    for (const f of s.editedFiles.slice(-15)) {
      const norm = f.replace(/\\/g, '/');
      const uri = /^[a-zA-Z]:\//.test(norm) ? `file:///${norm}` : (norm.startsWith('/') ? `file://${norm}` : '');
      const base = path.basename(norm) || norm;
      lines.push(uri ? `- [${base}](${uri}) (\`${norm}\`)` : `- \`${norm}\``);
    }
    lines.push('');
  }

  if (s.recentUserPrompts.length) {
    lines.push('## Recent User Requests (Chronological)');
    s.recentUserPrompts.forEach((p, idx) => {
      lines.push(`${idx + 1}. ${p}`);
    });
    lines.push('');
  }

  if (s.touchedFiles.length) {
    lines.push('## Recently Touched / Referenced Files');
    for (const f of s.touchedFiles.slice(-15)) {
      const norm = f.replace(/\\/g, '/');
      const uri = /^[a-zA-Z]:\//.test(norm) ? `file:///${norm}` : (norm.startsWith('/') ? `file://${norm}` : '');
      const base = path.basename(norm) || norm;
      lines.push(uri ? `- [${base}](${uri}) (\`${norm}\`)` : `- \`${norm}\``);
    }
    lines.push('');
  }

  if (!aiSummary) {
    if (s.lastAgentResponse) {
      lines.push('## Latest Agent State Before Compaction');
      lines.push(s.lastAgentResponse);
      lines.push('');
    } else if (s.recentTimeline.length) {
      lines.push('## Latest Trajectory Steps');
      for (const stepLine of s.recentTimeline.slice(-8)) {
        lines.push(`- ${stepLine}`);
      }
      lines.push('');
    }
  }

  const standing = [
    focusInstructions ? `${isEn ? 'Compaction Focus' : 'Fokus fÃ¼r die Fortsetzung'}: ${focusInstructions}` : '',
    task?.instructions?.trim() ? `${isEn ? 'Task Instructions' : 'Task-Vorgaben'}:\n${task.instructions.trim()}` : '',
    state?.settings?.globalInstructions?.trim() ? `${isEn ? 'Global Instructions' : 'Allgemeine Vorgaben'}:\n${state.settings.globalInstructions.trim()}` : '',
  ].filter(Boolean);

  if (standing.length) {
    lines.push('## Standing Instructions & Constraints');
    lines.push(standing.join('\n\n'));
    lines.push('');
  }

  lines.push('## Next Action');
  if (shouldContinue) {
    lines.push(isEn
      ? 'Continue seamlessly with the task right where the previous conversation left off. Do NOT redo already completed work â€” inspect only the active files/transcript details you need and execute the next open step to completion.'
      : 'Fahre nahtlos genau dort mit der Aufgabe fort, wo der vorherige Chat aufgehÃ¶rt hat. Wiederhole KEINE bereits erledigten Schritte â€“ prÃ¼fe bei Bedarf kurz den aktuellen Dateistand und fÃ¼hre den nÃ¤chsten offenen Arbeitsschritt direkt aus.');
  } else {
    lines.push(isEn
      ? 'Compaction checkpoint loaded. Confirm readiness in 3 short bullet points without calling tools and wait for the user\'s next instruction.'
      : 'Komprimierungs-Checkpoint geladen. BestÃ¤tige die Ãœbernahme kurz in 3 Stichpunkten ohne Tool-Aufrufe und warte auf die nÃ¤chste Anweisung des Benutzers.');
  }

  return lines.join('\n');
}

async function performSmartCompact(id, conv, t, ctxUsage, {
  source = 'ui',
  shouldContinue = true,
  focusInstructions = '',
  forceRollover = false,
  archivePrevious = null,
  baseline = null,
} = {}) {
  const title = t?.title || conv?.title || id;
  const bindings = forceRollover
    ? { bound: false, reasons: [] }
    : ag.detectInPlaceBindings(id, listCache.items);

  // Path 2: In-Place Native ~512K Checkpoint Guard when live /swarm, subagents, or BG timers are bound to this conversationId.
  // Never sends literal "/compact" via agentapi (which Antigravity ignores as chat text).
  if (bindings.bound) {
    const slashCmd = focusInstructions ? `/compact ${focusInstructions}` : '/compact';
    t.compactPending = false;
    t.compactQueuedBy = '';
    t.compactUnsupported = false;
    t.compactMode = 'native_guard';
    t.lastCompactAt = nowIso();
    t.lastCompactStepIndex = ctxUsage?.stepIndex ?? null;
    t.lastCompactCheckpointIndex = ctxUsage?.lastCheckpointStepIndex ?? null;
    t.awaitingCompactResume = shouldContinue;
    t.compactFocusInstructions = focusInstructions;
    t.status = bindings.hasActiveBgWork ? 'waiting' : 'native-compact-guard';
    clearAttention(t);
    const reasonText = bindings.hasActiveNativeSwarm
      ? L('aktiver /swarm', 'active /swarm')
      : bindings.activeChildIds?.length
        ? L(`${bindings.activeChildIds.length} aktiver Subagent`, `${bindings.activeChildIds.length} active subagent(s)`)
        : L('laufender Timer/Hintergrund-Task', 'active timer/background task');
    t.note = L(
      `In-Place-Schutz (${reasonText}): bleibt im selben Chat fÃ¼r native ~512K-Komprimierung${shouldContinue ? ' und setzt nach dem Checkpoint automatisch mit Vorgaben fort' : ''}.`,
      `In-place guard (${reasonText}): staying in same chat for native ~512K compaction${shouldContinue ? ' and will auto-resume with instructions after checkpoint' : ''}.`
    );
    addEvent('compact', id, title, `${t.note} (${source})`);
    saveState(); writeSnapshot();
    return {
      id,
      title,
      queued: false,
      mode: 'native_guard',
      boundReasons: bindings.reasons,
      continueAfter: shouldContinue,
      slashCommand: slashCmd,
    };
  }

  // Path 1: Smart Checkpoint Rollover via documented ConversationService.CreateConversation
  if (compactInFlight.has(id)) {
    return { id, title, queued: true, inProgress: true, mode: 'compacting' };
  }
  compactInFlight.add(id);
  try {
    const snap = ag.extractContinuationSnapshot(id);
    const chosenModel = [ctxUsage?.model, snap.latestModel, 'pro', 'flash'].find((m) => ag.isAllowedAgModel(m)) || 'flash';
    const rawProjectId = String(conv?.projectId || '').trim();
    const projectId = rawProjectId && rawProjectId !== 'outside-of-project' ? rawProjectId : '';
    const environmentId = projectId ? String(conv?.environmentId || '').trim() : '';
    const newTitle = nextRolloverTitle(title);

    if (t) {
      t.status = 'compacting';
      t.note = L('Komprimierung gestartet: bereite mehrstufige Analyse vorâ€¦', 'Compaction started: preparing multi-stage analysisâ€¦');
      writeSnapshot();
    }

    const handoffResult = await generateReviewedCompactionHandoff(id, conv, t, snap, ctxUsage, {
      chosenModel,
      focusInstructions,
      onStageProgress: (msg) => {
        if (t) {
          t.status = 'compacting';
          t.note = msg;
          writeSnapshot();
        }
      },
    });

    const prompt = await buildRolloverCheckpointPrompt(id, conv, t, ctxUsage, {
      shouldContinue,
      focusInstructions,
      snap,
      chosenModel,
      handoffResult,
    });

    // Pre-commit race guard: while the multi-stage Gemini handoff was running (~30-90s),
    // the original task may have resumed, received a new human reply, or compacted in-place.
    if (source !== 'ui') {
      let freshConv = null;
      try { freshConv = await ag.getConversation(id, 4000); } catch { /* ignore */ }
      const freshReply = ag.inspectUserReplyState(id);
      const freshCtx = readCtx(id);
      const isAutoTrigger = source === 'autocompact' || (source === 'supervisor-queued' && t?.compactQueuedBy !== 'manual');
      let abortReason = '';
      if (freshConv?.runState === 'running') {
        abortReason = L(
          'Task lÃ¤uft inzwischen wieder aktiv â€” Komprimierungs-Rollover abgebrochen, Original-Chat bleibt erhalten.',
          'Task resumed running during compaction â€” rollover aborted, original chat preserved.'
        );
      } else if (
        state?.settings?.deferIfUserReplied &&
        (freshReply.hasUnansweredHumanPost ||
          (baseline?.lastHumanStepKey && freshReply.lastHumanStepKey && freshReply.lastHumanStepKey !== baseline.lastHumanStepKey))
      ) {
        abortReason = L(
          'Neue Benutzer-Antwort wÃ¤hrend der Komprimierung erkannt â€” Rollover abgebrochen, Original-Chat bleibt erhalten.',
          'New user message detected during compaction â€” rollover aborted, original chat preserved.'
        );
      } else if (
        isAutoTrigger &&
        freshCtx &&
        (freshCtx.compactedAfterLastPlanner || (freshCtx.tokens > 0 && !exceedsCompactLimit(t, freshCtx).exceeded))
      ) {
        abortReason = L(
          `Kontext liegt inzwischen bei ${freshCtx.pct}% (unter Limit / Checkpoint vorhanden) â€” Auto-Rollover abgebrochen.`,
          `Context is now ${freshCtx.pct}% (below threshold / checkpoint landed) â€” auto-rollover aborted.`
        );
      }
      if (abortReason) {
        if (t) {
          t.compactPending = false;
          t.compactQueuedBy = '';
          t.compactFocusInstructions = '';
          t.compactForceRollover = false;
          clearAttention(t);
          if (freshConv?.runState) t.lastRunState = freshConv.runState;
          if (freshConv?.updateTime) t.lastUpdateTime = freshConv.updateTime;
          t.status = freshConv?.runState === 'running' ? 'running' : '';
          t.note = abortReason;
        }
        addEvent('compact', id, title, `${abortReason} (${source})`);
        saveState(); writeSnapshot();
        return {
          id,
          title,
          aborted: true,
          queued: false,
          mode: 'aborted',
          reason: abortReason,
        };
      }
    }

    const prevTags = Array.isArray(conv?.tags) ? conv.tags.filter((x) => x && x !== 'ad-advisor') : [];
    const nextTags = [...new Set([...prevTags, 'ad-managed', 'ad-compacted'])];

    const successor = await ag.createConversation({
      title: newTitle,
      prompt,
      model: chosenModel,
      tags: nextTags,
      projectId,
      environmentId,
    });

    // Carry over user-editable annotations (pinned, starred, groupId, annotationTags) via documented UpdateConversation
    const annotationsPatch = {};
    if (conv?.pinned) annotationsPatch.pinned = true;
    if (conv?.starred) annotationsPatch.starred = true;
    if (conv?.groupId) annotationsPatch.conversationGroupId = String(conv.groupId);
    if (Array.isArray(conv?.annotationTags) && conv.annotationTags.length) {
      annotationsPatch.tags = [...new Set(conv.annotationTags.map((x) => String(x || '').trim()).filter(Boolean))];
    }
    const carriedAnnotations = {};
    if (Object.keys(annotationsPatch).length) {
      try {
        await ag.updateConversation(successor.id, annotationsPatch);
        Object.assign(carriedAnnotations, annotationsPatch);
        if (annotationsPatch.pinned) successor.pinned = true;
        if (annotationsPatch.starred) successor.starred = true;
        if (annotationsPatch.conversationGroupId) successor.groupId = annotationsPatch.conversationGroupId;
        if (annotationsPatch.tags) successor.annotationTags = annotationsPatch.tags;
      } catch { /* non-fatal: successor already created */ }
    }

    listCache.items.unshift(successor);
    const nextCompacts = (t?.compacts || 0) + 1;

    setTask(successor.id, {
      watch: Boolean(t?.watch || t?.keepAlive || t?.autoCompact || t?.askOnStop || t?.spawnAdvisor),
      keepAlive: Boolean(t?.keepAlive),
      autoCompact: Boolean(t?.autoCompact),
      askOnStop: Boolean(t?.askOnStop),
      spawnAdvisor: Boolean(t?.spawnAdvisor),
      advisorModel: t?.advisorModel || '',
      compactUnit: t?.compactUnit || '',
      compactValue: t?.compactValue ?? null,
      compactResumeAfter: shouldContinue,
      instructions: t?.instructions || '',
    }, successor.title);

    if (state.tasks[successor.id]) {
      const nt = state.tasks[successor.id];
      nt.compacts = nextCompacts;
      nt.compactedFromId = id;
      nt.compactMode = 'rollover';
      nt.lastCompactAt = nowIso();
      nt.settleUntil = Date.now() + 25000;
      nt.status = shouldContinue ? 'starting' : 'compacted';
      nt.note = L(
        `Kontext komprimiert aus â€ž${clip(title, 60)}â€œ (${ctxUsage?.tokens ? `${Math.round(ctxUsage.tokens / 1000)}K â†’ frisch` : 'frisches Fenster'}).`,
        `Compacted from "${clip(title, 60)}" (${ctxUsage?.tokens ? `${Math.round(ctxUsage.tokens / 1000)}K â†’ fresh` : 'fresh window'}).`
      );
    }

    // Rebind AntiDottie Swarm coordinator & advisor references to the successor conversation
    compactedRedirectMap.set(id, { successorId: successor.id, successorTitle: successor.title, at: Date.now() });
    try { swarm.rebindMainTask(id, successor.id, successor.title); } catch { /* non-fatal */ }
    for (const other of Object.values(state.tasks)) {
      if (other && other.advisorTargetId === id) other.advisorTargetId = successor.id;
    }

    const shouldArchive = typeof archivePrevious === 'boolean'
      ? archivePrevious
      : Boolean(state?.settings?.archiveAfterCompact ?? true);

    let archivedPrevious = false;
    if (shouldArchive) {
      try {
        await ag.archiveConversation(id);
        archivedPrevious = true;
        listCache.items = listCache.items.filter((x) => x.id !== id);
        delete state.tasks[id];
        if (state.audits?.[id]) delete state.audits[id];
      } catch {
        archivedPrevious = false;
      }
    }

    if (!archivedPrevious && state.tasks[id]) {
      const oldT = state.tasks[id];
      oldT.watch = false;
      oldT.keepAlive = false;
      oldT.autoCompact = false;
      oldT.askOnStop = false;
      oldT.spawnAdvisor = false;
      oldT.compactPending = false;
      oldT.compactQueuedBy = '';
      oldT.awaitingCompactResume = false;
      oldT.compactedToId = successor.id;
      oldT.status = 'compacted';
      clearAttention(oldT);
      oldT.note = L(`Komprimiert & Ã¼bergeben an ${successor.title}.`, `Compacted & handed over to ${successor.title}.`);
    }

    const tokStr = ctxUsage?.tokens ? ` (${Math.round(ctxUsage.tokens / 1000)}K, ${ctxUsage.pct}%)` : '';
    const revInfo = handoffResult?.review?.stagesRun > 0
      ? ` Â· ${handoffResult.review.engine} review ${handoffResult.review.score}/10 (${handoffResult.review.stagesRun} stages)`
      : '';
    addEvent('compact', successor.id, successor.title, L(
      `Smart-Komprimierung durchgefÃ¼hrt${tokStr} (${source}): neuer fortgesetzter Chat â€ž${successor.title}â€œ (${chosenModel})${revInfo}${archivedPrevious ? ' Â· alter Chat archiviert' : ''}.`,
      `Smart compaction completed${tokStr} (${source}): continued in "${successor.title}" (${chosenModel})${revInfo}${archivedPrevious ? ' Â· previous chat archived' : ''}.`
    ));

    saveState(); writeSnapshot();
    return {
      id,
      successorId: successor.id,
      title,
      successorTitle: successor.title,
      model: chosenModel,
      projectId,
      environmentId,
      workingDirs: snap.workingDirs || [],
      carriedAnnotations,
      handoffReview: handoffResult.review,
      previousTokens: ctxUsage?.tokens || 0,
      archivedPrevious,
      queued: false,
      mode: 'rollover',
      continueAfter: shouldContinue,
    };
  } finally {
    compactInFlight.delete(id);
  }
}

export async function compactTask(id, {
  source = 'ui',
  continueAfter = null,
  focusInstructions = '',
  forceRollover = false,
  archivePrevious = null,
} = {}) {
  if (!UUID_RE.test(String(id))) throw new Error(L('Ungueltige Task-ID.', 'Invalid task ID.'));
  if (source !== 'ui' && state.settings.mode !== 'steer') {
    throw new Error(L('Modus â€žNur beobachtenâ€œ: Komprimierung ist gesperrt.', 'Observe-only mode: compaction is disabled.'));
  }
  await ensureKnown(id);
  let conv = listCache.items.find((c) => c.id === id) || null;
  try { conv = await ag.getConversation(id); } catch { /* fall back to cached conv */ }
  const priorRedirect = compactedRedirectMap.get(id);
  if ((conv?.archived || state.tasks[id]?.compactedToId) && priorRedirect && (Date.now() - priorRedirect.at) < 10 * 60 * 1000 && !forceRollover) {
    return {
      id,
      successorId: priorRedirect.successorId,
      title: conv?.title || id,
      successorTitle: priorRedirect.successorTitle,
      alreadyCompacted: true,
      queued: false,
      mode: 'rollover',
      continueAfter: true,
    };
  }
  const cachedTitle = conv?.title || id;
  if (!state.tasks[id]) {
    setTask(id, { watch: true }, cachedTitle);
  }
  const t = state.tasks[id];
  const title = t?.title || cachedTitle;
  const shouldContinue = shouldContinueAfterCompact(t, conv, continueAfter);
  t.compactResumeAfter = shouldContinue;
  t.compactFocusInstructions = String(focusInstructions || '').trim();
  t.compactForceRollover = Boolean(forceRollover);

  const protectWorking = state?.settings?.protectWorkingTasks !== false;
  const activeWorkNow = (!priorRedirect && protectWorking && conv?.runState !== 'running')
    ? await getActiveWorkForTaskAsync(id, { knownConversations: listCache.items })
    : null;
  if (conv?.runState === 'running' || activeWorkNow?.ownWorking) {
    t.compactPending = true;
    t.compactQueuedBy = source === 'autocompact' ? 'auto' : 'manual';
    t.status = 'compact-queued';
    clearAttention(t);
    t.note = L(
      'Smart-Komprimierung vorgemerkt â€“ wartet bis der aktuelle Schritt pausiert (unterbricht nicht)â€¦',
      'Smart compaction queued â€“ waiting for current turn to pause (will not interrupt)â€¦'
    );
    addEvent('compact', id, title, `${t.note} (${source})`);
    saveState(); writeSnapshot();
    return { id, title, queued: true, mode: 'queued', continueAfter: shouldContinue };
  }

  const ctxUsage = readCtx(id);
  return performSmartCompact(id, conv, t, ctxUsage, {
    source,
    shouldContinue,
    focusInstructions: t.compactFocusInstructions || '',
    forceRollover: Boolean(forceRollover),
    archivePrevious,
  });
}

export async function startTask({ title, prompt, model = 'flash', watch = true, keepAlive = false, autoCompact = false, askOnStop = false, spawnAdvisor = false, compactUnit = '', compactValue = null, instructions = '', source = 'ui' }) {
  if (!String(prompt || '').trim()) throw new Error(L('Aufgabentext fehlt.', 'Task prompt is missing.'));
  if (source !== 'ui' && state.settings.mode !== 'steer') throw new Error(L('Modus â€žNur beobachtenâ€œ: Starten ist gesperrt.', 'Observe-only mode: starting tasks is disabled.'));
  const safeModel = ag.isAllowedAgModel(model) ? String(model).trim() : 'flash';
  const conv = await ag.createConversation({
    title: title || clip(prompt, 60),
    prompt: String(prompt),
    model: safeModel,
    tags: ['ad-managed'],
  });
  addEvent('started', conv.id, conv.title, L(`Neuer AG-Task gestartet (Modell ${safeModel}).`, `Started new AG task (model ${safeModel}).`));
  listCache.items.unshift(conv);
  if (watch || keepAlive || autoCompact || askOnStop || spawnAdvisor || instructions.trim()) {
    setTask(conv.id, { watch, keepAlive, autoCompact, askOnStop, spawnAdvisor, compactUnit, compactValue, instructions }, conv.title);
    if (state.tasks[conv.id]) state.tasks[conv.id].settleUntil = Date.now() + 25000;
  }
  else { saveState(); writeSnapshot(); }
  return conv;
}

/* ---------------- listing ---------------- */
export function refreshListBg(force = false) {
  if (listInFlight) return listInFlight;
  if (!force && listCache.ok && Date.now() - listCache.at < 25000) return null;
  const avail = ag.bridgeAvailability();
  if (!avail.available) {
    listCache = { at: Date.now(), items: [], error: avail.reason, ok: false };
    return null;
  }
  // The full listing is slow in Antigravity (~15 s), so it runs in the background and is cached.
  listInFlight = ag.listConversations({ maxItems: 200 })
    .then((items) => { listCache = { at: Date.now(), items: items.filter((c) => !c.archived), error: '', ok: true }; })
    .catch((err) => { listCache = { ...listCache, at: Date.now(), error: String(err.message || err), ok: false }; })
    .finally(() => { listInFlight = null; });
  return listInFlight;
}

// Makes sure a task is known in the cache (fast single GetConversation) so titles are available.
export async function ensureKnown(id) {
  if (!UUID_RE.test(String(id)) || listCache.items.some((c) => c.id === id)) return;
  try {
    const conv = await ag.getConversation(id);
    if (conv?.id) listCache.items.push(conv);
  } catch { /* ignore */ }
}
/* ---------------- decision, ask & advisor logic ---------------- */
export function isAdvisorTask(task, conv) {
  const tags = [
    ...(Array.isArray(conv?.tags) ? conv.tags : []),
    ...(Array.isArray(conv?.annotationTags) ? conv.annotationTags : []),
    ...(Array.isArray(task?.tags) ? task.tags : []),
  ];
  if (tags.includes('ad-advisor')) return true;
  return /^(Advisor|Berater):/i.test(String(task?.title || conv?.title || ''));
}

async function shouldDeferAutoPostForUserReply(taskId, task = null, { baseline = null } = {}) {
  const protectWorking = state?.settings?.protectWorkingTasks !== false;
  const checkReply = Boolean(state?.settings?.deferIfUserReplied);
  if (!protectWorking && !checkReply) return { defer: false };

  let freshConv = null;
  try { freshConv = await ag.getConversation(taskId, 4000); } catch { /* ignore */ }
  const t = task || state?.tasks?.[taskId] || null;

  if (protectWorking) {
    if (freshConv && freshConv.runState && freshConv.runState !== 'idle') {
      if (t) {
        clearAttention(t);
        t.diagState = '';
        t.diagAskedUpdateTime = null;
        t.lastRunState = freshConv.runState;
        if (freshConv.updateTime) t.lastUpdateTime = freshConv.updateTime;
        t.status = 'running';
        t.note = '';
      }
      return { defer: true, reason: 'task_running', freshConv };
    }
    const aw = await getActiveWorkForTaskAsync(taskId, { knownConversations: listCache.items });
    if (aw.active) {
      const note = formatActiveWorkNote(aw);
      if (t) {
        clearAttention(t);
        t.diagState = '';
        t.diagAskedUpdateTime = null;
        if (freshConv?.runState) t.lastRunState = freshConv.runState;
        if (freshConv?.updateTime) t.lastUpdateTime = freshConv.updateTime;
        t.status = activeWorkStatus(aw);
        t.note = note;
        const deferKey = `aw:${aw.kind}:${aw.count}:${aw.labels.join(',')}`;
        if (t.lastDeferredReplyKey !== deferKey) {
          t.lastDeferredReplyKey = deferKey;
          addEvent('info', taskId, t.title || freshConv?.title || taskId, note);
        }
      }
      return { defer: true, reason: 'task_or_subagents_working', activeWork: aw, freshConv };
    }
  }

  if (!checkReply) return { defer: false, freshConv };
  const rs = ag.inspectUserReplyState(taskId);
  let reason = '';
  if (freshConv && freshConv.runState && freshConv.runState !== 'idle') {
    reason = 'task_running';
  } else if (rs.hasUnansweredHumanPost) {
    reason = 'unanswered_user_post';
  } else if (baseline && rs.lastHumanStepKey && rs.lastHumanStepKey !== baseline.lastHumanStepKey) {
    reason = 'user_replied_during_check';
  } else if (baseline && baseline.lastStepKey && rs.lastStepKey && rs.lastStepKey !== baseline.lastStepKey) {
    reason = 'transcript_advanced_during_check';
  } else if (baseline && baseline.updateTime && freshConv?.updateTime && freshConv.updateTime !== baseline.updateTime && rs.humanPromptCount > (baseline.humanPromptCount || 0)) {
    reason = 'conv_updated_by_user';
  }
  if (!reason) return { defer: false, replyState: rs, freshConv };

  const note = L(
    'Eigene Antwort erkannt â€“ AntiDottie postet nichts und wartet, bis der Task deine Antwort abgearbeitet hat.',
    'Detected your reply â€” AntiDottie will not post and is waiting until the task finishes working on your answer.'
  );
  if (t) {
    clearAttention(t);
    t.diagState = '';
    t.diagAskedUpdateTime = null;
    if (freshConv?.runState) t.lastRunState = freshConv.runState;
    if (freshConv?.updateTime) t.lastUpdateTime = freshConv.updateTime;
    t.status = freshConv?.runState === 'running' ? 'running' : 'waiting';
    t.note = note;
    const deferKey = rs.lastHumanStepKey || rs.lastStepKey || freshConv?.updateTime || 'defer';
    if (t.lastDeferredReplyKey !== deferKey) {
      t.lastDeferredReplyKey = deferKey;
      addEvent('info', taskId, t.title || freshConv?.title || taskId, note);
    }
  }
  return { defer: true, reason, replyState: rs, freshConv };
}

function hasPendingOutboxCommands() {
  try {
    const dir = paths().outbox;
    if (!fs.existsSync(dir)) return false;
    return fs.readdirSync(dir).some((f) => f.endsWith('.json') && !f.endsWith('.result.json'));
  } catch {
    return false;
  }
}

async function autoArchiveEndedAdvisors() {
  if (!ag.bridgeAvailability().available) return { archived: [] };
  if (hasPendingOutboxCommands()) return { archived: [] };
  const archiveAdvisors = Boolean(state?.settings?.autoArchiveAdvisors);

  const candidateIds = new Set();
  for (const c of listCache.items) {
    if (!c?.id) continue;
    if (isTempCompactor(c) || (archiveAdvisors && isAdvisorTask(state.tasks[c.id], c))) candidateIds.add(c.id);
  }
  for (const st of Object.values(state.tasks || {})) {
    const cachedConv = listCache.items.find((c) => c.id === st?.id);
    if (!st?.id) continue;
    if (isTempCompactor(st) || isTempCompactor(cachedConv) || (archiveAdvisors && isAdvisorTask(st, cachedConv))) {
      candidateIds.add(st.id);
    }
  }
  if (!candidateIds.size) return { archived: [] };

  const archived = [];
  const nowMs = Date.now();
  const minIdleSec = Math.max(45, Number(state.settings.graceSec) || 30);

  for (const advId of candidateIds) {
    const st = state.tasks[advId];
    const cached = listCache.items.find((c) => c.id === advId);
    const cachedIsCompactor = isTempCompactor(cached) || isTempCompactor(st);
    if (cached?.archived || cached?.pinned || cached?.starred) continue;
    if (cachedIsCompactor && (activeTempCompactorIds.has(advId) || compactInFlight.size > 0)) continue;
    if (st && (st.keepAlive || st.askOnStop || st.compactPending || st.awaitingCompactResume || st.needsAttention)) continue;
    if (st?.settleUntil && nowMs < st.settleUntil) continue;

    let conv = null;
    try {
      conv = await ag.getConversation(advId);
    } catch (err) {
      if (isNotFoundError(err)) purgeTaskState(advId);
      continue;
    }
    const isCompactor = cachedIsCompactor || isTempCompactor(conv);
    const isAdv = isAdvisorTask(st, conv);
    if (!conv || conv.archived || conv.pinned || conv.starred || conv.runState !== 'idle') continue;
    if (!isCompactor && !(archiveAdvisors && isAdv)) continue;
    if (isCompactor && (activeTempCompactorIds.has(advId) || compactInFlight.size > 0)) continue;

    const createAgeSec = conv.createTime ? (nowMs - Date.parse(conv.createTime)) / 1000 : 9999;
    if (createAgeSec < 45) continue;
    const idleAgeSec = conv.updateTime ? (nowMs - Date.parse(conv.updateTime)) / 1000 : 9999;
    if (idleAgeSec < minIdleSec) continue;

    const dg = ag.digestTranscript(advId);
    const rs = ag.inspectUserReplyState(advId);
    const advAw = getActiveWorkForTask(advId, { digest: dg, knownConversations: listCache.items, useCache: false });
    if (advAw.active || dg.hasActiveBgWork || dg.hasActiveTimer || rs.hasUnansweredHumanPost) continue;

    const normalCompleted = dg.found && (dg.verdict === 'finished' || (dg.verdict === 'question' && rs.humanPromptCount <= 1));
    const staleAborted = (!dg.found || dg.verdict === 'interrupted' || dg.verdict === 'unknown') && idleAgeSec >= (isCompactor ? 120 : 600);
    if (!normalCompleted && !staleAborted) continue;

    try {
      await ag.archiveConversation(advId);
    } catch (err) {
      if (!isNotFoundError(err)) continue;
    }
    const title = conv.title || st?.title || advId;
    purgeTaskState(advId);
    archived.push(advId);
    addEvent('archive', advId, title, isCompactor
      ? L(`UnbenÃ¶tigten Compactor-Task automatisch archiviert: ${title}`, `Auto-archived unneeded Compactor task: ${title}`)
      : L(`Erledigten Berater-Task automatisch archiviert: ${title}`, `Auto-archived finished Advisor task: ${title}`));
  }
  return { archived };
}

function defaultNudge(task) {
  const parts = [L(
    'Bitte fahre mit der Aufgabe fort und arbeite sie vollstÃ¤ndig zu Ende.',
    'Please continue working on the task and see it through to completion.'
  )];
  if (task.instructions?.trim()) parts.push(`${L('Vorgaben des Benutzers', 'User instructions')}:\n${task.instructions.trim()}`);
  if (state.settings.globalInstructions.trim()) parts.push(`${L('Allgemeine Vorgaben', 'Global instructions')}:\n${state.settings.globalInstructions.trim()}`);
  return parts.join('\n\n');
}

function defaultDiagnosticQuestion(task) {
  const parts = [L(
    'Du hast gerade angehalten. Bitte antworte mir kurz: (1) Was ist der aktuelle Stand, (2) Ist etwas schiefgegangen oder blockiert dich etwas, und (3) Welchen konkreten nÃ¤chsten Schritt oder welche Vorgabe brauchst du zum Fertigstellen?',
    'You just stopped. Please report briefly: (1) What is the current status, (2) Did anything go wrong or block you, and (3) What concrete next step or input do you need to finish?'
  )];
  if (task?.instructions?.trim()) parts.push(`${L('Vorgaben des Benutzers', 'User instructions')}:\n${task.instructions.trim()}`);
  if (state?.settings?.globalInstructions?.trim()) parts.push(`${L('Allgemeine Vorgaben', 'Global instructions')}:\n${state.settings.globalInstructions.trim()}`);
  return parts.join('\n\n');
}

export function buildAdvisorPrompt(task, digest, reason = '') {
  const isEn = activeLang() === 'en';
  const title = task?.title || task?.id || 'Unknown task';
  const transcriptFile = ag.transcriptPath(task.id);
  const tailLines = (digest?.lines || []).slice(-6).map((l) => `- ${l}`).join('\n') || (isEn ? '- (no transcript excerpt available yet)' : '- (noch kein Transkript-Auszug vorhanden)');
  const userInstr = [task?.instructions?.trim(), state?.settings?.globalInstructions?.trim()].filter(Boolean).join('\n');
  if (isEn) {
    return [
      `You have been started by AntiDottie as an Advisor / Peer Reviewer for another Antigravity task that stopped or needs troubleshooting.`,
      '',
      `Target task title: ${title}`,
      `Target conversation ID: ${task.id}`,
      `Target transcript file: ${transcriptFile}`,
      `Last observed status: ${digest?.lastStatus || 'idle'}${reason ? ` (Trigger: ${reason})` : ''}`,
      '',
      'Recent transcript steps:',
      tailLines,
      ...(userInstr ? ['', 'User instructions / granted permissions for the target task:', userInstr] : []),
      '',
      'Your mission:',
      `1. Read the target task's transcript at "${transcriptFile}" (and any relevant files in the workspace) to understand what went wrong, what is incomplete, or what blocked it.`,
      `2. Discuss and coordinate directly with the target task: use AntiDottie's MCP tool \`ag_send_message\` with \`task_id: "${task.id}"\` (or inspect/reply via \`ag_list_tasks\`) to share your diagnosis, ask the target task clarifying questions if needed, and guide it on the exact concrete fix or next steps.`,
      '3. Conclude with a concise summary of the root cause, what you discussed with the target task, and the verified outcome.',
    ].join('\n');
  }
  return [
    'Du wurdest von AntiDottie als Berater / Peer-Reviewer fÃ¼r einen anderen Antigravity-Task gestartet, der angehalten hat oder UnterstÃ¼tzung braucht.',
    '',
    `Titel des Ziel-Tasks: ${title}`,
    `Conversation-ID des Ziel-Tasks: ${task.id}`,
    `Transkript-Pfad des Ziel-Tasks: ${transcriptFile}`,
    `Letzter Status: ${digest?.lastStatus || 'idle'}${reason ? ` (AuslÃ¶ser: ${reason})` : ''}`,
    '',
    'Letzte Transkript-Schritte:',
    tailLines,
    ...(userInstr ? ['', 'Benutzer-Anweisungen / erteilte Berechtigungen fÃ¼r den Ziel-Task:', userInstr] : []),
    '',
    'Dein Auftrag:',
    `1. Lies das Transkript des Ziel-Tasks unter "${transcriptFile}" (sowie relevante Workspace-Dateien), um genau zu verstehen, was schiefging, was noch offen ist oder was ihn blockiert.`,
    `2. Besprich das Problem direkt mit dem Ziel-Task: Sende Ã¼ber das AntiDottie-MCP-Tool \`ag_send_message\` mit \`task_id: "${task.id}"\` eine klare Diagnose, RÃ¼ckfragen oder konkrete LÃ¶sungsschritte direkt an den anderen Task, damit ihr die LÃ¶sung abstimmt.`,
    '3. Fasse am Ende kurz die Ursache, das Ergebnis eurer Abstimmung und die nÃ¤chsten Schritte zusammen.',
  ].join('\n');
}

export function canAutoSpawnAdvisor(task, conv, upd, digest = null) {
  if (!task?.spawnAdvisor) return { ok: false, reason: 'disabled' };
  if (isAdvisorTask(task, conv)) return { ok: false, reason: 'is_advisor' };
  if (digest?.hasActiveBgWork) return { ok: false, reason: 'waiting_bg' };
  if (state?.settings?.protectWorkingTasks !== false && getActiveWorkForTask(task.id, { digest, knownConversations: listCache.items, useCache: false }).active) {
    return { ok: false, reason: 'waiting_active_work' };
  }
  const maxAdv = Number(state?.settings?.maxAdvisorsPerTask ?? 2);
  if (maxAdv > 0 && (task.advisorsSpawned || 0) >= maxAdv) return { ok: false, reason: 'max_advisors' };
  if (upd && task.advisorForUpdateTime && task.advisorForUpdateTime === upd) return { ok: false, reason: 'already_spawned_for_stop' };
  const cooldown = Number(state?.settings?.advisorCooldownSec || 600);
  if (task.lastAdvisorAt && ((Date.now() - Date.parse(task.lastAdvisorAt)) / 1000) < cooldown) {
    return { ok: false, reason: 'cooldown' };
  }
  const candIds = new Set(Array.isArray(task.advisorIds) ? task.advisorIds : []);
  if (task.advisorId) candIds.add(task.advisorId);
  for (const st of Object.values(state?.tasks || {})) {
    if (st?.advisorTargetId === task.id && st.id) candIds.add(st.id);
  }
  const rawTitle = String(task.title || '').trim();
  const normTitle = rawTitle && !UUID_RE.test(rawTitle) ? rawTitle.toLowerCase() : '';
  if (normTitle) {
    const suffix = `: ${normTitle}`;
    for (const c of [...listCache.items, ...Object.values(state?.tasks || {})]) {
      if (c?.id && c.id !== task.id && isAdvisorTask(c) && String(c.title || '').trim().toLowerCase().endsWith(suffix)) {
        candIds.add(c.id);
      }
    }
  }
  for (const advId of candIds) {
    if (!advId) continue;
    const c = listCache.items.find((x) => x.id === advId);
    const st = state?.tasks?.[advId];
    if (c?.runState === 'running' || st?.lastRunState === 'running') {
      return { ok: false, reason: 'advisor_running' };
    }
    const advDig = ag.digestTranscript(advId);
    if (advDig?.hasActiveBgWork) {
      return { ok: false, reason: 'advisor_waiting_bg' };
    }
    const createdAt = st?.addedAt || c?.createTime;
    if (createdAt && ((Date.now() - Date.parse(createdAt)) / 1000) < cooldown) {
      return { ok: false, reason: 'cooldown' };
    }
  }
  return { ok: true, reason: '' };
}

async function generateDiagnosticMessage(task, digest) {
  const fallback = defaultDiagnosticQuestion(task);
  const ep = ctx.getModelEndpoint();
  const model = await probeLocalModel(ep.host, ep.port, 2500, ep.cloudFallback || null, { localEnabled: ep.localEnabled !== false });
  if (!model.enabled) return { message: fallback, by: 'heuristic' };
  const isEn = activeLang() === 'en';
  const sys = isEn
    ? 'You are AntiDottie, a project manager supervising AI agents inside Antigravity. Write ONLY the direct message to the stopped agent (plain text, concise, max 500 chars).'
    : 'Du bist AntiDottie, ein Projektmanager, der KI-Agenten in Antigravity betreut. Schreibe AUSSCHLIESSLICH die direkte Nachricht an den gestoppten Agenten (Klartext, prÃ¤gnant, max. 500 Zeichen).';
  const user = (isEn ? [
    `Task title: ${task.title}`,
    'The agent just stopped. Recent transcript steps:',
    ...(digest?.lines || []).map((l) => `- ${l}`),
    `User instructions: ${task.instructions?.trim() || '(none)'}`,
    'Write a direct, constructive message asking the agent what went wrong, what is blocking it or still open, and what concrete next step it recommends.',
  ] : [
    `Task-Titel: ${task.title}`,
    'Der Agent hat gerade gestoppt. Letzte Schritte:',
    ...(digest?.lines || []).map((l) => `- ${l}`),
    `Benutzer-Anweisungen: ${task.instructions?.trim() || '(keine)'}`,
    'Schreibe eine direkte, konstruktive RÃ¼ckfrage an den Agenten: Was ist schiefgelaufen oder blockiert dich, was ist noch offen, und welchen nÃ¤chsten Schritt schlÃ¤gst du vor?',
  ]).join('\n');
  try {
    const text = String(await chatLocal(model, [{ role: 'system', content: sys }, { role: 'user', content: user }], { maxTokens: 32768 }) || '').trim();
    if (text) return { message: clip(text, 600), by: model.model_id };
  } catch { /* fallback */ }
  return { message: fallback, by: 'heuristic' };
}

export async function askTaskNow(id, { source = 'ui', digest = null, customMessage = '', upd = null, by = '' } = {}) {
  if (!UUID_RE.test(String(id))) throw new Error(L('Ungueltige Task-ID.', 'Invalid task ID.'));
  if (source !== 'ui' && state.settings.mode !== 'steer') {
    throw new Error(L('Modus â€žNur beobachtenâ€œ: Nachfragen ist gesperrt.', 'Observe-only mode: asking tasks is disabled.'));
  }
  await ensureKnown(id);
  const cached = listCache.items.find((c) => c.id === id);
  const t = state.tasks[id];
  const title = t?.title || cached?.title || id;
  const dig = digest || ag.digestTranscript(id);
  let msg = String(customMessage || '').trim();
  let usedBy = by || source;
  if (!msg) {
    const gen = await generateDiagnosticMessage(t || { id, title, instructions: '' }, dig);
    msg = gen.message;
    if (!by) usedBy = gen.by;
  }
  if (source !== 'ui') {
    const guard = await shouldDeferAutoPostForUserReply(id, t);
    if (guard.defer) {
      saveState(); writeSnapshot();
      return { id, title, deferred: true, reason: guard.reason };
    }
  }
  const res = await ag.sendAsUser(id, safeMessage(msg + FOOTER[activeLang()]));
  const effUpd = upd || cached?.updateTime || t?.lastUpdateTime || null;
  if (t) {
    t.diagState = 'asked';
    t.diagAskedUpdateTime = effUpd;
    t.sendFailures = 0;
    t.lastNudgeAt = nowIso();
    t.nudges = (t.nudges || 0) + 1;
    t.status = 'discussing';
    clearAttention(t);
    t.note = L(`RÃ¼ckfrage gesendet (${usedBy}) â€“ warte auf ErklÃ¤rungâ€¦`, `Diagnostic question sent (${usedBy}) â€“ waiting for explanationâ€¦`);
  }
  addEvent('discuss', id, title, L(`Bei Stopp nachgefragt (${usedBy}): ${clip(msg, 260)}`, `Asked on stop (${usedBy}): ${clip(msg, 260)}`));
  saveState(); writeSnapshot();
  return { id, title, by: usedBy, ...res };
}

export async function spawnAdvisorForId(id, { model = '', source = 'ui', digest = null, reason = '', upd = null } = {}) {
  if (!UUID_RE.test(String(id))) throw new Error(L('Ungueltige Task-ID.', 'Invalid task ID.'));
  if (source !== 'ui' && state.settings.mode !== 'steer') {
    throw new Error(L('Modus â€žNur beobachtenâ€œ: Berater-Start ist gesperrt.', 'Observe-only mode: spawning advisor tasks is disabled.'));
  }
  await ensureKnown(id);
  const cached = listCache.items.find((c) => c.id === id);
  const t = state.tasks[id];
  const title = t?.title || cached?.title || id;
  if (isAdvisorTask(t || { title }, cached)) {
    throw new Error(L('Ein Berater-Task kann keinen weiteren Berater-Task starten.', 'An advisor task cannot spawn another advisor task.'));
  }
  const chosenModel = [model, t?.advisorModel, state.settings.advisorModel, 'pro'].find((m) => ag.isAllowedAgModel(m)) || 'pro';
  const dig = digest || ag.digestTranscript(id);
  const advTitle = clip(`${L('Berater', 'Advisor')}: ${title}`, 120);
  const prompt = buildAdvisorPrompt(t || { id, title, instructions: '' }, dig, reason);
  const conv = await ag.createConversation({
    title: advTitle,
    prompt,
    model: chosenModel,
    tags: ['ad-managed', 'ad-advisor'],
  });
  listCache.items.unshift(conv);
  setTask(conv.id, { watch: true, keepAlive: false, askOnStop: false, spawnAdvisor: false }, conv.title);
  if (state.tasks[conv.id]) {
    state.tasks[conv.id].settleUntil = Date.now() + 25000;
    state.tasks[conv.id].advisorTargetId = id;
  }
  const effUpd = upd || cached?.updateTime || t?.lastUpdateTime || null;
  if (t) {
    t.advisorId = conv.id;
    t.advisorIds = [...new Set([...(Array.isArray(t.advisorIds) ? t.advisorIds : (t.advisorId ? [t.advisorId] : [])), conv.id])];
    t.lastAdvisorAt = nowIso();
    t.advisorForUpdateTime = effUpd;
    t.advisorsSpawned = (t.advisorsSpawned || 0) + 1;
    t.diagState = '';
    t.status = 'advisor';
    clearAttention(t);
    t.judgedUpdateTime = effUpd;
    t.note = L(`Berater-Task gestartet (${chosenModel}): ${conv.title}`, `Advisor task started (${chosenModel}): ${conv.title}`);
  }
  addEvent('advisor', id, title, L(`Neuen Berater-Task gestartet (${chosenModel}) â†’ ${conv.title} (${conv.id})`, `Started Advisor task (${chosenModel}) â†’ ${conv.title} (${conv.id})`));
  saveState(); writeSnapshot();
  return { id: conv.id, title: conv.title, targetId: id, model: chosenModel };
}

function buildContinuationNudge(task, incomplete) {
  const details = (incomplete?.signals || []).slice(0, 3).map((x) => x.detail).filter(Boolean);
  const sigStr = details.join(' Â· ');
  const parts = [sigStr
    ? L(
        `Dein letzter Bericht nennt noch offene Punkte/Ziele (${sigStr}). Bitte fahre jetzt direkt und selbststÃ¤ndig mit diesen nÃ¤chsten Schritten fort, bis das Gesamtziel vollstÃ¤ndig erreicht und verifiziert ist.`,
        `Your last report still lists remaining work/targets (${sigStr}). Please proceed autonomously with these next steps right away until the full goal is achieved and verified.`
      )
    : L(
        'Es sind noch offene Punkte aus deinem letzten Zwischenstand Ã¼brig. Bitte fahre selbststÃ¤ndig mit den nÃ¤chsten Schritten fort.',
        'Remaining work is still open from your last milestone report. Please continue autonomously with the next steps.'
      )];
  if (task?.instructions?.trim()) parts.push(`${L('Vorgaben des Benutzers', 'User instructions')}:\n${task.instructions.trim()}`);
  if (state?.settings?.globalInstructions?.trim()) parts.push(`${L('Allgemeine Vorgaben', 'Global instructions')}:\n${state.settings.globalInstructions.trim()}`);
  return parts.join('\n\n');
}

async function decide(task, conv, digest, { phase = 'normal', canAsk = false, canAdvisor = false } = {}) {
  const hasInstr = Boolean((task.instructions || '').trim() || state.settings.globalInstructions.trim());
  const rawFullLast = ag.resolveLastPlannerText(task.id, digest);
  const incomplete = digest.lastTextTruncated
    ? ag.detectIncompleteSignals(rawFullLast, {
        checklistState: digest.checklistState,
        checklistStepIndex: digest.checklistStepIndex,
        lastHumanPromptStepIndex: digest.lastHumanPromptStepIndex,
      })
    : (digest.incomplete || ag.detectIncompleteSignals(rawFullLast, {
        checklistState: digest.checklistState,
        checklistStepIndex: digest.checklistStepIndex,
        lastHumanPromptStepIndex: digest.lastHumanPromptStepIndex,
      }));

  const heuristic = (digest.verdict === 'finished' && incomplete.strong)
    ? (task.keepAlive ? 'continue' : (canAsk ? 'ask' : 'continue'))
    : canAsk && digest.verdict !== 'finished' ? 'ask'
    : digest.verdict === 'finished' ? 'done'
    : digest.verdict === 'question' ? (hasInstr ? 'continue' : (canAdvisor ? 'advisor' : 'blocked'))
    : (task.keepAlive ? 'continue' : (canAdvisor ? 'advisor' : 'blocked'));

  const heurResult = (why) => ({
    verdict: heuristic,
    message: heuristic === 'ask'
      ? defaultDiagnosticQuestion(task)
      : heuristic === 'continue'
        ? (incomplete.strong ? buildContinuationNudge(task, incomplete) : defaultNudge(task))
        : '',
    reason: heuristic === 'blocked' ? L('Agent stellt eine Frage, zu der keine Anweisungen vorliegen.', 'Agent asked a question not covered by your instructions.') : why,
    action: heuristic === 'blocked' ? defaultAttentionAction('blocked', task, digest) : '',
    by: 'heuristic',
  });
  const ep = ctx.getModelEndpoint();
  const model = await probeLocalModel(ep.host, ep.port, 2500, ep.cloudFallback || null, { localEnabled: ep.localEnabled !== false });
  if (!model.enabled) return heurResult(L('Heuristik (kein lokales Modell aktiv)', 'Heuristic (no local model active)'));
  const isEn = activeLang() === 'en';
  const sys = isEn
    ? 'You are AntiDottie, a project manager supervising AI agents inside Antigravity. Reply ONLY with a single JSON object, with no text before or after.'
    : 'Du bist AntiDottie, ein Projektmanager, der KI-Agenten in Antigravity beaufsichtigt. Antworte AUSSCHLIESSLICH mit einem einzigen JSON-Objekt, ohne Erklaerung davor oder danach.';
  const allowed = ['"done"', '"continue"', ...(canAsk ? ['"ask"'] : []), ...(canAdvisor ? ['"advisor"'] : []), '"blocked"'].join('|');

  const nCtx = Number(model.n_ctx || 0);
  const replyBudget = (nCtx && nCtx < 4096) ? 1800 : (!nCtx || nCtx < 8192) ? 2800 : 3600;
  const headChars = Math.floor(replyBudget * 0.25);
  const tailChars = replyBudget - headChars - 50;
  const maxTokens = 32768;

  const origGoal = ag.readOriginalGoal(task.id, { maxChars: 450, stripEnvelope: true });
  const latestHuman = digest.lastHumanPrompt && digest.lastHumanPrompt !== origGoal ? clip(digest.lastHumanPrompt, 300) : '';
  const openItems = incomplete.openChecklistItems || [];
  const checklistLine = openItems.length
    ? `${openItems.slice(0, 5).map((x) => `[${x.status}] ${x.title}`).join('; ')}${digest.checklistPossiblyStale ? (isEn ? ' (may be stale â€” predates latest user message)' : ' (evtl. veraltet â€” vor letzter Nutzeranfrage)') : ''}`
    : '';
  const priorSteps = (digest.priorLines || []).slice(-4);
  const finalReply = ag.clipHeadTail(rawFullLast, replyBudget, { headChars, tailChars });

  const user = isEn ? [
    `Task title: ${clip(task.title, 120)}`,
    `Original goal: ${origGoal || '(unknown)'}`,
    latestHuman ? `Latest human request: ${latestHuman}` : '',
    checklistLine ? `Open checklist items: ${checklistLine}` : '',
    priorSteps.length ? 'Prior steps (before final reply):' : '',
    ...priorSteps.map((l) => `- ${l}`),
    phase === 'after-ask'
      ? 'AntiDottie previously asked this task what went wrong or what is open. Final agent message (head+tail if long):'
      : 'The task stopped (status: idle). Final agent message (head+tail if long):',
    finalReply || '(none)',
    `Heuristic hint: ${digest.verdict === 'finished' ? (incomplete.strong ? 'Agent wrote a milestone report that still lists remaining work/targets' : 'Agent wrote a final response') : digest.verdict === 'question' ? 'Agent asked the user a question' : 'Agent stopped mid-work'}.`,
    `User instructions for this task: ${clip(task.instructions?.trim() || '(none)', 500)}`,
    `Global instructions: ${clip(state.settings.globalInstructions.trim() || '(none)', 400)}`,
    '',
    'Decide:',
    '- "done": Task is fully complete â€” the ORIGINAL goal is achieved, NO open checklist items, NO "Next Push / Next Steps / Remaining / Next Targets" section, and NO unreached target metrics at the end. An intermediate wave/milestone report listing next steps is "continue", NOT "done".',
    '- "continue": Work is still open, a milestone report lists remaining targets/next steps, or the agent waits for something already answered/granted in the user instructions. Write "message" as a concise concrete follow-up message (in English, max 600 chars) telling the agent to proceed with those exact next targets.',
    ...(canAsk ? ['- "ask": Task ended unexpectedly, had errors, or outcome is unclear â€” first ask the agent what went wrong, what is blocking it, and what it needs next. Write "message" as a concise diagnostic question (max 500 chars).'] : []),
    ...(canAdvisor ? ['- "advisor": Complex blocker, repeated failure, or peer review needed â€” start a separate Advisor Antigravity task to read this task\'s transcript and discuss/coordinate a fix with it. Leave "message" empty.'] : []),
    '- "blocked": ONLY use when a human MUST intervene (decision, login/CAPTCHA/payment, or missing permission). Leave "message" empty and fill "action" with 1-2 concrete sentences telling the user EXACTLY what they must do or decide. If the AI can solve it itself, choose "continue", "ask", or "advisor" instead.',
    `Format: {"verdict":${allowed},"reason":"short","message":"...","action":"concrete user step (required if verdict=blocked, else empty)"}`,
  ].filter(Boolean).join('\n') : [
    `Task-Titel: ${clip(task.title, 120)}`,
    `Urspruengliches Ziel: ${origGoal || '(unbekannt)'}`,
    latestHuman ? `Letzte Benutzer-Anfrage: ${latestHuman}` : '',
    checklistLine ? `Offene Checklisten-Punkte: ${checklistLine}` : '',
    priorSteps.length ? 'Vorherige Schritte (vor letzter Antwort):' : '',
    ...priorSteps.map((l) => `- ${l}`),
    phase === 'after-ask'
      ? 'AntiDottie hat diesen Task zuvor gefragt, was schiefgelaufen oder noch offen ist. Letzte Agenten-Antwort (Anfang+Ende bei langen Texten):'
      : 'Der Task steht still (Status: idle). Letzte Agenten-Antwort (Anfang+Ende bei langen Texten):',
    finalReply || '(keine)',
    `Heuristik-Einschaetzung: ${digest.verdict === 'finished' ? (incomplete.strong ? 'Agent hat einen Zwischen-/Meilensteinbericht mit offenen Zielen/Schritten geschrieben' : 'Agent hat eine Abschlussantwort geschrieben') : digest.verdict === 'question' ? 'Agent hat dem Benutzer eine Frage gestellt' : 'Agent wurde mitten in der Arbeit unterbrochen'}.`,
    `Spezielle Anweisungen des Benutzers fuer diesen Task: ${clip(task.instructions?.trim() || '(keine)', 500)}`,
    `Allgemeine Anweisungen: ${clip(state.settings.globalInstructions.trim() || '(keine)', 400)}`,
    '',
    'Entscheide:',
    '- "done": Aufgabe ist vollstaendig erledigt â€” das URSPRUENGLICHE Ziel ist erreicht, KEINE offenen Checklisten-Punkte, KEIN Abschnitt "Next Push / Next Steps / Naechste Schritte / Offene Punkte / Next Targets" und KEINE unerreichten Zielwerte am Ende. Ein Zwischen-/Wellenbericht mit naechsten Schritten ist "continue", NICHT "done".',
    '- "continue": Arbeit ist noch offen, ein Zwischenbericht nennt weitere Ziele/Schritte oder der Agent wartet auf etwas, das die Anweisungen abdecken. Schreibe "message" als kurze, konkrete Nachricht (Deutsch, max. 600 Zeichen), die direkt auf die naechsten offenen Ziele eingeht.',
    ...(canAsk ? ['- "ask": Task hat unerwartet gestoppt, hatte Fehler oder ist unklar â€” frage den Agenten zuerst gezielt, was schiefging, was ihn blockiert und was er als naechstes braucht. Schreibe "message" als kurze Rueckfrage (max. 500 Zeichen).'] : []),
    ...(canAdvisor ? ['- "advisor": Tieferes Problem, Fehleranalyse oder Abstimmung durch einen zweiten Agenten noetig â€” starte einen neuen Antigravity-Berater-Task, der das Transkript liest und direkt mit diesem Task spricht. "message" leer lassen.'] : []),
    '- "blocked": NUR nutzen, wenn ein Mensch zwingend eingreifen muss (Entscheidung, Login/CAPTCHA/Zahlung oder fehlende Berechtigung). "message" leer lassen und in "action" in 1-2 konkreten Saetzen erklaeren, WAS genau der Benutzer tun oder entscheiden soll. Kann die KI es selbst loesen, waehle stattdessen "continue", "ask" oder "advisor".',
    `Format: {"verdict":${allowed},"reason":"kurz","message":"...","action":"konkreter Schritt fuer den Benutzer (Pflicht bei blocked, sonst leer)"}`,
  ].filter(Boolean).join('\n');
  try {
    const text = await chatLocal(model, [{ role: 'system', content: sys }, { role: 'user', content: user }], { maxTokens, timeoutMs: 90000 });
    const j = extractJson(text);
    const valid = new Set(['done', 'continue', 'blocked', ...(canAsk ? ['ask'] : []), ...(canAdvisor ? ['advisor'] : [])]);
    if (j && valid.has(j.verdict)) {
      if (j.verdict === 'done' && incomplete.strong) {
        const sigSummary = incomplete.signals.slice(0, 2).map((x) => x.detail).join('; ');
        if (task.keepAlive) {
          return {
            verdict: 'continue',
            message: buildContinuationNudge(task, incomplete),
            reason: clip(`Guardrail overrode premature done (${sigSummary})`, 200),
            action: '',
            by: `${model.model_id}+guardrail`,
          };
        }
        if (canAsk) {
          return {
            verdict: 'ask',
            message: defaultDiagnosticQuestion(task),
            reason: clip(`Guardrail overrode premature done (${sigSummary})`, 200),
            action: '',
            by: `${model.model_id}+guardrail`,
          };
        }
        return {
          verdict: 'continue',
          message: buildContinuationNudge(task, incomplete),
          reason: clip(`Guardrail overrode premature done (${sigSummary})`, 200),
          action: '',
          by: `${model.model_id}+guardrail`,
        };
      }
      let msg = String(j.message || '').trim();
      if (j.verdict === 'ask' && !msg) msg = defaultDiagnosticQuestion(task);
      if (j.verdict === 'continue' && !msg) msg = incomplete.strong ? buildContinuationNudge(task, incomplete) : defaultNudge(task);
      return { verdict: j.verdict, message: msg, reason: clip(j.reason || '', 200), action: clip(j.action || '', 360), by: model.model_id };
    }
  } catch { /* fall through to heuristic */ }
  return heurResult(L('Heuristik (Modellantwort nicht auswertbar)', 'Heuristic (model output not parseable)'));
}

async function superviseOne(task, conv) {
  const s = state.settings;
  const prevRun = task.lastRunState;
  const run = conv ? conv.runState : 'unknown';
  const upd = conv?.updateTime || task.lastUpdateTime;
  if (conv && conv.title && conv.title !== '(ohne Titel)') task.title = conv.title;

  if (!conv) { clearAttention(task); task.status = 'missing'; task.note = L('Task nicht gefunden (archiviert oder gelÃ¶scht?).', 'Task not found (archived or deleted?).'); return; }

  if (run === 'running') {
    if (prevRun !== 'running') addEvent('running', task.id, task.title, L('Task lÃ¤uft.', 'Task running.'));
    task.runningTicks = prevRun === 'running' ? (task.runningTicks || 0) + 1 : 1;
    if (task.runningTicks >= 3) {
      if (task.nudges) task.nudges = 0; // visible progress
      if (task.diagState) { task.diagState = ''; task.diagAskedUpdateTime = null; }
    }
    clearAttention(task);
    task.lastRunState = run; task.lastUpdateTime = upd;

    const ctxUsage = (task.autoCompact || task.compactPending || task.awaitingCompactResume) ? readCtx(task.id) : null;
    if (task.awaitingCompactResume && ctxUsage && !ctxUsage.compactedAfterLastPlanner && ctxUsage.lastCheckpointStepIndex !== null && ctxUsage.stepIndex > ctxUsage.lastCheckpointStepIndex) {
      task.awaitingCompactResume = false;
      task.resumedCheckpointIndex = ctxUsage.lastCheckpointStepIndex;
    }

    if (
      task.compactPending &&
      task.compactQueuedBy !== 'manual' &&
      ctxUsage &&
      (ctxUsage.compactedAfterLastPlanner || (ctxUsage.tokens > 0 && !exceedsCompactLimit(task, ctxUsage).exceeded))
    ) {
      task.compactPending = false;
      task.compactQueuedBy = '';
      task.compactFocusInstructions = '';
      task.compactForceRollover = false;
      addEvent('compact', task.id, task.title, L(
        'Vorgemerkte Auto-Komprimierung storniert â€“ Kontext bereits reduziert.',
        'Queued autocompact cancelled â€” context already reduced.'
      ));
    }

    if (task.autoCompact && !task.compactPending && s.mode === 'steer') {
      const check = exceedsCompactLimit(task, ctxUsage);
      const sinceCompact = task.lastCompactAt ? (Date.now() - Date.parse(task.lastCompactAt)) / 1000 : 9999;
      if (check.exceeded && ctxUsage.stepIndex !== task.lastCompactStepIndex && sinceCompact >= (s.compactCooldownSec || 300)) {
        const threshStr = check.unit === 'tokens' ? `${Math.round(check.value / 1000)}K` : `${check.value}%`;
        task.compactPending = true;
        task.compactQueuedBy = 'auto';
        task.compactResumeAfter = Boolean(s.continueAfterCompact);
        task.status = 'compact-queued';
        task.note = L(
          `Autocompact vorgemerkt ab ${threshStr} â€“ wartet bis der aktuelle Schritt endet (unterbricht nicht)â€¦`,
          `Autocompact queued at ${threshStr} â€“ waiting for current turn to finish (will not interrupt)â€¦`
        );
        addEvent('compact', task.id, task.title, task.note);
        return;
      }
    }

    if (task.compactPending) {
      task.status = 'compact-queued';
      if (!task.note) {
        task.note = L(
          'Komprimierung vorgemerkt â€“ wartet bis der Task pausiertâ€¦',
          'Compact queued â€“ waiting for task to pauseâ€¦'
        );
      }
    } else {
      task.status = 'running';
      task.note = '';
    }
    return;
  }

  // idle (or cancelling/unspecified)
  task.runningTicks = 0;
  if (task.settleUntil && Date.now() < task.settleUntil && prevRun !== 'running') { task.status = 'starting'; task.note = L('Task wird gestartetâ€¦', 'Starting taskâ€¦'); return; }
  const digest = ag.digestTranscript(task.id);
  task.lastExcerpt = digest.lastText || task.lastExcerpt || '';
  const idleAgeSec = upd ? (Date.now() - Date.parse(upd)) / 1000 : 9999;
  if (prevRun === 'running') {
    addEvent(digest.verdict === 'finished' ? 'finished' : 'stopped', task.id, task.title,
      digest.verdict === 'finished'
        ? L(`Task beendet. ${clip(digest.lastText, 200)}`, `Task finished. ${clip(digest.lastText, 200)}`)
        : L('Task angehalten (unterbrochen oder wartet).', 'Task stopped (interrupted or waiting).'));
  }
  task.lastRunState = run; task.lastUpdateTime = upd;

  if (run !== 'idle') { task.status = run; return; }

  const idleCtxUsage = (task.autoCompact || task.compactPending || task.awaitingCompactResume) ? readCtx(task.id) : null;

  const activeWork = s.protectWorkingTasks !== false
    ? await getActiveWorkForTaskAsync(task.id, { digest, knownConversations: listCache.items })
    : { active: digest.hasActiveBgWork };
  if ((s.protectWorkingTasks !== false && activeWork.active) || digest.hasActiveBgWork) {
    clearAttention(task);
    task.diagState = '';
    task.status = activeWork.active ? activeWorkStatus(activeWork) : 'waiting';
    task.note = activeWork.active
      ? formatActiveWorkNote(activeWork)
      : (digest.hasActiveTimer
          ? L('Wartet aktiv auf laufenden Timerâ€¦', 'Actively waiting on a scheduled timerâ€¦')
          : L('Wartet aktiv auf Hintergrund-Task(s)â€¦', 'Actively waiting on background task(s)â€¦'));
    return;
  }

  const baseline = { updateTime: upd, ...ag.inspectUserReplyState(task.id) };

  if (
    task.compactPending &&
    task.compactQueuedBy !== 'manual' &&
    idleCtxUsage?.compactedAfterLastPlanner
  ) {
    task.compactPending = false;
    task.compactQueuedBy = '';
    task.compactFocusInstructions = '';
    task.compactForceRollover = false;
  }

  // A. Post-checkpoint auto-continue (fires after Antigravity's native ~512K CHECKPOINT or manual UI /compact)
  const shouldAutoResumeCheckpoint = Boolean(
    task.awaitingCompactResume ||
    (task.autoCompact && (task.keepAlive || task.compactMode === 'native_guard') && Boolean(s.continueAfterCompact))
  );
  if (
    shouldAutoResumeCheckpoint &&
    idleCtxUsage?.compactedAfterLastPlanner &&
    idleCtxUsage.lastCheckpointStepIndex !== null &&
    idleCtxUsage.lastCheckpointStepIndex !== task.resumedCheckpointIndex
  ) {
    if (s.mode !== 'steer') {
      task.awaitingCompactResume = false;
      task.resumedCheckpointIndex = idleCtxUsage.lastCheckpointStepIndex;
    } else if (idleAgeSec >= 3) {
      const preGuard = await shouldDeferAutoPostForUserReply(task.id, task, { baseline });
      if (preGuard.defer) return;
      try {
        const resumeMsg = continueAfterCompactMessage(task, task.compactFocusInstructions || '');
        await ag.sendAsUser(task.id, safeMessage(resumeMsg + FOOTER[activeLang()]));
        task.awaitingCompactResume = false;
        task.compactPending = false;
        task.compactQueuedBy = '';
        task.compactFocusInstructions = '';
        task.resumedCheckpointIndex = idleCtxUsage.lastCheckpointStepIndex;
        task.compacts = (task.compacts || 0) + 1;
        task.lastNudgeAt = nowIso();
        task.status = 'running';
        clearAttention(task);
        task.note = L('Nach Checkpoint-Komprimierung automatisch mit Vorgaben fortgesetzt.', 'Auto-continued with instructions after compaction checkpoint.');
        addEvent('nudge', task.id, task.title, task.note);
        return;
      } catch (err) {
        task.awaitingCompactResume = false;
        markNeedsAttention(task, {
          kind: 'compact_resume_failed',
          reason: L(`Fortsetzen nach Komprimierung fehlgeschlagen: ${String(err.message || err).slice(0, 180)}`, `Continue after compact failed: ${String(err.message || err).slice(0, 180)}`),
          action: defaultAttentionAction('compact_resume_failed'),
          eventKind: 'error',
        });
        return;
      }
    } else {
      task.status = 'compacting';
      return;
    }
  }

  // B. Execute queued non-interrupting Smart Compaction now that the task is safely idle
  if (task.compactPending) {
    if (task.compactQueuedBy !== 'manual') {
      const recheck = exceedsCompactLimit(task, idleCtxUsage);
      if (idleCtxUsage?.compactedAfterLastPlanner || !recheck.exceeded) {
        task.compactPending = false;
        task.compactQueuedBy = '';
        task.compactFocusInstructions = '';
        task.compactForceRollover = false;
        task.status = '';
        task.note = '';
        addEvent('compact', task.id, task.title, L(
          `Vorgemerkte Auto-Komprimierung Ã¼bersprungen â€“ Kontext liegt jetzt bei ${idleCtxUsage?.pct ?? 0}% (unter Limit).`,
          `Skipped queued autocompact â€” context is now ${idleCtxUsage?.pct ?? 0}% (below threshold).`
        ));
      }
    }
  }
  if (task.compactPending) {
    if (idleAgeSec < 4) {
      task.status = 'compact-queued';
      return;
    }
    if (s.mode !== 'steer') {
      task.status = 'compact-queued';
      task.note = L('Modus â€žNur beobachtenâ€œ â€“ vorgemerkte Komprimierung pausiert.', 'Observe-only mode â€“ queued compaction paused.');
      return;
    }
    try {
      const resCompact = await performSmartCompact(task.id, conv, task, idleCtxUsage, {
        source: 'supervisor-queued',
        shouldContinue: Boolean(task.compactResumeAfter),
        focusInstructions: task.compactFocusInstructions || '',
        forceRollover: Boolean(task.compactForceRollover),
        baseline,
      });
      if (!resCompact?.queued) {
        if (state.tasks[task.id]) {
          state.tasks[task.id].compactPending = false;
          state.tasks[task.id].compactQueuedBy = '';
        }
      }
      return;
    } catch (err) {
      task.compactPending = false;
      task.compactQueuedBy = '';
      task.lastCompactAt = nowIso();
      markNeedsAttention(task, {
        kind: 'compact_failed',
        reason: L(`Komprimierung fehlgeschlagen: ${String(err.message || err).slice(0, 180)}`, `Compaction failed: ${String(err.message || err).slice(0, 180)}`),
        action: defaultAttentionAction('compact_failed'),
        eventKind: 'error',
      });
      return;
    }
  }

  // C. Idle Autocompact check (runs before keepAlive nudge when idle & threshold exceeded)
  if (task.autoCompact && (digest.verdict !== 'finished' || digest.incomplete?.strong)) {
    const ctxUsage = idleCtxUsage;
    const check = exceedsCompactLimit(task, ctxUsage);
    if (check.exceeded) {
      const sinceCompact = task.lastCompactAt ? (Date.now() - Date.parse(task.lastCompactAt)) / 1000 : 9999;
      const threshStr = check.unit === 'tokens' ? `${Math.round(check.value / 1000)}K` : `${check.value}%`;
      if (s.mode !== 'steer') {
        task.note = L(
          `Modus â€žNur beobachtenâ€œ â€“ Autocompact-Grenze (${threshStr}) erreicht, keine Komprimierung gestartet.`,
          `Observe-only mode â€“ Autocompact limit (${threshStr}) reached, compaction not started.`
        );
      } else if (
        ctxUsage.stepIndex !== task.lastCompactStepIndex &&
        idleAgeSec >= Math.min(s.graceSec, 15) &&
        sinceCompact >= (s.compactCooldownSec || 300)
      ) {
        const shouldResume = shouldContinueAfterCompact(task, conv, null);
        try {
          await performSmartCompact(task.id, conv, task, ctxUsage, {
            source: 'autocompact',
            shouldContinue: shouldResume,
          });
          return;
        } catch (err) {
          task.lastCompactAt = nowIso();
          markNeedsAttention(task, {
            kind: 'compact_failed',
            reason: L(`Autocompact fehlgeschlagen: ${String(err.message || err).slice(0, 180)}`, `Autocompact failed: ${String(err.message || err).slice(0, 180)}`),
            action: defaultAttentionAction('compact_failed'),
            eventKind: 'error',
          });
          return;
        }
      }
    }
  }

  if (!task.keepAlive && !task.askOnStop && !task.spawnAdvisor) {
    if (digest.verdict === 'finished') {
      clearAttention(task);
      if (digest.incomplete?.strong) {
        task.status = 'stopped';
        task.note = L(
          `Zwischenstand mit offenen Punkten: ${digest.incomplete.signals.slice(0, 2).map((x) => x.detail).join('; ')}`,
          `Milestone report with remaining work: ${digest.incomplete.signals.slice(0, 2).map((x) => x.detail).join('; ')}`
        );
      } else {
        task.status = 'finished';
        task.note = '';
        if (isOrphanTask(task)) delete state.tasks[task.id];
      }
      return;
    }
    if (task.compactMode === 'native_guard' && task.awaitingCompactResume) {
      task.status = 'native-compact-guard';
      return;
    }
    if (task.needsAttention && task.status === 'attention' && (task.attentionAction || task.note)) {
      if (!task.attentionAction) task.attentionAction = defaultAttentionAction(task.attentionKind || 'blocked');
      return;
    }
    if (digest.verdict === 'question') {
      clearAttention(task);
      task.status = 'asks';
      task.note = L('Der Agent hat eine RÃ¼ckfrage gestellt und wartet auf eine Antwort.', 'The agent asked a question and is waiting for your reply.');
      task.attentionKind = 'asks';
      task.attentionReason = task.note;
      task.attentionAction = defaultAttentionAction('asks');
      return;
    }
    clearAttention(task);
    task.status = 'stopped';
    task.note = '';
    if (isOrphanTask(task)) delete state.tasks[task.id];
    return;
  }

  // Automatic reaction logic (askOnStop / keepAlive / spawnAdvisor)
  if (s.deferIfUserReplied && baseline.hasUnansweredHumanPost) {
    await shouldDeferAutoPostForUserReply(task.id, task, { baseline });
    return;
  }
  if (task.judgedUpdateTime === upd && ['finished', 'attention', 'advisor'].includes(task.status)) return;
  if (task.diagState === 'asked' && task.diagAskedUpdateTime === upd) { task.status = 'discussing'; return; }
  if (s.mode !== 'steer') { task.status = 'stopped'; task.note = L('Modus â€žNur beobachtenâ€œ â€“ keine automatische Nachricht.', 'Observe-only mode â€“ no automatic message sent.'); return; }
  if (idleAgeSec < s.graceSec) { task.status = 'idle-wait'; task.note = L(`Wartet ${s.graceSec} s, bevor reagiert wirdâ€¦`, `Waiting ${s.graceSec} s before reactingâ€¦`); return; }
  const sinceNudge = task.lastNudgeAt ? (Date.now() - Date.parse(task.lastNudgeAt)) / 1000 : 9999;
  if (sinceNudge < s.cooldownSec) {
    task.status = task.diagState === 'asked' ? 'discussing' : 'nudged';
    task.note = L('Nachricht gesendet, warte auf Fortschrittâ€¦', 'Message sent, waiting for progressâ€¦');
    return;
  }

  const advCheck = canAutoSpawnAdvisor(task, conv, upd, digest);
  const escalateToAdvisor = async (reasonStr) => {
    try {
      await spawnAdvisorForId(task.id, { source: 'supervisor', digest, reason: reasonStr, upd });
    } catch (err) {
      task.diagState = '';
      markNeedsAttention(task, {
        kind: 'advisor_failed',
        reason: L(`Berater-Start fehlgeschlagen: ${String(err.message || err).slice(0, 180)}`, `Advisor start failed: ${String(err.message || err).slice(0, 180)}`),
        action: defaultAttentionAction('advisor_failed'),
        eventKind: 'error',
        upd,
      });
    }
  };

  if ((task.nudges || 0) >= s.maxNudges) {
    if (advCheck.ok) { await escalateToAdvisor(`maxNudges (${s.maxNudges})`); return; }
    task.diagState = '';
    markNeedsAttention(task, {
      kind: 'max_nudges',
      reason: L(`Max. ${s.maxNudges} automatische Nachrichten ohne Fortschritt erreicht.`, `Reached max ${s.maxNudges} automatic messages without progress.`),
      action: defaultAttentionAction('max_nudges'),
      upd,
    });
    return;
  }

  const phase = task.diagState === 'asked' ? 'after-ask' : 'normal';
  const canAsk = Boolean(task.askOnStop) && phase === 'normal';
  const canAdvisor = advCheck.ok;
  const d = await decide(task, conv, digest, { phase, canAsk, canAdvisor });

  if (d.verdict === 'done') {
    task.status = 'finished'; clearAttention(task); task.nudges = 0; task.diagState = ''; task.diagAskedUpdateTime = null; task.judgedUpdateTime = upd;
    task.note = d.reason || L('Aufgabe erledigt.', 'Task completed.');
    addEvent('finished', task.id, task.title, L(`AntiDottie: erledigt (${d.by}). ${d.reason}`, `AntiDottie: completed (${d.by}). ${d.reason}`));
    return;
  }
  const postDecideGuard = await shouldDeferAutoPostForUserReply(task.id, task, { baseline });
  if (postDecideGuard.defer) return;
  if (d.verdict === 'ask' && canAsk) {
    try {
      await askTaskNow(task.id, { source: 'supervisor', digest, customMessage: d.message, upd, by: d.by });
    } catch (err) {
      task.sendFailures = (task.sendFailures || 0) + 1;
      task.lastNudgeAt = nowIso();
      markNeedsAttention(task, {
        kind: 'ask_failed',
        reason: L(`Nachfragen fehlgeschlagen (${task.sendFailures}/3): ${String(err.message || err).slice(0, 200)}`, `Ask failed (${task.sendFailures}/3): ${String(err.message || err).slice(0, 200)}`),
        action: defaultAttentionAction('ask_failed'),
        eventKind: 'error',
        upd: task.sendFailures >= 3 ? upd : null,
      });
    }
    return;
  }
  if (d.verdict === 'advisor' && canAdvisor) {
    await escalateToAdvisor(d.reason || d.by);
    return;
  }
  if (d.verdict === 'blocked') {
    if (canAdvisor) { await escalateToAdvisor(d.reason || 'blocked'); return; }
    if (canAsk) {
      try {
        await askTaskNow(task.id, { source: 'supervisor', digest, customMessage: defaultDiagnosticQuestion(task), upd, by: d.by });
      } catch (err) {
        task.sendFailures = (task.sendFailures || 0) + 1;
        task.lastNudgeAt = nowIso();
        markNeedsAttention(task, {
          kind: 'ask_failed',
          reason: L(`Nachfragen fehlgeschlagen (${task.sendFailures}/3): ${String(err.message || err).slice(0, 200)}`, `Ask failed (${task.sendFailures}/3): ${String(err.message || err).slice(0, 200)}`),
          action: defaultAttentionAction('ask_failed'),
          eventKind: 'error',
          upd: task.sendFailures >= 3 ? upd : null,
        });
      }
      return;
    }
    const hasConcreteAction = Boolean(String(d.action || '').trim());
    if (d.by !== 'heuristic' && !hasConcreteAction && task.keepAlive && digest.verdict !== 'question' && (task.nudges || 0) < s.maxNudges) {
      d.message = defaultNudge(task);
    } else {
      task.diagState = '';
      markNeedsAttention(task, {
        kind: 'blocked',
        reason: d.reason || L('Wartet auf eine Entscheidung/Berechtigung, die nicht in den Anweisungen steht.', 'Waiting for a decision or permission not covered by instructions.'),
        action: d.action || defaultAttentionAction('blocked'),
        upd,
      });
      return;
    }
  }
  // verdict === 'continue'
  if (!task.keepAlive && phase !== 'after-ask') {
    task.status = 'stopped'; task.judgedUpdateTime = upd;
    task.note = d.reason || L('Task gestoppt.', 'Task stopped.');
    return;
  }
  try {
    await ag.sendAsUser(task.id, safeMessage(d.message + FOOTER[activeLang()]));
    task.nudges = (task.nudges || 0) + 1;
    task.sendFailures = 0;
    task.lastNudgeAt = nowIso();
    task.diagState = ''; task.diagAskedUpdateTime = null;
    task.status = 'nudged'; clearAttention(task);
    task.note = L(`Nachricht ${task.nudges}/${s.maxNudges} gesendet.`, `Sent message ${task.nudges}/${s.maxNudges}.`);
    addEvent('nudge', task.id, task.title, L(`Weitergemacht (${d.by}, ${task.nudges}/${s.maxNudges}): ${clip(d.message, 260)}`, `Continued (${d.by}, ${task.nudges}/${s.maxNudges}): ${clip(d.message, 260)}`));
  } catch (err) {
    task.sendFailures = (task.sendFailures || 0) + 1;
    task.lastNudgeAt = nowIso();
    markNeedsAttention(task, {
      kind: 'send_failed',
      reason: L(`Senden fehlgeschlagen (${task.sendFailures}/3): ${String(err.message || err).slice(0, 200)}`, `Send failed (${task.sendFailures}/3): ${String(err.message || err).slice(0, 200)}`),
      action: defaultAttentionAction('send_failed'),
      eventKind: 'error',
      upd: task.sendFailures >= 3 ? upd : null,
    });
  }
}

export async function runCommCheck({ force = false, source = 'timer' } = {}) {
  const s = state.settings;
  if (!ag.bridgeAvailability().available) return { ok: false, checked: 0, acted: 0, issues: [], reason: 'unavailable' };
  const intervalMs = Number(s.commCheckIntervalSec || 600) * 1000;
  if (!force) {
    if (!s.enabled || !s.commCheckEnabled) return { ok: false, skipped: true, reason: 'disabled', checked: 0, acted: 0, issues: [] };
    if (lastCommCheckMs && (Date.now() - lastCommCheckMs) < intervalMs) {
      return { ok: false, skipped: true, reason: 'interval', checked: 0, acted: 0, issues: [] };
    }
  }
  lastCommCheckMs = Date.now();
  lastCommCheckAt = nowIso();

  const recentCutoff = Date.now() - 2 * 60 * 60 * 1000;
  const pool = listCache.items.filter((c) => {
    if (!c || c.archived || isTempCompactor(c)) return false;
    const updMs = Date.parse(c.updateTime || 0) || 0;
    return c.runState === 'running' || Boolean(state.tasks[c.id]) || updMs >= recentCutoff;
  }).slice(0, 15);

  if (!pool.length) {
    if (force) {
      addEvent('comm-check', '', '', L('KommunikationsprÃ¼fung: keine aktiven Tasks im Zeitraum.', 'Communication check: no active tasks in window.'));
      saveState(); writeSnapshot();
    }
    return { ok: true, checked: 0, acted: 0, issues: [] };
  }

  const candidates = pool.map((c) => {
    const st = state.tasks[c.id];
    const dg = ag.digestTranscript(c.id);
    const aw = getActiveWorkForTask(c.id, { digest: dg, knownConversations: listCache.items, useCache: true });
    return {
      id: c.id,
      title: c.title,
      runState: c.runState,
      status: st?.status || '',
      verdict: dg.verdict || 'unknown',
      hasActiveBgWork: Boolean(dg.hasActiveBgWork || (s.protectWorkingTasks !== false && aw.active)),
      lastText: clip(dg.lastText || st?.lastExcerpt || '', 300),
      isAdvisor: isAdvisorTask(st, c),
    };
  });

  let rawIssues = [];
  let usedBy = 'heuristic';
  const ep = ctx.getModelEndpoint();
  const model = await probeLocalModel(ep.host, ep.port, 2500, ep.cloudFallback || null, { localEnabled: ep.localEnabled !== false });
  if (model.enabled) {
    const isEn = activeLang() === 'en';
    const sys = isEn
      ? 'You are AntiDottie supervising multiple Antigravity agents. Reply ONLY with a single JSON object, no prose.'
      : 'Du bist AntiDottie und koordiniert mehrere Antigravity-Agenten. Antworte AUSSCHLIESSLICH mit einem einzigen JSON-Objekt ohne Prosa.';
    const user = [
      `Inspect these ${candidates.length} active/recent Antigravity tasks for communication problems, stalled handoffs, or unanswered peer questions:`,
      JSON.stringify(candidates),
      `Global user instructions: ${s.globalInstructions.trim() || '(none)'}`,
      '',
      'Rules:',
      '- NEVER message tasks that are currently "running", "finished", or actively waiting ("hasActiveBgWork": true) unless a peer finished and a handoff is stalled.',
      '- Only report real communication/coordination issues where a concrete message or Advisor can unstick work. Return {"issues":[]} when everything looks healthy.',
      '- Max 2 issues.',
      'Format: {"issues":[{"taskId":"<uuid>","peerId":"<uuid or empty>","kind":"handoff|clarify|advisor","reason":"<short>","message":"<concrete message to send>"}]}',
    ].join('\n');
    try {
      const txt = await chatLocal(model, [{ role: 'system', content: sys }, { role: 'user', content: user }], { maxTokens: 32768 });
      const parsed = extractJson(txt);
      if (parsed && Array.isArray(parsed.issues)) {
        rawIssues = parsed.issues.slice(0, 2);
        usedBy = model.model_id;
      }
    } catch { /* fallback to heuristic */ }
  } else {
    for (const cand of candidates) {
      if (rawIssues.length >= 2) break;
      if (cand.runState === 'idle' && !cand.hasActiveBgWork && cand.verdict === 'question') {
        const st = state.tasks[cand.id];
        if (s.globalInstructions.trim() || st?.instructions?.trim() || st?.spawnAdvisor) {
          rawIssues.push({
            taskId: cand.id,
            peerId: '',
            kind: st?.spawnAdvisor ? 'advisor' : 'clarify',
            reason: L('Offene RÃ¼ckfrage ohne Fortschritt erkannt.', 'Detected unanswered question without progress.'),
            message: st?.spawnAdvisor ? '' : defaultNudge(st || { id: cand.id, title: cand.title, instructions: '' }),
          });
        }
      }
    }
  }

  let acted = 0;
  const issues = [];
  for (const iss of rawIssues) {
    const tid = String(iss?.taskId || '').trim();
    if (!UUID_RE.test(tid)) continue;
    const conv = listCache.items.find((c) => c.id === tid);
    if (!conv || conv.archived || conv.runState === 'running') continue;
    const dg = ag.digestTranscript(tid);
    const st = state.tasks[tid];
    const reason = clip(iss?.reason || '', 200);
    const kind = String(iss?.kind || 'clarify');
    const msg = String(iss?.message || '').trim();
    const aw = s.protectWorkingTasks !== false ? await getActiveWorkForTaskAsync(tid, { digest: dg, knownConversations: listCache.items }) : null;
    if (aw?.active || (dg.hasActiveBgWork && kind !== 'handoff')) continue;
    const lastHelp = st?.lastCommHelpAt || st?.lastNudgeAt;
    if (lastHelp && ((Date.now() - Date.parse(lastHelp)) / 1000) < (s.cooldownSec || 120)) continue;

    issues.push({ taskId: tid, peerId: String(iss?.peerId || ''), kind, reason });
    if (s.mode !== 'steer') {
      addEvent('comm-check', tid, conv.title, L(
        `Kommunikationsproblem erkannt (Nur beobachten Â· ${usedBy}): ${reason}`,
        `Communication issue detected (Observe-only Â· ${usedBy}): ${reason}`
      ));
      continue;
    }

    try {
      const commGuard = await shouldDeferAutoPostForUserReply(tid, st);
      if (commGuard.defer) continue;
      if (kind === 'advisor' && st && canAutoSpawnAdvisor(st, conv, conv.updateTime, dg).ok) {
        await spawnAdvisorForId(tid, { source, digest: dg, reason: reason || 'comm-check', upd: conv.updateTime });
        if (state.tasks[tid]) state.tasks[tid].lastCommHelpAt = nowIso();
        acted += 1;
      } else if (msg) {
        await ag.sendAsUser(tid, safeMessage(msg + FOOTER[activeLang()]));
        if (st) {
          st.lastNudgeAt = nowIso();
          st.lastCommHelpAt = st.lastNudgeAt;
          st.status = 'nudged';
          clearAttention(st);
          st.note = reason || L('Kommunikationshilfe gesendet.', 'Communication help sent.');
        }
        addEvent('comm-check', tid, conv.title, L(
          `Kommunikationshilfe gesendet (${usedBy}, ${kind}): ${reason || clip(msg, 180)}`,
          `Sent communication help (${usedBy}, ${kind}): ${reason || clip(msg, 180)}`
        ));
        acted += 1;
      }
    } catch (err) {
      addEvent('error', tid, conv.title, L(
        `Kommunikationshilfe fehlgeschlagen: ${String(err?.message || err).slice(0, 180)}`,
        `Communication help failed: ${String(err?.message || err).slice(0, 180)}`
      ));
    }
  }

  if (force && acted === 0 && !issues.length) {
    addEvent('comm-check', '', '', L(
      `KommunikationsprÃ¼fung (${usedBy}): ${candidates.length} Task(s) geprÃ¼ft, keine Probleme gefunden.`,
      `Communication check (${usedBy}): checked ${candidates.length} task(s), no issues found.`
    ));
  }
  saveState(); writeSnapshot();
  return { ok: true, checked: candidates.length, acted, issues, by: usedBy };
}

export async function tick({ force = false } = {}) {
  if (ticking) {
    if (!force || !tickPromise) return;
    try { await tickPromise; } catch { /* ignore */ }
    if (ticking) return;
  }
  ticking = true;
  tickPromise = (async () => {
    try {
      refreshListBg(force);
      lastTickAt = nowIso();
      if (state.settings.enabled && ag.bridgeAvailability().available) {
        if (state.settings.autoWatchRunning) {
          const nowMs = Date.now();
          for (const c of listCache.items) {
            if (!c || c.archived || isTempCompactor(c) || c.runState !== 'running') continue;
            if (state.tasks[c.id] || isAdvisorTask(null, c)) continue;
            if ((manualReleaseUntil.get(c.id) || 0) > nowMs) continue;
            try {
              setTask(c.id, { watch: true, keepAlive: true, askOnStop: true, spawnAdvisor: true }, c.title);
            } catch { /* ignore */ }
          }
        }
        const byId = new Map(listCache.items.map((c) => [c.id, c]));
        for (const task of Object.values(state.tasks)) {
          if (!task.watch && !task.keepAlive && !task.autoCompact && !task.askOnStop && !task.spawnAdvisor && !task.compactPending && !task.awaitingCompactResume) {
            if (isOrphanTask(task) && !task.needsAttention) delete state.tasks[task.id];
            continue;
          }
          let conv = null;
          let notFound = false;
          try {
            conv = await ag.getConversation(task.id);
          } catch (err) {
            if (isNotFoundError(err)) notFound = true;
            else conv = byId.get(task.id) || null;
          }
          if (notFound || (conv && conv.archived)) {
            purgeTaskState(task.id);
            continue;
          }
          try { await superviseOne(task, conv); } catch (err) {
            task.note = `Fehler: ${String(err.message || err).slice(0, 160)}`;
          }
          if (state.tasks[task.id] && isOrphanTask(task) && !task.needsAttention) {
            delete state.tasks[task.id];
          }
        }
        try { await autoArchiveEndedAdvisors(); } catch { /* non-fatal */ }
        try { await swarm.tickSwarms(); } catch { /* non-fatal */ }
        try { await runCommCheck({ force: false, source: 'timer' }); } catch { /* non-fatal */ }
        saveState();
      }
      writeSnapshot();
    } finally {
      ticking = false;
      tickPromise = null;
    }
  })();
  return tickPromise;
}

/* ---------------- outbox (commands from Python/MCP tools) ---------------- */
async function processOutbox() {
  const dir = paths().outbox;
  let files = [];
  try { files = fs.readdirSync(dir); } catch { return; }
  for (const f of files) {
    const full = path.join(dir, f);
    if (f.endsWith('.result.json')) {
      try { if (Date.now() - fs.statSync(full).mtimeMs > 10 * 60 * 1000) fs.unlinkSync(full); } catch { /* ignore */ }
      continue;
    }
    if (!f.endsWith('.json')) continue;
    let cmd;
    try { cmd = JSON.parse(fs.readFileSync(full, 'utf8')); } catch { try { fs.unlinkSync(full); } catch { /* ignore */ } continue; }
    try { fs.unlinkSync(full); } catch { continue; }
    const id = String(cmd.id || f.replace(/\.json$/, ''));
    let result;
    try {
      const src = cmd.source || 'tool';
      if (cmd.type === 'send') result = { ok: true, ...(await sendMessage(cmd.taskId, cmd.message, { source: src })) };
      else if (cmd.type === 'compact') result = { ok: true, ...(await compactTask(cmd.taskId, {
        source: src,
        continueAfter: typeof cmd.continueAfter === 'boolean' ? cmd.continueAfter : null,
        focusInstructions: cmd.focusInstructions || '',
        forceRollover: Boolean(cmd.forceRollover),
        archivePrevious: typeof cmd.archivePrevious === 'boolean' ? cmd.archivePrevious : null,
      })) };
      else if (cmd.type === 'ask') result = { ok: true, ...(await askTaskNow(cmd.taskId, { source: src, customMessage: cmd.message || '' })) };
      else if (cmd.type === 'advisor') result = { ok: true, ...(await spawnAdvisorForId(cmd.taskId, { model: cmd.model || '', source: src, reason: cmd.reason || '' })) };
      else if (cmd.type === 'start') {
        const c = await startTask({
          title: cmd.title, prompt: cmd.prompt, model: cmd.model || 'flash',
          watch: cmd.watch !== false, keepAlive: Boolean(cmd.keepAlive),
          autoCompact: Boolean(cmd.autoCompact), askOnStop: Boolean(cmd.askOnStop), spawnAdvisor: Boolean(cmd.spawnAdvisor),
          compactUnit: cmd.compactUnit || '', compactValue: cmd.compactValue ?? null,
          instructions: cmd.instructions || '', source: src,
        });
        result = { ok: true, id: c.id, title: c.title };
      } else if (cmd.type === 'supervise') {
        const patch = {};
        for (const k of ['watch', 'keepAlive', 'autoCompact', 'askOnStop', 'spawnAdvisor', 'advisorModel', 'compactUnit', 'compactValue', 'compactResumeAfter', 'compactPending', 'instructions']) {
          if (cmd[k] !== undefined) patch[k] = cmd[k];
        }
        result = { ok: true, task: setTask(cmd.taskId, patch) };
      } else if (cmd.type === 'swarm_start') {
        if (src !== 'ui' && state.settings.mode !== 'steer') throw new Error(L('Modus â€žNur beobachtenâ€œ: Swarm-Start ist gesperrt.', 'Observe-only mode: starting swarms is disabled.'));
        result = { ok: true, swarm: await swarm.startSwarm(cmd) };
      } else if (cmd.type === 'swarm_stop') {
        result = { ok: true, swarm: await swarm.stopSwarm(cmd.swarmId, { archiveWorkers: cmd.archiveWorkers !== false }) };
      } else if (cmd.type === 'swarm_next') {
        if (src !== 'ui' && state.settings.mode !== 'steer') throw new Error(L('Modus â€žNur beobachtenâ€œ: Folge-Welle ist gesperrt.', 'Observe-only mode: follow-up wave is disabled.'));
        result = { ok: true, swarm: await swarm.launchNextWave(cmd.swarmId, Array.isArray(cmd.subtasks) ? cmd.subtasks : null) };
      } else if (cmd.type === 'swarm_archive_workers') {
        result = { ok: true, swarm: await swarm.archiveAllSwarmWorkers(cmd.swarmId) };
      } else if (cmd.type === 'rename') {
        result = { ok: true, ...(await renameTask(cmd.taskId, cmd.title)) };
      } else if (cmd.type === 'archive') {
        result = { ok: true, ...(await archiveTasks(Array.isArray(cmd.ids) ? cmd.ids : (cmd.taskId ? [cmd.taskId] : []))) };
      } else if (cmd.type === 'delete') {
        result = { ok: true, ...(await deleteTasks(Array.isArray(cmd.ids) ? cmd.ids : (cmd.taskId ? [cmd.taskId] : []))) };
      } else if (cmd.type === 'comm_check') {
        result = await runCommCheck({ force: true, source: src });
      } else if (cmd.type === 'audit') {
        result = await auditTasksWithLocalAi(Array.isArray(cmd.ids) ? cmd.ids : [], {
          source: src,
          maxBatch: Number(cmd.maxBatch) || 15,
          force: Boolean(cmd.force),
        });
      } else if (cmd.type === 'refresh') {
        await tick({ force: true });
        result = { ok: true };
      } else if (cmd.type === 'reload_sidecar') {
        const reqAgeMs = cmd.requestedAt ? (Date.now() - Number(cmd.requestedAt)) : 0;
        if (reqAgeMs > 30000) {
          result = { ok: true, reloading: false, skipped: 'stale' };
        } else {
          saveState();
          writeSnapshot();
          setTimeout(() => process.exit(0), 250);
          result = { ok: true, reloading: true };
        }
      } else result = { ok: false, error: `Unbekannter Befehl: ${cmd.type}` };
    } catch (err) {
      result = { ok: false, error: String(err.message || err) };
    }
    try { atomicWrite(path.join(dir, `${id}.result.json`), JSON.stringify(result)); } catch { /* ignore */ }
  }
}

/* ---------------- lifecycle ---------------- */
function restartTimers() {
  for (const t of timers) clearInterval(t);
  timers = [];
  timers.push(setInterval(() => { tick().catch(() => {}); }, state.settings.intervalSec * 1000));
  timers.push(setInterval(() => { processOutbox().catch(() => {}); }, 1000));
}

export function startSupervisor(options) {
  ctx = options;
  fs.mkdirSync(ctx.dataDir, { recursive: true });
  loadState();
  swarm.initSwarmOrchestrator({
    dataDir: ctx.dataDir,
    getModelEndpoint: ctx.getModelEndpoint,
    activeLang,
    registerTask: (id, patch, titleHint) => setTask(id, patch, titleHint),
    releaseTask: (id) => setTask(id, { watch: false, keepAlive: false, autoCompact: false, askOnStop: false, spawnAdvisor: false, instructions: '' }),
    addEvent: (kind, id, title, text) => addEvent(kind, id, title, text),
  });
  restartTimers();
  tick({ force: true }).catch(() => {});
}

export function stopSupervisor() {
  for (const t of timers) clearInterval(t);
  timers = [];
}

export function prepareForRestart() {
  try { saveState(); } catch {}
  try { writeSnapshot(); } catch {}
}

export const getSwarmsView = () => swarm.getSwarmsView();
export const previewSwarmPlan = async ({ goal = '', maxParallel = 4, instructions = '', workspacePath = '' } = {}) => {
  const cleanGoal = String(goal || '').trim();
  if (!cleanGoal) throw new Error(L('ToDo-Ziel darf nicht leer sein.', 'ToDo Target cannot be empty.'));
  return swarm.planWaveSubtasks(cleanGoal, { maxParallel, instructions, workspacePath, wave: 1 });
};
export const startSwarm = (opts) => {
  if (opts?.source && opts.source !== 'ui' && state.settings.mode !== 'steer') throw new Error(L('Modus â€žNur beobachtenâ€œ: Swarm-Start ist gesperrt.', 'Observe-only mode: starting swarms is disabled.'));
  return swarm.startSwarm(opts);
};
export const stopSwarm = (id, opts) => swarm.stopSwarm(id, opts);
export const launchNextWave = (id, subs) => swarm.launchNextWave(id, subs);
export const archiveSwarmWorkers = (id) => swarm.archiveAllSwarmWorkers(id);
export const deleteSwarm = (id) => swarm.deleteSwarm(id);

export const _internals = { UUID_RE, ADVISOR_MODELS, DEFAULT_SETTINGS, exceedsCompactLimit, isAdvisorTask, canAutoSpawnAdvisor, buildAdvisorPrompt, continueAfterCompactMessage, shouldContinueAfterCompact, nextRolloverTitle, buildRolloverCheckpointPrompt, buildEvidenceDossier, auditHandoffDeterministic, generateReviewedCompactionHandoff, runCommCheck, decide, buildContinuationNudge, shouldDeferAutoPostForUserReply, autoArchiveEndedAdvisors, getActiveWorkForTask, getActiveWorkForTaskAsync };
