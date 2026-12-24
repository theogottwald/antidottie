// Context-Adaptive UI Intent Router & Attention Reply Suggester
// Layer 0: Instant deterministic reflex (0 ms, works 100% offline)
// Layer 1: Fast structured JSON refinement via existing local Port-8080 / Cloud Fallback AI

import { chatLocal, extractJson } from './local_model.mjs';

const VALID_INTENTS = new Set([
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

  if (intent === 'launch_swarm') {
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
    const idleCount = tasks.filter((t) => t.runState === 'idle' && !t.pinned).length;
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

  if (/\b(port\s*8080|cloud\s*fallback|api\s*key|lm\s*studio|ollama|basalt|modell.*konfig|configure.*model)\b/i.test(low)) {
    intent = 'configure_model';
    confidence = 0.92;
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
  } else if (/(\bwatch\b|supervis|keep\s+(all|running|alive)|am\s+laufen|überwach|beobacht|alle\s+laufenden)/i.test(low)) {
    intent = 'monitor';
    confidence = 0.86;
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
    const tasks = Array.isArray(agState?.tasks) ? agState.tasks : [];
    const summaryCtx = {
      agAvailable: Boolean(agState?.available),
      runningCount: tasks.filter((t) => t.runState === 'running').length,
      attentionCount: tasks.filter((t) => t.needsAttention || t.status === 'asks').length,
      idleCount: tasks.filter((t) => t.runState === 'idle').length,
      workspaces: (workspaces || []).slice(0, 4),
      boardProjects: (boardProjects || []).slice(0, 6).map((p) => p.name),
    };
    const sys = [
      'You route a user request inside the AntiDottie sidebar UI to the single best intent and pre-filled parameters.',
      'Reply with STRICT JSON ONLY. Valid intents: triage_blocked, compact_context, start_ag_task, launch_swarm, ask_pm, workspace_analysis, cleanup_sidebar, board_add, monitor, configure_model.',
      'Valid Gemini models: pro, flash, flash_lite. Never use Claude/Anthropic.',
      'Schema: {"intent":"...","confidence":0.0-1.0,"title":"short","mode":"pm|task|quick","allowWrite":false,"model":"flash|pro|flash_lite","swarm":{"maxParallel":3,"maxWaves":2,"mainModel":"pro","workerModel":"flash"},"boardTask":{"project":"","priority":"low|medium|high|urgent"},"whyDe":"<=120 chars","whyEn":"<=120 chars"}',
    ].join('\n');
    const user = `Language: ${lang}\nState: ${JSON.stringify(summaryCtx)}\nUser input: ${clip(raw, 600)}`;
    const out = await chatLocal(modelStatus, [
      { role: 'system', content: sys },
      { role: 'user', content: user },
    ], { maxTokens: 320, temperature: 0.1, timeoutMs: 6000 });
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
    ], { maxTokens: 320, temperature: 0.15, timeoutMs: 5000 });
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
