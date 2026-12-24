import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { askLocalLlm, runAgentTask } from '../../scripts/local_runner.mjs';
import { readPluginVersion, resolvePluginRoot, resolveRuntimeConfig } from '../../scripts/runtime_paths.mjs';
import { TaskStore } from '../../scripts/task_store.mjs';
import { loadLlmConfig, probeLocalModel, publicLlmConfig, saveLlmConfig, testLlmConnection } from './local_model.mjs';
import { classifyUiIntent, suggestAttentionReplies } from './intent_router.mjs';
import { loadFolderHistory, optimizeTaskPrompt, recordFolderHistory } from './prompt_optimizer.mjs';
import * as supervisor from './supervisor.mjs';
import * as ag from './ag_bridge.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = resolvePluginRoot(import.meta.url);
const NO_STORE = { 'Cache-Control': 'no-store' };

function loadRuntimeConfig() {
  return resolveRuntimeConfig({ pluginRoot: PLUGIN_ROOT });
}

function normalizeWorkspacePath(input) {
  const raw = String(input || '').trim();
  if (!raw) return '';
  if (raw.startsWith('file://')) {
    try {
      return fileURLToPath(raw);
    } catch {
      return raw;
    }
  }
  return raw;
}

async function runStoreHelper(action, payload = {}) {
  const cfg = loadRuntimeConfig();
  const store = new TaskStore(cfg.dataDir);
  if (action === 'state') {
    return store.getState();
  }
  if (action === 'create-project') {
    return { project: store.createProject(payload?.name || '', payload?.description || '') };
  }
  if (action === 'add-task') {
    return {
      task: store.addTask({
        project: payload?.project || '',
        title: payload?.title || '',
        priority: payload?.priority || 'medium',
        due_date: payload?.due_date || '',
        notes: payload?.notes || '',
        parent_id: payload?.parent_id || '',
      }),
    };
  }
  if (action === 'update-task') {
    return {
      task: store.updateTask({
        task_id: payload?.task_id || '',
        status: payload?.status || '',
        priority: payload?.priority || '',
        due_date: payload?.due_date || '',
        notes: payload?.notes || '',
        title: payload?.title || '',
      }),
    };
  }
  if (action === 'complete-task') {
    return { task: store.completeTask(payload?.task_id || '') };
  }
  if (action === 'delete-task') {
    return { deleted: store.deleteTask(payload?.task_id || '') };
  }
  throw new Error(`Unknown store action: ${action}`);
}

const UI_PATH = path.join(__dirname, 'ui.html');
const jobs = [];
const activeJobs = new Map();
let nextJobSeq = 1;

function readAppVersion() {
  return readPluginVersion(PLUGIN_ROOT);
}

function compareSemver(a, b) {
  const parse = (v) => String(v || '').replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < Math.max(pa.length, pb.length, 3); i += 1) {
    const da = pa[i] || 0;
    const db = pb[i] || 0;
    if (da > db) return 1;
    if (da < db) return -1;
  }
  return 0;
}

function fetchHttps(urlStr, { timeoutMs = 12000, maxRedirects = 3, allowHost = 'smart-ai-robot.com' } = {}) {
  return new Promise((resolve, reject) => {
    let url;
    try {
      url = new URL(urlStr);
    } catch {
      reject(new Error('Ungültige Update-URL.'));
      return;
    }
    const host = url.hostname.toLowerCase();
    if (url.protocol !== 'https:' || (host !== allowHost && host !== `www.${allowHost}`)) {
      reject(new Error(`Nicht erlaubter Update-Host: ${url.hostname}`));
      return;
    }
    const req = https.get(url, { timeout: timeoutMs, headers: { 'User-Agent': 'AntiDottie-UpdateCheck/1.0' } }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && maxRedirects > 0) {
        res.resume();
        const nextUrl = new URL(res.headers.location, url).toString();
        fetchHttps(nextUrl, { timeoutMs, maxRedirects: maxRedirects - 1, allowHost }).then(resolve, reject);
        return;
      }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, buffer: Buffer.concat(chunks) }));
    });
    req.on('timeout', () => req.destroy(new Error('Zeitüberschreitung beim Update-Check.')));
    req.on('error', reject);
  });
}

