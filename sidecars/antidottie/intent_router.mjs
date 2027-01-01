// Context-Adaptive UI Intent Router & Attention Reply Suggester
// Layer 0: Instant deterministic reflex (0 ms, works 100% offline)
// Layer 1: Fast structured JSON refinement via existing local Port-8080 / Cloud Fallback AI

import { chatLocal, extractJson } from './local_model.mjs';

const VALID_INTENTS = new Set([
  'release_task',
  'supervise_task',
  'triage_blocked',
  'compact_context',
  'start_ag_task',
  'launch_swarm',
  'ask_pm',
  'workspace_analysis',
  'cleanup_sidebar',
  'board_add',
  'monitor',
  'configure_model',
]);

const VALID_TABS = new Set(['ag-tab', 'swarm-tab', 'tasks-tab', 'board-tab', 'log-tab']);
const VALID_MODES = new Set(['pm', 'task', 'quick']);
const VALID_MODELS = new Set(['pro', 'flash', 'flash_lite']);
const VALID_PRIORITIES = new Set(['low', 'medium', 'high', 'urgent']);

function clip(s, n) {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
}

function clampInt(val, min, max, def) {
  const n = Number(val);
  if (!Number.isFinite(n)) return def;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function pickWorkspace(text, workspaces = []) {
  const list = Array.isArray(workspaces) ? workspaces.filter(Boolean) : [];
  if (!list.length) return '';
  const low = String(text || '').toLowerCase();
  for (const ws of list) {
    const base = String(ws).replace(/\\/g, '/').split('/').filter(Boolean).pop() || '';
    if (base && low.includes(base.toLowerCase())) return ws;
  }
  return list[0] || '';
}

function countBulletItems(text) {
  const lines = String(text || '').split(/\r?\n/);
  let n = 0;
  for (const ln of lines) {
    if (/^\s*(?:[-*•]|\d+[.)])\s+\S+/.test(ln)) n += 1;
  }
  return n;
}

function findHighestContextTask(tasks = [], activeTaskId = '') {
  const active = activeTaskId ? tasks.find((t) => t.id === activeTaskId) : null;
  if (active && (active.context?.pct || 0) >= 50) return active;
  let best = active || null;
  let bestPct = active?.context?.pct || 0;
  for (const t of tasks) {
    const p = Number(t?.context?.pct || 0);
    if (p > bestPct) {
      bestPct = p;
      best = t;
    }
  }
  return best;
}

function findAttentionTask(tasks = [], activeTaskId = '') {
  const active = activeTaskId ? tasks.find((t) => t.id === activeTaskId) : null;
  if (active && (active.needsAttention || active.status === 'asks')) return active;
  return tasks.find((t) => t.needsAttention || t.status === 'asks') || null;
}

const TASK_MATCH_STOPWORDS = new Set([
  'take', 'remove', 'drop', 'exclude', 'pull', 'stop', 'unwatch', 'unsupervise', 'release', 'untick', 'uncheck',
  'disable', 'enable', 'watch', 'supervise', 'monitor', 'keep', 'running', 'alive', 'away', 'from', 'out', 'off',
  'the', 'this', 'that', 'task', 'tasks', 'chat', 'chats', 'entry', 'list', 'please', 'for', 'and', 'with', 'all',
  'nimm', 'entfern', 'entferne', 'entfernen', 'raus', 'rausnehmen', 'freigeben', 'freigib', 'beenden', 'stoppe',
  'stoppen', 'nicht', 'mehr', 'weg', 'von', 'aus', 'der', 'die', 'das', 'den', 'dem', 'ein', 'eine', 'einen',
  'bitte', 'überwachung', 'ueberwachung', 'überwachen', 'ueberwachen', 'beobachtung', 'beobachten', 'betreuung',
  'betreuen', 'laufen', 'halten', 'alle', 'laufenden',
]);

function extractSearchTokens(text) {
  const rawTokens = String(text || '')
    .toLowerCase()
    .split(/[^a-z0-9äöüß]+/i)
    .filter((w) => w.length >= 2 && !TASK_MATCH_STOPWORDS.has(w));
  return [...new Set(rawTokens)];
}

function scoreTaskTitleMatch(tokens, task, { preferManaged = false } = {}) {
  if (!tokens.length || !task) return 0;
  const title = String(task.title || '').toLowerCase();
  const idLow = String(task.id || '').toLowerCase();
  if (!title && !idLow) return 0;
  const titleWords = title.split(/[^a-z0-9äöüß]+/i).filter(Boolean);
  let score = 0;
  let matched = 0;
  for (const tok of tokens) {
    if (idLow && tok.length >= 6 && idLow.startsWith(tok)) {
      score += 100;
      matched += 1;
      continue;
    }
    if (title.includes(tok)) {
      score += tok.length >= 4 ? 22 : 12;
      matched += 1;
      continue;
    }
    // Prefix stem overlap: e.g. "structure" <-> "structural" (shared 6+ char prefix "structur")
    const stemLen = Math.min(tok.length, 6);
    if (stemLen >= 4) {
      const stem = tok.slice(0, stemLen);
      if (titleWords.some((w) => w.startsWith(stem) || (w.length >= 4 && tok.startsWith(w.slice(0, Math.min(w.length, 6)))))) {
        score += 16;
        matched += 1;
      }
    }
  }
  if (!matched) return 0;
  if (matched >= 2) score += matched * 10;
  if (preferManaged && task.managed) score += 8;
  return score;
}

function findMatchingTaskByText(text, tasks = [], activeTaskId = '', { preferManaged = false, aiTaskId = '' } = {}) {
  const list = Array.isArray(tasks) ? tasks.filter((t) => t && t.status !== 'missing') : [];
  if (!list.length) return { task: null, score: 0, tokens: [] };
  if (aiTaskId) {
    const exact = list.find((t) => t.id === aiTaskId);
    if (exact) return { task: exact, score: 120, tokens: extractSearchTokens(text) };
  }
  const tokens = extractSearchTokens(text);
  let best = null;
  let bestScore = 0;
  for (const t of list) {
    const sc = scoreTaskTitleMatch(tokens, t, { preferManaged });
    if (sc > bestScore) {
      bestScore = sc;
      best = t;
    }
  }
  if (best && bestScore >= 14) return { task: best, score: bestScore, tokens };
  if (!tokens.length && activeTaskId) {
    const active = list.find((t) => t.id === activeTaskId);
    if (active) return { task: active, score: 10, tokens };
  }
  return { task: null, score: 0, tokens };
}

