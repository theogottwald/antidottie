// Pure-Node local LLM & OpenAI tool-calling runner replacing Python local_runner.py for plugin & sidecar.
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { loadLlmConfig, normalizeBaseUrl, probeLocalModel, reasoningPayloadForLevel, capByModelId, normalizeReasoningLevel } from '../sidecars/antidottie/local_model.mjs';
import * as agClient from './ag_client.mjs';
import { TaskStore } from './task_store.mjs';

const ANTIDOTTIE_PM_SYSTEM_PROMPT = `Du bist AntiDottie, ein praeziser, strukturierter lokaler KI-Projektmanager und Task-Assistent.
Du arbeitest ausschliesslich lokal mit dem aktiven Modell (Standard Port 8080, oder explizit aktiviertem Cloud-Fallback) und den bereitgestellten Projekt-Tools.
Regeln:
1. Nutze fuer alle Projekt- und Aufgaben-Aktionen immer die passenden Tools (create_project, add_task, list_tasks, update_task, complete_task, delete_task, get_project_summary, list_projects).
2. Erfinde niemals Aufgaben-IDs oder Projektdaten — lies bei Bedarf zuerst mit list_projects / list_tasks nach.
3. Halte Antworten uebersichtlich, konkret und praxisnah (mit IDs wie P-1 / T-1, Status und Prioritaet).
4. Always reply in the language of the user's request (English for English prompts, German for German prompts).
5. Antigravity-Tasks (AG): Mit ag_list_tasks siehst du alle AG-Tasks inkl. Status (running/idle), Kontextverbrauch und Ueberwachung. Mit ag_supervise_task weist du Tasks zu (watch, keep_alive, auto_compact, ask_on_stop, spawn_advisor, instructions). Mit ag_compact_task loest du /compact manuell aus, mit ag_start_task startest du neue AG-Tasks, mit ag_send_message schickst du Nachrichten hinein, ag_recent_events zeigt das Protokoll. Zum Seitenleisten-Aufraeumen stehen ag_archive_tasks (beendete nicht-angepinnte Chats archivieren), ag_delete_tasks (endgueltig loeschen) und ag_rename_task (umbenennen) bereit. Du kannst Berechtigungsdialoge von Antigravity NICHT bestaetigen – das macht nur der Benutzer.`;

function resolveHostPortFromCfg(dataDir, hostOverride, portOverride) {
  const fileCfg = loadLlmConfig(dataDir);
  const host = String(
    hostOverride ||
      process.env.ANTIDOTTIE_HOST ||
      process.env.ANTIDOT_HOST ||
      process.env.PM_HOST ||
      fileCfg.host ||
      '127.0.0.1'
  ).trim() || '127.0.0.1';
  const envPort = String(
    process.env.ANTIDOTTIE_PORT ||
      process.env.ANTIDOT_PORT ||
      process.env.PM_PORT ||
      ''
  ).trim();
  const portRaw = portOverride ?? (envPort ? Number.parseInt(envPort, 10) : fileCfg.port);
  const port = Number.isInteger(portRaw) && portRaw >= 1 && portRaw <= 65535 ? portRaw : 8080;
  return { host, port, localEnabled: fileCfg.localEnabled !== false, fallbacks: fileCfg.fallbacks, cloudFallback: fileCfg.fallbacks };
}

export async function probeStatusDict({ dataDir, host = undefined, port = undefined, timeoutMs = 2500 } = {}) {
  const cfg = resolveHostPortFromCfg(dataDir, host, port);
  const status = await probeLocalModel(cfg.host, cfg.port, timeoutMs, cfg.cloudFallback, { localEnabled: cfg.localEnabled !== false });
  const safe = { ...status };
  delete safe.api_key;
  return safe;
}

function reasoningFieldsFor(info) {
  return reasoningPayloadForLevel(
    normalizeReasoningLevel(info.reasoning_level || info.reasoningLevel),
    info.caps || capByModelId(info.model_id, info.base_url),
  ).payload;
}

