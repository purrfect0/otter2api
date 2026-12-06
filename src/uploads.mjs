import { createHash } from 'node:crypto';
import { constants, createWriteStream } from 'node:fs';
import { mkdir, open, readdir, realpath, rm, stat } from 'node:fs/promises';
import { basename, extname, isAbsolute, join, resolve, sep } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  MAX_UPLOAD_FILE_BYTES,
  MAX_UPLOAD_FILES,
  MAX_UPLOAD_TOTAL_BYTES,
  UPLOAD_CHUNK_BYTES,
  UPLOAD_MIME_BY_EXT,
} from '../extension/chat-contract.js';
import { GatewayError } from './contract.mjs';

const RESERVED_WINDOWS_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9]|conin\$|conout\$)(?:\.|$)/i;
const SAFE_TOKEN = /^[a-zA-Z0-9._-]{1,120}$/;

function isUnderRoot(target, root) {
  const normTarget = process.platform === 'win32' ? resolve(target).toLowerCase() : resolve(target);
  const normRoot = process.platform === 'win32' ? resolve(root).toLowerCase() : resolve(root);
  return normTarget === normRoot || normTarget.startsWith(normRoot.endsWith(sep) ? normRoot : `${normRoot}${sep}`);
}

export function parseUploadRoots(envValue = process.env.OTTER2API_UPLOAD_ROOTS) {
  if (typeof envValue !== 'string' || !envValue.trim()) return [];
  return envValue
    .split(process.platform === 'win32' ? ';' : ':')
    .map(part => part.trim())
    .filter(Boolean);
}

function assertSafeLocalString(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.trim() || rawPath.includes('\0')) {
    throw new GatewayError(400, 'invalid_file', 'File path must be a valid non-empty string.');
  }
  const trimmed = rawPath.trim();
  if (!isAbsolute(trimmed)) {
    throw new GatewayError(400, 'invalid_file', `Use an absolute file path: ${trimmed}`);
  }
  if (trimmed.startsWith('\\\\') || trimmed.startsWith('//')) {
    throw new GatewayError(400, 'invalid_file', 'Network (UNC) and Windows device paths are not allowed.');
  }
  if (process.platform === 'win32') {
    const colonConflict = /^[a-zA-Z]:[\\/]/.test(trimmed) ? trimmed.indexOf(':', 2) !== -1 : trimmed.includes(':');
    if (colonConflict) {
      throw new GatewayError(400, 'invalid_file', 'Alternate data streams and URI-like file paths are not allowed.');
    }
    for (const segment of trimmed.split(/[\\/]/)) {
      if (segment && RESERVED_WINDOWS_NAME.test(segment)) {
        throw new GatewayError(400, 'invalid_file', `Reserved device filename is not allowed: ${segment}`);
      }
    }
  }
  return trimmed;
}

