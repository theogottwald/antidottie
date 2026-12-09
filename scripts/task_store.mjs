// Portable JSON + Markdown local project and task store for AntiDottie (Pure-Node port of task_store.py).
import fs from 'node:fs';
import path from 'node:path';

export const VALID_STATUSES = ['todo', 'in_progress', 'blocked', 'done'];
export const VALID_PRIORITIES = ['low', 'medium', 'high', 'urgent'];

const STATUS_ALIASES = {
  offen: 'todo',
  open: 'todo',
  neu: 'todo',
  new: 'todo',
  in_arbeit: 'in_progress',
  doing: 'in_progress',
  wip: 'in_progress',
  active: 'in_progress',
  blockiert: 'blocked',
  wartend: 'blocked',
  erledigt: 'done',
  fertig: 'done',
  completed: 'done',
  closed: 'done',
};

const PRIORITY_ALIASES = {
  niedrig: 'low',
  mittel: 'medium',
  normal: 'medium',
  hoch: 'high',
  dringend: 'urgent',
  kritisch: 'urgent',
  critical: 'urgent',
};

function nowIsoLocal() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const tzMin = -d.getTimezoneOffset();
  const sign = tzMin >= 0 ? '+' : '-';
  const absMin = Math.abs(tzMin);
  const tzH = pad(Math.floor(absMin / 60));
  const tzM = pad(absMin % 60);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${sign}${tzH}:${tzM}`;
}

export function normalizeStatus(value) {
  const raw = String(value || '').trim().toLowerCase().replace(/[-\s]+/g, '_');
  const norm = STATUS_ALIASES[raw] || raw;
  if (!VALID_STATUSES.includes(norm)) {
    throw new Error(`Ungueltiger Status '${value}'. Erlaubt: ${VALID_STATUSES.join(', ')}`);
  }
  return norm;
}

export function normalizePriority(value) {
  const raw = String(value || 'medium').trim().toLowerCase();
  const norm = PRIORITY_ALIASES[raw] || raw;
  if (!VALID_PRIORITIES.includes(norm)) {
    throw new Error(`Ungueltige Prioritaet '${value}'. Erlaubt: ${VALID_PRIORITIES.join(', ')}`);
  }
  return norm;
}

export function validateDueDate(dueDate) {
  const cleaned = String(dueDate || '').trim();
  if (!cleaned) return '';
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(cleaned);
  if (!m) {
    throw new Error(`Ungueltiges Datum '${dueDate}'. Erwartetes Format: YYYY-MM-DD`);
  }
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (
    dt.getUTCFullYear() !== year ||
    dt.getUTCMonth() + 1 !== month ||
    dt.getUTCDate() !== day
  ) {
    throw new Error(`Ungueltiges Kalendardatum '${dueDate}'.`);
  }
  return cleaned;
}

export class TaskStore {
  constructor(dataDir) {
    if (!dataDir) {
      throw new Error('TaskStore requires dataDir.');
    }
    this.dataDir = path.resolve(String(dataDir));
    this.jsonPath = path.join(this.dataDir, 'projects.json');
    this.mdPath = path.join(this.dataDir, 'PROJECTS.md');
    fs.mkdirSync(this.dataDir, { recursive: true });
    if (!fs.existsSync(this.jsonPath)) {
      this._save({ next_project_seq: 1, next_task_seq: 1, projects: [], tasks: [] });
    }
  }

  _load() {
    if (!fs.existsSync(this.jsonPath)) {
      return { next_project_seq: 1, next_task_seq: 1, projects: [], tasks: [] };
    }
    const raw = fs.readFileSync(this.jsonPath, 'utf8');
    const data = JSON.parse(raw);
    if (!Number.isInteger(data.next_project_seq)) data.next_project_seq = 1;
    if (!Number.isInteger(data.next_task_seq)) data.next_task_seq = 1;
    if (!Array.isArray(data.projects)) data.projects = [];
    if (!Array.isArray(data.tasks)) data.tasks = [];
    return data;
  }

  _atomicWrite(filePath, content) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmpPath = path.join(path.dirname(filePath), `.${path.basename(filePath)}.${process.pid}.tmp`);
    fs.writeFileSync(tmpPath, content, 'utf8');
    fs.renameSync(tmpPath, filePath);
  }

  _renderMarkdown(data) {
    const lines = [
      '# AntiDottie — Projektuebersicht',
      '',
      `_Aktualisiert: ${nowIsoLocal()}_`,
      '',
    ];
    const projects = data.projects || [];
    const tasks = data.tasks || [];
    if (!projects.length) {
      lines.push('Noch keine Projekte vorhanden.', '');
      return lines.join('\n');
    }

    for (const proj of projects) {
      const archivedTag = proj.archived ? ' *(archiviert)*' : '';
      lines.push(`## ${proj.name} (\`${proj.id}\`)${archivedTag}`);
      if (proj.description) {
        lines.push('', proj.description);
      }
      lines.push('');

      const projTasks = tasks.filter((t) => t.project === proj.name);
      if (!projTasks.length) {
        lines.push('_Keine Aufgaben in diesem Projekt._', '');
        continue;
      }

      for (const t of projTasks) {
        const check = t.status === 'done' ? 'x' : ' ';
        const metaParts = [`ID: \`${t.id}\``, `Status: \`${t.status}\``, `Prio: \`${t.priority}\``];
        if (t.due_date) metaParts.push(`Faellig: ${t.due_date}`);
        if (t.parent_id) metaParts.push(`Unteraufgabe von \`${t.parent_id}\``);
        lines.push(`- [${check}] **${t.title}** (${metaParts.join(', ')})`);
        if (t.notes) {
          lines.push(`  - Notiz: ${t.notes}`);
        }
      }
      lines.push('');
    }
    return lines.join('\n');
  }

  _save(data) {
    const jsonText = JSON.stringify(data, null, 2) + '\n';
    this._atomicWrite(this.jsonPath, jsonText);
    const mdText = this._renderMarkdown(data);
    this._atomicWrite(this.mdPath, mdText);
  }

  static _findProject(data, identifier) {
    const needle = String(identifier || '').trim().toLowerCase();
    if (!needle) return null;
    return data.projects.find((p) => String(p.id).toLowerCase() === needle || String(p.name).toLowerCase() === needle) || null;
  }

  static _findTask(data, taskId) {
    const needle = String(taskId || '').trim().toLowerCase();
    if (!needle) return null;
    return data.tasks.find((t) => String(t.id).toLowerCase() === needle) || null;
  }

  listProjects(includeArchived = false) {
    const data = this._load();
    const projects = includeArchived ? data.projects : data.projects.filter((p) => !p.archived);
    return projects.map((p) => {
      const pTasks = data.tasks.filter((t) => t.project === p.name);
      const doneCount = pTasks.filter((t) => t.status === 'done').length;
      return {
        ...p,
        total_tasks: pTasks.length,
        done_tasks: doneCount,
        open_tasks: pTasks.length - doneCount,
      };
    });
  }

  createProject(name, description = '') {
    const cleaned = String(name || '').trim();
    if (!cleaned) {
      throw new Error('Projektname darf nicht leer sein.');
    }
    const data = this._load();
    const existing = TaskStore._findProject(data, cleaned);
    if (existing) return existing;
    const seq = Number.parseInt(data.next_project_seq, 10) || 1;
    data.next_project_seq = seq + 1;
    const project = {
      id: `P-${seq}`,
      name: cleaned,
      description: String(description || '').trim(),
      created_at: nowIsoLocal(),
      archived: false,
    };
    data.projects.push(project);
    this._save(data);
    return project;
  }

  listTasks(project = '', status = '') {
    const data = this._load();
    let tasks = [...data.tasks];
    const projFilter = String(project || '').trim();
    if (projFilter) {
      const proj = TaskStore._findProject(data, projFilter);
      const targetName = proj ? String(proj.name).toLowerCase() : projFilter.toLowerCase();
      tasks = tasks.filter((t) => String(t.project).toLowerCase() === targetName);
    }
    const statusFilter = String(status || '').trim();
    if (statusFilter) {
      const normStatus = normalizeStatus(statusFilter);
      tasks = tasks.filter((t) => t.status === normStatus);
    }
    return tasks;
  }

  addTask({ project, title, priority = 'medium', due_date = '', notes = '', parent_id = '' } = {}) {
    const projName = String(project || '').trim();
    const taskTitle = String(title || '').trim();
    if (!projName) throw new Error('Projektname darf nicht leer sein.');
    if (!taskTitle) throw new Error('Aufgabentitel darf nicht leer sein.');

    const normPrio = normalizePriority(priority);
    const normDue = validateDueDate(due_date);
    const data = this._load();

    let proj = TaskStore._findProject(data, projName);
    if (!proj) {
      const seqP = Number.parseInt(data.next_project_seq, 10) || 1;
      data.next_project_seq = seqP + 1;
      proj = {
        id: `P-${seqP}`,
        name: projName,
        description: '',
        created_at: nowIsoLocal(),
        archived: false,
      };
      data.projects.push(proj);
    }

    let cleanedParent = String(parent_id || '').trim();
    if (cleanedParent) {
      const parentTask = TaskStore._findTask(data, cleanedParent);
      if (!parentTask) {
        throw new Error(`Uebergeordnete Aufgabe '${parent_id}' nicht gefunden.`);
      }
      cleanedParent = parentTask.id;
    }

    const seq = Number.parseInt(data.next_task_seq, 10) || 1;
    data.next_task_seq = seq + 1;
    const now = nowIsoLocal();
    const task = {
      id: `T-${seq}`,
      project: proj.name,
      title: taskTitle,
      status: 'todo',
      priority: normPrio,
      due_date: normDue,
      parent_id: cleanedParent,
      notes: String(notes || '').trim(),
      created_at: now,
      updated_at: now,
    };
    data.tasks.push(task);
    this._save(data);
    return task;
  }

  updateTask({ task_id, status = '', priority = '', due_date = '', notes = '', title = '' } = {}) {
    const data = this._load();
    const task = TaskStore._findTask(data, task_id);
    if (!task) {
      throw new Error(`Aufgabe '${task_id}' nicht gefunden.`);
    }
    if (String(status || '').trim()) {
      task.status = normalizeStatus(status);
    }
    if (String(priority || '').trim()) {
      task.priority = normalizePriority(priority);
    }
    const dueTrim = String(due_date || '').trim();
    if (dueTrim) {
      if (['none', 'clear', '-'].includes(dueTrim.toLowerCase())) {
        task.due_date = '';
      } else {
        task.due_date = validateDueDate(dueTrim);
      }
    }
    if (String(notes || '').trim()) {
      task.notes = String(notes).trim();
    }
    if (String(title || '').trim()) {
      task.title = String(title).trim();
    }
    task.updated_at = nowIsoLocal();
    this._save(data);
    return task;
  }

  completeTask(task_id) {
    return this.updateTask({ task_id, status: 'done' });
  }

  deleteTask(task_id) {
    const data = this._load();
    const task = TaskStore._findTask(data, task_id);
    if (!task) {
      throw new Error(`Aufgabe '${task_id}' nicht gefunden.`);
    }
    data.tasks = data.tasks.filter((t) => t.id !== task.id);
    this._save(data);
    return task;
  }

  getSummary(project = '') {
    const data = this._load();
    let projects = this.listProjects(false);
    let tasks = data.tasks;
    const projFilter = String(project || '').trim();
    if (projFilter) {
      const proj = TaskStore._findProject(data, projFilter);
      if (!proj) {
        throw new Error(`Projekt '${project}' nicht gefunden.`);
      }
      projects = projects.filter((p) => p.id === proj.id);
      tasks = tasks.filter((t) => t.project === proj.name);
    }

    const by_status = {};
    for (const s of VALID_STATUSES) by_status[s] = 0;
    for (const t of tasks) {
      by_status[t.status] = (by_status[t.status] || 0) + 1;
    }

    return {
      data_dir: this.dataDir,
      projects_count: projects.length,
      tasks_count: tasks.length,
      by_status,
      projects,
      markdown_file: this.mdPath,
    };
  }

  exportMarkdown() {
    const data = this._load();
    this._atomicWrite(this.mdPath, this._renderMarkdown(data));
    return this.mdPath;
  }

  getState() {
    return {
      projects: this.listProjects(false),
      tasks: this.listTasks(),
      summary: this.getSummary(),
    };
  }
}