function postChatCompletions(modelStatus, payload, { timeoutMs = 180000, signal = null } = {}) {
  const baseUrl = normalizeBaseUrl(modelStatus.base_url || `http://${modelStatus.host}:${modelStatus.port}/v1`);
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const err = new Error('Abgebrochen durch Benutzer');
      err.name = 'AbortError';
      reject(err);
      return;
    }
    let url;
    try {
      url = new URL(`${baseUrl}/chat/completions`);
    } catch {
      reject(new Error(`Invalid model URL: ${baseUrl}/chat/completions`));
      return;
    }
    const bodyStr = JSON.stringify(payload);
    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'Content-Length': String(Buffer.byteLength(bodyStr, 'utf8')),
    };
    if (modelStatus.api_key) {
      headers.Authorization = `Bearer ${modelStatus.api_key}`;
    }
    const lib = url.protocol === 'https:' ? https : http;
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      const err = new Error('Abgebrochen durch Benutzer');
      err.name = 'AbortError';
      req.destroy(err);
      reject(err);
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    const cleanup = () => { if (signal) signal.removeEventListener('abort', onAbort); };

    const req = lib.request(
      {
        hostname: url.hostname,
        port: url.port || (url.protocol === 'https:' ? 443 : 80),
        path: `${url.pathname}${url.search}`,
        method: 'POST',
        headers,
        timeout: timeoutMs,
      },
      (res) => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { raw += c; });
        res.on('end', () => {
          cleanup();
          if (settled) return;
          settled = true;
          let parsed = null;
          try { parsed = JSON.parse(raw); } catch { parsed = null; }
          const status = res.statusCode || 0;
          resolve({ status, ok: status >= 200 && status < 300, raw, parsed, baseUrl });
        });
      }
    );
    req.on('timeout', () => {
      cleanup();
      if (settled) return;
      settled = true;
      // Reject directly: req.destroy() would only surface through the 'error'
      // handler, which the settled guard above would now swallow, leaving
      // the Promise pending forever (CONFIRMED-P1 timeout hang).
      const err = new Error(`Zeitueberschreitung nach ${Math.round(timeoutMs / 1000)} s`);
      err.name = 'TimeoutError';
      req.destroy(err);
      reject(err);
    });
    req.on('error', (err) => {
      cleanup();
      if (settled) return;
      settled = true;
      reject(err);
    });
    req.write(bodyStr, 'utf8');
    req.end();
  });
}

export async function askLocalLlm({
  prompt,
  systemPrompt = '',
  dataDir,
  host = undefined,
  port = undefined,
  temperature = 0.2,
  maxTokens = 32768,
  timeoutMs = 180000,
  signal = null,
} = {}) {
  const cfg = resolveHostPortFromCfg(dataDir, host, port);
  const info = await probeLocalModel(cfg.host, cfg.port, 3000, cfg.cloudFallback, { localEnabled: cfg.localEnabled !== false });
  if (!info.enabled) {
    const safe = { ...info };
    delete safe.api_key;
    return safe;
  }

  const messages = [];
  if (String(systemPrompt || '').trim()) {
    messages.push({ role: 'system', content: String(systemPrompt).trim() });
  }
  messages.push({ role: 'user', content: String(prompt || '') });

  let resp;
  try {
    resp = await postChatCompletions(
      info,
      {
        model: info.model_id,
        messages,
        temperature: Number.isFinite(Number(temperature)) ? Number(temperature) : 0.2,
        max_tokens: Math.max(32768, Number(maxTokens) || 32768),
        stream: false,
        ...reasoningFieldsFor(info),
      },
      { timeoutMs, signal }
    );
  } catch (err) {
    return {
      enabled: false,
      status: err?.name === 'AbortError' ? 'CANCELLED' : 'ERROR',
      source: info.source,
      model_id: info.model_id,
      base_url: info.base_url,
      message: `Fehler beim Aufruf des Modells: ${err?.message || err}`,
    };
  }

  if (!resp.ok || !resp.parsed) {
    return {
      enabled: false,
      status: 'ERROR',
      source: info.source,
      model_id: info.model_id,
      base_url: resp.baseUrl,
      message: `Modell antwortete mit HTTP ${resp.status}: ${String(resp.raw || '').slice(0, 220)}`,
    };
  }

  const msg = resp.parsed?.choices?.[0]?.message || {};
  const reasoning = String(msg.reasoning_content || '').trim();
  const content = String(msg.content || '').trim() || reasoning;
  const out = {
    enabled: true,
    status: 'OK',
    source: info.source,
    model_id: info.model_id,
    base_url: resp.baseUrl,
    response: content,
    usage: resp.parsed?.usage || null,
  };
  if (reasoning) out.reasoning = reasoning;
  return out;
}

function sessionFilePath(dataDir, sessionName) {
  const safe = String(sessionName || 'default')
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, '_') || 'default';
  const dir = path.join(path.resolve(String(dataDir)), 'sessions');
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, `${safe}.node.json`);
}

