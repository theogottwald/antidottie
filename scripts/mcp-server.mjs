#!/usr/bin/env node
// AntiDottie Pure-Node stdio MCP server exposing 23 local LLM, project board & Antigravity supervisor tools.
import readline from 'node:readline';
import * as agClient from './ag_client.mjs';
import { askLocalLlm, probeStatusDict, runAgentTask } from './local_runner.mjs';
import { readPluginVersion, resolvePluginRoot, resolveRuntimeConfig } from './runtime_paths.mjs';
import { TaskStore } from './task_store.mjs';

const PLUGIN_ROOT = resolvePluginRoot(import.meta.url);
const SUPPORTED_PROTOCOL_VERSIONS = ['2025-03-26', '2024-11-05'];

function parseCliDataDir(argv) {
  for (let i = 2; i < argv.length; i += 1) {
    if (argv[i] === '--data-dir' && i + 1 < argv.length) {
      return argv[i + 1];
    }
    if (argv[i].startsWith('--data-dir=')) {
      return argv[i].slice('--data-dir='.length);
    }
  }
  return '';
}

const CLI_DATA_DIR = parseCliDataDir(process.argv);
const SERVER_INFO = {
  name: 'antidottie',
  version: readPluginVersion(PLUGIN_ROOT),
};

function toolDefs() {
  return [
    {
      name: 'local_model_status',
      description:
        'Check configured local OpenAI-compatible server (default http://127.0.0.1:8080/v1/models) live for AntiDottie. Returns ACTIVE with model_id or DISABLED when no local loaded/awake model is running.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
    {
      name: 'ask_local_model',
      description:
        'Send a fast single-turn prompt to whatever local OpenAI-compatible model is running on the configured port (or enabled Cloud Fallback). Disabled when offline.',
      inputSchema: {
        type: 'object',
        properties: {
          prompt: { type: 'string', description: 'Prompt for the local model.' },
          system_prompt: { type: 'string', description: 'Optional system instruction.' },
          temperature: { type: 'number', description: 'Sampling temperature (default 0.2).' },
        },
        required: ['prompt'],
        additionalProperties: false,
      },
    },
    {
      name: 'run_local_task',
      description:
        'Run an autonomous local-LLM tool-calling task on the configured Port-8080 model (optionally scoped to workspace_path; read-only unless allow_write=true). Disabled when offline.',
      inputSchema: {
        type: 'object',
        properties: {
          prompt: { type: 'string', description: 'Task instructions for the local agent.' },
          workspace_path: { type: 'string', description: 'Optional directory path for workspace inspection.' },
          allow_write: { type: 'boolean', description: 'Allow file create/edit inside workspace_path (default false).' },
          reset_session: { type: 'boolean', description: 'Start a fresh session (default false).' },
        },
        required: ['prompt'],
        additionalProperties: false,
      },
    },
    {
      name: 'pm_ask',
      description:
        'Ask the persistent local AntiDottie Project Manager agent (running on the local Port-8080 model) to plan, break down, query, or update projects and tasks in projects.json.',
      inputSchema: {
        type: 'object',
        properties: {
          prompt: { type: 'string', description: 'Project management instruction in natural language.' },
          reset_session: { type: 'boolean', description: 'Reset AntiDottie Project Manager conversation history.' },
        },
        required: ['prompt'],
        additionalProperties: false,
      },
    },
    {
      name: 'pm_list_projects',
      description: 'List all local projects from projects.json.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
    {
      name: 'pm_create_project',
      description: 'Create a new local project in projects.json + PROJECTS.md.',
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          description: { type: 'string' },
        },
        required: ['name'],
        additionalProperties: false,
      },
    },
    {
      name: 'pm_list_tasks',
      description: 'List tasks from projects.json, optionally filtered by project and status.',
      inputSchema: {
        type: 'object',
        properties: {
          project: { type: 'string' },
          status: { type: 'string', enum: ['todo', 'in_progress', 'blocked', 'done'] },
        },
        additionalProperties: false,
      },
    },
    {
      name: 'pm_add_task',
      description: 'Add a task to a local project in projects.json + PROJECTS.md.',
      inputSchema: {
        type: 'object',
        properties: {
          project: { type: 'string' },
          title: { type: 'string' },
          priority: { type: 'string', enum: ['low', 'medium', 'high', 'urgent'] },
          due_date: { type: 'string', description: 'Optional YYYY-MM-DD' },
          notes: { type: 'string' },
          parent_id: { type: 'string' },
        },
        required: ['project', 'title'],
        additionalProperties: false,
      },
    },
    {
      name: 'pm_update_task',
      description: 'Update an existing task by ID (e.g. T-1).',
      inputSchema: {
        type: 'object',
        properties: {
          task_id: { type: 'string' },
          status: { type: 'string', enum: ['todo', 'in_progress', 'blocked', 'done'] },
          priority: { type: 'string', enum: ['low', 'medium', 'high', 'urgent'] },
          due_date: { type: 'string' },
          notes: { type: 'string' },
          title: { type: 'string' },
        },
        required: ['task_id'],
        additionalProperties: false,
      },
    },
    {
      name: 'pm_complete_task',
      description: 'Mark a task as done by ID (e.g. T-1).',
      inputSchema: {
        type: 'object',
        properties: { task_id: { type: 'string' } },
        required: ['task_id'],
        additionalProperties: false,
      },
    },
    {
      name: 'pm_delete_task',
      description: 'Delete a task permanently by ID (e.g. T-1).',
      inputSchema: {
        type: 'object',
        properties: { task_id: { type: 'string' } },
        required: ['task_id'],
        additionalProperties: false,
      },
    },
    {
      name: 'pm_summary',
      description: 'Get overall or per-project summary and Markdown file path.',
      inputSchema: {
        type: 'object',
        properties: { project: { type: 'string' } },
        additionalProperties: false,
      },
    },
    {
      name: 'ag_list_tasks',
      description:
        'List Antigravity (AG) tasks/conversations with run state (running/idle) and AntiDottie supervision flags (watch, keepAlive, instructions, status). Reads the live snapshot of the AntiDottie sidecar running inside Antigravity.',
      inputSchema: {
        type: 'object',
        properties: {
          only_managed: { type: 'boolean', description: 'Only tasks AntiDottie watches / keeps running.' },
          run_state: { type: 'string', description: 'Optional filter: running or idle.' },
          query: { type: 'string', description: 'Optional text filter on title or id.' },
          limit: { type: 'integer', description: 'Max results (default 40).' },
        },
        additionalProperties: false,
      },
    },
    {
      name: 'ag_supervise_task',
      description:
        'Assign an Antigravity task to AntiDottie: watch it, keep it running when it stops, autocompact (/compact) when context exceeds a limit, ask what went wrong on stop (ask_on_stop), and/or spawn a new Gemini Advisor task (spawn_advisor) to read its transcript & discuss with it.',
      inputSchema: {
        type: 'object',
        properties: {
          task_id: { type: 'string', description: 'AG conversation id (UUID) from ag_list_tasks.' },
          watch: { type: 'boolean' },
          keep_alive: { type: 'boolean', description: 'Auto-continue the task when it stops before it is finished.' },
          auto_compact: { type: 'boolean', description: 'Send /compact when context exceeds threshold.' },
          ask_on_stop: { type: 'boolean', description: 'Ask the task what went wrong / is open when it stops, then decide.' },
          spawn_advisor: { type: 'boolean', description: 'Start a new Gemini Advisor task to read its transcript and discuss with it.' },
          compact_unit: { type: 'string', description: "Threshold unit: '' (global default), 'percent', or 'tokens'." },
          compact_value: { type: 'integer', description: 'Threshold value (10..99 for %, or token count like 400000).' },
          instructions: { type: 'string', description: 'Detailed instructions used for follow-up messages.' },
        },
        required: ['task_id'],
        additionalProperties: false,
      },
    },
    {
      name: 'ag_compact_task',
      description:
        'Compact an Antigravity task safely without interrupting it: queues if running; performs Smart Checkpoint Rollover into a fresh continuation chat in the same project/model when idle (or arms an in-place ~512K native checkpoint guard when live /swarm workers or subagents are attached). Never sends literal "/compact" as plain chat text.',
      inputSchema: {
        type: 'object',
        properties: {
          task_id: { type: 'string' },
          continue_after: { type: 'boolean', description: 'Automatically continue working after compaction finishes.' },
          focus_instructions: { type: 'string', description: 'Optional focus note highlighting what to emphasize in the continuation checkpoint.' },
          force_rollover: { type: 'boolean', description: 'Force Smart Checkpoint Rollover even if subagents/swarm bindings were detected.' },
          archive_previous: { type: 'boolean', description: 'Archive the superseded chat after rollover (default follows supervisor setting).' },
        },
        required: ['task_id'],
        additionalProperties: false,
      },
    },
    {
      name: 'ag_ask_task',
      description: 'Ask a stopped Antigravity task what went wrong, what is blocking it, and what it needs next.',
      inputSchema: {
        type: 'object',
        properties: {
          task_id: { type: 'string', description: 'AG conversation id (UUID).' },
          message: { type: 'string', description: 'Optional custom diagnostic question.' },
        },
        required: ['task_id'],
        additionalProperties: false,
      },
    },
    {
      name: 'ag_spawn_advisor',
      description:
        "Start a new Gemini Advisor task in Antigravity and instruct it to read target task_id's transcript and discuss/coordinate directly with it via ag_send_message.",
      inputSchema: {
        type: 'object',
        properties: {
          task_id: { type: 'string', description: 'Target AG conversation id (UUID) to analyze and advise.' },
          model: { type: 'string', description: "Tier alias (pro | flash | flash_lite) or detected Gemini model ID (default '' = global setting)." },
          reason: { type: 'string', description: 'Optional reason or hint for the advisor.' },
        },
        required: ['task_id'],
        additionalProperties: false,
      },
    },
    {
      name: 'ag_start_task',
      description:
        "Start a NEW Antigravity task (conversation) and let AntiDottie watch it. Requires supervisor mode 'Steuern'. Models are Gemini tiers: flash_lite, flash, pro.",
      inputSchema: {
        type: 'object',
        properties: {
          prompt: { type: 'string', description: 'Full task description for the AG agent.' },
          title: { type: 'string' },
          model: { type: 'string', description: 'Tier alias (flash_lite | flash | pro) or detected Gemini model ID (default flash).' },
          watch: { type: 'boolean', description: 'Default true.' },
          keep_alive: { type: 'boolean' },
          ask_on_stop: { type: 'boolean' },
          spawn_advisor: { type: 'boolean' },
          instructions: { type: 'string' },
        },
        required: ['prompt'],
        additionalProperties: false,
      },
    },
    {
      name: 'ag_send_message',
      description:
        "Send a message into an Antigravity task as the user (resumes an idle task). Requires supervisor mode 'Steuern'. AntiDottie cannot approve Antigravity tool-permission dialogs; those stay with the user.",
      inputSchema: {
        type: 'object',
        properties: {
          task_id: { type: 'string' },
          message: { type: 'string' },
        },
        required: ['task_id', 'message'],
        additionalProperties: false,
      },
    },
    {
      name: 'ag_supervisor_events',
      description: 'Recent supervisor events: assigned, running, stopped, finished, nudge (auto-continue), attention, message.',
      inputSchema: {
        type: 'object',
        properties: {
          limit: { type: 'integer' },
          task_id: { type: 'string' },
        },
        additionalProperties: false,
      },
    },
    {
      name: 'ag_swarm_start',
      description:
        'Start a multi-wave Agent Swarm: starts a Main Coordinator Task, breaks down a ToDo Target into parallel subtasks, spawns parallel Gemini worker tasks, waits until all finish, automatically closes/archives completed subtasks, collects results into the Main Task, and optionally launches follow-up waves.',
      inputSchema: {
        type: 'object',
        properties: {
          goal: { type: 'string', description: 'Full ToDo Target to break down and execute.' },
          title: { type: 'string' },
          workspace_path: { type: 'string' },
          max_parallel: { type: 'integer', description: '1..8 parallel workers per wave (default 4).' },
          max_waves: { type: 'integer', description: '1..10 max waves (default 3).' },
          main_model: { type: 'string', description: 'Tier alias (pro | flash | flash_lite) or detected Gemini model ID (default pro).' },
          worker_model: { type: 'string', description: 'Tier alias (flash | pro | flash_lite) or detected Gemini model ID (default flash).' },
          auto_next_wave: { type: 'boolean', description: 'Default true.' },
          auto_archive_workers: { type: 'boolean', description: 'Auto-archive finished subtasks (default true).' },
          instructions: { type: 'string' },
        },
        required: ['goal'],
        additionalProperties: false,
      },
    },
    {
      name: 'ag_swarm_status',
      description: "List Agent Swarms or inspect a specific swarm's waves, workers, archived status, and Main Task summary.",
      inputSchema: {
        type: 'object',
        properties: { swarm_id: { type: 'string' } },
        additionalProperties: false,
      },
    },
    {
      name: 'ag_swarm_stop',
      description: 'Stop an active Agent Swarm and optionally archive/close its worker subtask conversations.',
      inputSchema: {
        type: 'object',
        properties: {
          swarm_id: { type: 'string' },
          archive_workers: { type: 'boolean', description: 'Default true.' },
        },
        required: ['swarm_id'],
        additionalProperties: false,
      },
    },
  ];
}

