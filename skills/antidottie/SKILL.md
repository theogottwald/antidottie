---
name: antidottie
description: Offload tasks to the local OpenAI-compatible model on Port 8080 (Basalt, LM Studio, Ollama, llama-server) via the AntiDottie MCP server, manage local projects/tasks, supervise Antigravity tasks, and orchestrate multi-wave Agent Swarms. Automatically disabled when no local model is loaded on the configured port.
---

# AntiDottie — Local Model Bridge, Project Manager & Antigravity Supervisor

Use this skill whenever the user asks to delegate a task to a local OpenAI-compatible AI model (default Port 8080), check whether a local model is active, manage local projects and tasks via the `antidottie` MCP tools, supervise Antigravity tasks, or run a multi-wave Agent Swarm.

## Core Rules

1. **Always probe first:** Call `local_model_status` before sending prompts or tasks to the local model.
2. **Respect `DISABLED` strictly:** If `local_model_status` returns `enabled: false` (`status: "DISABLED"`), do **NOT** call `ask_local_model`, `run_local_task`, or `pm_ask` as if a model were active, and do **NOT** invoke unconfigured cloud endpoints. Clearly inform the user that AntiDottie is currently disabled because no loaded/awake model was detected on the configured local port (default `http://127.0.0.1:8080/v1`) and optional Cloud Fallback is disabled.
3. **Choose the right MCP tool:**
   - `local_model_status` — Live check on the configured local port (`/v1/models`) or enabled Cloud Fallback.
   - `ask_local_model` — Fast single-turn prompt to the local model (code review, summarization, brainstorming, translation, local drafting).
   - `run_local_task` — Autonomous multi-step local-LLM task with sandboxed workspace inspection/editing (read-only by default unless `allow_write=true`).
   - `pm_ask` — Natural-language project management via the persistent local AntiDottie agent.
   - `pm_list_projects`, `pm_create_project`, `pm_list_tasks`, `pm_add_task`, `pm_update_task`, `pm_complete_task`, `pm_delete_task`, `pm_summary` — Direct CRUD on `projects.json` + `PROJECTS.md` (works even without an active LLM).
   - `ag_list_tasks`, `ag_supervise_task`, `ag_compact_task`, `ag_ask_task`, `ag_spawn_advisor`, `ag_start_task`, `ag_send_message`, `ag_supervisor_events` — Read Antigravity (AG) tasks with live context usage against the 512K compaction ceiling, supervise tasks (`watch`, `keep_alive`, non-interrupting `auto_compact`, `ask_on_stop`, `spawn_advisor`, detailed `instructions`), safely compact via `ag_compact_task`, spawn a Gemini Advisor task, start new AG tasks, send follow-up messages, and view supervisor events. (Note: Antigravity tool-permission dialogs still require user approval; AntiDottie cannot bypass them.)
   - `ag_swarm_start`, `ag_swarm_status`, `ag_swarm_stop` — Orchestrate multi-wave Agent Swarms: create a Main Coordinator Task, break a goal into disjoint parallel Gemini worker tasks, monitor waves, auto-archive completed worker conversations, collect summaries into the Main Task, and inspect or stop active swarms.
