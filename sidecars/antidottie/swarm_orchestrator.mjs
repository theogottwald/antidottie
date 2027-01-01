// Multi-wave Agent Swarm Orchestrator for AntiDottie.
// 1. Starts a Main Coordinator Task and splits a ToDo Target into parallel Worker Subtasks.
// 2. Monitors workers until all finish, automatically closes/archives completed subtasks so
//    Antigravity stays clean, collects results into the Main Task for verification, and optionally
//    launches follow-up swarm waves until done or maxWaves is reached.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import * as ag from './ag_bridge.mjs';
import { chatLocal, extractJson, probeLocalModel } from './local_model.mjs';

const ALLOWED_MODELS = new Set(['flash_lite', 'flash', 'pro']);
const MAX_SWARMS_KEPT = 30;
const TERMINAL_WORKER_STATES = new Set(['done', 'error', 'stopped']);

let ctx = null;
let swarmState = { version: 1, swarms: [] };
let swarmTicking = false;

const nowIso = () => new Date().toISOString();
const clampInt = (v, lo, hi, d) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.round(n))) : d;
};
const safeModel = (m, def = 'flash') => (ag.isAllowedAgModel(m) ? String(m).trim() : def);
const clip = (s, n) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n - 1) + 'â€¦' : t;
};
const isEn = () => ctx?.activeLang?.() === 'en';
const L = (de, en) => (isEn() ? en : de);

function swarmFile() {
  return path.join(ctx.dataDir, 'swarms.json');
}

