// Local OpenAI-compatible model helpers (configurable primary port, 8080 by default)
// + ordered multi-server failover chain (Cloud APIs or additional local AI servers on other ports),
// including built-in K2 (IFM AI) and Agnes AI presets with /v1/models discovery.
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';

const ACTIVE_STATUS_VALUES = new Set(['loaded', 'ready', 'active', 'available']);
const FALLBACK_PROBE_TTL_MS = 15000;
const LOCAL_PING_TTL_MS = 5000;
const fallbackProbeCache = new Map();

// ---- Model capability matrix (researched per provider, 2027-01) ----
// thinking: 'always' = reasoning cannot be switched off (GLM-5.3, K2 Horizon, deepseek-reasoner)
//           'toggle' = on/off only (Kimi K2 thinking.type, Qwen enable_thinking)
//           'effort' = graded effort levels (OpenAI/Gemini/Grok/Mistral/DeepSeek/GLM)
//           'none'   = no reasoning support (plain chat models)
// style: which native request knob to send
const CAP_EFFORT_GENERIC = { thinking: 'effort', style: 'reasoning_effort', efforts: ['low', 'high', 'max'], contexts: [] };
const CAP_ALWAYS = { thinking: 'always', style: 'thinking', efforts: ['low', 'high', 'max'], contexts: [] };
const CAP_NONE = { thinking: 'none', style: 'none', efforts: [], contexts: [] };
const CAP_TOGGLE_THINKING = { thinking: 'toggle', style: 'thinking', efforts: [], contexts: [] };
const CAP_TOGGLE_QWEN = { thinking: 'toggle', style: 'enable_thinking', efforts: [], contexts: [] };

export function capByModelId(modelId, baseUrl) {
  const id = String(modelId || '').toLowerCase();
  const url = String(baseUrl || '').toLowerCase();
  if (!id) return null;
  // OpenRouter first: model ids carry the upstream family (openai/, anthropic/, ...)
  // and OpenRouter's unified knob is `reasoning: { effort }` for ALL of them.
  if (url.includes('openrouter.ai')) {
    if (id.startsWith('openai/')) return { thinking: 'effort', style: 'reasoning', efforts: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh'], contexts: ['1m'] };
    if (id.startsWith('anthropic/')) return { thinking: 'effort', style: 'reasoning', efforts: ['low', 'medium', 'high', 'max'], contexts: ['512k'] };
    if (id.startsWith('google/')) return { thinking: 'effort', style: 'reasoning', efforts: ['low', 'medium', 'high'], contexts: ['1m'] };
    if (id.startsWith('z-ai/') || id.startsWith('zai/')) return { thinking: 'always', style: 'reasoning', efforts: ['low', 'high', 'max'], contexts: ['512k'] };
    if (id.startsWith('deepseek/')) return { thinking: 'effort', style: 'reasoning', efforts: ['low', 'high', 'max'], contexts: ['1m'] };
    if (id.startsWith('moonshotai/')) return { thinking: 'effort', style: 'reasoning', efforts: ['low', 'high', 'max'], contexts: ['1m'] };
    if (id.startsWith('qwen/')) return { thinking: 'effort', style: 'reasoning', efforts: ['low', 'high', 'max'], contexts: ['256k'] };
    // Unknown OpenRouter model: no curated entry — discovery (entry.reasoning) decides,
    // otherwise generic fallback applies. Returning null keeps isUnknown honest.
    return null;
  }
  // Anthropic direct (OpenAI compat): reasoning_effort is ignored; thinking is a budget.
  if (url.includes('api.anthropic.com') || id.startsWith('claude-')) {
    return { thinking: 'effort', style: 'anthropic-thinking', efforts: ['low', 'high', 'max'], contexts: ['512k'] };
  }
  if (url.includes('z.ai') || url.includes('bigmodel.cn') || id.startsWith('glm-')) {
    if (/^glm-5\.(3|4)/.test(id)) return { ...CAP_ALWAYS, contexts: ['512k'] };
    return { thinking: 'effort', style: 'thinking', efforts: ['low', 'high', 'max'], contexts: /glm-4\.[567]/.test(id) ? ['256k'] : ['512k'] };
  }
  if (url.includes('deepseek.com') || id.startsWith('deepseek-')) {
    if (id.includes('distill')) return { thinking: 'effort', style: 'thinking', efforts: ['low', 'high', 'max'], contexts: ['128k'] };
    if (id.includes('reasoner') || id.includes('r1')) return { ...CAP_ALWAYS, contexts: ['1m'] };
    return { thinking: 'effort', style: 'thinking', efforts: ['low', 'high', 'max'], contexts: ['1m'] };
  }
  if (url.includes('minimax') || id.startsWith('minimax-m')) {
    if (id.includes('m4')) return { thinking: 'effort', style: 'thinking', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], contexts: ['256k'] };
    return { thinking: 'always', style: 'thinking', efforts: ['high', 'max'], contexts: ['256k'] };
  }
  if (url.includes('moonshot') || id.startsWith('kimi-k')) {
    if (id.startsWith('kimi-k3')) return { thinking: 'always', style: 'reasoning_effort', efforts: ['low', 'high', 'max'], contexts: ['1m'] };
    if (id.startsWith('kimi-k3.2')) return { thinking: 'always', style: 'reasoning_effort', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], contexts: ['1m'] };
    if (id.includes('k2.7-code') || id.includes('k2.6')) return { thinking: 'always', style: 'reasoning_effort', efforts: ['low', 'high', 'max'], contexts: ['1m'] };
    return { ...CAP_TOGGLE_THINKING, contexts: ['256k'] };
  }
  if (url.includes('dashscope') || id.startsWith('qwen')) {
    if (/qwen3\.[78]/.test(id) || id.includes('thinking-only')) return { ...CAP_TOGGLE_QWEN, thinking: 'always', contexts: ['256k'] };
    return { ...CAP_TOGGLE_QWEN, contexts: id.includes('3.6') || id.includes('qwen3-max') ? ['1m'] : ['256k'] };
  }
  if (id.startsWith('gpt-4')) return CAP_NONE;
  if (url.includes('api.openai.com') || id.startsWith('gpt-5')) {
    return { thinking: 'effort', style: 'reasoning_effort', efforts: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh'], contexts: ['400k', '1m'] };
  }
  if (id.startsWith('o1') || id.startsWith('o3') || id.startsWith('o4')) {
    return { thinking: 'effort', style: 'reasoning_effort', efforts: ['low', 'medium', 'high'], contexts: ['128k'] };
  }
  if (url.includes('generativelanguage') || id.startsWith('gemini-')) {
    const xhigh = id.startsWith('gemini-4');
    return { thinking: 'effort', style: 'reasoning_effort', efforts: xhigh ? ['minimal', 'low', 'medium', 'high', 'xhigh'] : ['low', 'medium', 'high'], contexts: ['1m'] };
  }
  if (url.includes('api.x.ai') || id.startsWith('grok-')) {
    if (id.startsWith('grok-4.6') || id.startsWith('grok-4.7') || id.startsWith('grok-5')) return { thinking: 'effort', style: 'reasoning_effort', efforts: ['none', 'low', 'medium', 'high', 'xhigh'], contexts: ['1m'] };
    if (id.startsWith('grok-4.3')) return { thinking: 'effort', style: 'reasoning_effort', efforts: ['none', 'low', 'medium', 'high'], contexts: ['1m'] };
    return { thinking: 'effort', style: 'reasoning_effort', efforts: ['low', 'medium', 'high'], contexts: ['1m'] };
  }
  if (url.includes('api.mistral.ai') || id.startsWith('mistral-') || id.startsWith('devstral') || id.startsWith('magistral')) {
    if (id.startsWith('mistral-large') || id.startsWith('mistral-medium')) return { thinking: 'effort', style: 'reasoning_effort', efforts: ['low', 'medium', 'high'], contexts: ['128k'] };
    return { thinking: 'effort', style: 'reasoning_effort', efforts: ['none', 'low', 'medium', 'high'], contexts: ['128k'] };
  }
  if (url.includes('cohere.com') || id.startsWith('command-')) {
    return { thinking: 'effort', style: 'reasoning_effort', efforts: ['high'], contexts: ['128k'] };
  }
  if (url.includes('api.groq.com')) {
    if (id.includes('gpt-oss')) return { thinking: 'effort', style: 'reasoning_effort', efforts: ['low', 'medium', 'high'], contexts: ['128k'] };
    return CAP_NONE;
  }
  if (url.includes('api.ifm.ai') || id.includes('k2-horizon')) return { thinking: 'always', style: 'reasoning_effort', efforts: ['high', 'max'], contexts: ['512k'] };
  return null;
}

