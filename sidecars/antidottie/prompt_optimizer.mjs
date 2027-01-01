// Grounded "Start New Task with Optimized Prompt" Engine
// 1. Persists & recalls recently used Workfolders & Toolsfolders (dataDir/folder_history.json)
// 2. Performs fast, bounded, strictly READ-ONLY reconnaissance of Workfolder + Toolsfolder
// 3. Synthesizes an optimized execution prompt (+ optional disjoint Swarm Wave-1 subtasks)
//    using Local Port-8080 / Cloud Fallback AI first, optional Deep Gemini Pro temp-task,
//    or clean deterministic fallback when offline.

import fs from 'node:fs';
import path from 'node:path';
import { chatLocal, extractJson } from './local_model.mjs';
import * as ag from './ag_bridge.mjs';

const SKIP_DIRS = new Set([
  'node_modules', '.git', '.venv', 'venv', '__pycache__', 'dist', 'build',
  '.next', '.nuxt', 'coverage', '.cache', 'bin', 'obj', '.system_generated',
]);

const KEY_DOC_NAMES = [
  'README.md', 'readme.md', 'AGENTS.md', 'CLAUDE.md', 'SKILL.md',
  'package.json', 'pyproject.toml', 'Cargo.toml', 'go.mod', 'Makefile',
];

const READABLE_EXT = /\.(md|txt|json|mjs|cjs|js|ts|tsx|jsx|py|ps1|bat|sh|bas|inc|pb|html|css|yml|yaml|toml|ini|sql)$/i;

function clip(s, n) {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
}