async function handleCheckUpdate() {
  const cfg = loadRuntimeConfig();
  const currentVersion = readAppVersion(cfg);
  const manifestUrl = 'https://smart-ai-robot.com/downloads/antidottie/latest.json';
  const res = await fetchHttps(manifestUrl, { timeoutMs: 12000 });
  if (res.status !== 200) {
    throw new Error(`Update-Server antwortet mit HTTP ${res.status}.`);
  }
  let info = {};
  try {
    info = JSON.parse(res.buffer.toString('utf8'));
  } catch {
    throw new Error('Ungültiges Update-Manifest (latest.json).');
  }
  const latestVersion = String(info.version || '').trim().replace(/^v/i, '');
  if (!latestVersion) {
    throw new Error('Update-Manifest enthält keine Versionsnummer.');
  }
  return {
    ok: true,
    currentVersion,
    latestVersion,
    updateAvailable: compareSemver(latestVersion, currentVersion) > 0,
    date: String(info.date || ''),
    sizeBytes: Number(info.sizeBytes || 0),
    sha256: String(info.sha256 || ''),
    notesDe: String(info.notesDe || ''),
    notesEn: String(info.notesEn || ''),
    pageUrlDe: String(info.pageUrlDe || 'https://smart-ai-robot.com/ge/software/antidottie/index.html'),
    pageUrlEn: String(info.pageUrlEn || 'https://smart-ai-robot.com/en/software/antidottie/index.html'),
    downloadUrl: String(info.downloadUrl || 'https://smart-ai-robot.com/download-counter.php?product=antidottie&download=1'),
  };
}

function serializeJobs() {
  return jobs.map((j) => ({
    id: j.id,
    mode: j.mode,
    prompt: j.prompt,
    model_id: j.model_id,
    workspacePath: j.workspacePath,
    status: j.status,
    startedAt: j.startedAt,
    finishedAt: j.finishedAt,
    elapsedMs: (j.finishedAtMs || Date.now()) - j.startedAtMs,
    exitCode: j.exitCode,
    output: j.output,
  }));
}

function renderUi() {
  const html = fs.readFileSync(UI_PATH, 'utf8');
  const version = createHash('sha1').update(html).digest('hex').slice(0, 10);
  return { html: html.replaceAll('__AD_UI_VERSION__', version), version };
}

async function handleGetState() {
  const cfg = loadRuntimeConfig();
  const llmCfg = loadLlmConfig(cfg.dataDir, { host: cfg.host, port: cfg.port });
  const [modelStatus, storeState] = await Promise.all([
    probeLocalModel(llmCfg.host, llmCfg.port, 2500, llmCfg.cloudFallback),
    runStoreHelper('state').catch((err) => ({
      projects: [],
      tasks: [],
      summary: { projects_count: 0, tasks_count: 0, by_status: {} },
      storeError: err.message,
    })),
  ]);
  const safeModel = { ...modelStatus };
  delete safeModel.api_key;
  return {
    appVersion: readAppVersion(cfg),
    uiVersion: renderUi().version,
    model: safeModel,
    llmConfig: publicLlmConfig(llmCfg),
    store: storeState,
    jobs: serializeJobs(),
    config: {
      antidottieDir: cfg.antidottieDir,
      dataDir: cfg.dataDir,
      host: llmCfg.host,
      port: llmCfg.port,
    },
  };
}

