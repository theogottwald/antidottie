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
  de: '\n\n(Automatische Nachricht von AntiDottie – Projektmanager)',
  en: '\n\n(Automatic message from AntiDottie – Project Manager)',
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
  contextLimitMode: 'compaction', // 'compaction' (Antigravity 512K ceiling) | 'native' (full model window)
  advisorModel: 'pro',  // Gemini tier only: 'flash_lite' | 'flash' | 'pro'
  advisorCooldownSec: 600,
  maxAdvisorsPerTask: 2,
  autoWatchRunning: false,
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

const nowIso = () => new Date().toISOString();
const clip = (s, n) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n - 1) + '…' : t;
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
        'Öffne den Chat („↗ Chat öffnen“) und führe einmal direkt „/compact“ aus – oder deaktiviere „Autocompact“ für diesen Task und klicke „✓ Quittieren“.',
        'Open the chat ("↗ Open chat") and run "/compact" directly once — or disable "Autocompact" for this task and click "✓ Acknowledge".'
      );
    case 'compact_failed':
    case 'compact_resume_failed':
      return L(
        'Öffne den Chat („↗ Chat öffnen“) und prüfe, ob er noch aktiv ist. Führe „/compact“ dort bei Bedarf manuell aus oder klicke „✓ Quittieren“.',
        'Open the chat ("↗ Open chat") to verify it is active, run "/compact" manually if needed, or click "✓ Acknowledge".'
      );
    case 'max_nudges':
      return L(
        'Öffne den Chat („↗ Chat öffnen“) und prüfe, wo der Agent hängt – oder klicke „🤝 Berater lösen lassen“, hinterlege genauere „Detail-Anweisungen“ (z. B. Berechtigungen) oder klicke „✓ Quittieren“.',
        'Open the chat ("↗ Open chat") to inspect where the agent is stuck — or click "🤝 Let advisor solve", add clearer "Detail instructions" (e.g. permissions), or click "✓ Acknowledge".'
      );
    case 'asks':
      return L(
        'Öffne den Chat („↗ Chat öffnen“) und beantworte die Rückfrage – oder hake „Am Laufen halten“ / „Berater-Task starten“ mit passenden Anweisungen an, damit AntiDottie selbst weitermacht.',
        'Open the chat ("↗ Open chat") to reply — or enable "Keep running" / "Spawn advisor" with instructions so AntiDottie handles it automatically.'
      );
    case 'send_failed':
    case 'ask_failed':
    case 'advisor_failed':
      return L(
        'Prüfe über „↗ Chat öffnen“, ob Antigravity und dieser Chat noch erreichbar (nicht archiviert) sind. Klicke danach „✓ Quittieren“ oder gib den Task frei.',
        'Check via "↗ Open chat" that Antigravity and this chat are still reachable (not archived), then click "✓ Acknowledge" or release the task.'
      );
    case 'blocked':
    default:
      return L(
        'Öffne den Chat („↗ Chat öffnen“) und beantworte die offene Frage bzw. bestätige die Berechtigung – oder ergänze passende „Detail-Anweisungen“ (z. B. Vorlage „Berechtigungen erteilen“) und klicke „✓ Quittieren“.',
        'Open the chat ("↗ Open chat") and answer the open question or approve the permission — or add matching "Detail instructions" (e.g. "Grant permissions" preset) and click "✓ Acknowledge".'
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
  addEvent(eventKind, task.id, task.title, `${task.attentionReason} → ${task.attentionAction}`);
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
    if (t.needsAttention && (t.status === 'finished' || (!String(t.note || '').trim() && !String(t.attentionReason || '').trim() && !String(t.attentionAction || '').trim()))) {
      clearAttention(t);
    } else if (t.needsAttention && !String(t.attentionAction || '').trim()) {
      const kind = t.compactUnsupported ? 'compact_unsupported' : 'blocked';
      t.attentionKind = t.attentionKind || kind;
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
        managed: true,
      }
    : {
        watch: false, keepAlive: false, autoCompact: false, askOnStop: false, spawnAdvisor: false,
        compactUnit: '', compactValue: null, compacts: 0, lastCompactAt: null,
        compactPending: false, compactResumeAfter: defResume, awaitingCompactResume: false,
        diagState: '', advisorId: '', advisorIds: [], advisorTargetId: '', advisorModel: '', compactUnsupported: false, lastAdvisorAt: null, advisorsSpawned: 0,
        instructions: '', status: '', note: '', needsAttention: false, attentionKind: '', attentionReason: '', attentionAction: '', nudges: 0, lastNudgeAt: null, lastExcerpt: '', managed: false,
      };
}

const readCtx = (id) => ag.readContextUsage(id, { limitMode: state?.settings?.contextLimitMode || 'compaction' });