function saveSwarms() {
  if (!ctx?.dataDir) return;
  const f = swarmFile();
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const tmp = `${f}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(swarmState, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, f);
}

function loadSwarms() {
  let raw = {};
  try {
    raw = JSON.parse(fs.readFileSync(swarmFile(), 'utf8'));
  } catch { /* fresh */ }
  swarmState = {
    version: 1,
    swarms: Array.isArray(raw?.swarms) ? raw.swarms.slice(0, MAX_SWARMS_KEPT) : [],
  };
}

export function initSwarmOrchestrator(options) {
  ctx = options;
  loadSwarms();
}

function sanitizeSubtasks(rawList, maxParallel, fallbackGoal) {
  const out = [];
  for (const item of Array.isArray(rawList) ? rawList : []) {
    if (!item) continue;
    const title = clip(typeof item === 'string' ? item : (item.title || item.name || ''), 90);
    const scope = clip(typeof item === 'string' ? '' : (item.scope || ''), 120);
    const prompt = String(typeof item === 'string' ? item : (item.prompt || item.task || item.description || title)).trim();
    const deliverable = clip(typeof item === 'string' ? '' : (item.deliverable || ''), 180);
    if (!prompt && !title) continue;
    out.push({
      title: title || clip(prompt, 70),
      scope: scope || title || clip(prompt, 60),
      prompt: prompt || title,
      deliverable,
    });
    if (out.length >= maxParallel) break;
  }
  if (out.length) return out;

  const lines = String(fallbackGoal || '')
    .split(/\r?\n/)
    .map((l) => l.replace(/^\s*(?:[-*]|\d+[.)])\s*/, '').trim())
    .filter((l) => l.length >= 6);
  if (lines.length >= 2) {
    return lines.slice(0, maxParallel).map((line, i) => ({
      title: clip(line, 72) || `Subtask ${i + 1}`,
      scope: `Workstream ${i + 1}`,
      prompt: line,
      deliverable: L('Konkretes Ergebnis inkl. Verifikation.', 'Concrete output with verification.'),
    }));
  }
  const single = String(fallbackGoal || '').trim();
  const baseTitle = clip(single, 55);
  if (maxParallel === 1) {
    return [{
      title: baseTitle || 'Execute ToDo Target',
      scope: 'End-to-end execution',
      prompt: single,
      deliverable: L('VollstÃ¤ndiges Ergebnis und Nachweis.', 'Complete result and verification.'),
    }];
  }
  return [
    {
      title: L(`Analyse & Umsetzung: ${baseTitle}`, `Analysis & Implementation: ${baseTitle}`),
      scope: L('Kernimplementierung', 'Core analysis & implementation'),
      prompt: `${single}\n\nFocus on core analysis and implementation of all requested deliverables.`,
      deliverable: L('Umgesetzte Ã„nderungen / Kernbefunde.', 'Implemented deliverables / core findings.'),
    },
    {
      title: L(`PrÃ¼fung & Tests: ${baseTitle}`, `Verification & Edge-Case Audit: ${baseTitle}`),
      scope: L('Tests, QualitÃ¤t & RandfÃ¤lle', 'Tests, verification & edge cases'),
      prompt: `${single}\n\nFocus on verifying edge cases, running checks/tests, and listing any gaps without duplicating core edits.`,
      deliverable: L('Test- und PrÃ¼fprotokoll inkl. offener LÃ¼cken.', 'Verification & test report including open gaps.'),
    },
  ];
}

export async function planWaveSubtasks(goal, { maxParallel = 4, instructions = '', workspacePath = '', wave = 1 } = {}) {
  const cap = clampInt(maxParallel, 1, 8, 4);
  const ep = ctx?.getModelEndpoint?.();
  if (ep?.host && ep?.port) {
    try {
      const model = await probeLocalModel(ep.host, ep.port, 2500, ep.cloudFallback || null, { localEnabled: ep.localEnabled !== false });
      if (model?.enabled) {
        const sys = 'You decompose a software/engineering ToDo target into disjoint parallel subtasks for autonomous AI agents. Reply ONLY with JSON.';
        const user = [
          `Wave: ${wave}`,
          `ToDo Target: ${goal}`,
          workspacePath ? `Workspace: ${workspacePath}` : '',
          instructions ? `Extra instructions: ${instructions}` : '',
          `Split into 2 to ${cap} disjoint parallel subtasks with NO overlapping file writes.`,
          'Return strictly: {"summary":"short overview","subtasks":[{"title":"short title","scope":"files or module owned","prompt":"self-contained actionable instructions","deliverable":"expected verified output"}]}',
        ].filter(Boolean).join('\n');
        const raw = await chatLocal(model, [{ role: 'system', content: sys }, { role: 'user', content: user }], { maxTokens: 32768 });
        const parsed = extractJson(raw);
        if (parsed && Array.isArray(parsed.subtasks) && parsed.subtasks.length) {
          return {
            summary: clip(parsed.summary || '', 260),
            subtasks: sanitizeSubtasks(parsed.subtasks, cap, goal),
            plannedBy: model.model_id || 'local',
          };
        }
      }
    } catch { /* fall back to deterministic splitter */ }
  }
  return {
    summary: clip(goal, 220),
    subtasks: sanitizeSubtasks([], cap, goal),
    plannedBy: 'deterministic',
  };
}

function buildMainTaskPrompt(swarm, waveSubtasks) {
  const list = waveSubtasks
    .map((s, i) => `${i + 1}. **${s.title}** (Scope: ${s.scope || '-'})\n   Deliverable: ${s.deliverable || '-'}`)
    .join('\n');
  if (isEn()) {
    return [
      `You are the **Main Coordinator Task** for AntiDottie Agent Swarm \`${swarm.id}\` (${swarm.title}).`,
      '',
      '## Master ToDo Target',
      swarm.goal,
      swarm.workspacePath ? `\nWorkspace: ${swarm.workspacePath}` : '',
      swarm.instructions ? `\nAdditional instructions:\n${swarm.instructions}` : '',
      '',
      `## Wave 1 Parallel Subtasks (Already Launched by AntiDottie: ${waveSubtasks.length} agents)`,
      list,
      '',
      '## Coordinator Rules',
      '1. AntiDottie has ALREADY started these parallel worker agents and will automatically track them, archive finished subtask chats, and send you a Wave Report with all collected results + transcript paths.',
      '2. Do NOT spawn your own subagents or duplicate workers right now â€” establish crisp acceptance criteria for the ToDo Target and wait for AntiDottie\'s Wave 1 Report.',
      '3. When you receive each Wave Report, verify the outputs against the ToDo Target (and run quick checks if needed) and finish your reply with the exact `ad-swarm-decision` block requested in the report.',
    ].filter(Boolean).join('\n');
  }
  return [
    `Du bist der **Haupt-Koordinator-Task** fÃ¼r den AntiDottie Agent Swarm \`${swarm.id}\` (${swarm.title}).`,
    '',
    '## Master ToDo-Ziel (ToDo Target)',
    swarm.goal,
    swarm.workspacePath ? `\nWorkspace: ${swarm.workspacePath}` : '',
    swarm.instructions ? `\nZusÃ¤tzliche Anweisungen:\n${swarm.instructions}` : '',
    '',
    `## Welle 1 Parallele Teilaufgaben (von AntiDottie bereits gestartet: ${waveSubtasks.length} Agenten)`,
    list,
    '',
    '## Koordinator-Regeln',
    '1. AntiDottie hat diese parallelen Worker-Agenten BEREITS gestartet, Ã¼berwacht sie automatisch, schlieÃŸt/archiviert erledigte Subtask-Chats sauber und liefert dir den gesammelten Wellen-Bericht inklusive Transkript-Pfaden.',
    '2. Starte jetzt KEINE eigenen Subagenten oder doppelte Worker â€” definiere kurz die Abnahmekriterien fÃ¼r das ToDo-Ziel und warte auf den Welle-1-Bericht von AntiDottie.',
    '3. Sobald der Wellen-Bericht eintrifft, prÃ¼fe die Ergebnisse kritisch gegen das ToDo-Ziel und beende deine Antwort mit dem im Bericht angeforderten `ad-swarm-decision`-Block.',
  ].filter(Boolean).join('\n');
}