async function handleRunJob(data) {
  const cfg = loadRuntimeConfig();
  const llmCfg = loadLlmConfig(cfg.dataDir, { host: cfg.host, port: cfg.port });
  const prompt = String(data?.prompt || '').trim();
  if (!prompt) {
    return { ok: false, status: 'INVALID', message: 'Bitte zuerst eine Aufgabe eingeben.' };
  }

  const modelStatus = await probeLocalModel(llmCfg.host, llmCfg.port, 2500, llmCfg.cloudFallback);
  if (!modelStatus.enabled) {
    return {
      ok: false,
      status: 'DISABLED',
      message: modelStatus.message,
    };
  }

  const mode = ['pm', 'task', 'quick'].includes(data?.mode) ? data.mode : 'pm';
  const workspacePath = normalizeWorkspacePath(data?.workspacePath || '');
  const allowWrite = Boolean(data?.allowWrite);
  const resetSession = Boolean(data?.resetSession);

  const jobId = `J-${nextJobSeq++}`;
  const nowMs = Date.now();
  const job = {
    id: jobId,
    mode,
    prompt,
    model_id: modelStatus.model_id,
    workspacePath,
    status: 'running',
    startedAt: new Date(nowMs).toISOString(),
    startedAtMs: nowMs,
    finishedAt: null,
    finishedAtMs: null,
    exitCode: null,
    output: '',
  };
  jobs.unshift(job);
  if (jobs.length > 30) jobs.pop();

  const controller = new AbortController();
  activeJobs.set(jobId, controller);

  const appendOut = (chunk) => {
    job.output += String(chunk ?? '');
    if (job.output.length > 64000) {
      job.output = job.output.slice(-64000);
    }
  };

  (async () => {
    try {
      let res;
      if (mode === 'quick') {
        res = await askLocalLlm({
          prompt,
          dataDir: cfg.dataDir,
          host: llmCfg.host,
          port: llmCfg.port,
          signal: controller.signal,
        });
        if (res.enabled && res.response) appendOut(res.response);
      } else if (mode === 'task') {
        res = await runAgentTask({
          prompt,
          dataDir: cfg.dataDir,
          host: llmCfg.host,
          port: llmCfg.port,
          workspacePath,
          allowWrite,
          includeTaskTools: false,
          sessionName: 'antidottie_local_task',
          signal: controller.signal,
          onProgress: appendOut,
        });
      } else {
        res = await runAgentTask({
          prompt,
          dataDir: cfg.dataDir,
          host: llmCfg.host,
          port: llmCfg.port,
          resetSession,
          includeTaskTools: true,
          sessionName: 'antidottie_pm',
          signal: controller.signal,
          onProgress: appendOut,
        });
      }

      if (!job.output && res?.message) {
        appendOut(res.message);
      }
      if (job.status !== 'cancelled') {
        if (res?.status === 'DISABLED') {
          job.exitCode = 2;
          job.status = 'disabled';
        } else if (res?.enabled && res?.status === 'OK') {
          job.exitCode = 0;
          job.status = 'done';
        } else {
          job.exitCode = 1;
          job.status = 'error';
        }
      }
    } catch (err) {
      if (job.status !== 'cancelled') {
        job.exitCode = 1;
        job.status = 'error';
        appendOut(`\n[FEHLER] ${err?.message || err}`);
      }
    } finally {
      activeJobs.delete(jobId);
      job.finishedAtMs = Date.now();
      job.finishedAt = new Date(job.finishedAtMs).toISOString();
    }
  })();

  return { ok: true, jobId, job: serializeJobs()[0] };
}

function handleCancelJob(data) {
  const jobId = String(data?.jobId || '').trim();
  const controller = activeJobs.get(jobId);
  const job = jobs.find((j) => j.id === jobId);
  if (!controller || !job) {
    return { ok: false, message: `Laufender Job '${jobId}' nicht gefunden.` };
  }
  job.status = 'cancelled';
  job.finishedAtMs = Date.now();
  job.finishedAt = new Date(job.finishedAtMs).toISOString();
  job.output += '\n[ABGEBROCHEN durch Benutzer]';
  controller.abort(new Error('Cancelled by user'));
  activeJobs.delete(jobId);
  return { ok: true, jobId };
}

function handleClearJobs() {
  for (let i = jobs.length - 1; i >= 0; i -= 1) {
    if (jobs[i].status !== 'running') {
      jobs.splice(i, 1);
    }
  }
  return { ok: true, jobs: serializeJobs() };
}