function loadSessionHistory(dataDir, sessionName) {
  if (!sessionName) return [];
  const p = sessionFilePath(dataDir, sessionName);
  if (!fs.existsSync(p)) return [];
  try {
    const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
    if (Array.isArray(raw?.messages)) {
      return raw.messages.filter((m) => m && typeof m === 'object' && m.role && typeof m.content === 'string');
    }
  } catch {}
  return [];
}

function saveSessionHistory(dataDir, sessionName, messages) {
  if (!sessionName) return;
  const p = sessionFilePath(dataDir, sessionName);
  const trimmed = messages.slice(-24);
  const tmp = `${p}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ messages: trimmed }, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, p);
}

function clearSessionHistory(dataDir, sessionName) {
  if (!sessionName) return;
  const p = sessionFilePath(dataDir, sessionName);
  if (fs.existsSync(p)) {
    try { fs.unlinkSync(p); } catch {}
  }
}

function containInsideWorkspace(wsRoot, relInput) {
  const root = path.resolve(wsRoot);
  const candidate = path.resolve(root, String(relInput || '.'));
  const rel = path.relative(root, candidate);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Pfad ausserhalb des Arbeitsbereichs nicht erlaubt: ${relInput}`);
  }
  return candidate;
}

function toolSpec(name, description, properties, required = []) {
  return {
    type: 'function',
    function: {
      name,
      description,
      parameters: {
        type: 'object',
        properties,
        required,
        additionalProperties: false,
      },
    },
  };
}

