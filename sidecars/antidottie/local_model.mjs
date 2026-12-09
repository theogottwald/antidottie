// Local OpenAI-compatible model helpers (configurable port, 8080 by default) + optional Cloud Fallback.
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';

const ACTIVE_STATUS_VALUES = new Set(['loaded', 'ready', 'active', 'available']);

export function normalizeBaseUrl(raw) {
  let u = String(raw || '').trim();
  if (!u) return '';
  if (!/^https?:\/\//i.test(u)) u = `https://${u}`;
  u = u.replace(/\/+$/, '');
  u = u.replace(/\/chat\/completions$/i, '').replace(/\/models$/i, '');
  return u;
}

export function defaultLlmConfig(defaults = {}) {
  const host = String(defaults.host || '127.0.0.1').trim() || '127.0.0.1';
  const portNum = Number(defaults.port || 8080);
  const port = Number.isInteger(portNum) && portNum >= 1 && portNum <= 65535 ? portNum : 8080;
  return {
    host,
    port,
    cloudFallback: {
      enabled: false,
      baseUrl: '',
      apiKey: '',
      model: '',
    },
  };
}

export function loadLlmConfig(dataDir, defaults = {}) {
  const def = defaultLlmConfig(defaults);
  if (!dataDir) return def;
  const cfgFile = path.join(dataDir, 'llm_config.json');
  let raw = null;
  try {
    raw = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
  } catch {
    return def;
  }
  const host = String(raw?.host || def.host).trim() || def.host;
  const p = Number(raw?.port);
  const port = Number.isInteger(p) && p >= 1 && p <= 65535 ? p : def.port;
  const cf = raw?.cloudFallback && typeof raw.cloudFallback === 'object' ? raw.cloudFallback : {};
  return {
    host,
    port,
    cloudFallback: {
      enabled: Boolean(cf.enabled),
      baseUrl: normalizeBaseUrl(cf.baseUrl || ''),
      apiKey: String(cf.apiKey || '').trim(),
      model: String(cf.model || '').trim(),
    },
  };
}

export function saveLlmConfig(dataDir, patch = {}, defaults = {}) {
  if (!dataDir) throw new Error('dataDir missing');
  const prev = loadLlmConfig(dataDir, defaults);
  const host = patch.host !== undefined ? (String(patch.host).trim() || prev.host) : prev.host;
  let port = prev.port;
  if (patch.port !== undefined) {
    const p = Number(patch.port);
    if (!Number.isInteger(p) || p < 1 || p > 65535) {
      throw new Error('Port must be between 1 and 65535.');
    }
    port = p;
  }
  const pcf = patch.cloudFallback && typeof patch.cloudFallback === 'object' ? patch.cloudFallback : {};
  let apiKey = prev.cloudFallback.apiKey;
  if (pcf.clearApiKey === true) apiKey = '';
  else if (typeof pcf.apiKey === 'string' && pcf.apiKey.trim()) apiKey = pcf.apiKey.trim();

  const next = {
    host,
    port,
    cloudFallback: {
      enabled: pcf.enabled !== undefined ? Boolean(pcf.enabled) : prev.cloudFallback.enabled,
      baseUrl: pcf.baseUrl !== undefined ? normalizeBaseUrl(pcf.baseUrl) : prev.cloudFallback.baseUrl,
      apiKey,
      model: pcf.model !== undefined ? String(pcf.model || '').trim() : prev.cloudFallback.model,
    },
  };

  const cfgFile = path.join(dataDir, 'llm_config.json');
  fs.mkdirSync(path.dirname(cfgFile), { recursive: true });
  const tmp = `${cfgFile}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, cfgFile);
  return next;
}

export function publicLlmConfig(cfg) {
  const cf = cfg?.cloudFallback || {};
  const key = String(cf.apiKey || '');
  const mask = key.length >= 6 ? `${key.slice(0, 3)}••••${key.slice(-4)}` : (key ? '••••' : '');
  return {
    host: cfg?.host || '127.0.0.1',
    port: cfg?.port || 8080,
    cloudFallback: {
      enabled: Boolean(cf.enabled),
      baseUrl: cf.baseUrl || '',
      model: cf.model || '',
      hasApiKey: Boolean(key),
      apiKeyMask: mask,
    },
  };
}

function disabled(host, port, message, extra = {}) {
  return {
    enabled: false,
    status: 'DISABLED',
    source: 'none',
    host,
    port,
    base_url: `http://${host}:${port}/v1`,
    model_id: null,
    n_ctx: null,
    message,
    ...extra,
  };
}

