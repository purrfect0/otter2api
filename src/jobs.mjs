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
// A submitted turn that timed out keeps generating on Otter's side. The gateway re-reads the
// exact turn by query_message_uuid on this schedule instead of failing it and letting the next
// turn of the same conversation collide with the still-busy chat.
export const RECOVERY_WINDOW_MS = 45 * 60_000;
const RECOVERY_BACKOFF_MS = [30_000, 60_000, 120_000, 240_000, 300_000];
const RECOVERY_RETRY_MS = 30_000;
export const RECOVERABLE_CODES = new Set([
  'otter_timeout',
  'otter_idle_timeout',
  'browser_disconnected',
  'otter_read_lost',
  'otter_answer',
  'outcome_unknown',
]);
// Errors raised by a pre-send check that proves the prompt was not typed or sent; the turn goes
// back to the head of its conversation after the delay instead of failing.
const requeueDelay = error => {
  if (error.code === 'otter_thread_busy') return 60_000;
  // The worker was still releasing a cancelled run's tab; it proved this turn was never sent.
  if (error.code === 'browser_busy' && error.sent === false) return 5_000;
  if (error.code === 'otter_thread_unavailable' && error.reason === 'thread_not_rendered') return 20_000;
  return undefined;
};
// Transient browser-session errors are retried automatically, but only when the browser proved
// that Send was never clicked (error.sent === false).
const AUTO_RETRY_CODES = new Set(['otter_unavailable', 'otter_network_error', 'otter_interface', 'otter_work_unavailable']);
const AUTO_RETRY_LIMIT = 2;
const AUTO_RETRY_MS = 30_000;
const MAX_REQUEUES = 5;
// Scheduler: a namespace (text before ':' in conversation_key, e.g. codex / antigravity) that
// already runs this many jobs yields to other namespaces; otherwise jobs run FIFO by submit order.
export const NAMESPACE_SOFT_CAP = 2;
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
// The browser may still be acting on these runs, so "not sent" is never inferred for them.
const NEVER_INFER_UNSENT = new Set([
  'browser_disconnected', 'outcome_unknown', 'otter_timeout', 'otter_idle_timeout', 'client_cancelled',
  'otter_read_lost', 'otter_answer',
]);
// After a failure that may still be acting on the chat (sent without a message id, or a browser
// that went silent), the next turn of that conversation waits this long before it is sent.
const UNCERTAIN_LANE_HOLD_MS = 120_000;
const requestIdSchema = z.string().regex(/^[a-zA-Z0-9_.:-]{1,128}$/);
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
const errorRecord = z.strictObject({
  code: z.string().max(80),
  message: z.string().max(500),
  reason: z.string().regex(/^[a-z0-9_]{1,64}$/).optional(),
  sent: z.literal(false).optional(),
});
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
  request_id: requestIdSchema.optional(),
  request_aliases: z.array(requestIdSchema).max(8).optional(),
  reasoning_effort: legacyEffort.optional(),
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  prompt_sha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  queued_ms: millis.optional(),
  not_before_ms: millis.optional(),
  requeues: z.number().int().nonnegative().max(100).optional(),
  recovered: z.literal(true).optional(),
};

const storedRecord = z.discriminatedUnion('status', [
  z.strictObject({ ...storedBase, status: z.enum(['queued', 'running']), prompt: z.string().min(1).max(MAX_PROMPT) }),
  z.strictObject({ ...storedBase, status: z.literal('recovering'), error: errorRecord, recovery: z.strictObject({
    started_ms: millis,
    deadline_ms: millis,
    next_check_ms: millis,
    checks: z.number().int().nonnegative().max(10_000),
  }) }),
  z.strictObject({ ...storedBase, status: z.literal('ready_for_review'), result: z.strictObject({
    answer: z.string().min(1).max(MAX_ANSWER),
    otter_thread_url: storedThread,
    client_reasoning_effort: legacyEffort.optional(),
  }) }),
  z.strictObject({ ...storedBase, status: z.literal('failed'), error: errorRecord }),
]);

