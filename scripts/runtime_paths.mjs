// Canonical path, port, and version resolution shared by the AntiDottie sidecar and MCP server.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Resolve the plugin root directory from a module URL inside either:
 *   <pluginRoot>/scripts/*.mjs
 *   <pluginRoot>/sidecars/antidottie/*.mjs
 */
export function resolvePluginRoot(fromMetaUrl) {
  const dir = path.dirname(fileURLToPath(fromMetaUrl));
  const base = path.basename(dir).toLowerCase();
  if (base === 'scripts') {
    return path.resolve(dir, '..');
  }
  if (base === 'antidottie' && path.basename(path.dirname(dir)).toLowerCase() === 'sidecars') {
    return path.resolve(dir, '..', '..');
  }
  return path.resolve(dir);
}

/**
 * Resolve runtime configuration using canonical precedence:
 * 1. Explicit cliDataDir (--data-dir)
 * 2. Environment variables (ANTIDOTTIE_DATA_DIR / ANTIDOT_DATA_DIR / PM_DATA_DIR)
 * 3. Optional <pluginRoot>/sidecars/antidottie/runtime_config.json (local Windows installer only)
 * 4. Cross-platform default: ~/.gemini/antigravity/antidottie-data
 */
export function resolveRuntimeConfig({ pluginRoot = '', cliDataDir = '' } = {}) {
  const root = pluginRoot ? path.resolve(pluginRoot) : resolvePluginRoot(import.meta.url);
  const cfgPath = path.join(root, 'sidecars', 'antidottie', 'runtime_config.json');
  let fileCfg = {};
  if (fs.existsSync(cfgPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      if (parsed && typeof parsed === 'object') fileCfg = parsed;
    } catch {}
  }

  const rawCliDir = String(cliDataDir || '').trim();
  const rawEnvDir = String(
    process.env.ANTIDOTTIE_DATA_DIR ||
      process.env.ANTIDOT_DATA_DIR ||
      process.env.PM_DATA_DIR ||
      ''
  ).trim();
  const rawFileDir = String(fileCfg.dataDir || '').trim();
  const rawDataDir = rawCliDir || rawEnvDir || rawFileDir;
  const dataDir = rawDataDir
    ? path.resolve(rawDataDir.replace(/^~(?=$|[\\/])/, os.homedir()))
    : path.join(os.homedir(), '.gemini', 'antigravity', 'antidottie-data');

  const host = String(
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
  const parsedPort = Number.parseInt(envPort || String(fileCfg.port || 8080), 10);
  const port = Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535 ? parsedPort : 8080;

  return {
    pluginRoot: root,
    antidottieDir: String(fileCfg.antidottieDir || '').trim() || root,
    dataDir,
    host,
    port,
  };
}

export function readPluginVersion(pluginRoot = '') {
  const root = pluginRoot ? path.resolve(pluginRoot) : resolvePluginRoot(import.meta.url);
  const candidates = [
    path.join(root, 'plugin.json'),
    path.join(root, '.antigravity-plugin', 'plugin.json'),
  ];
  for (const p of candidates) {
    try {
      const parsed = JSON.parse(fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, ''));
      if (parsed?.version) return String(parsed.version).trim();
    } catch {}
  }
  return '1.2.7';
}
