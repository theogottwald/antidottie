// Hardened, zero-dependency, Ed25519-verified GitHub release updater for AntiDottie.
//
// Security model (defense in depth):
// 1. Official repository is hardcoded (theogottwald/antidottie) — never overridable via HTTP.
// 2. Strict HTTPS-only + host allowlist enforced on every request and every redirect hop.
// 3. Offline Ed25519 public key is pinned here. Before extracting a single byte, the updater
//    verifies SHA256.txt.sig over the exact bytes of SHA256.txt, then checks the plugin ZIP's
//    SHA-256 against the verified manifest. Even a compromised GitHub account cannot push an
//    accepted release without the maintainer's offline private key.
// 4. Anti-downgrade check rejects versions <= currentVersion unless force=true.
// 5. Pure-JS ZIP extractor (node:zlib) verifies CRC-32, rejects symlinks, encrypted entries,
//    zip-bombs, path traversal (../), and enforces a strict plugin file/extension allowlist.
// 6. Never touches runtime_config.json or user data/; rolls back on any mid-install error.

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

export const OFFICIAL_REPO = 'theogottwald/antidottie';
export const GITHUB_RELEASE_API_URL = `https://api.github.com/repos/${OFFICIAL_REPO}/releases/latest`;
export const WEBSITE_MANIFEST_URL = 'https://smart-ai-robot.com/downloads/antidottie/latest.json';

// Pinned Ed25519 SPKI public key (offline private key stays strictly on maintainer's build PC).
export const RELEASE_PUBLIC_KEY_PEM = [
  '-----BEGIN PUBLIC KEY-----',
  'MCowBQYDK2VwAyEAKifz9ef69gTpCGikj3IAClL9uY+bu1kqfAq+jcweDQg=',
  '-----END PUBLIC KEY-----',
].join('\n');

export const RELEASE_PUBLIC_KEY_FINGERPRINT = crypto
  .createHash('sha256')
  .update(RELEASE_PUBLIC_KEY_PEM.trim())
  .digest('hex')
  .slice(0, 16);

const ALLOWED_GITHUB_HOSTS = new Set([
  'api.github.com',
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'github-releases.githubusercontent.com',
]);

const ALLOWED_WEBSITE_HOSTS = new Set([
  'smart-ai-robot.com',
  'www.smart-ai-robot.com',
]);

const MAX_JSON_BYTES = 256 * 1024;
const MAX_CHECKSUMS_BYTES = 256 * 1024;
const MAX_SIG_BYTES = 4 * 1024;
const MAX_ZIP_BYTES = 32 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 200;
const MAX_SINGLE_FILE_BYTES = 10 * 1024 * 1024;
const MAX_TOTAL_UNCOMPRESSED_BYTES = 50 * 1024 * 1024;
const MAX_REDIRECTS = 5;

const ALLOWED_ROOT_FILES = new Set([
  'plugin.json',
  'mcp_config.json',
  'README.md',
  'LICENSE',
]);

const ALLOWED_DIR_PREFIXES = [
  'assets/',
  'scripts/',
  'skills/antidottie/',
  'sidecars/antidottie/',
];

const ALLOWED_EXTENSIONS = new Set([
  '.json',
  '.mjs',
  '.js',
  '.html',
  '.css',
  '.svg',
  '.md',
  '.txt',
]);

const PROTECTED_REL_PATHS = new Set([
  'runtime_config.json',
  'sidecars/antidottie/runtime_config.json',
]);

let updateInFlight = false;

/* ---------------- Semver comparison ---------------- */

function parseSemver(v) {
  const raw = String(v || '').trim().replace(/^v/i, '');
  const [corePart, prePart = ''] = raw.split('-', 2);
  const nums = corePart.split('.').map((n) => {
    const parsed = Number.parseInt(n, 10);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
  });
  return {
    major: nums[0] || 0,
    minor: nums[1] || 0,
    patch: nums[2] || 0,
    pre: prePart.trim(),
  };
}

export function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1;
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1;
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1;
  if (!pa.pre && pb.pre) return 1;
  if (pa.pre && !pb.pre) return -1;
  if (pa.pre === pb.pre) return 0;
  return pa.pre > pb.pre ? 1 : -1;
}