const terminal = job => job.status === 'ready_for_review' || job.status === 'failed';
const namespaceOf = job => (job.conversation_key ? job.conversation_key.split(':', 1)[0] : `anon:${job.job_id}`);
const cleanError = error => ({
  code: String(error.code).slice(0, 80),
  message: String(error.message).slice(0, 500),
  ...(typeof error.reason === 'string' && /^[a-z0-9_]{1,64}$/.test(error.reason) ? { reason: error.reason } : {}),
  ...(error.sent === false ? { sent: false } : {}),
});

function submissionFingerprint(prompt, attachments = []) {
  if (!attachments?.length) return hash(prompt);
  return hash(JSON.stringify([prompt, attachments.map(item => [item.name, item.size, item.sha256])]));
}

function nextAction(job) {
  if (job.status === 'ready_for_review') return 'review';
  if (job.status !== 'failed') return 'wait';
  if (job.error?.reason === 'upload_partial_limit') return 'rotate_chat';
  // Only codes raised by a check that runs before the prompt is typed prove the turn was not sent.
  if (job.submitted === false && (job.error?.sent === false || NOT_SUBMITTED_CODES.has(job.error?.code) || job.error?.code === 'queue_expired')) {
    return 'resubmit_safe';
  }
  if (job.submitted === true && (job.otter_thread_url || job.result?.otter_thread_url)) return 'fetch_thread';
  return 'check_history';
}

// Accepts records written by a newer version well enough to keep their identity and idempotency.
const minimalRecord = z.object({
  job_id: jobIdSchema,
  order: z.number().int().nonnegative(),
  created_ms: millis,
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  conversation_key: conversationKeySchema.optional(),
  request_id: requestIdSchema.optional(),
  request_aliases: z.array(requestIdSchema).max(8).optional(),
}).passthrough();

function basePublicStatus(job) {
  const url = job.otter_thread_url ?? job.result?.otter_thread_url;
  const recovering = job.status === 'recovering';
  return {
    job_id: job.job_id,
    // `recovering` is reported as running so existing clients keep polling.
    status: recovering ? 'running' : job.status,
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
    ...(job.status === 'ready_for_review'
      ? { phase: 'completed', ...(job.phase ? { last_observed_phase: job.phase } : {}) }
      : recovering
        ? { phase: 'recovering', ...(job.phase ? { last_observed_phase: job.phase } : {}) }
        : (job.phase ? { phase: job.phase } : {})),
    ...(recovering ? {
      recovering: true,
      recovery: {
        reason: job.error.code,
        checks: job.recovery.checks,
        next_check_at: new Date(job.recovery.next_check_ms).toISOString(),
        deadline_at: new Date(job.recovery.deadline_ms).toISOString(),
      },
    } : {}),
    ...(job.recovered ? { recovered: true } : {}),
    ...(job.requeues ? { requeues: job.requeues } : {}),
    ...(job.status === 'queued' && job.not_before_ms ? { not_before: new Date(job.not_before_ms).toISOString() } : {}),
    ...(job.last_progress_ms !== undefined ? { last_progress_at: new Date(job.last_progress_ms).toISOString() } : {}),
    ...(url ? { otter_thread_url: url } : {}),
    ...(job.result ? { result: job.result } : {}),
    ...(job.error && !recovering ? { error: job.error } : {}),
    next_action: nextAction(job),
  };
}