function buildDirectiveForIntent(intent, {
  text = '',
  workspaces = [],
  activeTaskId = '',
  agState = null,
  boardProjects = [],
  confidence = 0.72,
  by = 'heuristic',
  aiHints = null,
} = {}) {
  const raw = String(text || '').trim();
  const low = raw.toLowerCase();
  const tasks = Array.isArray(agState?.tasks) ? agState.tasks : [];
  const agAvail = Boolean(agState?.available);
  const ws = (aiHints?.workspacePath && workspaces.includes(aiHints.workspacePath))
    ? aiHints.workspacePath
    : pickWorkspace(raw, workspaces);
  const cleanTitle = clip(aiHints?.title || raw.replace(/^(?:todo|task|add|aufgabe|remind|erinner(?:ung)?)\s*:\s*/i, ''), 72);

  const prefill = {
    title: cleanTitle,
    prompt: raw,
    mode: 'pm',
    workspacePath: ws,
    allowWrite: false,
    model: 'flash',
    flags: { watch: true, keepAlive: false, autoCompact: false, askOnStop: false, spawnAdvisor: false },
    instructions: '',
    swarm: { maxParallel: 3, maxWaves: 2, mainModel: 'pro', workerModel: 'flash' },
    boardTask: { project: '', priority: 'medium', title: cleanTitle },
  };

  let targetTab = 'ag-tab';
  let focusTaskId = activeTaskId || '';
  let primaryCta = { labelDe: '▶ Ausführen', labelEn: '▶ Execute', action: 'run_pm', payload: {}, requiresConfirm: false };
  const secondaryCtas = [];
  let whyDe = 'Passende Aktion aus deiner Eingabe erkannt.';
  let whyEn = 'Matched action from your input.';

  if (intent === 'release_task') {
    targetTab = 'ag-tab';
    const match = findMatchingTaskByText(raw, tasks, activeTaskId, { preferManaged: true, aiTaskId: aiHints?.targetTaskId || '' });
    if (match.task) {
      focusTaskId = match.task.id;
      const shortTitle = clip(match.task.title || match.task.id, 44);
      primaryCta = {
        labelDe: `🔓 „${shortTitle}“ aus Überwachung entfernen`,
        labelEn: `🔓 Release "${shortTitle}" from supervision`,
        action: 'release_task',
        payload: { id: match.task.id, title: match.task.title },
        requiresConfirm: false,
      };
      secondaryCtas.push({
        labelDe: 'In Aufgabenliste anzeigen',
        labelEn: 'Show in Tasks list',
        action: 'filter_task',
        payload: { filter: 'all', query: match.task.title },
      });
      whyDe = `Entfernt alle Überwachungs-Haken von „${shortTitle}“, ohne den Chat zu archivieren oder zu löschen.`;
      whyEn = `Removes all supervision flags from "${shortTitle}" without archiving or deleting the chat.`;
    } else {
      const q = match.tokens.slice(0, 2).join(' ');
      primaryCta = {
        labelDe: q ? `🔍 Verwaltete Tasks nach „${q}“ filtern` : '👁 Alle verwalteten Tasks anzeigen',
        labelEn: q ? `🔍 Filter managed tasks for "${q}"` : '👁 Show all managed tasks',
        action: 'filter_task',
        payload: { filter: 'managed', query: q },
        requiresConfirm: false,
      };
      whyDe = 'Kein eindeutiger Task-Name erkannt → zeigt verwaltete Tasks direkt zum Freigeben.';
      whyEn = 'No single task matched unambiguously → shows managed tasks so you can release the right one.';
    }
  } else if (intent === 'supervise_task') {
    targetTab = 'ag-tab';
    const match = findMatchingTaskByText(raw, tasks, activeTaskId, { preferManaged: false, aiTaskId: aiHints?.targetTaskId || '' });
    if (match.task) {
      focusTaskId = match.task.id;
      const shortTitle = clip(match.task.title || match.task.id, 44);
      primaryCta = {
        labelDe: `👁 „${shortTitle}“ überwachen & am Laufen halten`,
        labelEn: `👁 Supervise & keep "${shortTitle}" running`,
        action: 'supervise_task',
        payload: { id: match.task.id, title: match.task.title },
        requiresConfirm: false,
      };
      secondaryCtas.push({
        labelDe: 'In Aufgabenliste anzeigen',
        labelEn: 'Show in Tasks list',
        action: 'filter_task',
        payload: { filter: 'all', query: match.task.title },
      });
      whyDe = `Aktiviert Beobachten + Am Laufen halten + Autocompact + Nachfragen für „${shortTitle}“.`;
      whyEn = `Enables Watch + Keep running + Autocompact + Ask on stop for "${shortTitle}".`;
    } else {
      const q = match.tokens.slice(0, 2).join(' ');
      primaryCta = {
        labelDe: q ? `🔍 Tasks nach „${q}“ durchsuchen` : '👁 Auto-Überwachung aktivieren',
        labelEn: q ? `🔍 Search tasks for "${q}"` : '👁 Enable auto-supervision',
        action: q ? 'filter_task' : 'enable_auto_watch',
        payload: q ? { filter: 'all', query: q } : {},
        requiresConfirm: false,
      };
      whyDe = 'Zeigt passende Tasks zum Aktivieren der Überwachung.';
      whyEn = 'Shows matching tasks so you can enable supervision.';
    }
  } else if (intent === 'launch_swarm') {
    targetTab = 'swarm-tab';
    const bullets = countBulletItems(raw);
    const numMatch = raw.match(/\b([2-8])\s+(?:\S+\s+){0,2}(?:workers?|agents?|agenten|tasks?|subtasks?|parallel|teile|modules?|suites?|files?|dateien)/i);
    const estParallel = clampInt(aiHints?.swarm?.maxParallel ?? (numMatch ? Number(numMatch[1]) : (bullets >= 3 ? bullets : 3)), 2, 8, 3);
    const estWaves = clampInt(aiHints?.swarm?.maxWaves ?? (estParallel >= 4 ? 3 : 2), 1, 6, 2);
    prefill.swarm = {
      maxParallel: estParallel,
      maxWaves: estWaves,
      mainModel: VALID_MODELS.has(aiHints?.swarm?.mainModel) ? aiHints.swarm.mainModel : 'pro',
      workerModel: VALID_MODELS.has(aiHints?.swarm?.workerModel) ? aiHints.swarm.workerModel : 'flash',
    };
    primaryCta = {
      labelDe: `🐝 Plan mit ${estParallel} Workern vorschlagen`,
      labelEn: `🐝 Preview ${estParallel}-Worker Plan`,
      action: 'preview_swarm',
      payload: { goal: raw, workspacePath: ws, maxParallel: estParallel, maxWaves: estWaves },
      requiresConfirm: false,
    };
    secondaryCtas.push({
      labelDe: 'Im Swarm-Tab bearbeiten',
      labelEn: 'Open in Swarm tab',
      action: 'open_swarm_tab',
      payload: {},
    });
    whyDe = `Mehrteiliges Ziel erkannt → Paralleler Agent Swarm (${estParallel} Worker, Vorschau vor dem Start).`;
    whyEn = `Multi-part goal detected → Parallel Agent Swarm (${estParallel} workers, editable preview before launch).`;
  } else if (intent === 'cleanup_sidebar') {
    targetTab = 'ag-tab';
    const visible = tasks.filter((t) => t.status !== 'missing');
    const idleCount = visible.filter((t) => t.runState === 'idle' && !t.pinned).length;
    primaryCta = {
      labelDe: `🧹 Aufräum-Ansicht öffnen (${idleCount} pausiert)`,
      labelEn: `🧹 Open Cleanup Lens (${idleCount} idle)`,
      action: 'open_cleanup_lens',
      payload: {},
      requiresConfirm: false,
    };
    secondaryCtas.push({
      labelDe: '🤖 Mit lokaler KI prüfen',
      labelEn: '🤖 Verify with local AI',
      action: 'run_ai_audit',
      payload: {},
    });
    whyDe = 'Fokussierte Aufräum-Ansicht blendet Überwachungs-Schalter aus und gruppiert fertige Chats sicher zum Archivieren.';
    whyEn = 'Focused Cleanup Lens hides supervision switches and groups finished chats safely for archiving.';
  } else if (intent === 'compact_context') {
    targetTab = 'ag-tab';
    const hit = findHighestContextTask(tasks, activeTaskId);
    focusTaskId = hit?.id || activeTaskId || '';
    const pct = hit?.context?.pct || 0;
    const isGuarded = Boolean(hit?.hasActiveBgWork);
    primaryCta = {
      labelDe: isGuarded ? '🛡 In-Place-Schutz (/compact kopieren)' : `🗜 Smart Compaction starten${pct ? ` (${pct}%)` : ''}`,
      labelEn: isGuarded ? '🛡 In-Place Guard (copy /compact)' : `🗜 Run Smart Compaction${pct ? ` (${pct}%)` : ''}`,
      action: 'compact_task',
      payload: { id: focusTaskId },
      requiresConfirm: false,
    };
    whyDe = hit
      ? `Smart Compaction für „${clip(hit.title, 42)}“ (${pct}% Kontext) – mehrstufiger Gemini-Handoff ohne laufende Arbeit zu unterbrechen.`
      : 'Öffnet die Smart-Compaction-Steuerung für den aktuellen Task.';
    whyEn = hit
      ? `Smart Compaction for "${clip(hit.title, 42)}" (${pct}% context) — multi-stage Gemini handoff without interrupting active turns.`
      : 'Opens Smart Compaction controls for the active task.';
  } else if (intent === 'triage_blocked') {
    targetTab = 'ag-tab';
    const hit = findAttentionTask(tasks, activeTaskId);
    focusTaskId = hit?.id || activeTaskId || '';
    primaryCta = hit
      ? {
          labelDe: `⚠ Fokus auf „${clip(hit.title, 34)}“`,
          labelEn: `⚠ Focus "${clip(hit.title, 34)}"`,
          action: 'focus_attention',
          payload: { id: hit.id },
          requiresConfirm: false,
        }
      : {
          labelDe: '🔗 Kommunikationsprüfung starten',
          labelEn: '🔗 Run communication check',
          action: 'run_comm_check',
          payload: {},
          requiresConfirm: false,
        };
    if (hit) {
      secondaryCtas.push({
        labelDe: '🤝 Gemini-Berater lösen lassen',
        labelEn: '🤝 Let Gemini Advisor solve',
        action: 'spawn_advisor',
        payload: { id: hit.id },
      });
    }
    whyDe = hit
      ? `Task „${clip(hit.title, 40)}“ braucht deine Hilfe – passende 1-Klick-Antworten stehen bereit.`
      : 'Prüft aktive Tasks auf Hänger oder offene Rückfragen.';
    whyEn = hit
      ? `Task "${clip(hit.title, 40)}" needs attention — tailored 1-click replies are ready.`
      : 'Checks active tasks for stalls or unanswered questions.';
  } else if (intent === 'workspace_analysis') {
    targetTab = 'tasks-tab';
    const wantsWrite = typeof aiHints?.allowWrite === 'boolean'
      ? aiHints.allowWrite
      : /\b(edit|write|modify|refactor|fix|patch|update|change|änder|bearbeit|schreib|reparier|anpass)\b/i.test(low);
    prefill.mode = 'task';
    prefill.allowWrite = wantsWrite;
    const wsBase = ws ? ws.replace(/\\/g, '/').split('/').filter(Boolean).pop() : '';
    primaryCta = {
      labelDe: wantsWrite
        ? `▶ Im Workspace bearbeiten${wsBase ? ` (${wsBase})` : ''}`
        : `▶ Schreibgeschützt analysieren${wsBase ? ` (${wsBase})` : ''}`,
      labelEn: wantsWrite
        ? `▶ Edit in workspace${wsBase ? ` (${wsBase})` : ''}`
        : `▶ Analyze read-only${wsBase ? ` (${wsBase})` : ''}`,
      action: 'run_local_job',
      payload: { mode: 'task', prompt: raw, workspacePath: ws, allowWrite: wantsWrite },
      requiresConfirm: false,
    };
    whyDe = wantsWrite
      ? 'Workspace-Task mit Schreibrechten vorausgefüllt (du kannst den Haken vor dem Start prüfen).'
      : 'Datei-/Code-Analyse erkannt → sicherer schreibgeschützter Workspace-Task vorausgefüllt.';
    whyEn = wantsWrite
      ? 'Workspace Task pre-filled with edit permission (review toggle before running).'
      : 'File/code analysis detected → safe read-only Workspace Task pre-filled.';
  } else if (intent === 'board_add') {
    targetTab = 'board-tab';
    const prio = VALID_PRIORITIES.has(aiHints?.boardTask?.priority)
      ? aiHints.boardTask.priority
      : (/\b(urgent|dringend|sofort|asap|kritisch)\b/i.test(low)
          ? 'urgent'
          : /\b(high|hoch|wichtig)\b/i.test(low)
            ? 'high'
            : /\b(low|niedrig|später|later)\b/i.test(low)
              ? 'low'
              : 'medium');
    let projName = aiHints?.boardTask?.project || '';
    if (!projName && Array.isArray(boardProjects)) {
      const hitProj = boardProjects.find((p) => p?.name && low.includes(String(p.name).toLowerCase()));
      if (hitProj) projName = hitProj.name;
    }
    prefill.boardTask = {
      project: projName || (boardProjects[0]?.name || ''),
      priority: prio,
      title: cleanTitle,
    };
    primaryCta = {
      labelDe: `＋ Aufgabe ins Board (${prio})`,
      labelEn: `＋ Add to Board (${prio})`,
      action: 'add_board_task',
      payload: { title: cleanTitle, priority: prio, project: prefill.boardTask.project },
      requiresConfirm: false,
    };
    whyDe = 'Kurze Aufgabe / Erinnerung erkannt → direkt als Board-Task vorausgefüllt.';
    whyEn = 'Short task/reminder detected → pre-filled directly as a Board item.';
  } else if (intent === 'monitor') {
    targetTab = 'ag-tab';
    const runningCount = tasks.filter((t) => t.runState === 'running').length;
    prefill.flags = { watch: true, keepAlive: true, autoCompact: true, askOnStop: true, spawnAdvisor: false };
    primaryCta = {
      labelDe: runningCount
        ? `⟳ Alle ${runningCount} laufenden Tasks am Laufen halten`
        : '👁 Auto-Überwachung aktivieren',
      labelEn: runningCount
        ? `⟳ Keep all ${runningCount} running tasks alive`
        : '👁 Enable auto-supervision',
      action: runningCount ? 'supervise_running' : 'enable_auto_watch',
      payload: {},
      requiresConfirm: false,
    };
    whyDe = runningCount
      ? `Aktiviert Überwachung + Am Laufen halten + Autocompact für ${runningCount} laufende Antigravity-Tasks.`
      : 'Aktiviert automatische Überwachung für neu startende Antigravity-Tasks.';
    whyEn = runningCount
      ? `Enables Watch + Keep running + Autocompact for ${runningCount} running Antigravity tasks.`
      : 'Enables automatic supervision for newly started Antigravity tasks.';
  } else if (intent === 'start_ag_task' && agAvail) {
    targetTab = 'ag-tab';
    const wantsPro = /\b(architect|plan|audit|security|complex|komplex|architektur|entwurf|review)\b/i.test(low);
    prefill.model = VALID_MODELS.has(aiHints?.model) ? aiHints.model : (wantsPro ? 'pro' : 'flash');
    prefill.flags = {
      watch: true,
      keepAlive: Boolean(aiHints?.flags?.keepAlive ?? /\b(autonomous|overnight|until done|selbstständig|fertig|allein)\b/i.test(low)),
      autoCompact: Boolean(aiHints?.flags?.autoCompact ?? true),
      askOnStop: Boolean(aiHints?.flags?.askOnStop ?? false),
      spawnAdvisor: Boolean(aiHints?.flags?.spawnAdvisor ?? false),
    };
    primaryCta = {
      labelDe: `➕ Als Antigravity-Task starten (${prefill.model})`,
      labelEn: `➕ Start as Antigravity Task (${prefill.model})`,
      action: 'start_ag_task',
      payload: {
        title: cleanTitle,
        prompt: raw,
        model: prefill.model,
        ...prefill.flags,
      },
      requiresConfirm: false,
    };
    secondaryCtas.push({
      labelDe: 'Stattdessen lokal ausführen',
      labelEn: 'Run locally instead',
      action: 'run_local_job',
      payload: { mode: 'pm', prompt: raw },
    });
    whyDe = `Neues Umsetzungsziel → direkt als Antigravity-Chat (${prefill.model}) mit Autocompact-Schutz startbar.`;
    whyEn = `New execution goal → ready to launch as an Antigravity chat (${prefill.model}) with Autocompact enabled.`;
  } else if (intent === 'configure_model') {
    targetTab = 'ag-tab';
    primaryCta = {
      labelDe: '⚙ Port 8080 / Cloud-Fallback öffnen',
      labelEn: '⚙ Open Port 8080 / Cloud Fallback',
      action: 'open_llm_config',
      payload: {},
      requiresConfirm: false,
    };
    whyDe = 'Öffnet die Modell- und Cloud-Fallback-Konfiguration.';
    whyEn = 'Opens the local model and Cloud Fallback configuration.';
  } else {
    // ask_pm / quick fallback
    targetTab = 'tasks-tab';
    const isQuick = /\b(explain|what is|was ist|erklär|wie funktioniert|how does|kurz|short|5 sentences|5 sätzen)\b/i.test(low)
      && !/\b(task|project|projekt|board|supervis|überwach|antigravity)\b/i.test(low);
    prefill.mode = VALID_MODES.has(aiHints?.mode) ? aiHints.mode : (isQuick ? 'quick' : 'pm');
    primaryCta = {
      labelDe: prefill.mode === 'quick' ? '⚡ Schnellantwort lokal abrufen' : '▶ Projektmanager lokal ausführen',
      labelEn: prefill.mode === 'quick' ? '⚡ Get quick local answer' : '▶ Run local Project Manager',
      action: 'run_local_job',
      payload: { mode: prefill.mode, prompt: raw, workspacePath: ws },
      requiresConfirm: false,
    };
    whyDe = prefill.mode === 'quick'
      ? 'Direkte Frage erkannt → schnellster Modus ohne Dateizugriff.'
      : 'Steuerungs-/Übersichts-Anfrage → lokaler Projektmanager vorausgewählt.';
    whyEn = prefill.mode === 'quick'
      ? 'Direct question detected → fastest mode with no file tools.'
      : 'Management/overview request → local Project Manager pre-selected.';
  }

  return {
    intent,
    confidence,
    by,
    targetTab: VALID_TABS.has(targetTab) ? targetTab : 'ag-tab',
    focusTaskId,
    prefill,
    primaryCta,
    secondaryCtas,
    whyDe: aiHints?.whyDe ? clip(aiHints.whyDe, 180) : whyDe,
    whyEn: aiHints?.whyEn ? clip(aiHints.whyEn, 180) : whyEn,
  };
}