function normFolderPath(raw) {
  let s = String(raw || '').trim();
  if (!s) return '';
  if (/^file:\/\//i.test(s)) {
    s = s.replace(/^file:\/\/\/?/i, '');
    try { s = decodeURIComponent(s); } catch {}
  }
  s = s.replace(/\\/g, '/').replace(/\/+$/, '');
  if (/^\/[a-zA-Z]:\//.test(s)) s = s.slice(1);
  return s;
}

function historyFile(dataDir) {
  return path.join(String(dataDir || ''), 'folder_history.json');
}

export function loadFolderHistory(dataDir, activeWorkspaces = []) {
  const out = { workFolders: [], toolsFolders: [] };
  const addUnique = (arr, raw) => {
    const clean = normFolderPath(raw);
    if (!clean) return;
    if (!arr.some((x) => x.toLowerCase() === clean.toLowerCase())) arr.push(clean);
  };
  for (const ws of (Array.isArray(activeWorkspaces) ? activeWorkspaces : [])) {
    addUnique(out.workFolders, ws);
  }
  if (dataDir) {
    try {
      const fp = historyFile(dataDir);
      if (fs.existsSync(fp)) {
        const parsed = JSON.parse(fs.readFileSync(fp, 'utf8'));
        for (const w of (Array.isArray(parsed?.workFolders) ? parsed.workFolders : [])) addUnique(out.workFolders, w);
        for (const t of (Array.isArray(parsed?.toolsFolders) ? parsed.toolsFolders : [])) addUnique(out.toolsFolders, t);
      }
    } catch { /* ignore corrupt history */ }
  }
  // Also offer active workspaces as quick tools/reference candidates at the end
  for (const ws of (Array.isArray(activeWorkspaces) ? activeWorkspaces : [])) {
    addUnique(out.toolsFolders, ws);
  }
  out.workFolders = out.workFolders.slice(0, 14);
  out.toolsFolders = out.toolsFolders.slice(0, 14);
  return out;
}

export function recordFolderHistory(dataDir, { workFolder = '', toolsFolder = '' } = {}) {
  if (!dataDir) return;
  const cur = loadFolderHistory(dataDir, []);
  const prepend = (arr, raw) => {
    const clean = normFolderPath(raw);
    if (!clean) return arr;
    return [clean, ...arr.filter((x) => x.toLowerCase() !== clean.toLowerCase())].slice(0, 14);
  };
  const next = {
    workFolders: prepend(cur.workFolders, workFolder),
    toolsFolders: prepend(cur.toolsFolders, toolsFolder),
    updatedAt: new Date().toISOString(),
  };
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    const fp = historyFile(dataDir);
    const tmp = `${fp}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8');
    fs.renameSync(tmp, fp);
  } catch { /* non-fatal */ }
}

function extractPromptKeywords(prompt) {
  const stop = new Set([
    'with', 'from', 'that', 'this', 'into', 'then', 'after', 'before', 'about', 'should', 'would', 'could',
    'make', 'build', 'create', 'update', 'change', 'please', 'want', 'need', 'have', 'using', 'used',
    'eine', 'einen', 'einem', 'einer', 'oder', 'und', 'aber', 'dann', 'auch', 'noch', 'nicht', 'wird',
    'soll', 'kann', 'bitte', 'neue', 'neuen', 'neuer', 'task', 'prompt', 'project', 'projekt',
  ]);
  return [...new Set(
    String(prompt || '')
      .toLowerCase()
      .split(/[^a-z0-9äöüß_.-]+/i)
      .filter((w) => w.length >= 4 && !stop.has(w))
  )].slice(0, 12);
}

// Fast, bounded, strictly READ-ONLY folder reconnaissance (max depth 2, capped entries & excerpts)
export function scanFolderReadOnly(folderPath, { role = 'work', keywords = [], maxEntries = 48 } = {}) {
  const clean = normFolderPath(folderPath);
  const res = {
    role,
    path: clean,
    exists: false,
    stack: [],
    topEntries: [],
    nestedEntries: [],
    keyFiles: [],
    testCommandHint: '',
    excerpts: [],
  };
  if (!clean) return res;
  try {
    if (!fs.existsSync(clean) || !fs.statSync(clean).isDirectory()) return res;
  } catch {
    return res;
  }
  res.exists = true;

  const dirEntries = [];
  try {
    for (const e of fs.readdirSync(clean, { withFileTypes: true })) {
      if (e.name.startsWith('.') && e.name !== '.env.example') continue;
      if (e.isDirectory() && SKIP_DIRS.has(e.name)) continue;
      dirEntries.push(e);
    }
  } catch {
    return res;
  }
  dirEntries.sort((a, b) => (b.isDirectory() ? 1 : 0) - (a.isDirectory() ? 1 : 0) || a.name.localeCompare(b.name));

  const kwMatchedFiles = [];
  for (const e of dirEntries.slice(0, maxEntries)) {
    const label = e.isDirectory() ? `${e.name}/` : e.name;
    res.topEntries.push(label);
    const full = path.join(clean, e.name);
    if (e.isFile()) {
      if (KEY_DOC_NAMES.includes(e.name)) res.keyFiles.push(e.name);
      const low = e.name.toLowerCase();
      if (keywords.some((k) => low.includes(k)) && READABLE_EXT.test(e.name)) {
        kwMatchedFiles.push({ rel: e.name, full });
      }
    } else if (e.isDirectory() && res.nestedEntries.length < 36) {
      try {
        const children = fs.readdirSync(full, { withFileTypes: true })
          .filter((c) => !c.name.startsWith('.') && !(c.isDirectory() && SKIP_DIRS.has(c.name)))
          .slice(0, 12);
        for (const c of children) {
          const rel = `${e.name}/${c.name}${c.isDirectory() ? '/' : ''}`;
          res.nestedEntries.push(rel);
          if (c.isFile()) {
            const low = rel.toLowerCase();
            if (keywords.some((k) => low.includes(k)) && READABLE_EXT.test(c.name)) {
              kwMatchedFiles.push({ rel, full: path.join(full, c.name) });
            }
          }
        }
      } catch { /* ignore unreadable subdir */ }
    }
  }

  // Detect stack & test/build commands
  const allNames = [...res.topEntries, ...res.nestedEntries].join(' ').toLowerCase();
  if (res.topEntries.includes('package.json')) {
    res.stack.push('Node.js');
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(clean, 'package.json'), 'utf8'));
      if (pkg?.type === 'module') res.stack.push('ESM');
      if (pkg?.scripts?.test) res.testCommandHint = `npm test (${clip(pkg.scripts.test, 80)})`;
      else if (pkg?.scripts?.build) res.testCommandHint = `npm run build (${clip(pkg.scripts.build, 80)})`;
    } catch { /* ignore */ }
  }
  if (res.topEntries.includes('pyproject.toml') || /\.(py)\b/.test(allNames)) res.stack.push('Python');
  if (/\.(bas|inc|pb)\b/.test(allNames)) res.stack.push('PowerBASIC');
  if (/\.(ts|tsx)\b/.test(allNames)) res.stack.push('TypeScript');
  if (/\.(ps1|bat)\b/.test(allNames)) res.stack.push('PowerShell/Batch');
  if (res.topEntries.includes('tests/') || res.topEntries.includes('test/')) {
    if (!res.testCommandHint && res.stack.includes('Node.js')) res.testCommandHint = 'node --test tests/*.test.mjs';
  }

  // Read small bounded excerpts of key docs + keyword-matched files (max 4 files, <= 1200 chars each)
  const readList = [];
  for (const docName of ['README.md', 'AGENTS.md', 'SKILL.md', 'package.json']) {
    if (res.keyFiles.includes(docName)) readList.push({ rel: docName, full: path.join(clean, docName) });
  }
  for (const m of kwMatchedFiles) {
    if (!readList.some((x) => x.rel === m.rel)) readList.push(m);
  }
  for (const item of readList.slice(0, 4)) {
    try {
      const st = fs.statSync(item.full);
      if (st.size > 0 && st.size <= 256 * 1024) {
        const text = fs.readFileSync(item.full, 'utf8').trim();
        if (text) {
          res.excerpts.push({
            file: item.rel,
            excerpt: text.length > 1200 ? `${text.slice(0, 1199).trim()}…` : text,
          });
        }
      }
    } catch { /* ignore */ }
  }

  return res;
}

function buildDeterministicOptimization({
  roughPrompt = '',
  workScan = null,
  toolsScan = null,
  swarmMode = false,
  correction = '',
  lang = 'de',
} = {}) {
  const isEn = lang === 'en';
  const raw = String(roughPrompt || '').trim();
  const title = clip(raw.replace(/^[\s#*-]+/, ''), 72) || (isEn ? 'New Optimized Task' : 'Neuer optimierter Task');
  const findings = [];
  if (workScan?.exists) {
    const stackStr = workScan.stack.length ? workScan.stack.join(', ') : (isEn ? 'General workspace' : 'Allgemeiner Workspace');
    findings.push(isEn
      ? `Workfolder verified (${stackStr}): ${workScan.topEntries.slice(0, 8).join(', ') || '(empty)'}`
      : `Arbeitsordner geprüft (${stackStr}): ${workScan.topEntries.slice(0, 8).join(', ') || '(leer)'}`);
    if (workScan.testCommandHint) {
      findings.push(isEn ? `Detected verification command: ${workScan.testCommandHint}` : `Erkannter Prüf-/Testbefehl: ${workScan.testCommandHint}`);
    }
  } else if (workScan?.path) {
    findings.push(isEn ? `Workfolder not yet found on disk: ${workScan.path}` : `Arbeitsordner noch nicht vorhanden: ${workScan.path}`);
  }
  if (toolsScan?.exists) {
    findings.push(isEn
      ? `Tools folder available: ${toolsScan.path} (${toolsScan.topEntries.slice(0, 8).join(', ')})`
      : `Tools-Ordner verfügbar: ${toolsScan.path} (${toolsScan.topEntries.slice(0, 8).join(', ')})`);
  }

  const lines = [
    `# ${title}`,
    '',
    isEn ? '## Objective' : '## Ziel',
    raw,
  ];
  if (correction) {
    lines.push('', isEn ? '## Additional User Refinements' : '## Zusätzliche Vorgaben', correction);
  }
  lines.push('', isEn ? '## Workspace & Tools Context' : '## Arbeits- & Tools-Kontext');
  if (workScan?.path) lines.push(`- **Workfolder:** \`${workScan.path}\``);
  if (toolsScan?.path) lines.push(`- **Tools / Reference Folder:** \`${toolsScan.path}\``);
  if (workScan?.stack?.length) lines.push(`- **Detected Stack:** ${workScan.stack.join(', ')}`);
  if (workScan?.topEntries?.length) lines.push(`- **Key Top-Level Entries:** ${workScan.topEntries.slice(0, 12).map((x) => `\`${x}\``).join(', ')}`);
  if (toolsScan?.topEntries?.length) lines.push(`- **Available Tools/References:** ${toolsScan.topEntries.slice(0, 10).map((x) => `\`${x}\``).join(', ')}`);

  lines.push(
    '',
    isEn ? '## Execution & Verification Requirements' : '## Ausführungs- & Prüfregeln',
    isEn ? '- Inspect the exact target files first before editing; keep changes surgical and well-structured.' : '- Prüfe zuerst die relevanten Zieldateien vor Änderungen; arbeite gezielt und sauber.',
    isEn ? '- Do not break existing functionality or leave temporary/debug artifacts behind.' : '- Bestehende Funktionen nicht beschädigen und keine temporären Restdateien hinterlassen.',
    workScan?.testCommandHint
      ? (isEn ? `- Verify end-to-end using \`${workScan.testCommandHint}\` (plus syntax checks).` : `- Ende-zu-Ende verifizieren mit \`${workScan.testCommandHint}\` (inkl. Syntax-Checks).`)
      : (isEn ? '- Run appropriate build/syntax/test verification and summarize exact results.' : '- Passende Build-/Syntax-/Test-Prüfungen ausführen und Ergebnisse konkret zusammenfassen.')
  );

  // Recommend Swarm if multiple bullets or broad multi-module terms appear
  const bulletLines = raw.split(/\r?\n/).filter((l) => /^\s*(?:[-*•]|\d+[.)])\s+\S+/.test(l));
  const recommendSwarm = swarmMode || bulletLines.length >= 3 || /\b(parallel|swarm|all\s+modules|alle\s+module|multi[- ]?step|mehrere)\b/i.test(raw);
  const subtasks = [];
  if (swarmMode || recommendSwarm) {
    if (bulletLines.length >= 2) {
      for (const b of bulletLines.slice(0, 6)) {
        const cleanB = b.replace(/^\s*(?:[-*•]|\d+[.)])\s+/, '').trim();
        subtasks.push({
          title: clip(cleanB, 60),
          scope: workScan?.path || 'Target workspace',
          prompt: `${cleanB}\nWorkfolder: ${workScan?.path || '(workspace)'}${toolsScan?.path ? `\nToolsfolder: ${toolsScan.path}` : ''}`,
          deliverable: isEn ? 'Implemented & verified deliverable' : 'Umgesetztes & verifiziertes Ergebnis',
        });
      }
    } else {
      subtasks.push(
        {
          title: isEn ? `Core Implementation: ${clip(title, 42)}` : `Kern-Umsetzung: ${clip(title, 42)}`,
          scope: workScan?.topEntries?.slice(0, 4).join(', ') || 'Core files',
          prompt: `${raw}\nFocus on core implementation in ${workScan?.path || 'workspace'}.`,
          deliverable: isEn ? 'Clean implementation with syntax verification' : 'Saubere Umsetzung inkl. Syntax-Check',
        },
        {
          title: isEn ? `Tests & Verification: ${clip(title, 42)}` : `Tests & Verifikation: ${clip(title, 42)}`,
          scope: workScan?.testCommandHint || 'Tests & edge cases',
          prompt: `${raw}\nFocus on test coverage, edge cases, and verification without duplicating core edits.`,
          deliverable: isEn ? 'Green test/verification report' : 'Grüner Test- und Prüfbericht',
        }
      );
    }
  }

  return {
    title,
    optimizedPrompt: lines.join('\n'),
    findings,
    recommendSwarm,
    recommendedModel: recommendSwarm ? 'pro' : 'flash',
    subtasks: swarmMode ? subtasks : [],
    suggestedSubtasks: subtasks,
    by: 'deterministic',
  };
}