/* ---------------- Strict HTTPS & host validation ---------------- */

function isLoopbackHost(host) {
  const h = String(host || '').toLowerCase();
  return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]';
}

export function validateUpdateUrl(urlStr, { allowedHosts = ALLOWED_GITHUB_HOSTS, allowLocalHttp = false } = {}) {
  let parsed;
  try {
    parsed = new URL(String(urlStr || '').trim());
  } catch {
    throw new Error('Invalid update URL.');
  }
  if (parsed.username || parsed.password) {
    throw new Error('Update URL must not contain credentials.');
  }
  const host = parsed.hostname.toLowerCase();
  if (parsed.protocol === 'http:') {
    if (allowLocalHttp && isLoopbackHost(host)) {
      return parsed;
    }
    throw new Error(`Insecure HTTP update URL rejected: ${parsed.protocol}//${host}`);
  }
  if (parsed.protocol !== 'https:') {
    throw new Error(`Unsupported update URL scheme: ${parsed.protocol}`);
  }
  if (!allowedHosts.has(host)) {
    throw new Error(`Disallowed update host: ${host}`);
  }
  return parsed;
}

export function fetchVerifiedBuffer(
  urlStr,
  {
    timeoutMs = 15000,
    maxBytes = MAX_JSON_BYTES,
    maxRedirects = MAX_REDIRECTS,
    allowedHosts = ALLOWED_GITHUB_HOSTS,
    allowLocalHttp = false,
    headers = {},
  } = {}
) {
  return new Promise((resolve, reject) => {
    let url;
    try {
      url = validateUpdateUrl(urlStr, { allowedHosts, allowLocalHttp });
    } catch (err) {
      reject(err);
      return;
    }

    const transport = url.protocol === 'http:' ? http : https;
    const reqHeaders = {
      'User-Agent': 'AntiDottie-Updater/1.0',
      ...headers,
    };

    let settled = false;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve(val);
    };

    const req = transport.get(url, { timeout: timeoutMs, headers: reqHeaders }, (res) => {
      const code = res.statusCode || 0;
      if ([301, 302, 303, 307, 308].includes(code) && res.headers.location) {
        res.resume();
        if (maxRedirects <= 0) {
          finish(new Error('Too many redirects while fetching update.'));
          return;
        }
        let nextUrl;
        try {
          nextUrl = new URL(res.headers.location, url);
        } catch {
          finish(new Error('Invalid redirect URL from update server.'));
          return;
        }
        const nextHeaders = { ...headers };
        if (nextUrl.origin !== url.origin) {
          delete nextHeaders.Authorization;
          delete nextHeaders.authorization;
          delete nextHeaders.Cookie;
          delete nextHeaders.cookie;
        }
        fetchVerifiedBuffer(nextUrl.toString(), {
          timeoutMs,
          maxBytes,
          maxRedirects: maxRedirects - 1,
          allowedHosts,
          allowLocalHttp,
          headers: nextHeaders,
        }).then((v) => finish(null, v), (e) => finish(e));
        return;
      }

      const chunks = [];
      let total = 0;
      res.on('data', (chunk) => {
        total += chunk.length;
        if (total > maxBytes) {
          res.destroy();
          finish(new Error(`Update payload exceeds size limit (${maxBytes} bytes).`));
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => {
        finish(null, {
          status: code,
          headers: res.headers,
          buffer: Buffer.concat(chunks),
        });
      });
      res.on('error', (err) => finish(err));
    });

    req.on('timeout', () => {
      req.destroy(new Error('Update download timed out.'));
    });
    req.on('error', (err) => finish(err));
  });
}

/* ---------------- Ed25519 signature & SHA-256 verification ---------------- */

export function decodeSignatureBytes(sigInput) {
  if (Buffer.isBuffer(sigInput) && sigInput.length === 64) {
    return sigInput;
  }
  const text = Buffer.isBuffer(sigInput) ? sigInput.toString('utf8') : String(sigInput || '');
  const trimmed = text.trim();
  if (!trimmed) {
    throw new Error('Release signature file (SHA256.txt.sig) is empty.');
  }
  // Allow optional "ed25519:" prefix or pure base64.
  const b64 = trimmed.replace(/^ed25519:/i, '').replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) {
    throw new Error('Release signature is not valid base64.');
  }
  const decoded = Buffer.from(b64, 'base64');
  if (decoded.length !== 64) {
    throw new Error(`Invalid Ed25519 signature length: expected 64 bytes, got ${decoded.length}.`);
  }
  return decoded;
}