function buildWorkerPrompt(swarm, waveNum, subtask, idx, total) {
  const tpMain = ag.transcriptPath(swarm.mainTaskId);
  if (isEn()) {
    return [
      `You are **Parallel Worker ${idx + 1}/${total}** (Wave ${waveNum}) of AntiDottie Agent Swarm \`${swarm.id}\`.`,
      `Main Coordinator Task: ${swarm.mainTaskId} (transcript: ${tpMain})`,
      '',
      `## Overall ToDo Target`,
      swarm.goal,
      swarm.workspacePath ? `\nWorkspace: ${swarm.workspacePath}` : '',
      swarm.instructions ? `\nShared instructions:\n${swarm.instructions}` : '',
      '',
      `## YOUR Assigned Subtask: ${subtask.title}`,
      subtask.scope ? `Scope / Ownership: ${subtask.scope}` : '',
      subtask.prompt,
      subtask.deliverable ? `\nExpected deliverable: ${subtask.deliverable}` : '',
      '',
      '## Completion Rules',
      '- Work strictly within your assigned scope to avoid conflicts with sibling parallel agents.',
      '- Do NOT leave any running background tasks or timers open when finished.',
      '- Finish with a clear, factual Final Summary listing files touched, checks run, exact results, and any remaining gaps.',
    ].filter(Boolean).join('\n');
  }
  return [
    `Du bist **Paralleler Worker ${idx + 1}/${total}** (Welle ${waveNum}) im AntiDottie Agent Swarm \`${swarm.id}\`.`,
    `Haupt-Koordinator-Task: ${swarm.mainTaskId} (Transkript: ${tpMain})`,
    '',
    '## Gesamtes ToDo-Ziel',
    swarm.goal,
    swarm.workspacePath ? `\nWorkspace: ${swarm.workspacePath}` : '',
    swarm.instructions ? `\nGemeinsame Vorgaben:\n${swarm.instructions}` : '',
    '',
    `## DEINE Teilaufgabe: ${subtask.title}`,
    subtask.scope ? `ZustÃ¤ndigkeit / Bereich: ${subtask.scope}` : '',
    subtask.prompt,
    subtask.deliverable ? `\nErwartetes Ergebnis: ${subtask.deliverable}` : '',
    '',
    '## Abschlussregeln',
    '- Arbeite strikt in deinem Bereich, um Konflikte mit parallelen Geschwister-Agenten zu vermeiden.',
    '- Hinterlasse am Ende KEINE offenen Hintergrund-Tasks oder Timer.',
    '- Beende mit einer klaren, faktischen Abschluss-Zusammenfassung (geÃ¤nderte Dateien, ausgefÃ¼hrte Checks, exakte Ergebnisse, eventuelle RestlÃ¼cken).',
  ].filter(Boolean).join('\n');
}