function buildOptimizerMessages({ roughPrompt, workScan, toolsScan, swarmMode, correction, previousDraft, lang }) {
  const isEn = lang === 'en';
  const dossierParts = [
    `Rough User Prompt:\n${roughPrompt}`,
    previousDraft ? `\nPrevious Optimized Draft:\n${clip(previousDraft, 2500)}` : '',
    correction ? `\nUser Correction / Refinement Request:\n${correction}` : '',
    `\nSwarm Mode Requested: ${swarmMode ? 'YES (must return 2-6 disjoint parallel Wave-1 subtasks)' : 'NO (single task, but set recommendSwarm=true if clearly multi-module)'}`,
  ];
  if (workScan?.path) {
    dossierParts.push(
      `\n--- WORKFOLDER STUDY (${workScan.path}) ---`,
      `Exists: ${workScan.exists}`,
      `Stack: ${workScan.stack.join(', ') || 'unknown'}`,
      `Top-level entries: ${workScan.topEntries.join(', ') || '(none)'}`,
      workScan.nestedEntries.length ? `Nested entries: ${workScan.nestedEntries.join(', ')}` : '',
      workScan.testCommandHint ? `Detected test/build command: ${workScan.testCommandHint}` : ''
    );
    for (const ex of (workScan.excerpts || [])) {
      dossierParts.push(`File excerpt [${ex.file}]:\n${ex.excerpt}`);
    }
  }
  if (toolsScan?.path) {
    dossierParts.push(
      `\n--- TOOLSFOLDER STUDY (${toolsScan.path}) ---`,
      `Exists: ${toolsScan.exists}`,
      `Entries: ${toolsScan.topEntries.join(', ') || '(none)'}`,
      toolsScan.nestedEntries.length ? `Nested: ${toolsScan.nestedEntries.slice(0, 16).join(', ')}` : ''
    );
    for (const ex of (toolsScan.excerpts || []).slice(0, 2)) {
      dossierParts.push(`Tool doc [${ex.file}]:\n${ex.excerpt}`);
    }
  }

  const sys = [
    'You are AntiDottie\'s Senior Task Architect & Prompt Optimizer.',
    'Study the grounded Workfolder and Toolsfolder scan below and transform the user\'s rough prompt into a crystal-clear, executable engineering prompt that cites real discovered paths, tools, constraints, and verification commands.',
    `Output language: ${isEn ? 'English' : 'German'}.`,
    'NEVER invent files that were not observed. NEVER recommend Anthropic/Claude models (use only Gemini tiers: "pro", "flash", "flash_lite").',
    'Reply STRICT JSON ONLY matching this exact schema:',
    '{"title":"concise <=72 chars","findings":["3-5 concrete facts discovered in folders"],"optimizedPrompt":"full structured markdown prompt ready to execute","recommendSwarm":boolean,"recommendedModel":"pro|flash|flash_lite","subtasks":[{"title":"short","scope":"non-overlapping files/module","prompt":"self-contained instructions","deliverable":"verified output"}]}',
  ].join('\n');

  return { sys, user: dossierParts.filter(Boolean).join('\n') };
}