export function verifyEd25519Signature(dataBuffer, sigInput, publicKeyPem = RELEASE_PUBLIC_KEY_PEM) {
  const payload = Buffer.isBuffer(dataBuffer) ? dataBuffer : Buffer.from(String(dataBuffer || ''), 'utf8');
  let sigBytes;
  try {
    sigBytes = decodeSignatureBytes(sigInput);
  } catch {
    return false;
  }
  try {
    return crypto.verify(null, payload, publicKeyPem, sigBytes);
  } catch {
    return false;
  }
}

export function parseSha256Manifest(text) {
  const map = new Map();
  const lines = String(text || '').replace(/^\uFEFF/, '').split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const match = line.match(/^([a-fA-F0-9]{64})\s+\*?(.+)$/);
    if (!match) continue;
    const digest = match[1].toLowerCase();
    const filename = path.posix.basename(match[2].trim().replace(/\\/g, '/'));
    if (filename) {
      map.set(filename, digest);
    }
  }
  return map;
}

export function verifySha256Digest(buffer, expectedHex) {
  const expected = String(expectedHex || '').trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(expected)) {
    return { ok: false, actual: '' };
  }
  const actual = crypto.createHash('sha256').update(buffer).digest('hex');
  const ok = crypto.timingSafeEqual(Buffer.from(actual, 'hex'), Buffer.from(expected, 'hex'));
  return { ok, actual };
}

/* ---------------- Pure-JS hardened ZIP extractor ---------------- */