export function capabilitiesFor(modelId, baseUrl) {
  return capByModelId(modelId, baseUrl) || CAP_EFFORT_GENERIC;
}

// Map a Level-3 selection onto the provider's real knob.
// `null`/`undefined` caps means "unknown" — send nothing (preserve old behavior).
export function reasoningPayloadForLevel(level, caps) {
  const want = normalizeReasoningLevel(level);
  if (!caps || !caps.thinking || caps.thinking === 'none' || caps.style === 'none') return { payload: {}, effectiveLevel: 'off' };
  const c = caps;
  const sendEffort = (effort) => {
    switch (c.style) {
      case 'thinking': return { thinking: { type: 'enabled' }, reasoning_effort: effort };
      case 'reasoning': return { reasoning: { effort } };
      case 'enable_thinking': return { enable_thinking: true, thinking_budget: effort === 'low' ? 4096 : effort === 'high' ? 16384 : 32768 };
      case 'anthropic-thinking': return { thinking: { type: 'enabled', budget_tokens: effort === 'low' ? 4096 : effort === 'high' ? 16384 : 24576 } };
      default: return { reasoning_effort: effort };
    }
  };
  const deepest = () => c.efforts.includes('max') ? 'max' : c.efforts.includes('xhigh') ? 'xhigh' : c.efforts[c.efforts.length - 1];
  if (c.thinking === 'always') {
    // Continuous = deepest documented effort; off = cheapest (thinking cannot be disabled).
    const effort = want === 'continuous' ? deepest() : want === 'off' ? (c.efforts[0] || 'low') : (c.efforts.includes(want) ? want : (c.efforts.includes('high') ? 'high' : c.efforts[0] || 'low'));
    return { payload: sendEffort(effort), effectiveLevel: effort };
  }
  if (c.thinking === 'toggle') {
    if (want === 'off') return { payload: c.style === 'enable_thinking' ? { enable_thinking: false } : { thinking: { type: 'disabled' } }, effectiveLevel: 'off' };
    if (c.style === 'enable_thinking') {
      const effort = want === 'low' ? 'low' : want === 'high' ? 'high' : 'max';
      return { payload: sendEffort(effort), effectiveLevel: effort };
    }
    return { payload: { thinking: { type: 'enabled' } }, effectiveLevel: 'high' };
  }
  // effort-capable
  if (want === 'off') {
    if (c.style === 'thinking') return { payload: { thinking: { type: 'disabled' } }, effectiveLevel: 'off' };
    if (c.style === 'reasoning') return { payload: { reasoning: { enabled: false } }, effectiveLevel: 'off' };
    if (c.efforts.includes('none')) return { payload: sendEffort('none'), effectiveLevel: 'off' };
    return { payload: {}, effectiveLevel: 'off' };
  }
  if (want === 'continuous') {
    const effort = deepest();
    return { payload: sendEffort(effort), effectiveLevel: effort };
  }
  if (c.efforts.includes(want)) return { payload: sendEffort(want), effectiveLevel: want };
  const rank = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
  const wi = rank.indexOf(want);
  const below = [...c.efforts].reverse().find((e) => rank.indexOf(e) <= wi);
  const effort = below || c.efforts[0];
  return { payload: sendEffort(effort), effectiveLevel: effort };
}

// Short-prompt liveness probe. Requires HTTP 200 + a parseable, non-empty
// chat reply. No temperature (fixed-temperature models reject others),
// retries once without max_tokens for strict endpoints.
async function verifyModelWithPing(baseUrl, modelId, { apiKey = '', timeoutMs = 8000 } = {}) {
  const t0 = Date.now();
  const headers = {};
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  const tryOnce = (extra) => requestJson(`${baseUrl}/chat/completions`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model: modelId,
      messages: [{ role: 'user', content: 'Reply with exactly this text and nothing else: AD-OK' }],
      stream: false,
      ...extra,
    }),
    timeoutMs,
  });
  try {
    let res = await tryOnce({ max_tokens: 8 });
    if ((res.statusCode === 400 || res.statusCode === 422) && /max_tokens|max_completion_tokens|temperature/i.test(String(res.raw || ''))) {
      res = await tryOnce({});
    }
    if (res.statusCode !== 200) {
      return { ok: false, reason: `HTTP ${res.statusCode}`, latencyMs: Date.now() - t0 };
    }
    const msg = JSON.parse(res.raw)?.choices?.[0]?.message || {};
    const content = typeof msg.content === 'string' ? msg.content : Array.isArray(msg.content)
      ? msg.content.map((p) => (p && typeof p === 'object' ? String(p.text || '') : String(p || ''))).join('')
      : '';
    const reply = content.trim() || String(msg.reasoning_content || '').trim();
    if (!reply) return { ok: false, reason: 'leere Antwort', latencyMs: Date.now() - t0 };
    return { ok: true, latencyMs: Date.now() - t0, replyPreview: reply.slice(0, 40) };
  } catch (err) {
    return { ok: false, reason: err?.message || 'timeout', latencyMs: Date.now() - t0 };
  }
}

export const REASONING_LEVELS = Object.freeze([
  Object.freeze({ id: 'off', label: 'Off', labelDe: 'Aus' }),
  Object.freeze({ id: 'low', label: 'Low', labelDe: 'Niedrig' }),
  Object.freeze({ id: 'high', label: 'High', labelDe: 'Hoch' }),
  Object.freeze({ id: 'max', label: 'Max', labelDe: 'Max' }),
  Object.freeze({ id: 'continuous', label: 'Continuous thinking', labelDe: 'Kontinuierliches Denken' }),
]);

// Context window choices shown beside the model name (level 2b).
export const CONTEXT_WINDOWS = Object.freeze([
  Object.freeze({ id: 'auto', label: 'Auto (server)', labelDe: 'Auto (Server)' }),
  Object.freeze({ id: '128k', label: '128K', labelDe: '128K' }),
  Object.freeze({ id: '256k', label: '256K', labelDe: '256K' }),
  Object.freeze({ id: '512k', label: '512K', labelDe: '512K' }),
  Object.freeze({ id: '1m', label: '1M', labelDe: '1M' }),
]);

export function isValidReasoningLevel(id) {
  return REASONING_LEVELS.some((l) => l.id === id);
}

export function isValidContextWindow(id) {
  return CONTEXT_WINDOWS.some((c) => c.id === id);
}

export function contextWindowTokens(id) {
  return { '128k': 128000, '256k': 256000, '512k': 524288, '1m': 1048576 }[id] || 0;
}

export function normalizeReasoningLevel(v) {
  const s = String(v || '').trim().toLowerCase();
  return isValidReasoningLevel(s) ? s : 'off';
}

export function normalizeContextWindow(v) {
  const s = String(v || '').trim().toLowerCase();
  return isValidContextWindow(s) ? s : 'auto';
}

