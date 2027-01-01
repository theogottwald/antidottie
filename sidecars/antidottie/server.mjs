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
import { FALLBACK_PRESETS, fetchFallbackModels, loadLlmConfig, normalizeBaseUrl, probeLocalModel, publicLlmConfig, saveLlmConfig, testLlmConnection } from './local_model.mjs';
import { classifyUiIntent, planAntiDottieCommand, suggestAttentionReplies } from './intent_router.mjs';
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
      reject(new Error('UngÃ¼ltige Update-URL.'));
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
    req.on('timeout', () => req.destroy(new Error('ZeitÃ¼berschreitung beim Update-Check.')));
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
    throw new Error('UngÃ¼ltiges Update-Manifest (latest.json).');
  }
  const latestVersion = String(info.version || '').trim().replace(/^v/i, '');
  if (!latestVersion) {
    throw new Error('Update-Manifest enthÃ¤lt keine Versionsnummer.');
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
    probeLocalModel(llmCfg.host, llmCfg.port, 2500, llmCfg.fallbacks, { localEnabled: llmCfg.localEnabled !== false }),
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

  const modelStatus = await probeLocalModel(llmCfg.host, llmCfg.port, 2500, llmCfg.fallbacks, { localEnabled: llmCfg.localEnabled !== false });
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

const commandUndoVault = new Map(); // token -> { createdAt, steps }

function storeUndoSteps(steps) {
  if (!Array.isArray(steps) || !steps.length) return '';
  const now = Date.now();
  for (const [k, v] of commandUndoVault.entries()) {
    if (now - v.createdAt > 30 * 60 * 1000) commandUndoVault.delete(k);
  }
  while (commandUndoVault.size >= 30) {
    const first = commandUndoVault.keys().next().value;
    commandUndoVault.delete(first);
  }
  const token = `u_${now.toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  commandUndoVault.set(token, { createdAt: now, steps });
  return token;
}

function readAttachedLocalFiles(rawText) {
  const text = String(rawText || '');
  const candidates = new Set();
  // Quoted paths: "D:\folder with spaces\file.txt" or 'C:/path/to/file.json'
  for (const m of text.matchAll(/["']([A-Za-z]:[\\/][^"'\r\n]{2,260}|\/(?:Users|home|tmp|etc|opt|var)\/[^"'\r\n]{2,260})["']/g)) {
    candidates.add(m[1].trim());
  }
  // Unquoted Windows paths: D:\keys\agnes.txt or C:/specs/task.md
  for (const m of text.matchAll(/(?:^|[\s(=:])([A-Za-z]:[\\/][^\s"'<>|?*;,()]{2,260})/g)) {
    candidates.add(m[1].replace(/[.,;:!?)]+$/, '').trim());
  }
  const files = [];
  const errors = [];
  for (const rawPath of [...candidates].slice(0, 3)) {
    try {
      const resolved = path.resolve(rawPath);
      if (!fs.existsSync(resolved)) {
        errors.push(`File not found: ${rawPath}`);
        continue;
      }
      const st = fs.statSync(resolved);
      if (!st.isFile()) continue;
      if (st.size > 262144) {
        errors.push(`File too large (>256 KB): ${rawPath}`);
        continue;
      }
      const buf = fs.readFileSync(resolved);
      if (buf.includes(0)) {
        errors.push(`Binary file skipped: ${rawPath}`);
        continue;
      }
      const full = buf.toString('utf8');
      files.push({
        path: resolved,
        dir: path.dirname(resolved),
        name: path.basename(resolved),
        content: full.slice(0, 12000),
        truncated: full.length > 12000,
      });
    } catch (err) {
      errors.push(`Could not read ${rawPath}: ${err?.message || err}`);
    }
  }
  return { files, errors };
}

function applyLlmConfigAction(cfg, currentLc, act, isEn) {
  const notes = [];
  let nextHost = currentLc.host;
  let nextPort = currentLc.port;
  if (act.host && act.host !== currentLc.host) {
    nextHost = act.host;
    notes.push(isEn ? `Local host â†’ ${nextHost}` : `Lokaler Host â†’ ${nextHost}`);
  }
  if (act.port && act.port !== currentLc.port) {
    nextPort = act.port;
    notes.push(isEn ? `Local port â†’ ${nextPort}` : `Lokaler Port â†’ ${nextPort}`);
  }

  let fallbacks = (currentLc.fallbacks || []).map((f) => ({ ...f }));
  const fetchIds = [];

  for (const op of (act.providerOps || [])) {
    const findIdx = () => {
      if (op.id) {
        const i = fallbacks.findIndex((f) => f.id === op.id);
        if (i >= 0) return i;
      }
      if (op.preset && FALLBACK_PRESETS.some((p) => p.preset === op.preset)) {
        const i = fallbacks.findIndex((f) => f.id === op.preset || f.preset === op.preset);
        if (i >= 0) return i;
      }
      if (op.baseUrl) {
        const norm = normalizeBaseUrl(op.baseUrl);
        const i = fallbacks.findIndex((f) => normalizeBaseUrl(f.baseUrl) === norm);
        if (i >= 0) return i;
      }
      if (op.name) {
        const lowName = op.name.toLowerCase();
        const i = fallbacks.findIndex((f) => String(f.name || '').toLowerCase() === lowName);
        if (i >= 0) return i;
      }
      return -1;
    };

    if (op.op === 'remove') {
      const idx = findIdx();
      if (idx >= 0) {
        const target = fallbacks[idx];
        if (FALLBACK_PRESETS.some((p) => p.id === target.id)) {
          fallbacks[idx] = { ...target, enabled: false };
          notes.push(isEn ? `${target.name} disabled` : `${target.name} deaktiviert`);
        } else {
          fallbacks.splice(idx, 1);
          notes.push(isEn ? `Removed fallback "${target.name}"` : `Fallback â€ž${target.name}â€œ entfernt`);
        }
      }
    } else if (op.op === 'move') {
      const idx = findIdx();
      if (idx >= 0) {
        const [item] = fallbacks.splice(idx, 1);
        let dest = idx;
        if (op.position === 'top') dest = 0;
        else if (op.position === 'bottom') dest = fallbacks.length;
        else if (op.position === 'up') dest = Math.max(0, idx - 1);
        else if (op.position === 'down') dest = Math.min(fallbacks.length, idx + 1);
        else if (Number.isInteger(op.position)) dest = Math.max(0, Math.min(fallbacks.length, op.position));
        fallbacks.splice(dest, 0, item);
        notes.push(isEn ? `Moved "${item.name}" to priority #${dest + 1}` : `â€ž${item.name}â€œ auf PrioritÃ¤t #${dest + 1} verschoben`);
      }
    } else {
      // upsert
      const idx = findIdx();
      if (idx >= 0) {
        const cur = fallbacks[idx];
        const updated = { ...cur };
        if (op.name) updated.name = op.name;
        if (op.baseUrl) updated.baseUrl = normalizeBaseUrl(op.baseUrl);
        if (typeof op.enabled === 'boolean') updated.enabled = op.enabled;
        if (op.clearApiKey) updated.apiKey = '';
        else if (op.apiKey) updated.apiKey = op.apiKey;
        if (op.model !== undefined && op.model !== '') updated.model = op.model;
        fallbacks[idx] = updated;
        const parts = [];
        if (typeof op.enabled === 'boolean') parts.push(op.enabled ? (isEn ? 'enabled' : 'aktiviert') : (isEn ? 'disabled' : 'deaktiviert'));
        if (op.apiKey) parts.push(isEn ? 'API key saved (masked)' : 'API-Key gespeichert (maskiert)');
        if (op.clearApiKey) parts.push(isEn ? 'API key cleared' : 'API-Key gelÃ¶scht');
        if (op.model) parts.push(`Model â†’ ${op.model}`);
        if (op.baseUrl) parts.push(`URL â†’ ${updated.baseUrl}`);
        notes.push(`${updated.name}: ${parts.join(', ') || (isEn ? 'updated' : 'aktualisiert')}`);
        if (op.fetchModels) fetchIds.push(updated.id);
      } else {
        const newId = op.id || `fb-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
        const entry = {
          id: newId,
          preset: FALLBACK_PRESETS.some((p) => p.preset === op.preset) ? op.preset : 'custom',
          name: op.name || op.baseUrl || 'Fallback Server',
          enabled: op.enabled !== false,
          baseUrl: normalizeBaseUrl(op.baseUrl || ''),
          apiKey: op.apiKey || '',
          model: op.model || '',
          cachedModels: [],
        };
        if (entry.baseUrl) {
          fallbacks.push(entry);
          const parts = [entry.baseUrl];
          if (entry.apiKey) parts.push(isEn ? 'API key saved (masked)' : 'API-Key gespeichert (maskiert)');
          if (entry.model) parts.push(`Model â†’ ${entry.model}`);
          notes.push(isEn ? `Added "${entry.name}" (${parts.join(', ')})` : `HinzugefÃ¼gt: â€ž${entry.name}â€œ (${parts.join(', ')})`);
          if (op.fetchModels) fetchIds.push(newId);
        }
      }
    }
  }

  const saved = saveLlmConfig(cfg.dataDir, { host: nextHost, port: nextPort, fallbacks }, { host: cfg.host, port: cfg.port });
  return { saved, notes, fetchIds };
}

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
    const model = await probeLocalModel(saved.host, saved.port, 2500, saved.fallbacks, { bypassCache: true, localEnabled: saved.localEnabled !== false });
    delete model.api_key;
    return { ok: true, config: publicLlmConfig(saved), model };
  }],
  ['POST', '/api/llm/models', async (d) => {
    const cfg = loadRuntimeConfig();
    const saved = loadLlmConfig(cfg.dataDir, { host: cfg.host, port: cfg.port });
    const entryId = String(d?.id || '').trim();
    const existing = entryId ? (saved.fallbacks || []).find((f) => f.id === entryId) : null;
    const apiKey = d?.clearApiKey
      ? ''
      : (typeof d?.apiKey === 'string' && d.apiKey.trim() ? d.apiKey.trim() : (existing?.apiKey || ''));
    const baseUrl = String(d?.baseUrl || existing?.baseUrl || '').trim();
    const model = String(d?.model || existing?.model || '').trim();
    const preset = String(d?.preset || existing?.preset || '').trim();
    const res = await fetchFallbackModels({ id: entryId, preset, baseUrl, apiKey, model }, { timeoutMs: 8000, allowChatPing: true });
    if (res.ok && existing && d?.persist !== false) {
      const nextFallbacks = saved.fallbacks.map((f) => (f.id === existing.id
        ? { ...f, baseUrl: baseUrl || f.baseUrl, apiKey, cachedModels: res.models, model: f.model || res.firstModel }
        : f));
      saveLlmConfig(cfg.dataDir, { fallbacks: nextFallbacks }, { host: cfg.host, port: cfg.port });
    }
    return res;
  }],
  ['POST', '/api/llm/test', async (d) => {
    const cfg = loadRuntimeConfig();
    const saved = loadLlmConfig(cfg.dataDir, { host: cfg.host, port: cfg.port });
    const prevById = new Map((saved.fallbacks || []).map((f) => [f.id, f]));
    let fallbacks = saved.fallbacks;
    if (Array.isArray(d?.fallbacks)) {
      fallbacks = d.fallbacks.map((f) => {
        const prev = prevById.get(String(f?.id || '').trim());
        const apiKey = f?.clearApiKey
          ? ''
          : (typeof f?.apiKey === 'string' && f.apiKey.trim() ? f.apiKey.trim() : (prev?.apiKey || ''));
        return {
          ...prev,
          ...f,
          apiKey,
        };
      });
    } else if (d?.cloudFallback && typeof d.cloudFallback === 'object') {
      const pcf = d.cloudFallback;
      fallbacks = [{
        id: 'legacy-test',
        name: 'Fallback',
        enabled: pcf.enabled !== undefined ? Boolean(pcf.enabled) : saved.cloudFallback.enabled,
        baseUrl: pcf.baseUrl !== undefined ? pcf.baseUrl : saved.cloudFallback.baseUrl,
        model: pcf.model !== undefined ? pcf.model : saved.cloudFallback.model,
        apiKey: pcf.clearApiKey ? '' : (typeof pcf.apiKey === 'string' && pcf.apiKey.trim() ? pcf.apiKey.trim() : saved.cloudFallback.apiKey),
      }];
    }
    const testCfg = {
      host: String(d?.host || saved.host).trim() || saved.host,
      port: Number(d?.port || saved.port) || saved.port,
      localEnabled: (d?.localEnabled ?? saved.localEnabled) !== false,
      fallbacks,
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
  ['POST', '/api/ag/finished-review', (d) => ({ ok: true, ...supervisor.startFinishedReview({ autoArchive: Boolean(d?.autoArchive), protectPinned: d?.protectPinned !== false, askTask: d?.askTask !== false }) })],
  ['GET', '/api/ag/finished-review', () => ({ ok: true, ...supervisor.getFinishedReviewStatus() })],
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
    const modelStatus = await probeLocalModel(lc.host, lc.port, 1500, lc.fallbacks, { localEnabled: lc.localEnabled !== false });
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
    const modelStatus = useAi ? await probeLocalModel(lc.host, lc.port, 1200, lc.fallbacks, { localEnabled: lc.localEnabled !== false }) : null;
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
  // AntiDottie AI Command & Control Bar: strictly controls AntiDottie configuration & tasks (+ optional read-only file input), with server-side Undo vault
  ['POST', '/api/ui/command', async (d) => {
    const cfg = loadRuntimeConfig();
    const lc = loadLlmConfig(cfg.dataDir, { host: cfg.host, port: cfg.port });
    const useAi = d?.useAi !== false;
    const modelStatus = useAi ? await probeLocalModel(lc.host, lc.port, 1500, lc.fallbacks, { localEnabled: lc.localEnabled !== false }) : null;
    const workspaces = parseWorkspaceParam(d?.workspaces);
    const activeId = String(d?.activeId || '');
    const agState = supervisor.getView(activeId, workspaces);
    const lang = d?.lang || agState?.settings?.lang || 'de';
    const isEn = lang === 'en';
    let boardProjects = [];
    try { boardProjects = new TaskStore(cfg.dataDir).getState()?.projects || []; } catch {}

    // Read-only local file attachment if user explicitly supplied a file path (for provider config or starting a task)
    const { files: attachedFiles, errors: fileErrors } = readAttachedLocalFiles(d?.text || '');

    const plan = await planAntiDottieCommand({
      text: d?.text || '',
      lang,
      workspaces,
      activeTaskId: activeId,
      agState,
      boardProjects,
      llmConfig: publicLlmConfig(lc),
      attachedFiles,
      modelStatus,
      useAi,
    });

    const taskById = new Map((agState?.tasks || []).map((t) => [t.id, t]));
    const executed = [];
    const clientActions = [];
    const undoSteps = [];
    let extraCannotDo = fileErrors.join(' ');
    let llmConfigChanged = false;
    let currentLc = lc;

    if (attachedFiles.length) {
      executed.push({
        kind: 'file',
        description: isEn
          ? `Read ${attachedFiles.length} local file(s) (read-only): ${attachedFiles.map((f) => f.name).join(', ')}`
          : `${attachedFiles.length} lokale Datei(en) schreibgeschÃ¼tzt eingelesen: ${attachedFiles.map((f) => f.name).join(', ')}`,
      });
    }

    const fmtFlags = (flags, release) => {
      if (release) return isEn ? 'released from supervision' : 'aus Ãœberwachung entfernt';
      const names = isEn
        ? { watch: 'Watch', keepAlive: 'Keep running', autoCompact: 'Autocompact', askOnStop: 'Ask on stop', spawnAdvisor: 'Advisor' }
        : { watch: 'Beobachten', keepAlive: 'Am Laufen halten', autoCompact: 'Autocompact', askOnStop: 'Nachfragen', spawnAdvisor: 'Berater' };
      const parts = [];
      for (const [k, v] of Object.entries(flags || {})) {
        if (k in names) parts.push(`${names[k]}: ${v ? 'ON' : 'OFF'}`);
        else if (k === 'instructions') parts.push(isEn ? 'Instructions updated' : 'Anweisungen aktualisiert');
      }
      return parts.join(', ') || (isEn ? 'updated' : 'aktualisiert');
    };

    const fmtSettings = (patch) => {
      const names = isEn
        ? {
            enabled: 'Supervision', mode: 'Mode', autoWatchRunning: 'Auto-supervise running',
            deferIfUserReplied: "Don't post if I already replied", protectWorkingTasks: "Don't interrupt working tasks & subagents", autoArchiveAdvisors: 'Auto-archive Advisors & Compactors',
            commCheckEnabled: '10-min comm check', contextLimitMode: 'Context limit',
            compactUnit: 'Compact unit', compactValue: 'Compact threshold', continueAfterCompact: 'Continue after compact',
            archiveAfterCompact: 'Archive after compact', compactorEngine: 'Compactor engine',
            compactorModel: 'Compactor model', advisorModel: 'Advisor model', lang: 'Language',
          }
        : {
            enabled: 'Ãœberwachung', mode: 'Modus', autoWatchRunning: 'Laufende automatisch Ã¼berwachen',
            deferIfUserReplied: 'Nicht posten wenn ich geantwortet habe', protectWorkingTasks: 'Laufende Tasks & Subagents nicht unterbrechen', autoArchiveAdvisors: 'Berater & Compactors auto-archivieren',
            commCheckEnabled: '10-Min-PrÃ¼fung', contextLimitMode: 'Kontext-Grenze',
            compactUnit: 'Komprimierungs-Einheit', compactValue: 'Komprimierungs-Grenze', continueAfterCompact: 'Danach fortsetzen',
            archiveAfterCompact: 'Danach archivieren', compactorEngine: 'Compactor-Engine',
            compactorModel: 'Compactor-Modell', advisorModel: 'Berater-Modell', lang: 'Sprache',
          };
      return Object.entries(patch || {}).map(([k, v]) => {
        const lbl = names[k] || k;
        const valStr = typeof v === 'boolean' ? (v ? 'ON' : 'OFF') : String(v);
        return `${lbl} â†’ ${valStr}`;
      }).join(' Â· ');
    };

    for (const act of (plan.actions || [])) {
      if (act.type === 'set_task_flags') {
        for (const id of act.taskIds) {
          const prev = taskById.get(id);
          if (prev) {
            undoSteps.push({
              kind: 'task',
              id,
              patch: {
                watch: Boolean(prev.watch),
                keepAlive: Boolean(prev.keepAlive),
                autoCompact: Boolean(prev.autoCompact),
                askOnStop: Boolean(prev.askOnStop),
                spawnAdvisor: Boolean(prev.spawnAdvisor),
                compactUnit: prev.compactUnit || '',
                compactValue: prev.compactValue ?? null,
                instructions: prev.instructions || '',
              },
            });
          }
          await supervisor.ensureKnown(id);
          supervisor.setTask(id, act.flags);
          const title = prev?.title || id.slice(0, 8);
          executed.push({
            kind: 'task',
            id,
            title,
            description: `${title}: ${fmtFlags(act.flags, act.release)}`,
          });
        }
      } else if (act.type === 'update_settings') {
        const cur = agState?.settings || {};
        const prevPatch = {};
        for (const k of Object.keys(act.settings || {})) {
          if (k in cur) prevPatch[k] = cur[k];
        }
        if (Object.keys(prevPatch).length) undoSteps.push({ kind: 'settings', patch: prevPatch });
        supervisor.updateSettings(act.settings);
        executed.push({ kind: 'settings', description: fmtSettings(act.settings) });
      } else if (act.type === 'update_llm_config') {
        if (!llmConfigChanged) {
          undoSteps.push({
            kind: 'llm_config',
            snapshot: {
              host: currentLc.host,
              port: currentLc.port,
              fallbacks: (currentLc.fallbacks || []).map((f) => ({ ...f })),
            },
          });
        }
        const applied = applyLlmConfigAction(cfg, currentLc, act, isEn);
        currentLc = applied.saved;
        llmConfigChanged = true;
        for (const note of applied.notes) executed.push({ kind: 'llm', description: note });
        // Automatically fetch /v1/models for newly configured/keyed providers so the model dropdown is populated right away
        for (const fid of applied.fetchIds) {
          const entry = (currentLc.fallbacks || []).find((f) => f.id === fid);
          if (!entry || !entry.baseUrl) continue;
          try {
            const mres = await fetchFallbackModels(entry, { timeoutMs: 8000, allowChatPing: true });
            if (mres?.ok && mres.models?.length) {
              const nextFbs = currentLc.fallbacks.map((f) => (f.id === entry.id
                ? { ...f, cachedModels: mres.models, model: f.model || mres.firstModel }
                : f));
              currentLc = saveLlmConfig(cfg.dataDir, { fallbacks: nextFbs }, { host: cfg.host, port: cfg.port });
              executed.push({
                kind: 'llm',
                description: isEn
                  ? `${entry.name}: discovered ${mres.models.length} model(s) â€” selected "${entry.model || mres.firstModel}"`
                  : `${entry.name}: ${mres.models.length} Modell(e) geladen â€“ gewÃ¤hlt: â€ž${entry.model || mres.firstModel}â€œ`,
              });
            }
          } catch { /* non-fatal */ }
        }
        await probeLocalModel(currentLc.host, currentLc.port, 2000, currentLc.fallbacks, { bypassCache: true, localEnabled: currentLc.localEnabled !== false }).catch(() => null);
      } else if (act.type === 'fetch_llm_models') {
        const entry = (currentLc.fallbacks || []).find((f) => f.id === act.providerId || f.preset === act.providerId || String(f.name || '').toLowerCase() === String(act.providerId || '').toLowerCase());
        if (entry) {
          const mres = await fetchFallbackModels(entry, { timeoutMs: 8000, allowChatPing: true });
          if (mres?.ok) {
            const nextFbs = currentLc.fallbacks.map((f) => (f.id === entry.id
              ? { ...f, cachedModels: mres.models, model: f.model || mres.firstModel }
              : f));
            currentLc = saveLlmConfig(cfg.dataDir, { fallbacks: nextFbs }, { host: cfg.host, port: cfg.port });
            llmConfigChanged = true;
            executed.push({
              kind: 'llm',
              description: isEn
                ? `${entry.name}: ${mres.models.length} model(s) loaded (${mres.models.slice(0, 5).join(', ')})`
                : `${entry.name}: ${mres.models.length} Modell(e) geladen (${mres.models.slice(0, 5).join(', ')})`,
            });
          } else {
            extraCannotDo = [extraCannotDo, `${entry.name}: ${mres?.message || 'Failed to fetch models'}`].filter(Boolean).join(' ');
          }
        }
      } else if (act.type === 'test_llm_connection') {
        const tres = await testLlmConnection({ host: currentLc.host, port: currentLc.port, localEnabled: currentLc.localEnabled !== false, fallbacks: currentLc.fallbacks });
        const activeTxt = tres?.ok
          ? (isEn ? `Active: ${tres.model_id} (${tres.source})` : `Aktiv: ${tres.model_id} (${tres.source})`)
          : (isEn ? 'No AI server reachable' : 'Kein KI-Server erreichbar');
        executed.push({ kind: 'llm', description: `${isEn ? 'Connection test' : 'Verbindungstest'}: ${activeTxt}` });
      } else if (act.type === 'check_update') {
        try {
          const ures = await handleCheckUpdate();
          if (ures.updateAvailable) {
            executed.push({
              kind: 'update',
              description: isEn
                ? `Update available: v${ures.currentVersion} â†’ v${ures.latestVersion} (${ures.date}) â€” ${ures.notesEn || ures.notesDe}`
                : `Update verfÃ¼gbar: v${ures.currentVersion} â†’ v${ures.latestVersion} (${ures.date}) â€“ ${ures.notesDe || ures.notesEn}`,
            });
            clientActions.push({ type: 'ui_action', uiAction: 'open_panel', panel: 'about' });
          } else {
            executed.push({
              kind: 'update',
              description: isEn
                ? `AntiDottie is up to date (v${ures.currentVersion}, latest online: v${ures.latestVersion}).`
                : `AntiDottie ist aktuell (v${ures.currentVersion}, online: v${ures.latestVersion}).`,
            });
          }
        } catch (err) {
          extraCannotDo = [extraCannotDo, isEn ? `Update check failed: ${err?.message || err}` : `Update-PrÃ¼fung fehlgeschlagen: ${err?.message || err}`].filter(Boolean).join(' ');
        }
      } else if (act.type === 'ack_attention') {
        for (const id of act.taskIds) {
          supervisor.resetTask(id);
          const title = taskById.get(id)?.title || id.slice(0, 8);
          executed.push({
            kind: 'ack',
            id,
            title,
            description: isEn ? `Acknowledged warning on "${title}"` : `Warnung bei â€ž${title}â€œ quittiert`,
          });
        }
      } else if (act.type === 'add_board_task') {
        runStoreHelper('add-task', { project: act.project, title: act.title, priority: act.priority });
        executed.push({
          kind: 'board',
          description: isEn ? `Added to Board (${act.project}): "${act.title}"` : `Zum Board hinzugefÃ¼gt (${act.project}): â€ž${act.title}â€œ`,
        });
      } else if (act.type === 'create_board_project') {
        runStoreHelper('create-project', { name: act.name });
        executed.push({
          kind: 'board',
          description: isEn ? `Created Board project "${act.name}"` : `Board-Projekt â€ž${act.name}â€œ erstellt`,
        });
      } else if (act.type === 'ui_action') {
        clientActions.push(act);
      }
    }

    if (llmConfigChanged) {
      clientActions.push({ type: 'ui_action', uiAction: 'sync_llm_config' });
    }

    const confirmActions = (plan.confirmActions || []).map((ca) => {
      const titles = (ca.taskIds || []).map((id) => taskById.get(id)?.title || id.slice(0, 8));
      let label = ca.label;
      if (!label) {
        const short = titles.length === 1 ? titles[0].slice(0, 36) : `${titles.length} tasks`;
        if (ca.confirmAction === 'archive_tasks') label = isEn ? `ðŸ“¦ Archive ${short}` : `ðŸ“¦ Archivieren: ${short}`;
        else if (ca.confirmAction === 'delete_tasks') label = isEn ? `ðŸ—‘ Delete ${short}` : `ðŸ—‘ LÃ¶schen: ${short}`;
        else if (ca.confirmAction === 'compact_task') label = isEn ? `ðŸ—œ Compact ${short}` : `ðŸ—œ Komprimieren: ${short}`;
        else if (ca.confirmAction === 'spawn_advisor') label = isEn ? `ðŸ¤ Spawn Advisor for ${short}` : `ðŸ¤ Berater starten fÃ¼r ${short}`;
        else if (ca.confirmAction === 'send_message') label = isEn ? `âœ‰ Send message to ${short}` : `âœ‰ Nachricht senden an ${short}`;
      }
      return { ...ca, titles, label };
    });

    const undoToken = storeUndoSteps(undoSteps);

    let summary = plan.summary;
    if (!summary) {
      if (executed.length) {
        summary = isEn
          ? `Applied ${executed.length} AntiDottie action(s).`
          : `${executed.length} AntiDottie-Aktion(en) sofort ausgefÃ¼hrt.`;
      } else if (clientActions.length) {
        summary = isEn ? 'Updated the AntiDottie view.' : 'AntiDottie-Ansicht angepasst.';
      } else if (confirmActions.length) {
        summary = isEn ? 'Ready to execute â€” click below to confirm:' : 'Bereit zur AusfÃ¼hrung â€“ bitte per Klick bestÃ¤tigen:';
      }
    }

    return {
      ok: true,
      by: plan.by || 'heuristic',
      summary,
      cannotDo: [plan.cannotDo, extraCannotDo].filter(Boolean).join(' '),
      executed,
      clientActions,
      confirmActions,
      undoToken,
      canUndo: Boolean(undoToken),
      stateChanged: executed.length > 0,
    };
  }],
  ['POST', '/api/ui/undo', async (d) => {
    const cfg = loadRuntimeConfig();
    let steps = [];
    if (d?.undoToken && commandUndoVault.has(String(d.undoToken))) {
      steps = commandUndoVault.get(String(d.undoToken)).steps || [];
      commandUndoVault.delete(String(d.undoToken));
    } else if (Array.isArray(d?.undoSteps)) {
      steps = d.undoSteps;
    }
    let restored = 0;
    let llmRestored = false;
    for (const s of [...steps].reverse()) {
      if (!s || typeof s !== 'object') continue;
      if (s.kind === 'task' && s.id && s.patch) {
        await supervisor.ensureKnown(String(s.id));
        supervisor.setTask(String(s.id), s.patch);
        restored += 1;
      } else if (s.kind === 'settings' && s.patch) {
        supervisor.updateSettings(s.patch);
        restored += 1;
      } else if (s.kind === 'llm_config' && s.snapshot) {
        saveLlmConfig(cfg.dataDir, s.snapshot, { host: cfg.host, port: cfg.port });
        llmRestored = true;
        restored += 1;
      }
    }
    return { ok: true, restored, llmRestored };
  }],
  ['POST', '/api/ag/suggest-replies', async (d) => {
    const cfg = loadRuntimeConfig();
    const lc = loadLlmConfig(cfg.dataDir, { host: cfg.host, port: cfg.port });
    const useAi = d?.useAi !== false;
    const modelStatus = useAi ? await probeLocalModel(lc.host, lc.port, 1200, lc.fallbacks, { localEnabled: lc.localEnabled !== false }) : null;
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
    return { host: lc.host, port: lc.port, localEnabled: lc.localEnabled !== false, fallbacks: lc.fallbacks, cloudFallback: lc.fallbacks };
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