export async function resolveAndValidatePath(rawPath, { allowedRoots = parseUploadRoots(), blockedRoots = [] } = {}) {
  const checked = assertSafeLocalString(rawPath);
  let resolved;
  try {
    resolved = await realpath(checked);
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
      throw new GatewayError(400, 'invalid_file', `File does not exist: ${basename(checked)}`);
    }
    throw new GatewayError(400, 'invalid_file', `Cannot access file: ${basename(checked)}`);
  }
  if (resolved.startsWith('\\\\') || resolved.startsWith('//')) {
    throw new GatewayError(400, 'invalid_file', 'Network (UNC) and Windows device paths are not allowed.');
  }
  if (process.platform === 'win32' && resolved.indexOf(':', 2) !== -1) {
    throw new GatewayError(400, 'invalid_file', 'Alternate data streams and URI-like file paths are not allowed.');
  }
  const normBlocked = [];
  for (const root of blockedRoots) {
    try { normBlocked.push(await realpath(root)); } catch { normBlocked.push(resolve(root)); }
  }
  if (normBlocked.some(root => isUnderRoot(resolved, root))) {
    throw new GatewayError(403, 'invalid_file', 'Otter2API internal runtime files cannot be uploaded.');
  }
  if (allowedRoots.length > 0) {
    const normAllowed = [];
    for (const root of allowedRoots) {
      try { normAllowed.push(await realpath(root)); } catch { normAllowed.push(resolve(root)); }
    }
    if (!normAllowed.some(root => isUnderRoot(resolved, root))) {
      throw new GatewayError(403, 'invalid_file', 'File path is outside OTTER2API_UPLOAD_ROOTS.');
    }
  }
  const ext = extname(resolved).replace(/^\./, '').toLowerCase();
  const mime = Object.hasOwn(UPLOAD_MIME_BY_EXT, ext) ? UPLOAD_MIME_BY_EXT[ext] : null;
  if (!mime) {
    throw new GatewayError(
      400,
      'unsupported_file_type',
      `Unsupported file extension .${ext || '(none)'}. Allowed: ${Object.keys(UPLOAD_MIME_BY_EXT).join(', ')}.`,
    );
  }
  const displayName = basename(resolved).replace(/[\u0000-\u001f<>:"/\\|?*]/g, '_').slice(0, 180) || `file.${ext}`;
  return { resolved, ext, mime, displayName };
}

export async function cleanupUploadStage(uploadsRoot, stageId) {
  if (!uploadsRoot || !SAFE_TOKEN.test(stageId ?? '')) return;
  await rm(join(uploadsRoot, stageId), { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }).catch(() => {});
}

export async function cleanupOrphanUploads(uploadsRoot, activeStageIds = new Set()) {
  if (!uploadsRoot) return;
  let entries;
  try {
    entries = await readdir(uploadsRoot, { withFileTypes: true });
  } catch {
    return;
  }
  await Promise.all(entries.map(entry => {
    if (!entry.isDirectory() || activeStageIds.has(entry.name)) return;
    return rm(join(uploadsRoot, entry.name), { recursive: true, force: true, maxRetries: 2, retryDelay: 50 }).catch(() => {});
  }));
}

export async function stageFiles(
  paths,
  uploadsRoot,
  stageId,
  {
    allowedRoots = parseUploadRoots(),
    blockedRoots = [],
    maxFileBytes = MAX_UPLOAD_FILE_BYTES,
    maxTotalBytes = MAX_UPLOAD_TOTAL_BYTES,
  } = {},
) {
  if (!Array.isArray(paths) || paths.length === 0) return { stageId: undefined, attachments: [] };
  if (paths.length > MAX_UPLOAD_FILES) {
    throw new GatewayError(400, 'invalid_request', `At most ${MAX_UPLOAD_FILES} files can be attached per message.`);
  }
  if (!SAFE_TOKEN.test(stageId)) {
    throw new GatewayError(500, 'internal_error', 'Invalid upload staging identifier.');
  }
  const stageDir = join(uploadsRoot, stageId);
  await mkdir(stageDir, { recursive: true, mode: 0o700 });

  const attachments = [];
  let totalBytes = 0;
  try {
    for (let i = 0; i < paths.length; i++) {
      const { resolved, ext, mime, displayName } = await resolveAndValidatePath(paths[i], { allowedRoots, blockedRoots });
      const id = `f${i + 1}`;
      const storedName = `${id}.${ext}`;
      const destPath = join(stageDir, storedName);
      let handle;
      let streamedBytes = 0;
      const hasher = createHash('sha256');
      try {
        const preInfo = await stat(resolved, { bigint: true }).catch(() => null);
        if (!preInfo || !preInfo.isFile()) {
          throw new GatewayError(400, 'invalid_file', `Path is not a regular file: ${displayName}`);
        }
        const openFlags = constants.O_NONBLOCK ? (constants.O_RDONLY | constants.O_NONBLOCK) : 'r';
        handle = await open(resolved, openFlags);
        const info = await handle.stat({ bigint: true });
        if (!info.isFile()) {
          throw new GatewayError(400, 'invalid_file', `Path is not a regular file: ${displayName}`);
        }
        if (preInfo.ino !== 0n && info.ino !== 0n && (preInfo.dev !== info.dev || preInfo.ino !== info.ino)) {
          throw new GatewayError(400, 'invalid_file', `File changed during validation: ${displayName}`);
        }
        if (info.size <= 0n) {
          throw new GatewayError(400, 'invalid_file', `Attached file is empty: ${displayName}`);
        }
        if (info.size > BigInt(maxFileBytes)) {
          throw new GatewayError(413, 'file_too_large', `File ${displayName} exceeds upload size limits.`);
        }
        if (BigInt(totalBytes) + info.size > BigInt(maxTotalBytes)) {
          throw new GatewayError(413, 'file_too_large', 'Total attached file size exceeds upload limits.');
        }

        const reader = handle.createReadStream({ highWaterMark: 256 * 1024, autoClose: false });
        const writer = createWriteStream(destPath, { mode: 0o600, flags: 'wx' });
        const limiterAndHasher = new Transform({
          transform(chunk, _, cb) {
            streamedBytes += chunk.length;
            if (streamedBytes > maxFileBytes || totalBytes + streamedBytes > maxTotalBytes) {
              cb(new GatewayError(413, 'file_too_large', `File ${displayName} exceeds upload size limits.`));
              return;
            }
            hasher.update(chunk);
            cb(null, chunk);
          },
        });
        await pipeline(reader, limiterAndHasher, writer);
      } finally {
        await handle?.close().catch(() => {});
      }

      if (streamedBytes <= 0) {
        throw new GatewayError(400, 'invalid_file', `Attached file is empty: ${displayName}`);
      }
      totalBytes += streamedBytes;
      attachments.push({
        id,
        name: displayName,
        mime,
        size: streamedBytes,
        sha256: hasher.digest('hex'),
        stored_name: storedName,
      });
    }
    return { stageId, attachments };
  } catch (error) {
    await cleanupUploadStage(uploadsRoot, stageId);
    throw error;
  }
}

export async function readStagedChunk(uploadsRoot, stageId, storedName, offset, maxBytes = UPLOAD_CHUNK_BYTES) {
  if (!SAFE_TOKEN.test(stageId) || !SAFE_TOKEN.test(storedName) ||
      !Number.isInteger(offset) || offset < 0 ||
      !Number.isInteger(maxBytes) || maxBytes < 1 || maxBytes > UPLOAD_CHUNK_BYTES) {
    return null;
  }
  const target = join(uploadsRoot, stageId, storedName);
  let handle;
  try {
    handle = await open(target, 'r');
    const info = await handle.stat();
    if (!info.isFile() || offset > info.size) return null;
    const toRead = Math.min(maxBytes, Math.max(0, info.size - offset));
    const buf = Buffer.allocUnsafe(toRead);
    const { bytesRead } = toRead > 0 ? await handle.read(buf, 0, toRead, offset) : { bytesRead: 0 };
    return {
      data_b64: buf.subarray(0, bytesRead).toString('base64'),
      eof: offset + bytesRead >= info.size,
      bytesRead,
      size: info.size,
    };
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}