export const FALLBACK_PRESETS = Object.freeze([
  Object.freeze({
    id: 'k2',
    preset: 'k2',
    name: 'K2 (IFM AI)',
    baseUrl: 'https://api.ifm.ai/v1',
    docsUrl: 'https://api.ifm.ai',
    defaultModel: 'IFM/K2-Horizon-375B-A23B',
    models: [
      { id: 'IFM/K2-Horizon-375B-A23B', label: 'K2 Horizon 375B', context: '512k' },
    ],
  }),
  Object.freeze({
    id: 'agnes-ai',
    preset: 'agnes-ai',
    name: 'Agnes AI',
    baseUrl: 'https://apihub.agnes-ai.com/v1',
    docsUrl: 'https://platform.agnes-ai.com/',
    defaultModel: '',
    models: [],
  }),
  Object.freeze({
    id: 'glm',
    preset: 'glm',
    name: 'GLM (Zhipu / Z.AI)',
    baseUrl: 'https://api.z.ai/api/paas/v4',
    docsUrl: 'https://docs.z.ai/',
    defaultModel: 'glm-5.3',
    models: [
      { id: 'glm-5.3', label: 'GLM-5.3', context: '512k' },
      { id: 'glm-5.1', label: 'GLM-5.1', context: '512k' },
      { id: 'glm-5', label: 'GLM-5', context: '512k' },
      { id: 'glm-4.7', label: 'GLM-4.7', context: '256k' },
      { id: 'glm-4.6', label: 'GLM-4.6', context: '256k' },
    ],
    endpoints: [
      { url: 'https://api.z.ai/api/paas/v4', label: 'Z.AI (International)' },
      { url: 'https://open.bigmodel.cn/api/paas/v4', label: 'BigModel (China)' },
      { url: 'https://api.z.ai/api/coding/paas/v4', label: 'Z.AI Coding Plan' },
      { url: 'https://open.bigmodel.cn/api/coding/paas/v4', label: 'BigModel Coding Plan' },
    ],
  }),
  Object.freeze({
    id: 'minimax',
    preset: 'minimax',
    name: 'MiniMax',
    baseUrl: 'https://api.minimax.io/v1',
    docsUrl: 'https://platform.minimax.io/docs',
    defaultModel: 'MiniMax-M2.5',
    models: [
      { id: 'MiniMax-M2.5', label: 'MiniMax-M2.5', context: '256k' },
      { id: 'MiniMax-M2.1', label: 'MiniMax-M2.1', context: '256k' },
      { id: 'MiniMax-M2', label: 'MiniMax-M2', context: '256k' },
    ],
    endpoints: [
      { url: 'https://api.minimax.io/v1', label: 'MiniMax (International)' },
      { url: 'https://api.minimaxi.com/v1', label: 'MiniMax (China)' },
    ],
  }),
  Object.freeze({
    id: 'deepseek',
    preset: 'deepseek',
    name: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com/v1',
    docsUrl: 'https://platform.deepseek.com/api_keys',
    defaultModel: 'deepseek-chat',
    models: [
      { id: 'deepseek-chat', label: 'DeepSeek Chat (V4)', context: '1m' },
      { id: 'deepseek-reasoner', label: 'DeepSeek Reasoner (R1)', context: '1m' },
    ],
    endpoints: [
      { url: 'https://api.deepseek.com/v1', label: 'DeepSeek (api.deepseek.com)' },
      { url: 'https://api.deepseek.com', label: 'DeepSeek (no /v1)' },
    ],
  }),
]);

// Generic provider catalogue for the "Other provider" fallback card. First entry per provider is the default.
export const PROVIDER_CATALOG = Object.freeze([
  Object.freeze({ name: 'OpenAI', url: 'https://api.openai.com/v1', docsUrl: 'https://platform.openai.com/api-keys', defaultModel: 'gpt-5.4', models: [
    { id: 'gpt-5.4', label: 'GPT-5.4', context: '1m' },
    { id: 'gpt-5.3-codex', label: 'GPT-5.3 Codex', context: '400k' },
    { id: 'gpt-5.2', label: 'GPT-5.2', context: '400k' },
    { id: 'gpt-5.1', label: 'GPT-5.1', context: '400k' },
  ] }),
  Object.freeze({ name: 'OpenRouter', url: 'https://openrouter.ai/api/v1', docsUrl: 'https://openrouter.ai/keys', defaultModel: '', models: [] }),
  Object.freeze({ name: 'Google Gemini', url: 'https://generativelanguage.googleapis.com/v1beta/openai', docsUrl: 'https://aistudio.google.com/apikey', defaultModel: 'gemini-3.1-pro-preview', models: [
    { id: 'gemini-3.1-pro-preview', label: 'Gemini 3.1 Pro', context: '1m' },
    { id: 'gemini-3.5-flash', label: 'Gemini 3.5 Flash', context: '1m' },
    { id: 'gemini-3.1-flash-lite', label: 'Gemini 3.1 Flash Lite', context: '1m' },
  ] }),
  Object.freeze({ name: 'xAI Grok', url: 'https://api.x.ai/v1', docsUrl: 'https://console.x.ai/team/default/api-keys', defaultModel: 'grok-4.3', models: [
    { id: 'grok-4.3', label: 'Grok 4.3', context: '1m' },
    { id: 'grok-4.1-fast', label: 'Grok 4.1 Fast', context: '1m' },
    { id: 'grok-4', label: 'Grok 4', context: '1m' },
  ] }),
  Object.freeze({ name: 'Anthropic', url: 'https://api.anthropic.com/v1', docsUrl: 'https://console.anthropic.com/settings/keys', defaultModel: 'claude-sonnet-4-6', models: [
    { id: 'claude-opus-4-8', label: 'Claude Opus 4.8', context: '512k' },
    { id: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6', context: '512k' },
    { id: 'claude-haiku-4-5', label: 'Claude Haiku 4.5', context: '256k' },
  ] }),
  Object.freeze({ name: 'Mistral AI', url: 'https://api.mistral.ai/v1', docsUrl: 'https://console.mistral.ai/api-keys', defaultModel: 'mistral-large-latest', models: [
    { id: 'mistral-large-latest', label: 'Mistral Large', context: '128k' },
    { id: 'mistral-medium-latest', label: 'Mistral Medium', context: '128k' },
    { id: 'devstral-medium-latest', label: 'Devstral Medium', context: '128k' },
  ] }),
  Object.freeze({ name: 'Cohere', url: 'https://api.cohere.com/compatibility/v1', docsUrl: 'https://dashboard.cohere.com/api-keys', defaultModel: 'command-a-03-2025' }),
  Object.freeze({ name: 'Groq', url: 'https://api.groq.com/openai/v1', docsUrl: 'https://console.groq.com/keys', defaultModel: 'llama-3.3-70b-versatile', models: [
    { id: 'llama-3.3-70b-versatile', label: 'Llama 3.3 70B', context: '128k' },
    { id: 'openai/gpt-oss-120b', label: 'GPT-OSS 120B', context: '128k' },
    { id: 'moonshotai/kimi-k2-instruct-0905', label: 'Kimi K2', context: '128k' },
  ] }),
  Object.freeze({ name: 'Together AI', url: 'https://api.together.xyz/v1', docsUrl: 'https://api.together.ai/settings/api-keys', defaultModel: '' }),
  Object.freeze({ name: 'Fireworks AI', url: 'https://api.fireworks.ai/inference/v1', docsUrl: 'https://fireworks.ai/account/api-keys', defaultModel: '' }),
  Object.freeze({ name: 'Perplexity', url: 'https://api.perplexity.ai', docsUrl: 'https://www.perplexity.ai/settings/api', defaultModel: 'sonar-pro' }),
  Object.freeze({ name: 'DeepInfra', url: 'https://api.deepinfra.com/v1/openai', docsUrl: 'https://deepinfra.com/dash/api_keys', defaultModel: '' }),
  Object.freeze({ name: 'Baseten', url: 'https://inference.baseten.co/v1', docsUrl: 'https://app.baseten.co/api-keys', defaultModel: '' }),
  Object.freeze({ name: 'Novita AI', url: 'https://api.novita.ai/v3/openai', docsUrl: 'https://novita.ai/settings/token', defaultModel: '' }),
  Object.freeze({ name: 'SiliconFlow', url: 'https://api.siliconflow.com/v1', docsUrl: 'https://cloud.siliconflow.com/account/ak', defaultModel: '' }),
  Object.freeze({ name: 'Kimi (Moonshot)', url: 'https://api.moonshot.ai/v1', docsUrl: 'https://platform.moonshot.ai/console/api-keys', defaultModel: 'kimi-k3', models: [
    { id: 'kimi-k3', label: 'Kimi K3', context: '1m' },
    { id: 'kimi-k3.1-pro', label: 'Kimi K3.1 Pro', context: '1m' },
    { id: 'kimi-k3.2-flash', label: 'Kimi K3.2 Flash', context: '1m' },
    { id: 'kimi-k2.6', label: 'Kimi K2.6', context: '1m' },
    { id: 'kimi-k2.7-code', label: 'Kimi K2.7 Code', context: '1m' },
  ] }),
  Object.freeze({ name: 'Qwen (Alibaba)', url: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1', docsUrl: 'https://bailian.console.aliyun.com/?tab=model#/api-key', defaultModel: 'qwen3.6-plus', models: [
    { id: 'qwen3.6-plus', label: 'Qwen 3.6 Plus', context: '1m' },
    { id: 'qwen3-max', label: 'Qwen 3 Max', context: '256k' },
    { id: 'qwen3-coder-plus', label: 'Qwen 3 Coder Plus', context: '256k' },
  ] }),
  Object.freeze({ name: 'Llama (Meta)', url: 'https://api.llama.com/v1', docsUrl: 'https://console.llama.com', defaultModel: '' }),
]);