function buildWaveReportMessage(swarm, waveRec) {
  const lines = waveRec.workers.map((w, i) => {
    const tp = ag.transcriptPath(w.id);
    const ex = w.lastExcerpt ? clip(w.lastExcerpt, 900) : '(no summary text recorded)';
    const archTag = w.archived ? (isEn() ? 'archived/closed' : 'archiviert/geschlossen') : (isEn() ? 'open' : 'offen');
    return [
      `### Worker ${i + 1}: ${w.title} (\`${w.id}\`)`,
      `- Status: \`${w.status}\` Â· Chat: ${archTag} Â· Transcript: \`${tp}\``,
      `- Scope: ${w.scope || '-'}`,
      `- Result summary: ${ex}`,
    ].join('\n');
  }).join('\n\n');

  const canMore = waveRec.wave < swarm.maxWaves;
  if (isEn()) {
    return [
      `## AntiDottie Swarm â€” Wave ${waveRec.wave}/${swarm.maxWaves} Results Collected`,
      `All ${waveRec.workers.length} parallel subtask(s) in Wave ${waveRec.wave} have finished${swarm.autoArchiveWorkers ? ' and were closed/archived from active chats' : ''}.`,
      '',
      lines,
      '',
      '## Next Action Required from You (Main Coordinator)',
      '1. Inspect/verify the worker outputs (and read any worker transcript or workspace files if needed) against the Master ToDo Target.',
      canMore
        ? `2. Decide whether the ToDo Target is 100% DONE or if AntiDottie should automatically spawn Wave ${waveRec.wave + 1} (up to ${swarm.maxParallel} parallel agents) to finish remaining items or fix issues.`
        : '2. Maximum configured waves reached â€” summarize the final verified state cleanly.',
      '3. End your reply with this exact fenced block:',
      '```ad-swarm-decision',
      '{"done": true, "summary": "concise final status", "next_wave": []}',
      '```',
      canMore
        ? 'If another wave IS needed, set `"done": false` and provide `"next_wave": [{"title": "...", "scope": "...", "prompt": "...", "deliverable": "..."}]`.'
        : '',
    ].filter(Boolean).join('\n');
  }
  return [
    `## AntiDottie Swarm â€” Ergebnisse aus Welle ${waveRec.wave}/${swarm.maxWaves} eingesammelt`,
    `Alle ${waveRec.workers.length} parallelen Teilaufgaben aus Welle ${waveRec.wave} sind beendet${swarm.autoArchiveWorkers ? ' und wurden zur Entlastung der Task-Liste geschlossen/archiviert' : ''}.`,
    '',
    lines,
    '',
    '## NÃ¤chster Schritt fÃ¼r dich (Haupt-Koordinator)',
    '1. PrÃ¼fe/verifiziere die Ergebnisse gegen das Master-ToDo-Ziel (lies bei Bedarf die Transkripte oder prÃ¼fe die Dateien im Workspace direkt).',
    canMore
      ? `2. Entscheide, ob das ToDo-Ziel zu 100 % ERLEDIGT ist oder ob AntiDottie automatisch Welle ${waveRec.wave + 1} (bis zu ${swarm.maxParallel} parallele Agenten) fÃ¼r offene Punkte / Korrekturen starten soll.`
      : '2. Maximale Wellenanzahl erreicht â€” fasse den endgÃ¼ltigen verifizierten Stand sauber zusammen.',
    '3. Beende deine Antwort mit exakt diesem Codeblock:',
    '```ad-swarm-decision',
    '{"done": true, "summary": "kurzer Endstatus", "next_wave": []}',
    '```',
    canMore
      ? 'Falls eine weitere Welle nÃ¶tig ist, setze `"done": false` und fÃ¼lle `"next_wave": [{"title": "...", "scope": "...", "prompt": "...", "deliverable": "..."}]`.'
      : '',
  ].filter(Boolean).join('\n');
}

export function parseMainDecision(text, maxParallel = 4) {
  const s = String(text || '');
  const fenceRe = /```(?:ad-swarm-decision|json)?\s*([\s\S]*?)```/gi;
  const candidates = [];
  let m;
  while ((m = fenceRe.exec(s)) !== null) candidates.push(m[1]);
  for (const raw of [...candidates].reverse()) {
    try {
      const obj = JSON.parse(raw.trim());
      if (obj && typeof obj.done === 'boolean') {
        const nextWave = Array.isArray(obj.next_wave) && obj.next_wave.length
          ? sanitizeSubtasks(obj.next_wave, clampInt(maxParallel, 1, 8, 4), '')
          : [];
        return {
          explicit: true,
          done: obj.done || !nextWave.length,
          summary: clip(obj.summary || '', 500),
          next_wave: obj.done ? [] : nextWave,
        };
      }
    } catch { /* try next fence */ }
  }
  const fallback = extractJson(s);
  if (fallback && typeof fallback.done === 'boolean') {
    const nextWave = Array.isArray(fallback.next_wave) && fallback.next_wave.length
      ? sanitizeSubtasks(fallback.next_wave, clampInt(maxParallel, 1, 8, 4), '')
      : [];
    return {
      explicit: true,
      done: fallback.done || !nextWave.length,
      summary: clip(fallback.summary || '', 500),
      next_wave: fallback.done ? [] : nextWave,
    };
  }
  return null;
}

