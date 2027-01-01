# AntiDottie (`v1.2.17`) — 100% Freeware for Google Antigravity

> **Official Website:** [smart-ai-robot.com/en/software/antidottie/](https://smart-ai-robot.com/en/software/antidottie/) · **Handbook (EN):** [supervisor.html](https://smart-ai-robot.com/en/software/antidottie/supervisor.html) · **Handbuch (DE):** [supervisor.html](https://smart-ai-robot.com/ge/software/antidottie/supervisor.html) · **Developer:** [Theo Gottwald · SindByte Software](https://smart-ai-robot.com/) · **More Automation Tools:** [Smart Package Robot](https://www.smart-package.com/)

**AntiDottie** is a 100% self-contained, Pure-Node Antigravity plugin combining a **Local AI Project Manager**, a **512K Compaction Limit Context Monitor**, a **Non-Interrupting Autocompact Supervisor**, a **Multi-Wave Agent Swarm Orchestrator**, and **23 MCP Tools**.

- **Zero external dependencies:** Uses only Node.js built-ins (no Python runtime, no `.venv`, no `npm install` required for the plugin).
- **Local-first & privacy-preserving:** Connects strictly to your local OpenAI-compatible endpoint (default `http://127.0.0.1:8080/v1` — Basalt, LM Studio, Ollama, llama-server, vLLM) unless you explicitly enable one or more servers in the ordered **Multi-Fallback AI Server Chain** (supports Cloud APIs and additional local ports, with built-in **K2 (IFM AI)** & **Agnes AI** presets, `🔑 Get API Key` buttons, `/v1/models` auto-discovery, and per-server model dropdowns). Stays `DISABLED` when offline. No telemetry or unsolicited background uploads.

---

## Key Features

1. **Antigravity Sidebar & Side-Pane Supervisor UI (`sidecars/antidottie`)**
   - **AI Command & Control Bar (`v1.2.14` / `v1.2.15`):** Auto-growing multi-line bar at the top (`Enter` executes immediately, `Shift+Enter` adds a new line) equipped with built-in AntiDottie self-knowledge. Control one or multiple tasks (with editable task-message preview before 1-click sending), toggle any supervision flag or global setting, configure local ports & Multi-Fallback AI providers/API keys, fetch `/v1/models`, run connection or update checks, or read user-specified local text files **strictly read-only** to import provider configs or prefill new tasks — backed by a guaranteed `>= 32K` (`32,768` tokens) minimum output budget for local reasoning models, `<think>`-safe JSON extraction, a server-side **1-click Undo vault**, confirm-first guards for archive/delete, and zero computer write/shell access.
   - Live **512K Compaction Limit / 1.05M Native Window Context Card** for the active conversation, including output tokens, utilization percentage, remaining headroom, and non-interrupting **Compact Now / Queue Compaction** (automatically waits for idle and resumes afterwards).
   - **Per-Task & Global Supervision:** Toggle `Watch`, `Keep running` (auto-continue until finished), `Autocompact` (`v1.2.17`: clears stale queued autocompacts on native `CHECKPOINT` / drop below threshold, re-checks `exceedsCompactLimit()`, and aborts rollover if the task resumes or gets a new user reply mid-handoff), `Ask on stop`, `Spawn Advisor` (launches a separate Gemini Advisor task that reads the transcript and coordinates via `ag_send_message`), **Working-Task, Swarm & Subagent Protection** (`v1.2.16` — `Don’t interrupt working tasks & subagents`, enabled by default; inspects `.system_generated/swarm/members.json`, `.system_generated/subagents/*.json`, live child transcripts, and server-restart cleanup so active `/swarm` coordinators showing `🐝 Open the Swarm UI` or live subagents are displayed as `🐝 Swarm (N)` / `🤖 Subagents (N)` and never interrupted, with zero false positives on old/sleeping chats), **Pre-Send User-Reply Check** (`Don’t post if I already replied`, enabled by default — waits until the task finishes working on your answer before re-checking), and **Auto-Archive Finished Advisors** (`v1.2.11`).
   - **Local-AI Completion Audit & Sidebar Cleanup (`v1.2.3+` / `v1.2.6`):** Native sidebar sort order (`☰ Like Sidebar` with pinned chats on top), `#shortId` + 1-line response preview on duplicate chat titles, **Local-AI Goal-vs-Transcript Verification** (`🔍 Verify with local AI`) before 1-click bulk **Archive / Delete**, and in-DOM confirmation dialogs.
   - **Bilingual (`EN` / `DE`) & Offline Tooltips (`v1.2.4+`):** Every control includes concise offline tooltips plus direct `?` anchor links into the illustrated online handbook.
2. **Multi-Wave Agent Swarm Orchestrator**
   - Break a complex goal into disjoint parallel Gemini worker tasks (`1..8` per wave, `1..10` waves), wait for completion, collect results back into a Main Coordinator Task, and optionally auto-archive finished worker chats.
3. **Local LLM Runner & Interactive Project Board**
   - Run local prompts or workspace tasks via Port 8080 (or configured port) and track projects/tasks locally in `projects.json` + `PROJECTS.md`.
4. **23 MCP Tools (`antidottie`) + Companion Skill (`antidottie`)**
   - Model & Board: `local_model_status`, `ask_local_model`, `run_local_task`, `pm_ask`, `pm_list_projects`, `pm_create_project`, `pm_list_tasks`, `pm_add_task`, `pm_update_task`, `pm_complete_task`, `pm_delete_task`, `pm_summary`.
   - Antigravity Supervisor & Swarm: `ag_list_tasks`, `ag_supervise_task`, `ag_compact_task`, `ag_ask_task`, `ag_spawn_advisor`, `ag_start_task`, `ag_send_message`, `ag_supervisor_events`, `ag_swarm_start`, `ag_swarm_status`, `ag_swarm_stop`.

---

## Requirements

- **Google Antigravity** (App / CLI / IDE)
- **Node.js 18+** (built-in modules only)
- Optional: A local OpenAI-compatible server on `http://127.0.0.1:8080/v1` (or custom host/port configured in **⚙ Port / Cloud**)

---

## Installation

```bash
# Install from a local directory
agy plugin install ./antigravity_plugin

# Or install directly from GitHub
agy plugin install https://github.com/theogottwald/antidottie
```

If you use the portable Windows distribution ZIP from smart-ai-robot.com, you can also double-click `install_antigravity_plugin.bat`.

Data directory resolution order (shared identically by the sidecar UI and MCP server):
1. `--data-dir <path>`
2. `ANTIDOTTIE_DATA_DIR` (or `PM_DATA_DIR`) environment variable
3. Local installer override (`sidecars/antidottie/runtime_config.json`, when present)
4. Cross-platform default: `~/.gemini/antigravity/antidottie-data`

---

## Documentation, Support & License

- **Product Page:** https://smart-ai-robot.com/en/software/antidottie/
- **Illustrated Feature & Option Handbook (EN):** https://smart-ai-robot.com/en/software/antidottie/supervisor.html
- **Handbuch & Funktions-Referenz (DE):** https://smart-ai-robot.com/ge/software/antidottie/supervisor.html
- **Support / Contact:** Theo Gottwald · SindByte Software — `info@it-berater.org`
- **License:** **100% Freeware** — free and ad-free for personal, private, team, and commercial use. See [LICENSE](./LICENSE). *(Applies specifically to AntiDottie; other SindByte Software / Smart Package Robot products retain their own licenses.)*
