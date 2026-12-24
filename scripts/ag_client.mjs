// Pure-Node client for the AntiDottie Antigravity (AG) supervisor sidecar (port of ag_tools.py).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const STALE_AFTER_SEC = 180;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function readSnapshot(dataDir) {
  const dir = path.resolve(String(dataDir));
  const snapPath = path.join(dir, 'ag_snapshot.json');
  if (!fs.existsSync(snapPath)) {
    return {
      ok: false,
      error:
        'Noch kein Antigravity-Snapshot vorhanden. Das AntiDottie-Sidecar muss in Antigravity laufen (Plugin installiert, Antigravity gestartet).',
    };
  }
  let snap;
  try {
    snap = JSON.parse(fs.readFileSync(snapPath, 'utf8'));
  } catch (err) {
    return { ok: false, error: `Snapshot nicht lesbar: ${err.message}` };
  }
  snap.ok = true;
  if (snap.updatedAt) {
    const updatedMs = Date.parse(String(snap.updatedAt));
    if (Number.isFinite(updatedMs)) {
      const age = Math.floor((Date.now() - updatedMs) / 1000);
      snap.age_sec = age;
      if (age > STALE_AFTER_SEC) {
        snap.warning = `Snapshot ist ${age} s alt – das AntiDottie-Sidecar in Antigravity laeuft wahrscheinlich nicht.`;
      }
    }
  }
  return snap;
}

export function listTasks({
  only_managed = false,
  run_state = '',
  query = '',
  limit = 40,
  dataDir,
} = {}) {
  const snap = readSnapshot(dataDir);
  if (!snap.ok) return snap;
  let tasks = Array.isArray(snap.tasks) ? [...snap.tasks] : [];
  if (only_managed) {
    tasks = tasks.filter(
      (t) => t.watch || t.keepAlive || t.autoCompact || t.askOnStop || t.spawnAdvisor
    );
  }
  const rs = String(run_state || '').trim().toLowerCase();
  if (rs) {
    tasks = tasks.filter((t) => String(t.runState || '').toLowerCase() === rs);
  }
  const q = String(query || '').trim().toLowerCase();
  if (q) {
    tasks = tasks.filter(
      (t) =>
        String(t.title || '').toLowerCase().includes(q) ||
        String(t.id || '').toLowerCase().includes(q)
    );
  }
  const capped = Math.max(1, Math.min(Number.parseInt(limit, 10) || 40, 200));
  const out = {
    ok: true,
    available: snap.available,
    reason: snap.reason || '',
    settings: snap.settings || {},
    counts: snap.counts || {},
    availableModels: snap.availableModels || [],
    tasks: tasks.slice(0, capped),
  };
  if (snap.warning) out.warning = snap.warning;
  return out;
}

export async function submitCommand(cmd, { waitSec = 30, dataDir } = {}) {
  const dir = path.resolve(String(dataDir));
  const outbox = path.join(dir, 'ag_outbox');
  fs.mkdirSync(outbox, { recursive: true });
  const cmdId = crypto.randomBytes(8).toString('hex');
  const payload = { ...cmd, id: cmdId };
  const tmpPath = path.join(outbox, `${cmdId}.tmp`);
  const reqPath = path.join(outbox, `${cmdId}.json`);
  const resultPath = path.join(outbox, `${cmdId}.result.json`);
  fs.writeFileSync(tmpPath, JSON.stringify(payload), 'utf8');
  fs.renameSync(tmpPath, reqPath);

  const deadline = Date.now() + waitSec * 1000;
  while (Date.now() < deadline) {
    if (fs.existsSync(resultPath)) {
      let result;
      try {
        result = JSON.parse(fs.readFileSync(resultPath, 'utf8'));
      } catch {
        await sleep(200);
        continue;
      }
      try {
        fs.unlinkSync(resultPath);
      } catch {}
      return result;
    }
    await sleep(250);
  }
  return {
    ok: false,
    error:
      'Keine Antwort vom AntiDottie-Sidecar. Laeuft Antigravity mit dem installierten AntiDottie-Plugin? Der Befehl bleibt in der Warteschlange und wird ausgefuehrt, sobald das Sidecar laeuft.',
  };
}

export async function superviseTask({
  task_id,
  watch = null,
  keep_alive = null,
  auto_compact = null,
  ask_on_stop = null,
  spawn_advisor = null,
  compact_unit = null,
  compact_value = null,
  instructions = null,
  source = 'mcp',
  dataDir,
} = {}) {
  const cmd = { type: 'supervise', taskId: String(task_id || ''), source };
  if (watch !== null && watch !== undefined) cmd.watch = Boolean(watch);
  if (keep_alive !== null && keep_alive !== undefined) cmd.keepAlive = Boolean(keep_alive);
  if (auto_compact !== null && auto_compact !== undefined) cmd.autoCompact = Boolean(auto_compact);
  if (ask_on_stop !== null && ask_on_stop !== undefined) cmd.askOnStop = Boolean(ask_on_stop);
  if (spawn_advisor !== null && spawn_advisor !== undefined) cmd.spawnAdvisor = Boolean(spawn_advisor);
  if (compact_unit !== null && compact_unit !== undefined) cmd.compactUnit = String(compact_unit);
  if (compact_value !== null && compact_value !== undefined) cmd.compactValue = Number.parseInt(compact_value, 10);
  if (instructions !== null && instructions !== undefined) cmd.instructions = String(instructions);
  return submitCommand(cmd, { waitSec: 15, dataDir });
}