async function decideFromProse(swarm, lastText) {
  const ep = ctx?.getModelEndpoint?.();
  if (ep?.host && ep?.port) {
    try {
      const model = await probeLocalModel(ep.host, ep.port, 2500, ep.cloudFallback || null, { localEnabled: ep.localEnabled !== false });
      if (model?.enabled) {
        const user = [
          `Main coordinator reply after Swarm Wave ${swarm.wave}:`,
          clip(lastText, 2400),
          `Extract whether another worker wave (up to ${swarm.maxParallel} subtasks) is explicitly needed or if work is complete.`,
          'Return JSON ONLY: {"done":true,"summary":"...","next_wave":[]}',
        ].join('\n\n');
        const raw = await chatLocal(model, [
          { role: 'system', content: 'Output JSON only: {"done":boolean,"summary":string,"next_wave":[{"title","scope","prompt","deliverable"}]}' },
          { role: 'user', content: user },
        ], { maxTokens: 32768 });
        const d = parseMainDecision(raw, swarm.maxParallel);
        if (d) return d;
      }
    } catch { /* ignore */ }
  }
  return { explicit: false, done: true, summary: clip(lastText, 400), next_wave: [] };
}

async function launchWave(swarm, subtasks, reason = '') {
  const waveNum = (swarm.waves?.length || 0) + 1;
  const cleanList = sanitizeSubtasks(subtasks, swarm.maxParallel, swarm.goal);
  const workers = [];
  for (let i = 0; i < cleanList.length; i += 1) {
    const sub = cleanList[i];
    const wTitle = clip(`[Swarm W${waveNum}.${i + 1}] ${sub.title}`, 110);
    const wPrompt = buildWorkerPrompt(swarm, waveNum, sub, i, cleanList.length);
    const conv = await ag.createConversation({
      title: wTitle,
      prompt: wPrompt,
      model: swarm.workerModel,
      tags: ['ad-managed', 'ad-swarm-worker', swarm.id, `wave-${waveNum}`],
    });
    ctx?.registerTask?.(conv.id, { watch: true, keepAlive: false, autoCompact: false, askOnStop: false, spawnAdvisor: false }, conv.title || wTitle);
    workers.push({
      id: conv.id,
      title: conv.title || wTitle,
      scope: sub.scope || '',
      deliverable: sub.deliverable || '',
      status: 'running',
      startedAt: nowIso(),
      finishedAt: null,
      archived: false,
      lastExcerpt: '',
    });
  }
  swarm.wave = waveNum;
  swarm.status = 'running_wave';
  swarm.pendingNextWave = [];
  swarm.updatedAt = nowIso();
  swarm.waves.push({
    wave: waveNum,
    reason: clip(reason || '', 260),
    startedAt: nowIso(),
    finishedAt: null,
    archivedCount: 0,
    reviewDecision: '',
    reviewReason: '',
    workers,
  });
  ctx?.addEvent?.('started', swarm.mainTaskId, swarm.title, L(
    `Swarm ${swarm.id}: Welle ${waveNum} mit ${workers.length} parallelen Subtasks gestartet.`,
    `Swarm ${swarm.id}: Started Wave ${waveNum} with ${workers.length} parallel subtasks.`
  ));
  saveSwarms();
}

export async function archiveWaveWorkers(swarm, waveRec) {
  let closedNow = 0;
  for (const w of waveRec?.workers || []) {
    if (!w.id || w.archived) continue;
    try {
      await ag.archiveConversation(w.id);
      w.archived = true;
      closedNow += 1;
    } catch { /* non-fatal: keep trying on manual trigger if transient */ }
    try {
      ctx?.releaseTask?.(w.id);
    } catch { /* ignore */ }
  }
  waveRec.archivedCount = (waveRec.workers || []).filter((w) => w.archived).length;
  if (closedNow > 0) {
    ctx?.addEvent?.('finished', swarm.mainTaskId, swarm.title, L(
      `Swarm ${swarm.id} Welle ${waveRec.wave}: ${closedNow} fertige Subtask-Chats archiviert/geschlossen.`,
      `Swarm ${swarm.id} Wave ${waveRec.wave}: Archived/closed ${closedNow} finished subtask chats.`
    ));
  }
  return closedNow;
}