function buildToolRegistry({ dataDir, includeTaskTools, workspacePath, allowWrite }) {
  const specs = [];
  const handlers = new Map();

  if (includeTaskTools) {
    const store = new TaskStore(dataDir);
    specs.push(
      toolSpec('list_projects', 'List all active local projects with task counts.', {}),
      toolSpec(
        'create_project',
        'Create a new local project (or return it if it already exists).',
        { name: { type: 'string' }, description: { type: 'string' } },
        ['name']
      ),
      toolSpec(
        'list_tasks',
        'List local tasks, optionally filtered by project and status (todo, in_progress, blocked, done).',
        { project: { type: 'string' }, status: { type: 'string' } }
      ),
      toolSpec(
        'add_task',
        'Add a task to a local project. Auto-creates project if missing.',
        {
          project: { type: 'string' },
          title: { type: 'string' },
          priority: { type: 'string', enum: ['low', 'medium', 'high', 'urgent'] },
          due_date: { type: 'string' },
          notes: { type: 'string' },
          parent_id: { type: 'string' },
        },
        ['project', 'title']
      ),
      toolSpec(
        'update_task',
        'Update an existing local task by ID (e.g. T-1).',
        {
          task_id: { type: 'string' },
          status: { type: 'string', enum: ['todo', 'in_progress', 'blocked', 'done'] },
          priority: { type: 'string', enum: ['low', 'medium', 'high', 'urgent'] },
          due_date: { type: 'string' },
          notes: { type: 'string' },
          title: { type: 'string' },
        },
        ['task_id']
      ),
      toolSpec('complete_task', 'Mark a task as done by ID (e.g. T-1).', { task_id: { type: 'string' } }, ['task_id']),
      toolSpec('delete_task', 'Delete a task permanently by ID (e.g. T-1).', { task_id: { type: 'string' } }, ['task_id']),
      toolSpec('get_project_summary', 'Get overall or per-project summary.', { project: { type: 'string' } }),
      toolSpec(
        'ag_list_tasks',
        'List Antigravity tasks with runState, context usage, and supervision flags.',
        { only_managed: { type: 'boolean' }, run_state: { type: 'string' }, query: { type: 'string' } }
      ),
      toolSpec(
        'ag_supervise_task',
        'Update supervision flags for an Antigravity task (watch, keep_alive, auto_compact, ask_on_stop, spawn_advisor, instructions).',
        {
          task_id: { type: 'string' },
          watch: { type: 'boolean' },
          keep_alive: { type: 'boolean' },
          auto_compact: { type: 'boolean' },
          ask_on_stop: { type: 'boolean' },
          spawn_advisor: { type: 'boolean' },
          instructions: { type: 'string' },
        },
        ['task_id']
      ),
      toolSpec(
        'ag_compact_task',
        'Safely compact an Antigravity task via /compact.',
        { task_id: { type: 'string' }, continue_after: { type: 'boolean' } },
        ['task_id']
      ),
      toolSpec(
        'ag_start_task',
        'Start a new Antigravity task (flash_lite, flash, pro).',
        {
          prompt: { type: 'string' },
          title: { type: 'string' },
          model: { type: 'string' },
          keep_alive: { type: 'boolean' },
        },
        ['prompt']
      ),
      toolSpec(
        'ag_send_message',
        'Send a user message into an Antigravity task.',
        { task_id: { type: 'string' }, message: { type: 'string' } },
        ['task_id', 'message']
      ),
      toolSpec(
        'ag_recent_events',
        'Show recent supervisor events.',
        { limit: { type: 'integer' }, task_id: { type: 'string' } }
      ),
      toolSpec(
        'ag_archive_tasks',
        'Archive finished/unpinned Antigravity conversations from the left sidebar (keeps transcripts).',
        { ids: { type: 'array', items: { type: 'string' } } },
        ['ids']
      ),
      toolSpec(
        'ag_delete_tasks',
        'Permanently delete Antigravity conversations and their history (only when explicitly requested).',
        { ids: { type: 'array', items: { type: 'string' } } },
        ['ids']
      ),
      toolSpec(
        'ag_rename_task',
        'Rename an Antigravity conversation in the sidebar.',
        { task_id: { type: 'string' }, title: { type: 'string' } },
        ['task_id', 'title']
      )
    );

    handlers.set('list_projects', async () => store.listProjects());
    handlers.set('create_project', async (a) => ({ ok: true, project: store.createProject(a.name, a.description || '') }));
    handlers.set('list_tasks', async (a) => store.listTasks(a.project || '', a.status || ''));
    handlers.set('add_task', async (a) => ({ ok: true, task: store.addTask(a) }));
    handlers.set('update_task', async (a) => ({ ok: true, task: store.updateTask(a) }));
    handlers.set('complete_task', async (a) => ({ ok: true, task: store.completeTask(a.task_id) }));
    handlers.set('delete_task', async (a) => ({ ok: true, deleted: store.deleteTask(a.task_id) }));
    handlers.set('get_project_summary', async (a) => store.getSummary(a.project || ''));

    handlers.set('ag_list_tasks', async (a) => agClient.listTasks({ ...a, dataDir }));
    handlers.set('ag_supervise_task', async (a) => agClient.superviseTask({ ...a, source: 'sdk', dataDir }));
    handlers.set('ag_compact_task', async (a) => agClient.compactTask({ ...a, source: 'sdk', dataDir }));
    handlers.set('ag_start_task', async (a) => agClient.startTask({ ...a, source: 'sdk', dataDir }));
    handlers.set('ag_send_message', async (a) => agClient.sendMessage({ ...a, source: 'sdk', dataDir }));
    handlers.set('ag_recent_events', async (a) => agClient.recentEvents({ ...a, dataDir }));
    handlers.set('ag_archive_tasks', async (a) => agClient.archiveTasks({ ids: a.ids || [], source: 'sdk', dataDir }));
    handlers.set('ag_delete_tasks', async (a) => agClient.deleteTasks({ ids: a.ids || [], source: 'sdk', dataDir }));
    handlers.set('ag_rename_task', async (a) => agClient.renameTask({ task_id: a.task_id, title: a.title, source: 'sdk', dataDir }));
  }

  const wsTrim = String(workspacePath || '').trim();
  if (wsTrim) {
    const wsRoot = path.resolve(wsTrim);
    specs.push(
      toolSpec(
        'list_dir',
        'List files and subdirectories inside the configured workspace directory.',
        { relative_path: { type: 'string', description: 'Subdirectory relative to workspace root (default ".")' } }
      ),
      toolSpec(
        'read_file',
        'Read UTF-8 text lines from a file inside the configured workspace.',
        {
          relative_path: { type: 'string' },
          start_line: { type: 'integer' },
          end_line: { type: 'integer' },
        },
        ['relative_path']
      ),
      toolSpec(
        'search_files',
        'Search for a text substring inside files of the configured workspace.',
        { query: { type: 'string' }, relative_path: { type: 'string' }, max_hits: { type: 'integer' } },
        ['query']
      )
    );

    handlers.set('list_dir', async (a) => {
      const target = containInsideWorkspace(wsRoot, a.relative_path || '.');
      const entries = fs.readdirSync(target, { withFileTypes: true }).slice(0, 200);
      return {
        path: target,
        entries: entries.map((e) => ({ name: e.name, type: e.isDirectory() ? 'dir' : 'file' })),
      };
    });
    handlers.set('read_file', async (a) => {
      const target = containInsideWorkspace(wsRoot, a.relative_path);
      const raw = fs.readFileSync(target, 'utf8');
      const lines = raw.split(/\r?\n/);
      const start = Math.max(1, Number.parseInt(a.start_line, 10) || 1);
      const end = Math.min(lines.length, Number.parseInt(a.end_line, 10) || Math.min(lines.length, start + 249));
      const slice = lines.slice(start - 1, end).map((ln, idx) => `${start + idx}: ${ln}`).join('\n');
      return { path: target, total_lines: lines.length, start_line: start, end_line: end, content: slice.slice(0, 32000) };
    });
    handlers.set('search_files', async (a) => {
      const q = String(a.query || '');
      if (!q) return { hits: [] };
      const root = containInsideWorkspace(wsRoot, a.relative_path || '.');
      const maxHits = Math.max(1, Math.min(Number.parseInt(a.max_hits, 10) || 40, 100));
      const hits = [];
      const walk = (dir) => {
        if (hits.length >= maxHits) return;
        let items = [];
        try { items = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
        for (const item of items) {
          if (hits.length >= maxHits) break;
          if (item.name === 'node_modules' || item.name === '.git' || item.name === '.venv') continue;
          const full = path.join(dir, item.name);
          if (item.isDirectory()) {
            walk(full);
          } else if (item.isFile()) {
            try {
              const st = fs.statSync(full);
              if (st.size > 512 * 1024) continue;
              const txt = fs.readFileSync(full, 'utf8');
              const lines = txt.split(/\r?\n/);
              for (let i = 0; i < lines.length && hits.length < maxHits; i += 1) {
                if (lines[i].includes(q)) {
                  hits.push({ file: path.relative(wsRoot, full), line: i + 1, text: lines[i].slice(0, 200) });
                }
              }
            } catch {}
          }
        }
      };
      walk(root);
      return { hits };
    });

    if (allowWrite) {
      specs.push(
        toolSpec(
          'write_file',
          'Create or overwrite a UTF-8 file inside the configured workspace.',
          { relative_path: { type: 'string' }, content: { type: 'string' } },
          ['relative_path', 'content']
        ),
        toolSpec(
          'edit_file',
          'Replace an exact target substring inside an existing file in the configured workspace.',
          { relative_path: { type: 'string' }, target: { type: 'string' }, replacement: { type: 'string' } },
          ['relative_path', 'target', 'replacement']
        )
      );
      handlers.set('write_file', async (a) => {
        const target = containInsideWorkspace(wsRoot, a.relative_path);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, String(a.content ?? ''), 'utf8');
        return { ok: true, path: path.relative(wsRoot, target) };
      });
      handlers.set('edit_file', async (a) => {
        const target = containInsideWorkspace(wsRoot, a.relative_path);
        const orig = fs.readFileSync(target, 'utf8');
        const needle = String(a.target || '');
        if (!needle || !orig.includes(needle)) {
          throw new Error('Target substring not found in file.');
        }
        const updated = orig.replace(needle, String(a.replacement ?? ''));
        fs.writeFileSync(target, updated, 'utf8');
        return { ok: true, path: path.relative(wsRoot, target) };
      });
    }
  }

  return { specs, handlers };
}