const CRC32_TABLE = (() => {
  const tbl = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    tbl[i] = c >>> 0;
  }
  return tbl;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

export function normalizeAndValidatePluginRelPath(rawName) {
  const normalized = String(rawName || '').replace(/\\/g, '/');
  if (!normalized || normalized.endsWith('/')) {
    return null; // directory entry
  }
  if (normalized.includes('\0') || /[\x00-\x1f]/.test(normalized)) {
    throw new Error(`Unsafe control character in ZIP entry: ${JSON.stringify(rawName)}`);
  }
  if (normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) {
    throw new Error(`Absolute path rejected in ZIP entry: ${rawName}`);
  }
  const rawSegments = normalized.split('/');
  for (const seg of rawSegments) {
    if (!seg || seg === '.' || seg === '..') {
      throw new Error(`Path traversal rejected in ZIP entry: ${rawName}`);
    }
  }
  // Strip single leading "antidottie/" package root folder produced by build_dist.ps1.
  let rel = normalized;
  if (rawSegments[0].toLowerCase() === 'antidottie' && rawSegments.length > 1) {
    rel = rawSegments.slice(1).join('/');
  }
  const lower = rel.toLowerCase();
  if (PROTECTED_REL_PATHS.has(lower) || lower === 'data' || lower.startsWith('data/')) {
    throw new Error(`Protected user path rejected in ZIP entry: ${rel}`);
  }

  // Strict plugin file & extension allowlist
  if (ALLOWED_ROOT_FILES.has(rel)) {
    return rel;
  }
  const inAllowedDir = ALLOWED_DIR_PREFIXES.some((prefix) => rel.startsWith(prefix));
  if (!inAllowedDir) {
    throw new Error(`Unexpected path outside AntiDottie plugin allowlist: ${rel}`);
  }
  const ext = path.posix.extname(rel).toLowerCase();
  if (!ALLOWED_EXTENSIONS.has(ext)) {
    throw new Error(`Disallowed file type in AntiDottie plugin archive: ${rel}`);
  }
  return rel;
}

export function extractPluginZip(zipBuffer) {
  if (!Buffer.isBuffer(zipBuffer) || zipBuffer.length < 22) {
    throw new Error('Invalid ZIP archive: file too small.');
  }
  // Locate End of Central Directory (EOCD) scanning backwards up to 64 KiB + 22 bytes.
  const minEocdOffset = Math.max(0, zipBuffer.length - 65557);
  let eocdOffset = -1;
  for (let pos = zipBuffer.length - 22; pos >= minEocdOffset; pos -= 1) {
    if (zipBuffer.readUInt32LE(pos) === 0x06054b50) {
      const commentLen = zipBuffer.readUInt16LE(pos + 20);
      if (pos + 22 + commentLen === zipBuffer.length) {
        eocdOffset = pos;
        break;
      }
    }
  }
  if (eocdOffset < 0) {
    throw new Error('Invalid ZIP archive: EOCD record not found.');
  }

  const diskNum = zipBuffer.readUInt16LE(eocdOffset + 4);
  const cdDisk = zipBuffer.readUInt16LE(eocdOffset + 6);
  if (diskNum !== 0 || cdDisk !== 0) {
    throw new Error('Unsupported multi-disk ZIP archive.');
  }
  const totalEntries = zipBuffer.readUInt16LE(eocdOffset + 10);
  const cdSize = zipBuffer.readUInt32LE(eocdOffset + 12);
  const cdOffset = zipBuffer.readUInt32LE(eocdOffset + 16);

  if (totalEntries === 0 || totalEntries > MAX_ZIP_ENTRIES) {
    throw new Error(`Unexpected ZIP entry count: ${totalEntries} (limit ${MAX_ZIP_ENTRIES}).`);
  }
  if (cdOffset + cdSize > eocdOffset) {
    throw new Error('Invalid ZIP archive: Central Directory out of bounds.');
  }

  const files = new Map();
  let totalUncompressed = 0;
  let offset = cdOffset;

  for (let i = 0; i < totalEntries; i += 1) {
    if (offset + 46 > cdOffset + cdSize || zipBuffer.readUInt32LE(offset) !== 0x02014b50) {
      throw new Error('Invalid ZIP archive: corrupt Central Directory entry.');
    }
    const flags = zipBuffer.readUInt16LE(offset + 8);
    const method = zipBuffer.readUInt16LE(offset + 10);
    const expectedCrc = zipBuffer.readUInt32LE(offset + 16);
    const compSize = zipBuffer.readUInt32LE(offset + 20);
    const uncompSize = zipBuffer.readUInt32LE(offset + 24);
    const nameLen = zipBuffer.readUInt16LE(offset + 28);
    const extraLen = zipBuffer.readUInt16LE(offset + 30);
    const commentLen = zipBuffer.readUInt16LE(offset + 32);
    const extAttr = zipBuffer.readUInt32LE(offset + 38);
    const localHeaderOffset = zipBuffer.readUInt32LE(offset + 42);

    const nameEnd = offset + 46 + nameLen;
    if (nameEnd + extraLen + commentLen > cdOffset + cdSize) {
      throw new Error('Invalid ZIP archive: entry metadata out of bounds.');
    }
    const rawName = zipBuffer.subarray(offset + 46, nameEnd).toString('utf8');
    offset = nameEnd + extraLen + commentLen;

    // Reject encrypted entries
    if ((flags & 0x0001) !== 0) {
      throw new Error(`Encrypted ZIP entry rejected: ${rawName}`);
    }
    // Reject Unix symlinks (S_IFLNK = 0o120000)
    const unixMode = (extAttr >>> 16) & 0o170000;
    if (unixMode === 0o120000) {
      throw new Error(`Symlink entry rejected in ZIP archive: ${rawName}`);
    }

    const relPath = normalizeAndValidatePluginRelPath(rawName);
    if (!relPath) {
      continue; // directory entry
    }
    if (files.has(relPath)) {
      throw new Error(`Duplicate ZIP entry rejected: ${relPath}`);
    }
    if (uncompSize > MAX_SINGLE_FILE_BYTES) {
      throw new Error(`ZIP entry exceeds file size limit: ${relPath}`);
    }
    totalUncompressed += uncompSize;
    if (totalUncompressed > MAX_TOTAL_UNCOMPRESSED_BYTES) {
      throw new Error('ZIP archive exceeds total uncompressed size limit.');
    }

    // Parse Local File Header
    if (localHeaderOffset + 30 > zipBuffer.length || zipBuffer.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new Error(`Corrupt local file header for ZIP entry: ${relPath}`);
    }
    const lNameLen = zipBuffer.readUInt16LE(localHeaderOffset + 26);
    const lExtraLen = zipBuffer.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + lNameLen + lExtraLen;
    const dataEnd = dataStart + compSize;
    if (dataEnd > zipBuffer.length) {
      throw new Error(`Truncated data for ZIP entry: ${relPath}`);
    }

    const compressedSlice = zipBuffer.subarray(dataStart, dataEnd);
    let content;
    if (method === 0) {
      content = Buffer.from(compressedSlice);
    } else if (method === 8) {
      content = zlib.inflateRawSync(compressedSlice, { maxOutputLength: MAX_SINGLE_FILE_BYTES });
    } else {
      throw new Error(`Unsupported ZIP compression method ${method} for ${relPath}`);
    }

    if (content.length !== uncompSize) {
      throw new Error(`Uncompressed size mismatch for ZIP entry: ${relPath}`);
    }
    if (crc32(content) !== expectedCrc) {
      throw new Error(`CRC-32 checksum mismatch for ZIP entry: ${relPath}`);
    }

    files.set(relPath, content);
  }

  return files;
}

/* ---------------- GitHub release discovery & verified apply ---------------- */

function findReleaseAssets(release) {
  const assets = Array.isArray(release?.assets) ? release.assets : [];
  const pluginAsset = assets.find((a) => /^AntiDottie-Plugin-v[0-9]+\.[0-9]+\.[0-9]+.*\.zip$/i.test(String(a?.name || '')))
    || assets.find((a) => /^AntiDottie-Plugin.*\.zip$/i.test(String(a?.name || '')));
  const shaAsset = assets.find((a) => String(a?.name || '').toLowerCase() === 'sha256.txt');
  const sigAsset = assets.find((a) => String(a?.name || '').toLowerCase() === 'sha256.txt.sig');
  return { pluginAsset, shaAsset, sigAsset };
}

async function fetchLatestGithubRelease({
  apiUrl = GITHUB_RELEASE_API_URL,
  timeoutMs = 15000,
  allowedHosts = ALLOWED_GITHUB_HOSTS,
  allowLocalHttp = false,
} = {}) {
  const res = await fetchVerifiedBuffer(apiUrl, {
    timeoutMs,
    maxBytes: MAX_JSON_BYTES,
    allowedHosts,
    allowLocalHttp,
    headers: { Accept: 'application/vnd.github+json' },
  });
  if (res.status !== 200) {
    throw new Error(`GitHub API responded with HTTP ${res.status}.`);
  }
  let release;
  try {
    release = JSON.parse(res.buffer.toString('utf8'));
  } catch {
    throw new Error('Invalid JSON from GitHub Releases API.');
  }
  if (!release || typeof release !== 'object') {
    throw new Error('Empty GitHub release payload.');
  }
  if (release.draft || release.prerelease) {
    throw new Error('Latest GitHub release is a draft or prerelease and cannot be auto-installed.');
  }
  const latestVersion = String(release.tag_name || '').trim().replace(/^v/i, '');
  if (!/^[0-9]+\.[0-9]+\.[0-9]+/.test(latestVersion)) {
    throw new Error(`Invalid release tag from GitHub: ${release.tag_name || '(empty)'}`);
  }
  return { release, latestVersion };
}

export async function checkForUpdate({
  currentVersion,
  apiUrl = GITHUB_RELEASE_API_URL,
  websiteManifestUrl = WEBSITE_MANIFEST_URL,
  timeoutMs = 12000,
  allowedHosts = ALLOWED_GITHUB_HOSTS,
  allowLocalHttp = false,
  skipWebsiteFallback = false,
} = {}) {
  const cur = String(currentVersion || '0.0.0').trim().replace(/^v/i, '');
  let ghError = null;
  try {
    const { release, latestVersion } = await fetchLatestGithubRelease({
      apiUrl,
      timeoutMs,
      allowedHosts,
      allowLocalHttp,
    });
    const { pluginAsset, shaAsset, sigAsset } = findReleaseAssets(release);
    const signedRelease = Boolean(pluginAsset && shaAsset && sigAsset);
    const updateAvailable = compareSemver(latestVersion, cur) > 0;
    const rawBody = String(release.body || '').trim();
    const shortNotes = rawBody.length > 480 ? `${rawBody.slice(0, 477)}…` : rawBody;
    const date = String(release.published_at || '').slice(0, 10);
    return {
      ok: true,
      source: 'github',
      repo: OFFICIAL_REPO,
      currentVersion: cur,
      latestVersion,
      updateAvailable,
      signedRelease,
      installable: Boolean(updateAvailable && signedRelease),
      publicKeyFingerprint: RELEASE_PUBLIC_KEY_FINGERPRINT,
      date,
      sizeBytes: Number(pluginAsset?.size || 0),
      pluginAssetName: String(pluginAsset?.name || ''),
      releaseUrl: String(release.html_url || `https://github.com/${OFFICIAL_REPO}/releases/latest`),
      notesEn: shortNotes,
      notesDe: shortNotes,
      pageUrlDe: 'https://smart-ai-robot.com/ge/software/antidottie/index.html',
      pageUrlEn: 'https://smart-ai-robot.com/en/software/antidottie/index.html',
      downloadUrl: String(pluginAsset?.browser_download_url || `https://github.com/${OFFICIAL_REPO}/releases/latest`),
    };
  } catch (err) {
    ghError = err;
  }

  if (skipWebsiteFallback) {
    throw ghError;
  }

  // Fallback to smart-ai-robot.com for read-only version notification (never auto-installs unsigned).
  const res = await fetchVerifiedBuffer(websiteManifestUrl, {
    timeoutMs,
    maxBytes: MAX_JSON_BYTES,
    allowedHosts: ALLOWED_WEBSITE_HOSTS,
    allowLocalHttp,
  });
  if (res.status !== 200) {
    throw new Error(`Update check failed (GitHub: ${ghError?.message || 'unavailable'}; website HTTP ${res.status}).`);
  }
  let info = {};
  try {
    info = JSON.parse(res.buffer.toString('utf8'));
  } catch {
    throw new Error('Invalid website update manifest (latest.json).');
  }
  const latestVersion = String(info.version || '').trim().replace(/^v/i, '');
  if (!latestVersion) {
    throw new Error('Update manifest does not contain a version number.');
  }
  return {
    ok: true,
    source: 'website',
    repo: OFFICIAL_REPO,
    currentVersion: cur,
    latestVersion,
    updateAvailable: compareSemver(latestVersion, cur) > 0,
    signedRelease: false,
    installable: false,
    publicKeyFingerprint: RELEASE_PUBLIC_KEY_FINGERPRINT,
    githubFallbackReason: String(ghError?.message || ''),
    date: String(info.date || ''),
    sizeBytes: Number(info.sizeBytes || 0),
    sha256: String(info.sha256 || ''),
    notesDe: String(info.notesDe || ''),
    notesEn: String(info.notesEn || ''),
    releaseUrl: `https://github.com/${OFFICIAL_REPO}/releases/latest`,
    pageUrlDe: String(info.pageUrlDe || 'https://smart-ai-robot.com/ge/software/antidottie/index.html'),
    pageUrlEn: String(info.pageUrlEn || 'https://smart-ai-robot.com/en/software/antidottie/index.html'),
    downloadUrl: String(info.downloadUrl || 'https://smart-ai-robot.com/download-counter.php?product=antidottie&download=1'),
  };
}

export async function applyUpdate({
  pluginRoot,
  currentVersion,
  force = false,
  apiUrl = GITHUB_RELEASE_API_URL,
  publicKeyPem = RELEASE_PUBLIC_KEY_PEM,
  allowedHosts = ALLOWED_GITHUB_HOSTS,
  allowLocalHttp = false,
  timeoutMs = 30000,
} = {}) {
  if (!pluginRoot || !fs.existsSync(pluginRoot)) {
    throw new Error('Invalid AntiDottie plugin directory.');
  }
  if (updateInFlight) {
    throw new Error('An AntiDottie update is already in progress.');
  }
  updateInFlight = true;
  let stageDir = '';
  let backupDir = '';

  try {
    const resolvedRoot = path.resolve(pluginRoot);
    const cur = String(currentVersion || '0.0.0').trim().replace(/^v/i, '');

    // 1. Fetch latest non-draft, non-prerelease release from hardcoded official repo
    const { release, latestVersion } = await fetchLatestGithubRelease({
      apiUrl,
      timeoutMs,
      allowedHosts,
      allowLocalHttp,
    });

    // 2. Anti-downgrade guard
    if (!force && compareSemver(latestVersion, cur) <= 0) {
      return {
        ok: true,
        updated: false,
        upToDate: true,
        fromVersion: cur,
        toVersion: latestVersion,
        releaseUrl: String(release.html_url || `https://github.com/${OFFICIAL_REPO}/releases/latest`),
        publicKeyFingerprint: RELEASE_PUBLIC_KEY_FINGERPRINT,
      };
    }

    // 3. Require plugin ZIP + SHA256.txt + SHA256.txt.sig
    const { pluginAsset, shaAsset, sigAsset } = findReleaseAssets(release);
    if (!pluginAsset?.browser_download_url) {
      throw new Error('GitHub release is missing the AntiDottie-Plugin-v*.zip asset.');
    }
    if (!shaAsset?.browser_download_url) {
      throw new Error('GitHub release is missing SHA256.txt — update aborted.');
    }
    if (!sigAsset?.browser_download_url) {
      throw new Error('GitHub release is missing Ed25519 signature (SHA256.txt.sig) — unsigned updates are refused.');
    }

    // 4. Download SHA256.txt and SHA256.txt.sig over verified HTTPS allowlist
    const [shaRes, sigRes] = await Promise.all([
      fetchVerifiedBuffer(shaAsset.browser_download_url, {
        timeoutMs,
        maxBytes: MAX_CHECKSUMS_BYTES,
        allowedHosts,
        allowLocalHttp,
      }),
      fetchVerifiedBuffer(sigAsset.browser_download_url, {
        timeoutMs,
        maxBytes: MAX_SIG_BYTES,
        allowedHosts,
        allowLocalHttp,
      }),
    ]);
    if (shaRes.status !== 200) {
      throw new Error(`Failed to download SHA256.txt (HTTP ${shaRes.status}).`);
    }
    if (sigRes.status !== 200) {
      throw new Error(`Failed to download SHA256.txt.sig (HTTP ${sigRes.status}).`);
    }

    // 5. Verify Ed25519 signature over the exact raw bytes of SHA256.txt BEFORE parsing
    const sigOk = verifyEd25519Signature(shaRes.buffer, sigRes.buffer, publicKeyPem);
    if (!sigOk) {
      throw new Error('Ed25519 release signature verification failed — update aborted for your safety.');
    }

    // 6. Parse signed SHA256.txt and look up expected digest for the plugin ZIP
    const checksums = parseSha256Manifest(shaRes.buffer.toString('utf8'));
    const expectedSha = checksums.get(pluginAsset.name);
    if (!expectedSha) {
      throw new Error(`Signed SHA256.txt does not list ${pluginAsset.name} — update aborted.`);
    }

    // 7. Download plugin ZIP and verify SHA-256 digest
    const zipRes = await fetchVerifiedBuffer(pluginAsset.browser_download_url, {
      timeoutMs: Math.max(timeoutMs, 45000),
      maxBytes: MAX_ZIP_BYTES,
      allowedHosts,
      allowLocalHttp,
    });
    if (zipRes.status !== 200) {
      throw new Error(`Failed to download ${pluginAsset.name} (HTTP ${zipRes.status}).`);
    }
    const shaCheck = verifySha256Digest(zipRes.buffer, expectedSha);
    if (!shaCheck.ok) {
      throw new Error(`SHA-256 mismatch on ${pluginAsset.name} — update aborted.`);
    }

    // 8. Safely extract and validate all archive entries (zip-slip, symlinks, CRC-32, allowlist)
    const files = extractPluginZip(zipRes.buffer);
    const pluginJsonBuf = files.get('plugin.json');
    if (!pluginJsonBuf) {
      throw new Error('Plugin archive is missing plugin.json.');
    }
    let extractedManifest;
    try {
      extractedManifest = JSON.parse(pluginJsonBuf.toString('utf8').replace(/^\uFEFF/, ''));
    } catch {
      throw new Error('Extracted plugin.json is not valid JSON.');
    }
    if (String(extractedManifest?.name || '').trim().toLowerCase() !== 'antidottie') {
      throw new Error('Extracted archive is not an AntiDottie plugin package.');
    }
    const manifestVer = String(extractedManifest?.version || '').trim().replace(/^v/i, '');
    if (manifestVer !== latestVersion) {
      throw new Error(`Archive version mismatch: release tag is v${latestVersion} but plugin.json is v${manifestVer}.`);
    }

    // 9. Stage extracted files to a temp directory first
    stageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antidottie-upd-stage-'));
    backupDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antidottie-upd-bak-'));

    for (const [relPath, buf] of files.entries()) {
      const stagedTarget = path.join(stageDir, ...relPath.split('/'));
      fs.mkdirSync(path.dirname(stagedTarget), { recursive: true });
      fs.writeFileSync(stagedTarget, buf);
    }

    // 10. Apply staged files with backup + full rollback on any error
    const backedUp = [];
    const newlyCreated = [];
    try {
      for (const [relPath, buf] of files.entries()) {
        const destPath = path.resolve(resolvedRoot, ...relPath.split('/'));
        // Belt-and-suspenders containment check
        if (!destPath.startsWith(resolvedRoot + path.sep)) {
          throw new Error(`Resolved target escapes plugin root: ${relPath}`);
        }
        if (fs.existsSync(destPath)) {
          const bakPath = path.join(backupDir, ...relPath.split('/'));
          fs.mkdirSync(path.dirname(bakPath), { recursive: true });
          fs.copyFileSync(destPath, bakPath);
          backedUp.push({ destPath, bakPath });
        } else {
          newlyCreated.push(destPath);
        }
        fs.mkdirSync(path.dirname(destPath), { recursive: true });
        const tmpFile = `${destPath}.upd.${process.pid}.${Date.now()}`;
        fs.writeFileSync(tmpFile, buf);
        fs.renameSync(tmpFile, destPath);
      }
    } catch (writeErr) {
      // Roll back every modified or created file
      for (const p of newlyCreated) {
        try { fs.rmSync(p, { force: true }); } catch {}
      }
      for (const { destPath, bakPath } of backedUp) {
        try { fs.copyFileSync(bakPath, destPath); } catch {}
      }
      throw new Error(`Update apply failed and was rolled back cleanly: ${writeErr?.message || writeErr}`);
    }

    return {
      ok: true,
      updated: true,
      upToDate: false,
      fromVersion: cur,
      toVersion: latestVersion,
      filesUpdated: files.size,
      assetName: pluginAsset.name,
      sha256: shaCheck.actual,
      signatureVerified: true,
      publicKeyFingerprint: RELEASE_PUBLIC_KEY_FINGERPRINT,
      releaseUrl: String(release.html_url || `https://github.com/${OFFICIAL_REPO}/releases/latest`),
      preserved: ['sidecars/antidottie/runtime_config.json', 'data/'],
    };
  } finally {
    updateInFlight = false;
    if (stageDir) {
      try { fs.rmSync(stageDir, { recursive: true, force: true }); } catch {}
    }
    if (backupDir) {
      try { fs.rmSync(backupDir, { recursive: true, force: true }); } catch {}
    }
  }
}