export function classifyUiIntentDeterministic({
  text = '',
  workspaces = [],
  activeTaskId = '',
  agState = null,
  boardProjects = [],
} = {}) {
  const raw = String(text || '').trim();
  const low = raw.toLowerCase();
  const agAvail = Boolean(agState?.available);

  if (!raw) {
    // State-driven default suggestion when bar is empty
    const tasks = Array.isArray(agState?.tasks) ? agState.tasks : [];
    const att = findAttentionTask(tasks, activeTaskId);
    if (att) {
      return buildDirectiveForIntent('triage_blocked', { text: '', workspaces, activeTaskId, agState, boardProjects, confidence: 0.9, by: 'heuristic' });
    }
    const hiCtx = findHighestContextTask(tasks, activeTaskId);
    if (hiCtx && (hiCtx.context?.pct || 0) >= 80) {
      return buildDirectiveForIntent('compact_context', { text: '', workspaces, activeTaskId, agState, boardProjects, confidence: 0.85, by: 'heuristic' });
    }
    return buildDirectiveForIntent('monitor', { text: '', workspaces, activeTaskId, agState, boardProjects, confidence: 0.5, by: 'heuristic' });
  }

  let intent = agAvail ? 'start_ag_task' : 'ask_pm';
  let confidence = 0.65;
  const tasks = Array.isArray(agState?.tasks) ? agState.tasks : [];

  const isReleasePhrase = /(?:take|remove|drop|exclude|pull|stop|unwatch|unsupervise|release|untick|uncheck|disable|nimm|entfern\w*|rausnehm\w*|freigeb\w*|nicht\s+mehr\s+(?:überwach\w*|ueberwach\w*|beobacht\w*|betreu\w*)|weg\s+von|away\s+from).*(?:überwach\w*|ueberwach\w*|beobacht\w*|supervis\w*|monitor\w*|watch\w*|keep\s+running|am\s+laufen|betreu\w*)|(?:überwach\w*|ueberwach\w*|beobacht\w*|supervis\w*|monitor\w*|watch\w*).*(?:stop\w*|beend\w*|entfern\w*|weg\b|abbrechen|freigeb\w*|deaktivier\w*)|\b(?:unwatch|unsupervise|release\s+task)\b/i.test(low);
  const isMonitorPhrase = /(\bwatch\b|supervis|keep\s+(all|running|alive)|am\s+laufen|überwach|ueberwach|beobacht|alle\s+laufenden)/i.test(low);
  const wantsAllRunning = /\b(all\s+running|alle\s+laufenden|auto[- ]?watch|auto[- ]?supervis|automatisch\s+überwach)/i.test(low);

  if (/\b(port\s*8080|cloud\s*fallback|api\s*key|lm\s*studio|ollama|basalt|modell.*konfig|configure.*model)\b/i.test(low)) {
    intent = 'configure_model';
    confidence = 0.92;
  } else if (isReleasePhrase) {
    intent = 'release_task';
    confidence = 0.94;
  } else if (/\b(swarm|parallel|subtasks?|teilaufgaben|mehrere\s+agenten|multi[- ]?agent|welle|wave)\b/i.test(low) || countBulletItems(raw) >= 3) {
    intent = 'launch_swarm';
    confidence = 0.88;
  } else if (/(clean\s*up|cleanup|aufräum|archiv|finished\s+chats?|fertige\s+chats?|duplikat|duplicate\s+titles?|audit\s+chats?)/i.test(low)) {
    intent = 'cleanup_sidebar';
    confidence = 0.9;
  } else if (/(\/compact|\bcompact\w*|komprimier|context\s*(is\s+)?(full|high|limit)|kontext\s*(ist\s+)?(voll|hoch|grenze)|\brollover\b)/i.test(low)) {
    intent = 'compact_context';
    confidence = 0.9;
  } else if (/(\bstuck\b|\bblocked\b|hängt|steckt|stoppt|needs\s+you|braucht\s+(dich|meine\s+hilfe)|warum.*stop|why.*stop|\badvisor\b|\bberater\b)/i.test(low)) {
    intent = 'triage_blocked';
    confidence = 0.86;
  } else if (/^(?:todo|task|add|aufgabe|remind|erinner(?:ung)?)\s*:/i.test(raw) || /\b(board|merke?\s+dir|remind\s+me|erinnere\s+mich|neues\s+projekt|create\s+project)\b/i.test(low)) {
    intent = 'board_add';
    confidence = 0.85;
  } else if (isMonitorPhrase) {
    const namedMatch = !wantsAllRunning ? findMatchingTaskByText(raw, tasks, activeTaskId, { preferManaged: false }) : { task: null };
    intent = namedMatch.task ? 'supervise_task' : 'monitor';
    confidence = namedMatch.task ? 0.9 : 0.86;
  } else if (/\.(mjs|cjs|js|ts|tsx|jsx|html|css|py|bas|ps1|json|md|yml|yaml|sql)\b/i.test(low) || /\b(read|analyze|inspect|lies|analysier\w*|prüf\w*|explain\s+the\s+code|codebase|file|datei)\b/i.test(low)) {
    intent = 'workspace_analysis';
    confidence = 0.82;
  } else if (/\b(show\s+me|which\s+tasks|zeige\s+mir|welche\s+tasks|status|summary|übersicht|zusammenfass\w*|explain|erklär\w*|was\s+ist|what\s+is)\b/i.test(low)) {
    intent = 'ask_pm';
    confidence = 0.78;
  }

  return buildDirectiveForIntent(intent, { text: raw, workspaces, activeTaskId, agState, boardProjects, confidence, by: 'heuristic' });
}

export async function classifyUiIntent({
  text = '',
  lang = 'de',
  workspaces = [],
  activeTaskId = '',
  agState = null,
  boardProjects = [],
  modelStatus = null,
  useAi = true,
} = {}) {
  const baseline = classifyUiIntentDeterministic({ text, workspaces, activeTaskId, agState, boardProjects });
  const raw = String(text || '').trim();
  if (!useAi || raw.length < 8 || !modelStatus?.enabled) {
    return baseline;
  }

  try {
    const tasks = Array.isArray(agState?.tasks) ? agState.tasks.filter((t) => t.status !== 'missing') : [];
    const summaryCtx = {
      agAvailable: Boolean(agState?.available),
      runningCount: tasks.filter((t) => t.runState === 'running').length,
      attentionCount: tasks.filter((t) => t.needsAttention || t.status === 'asks').length,
      idleCount: tasks.filter((t) => t.runState === 'idle' && !t.pinned).length,
      tasks: tasks.slice(0, 30).map((t) => ({ id: t.id, title: clip(t.title, 70), managed: Boolean(t.managed), runState: t.runState })),
      workspaces: (workspaces || []).slice(0, 4),
      boardProjects: (boardProjects || []).slice(0, 6).map((p) => p.name),
    };
    const sys = [
      'You route a user request inside the AntiDottie sidebar UI to the single best intent and pre-filled parameters.',
      'Reply with STRICT JSON ONLY. Valid intents: release_task, supervise_task, triage_blocked, compact_context, start_ag_task, launch_swarm, ask_pm, workspace_analysis, cleanup_sidebar, board_add, monitor, configure_model.',
      'Use release_task when the user wants to stop watching/supervising or remove a task from monitoring (pick its exact id from State.tasks as targetTaskId). Use supervise_task when the user wants to start supervising a specific task.',
      'Valid Gemini models: pro, flash, flash_lite. Never use Claude/Anthropic.',
      'Schema: {"intent":"...","targetTaskId":"","confidence":0.0-1.0,"title":"short","mode":"pm|task|quick","allowWrite":false,"model":"flash|pro|flash_lite","swarm":{"maxParallel":3,"maxWaves":2,"mainModel":"pro","workerModel":"flash"},"boardTask":{"project":"","priority":"low|medium|high|urgent"},"whyDe":"<=120 chars","whyEn":"<=120 chars"}',
    ].join('\n');
    const user = `Language: ${lang}\nState: ${JSON.stringify(summaryCtx)}\nUser input: ${clip(raw, 600)}`;
    const out = await chatLocal(modelStatus, [
      { role: 'system', content: sys },
      { role: 'user', content: user },
    ], { maxTokens: 32768, temperature: 0.1, timeoutMs: 30000 });
    const parsed = extractJson(out);
    if (parsed && VALID_INTENTS.has(parsed.intent)) {
      const conf = Number.isFinite(Number(parsed.confidence))
        ? Math.max(0.1, Math.min(1, Number(parsed.confidence)))
        : 0.85;
      return buildDirectiveForIntent(parsed.intent, {
        text: raw,
        workspaces,
        activeTaskId,
        agState,
        boardProjects,
        confidence: conf,
        by: modelStatus.model_id || 'local',
        aiHints: parsed,
      });
    }
  } catch { /* fall back seamlessly to Layer 0 deterministic baseline */ }

  return baseline;
}

export function suggestAttentionRepliesDeterministic({ task = {}, lang = 'de' } = {}) {
  const isEn = lang === 'en';
  const kind = String(task?.attentionKind || '').toLowerCase();
  const reason = `${task?.attentionReason || ''} ${task?.lastExcerpt || ''}`.toLowerCase();
  const chips = [];

  if (/\b(permission|approve|erlaub|berechtigung|confirm|bestätig|access|zugriff|write|edit)\b/i.test(reason)) {
    chips.push({
      label: isEn ? '✓ Grant permission & continue' : '✓ Erlaubnis erteilen & weiter',
      message: isEn
        ? 'Permission granted. Please proceed autonomously with all required edits and verification steps until complete.'
        : 'Berechtigung erteilt. Bitte fahre selbstständig mit allen nötigen Änderungen und Tests bis zum Abschluss fort.',
    });
  }
  if (/\b(test|fail|error|bug|fehler|fehlgeschlag|build|compile)\b/i.test(reason)) {
    chips.push({
      label: isEn ? '🔧 Fix error & re-run tests' : '🔧 Fehler beheben & Tests prüfen',
      message: isEn
        ? 'Diagnose the root cause, fix the error cleanly, and re-run the test suite until everything passes.'
        : 'Analysiere die Ursache, behebe den Fehler sauber und führe die Tests erneut aus, bis alles grün ist.',
    });
  }
  if (kind === 'asks' || /\?/.test(String(task?.lastExcerpt || ''))) {
    chips.push({
      label: isEn ? '▶ Choose best option & proceed' : '▶ Beste Option wählen & weiter',
      message: isEn
        ? 'Choose the technically strongest option, implement it cleanly, verify it end-to-end, and finish with a short summary.'
        : 'Wähle die technisch stärkste Option, setze sie sauber um, verifiziere alles Ende-zu-Ende und fasse das Ergebnis kurz zusammen.',
    });
  }
  if (chips.length < 3) {
    chips.push({
      label: isEn ? '📋 Summarize blockers clearly' : '📋 Blocker kurz zusammenfassen',
      message: isEn
        ? 'Summarize in 3 short bullet points what is completed, what is blocking you, and what exact decision you need from me.'
        : 'Fasse in 3 kurzen Stichpunkten zusammen: Was ist fertig, was blockiert dich und welche konkrete Entscheidung brauchst du von mir?',
    });
  }
  if (chips.length < 3) {
    chips.push({
      label: isEn ? '✅ Wrap up & finish cleanly' : '✅ Sauber abschließen',
      message: isEn
        ? 'Finish the current step cleanly without starting extra refactors and report the final status.'
        : 'Schließe den aktuellen Schritt sauber ab ohne weitere Umbauten und gib eine kurze Abschlussmeldung.',
    });
  }

  return {
    by: 'heuristic',
    recommendAdvisor: kind === 'max_nudges' || kind === 'blocked',
    chips: chips.slice(0, 3),
  };
}

export async function suggestAttentionReplies({ task = {}, lang = 'de', modelStatus = null, useAi = true } = {}) {
  const baseline = suggestAttentionRepliesDeterministic({ task, lang });
  if (!useAi || !modelStatus?.enabled) return baseline;

  try {
    const sys = [
      'Generate 3 short, high-leverage 1-click user reply chips to unblock a paused/stuck coding agent.',
      `Output language: ${lang === 'en' ? 'English' : 'German'}.`,
      'Reply STRICT JSON ONLY: {"recommendAdvisor":boolean,"chips":[{"label":"<=36 chars","message":"concise actionable reply"}]}',
    ].join('\n');
    const user = [
      `Task: ${clip(task.title || task.id || '', 90)}`,
      `Attention kind: ${task.attentionKind || task.status || 'unknown'}`,
      `Reason: ${clip(task.attentionReason || '', 260)}`,
      `Last agent message: ${clip(task.lastExcerpt || '', 600)}`,
    ].join('\n');
    const raw = await chatLocal(modelStatus, [
      { role: 'system', content: sys },
      { role: 'user', content: user },
    ], { maxTokens: 32768, temperature: 0.15, timeoutMs: 30000 });
    const parsed = extractJson(raw);
    if (parsed && Array.isArray(parsed.chips)) {
      const valid = parsed.chips
        .filter((c) => c && typeof c.label === 'string' && typeof c.message === 'string' && c.label.trim() && c.message.trim())
        .slice(0, 3)
        .map((c) => ({ label: clip(c.label, 42), message: clip(c.message, 420) }));
      if (valid.length >= 2) {
        return {
          by: modelStatus.model_id || 'local',
          recommendAdvisor: Boolean(parsed.recommendAdvisor),
          chips: valid,
        };
      }
    }
  } catch { /* fall back to deterministic chips */ }

  return baseline;
}

/* ============================================================================
 * AntiDottie AI Command & Control Bar (Full Self-Knowledge + Action Planner)
 * ============================================================================ */