export async function startSwarm({
  title = '',
  goal = '',
  workspacePath = '',
  mainModel = 'pro',
  workerModel = 'flash',
  maxParallel = 4,
  maxWaves = 3,
  autoNextWave = true,
  autoArchiveWorkers = true,
  instructions = '',
  subtasks = null,
} = {}) {
  const cleanGoal = String(goal || '').trim();
  if (!cleanGoal) throw new Error(L('ToDo-Ziel darf nicht leer sein.', 'ToDo Target cannot be empty.'));
  const avail = ag.bridgeAvailability();
  if (!avail.available) throw new Error(avail.reason);

  const swarmId = `sw-${crypto.randomBytes(4).toString('hex')}`;
  const cleanTitle = clip(String(title || '').trim() || cleanGoal, 80);
  const capParallel = clampInt(maxParallel, 1, 8, 4);
  const capWaves = clampInt(maxWaves, 1, 10, 3);
  const mModel = safeModel(mainModel, 'pro');
  const wModel = safeModel(workerModel, 'flash');

  const planned = Array.isArray(subtasks) && subtasks.length
    ? { summary: cleanTitle, subtasks: sanitizeSubtasks(subtasks, capParallel, cleanGoal), plannedBy: 'explicit' }
    : await planWaveSubtasks(cleanGoal, { maxParallel: capParallel, instructions, workspacePath, wave: 1 });

  const swarm = {
    id: swarmId,
    title: cleanTitle,
    goal: cleanGoal,
    workspacePath: String(workspacePath || '').trim(),
    instructions: String(instructions || '').trim(),
    mainModel: mModel,
    workerModel: wModel,
    maxParallel: capParallel,
    maxWaves: capWaves,
    autoNextWave: autoNextWave !== false,
    autoArchiveWorkers: autoArchiveWorkers !== false,
    mainTaskId: '',
    status: 'initializing',
    wave: 0,
    waves: [],
    pendingNextWave: [],
    reviewSentAt: null,
    reviewSentStep: null,
    finalSummary: '',
    error: '',
    createdAt: nowIso(),
    updatedAt: nowIso(),
  };

  const mainConv = await ag.createConversation({
    title: `[Swarm Main] ${cleanTitle}`,
    prompt: buildMainTaskPrompt(swarm, planned.subtasks),
    model: mModel,
    tags: ['ad-managed', 'ad-swarm-main', swarmId],
  });
  swarm.mainTaskId = mainConv.id;
  ctx?.registerTask?.(mainConv.id, { watch: true, keepAlive: false, autoCompact: false, askOnStop: false, spawnAdvisor: false }, mainConv.title || `[Swarm Main] ${cleanTitle}`);

  swarmState.swarms.unshift(swarm);
  if (swarmState.swarms.length > MAX_SWARMS_KEPT) swarmState.swarms.length = MAX_SWARMS_KEPT;

  await launchWave(swarm, planned.subtasks, planned.summary);
  return getSwarmById(swarmId);
}

async function stepRunningWave(swarm) {
  const waveRec = swarm.waves[swarm.waves.length - 1];
  if (!waveRec) return;

  let changed = false;
  for (const w of waveRec.workers) {
    if (TERMINAL_WORKER_STATES.has(w.status)) continue;
    let conv = null;
    try { conv = await ag.getConversation(w.id); } catch { /* transient */ }
    if (!conv) continue;
    const digest = ag.digestTranscript(w.id);
    if (digest.lastText) w.lastExcerpt = digest.lastText;
    const ageStart = w.startedAt ? (Date.now() - Date.parse(w.startedAt)) / 1000 : 999;
    const idleAge = conv.updateTime ? (Date.now() - Date.parse(conv.updateTime)) / 1000 : 999;
    if (conv.runState === 'running' || ageStart < 20) {
      if (w.status !== 'running') { w.status = 'running'; changed = true; }
      continue;
    }
    if (digest.hasActiveBgWork) {
      if (w.status !== 'waiting') { w.status = 'waiting'; changed = true; }
      continue;
    }
    if (conv.runState === 'idle' && idleAge >= 8) {
      w.status = digest.verdict === 'interrupted' && !digest.lastText ? 'error' : 'done';
      w.finishedAt = nowIso();
      changed = true;
    }
  }

  const allDone = waveRec.workers.length > 0 && waveRec.workers.every((w) => TERMINAL_WORKER_STATES.has(w.status));
  if (!allDone) {
    if (changed) { swarm.updatedAt = nowIso(); saveSwarms(); }
    return;
  }

  waveRec.finishedAt = nowIso();
  if (swarm.autoArchiveWorkers !== false) {
    await archiveWaveWorkers(swarm, waveRec);
  }
  const mainCtx = ag.readContextUsage(swarm.mainTaskId);
  swarm.reviewSentStep = mainCtx?.stepIndex ?? null;
  swarm.reviewSentAt = nowIso();
  try {
    await ag.sendAsUser(swarm.mainTaskId, buildWaveReportMessage(swarm, waveRec));
    swarm.status = 'reviewing';
    ctx?.addEvent?.('message', swarm.mainTaskId, swarm.title, L(
      `Swarm ${swarm.id}: Alle ${waveRec.workers.length} Ergebnisse von Welle ${waveRec.wave} an Haupt-Task gesendet.`,
      `Swarm ${swarm.id}: Sent all ${waveRec.workers.length} Wave ${waveRec.wave} results to Main Task.`
    ));
  } catch (err) {
    swarm.status = 'error';
    swarm.error = String(err.message || err).slice(0, 300);
    ctx?.addEvent?.('error', swarm.mainTaskId, swarm.title, swarm.error);
  }
  swarm.updatedAt = nowIso();
  saveSwarms();
}