export function clearFallbackProbeCache() {
  fallbackProbeCache.clear();
}

export function invalidateLocalProbeCache(host, port) {
  fallbackProbeCache.delete(`local|${host}:${port}`);
}

export function normalizeBaseUrl(raw) {
  let u = String(raw || '').trim();
  if (!u) return '';
  if (!/^https?:\/\//i.test(u)) {
    const isLocalHost = /^(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|10\.\d+|192\.168\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+)(?::\d+)?(?:\/|$)/i.test(u);
    u = `${isLocalHost ? 'http' : 'https'}://${u}`;
  }
  u = u.replace(/\/+$/, '');
  u = u.replace(/\/chat\/completions$/i, '').replace(/\/models$/i, '');
  return u;
}

export function isLocalEndpointUrl(raw) {
  try {
    const u = new URL(normalizeBaseUrl(raw));
    const h = u.hostname.toLowerCase();
    return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]' || h === '0.0.0.0'
      || /^192\.168\./.test(h) || /^10\./.test(h) || /^172\.(1[6-9]|2\d|3[01])\./.test(h);
  } catch {
    return false;
  }
}

function presetById(id) {
  return FALLBACK_PRESETS.find((p) => p.id === id) || null;
}

function detectPresetForUrl(baseUrl) {
  const low = String(baseUrl || '').toLowerCase();
  if (low.includes('api.ifm.ai')) return 'k2';
  if (low.includes('apihub.agnes-ai.com') || low.includes('agnes-ai.com')) return 'agnes-ai';
  if (low.includes('api.z.ai') || low.includes('open.bigmodel.cn')) return 'glm';
  if (low.includes('api.minimax.io') || low.includes('api.minimaxi.com')) return 'minimax';
  if (low.includes('api.deepseek.com')) return 'deepseek';
  return 'custom';
}

function makePresetEntry(presetDef, overrides = {}) {
  return {
    id: presetDef.id,
    preset: presetDef.preset,
    name: String(overrides.name || presetDef.name).trim() || presetDef.name,
    enabled: Boolean(overrides.enabled),
    baseUrl: normalizeBaseUrl(overrides.baseUrl || presetDef.baseUrl) || presetDef.baseUrl,
    apiKey: String(overrides.apiKey || '').trim(),
    model: String(overrides.model || '').trim(),
    reasoningLevel: normalizeReasoningLevel(overrides.reasoningLevel),
    contextWindow: normalizeContextWindow(overrides.contextWindow),
    cachedModels: Array.isArray(overrides.cachedModels)
      ? [...new Set(overrides.cachedModels.map((m) => String(m || '').trim()).filter(Boolean))].slice(0, 100)
      : [],
    docsUrl: presetDef.docsUrl || '',
    endpoints: Array.isArray(presetDef.endpoints) ? [...presetDef.endpoints] : [],
  };
}

function normalizeFallbackEntry(raw, prevById = new Map()) {
  if (!raw || typeof raw !== 'object') return null;
  const rawId = String(raw.id || '').trim();
  const presetFromId = presetById(rawId);
  const presetFromField = presetById(String(raw.preset || '').trim());
  const presetDef = presetFromId || presetFromField;
  const id = presetDef ? presetDef.id : (rawId || `fb-${crypto.randomBytes(4).toString('hex')}`);
  const prev = prevById.get(id) || null;

  let apiKey = prev ? String(prev.apiKey || '') : '';
  if (raw.clearApiKey === true) apiKey = '';
  else if (typeof raw.apiKey === 'string' && raw.apiKey.trim()) apiKey = raw.apiKey.trim();

  const baseUrl = raw.baseUrl !== undefined
    ? (normalizeBaseUrl(raw.baseUrl) || (presetDef ? presetDef.baseUrl : ''))
    : (prev?.baseUrl || (presetDef ? presetDef.baseUrl : ''));

  const name = raw.name !== undefined
    ? (String(raw.name || '').trim() || (presetDef ? presetDef.name : baseUrl || 'Fallback Server'))
    : (prev?.name || (presetDef ? presetDef.name : baseUrl || 'Fallback Server'));

  const model = raw.model !== undefined
    ? String(raw.model || '').trim()
    : (prev?.model || '');

  const cachedModels = Array.isArray(raw.cachedModels)
    ? [...new Set(raw.cachedModels.map((m) => String(m || '').trim()).filter(Boolean))].slice(0, 100)
    : (Array.isArray(prev?.cachedModels) ? prev.cachedModels : []);

  const reasoningLevel = raw.reasoningLevel !== undefined
    ? normalizeReasoningLevel(raw.reasoningLevel)
    : normalizeReasoningLevel(prev?.reasoningLevel);
  const contextWindow = raw.contextWindow !== undefined
    ? normalizeContextWindow(raw.contextWindow)
    : normalizeContextWindow(prev?.contextWindow);

  return {
    id,
    preset: presetDef ? presetDef.preset : 'custom',
    name,
    enabled: raw.enabled !== undefined ? Boolean(raw.enabled) : Boolean(prev?.enabled),
    baseUrl,
    apiKey,
    model,
    reasoningLevel,
    contextWindow,
    cachedModels,
    docsUrl: presetDef?.docsUrl || '',
    endpoints: Array.isArray(presetDef?.endpoints) ? presetDef.endpoints : [],
    // Keep custom-provider model lists (OpenAI/Gemini/Qwen...) across saves.
    models: Array.isArray(raw.models) && raw.models.length ? raw.models : (Array.isArray(presetDef?.models) ? presetDef.models : (Array.isArray(prev?.models) ? prev.models : [])),
  };
}

function ensureBuiltInPresets(entries) {
  const out = [];
  const seen = new Set();
  for (const e of entries || []) {
    if (!e || !e.id || seen.has(e.id)) continue;
    seen.add(e.id);
    out.push(e);
  }
  for (const p of FALLBACK_PRESETS) {
    if (!seen.has(p.id)) {
      out.push(makePresetEntry(p));
      seen.add(p.id);
    }
  }
  return out;
}

function deriveLegacyCloudFallback(fallbacks) {
  const list = Array.isArray(fallbacks) ? fallbacks : [];
  const active = list.find((f) => f.enabled && f.baseUrl) || list.find((f) => f.baseUrl) || null;
  if (!active) {
    return { enabled: false, baseUrl: '', apiKey: '', model: '' };
  }
  return {
    enabled: Boolean(active.enabled),
    baseUrl: active.baseUrl || '',
    apiKey: active.apiKey || '',
    model: active.model || '',
  };
}