export async function runAgentTask({
  prompt,
  dataDir,
  host = undefined,
  port = undefined,
  workspacePath = '',
  allowWrite = false,
  sessionName = '',
  resetSession = false,
  includeTaskTools = false,
  extraSystemInstructions = '',
  temperature = 0.2,
  maxTokens = 32768,
  timeoutMs = 180000,
  signal = null,
  onProgress = null,
} = {}) {
  const cfg = resolveHostPortFromCfg(dataDir, host, port);
  const info = await probeLocalModel(cfg.host, cfg.port, 3000, cfg.cloudFallback, { localEnabled: cfg.localEnabled !== false });
  if (!info.enabled) {
    const safe = { ...info };
    delete safe.api_key;
    return safe;
  }

  if (sessionName && resetSession) {
    clearSessionHistory(dataDir, sessionName);
  }
  const prior = loadSessionHistory(dataDir, sessionName);
  const { specs, handlers } = buildToolRegistry({ dataDir, includeTaskTools, workspacePath, allowWrite });

  const sysParts = [];
  if (includeTaskTools) sysParts.push(ANTIDOTTIE_PM_SYSTEM_PROMPT);
  if (String(extraSystemInstructions || '').trim()) sysParts.push(String(extraSystemInstructions).trim());
  if (workspacePath && String(workspacePath).trim()) {
    sysParts.push(
      `Workspace root: ${path.resolve(String(workspacePath).trim())}. File writes allowed: ${Boolean(allowWrite)}.`
    );
  }
  if (!sysParts.length) {
    sysParts.push(
      'Du bist AntiDottie, ein praeziser lokaler KI-Assistent. Erledige Aufgaben direkt, sachlich und verlaesslich.'
    );
  }

  const messages = [{ role: 'system', content: sysParts.join('\n\n') }, ...prior, { role: 'user', content: String(prompt || '') }];
  let toolCallsCount = 0;
  let useTools = specs.length > 0;
  let finalText = '';
  let lastUsage = null;
  let baseUrl = info.base_url;

  for (let round = 0; round < 8; round += 1) {
    if (signal?.aborted) {
      throw new Error('Abgebrochen durch Benutzer');
    }
    const effectiveMaxTokens = Math.max(32768, Number(maxTokens) || 32768);
    const payload = {
      model: info.model_id,
      messages,
      temperature,
      max_tokens: effectiveMaxTokens,
      stream: false,
      ...reasoningFieldsFor(info),
    };
    if (useTools && specs.length) {
      payload.tools = specs;
      payload.tool_choice = 'auto';
    }

    let resp = await postChatCompletions(info, payload, { timeoutMs, signal });
    baseUrl = resp.baseUrl;

    // Fallback for local servers / models that reject OpenAI tools parameter
    if (!resp.ok && useTools && (resp.status === 400 || resp.status === 422)) {
      useTools = false;
      if (includeTaskTools) {
        try {
          const store = new TaskStore(dataDir);
          messages[0] = {
            role: 'system',
            content: `${messages[0].content}\n\nAktueller lokaler Projektstand (Read-Only Fallback):\n${JSON.stringify(store.getSummary(), null, 2)}`,
          };
        } catch {}
      }
      const retryPayload = { model: info.model_id, messages, temperature, max_tokens: effectiveMaxTokens, stream: false, ...reasoningFieldsFor(info) };
      resp = await postChatCompletions(info, retryPayload, { timeoutMs, signal });
      baseUrl = resp.baseUrl;
    }

    if (!resp.ok || !resp.parsed) {
      return {
        enabled: false,
        status: 'ERROR',
        source: info.source,
        model_id: info.model_id,
        base_url: baseUrl,
        message: `Modell antwortete mit HTTP ${resp.status}: ${String(resp.raw || '').slice(0, 220)}`,
      };
    }

    lastUsage = resp.parsed?.usage || lastUsage;
    const msg = resp.parsed?.choices?.[0]?.message || {};
    const toolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];

    if (!toolCalls.length) {
      finalText = String(msg.content || '').trim() || String(msg.reasoning_content || '').trim();
      break;
    }

    messages.push({
      role: 'assistant',
      content: msg.content || '',
      tool_calls: toolCalls,
    });

    for (const tc of toolCalls) {
      const fnName = String(tc?.function?.name || '');
      const rawArgs = tc?.function?.arguments || '{}';
      let args = {};
      try {
        args = typeof rawArgs === 'string' ? JSON.parse(rawArgs || '{}') : (rawArgs || {});
      } catch {
        args = {};
      }
      toolCallsCount += 1;
      if (typeof onProgress === 'function') {
        onProgress(`[Tool] ${fnName}(${JSON.stringify(args)})\n`);
      }
      let resultObj;
      try {
        const handler = handlers.get(fnName);
        if (!handler) throw new Error(`Unbekanntes Tool: ${fnName}`);
        resultObj = await handler(args);
      } catch (err) {
        resultObj = { ok: false, error: err?.message || String(err) };
      }
      messages.push({
        role: 'tool',
        tool_call_id: String(tc?.id || `call_${toolCallsCount}`),
        content: JSON.stringify(resultObj),
      });
    }
  }

  if (sessionName && finalText) {
    const updatedHistory = [...prior, { role: 'user', content: String(prompt || '') }, { role: 'assistant', content: finalText }];
    saveSessionHistory(dataDir, sessionName, updatedHistory);
  }

  if (typeof onProgress === 'function' && finalText) {
    onProgress(finalText);
  }

  return {
    enabled: true,
    status: 'OK',
    source: info.source,
    model_id: info.model_id,
    base_url: baseUrl,
    response: finalText,
    tool_calls_count: toolCallsCount,
    usage: lastUsage,
  };
}