async function callTool(name, args) {
  const cfg = resolveRuntimeConfig({ pluginRoot: PLUGIN_ROOT, cliDataDir: CLI_DATA_DIR });
  const dataDir = cfg.dataDir;

  if (name === 'local_model_status') {
    return probeStatusDict({ dataDir, host: cfg.host, port: cfg.port });
  }
  if (name === 'ask_local_model') {
    return askLocalLlm({
      prompt: String(args.prompt || ''),
      systemPrompt: String(args.system_prompt || ''),
      dataDir,
      host: cfg.host,
      port: cfg.port,
      temperature: args.temperature !== undefined ? Number(args.temperature) : 0.2,
    });
  }
  if (name === 'run_local_task') {
    return runAgentTask({
      prompt: String(args.prompt || ''),
      workspacePath: String(args.workspace_path || ''),
      allowWrite: Boolean(args.allow_write),
      resetSession: Boolean(args.reset_session),
      includeTaskTools: false,
      sessionName: 'antidottie_local_task',
      dataDir,
      host: cfg.host,
      port: cfg.port,
    });
  }
  if (name === 'pm_ask') {
    return runAgentTask({
      prompt: String(args.prompt || ''),
      resetSession: Boolean(args.reset_session),
      includeTaskTools: true,
      sessionName: 'antidottie_pm',
      dataDir,
      host: cfg.host,
      port: cfg.port,
    });
  }

  const store = new TaskStore(dataDir);
  if (name === 'pm_list_projects') return { projects: store.listProjects() };
  if (name === 'pm_create_project') {
    return { project: store.createProject(String(args.name || ''), String(args.description || '')) };
  }
  if (name === 'pm_list_tasks') {
    return { tasks: store.listTasks(String(args.project || ''), String(args.status || '')) };
  }
  if (name === 'pm_add_task') {
    return {
      task: store.addTask({
        project: String(args.project || ''),
        title: String(args.title || ''),
        priority: String(args.priority || 'medium'),
        due_date: String(args.due_date || ''),
        notes: String(args.notes || ''),
        parent_id: String(args.parent_id || ''),
      }),
    };
  }
  if (name === 'pm_update_task') {
    return {
      task: store.updateTask({
        task_id: String(args.task_id || ''),
        status: String(args.status || ''),
        priority: String(args.priority || ''),
        due_date: String(args.due_date || ''),
        notes: String(args.notes || ''),
        title: String(args.title || ''),
      }),
    };
  }
  if (name === 'pm_complete_task') return { task: store.completeTask(String(args.task_id || '')) };
  if (name === 'pm_delete_task') return { deleted: store.deleteTask(String(args.task_id || '')) };
  if (name === 'pm_summary') return store.getSummary(String(args.project || ''));

  if (name === 'ag_list_tasks') {
    return agClient.listTasks({
      only_managed: Boolean(args.only_managed),
      run_state: String(args.run_state || ''),
      query: String(args.query || ''),
      limit: args.limit !== undefined ? Number(args.limit) : 40,
      dataDir,
    });
  }
  if (name === 'ag_supervise_task') {
    return agClient.superviseTask({
      task_id: String(args.task_id || ''),
      watch: args.watch,
      keep_alive: args.keep_alive,
      auto_compact: args.auto_compact,
      ask_on_stop: args.ask_on_stop,
      spawn_advisor: args.spawn_advisor,
      compact_unit: args.compact_unit,
      compact_value: args.compact_value,
      instructions: args.instructions,
      source: 'mcp',
      dataDir,
    });
  }
  if (name === 'ag_compact_task') {
    return agClient.compactTask({
      task_id: String(args.task_id || ''),
      continue_after: args.continue_after,
      focus_instructions: String(args.focus_instructions || ''),
      force_rollover: Boolean(args.force_rollover),
      archive_previous: args.archive_previous,
      source: 'mcp',
      dataDir,
    });
  }
  if (name === 'ag_ask_task') {
    return agClient.askTask({
      task_id: String(args.task_id || ''),
      message: String(args.message || ''),
      source: 'mcp',
      dataDir,
    });
  }
  if (name === 'ag_spawn_advisor') {
    return agClient.spawnAdvisor({
      task_id: String(args.task_id || ''),
      model: String(args.model || ''),
      reason: String(args.reason || ''),
      source: 'mcp',
      dataDir,
    });
  }
  if (name === 'ag_start_task') {
    return agClient.startTask({
      prompt: String(args.prompt || ''),
      title: String(args.title || ''),
      model: String(args.model || 'flash'),
      watch: args.watch !== undefined ? Boolean(args.watch) : true,
      keep_alive: Boolean(args.keep_alive),
      ask_on_stop: Boolean(args.ask_on_stop),
      spawn_advisor: Boolean(args.spawn_advisor),
      instructions: String(args.instructions || ''),
      source: 'mcp',
      dataDir,
    });
  }
  if (name === 'ag_send_message') {
    return agClient.sendMessage({
      task_id: String(args.task_id || ''),
      message: String(args.message || ''),
      source: 'mcp',
      dataDir,
    });
  }
  if (name === 'ag_supervisor_events') {
    return agClient.recentEvents({
      limit: args.limit !== undefined ? Number(args.limit) : 20,
      task_id: String(args.task_id || ''),
      dataDir,
    });
  }
  if (name === 'ag_swarm_start') {
    return agClient.swarmStart({
      goal: String(args.goal || ''),
      title: String(args.title || ''),
      workspace_path: String(args.workspace_path || ''),
      main_model: String(args.main_model || 'pro'),
      worker_model: String(args.worker_model || 'flash'),
      max_parallel: args.max_parallel !== undefined ? Number(args.max_parallel) : 4,
      max_waves: args.max_waves !== undefined ? Number(args.max_waves) : 3,
      auto_next_wave: args.auto_next_wave !== undefined ? Boolean(args.auto_next_wave) : true,
      auto_archive_workers: args.auto_archive_workers !== undefined ? Boolean(args.auto_archive_workers) : true,
      instructions: String(args.instructions || ''),
      source: 'mcp',
      dataDir,
    });
  }
  if (name === 'ag_swarm_status') {
    return agClient.swarmStatus({ swarm_id: String(args.swarm_id || ''), dataDir });
  }
  if (name === 'ag_swarm_stop') {
    return agClient.swarmStop({
      swarm_id: String(args.swarm_id || ''),
      archive_workers: args.archive_workers !== undefined ? Boolean(args.archive_workers) : true,
      source: 'mcp',
      dataDir,
    });
  }

  throw new Error(`Unbekanntes Tool: ${name}`);
}

