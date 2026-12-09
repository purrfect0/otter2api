import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import {
  conversationKeySchema, GatewayError, jobIdSchema, jobPhaseSchema, MAX_ANSWER, MAX_PROMPT,
  MAX_UPLOAD_FILES, threadUrl, validUuid,
} from './contract.mjs';
import { cleanupOrphanUploads, cleanupUploadStage } from './uploads.mjs';

const MAX_PENDING = 64;
const MAX_STORED = 1024;
const MAX_WAITERS = 64;
const QUEUED_TTL = 60 * 60_000;
const TERMINAL_TTL = 7 * 24 * 60 * 60_000;
const NOT_SUBMITTED_CODES = new Set([
  'otter_unavailable',
  'otter_network_error',
  'otter_login',
  'otter_interface',
  'otter_work_unavailable',
  'otter_classic_shell',
  'otter_upload_unavailable',
  'otter_upload_failed',
  'otter_thread_empty',
  'otter_thread_unavailable',
  'otter_thread_busy',
  'browser_offline',
  'browser_upgrade_required',
  'otter_prompt_too_long',
]);
const millis = z.number().int().nonnegative().max(8.64e15);
const hash = value => createHash('sha256').update(value).digest('hex');
const attachmentRecord = z.strictObject({
  id: z.string().regex(/^f\d{1,2}$/),
  name: z.string().min(1).max(200),
  mime: z.string().min(1).max(120),
  size: z.number().int().positive(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  stored_name: z.string().regex(/^[a-zA-Z0-9._-]{1,64}$/),
});
const storedThread = z.string().refine(url => threadUrl(url) === url);
const uuidString = z.string().refine(value => validUuid(value));
const legacyEffort = z.enum(['low', 'max']);
const storedBase = {
  version: z.literal(1),
  job_id: jobIdSchema,
  created_ms: millis,
  updated_ms: millis,
  order: z.number().int().nonnegative(),
  started_ms: millis.optional(),
  phase: jobPhaseSchema.optional(),
  last_progress_ms: millis.optional(),
  submitted: z.boolean().optional(),
  query_message_uuid: uuidString.optional(),
  conversation_key: conversationKeySchema.optional(),
  otter_thread_url: storedThread.optional(),
  source_urls: z.array(z.string().max(800)).max(8).optional(),
  attachments: z.array(attachmentRecord).max(MAX_UPLOAD_FILES).optional(),
  upload_stage_id: z.string().regex(/^[a-zA-Z0-9._-]{1,120}$/).optional(),
  request_id: z.string().regex(/^[a-zA-Z0-9_.:-]{1,128}$/).optional(),
  reasoning_effort: legacyEffort.optional(),
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
};

const storedRecord = z.discriminatedUnion('status', [
  z.strictObject({ ...storedBase, status: z.enum(['queued', 'running']), prompt: z.string().min(1).max(MAX_PROMPT) }),
  z.strictObject({ ...storedBase, status: z.literal('ready_for_review'), result: z.strictObject({
    answer: z.string().min(1).max(MAX_ANSWER),
    otter_thread_url: storedThread,
    client_reasoning_effort: legacyEffort.optional(),
  }) }),
  z.strictObject({ ...storedBase, status: z.literal('failed'), error: z.strictObject({ code: z.string().max(80), message: z.string().max(500) }) }),
]);

const terminal = job => job.status === 'ready_for_review' || job.status === 'failed';
const laneOf = job => job.conversation_key ?? '__anonymous__';

function submissionFingerprint(prompt, attachments = []) {
  if (!attachments?.length) return hash(prompt);
  return hash(JSON.stringify([prompt, attachments.map(item => [item.name, item.size, item.sha256])]));
}

function basePublicStatus(job) {
  const url = job.otter_thread_url ?? job.result?.otter_thread_url;
  return {
    job_id: job.job_id,
    status: job.status,
    source_urls: job.source_urls ?? [],
    ...(job.attachments?.length ? {
      attachments: job.attachments.map(({ name, mime, size }) => ({ name, mime, size })),
    } : {}),
    created_at: new Date(job.created_ms).toISOString(),
    updated_at: new Date(job.updated_ms).toISOString(),
    ...(job.conversation_key ? { conversation_key: job.conversation_key } : {}),
    ...(job.submitted !== undefined ? { submitted: job.submitted } : {}),
    ...(job.query_message_uuid ? { query_message_uuid: job.query_message_uuid } : {}),
    ...(job.started_ms !== undefined ? { started_at: new Date(job.started_ms).toISOString() } : {}),
    ...(job.phase ? (job.status === 'ready_for_review'
      ? { phase: 'completed', last_observed_phase: job.phase }
      : { phase: job.phase }) : {}),
    ...(job.last_progress_ms !== undefined ? { last_progress_at: new Date(job.last_progress_ms).toISOString() } : {}),
    ...(url ? { otter_thread_url: url } : {}),
    ...(job.result ? { result: job.result } : {}),
    ...(job.error ? { error: job.error } : {}),
  };
}

export function createJobStore(directory, { now = Date.now, maxPending = MAX_PENDING, maxStored = MAX_STORED } = {}) {
  const records = new Map();
  const requests = new Map();
  const lastDispatched = new Map();
  const completions = new EventEmitter().setMaxListeners(0);
  const uploadsDir = join(directory, 'uploads');
  let waiters = 0;
  let sequence = 0;
  let dispatchSequence = 0;
  let cachedWorkThread;

  const file = id => join(directory, `${id}.json`);
  const conversations = join(directory, 'conversations', 'work');
  const conversationFile = key => join(conversations, `${hash(key)}.json`);

  function writeRecord(path, data) {
    const temporary = `${path}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temporary, JSON.stringify(data), { flag: 'wx', mode: 0o600, flush: true });
      renameSync(temporary, path);
    } catch (error) {
      try { unlinkSync(temporary); } catch { /* An interrupted temporary record is never loaded. */ }
      throw error;
    }
  }

  function savedThread(key) {
    if (!key) return undefined;
    try { return storedThread.parse(JSON.parse(readFileSync(conversationFile(key), 'utf8'))); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return undefined;
    }
  }

  function persist(job) {
    writeRecord(file(job.job_id), job);
    records.set(job.job_id, job);
    if (terminal(job)) completions.emit(job.job_id);
  }

  function finish(job, outcome) {
    const { prompt, upload_stage_id, ...metadata } = get(job.job_id);
    persist({ ...metadata, ...outcome, updated_ms: now() });
    if (upload_stage_id) void cleanupUploadStage(uploadsDir, upload_stage_id);
  }

  function removeRecordFile(victim) {
    try {
      unlinkSync(file(victim.job_id));
    } catch (error) {
      if (error.code === 'EBUSY' || error.code === 'EPERM' || error.code === 'EACCES') return false;
      if (error.code !== 'ENOENT') throw error;
    }
    records.delete(victim.job_id);
    if (victim.request_id) requests.delete(victim.request_id);
    if (victim.upload_stage_id) void cleanupUploadStage(uploadsDir, victim.upload_stage_id);
    return true;
  }

  function evictTerminal(limit) {
    if (records.size <= limit) return;
    const victims = [...records.values()]
      .filter(terminal)
      .sort((a, b) => (a.updated_ms - b.updated_ms) || (a.order - b.order));
    for (const victim of victims) {
      if (records.size <= limit) break;
      removeRecordFile(victim);
    }
  }

  function maintain() {
    const timestamp = now();
    for (const job of records.values()) {
      if (job.status === 'queued' && timestamp - job.created_ms >= QUEUED_TTL) {
        fail(job, { code: 'queue_expired', message: 'Otter did not start this task within one hour.' });
      } else if (terminal(job) && timestamp - job.updated_ms >= TERMINAL_TTL) {
        removeRecordFile(job);
      }
    }
    evictTerminal(maxStored);
  }

  function scheduleSnapshot(checkSavedThreads = false) {
    const running = [];
    const queued = [];
    for (const item of records.values()) {
      if (item.status === 'running') running.push(item);
      else if (item.status === 'queued') queued.push(item);
    }
    const busyConversations = new Map();
    const busyThreads = new Map();
    const runningByLane = new Map();
    for (const item of running) {
      if (item.conversation_key && !busyConversations.has(item.conversation_key)) {
        busyConversations.set(item.conversation_key, item.job_id);
      }
      if (item.otter_thread_url && !busyThreads.has(item.otter_thread_url)) {
        busyThreads.set(item.otter_thread_url, item.job_id);
      }
      const lane = laneOf(item);
      runningByLane.set(lane, (runningByLane.get(lane) ?? 0) + 1);
    }
    const threadCache = new Map();
    const resolvedThread = item => {
      if (!checkSavedThreads || !item.conversation_key) return item.otter_thread_url;
      if (!threadCache.has(item.conversation_key)) {
        threadCache.set(item.conversation_key, savedThread(item.conversation_key));
      }
      return threadCache.get(item.conversation_key);
    };
    const blockingJobId = item =>
      (item.conversation_key ? busyConversations.get(item.conversation_key) : undefined) ??
      (resolvedThread(item) ? busyThreads.get(resolvedThread(item)) : undefined);
    const isBlocked = item => Boolean(blockingJobId(item));

    const compareFair = (a, b) => {
      const laneA = laneOf(a);
      const laneB = laneOf(b);
      const runDiff = (runningByLane.get(laneA) ?? 0) - (runningByLane.get(laneB) ?? 0);
      if (runDiff !== 0) return runDiff;
      const dispDiff = (lastDispatched.get(laneA) ?? 0) - (lastDispatched.get(laneB) ?? 0);
      if (dispDiff !== 0) return dispDiff;
      return a.order - b.order;
    };

    const eligible = queued.filter(item => !isBlocked(item)).sort(compareFair);
    const blocked = queued.filter(item => isBlocked(item)).sort((a, b) => a.order - b.order);
    return { runningCount: running.length, eligible, blocked, isBlocked, blockingJobId, resolvedThread };
  }

  function publicStatus(job) {
    const base = basePublicStatus(job);
    if (job.status !== 'queued') return base;
    const snap = scheduleSnapshot(false);
    const ordered = [...snap.eligible, ...snap.blocked];
    const index = ordered.findIndex(item => item.job_id === job.job_id);
    const blocker = snap.blockingJobId(job);
    return {
      ...base,
      queue_position: index >= 0 ? index + 1 : 1,
      running_jobs: snap.runningCount,
      ...(blocker ? { blocked_by_conversation: true, blocking_job_id: blocker } : {}),
    };
  }

  function fail(job, error) {
    const current = get(job.job_id);
    const preSubmitPhase = current.phase === undefined || current.phase === 'opening_chat';
    const submitted = current.submitted === undefined && (NOT_SUBMITTED_CODES.has(error.code) || preSubmitPhase)
      ? { submitted: false }
      : {};
    finish(current, { ...submitted, status: 'failed', error });
  }

  mkdirSync(directory, { recursive: true, mode: 0o700 });
  for (const filename of readdirSync(directory)) {
    if (!filename.endsWith('.json')) continue;
    const id = filename.slice(0, -5);
    if (!jobIdSchema.safeParse(id).success) continue;
    let record;
    try { record = storedRecord.parse(JSON.parse(readFileSync(file(id), 'utf8'))); } catch {
      throw new Error(`Invalid job record ${filename}.`);
    }
    if (record.job_id !== id || (record.request_id && requests.has(record.request_id))) throw new Error(`Conflicting job record ${filename}.`);
    sequence = Math.max(sequence, record.order);
    records.set(id, record);
    if (record.request_id) requests.set(record.request_id, id);
  }
  for (const job of records.values()) {
    if (job.status === 'running') fail(job, { code: 'outcome_unknown', message: 'The gateway restarted before saving a result. Check Otter history before submitting again.' });
  }
  maintain();
  const activeStageIds = new Set(
    [...records.values()].filter(job => !terminal(job) && job.upload_stage_id).map(job => job.upload_stage_id),
  );
  void cleanupOrphanUploads(uploadsDir, activeStageIds);

  function get(id) {
    const job = records.get(id);
    if (!job) throw new GatewayError(404, 'job_not_found', 'The job does not exist or has expired. Verify the exact job_id returned by otter_submit.');
    return job;
  }

  return {
    maintain,
    uploadsDir: () => uploadsDir,
    hasRequest: requestId => Boolean(requestId && requests.has(requestId)),
    pendingCount: () => [...records.values()].filter(job => !terminal(job)).length,
    maxPending: () => maxPending,
    queuedCount: () => [...records.values()].filter(job => job.status === 'queued').length,
    runningCount: () => [...records.values()].filter(job => job.status === 'running').length,
    storedCount: () => records.size,
    submit(data) {
      maintain();
      const { files: _ignoredFiles, ...storable } = data;
      const fingerprint = submissionFingerprint(data.prompt, data.attachments);
      const existing = data.request_id && requests.get(data.request_id);
      if (existing) {
        const job = get(existing);
        if (job.fingerprint !== fingerprint || job.conversation_key !== data.conversation_key) {
          throw new GatewayError(409, 'idempotency_conflict', 'This request_id already belongs to a different submission.');
        }
        return { job: publicStatus(job), created: false };
      }
      const pending = [...records.values()].filter(job => !terminal(job)).length;
      if (pending >= maxPending) throw new GatewayError(429, 'queue_full', 'The job queue is full.');
      evictTerminal(maxStored - 1);
      if (records.size >= maxStored) throw new GatewayError(429, 'queue_full', 'The job store is full.');
      const created = now();
      const job = { ...storable, source_urls: storable.source_urls ?? [], version: 1, fingerprint, job_id: randomUUID(), status: 'queued', order: ++sequence, created_ms: created, updated_ms: created };
      persist(job);
      if (job.request_id) requests.set(job.request_id, job.job_id);
      return { job: publicStatus(job), created: true };
    },
    takeNext() {
      maintain();
      const snap = scheduleSnapshot(true);
      const next = snap.eligible[0];
      if (!next) return null;
      lastDispatched.set(laneOf(next), ++dispatchSequence);
      const started = now();
      const running = {
        ...next,
        status: 'running',
        started_ms: started,
        updated_ms: started,
        otter_thread_url: snap.resolvedThread(next),
      };
      persist(running);
      return running;
    },
    linkThread(id, url) {
      const job = get(id);
      if (job.status === 'running' && !job.otter_thread_url) {
        if (job.conversation_key) {
          mkdirSync(conversations, { recursive: true, mode: 0o700 });
          writeRecord(conversationFile(job.conversation_key), url);
        }
        if (storedThread.safeParse(url).success) cachedWorkThread = url;
        persist({ ...job, otter_thread_url: url, updated_ms: now() });
      }
    },
    markSubmitted(id, queryUuid) {
      const job = get(id);
      if (job.status !== 'running') return;
      const cleanUuid = validUuid(queryUuid) ? queryUuid.toLowerCase() : undefined;
      if (job.submitted === true && (!cleanUuid || job.query_message_uuid === cleanUuid)) return;
      persist({
        ...job,
        submitted: true,
        ...(cleanUuid && !job.query_message_uuid ? { query_message_uuid: cleanUuid } : {}),
        updated_ms: now(),
      });
    },
    reportProgress(id, phase) {
      const job = get(id);
      if (job.status !== 'running') return;
      const timestamp = now();
      const updated = { ...job, phase, last_progress_ms: timestamp, updated_ms: timestamp };
      if (job.phase === phase) records.set(id, updated);
      else persist(updated);
    },
    complete(job, result) {
      const current = get(job.job_id);
      const solved = result?.otter_thread_url ?? current.otter_thread_url;
      if (solved && storedThread.safeParse(solved).success) cachedWorkThread = solved;
      finish(current, {
        ...(current.submitted === undefined ? { submitted: true } : {}),
        status: 'ready_for_review',
        result,
      });
    },
    fail,
    latestWorkThread() {
      if (cachedWorkThread !== undefined) return cachedWorkThread ?? undefined;
      let bestUrl;
      let bestUpdated = -1;
      let bestOrder = -1;
      for (const job of records.values()) {
        if (job.status !== 'ready_for_review') continue;
        const candidate = job.otter_thread_url ?? job.result?.otter_thread_url;
        if (!candidate || !storedThread.safeParse(candidate).success) continue;
        if (job.updated_ms > bestUpdated || (job.updated_ms === bestUpdated && job.order > bestOrder)) {
          bestUrl = candidate;
          bestUpdated = job.updated_ms;
          bestOrder = job.order;
        }
      }
      if (bestUrl) {
        cachedWorkThread = bestUrl;
        return bestUrl;
      }
      let entries;
      try {
        entries = readdirSync(conversations)
          .filter(name => name.endsWith('.json'))
          .map(name => {
            const full = join(conversations, name);
            try { return { full, mtimeMs: statSync(full).mtimeMs }; } catch { return null; }
          })
          .filter(Boolean)
          .sort((a, b) => b.mtimeMs - a.mtimeMs);
      } catch {
        cachedWorkThread = null;
        return undefined;
      }
      for (const entry of entries) {
        try {
          const parsed = storedThread.safeParse(JSON.parse(readFileSync(entry.full, 'utf8')));
          if (parsed.success) {
            cachedWorkThread = parsed.data;
            return parsed.data;
          }
        } catch {
          // ignore unreadable or corrupt saved thread links
        }
      }
      cachedWorkThread = null;
      return undefined;
    },
    lookupForThreadRead(id) {
      maintain();
      const job = get(id);
      return {
        otter_thread_url: job.otter_thread_url ?? job.result?.otter_thread_url,
        submitted: job.submitted,
        query_message_uuid: job.query_message_uuid,
        fingerprint: job.fingerprint,
      };
    },
    async status(id, waitMs, caller) {
      maintain();
      const job = get(id);
      if (waitMs && !terminal(job) && !caller.aborted) {
        if (waiters >= MAX_WAITERS) throw new GatewayError(429, 'too_many_waiters', 'Too many clients are waiting for job results.');
        const signal = AbortSignal.any([caller, AbortSignal.timeout(waitMs)]);
        waiters++;
        try { await once(completions, id, { signal }); } catch (error) {
          if (!signal.aborted) throw error;
        } finally { waiters--; }
      }
      return publicStatus(get(id));
    },
  };
}