async function loadSidecarSdk() {
  try {
    return await import('sidecar_sdk');
  } catch {}
  const candidates = [
    path.join(os.homedir(), '.gemini', 'config', 'node_modules', 'sidecar_sdk', 'index.mjs'),
    path.join(os.homedir(), '.gemini', 'antigravity', 'lib', 'node_modules', 'sidecar_sdk', 'index.mjs'),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) {
      try {
        return await import(pathToFileURL(p).href);
      } catch {}
    }
  }
  return null;
}

const sdk = await loadSidecarSdk();
const isSidecarEnv = Boolean(
  sdk?.SidecarApp &&
    process.env.ANTIGRAVITY_LS_ADDRESS &&
    process.env.ANTIGRAVITY_CSRF_TOKEN &&
    process.env.ANTIGRAVITY_SIDECAR_WEB_PORT
);

// ---- Antigravity task supervisor (AG-Tasks beobachten / am Laufen halten / starten / Nachrichten senden)
function parseWorkspaceParam(raw) {
  if (Array.isArray(raw)) return raw.map((x) => String(x || '').trim()).filter(Boolean);
  const s = String(raw || '').trim();
  if (!s) return [];
  if (s.startsWith('[')) {
    try {
      const arr = JSON.parse(s);
      if (Array.isArray(arr)) return arr.map((x) => String(x || '').trim()).filter(Boolean);
    } catch {}
  }
  return s.split(/[\n,]+/).map((x) => x.trim()).filter(Boolean);
}

async function agView(force = false, activeId = '', workspaces = []) {
  supervisor.refreshListBg(force); // non-blocking: full listing is slow, cached in background
  if (activeId) await supervisor.ensureKnown(String(activeId));
  return supervisor.getView(String(activeId || ''), parseWorkspaceParam(workspaces));
}