const ALLOWED_SETTING_KEYS = new Set([
  'enabled', 'mode', 'lang', 'intervalSec', 'graceSec', 'cooldownSec', 'maxNudges',
  'compactUnit', 'compactValue', 'compactCooldownSec', 'continueAfterCompact',
  'archiveAfterCompact', 'compactorEngine', 'compactorModel', 'compactMaxRefineRounds',
  'contextLimitMode', 'advisorModel', 'advisorCooldownSec', 'maxAdvisorsPerTask',
  'autoWatchRunning', 'deferIfUserReplied', 'protectWorkingTasks', 'autoArchiveAdvisors',
  'commCheckEnabled', 'commCheckIntervalSec', 'globalInstructions',
]);

const ALLOWED_UI_ACTIONS = new Set([
  'switch_tab', 'filter_tasks', 'sort_tasks', 'set_ui_mode', 'set_lang',
  'open_panel', 'close_panel', 'refresh', 'run_comm_check', 'run_ai_audit',
  'open_opt_task', 'open_swarm_tab', 'focus_attention', 'sync_llm_config',
]);

const ALLOWED_PANELS = new Set([
  'llm_config', 'opt_task', 'new_task', 'cleanup_lens', 'help', 'about', 'advanced_settings',
]);

const ALLOWED_FILTERS = new Set(['all', 'managed', 'running', 'attention', 'finished']);
const ALLOWED_TARGETS = new Set(['all_running', 'all_managed', 'all_idle', 'all_attention', 'all_finished', 'active']);
const ALLOWED_CONFIRM_ACTIONS = new Set([
  'archive_tasks', 'delete_tasks', 'compact_task', 'spawn_advisor', 'send_message',
]);

const FORBIDDEN_MODEL_RE = /(claude|anthropic|sonnet|opus|haiku)/i;

export const ANTIDOTTIE_SELF_KNOWLEDGE = [
  'AntiDottie is a local-first AI Project Manager & Antigravity Task Supervisor sidebar plugin.',
  '5 Tabs: ag-tab (Antigravity Tasks + Supervision), swarm-tab (Multi-Wave Agent Swarm), tasks-tab (Ask AntiDottie local AI), board-tab (Local Projects & Kanban Board), log-tab (Activity Log).',
  'Per-task flags on each Antigravity chat: watch (Beobachten), keepAlive (Am Laufen halten — auto-continues incomplete work, stops cleanly when done), autoCompact (Multi-Stage Gemini Smart Compaction at context threshold), askOnStop (diagnose unexpected stops), spawnAdvisor (launch separate Gemini Advisor to review transcript & unblock). "release" turns all 5 flags OFF without archiving or deleting the chat.',
  'Global settings: enabled (master supervision switch), mode ("observe" = never sends messages, "steer" = may send messages/keep running), autoWatchRunning (Auto-supervise all running tasks), deferIfUserReplied (Don\'t post if I already replied — default ON), protectWorkingTasks (Don\'t interrupt working tasks & subagents — default ON; detects active /swarm workers, Open the Swarm UI, child subagents, timers, and mid-turn work), autoArchiveAdvisors (Auto-archive finished Advisor & Compactor chats), commCheckEnabled (10-min communication check), compactUnit ("percent"|"tokens"), compactValue, continueAfterCompact, archiveAfterCompact, compactorEngine ("gemini"|"local"|"auto"), compactorModel (Gemini only), advisorModel (Gemini only), contextLimitMode ("compaction" 512K | "native" 1.05M), globalInstructions, lang ("de"|"en"|"auto").',
  'UI controls & panels: llm_config (⚙ Port / Cloud — local Port 8080/1234/11434 + ordered Multi-Fallback AI Server Chain with K2/IFM AI, Agnes AI, GLM (Zhipu / Z.AI), MiniMax & DeepSeek presets, Get API Key, /v1/models discovery, connection test), opt_task ("Start New Task with Optimized Prompt"), new_task, cleanup_lens (Sidebar Cleanup Lens with local-AI completion verification), help ("How AntiDottie works"), about (includes Update Check), advanced_settings; UI mode ("focus"|"all"); task filters ("all"|"managed"|"running"|"attention"|"finished"); sort ("sidebar"|"status").',
  'Full AntiDottie Configuration Control: You CAN directly update AntiDottie\'s local AI host/port and Multi-Fallback AI Provider Chain (add/update/enable/disable/reorder/remove providers, enter API keys & base URLs & models for K2, Agnes AI, custom Cloud APIs, or additional local ports), fetch /v1/models for a provider, test the AI connection chain, check for AntiDottie updates (check_update), manage AntiDottie\'s internal Kanban board (add_board_task, create_board_project), and control all supervision flags & global settings.',
  'STRICT SECURITY BOUNDARY & Hard limitations (answer honestly if user asks for these):',
  '- READ-ONLY FILE INPUT ALLOWED, NO WRITING/OS EXECUTION: You MAY read local text files that the user explicitly referenced (their contents are supplied read-only in State.attachedFiles) — e.g. to import provider URL/API key config or to prefill "Start New Task with Optimized Prompt" / "Agent Swarm". You MUST NEVER write, modify, or delete files on the user\'s computer, run shell/terminal commands, or launch external OS programs. If asked to modify computer files or run OS commands, set actions:[] and explain honestly in cannotDo.',
  '- AntiDottie CANNOT click OS or Antigravity native permission popups (Allow/Deny buttons). Alternative: set allowed actions in task Detail Instructions or use Antigravity Auto-Run.',
  '- AntiDottie CANNOT run native /compact by typing "/compact" in chat (Antigravity ignores programmatic /compact). Instead it uses Multi-Stage Gemini Smart Compaction (clean [Part N+1] rollover + archive old/temp chats) or In-Place ~512K Guard for live /swarm sessions.',
  '- AntiDottie NEVER uses Anthropic/Claude models (strictly Google Gemini models for Antigravity tasks/advisors/compactors, plus local Port 8080 or configured Multi-Fallback servers for AntiDottie itself).',
  '- Destructive actions (archive_tasks, delete_tasks) and high-impact actions (compact_task, spawn_advisor, send_message) MUST be returned as confirm_action (1-click button), NEVER silently executed.',
  '- NEVER echo raw API keys back in "summary" or "cannotDo" — always confirm keys as masked/saved.',
].join('\n');

export function findMatchingTasksByText(text, tasks = [], activeTaskId = '', { preferManaged = false } = {}) {
  const list = Array.isArray(tasks) ? tasks.filter((t) => t && t.status !== 'missing') : [];
  if (!list.length) return [];
  const raw = String(text || '').trim();
  if (!raw) return [];

  // Split candidate clauses by common multi-task separators (",", " and ", " und ", " & ", ";", newline)
  const rawSegments = raw
    .split(/(?:\s*[,;\r\n]+\s*|\s+(?:and|und|sowie|plus)\s+|\s+&\s+)/i)
    .map((s) => s.trim())
    .filter(Boolean);

  const byId = new Map();
  const addBestForSegment = (seg) => {
    const tokens = extractSearchTokens(seg);
    if (!tokens.length) return;
    let best = null;
    let bestScore = 0;
    for (const t of list) {
      const sc = scoreTaskTitleMatch(tokens, t, { preferManaged });
      if (sc > bestScore) {
        bestScore = sc;
        best = t;
      }
    }
    if (best && bestScore >= 14) {
      const prev = byId.get(best.id);
      if (!prev || bestScore > prev.score) byId.set(best.id, { task: best, score: bestScore });
    }
  };

  if (rawSegments.length > 1) {
    for (const seg of rawSegments) addBestForSegment(seg);
  }
  // Always also check whole text in case a single task title itself contains "and" / "&"
  if (!byId.size) {
    addBestForSegment(raw);
  } else {
    // Also catch any exact strong whole-text match (e.g. quoted or full title)
    const wholeTokens = extractSearchTokens(raw);
    for (const t of list) {
      const sc = scoreTaskTitleMatch(wholeTokens, t, { preferManaged });
      if (sc >= 36) {
        const prev = byId.get(t.id);
        if (!prev || sc > prev.score) byId.set(t.id, { task: t, score: sc });
      }
    }
  }

  return [...byId.values()]
    .sort((a, b) => b.score - a.score)
    .map((x) => x.task);
}

function resolveTaskIdsFromRef(rawIds, tasks = []) {
  const list = Array.isArray(tasks) ? tasks.filter((t) => t && t.status !== 'missing') : [];
  const out = [];
  const seen = new Set();
  for (const ref of (Array.isArray(rawIds) ? rawIds : [])) {
    const s = String(ref || '').trim();
    if (!s) continue;
    let hit = list.find((t) => t.id === s || t.id.toLowerCase().startsWith(s.toLowerCase()));
    if (!hit) {
      const m = findMatchingTaskByText(s, list, '', { preferManaged: false });
      if (m.task && m.score >= 16) hit = m.task;
    }
    if (hit && !seen.has(hit.id)) {
      seen.add(hit.id);
      out.push(hit.id);
    }
  }
  return out;
}

export function resolveTargetTaskIds(target, tasks = [], activeTaskId = '') {
  const list = Array.isArray(tasks) ? tasks.filter((t) => t && t.status !== 'missing') : [];
  if (target === 'all_running') return list.filter((t) => t.runState === 'running').map((t) => t.id);
  if (target === 'all_managed') return list.filter((t) => t.managed).map((t) => t.id);
  if (target === 'all_idle') return list.filter((t) => t.runState === 'idle').map((t) => t.id);
  if (target === 'all_attention') return list.filter((t) => t.needsAttention || t.status === 'asks').map((t) => t.id);
  if (target === 'all_finished') return list.filter((t) => t.runState === 'idle' && !t.pinned).map((t) => t.id);
  if (target === 'active' && activeTaskId) {
    const a = list.find((t) => t.id === activeTaskId);
    return a ? [a.id] : [];
  }
  return [];
}

function sanitizeSettingPatch(rawObj) {
  if (!rawObj || typeof rawObj !== 'object') return {};
  const clean = {};
  for (const [k, v] of Object.entries(rawObj)) {
    if (!ALLOWED_SETTING_KEYS.has(k)) continue;
    if (k === 'mode') {
      if (v === 'observe' || v === 'steer') clean.mode = v;
    } else if (k === 'lang') {
      if (v === 'de' || v === 'en' || v === 'auto') clean.lang = v;
    } else if (k === 'compactUnit') {
      if (v === 'percent' || v === 'tokens') clean.compactUnit = v;
    } else if (k === 'compactorEngine') {
      if (v === 'gemini' || v === 'local' || v === 'auto') clean.compactorEngine = v;
    } else if (k === 'contextLimitMode') {
      if (v === 'compaction' || v === 'native') clean.contextLimitMode = v;
    } else if (k === 'compactorModel' || k === 'advisorModel') {
      const s = String(v || '').trim();
      if (s && !FORBIDDEN_MODEL_RE.test(s)) clean[k] = s;
    } else if (k === 'globalInstructions') {
      clean.globalInstructions = String(v ?? '').slice(0, 4000);
    } else if (['enabled', 'continueAfterCompact', 'archiveAfterCompact', 'autoWatchRunning', 'deferIfUserReplied', 'protectWorkingTasks', 'autoArchiveAdvisors', 'commCheckEnabled'].includes(k)) {
      if (typeof v === 'boolean') clean[k] = v;
    } else if (['intervalSec', 'graceSec', 'cooldownSec', 'maxNudges', 'compactValue', 'compactCooldownSec', 'compactMaxRefineRounds', 'advisorCooldownSec', 'maxAdvisorsPerTask', 'commCheckIntervalSec'].includes(k)) {
      const n = Number(v);
      if (Number.isFinite(n) && n >= 0) clean[k] = Math.round(n);
    }
  }
  return clean;
}