function requestJson(urlStr, { method = 'GET', headers = {}, body = null, timeoutMs = 4000 } = {}) {
  return new Promise((resolve, reject) => {
    let url;
    try {
      url = new URL(urlStr);
    } catch {
      reject(new Error(`Invalid URL: ${urlStr}`));
      return;
    }
    const lib = url.protocol === 'https:' ? https : http;
    const reqHeaders = { Accept: 'application/json', ...headers };
    if (body !== null) {
      reqHeaders['Content-Type'] = reqHeaders['Content-Type'] || 'application/json';
      reqHeaders['Content-Length'] = String(Buffer.byteLength(body));
    }
    const req = lib.request(
      {
        hostname: url.hostname,
        port: url.port || (url.protocol === 'https:' ? 443 : 80),
        path: `${url.pathname}${url.search}`,
        method,
        headers: reqHeaders,
        timeout: timeoutMs,
      },
      (res) => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { raw += c; });
        res.on('end', () => resolve({ statusCode: res.statusCode || 0, raw }));
      }
    );
    req.on('timeout', () => { req.destroy(new Error('Request timeout')); });
    req.on('error', (err) => reject(err));
    if (body !== null) req.write(body);
    req.end();
  });
}

async function probeLocalOnly(host, port, timeoutMs = 2500) {
  try {
    const res = await requestJson(`http://${host}:${port}/v1/models`, { timeoutMs });
    if (res.statusCode !== 200) {
      return disabled(host, port, `Kein lokales Modell auf http://${host}:${port}/v1 aktiv (HTTP ${res.statusCode}).`);
    }
    const payload = JSON.parse(res.raw);
    const entries = (Array.isArray(payload?.data) && payload.data) ||
      (Array.isArray(payload?.models) && payload.models) || [];
    const active = entries.find((entry) => {
      if (!entry || typeof entry !== 'object') return false;
      if (typeof entry.id !== 'string' || !entry.id.trim()) return false;
      if (entry.status && typeof entry.status === 'object' && 'value' in entry.status) {
        const sv = String(entry.status.value || '').trim().toLowerCase();
        if (!ACTIVE_STATUS_VALUES.has(sv)) return false;
      }
      if (entry.asleep === true) return false;
      return true;
    });
    if (!active) {
      return disabled(host, port, `Kein geladenes, waches Modell auf http://${host}:${port}/v1 gefunden. AntiDottie bleibt deaktiviert.`);
    }
    const nCtx = active?.meta?.n_ctx || active?.meta?.context_length || active?.n_ctx || active?.context_length || null;
    return {
      enabled: true,
      status: 'ACTIVE',
      source: 'local',
      host,
      port,
      base_url: `http://${host}:${port}/v1`,
      model_id: String(active.id).trim(),
      n_ctx: typeof nCtx === 'number' ? nCtx : null,
      message: `Verbunden mit '${String(active.id).trim()}' auf http://${host}:${port}/v1.`,
    };
  } catch (err) {
    const isParse = err instanceof SyntaxError;
    return disabled(
      host,
      port,
      isParse
        ? `Ungueltige Antwort von http://${host}:${port}/v1/models.`
        : `Port ${port} nicht erreichbar. AntiDottie bleibt deaktiviert (kein Cloud-Fallback).`
    );
  }
}

export async function probeLocalModel(host, port, timeoutMs = 2500, cloudFallback = null) {
  const local = await probeLocalOnly(host, port, timeoutMs);
  if (local.enabled) return local;

  const cf = cloudFallback && typeof cloudFallback === 'object' ? cloudFallback : null;
  const baseUrl = cf ? normalizeBaseUrl(cf.baseUrl || '') : '';
  const model = cf ? String(cf.model || '').trim() : '';
  if (cf?.enabled && baseUrl && model) {
    return {
      enabled: true,
      status: 'CLOUD_FALLBACK',
      source: 'cloud',
      host,
      port,
      base_url: baseUrl,
      model_id: model,
      api_key: String(cf.apiKey || '').trim(),
      n_ctx: null,
      message: `Port ${port} offline – Cloud Fallback aktiv (${model} @ ${baseUrl}).`,
    };
  }
  return local;
}