export function createJobStore(directory, {
  now = Date.now, maxPending = MAX_PENDING, maxStored = MAX_STORED, onQuarantine = () => {},
  recoveryBackoffMs = RECOVERY_BACKOFF_MS, recoveryRetryMs = RECOVERY_RETRY_MS, recoveryWindowMs = RECOVERY_WINDOW_MS,
  onLaneReleased = () => {}, autoRetryMs = AUTO_RETRY_MS,
} = {}) {
  const records = new Map();
  const requests = new Map();
  const recoveryReads = new Set();
  const completions = new EventEmitter().setMaxListeners(0);
  const uploadsDir = join(directory, 'uploads');
  let waiters = 0;
  let sequence = 0;
  let cachedWorkThread;
  let quarantined = 0;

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

  function saveConversation(job, url) {
    if (!job.conversation_key || !url || !storedThread.safeParse(url).success) return;
    if (savedThread(job.conversation_key) === url) return;
    mkdirSync(conversations, { recursive: true, mode: 0o700 });
    writeRecord(conversationFile(job.conversation_key), url);
  }

  function finish(job, outcome, { holdLaneMs = 0 } = {}) {
    const { prompt, upload_stage_id, recovery, not_before_ms, ...metadata } = get(job.job_id);
    // A queued head that expires also hands its conversation to the next turn.
    const releases = metadata.status === 'running' || metadata.status === 'recovering' || metadata.status === 'queued';
    persist({ ...metadata, ...outcome, updated_ms: now() });
    if (upload_stage_id) void cleanupUploadStage(uploadsDir, upload_stage_id);
    if (releases) releaseLane(metadata.conversation_key, holdLaneMs);
  }

  // The next turn of a conversation that just freed up starts its queue clock now, and the
  // dispatcher is told to look again (the release may come from maintenance, not a finished run).
  function releaseLane(key, holdMs = 0) {
    if (key) {
      const head = [...records.values()]
        .filter(job => job.status === 'queued' && job.conversation_key === key)
        .sort((a, b) => a.order - b.order)[0];
      if (head) {
        const timestamp = now();
        persist({
          ...head,
          queued_ms: timestamp,
          ...(holdMs > 0 ? { not_before_ms: Math.max(head.not_before_ms ?? 0, timestamp + holdMs) } : {}),
        });
      }
    }
    onLaneReleased(key);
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
    for (const alias of victim.request_aliases ?? []) requests.delete(alias);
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
    const busyLanes = new Set();
    const laneHeads = new Map();
    for (const job of records.values()) {
      if (!job.conversation_key) continue;
      if (job.status === 'running' || job.status === 'recovering') busyLanes.add(job.conversation_key);
      if (job.status === 'queued') {
        const head = laneHeads.get(job.conversation_key);
        if (!head || job.order < head.order) laneHeads.set(job.conversation_key, job);
      }
    }
    // A turn waiting behind an earlier turn of its own conversation is not stale: its clock starts
    // when the conversation frees up (see releaseLane).
    const waitingOnLane = job => Boolean(job.conversation_key) &&
      (busyLanes.has(job.conversation_key) || laneHeads.get(job.conversation_key) !== job);
    for (const job of records.values()) {
      if (job.status === 'queued' && !waitingOnLane(job) && timestamp - (job.queued_ms ?? job.created_ms) >= QUEUED_TTL) {
        fail(job, { code: 'queue_expired', message: 'Otter did not start this task within one hour.' });
      } else if (job.status === 'recovering' && timestamp >= job.recovery.deadline_ms && !recoveryReads.has(job.job_id)) {
        giveUpRecovery(job);
      } else if (terminal(job) && timestamp - job.updated_ms >= TERMINAL_TTL) {
        removeRecordFile(job);
      }
    }
    evictTerminal(maxStored);
  }

  function giveUpRecovery(job) {
    const current = get(job.job_id);
    const minutes = Math.round((current.recovery.deadline_ms - current.recovery.started_ms) / 60_000);
    const message = `${current.error.message} Automatic recovery found no completed answer for this turn within ${minutes} minutes; open the Otter chat before resubmitting.`;
    finish(current, {
      status: 'failed',
      error: { ...current.error, message: message.length > 500 ? `${message.slice(0, 497)}...` : message },
    });
  }

  function scheduleSnapshot(checkSavedThreads = false) {
    const timestamp = now();
    const running = [];
    const recovering = [];
    const queued = [];
    for (const item of records.values()) {
      if (item.status === 'running') running.push(item);
      else if (item.status === 'recovering') recovering.push(item);
      else if (item.status === 'queued') queued.push(item);
    }
    const busyConversations = new Map();
    const busyThreads = new Map();
    // A recovering turn still owns its conversation and chat: Otter may be generating in it.
    for (const item of [...running, ...recovering]) {
      if (item.conversation_key && !busyConversations.has(item.conversation_key)) {
        busyConversations.set(item.conversation_key, item.job_id);
      }
      if (item.otter_thread_url && !busyThreads.has(item.otter_thread_url)) {
        busyThreads.set(item.otter_thread_url, item.job_id);
      }
    }
    const runningByNamespace = new Map();
    for (const item of running) {
      const namespace = namespaceOf(item);
      runningByNamespace.set(namespace, (runningByNamespace.get(namespace) ?? 0) + 1);
    }
    // Strict per-conversation FIFO: only the oldest queued turn of a conversation may run,
    // even while that head waits for a retry delay.
    const laneHead = new Map();
    for (const item of queued) {
      if (!item.conversation_key) continue;
      const head = laneHead.get(item.conversation_key);
      if (!head || item.order < head.order) laneHead.set(item.conversation_key, item);
    }
    const threadCache = new Map();
    const resolvedThread = item => {
      if (!checkSavedThreads || !item.conversation_key) return item.otter_thread_url;
      if (!threadCache.has(item.conversation_key)) {
        threadCache.set(item.conversation_key, savedThread(item.conversation_key));
      }
      return threadCache.get(item.conversation_key);
    };
    const blockingJobId = item => {
      const key = item.conversation_key;
      const head = key ? laneHead.get(key) : undefined;
      const thread = resolvedThread(item);
      return (key ? busyConversations.get(key) : undefined) ??
        (head && head !== item ? head.job_id : undefined) ??
        (thread ? busyThreads.get(thread) : undefined);
    };
    const isBlocked = item => Boolean(blockingJobId(item));
    const deferred = item => (item.not_before_ms ?? 0) > timestamp;
    const overCap = item => ((runningByNamespace.get(namespaceOf(item)) ?? 0) >= NAMESPACE_SOFT_CAP ? 1 : 0);
    // Oldest submission first (a waiting follow-up is never overtaken by a newer topic);
    // a namespace that already holds NAMESPACE_SOFT_CAP slots yields to the others.
    const compareSchedule = (a, b) => (overCap(a) - overCap(b)) || (a.order - b.order);

    const eligible = queued.filter(item => !isBlocked(item) && !deferred(item)).sort(compareSchedule);
    const blocked = queued.filter(item => isBlocked(item) || deferred(item)).sort((a, b) => a.order - b.order);
    return {
      runningCount: running.length, recoveringCount: recovering.length,
      eligible, blocked, isBlocked, blockingJobId, resolvedThread,
    };
  }

  function publicStatus(job) {
    const base = basePublicStatus(job);
    if (job.status !== 'queued') return base;
    const snap = scheduleSnapshot(false);
    const blocker = snap.blockingJobId(job);
    // A runnable job counts the runnable jobs dispatched before it; a blocked job counts the
    // runnable jobs submitted before it (those still go first once its conversation frees up).
    const eligibleIndex = snap.eligible.findIndex(item => item.job_id === job.job_id);
    const position = eligibleIndex >= 0
      ? eligibleIndex + 1
      : snap.eligible.filter(item => item.order < job.order).length + 1;
    return {
      ...base,
      queue_position: position,
      running_jobs: snap.runningCount,
      ...(snap.recoveringCount ? { recovering_jobs: snap.recoveringCount } : {}),
      ...(blocker ? { blocked_by_conversation: true, blocking_job_id: blocker } : {}),
    };
  }

  function fail(job, error, options) {
    const current = get(job.job_id);
    const preSubmitPhase = current.phase === undefined || current.phase === 'opening_chat';
    const submitted = current.submitted === undefined && (error.sent === false || (!NEVER_INFER_UNSENT.has(error.code) &&
      (NOT_SUBMITTED_CODES.has(error.code) || preSubmitPhase)))
      ? { submitted: false }
      : {};
    finish(current, { ...submitted, status: 'failed', error: cleanError(error) }, options);
  }

  function canRecover(job) {
    return job.submitted === true && Boolean(job.otter_thread_url) && validUuid(job.query_message_uuid);
  }

  function startRecovery(job, error) {
    const current = get(job.job_id);
    const timestamp = now();
    const { prompt, upload_stage_id, not_before_ms, ...metadata } = current;
    persist({
      ...metadata,
      status: 'recovering',
      error: cleanError(error),
      recovery: {
        started_ms: timestamp,
        deadline_ms: timestamp + recoveryWindowMs,
        next_check_ms: timestamp + recoveryBackoffMs[0],
        checks: 0,
      },
      updated_ms: timestamp,
    });
    // The prompt is never sent again, so staged uploads are no longer needed.
    if (upload_stage_id) void cleanupUploadStage(uploadsDir, upload_stage_id);
  }

  mkdirSync(directory, { recursive: true, mode: 0o700 });
  function setAside(id, filename, raw) {
    let movedAside = false;
    try { renameSync(file(id), `${file(id)}.quarantine`); movedAside = true; } catch { /* Left in place and skipped. */ }
    quarantined++;
    onQuarantine(filename);
    // Keep identity and idempotency of a record from a newer version as a terminal outcome.
    // Never overwrite the only copy: convert only once the original was moved aside.
    if (!movedAside) return;
    const minimal = raw === undefined ? null : minimalRecord.safeParse(raw);
    if (!minimal?.success || minimal.data.job_id !== id) return;
    const { job_id, order, created_ms, fingerprint, conversation_key, request_id, request_aliases } = minimal.data;
    const keys = [request_id, ...(request_aliases ?? [])].filter(Boolean);
    if (keys.some(key => requests.has(key))) return;
    const record = {
      version: 1, job_id, order, created_ms, updated_ms: now(), fingerprint,
      ...(conversation_key ? { conversation_key } : {}),
      ...(request_id ? { request_id } : {}),
      ...(request_aliases?.length ? { request_aliases } : {}),
      status: 'failed',
      error: { code: 'outcome_unknown', message: 'This record was written by another Otter2API version. Check Otter history before submitting again.' },
    };
    writeRecord(file(id), record);
    records.set(id, record);
    sequence = Math.max(sequence, order);
    for (const key of keys) requests.set(key, id);
  }
  for (const filename of readdirSync(directory)) {
    if (!filename.endsWith('.json')) continue;
    const id = filename.slice(0, -5);
    if (!jobIdSchema.safeParse(id).success) continue;
    let text;
    try { text = readFileSync(file(id), 'utf8'); } catch (error) {
      if (error?.code === 'ENOENT') continue;
      throw new Error(`Cannot read job record ${filename}.`);
    }
    let raw;
    try { raw = JSON.parse(text); } catch { raw = undefined; }
    const parsed = raw === undefined ? null : storedRecord.safeParse(raw);
    // One unreadable or newer-format record must not take the whole queue down.
    if (!parsed?.success) {
      setAside(id, filename, raw);
      continue;
    }
    const record = parsed.data;
    const ids = [record.request_id, ...(record.request_aliases ?? [])].filter(Boolean);
    if (record.job_id !== id || ids.some(key => requests.has(key))) {
      setAside(id, filename, undefined);
      continue;
    }
    sequence = Math.max(sequence, record.order);
    records.set(id, record);
    for (const key of ids) requests.set(key, id);
  }
  for (const job of records.values()) {
    if (job.status !== 'running') continue;
    const error = { code: 'outcome_unknown', message: 'The gateway restarted before saving a result. Check Otter history before submitting again.' };
    if (canRecover(job)) startRecovery(job, error);
    else fail(job, error);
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
    queuedCount: (filter = () => true) => [...records.values()].filter(job => job.status === 'queued' && filter(job)).length,
    runningCount: () => [...records.values()].filter(job => job.status === 'running').length,
    storedCount: () => records.size,
    recoveringCount: () => [...records.values()].filter(job => job.status === 'recovering').length,
    quarantinedCount: () => quarantined,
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
      if (data.conversation_key) {
        // An agent that resubmits the same turn while the first copy is still queued, running or
        // recovering would otherwise send the prompt twice into the same chat.
        const duplicate = [...records.values()].find(job => !terminal(job) &&
          job.conversation_key === data.conversation_key && job.fingerprint === fingerprint);
        if (duplicate) {
          // Remember the second request_id too, so its own later retry still maps to this job.
          if (data.request_id) {
            const aliases = [...(duplicate.request_aliases ?? []), data.request_id].slice(-8);
            persist({ ...duplicate, request_aliases: aliases });
            requests.set(data.request_id, duplicate.job_id);
          }
          return { job: { ...publicStatus(get(duplicate.job_id)), deduplicated: true }, created: false };
        }
      }
      const pending = [...records.values()].filter(job => !terminal(job)).length;
      if (pending >= maxPending) throw new GatewayError(429, 'queue_full', 'The job queue is full.');
      evictTerminal(maxStored - 1);
      if (records.size >= maxStored) throw new GatewayError(429, 'queue_full', 'The job store is full.');
      const created = now();
      const job = {
        ...storable, source_urls: storable.source_urls ?? [], version: 1, fingerprint, prompt_sha256: hash(data.prompt),
        job_id: randomUUID(), status: 'queued', order: ++sequence, created_ms: created, updated_ms: created,
      };
      persist(job);
      if (job.request_id) requests.set(job.request_id, job.job_id);
      return { job: publicStatus(job), created: true };
    },
    /**
     * Starts the next eligible job. `canRun` skips jobs the connected browser cannot run; only lane
     * heads are eligible, so a skipped head keeps its whole conversation waiting (FIFO holds).
     */
    takeNext({ canRun = () => true } = {}) {
      maintain();
      const snap = scheduleSnapshot(true);
      const next = snap.eligible.find(job => canRun(job));
      if (!next) return null;
      const started = now();
      const { not_before_ms, ...ready } = next;
      const running = {
        ...ready,
        status: 'running',
        started_ms: started,
        updated_ms: started,
        otter_thread_url: snap.resolvedThread(next),
      };
      persist(running);
      return running;
    },
    nextDispatchDelay() {
      const timestamp = now();
      let soonest;
      for (const job of records.values()) {
        if (job.status === 'queued' && job.not_before_ms > timestamp) soonest = Math.min(soonest ?? Infinity, job.not_before_ms - timestamp);
      }
      return soonest;
    },
    linkThread(id, url) {
      const job = get(id);
      if (job.status === 'running' && !job.otter_thread_url) {
        // Bind the conversation to this chat only once a message was really sent into it;
        // a chat that was opened but never used would come back as an empty new-chat screen.
        if (job.submitted === true) saveConversation(job, url);
        if (storedThread.safeParse(url).success) cachedWorkThread = url;
        persist({ ...job, otter_thread_url: url, updated_ms: now() });
      }
    },
    markSubmitted(id, queryUuid) {
      const job = get(id);
      if (job.status !== 'running') return;
      const cleanUuid = validUuid(queryUuid) ? queryUuid.toLowerCase() : undefined;
      if (job.submitted === true && (!cleanUuid || job.query_message_uuid === cleanUuid)) return;
      if (job.submitted !== true && job.otter_thread_url) saveConversation(job, job.otter_thread_url);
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
    cancel(id) {
      maintain();
      const job = get(id);
      if (job.status === 'ready_for_review' || job.status === 'failed') {
        throw new GatewayError(409, 'job_finished', 'This job has already finished.');
      }
      if (job.status === 'running') {
        throw new GatewayError(409, 'job_running', 'This job is currently running in the browser and cannot be cancelled from the queue.');
      }
      const queued = job.status === 'queued';
      const message = queued
        ? 'Cancelled in the queue before sending.'
        : 'Automatic recovery was cancelled by the client. Check the Otter chat for the answer.';
      finish(job, {
        ...(queued ? { submitted: false } : {}),
        status: 'failed',
        error: cleanError({ code: 'client_cancelled', message, ...(queued ? { sent: false } : {}) }),
      });
      return publicStatus(get(id));
    },
    complete(job, result) {
      const current = get(job.job_id);
      const solved = result?.otter_thread_url ?? current.otter_thread_url;
      if (solved && storedThread.safeParse(solved).success) cachedWorkThread = solved;
      saveConversation(current, current.otter_thread_url ?? solved);
      finish(current, {
        ...(current.submitted === undefined ? { submitted: true } : {}),
        status: 'ready_for_review',
        result,
      });
    },
    fail,
    /**
     * Settles a run that ended with an error: a submitted turn with a known chat and message id
     * moves to `recovering`; a provably unsent turn blocked by a busy chat is requeued; everything
     * else fails as before. Returns 'recovering' | 'requeued' | 'failed'.
     */
    settleFailure(id, error, { recover = true, requeueMs } = {}) {
      const current = get(id);
      if (current.status !== 'running') return current.status;
      if (recover && RECOVERABLE_CODES.has(error.code) && canRecover(current)) {
        startRecovery(current, error);
        return 'recovering';
      }
      // A forced requeue (dispatch pause) is an automatic resend, so it needs the browser's proof
      // that Send was never clicked; an error code alone (e.g. a script exception) is not enough.
      const autoRetry = error.sent === false && AUTO_RETRY_CODES.has(error.code) && (current.requeues ?? 0) < AUTO_RETRY_LIMIT
        ? autoRetryMs : undefined;
      const delay = requeueMs !== undefined && error.sent === false
        ? requeueMs
        : (requeueDelay(error) ?? autoRetry);
      if (delay !== undefined && current.submitted !== true && (current.requeues ?? 0) < MAX_REQUEUES) {
        const timestamp = now();
        const {
          started_ms, phase, last_progress_ms, submitted, query_message_uuid, otter_thread_url, ...rest
        } = current;
        persist({
          ...rest,
          status: 'queued',
          requeues: (current.requeues ?? 0) + 1,
          queued_ms: timestamp,
          not_before_ms: timestamp + delay,
          updated_ms: timestamp,
        });
        return 'requeued';
      }
      const uncertain = current.submitted === true || (current.submitted === undefined && NEVER_INFER_UNSENT.has(error.code));
      fail(current, error, { holdLaneMs: uncertain ? UNCERTAIN_LANE_HOLD_MS : 0 });
      return 'failed';
    },
    dueRecoveries(limit) {
      const timestamp = now();
      return [...records.values()]
        .filter(job => job.status === 'recovering' && !recoveryReads.has(job.job_id) &&
          job.recovery.next_check_ms <= timestamp && timestamp < job.recovery.deadline_ms)
        .sort((a, b) => a.recovery.next_check_ms - b.recovery.next_check_ms)
        .slice(0, limit)
        .map(job => ({
          job_id: job.job_id,
          otter_thread_url: job.otter_thread_url,
          query_message_uuid: job.query_message_uuid,
        }));
    },
    /** Marks a recovery read in flight: it is not offered again and its deadline waits for it. */
    trackRecoveryRead(id, active) {
      if (active) recoveryReads.add(id);
      else recoveryReads.delete(id);
    },
    nextRecoveryDelay() {
      const timestamp = now();
      let soonest;
      for (const job of records.values()) {
        if (job.status === 'recovering') soonest = Math.min(soonest ?? Infinity, Math.max(0, job.recovery.next_check_ms - timestamp));
      }
      return soonest;
    },
    /** Reschedules a recovery read. `transient` errors (browser busy/offline) retry soon without backoff. */
    rescheduleRecovery(id, { transient = false } = {}) {
      const current = get(id);
      if (current.status !== 'recovering') return;
      const timestamp = now();
      if (timestamp >= current.recovery.deadline_ms) {
        giveUpRecovery(current);
        return;
      }
      const checks = transient ? current.recovery.checks : current.recovery.checks + 1;
      const delay = transient ? recoveryRetryMs : recoveryBackoffMs[Math.min(checks, recoveryBackoffMs.length - 1)];
      persist({
        ...current,
        recovery: { ...current.recovery, checks, next_check_ms: Math.min(current.recovery.deadline_ms, timestamp + delay) },
        updated_ms: timestamp,
      });
    },
    completeRecovery(id, result) {
      const current = get(id);
      if (current.status !== 'recovering') return false;
      if (result.otter_thread_url !== current.otter_thread_url) return false;
      cachedWorkThread = current.otter_thread_url;
      const { error, ...rest } = current;
      records.set(id, rest);
      finish(rest, { status: 'ready_for_review', recovered: true, result });
      return true;
    },
    /** A terminal answer from Otter for a recovering turn (remote error, blocked run). */
    failRecovery(id, error) {
      const current = get(id);
      if (current.status !== 'recovering') return;
      finish(current, { status: 'failed', error: cleanError(error) });
    },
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
        status: job.status,
        otter_thread_url: job.otter_thread_url ?? job.result?.otter_thread_url,
        submitted: job.submitted,
        query_message_uuid: job.query_message_uuid,
        // Older records only have the fingerprint, which equals sha256(prompt) without attachments.
        prompt_sha256: job.prompt_sha256 ?? (job.attachments?.length ? undefined : job.fingerprint),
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