function sanitizePlannedActions(rawActions = [], { tasks = [], activeTaskId = '', workspaces = [], boardProjects = [] } = {}) {
  const actions = [];
  const confirmActions = [];
  if (!Array.isArray(rawActions)) return { actions, confirmActions };

  for (const item of rawActions.slice(0, 12)) {
    if (!item || typeof item !== 'object') continue;
    const type = String(item.type || '').trim();

    if (type === 'set_task_flags') {
      const target = ALLOWED_TARGETS.has(item.target) ? item.target : '';
      let taskIds = resolveTaskIdsFromRef(item.taskIds, tasks);
      if (!taskIds.length && target) taskIds = resolveTargetTaskIds(target, tasks, activeTaskId);
      if (!taskIds.length) continue;

      const release = Boolean(item.release);
      const supervise = Boolean(item.supervise);
      const flags = {};
      if (release) {
        Object.assign(flags, { watch: false, keepAlive: false, autoCompact: false, askOnStop: false, spawnAdvisor: false, compactUnit: '', compactValue: null, instructions: '' });
      } else {
        if (supervise) {
          Object.assign(flags, { watch: true, keepAlive: true, autoCompact: true, askOnStop: true });
        }
        const f = item.flags && typeof item.flags === 'object' ? item.flags : {};
        for (const fk of ['watch', 'keepAlive', 'autoCompact', 'askOnStop', 'spawnAdvisor']) {
          if (typeof f[fk] === 'boolean') flags[fk] = f[fk];
        }
        if (typeof f.instructions === 'string') flags.instructions = f.instructions.slice(0, 4000);
        if (f.compactUnit === 'percent' || f.compactUnit === 'tokens' || f.compactUnit === '') flags.compactUnit = f.compactUnit;
        if (f.compactValue === null || (Number.isFinite(Number(f.compactValue)) && Number(f.compactValue) > 0)) {
          flags.compactValue = f.compactValue === null ? null : Math.round(Number(f.compactValue));
        }
      }
      if (!Object.keys(flags).length) continue;
      actions.push({ type: 'set_task_flags', taskIds, target, release, supervise, flags });
    } else if (type === 'update_settings') {
      const patch = sanitizeSettingPatch(item.settings || item.patch || item);
      if (Object.keys(patch).length) {
        actions.push({ type: 'update_settings', settings: patch });
      }
    } else if (type === 'ack_attention') {
      const target = ALLOWED_TARGETS.has(item.target) ? item.target : '';
      let taskIds = resolveTaskIdsFromRef(item.taskIds, tasks);
      if (!taskIds.length && target) taskIds = resolveTargetTaskIds(target, tasks, activeTaskId);
      if (taskIds.length) actions.push({ type: 'ack_attention', taskIds });
    } else if (type === 'add_board_task') {
      const title = clip(item.title || '', 120);
      if (!title) continue;
      const priority = VALID_PRIORITIES.has(item.priority) ? item.priority : 'medium';
      const project = String(item.project || boardProjects[0]?.name || 'Standard').trim() || 'Standard';
      actions.push({ type: 'add_board_task', title, priority, project });
    } else if (type === 'create_board_project') {
      const name = clip(item.name || item.project || '', 80);
      if (name) actions.push({ type: 'create_board_project', name });
    } else if (type === 'check_update') {
      actions.push({ type: 'check_update' });
    } else if (type === 'test_llm_connection') {
      actions.push({ type: 'test_llm_connection' });
    } else if (type === 'fetch_llm_models') {
      const providerId = String(item.providerId || item.id || '').trim().slice(0, 64);
      if (providerId) actions.push({ type: 'fetch_llm_models', providerId });
    } else if (type === 'update_llm_config') {
      const clean = { type: 'update_llm_config' };
      if (typeof item.host === 'string' && item.host.trim()) clean.host = item.host.trim().slice(0, 128);
      if (item.port !== undefined && item.port !== null && item.port !== '') {
        const p = Number(item.port);
        if (Number.isInteger(p) && p >= 1 && p <= 65535) clean.port = p;
      }
      const ops = [];
      for (const rawOp of (Array.isArray(item.providerOps) ? item.providerOps : []).slice(0, 10)) {
        if (!rawOp || typeof rawOp !== 'object') continue;
        const op = ['upsert', 'remove', 'move'].includes(rawOp.op) ? rawOp.op : 'upsert';
        const o = { op };
        if (typeof rawOp.id === 'string' && rawOp.id.trim()) o.id = rawOp.id.trim().slice(0, 64);
        if (typeof rawOp.preset === 'string' && ['k2', 'agnes-ai', 'glm', 'minimax', 'deepseek', 'custom', 'local'].includes(rawOp.preset)) o.preset = rawOp.preset;
        if (typeof rawOp.name === 'string' && rawOp.name.trim()) o.name = rawOp.name.trim().slice(0, 80);
        if (typeof rawOp.enabled === 'boolean') o.enabled = rawOp.enabled;
        if (typeof rawOp.baseUrl === 'string' && /^https?:\/\//i.test(rawOp.baseUrl.trim())) o.baseUrl = rawOp.baseUrl.trim().slice(0, 300);
        if (typeof rawOp.apiKey === 'string' && rawOp.apiKey.trim()) o.apiKey = rawOp.apiKey.trim().slice(0, 300);
        if (rawOp.clearApiKey === true) o.clearApiKey = true;
        if (typeof rawOp.model === 'string') o.model = rawOp.model.trim().slice(0, 160);
        if (typeof rawOp.fetchModels === 'boolean') o.fetchModels = rawOp.fetchModels;
        if (rawOp.position !== undefined) {
          if (['top', 'bottom', 'up', 'down'].includes(rawOp.position)) o.position = rawOp.position;
          else if (Number.isInteger(Number(rawOp.position))) o.position = Math.max(0, Number(rawOp.position));
        }
        ops.push(o);
      }
      if (ops.length) clean.providerOps = ops;
      if (clean.host || clean.port || (clean.providerOps && clean.providerOps.length)) {
        actions.push(clean);
      }
    } else if (type === 'ui_action') {
      const uiAction = String(item.uiAction || '').trim();
      if (!ALLOWED_UI_ACTIONS.has(uiAction)) continue;
      const clean = { type: 'ui_action', uiAction };
      if (uiAction === 'switch_tab' && VALID_TABS.has(item.tab)) clean.tab = item.tab;
      else if (uiAction === 'switch_tab') continue;
      if (uiAction === 'filter_tasks') {
        clean.filter = ALLOWED_FILTERS.has(item.filter) ? item.filter : 'all';
        clean.query = String(item.query || '').slice(0, 120);
      }
      if (uiAction === 'sort_tasks') clean.sort = item.sort === 'status' ? 'status' : 'sidebar';
      if (uiAction === 'set_ui_mode') clean.mode = item.mode === 'all' ? 'all' : 'focus';
      if (uiAction === 'set_lang') clean.lang = item.lang === 'en' ? 'en' : 'de';
      if (uiAction === 'open_panel' || uiAction === 'close_panel') {
        if (!ALLOWED_PANELS.has(item.panel)) continue;
        clean.panel = item.panel;
      }
      if (uiAction === 'open_opt_task') {
        clean.prompt = String(item.prompt || '').slice(0, 6000);
        if (typeof item.workFolder === 'string' && item.workFolder.trim()) clean.workFolder = item.workFolder.trim().slice(0, 400);
        clean.swarmMode = Boolean(item.swarmMode);
      }
      if (uiAction === 'open_swarm_tab') {
        clean.goal = String(item.goal || item.prompt || '').slice(0, 2000);
        if (item.maxParallel) clean.maxParallel = clampInt(item.maxParallel, 2, 8, 3);
      }
      actions.push(clean);
    } else if (type === 'confirm_action') {
      const confirmAction = String(item.confirmAction || '').trim();
      if (!ALLOWED_CONFIRM_ACTIONS.has(confirmAction)) continue;
      const target = ALLOWED_TARGETS.has(item.target) ? item.target : '';
      let taskIds = resolveTaskIdsFromRef(item.taskIds, tasks);
      if (!taskIds.length && target) taskIds = resolveTargetTaskIds(target, tasks, activeTaskId);
      if (!taskIds.length && confirmAction === 'compact_task') {
        const hi = findHighestContextTask(tasks, activeTaskId);
        if (hi) taskIds = [hi.id];
      }
      if (!taskIds.length) continue;
      confirmActions.push({
        type: 'confirm_action',
        confirmAction,
        taskIds,
        message: String(item.message || '').slice(0, 8000),
        label: clip(item.label || '', 64),
      });
    }
  }

  return { actions, confirmActions };
}

export function planAntiDottieCommandDeterministic({
  text = '',
  lang = 'de',
  workspaces = [],
  activeTaskId = '',
  agState = null,
  boardProjects = [],
  llmConfig = null,
  attachedFiles = [],
} = {}) {
  const isEn = lang === 'en';
  const raw = String(text || '').trim();
  const files = Array.isArray(attachedFiles) ? attachedFiles.filter((f) => f && f.content) : [];
  const combinedText = files.length
    ? `${raw}\n\n${files.map((f) => `[File: ${f.path}]\n${f.content}`).join('\n\n')}`
    : raw;
  const low = raw.toLowerCase();
  const combinedLow = combinedText.toLowerCase();
  const tasks = Array.isArray(agState?.tasks) ? agState.tasks.filter((t) => t && t.status !== 'missing') : [];
  const actions = [];
  const confirmActions = [];
  let summary = '';
  let cannotDo = '';

  if (!raw) {
    return {
      by: 'heuristic',
      summary: isEn ? 'Type an AntiDottie command or configuration request.' : 'Gib einen AntiDottie-Befehl oder Konfigurationswunsch ein.',
      cannotDo: '',
      actions: [],
      confirmActions: [],
    };
  }

  // 1. Explicit hard limitations → honest explanation (NO computer/filesystem access!)
  if (/(click|klick|confirm|bestätig|auto[- ]?accept|auto[- ]?approve).*(permission|berechtigung|popup|dialog|allow\s*button)/i.test(low)) {
    return {
      by: 'heuristic',
      summary: isEn
        ? 'AntiDottie cannot click native Antigravity/OS permission popups directly.'
        : 'AntiDottie kann native Antigravity-/OS-Berechtigungs-Popups nicht direkt anklicken.',
      cannotDo: isEn
        ? 'Workaround: Put allowed actions in the task\'s Detail Instructions (or Global Instructions) so the agent knows what is permitted, or enable Antigravity\'s Auto-Run setting.'
        : 'Alternative: Hinterlege erlaubte Aktionen in den Detail-Anweisungen (oder globalen Anweisungen) des Tasks, oder nutze Antigravitys Auto-Run-Einstellung.',
      actions: [],
      confirmActions: [],
    };
  }
  if (FORBIDDEN_MODEL_RE.test(low) && /\b(use|switch|set|nutz|wechsel|stell|model|modell|advisor|berater|compactor)\b/i.test(low)) {
    return {
      by: 'heuristic',
      summary: isEn
        ? 'AntiDottie strictly supports Google Gemini models only (never Anthropic/Claude).'
        : 'AntiDottie nutzt strikt nur Google-Gemini-Modelle (niemals Anthropic/Claude).',
      cannotDo: isEn
        ? 'Please pick a Gemini tier (pro, flash, flash_lite) or configure a local/OpenAI-compatible server under ⚙ Port / Cloud.'
        : 'Bitte wähle ein Gemini-Modell (pro, flash, flash_lite) oder konfiguriere einen lokalen/OpenAI-kompatiblen Server unter ⚙ Port / Cloud.',
      actions: [],
      confirmActions: [],
    };
  }
  const looksLikeProviderOrConfig = /\b(port|agnes|k2|ifm|ollama|lm\s*studio|basalt|fallback|provider|api[- ]?key|endpoint|base[- ]?url|update|antidottie|watch|supervis|observe|steer|advisor|berater|compactor|autocompact|board|projekt|project)\b/i.test(low);
  if (!looksLikeProviderOrConfig && (
    /\b(run\s+(a\s+)?(shell|cmd|powershell|bash|command|script)|execute\s+on\s+(my\s+)?(pc|computer)|open\s+(notepad|explorer|browser|firefox|chrome)|edit\s+(the\s+)?file|write\s+(to\s+)?(the\s+)?file|modify\s+(the\s+)?file|delete\s+(the\s+)?file|remove\s+(the\s+)?file\s+from\s+(disk|computer))\b/i.test(low)
    || /\b(datei\w*\s+(bearbeiten|löschen|ändern|schreiben)|befehl\s+ausführen|auf\s+meinem\s+(pc|computer|rechner)\s+(ausführen|löschen|ändern)|programm\s+starten)\b/i.test(low)
  )) {
    return {
      by: 'heuristic',
      summary: isEn
        ? 'This Command Bar can read a file you specify (read-only) for configuration or starting a task, but never writes/deletes files or runs commands on your computer.'
        : 'Diese Befehlszeile kann angegebene Dateien schreibgeschützt einlesen (z. B. für Provider-Daten oder Task-Start), verändert/löscht aber niemals Dateien und führt keine Befehle auf deinem Computer aus.',
      cannotDo: isEn
        ? 'For modifying code/files, use "✨ Start New Task with Optimized Prompt" (you can pass a spec file here to prefill it).'
        : 'Für Datei-Änderungen nutze „✨ Neuen Task mit optimiertem Prompt starten“ (du kannst hier eine Datei zum Einlesen & Vorbefüllen angeben).',
      actions: [],
      confirmActions: [],
    };
  }

  // 1b. Pure informational / how-to questions (answer without mutating settings)
  const isPureInfoQuestion = /^(?:how\s+(?:do\s+i|does|to)|what\s+(?:is|are|does)|why\s+(?:did|does|is|isn't|didn't)|explain\b|wie\s+(?:funktioniert|kann\s+ich|geht)|was\s+(?:ist|sind|macht|kannst)|warum\s+|erklär\w*\s+)/i.test(low);

  // 1c. AntiDottie Update Check & LLM Provider/Port configuration (works offline too!)
  if (!isPureInfoQuestion) {
    if (/\b(check\s+(?:for\s+)?(?:\w+\s+){0,2}updates?|update\s+check|is\s+there\s+an?\s+(?:\w+\s+)?update|newer\s+version|nach\s+(?:\w+\s+){0,2}updates?\s+(?:suchen|prüfen)|update\s*prüf\w*|auf\s+(?:\w+\s+){0,2}updates?\s+prüfen|neue\s+version\s+verfügbar|gibt\s+es\s+ein\s+(?:\w+\s+)?update)\b/i.test(low)) {
      actions.push({ type: 'check_update' });
    }

    // Provider / Port / API Key / Model / Connection Test commands
    const llmPatch = { providerOps: [] };
    const isNegProv = (re) => new RegExp(`(?:disable|turn\\s+off|switch\\s+off|deactivate|remove|delete|uncheck|deaktivier\\w*|abschalt\\w*|ausschalt\\w*|entfern\\w*|lösch\\w*|aus\\b).*?${re}|${re}.*?(?:off\\b|disable\\w*|aus\\b|deaktivier\\w*|abschalt\\w*|ausschalt\\w*)`, 'i').test(low);
    const isPosProv = (re) => new RegExp(`(?:enable|turn\\s+on|switch\\s+on|activate|use|add|set|enter|configure|aktivier\\w*|einschalt\\w*|nutz\\w*|hinzufüg\\w*|eintrag\\w*|setz\\w*|an\\b).*?${re}|${re}.*?(?:on\\b|enable\\w*|aktivier\\w*|einschalt\\w*|ein\\b|an\\b)`, 'i').test(low);

    // Extract explicit API key, URL, and model from user text OR attached read-only config files
    let extractedKey = '';
    const keyM = combinedText.match(/(?:authorization\s*:\s*bearer|api[- _]?key|token|bearer|key|schlüssel)\s*(?:is|ist|=|:|to|auf)?\s*["'`]?([A-Za-z0-9._\-]{10,})["'`]?/i)
      || combinedText.match(/\b((?:IFM|sk|agnes|ag|ak)-[A-Za-z0-9._\-]{10,})\b/);
    if (keyM) extractedKey = keyM[1];
    const urlM = combinedText.match(/\b(https?:\/\/[^\s"'`<>]+)/i);
    const extractedUrl = urlM ? urlM[1].replace(/[.,;)]+$/, '') : '';
    const modelM = combinedText.match(/(?:"?model"?|modell)\s*(?:is|ist|=|:|to|auf)?\s*["'`]?([A-Za-z0-9._:/\-]{3,})["'`]?/i);
    const extractedModel = (modelM && !FORBIDDEN_MODEL_RE.test(modelM[1])) ? modelM[1] : '';

    // Primary local port change (not "local fallback")
    const isFallbackLocal = /\b(fallback|backup|secondary|zweit|zusätz)\b/i.test(low) && /\bport\s*:?\s*(\d{2,5})\b/i.test(low);
    const primaryPortM = !isFallbackLocal && (
      raw.match(/\b(?:local\s+port|lokal\w*\s+port|primary\s+port|port)\s*(?:to|auf|=|:)?\s*(\d{2,5})\b/i)
      || (/\b(ollama)\b/i.test(low) && /\b(use|switch|set|nutz|stell|wechsel)\b/i.test(low) ? [null, '11434'] : null)
      || (/\b(lm\s*studio)\b/i.test(low) && /\b(use|switch|set|nutz|stell|wechsel)\b/i.test(low) ? [null, '1234'] : null)
      || (/\b(basalt)\b/i.test(low) && /\b(use|switch|set|nutz|stell|wechsel)\b/i.test(low) ? [null, '8080'] : null)
    );
    if (primaryPortM) {
      const p = Number(primaryPortM[1]);
      if (Number.isInteger(p) && p >= 1 && p <= 65535) llmPatch.port = p;
    }

    // Add local port fallback
    if (isFallbackLocal) {
      const fpM = raw.match(/\bport\s*:?\s*(\d{2,5})\b/i);
      const fp = fpM ? Number(fpM[1]) : 0;
      if (fp >= 1 && fp <= 65535) {
        llmPatch.providerOps.push({
          op: 'upsert',
          preset: 'local',
          name: `Local Port ${fp}`,
          baseUrl: `http://127.0.0.1:${fp}/v1`,
          enabled: true,
          model: extractedModel,
          fetchModels: !extractedModel,
        });
      }
    }

    // Built-in Agnes AI preset
    if (/\b(agnes(?:\s*ai)?)\b/i.test(combinedLow)) {
      const wantsFetchOnly = /\b(fetch|load|list|get|lade|abruf|hol)\w*\s+(?:the\s+)?(?:models?|modelle)\b/i.test(low) && !extractedKey && !isNegProv('agnes');
      if (wantsFetchOnly) {
        actions.push({ type: 'fetch_llm_models', providerId: 'agnes-ai' });
      } else if (/\b(move|put|set|schieb|stell)\b.*\b(top|first|above|oben|erste|priorit)\b/i.test(low)) {
        llmPatch.providerOps.push({ op: 'move', id: 'agnes-ai', position: 'top' });
      } else {
        const op = { op: 'upsert', id: 'agnes-ai', preset: 'agnes-ai' };
        if (extractedKey) { op.apiKey = extractedKey; op.enabled = !isNegProv('agnes'); op.fetchModels = !extractedModel; }
        else if (isNegProv('agnes')) op.enabled = false;
        else if (isPosProv('agnes')) op.enabled = true;
        if (/\b(clear|delete|remove|lösch|entfern)\w*\s+(?:the\s+)?(?:agnes.*)?(?:api[- ]?key|key)\b/i.test(low)) op.clearApiKey = true;
        if (extractedModel) op.model = extractedModel;
        if (extractedUrl && /agnes/i.test(extractedUrl)) op.baseUrl = extractedUrl;
        if (Object.keys(op).length > 3) llmPatch.providerOps.push(op);
      }
    }

    // Built-in K2 / IFM AI preset
    if (/\b(k2|ifm(?:\s*ai)?)\b/i.test(combinedLow)) {
      const wantsFetchOnly = /\b(fetch|load|list|get|lade|abruf|hol)\w*\s+(?:the\s+)?(?:models?|modelle)\b/i.test(low) && !extractedKey && !isNegProv('(?:k2|ifm)');
      if (wantsFetchOnly) {
        actions.push({ type: 'fetch_llm_models', providerId: 'k2' });
      } else if (/\b(move|put|set|schieb|stell)\b.*\b(top|first|above|oben|erste|priorit)\b/i.test(low)) {
        llmPatch.providerOps.push({ op: 'move', id: 'k2', position: 'top' });
      } else {
        const op = { op: 'upsert', id: 'k2', preset: 'k2' };
        if (extractedKey) { op.apiKey = extractedKey; op.enabled = !isNegProv('(?:k2|ifm)'); op.fetchModels = !extractedModel; }
        else if (isNegProv('(?:k2|ifm)')) op.enabled = false;
        else if (isPosProv('(?:k2|ifm)')) op.enabled = true;
        if (/\b(clear|delete|remove|lösch|entfern)\w*\s+(?:the\s+)?(?:k2|ifm)?\s*(?:api[- ]?key|key)\b/i.test(low)) op.clearApiKey = true;
        if (extractedModel) op.model = extractedModel;
        if (extractedUrl && /ifm/i.test(extractedUrl)) op.baseUrl = extractedUrl;
        if (Object.keys(op).length > 3) llmPatch.providerOps.push(op);
      }
    }

    // Custom provider with explicit URL (when not already matched as agnes/k2)
    if (extractedUrl && !llmPatch.providerOps.length) {
      let hostLabel = 'Custom Server';
      try { hostLabel = new URL(extractedUrl).hostname; } catch {}
      llmPatch.providerOps.push({
        op: 'upsert',
        preset: /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])/i.test(extractedUrl) ? 'local' : 'custom',
        name: hostLabel,
        baseUrl: extractedUrl,
        apiKey: extractedKey,
        model: extractedModel,
        enabled: true,
        fetchModels: !extractedModel,
      });
    }

    if (llmPatch.port || llmPatch.providerOps.length) {
      actions.push({ type: 'update_llm_config', ...(llmPatch.port ? { port: llmPatch.port } : {}), ...(llmPatch.providerOps.length ? { providerOps: llmPatch.providerOps } : {}) });
    }
    if (/\b(test\s+(?:the\s+)?(?:ai|llm|model|fallback|server)?\s*connection|connection\s+test|verbindung\s+testen|server\s+testen|check\s+(?:ai|fallback)\s+connection)\b/i.test(low)) {
      actions.push({ type: 'test_llm_connection' });
    }
  }

  // 2. Global settings toggles (supports multiple in one prompt)
  const settingsPatch = {};
  const isNeg = (re) => new RegExp(`(?:disable|turn\\s+off|switch\\s+off|uncheck|untick|stop|deactivate|off|no\\s+longer|deaktivier\\w*|abschalt\\w*|ausschalt\\w*|aus\\b|nicht\\s+mehr|ohne).*?${re}|${re}.*?(?:off\\b|disable\\w*|aus\\b|deaktivier\\w*|abschalt\\w*|ausschalt\\w*)`, 'i').test(low);

  if (!isPureInfoQuestion) {
  if (/\b(observe\s+only|nur\s+beobachten|beobachtungsmodus)\b/i.test(low)) settingsPatch.mode = 'observe';
  else if (/\b(steer\s+mode|eingreifen|steuerungsmodus|switch\s+to\s+steer|auf\s+eingreifen)\b/i.test(low)) settingsPatch.mode = 'steer';

  if (/(auto[- ]?archive|automatisch\w*\s+archiv\w*).*(advisor|berater|compactor)|(?:advisor|berater|compactor).*(auto[- ]?archive|automatisch\w*\s+archiv\w*)/i.test(low)) {
    settingsPatch.autoArchiveAdvisors = !isNeg('(?:auto[- ]?archive|advisor|berater|compactor)');
  }
  if (/(don'?t\s+post|already\s+replied|user[- ]?reply|nicht\s+posten|schon\s+geantwortet|bereits\s+geantwortet)/i.test(low)) {
    settingsPatch.deferIfUserReplied = !/(?:disable|turn\s+off|uncheck|untick|deaktivier\w*|abschalt\w*|ausschalt\w*|\boff\b|\baus\b).*(?:don'?t\s+post|already\s+replied|nicht\s+posten|schon\s+geantwortet)|(?:already\s+replied|schon\s+geantwortet).*(?:disable|off\b|aus\b|deaktivier\w*)/i.test(low);
  }
  if (/(?:don'?t\s+interrupt|protect\w*\s+(?:working|subagent|swarm)|nicht\s+unterbrechen).*(?:working|subagent|swarm|worker|tasks?)|(?:working\s+tasks?|subagents?|swarm\s+workers?).*(?:don'?t\s+interrupt|protect\w*|nicht\s+unterbrechen)/i.test(low)) {
    settingsPatch.protectWorkingTasks = !/(?:disable|turn\s+off|uncheck|untick|deaktivier\w*|abschalt\w*|ausschalt\w*|\boff\b|\baus\b).*(?:don'?t\s+interrupt|protect\w*|working|subagent|nicht\s+unterbrechen)|(?:working\s+tasks?|subagents?).*(?:disable|off\b|aus\b|deaktivier\w*)/i.test(low);
  }
  if (/(auto[- ]?watch|auto[- ]?supervis|alle\s+laufenden.*automatisch|automatisch.*alle\s+laufenden)/i.test(low)) {
    settingsPatch.autoWatchRunning = !isNeg('(?:auto[- ]?watch|auto[- ]?supervis|automatisch)');
  }
  if (/(10[- ]?min|comm[- ]?check|communication\s+check|kommunikationspr[üu]fung)/i.test(low)) {
    if (/\b(run|now|jetzt|start|prüf)\b/i.test(low) && !/\b(enable|disable|on|off|ein|aus|aktivier|deaktivier)\b/i.test(low)) {
      actions.push({ type: 'ui_action', uiAction: 'run_comm_check' });
    } else {
      settingsPatch.commCheckEnabled = !isNeg('(?:10[- ]?min|comm[- ]?check|communication|kommunikationspr[üu]fung)');
    }
  }
  if (/\b(pause|stop|disable|turn\s+off|pausier\w*|ausschalt\w*|deaktivier\w*)\s+(?:all\s+)?(?:supervision|supervisor|überwachung|ueberwachung)\b/i.test(low)) {
    settingsPatch.enabled = false;
  } else if (/\b(resume|start|enable|turn\s+on|aktivier\w*|einschalt\w*)\s+(?:the\s+)?(?:supervision|supervisor|überwachung|ueberwachung)\b/i.test(low)) {
    settingsPatch.enabled = true;
  }
  if (/\b(native\s+window|1\.05\s*m|natives\s+fenster)\b/i.test(low)) settingsPatch.contextLimitMode = 'native';
  else if (/\b(512\s*k|compaction\s+limit|komprimierungs-?limit)\b/i.test(low) && /\b(switch|use|set|show|umschalt|stell|zeig)\b/i.test(low)) settingsPatch.contextLimitMode = 'compaction';

  if (Object.keys(settingsPatch).length) {
    actions.push({ type: 'update_settings', settings: settingsPatch });
  }
  }

  // 3. UI view / panel / filter / language commands
  if (!isPureInfoQuestion) {
  if (!actions.some((a) => a.type === 'update_llm_config' || a.type === 'fetch_llm_models' || a.type === 'test_llm_connection')
    && /\b(open|show|configure|öffne|zeig|konfigurier)\b.*\b(port|cloud|fallback|agnes|k2|api[- ]?key|lm\s*studio|ollama|basalt|provider)\b/i.test(low) && !/\?$/.test(raw)) {
    actions.push({ type: 'ui_action', uiAction: 'open_panel', panel: 'llm_config' });
  }
  if (/\b(focus\s+mode|fokus-?modus)\b/i.test(low)) actions.push({ type: 'ui_action', uiAction: 'set_ui_mode', mode: 'focus' });
  else if (/\b(all\s+mode|alle-?modus|show\s+all\s+controls|alle\s+optionen\s+anzeigen)\b/i.test(low)) actions.push({ type: 'ui_action', uiAction: 'set_ui_mode', mode: 'all' });

  if (/\b(switch\s+to\s+english|in\s+english|auf\s+englisch|sprache\s+englisch)\b/i.test(low)) actions.push({ type: 'ui_action', uiAction: 'set_lang', lang: 'en' });
  else if (/\b(switch\s+to\s+german|in\s+german|auf\s+deutsch|sprache\s+deutsch)\b/i.test(low)) actions.push({ type: 'ui_action', uiAction: 'set_lang', lang: 'de' });

  if (/\b(show|filter|zeig\w*|filter\w*)\b/i.test(low)) {
    if (/\b(needs?\s+me|attention|blocked|braucht\s+mich|hilfe)\b/i.test(low)) actions.push({ type: 'ui_action', uiAction: 'filter_tasks', filter: 'attention', query: '' });
    else if (/\b(finished|fertig\w*)\b/i.test(low)) actions.push({ type: 'ui_action', uiAction: 'filter_tasks', filter: 'finished', query: '' });
    else if (/\b(running|laufend\w*)\b/i.test(low) && !/\b(watch|supervis|autocompact|keep|überwach|beobacht)\b/i.test(low)) actions.push({ type: 'ui_action', uiAction: 'filter_tasks', filter: 'running', query: '' });
    else if (/\b(managed|supervised|verwaltet\w*|überwacht\w*)\b/i.test(low) && !/\b(stop|remove|take|release|unwatch|entfern|nimm)\b/i.test(low)) actions.push({ type: 'ui_action', uiAction: 'filter_tasks', filter: 'managed', query: '' });
    else if (/\b(all\s+tasks|alle\s+tasks|clear\s+filter|filter\s+zurücksetzen)\b/i.test(low)) actions.push({ type: 'ui_action', uiAction: 'filter_tasks', filter: 'all', query: '' });
  }
  if (/\b(cleanup\s*lens|aufräum-?ansicht|clean\s*up\s+sidebar|sidebar\s+aufräum)\b/i.test(low)) {
    actions.push({ type: 'ui_action', uiAction: 'open_panel', panel: 'cleanup_lens' });
  }
  if (/\b(open|show|öffne|zeig)\b.*\b(activity\s*log|protokoll|log\s*tab)\b/i.test(low)) actions.push({ type: 'ui_action', uiAction: 'switch_tab', tab: 'log-tab' });
  else if (/\b(open|show|öffne|zeig)\b.*\b(board|projekte|projects)\b/i.test(low)) actions.push({ type: 'ui_action', uiAction: 'switch_tab', tab: 'board-tab' });
  else if (/\b(open|show|öffne|zeig)\b.*\b(about|über\s+antidottie)\b/i.test(low)) actions.push({ type: 'ui_action', uiAction: 'open_panel', panel: 'about' });
  else if (/\b(open|show|öffne|zeig)\b.*\b(help|hilfe|how\s+antidottie\s+works|so\s+funktioniert)\b/i.test(low)) actions.push({ type: 'ui_action', uiAction: 'open_panel', panel: 'help' });

  // 4. Per-task supervision flags (supports 1 or MANY tasks, plus group selectors!)
  const wantsAllRunning = /\b(all\s+running|alle\s+laufenden)\b/i.test(low);
  const wantsAllManaged = /\b(all\s+(?:managed|watched|supervised)|alle\s+(?:verwalteten|überwachten|beobachteten))\b/i.test(low);
  const wantsAllIdle = /\b(all\s+(?:idle|finished|paused)|alle\s+(?:pausierten|fertigen))\b/i.test(low);
  const groupTarget = wantsAllRunning ? 'all_running' : (wantsAllManaged ? 'all_managed' : (wantsAllIdle ? 'all_idle' : ''));

  const isRelease = /(?:take|remove|drop|exclude|pull|stop|unwatch|unsupervise|release|untick|uncheck|disable|turn\s+off|nimm|entfern\w*|rausnehm\w*|freigeb\w*|nicht\s+mehr\s+(?:überwach\w*|ueberwach\w*|beobacht\w*|betreu\w*)|weg\s+von|away\s+from).*(?:überwach\w*|ueberwach\w*|beobacht\w*|supervis\w*|monitor\w*|watch\w*|betreu\w*)|(?:überwach\w*|ueberwach\w*|beobacht\w*|supervis\w*|monitor\w*|watch\w*).*(?:stop\w*|beend\w*|entfern\w*|weg\b|abbrechen|freigeb\w*|deaktivier\w*)|\b(?:unwatch|unsupervise|release\s+task)\b/i.test(low);
  const specificFlags = {};
  const hasDisableWord = /\b(disable|turn\s+off|switch\s+off|uncheck|untick|stop|remove|off|deaktivier\w*|abschalt\w*|ausschalt\w*|aus\b|entfern\w*|nicht\s+mehr)\b/i.test(low);
  const flagVal = !hasDisableWord;

  if (/\b(auto[- ]?compact|autocompact)\b/i.test(low)) specificFlags.autoCompact = flagVal;
  if (/\b(keep\s+running|keep\s+alive|am\s+laufen\s+halten)\b/i.test(low)) specificFlags.keepAlive = flagVal;
  if (/\b(ask\s+on\s+stop|bei\s+stopp\s+nachfragen|nachfragen)\b/i.test(low)) specificFlags.askOnStop = flagVal;
  if (/\b(spawn\s+advisor|berater-?task)\b/i.test(low) && !/(auto[- ]?archive|automatisch\w*\s+archiv)/i.test(low)) specificFlags.spawnAdvisor = flagVal;

  const isGeneralSupervise = !isRelease && !Object.keys(specificFlags).length
    && /(\bwatch\b|supervis\w*|monitor\w*|überwach\w*|ueberwach\w*|beobacht\w*)/i.test(low)
    && !Object.keys(settingsPatch).length
    && !/\b(which|what|who|welche|wer|status|list|show\s+me)\b/i.test(low);

  if (isRelease || Object.keys(specificFlags).length || isGeneralSupervise) {
    const matchedTasks = groupTarget
      ? resolveTargetTaskIds(groupTarget, tasks, activeTaskId)
      : findMatchingTasksByText(raw, tasks, activeTaskId, { preferManaged: isRelease }).map((t) => t.id);

    if (matchedTasks.length) {
      if (isRelease && !Object.keys(specificFlags).length) {
        actions.push({
          type: 'set_task_flags',
          taskIds: matchedTasks,
          target: groupTarget,
          release: true,
          flags: { watch: false, keepAlive: false, autoCompact: false, askOnStop: false, spawnAdvisor: false, compactUnit: '', compactValue: null, instructions: '' },
        });
      } else if (Object.keys(specificFlags).length) {
        if (flagVal && !('watch' in specificFlags)) specificFlags.watch = true;
        actions.push({ type: 'set_task_flags', taskIds: matchedTasks, target: groupTarget, flags: specificFlags });
      } else {
        actions.push({
          type: 'set_task_flags',
          taskIds: matchedTasks,
          target: groupTarget,
          supervise: true,
          flags: { watch: true, keepAlive: true, autoCompact: true, askOnStop: true },
        });
      }
    } else if (!actions.length) {
      cannotDo = isEn
        ? 'I could not match a specific task name in your Antigravity task list. Check the exact title in "My Antigravity Tasks" or use a broader target like "all running tasks".'
        : 'Ich konnte keinen passenden Task-Namen in deiner Antigravity-Liste finden. Prüfe den genauen Titel in „Meine Antigravity-Tasks“ oder nutze z. B. „alle laufenden Tasks“.';
      actions.push({ type: 'ui_action', uiAction: 'filter_tasks', filter: isRelease ? 'managed' : 'all', query: extractSearchTokens(raw).slice(0, 2).join(' ') });
    }
  }

  // 5. Confirm-first actions (archive / delete / compact / advisor)
  if (/\b(archive|archivieren|archivier)\b/i.test(low) && !/(auto[- ]?archive|automatisch\w*\s+archiv)/i.test(low)) {
    const ids = findMatchingTasksByText(raw, tasks, activeTaskId, { preferManaged: false }).map((t) => t.id);
    if (ids.length) {
      confirmActions.push({
        type: 'confirm_action',
        confirmAction: 'archive_tasks',
        taskIds: ids,
        label: isEn ? `📦 Archive ${ids.length} task(s)` : `📦 ${ids.length} Task(s) archivieren`,
      });
    }
  } else if (/\b(delete|löschen|lösche)\b/i.test(low)) {
    const ids = findMatchingTasksByText(raw, tasks, activeTaskId, { preferManaged: false }).map((t) => t.id);
    if (ids.length) {
      confirmActions.push({
        type: 'confirm_action',
        confirmAction: 'delete_tasks',
        taskIds: ids,
        label: isEn ? `🗑 Delete ${ids.length} task(s)` : `🗑 ${ids.length} Task(s) löschen`,
      });
    }
  } else if (/\b(compact\s+now|smart\s+compact|jetzt\s+komprimieren|komprimier\w*)\b/i.test(low) && !/\b(how|wie|explain|erklär|auto[- ]?compact)\b/i.test(low)) {
    const matched = findMatchingTasksByText(raw, tasks, activeTaskId, { preferManaged: true });
    const target = matched[0] || findHighestContextTask(tasks, activeTaskId);
    if (target) {
      confirmActions.push({
        type: 'confirm_action',
        confirmAction: 'compact_task',
        taskIds: [target.id],
        label: isEn ? `🗜 Compact "${clip(target.title, 36)}"` : `🗜 „${clip(target.title, 36)}“ komprimieren`,
      });
    }
  } else if (!actions.length && !confirmActions.length
    && !/\b(?:start\s+(?:a\s+)?new|create\s+(?:a\s+)?new|new\s+antigravity\s+task|neuen\s+task)\b/i.test(low)
    && (/^(?:let\s+(?:the\s+)?|tell\s+(?:the\s+)?|ask\s+(?:the\s+)?|send\s+(?:a\s+message\s+)?to\s+(?:the\s+)?|instruct\s+(?:the\s+)?|have\s+(?:the\s+)?|sag\s+(?:dem\s+)?|schick\w*\s+(?:an\s+)?|lass\s+(?:den\s+)?|beauftrag\w*\s+(?:den\s+)?)/i.test(raw) || /\b(?:task|chat)\b/i.test(raw.slice(0, 140)))) {
    const matched = findMatchingTasksByText(raw.slice(0, 140), tasks, activeTaskId, { preferManaged: false });
    if (matched.length) {
      confirmActions.push({
        type: 'confirm_action',
        confirmAction: 'send_message',
        taskIds: [matched[0].id],
        message: raw,
        label: isEn ? `✉ Send message to "${clip(matched[0].title, 36)}"` : `✉ Nachricht an „${clip(matched[0].title, 36)}“ senden`,
      });
    }
  }

  // 6. Board task quick-add
  }
  if (!actions.length && !confirmActions.length && /^(?:todo|task|add|aufgabe|board|remind|erinner(?:ung)?)\s*:/i.test(raw)) {
    const title = clip(raw.replace(/^(?:todo|task|add|aufgabe|board|remind|erinner(?:ung)?)\s*:\s*/i, ''), 120);
    if (title) {
      actions.push({
        type: 'add_board_task',
        title,
        priority: /\b(urgent|dringend|kritisch)\b/i.test(low) ? 'urgent' : (/\b(high|hoch|wichtig)\b/i.test(low) ? 'high' : 'medium'),
        project: boardProjects[0]?.name || 'Standard',
      });
    }
  }

  // 7. Pure questions / status inquiries / fallback handoff
  if (!actions.length && !confirmActions.length) {
    if (/\b(which|what|list|welche|status|overview|übersicht)\b.*\b(watch|supervis|managed|running|überwach|verwaltet|laufend|task)/i.test(low)) {
      const managed = tasks.filter((t) => t.managed);
      const running = tasks.filter((t) => t.runState === 'running');
      summary = isEn
        ? `Currently ${running.length} running and ${managed.length} managed task(s): ${managed.slice(0, 8).map((t) => clip(t.title, 32)).join(', ') || 'none'}.`
        : `Aktuell ${running.length} laufende und ${managed.length} überwachte Task(s): ${managed.slice(0, 8).map((t) => clip(t.title, 32)).join(', ') || 'keine'}.`;
    } else if (isPureInfoQuestion || (/\?$/.test(raw) && raw.length <= 140 && /\b(antidottie|compact\w*|komprimier\w*|watch|supervis|advisor|berater|fallback|port|undo|help|hilfe|feature|option|kannst|can\s+you)\b/i.test(low))) {
      if (/\b(compact\w*|komprimier\w*|rollover)\b/i.test(low)) {
        summary = isEn
          ? 'AntiDottie uses Multi-Stage Gemini Smart Compaction: isolated temporary Gemini Pro tasks Draft → Review → Refine a verified handoff from transcript_full.jsonl, start a clean [Part N+1] chat with all settings intact, and archive old & temp chats automatically.'
          : 'AntiDottie nutzt mehrstufige Gemini Smart Compaction: isolierte temporäre Gemini-Pro-Tasks erstellen (Draft → Review → Refine) eine geprüfte Übergabe aus transcript_full.jsonl, starten einen frischen [Part N+1]-Chat mit allen Einstellungen und archivieren alte & Temp-Chats automatisch.';
      } else {
        summary = isEn
          ? 'You can ask me in plain language to watch/unwatch one or multiple tasks, toggle any supervision flag or global setting (e.g. Observe Only, Auto-Archive Advisors, Don\'t post if I already replied), filter the task list, open Port/Cloud or Prompt Optimizer, or ask how AntiDottie features work.'
          : 'Du kannst mich direkt anweisen, einen oder mehrere Tasks zu überwachen/freizugeben, beliebige Haken oder globale Einstellungen umzuschalten (z. B. Nur beobachten, Berater auto-archivieren, Nicht posten wenn ich geantwortet habe), die Liste zu filtern, Port/Cloud oder den Prompt-Optimierer zu öffnen – oder Fragen zu AntiDottie stellen.';
      }
    } else if (/\b(open|öffne|start|starte)\b.*\b(swarm)\b/i.test(low)) {
      const filePrompt = files.length ? `${raw}\n\n${files.map((f) => `--- ${f.name} ---\n${f.content}`).join('\n\n')}` : '';
      actions.push({ type: 'ui_action', uiAction: 'open_swarm_tab', goal: filePrompt });
      summary = isEn ? 'Opened Agent Swarm tab.' : 'Agent-Swarm-Tab geöffnet.';
    } else if (/\b(open|öffne|start|starte|create|erstell)\b.*\b(new\s+task|task|optimized\s+prompt|neuen\s+task|prompt-?optimier)\b/i.test(low) || files.length) {
      const filePrompt = files.length
        ? `${raw}\n\n${files.map((f) => `--- ${f.name} (${f.path}) ---\n${f.content}`).join('\n\n')}`
        : '';
      const wf = files[0]?.dir || '';
      actions.push({ type: 'ui_action', uiAction: 'open_opt_task', prompt: filePrompt, workFolder: wf, swarmMode: /\bswarm\b/i.test(low) });
      summary = files.length
        ? (isEn ? `Read ${files.length} file(s) (read-only) and pre-filled "Start New Task with Optimized Prompt".` : `${files.length} Datei(en) schreibgeschützt eingelesen und in „Neuen Task mit optimiertem Prompt starten“ eingefügt.`)
        : (isEn ? 'Opened "Start New Task with Optimized Prompt".' : '„Neuen Task mit optimiertem Prompt starten“ geöffnet.');
    } else {
      cannotDo = isEn
        ? 'I could not map that to an AntiDottie setting or action. This bar strictly configures AntiDottie (tasks, settings, AI providers/ports/API keys, update check, filters, board) and never accesses your computer files. Try e.g. "stop watching PBXA64-N", "set Agnes AI key to ...", "check for updates", or "switch to observe only".'
        : 'Das konnte ich keiner AntiDottie-Einstellung oder -Aktion zuordnen. Diese Leiste konfiguriert ausschließlich AntiDottie (Tasks, Einstellungen, KI-Provider/Ports/API-Keys, Update-Prüfung, Filter, Board) und greift nie auf deinen Computer zu. Beispiel: „PBXA64-N aus Überwachung nehmen“, „Agnes AI Key ... eintragen“, „nach Updates suchen“ oder „auf Nur beobachten schalten“.';
    }
  }

  return { by: 'heuristic', summary, cannotDo, actions, confirmActions };
}

export async function planAntiDottieCommand({
  text = '',
  lang = 'de',
  workspaces = [],
  activeTaskId = '',
  agState = null,
  boardProjects = [],
  llmConfig = null,
  attachedFiles = [],
  modelStatus = null,
  useAi = true,
} = {}) {
  const raw = String(text || '').trim();
  const tasks = Array.isArray(agState?.tasks) ? agState.tasks.filter((t) => t && t.status !== 'missing') : [];
  if (!raw) {
    return planAntiDottieCommandDeterministic({ text: raw, lang, workspaces, activeTaskId, agState, boardProjects, llmConfig, attachedFiles });
  }

  // If AI is available (local Port 8080 or active Multi-Fallback chain), let the AI understand the full request + AntiDottie self-knowledge
  if (useAi && modelStatus?.enabled) {
    try {
      const compactState = {
        lang,
        agAvailable: Boolean(agState?.available),
        activeTaskId: activeTaskId || '',
        llmConfig: llmConfig ? {
          host: llmConfig.host,
          port: llmConfig.port,
          fallbacks: (llmConfig.fallbacks || []).map((f) => ({
            id: f.id,
            preset: f.preset || 'custom',
            name: f.name,
            enabled: Boolean(f.enabled),
            baseUrl: f.baseUrl,
            model: f.model || '',
            hasApiKey: Boolean(f.hasApiKey),
            cachedModels: (f.cachedModels || []).slice(0, 12),
          })),
        } : null,
        settings: agState?.settings ? {
          enabled: Boolean(agState.settings.enabled),
          mode: agState.settings.mode,
          autoWatchRunning: Boolean(agState.settings.autoWatchRunning),
          deferIfUserReplied: agState.settings.deferIfUserReplied !== false,
          protectWorkingTasks: agState.settings.protectWorkingTasks !== false,
          autoArchiveAdvisors: Boolean(agState.settings.autoArchiveAdvisors),
          commCheckEnabled: Boolean(agState.settings.commCheckEnabled),
          compactUnit: agState.settings.compactUnit,
          compactValue: agState.settings.compactValue,
          contextLimitMode: agState.settings.contextLimitMode,
          compactorEngine: agState.settings.compactorEngine,
          compactorModel: agState.settings.compactorModel,
          advisorModel: agState.settings.advisorModel,
        } : {},
        tasks: tasks.slice(0, 45).map((t) => ({
          id: t.id,
          title: clip(t.title, 72),
          runState: t.runState,
          managed: Boolean(t.managed),
          watch: Boolean(t.watch),
          keepAlive: Boolean(t.keepAlive),
          autoCompact: Boolean(t.autoCompact),
          askOnStop: Boolean(t.askOnStop),
          spawnAdvisor: Boolean(t.spawnAdvisor),
          needsAttention: Boolean(t.needsAttention || t.status === 'asks'),
          contextPct: Number(t.context?.pct || 0),
          pinned: Boolean(t.pinned),
        })),
        boardProjects: (boardProjects || []).slice(0, 8).map((p) => p.name),
        attachedFiles: (Array.isArray(attachedFiles) ? attachedFiles : []).map((f) => ({
          path: f.path,
          dir: f.dir || '',
          name: f.name,
          content: String(f.content || '').slice(0, 8000),
        })),
      };

      const sys = [
        'You are the built-in AntiDottie Configuration & Control Assistant.',
        'Your job is to inspect, explain, and change AntiDottie\'s own configuration and UI state (task supervision flags, global settings, local Port & Multi-Fallback AI Provider setup including K2/Agnes AI/GLM/MiniMax/DeepSeek/custom URLs/API keys/models, update checks, internal Kanban board, UI tabs/filters/panels), AND you can read user-referenced files supplied in State.attachedFiles (read-only) to import provider configuration or prefill "Start New Task with Optimized Prompt" / "Agent Swarm".',
        'You MUST NEVER modify or delete files on the user\'s computer or run OS/shell commands.',
        '',
        '=== ANTIDOTTIE HANDBOOK ===',
        ANTIDOTTIE_SELF_KNOWLEDGE,
        '',
        '=== STRICT JSON OUTPUT SCHEMA ===',
        '{',
        '  "summary": "Concise 1-3 sentence confirmation of changes OR direct answer to the user\'s question, in the user\'s language. NEVER repeat raw API keys.",',
        '  "cannotDo": "Empty string if fully handled; otherwise honest explanation of what cannot be done (e.g. computer/file access, clicking OS popups) + best alternative.",',
        '  "actions": [',
        '    // Allowed AntiDottie-only actions (include 0..N as needed):',
        '    {"type":"set_task_flags","taskIds":["exact-id-from-state"],"target":"all_running|all_managed|all_idle|all_attention|active","release":false,"supervise":false,"flags":{"watch":true,"keepAlive":true,"autoCompact":true,"askOnStop":false,"spawnAdvisor":false}},',
        '    {"type":"update_settings","settings":{"enabled":true,"mode":"observe|steer","autoWatchRunning":false,"deferIfUserReplied":true,"protectWorkingTasks":true,"autoArchiveAdvisors":false,"commCheckEnabled":false,"contextLimitMode":"compaction|native","compactUnit":"percent|tokens","compactValue":70}},',
        '    {"type":"update_llm_config","host":"127.0.0.1","port":8080,"providerOps":[{"op":"upsert|remove|move","id":"k2|agnes-ai|glm|minimax|deepseek|custom-id","preset":"k2|agnes-ai|glm|minimax|deepseek|custom|local","name":"Provider Name","enabled":true,"baseUrl":"https://.../v1","apiKey":"...","clearApiKey":false,"model":"","fetchModels":true,"position":"top|bottom|up|down"}]},',
        '    {"type":"fetch_llm_models","providerId":"k2|agnes-ai|glm|minimax|deepseek|custom-id"},',
        '    {"type":"test_llm_connection"},',
        '    {"type":"check_update"},',
        '    {"type":"ack_attention","taskIds":["exact-id"]},',
        '    {"type":"add_board_task","project":"Standard","title":"...","priority":"low|medium|high|urgent"},',
        '    {"type":"create_board_project","name":"..."},',
        '    {"type":"ui_action","uiAction":"switch_tab|filter_tasks|sort_tasks|set_ui_mode|set_lang|open_panel|close_panel|refresh|run_comm_check|run_ai_audit|open_opt_task|open_swarm_tab|focus_attention","tab":"ag-tab|swarm-tab|tasks-tab|board-tab|log-tab","filter":"all|managed|running|attention|finished","query":"","sort":"sidebar|status","mode":"focus|all","lang":"de|en","panel":"llm_config|opt_task|new_task|cleanup_lens|help|about|advanced_settings","prompt":"","workFolder":"","goal":"","swarmMode":false},',
        '    {"type":"confirm_action","confirmAction":"archive_tasks|delete_tasks|compact_task|spawn_advisor|send_message","taskIds":["exact-id"],"message":"","label":"Short button label"}',
        '  ]',
        '}',
        '',
        'RULES:',
        '- Reply with STRICT JSON ONLY (no markdown prose outside JSON).',
        '- If State.attachedFiles contains provider details (URL, Bearer token / API key, model), extract them into update_llm_config (with fetchModels:true if no model specified). If it contains a task brief/spec and the user wants to start a task, emit ui_action open_opt_task (or open_swarm_tab) with prompt + workFolder prefilled.',
        '- If the user asks to modify/delete files on their computer, run scripts/shell commands, or launch external OS apps, set actions:[] and explain honestly in cannotDo that this bar can only read files (read-only) and configure AntiDottie.',
        '- If the user gives provider data (e.g. Agnes AI / K2 / custom URL / API key / model / local port), use update_llm_config (with fetchModels:true when no model was given). NEVER echo raw API keys in summary!',
        '- If the user asks to check for AntiDottie updates, use {"type":"check_update"}.',
        '- Always pick exact task IDs from State.tasks when referencing specific tasks (match fuzzy/partial names or multiple tasks).',
        '- When the user says "Let the <Task> task do X", "Tell <Task> to ...", "Send to <Task>: ...", "Ask <Task> to ...", or "Sag dem <Task>-Task ...", emit confirm_action with confirmAction:"send_message", exact taskIds from State.tasks, and the full, ready-to-send message (including any design/plan the user asked you to provide).',
        '- When stopping supervision ("stop watching / take away from supervision"), use set_task_flags with release:true (never archive/delete unless explicitly requested).',
        '- Respond in the same language the user wrote in (fallback: State.lang).',
      ].join('\n');

      const user = `State:\n${JSON.stringify(compactState)}\n\nUser Command:\n${clip(raw, 1200)}`;
      const out = await chatLocal(modelStatus, [
        { role: 'system', content: sys },
        { role: 'user', content: user },
      ], { maxTokens: 32768, temperature: 0.15, timeoutMs: 120000 });

      const parsed = extractJson(out);
      if (parsed && typeof parsed === 'object' && (typeof parsed.summary === 'string' || Array.isArray(parsed.actions))) {
        const { actions, confirmActions } = sanitizePlannedActions(parsed.actions || [], {
          tasks,
          activeTaskId,
          workspaces,
          boardProjects,
        });
        return {
          by: modelStatus.model_id || 'local',
          summary: String(parsed.summary || '').trim(),
          cannotDo: String(parsed.cannotDo || '').trim(),
          actions,
          confirmActions,
        };
      }
    } catch { /* fall back seamlessly to deterministic Layer 0 */ }
  }

  return planAntiDottieCommandDeterministic({ text: raw, lang, workspaces, activeTaskId, agState, boardProjects, llmConfig, attachedFiles });
}