export function getView(activeId = '', workspaceUris = []) {
  const avail = ag.bridgeAvailability();
  const byId = new Map(listCache.items.map((c) => [c.id, c]));
  const tasks = listCache.items.map((c, idx) => {
    const st = state.tasks[c.id];
    const fresh = st && st.lastRunState ? { runState: st.lastRunState, updateTime: st.lastUpdateTime || c.updateTime } : {};
    const dg = ag.digestTranscript(c.id);
    const effRunState = fresh.runState || c.runState;
    const isWaitingBg = Boolean(dg.hasActiveBgWork);
    const isFinished = effRunState === 'idle' && !isWaitingBg && (
      (st && st.status === 'finished') ||
      (!st && dg.verdict === 'finished') ||
      (st && !st.needsAttention && st.status !== 'waiting' && st.status !== 'asks' && dg.verdict === 'finished')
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
      hasActiveBgWork: isWaitingBg,
      isFinished,
      audit,
      lastExcerpt: sup.lastExcerpt || dg.lastText || '',
      context: readCtx(c.id),
    };
  });
  // supervised tasks that are not in the recent list (older / archived)
  for (const [id, t] of Object.entries(state.tasks)) {
    if (!byId.has(id)) {
      tasks.push({
        id, title: t.title || id, summary: '', runState: t.lastRunState || 'unknown', updateTime: t.lastUpdateTime || null,
        createTime: null, projectId: '', parentId: '', tags: [], groupId: '', archived: false, pinned: false, starred: false,
        sidebarIndex: 1e9,
        ...superviseFields(t),
        transcriptVerdict: 'unknown',
        hasActiveBgWork: false,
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
  const managed = Object.values(state.tasks);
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
    activeMatchReason,
    settings: state.settings,
    counts: {
      total: tasks.length,
      managed: managed.length,
      watching: managed.filter((t) => t.watch).length,
      keepAlive: managed.filter((t) => t.keepAlive).length,
      autoCompact: managed.filter((t) => t.autoCompact).length,
      askOnStop: managed.filter((t) => t.askOnStop).length,
      spawnAdvisor: managed.filter((t) => t.spawnAdvisor).length,
      running: tasks.filter((t) => t.runState === 'running').length,
      attention: managed.filter((t) => t.needsAttention).length,
      finished: tasks.filter((t) => t.isFinished && !t.pinned).length,
      auditCounts: {
        verifiedDone: tasks.filter((t) => t.audit?.verdict === 'verified_done').length,
        incomplete: tasks.filter((t) => t.audit?.verdict === 'incomplete').length,
        unclear: tasks.filter((t) => t.audit?.verdict === 'unclear').length,
        unauditedIdle: tasks.filter((t) => !t.pinned && !t.archived && t.runState !== 'running' && !t.audit).length,
      },
    },
    tasks,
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
        watch: t.watch, keepAlive: t.keepAlive, autoCompact: t.autoCompact,
        askOnStop: t.askOnStop, spawnAdvisor: t.spawnAdvisor, diagState: t.diagState, advisorId: t.advisorId,
        compactUnit: t.compactUnit, compactValue: t.compactValue,
        compactPending: t.compactPending, compactResumeAfter: t.compactResumeAfter, awaitingCompactResume: t.awaitingCompactResume,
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
  if (patch.contextLimitMode === 'compaction' || patch.contextLimitMode === 'native') s.contextLimitMode = patch.contextLimitMode;
  if (ag.isAllowedAgModel(patch.advisorModel)) s.advisorModel = String(patch.advisorModel).trim();
  if (patch.advisorCooldownSec !== undefined) s.advisorCooldownSec = num(patch.advisorCooldownSec, 60, 7200, s.advisorCooldownSec);
  if (patch.maxAdvisorsPerTask !== undefined) s.maxAdvisorsPerTask = num(patch.maxAdvisorsPerTask, 0, 10, s.maxAdvisorsPerTask);
  if (typeof patch.autoWatchRunning === 'boolean') s.autoWatchRunning = patch.autoWatchRunning;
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
    compactPending: false, compactResumeAfter: Boolean(state.settings.continueAfterCompact), awaitingCompactResume: false, resumedCheckpointIndex: null, lastCompactCheckpointIndex: null, compactUnsupported: false,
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
  if (typeof patch.compactPending === 'boolean') t.compactPending = patch.compactPending;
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
      const instrLbl = t.instructions.trim() ? L(' · mit Anweisungen', ' · with instructions') : '';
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
  t.compactPending = false; t.awaitingCompactResume = false;
  addEvent('reset', id, t.title, L('Zähler und Aufmerksamkeits-Flag zurückgesetzt.', 'Counter and attention flag reset.'));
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
  addEvent('rename', id, cleanTitle, L(`Task umbenannt in „${cleanTitle}“.`, `Renamed task to "${cleanTitle}".`));
  saveState(); writeSnapshot();
  return { id, title: cleanTitle };
}

export async function archiveTasks(ids = []) {
  const unique = [...new Set((ids || []).map((x) => String(x || '').trim()).filter((x) => UUID_RE.test(x)))];
  const archived = [];
  const failed = [];
  for (const id of unique) {
    try {
      await ag.archiveConversation(id);
      listCache.items = listCache.items.filter((x) => x.id !== id);
      if (state.tasks[id]) delete state.tasks[id];
      if (state.audits?.[id]) delete state.audits[id];
      manualReleaseUntil.delete(id);
      archived.push(id);
    } catch (err) {
      failed.push({ id, error: String(err?.message || err) });
    }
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
      listCache.items = listCache.items.filter((x) => x.id !== id);
      if (state.tasks[id]) delete state.tasks[id];
      if (state.audits?.[id]) delete state.audits[id];
      manualReleaseUntil.delete(id);
      deleted.push(id);
    } catch (err) {
      failed.push({ id, error: String(err?.message || err) });
    }
  }
  if (deleted.length) {
    addEvent('delete', deleted[0], '', L(
      `${deleted.length} Task(s) endgültig gelöscht.`,
      `Permanently deleted ${deleted.length} task(s).`
    ));
    saveState(); writeSnapshot();
  }
  return { deleted, failed };
}

export async function auditTasksWithLocalAi(ids = [], { source = 'ui', maxBatch = 15, force = false } = {}) {
  const ep = ctx?.getModelEndpoint ? ctx.getModelEndpoint() : { host: '127.0.0.1', port: 8080, cloudFallback: null };
  const modelStatus = await probeLocalModel(ep.host, ep.port, 2500, ep.cloudFallback);
  if (!modelStatus?.enabled) {
    throw new Error(L(
      `Kein lokales Modell auf Port ${ep.port} aktiv – bitte zuerst lokales Modell starten.`,
      `No local model active on Port ${ep.port} — please start your local model first.`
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
      .filter((c) => c && !c.archived && c.runState !== 'running');
  } else {
    const pool = listCache.items.filter((c) => c && !c.archived && !c.pinned && c.runState !== 'running');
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
      const goal = ag.readOriginalGoal(c.id);

      let verdict = 'unclear';
      let recommend = 'keep';
      let reason = L('Zu wenig Transkript-Daten fuer ein klares Urteil.', 'Not enough transcript data for a clear verdict.');

      if (!dg.found && !goal) {
        verdict = 'unclear';
        recommend = 'keep';
      } else if (dg.hasActiveBgWork || dg.hasActiveTimer) {
        verdict = 'incomplete';
        recommend = 'continue';
        reason = L('Aktiver Timer oder Hintergrund-Task erkannt.', 'Active timer or background task detected.');
      } else {
        const userMsg = [
          `Title: ${clip(c.title, 180)}`,
          `RunState: ${c.runState}, DeterministicTranscriptVerdict: ${dg.verdict}, ActiveBgWork: ${Boolean(dg.hasActiveBgWork)}`,
          `OriginalUserGoal: ${goal || '(unknown)'}`,
          `LastSteps:\n${(dg.lines || []).join('\n') || '(none)'}`,
          `LastAgentReply: ${dg.lastText || '(none)'}`,
          '',
          `Return ONLY JSON: {"verdict":"verified_done"|"incomplete"|"unclear","recommend":"archive"|"continue"|"keep","reason":"<max 140 chars in ${langKey === 'en' ? 'English' : 'German'}>"}`,
          'Rules: Use verified_done ONLY if the original goal appears genuinely fulfilled with no open blockers, errors, or unanswered questions. Use incomplete if interrupted, errored, waiting, or unfinished.',
        ].join('\n');
        try {
          const raw = await chatLocal(
            modelStatus,
            [{ role: 'system', content: sysPrompt }, { role: 'user', content: userMsg }],
            { maxTokens: 260, temperature: 0.1, timeoutMs: 45000 }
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

/* ---------------- AG actions ---------------- */
function safeMessage(text) {
  const m = String(text ?? '').trim();
  return m.startsWith('-') ? `› ${m}` : m;
}

export async function sendMessage(id, message, { source = 'ui', model = '' } = {}) {
  if (!UUID_RE.test(String(id))) throw new Error(L('Ungueltige Task-ID.', 'Invalid task ID.'));
  const msg = String(message || '').trim();
  if (!msg) throw new Error(L('Nachricht ist leer.', 'Message is empty.'));
  if (source !== 'ui' && state.settings.mode !== 'steer') throw new Error(L('Modus „Nur beobachten“: Senden ist gesperrt.', 'Observe-only mode: sending messages is disabled.'));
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

export function continueAfterCompactMessage(task) {
  const parts = [L(
    'Der Kontext wurde komprimiert. Bitte fahre nahtlos mit deiner aktuellen Aufgabe dort fort, wo du aufgehört hast.',
    'Context has been compacted. Please continue seamlessly with your current task where you left off.'
  )];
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
  return digest.verdict !== 'finished';
}

export async function compactTask(id, { source = 'ui', continueAfter = null } = {}) {
  if (!UUID_RE.test(String(id))) throw new Error(L('Ungueltige Task-ID.', 'Invalid task ID.'));
  if (source !== 'ui' && state.settings.mode !== 'steer') {
    throw new Error(L('Modus „Nur beobachten“: /compact ist gesperrt.', 'Observe-only mode: /compact is disabled.'));
  }
  await ensureKnown(id);
  let conv = listCache.items.find((c) => c.id === id) || null;
  try { conv = await ag.getConversation(id); } catch { /* fall back to cached conv */ }
  const cachedTitle = conv?.title || id;
  if (!state.tasks[id]) {
    setTask(id, { watch: true }, cachedTitle);
  }
  const t = state.tasks[id];
  const title = t?.title || cachedTitle;
  const shouldContinue = shouldContinueAfterCompact(t, conv, continueAfter);
  t.compactResumeAfter = shouldContinue;

  if (conv?.runState === 'running') {
    t.compactPending = true;
    t.status = 'compact-queued';
    clearAttention(t);
    t.note = L(
      'Komprimierung vorgemerkt – wartet bis der Task pausiert (unterbricht nicht)…',
      'Compact queued – waiting for task to pause (will not interrupt)…'
    );
    addEvent('compact', id, title, `${t.note} (${source})`);
    saveState(); writeSnapshot();
    return { id, title, queued: true, continueAfter: shouldContinue };
  }

  const ctxUsage = readCtx(id);
  const res = await ag.sendAsUser(id, '/compact');
  t.compactPending = false;
  t.compactUnsupported = false;
  t.lastCompactAt = nowIso();
  t.lastCompactStepIndex = ctxUsage?.stepIndex ?? null;
  t.lastCompactCheckpointIndex = ctxUsage?.lastCheckpointStepIndex ?? null;
  t.compacts = (t.compacts || 0) + 1;
  t.awaitingCompactResume = shouldContinue;
  t.status = 'compacting';
  clearAttention(t);
  t.note = shouldContinue
    ? L('/compact gesendet – setzt danach automatisch fort…', '/compact sent – will auto-continue after compaction…')
    : L('/compact gesendet…', '/compact sent…');
  const tokStr = ctxUsage?.tokens ? ` (${Math.round(ctxUsage.tokens / 1000)}K, ${ctxUsage.pct}%)` : '';
  addEvent('compact', id, title, L(
    `/compact gesendet${tokStr} (${source})${shouldContinue ? ' · Auto-Fortsetzen aktiv' : ''}.`,
    `Sent /compact${tokStr} (${source})${shouldContinue ? ' · Auto-continue active' : ''}.`
  ));
  saveState(); writeSnapshot();
  return { id, title, queued: false, continueAfter: shouldContinue, ...res };
}

export async function startTask({ title, prompt, model = 'flash', watch = true, keepAlive = false, autoCompact = false, askOnStop = false, spawnAdvisor = false, compactUnit = '', compactValue = null, instructions = '', source = 'ui' }) {
  if (!String(prompt || '').trim()) throw new Error(L('Aufgabentext fehlt.', 'Task prompt is missing.'));
  if (source !== 'ui' && state.settings.mode !== 'steer') throw new Error(L('Modus „Nur beobachten“: Starten ist gesperrt.', 'Observe-only mode: starting tasks is disabled.'));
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
  if (!force && listCache.ok && Date.now() - listCache.at < 60000) return null;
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
  const tags = Array.isArray(conv?.tags) ? conv.tags : (Array.isArray(task?.tags) ? task.tags : []);
  if (tags.includes('ad-advisor')) return true;
  return /^(Advisor|Berater):/i.test(String(task?.title || conv?.title || ''));
}

function defaultNudge(task) {
  const parts = [L(
    'Bitte fahre mit der Aufgabe fort und arbeite sie vollständig zu Ende.',
    'Please continue working on the task and see it through to completion.'
  )];
  if (task.instructions?.trim()) parts.push(`${L('Vorgaben des Benutzers', 'User instructions')}:\n${task.instructions.trim()}`);
  if (state.settings.globalInstructions.trim()) parts.push(`${L('Allgemeine Vorgaben', 'Global instructions')}:\n${state.settings.globalInstructions.trim()}`);
  return parts.join('\n\n');
}

function defaultDiagnosticQuestion(task) {
  const parts = [L(
    'Du hast gerade angehalten. Bitte antworte mir kurz: (1) Was ist der aktuelle Stand, (2) Ist etwas schiefgegangen oder blockiert dich etwas, und (3) Welchen konkreten nächsten Schritt oder welche Vorgabe brauchst du zum Fertigstellen?',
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
    'Du wurdest von AntiDottie als Berater / Peer-Reviewer für einen anderen Antigravity-Task gestartet, der angehalten hat oder Unterstützung braucht.',
    '',
    `Titel des Ziel-Tasks: ${title}`,
    `Conversation-ID des Ziel-Tasks: ${task.id}`,
    `Transkript-Pfad des Ziel-Tasks: ${transcriptFile}`,
    `Letzter Status: ${digest?.lastStatus || 'idle'}${reason ? ` (Auslöser: ${reason})` : ''}`,
    '',
    'Letzte Transkript-Schritte:',
    tailLines,
    ...(userInstr ? ['', 'Benutzer-Anweisungen / erteilte Berechtigungen für den Ziel-Task:', userInstr] : []),
    '',
    'Dein Auftrag:',
    `1. Lies das Transkript des Ziel-Tasks unter "${transcriptFile}" (sowie relevante Workspace-Dateien), um genau zu verstehen, was schiefging, was noch offen ist oder was ihn blockiert.`,
    `2. Besprich das Problem direkt mit dem Ziel-Task: Sende über das AntiDottie-MCP-Tool \`ag_send_message\` mit \`task_id: "${task.id}"\` eine klare Diagnose, Rückfragen oder konkrete Lösungsschritte direkt an den anderen Task, damit ihr die Lösung abstimmt.`,
    '3. Fasse am Ende kurz die Ursache, das Ergebnis eurer Abstimmung und die nächsten Schritte zusammen.',
  ].join('\n');
}

export function canAutoSpawnAdvisor(task, conv, upd, digest = null) {
  if (!task?.spawnAdvisor) return { ok: false, reason: 'disabled' };
  if (isAdvisorTask(task, conv)) return { ok: false, reason: 'is_advisor' };
  if (digest?.hasActiveBgWork) return { ok: false, reason: 'waiting_bg' };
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
  const model = await probeLocalModel(ep.host, ep.port, 2500, ep.cloudFallback || null);
  if (!model.enabled) return { message: fallback, by: 'heuristic' };
  const isEn = activeLang() === 'en';
  const sys = isEn
    ? 'You are AntiDottie, a project manager supervising AI agents inside Antigravity. Write ONLY the direct message to the stopped agent (plain text, concise, max 500 chars).'
    : 'Du bist AntiDottie, ein Projektmanager, der KI-Agenten in Antigravity betreut. Schreibe AUSSCHLIESSLICH die direkte Nachricht an den gestoppten Agenten (Klartext, prägnant, max. 500 Zeichen).';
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
    'Schreibe eine direkte, konstruktive Rückfrage an den Agenten: Was ist schiefgelaufen oder blockiert dich, was ist noch offen, und welchen nächsten Schritt schlägst du vor?',
  ]).join('\n');
  try {
    const text = String(await chatLocal(model, [{ role: 'system', content: sys }, { role: 'user', content: user }], { maxTokens: 600 }) || '').trim();
    if (text) return { message: clip(text, 600), by: model.model_id };
  } catch { /* fallback */ }
  return { message: fallback, by: 'heuristic' };
}

export async function askTaskNow(id, { source = 'ui', digest = null, customMessage = '', upd = null, by = '' } = {}) {
  if (!UUID_RE.test(String(id))) throw new Error(L('Ungueltige Task-ID.', 'Invalid task ID.'));
  if (source !== 'ui' && state.settings.mode !== 'steer') {
    throw new Error(L('Modus „Nur beobachten“: Nachfragen ist gesperrt.', 'Observe-only mode: asking tasks is disabled.'));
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
    t.note = L(`Rückfrage gesendet (${usedBy}) – warte auf Erklärung…`, `Diagnostic question sent (${usedBy}) – waiting for explanation…`);
  }
  addEvent('discuss', id, title, L(`Bei Stopp nachgefragt (${usedBy}): ${clip(msg, 260)}`, `Asked on stop (${usedBy}): ${clip(msg, 260)}`));
  saveState(); writeSnapshot();
  return { id, title, by: usedBy, ...res };
}

export async function spawnAdvisorForId(id, { model = '', source = 'ui', digest = null, reason = '', upd = null } = {}) {
  if (!UUID_RE.test(String(id))) throw new Error(L('Ungueltige Task-ID.', 'Invalid task ID.'));
  if (source !== 'ui' && state.settings.mode !== 'steer') {
    throw new Error(L('Modus „Nur beobachten“: Berater-Start ist gesperrt.', 'Observe-only mode: spawning advisor tasks is disabled.'));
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
  addEvent('advisor', id, title, L(`Neuen Berater-Task gestartet (${chosenModel}) → ${conv.title} (${conv.id})`, `Started Advisor task (${chosenModel}) → ${conv.title} (${conv.id})`));
  saveState(); writeSnapshot();
  return { id: conv.id, title: conv.title, targetId: id, model: chosenModel };
}

async function decide(task, conv, digest, { phase = 'normal', canAsk = false, canAdvisor = false } = {}) {
  const hasInstr = Boolean((task.instructions || '').trim() || state.settings.globalInstructions.trim());
  const heuristic = canAsk && digest.verdict !== 'finished' ? 'ask'
    : digest.verdict === 'finished' ? 'done'
    : digest.verdict === 'question' ? (hasInstr ? 'continue' : (canAdvisor ? 'advisor' : 'blocked'))
    : (task.keepAlive ? 'continue' : (canAdvisor ? 'advisor' : 'blocked'));
  const heurResult = (why) => ({
    verdict: heuristic,
    message: heuristic === 'ask' ? defaultDiagnosticQuestion(task) : heuristic === 'continue' ? defaultNudge(task) : '',
    reason: heuristic === 'blocked' ? L('Agent stellt eine Frage, zu der keine Anweisungen vorliegen.', 'Agent asked a question not covered by your instructions.') : why,
    action: heuristic === 'blocked' ? defaultAttentionAction('blocked', task, digest) : '',
    by: 'heuristic',
  });
  const ep = ctx.getModelEndpoint();
  const model = await probeLocalModel(ep.host, ep.port, 2500, ep.cloudFallback || null);
  if (!model.enabled) return heurResult(L('Heuristik (kein lokales Modell aktiv)', 'Heuristic (no local model active)'));
  const isEn = activeLang() === 'en';
  const sys = isEn
    ? 'You are AntiDottie, a project manager supervising AI agents inside Antigravity. Reply ONLY with a single JSON object, with no text before or after.'
    : 'Du bist AntiDottie, ein Projektmanager, der KI-Agenten in Antigravity beaufsichtigt. Antworte AUSSCHLIESSLICH mit einem einzigen JSON-Objekt, ohne Erklaerung davor oder danach.';
  const allowed = ['"done"', '"continue"', ...(canAsk ? ['"ask"'] : []), ...(canAdvisor ? ['"advisor"'] : []), '"blocked"'].join('|');
  const user = isEn ? [
    `Task title: ${task.title}`,
    phase === 'after-ask'
      ? 'AntiDottie previously asked this task what went wrong or what is open. Here is the task reply and latest steps:'
      : 'The task stopped (status: idle). Last steps of the agent:',
    ...digest.lines.map((l) => `- ${l}`),
    `Heuristic hint: ${digest.verdict === 'finished' ? 'Agent wrote a final response' : digest.verdict === 'question' ? 'Agent asked the user a question' : 'Agent stopped mid-work'}.`,
    `User instructions for this task: ${task.instructions?.trim() || '(none)'}`,
    `Global instructions: ${state.settings.globalInstructions.trim() || '(none)'}`,
    '',
    'Decide:',
    '- "done": Task is fully complete (final summary present, nothing left open).',
    '- "continue": Work is still open or the agent waits for something already answered/granted in the user instructions. Write "message" as a concise follow-up message to the agent on the user\'s behalf (in English, concrete, max 600 chars) applying the instructions.',
    ...(canAsk ? ['- "ask": Task ended unexpectedly, had errors, or outcome is unclear — first ask the agent what went wrong, what is blocking it, and what it needs next. Write "message" as a concise diagnostic question (max 500 chars).'] : []),
    ...(canAdvisor ? ['- "advisor": Complex blocker, repeated failure, or peer review needed — start a separate Advisor Antigravity task to read this task\'s transcript and discuss/coordinate a fix with it. Leave "message" empty.'] : []),
    '- "blocked": ONLY use when a human MUST intervene (decision, login/CAPTCHA/payment, or missing permission). Leave "message" empty and fill "action" with 1-2 concrete sentences telling the user EXACTLY what they must do or decide. If the AI can solve it itself, choose "continue", "ask", or "advisor" instead.',
    `Format: {"verdict":${allowed},"reason":"short","message":"...","action":"concrete user step (required if verdict=blocked, else empty)"}`,
  ].join('\n') : [
    `Task-Titel: ${task.title}`,
    phase === 'after-ask'
      ? 'AntiDottie hat diesen Task zuvor gefragt, was schiefgelaufen oder noch offen ist. Hier sind die Antwort und letzten Schritte:'
      : 'Der Task steht still (Status: idle). Letzte Schritte des Agenten:',
    ...digest.lines.map((l) => `- ${l}`),
    `Heuristik-Einschaetzung: ${digest.verdict === 'finished' ? 'Agent hat eine Abschlussantwort geschrieben' : digest.verdict === 'question' ? 'Agent hat dem Benutzer eine Frage gestellt' : 'Agent wurde mitten in der Arbeit unterbrochen'}.`,
    `Spezielle Anweisungen des Benutzers fuer diesen Task: ${task.instructions?.trim() || '(keine)'}`,
    `Allgemeine Anweisungen: ${state.settings.globalInstructions.trim() || '(keine)'}`,
    '',
    'Entscheide:',
    '- "done": Aufgabe ist vollstaendig erledigt (Abschlussbericht vorhanden, nichts offen).',
    '- "continue": Arbeit ist noch offen oder der Agent wartet auf etwas, das die Anweisungen abdecken. Schreibe "message" als kurze Nachricht an den Agenten (Deutsch, konkret, max. 600 Zeichen).',
    ...(canAsk ? ['- "ask": Task hat unerwartet gestoppt, hatte Fehler oder ist unklar — frage den Agenten zuerst gezielt, was schiefging, was ihn blockiert und was er als naechstes braucht. Schreibe "message" als kurze Rueckfrage (max. 500 Zeichen).'] : []),
    ...(canAdvisor ? ['- "advisor": Tieferes Problem, Fehleranalyse oder Abstimmung durch einen zweiten Agenten noetig — starte einen neuen Antigravity-Berater-Task, der das Transkript liest und direkt mit diesem Task spricht. "message" leer lassen.'] : []),
    '- "blocked": NUR nutzen, wenn ein Mensch zwingend eingreifen muss (Entscheidung, Login/CAPTCHA/Zahlung oder fehlende Berechtigung). "message" leer lassen und in "action" in 1-2 konkreten Saetzen erklaeren, WAS genau der Benutzer tun oder entscheiden soll. Kann die KI es selbst loesen, waehle stattdessen "continue", "ask" oder "advisor".',
    `Format: {"verdict":${allowed},"reason":"kurz","message":"...","action":"konkreter Schritt fuer den Benutzer (Pflicht bei blocked, sonst leer)"}`,
  ].join('\n');
  try {
    const text = await chatLocal(model, [{ role: 'system', content: sys }, { role: 'user', content: user }], { maxTokens: 1500 });
    const j = extractJson(text);
    const valid = new Set(['done', 'continue', 'blocked', ...(canAsk ? ['ask'] : []), ...(canAdvisor ? ['advisor'] : [])]);
    if (j && valid.has(j.verdict)) {
      let msg = String(j.message || '').trim();
      if (j.verdict === 'ask' && !msg) msg = defaultDiagnosticQuestion(task);
      if (j.verdict === 'continue' && !msg) msg = defaultNudge(task);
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

  if (!conv) { task.status = 'missing'; task.note = L('Task nicht gefunden (archiviert oder gelöscht?).', 'Task not found (archived or deleted?).'); return; }

  if (run === 'running') {
    if (prevRun !== 'running') addEvent('running', task.id, task.title, L('Task läuft.', 'Task running.'));
    task.runningTicks = prevRun === 'running' ? (task.runningTicks || 0) + 1 : 1;
    if (task.runningTicks >= 3) {
      if (task.nudges) task.nudges = 0; // visible progress
      if (task.diagState) { task.diagState = ''; task.diagAskedUpdateTime = null; }
    }
    clearAttention(task);
    task.lastRunState = run; task.lastUpdateTime = upd;

    const ctxUsage = (task.autoCompact || task.awaitingCompactResume) ? readCtx(task.id) : null;
    if (task.awaitingCompactResume && ctxUsage && !ctxUsage.compactedAfterLastPlanner && ctxUsage.lastCheckpointStepIndex !== null && ctxUsage.stepIndex > ctxUsage.lastCheckpointStepIndex) {
      task.awaitingCompactResume = false;
      task.resumedCheckpointIndex = ctxUsage.lastCheckpointStepIndex;
    }

    if (task.autoCompact && !task.compactPending && !task.compactUnsupported && s.mode === 'steer') {
      const check = exceedsCompactLimit(task, ctxUsage);
      const sinceCompact = task.lastCompactAt ? (Date.now() - Date.parse(task.lastCompactAt)) / 1000 : 9999;
      if (check.exceeded && ctxUsage.stepIndex !== task.lastCompactStepIndex && sinceCompact >= (s.compactCooldownSec || 300)) {
        const threshStr = check.unit === 'tokens' ? `${Math.round(check.value / 1000)}K` : `${check.value}%`;
        task.compactPending = true;
        task.compactResumeAfter = Boolean(s.continueAfterCompact);
        task.status = 'compact-queued';
        task.note = L(
          `Autocompact vorgemerkt ab ${threshStr} – wartet bis der aktuelle Schritt endet (unterbricht nicht)…`,
          `Autocompact queued at ${threshStr} – waiting for current turn to finish (will not interrupt)…`
        );
        addEvent('compact', task.id, task.title, task.note);
        return;
      }
    }

    if (task.compactPending) {
      task.status = 'compact-queued';
      if (!task.note) {
        task.note = L(
          'Komprimierung vorgemerkt – wartet bis der Task pausiert…',
          'Compact queued – waiting for task to pause…'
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
  if (task.settleUntil && Date.now() < task.settleUntil && prevRun !== 'running') { task.status = 'starting'; task.note = L('Task wird gestartet…', 'Starting task…'); return; }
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

  const idleCtxUsage = (task.autoCompact || task.compactPending || task.awaitingCompactResume || (task.lastCompactStepIndex !== null && !task.compactUnsupported)) ? readCtx(task.id) : null;

  // Detect if previous /compact was delivered by agentapi as plain chat text (advanced stepIndex without creating a CHECKPOINT)
  if (
    task.lastCompactStepIndex !== null &&
    task.lastCompactAt &&
    !task.compactUnsupported &&
    idleCtxUsage &&
    idleCtxUsage.stepIndex !== null &&
    idleCtxUsage.stepIndex > task.lastCompactStepIndex &&
    idleCtxUsage.lastCheckpointStepIndex === (task.lastCompactCheckpointIndex ?? null)
  ) {
    const compactWasActive = Boolean(task.autoCompact || task.compactPending || task.awaitingCompactResume);
    task.compactUnsupported = true;
    task.awaitingCompactResume = false;
    task.compactPending = false;
    if (compactWasActive && digest.verdict !== 'finished') {
      markNeedsAttention(task, {
        kind: 'compact_unsupported',
        reason: L(
          'Automatisches /compact wurde von agentapi nur als Chat-Text zugestellt (kein Checkpoint) – Auto-Wiederholung gestoppt.',
          'Automatic /compact was delivered as plain chat text (no checkpoint) — auto-retry paused.'
        ),
        action: defaultAttentionAction('compact_unsupported'),
      });
      return;
    }
    if (!compactWasActive && isOrphanTask(task)) {
      delete state.tasks[task.id];
      return;
    }
  }

  if (digest.hasActiveBgWork) {
    clearAttention(task);
    task.status = 'waiting';
    task.note = digest.hasActiveTimer
      ? L('Wartet aktiv auf laufenden Timer…', 'Actively waiting on a scheduled timer…')
      : L('Wartet aktiv auf Hintergrund-Task(s)…', 'Actively waiting on background task(s)…');
    return;
  }

  // A. Post-compact auto-continue (runs once per CHECKPOINT after compaction completes)
  if (task.awaitingCompactResume && idleCtxUsage?.compactedAfterLastPlanner && idleCtxUsage.lastCheckpointStepIndex !== null && idleCtxUsage.lastCheckpointStepIndex !== task.resumedCheckpointIndex) {
    if (s.mode !== 'steer') {
      task.awaitingCompactResume = false;
      task.resumedCheckpointIndex = idleCtxUsage.lastCheckpointStepIndex;
    } else if (idleAgeSec >= 3) {
      try {
        await ag.sendAsUser(task.id, safeMessage(continueAfterCompactMessage(task) + FOOTER[activeLang()]));
        task.awaitingCompactResume = false;
        task.resumedCheckpointIndex = idleCtxUsage.lastCheckpointStepIndex;
        task.lastNudgeAt = nowIso();
        task.status = 'running';
        clearAttention(task);
        task.note = L('Nach Komprimierung automatisch fortgesetzt.', 'Auto-continued after compaction.');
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

  // B. Execute queued non-interrupting compact now that the task is safely idle
  if (task.compactPending) {
    if (idleAgeSec < 4) {
      task.status = 'compact-queued';
      return;
    }
    if (s.mode !== 'steer') {
      task.status = 'compact-queued';
      task.note = L('Modus „Nur beobachten“ – vorgemerktes /compact pausiert.', 'Observe-only mode – queued /compact paused.');
      return;
    }
    try {
      await ag.sendAsUser(task.id, '/compact');
      task.compactPending = false;
      task.compactUnsupported = false;
      task.lastCompactAt = nowIso();
      task.lastCompactStepIndex = idleCtxUsage?.stepIndex ?? null;
      task.lastCompactCheckpointIndex = idleCtxUsage?.lastCheckpointStepIndex ?? null;
      task.compacts = (task.compacts || 0) + 1;
      task.awaitingCompactResume = Boolean(task.compactResumeAfter);
      task.status = 'compacting';
      clearAttention(task);
      task.note = task.awaitingCompactResume
        ? L('Vorgemerktes /compact gesendet – setzt danach automatisch fort…', 'Queued /compact sent – will auto-continue after compaction…')
        : L('Vorgemerktes /compact gesendet.', 'Queued /compact sent.');
      addEvent('compact', task.id, task.title, task.note);
      return;
    } catch (err) {
      task.compactPending = false;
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
  if (task.autoCompact && !task.compactUnsupported && digest.verdict !== 'finished') {
    const ctxUsage = idleCtxUsage;
    const check = exceedsCompactLimit(task, ctxUsage);
    if (check.exceeded) {
      const sinceCompact = task.lastCompactAt ? (Date.now() - Date.parse(task.lastCompactAt)) / 1000 : 9999;
      const threshStr = check.unit === 'tokens' ? `${Math.round(check.value / 1000)}K` : `${check.value}%`;
      if (s.mode !== 'steer') {
        task.note = L(
          `Modus „Nur beobachten“ – Autocompact-Grenze (${threshStr}) erreicht, kein /compact gesendet.`,
          `Observe-only mode – Autocompact limit (${threshStr}) reached, no /compact sent.`
        );
      } else if (
        ctxUsage.stepIndex !== task.lastCompactStepIndex &&
        idleAgeSec >= Math.min(s.graceSec, 15) &&
        sinceCompact >= (s.compactCooldownSec || 300)
      ) {
        const shouldResume = shouldContinueAfterCompact(task, conv, null);
        try {
          await ag.sendAsUser(task.id, '/compact');
          task.compactUnsupported = false;
          task.lastCompactAt = nowIso();
          task.lastCompactStepIndex = ctxUsage.stepIndex;
          task.lastCompactCheckpointIndex = ctxUsage.lastCheckpointStepIndex ?? null;
          task.compacts = (task.compacts || 0) + 1;
          task.awaitingCompactResume = shouldResume;
          task.status = 'compacting';
          clearAttention(task);
          const usedStr = `${Math.round(ctxUsage.tokens / 1000)}K (${ctxUsage.pct}%)`;
          task.note = L(
            `Autocompact ausgelöst bei ${usedStr} (Grenze ${threshStr})${shouldResume ? ' – setzt danach automatisch fort…' : '.'}`,
            `Autocompact triggered at ${usedStr} (limit ${threshStr})${shouldResume ? ' – will auto-continue after compaction…' : '.'}`
          );
          addEvent('compact', task.id, task.title, task.note);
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
      task.status = 'finished';
      task.note = '';
      if (isOrphanTask(task)) delete state.tasks[task.id];
      return;
    }
    if (task.needsAttention && task.status === 'attention' && (task.attentionAction || task.note)) {
      if (!task.attentionAction) task.attentionAction = defaultAttentionAction(task.attentionKind || 'blocked');
      return;
    }
    if (digest.verdict === 'question') {
      clearAttention(task);
      task.status = 'asks';
      task.note = L('Der Agent hat eine Rückfrage gestellt und wartet auf eine Antwort.', 'The agent asked a question and is waiting for your reply.');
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
  if (task.judgedUpdateTime === upd && ['finished', 'attention', 'advisor'].includes(task.status)) return;
  if (task.diagState === 'asked' && task.diagAskedUpdateTime === upd) { task.status = 'discussing'; return; }
  if (s.mode !== 'steer') { task.status = 'stopped'; task.note = L('Modus „Nur beobachten“ – keine automatische Nachricht.', 'Observe-only mode – no automatic message sent.'); return; }
  if (idleAgeSec < s.graceSec) { task.status = 'idle-wait'; task.note = L(`Wartet ${s.graceSec} s, bevor reagiert wird…`, `Waiting ${s.graceSec} s before reacting…`); return; }
  const sinceNudge = task.lastNudgeAt ? (Date.now() - Date.parse(task.lastNudgeAt)) / 1000 : 9999;
  if (sinceNudge < s.cooldownSec) {
    task.status = task.diagState === 'asked' ? 'discussing' : 'nudged';
    task.note = L('Nachricht gesendet, warte auf Fortschritt…', 'Message sent, waiting for progress…');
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
    if (!c || c.archived) return false;
    const updMs = Date.parse(c.updateTime || 0) || 0;
    return c.runState === 'running' || Boolean(state.tasks[c.id]) || updMs >= recentCutoff;
  }).slice(0, 15);

  if (!pool.length) {
    if (force) {
      addEvent('comm-check', '', '', L('Kommunikationsprüfung: keine aktiven Tasks im Zeitraum.', 'Communication check: no active tasks in window.'));
      saveState(); writeSnapshot();
    }
    return { ok: true, checked: 0, acted: 0, issues: [] };
  }

  const candidates = pool.map((c) => {
    const st = state.tasks[c.id];
    const dg = ag.digestTranscript(c.id);
    return {
      id: c.id,
      title: c.title,
      runState: c.runState,
      status: st?.status || '',
      verdict: dg.verdict || 'unknown',
      hasActiveBgWork: Boolean(dg.hasActiveBgWork),
      lastText: clip(dg.lastText || st?.lastExcerpt || '', 300),
      isAdvisor: isAdvisorTask(st, c),
    };
  });

  let rawIssues = [];
  let usedBy = 'heuristic';
  const ep = ctx.getModelEndpoint();
  const model = await probeLocalModel(ep.host, ep.port, 2500, ep.cloudFallback || null);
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
      const txt = await chatLocal(model, [{ role: 'system', content: sys }, { role: 'user', content: user }], { maxTokens: 1200 });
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
            reason: L('Offene Rückfrage ohne Fortschritt erkannt.', 'Detected unanswered question without progress.'),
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
    if (dg.hasActiveBgWork && kind !== 'handoff') continue;
    const lastHelp = st?.lastCommHelpAt || st?.lastNudgeAt;
    if (lastHelp && ((Date.now() - Date.parse(lastHelp)) / 1000) < (s.cooldownSec || 120)) continue;

    issues.push({ taskId: tid, peerId: String(iss?.peerId || ''), kind, reason });
    if (s.mode !== 'steer') {
      addEvent('comm-check', tid, conv.title, L(
        `Kommunikationsproblem erkannt (Nur beobachten · ${usedBy}): ${reason}`,
        `Communication issue detected (Observe-only · ${usedBy}): ${reason}`
      ));
      continue;
    }

    try {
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
      `Kommunikationsprüfung (${usedBy}): ${candidates.length} Task(s) geprüft, keine Probleme gefunden.`,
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
            if (!c || c.archived || c.runState !== 'running') continue;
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
          try { conv = await ag.getConversation(task.id); } catch { conv = byId.get(task.id) || null; }
          try { await superviseOne(task, conv); } catch (err) {
            task.note = `Fehler: ${String(err.message || err).slice(0, 160)}`;
          }
          if (state.tasks[task.id] && isOrphanTask(task) && !task.needsAttention) {
            delete state.tasks[task.id];
          }
        }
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
      else if (cmd.type === 'compact') result = { ok: true, ...(await compactTask(cmd.taskId, { source: src, continueAfter: typeof cmd.continueAfter === 'boolean' ? cmd.continueAfter : null })) };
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
        if (src !== 'ui' && state.settings.mode !== 'steer') throw new Error(L('Modus „Nur beobachten“: Swarm-Start ist gesperrt.', 'Observe-only mode: starting swarms is disabled.'));
        result = { ok: true, swarm: await swarm.startSwarm(cmd) };
      } else if (cmd.type === 'swarm_stop') {
        result = { ok: true, swarm: await swarm.stopSwarm(cmd.swarmId, { archiveWorkers: cmd.archiveWorkers !== false }) };
      } else if (cmd.type === 'swarm_next') {
        if (src !== 'ui' && state.settings.mode !== 'steer') throw new Error(L('Modus „Nur beobachten“: Folge-Welle ist gesperrt.', 'Observe-only mode: follow-up wave is disabled.'));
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

export const getSwarmsView = () => swarm.getSwarmsView();
export const startSwarm = (opts) => {
  if (opts?.source && opts.source !== 'ui' && state.settings.mode !== 'steer') throw new Error(L('Modus „Nur beobachten“: Swarm-Start ist gesperrt.', 'Observe-only mode: starting swarms is disabled.'));
  return swarm.startSwarm(opts);
};
export const stopSwarm = (id, opts) => swarm.stopSwarm(id, opts);
export const launchNextWave = (id, subs) => swarm.launchNextWave(id, subs);
export const archiveSwarmWorkers = (id) => swarm.archiveAllSwarmWorkers(id);
export const deleteSwarm = (id) => swarm.deleteSwarm(id);

export const _internals = { UUID_RE, ADVISOR_MODELS, DEFAULT_SETTINGS, exceedsCompactLimit, isAdvisorTask, canAutoSpawnAdvisor, buildAdvisorPrompt, continueAfterCompactMessage, shouldContinueAfterCompact, runCommCheck };