const routes = [
  ['GET', '/api/state', () => handleGetState()],
  ['GET', '/api/update/check', () => handleCheckUpdate()],
  ['POST', '/api/run', (d) => handleRunJob(d)],
  ['POST', '/api/jobs/cancel', (d) => handleCancelJob(d)],
  ['POST', '/api/jobs/clear', () => handleClearJobs()],
  ['POST', '/api/projects', (d) => runStoreHelper('create-project', d)],
  ['POST', '/api/tasks', (d) => runStoreHelper('add-task', d)],
  ['POST', '/api/tasks/update', (d) => runStoreHelper(d?.action === 'delete' ? 'delete-task' : 'update-task', d)],
  ['GET', '/api/llm/config', () => {
    const cfg = loadRuntimeConfig();
    return { ok: true, config: publicLlmConfig(loadLlmConfig(cfg.dataDir, { host: cfg.host, port: cfg.port })) };
  }],
  ['POST', '/api/llm/config', async (d) => {
    const cfg = loadRuntimeConfig();
    const saved = saveLlmConfig(cfg.dataDir, d || {}, { host: cfg.host, port: cfg.port });
    const model = await probeLocalModel(saved.host, saved.port, 2500, saved.cloudFallback);
    delete model.api_key;
    return { ok: true, config: publicLlmConfig(saved), model };
  }],
  ['POST', '/api/llm/test', async (d) => {
    const cfg = loadRuntimeConfig();
    const saved = loadLlmConfig(cfg.dataDir, { host: cfg.host, port: cfg.port });
    const pcf = d?.cloudFallback && typeof d.cloudFallback === 'object' ? d.cloudFallback : {};
    const testCfg = {
      host: String(d?.host || saved.host).trim() || saved.host,
      port: Number(d?.port || saved.port),
      cloudFallback: {
        enabled: pcf.enabled !== undefined ? Boolean(pcf.enabled) : saved.cloudFallback.enabled,
        baseUrl: pcf.baseUrl !== undefined ? pcf.baseUrl : saved.cloudFallback.baseUrl,
        model: pcf.model !== undefined ? pcf.model : saved.cloudFallback.model,
        apiKey: pcf.clearApiKey ? '' : (typeof pcf.apiKey === 'string' && pcf.apiKey.trim() ? pcf.apiKey.trim() : saved.cloudFallback.apiKey),
      },
    };
    return testLlmConnection(testCfg);
  }],
  // AG supervisor
  ['GET', '/api/ag/state', (d) => agView(false, d?.activeId, d?.workspaces)],
  ['POST', '/api/ag/refresh', async (d) => { supervisor.refreshListBg(true); await supervisor.tick({ force: true }); return supervisor.getView(String(d?.activeId || ''), parseWorkspaceParam(d?.workspaces)); }],
  ['POST', '/api/ag/settings', (d) => ({ ok: true, settings: supervisor.updateSettings(d || {}) })],
  ['POST', '/api/ag/task', async (d) => {
    await supervisor.ensureKnown(String(d?.id || ''));
    return { ok: true, task: supervisor.setTask(String(d?.id || ''), {
      watch: d?.watch, keepAlive: d?.keepAlive, autoCompact: d?.autoCompact,
      askOnStop: d?.askOnStop, spawnAdvisor: d?.spawnAdvisor, advisorModel: d?.advisorModel,
      compactUnit: d?.compactUnit, compactValue: d?.compactValue,
      compactResumeAfter: d?.compactResumeAfter, compactPending: d?.compactPending, instructions: d?.instructions,
    }) };
  }],
  ['POST', '/api/ag/bulk', (d) => ({ ok: true, ids: supervisor.bulkSet(Array.isArray(d?.ids) ? d.ids : [], {
    watch: d?.watch, keepAlive: d?.keepAlive, autoCompact: d?.autoCompact,
    askOnStop: d?.askOnStop, spawnAdvisor: d?.spawnAdvisor, advisorModel: d?.advisorModel,
    compactUnit: d?.compactUnit, compactValue: d?.compactValue,
    compactResumeAfter: d?.compactResumeAfter, compactPending: d?.compactPending, instructions: d?.instructions,
  }) })],
  ['POST', '/api/ag/reset', (d) => ({ ok: supervisor.resetTask(String(d?.id || '')) })],
  ['POST', '/api/ag/send', async (d) => ({ ok: true, ...(await supervisor.sendMessage(String(d?.id || ''), d?.message, { source: 'ui', model: d?.model || '' })) })],
  ['POST', '/api/ag/compact', async (d) => ({ ok: true, ...(await supervisor.compactTask(String(d?.id || ''), {
    source: 'ui',
    continueAfter: typeof d?.continueAfter === 'boolean' ? d.continueAfter : null,
    focusInstructions: typeof d?.focusInstructions === 'string' ? d.focusInstructions : '',
    forceRollover: Boolean(d?.forceRollover),
    archivePrevious: typeof d?.archivePrevious === 'boolean' ? d.archivePrevious : null,
  })) })],
  ['POST', '/api/ag/ask', async (d) => ({ ok: true, ...(await supervisor.askTaskNow(String(d?.id || ''), { source: 'ui', customMessage: d?.message || '' })) })],
  ['POST', '/api/ag/advisor', async (d) => ({ ok: true, ...(await supervisor.spawnAdvisorForId(String(d?.id || ''), { model: d?.model || '', source: 'ui', reason: d?.reason || '' })) })],
  ['POST', '/api/ag/start', async (d) => {
    const cfg = loadRuntimeConfig();
    if (d?.workFolder || d?.toolsFolder) {
      recordFolderHistory(cfg.dataDir, { workFolder: d?.workFolder || '', toolsFolder: d?.toolsFolder || '' });
    }
    const conv = await supervisor.startTask({
      title: d?.title, prompt: d?.prompt, model: d?.model || 'flash',
      watch: d?.watch !== false, keepAlive: Boolean(d?.keepAlive),
      autoCompact: Boolean(d?.autoCompact), askOnStop: Boolean(d?.askOnStop), spawnAdvisor: Boolean(d?.spawnAdvisor),
      compactUnit: d?.compactUnit || '', compactValue: d?.compactValue ?? null,
      instructions: d?.instructions || '', source: 'ui',
    });
    return { ok: true, id: conv.id, title: conv.title };
  }],
  ['POST', '/api/ag/rename', async (d) => ({ ok: true, ...(await supervisor.renameTask(String(d?.id || ''), d?.title)) })],
  ['POST', '/api/ag/archive', async (d) => ({ ok: true, ...(await supervisor.archiveTasks(Array.isArray(d?.ids) ? d.ids : (d?.id ? [d.id] : []))) })],
  ['POST', '/api/ag/delete', async (d) => ({ ok: true, ...(await supervisor.deleteTasks(Array.isArray(d?.ids) ? d.ids : (d?.id ? [d.id] : []))) })],
  ['POST', '/api/ag/audit', async (d) => await supervisor.auditTasksWithLocalAi(Array.isArray(d?.ids) ? d.ids : [], { source: 'ui', maxBatch: Number(d?.maxBatch) || 15, force: Boolean(d?.force) })],
  ['POST', '/api/ag/comm-check', async () => await supervisor.runCommCheck({ force: true, source: 'ui' })],
  ['GET', '/api/ag/swarms', () => ({ ok: true, ...supervisor.getSwarmsView() })],
  ['POST', '/api/ag/swarm/preview', async (d) => ({
    ok: true,
    plan: await supervisor.previewSwarmPlan({
      goal: d?.goal,
      maxParallel: d?.maxParallel,
      instructions: d?.instructions,
      workspacePath: d?.workspacePath,
    }),
  })],
  ['POST', '/api/ag/swarm/start', async (d) => {
    const cfg = loadRuntimeConfig();
    if (d?.workspacePath || d?.toolsFolder) {
      recordFolderHistory(cfg.dataDir, { workFolder: d?.workspacePath || '', toolsFolder: d?.toolsFolder || '' });
    }
    return { ok: true, swarm: await supervisor.startSwarm({ ...(d || {}), source: 'ui' }) };
  }],
  ['POST', '/api/ag/swarm/stop', async (d) => ({ ok: true, swarm: await supervisor.stopSwarm(String(d?.id || ''), { archiveWorkers: d?.archiveWorkers !== false }) })],
  ['POST', '/api/ag/swarm/next', async (d) => ({ ok: true, swarm: await supervisor.launchNextWave(String(d?.id || ''), Array.isArray(d?.subtasks) ? d.subtasks : null) })],
  ['POST', '/api/ag/swarm/archive-workers', async (d) => ({ ok: true, swarm: await supervisor.archiveSwarmWorkers(String(d?.id || '')) })],
  ['POST', '/api/ag/swarm/delete', (d) => ({ ok: supervisor.deleteSwarm(String(d?.id || '')) })],
  ['GET', '/api/folders/history', (d) => {
    const cfg = loadRuntimeConfig();
    return { ok: true, ...loadFolderHistory(cfg.dataDir, parseWorkspaceParam(d?.workspaces)) };
  }],
  ['POST', '/api/ag/optimize-prompt', async (d) => {
    const cfg = loadRuntimeConfig();
    const lc = loadLlmConfig(cfg.dataDir, { host: cfg.host, port: cfg.port });
    const modelStatus = await probeLocalModel(lc.host, lc.port, 1500, lc.cloudFallback);
    const agState = supervisor.getView('', []);
    const result = await optimizeTaskPrompt({
      roughPrompt: d?.roughPrompt || '',
      workFolder: d?.workFolder || '',
      toolsFolder: d?.toolsFolder || '',
      swarmMode: Boolean(d?.swarmMode),
      deepGemini: Boolean(d?.deepGemini),
      correction: d?.correction || '',
      previousDraft: d?.previousDraft || '',
      lang: d?.lang || agState?.settings?.lang || 'de',
      modelStatus,
      dataDir: cfg.dataDir,
    });
    return { ok: true, result, folders: loadFolderHistory(cfg.dataDir, parseWorkspaceParam(d?.workspaces)) };
  }],
  // Adaptive AI-GUI routes (Layer 0 deterministic + Layer 1 fast local/cloud AI)
  ['POST', '/api/ui/intent', async (d) => {
    const cfg = loadRuntimeConfig();
    const lc = loadLlmConfig(cfg.dataDir, { host: cfg.host, port: cfg.port });
    const useAi = d?.useAi !== false;
    const modelStatus = useAi ? await probeLocalModel(lc.host, lc.port, 1200, lc.cloudFallback) : null;
    const agState = supervisor.getView(String(d?.activeId || ''), parseWorkspaceParam(d?.workspaces));
    let boardProjects = [];
    try { boardProjects = new TaskStore(cfg.dataDir).getState()?.projects || []; } catch {}
    const directive = await classifyUiIntent({
      text: d?.text || '',
      lang: d?.lang || agState?.settings?.lang || 'de',
      workspaces: parseWorkspaceParam(d?.workspaces),
      activeTaskId: String(d?.activeId || ''),
      agState,
      boardProjects,
      modelStatus,
      useAi,
    });
    return { ok: true, directive };
  }],
  ['POST', '/api/ag/suggest-replies', async (d) => {
    const cfg = loadRuntimeConfig();
    const lc = loadLlmConfig(cfg.dataDir, { host: cfg.host, port: cfg.port });
    const useAi = d?.useAi !== false;
    const modelStatus = useAi ? await probeLocalModel(lc.host, lc.port, 1200, lc.cloudFallback) : null;
    const agState = supervisor.getView(String(d?.id || ''), []);
    const task = (agState?.tasks || []).find((t) => t.id === String(d?.id || '')) || {
      id: String(d?.id || ''),
      title: d?.title || '',
      attentionKind: d?.attentionKind || '',
      attentionReason: d?.attentionReason || '',
      lastExcerpt: d?.lastExcerpt || '',
    };
    const out = await suggestAttentionReplies({
      task,
      lang: d?.lang || agState?.settings?.lang || 'de',
      modelStatus,
      useAi,
    });
    return { ok: true, id: task.id, ...out };
  }],
];