async function stepReviewing(swarm) {
  const waveRec = swarm.waves[swarm.waves.length - 1];
  let conv = null;
  try { conv = await ag.getConversation(swarm.mainTaskId); } catch { return; }
  if (!conv || conv.runState === 'running') return;

  const digest = ag.digestTranscript(swarm.mainTaskId);
  if (digest.hasActiveBgWork) return;

  const mainCtx = ag.readContextUsage(swarm.mainTaskId);
  const sentMs = Date.parse(swarm.reviewSentAt || 0);
  const updMs = Date.parse(conv.updateTime || 0);
  const steppedPast = mainCtx?.stepIndex !== null && swarm.reviewSentStep !== null && mainCtx.stepIndex > swarm.reviewSentStep;
  const updatedAfterSend = Number.isFinite(updMs) && Number.isFinite(sentMs) && updMs > sentMs + 1000;
  if (!steppedPast && !updatedAfterSend) return;

  const idleAge = conv.updateTime ? (Date.now() - updMs) / 1000 : 999;
  if (idleAge < 5) return;

  const tail = ag.readTranscriptTail(swarm.mainTaskId, 20);
  const lastResp = [...(tail.steps || [])].reverse().find((s) => s.source === 'MODEL' && s.type === 'PLANNER_RESPONSE' && s.content);
  const respText = String(lastResp?.content || digest.lastText || '');
  const decision = parseMainDecision(respText, swarm.maxParallel) || await decideFromProse(swarm, respText);

  if (waveRec) {
    waveRec.reviewDecision = decision.done ? 'done' : 'next_wave';
    waveRec.reviewReason = decision.summary || '';
  }

  if (decision.done || !decision.next_wave.length) {
    swarm.status = 'done';
    swarm.finalSummary = decision.summary || clip(respText, 400);
    swarm.updatedAt = nowIso();
    ctx?.addEvent?.('finished', swarm.mainTaskId, swarm.title, L(
      `Swarm ${swarm.id} fertig nach ${swarm.wave} Welle(n): ${swarm.finalSummary}`,
      `Swarm ${swarm.id} finished after ${swarm.wave} wave(s): ${swarm.finalSummary}`
    ));
    saveSwarms();
    return;
  }

  if (swarm.wave >= swarm.maxWaves) {
    swarm.status = 'done';
    swarm.finalSummary = clip(`${decision.summary} (${L('Max. Wellen erreicht', 'Max waves reached')})`, 400);
    swarm.updatedAt = nowIso();
    saveSwarms();
    return;
  }

  if (swarm.autoNextWave) {
    await launchWave(swarm, decision.next_wave, decision.summary);
  } else {
    swarm.pendingNextWave = decision.next_wave;
    swarm.status = 'awaiting_wave';
    swarm.updatedAt = nowIso();
    saveSwarms();
  }
}

export async function tickSwarms() {
  if (!ctx || swarmTicking) return;
  swarmTicking = true;
  try {
    for (const sw of swarmState.swarms) {
      try {
        if (sw.status === 'running_wave') await stepRunningWave(sw);
        else if (sw.status === 'reviewing') await stepReviewing(sw);
      } catch (err) {
        sw.error = String(err.message || err).slice(0, 240);
        sw.updatedAt = nowIso();
        saveSwarms();
      }
    }
  } finally {
    swarmTicking = false;
  }
}