function sleepMs(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function runDeepGeminiOptimize(sys, user, timeoutMs = 75000) {
  const fullPrompt = `${sys}\n\nDO NOT call any tools, DO NOT edit files, DO NOT run commands. Output STRICT JSON ONLY.\n\n${user}`;
  const created = await ag.createConversation({
    title: 'AntiDottie Prompt Optimizer',
    prompt: fullPrompt,
    model: 'pro',
    tags: ['ad-compactor'],
  });
  const cid = created.id;
  try {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await sleepMs(1000);
      let st = null;
      try { st = await ag.getConversation(cid); } catch {}
      const reply = ag.readLatestPlannerResponse(cid, -1);
      if (st?.runState === 'idle' && reply?.content) {
        return { text: reply.content, model: reply.model || 'gemini-pro' };
      }
    }
    throw new Error('Deep Gemini prompt optimizer timed out');
  } finally {
    try { await ag.archiveConversation(cid); } catch {}
  }
}

export async function optimizeTaskPrompt({
  roughPrompt = '',
  workFolder = '',
  toolsFolder = '',
  swarmMode = false,
  deepGemini = false,
  correction = '',
  previousDraft = '',
  lang = 'de',
  modelStatus = null,
  dataDir = '',
} = {}) {
  const cleanPrompt = String(roughPrompt || '').trim();
  if (!cleanPrompt) {
    throw new Error(lang === 'en' ? 'Rough prompt cannot be empty.' : 'Der Ausgangs-Prompt darf nicht leer sein.');
  }

  const keywords = extractPromptKeywords(`${cleanPrompt} ${correction}`);
  const workScan = scanFolderReadOnly(workFolder, { role: 'work', keywords });
  const toolsScan = scanFolderReadOnly(toolsFolder, { role: 'tools', keywords });

  if (dataDir && (workScan.path || toolsScan.path)) {
    recordFolderHistory(dataDir, { workFolder: workScan.path, toolsFolder: toolsScan.path });
  }

  const baseline = buildDeterministicOptimization({
    roughPrompt: cleanPrompt,
    workScan,
    toolsScan,
    swarmMode,
    correction,
    lang,
  });

  const { sys, user } = buildOptimizerMessages({
    roughPrompt: cleanPrompt,
    workScan,
    toolsScan,
    swarmMode,
    correction,
    previousDraft,
    lang,
  });

  const mergeParsed = (parsed, byLabel) => {
    if (!parsed || typeof parsed !== 'object' || !String(parsed.optimizedPrompt || '').trim()) return null;
    const validModels = new Set(['pro', 'flash', 'flash_lite']);
    const cleanSubs = Array.isArray(parsed.subtasks)
      ? parsed.subtasks
          .filter((s) => s && typeof s.title === 'string' && s.title.trim())
          .slice(0, 6)
          .map((s) => ({
            title: clip(s.title, 72),
            scope: clip(s.scope || workScan.path || 'Workspace', 120),
            prompt: String(s.prompt || s.title).trim(),
            deliverable: clip(s.deliverable || '', 160),
          }))
      : [];
    return {
      title: clip(parsed.title || baseline.title, 72),
      optimizedPrompt: String(parsed.optimizedPrompt).trim(),
      findings: Array.isArray(parsed.findings) && parsed.findings.length
        ? parsed.findings.slice(0, 6).map((x) => clip(x, 180))
        : baseline.findings,
      recommendSwarm: Boolean(parsed.recommendSwarm ?? baseline.recommendSwarm),
      recommendedModel: validModels.has(parsed.recommendedModel) ? parsed.recommendedModel : baseline.recommendedModel,
      subtasks: swarmMode ? (cleanSubs.length ? cleanSubs : baseline.suggestedSubtasks) : [],
      suggestedSubtasks: cleanSubs.length ? cleanSubs : baseline.suggestedSubtasks,
      by: byLabel,
      workScan: { path: workScan.path, exists: workScan.exists, stack: workScan.stack },
      toolsScan: { path: toolsScan.path, exists: toolsScan.exists, stack: toolsScan.stack },
    };
  };

  // Optional Deep Gemini Pro pass (isolated temp task, auto-archived)
  if (deepGemini && ag.bridgeAvailability().available) {
    try {
      const g = await runDeepGeminiOptimize(sys, user);
      const merged = mergeParsed(extractJson(g.text), `gemini:${g.model}`);
      if (merged) return merged;
    } catch { /* fall through cleanly to Local/Cloud AI */ }
  }

  // Default fast Local Port-8080 / Cloud Fallback AI pass
  if (modelStatus?.enabled) {
    try {
      const raw = await chatLocal(modelStatus, [
        { role: 'system', content: sys },
        { role: 'user', content: user },
      ], { maxTokens: 32768, temperature: 0.15, timeoutMs: 90000 });
      const merged = mergeParsed(extractJson(raw), modelStatus.model_id || 'local');
      if (merged) return merged;
    } catch { /* fall through to deterministic baseline */ }
  }

  return {
    ...baseline,
    workScan: { path: workScan.path, exists: workScan.exists, stack: workScan.stack },
    toolsScan: { path: toolsScan.path, exists: toolsScan.exists, stack: toolsScan.stack },
  };
}