const runtimeAtStart = loadRuntimeConfig();
supervisor.startSupervisor({
  dataDir: runtimeAtStart.dataDir,
  getModelEndpoint: () => {
    const c = loadRuntimeConfig();
    const lc = loadLlmConfig(c.dataDir, { host: c.host, port: c.port });
    return { host: lc.host, port: lc.port, cloudFallback: lc.cloudFallback };
  },
});

if (isSidecarEnv) {
  const { SidecarApp, Response } = sdk;
  const app = new SidecarApp();

  app.page(
    '/',
    () =>
      new Response(renderUi().html, {
        contentType: 'text/html; charset=utf-8',
        headers: NO_STORE,
      })
  );
  for (const [method, route, handler] of routes) app.api(route, handler, method);

  app.run();
} else {
  const port = parseInt(process.env.PORT || '18780', 10);
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://127.0.0.1:${port}`);
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', ...NO_STORE });
      res.end(renderUi().html);
      return;
    }
    if (req.method === 'GET' && url.pathname === '/preload.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', ...NO_STORE });
      res.end('window.sidecar = window.sidecar || null;');
      return;
    }

    let body = '';
    if (req.method === 'POST') {
      body = await new Promise((resolve) => {
        let buf = '';
        req.on('data', (c) => { buf += c; });
        req.on('end', () => resolve(buf));
      });
    }
    let payload = {};
    for (const [k, v] of url.searchParams.entries()) {
      if (k.toLowerCase() !== 'token') payload[k] = v;
    }
    if (body.trim()) {
      try {
        Object.assign(payload, JSON.parse(body));
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'Invalid JSON' }));
        return;
      }
    }

    const route = routes.find(([m, p]) => m === req.method && p === url.pathname);
    if (!route) {
      res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Not found' }));
      return;
    }
    try {
      const out = await route[2](payload);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', ...NO_STORE });
      res.end(JSON.stringify(out));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: err.message }));
    }
  });

  server.listen(port, '127.0.0.1', () => {
    console.log(`AntiDottie sidecar standalone server listening on http://127.0.0.1:${port}`);
  });
}