export function defaultLlmConfig(defaults = {}) {
  const host = String(defaults.host || '127.0.0.1').trim() || '127.0.0.1';
  const portNum = Number(defaults.port || 8080);
  const port = Number.isInteger(portNum) && portNum >= 1 && portNum <= 65535 ? portNum : 8080;
  const fallbacks = ensureBuiltInPresets([]);
  return {
    host,
    port,
    localEnabled: true,
    fallbacks,
    cloudFallback: deriveLegacyCloudFallback(fallbacks),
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

  let fallbacks = [];
  if (Array.isArray(raw?.fallbacks) && raw.fallbacks.length) {
    for (const item of raw.fallbacks) {
      const norm = normalizeFallbackEntry(item);
      if (norm) fallbacks.push(norm);
    }
    fallbacks = ensureBuiltInPresets(fallbacks);
  } else {
    // Seamless migration from legacy single cloudFallback object
    const cf = raw?.cloudFallback && typeof raw.cloudFallback === 'object' ? raw.cloudFallback : {};
    const legacyUrl = normalizeBaseUrl(cf.baseUrl || '');
    const legacyKey = String(cf.apiKey || '').trim();
    const legacyModel = String(cf.model || '').trim();
    const legacyEnabled = Boolean(cf.enabled);
    const matchedPreset = legacyUrl ? detectPresetForUrl(legacyUrl) : 'custom';

    const built = [];
    if (legacyUrl && matchedPreset === 'custom') {
      built.push({
        id: 'custom-migrated',
        preset: 'custom',
        name: isLocalEndpointUrl(legacyUrl) ? `Local (${legacyUrl})` : 'Custom Fallback',
        enabled: legacyEnabled,
        baseUrl: legacyUrl,
        apiKey: legacyKey,
        model: legacyModel,
        cachedModels: legacyModel ? [legacyModel] : [],
        docsUrl: '',
      });
    }
    for (const pr of FALLBACK_PRESETS) {
      if (legacyUrl && matchedPreset === pr.id) {
        built.push(makePresetEntry(pr, {
          enabled: legacyEnabled,
          baseUrl: legacyUrl,
          apiKey: legacyKey,
          model: legacyModel,
          cachedModels: legacyModel ? [legacyModel] : [],
        }));
      } else {
        built.push(makePresetEntry(pr));
      }
    }
    fallbacks = ensureBuiltInPresets(built);
  }

  return {
    host,
    port,
    localEnabled: raw?.localEnabled !== false,
    fallbacks,
    cloudFallback: deriveLegacyCloudFallback(fallbacks),
  };
}

export function saveLlmConfig(dataDir, patch = {}, defaults = {}) {
  if (!dataDir) throw new Error('dataDir missing');
  const prev = loadLlmConfig(dataDir, defaults);
  const host = patch.host !== undefined ? (String(patch.host).trim() || prev.host) : prev.host;
  const localEnabled = typeof patch.localEnabled === 'boolean' ? patch.localEnabled : (prev.localEnabled !== false);
  let port = prev.port;
  if (patch.port !== undefined) {
    const p = Number(patch.port);
    if (!Number.isInteger(p) || p < 1 || p > 65535) {
      throw new Error('Port must be between 1 and 65535.');
    }
    port = p;
  }

  const prevById = new Map((prev.fallbacks || []).map((f) => [f.id, f]));
  let nextFallbacks = prev.fallbacks;

  if (Array.isArray(patch.fallbacks)) {
    const built = [];
    for (const item of patch.fallbacks) {
      const norm = normalizeFallbackEntry(item, prevById);
      if (norm) built.push(norm);
    }
    nextFallbacks = ensureBuiltInPresets(built);
  } else if (patch.cloudFallback && typeof patch.cloudFallback === 'object') {
    // Legacy single-fallback patch support
    const pcf = patch.cloudFallback;
    const targetUrl = pcf.baseUrl !== undefined ? normalizeBaseUrl(pcf.baseUrl) : prev.cloudFallback.baseUrl;
    const matchedPreset = targetUrl ? detectPresetForUrl(targetUrl) : 'custom';
    const targetId = matchedPreset !== 'custom'
      ? matchedPreset
      : ((prev.fallbacks.find((f) => f.preset === 'custom') || prev.fallbacks[0])?.id || 'custom-1');
    const existing = prevById.get(targetId);
    const updated = normalizeFallbackEntry({ id: targetId, ...(existing || {}), ...pcf }, prevById);
    nextFallbacks = ensureBuiltInPresets(
      existing
        ? prev.fallbacks.map((f) => (f.id === targetId ? updated : f))
        : [updated, ...prev.fallbacks]
    );
  }

  const next = {
    host,
    port,
    localEnabled,
    fallbacks: nextFallbacks,
    cloudFallback: deriveLegacyCloudFallback(nextFallbacks),
  };

  const cfgFile = path.join(dataDir, 'llm_config.json');
  fs.mkdirSync(path.dirname(cfgFile), { recursive: true });
  const tmp = `${cfgFile}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, cfgFile);
  clearFallbackProbeCache();
  return next;
}

function maskKey(apiKey) {
  const key = String(apiKey || '');
  return key.length >= 6 ? `${key.slice(0, 3)}••••${key.slice(-4)}` : (key ? '••••' : '');
}

export function publicLlmConfig(cfg) {
  const fallbacks = (Array.isArray(cfg?.fallbacks) ? cfg.fallbacks : ensureBuiltInPresets([])).map((f) => ({
    id: f.id,
    preset: f.preset || 'custom',
    name: f.name || f.baseUrl || 'Fallback Server',
    enabled: Boolean(f.enabled),
    baseUrl: f.baseUrl || '',
    model: f.model || '',
    reasoningLevel: normalizeReasoningLevel(f.reasoningLevel),
    contextWindow: normalizeContextWindow(f.contextWindow),
    cachedModels: Array.isArray(f.cachedModels) ? f.cachedModels : [],
    docsUrl: f.docsUrl || '',
    endpoints: Array.isArray(f.endpoints) ? f.endpoints : (presetById(f.preset || f.id || '')?.endpoints || []),
    models: Array.isArray(f.models) && f.models.length ? f.models : (presetById(f.preset || f.id || '')?.models || []),
    caps: capByModelId(f.model || presetById(f.preset || f.id || '')?.defaultModel || '', f.baseUrl || '') || null,
    isLocal: isLocalEndpointUrl(f.baseUrl || ''),
    hasApiKey: Boolean(f.apiKey),
    apiKeyMask: maskKey(f.apiKey),
  }));
  const cf = cfg?.cloudFallback || deriveLegacyCloudFallback(cfg?.fallbacks || []);
  return {
    host: cfg?.host || '127.0.0.1',
    port: cfg?.port || 8080,
    localEnabled: cfg?.localEnabled !== false,
    fallbacks,
    presets: FALLBACK_PRESETS,
    providerCatalog: PROVIDER_CATALOG,
    reasoningLevels: REASONING_LEVELS,
    contextWindows: CONTEXT_WINDOWS,
    cloudFallback: {
      enabled: Boolean(cf.enabled),
      baseUrl: cf.baseUrl || '',
      model: cf.model || '',
      hasApiKey: Boolean(cf.apiKey),
      apiKeyMask: maskKey(cf.apiKey),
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

function parseModelsPayload(rawText) {
  const payload = JSON.parse(rawText);
  const rawEntries = Array.isArray(payload)
    ? payload
    : ((Array.isArray(payload?.data) && payload.data) || (Array.isArray(payload?.models) && payload.models) || []);
  const models = [];
  const nCtxByModel = {};
  const modelCaps = {};
  for (const entry of rawEntries) {
    if (typeof entry === 'string' && entry.trim()) {
      models.push(entry.trim());
      continue;
    }
    if (!entry || typeof entry !== 'object') continue;
    const id = String(entry.id || entry.name || entry.model || '').trim();
    if (!id) continue;
    if (entry.status && typeof entry.status === 'object' && 'value' in entry.status) {
      const sv = String(entry.status.value || '').trim().toLowerCase();
      if (!ACTIVE_STATUS_VALUES.has(sv)) continue;
    }
    if (entry.asleep === true) continue;
    models.push(id);
    const nCtx = entry?.meta?.n_ctx || entry?.meta?.context_length || entry?.n_ctx || entry?.context_length || entry?.contextLength || null;
    if (typeof nCtx === 'number' && nCtx > 0) nCtxByModel[id] = nCtx;
    // Capability discovery: OpenRouter exposes supported_parameters + context_length;
    // other servers expose top_provider / architecture flags. Capture what we see.
    const supported = Array.isArray(entry.supported_parameters) ? entry.supported_parameters.map((s) => String(s).toLowerCase()) : [];
    const arch = entry.architecture && typeof entry.architecture === 'object' ? entry.architecture : {};
    // OpenRouter puts a real reasoning object at top level: { supported_efforts, mandatory, ... }
    const orReasoning = entry.reasoning && typeof entry.reasoning === 'object' ? entry.reasoning : null;
    if (supported.length || typeof nCtx === 'number' || arch.reasoning || arch.modality || orReasoning) {
      modelCaps[id] = {
        ...(typeof nCtx === 'number' && nCtx > 0 ? { contextTokens: nCtx } : {}),
        ...(supported.length ? { supportedParameters: supported } : {}),
        ...(arch.reasoning ? { reasoning: true } : {}),
        ...(arch.modality ? { modality: arch.modality } : {}),
        ...(orReasoning ? {
          reasoningEfforts: Array.isArray(orReasoning.supported_efforts) ? orReasoning.supported_efforts.map((e) => String(e).toLowerCase()) : [],
          reasoningMandatory: Boolean(orReasoning.mandatory),
          reasoningDefaultEffort: typeof orReasoning.default_effort === 'string' ? orReasoning.default_effort.toLowerCase() : '',
        } : {}),
      };
    }
  }
  return { models: [...new Set(models)], nCtxByModel, modelCaps };
}

async function probeLocalOnly(host, port, timeoutMs = 2500, { bypassCache = false } = {}) {
  const cacheKey = `local|${host}:${port}`;
  if (!bypassCache) {
    const cached = fallbackProbeCache.get(cacheKey);
    if (cached && (Date.now() - cached.at) < LOCAL_PING_TTL_MS) return cached.result;
  }
  const finish = (result) => {
    // bypassCache means "skip read" only — always write the fresh result.
    fallbackProbeCache.set(cacheKey, { at: Date.now(), result });
    return result;
  };
  try {
    const res = await requestJson(`http://${host}:${port}/v1/models`, { timeoutMs });
    if (res.statusCode !== 200) {
      return finish(disabled(host, port, `Kein lokales Modell auf http://${host}:${port}/v1 aktiv (HTTP ${res.statusCode}).`));
    }
    const { models, nCtxByModel } = parseModelsPayload(res.raw);
    const firstId = models[0] || '';
    if (!firstId) {
      return finish(disabled(host, port, `Kein geladenes, waches Modell auf http://${host}:${port}/v1 gefunden. AntiDottie bleibt deaktiviert.`));
    }
    // Liveness ping: try chat-looking models in order (skip obvious
    // embedding/reranker/audio ids) until one answers with the marker.
    let chosen = null;
    let lastPing = null;
    for (const candidate of models) {
      if (/(embed|rerank|whisper|tts|speech|audio|dall|image|moderation)/i.test(candidate)) continue;
      const ping = await verifyModelWithPing(`http://${host}:${port}/v1`, candidate, { timeoutMs: Math.max(timeoutMs, 2000) });
      if (ping.ok) { chosen = candidate; lastPing = ping; break; }
      lastPing = ping;
    }
    if (!chosen) {
      return finish(disabled(host, port, `Kein geladenes Modell auf http://${host}:${port}/v1 antwortet brauchbar (${lastPing?.reason || 'Ping fehlgeschlagen'}). Fallback wird geprueft.`));
    }
    return finish({
      enabled: true,
      status: 'ACTIVE',
      source: 'local',
      host,
      port,
      base_url: `http://${host}:${port}/v1`,
      model_id: chosen,
      n_ctx: nCtxByModel[chosen] || null,
      available_models: models,
      verified: true,
      ping: { latencyMs: lastPing.latencyMs, replyPreview: lastPing.replyPreview },
      message: `Verbunden mit '${chosen}' auf http://${host}:${port}/v1 (Ping verifiziert, ${lastPing.latencyMs} ms).`,
    });
  } catch (err) {
    const isParse = err instanceof SyntaxError;
    return finish(disabled(
      host,
      port,
      isParse
        ? `Ungueltige Antwort von http://${host}:${port}/v1/models.`
        : `Port ${port} nicht erreichbar. AntiDottie bleibt deaktiviert (kein aktiver Fallback).`
    ));
  }
}