export async function compactTask({
  task_id,
  continue_after = null,
  focus_instructions = '',
  force_rollover = false,
  archive_previous = null,
  source = 'mcp',
  dataDir,
} = {}) {
  const cmd = { type: 'compact', taskId: String(task_id || ''), source };
  if (continue_after !== null && continue_after !== undefined) cmd.continueAfter = Boolean(continue_after);
  if (focus_instructions) cmd.focusInstructions = String(focus_instructions);
  if (force_rollover) cmd.forceRollover = true;
  if (archive_previous !== null && archive_previous !== undefined) cmd.archivePrevious = Boolean(archive_previous);
  return submitCommand(cmd, { waitSec: 60, dataDir });
}

export async function askTask({ task_id, message = '', source = 'mcp', dataDir } = {}) {
  return submitCommand(
    { type: 'ask', taskId: String(task_id || ''), message: String(message || ''), source },
    { waitSec: 45, dataDir }
  );
}

export async function spawnAdvisor({ task_id, model = '', reason = '', source = 'mcp', dataDir } = {}) {
  return submitCommand(
    {
      type: 'advisor',
      taskId: String(task_id || ''),
      model: String(model || ''),
      reason: String(reason || ''),
      source,
    },
    { waitSec: 60, dataDir }
  );
}

export async function startTask({
  prompt,
  title = '',
  model = 'flash',
  watch = true,
  keep_alive = false,
  ask_on_stop = false,
  spawn_advisor = false,
  instructions = '',
  source = 'mcp',
  dataDir,
} = {}) {
  return submitCommand(
    {
      type: 'start',
      prompt: String(prompt || ''),
      title: String(title || ''),
      model: String(model || 'flash'),
      watch: Boolean(watch),
      keepAlive: Boolean(keep_alive),
      askOnStop: Boolean(ask_on_stop),
      spawnAdvisor: Boolean(spawn_advisor),
      instructions: String(instructions || ''),
      source,
    },
    { waitSec: 60, dataDir }
  );
}

export async function sendMessage({ task_id, message, source = 'mcp', dataDir } = {}) {
  return submitCommand(
    { type: 'send', taskId: String(task_id || ''), message: String(message || ''), source },
    { waitSec: 45, dataDir }
  );
}

export function recentEvents({ limit = 20, task_id = '', dataDir } = {}) {
  const snap = readSnapshot(dataDir);
  if (!snap.ok) return snap;
  let events = Array.isArray(snap.events) ? [...snap.events] : [];
  if (task_id) {
    events = events.filter((e) => e.id === task_id);
  }
  const capped = Math.max(1, Math.min(Number.parseInt(limit, 10) || 20, 100));
  return { ok: true, events: events.slice(0, capped) };
}

export async function swarmStart({
  goal,
  title = '',
  workspace_path = '',
  main_model = 'pro',
  worker_model = 'flash',
  max_parallel = 4,
  max_waves = 3,
  auto_next_wave = true,
  auto_archive_workers = true,
  instructions = '',
  subtasks = null,
  source = 'mcp',
  dataDir,
} = {}) {
  const cmd = {
    type: 'swarm_start',
    goal: String(goal || ''),
    title: String(title || ''),
    workspacePath: String(workspace_path || ''),
    mainModel: String(main_model || 'pro'),
    workerModel: String(worker_model || 'flash'),
    maxParallel: Number.parseInt(max_parallel, 10) || 4,
    maxWaves: Number.parseInt(max_waves, 10) || 3,
    autoNextWave: Boolean(auto_next_wave),
    autoArchiveWorkers: Boolean(auto_archive_workers),
    instructions: String(instructions || ''),
    source,
  };
  if (Array.isArray(subtasks) && subtasks.length) cmd.subtasks = subtasks;
  return submitCommand(cmd, { waitSec: 90, dataDir });
}

export function swarmStatus({ swarm_id = '', dataDir } = {}) {
  const snap = readSnapshot(dataDir);
  if (!snap.ok) return snap;
  const swView = snap.swarms || {};
  let swarms = Array.isArray(swView.swarms) ? [...swView.swarms] : [];
  if (!swarms.length) {
    const swFile = path.join(path.resolve(String(dataDir)), 'swarms.json');
    if (fs.existsSync(swFile)) {
      try {
        const raw = JSON.parse(fs.readFileSync(swFile, 'utf8'));
        if (Array.isArray(raw.swarms)) swarms = raw.swarms;
      } catch {
        swarms = [];
      }
    }
  }
  if (swarm_id) {
    const hit = swarms.find((s) => s.id === swarm_id);
    if (!hit) return { ok: false, error: `Swarm '${swarm_id}' not found.` };
    return { ok: true, swarm: hit };
  }
  return {
    ok: true,
    counts: swView.counts || { total: swarms.length },
    swarms,
  };
}

export async function swarmStop({ swarm_id, archive_workers = true, source = 'mcp', dataDir } = {}) {
  return submitCommand(
    {
      type: 'swarm_stop',
      swarmId: String(swarm_id || ''),
      archiveWorkers: Boolean(archive_workers),
      source,
    },
    { waitSec: 45, dataDir }
  );
}

export async function renameTask({ task_id, title, source = 'mcp', dataDir } = {}) {
  return submitCommand(
    {
      type: 'rename',
      taskId: String(task_id || ''),
      title: String(title || ''),
      source,
    },
    { waitSec: 30, dataDir }
  );
}

export async function archiveTasks({ ids = [], source = 'mcp', dataDir } = {}) {
  return submitCommand(
    {
      type: 'archive',
      ids: Array.isArray(ids) ? ids.map((x) => String(x || '')) : [],
      source,
    },
    { waitSec: 60, dataDir }
  );
}

export async function deleteTasks({ ids = [], source = 'mcp', dataDir } = {}) {
  return submitCommand(
    {
      type: 'delete',
      ids: Array.isArray(ids) ? ids.map((x) => String(x || '')) : [],
      source,
    },
    { waitSec: 60, dataDir }
  );
}