export async function testLlmConnection(cfg, timeoutMs = 6000) {
  const host = cfg?.host || '127.0.0.1';
  const port = Number(cfg?.port || 8080);
  const t0 = Date.now();
  const local = await probeLocalOnly(host, port, Math.min(timeoutMs, 3000));
  if (local.enabled) {
    return {
      ok: true,
      source: 'local',
      model_id: local.model_id,
      base_url: local.base_url,
      n_ctx: local.n_ctx,
      latencyMs: Date.now() - t0,
      message: local.message,
    };
  }

  const cf = cfg?.cloudFallback || {};
  const baseUrl = normalizeBaseUrl(cf.baseUrl || '');
  const model = String(cf.model || '').trim();
  if (!cf.enabled) {
    return { ok: false, source: 'local', latencyMs: Date.now() - t0, message: local.message };
  }
  if (!baseUrl || !model) {
    return { ok: false, source: 'cloud', latencyMs: Date.now() - t0, message: 'Cloud Fallback enabled, but Endpoint Base URL or Model Name is missing.' };
  }

  const headers = {};
  if (cf.apiKey) headers.Authorization = `Bearer ${cf.apiKey}`;
  try {
    const modelsRes = await requestJson(`${baseUrl}/models`, { headers, timeoutMs });
    if (modelsRes.statusCode >= 200 && modelsRes.statusCode < 300) {
      return {
        ok: true,
        source: 'cloud',
        httpStatus: modelsRes.statusCode,
        model_id: model,
        base_url: baseUrl,
        latencyMs: Date.now() - t0,
        message: `Cloud Fallback reachable (${model} @ ${baseUrl}, HTTP ${modelsRes.statusCode}).`,
      };
    }
    if (modelsRes.statusCode === 404 || modelsRes.statusCode === 405) {
      const pingBody = JSON.stringify({ model, messages: [{ role: 'user', content: 'ping' }], max_tokens: 1, stream: false });
      const chatRes = await requestJson(`${baseUrl}/chat/completions`, { method: 'POST', headers, body: pingBody, timeoutMs });
      if (chatRes.statusCode >= 200 && chatRes.statusCode < 300) {
        return {
          ok: true,
          source: 'cloud',
          httpStatus: chatRes.statusCode,
          model_id: model,
          base_url: baseUrl,
          latencyMs: Date.now() - t0,
          message: `Cloud Fallback chat endpoint OK (${model}, HTTP ${chatRes.statusCode}).`,
        };
      }
      return {
        ok: false,
        source: 'cloud',
        httpStatus: chatRes.statusCode,
        latencyMs: Date.now() - t0,
        message: `Cloud Fallback HTTP ${chatRes.statusCode}: ${chatRes.raw.slice(0, 180)}`,
      };
    }
    return {
      ok: false,
      source: 'cloud',
      httpStatus: modelsRes.statusCode,
      latencyMs: Date.now() - t0,
      message: `Cloud Fallback HTTP ${modelsRes.statusCode}: ${modelsRes.raw.slice(0, 180)}`,
    };
  } catch (err) {
    return {
      ok: false,
      source: 'cloud',
      latencyMs: Date.now() - t0,
      message: `Cloud Fallback unreachable: ${err?.message || err}`,
    };
  }
}

// Single non-streaming chat completion against the local or cloud fallback OpenAI-compatible endpoint.
export async function chatLocal(modelStatus, messages, { maxTokens = 1200, temperature = 0.2, timeoutMs = 180000 } = {}) {
  if (!modelStatus?.enabled) {
    throw new Error('Kein lokales Modell aktiv.');
  }
  const baseUrl = normalizeBaseUrl(modelStatus.base_url || `http://${modelStatus.host}:${modelStatus.port}/v1`);
  const body = JSON.stringify({
    model: modelStatus.model_id,
    messages,
    temperature,
    max_tokens: maxTokens,
    stream: false,
  });
  const headers = {};
  if (modelStatus.api_key) {
    headers.Authorization = `Bearer ${modelStatus.api_key}`;
  }
  const res = await requestJson(`${baseUrl}/chat/completions`, { method: 'POST', headers, body, timeoutMs });
  if (res.statusCode < 200 || res.statusCode >= 300) {
    throw new Error(`Modell antwortete mit HTTP ${res.statusCode}.`);
  }
  try {
    const msg = JSON.parse(res.raw)?.choices?.[0]?.message || {};
    return String(msg.content || '').trim() || String(msg.reasoning_content || '').trim();
  } catch {
    throw new Error('Ungueltige Antwort vom Modell.');
  }
}

// Extract the first balanced JSON object from model text.
export function extractJson(text) {
  const s = String(text || '');
  const start = s.indexOf('{');
  if (start < 0) return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < s.length; i += 1) {
    const ch = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        try { return JSON.parse(s.slice(start, i + 1)); } catch { return null; }
      }
    }
  }
  return null;
}