export async function fetchFallbackModels(entry, { timeoutMs = 6000, allowChatPing = false } = {}) {
  const t0 = Date.now();
  const baseUrl = normalizeBaseUrl(entry?.baseUrl || '');
  const apiKey = String(entry?.apiKey || '').trim();
  const configuredModel = String(entry?.model || '').trim();
  const presetDef = presetById(entry?.preset || entry?.id || '');
  if (!baseUrl) {
    return { ok: false, httpStatus: 0, models: [], firstModel: '', nCtxByModel: {}, latencyMs: 0, message: 'Endpoint Base URL fehlt.' };
  }
  const headers = {};
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  try {
    const res = await requestJson(`${baseUrl}/models`, { headers, timeoutMs });
    if (res.statusCode >= 200 && res.statusCode < 300) {
      let models = [];
      let nCtxByModel = {};
      let modelCaps = {};
      try {
        const parsed = parseModelsPayload(res.raw);
        models = parsed.models;
        nCtxByModel = parsed.nCtxByModel;
        modelCaps = parsed.modelCaps || {};
      } catch {
        // Endpoint responded 200 with non-standard body; allow configured/preset default model
      }
      const firstModel = models[0] || configuredModel || presetDef?.defaultModel || '';
      if (!firstModel) {
        return {
          ok: false,
          httpStatus: res.statusCode,
          models: [],
          firstModel: '',
          nCtxByModel: {},
          latencyMs: Date.now() - t0,
          message: `Server erreichbar (HTTP ${res.statusCode}), aber keine aktiven Modelle gefunden.`,
        };
      }
      if (!models.length && firstModel) models = [firstModel];
      return {
        ok: true,
        httpStatus: res.statusCode,
        models,
        firstModel,
        nCtxByModel,
        modelCaps,
        latencyMs: Date.now() - t0,
        message: `${models.length} Modell(e) verfÃ¼gbar (${firstModel} @ ${baseUrl}).`,
      };
    }

    if (res.statusCode === 404 || res.statusCode === 405) {
      const fallbackModel = configuredModel || presetDef?.defaultModel || '';
      if (allowChatPing && fallbackModel) {
        const pingBody = JSON.stringify({ model: fallbackModel, messages: [{ role: 'user', content: 'ping' }], max_tokens: 1, stream: false });
        const chatRes = await requestJson(`${baseUrl}/chat/completions`, { method: 'POST', headers, body: pingBody, timeoutMs });
        if (chatRes.statusCode >= 200 && chatRes.statusCode < 300) {
          return {
            ok: true,
            httpStatus: chatRes.statusCode,
            models: [fallbackModel],
            firstModel: fallbackModel,
            nCtxByModel: {},
            latencyMs: Date.now() - t0,
            message: `Chat-Endpoint erreichbar (${fallbackModel}, HTTP ${chatRes.statusCode}).`,
          };
        }
        return {
          ok: false,
          httpStatus: chatRes.statusCode,
          models: [],
          firstModel: '',
          nCtxByModel: {},
          latencyMs: Date.now() - t0,
          message: `HTTP ${chatRes.statusCode}: ${String(chatRes.raw || '').slice(0, 160)}`,
        };
      }
      if (!allowChatPing && fallbackModel) {
        return {
          ok: true,
          httpStatus: res.statusCode,
          models: [fallbackModel],
          firstModel: fallbackModel,
          nCtxByModel: {},
          latencyMs: Date.now() - t0,
          message: `/models nicht vorhanden (HTTP ${res.statusCode}) â€“ nutze konfiguriertes Modell ${fallbackModel}.`,
        };
      }
    }

    return {
      ok: false,
      httpStatus: res.statusCode,
      models: [],
      firstModel: '',
      nCtxByModel: {},
      latencyMs: Date.now() - t0,
      message: `HTTP ${res.statusCode}: ${String(res.raw || '').slice(0, 160)}`,
    };
  } catch (err) {
    return {
      ok: false,
      httpStatus: 0,
      models: [],
      firstModel: '',
      nCtxByModel: {},
      latencyMs: Date.now() - t0,
      message: `Nicht erreichbar: ${err?.message || err}`,
    };
  }
}