export async function launchNextWave(swarmId, customSubtasks = null) {
  const sw = swarmState.swarms.find((x) => x.id === swarmId);
  if (!sw) throw new Error(L('Swarm nicht gefunden.', 'Swarm not found.'));
  if (sw.wave >= 10) throw new Error(L('Maximale Wellenanzahl (10) erreicht.', 'Maximum waves (10) reached.'));
  if (!['awaiting_wave', 'done', 'stopped'].includes(sw.status)) {
    throw new Error(L('Swarm fÃ¼hrt bereits eine aktive Welle aus.', 'Swarm is already executing an active wave.'));
  }
  const subs = Array.isArray(customSubtasks) && customSubtasks.length
    ? sanitizeSubtasks(customSubtasks, sw.maxParallel, sw.goal)
    : (sw.pendingNextWave?.length ? sw.pendingNextWave : (await planWaveSubtasks(sw.goal, { maxParallel: sw.maxParallel, instructions: sw.instructions, workspacePath: sw.workspacePath, wave: sw.wave + 1 })).subtasks);
  await launchWave(sw, subs, L('Manuell bzw. Folge-Welle gestartet', 'Follow-up wave launched'));
  return getSwarmById(swarmId);
}

export async function stopSwarm(swarmId, { archiveWorkers = true } = {}) {
  const sw = swarmState.swarms.find((x) => x.id === swarmId);
  if (!sw) throw new Error(L('Swarm nicht gefunden.', 'Swarm not found.'));
  sw.status = 'stopped';
  const latest = sw.waves[sw.waves.length - 1];
  if (latest) {
    for (const w of latest.workers) {
      if (!TERMINAL_WORKER_STATES.has(w.status)) {
        try {
          await ag.sendAsUser(w.id, 'STOPP: Swarm stopped by user. Cancel active timers/tasks via manage_task and finish immediately.');
        } catch { /* non-fatal */ }
        w.status = 'stopped';
        w.finishedAt = nowIso();
      }
    }
  }
  if (archiveWorkers) {
    for (const wRec of sw.waves) await archiveWaveWorkers(sw, wRec);
  }
  sw.updatedAt = nowIso();
  saveSwarms();
  return getSwarmById(swarmId);
}

export async function archiveAllSwarmWorkers(swarmId) {
  const sw = swarmState.swarms.find((x) => x.id === swarmId);
  if (!sw) throw new Error(L('Swarm nicht gefunden.', 'Swarm not found.'));
  for (const wRec of sw.waves) await archiveWaveWorkers(sw, wRec);
  sw.updatedAt = nowIso();
  saveSwarms();
  return getSwarmById(swarmId);
}

export function deleteSwarm(swarmId) {
  const idx = swarmState.swarms.findIndex((x) => x.id === swarmId);
  if (idx === -1) return false;
  if (['running_wave', 'reviewing'].includes(swarmState.swarms[idx].status)) {
    throw new Error(L('Laufender Swarm muss zuerst gestoppt werden.', 'Stop active swarm before deleting.'));
  }
  swarmState.swarms.splice(idx, 1);
  saveSwarms();
  return true;
}

export function getSwarmById(swarmId) {
  return swarmState.swarms.find((x) => x.id === swarmId) || null;
}

export function rebindMainTask(oldTaskId, newTaskId, newTitle = '') {
  const oldClean = String(oldTaskId || '').trim();
  const newClean = String(newTaskId || '').trim();
  if (!oldClean || !newClean || oldClean === newClean) return 0;
  let updated = 0;
  for (const sw of swarmState.swarms) {
    if (sw.mainTaskId === oldClean) {
      sw.previousMainTaskIds = [...new Set([...(Array.isArray(sw.previousMainTaskIds) ? sw.previousMainTaskIds : []), oldClean])];
      sw.mainTaskId = newClean;
      if (newTitle) sw.mainTaskTitle = newTitle;
      sw.updatedAt = nowIso();
      updated += 1;
    }
  }
  if (updated > 0) saveSwarms();
  return updated;
}

export function getSwarmsView() {
  const list = swarmState.swarms;
  return {
    counts: {
      total: list.length,
      active: list.filter((s) => ['running_wave', 'reviewing', 'initializing'].includes(s.status)).length,
      awaiting: list.filter((s) => s.status === 'awaiting_wave').length,
      done: list.filter((s) => s.status === 'done').length,
    },
    swarms: list,
  };
}

export const _swarmInternals = {
  ALLOWED_MODELS,
  sanitizeSubtasks,
  parseMainDecision,
  buildMainTaskPrompt,
  buildWorkerPrompt,
  buildWaveReportMessage,
};