function writeMessage(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n', 'utf8');
}

async function handleRequest(req) {
  const reqId = req?.id;
  const method = String(req?.method || '');
  const params = req?.params || {};

  if (method === 'notifications/initialized' || reqId === undefined || reqId === null) {
    return null;
  }

  if (method === 'initialize') {
    const clientVer = String(params.protocolVersion || SUPPORTED_PROTOCOL_VERSIONS[0]);
    const proto = SUPPORTED_PROTOCOL_VERSIONS.includes(clientVer)
      ? clientVer
      : SUPPORTED_PROTOCOL_VERSIONS[0];
    return {
      jsonrpc: '2.0',
      id: reqId,
      result: {
        protocolVersion: proto,
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
      },
    };
  }

  if (method === 'ping') {
    return { jsonrpc: '2.0', id: reqId, result: {} };
  }

  if (method === 'tools/list') {
    return { jsonrpc: '2.0', id: reqId, result: { tools: toolDefs() } };
  }

  if (method === 'tools/call') {
    const toolName = String(params.name || '');
    const toolArgs = params.arguments && typeof params.arguments === 'object' ? params.arguments : {};
    try {
      const payload = await callTool(toolName, toolArgs);
      return {
        jsonrpc: '2.0',
        id: reqId,
        result: {
          content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
          isError: false,
        },
      };
    } catch (err) {
      return {
        jsonrpc: '2.0',
        id: reqId,
        result: {
          content: [{ type: 'text', text: JSON.stringify({ error: err?.message || String(err) }) }],
          isError: true,
        },
      };
    }
  }

  return {
    jsonrpc: '2.0',
    id: reqId,
    error: { code: -32601, message: `Method not found: ${method}` },
  };
}

let queue = Promise.resolve();
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (rawLine) => {
  const line = String(rawLine || '').trim();
  if (!line) return;
  let req;
  try {
    req = JSON.parse(line);
  } catch (err) {
    process.stderr.write(`[MCP JSON-Parse-Fehler] ${err.message}\n`);
    return;
  }
  queue = queue.then(async () => {
    try {
      const resp = await handleRequest(req);
      if (resp !== null) writeMessage(resp);
    } catch (err) {
      process.stderr.write(`[MCP Handler-Fehler] ${err?.stack || err}\n`);
    }
  });
});

rl.on('close', async () => {
  await queue;
  process.exit(0);
});