function normalizeFallbackListInput(fallbacksOrLegacy) {
  if (!fallbacksOrLegacy) return [];
  if (Array.isArray(fallbacksOrLegacy)) return fallbacksOrLegacy;
  if (typeof fallbacksOrLegacy === 'object') {
    if (Array.isArray(fallbacksOrLegacy.fallbacks)) return fallbacksOrLegacy.fallbacks;
    // Legacy single cloudFallback object
    if (fallbacksOrLegacy.enabled && fallbacksOrLegacy.baseUrl) {
      return [{
        id: 'legacy-cloud',
        preset: detectPresetForUrl(fallbacksOrLegacy.baseUrl),
        name: fallbacksOrLegacy.name || 'Fallback',
        enabled: true,
        baseUrl: normalizeBaseUrl(fallbacksOrLegacy.baseUrl),
        apiKey: String(fallbacksOrLegacy.apiKey || '').trim(),
        model: String(fallbacksOrLegacy.model || '').trim(),
      }];
    }
  }
  return [];
}

async function probeFallbackEntry(fb, { timeoutMs = 3500, bypassCache = false, allowChatPing = false, verifyUnknown = true } = {}) {
  const baseUrl = normalizeBaseUrl(fb?.baseUrl || '');
  if (!fb?.enabled || !baseUrl) return { ok: false, message: 'Deaktiviert oder URL fehlt.' };
  const apiKey = String(fb.apiKey || '').trim();
  const configuredModel = String(fb.model || '').trim();
  const cacheKey = `${baseUrl}|${configuredModel}|${apiKey.length}:${apiKey.slice(-4)}|${fb?.reasoningLevel || 'off'}|${fb?.contextWindow || 'auto'}|${verifyUnknown ? 1 : 0}`;
  const cached = !bypassCache ? fallbackProbeCache.get(cacheKey) : null;
  if (cached && (Date.now() - cached.at) < FALLBACK_PROBE_TTL_MS) {
    return cached.result;
  }
  const store = (result) => {
    // bypassCache skips the read only — always write the fresh result.
    fallbackProbeCache.set(cacheKey, { at: Date.now(), result });
    return result;
  };
  const fetched = await fetchFallbackModels(fb, { timeoutMs, allowChatPing });
  const chosenModel = configuredModel || fetched.firstModel || '';
  if (configuredModel && fetched.models.length && !fetched.models.includes(configuredModel)) {
    return store({
      ok: false,
      httpStatus: fetched.httpStatus || 0,
      model_id: '',
      models: fetched.models,
      n_ctx: null,
      latencyMs: fetched.latencyMs || 0,
      message: `Konfiguriertes Modell '${configuredModel}' wird vom Server nicht angeboten (${fetched.models.length} Modelle verfuegbar).`,
    });
  }
  const presetModel = (Array.isArray(fb?.models) ? fb.models : presetById(fb?.preset || fb?.id || '')?.models || []).find((m) => m.id === chosenModel);
  // Capability resolution: curated matrix first, then explicit discovery metadata.
  const discovered = fetched.modelCaps?.[chosenModel];
  let caps = capByModelId(chosenModel, baseUrl) || null;
  if (!caps && discovered && (discovered.reasoningEfforts?.length || discovered.supportedParameters?.length)) {
    const sp = discovered.supportedParameters || [];
    const reasoning = discovered.reasoningEfforts?.length ? 'effort' : (sp.some((p) => p.includes('reasoning')) ? 'effort' : 'none');
    const bucket = discovered.contextTokens >= 1000000 ? '1m' : discovered.contextTokens >= 400000 ? '1m' : discovered.contextTokens >= 200000 ? '256k' : discovered.contextTokens >= 100000 ? '128k' : '';
    caps = {
      thinking: reasoning,
      style: discovered.reasoningEfforts?.length ? 'reasoning' : sp.includes('reasoning_effort') ? 'reasoning_effort' : 'none',
      efforts: discovered.reasoningEfforts?.length ? discovered.reasoningEfforts : ['low', 'high', 'max'],
      contexts: bucket ? [bucket] : [],
      mandatory: Boolean(discovered.reasoningMandatory),
    };
  }
  if (!caps) caps = CAP_EFFORT_GENERIC;
  // Ping unknown models only: no curated entry AND no explicit reasoning discovery.
  const hasReasoningDiscovery = Boolean(discovered?.reasoningEfforts?.length || discovered?.supportedParameters?.some((p) => p.includes('reasoning')));
  const isUnknown = !capByModelId(chosenModel, baseUrl) && !hasReasoningDiscovery;
  let ping = null;
  if (fetched.ok && chosenModel && verifyUnknown && isUnknown) {
    ping = await verifyModelWithPing(baseUrl, chosenModel, { apiKey, timeoutMs: Math.max(timeoutMs, 2000) });
    if (!ping.ok) {
      return store({ ok: false, httpStatus: fetched.httpStatus || 0, model_id: '', models: [], n_ctx: null, latencyMs: fetched.latencyMs || 0, message: `Modell '${chosenModel}' antwortet nicht brauchbar (${ping.reason}).` });
    }
  }
  const result = fetched.ok && chosenModel
    ? {
        ok: true,
        httpStatus: fetched.httpStatus,
        model_id: chosenModel,
        models: fetched.models,
        n_ctx: fetched.nCtxByModel?.[chosenModel] || null,
        reasoning_level: normalizeReasoningLevel(fb?.reasoningLevel),
        context_window: (fb?.contextWindow && fb.contextWindow !== 'auto' ? normalizeContextWindow(fb.contextWindow) : normalizeContextWindow(presetModel?.context || (caps.contexts && caps.contexts[0]) || '')),
        caps,
        verified: Boolean(ping?.ok),
        ...(ping ? { ping: { latencyMs: ping.latencyMs, replyPreview: ping.replyPreview } } : {}),
        latencyMs: fetched.latencyMs,
        message: fetched.message,
      }
    : {
        ok: false,
        httpStatus: fetched.httpStatus || 0,
        model_id: '',
        models: [],
        n_ctx: null,
        latencyMs: fetched.latencyMs || 0,
        message: fetched.message || 'Fallback nicht verfÃ¼gbar.',
      };
  return store(result);
}

export async function probeLocalModel(host, port, timeoutMs = 2500, fallbacksOrLegacy = null, { bypassCache = false, localEnabled = true } = {}) {
  const local = localEnabled === false
    ? disabled(host, port, `Lokaler Provider (Port ${port}) ist deaktiviert.`, { localDisabled: true })
    : await probeLocalOnly(host, port, timeoutMs, { bypassCache });
  if (local.enabled) return local;

  const list = normalizeFallbackListInput(fallbacksOrLegacy).filter((f) => f && f.enabled && normalizeBaseUrl(f.baseUrl || ''));
  if (!list.length) return local;

  const tried = [];
  for (let i = 0; i < list.length; i += 1) {
    const fb = list[i];
    const baseUrl = normalizeBaseUrl(fb.baseUrl);
    const probe = await probeFallbackEntry(fb, { timeoutMs: Math.max(timeoutMs, 3500), bypassCache });
    if (probe.ok && probe.model_id) {
      const isLoc = isLocalEndpointUrl(baseUrl);
      const label = fb.name || baseUrl;
      return {
        enabled: true,
        ...(localEnabled === false ? { localDisabled: true } : {}),
        status: isLoc ? 'LOCAL_FALLBACK' : 'CLOUD_FALLBACK',
        source: isLoc ? 'local' : 'cloud',
        fallbackId: fb.id || `fb-${i + 1}`,
        fallbackName: label,
        host,
        port,
        base_url: baseUrl,
        model_id: probe.model_id,
        api_key: String(fb.apiKey || '').trim(),
        reasoning_level: probe.reasoning_level || 'off',
        context_window: probe.context_window || 'auto',
        caps: probe.caps || capabilitiesFor(probe.model_id, baseUrl),
        verified: Boolean(probe.verified),
        n_ctx: probe.n_ctx || null,
        available_models: probe.models || [probe.model_id],
        message: `${localEnabled === false ? `Lokaler Provider (Port ${port}) deaktiviert` : `Port ${port} offline`} â€“ Fallback #${i + 1} aktiv (${label}: ${probe.model_id}).`,
      };
    }
    tried.push(`${fb.name || baseUrl}: ${probe.message}`);
  }

  return disabled(
    host,
    port,
    localEnabled === false
      ? `Lokaler Provider (Port ${port}) ist deaktiviert und ${tried.length} aktivierte(r) Fallback-Server nicht erreichbar (${tried[0]}).`
      : `Port ${port} offline und ${tried.length} aktivierte(r) Fallback-Server nicht erreichbar (${tried[0]}).`,
    localEnabled === false ? { localDisabled: true } : {}
  );
}

export async function testLlmConnection(cfg, timeoutMs = 6000) {
  const host = cfg?.host || '127.0.0.1';
  const port = Number(cfg?.port || 8080);
  const t0 = Date.now();
  const chain = [];

  const localDisabled = cfg?.localEnabled === false;
  const local = localDisabled
    ? disabled(host, port, `Lokaler Provider (Port ${port}) ist deaktiviert.`, { localDisabled: true })
    : await probeLocalOnly(host, port, Math.min(timeoutMs, 3000), { bypassCache: true });
  chain.push({
    id: 'primary',
    name: `Primary (${host}:${port})`,
    ok: local.enabled,
    skipped: localDisabled,
    source: 'local',
    model_id: local.model_id || '',
    base_url: local.base_url,
    message: local.message,
  });
  if (local.enabled) {
    return {
      ok: true,
      source: 'local',
      model_id: local.model_id,
      base_url: local.base_url,
      n_ctx: local.n_ctx,
      latencyMs: Date.now() - t0,
      chain,
      message: local.message,
    };
  }

  const list = normalizeFallbackListInput(cfg?.fallbacks || cfg?.cloudFallback).filter((f) => f && f.enabled);
  if (!list.length) {
    return {
      ok: false,
      source: 'local',
      latencyMs: Date.now() - t0,
      chain,
      message: local.message,
    };
  }

  for (let i = 0; i < list.length; i += 1) {
    const fb = list[i];
    const baseUrl = normalizeBaseUrl(fb.baseUrl || '');
    const probe = await probeFallbackEntry(fb, { timeoutMs, bypassCache: true, allowChatPing: true });
    const isLoc = isLocalEndpointUrl(baseUrl);
    chain.push({
      id: fb.id || `fb-${i + 1}`,
      name: fb.name || baseUrl || `Fallback #${i + 1}`,
      ok: probe.ok,
      source: isLoc ? 'local' : 'cloud',
      httpStatus: probe.httpStatus || 0,
      model_id: probe.model_id || '',
      models: probe.models || [],
      base_url: baseUrl,
      latencyMs: probe.latencyMs || 0,
      message: probe.message,
    });
    if (probe.ok) {
      return {
        ok: true,
        source: isLoc ? 'local' : 'cloud',
        fallbackId: fb.id || `fb-${i + 1}`,
        fallbackName: fb.name || baseUrl,
        httpStatus: probe.httpStatus,
        model_id: probe.model_id,
        models: probe.models || [],
        base_url: baseUrl,
        latencyMs: Date.now() - t0,
        chain,
        message: `Primary offline â†’ Fallback #${i + 1} (${fb.name || baseUrl}) OK: ${probe.model_id} (${probe.models?.length || 1} Modelle).`,
      };
    }
  }

  const summary = chain.map((c) => `${c.name}: ${c.ok ? 'OK' : 'âœ—'}`).join(' â†’ ');
  return {
    ok: false,
    source: 'none',
    latencyMs: Date.now() - t0,
    chain,
    message: `Kein Server erreichbar (${summary}).`,
  };
}

export const MIN_OUTPUT_TOKENS = 32768;

// Single non-streaming chat completion against the local or fallback OpenAI-compatible endpoint.
export async function chatLocal(modelStatus, messages, { maxTokens = MIN_OUTPUT_TOKENS, temperature = 0.2, timeoutMs = 180000 } = {}) {
  if (!modelStatus?.enabled) {
    throw new Error('Kein lokales Modell aktiv.');
  }
  const baseUrl = normalizeBaseUrl(modelStatus.base_url || `http://${modelStatus.host}:${modelStatus.port}/v1`);
  const effectiveMaxTokens = Math.max(MIN_OUTPUT_TOKENS, Number(maxTokens) || MIN_OUTPUT_TOKENS);
  const headers = {};
  if (modelStatus.api_key) {
    headers.Authorization = `Bearer ${modelStatus.api_key}`;
  }
  const reasoning = reasoningPayloadForLevel(normalizeReasoningLevel(modelStatus.reasoning_level || modelStatus.reasoningLevel), modelStatus.caps || capByModelId(modelStatus.model_id, baseUrl));
  const payload = {
    model: modelStatus.model_id,
    messages,
    temperature,
    max_tokens: effectiveMaxTokens,
    stream: false,
    ...reasoning.payload,
  };
  let res = await requestJson(`${baseUrl}/chat/completions`, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
    timeoutMs,
  });
  // Retries strip ONLY what the server rejected — keep the 32K floor unless
  // the server itself rejected max_tokens.
  if ((res.statusCode === 400 || res.statusCode === 422)) {
    const raw = String(res.raw || '');
    let retryPayload = null;
    if (/reasoning|thinking|effort|enable_thinking|budget_tokens/i.test(raw)) {
      retryPayload = { model: modelStatus.model_id, messages, temperature, max_tokens: effectiveMaxTokens, stream: false };
    } else if (/temperature/i.test(raw)) {
      retryPayload = { model: modelStatus.model_id, messages, max_tokens: effectiveMaxTokens, stream: false, ...reasoning.payload };
    } else if (/max_tokens|max_completion_tokens|context|exceed|limit/i.test(raw)) {
      retryPayload = { model: modelStatus.model_id, messages, temperature, stream: false, ...reasoning.payload };
    }
    if (retryPayload) {
      res = await requestJson(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify(retryPayload),
        timeoutMs,
      });
      if (res.statusCode >= 400 && /temperature/i.test(String(res.raw || ''))) {
        const { temperature: _t, ...noTemp } = retryPayload;
        res = await requestJson(`${baseUrl}/chat/completions`, {
          method: 'POST',
          headers,
          body: JSON.stringify(noTemp),
          timeoutMs,
        });
      }
    }
  }
  if (res.statusCode < 200 || res.statusCode >= 300) {
    if (modelStatus.source === 'local' && modelStatus.host && modelStatus.port) invalidateLocalProbeCache(modelStatus.host, modelStatus.port);
    throw new Error(`Modell antwortete mit HTTP ${res.statusCode}.`);
  }
  try {
    const msg = JSON.parse(res.raw)?.choices?.[0]?.message || {};
    return String(msg.content || '').trim() || String(msg.reasoning_content || '').trim();
  } catch {
    throw new Error('Ungueltige Antwort vom Modell.');
  }
}

// Extract the best balanced JSON object from model text (strips <think>, checks ```json fences, and prefers the last valid top-level object).
export function extractJson(text) {
  const cleaned = String(text || '').replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  if (!cleaned) return null;

  // 1. Try fenced ```json ... ``` blocks first (preferring the last valid block)
  const fenceMatches = [...cleaned.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)];
  for (let i = fenceMatches.length - 1; i >= 0; i -= 1) {
    const inner = String(fenceMatches[i][1] || '').trim();
    if (!inner) continue;
    try {
      const parsed = JSON.parse(inner);
      if (parsed && typeof parsed === 'object') return parsed;
    } catch { /* fall through to balanced brace scan */ }
  }

  // 2. Scan all top-level balanced { ... } objects and prefer the last valid parsed object
  const validObjects = [];
  let idx = 0;
  while (idx < cleaned.length) {
    const start = cleaned.indexOf('{', idx);
    if (start < 0) break;
    let depth = 0;
    let inStr = false;
    let esc = false;
    let end = -1;
    for (let i = start; i < cleaned.length; i += 1) {
      const ch = cleaned[i];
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
          end = i;
          break;
        }
      }
    }
    if (end < 0) break;
    try {
      const parsed = JSON.parse(cleaned.slice(start, end + 1));
      if (parsed && typeof parsed === 'object') validObjects.push(parsed);
    } catch { /* continue scanning after start */ }
    idx = end + 1;
  }

  return validObjects.length ? validObjects[validObjects.length - 1] : null;
}
